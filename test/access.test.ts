import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAccess, pickSubscription } from '../src/billing/access.ts';
import type { SubscriptionRecord } from '../src/types.ts';

const now = new Date('2026-06-15T12:00:00Z');
const day = 86_400_000;

function sub(p: Partial<SubscriptionRecord>): SubscriptionRecord {
  return {
    stripeSubscriptionId: 'sub_1',
    stripeCustomerId: 'cus_1',
    userId: 'u1',
    status: 'active',
    planKey: 'pro-monthly',
    items: [],
    currency: 'usd',
    mrr: 9900,
    currentPeriodEnd: new Date(now.getTime() + 10 * day),
    cancelAtPeriodEnd: false,
    cancelAt: null,
    canceledAt: null,
    endedAt: null,
    trialEnd: null,
    cancellationReason: null,
    pastDueSince: null,
    sourceTime: 1,
    updatedAt: now,
    ...p,
  };
}

test('access matrix', () => {
  const cases: Array<[Partial<SubscriptionRecord> | null, boolean, string]> = [
    [null, false, 'no_subscription'],
    [{ status: 'active' }, true, 'active'],
    [{ status: 'active', cancelAtPeriodEnd: true }, true, 'canceling'],
    [{ status: 'trialing' }, true, 'trialing'],
    [{ status: 'past_due', pastDueSince: new Date(now.getTime() - 2 * day) }, true, 'grace_period'],
    [{ status: 'past_due', pastDueSince: new Date(now.getTime() - 8 * day) }, false, 'past_due_grace_expired'],
    [{ status: 'unpaid' }, false, 'payment_required'],
    [{ status: 'incomplete' }, false, 'payment_required'],
    [{ status: 'paused' }, false, 'paused'],
    [{ status: 'canceled' }, false, 'canceled'],
    [{ status: 'incomplete_expired' }, false, 'canceled'],
  ];
  for (const [p, has, reason] of cases) {
    const d = decideAccess('u1', p ? sub(p) : null, null, 7, now);
    assert.equal(d.hasAccess, has, `${JSON.stringify(p)} hasAccess`);
    assert.equal(d.reason, reason, `${JSON.stringify(p)} reason`);
  }
});

test('grace period starts at the dunning case and exposes the pay link', () => {
  const d = decideAccess(
    'u1',
    sub({ status: 'past_due', pastDueSince: new Date(now.getTime() - 30 * day) }),
    { startedAt: new Date(now.getTime() - 1 * day), hostedInvoiceUrl: 'https://invoice.stripe.com/i/x' } as never,
    7,
    now,
  );
  assert.equal(d.hasAccess, true);
  assert.equal(d.graceUntil, new Date(now.getTime() + 6 * day).toISOString());
  assert.equal(d.updatePaymentUrl, 'https://invoice.stripe.com/i/x');
});

test('picks the live subscription over older canceled ones', () => {
  const picked = pickSubscription([
    sub({ stripeSubscriptionId: 'old', status: 'canceled', sourceTime: 99 }),
    sub({ stripeSubscriptionId: 'new', status: 'active', sourceTime: 10 }),
  ]);
  assert.equal(picked?.stripeSubscriptionId, 'new');
  assert.equal(pickSubscription([]), null);
});
