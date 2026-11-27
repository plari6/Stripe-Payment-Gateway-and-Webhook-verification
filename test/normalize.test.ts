import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeMrr, formatMoney, invoiceView, monthlyFactor, normalizeSubscription } from '../src/stripe/normalize.ts';

test('reads the 2025+ subscription shape (period end on items)', () => {
  const rec = normalizeSubscription(
    {
      id: 'sub_1',
      customer: 'cus_1',
      status: 'active',
      currency: 'usd',
      metadata: { userId: 'u1', plan: 'pro-monthly' },
      cancel_at_period_end: false,
      cancel_at: 1_900_000_000,
      items: { data: [{ price: { id: 'price_1', lookup_key: 'pro-monthly', unit_amount: 9900, currency: 'usd', recurring: { interval: 'month', interval_count: 1 }, product: 'prod_1' }, quantity: 2, current_period_end: 1_800_000_000 }] },
    },
    100,
  );
  assert.equal(rec.userId, 'u1');
  assert.equal(rec.planKey, 'pro-monthly');
  assert.equal(rec.mrr, 19800);
  assert.equal(rec.currentPeriodEnd?.getTime(), 1_800_000_000_000);
  assert.equal(rec.cancelAtPeriodEnd, true, 'cancel_at counts as a scheduled cancellation');
  assert.equal(rec.items[0]?.productId, 'prod_1');
  assert.equal(rec.sourceTime, 100);
});

test('reads the legacy shape (period end on subscription, plan object, expanded customer)', () => {
  const rec = normalizeSubscription(
    {
      id: 'sub_2',
      customer: { id: 'cus_2' },
      status: 'past_due',
      current_period_end: 1_700_000_000,
      items: { data: [{ plan: { id: 'plan_old', amount: 120000, currency: 'EUR', interval: 'year', interval_count: 1, product: 'prod_x' }, quantity: 1 }] },
      cancellation_details: { feedback: 'too_expensive', reason: 'cancellation_requested' },
    },
    5,
    () => null,
  );
  assert.equal(rec.stripeCustomerId, 'cus_2');
  assert.equal(rec.currency, 'eur');
  assert.equal(rec.mrr, 10000);
  assert.equal(rec.currentPeriodEnd?.getTime(), 1_700_000_000_000);
  assert.equal(rec.cancellationReason, 'too_expensive');
  assert.equal(rec.planKey, null);
});

test('monthly factors and MRR skip metered prices', () => {
  assert.equal(monthlyFactor('year'), 1 / 12);
  assert.equal(monthlyFactor('month', 3), 1 / 3);
  assert.ok(Math.abs(monthlyFactor('week') - 52 / 12) < 1e-9);
  assert.equal(monthlyFactor(null), 0);
  const base = { priceId: 'p', lookupKey: null, productId: null, currency: 'usd', intervalCount: 1 };
  assert.equal(computeMrr([{ ...base, unitAmount: 1000, quantity: 3, interval: 'month' }, { ...base, unitAmount: null, quantity: 1, interval: 'month' }]), 3000);
});

test('invoice view finds the subscription in parent.subscription_details (new) or subscription (old)', () => {
  const v = invoiceView({
    id: 'in_1',
    customer: 'cus_1',
    amount_due: 5000,
    amount_remaining: 4000,
    currency: 'USD',
    attempt_count: 2,
    next_payment_attempt: 1_800_000_000,
    billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: 'sub_new', metadata: { userId: 'u9' } } },
  });
  assert.equal(v.subscriptionId, 'sub_new');
  assert.equal(v.userId, 'u9');
  assert.equal(v.amountDue, 4000, 'uses amount_remaining when present');
  assert.equal(v.currency, 'usd');
  assert.equal(v.nextPaymentAttempt?.getTime(), 1_800_000_000_000);
  assert.equal(invoiceView({ id: 'in_2', customer: 'cus_1', subscription: 'sub_old' }).subscriptionId, 'sub_old');
});

test('formats money with zero-decimal currencies', () => {
  assert.equal(formatMoney(9900, 'usd'), '$99.00');
  assert.equal(formatMoney(5000, 'jpy'), '¥5,000');
});
