import type Stripe from 'stripe';
import type { Ctx } from '../context.ts';
import type { SubscriptionRecord } from '../types.ts';
import { absoluteUrl } from '../config.ts';
import { errMessage } from '../log.ts';
import { idOf, invoiceView, normalizeSubscription, type InvoiceView } from '../stripe/normalize.ts';
import { verifyWebhook, WebhookSignatureError } from '../stripe/webhook.ts';
import { actionRequiredEmail, paymentRecoveredEmail, subscriptionEndedEmail, teamMessages, trialEndingEmail } from '../notify/templates.ts';
import { closeCase, newCase, sendReminder } from './dunning.ts';

const DAY = 86_400_000;

/** Event types this service subscribes to (also used by `doctor` and the README). */
export const HANDLED_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.trial_will_end',
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'invoice.marked_uncollectible',
  'invoice.voided',
  'customer.updated',
  'charge.dispute.created',
] as const;

export interface ProcessResult {
  status: 'processed' | 'ignored';
  outcome: string;
}

export interface WebhookResponse {
  httpStatus: number;
  body: Record<string, unknown>;
}

type Obj = Record<string, any>;

/**
 * Full webhook pipeline: verify signature -> livemode guard -> claim (idempotency) -> process ->
 * record outcome -> deliver notifications. Returns the HTTP status Stripe should see:
 * 2xx = done (never retried), 400 = bad signature, 409 = being processed elsewhere, 500 = retry later.
 */
export async function handleWebhook(ctx: Ctx, rawBody: Buffer | string, signature: string | string[] | undefined): Promise<WebhookResponse> {
  let event: Stripe.Event;
  try {
    event = verifyWebhook(rawBody, signature, ctx.cfg.STRIPE_WEBHOOK_SECRET, ctx.cfg.WEBHOOK_TOLERANCE_SECONDS);
  } catch (err) {
    const message = err instanceof WebhookSignatureError ? err.message : 'invalid payload';
    ctx.log.warn('webhook rejected', { reason: message });
    return { httpStatus: 400, body: { error: 'invalid_signature', message } };
  }

  // A test-mode event must never change live data (and vice versa).
  if (ctx.cfg.stripeMode !== 'none' && event.livemode !== (ctx.cfg.stripeMode === 'live')) {
    ctx.log.warn('webhook livemode does not match STRIPE_SECRET_KEY mode; ignored', { id: event.id, livemode: event.livemode });
    return { httpStatus: 200, body: { received: true, ignored: 'livemode_mismatch' } };
  }

  const claim = await ctx.repo.claimEvent({ id: event.id, type: event.type, created: event.created, livemode: event.livemode, payload: event });
  if (claim === 'duplicate') return { httpStatus: 200, body: { received: true, duplicate: true } };
  if (claim === 'busy') return { httpStatus: 409, body: { error: 'in_progress' } };

  try {
    const result = await processEvent(ctx, event);
    await ctx.repo.finishEvent(event.id, result.status, result.outcome);
    ctx.log.info('webhook processed', { id: event.id, type: event.type, outcome: result.outcome });
    await flushQuietly(ctx);
    return { httpStatus: 200, body: { received: true, outcome: result.outcome } };
  } catch (err) {
    const message = errMessage(err);
    await ctx.repo.finishEvent(event.id, 'failed', 'error', message).catch(() => {});
    ctx.log.error('webhook processing failed; Stripe will retry', { id: event.id, type: event.type, error: message });
    return { httpStatus: 500, body: { error: 'processing_failed' } };
  }
}

async function flushQuietly(ctx: Ctx) {
  try {
    await ctx.notifier.flush();
  } catch (err) {
    ctx.log.warn('notification flush failed (will retry on next tick)', { error: errMessage(err) });
  }
}

