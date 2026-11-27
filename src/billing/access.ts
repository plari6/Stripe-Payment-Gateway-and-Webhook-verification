import type { Ctx } from '../context.ts';
import type { AccessDecision, DunningCase, SubscriptionRecord, SubscriptionStatus } from '../types.ts';

const DAY = 86_400_000;

// Which subscription wins when a user has several (e.g. an old canceled one and a new active one).
const PRIORITY: Record<SubscriptionStatus, number> = {
  active: 0,
  trialing: 1,
  past_due: 2,
  paused: 3,
  unpaid: 4,
  incomplete: 5,
  canceled: 6,
  incomplete_expired: 7,
};

export function pickSubscription(subs: SubscriptionRecord[]): SubscriptionRecord | null {
  return [...subs].sort((a, b) => PRIORITY[a.status] - PRIORITY[b.status] || b.sourceTime - a.sourceTime)[0] ?? null;
}

/**
 * Entitlement rules (the one place the SaaS app asks "may this user use the paid product?"):
 * - active / trialing                     -> access
 * - active with a scheduled cancellation  -> access until the period ends ("canceling")
 * - past_due inside GRACE_DAYS            -> access + a link to fix payment ("grace_period")
 * - past_due after grace, unpaid, incomplete -> no access ("payment_required")
 * - paused / canceled / none              -> no access
 */
export function decideAccess(
  userId: string,
  sub: SubscriptionRecord | null,
  openCase: DunningCase | null,
  graceDays: number,
  now: Date,
): AccessDecision {
  const base = {
    userId,
    plan: sub?.planKey ?? null,
    status: sub?.status ?? null,
    subscriptionId: sub?.stripeSubscriptionId ?? null,
    currentPeriodEnd: sub?.currentPeriodEnd?.toISOString() ?? null,
    graceUntil: null as string | null,
    updatePaymentUrl: openCase?.hostedInvoiceUrl ?? null,
  };
  if (!sub) return { ...base, hasAccess: false, reason: 'no_subscription' };
  switch (sub.status) {
    case 'active':
      return { ...base, hasAccess: true, reason: sub.cancelAtPeriodEnd ? 'canceling' : 'active' };
    case 'trialing':
      return { ...base, hasAccess: true, reason: 'trialing' };
    case 'past_due': {
      const start = openCase?.startedAt ?? sub.pastDueSince ?? sub.updatedAt;
      const graceUntil = new Date(start.getTime() + graceDays * DAY);
      const inGrace = now < graceUntil;
      return { ...base, graceUntil: graceUntil.toISOString(), hasAccess: inGrace, reason: inGrace ? 'grace_period' : 'past_due_grace_expired' };
    }
    case 'unpaid':
    case 'incomplete':
      return { ...base, hasAccess: false, reason: 'payment_required' };
    case 'paused':
      return { ...base, hasAccess: false, reason: 'paused' };
    default:
      return { ...base, hasAccess: false, reason: 'canceled' };
  }
}

export async function getAccess(ctx: Ctx, userId: string): Promise<AccessDecision> {
  const customer = await ctx.repo.getCustomerByUserId(userId);
  const subs = await ctx.repo.listSubscriptionsForUser(userId, customer?.stripeCustomerId);
  const sub = pickSubscription(subs);
  let openCase: DunningCase | null = null;
  if (sub) {
    const cases = await ctx.repo.listDunningCases({ status: 'open', subscriptionId: sub.stripeSubscriptionId });
    openCase = cases[0] ?? null;
  }
  return decideAccess(userId, sub, openCase, ctx.cfg.GRACE_DAYS, ctx.now());
}
