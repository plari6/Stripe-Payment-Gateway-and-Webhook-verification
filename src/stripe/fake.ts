import type Stripe from 'stripe';
import type { StripeApi } from './client.ts';
import type { Plan } from '../config.ts';

type Obj = Record<string, any>;
const API_VERSION = '2026-11-18.endive';

class FakeStripeError extends Error {
  type: string;
  code: string;
  statusCode: number;
  constructor(type: string, code: string, message: string, statusCode: number) {
    super(message);
    this.type = type;
    this.code = code;
    this.statusCode = statusCode;
  }
}

const PERIOD_SECONDS: Record<string, number> = { day: 86_400, week: 7 * 86_400, month: 30 * 86_400, year: 365 * 86_400 };

/**
 * In-memory stand-in for the Stripe API. It keeps customers, prices, subscriptions and invoices,
 * and every state change queues the webhook event real Stripe would send (drain() returns them).
 * Objects follow the 2025+ API shapes (period end on items, invoice.parent.subscription_details).
 */
export class FakeStripe implements StripeApi {
  readonly appUrl: string;
  private nowUnix: () => number;
  private seq = 0;
  customersById = new Map<string, Obj>();
  productsById = new Map<string, Obj>();
  pricesById = new Map<string, Obj>();
  subs = new Map<string, Obj>();
  invoicesById = new Map<string, Obj>();
  sessions = new Map<string, Obj>();
  private idem = new Map<string, Obj>();
  private queue: Stripe.Event[] = [];
  /** Whether the customer's current card will be accepted. Default true. */
  cardWorks = new Map<string, boolean>();
  calls: Array<{ method: string; args: unknown[] }> = [];

