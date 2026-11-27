import { resolve } from 'node:path';
import { loadConfig, PROJECT_ROOT, type Config } from './config.ts';
import type { Ctx } from './context.ts';
import type { Repo } from './db/repo.ts';
import { MemoryRepo } from './db/memory.ts';
import { MongoRepo } from './db/mongo.ts';
import { createStripeClient, type StripeApi } from './stripe/client.ts';
import { FakeStripe } from './stripe/fake.ts';
import { Notifier } from './notify/dispatcher.ts';
import { consoleSender, fileSender, memorySender, resendSender, slackSender, type Sender } from './notify/channels.ts';
import { PlanCatalog } from './billing/plans.ts';
import { createLogger, type Logger } from './log.ts';
import { ManualClock } from './clock.ts';
import type { NotificationChannel } from './types.ts';

export interface ContextDeps {
  repo?: Repo;
  stripe?: StripeApi | null;
  senders?: Partial<Record<NotificationChannel, Sender>>;
  log?: Logger;
  now?: () => Date;
}

export function defaultSenders(cfg: Config, log: Logger): Partial<Record<NotificationChannel, Sender>> {
  const outbox = fileSender(resolve(cfg.OUTBOX_FILE ?? resolve(PROJECT_ROOT, 'data/outbox.jsonl')));
  return {
    email: cfg.RESEND_API_KEY ? resendSender({ apiKey: cfg.RESEND_API_KEY, from: cfg.EMAIL_FROM, ...(cfg.EMAIL_REPLY_TO ? { replyTo: cfg.EMAIL_REPLY_TO } : {}) }) : outbox,
    team: cfg.SLACK_WEBHOOK_URL ? slackSender({ webhookUrl: cfg.SLACK_WEBHOOK_URL }) : consoleSender(log),
  };
}

/** Production wiring: MongoDB + real Stripe + Resend/Slack (or the outbox file). */
export async function createContext(cfg: Config = loadConfig(), deps: ContextDeps = {}): Promise<Ctx> {
  const log = deps.log ?? createLogger(cfg.LOG_LEVEL);
  let repo = deps.repo;
  if (!repo) {
    if (!cfg.MONGODB_URI) throw new Error('MONGODB_URI is not set (or run with --demo for an in-memory demo)');
    repo = new MongoRepo(cfg.MONGODB_URI, cfg.MONGODB_DB);
  }
  await repo.init();
  const stripe = deps.stripe !== undefined ? deps.stripe : cfg.STRIPE_SECRET_KEY ? createStripeClient(cfg.STRIPE_SECRET_KEY) : null;
  const now = deps.now ?? (() => new Date());
  return {
    cfg,
    repo,
    stripe,
    notifier: new Notifier(repo, deps.senders ?? defaultSenders(cfg, log), log, now),
    catalog: new PlanCatalog(cfg.plans),
    log,
    now,
    brand: { name: cfg.BRAND_NAME, supportEmail: cfg.SUPPORT_EMAIL, appUrl: cfg.APP_URL },
  };
}

export interface DemoKit {
  ctx: Ctx;
  fake: FakeStripe;
  clock: ManualClock;
  repo: MemoryRepo;
  outbox: ReturnType<typeof memorySender>;
}

/**
 * Offline demo: in-memory DB, FakeStripe with the plan catalog seeded, a movable clock and a
 * webhook secret, so the full flow (checkout -> failed renewal -> dunning -> recovery) runs
 * with no Stripe account, no MongoDB and no email provider.
 */
export async function createDemoContext(overrides: Partial<Config> = {}, log?: Logger): Promise<DemoKit> {
  const env = { ...process.env, MONGODB_URI: '', STRIPE_SECRET_KEY: '', RESEND_API_KEY: '', SLACK_WEBHOOK_URL: '' };
  const cfg = loadConfig(env, {
    STRIPE_WEBHOOK_SECRET: ['whsec_demo_secret_do_not_use_in_production'],
    STRIPE_FETCH_LATEST: true,
    stripeMode: 'none',
    DEMO_PAGE: true,
    ...overrides,
  });
  const clock = new ManualClock();
  const fake = new FakeStripe({ appUrl: cfg.APP_URL, now: clock.unix });
  fake.seedPlans(cfg.plans);
  const repo = new MemoryRepo();
  const logger = log ?? createLogger(cfg.LOG_LEVEL);
  const outbox = memorySender();
  const tee = (a: Sender, b: Sender): Sender => ({ name: `${a.name}+${b.name}`, send: async (n) => (await a.send(n), b.send(n)) });
  const ctx = await createContext(cfg, {
    repo,
    stripe: fake,
    log: logger,
    now: clock.now,
    senders: { email: tee(outbox, consoleSender(logger)), team: tee(outbox, consoleSender(logger)) },
  });
  return { ctx, fake, clock, repo, outbox };
}
