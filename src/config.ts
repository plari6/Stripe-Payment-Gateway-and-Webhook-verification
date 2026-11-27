import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PlanSchema = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,60}$/, 'plan key: lowercase letters, digits, - and _'),
  product: z.string().min(1),
  description: z.string().optional(),
  amount: z.number().int().positive(),
  interval: z.enum(['day', 'week', 'month', 'year']),
  intervalCount: z.number().int().positive().default(1),
  trialDays: z.number().int().min(0).max(730).default(0),
  features: z.array(z.string()).default([]),
});

const CatalogSchema = z.object({
  currency: z.string().length(3).transform((c) => c.toLowerCase()),
  plans: z.array(PlanSchema).min(1),
});

export type Plan = z.infer<typeof PlanSchema> & { currency: string };

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : /^(1|true|yes|on)$/i.test(v)));
const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().min(0));
const list = z
  .string()
  .optional()
  .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean));

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: int(4242),
  APP_URL: z.string().url().default('http://localhost:4242'),
  APP_API_KEY: z.string().optional(),
  TRUST_PROXY: z.string().optional(),

  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: list,
  STRIPE_FETCH_LATEST: bool(true),
  STRIPE_AUTOMATIC_TAX: bool(false),
  STRIPE_ALLOW_PROMO_CODES: bool(true),
  WEBHOOK_TOLERANCE_SECONDS: int(300),

  MONGODB_URI: z.string().optional(),
  MONGODB_DB: z.string().default('billing'),

  PLANS_FILE: z.string().optional(),
  SUCCESS_PATH: z.string().default('/billing/success?session_id={CHECKOUT_SESSION_ID}'),
  CANCEL_PATH: z.string().default('/billing/cancel'),
  PORTAL_RETURN_PATH: z.string().default('/account'),
  PRICING_PATH: z.string().default('/pricing'),

  GRACE_DAYS: int(7),
  DUNNING_SCHEDULE_DAYS: z
    .string()
    .default('0,3,5,6')
    .transform((v) => v.split(',').map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)),
  RETRY_ON_CARD_UPDATE: bool(true),
  HIGH_VALUE_AMOUNT: int(50000),
  SCHEDULER_INTERVAL_SECONDS: int(300),

  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('Billing <billing@example.com>'),
  EMAIL_REPLY_TO: z.string().optional(),
  BRAND_NAME: z.string().default('Acme SaaS'),
  SUPPORT_EMAIL: z.string().default('support@example.com'),
  SLACK_WEBHOOK_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  OUTBOX_FILE: z.string().optional(),

  DEMO_PAGE: bool(false),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});

export type Env = z.infer<typeof EnvSchema>;

export interface Config extends Env {
  plans: Plan[];
  stripeMode: 'test' | 'live' | 'none';
}

export function loadPlans(file?: string): Plan[] {
  const path = file ? resolve(file) : resolve(PROJECT_ROOT, 'config/plans.json');
  if (!existsSync(path)) throw new Error(`plans file not found: ${path}`);
  const parsed = CatalogSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`invalid plans file ${path}: ${z.prettifyError(parsed.error)}`);
  const keys = new Set<string>();
  for (const p of parsed.data.plans) {
    if (keys.has(p.key)) throw new Error(`duplicate plan key "${p.key}" in ${path}`);
    keys.add(p.key);
  }
  return parsed.data.plans.map((p) => ({ ...p, currency: parsed.data.currency }));
}

export function stripeModeOf(key?: string): Config['stripeMode'] {
  if (!key) return 'none';
  if (/^(sk|rk)_live_/.test(key)) return 'live';
  if (/^(sk|rk)_test_/.test(key)) return 'test';
  return 'none';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(`invalid environment: ${z.prettifyError(parsed.error)}`);
  const cfg: Config = {
    ...parsed.data,
    plans: loadPlans(parsed.data.PLANS_FILE),
    stripeMode: stripeModeOf(parsed.data.STRIPE_SECRET_KEY),
    ...overrides,
  };
  if (cfg.DUNNING_SCHEDULE_DAYS.length === 0) cfg.DUNNING_SCHEDULE_DAYS = [0];
  return cfg;
}

export function absoluteUrl(cfg: Pick<Config, 'APP_URL'>, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return cfg.APP_URL.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`);
}
