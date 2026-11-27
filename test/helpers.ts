import type Stripe from 'stripe';
import { createDemoContext, type DemoKit } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { silentLogger } from '../src/log.ts';
import { signPayload } from '../src/stripe/webhook.ts';
import { handleWebhook, type WebhookResponse } from '../src/billing/processor.ts';
import { createCheckout } from '../src/billing/checkout.ts';

process.env.BILLING_SKIP_DOTENV = '1';

export const SECRET = 'whsec_demo_secret_do_not_use_in_production';

export async function makeKit(overrides: Partial<Config> = {}): Promise<DemoKit> {
  return createDemoContext({ LOG_LEVEL: 'silent', ...overrides }, silentLogger);
}

export async function post(kit: DemoKit, event: Stripe.Event | Record<string, unknown>): Promise<WebhookResponse> {
  const payload = JSON.stringify(event);
  return handleWebhook(kit.ctx, Buffer.from(payload), signPayload(payload, kit.ctx.cfg.STRIPE_WEBHOOK_SECRET[0]!));
}

/** Delivers everything FakeStripe queued (and follow-ups) through the signed webhook pipeline. */
export async function flushEvents(kit: DemoKit): Promise<WebhookResponse[]> {
  const out: WebhookResponse[] = [];
  for (let i = 0; i < 5; i++) {
    const evs = kit.fake.drain();
    if (!evs.length) break;
    for (const e of evs) out.push(await post(kit, e));
  }
  return out;
}

/** user_1 subscribes to a plan and the resulting webhooks are processed. */
export async function subscribe(kit: DemoKit, plan = 'pro-monthly', userId = 'user_1', email = 'ana@example.com') {
  const out = await createCheckout(kit.ctx, { userId, email, plan });
  const { subscriptionId } = kit.fake.completeCheckout(out.sessionId);
  await flushEvents(kit);
  const customer = (await kit.ctx.repo.getCustomerByUserId(userId))!;
  return { subscriptionId, customerId: customer.stripeCustomerId, sessionId: out.sessionId };
}

export function event(type: string, object: Record<string, unknown>, extra: Partial<{ id: string; created: number; livemode: boolean; previous: Record<string, unknown> }> = {}) {
  return {
    id: extra.id ?? `evt_${Math.random().toString(36).slice(2, 12)}`,
    object: 'event',
    api_version: '2026-11-18.endive',
    type,
    created: extra.created ?? Math.floor(Date.now() / 1000),
    livemode: extra.livemode ?? false,
    data: { object, ...(extra.previous ? { previous_attributes: extra.previous } : {}) },
  };
}
