import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoRepo } from '../src/db/mongo.ts';
import type { SubscriptionRecord, DunningCase, NotificationRecord } from '../src/types.ts';

// Runs the repository contract against a real mongod (mongodb-memory-server downloads one on
// first use). Set MONGODB_TEST_URI to use your own server instead. Skipped when neither works.
let repo: MongoRepo | null = null;
let stopServer: (() => Promise<unknown>) | null = null;
let skipReason = '';

before(async () => {
  try {
    let uri = process.env.MONGODB_TEST_URI;
    if (!uri) {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      const server = await MongoMemoryServer.create();
      uri = server.getUri();
      stopServer = () => server.stop();
    }
    repo = new MongoRepo(uri, `billing_test_${Date.now()}`);
    await repo.init();
  } catch (err) {
    skipReason = `MongoDB not available: ${(err as Error).message.split('\n')[0]}`;
    repo = null;
  }
});

after(async () => {
  await repo?.close();
  await stopServer?.();
});

const sub = (p: Partial<SubscriptionRecord> = {}): SubscriptionRecord => ({
  stripeSubscriptionId: 'sub_m1',
  stripeCustomerId: 'cus_m1',
  userId: 'u_m1',
  status: 'active',
  planKey: 'pro-monthly',
  items: [],
  currency: 'usd',
  mrr: 9900,
  currentPeriodEnd: new Date('2027-01-01'),
  cancelAtPeriodEnd: false,
  cancelAt: null,
  canceledAt: null,
  endedAt: null,
  trialEnd: null,
  cancellationReason: null,
  pastDueSince: null,
  sourceTime: 100,
  updatedAt: new Date(),
  ...p,
});

test('mongo: customers upsert keeps trialUsed and enforces unique Stripe ids', async (t) => {
  if (!repo) return t.skip(skipReason);
  await repo.upsertCustomer({ userId: 'u1', email: 'a@b.co', stripeCustomerId: 'cus_1' });
  await repo.upsertCustomer({ userId: 'u1', email: 'a@b.co', stripeCustomerId: 'cus_1', trialUsed: true });
  const c = await repo.upsertCustomer({ userId: 'u1', email: 'new@b.co', stripeCustomerId: 'cus_1' });
  assert.equal(c.trialUsed, true);
  assert.equal(c.email, 'new@b.co');
  assert.equal((await repo.getCustomerByStripeId('cus_1'))?.userId, 'u1');
  await assert.rejects(repo.upsertCustomer({ userId: 'u2', email: 'x@b.co', stripeCustomerId: 'cus_1' }));
});

test('mongo: stale subscription data is skipped; userId is never erased', async (t) => {
  if (!repo) return t.skip(skipReason);
  assert.equal((await repo.applySubscription(sub())).applied, true);
  const stale = await repo.applySubscription(sub({ status: 'past_due', sourceTime: 50 }));
  assert.equal(stale.applied, false);
  assert.equal(stale.previous?.status, 'active');
  const newer = await repo.applySubscription(sub({ status: 'canceled', sourceTime: 200, userId: null }));
  assert.equal(newer.applied, true);
  const stored = await repo.getSubscription('sub_m1');
  assert.equal(stored?.status, 'canceled');
  assert.equal(stored?.userId, 'u_m1');
  assert.equal((await repo.listSubscriptionsForUser('nobody', 'cus_m1')).length, 1);
});

test('mongo: event claims are atomic (duplicate, busy, reclaim after failure)', async (t) => {
  if (!repo) return t.skip(skipReason);
  const e = { id: 'evt_m1', type: 'invoice.paid', created: 1, livemode: false, payload: { a: 1 } };
  const results = await Promise.all([repo.claimEvent(e), repo.claimEvent(e), repo.claimEvent(e)]);
  assert.equal(results.filter((r) => r === 'claimed').length, 1, 'only one concurrent worker wins');
  assert.ok(results.filter((r) => r !== 'claimed').every((r) => r === 'busy'));
  await repo.finishEvent('evt_m1', 'failed', 'error', 'boom');
  assert.equal(await repo.claimEvent(e), 'claimed', 'failed events can be retried');
  await repo.finishEvent('evt_m1', 'processed', 'ok');
  assert.equal(await repo.claimEvent(e), 'duplicate');
  const stored = await repo.getEvent('evt_m1');
  assert.equal(stored?.attempts, 2);
  assert.equal(stored?.error, undefined, 'error cleared after success');
  assert.equal((await repo.listEvents({ status: 'processed' })).length, 1);
  // A worker that died leaves a lock; once expired, the event is claimable again.
  await repo.claimEvent({ ...e, id: 'evt_m2' }, -1);
  assert.equal(await repo.claimEvent({ ...e, id: 'evt_m2' }), 'claimed');
});

test('mongo: dunning due reminders and notification dedupe', async (t) => {
  if (!repo) return t.skip(skipReason);
  const now = new Date();
  const c: DunningCase = {
    invoiceId: 'in_m1', stripeSubscriptionId: 'sub_m1', stripeCustomerId: 'cus_m1', userId: 'u_m1', email: 'a@b.co', amountDue: 9900, currency: 'usd',
    hostedInvoiceUrl: null, attemptCount: 1, nextPaymentAttempt: null, lastFailureMessage: null, lastFailureCode: null, status: 'open', reminderStep: 1,
    nextReminderAt: new Date(now.getTime() - 1000), remindersSent: 1, actionRequired: false, startedAt: now, resolvedAt: null, recoveredAmount: 0, resolution: null, updatedAt: now,
  };
  await repo.saveDunningCase(c);
  await repo.saveDunningCase({ ...c, invoiceId: 'in_m2', nextReminderAt: new Date(now.getTime() + 86_400_000) });
  assert.deepEqual((await repo.listDueReminders(now)).map((x) => x.invoiceId), ['in_m1']);
  await repo.saveDunningCase({ ...c, status: 'recovered', nextReminderAt: null, resolvedAt: now });
  assert.equal((await repo.listDueReminders(now)).length, 0);
  assert.equal((await repo.listDunningCases({ status: 'open', customerId: 'cus_m1' })).length, 1);

  const n: NotificationRecord = { key: 'dunning:in_m1:step:1', channel: 'email', template: 't', to: 'a@b.co', subject: 's', text: 't', status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now };
  assert.equal(await repo.enqueueNotification(n), true);
  assert.equal(await repo.enqueueNotification(n), false);
  assert.equal((await repo.listPendingNotifications(now)).length, 1);
  await repo.updateNotification(n.key, { status: 'sent' });
  assert.equal((await repo.listPendingNotifications(now)).length, 0);
});

test('mongo: ping', async (t) => {
  if (!repo) return t.skip(skipReason);
  assert.equal(await repo.ping(), true);
});
