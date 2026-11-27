import type { Ctx } from '../context.ts';
import type { SubscriptionStatus } from '../types.ts';
import { formatMoney, normalizeSubscription } from '../stripe/normalize.ts';
import { requireStripe } from '../context.ts';

type ByCurrency = Record<string, number>;
const add = (m: ByCurrency, cur: string, v: number) => {
  m[cur] = (m[cur] ?? 0) + v;
};

export interface BillingReport {
  generatedAt: string;
  windowDays: number;
  subscriptions: Partial<Record<SubscriptionStatus, number>>;
  mrr: ByCurrency;
  trialPipelineMrr: ByCurrency;
  atRiskMrr: ByCurrency;
  scheduledCancellations: number;
  dunning: {
    open: number;
    openAmount: ByCurrency;
    recovered: number;
    recoveredAmount: ByCurrency;
    lost: number;
    lostAmount: ByCurrency;
    recoveryRate: number | null;
    medianDaysToRecover: number | null;
  };
  churned: { count: number; mrr: ByCurrency };
}

export async function buildReport(ctx: Ctx, windowDays = 30): Promise<BillingReport> {
  const now = ctx.now();
  const since = new Date(now.getTime() - windowDays * 86_400_000);
  const subs = await ctx.repo.listSubscriptions();
  const r: BillingReport = {
    generatedAt: now.toISOString(),
    windowDays,
    subscriptions: {},
    mrr: {},
    trialPipelineMrr: {},
    atRiskMrr: {},
    scheduledCancellations: 0,
    dunning: { open: 0, openAmount: {}, recovered: 0, recoveredAmount: {}, lost: 0, lostAmount: {}, recoveryRate: null, medianDaysToRecover: null },
    churned: { count: 0, mrr: {} },
  };
  for (const s of subs) {
    r.subscriptions[s.status] = (r.subscriptions[s.status] ?? 0) + 1;
    if (s.status === 'active' || s.status === 'past_due') add(r.mrr, s.currency, s.mrr);
    if (s.status === 'trialing') add(r.trialPipelineMrr, s.currency, s.mrr);
    const canceling = s.cancelAtPeriodEnd && (s.status === 'active' || s.status === 'trialing');
    if (canceling) r.scheduledCancellations++;
    if (s.status === 'past_due' || s.status === 'unpaid' || canceling) add(r.atRiskMrr, s.currency, s.mrr);
    const endedAt = s.endedAt ?? s.canceledAt;
    if (s.status === 'canceled' && endedAt && endedAt >= since) {
      r.churned.count++;
      add(r.churned.mrr, s.currency, s.mrr);
    }
  }
  const cases = await ctx.repo.listDunningCases({ since });
  const openAll = await ctx.repo.listDunningCases({ status: 'open' });
  r.dunning.open = openAll.length;
  for (const c of openAll) add(r.dunning.openAmount, c.currency, c.amountDue);
  const recoverDays: number[] = [];
  for (const c of cases) {
    if (!c.resolvedAt || c.resolvedAt < since) continue;
    if (c.status === 'recovered') {
      r.dunning.recovered++;
      add(r.dunning.recoveredAmount, c.currency, c.recoveredAmount);
      recoverDays.push((c.resolvedAt.getTime() - c.startedAt.getTime()) / 86_400_000);
    } else if (c.status === 'lost') {
      r.dunning.lost++;
      add(r.dunning.lostAmount, c.currency, c.amountDue);
    }
  }
  const closed = r.dunning.recovered + r.dunning.lost;
  r.dunning.recoveryRate = closed ? r.dunning.recovered / closed : null;
  if (recoverDays.length) {
    recoverDays.sort((a, b) => a - b);
    r.dunning.medianDaysToRecover = Math.round(recoverDays[Math.floor(recoverDays.length / 2)]! * 10) / 10;
  }
  return r;
}

const money = (m: ByCurrency) => (Object.keys(m).length ? Object.entries(m).map(([c, v]) => formatMoney(v, c)).join(' + ') : formatMoney(0, 'usd'));

export function formatReport(r: BillingReport): string {
  const statuses = Object.entries(r.subscriptions).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const rate = r.dunning.recoveryRate === null ? 'n/a' : `${Math.round(r.dunning.recoveryRate * 100)}%`;
  return [
    `Billing report (${r.generatedAt.slice(0, 10)}, last ${r.windowDays} days)`,
    `  Subscriptions        ${statuses}`,
    `  MRR                  ${money(r.mrr)}   (ARR ${money(Object.fromEntries(Object.entries(r.mrr).map(([c, v]) => [c, v * 12])))})`,
    `  Trial pipeline MRR   ${money(r.trialPipelineMrr)}`,
    `  At-risk MRR          ${money(r.atRiskMrr)}   (past due + ${r.scheduledCancellations} scheduled cancellations)`,
    `  Open dunning         ${r.dunning.open} invoices, ${money(r.dunning.openAmount)} outstanding`,
    `  Recovered            ${r.dunning.recovered} invoices, ${money(r.dunning.recoveredAmount)}${r.dunning.medianDaysToRecover !== null ? ` (median ${r.dunning.medianDaysToRecover} days)` : ''}`,
    `  Lost to non-payment  ${r.dunning.lost} invoices, ${money(r.dunning.lostAmount)}`,
    `  Recovery rate        ${rate}`,
    `  Churned              ${r.churned.count} subscriptions, ${money(r.churned.mrr)} MRR`,
  ].join('\n');
}

/** Pulls every subscription from Stripe and repairs the local copy (missed webhooks, new deploys). */
export async function reconcile(ctx: Ctx, opts: { dryRun?: boolean } = {}): Promise<{ scanned: number; created: number; updated: number; unchanged: number }> {
  const stripe = requireStripe(ctx);
  const out = { scanned: 0, created: 0, updated: 0, unchanged: 0 };
  const sourceTime = Math.floor(ctx.now().getTime() / 1000);
  for await (const raw of stripe.subscriptions.list({ status: 'all', limit: 100 })) {
    out.scanned++;
    const rec = normalizeSubscription(raw, sourceTime, ctx.catalog.planKeyFor);
    const prev = await ctx.repo.getSubscription(rec.stripeSubscriptionId);
    const customer = await ctx.repo.getCustomerByStripeId(rec.stripeCustomerId);
    rec.userId = rec.userId ?? prev?.userId ?? customer?.userId ?? null;
    rec.pastDueSince = rec.status === 'past_due' ? (prev?.pastDueSince ?? ctx.now()) : null;
    const changed = !prev || prev.status !== rec.status || prev.cancelAtPeriodEnd !== rec.cancelAtPeriodEnd || prev.mrr !== rec.mrr || prev.planKey !== rec.planKey;
    if (!prev) out.created++;
    else if (changed) out.updated++;
    else out.unchanged++;
    if (!opts.dryRun && (changed || !prev)) await ctx.repo.applySubscription(rec);
  }
  return out;
}