/** Applies one verified Stripe event. Safe to run again for the same event (replay). */
export async function processEvent(ctx: Ctx, event: Stripe.Event): Promise<ProcessResult> {
  const obj = event.data.object as Obj;
  const previous = (event.data as { previous_attributes?: Obj }).previous_attributes;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return onCheckoutCompleted(ctx, event, obj);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      return done(await syncSubscription(ctx, obj.id, event, obj).then((r) => r.outcome));
    case 'customer.subscription.trial_will_end':
      return onTrialWillEnd(ctx, event, obj);
    case 'invoice.paid':
    case 'invoice.payment_succeeded':
      return onInvoicePaid(ctx, obj);
    case 'invoice.payment_failed':
      return onPaymentFailed(ctx, obj);
    case 'invoice.payment_action_required':
      return onActionRequired(ctx, obj);
    case 'invoice.marked_uncollectible':
    case 'invoice.voided':
      return onInvoiceClosed(ctx, obj, event.type === 'invoice.voided' ? 'voided' : 'uncollectible');
    case 'customer.updated':
      return onCustomerUpdated(ctx, obj, previous);
    case 'charge.dispute.created':
      return onDispute(ctx, obj);
    default:
      return { status: 'ignored', outcome: 'unhandled_type' };
  }
}

const done = (outcome: string): ProcessResult => ({ status: 'processed', outcome });

async function emailFor(ctx: Ctx, customerId: string | null, fallback: string | null = null): Promise<{ email: string | null; userId: string | null }> {
  const c = customerId ? await ctx.repo.getCustomerByStripeId(customerId) : null;
  return { email: c?.email ?? fallback, userId: c?.userId ?? null };
}

async function onCheckoutCompleted(ctx: Ctx, event: Stripe.Event, s: Obj): Promise<ProcessResult> {
  if (s.mode !== 'subscription') return { status: 'ignored', outcome: 'not_subscription_checkout' };
  const userId: string | null = s.client_reference_id ?? s.metadata?.userId ?? null;
  const customerId = idOf(s.customer);
  const email: string | null = s.customer_details?.email ?? s.customer_email ?? null;
  if (userId && customerId) {
    const existing = await ctx.repo.getCustomerByUserId(userId);
    await ctx.repo.upsertCustomer({ userId, stripeCustomerId: customerId, email: existing?.email ?? email ?? '' });
  }
  const subId = idOf(s.subscription);
  if (!subId) return done('checkout_linked');
  if (s.payment_status === 'unpaid' && event.type === 'checkout.session.completed') {
    // Delayed payment methods (SEPA, ACH): access starts on async_payment_succeeded / invoice.paid.
    await syncSubscription(ctx, subId, event, null);
    return done('checkout_awaiting_payment');
  }
  const r = await syncSubscription(ctx, subId, event, null, userId);
  return done(`checkout_completed:${r.record?.status ?? 'unknown'}`);
}

/**
 * Stores the subscription. With STRIPE_FETCH_LATEST the current object is fetched from Stripe,
 * so webhooks arriving out of order can never roll the state back; otherwise the event payload is
 * used and older events than the stored data are skipped (sourceTime guard).
 */
export async function syncSubscription(
  ctx: Ctx,
  subscriptionId: string,
  event: Pick<Stripe.Event, 'created' | 'type'> | null,
  payload: Obj | null,
  userIdHint: string | null = null,
): Promise<{ outcome: string; record: SubscriptionRecord | null }> {
  let raw: Obj | null = payload;
  let sourceTime = event?.created ?? Math.floor(ctx.now().getTime() / 1000);
  if (ctx.cfg.STRIPE_FETCH_LATEST && ctx.stripe) {
    try {
      raw = (await ctx.stripe.subscriptions.retrieve(subscriptionId)) as unknown as Obj;
      sourceTime = Math.max(sourceTime, Math.floor(ctx.now().getTime() / 1000));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'resource_missing' || !payload) throw err;
      ctx.log.warn('subscription not found in Stripe; using webhook payload', { subscriptionId });
    }
  }
  if (!raw) throw new Error(`cannot load subscription ${subscriptionId}`);

  const rec = normalizeSubscription(raw as Stripe.Subscription, sourceTime, ctx.catalog.planKeyFor);
  const customer = await ctx.repo.getCustomerByStripeId(rec.stripeCustomerId);
  rec.userId = rec.userId ?? userIdHint ?? customer?.userId ?? null;
  const stored = await ctx.repo.getSubscription(rec.stripeSubscriptionId);
  rec.pastDueSince = rec.status === 'past_due' ? (stored?.pastDueSince ?? ctx.now()) : null;

  const { applied, previous } = await ctx.repo.applySubscription(rec);
  if (!applied) return { outcome: 'stale_event_skipped', record: previous };

  if (rec.trialEnd && customer && !customer.trialUsed) {
    await ctx.repo.upsertCustomer({ ...customer, trialUsed: true });
  }
  await onSubscriptionTransition(ctx, previous, rec, customer?.email ?? null);
  return { outcome: `subscription_${rec.status}`, record: rec };
}

