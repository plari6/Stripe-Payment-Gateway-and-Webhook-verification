import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resendSender, slackSender, PermanentError } from '../src/notify/channels.ts';
import { Notifier, MAX_ATTEMPTS } from '../src/notify/dispatcher.ts';
import { MemoryRepo } from '../src/db/memory.ts';
import { paymentFailedEmail } from '../src/notify/templates.ts';
import { redact, silentLogger } from '../src/log.ts';
import type { NotificationRecord } from '../src/types.ts';

const rec = (p: Partial<NotificationRecord> = {}): NotificationRecord => ({
  key: 'k1',
  channel: 'email',
  template: 't',
  to: 'a@b.co',
  subject: 'Hi',
  text: 'Body',
  html: '<p>Body</p>',
  status: 'pending',
  attempts: 0,
  nextAttemptAt: new Date(0),
  createdAt: new Date(0),
  ...p,
});

test('Resend sender posts the email with an idempotency key', async () => {
  let captured: { url: string; init: RequestInit } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    captured = { url, init };
    return new Response('{"id":"e_1"}', { status: 200 });
  }) as typeof fetch;
  await resendSender({ apiKey: 're_test_key_123456', from: 'Billing <b@x.io>', fetchImpl }).send(rec());
  assert.equal(captured!.url, 'https://api.resend.com/emails');
  const headers = captured!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer re_test_key_123456');
  assert.equal(headers['idempotency-key'], 'k1');
  const body = JSON.parse(String(captured!.init.body));
  assert.deepEqual(body.to, ['a@b.co']);
  assert.equal(body.subject, 'Hi');
});

test('4xx is permanent, 429/5xx is retryable', async () => {
  const respond = (status: number) => (async () => new Response('err', { status })) as unknown as typeof fetch;
  await assert.rejects(slackSender({ webhookUrl: 'https://hooks.slack.com/services/T/B/X', fetchImpl: respond(404) }).send(rec()), PermanentError);
  await assert.rejects(slackSender({ webhookUrl: 'https://hooks.slack.com/services/T/B/X', fetchImpl: respond(429) }).send(rec()), (e: Error) => !(e instanceof PermanentError));
  await assert.rejects(slackSender({ webhookUrl: 'https://hooks.slack.com/services/T/B/X', fetchImpl: respond(500) }).send(rec()), (e: Error) => !(e instanceof PermanentError));
});

test('notifier dedupes by key, skips missing recipients and gives up after max attempts', async () => {
  const repo = new MemoryRepo();
  let t = 0;
  const now = () => new Date(t);
  const notifier = new Notifier(repo, { email: { name: 'down', send: async () => { throw new Error('down'); } } }, silentLogger, now);
  assert.equal(await notifier.enqueue({ key: 'a', channel: 'email', template: 'x', to: 'a@b.co', subject: 's', text: 't' }), true);
  assert.equal(await notifier.enqueue({ key: 'a', channel: 'email', template: 'x', to: 'a@b.co', subject: 's', text: 't' }), false);
  await notifier.enqueue({ key: 'b', channel: 'email', template: 'x', to: null, subject: 's', text: 't' });
  await notifier.enqueue({ key: 'c', channel: 'team', template: 'x', subject: 's', text: 't' });
  assert.equal(repo.notifications.get('b')?.status, 'skipped');
  assert.equal(repo.notifications.get('c')?.status, 'skipped', 'no team channel configured');
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await notifier.flush();
    t += 10 * 3_600_000;
  }
  assert.equal(repo.notifications.get('a')?.status, 'failed');
  assert.equal(repo.notifications.get('a')?.attempts, MAX_ATTEMPTS);
});

test('email templates escape HTML and include the payment link', () => {
  const e = paymentFailedEmail(
    { name: 'Acme <script>', supportEmail: 's@x.io', appUrl: 'http://x' },
    { amount: 4900, currency: 'usd', updateUrl: 'https://invoice.stripe.com/i/abc', nextAttempt: null, graceUntil: null, failureMessage: '"><img>', step: 0, totalSteps: 4 },
  );
  assert.ok(!e.html.includes('<script>'));
  assert.ok(!e.html.includes('"><img>'));
  assert.ok(e.text.includes('https://invoice.stripe.com/i/abc'));
  assert.match(e.subject, /didn't go through/);
});

test('logs redact Stripe keys, webhook secrets and DB passwords', () => {
  const out = redact('key sk_live_abcdefghijkl secret whsec_abcdefgh mongodb+srv://user:pass@cluster0');
  assert.ok(!out.includes('abcdefghijkl'));
  assert.ok(!out.includes('whsec_abcdefgh'));
  assert.ok(!out.includes('user:pass'));
});
