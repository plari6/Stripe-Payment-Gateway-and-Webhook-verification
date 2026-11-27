import { createHash } from 'node:crypto';
import type Stripe from 'stripe';
import { absoluteUrl } from '../config.ts';
import { AppError, requireStripe, type Ctx } from '../context.ts';
import type { CustomerRecord } from '../types.ts';
import { getAccess } from './access.ts';

export interface CheckoutInput {
  userId: string;
  email: string;
  plan: string;
  quantity?: number;
  successUrl?: string;
  cancelUrl?: string;
}

export interface CheckoutResult {
  sessionId: string;
  url: string;
  plan: string;
  trialDays: number;
  customerId: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hashKey(prefix: string, value: unknown): string {
  return `${prefix}-${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40)}`;
}

/** Returns the user's Stripe customer, creating it once (idempotent on userId). */
export async function ensureCustomer(ctx: Ctx, userId: string, email: string): Promise<CustomerRecord> {
  const existing = await ctx.repo.getCustomerByUserId(userId);
  if (existing) {
    if (existing.email !== email) return ctx.repo.upsertCustomer({ ...existing, email });
    return existing;
  }
  const stripe = requireStripe(ctx);
  const customer = await stripe.customers.create(
    { email, metadata: { userId } },
    // Same key for the same user: a retry or a double click never creates a second customer.
    { idempotencyKey: hashKey('customer', { userId, mode: ctx.cfg.stripeMode }) },
  );
  return ctx.repo.upsertCustomer({ userId, email, stripeCustomerId: customer.id });
}

/**
 * Creates a Stripe Checkout Session for a subscription plan.
 * - The plan key must exist in the catalog (no client-supplied prices or amounts).
 * - Users who already have a live subscription get 409 + a portal hint (no double billing).
 * - The free trial is given once per user.
 */
export async function createCheckout(ctx: Ctx, input: CheckoutInput): Promise<CheckoutResult> {
  const userId = input.userId?.trim();
  const email = input.email?.trim().toLowerCase();
  if (!userId || userId.length > 128) throw new AppError(400, 'invalid_user', 'userId is required (max 128 chars)');
  if (!email || !EMAIL_RE.test(email) || email.length > 254) throw new AppError(400, 'invalid_email', 'a valid email is required');
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw new AppError(400, 'invalid_quantity', 'quantity must be 1-1000');

  const stripe = requireStripe(ctx);
  const access = await getAccess(ctx, userId);
  if (access.hasAccess || access.status === 'past_due' || access.status === 'unpaid') {
    throw new AppError(409, 'already_subscribed', 'user already has a subscription; use the billing portal to change plan or payment method', {
      status: access.status,
      plan: access.plan,
    });
  }

  const { priceId, plan } = await ctx.catalog.resolvePrice(stripe, input.plan, ctx.log);
  const customer = await ensureCustomer(ctx, userId, email);
  const trialDays = plan.trialDays > 0 && !customer.trialUsed ? plan.trialDays : 0;
  const metadata = { userId, plan: plan.key };

  const params: Stripe.Checkout.SessionCreateParams = {
    mode: 'subscription',
    customer: customer.stripeCustomerId,
    client_reference_id: userId,
    line_items: [{ price: priceId, quantity }],
    success_url: input.successUrl ?? absoluteUrl(ctx.cfg, ctx.cfg.SUCCESS_PATH),
    cancel_url: input.cancelUrl ?? absoluteUrl(ctx.cfg, ctx.cfg.CANCEL_PATH),
    allow_promotion_codes: ctx.cfg.STRIPE_ALLOW_PROMO_CODES,
    billing_address_collection: ctx.cfg.STRIPE_AUTOMATIC_TAX ? 'required' : 'auto',
    payment_method_collection: 'always',
    metadata,
    subscription_data: {
      metadata,
      ...(trialDays
        ? { trial_period_days: trialDays, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } }
        : {}),
    },
    ...(ctx.cfg.STRIPE_AUTOMATIC_TAX
      ? { automatic_tax: { enabled: true }, customer_update: { address: 'auto', name: 'auto' }, tax_id_collection: { enabled: true } }
      : {}),
  };

  // Identical requests within the same minute return the same session (double-click safe).
  const minute = Math.floor(ctx.now().getTime() / 60_000);
  const session = await stripe.checkout.sessions.create(params, { idempotencyKey: hashKey('checkout', { params, minute }) });
  if (!session.url) throw new AppError(502, 'no_checkout_url', 'Stripe returned no checkout URL');
  ctx.log.info('checkout session created', { userId, plan: plan.key, session: session.id, trialDays });
  return { sessionId: session.id, url: session.url, plan: plan.key, trialDays, customerId: customer.stripeCustomerId };
}

/** Stripe Billing Portal: customers update cards, switch plans, download invoices or cancel. */
export async function createPortal(ctx: Ctx, userId: string, returnUrl?: string): Promise<{ url: string }> {
  const customer = await ctx.repo.getCustomerByUserId(userId);
  if (!customer) throw new AppError(404, 'no_customer', `no billing customer for user "${userId}"`);
  const stripe = requireStripe(ctx);
  const session = await stripe.billingPortal.sessions.create({
    customer: customer.stripeCustomerId,
    return_url: returnUrl ?? absoluteUrl(ctx.cfg, ctx.cfg.PORTAL_RETURN_PATH),
  });
  return { url: session.url };
}