async function onSubscriptionTransition(ctx: Ctx, prev: SubscriptionRecord | null, rec: SubscriptionRecord, email: string | null) {
  const id = rec.stripeSubscriptionId;
  const ended = rec.status === 'canceled' || rec.status === 'incomplete_expired';
  if (ended && prev && prev.status !== rec.status) {
    const open = await ctx.repo.listDunningCases({ status: 'open', subscriptionId: id });
    for (const c of open) await closeCase(ctx, c, 'lost', 'subscription_canceled');
    const unpaid = open.length > 0 || rec.cancellationReason === 'payment_failed' || prev.status === 'past_due' || prev.status === 'unpaid';
    await ctx.notifier.enqueue({
      key: `ended:${id}`,
      channel: 'email',
      template: 'subscription_ended',
      to: email,
      ...subscriptionEndedEmail(ctx.brand, { plan: rec.planKey, resubscribeUrl: absoluteUrl(ctx.cfg, ctx.cfg.PRICING_PATH), unpaid }),
    });
    return;
  }
  const newlyScheduled = rec.cancelAtPeriodEnd && !ended && !(prev?.cancelAtPeriodEnd ?? false);
  if (newlyScheduled) {
    const at = rec.cancelAt ?? rec.currentPeriodEnd;
    await ctx.notifier.enqueue({
      key: `team:cancel_scheduled:${id}:${at?.getTime() ?? 0}`,
      channel: 'team',
      template: 'team_cancel_scheduled',
      subject: 'Cancellation scheduled',
      text: teamMessages.cancelScheduled({ email, plan: rec.planKey, mrr: rec.mrr, currency: rec.currency, at, reason: rec.cancellationReason }),
    });
  }
}

async function onTrialWillEnd(ctx: Ctx, event: Stripe.Event, s: Obj): Promise<ProcessResult> {
  const { record } = await syncSubscription(ctx, s.id, event, s);
  const sub = record ?? (await ctx.repo.getSubscription(s.id));
  if (!sub) return done('trial_will_end_unknown_subscription');
  const { email } = await emailFor(ctx, sub.stripeCustomerId);
  const plan = sub.planKey ? ctx.catalog.get(sub.planKey) : undefined;
  await ctx.notifier.enqueue({
    key: `trial_end:${sub.stripeSubscriptionId}:${sub.trialEnd?.getTime() ?? 0}`,
    channel: 'email',
    template: 'trial_ending',
    to: email,
    ...trialEndingEmail(ctx.brand, {
      trialEnd: sub.trialEnd,
      plan: plan?.product ?? sub.planKey ?? 'paid',
      amount: sub.items[0]?.unitAmount != null ? sub.items[0].unitAmount * sub.items[0].quantity : null,
      currency: sub.currency,
      manageUrl: absoluteUrl(ctx.cfg, ctx.cfg.PORTAL_RETURN_PATH),
    }),
  });
  return done('trial_ending_notified');
}

