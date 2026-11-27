import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { Ctx } from '../context.ts';
import { absoluteUrl } from '../config.ts';
import { createCheckout, createPortal } from '../billing/checkout.ts';
import { getAccess, pickSubscription } from '../billing/access.ts';
import { runDunning } from '../billing/dunning.ts';
import { deliverEvents } from '../billing/deliver.ts';
import { formatMoney } from '../stripe/normalize.ts';
import type { FakeStripe } from '../stripe/fake.ts';
import type { ManualClock } from '../clock.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:0;background:#f6f7fb;color:#1f2937}
main{max-width:920px;margin:0 auto;padding:32px 20px}h1{font-size:24px}h2{font-size:17px;margin-top:28px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:18px}
.price{font-size:26px;font-weight:700}.muted{color:#6b7280;font-size:13px}
button,.btn{background:#4f46e5;color:#fff;border:0;border-radius:6px;padding:9px 14px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block;font-size:14px}
button.secondary{background:#e5e7eb;color:#111827}button.danger{background:#dc2626}
input{padding:8px;border:1px solid #d1d5db;border-radius:6px;width:100%;box-sizing:border-box;margin:4px 0 10px}
.ok{color:#047857;font-weight:700}.bad{color:#b91c1c;font-weight:700}.warn{color:#b45309;font-weight:700}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{text-align:left;padding:6px;border-bottom:1px solid #eee;vertical-align:top}
form.inline{display:inline-block;margin:0 6px 8px 0}.banner{background:#fef3c7;border:1px solid #fcd34d;padding:10px 14px;border-radius:8px;font-size:13px}
</style></head><body><main>${body}</main></body></html>`;
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** Demo pages. Enabled with --demo (fake Stripe) or DEMO_PAGE=true (real Stripe test mode). Not for production. */
export function mountDemo(app: Express, ctx: Ctx, demo?: { fake: FakeStripe; clock: ManualClock }) {
  const form = express.urlencoded({ extended: false, limit: '8kb' });
  const banner = demo
    ? `<p class="banner">Offline demo: fake Stripe, in-memory database, simulated clock (now <b>${'${NOW}'}</b>). Every event still goes through real webhook signature verification.</p>`
    : `<p class="banner">Demo page on Stripe <b>${esc(ctx.cfg.stripeMode)}</b> mode. Use test cards like 4242 4242 4242 4242. Disable with DEMO_PAGE=false in production.</p>`;
  const top = () => banner.replace('${NOW}', esc(ctx.now().toISOString().slice(0, 16).replace('T', ' ')));

  app.get('/', (_req, res) => {
    const cards = ctx.catalog.plans
      .map(
        (p) => `<div class="card"><h2 style="margin-top:0">${esc(p.product)} <span class="muted">/ ${esc(p.interval)}</span></h2>
<div class="price">${esc(formatMoney(p.amount, p.currency))}</div><p class="muted">${esc(p.description ?? '')}</p>
<ul>${p.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>${p.trialDays ? `<p class="muted">${p.trialDays}-day free trial</p>` : ''}
<button name="plan" value="${esc(p.key)}" form="subscribe">Choose ${esc(p.product)}</button></div>`,
      )
      .join('');
    res.type('html').send(
      page(
        `${ctx.cfg.BRAND_NAME} pricing`,
        `${top()}<h1>${esc(ctx.cfg.BRAND_NAME)} plans</h1>
<form id="subscribe" method="post" action="/demo/subscribe" class="card" style="max-width:420px">
<label>User id (your app's user id)<input name="userId" value="user_demo_1" required maxlength="128"></label>
<label>Email<input name="email" type="email" value="founder@example.com" required></label></form>
<h2>Pick a plan</h2><div class="grid">${cards}</div>`,
      ),
    );
  });

  app.post('/demo/subscribe', form, wrap(async (req, res) => {
    const userId = String(req.body.userId ?? '');
    const out = await createCheckout(ctx, {
      userId,
      email: String(req.body.email ?? ''),
      plan: String(req.body.plan ?? ''),
      successUrl: absoluteUrl(ctx.cfg, `/demo/account?uid=${encodeURIComponent(userId)}&session_id={CHECKOUT_SESSION_ID}`),
      cancelUrl: absoluteUrl(ctx.cfg, '/billing/cancel'),
    });
    res.redirect(303, out.url);
  }));

  app.post('/demo/portal', form, wrap(async (req, res) => {
    const out = await createPortal(ctx, String(req.body.userId ?? ''), absoluteUrl(ctx.cfg, `/demo/account?uid=${encodeURIComponent(String(req.body.userId ?? ''))}`));
    res.redirect(303, out.url);
  }));

  app.get('/billing/success', (_req, res) => {
    res.type('html').send(page('Thank you', `<h1>Thank you!</h1><p>Your subscription is being activated. Access is granted as soon as Stripe confirms the payment via webhook.</p>`));
  });
  app.get('/billing/cancel', (_req, res) => {
    res.type('html').send(page('Checkout canceled', `<h1>Checkout canceled</h1><p>No charge was made.</p><p><a class="btn" href="/">Back to plans</a></p>`));
  });

  app.get('/demo/account', wrap(async (req, res) => {
    const uid = String(req.query.uid ?? '');
    const access = await getAccess(ctx, uid);
    const customer = await ctx.repo.getCustomerByUserId(uid);
    const subs = await ctx.repo.listSubscriptionsForUser(uid, customer?.stripeCustomerId);
    const sub = pickSubscription(subs);
    const cases = customer ? await ctx.repo.listDunningCases({ customerId: customer.stripeCustomerId }) : [];
    const notes = (await ctx.repo.listNotifications(40)).filter((n) => n.channel === 'team' || (customer && n.to === customer.email)).slice(0, 15);
    const cls = access.hasAccess ? (access.reason === 'grace_period' || access.reason === 'canceling' ? 'warn' : 'ok') : 'bad';
    const action = (name: string, label: string, style = '') =>
      `<form class="inline" method="post" action="/demo/action"><input type="hidden" name="uid" value="${esc(uid)}"><button class="${style}" name="action" value="${name}">${esc(label)}</button></form>`;
    const fakeActions = demo && sub
      ? `<h2>Simulate what happens next</h2><div class="card">
${action('renew_ok', 'Renewal succeeds')}${action('renew_fail', 'Renewal fails (card declined)', 'danger')}${action('renew_3ds', 'Renewal needs 3D Secure', 'secondary')}
${action('retry', 'Stripe Smart Retry', 'secondary')}${action('update_card', 'Customer updates card', 'secondary')}${action('skip_days', 'Skip 3 days + run dunning', 'secondary')}
${action('schedule_cancel', 'Cancel at period end', 'secondary')}${action('cancel_unpaid', 'Stripe cancels after failed retries', 'danger')}${action('trial_will_end', 'Trial ends in 3 days', 'secondary')}</div>`
      : '';
    res.type('html').send(
      page(
        'Account',
        `${top()}<h1>Account: ${esc(uid)}</h1>
<div class="grid"><div class="card"><div class="muted">Access to the paid product</div><div class="${cls}" style="font-size:22px">${access.hasAccess ? 'GRANTED' : 'BLOCKED'}</div>
<div class="muted">reason: ${esc(access.reason)}${access.graceUntil ? `<br>grace until ${esc(access.graceUntil.slice(0, 10))}` : ''}</div>
${access.updatePaymentUrl ? `<p><a class="btn" href="${esc(access.updatePaymentUrl)}">Fix payment</a></p>` : ''}</div>
<div class="card"><div class="muted">Subscription</div>${sub ? `<b>${esc(sub.planKey ?? sub.items[0]?.priceId)}</b> - ${esc(sub.status)}${sub.cancelAtPeriodEnd ? ' (cancels at period end)' : ''}<br><span class="muted">${esc(formatMoney(sub.mrr, sub.currency))} MRR, period ends ${esc(sub.currentPeriodEnd?.toISOString().slice(0, 10) ?? '-')}</span>` : 'none yet - <a href="/">choose a plan</a>'}
${customer ? `<form method="post" action="/demo/portal" style="margin-top:10px"><input type="hidden" name="userId" value="${esc(uid)}"><button class="secondary">Manage billing (portal)</button></form>` : ''}</div></div>
${fakeActions}
<h2>Dunning cases</h2><div class="card">${cases.length ? `<table><tr><th>Invoice</th><th>Status</th><th>Amount</th><th>Attempts</th><th>Reminders</th><th>Started</th></tr>${cases.map((c) => `<tr><td>${esc(c.invoiceId)}</td><td>${esc(c.status)}${c.resolution ? ` (${esc(c.resolution)})` : ''}</td><td>${esc(formatMoney(c.amountDue, c.currency))}</td><td>${c.attemptCount}</td><td>${c.remindersSent}</td><td>${esc(c.startedAt.toISOString().slice(0, 10))}</td></tr>`).join('')}</table>` : '<span class="muted">none</span>'}</div>
<h2>Emails and team alerts sent</h2><div class="card">${notes.length ? `<table><tr><th>When</th><th>Channel</th><th>To</th><th>Subject / message</th><th>Status</th></tr>${notes.map((n) => `<tr><td>${esc(n.createdAt.toISOString().slice(5, 16).replace('T', ' '))}</td><td>${esc(n.channel)}</td><td>${esc(n.to ?? 'team')}</td><td>${esc(n.channel === 'team' ? n.text : n.subject)}</td><td>${esc(n.status)}</td></tr>`).join('')}</table>` : '<span class="muted">none</span>'}</div>
<p><a href="/">Plans</a> · <a href="/api/report">JSON report</a></p>`,
      ),
    );
  }));

  if (!demo) return;
  const { fake, clock } = demo;

  app.get('/demo/checkout/:id', (req, res) => {
    const s = fake.sessions.get(String(req.params.id));
    if (!s) return res.status(404).type('html').send(page('Not found', '<h1>Unknown checkout session</h1>'));
    const priceId = s.params.line_items?.[0]?.price;
    const price = priceId ? fake.pricesById.get(priceId) : undefined;
    const trial = s.params.subscription_data?.trial_period_days;
    res.type('html').send(
      page(
        'Fake Stripe Checkout',
        `${top()}<h1>Stripe Checkout (simulated)</h1><div class="card" style="max-width:420px">
<p><b>${esc(s.params.metadata?.plan)}</b> - ${esc(price ? formatMoney(price.unit_amount, price.currency) : '')} / ${esc(price?.recurring?.interval)}</p>
${trial ? `<p class="muted">${trial}-day free trial, then billed automatically.</p>` : ''}
<p class="muted">Card 4242 4242 4242 4242 (simulated)</p>
<form method="post" action="/demo/checkout/${esc(s.id)}/pay"><button>Subscribe</button></form>
<p><a href="${esc(s.params.cancel_url)}">Cancel</a></p></div>`,
      ),
    );
  });

  app.post('/demo/checkout/:id/pay', wrap(async (req, res) => {
    const s = fake.sessions.get(String(req.params.id));
    if (!s) return res.status(404).send('unknown session');
    fake.completeCheckout(s.id);
    await deliverEvents(ctx, fake.drain());
    res.redirect(303, String(s.params.success_url).replace('{CHECKOUT_SESSION_ID}', s.id));
  }));

  app.get('/demo/portal/:customerId', wrap(async (req, res) => {
    const customer = await ctx.repo.getCustomerByStripeId(String(req.params.customerId));
    if (!customer) return res.status(404).send('unknown customer');
    res.type('html').send(
      page(
        'Billing portal',
        `${top()}<h1>Stripe Billing Portal (simulated)</h1><div class="card" style="max-width:420px"><p>${esc(customer.email)}</p>
<form method="post" action="/demo/action"><input type="hidden" name="uid" value="${esc(customer.userId)}"><button name="action" value="update_card">Save new card</button></form>
<p><a href="/demo/account?uid=${esc(encodeURIComponent(customer.userId))}">Return</a></p></div>`,
      ),
    );
  }));

  app.post('/demo/action', form, wrap(async (req, res) => {
    const uid = String(req.body.uid ?? '');
    const customer = await ctx.repo.getCustomerByUserId(uid);
    const sub = customer ? pickSubscription(await ctx.repo.listSubscriptionsForUser(uid, customer.stripeCustomerId)) : null;
    if (!customer || !sub) return res.redirect(303, `/demo/account?uid=${encodeURIComponent(uid)}`);
    const id = sub.stripeSubscriptionId;
    switch (String(req.body.action)) {
      case 'renew_ok':
        fake.cardWorks.set(customer.stripeCustomerId, true);
        fake.renew(id);
        break;
      case 'renew_fail':
        fake.cardWorks.set(customer.stripeCustomerId, false);
        fake.renew(id);
        break;
      case 'renew_3ds':
        fake.renewRequiringAction(id);
        break;
      case 'retry':
        try {
          fake.retry(id);
        } catch {
          /* nothing open */
        }
        break;
      case 'update_card':
        fake.updateCard(customer.stripeCustomerId, true);
        break;
      case 'skip_days':
        clock.advanceDays(3);
        break;
      case 'schedule_cancel':
        fake.scheduleCancel(id);
        break;
      case 'cancel_unpaid':
        fake.cancel(id, 'payment_failed');
        break;
      case 'trial_will_end':
        fake.trialWillEnd(id);
        break;
    }
    // Deliver until quiet: handlers (e.g. retry on card update) can cause follow-up events.
    for (let i = 0; i < 5; i++) {
      const events = fake.drain();
      if (!events.length) break;
      await deliverEvents(ctx, events);
    }
    await runDunning(ctx);
    res.redirect(303, `/demo/account?uid=${encodeURIComponent(uid)}`);
  }));
}
