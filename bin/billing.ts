#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command, Option } from 'commander';
import dotenv from 'dotenv';
import { loadConfig, PROJECT_ROOT, type Config } from '../src/config.ts';
import { createContext, createDemoContext } from '../src/app.ts';
import type { Ctx } from '../src/context.ts';
import { AppError } from '../src/context.ts';
import { createHttpApp, type HttpOptions } from '../src/http/app.ts';
import { createCheckout, createPortal } from '../src/billing/checkout.ts';
import { getAccess } from '../src/billing/access.ts';
import { runDunning } from '../src/billing/dunning.ts';
import { HANDLED_EVENTS, replayEvent } from '../src/billing/processor.ts';
import { buildReport, formatReport, reconcile } from '../src/billing/report.ts';
import { SCENARIOS, formatScenario, runScenario, type Scenario } from '../src/billing/simulate.ts';
import { signPayload, verifyWebhook } from '../src/stripe/webhook.ts';
import { formatMoney } from '../src/stripe/normalize.ts';
import { errMessage } from '../src/log.ts';

if (process.env.BILLING_SKIP_DOTENV !== '1') {
  for (const p of [resolve(process.cwd(), '.env'), resolve(PROJECT_ROOT, '.env')]) {
    if (existsSync(p)) dotenv.config({ path: p, quiet: true });
  }
}

const print = (v: unknown, json?: boolean) => process.stdout.write((json || typeof v !== 'string' ? JSON.stringify(v, null, 2) : v) + '\n');

async function withCtx<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  const ctx = await createContext(loadConfig());
  try {
    return await fn(ctx);
  } finally {
    await ctx.repo.close();
  }
}

const program = new Command()
  .name('billing')
  .description('Stripe subscription checkout, verified webhooks and failed-payment recovery for SaaS')
  .version('1.0.0');

