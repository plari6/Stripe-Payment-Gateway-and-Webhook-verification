import express, { type NextFunction, type Request, type Response } from 'express';
import type { Ctx } from '../context.ts';
import { AppError } from '../context.ts';
import { errMessage } from '../log.ts';
import { handleWebhook } from '../billing/processor.ts';
import { createCheckout, createPortal } from '../billing/checkout.ts';
import { getAccess } from '../billing/access.ts';
import { buildReport } from '../billing/report.ts';
import { rateLimit, requireApiKey, securityHeaders } from './security.ts';
import { mountDemo } from './demo.ts';
import type { FakeStripe } from '../stripe/fake.ts';
import type { ManualClock } from '../clock.ts';

export interface HttpOptions {
  /** Present only in --demo mode: enables the fake checkout / portal pages. */
  demo?: { fake: FakeStripe; clock: ManualClock };
}

const asyncRoute =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

export function createHttpApp(ctx: Ctx, opts: HttpOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (ctx.cfg.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(ctx.cfg.TRUST_PROXY) ? Number(ctx.cfg.TRUST_PROXY) : ctx.cfg.TRUST_PROXY);
  app.use(securityHeaders);

  app.get('/health', asyncRoute(async (_req, res) => {
    const db = await ctx.repo.ping();
    res.status(db ? 200 : 503).json({ ok: db, db: db ? 'up' : 'down', store: ctx.repo.kind, stripe: ctx.stripe ? ctx.cfg.stripeMode : 'not_configured' });
  }));

  // Stripe webhooks need the exact raw bytes for signature verification, so this route is
  // registered BEFORE any JSON parser and uses express.raw().
  app.post(
    '/webhooks/stripe',
    rateLimit({ windowMs: 60_000, max: 1200, name: 'webhooks' }),
    express.raw({ type: () => true, limit: '512kb' }),
    asyncRoute(async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const result = await handleWebhook(ctx, body, req.headers['stripe-signature']);
      res.status(result.httpStatus).json(result.body);
    }),
  );

  const api = express.Router();
  api.use(rateLimit({ windowMs: 60_000, max: 120, name: 'api' }));
  api.use(express.json({ limit: '32kb' }));

  api.get('/plans', (_req, res) => {
    res.json({
      plans: ctx.catalog.plans.map((p) => ({ key: p.key, product: p.product, description: p.description ?? null, amount: p.amount, currency: p.currency, interval: p.interval, intervalCount: p.intervalCount, trialDays: p.trialDays, features: p.features })),
    });
  });

  const auth = requireApiKey(ctx.cfg.APP_API_KEY, Boolean(opts.demo));
  api.post('/checkout', auth, asyncRoute(async (req, res) => {
    const b = req.body ?? {};
    const out = await createCheckout(ctx, { userId: String(b.userId ?? ''), email: String(b.email ?? ''), plan: String(b.plan ?? ''), quantity: b.quantity === undefined ? 1 : Number(b.quantity) });
    res.status(201).json(out);
  }));
  api.post('/portal', auth, asyncRoute(async (req, res) => {
    res.json(await createPortal(ctx, String(req.body?.userId ?? ''), typeof req.body?.returnUrl === 'string' ? req.body.returnUrl : undefined));
  }));
  api.get('/access/:userId', auth, asyncRoute(async (req, res) => {
    res.json(await getAccess(ctx, String(req.params.userId)));
  }));
  api.get('/report', auth, asyncRoute(async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days ?? 30) || 30));
    res.json(await buildReport(ctx, days));
  }));
  app.use('/api', api);

  if (opts.demo || ctx.cfg.DEMO_PAGE) mountDemo(app, ctx, opts.demo);

  app.use((_req: Request, res: Response) => res.status(404).json({ error: 'not_found' }));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: err.code, message: err.message, ...(err.details ?? {}) });
    const e = err as { type?: string; statusCode?: number; code?: string; message?: string };
    if (e?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (e?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
    if (typeof e?.type === 'string' && e.type.startsWith('Stripe')) {
      ctx.log.error('Stripe API error', { type: e.type, code: e.code, message: errMessage(err) });
      return res.status(502).json({ error: 'stripe_error', code: e.code ?? e.type });
    }
    ctx.log.error('unhandled error', { error: errMessage(err) });
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}
