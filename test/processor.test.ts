import { test } from 'node:test';
import assert from 'node:assert/strict';
import { event, flushEvents, makeKit, post, subscribe } from './helpers.ts';
import { getAccess } from '../src/billing/access.ts';
import { runDunning } from '../src/billing/dunning.ts';
import { replayEvent } from '../src/billing/processor.ts';
import { buildReport } from '../src/billing/report.ts';
import { Notifier } from '../src/notify/dispatcher.ts';
import { silentLogger } from '../src/log.ts';
import type { Sender } from '../src/notify/channels.ts';

test('checkout links the user and grants access via webhooks', async () => {
  const kit = await makeKit();
  const { subscriptionId, customerId } = await subscribe(kit);
  const sub = await kit.ctx.repo.getSubscription(subscriptionId);
  assert.equal(sub?.userId, 'user_1');
  assert.equal(sub?.stripeCustomerId, customerId);
  assert.equal(sub?.planKey, 'pro-monthly');
  assert.equal(sub?.mrr, 9900);
  const access = await getAccess(kit.ctx, 'user_1');
  assert.equal(access.hasAccess, true);
  assert.equal(access.reason, 'trialing');
});

test('the same event delivered twice is processed once', async () => {
  const kit = await makeKit();
  await subscribe(kit);
  const ev = event('charge.dispute.created', { id: 'dp_1', amount: 9900, currency: 'usd', reason: 'fraudulent', charge: 'ch_1' }, { id: 'evt_dupe' });
  const first = await post(kit, ev);
  const second = await post(kit, ev);
  assert.equal(first.httpStatus, 200);
  assert.equal(first.body.outcome, 'dispute_alerted');
  assert.deepEqual(second.body, { received: true, duplicate: true });
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'team_dispute').length, 1);
});

test('concurrent duplicate gets 409 so Stripe retries later', async () => {
  const kit = await makeKit();
  const ev = { id: 'evt_busy', type: 'customer.updated', created: 1, livemode: false, payload: {} };
  assert.equal(await kit.repo.claimEvent(ev), 'claimed');
  const r = await post(kit, event('customer.updated', { id: 'cus_x' }, { id: 'evt_busy' }));
  assert.equal(r.httpStatus, 409);
});

test('out-of-order events never roll state back (payload mode)', async () => {
  const kit = await makeKit({ STRIPE_FETCH_LATEST: false });
  const base = { id: 'sub_ooo', customer: 'cus_ooo', currency: 'usd', items: { data: [] }, metadata: { userId: 'u_ooo' } };
  await post(kit, event('customer.subscription.updated', { ...base, status: 'active' }, { created: 2000 }));
  const stale = await post(kit, event('customer.subscription.updated', { ...base, status: 'past_due' }, { created: 1000 }));
  assert.equal(stale.body.outcome, 'stale_event_skipped');
  assert.equal((await kit.ctx.repo.getSubscription('sub_ooo'))?.status, 'active');
});

test('fetch-latest mode stores the current Stripe object, not the (old) payload', async () => {
  const kit = await makeKit();
  const { subscriptionId } = await subscribe(kit);
  // An old payload claiming "canceled" arrives late; Stripe says the subscription is still trialing.
  const r = await post(kit, event('customer.subscription.updated', { id: subscriptionId, customer: 'x', status: 'canceled', items: { data: [] } }));
  assert.equal(r.body.outcome, 'subscription_trialing');
});

test('test-mode events are ignored by a live-mode deployment', async () => {
  const kit = await makeKit({ stripeMode: 'live' });
  const r = await post(kit, event('customer.subscription.deleted', { id: 'sub_1' }, { livemode: false }));
  assert.equal(r.httpStatus, 200);
  assert.equal(r.body.ignored, 'livemode_mismatch');
  assert.equal((await kit.repo.listEvents()).length, 0, 'nothing stored or processed');
});