  constructor(opts: { appUrl?: string; now?: () => number } = {}) {
    this.appUrl = (opts.appUrl ?? 'http://localhost:4242').replace(/\/+$/, '');
    this.nowUnix = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private id(prefix: string) {
    this.seq++;
    return `${prefix}_fake${String(this.seq).padStart(6, '0')}`;
  }
  private once<T extends Obj>(key: string | undefined, make: () => T): T {
    if (!key) return make();
    const hit = this.idem.get(key);
    if (hit) return hit as T;
    const v = make();
    this.idem.set(key, v);
    return v;
  }
  private emit(type: string, object: Obj, previous?: Obj) {
    const ev = {
      id: this.id('evt'),
      object: 'event',
      api_version: API_VERSION,
      created: this.nowUnix(),
      livemode: false,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      type,
      data: { object: structuredClone(object), ...(previous ? { previous_attributes: previous } : {}) },
    } as unknown as Stripe.Event;
    this.queue.push(ev);
    return ev;
  }
  /** Returns and clears the webhook events produced since the last call. */
  drain(): Stripe.Event[] {
    const q = this.queue;
    this.queue = [];
    return q;
  }

  // ------------------------------------------------------------------ API surface
  customers = {
    create: async (params: Stripe.CustomerCreateParams, options?: Stripe.RequestOptions) => {
      this.calls.push({ method: 'customers.create', args: [params, options] });
      return this.once(options?.idempotencyKey, () => {
        const c = { id: this.id('cus'), object: 'customer', email: params.email ?? null, metadata: params.metadata ?? {}, invoice_settings: { default_payment_method: null } };
        this.customersById.set(c.id, c);
        this.cardWorks.set(c.id, true);
        return c;
      }) as unknown as Stripe.Customer;
    },
  };

  checkout = {
    sessions: {
      create: async (params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) => {
        this.calls.push({ method: 'checkout.sessions.create', args: [params, options] });
        return this.once(options?.idempotencyKey, () => {
          const id = this.id('cs_test');
          const s = { id, object: 'checkout.session', url: `${this.appUrl}/demo/checkout/${id}`, status: 'open', params: structuredClone(params) };
          this.sessions.set(id, s);
          return s;
        }) as unknown as Stripe.Checkout.Session;
      },
    },
  };

  billingPortal = {
    sessions: {
      create: async (params: Stripe.BillingPortal.SessionCreateParams) => {
        this.calls.push({ method: 'billingPortal.sessions.create', args: [params] });
        return { id: this.id('bps'), object: 'billing_portal.session', url: `${this.appUrl}/demo/portal/${params.customer}` } as unknown as Stripe.BillingPortal.Session;
      },
    },
  };

  subscriptions = {
    retrieve: async (id: string) => {
      const s = this.subs.get(id);
      if (!s) throw new FakeStripeError('StripeInvalidRequestError', 'resource_missing', `No such subscription: '${id}'`, 404);
      return structuredClone(s) as unknown as Stripe.Subscription;
    },
    list: (_params?: Stripe.SubscriptionListParams): AsyncIterable<Stripe.Subscription> => {
      const all = [...this.subs.values()].map((s) => structuredClone(s) as unknown as Stripe.Subscription);
      return (async function* () {
        yield* all;
      })();
    },
  };

  invoices = {
    pay: async (id: string, _params?: Stripe.InvoicePayParams, options?: Stripe.RequestOptions) => {
      this.calls.push({ method: 'invoices.pay', args: [id, options] });
      const inv = this.invoicesById.get(id);
      if (!inv) throw new FakeStripeError('StripeInvalidRequestError', 'resource_missing', `No such invoice: '${id}'`, 404);
      if (inv.status === 'paid') throw new FakeStripeError('StripeInvalidRequestError', 'invoice_already_paid', 'Invoice is already paid', 400);
      this.attemptInvoice(inv);
      if (inv.status !== 'paid') throw new FakeStripeError('StripeCardError', 'card_declined', 'Your card was declined.', 402);
      return structuredClone(inv) as unknown as Stripe.Invoice;
    },
  };

  prices = {
    list: async (params?: Stripe.PriceListParams) => {
      const keys = params?.lookup_keys ?? [];
      const data = [...this.pricesById.values()].filter((p) => p.active && (!keys.length || keys.includes(p.lookup_key)));
      return { object: 'list', data: data.slice(0, params?.limit ?? 10), has_more: false, url: '/v1/prices' } as unknown as Stripe.ApiList<Stripe.Price>;
    },
    create: async (params: Stripe.PriceCreateParams) => {
      this.calls.push({ method: 'prices.create', args: [params] });
      if (params.lookup_key && params.transfer_lookup_key) {
        for (const p of this.pricesById.values()) if (p.lookup_key === params.lookup_key) p.lookup_key = null;
      }
      const p = {
        id: this.id('price'),
        object: 'price',
        active: true,
        currency: params.currency,
        unit_amount: params.unit_amount ?? null,
        recurring: params.recurring ? { interval: params.recurring.interval, interval_count: params.recurring.interval_count ?? 1 } : null,
        lookup_key: params.lookup_key ?? null,
        product: params.product,
        metadata: params.metadata ?? {},
      };
      this.pricesById.set(p.id, p);
      return p as unknown as Stripe.Price;
    },
  };

  products = {
    create: async (params: Stripe.ProductCreateParams, options?: Stripe.RequestOptions) =>
      this.once(options?.idempotencyKey, () => {
        const p = { id: this.id('prod'), object: 'product', active: true, name: params.name, metadata: params.metadata ?? {} };
        this.productsById.set(p.id, p);
        return p;
      }) as unknown as Stripe.Product,
    list: async () =>
      ({ object: 'list', data: [...this.productsById.values()], has_more: false, url: '/v1/products' }) as unknown as Stripe.ApiList<Stripe.Product>,
  };

  events = {
    retrieve: async (id: string): Promise<Stripe.Event> => {
      throw new FakeStripeError('StripeInvalidRequestError', 'resource_missing', `No such event: '${id}'`, 404);
    },
  };

  balance = {
    retrieve: async () => ({ object: 'balance', available: [], pending: [], livemode: false }) as unknown as Stripe.Balance,
  };

  // ------------------------------------------------------------------ scenario helpers
  /** Creates products + prices for the plan catalog (what `billing plans sync` does for real). */
  seedPlans(plans: Plan[]) {
    for (const plan of plans) {
      if ([...this.pricesById.values()].some((p) => p.lookup_key === plan.key)) continue;
      const prod = { id: this.id('prod'), object: 'product', active: true, name: plan.product, metadata: { catalog_product: plan.product } };
      this.productsById.set(prod.id, prod);
      const price = {
        id: this.id('price'),
        object: 'price',
        active: true,
        currency: plan.currency,
        unit_amount: plan.amount,
        recurring: { interval: plan.interval, interval_count: plan.intervalCount },
        lookup_key: plan.key,
        product: prod.id,
        metadata: { plan: plan.key },
      };
      this.pricesById.set(price.id, price);
    }
  }

  /** Customer pays on the Checkout page. Emits subscription.created, invoice.paid, checkout.session.completed. */
  completeCheckout(sessionId: string): { subscriptionId: string } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown checkout session ${sessionId}`);
    if (session.status === 'complete') return { subscriptionId: session.subscription };
    const p = session.params as Stripe.Checkout.SessionCreateParams;
    const line = p.line_items?.[0];
    const price = line?.price ? this.pricesById.get(line.price) : undefined;
    if (!price) throw new Error('checkout session has no known price');
    const customerId = p.customer as string;
    const now = this.nowUnix();
    const trialDays = p.subscription_data?.trial_period_days ?? 0;
    const periodEnd = trialDays ? now + trialDays * 86_400 : now + this.periodOf(price);
    const sub: Obj = {
      id: this.id('sub'),
      object: 'subscription',
      customer: customerId,
      status: trialDays ? 'trialing' : 'active',
      currency: price.currency,
      metadata: p.subscription_data?.metadata ?? {},
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      ended_at: null,
      trial_end: trialDays ? periodEnd : null,
      cancellation_details: { comment: null, feedback: null, reason: null },
      latest_invoice: null,
      items: {
        object: 'list',
        data: [{ id: this.id('si'), object: 'subscription_item', price: structuredClone(price), quantity: line?.quantity ?? 1, current_period_start: now, current_period_end: periodEnd }],
      },
    };
    this.subs.set(sub.id, sub);
    this.emit('customer.subscription.created', sub);
    const inv = this.newInvoice(sub, 'subscription_create', trialDays ? 0 : price.unit_amount * (line?.quantity ?? 1));
    inv.status = 'paid';
    inv.amount_paid = inv.amount_due;
    inv.amount_remaining = 0;
    this.emit('invoice.paid', inv);
    Object.assign(session, { status: 'complete', payment_status: trialDays ? 'no_payment_required' : 'paid', subscription: sub.id });
    const cust = this.customersById.get(customerId);
    this.emit('checkout.session.completed', {
      id: session.id,
      object: 'checkout.session',
      mode: 'subscription',
      status: 'complete',
      payment_status: session.payment_status,
      customer: customerId,
      customer_details: { email: cust?.email ?? null },
      client_reference_id: p.client_reference_id ?? null,
      metadata: p.metadata ?? {},
      subscription: sub.id,
    });
    return { subscriptionId: sub.id };
  }

  /** Billing cycle: creates the renewal invoice and tries the card. */
  renew(subId: string) {
    const sub = this.mustSub(subId);
    const item = sub.items.data[0];
    const amount = item.price.unit_amount * item.quantity;
    const inv = this.newInvoice(sub, 'subscription_cycle', amount);
    this.advancePeriod(sub);
    this.attemptInvoice(inv);
    return inv.id as string;
  }

  /** Stripe Smart Retry on the latest open invoice. */
  retry(subId: string) {
    const sub = this.mustSub(subId);
    const inv = this.invoicesById.get(sub.latest_invoice);
    if (!inv || inv.status !== 'open') throw new Error('no open invoice to retry');
    this.attemptInvoice(inv);
    return inv.id as string;
  }

  /** Bank asks for 3D Secure on the renewal. */
  renewRequiringAction(subId: string) {
    const sub = this.mustSub(subId);
    const item = sub.items.data[0];
    const inv = this.newInvoice(sub, 'subscription_cycle', item.price.unit_amount * item.quantity);
    this.advancePeriod(sub);
    inv.attempt_count = 1;
    this.emit('invoice.payment_action_required', inv);
    return inv.id as string;
  }

  /** Customer saves a new default card (billing portal / hosted invoice page). */
  updateCard(customerId: string, works = true) {
    const cust = this.customersById.get(customerId);
    if (!cust) throw new Error(`unknown customer ${customerId}`);
    const before = cust.invoice_settings.default_payment_method;
    cust.invoice_settings.default_payment_method = this.id('pm');
    this.cardWorks.set(customerId, works);
    this.emit('customer.updated', cust, { invoice_settings: { default_payment_method: before } });
  }

  scheduleCancel(subId: string, feedback: string | null = 'too_expensive') {
    const sub = this.mustSub(subId);
    sub.cancel_at_period_end = true;
    sub.cancel_at = sub.items.data[0].current_period_end;
    sub.cancellation_details = { comment: null, feedback, reason: 'cancellation_requested' };
    this.emit('customer.subscription.updated', sub, { cancel_at_period_end: false, cancel_at: null });
  }

  /** Ends the subscription now (customer request, or Stripe after all retries failed). */
  cancel(subId: string, reason: 'cancellation_requested' | 'payment_failed' = 'cancellation_requested') {
    const sub = this.mustSub(subId);
    const before = sub.status;
    const now = this.nowUnix();
    Object.assign(sub, { status: 'canceled', canceled_at: now, ended_at: now, cancellation_details: { comment: null, feedback: null, reason } });
    this.emit('customer.subscription.deleted', sub, { status: before });
  }

  trialWillEnd(subId: string) {
    this.emit('customer.subscription.trial_will_end', this.mustSub(subId));
  }

  dispute(customerId: string, amount: number, currency = 'usd') {
    this.emit('charge.dispute.created', { id: this.id('dp'), object: 'dispute', amount, currency, reason: 'fraudulent', charge: this.id('ch'), customer: customerId, status: 'needs_response' });
  }

  // ------------------------------------------------------------------ internals
  private mustSub(id: string) {
    const s = this.subs.get(id);
    if (!s) throw new Error(`unknown subscription ${id}`);
    return s;
  }
  private periodOf(price: Obj) {
    return (PERIOD_SECONDS[price.recurring?.interval ?? 'month'] ?? PERIOD_SECONDS.month!) * (price.recurring?.interval_count ?? 1);
  }
  private advancePeriod(sub: Obj) {
    const item = sub.items.data[0];
    const start = Math.max(item.current_period_end, this.nowUnix());
    item.current_period_start = start;
    item.current_period_end = start + this.periodOf(item.price);
    if (sub.status === 'trialing') {
      sub.status = 'active';
      this.emit('customer.subscription.updated', sub, { status: 'trialing' });
    }
  }
  private newInvoice(sub: Obj, reason: string, amount: number) {
    const cust = this.customersById.get(sub.customer);
    const id = this.id('in');
    const inv: Obj = {
      id,
      object: 'invoice',
      customer: sub.customer,
      customer_email: cust?.email ?? null,
      currency: sub.currency,
      amount_due: amount,
      amount_paid: 0,
      amount_remaining: amount,
      attempt_count: 0,
      next_payment_attempt: null,
      billing_reason: reason,
      status: 'open',
      hosted_invoice_url: `https://invoice.stripe.com/i/acct_fake/${id}`,
      last_finalization_error: null,
      parent: { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    };
    this.invoicesById.set(id, inv);
    sub.latest_invoice = id;
    return inv;
  }
  private attemptInvoice(inv: Obj) {
    const sub = this.subs.get(inv.parent.subscription_details.subscription)!;
    inv.attempt_count += 1;
    const before = sub.status;
    if (this.cardWorks.get(inv.customer) !== false) {
      Object.assign(inv, { status: 'paid', amount_paid: inv.amount_due, amount_remaining: 0, next_payment_attempt: null });
      this.emit('invoice.paid', inv);
      if (before !== 'active') sub.status = 'active';
    } else {
      inv.next_payment_attempt = inv.attempt_count < 4 ? this.nowUnix() + [3, 5, 7][inv.attempt_count - 1]! * 86_400 : null;
      this.emit('invoice.payment_failed', inv);
      if (before === 'active' || before === 'trialing') sub.status = 'past_due';
    }
    if (sub.status !== before) this.emit('customer.subscription.updated', sub, { status: before });
  }
}
