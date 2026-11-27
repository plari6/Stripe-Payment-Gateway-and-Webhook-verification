import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { createCheckout, createPortal } from '../src/billing/checkout.ts';
import { AppError } from '../src/context.ts';
import { flushEvents, makeKit, subscribe } from './helpers.ts';

const lastCall = (calls: Array<{ method: string; args: unknown[] }>, method: string) => calls.filter((c) => c.method === method).at(-1)!;

test('creates a subscription Checkout Session from the plan catalog only', async () => {
  const kit = await makeKit();
  const out = await createCheckout(kit.ctx, { userId: 'u1', email: ' Ana@Example.com ', plan: 'pro-monthly' });
  assert.match(out.url, /\/demo\/checkout\/cs_test_/);
  assert.equal(out.trialDays, 14);
  const [params, opts] = lastCall(kit.fake.calls, 'checkout.sessions.create').args as [Stripe.Checkout.SessionCreateParams, Stripe.RequestOptions];
  assert.equal(params.mode, 'subscription');
  assert.equal(params.client_reference_id, 'u1');
  assert.equal(params.customer, out.customerId);
  assert.deepEqual(params.metadata, { userId: 'u1', plan: 'pro-monthly' });
  assert.deepEqual(params.subscription_data?.metadata, { userId: 'u1', plan: 'pro-monthly' });
  assert.equal(params.subscription_data?.trial_period_days, 14);
  assert.equal(params.line_items?.[0]?.price?.startsWith('price_'), true);
  assert.match(params.success_url!, /\{CHECKOUT_SESSION_ID\}/);
  assert.match(opts.idempotencyKey!, /^checkout-[0-9a-f]{40}$/);
  const customer = await kit.ctx.repo.getCustomerByUserId('u1');
  assert.equal(customer?.email, 'ana@example.com', 'email is normalised');
});

test('double click returns the same session; the Stripe customer is created once', async () => {
  const kit = await makeKit();
  const a = await createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'starter-monthly' });
  const b = await createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'starter-monthly' });
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(kit.fake.calls.filter((c) => c.method === 'customers.create').length, 1);
});

test('rejects unknown plans, bad input and users who already subscribe', async () => {
  const kit = await makeKit();
  await assert.rejects(createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'enterprise-free' }), (e: AppError) => e.status === 400 && e.code === 'unknown_plan');
  await assert.rejects(createCheckout(kit.ctx, { userId: 'u1', email: 'nope', plan: 'pro-monthly' }), (e: AppError) => e.code === 'invalid_email');
  await assert.rejects(createCheckout(kit.ctx, { userId: '', email: 'a@b.co', plan: 'pro-monthly' }), (e: AppError) => e.code === 'invalid_user');
  await assert.rejects(createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'pro-monthly', quantity: 0 }), (e: AppError) => e.code === 'invalid_quantity');

  await subscribe(kit, 'pro-monthly', 'u2', 'b@b.co');
  await assert.rejects(createCheckout(kit.ctx, { userId: 'u2', email: 'b@b.co', plan: 'pro-yearly' }), (e: AppError) => e.status === 409 && e.code === 'already_subscribed');
});

test('the free trial is given once per user', async () => {
  const kit = await makeKit();
  const { subscriptionId } = await subscribe(kit, 'pro-monthly', 'u1', 'a@b.co');
  assert.equal((await kit.ctx.repo.getCustomerByUserId('u1'))?.trialUsed, true);
  kit.fake.cancel(subscriptionId);
  await flushEvents(kit);
  const again = await createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'pro-monthly' });
  assert.equal(again.trialDays, 0);
  const [params] = lastCall(kit.fake.calls, 'checkout.sessions.create').args as [Stripe.Checkout.SessionCreateParams];
  assert.equal(params.subscription_data?.trial_period_days, undefined);
});

test('automatic tax adds the required address collection settings', async () => {
  const kit = await makeKit({ STRIPE_AUTOMATIC_TAX: true });
  await createCheckout(kit.ctx, { userId: 'u1', email: 'a@b.co', plan: 'pro-monthly' });
  const [params] = lastCall(kit.fake.calls, 'checkout.sessions.create').args as [Stripe.Checkout.SessionCreateParams];
  assert.deepEqual(params.automatic_tax, { enabled: true });
  assert.deepEqual(params.customer_update, { address: 'auto', name: 'auto' });
});

test('billing portal requires a known customer', async () => {
  const kit = await makeKit();
  await assert.rejects(createPortal(kit.ctx, 'ghost'), (e: AppError) => e.status === 404);
  await subscribe(kit);
  const { url } = await createPortal(kit.ctx, 'user_1');
  assert.match(url, /\/demo\/portal\/cus_/);
});