test('unhandled types are acknowledged and recorded as ignored', async () => {
  const kit = await makeKit();
  const r = await post(kit, event('product.created', { id: 'prod_1' }, { id: 'evt_ign' }));
  assert.equal(r.httpStatus, 200);
  assert.equal((await kit.repo.getEvent('evt_ign'))?.status, 'ignored');
});

test('a handler error returns 500 (Stripe retries) and the event can be replayed', async () => {
  const kit = await makeKit();
  const { subscriptionId } = await subscribe(kit);
  const realRetrieve = kit.fake.subscriptions.retrieve;
  kit.fake.subscriptions.retrieve = async () => {
    throw Object.assign(new Error('Stripe API unavailable'), { type: 'StripeAPIError' });
  };
  const ev = event('customer.subscription.updated', { id: subscriptionId, customer: 'x', status: 'active', items: { data: [] } }, { id: 'evt_fail' });
  const r = await post(kit, ev);
  assert.equal(r.httpStatus, 500);
  const stored = await kit.repo.getEvent('evt_fail');
  assert.equal(stored?.status, 'failed');
  assert.match(stored?.error ?? '', /unavailable/);

  kit.fake.subscriptions.retrieve = realRetrieve;
  const again = await post(kit, ev); // Stripe's automatic retry
  assert.equal(again.httpStatus, 200);
  assert.equal((await kit.repo.getEvent('evt_fail'))?.attempts, 2);
  const replayed = await replayEvent(kit.ctx, 'evt_fail');
  assert.equal(replayed.status, 'processed');
  assert.equal(replayed.source, 'database');
});

test('failed renewal opens dunning, emails once per step, keeps access during grace, then recovers', async () => {
  const kit = await makeKit();
  const { subscriptionId, customerId } = await subscribe(kit, 'pro-monthly');
  kit.clock.advanceDays(14);
  kit.fake.cardWorks.set(customerId, false);
  const invoiceId = kit.fake.renew(subscriptionId);
  const res = await flushEvents(kit);
  assert.ok(res.some((r) => r.body.outcome === 'dunning_started'));

  let c = await kit.repo.getDunningCase(invoiceId);
  assert.equal(c?.status, 'open');
  assert.equal(c?.remindersSent, 1);
  assert.ok(c?.hostedInvoiceUrl?.startsWith('https://invoice.stripe.com/'));
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'payment_failed').length, 1);
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'team_payment_failed').length, 1);

  let access = await getAccess(kit.ctx, 'user_1');
  assert.equal(access.reason, 'grace_period');
  assert.equal(access.updatePaymentUrl, c?.hostedInvoiceUrl);

  // Scheduler runs many times a day; only due steps are sent, each once.
  await runDunning(kit.ctx);
  await runDunning(kit.ctx);
  assert.equal((await kit.repo.getDunningCase(invoiceId))?.remindersSent, 1);
  kit.clock.advanceDays(3);
  await runDunning(kit.ctx);
  await runDunning(kit.ctx);
  c = await kit.repo.getDunningCase(invoiceId);
  assert.equal(c?.remindersSent, 2);
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'payment_reminder').length, 1);

  // Customer saves a new card -> immediate retry -> paid.
  kit.fake.updateCard(customerId, true);
  const after = await flushEvents(kit);
  assert.ok(after.some((r) => String(r.body.outcome).startsWith('payment_method_updated:retried_1')));
  assert.ok(after.some((r) => r.body.outcome === 'dunning_recovered'));
  c = await kit.repo.getDunningCase(invoiceId);
  assert.equal(c?.status, 'recovered');
  assert.equal(c?.recoveredAmount, 9900);
  assert.equal(c?.nextReminderAt, null);
  access = await getAccess(kit.ctx, 'user_1');
  assert.equal(access.reason, 'active');
  const report = await buildReport(kit.ctx);
  assert.equal(report.dunning.recovered, 1);
  assert.equal(report.dunning.recoveryRate, 1);
  assert.deepEqual(report.mrr, { usd: 9900 });
});

