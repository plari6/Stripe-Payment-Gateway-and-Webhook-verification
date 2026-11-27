import type { Config } from './config.ts';
import type { Repo } from './db/repo.ts';
import type { StripeApi } from './stripe/client.ts';
import type { Notifier } from './notify/dispatcher.ts';
import type { Logger } from './log.ts';
import type { PlanCatalog } from './billing/plans.ts';
import type { Brand } from './notify/templates.ts';

/** Everything a billing operation needs, passed explicitly so tests can swap any part. */
export interface Ctx {
  cfg: Config;
  repo: Repo;
  /** null when no STRIPE_SECRET_KEY is set (webhook payloads are then used as-is). */
  stripe: StripeApi | null;
  notifier: Notifier;
  catalog: PlanCatalog;
  log: Logger;
  now: () => Date;
  brand: Brand;
}

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

export function requireStripe(ctx: Ctx): StripeApi {
  if (!ctx.stripe) throw new AppError(503, 'stripe_not_configured', 'STRIPE_SECRET_KEY is not set');
  return ctx.stripe;
}