async function onPaymentFailed(ctx: Ctx, raw: Obj): Promise<ProcessResult> {
  const inv = invoiceView(raw as Stripe.Invoice);
  if (!inv.subscriptionId) return { status: 'ignored', outcome: 'not_a_subscription_invoice' };
  if (inv.billingReason === 'subscription_create') {
    // First payment failed inside Checkout: the customer is still on the payment page. Not dunning.
    return { status: 'ignored', outcome: 'initial_payment_failed' };
  }
  const { email, userId } = await emailFor(ctx, inv.customerId, inv.customerEmail);
  const existing = await ctx.repo.getDunningCase(inv.id);
  if (existing && existing.status !== 'open') return done(`dunning_already_${existing.status}`);

  let c = existing ?? newCase(ctx, inv, email, userId ?? inv.userId);
  c = {
    ...c,
    attemptCount: Math.max(c.attemptCount, inv.attemptCount),
    nextPaymentAttempt: inv.nextPaymentAttempt,
    amountDue: inv.amountDue || c.amountDue,
    hostedInvoiceUrl: inv.hostedInvoiceUrl ?? c.hostedInvoiceUrl,
    email: c.email ?? email,
    lastFailureMessage: raw.last_finalization_error?.message ?? c.lastFailureMessage,
    lastFailureCode: raw.last_finalization_error?.code ?? c.lastFailureCode,
  };
  await ctx.repo.saveDunningCase(c);
  if (!existing) c = await sendReminder(ctx, c); // first notice goes out immediately

  const highValue = c.amountDue >= ctx.cfg.HIGH_VALUE_AMOUNT;
  if (!existing || highValue) {
    await ctx.notifier.enqueue({
      key: `team:payment_failed:${inv.id}:${c.attemptCount}`,
      channel: 'team',
      template: 'team_payment_failed',
      subject: 'Payment failed',
      text: teamMessages.paymentFailed({ email: c.email, amount: c.amountDue, currency: c.currency, attempt: c.attemptCount, highValue, customerId: c.stripeCustomerId, mode: ctx.cfg.stripeMode }),
    });
  }
  return done(existing ? `dunning_updated:attempt_${c.attemptCount}` : 'dunning_started');
}

async function onActionRequired(ctx: Ctx, raw: Obj): Promise<ProcessResult> {
  const inv = invoiceView(raw as Stripe.Invoice);
  if (!inv.subscriptionId || !inv.hostedInvoiceUrl) return { status: 'ignored', outcome: 'no_action_link' };
  const { email, userId } = await emailFor(ctx, inv.customerId, inv.customerEmail);
  await ctx.notifier.enqueue({
    key: `action_required:${inv.id}`,
    channel: 'email',
    template: 'action_required',
    to: email,
    ...actionRequiredEmail(ctx.brand, { amount: inv.amountDue, currency: inv.currency, url: inv.hostedInvoiceUrl }),
  });
  if (inv.billingReason === 'subscription_create') return done('action_required_notified');
  const existing = await ctx.repo.getDunningCase(inv.id);
  if (!existing) {
    // The 3DS email counts as the first notice; later reminders follow the normal schedule.
    const c = newCase(ctx, inv, email, userId ?? inv.userId);
    c.actionRequired = true;
    c.reminderStep = 1;
    const days = ctx.cfg.DUNNING_SCHEDULE_DAYS[1];
    c.nextReminderAt = days === undefined ? null : new Date(c.startedAt.getTime() + days * DAY);
    await ctx.repo.saveDunningCase(c);
  } else if (existing.status === 'open') {
    await ctx.repo.saveDunningCase({ ...existing, actionRequired: true, hostedInvoiceUrl: inv.hostedInvoiceUrl });
  }
  return done('action_required_notified');
}

async function onInvoicePaid(ctx: Ctx, raw: Obj): Promise<ProcessResult> {
  const inv: InvoiceView = invoiceView(raw as Stripe.Invoice);
  const c = await ctx.repo.getDunningCase(inv.id);
  if (!c || c.status !== 'open') return done(inv.subscriptionId ? 'invoice_paid' : 'invoice_paid_non_subscription');
  const amount = inv.amountPaid || c.amountDue;
  await closeCase(ctx, c, 'recovered', 'paid', amount);
  await ctx.notifier.enqueue({
    key: `recovered:${inv.id}`,
    channel: 'email',
    template: 'payment_recovered',
    to: c.email,
    ...paymentRecoveredEmail(ctx.brand, { amount, currency: c.currency }),
  });
  const days = Math.max(0, Math.round((ctx.now().getTime() - c.startedAt.getTime()) / DAY));
  await ctx.notifier.enqueue({
    key: `team:recovered:${inv.id}`,
    channel: 'team',
    template: 'team_recovered',
    subject: 'Payment recovered',
    text: teamMessages.recovered({ email: c.email, amount, currency: c.currency, days }),
  });
  return done('dunning_recovered');
}

