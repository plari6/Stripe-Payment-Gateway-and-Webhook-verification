import type Stripe from 'stripe';
import type { SubscriptionItemRecord, SubscriptionRecord, SubscriptionStatus } from '../types.ts';

const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

export function idOf(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null;
  return typeof ref === 'string' ? ref : ref.id;
}

const toDate = (s: number | null | undefined): Date | null => (typeof s === 'number' && s > 0 ? new Date(s * 1000) : null);

/** Per-month factor for a billing interval. */
export function monthlyFactor(interval: string | null, intervalCount = 1): number {
  const n = intervalCount > 0 ? intervalCount : 1;
  switch (interval) {
    case 'day':
      return 365 / 12 / n;
    case 'week':
      return 52 / 12 / n;
    case 'month':
      return 1 / n;
    case 'year':
      return 1 / 12 / n;
    default:
      return 0;
  }
}

export function formatMoney(amount: number, currency: string): string {
  const cur = currency.toUpperCase();
  const value = ZERO_DECIMAL.has(currency.toLowerCase()) ? amount : amount / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(value);
  } catch {
    return `${value.toFixed(2)} ${cur}`;
  }
}

// Loose views of Stripe objects: fields moved between API versions, so both shapes are read.
type LooseItem = {
  price?: {
    id: string;
    lookup_key?: string | null;
    unit_amount?: number | null;
    currency?: string;
    recurring?: { interval?: string; interval_count?: number } | null;
    product?: unknown;
  };
  plan?: { id: string; amount?: number | null; currency?: string; interval?: string; interval_count?: number; product?: unknown } | null;
  quantity?: number | null;
  current_period_end?: number;
};

type LooseSubscription = {
  id: string;
  customer: string | { id: string };
  status: string;
  metadata?: Record<string, string> | null;
  items?: { data?: LooseItem[] };
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  canceled_at?: number | null;
  ended_at?: number | null;
  trial_end?: number | null;
  currency?: string;
  cancellation_details?: { feedback?: string | null; reason?: string | null; comment?: string | null } | null;
};

function normalizeItem(item: LooseItem, fallbackCurrency: string): SubscriptionItemRecord {
  const price = item.price;
  const plan = item.plan;
  return {
    priceId: price?.id ?? plan?.id ?? 'unknown',
    lookupKey: price?.lookup_key ?? null,
    productId: idOf((price?.product ?? plan?.product ?? null) as string | { id: string } | null),
    quantity: item.quantity ?? 1,
    unitAmount: price?.unit_amount ?? plan?.amount ?? null,
    currency: (price?.currency ?? plan?.currency ?? fallbackCurrency).toLowerCase(),
    interval: price?.recurring?.interval ?? plan?.interval ?? null,
    intervalCount: price?.recurring?.interval_count ?? plan?.interval_count ?? 1,
  };
}

export function computeMrr(items: SubscriptionItemRecord[]): number {
  let total = 0;
  for (const it of items) {
    if (it.unitAmount == null) continue; // metered / tiered prices have no flat unit amount
    total += it.unitAmount * it.quantity * monthlyFactor(it.interval, it.intervalCount);
  }
  return Math.round(total);
}

/**
 * Converts a Stripe Subscription (any API version) into the stored record.
 * `planKeyFor` maps a price lookup key / price id to a plan key from config/plans.json.
 */
export function normalizeSubscription(
  raw: Stripe.Subscription | LooseSubscription,
  sourceTime: number,
  planKeyFor: (item: SubscriptionItemRecord) => string | null = (i) => i.lookupKey,
): SubscriptionRecord {
  const sub = raw as LooseSubscription;
  const currency = (sub.currency ?? 'usd').toLowerCase();
  const rawItems = sub.items?.data ?? [];
  const items = rawItems.map((i) => normalizeItem(i, currency));
  // API 2025-03-31+ moved current_period_end onto each item; older versions keep it on the subscription.
  const periodEnds = rawItems.map((i) => i.current_period_end).filter((n): n is number => typeof n === 'number');
  const periodEnd = sub.current_period_end ?? (periodEnds.length ? Math.max(...periodEnds) : null);
  const metaPlan = sub.metadata?.plan ?? null;
  const firstItem = items[0];
  const details = sub.cancellation_details;
  return {
    stripeSubscriptionId: sub.id,
    stripeCustomerId: idOf(sub.customer) ?? 'unknown',
    userId: sub.metadata?.userId ?? null,
    status: sub.status as SubscriptionStatus,
    planKey: (firstItem ? planKeyFor(firstItem) : null) ?? metaPlan,
    items,
    currency: firstItem?.currency ?? currency,
    mrr: computeMrr(items),
    currentPeriodEnd: toDate(periodEnd),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end) || Boolean(sub.cancel_at),
    cancelAt: toDate(sub.cancel_at),
    canceledAt: toDate(sub.canceled_at),
    endedAt: toDate(sub.ended_at),
    trialEnd: toDate(sub.trial_end),
    cancellationReason: details ? (details.feedback ?? details.reason ?? null) : null,
    pastDueSince: null,
    sourceTime,
    updatedAt: new Date(),
  };
}

type LooseInvoice = {
  id: string;
  customer: string | { id: string } | null;
  customer_email?: string | null;
  subscription?: string | { id: string } | null;
  parent?: { subscription_details?: { subscription?: string | { id: string } | null; metadata?: Record<string, string> | null } | null } | null;
  subscription_details?: { metadata?: Record<string, string> | null } | null;
  amount_due?: number;
  amount_remaining?: number;
  amount_paid?: number;
  currency?: string;
  hosted_invoice_url?: string | null;
  attempt_count?: number;
  next_payment_attempt?: number | null;
  billing_reason?: string | null;
  status?: string | null;
  last_finalization_error?: { message?: string; code?: string } | null;
};

export interface InvoiceView {
  id: string;
  customerId: string | null;
  customerEmail: string | null;
  subscriptionId: string | null;
  userId: string | null;
  amountDue: number;
  amountPaid: number;
  currency: string;
  hostedInvoiceUrl: string | null;
  attemptCount: number;
  nextPaymentAttempt: Date | null;
  billingReason: string | null;
  status: string | null;
}

export function invoiceView(raw: Stripe.Invoice | LooseInvoice): InvoiceView {
  const inv = raw as LooseInvoice;
  const sd = inv.parent?.subscription_details;
  const meta = sd?.metadata ?? inv.subscription_details?.metadata ?? null;
  return {
    id: inv.id,
    customerId: idOf(inv.customer),
    customerEmail: inv.customer_email ?? null,
    subscriptionId: idOf(sd?.subscription ?? inv.subscription ?? null),
    userId: meta?.userId ?? null,
    amountDue: inv.amount_remaining ?? inv.amount_due ?? 0,
    amountPaid: inv.amount_paid ?? 0,
    currency: (inv.currency ?? 'usd').toLowerCase(),
    hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
    attemptCount: inv.attempt_count ?? 0,
    nextPaymentAttempt: toDate(inv.next_payment_attempt),
    billingReason: inv.billing_reason ?? null,
    status: inv.status ?? null,
  };
}