test('grace expiry blocks access and stops reminders; cancellation closes the case as lost', async () => {
  const kit = await makeKit({ GRACE_DAYS: 7, DUNNING_SCHEDULE_DAYS: [0, 3, 10] });
  const { subscriptionId, customerId } = await subscribe(kit, 'starter-monthly');
  kit.clock.advanceDays(14);
  kit.fake.cardWorks.set(customerId, false);
  const invoiceId = kit.fake.renew(subscriptionId);
  await flushEvents(kit);
  kit.clock.advanceDays(8);
  await runDunning(kit.ctx);
  const c = await kit.repo.getDunningCase(invoiceId);
  assert.equal(c?.remindersSent, 1, 'no reminder after the grace deadline');
  assert.equal(c?.nextReminderAt, null);
  assert.equal((await getAccess(kit.ctx, 'user_1')).reason, 'past_due_grace_expired');

  kit.fake.cancel(subscriptionId, 'payment_failed');
  await flushEvents(kit);
  assert.equal((await kit.repo.getDunningCase(invoiceId))?.status, 'lost');
  const ended = kit.outbox.sent.find((n) => n.template === 'subscription_ended');
  assert.match(ended?.subject ?? '', /non-payment/);
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'team_lost').length, 1);
});

test('first payment failure inside Checkout is not dunning', async () => {
  const kit = await makeKit();
  const r = await post(kit, event('invoice.payment_failed', { id: 'in_first', customer: 'cus_1', billing_reason: 'subscription_create', parent: { subscription_details: { subscription: 'sub_1' } } }));
  assert.equal(r.body.outcome, 'initial_payment_failed');
  assert.equal(await kit.repo.getDunningCase('in_first'), null);
});

test('3D Secure renewal sends a confirm-payment email and opens a case', async () => {
  const kit = await makeKit();
  const { subscriptionId } = await subscribe(kit, 'pro-yearly');
  const inv = kit.fake.renewRequiringAction(subscriptionId);
  await flushEvents(kit);
  assert.equal(kit.outbox.sent.filter((n) => n.template === 'action_required').length, 1);
  const c = await kit.repo.getDunningCase(inv);
  assert.equal(c?.actionRequired, true);
  assert.equal(c?.reminderStep, 1);
});

test('scheduled cancellation alerts the team once', async () => {
  const kit = await makeKit();
  const { subscriptionId } = await subscribe(kit);
  kit.fake.scheduleCancel(subscriptionId, 'switched_service');
  await flushEvents(kit);
  const alerts = kit.outbox.sent.filter((n) => n.template === 'team_cancel_scheduled');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.text, /switched_service/);
  assert.equal((await getAccess(kit.ctx, 'user_1')).hasAccess, true);
});

test('email delivery failure does not fail the webhook; it is retried with backoff', async () => {
  const kit = await makeKit();
  let calls = 0;
  const flaky: Sender = {
    name: 'flaky',
    async send() {
      calls++;
      if (calls === 1) throw new Error('HTTP 503 from api.resend.com');
    },
  };
  kit.ctx.notifier = new Notifier(kit.repo, { email: flaky, team: flaky }, silentLogger, kit.clock.now);
  const { subscriptionId } = await subscribe(kit);
  kit.fake.trialWillEnd(subscriptionId);
  const [r] = await flushEvents(kit);
  assert.equal(r?.httpStatus, 200);
  const n = (await kit.repo.listNotifications()).find((x) => x.template === 'trial_ending')!;
  assert.equal(n.status, 'pending');
  assert.equal(n.attempts, 1);
  kit.clock.advanceDays(1);
  await kit.ctx.notifier.flush();
  assert.equal((await kit.repo.listNotifications()).find((x) => x.template === 'trial_ending')?.status, 'sent');
});