program
  .command('serve')
  .description('start the HTTP server (API + /webhooks/stripe + dunning scheduler)')
  .option('--demo', 'offline demo: fake Stripe, in-memory DB, simulated clock, demo pages at /')
  .option('-p, --port <port>', 'port (default PORT or 4242)')
  .action(async (o: { demo?: boolean; port?: string }) => {
    let ctx: Ctx;
    let demo: HttpOptions['demo'];
    if (o.demo) {
      const kit = await createDemoContext(o.port ? { PORT: Number(o.port), APP_URL: `http://localhost:${o.port}` } : {});
      ctx = kit.ctx;
      demo = { fake: kit.fake, clock: kit.clock };
    } else {
      ctx = await createContext(loadConfig());
    }
    const port = o.port ? Number(o.port) : ctx.cfg.PORT;
    const app = createHttpApp(ctx, demo ? { demo } : {});
    const server = app.listen(port, () => {
      ctx.log.info(`billing server on http://localhost:${port}`, { store: ctx.repo.kind, stripe: demo ? 'fake' : ctx.cfg.stripeMode, webhook: '/webhooks/stripe' });
      if (demo) ctx.log.info(`open http://localhost:${port}/ for the demo`);
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;

    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const r = await runDunning(ctx);
        if (r.reminders || r.sent || r.failed) ctx.log.info('scheduler tick', r);
      } catch (err) {
        ctx.log.error('scheduler tick failed', { error: errMessage(err) });
      } finally {
        running = false;
      }
    };
    const timer = setInterval(tick, Math.max(10, ctx.cfg.SCHEDULER_INTERVAL_SECONDS) * 1000);
    timer.unref();
    void tick();

    const shutdown = (sig: string) => {
      ctx.log.info(`${sig} received, shutting down`);
      clearInterval(timer);
      server.close(() => void ctx.repo.close().finally(() => process.exit(0)));
      setTimeout(() => process.exit(1), 10_000).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  });

program
  .command('simulate')
  .description(`run a full billing scenario offline (no keys needed): ${SCENARIOS.join(', ')}, all`)
  .argument('[scenario]', 'scenario name', 'all')
  .option('--json', 'JSON output')
  .action(async (name: string, o: { json?: boolean }) => {
    const list: Scenario[] = name === 'all' ? [...SCENARIOS] : [name as Scenario];
    for (const s of list) if (!SCENARIOS.includes(s)) throw new AppError(400, 'unknown_scenario', `unknown scenario "${s}" (use: ${SCENARIOS.join(', ')}, all)`);
    const results = [];
    for (const s of list) results.push(await runScenario(s));
    if (o.json) print(results, true);
    else print(results.map(formatScenario).join('\n\n'));
  });

program
  .command('doctor')
  .description('check configuration, MongoDB, Stripe key, webhook secret and plan prices')
  .action(async () => {
    const checks: Array<[string, 'ok' | 'warn' | 'fail', string]> = [];
    let cfg: Config;
    try {
      cfg = loadConfig();
      checks.push(['config', 'ok', `${cfg.plans.length} plans loaded`]);
    } catch (err) {
      checks.push(['config', 'fail', errMessage(err)]);
      return report(checks);
    }
    checks.push(['stripe key', cfg.stripeMode === 'none' ? 'fail' : cfg.stripeMode === 'live' && cfg.NODE_ENV !== 'production' ? 'warn' : 'ok', cfg.stripeMode === 'none' ? 'STRIPE_SECRET_KEY missing or malformed' : `${cfg.stripeMode} mode${cfg.stripeMode === 'live' && cfg.NODE_ENV !== 'production' ? ' (live key outside NODE_ENV=production!)' : ''}`]);
    checks.push(['webhook secret', cfg.STRIPE_WEBHOOK_SECRET.length && cfg.STRIPE_WEBHOOK_SECRET.every((s) => s.startsWith('whsec_')) ? 'ok' : 'fail', cfg.STRIPE_WEBHOOK_SECRET.length ? `${cfg.STRIPE_WEBHOOK_SECRET.length} secret(s)` : 'STRIPE_WEBHOOK_SECRET missing (from Dashboard > Webhooks or `stripe listen`)']);
    checks.push(['api key', cfg.APP_API_KEY && cfg.APP_API_KEY.length >= 24 ? 'ok' : 'fail', cfg.APP_API_KEY ? (cfg.APP_API_KEY.length >= 24 ? 'set' : 'too short (use 24+ random chars)') : 'APP_API_KEY missing: /api routes are disabled']);
    checks.push(['email', cfg.RESEND_API_KEY ? 'ok' : 'warn', cfg.RESEND_API_KEY ? `Resend, from ${cfg.EMAIL_FROM}` : 'RESEND_API_KEY not set: customer emails are written to data/outbox.jsonl only']);
    checks.push(['team alerts', cfg.SLACK_WEBHOOK_URL ? 'ok' : 'warn', cfg.SLACK_WEBHOOK_URL ? 'Slack' : 'SLACK_WEBHOOK_URL not set: team alerts go to the log']);
    checks.push(['app url', cfg.APP_URL.startsWith('https://') || cfg.NODE_ENV !== 'production' ? 'ok' : 'warn', cfg.APP_URL]);
    if (cfg.DEMO_PAGE && cfg.NODE_ENV === 'production') checks.push(['demo page', 'warn', 'DEMO_PAGE=true in production exposes unauthenticated checkout creation']);
    let ctx: Ctx | null = null;
    try {
      ctx = await createContext(cfg);
      checks.push(['mongodb', (await ctx.repo.ping()) ? 'ok' : 'fail', `${cfg.MONGODB_DB} reachable, indexes ensured`]);
    } catch (err) {
      checks.push(['mongodb', 'fail', errMessage(err)]);
    }
    if (ctx?.stripe) {
      try {
        await ctx.stripe.balance.retrieve();
        checks.push(['stripe api', 'ok', 'key accepted']);
      } catch (err) {
        const m = errMessage(err);
        checks.push(['stripe api', /permission|restricted/i.test(m) ? 'warn' : 'fail', m]);
      }
      for (const p of cfg.plans) {
        try {
          const { priceId } = await ctx.catalog.resolvePrice(ctx.stripe, p.key);
          checks.push([`plan ${p.key}`, 'ok', priceId]);
        } catch (err) {
          checks.push([`plan ${p.key}`, 'fail', errMessage(err)]);
        }
      }
    }
    await ctx?.repo.close();
    checks.push(['webhook events', 'ok', `subscribe the endpoint to: ${HANDLED_EVENTS.join(', ')}`]);
    report(checks);
    function report(rows: typeof checks) {
      for (const [name, st, msg] of rows) print(`${st === 'ok' ? 'OK  ' : st === 'warn' ? 'WARN' : 'FAIL'}  ${name.padEnd(16)} ${msg}`);
      if (rows.some((r) => r[1] === 'fail')) process.exitCode = 1;
    }
  });

const plans = program.command('plans').description('plan catalog (config/plans.json)');
plans
  .command('list')
  .option('--json', 'JSON output')
  .action((o: { json?: boolean }) => {
    const cfg = loadConfig();
    if (o.json) {
      print(cfg.plans, true);
      return;
    }
    for (const p of cfg.plans) print(`${p.key.padEnd(20)} ${p.product.padEnd(12)} ${formatMoney(p.amount, p.currency).padStart(10)} / ${p.intervalCount > 1 ? p.intervalCount + ' ' : ''}${p.interval}${p.trialDays ? `  (${p.trialDays}-day trial)` : ''}`);
  });
plans
  .command('sync')
  .description('create/update Stripe products and prices from config/plans.json (by lookup_key)')
  .option('--dry-run', 'show what would change')
  .action(async (o: { dryRun?: boolean }) => {
    await withCtx(async (ctx) => {
      if (!ctx.stripe) throw new Error('STRIPE_SECRET_KEY is required');
      const res = await ctx.catalog.sync(ctx.stripe, { dryRun: Boolean(o.dryRun) });
      for (const r of res) print(`${r.action.padEnd(8)} ${r.plan.padEnd(20)} ${r.priceId ?? '-'}${r.detail ? `  ${r.detail}` : ''}`);
    });
  });

program
  .command('checkout')
  .description('create a Checkout Session and print its URL')
  .requiredOption('--user <id>', 'your app user id')
  .requiredOption('--email <email>', 'customer email')
  .requiredOption('--plan <key>', 'plan key from config/plans.json')
  .option('--quantity <n>', 'seats', '1')
  .action(async (o: { user: string; email: string; plan: string; quantity: string }) => {
    await withCtx(async (ctx) => print(await createCheckout(ctx, { userId: o.user, email: o.email, plan: o.plan, quantity: Number(o.quantity) }), true));
  });

program
  .command('portal')
  .description('create a Billing Portal session URL for a user')
  .requiredOption('--user <id>', 'your app user id')
  .action(async (o: { user: string }) => {
    await withCtx(async (ctx) => print(await createPortal(ctx, o.user), true));
  });

program
  .command('access')
  .description('show whether a user has paid access right now, and why')
  .argument('<userId>')
  .action(async (userId: string) => {
    await withCtx(async (ctx) => print(await getAccess(ctx, userId), true));
  });

program
  .command('report')
  .description('MRR, at-risk revenue, dunning recovery and churn')
  .option('--days <n>', 'window in days', '30')
  .option('--json', 'JSON output')
  .action(async (o: { days: string; json?: boolean }) => {
    await withCtx(async (ctx) => {
      const r = await buildReport(ctx, Number(o.days) || 30);
      print(o.json ? r : formatReport(r), o.json);
    });
  });

program
  .command('reconcile')
  .description('pull all subscriptions from Stripe and repair the local copy (missed webhooks)')
  .option('--dry-run', 'only count differences')
  .action(async (o: { dryRun?: boolean }) => {
    await withCtx(async (ctx) => print(await reconcile(ctx, { dryRun: Boolean(o.dryRun) }), true));
  });

program
  .command('dunning')
  .description('send due payment reminders and deliver queued notifications (cron-friendly)')
  .argument('[action]', 'run', 'run')
  .action(async () => {
    await withCtx(async (ctx) => print(await runDunning(ctx), true));
  });

program
  .command('events')
  .description('list received webhook events')
  .addOption(new Option('--status <status>', 'filter').choices(['processing', 'processed', 'failed', 'ignored']))
  .option('--limit <n>', 'max rows', '25')
  .action(async (o: { status?: 'processing' | 'processed' | 'failed' | 'ignored'; limit: string }) => {
    await withCtx(async (ctx) => {
      const rows = await ctx.repo.listEvents({ ...(o.status ? { status: o.status } : {}), limit: Number(o.limit) || 25 });
      for (const e of rows) print(`${e.receivedAt.toISOString()}  ${e.status.padEnd(10)} ${e.type.padEnd(40)} ${e.id}  ${e.outcome ?? ''}${e.error ? `  ERROR: ${e.error}` : ''}  (attempts ${e.attempts})`);
      if (!rows.length) print('no events');
    });
  });

program
  .command('replay')
  .description('re-process a stored webhook event (or fetch it from Stripe)')
  .argument('<eventId>')
  .action(async (id: string) => {
    await withCtx(async (ctx) => print(await replayEvent(ctx, id), true));
  });

program
  .command('notifications')
  .description('list queued / sent emails and team alerts')
  .option('--limit <n>', 'max rows', '25')
  .action(async (o: { limit: string }) => {
    await withCtx(async (ctx) => {
      for (const n of await ctx.repo.listNotifications(Number(o.limit) || 25))
        print(`${n.createdAt.toISOString()}  ${n.status.padEnd(8)} ${n.channel.padEnd(5)} ${(n.to ?? '-').padEnd(28)} ${n.subject}${n.lastError ? `  (${n.lastError})` : ''}`);
    });
  });

program
  .command('verify-signature')
  .description('check a raw webhook body + Stripe-Signature header against your secret(s)')
  .requiredOption('--payload <file>', 'file with the exact raw request body')
  .requiredOption('--header <value>', 'Stripe-Signature header value')
  .option('--secret <whsec>', 'secret (default STRIPE_WEBHOOK_SECRET)')
  .option('--tolerance <seconds>', 'max age; 0 disables the age check', '0')
  .action((o: { payload: string; header: string; secret?: string; tolerance: string }) => {
    const secrets = o.secret ? [o.secret] : loadConfig().STRIPE_WEBHOOK_SECRET;
    const tol = Number(o.tolerance);
    const ev = verifyWebhook(readFileSync(o.payload), o.header, secrets, tol > 0 ? tol : Number.MAX_SAFE_INTEGER);
    print(`valid signature: ${ev.type} ${ev.id} (livemode=${ev.livemode})`);
  });

program
  .command('send-event')
  .description('post a signed sample event to a running endpoint (tests a deployment end to end)')
  .requiredOption('--url <url>', 'e.g. https://billing.example.com/webhooks/stripe')
  .option('--type <type>', 'event type', 'customer.updated')
  .option('--bad-signature', 'sign with a wrong secret (expect 400)')
  .action(async (o: { url: string; type: string; badSignature?: boolean }) => {
    const cfg = loadConfig();
    const secret = o.badSignature ? 'whsec_wrong' : cfg.STRIPE_WEBHOOK_SECRET[0];
    if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is required');
    const id = `evt_cli_test_${Date.now()}`;
    const payload = JSON.stringify({ id, object: 'event', type: o.type, created: Math.floor(Date.now() / 1000), livemode: cfg.stripeMode === 'live', data: { object: { id: 'cus_cli_test', object: 'customer' } } });
    const res = await fetch(o.url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(payload, secret) }, body: payload, signal: AbortSignal.timeout(15_000) });
    print(`${res.status} ${await res.text()}`);
    if (o.badSignature ? res.status !== 400 : !res.ok) process.exitCode = 1;
  });

program.parseAsync().catch((err: unknown) => {
  const msg = err instanceof AppError ? `${err.code}: ${err.message}` : errMessage(err);
  process.stderr.write(`error: ${msg}\n`);
  process.exit(1);
});
