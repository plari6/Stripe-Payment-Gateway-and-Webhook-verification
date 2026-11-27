import { createDemoContext, type DemoKit } from '../app.ts';
import { silentLogger } from '../log.ts';
import { createCheckout } from './checkout.ts';
import { getAccess } from './access.ts';
import { runDunning } from './dunning.ts';
import { deliverEvents, type Delivery } from './deliver.ts';
import { signPayload } from '../stripe/webhook.ts';
import { handleWebhook } from './processor.ts';
import { buildReport, formatReport } from './report.ts';

export const SCENARIOS = ['recovered', 'lost', '3ds', 'cancel', 'security'] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface Step {
  day: number;
  action: string;
  events: Array<{ type: string; status: number; outcome: string }>;
  access: string;
  messages: string[];
}

export interface ScenarioResult {
  scenario: Scenario;
  title: string;
  steps: Step[];
  report: string;
}

const TITLES: Record<Scenario, string> = {
  recovered: 'Trial -> paid -> card declined -> reminders -> customer updates card -> revenue recovered',
  lost: 'Card declined -> all retries fail -> grace period ends -> access blocked -> subscription canceled',
  '3ds': 'Renewal needs 3D Secure -> confirmation email -> customer saves card -> paid',
  cancel: 'Customer schedules cancellation (team alert, save window) -> subscription ends',
  security: 'Forged, tampered, replayed and duplicate webhooks are rejected or ignored',
};

