import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttpApp } from '../src/http/app.ts';
import { signPayload } from '../src/stripe/webhook.ts';
import { makeKit, SECRET } from './helpers.ts';

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function start(overrides: Parameters<typeof makeKit>[0] = {}, demo = false) {
  const kit = await makeKit(overrides);
  const app = createHttpApp(kit.ctx, demo ? { demo: { fake: kit.fake, clock: kit.clock } } : {});
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return { kit, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const API_KEY = 'test_api_key_0123456789abcdef';

test('health and security headers', async () => {
  const { base } = await start({ DEMO_PAGE: false });
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, db: 'up', store: 'memory', stripe: 'none' });
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('webhook route verifies the raw body (JSON content-type is not pre-parsed)', async () => {
  const { base } = await start({ DEMO_PAGE: false });
  const body = JSON.stringify({ id: 'evt_http_1', object: 'event', type: 'product.created', created: 1, livemode: false, data: { object: { id: 'prod_1' } } });
  const ok = await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(body, SECRET) }, body });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { outcome: string }).outcome, 'unhandled_type');

  const bad = await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(body, 'whsec_wrong') }, body });
  assert.equal(bad.status, 400);
  const pretty = JSON.stringify(JSON.parse(body), null, 2); // re-serialised body must fail
  const reformatted = await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(body, SECRET) }, body: pretty });
  assert.equal(reformatted.status, 400);
});

test('oversized webhook bodies are refused', async () => {
  const { base } = await start({ DEMO_PAGE: false });
  const res = await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=x' }, body: 'x'.repeat(600 * 1024) });
  assert.equal(res.status, 413);
});

test('billing API requires the API key; plans are public', async () => {
  const { base } = await start({ APP_API_KEY: API_KEY, DEMO_PAGE: false });
  const plans = await fetch(`${base}/api/plans`);
  assert.equal(plans.status, 200);
  assert.equal(((await plans.json()) as { plans: unknown[] }).plans.length, 3);

  const body = JSON.stringify({ userId: 'u1', email: 'a@b.co', plan: 'pro-monthly' });
  const noKey = await fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(noKey.status, 401);
  const wrongKey = await fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body });
  assert.equal(wrongKey.status, 401);

  const ok = await fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` }, body });
  assert.equal(ok.status, 201);
  const out = (await ok.json()) as { url: string; sessionId: string };
  assert.match(out.sessionId, /^cs_test_/);

  const access = await fetch(`${base}/api/access/u1`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(((await access.json()) as { reason: string }).reason, 'no_subscription');

  const unknown = await fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` }, body: JSON.stringify({ userId: 'u1', email: 'a@b.co', plan: 'free-money' }) });
  assert.equal(unknown.status, 400);
  assert.equal(((await unknown.json()) as { error: string }).error, 'unknown_plan');

  const badJson = await fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` }, body: '{oops' });
  assert.equal(badJson.status, 400);
});

test('without APP_API_KEY the API is disabled (fail closed)', async () => {
  const { base } = await start({ APP_API_KEY: undefined, DEMO_PAGE: false });
  const res = await fetch(`${base}/api/access/u1`);
  assert.equal(res.status, 503);
});

test('demo flow: pricing page -> fake checkout -> account page shows access', async () => {
  const { base } = await start({}, true);
  const home = await fetch(`${base}/`);
  assert.match(await home.text(), /Choose Pro/);
  const sub = await fetch(`${base}/demo/subscribe`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'userId=u_demo&email=demo%40x.io&plan=pro-monthly' });
  assert.equal(sub.status, 303);
  const checkoutPath = new URL(sub.headers.get('location')!).pathname; // APP_URL port differs from the test port
  assert.match(checkoutPath, /^\/demo\/checkout\/cs_test_/);
  assert.match(await (await fetch(`${base}${checkoutPath}`)).text(), /Stripe Checkout \(simulated\)/);
  const pay = await fetch(`${base}${checkoutPath}/pay`, { method: 'POST', redirect: 'manual' });
  assert.equal(pay.status, 303);
  const success = new URL(pay.headers.get('location')!);
  assert.equal(success.pathname, '/demo/account');
  assert.match(success.searchParams.get('session_id') ?? '', /^cs_test_/, 'session id placeholder filled in');
  const account = await fetch(`${base}${success.pathname}${success.search}`);
  const html = await account.text();
  assert.match(html, /GRANTED/);
  assert.match(html, /trialing/);

  const fail = await fetch(`${base}/demo/action`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'uid=u_demo&action=renew_fail' });
  assert.equal(fail.status, 303);
  const after = await (await fetch(`${base}/demo/account?uid=u_demo`)).text();
  assert.match(after, /grace_period/);
  assert.match(after, /payment didn&#39;t go through/);
});

test('rate limiter returns 429', async () => {
  const { base } = await start({ DEMO_PAGE: false });
  let last = 0;
  for (let i = 0; i < 125; i++) last = (await fetch(`${base}/api/plans`)).status;
  assert.equal(last, 429);
});
