import type Stripe from 'stripe';
import type { Ctx } from '../context.ts';
import { signPayload } from '../stripe/webhook.ts';
import { handleWebhook } from './processor.ts';

export interface Delivery {
  id: string;
  type: string;
  status: number;
  body: Record<string, unknown>;
}

/**
 * Signs events with the webhook secret and pushes them through the real webhook pipeline
 * (signature check included), either in-process or over HTTP to a running server.
 */
export async function deliverEvents(ctx: Ctx, events: Stripe.Event[], viaUrl?: string): Promise<Delivery[]> {
  const secret = ctx.cfg.STRIPE_WEBHOOK_SECRET[0];
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is required to sign simulated events');
  const out: Delivery[] = [];
  for (const ev of events) {
    const payload = JSON.stringify(ev);
    const signature = signPayload(payload, secret);
    if (viaUrl) {
      const res = await fetch(viaUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': signature },
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      out.push({ id: ev.id, type: ev.type, status: res.status, body });
    } else {
      const r = await handleWebhook(ctx, Buffer.from(payload), signature);
      out.push({ id: ev.id, type: ev.type, status: r.httpStatus, body: r.body });
    }
  }
  return out;
}