export async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const kit = await createDemoContext({ LOG_LEVEL: 'silent' }, silentLogger);
  const { ctx, fake, clock } = kit;
  const start = clock.now().getTime();
  const steps: Step[] = [];
  let seen = 0;

  const deliver = async (): Promise<Delivery[]> => {
    const all: Delivery[] = [];
    for (let i = 0; i < 5; i++) {
      const evs = fake.drain();
      if (!evs.length) break;
      all.push(...(await deliverEvents(ctx, evs)));
    }
    return all;
  };
  const step = async (action: string, fn: () => unknown | Promise<unknown>) => {
    await fn();
    const deliveries = await deliver();
    await runDunning(ctx);
    const acc = await getAccess(ctx, 'user_42');
    const notes = kit.outbox.sent.slice(seen);
    seen = kit.outbox.sent.length;
    steps.push({
      day: Math.round((clock.now().getTime() - start) / 86_400_000),
      action,
      events: deliveries.map((d) => ({ type: d.type, status: d.status, outcome: String(d.body.outcome ?? d.body.error ?? d.body.ignored ?? (d.body.duplicate ? 'duplicate' : '')) })),
      access: `${acc.hasAccess ? 'GRANTED' : 'BLOCKED'} (${acc.reason})`,
      messages: notes.map((n) => (n.channel === 'team' ? `[team] ${n.text}` : `[email to ${n.to}] ${n.subject}`)),
    });
  };

  let subId = '';
  const subscribe = async (plan = 'pro-monthly') => {
    const out = await createCheckout(ctx, { userId: 'user_42', email: 'jane@customer.io', plan });
    subId = fake.completeCheckout(out.sessionId).subscriptionId;
  };
  const customerId = async () => (await ctx.repo.getCustomerByUserId('user_42'))!.stripeCustomerId;

  switch (scenario) {
    case 'recovered':
      await step('Customer completes Checkout for Pro monthly (14-day trial)', subscribe);
      await step('11 days later: trial ends in 3 days', () => (clock.advanceDays(11), fake.trialWillEnd(subId)));
      await step('Day 14: first renewal succeeds', () => (clock.advanceDays(3), fake.renew(subId)));
      await step('Next month: renewal fails, card declined', async () => {
        clock.advanceDays(30);
        fake.cardWorks.set(await customerId(), false);
        fake.renew(subId);
      });
      await step('3 days later: Stripe retry fails, reminder email', () => (clock.advanceDays(3), fake.retry(subId)));
      await step('Customer clicks the email link and saves a new card', async () => fake.updateCard(await customerId(), true));
      break;
    case 'lost':
      await step('Customer subscribes to Starter monthly (14-day trial)', () => subscribe('starter-monthly'));
      await step('Day 14: first charge fails', async () => {
        clock.advanceDays(14);
        fake.cardWorks.set(await customerId(), false);
        fake.renew(subId);
      });
      await step('Day 17: retry fails', () => (clock.advanceDays(3), fake.retry(subId)));
      await step('Day 19: retry fails, reminder', () => (clock.advanceDays(2), fake.retry(subId)));
      await step('Day 20: final notice, one day before access ends', () => clock.advanceDays(1));
      await step('Day 22: grace period over, access blocked', () => clock.advanceDays(2));
      await step('Stripe gives up and cancels the subscription', () => fake.cancel(subId, 'payment_failed'));
      break;
    case '3ds':
      await step('Customer subscribes to Pro yearly', () => subscribe('pro-yearly'));
      await step('Renewal: the bank asks for 3D Secure', () => (clock.advanceDays(14), fake.renewRequiringAction(subId)));
      await step('Customer confirms with a new card', async () => fake.updateCard(await customerId(), true));
      break;
    case 'cancel':
      await step('Customer subscribes to Pro monthly', subscribe);
      await step('Customer clicks "cancel" in the portal (too expensive)', () => (clock.advanceDays(20), fake.scheduleCancel(subId, 'too_expensive')));
      await step('Period ends, subscription canceled', () => (clock.advanceDays(10), fake.cancel(subId)));
      break;
    case 'security': {
      await step('Customer subscribes to Pro monthly', subscribe);
      const secret = ctx.cfg.STRIPE_WEBHOOK_SECRET[0]!;
      const record = async (action: string, body: string, sig: string | undefined) => {
        const r = await handleWebhook(ctx, Buffer.from(body), sig);
        const b = r.body as Record<string, unknown>;
        steps.push({
          day: 0,
          action,
          events: [{ type: (JSON.parse(body) as { type?: string }).type ?? '?', status: r.httpStatus, outcome: String(b.outcome ?? b.message ?? (b.duplicate ? 'duplicate (already processed)' : b.error ?? '')) }],
          access: `${(await getAccess(ctx, 'user_42')).hasAccess ? 'GRANTED' : 'BLOCKED'}`,
          messages: [],
        });
      };
      const forged = JSON.stringify({ id: 'evt_forged', object: 'event', type: 'customer.subscription.deleted', created: clock.unix(), livemode: false, data: { object: { id: subId, status: 'canceled' } } });
      await record('Attacker posts a fake "subscription deleted" with no signature', forged, undefined);
      await record('Attacker signs it with a guessed secret', forged, signPayload(forged, 'whsec_guess'));
      const tampered = forged.replace('evt_forged', 'evt_forged2');
      await record('Attacker edits a validly signed body', tampered, signPayload(forged, secret));
      await record('Attacker replays a 10-minute-old signed event', forged, signPayload(forged, secret, Math.floor(Date.now() / 1000) - 600));
      const real = JSON.stringify({ id: 'evt_dupe', object: 'event', type: 'invoice.paid', created: clock.unix(), livemode: false, data: { object: { id: 'in_x', object: 'invoice', customer: 'cus_x', amount_paid: 100, currency: 'usd' } } });
      await record('Stripe delivers a genuine event', real, signPayload(real, secret));
      await record('Stripe retries the same event (network blip)', real, signPayload(real, secret));
      break;
    }
  }
  return { scenario, title: TITLES[scenario], steps, report: formatReport(await buildReport(ctx)) };
}

export function formatScenario(r: ScenarioResult): string {
  const lines = [`=== ${r.scenario}: ${r.title}`];
  for (const s of r.steps) {
    lines.push(`\n[day ${String(s.day).padStart(2)}] ${s.action}`);
    for (const e of s.events) lines.push(`    webhook ${e.type.padEnd(40)} ${e.status} ${e.outcome}`);
    for (const m of s.messages) lines.push(`    -> ${m}`);
    lines.push(`    access: ${s.access}`);
  }
  lines.push('', r.report.split('\n').map((l) => '  ' + l).join('\n'));
  return lines.join('\n');
}

export type { DemoKit };