async function onInvoiceClosed(ctx: Ctx, raw: Obj, why: 'voided' | 'uncollectible'): Promise<ProcessResult> {
  const c = await ctx.repo.getDunningCase(raw.id);
  if (!c || c.status !== 'open') return { status: 'ignored', outcome: 'no_open_dunning_case' };
  await closeCase(ctx, c, 'lost', why);
  return done(`dunning_lost:${why}`);
}

/**
 * When a customer with an unpaid invoice saves a new default card (billing portal, hosted invoice
 * page), retry the open invoices right away instead of waiting days for Stripe's next retry.
 */
async function onCustomerUpdated(ctx: Ctx, cust: Obj, previous: Obj | undefined): Promise<ProcessResult> {
  const known = await ctx.repo.getCustomerByStripeId(cust.id);
  if (known && cust.email && cust.email !== known.email) await ctx.repo.upsertCustomer({ ...known, email: cust.email });

  const newPm = idOf(cust.invoice_settings?.default_payment_method ?? null);
  const pmChanged = previous && 'invoice_settings' in previous && newPm && idOf(previous.invoice_settings?.default_payment_method ?? null) !== newPm;
  if (!pmChanged) return done(known ? 'customer_synced' : 'customer_unknown');
  if (!ctx.cfg.RETRY_ON_CARD_UPDATE || !ctx.stripe) return done('payment_method_updated');

  const open = await ctx.repo.listDunningCases({ status: 'open', customerId: cust.id });
  let retried = 0;
  for (const c of open) {
    try {
      await ctx.stripe.invoices.pay(c.invoiceId, {}, { idempotencyKey: `retry-on-card-update:${c.invoiceId}:${newPm}` });
      retried++;
    } catch (err) {
      // A decline here is normal; Stripe sends invoice.payment_failed and dunning continues.
      ctx.log.info('retry after card update did not succeed', { invoice: c.invoiceId, error: errMessage(err) });
    }
  }
  return done(`payment_method_updated:retried_${retried}_of_${open.length}`);
}

async function onDispute(ctx: Ctx, d: Obj): Promise<ProcessResult> {
  await ctx.notifier.enqueue({
    key: `team:dispute:${d.id}`,
    channel: 'team',
    template: 'team_dispute',
    subject: 'Dispute opened',
    text: teamMessages.dispute({ amount: d.amount ?? 0, currency: d.currency ?? 'usd', reason: d.reason ?? 'unknown', chargeId: idOf(d.charge) ?? d.id, mode: ctx.cfg.stripeMode }),
  });
  return done('dispute_alerted');
}

/** Re-runs a stored (or freshly fetched) event, e.g. after fixing a bug that made it fail. */
export async function replayEvent(ctx: Ctx, eventId: string): Promise<ProcessResult & { source: string }> {
  const stored = await ctx.repo.getEvent(eventId);
  let event = stored?.payload as Stripe.Event | undefined;
  let source = 'database';
  if (!event) {
    if (!ctx.stripe) throw new Error(`event ${eventId} not stored and STRIPE_SECRET_KEY not set`);
    event = await ctx.stripe.events.retrieve(eventId);
    source = 'stripe';
  }
  await ctx.repo.claimEvent({ id: event.id, type: event.type, created: event.created, livemode: event.livemode, payload: event }, 60_000);
  try {
    const r = await processEvent(ctx, event);
    await ctx.repo.finishEvent(event.id, r.status, r.outcome);
    await flushQuietly(ctx);
    return { ...r, source };
  } catch (err) {
    await ctx.repo.finishEvent(event.id, 'failed', 'error', errMessage(err));
    throw err;
  }
}
