import type { Ctx } from '../context.ts';
import type { DunningCase } from '../types.ts';
import type { InvoiceView } from '../stripe/normalize.ts';
import { absoluteUrl } from '../config.ts';
import { paymentFailedEmail, teamMessages } from '../notify/templates.ts';

const DAY = 86_400_000;

export function graceUntil(ctx: Ctx, c: Pick<DunningCase, 'startedAt'>): Date {
  return new Date(c.startedAt.getTime() + ctx.cfg.GRACE_DAYS * DAY);
}

function reminderAt(ctx: Ctx, c: Pick<DunningCase, 'startedAt'>, step: number): Date | null {
  const days = ctx.cfg.DUNNING_SCHEDULE_DAYS[step];
  return days === undefined ? null : new Date(c.startedAt.getTime() + days * DAY);
}

export function newCase(ctx: Ctx, inv: InvoiceView, email: string | null, userId: string | null): DunningCase {
  const now = ctx.now();
  const c: DunningCase = {
    invoiceId: inv.id,
    stripeSubscriptionId: inv.subscriptionId,
    stripeCustomerId: inv.customerId ?? 'unknown',
    userId,
    email,
    amountDue: inv.amountDue,
    currency: inv.currency,
    hostedInvoiceUrl: inv.hostedInvoiceUrl,
    attemptCount: inv.attemptCount,
    nextPaymentAttempt: inv.nextPaymentAttempt,
    lastFailureMessage: null,
    lastFailureCode: null,
    status: 'open',
    reminderStep: 0,
    nextReminderAt: now,
    remindersSent: 0,
    actionRequired: false,
    startedAt: now,
    resolvedAt: null,
    recoveredAmount: 0,
    resolution: null,
    updatedAt: now,
  };
  return c;
}

/** Queues the reminder email for the case's current step and moves the case to the next step. */
export async function sendReminder(ctx: Ctx, c: DunningCase): Promise<DunningCase> {
  const steps = ctx.cfg.DUNNING_SCHEDULE_DAYS;
  const step = c.reminderStep;
  // Nothing left to send, or access already ended: a 'final notice' after the deadline would be wrong.
  if (step >= steps.length || ctx.now() >= graceUntil(ctx, c)) {
    const stopped = { ...c, nextReminderAt: null };
    await ctx.repo.saveDunningCase(stopped);
    return stopped;
  }
  const email = paymentFailedEmail(ctx.brand, {
    amount: c.amountDue,
    currency: c.currency,
    updateUrl: c.hostedInvoiceUrl ?? absoluteUrl(ctx.cfg, ctx.cfg.PORTAL_RETURN_PATH),
    nextAttempt: c.nextPaymentAttempt,
    graceUntil: graceUntil(ctx, c),
    failureMessage: c.lastFailureMessage,
    step,
    totalSteps: steps.length,
  });
  const queued = await ctx.notifier.enqueue({
    key: `dunning:${c.invoiceId}:step:${step}`,
    channel: 'email',
    template: step === 0 ? 'payment_failed' : step === steps.length - 1 ? 'final_notice' : 'payment_reminder',
    to: c.email,
    ...email,
  });
  const next: DunningCase = {
    ...c,
    reminderStep: step + 1,
    remindersSent: c.remindersSent + (queued ? 1 : 0),
    nextReminderAt: reminderAt(ctx, c, step + 1),
  };
  await ctx.repo.saveDunningCase(next);
  return next;
}

/** One scheduler tick: send due dunning reminders, then deliver queued notifications. */
export async function runDunning(ctx: Ctx): Promise<{ reminders: number; sent: number; failed: number; retrying: number }> {
  const due = await ctx.repo.listDueReminders(ctx.now());
  let reminders = 0;
  for (const c of due) {
    // Re-read: the case may have been recovered by a webhook since the query.
    const fresh = await ctx.repo.getDunningCase(c.invoiceId);
    if (!fresh || fresh.status !== 'open') continue;
    await sendReminder(ctx, fresh);
    reminders++;
  }
  const flushed = await ctx.notifier.flush(200);
  return { reminders, ...flushed };
}

export async function closeCase(ctx: Ctx, c: DunningCase, status: 'recovered' | 'lost', resolution: string, amount = 0): Promise<DunningCase> {
  const now = ctx.now();
  const closed: DunningCase = { ...c, status, resolution, resolvedAt: now, nextReminderAt: null, recoveredAmount: status === 'recovered' ? amount : 0 };
  await ctx.repo.saveDunningCase(closed);
  if (status === 'lost') {
    const sub = c.stripeSubscriptionId ? await ctx.repo.getSubscription(c.stripeSubscriptionId) : null;
    await ctx.notifier.enqueue({
      key: `team:lost:${c.invoiceId}`,
      channel: 'team',
      template: 'team_lost',
      subject: 'Customer lost to non-payment',
      text: teamMessages.lost({ email: c.email, amount: c.amountDue, currency: c.currency, mrr: sub?.mrr ?? 0 }),
    });
  }
  return closed;
}
