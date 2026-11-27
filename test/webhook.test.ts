import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signPayload, verifyWebhook, WebhookSignatureError } from '../src/stripe/webhook.ts';

const secret = 'whsec_test_primary';
const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'invoice.paid', created: 1, livemode: false, data: { object: { id: 'in_1' } } });

test('accepts a correctly signed raw body', () => {
  const ev = verifyWebhook(Buffer.from(payload), signPayload(payload, secret), [secret]);
  assert.equal(ev.id, 'evt_1');
  assert.equal(ev.type, 'invoice.paid');
});

test('rejects a missing header, wrong secret and tampered body', () => {
  assert.throws(() => verifyWebhook(payload, undefined, [secret]), WebhookSignatureError);
  assert.throws(() => verifyWebhook(payload, signPayload(payload, 'whsec_other'), [secret]), /No signatures found/);
  const tampered = payload.replace('in_1', 'in_2');
  assert.throws(() => verifyWebhook(tampered, signPayload(payload, secret), [secret]), WebhookSignatureError);
});

test('rejects old signatures (replay window)', () => {
  const old = signPayload(payload, secret, Math.floor(Date.now() / 1000) - 3600);
  assert.throws(() => verifyWebhook(payload, old, [secret], 300), /tolerance/i);
});

test('supports secret rotation: any configured secret may match', () => {
  const ev = verifyWebhook(payload, signPayload(payload, 'whsec_new'), ['whsec_old', 'whsec_new']);
  assert.equal(ev.id, 'evt_1');
});

test('refuses parsed JSON bodies and empty secret lists', () => {
  assert.throws(() => verifyWebhook(JSON.parse(payload) as unknown as Buffer, signPayload(payload, secret), [secret]), /raw request body/);
  assert.throws(() => verifyWebhook(payload, signPayload(payload, secret), []), /no webhook secret/);
});

test('takes the first value when the header arrives as an array', () => {
  const ev = verifyWebhook(payload, [signPayload(payload, secret)], [secret]);
  assert.equal(ev.id, 'evt_1');
});
