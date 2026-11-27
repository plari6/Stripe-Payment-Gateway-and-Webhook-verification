import { formatMoney } from '../stripe/normalize.ts';

export interface Brand {
  name: string;
  supportEmail: string;
  appUrl: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const fmtDate = (d: Date | null | undefined) =>
  d ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : 'soon';

function layout(brand: Brand, title: string, paragraphs: string[], cta?: { label: string; url: string }): RenderedEmail & { title: string } {
  const button = cta
    ? `<p style="margin:28px 0"><a href="${esc(cta.url)}" style="background:#4f46e5;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:600">${esc(cta.label)}</a></p>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;background:#f6f7fb;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:10px;padding:32px">
<tr><td><p style="font-weight:700;font-size:18px;margin:0 0 20px">${esc(brand.name)}</p>
<h1 style="font-size:20px;margin:0 0 16px">${esc(title)}</h1>
${paragraphs.map((p) => `<p style="line-height:1.55;margin:0 0 14px">${esc(p)}</p>`).join('\n')}
${button}
<p style="color:#6b7280;font-size:13px;margin-top:28px">Questions? Reply to this email or write to ${esc(brand.supportEmail)}.</p>
</td></tr></table></td></tr></table></body></html>`;
  const text = [title, '', ...paragraphs, ...(cta ? ['', `${cta.label}: ${cta.url}`] : []), '', `Questions? ${brand.supportEmail}`].join('\n');
  return { title, subject: title, text, html };
}

export interface PaymentFailedData {
  amount: number;
  currency: string;
  updateUrl: string;
  nextAttempt: Date | null;
  graceUntil: Date | null;
  failureMessage?: string | null;
  step: number;
  totalSteps: number;
}

/** Dunning sequence: friendly first notice → reminder → urgent → final notice. */
export function paymentFailedEmail(brand: Brand, d: PaymentFailedData): RenderedEmail {
  const amount = formatMoney(d.amount, d.currency);
  const isFirst = d.step === 0;
  const isFinal = d.step >= d.totalSteps - 1 && d.totalSteps > 1;
  const reason = d.failureMessage ? ` Your bank said: "${d.failureMessage}".` : '';
  const retry = d.nextAttempt ? ` We will try the card again on ${fmtDate(d.nextAttempt)}.` : '';
  const cta = { label: 'Update payment method', url: d.updateUrl };
  if (isFirst) {
    return layout(
      brand,
      `Your ${brand.name} payment didn't go through`,
      [
        `We tried to charge ${amount} for your ${brand.name} subscription, but the payment failed.${reason}`,
        `This usually happens when a card expires or the bank blocks the charge. It takes less than a minute to fix.${retry}`,
        `Your account stays fully active while you update your details.`,
      ],
      cta,
    );
  }
  if (isFinal) {
    return layout(
      brand,
      `Final notice: your ${brand.name} access ends ${fmtDate(d.graceUntil)}`,
      [
        `We still haven't been able to collect ${amount} for your subscription.`,
        `To keep your account, data and settings, please update your payment method before ${fmtDate(d.graceUntil)}. After that, access will be paused.`,
      ],
      cta,
    );
  }
  return layout(
    brand,
    `Reminder: please update your payment for ${brand.name}`,
    [
      `Your payment of ${amount} is still outstanding.${retry}`,
      `Update your card now to avoid any interruption${d.graceUntil ? ` (access is kept until ${fmtDate(d.graceUntil)})` : ''}.`,
    ],
    cta,
  );
}

export function actionRequiredEmail(brand: Brand, d: { amount: number; currency: string; url: string }): RenderedEmail {
  return layout(
    brand,
    `Please confirm your ${brand.name} payment`,
    [
      `Your bank needs you to confirm the payment of ${formatMoney(d.amount, d.currency)} (Strong Customer Authentication / 3D Secure).`,
      `Click the button below and follow your bank's steps. It only takes a moment.`,
    ],
    { label: 'Confirm payment', url: d.url },
  );
}

export function paymentRecoveredEmail(brand: Brand, d: { amount: number; currency: string }): RenderedEmail {
  return layout(brand, `Payment received - thank you!`, [
    `We received your payment of ${formatMoney(d.amount, d.currency)}. Your ${brand.name} subscription is fully active again.`,
    `No further action is needed.`,
  ]);
}

export function trialEndingEmail(brand: Brand, d: { trialEnd: Date | null; plan: string; amount: number | null; currency: string; manageUrl: string }): RenderedEmail {
  const price = d.amount != null ? ` Your ${d.plan} plan (${formatMoney(d.amount, d.currency)}) starts then.` : '';
  return layout(
    brand,
    `Your ${brand.name} trial ends ${fmtDate(d.trialEnd)}`,
    [`Thanks for trying ${brand.name}!${price}`, `You can review your plan or payment method at any time.`],
    { label: 'Manage subscription', url: d.manageUrl },
  );
}

export function subscriptionEndedEmail(brand: Brand, d: { plan: string | null; resubscribeUrl: string; unpaid: boolean }): RenderedEmail {
  return layout(
    brand,
    d.unpaid ? `Your ${brand.name} subscription was canceled for non-payment` : `Your ${brand.name} subscription has ended`,
    [
      d.unpaid
        ? `We couldn't collect payment after several attempts, so your ${d.plan ?? ''} subscription was canceled.`.replace('  ', ' ')
        : `Your ${d.plan ?? ''} subscription has ended. We're sorry to see you go.`.replace('  ', ' '),
      `Your data is kept for 30 days. You can come back at any time and pick up where you left off.`,
    ],
    { label: 'Reactivate', url: d.resubscribeUrl },
  );
}

/** Short plain-text alerts for the team channel (Slack). */
export const teamMessages = {
  paymentFailed: (d: { email: string | null; amount: number; currency: string; attempt: number; highValue: boolean; customerId: string; mode: string }) =>
    `${d.highValue ? ':rotating_light: *High-value* payment failed' : ':warning: Payment failed'}: ${formatMoney(d.amount, d.currency)} from ${d.email ?? d.customerId} (attempt ${d.attempt}). ${dash(d.mode, `customers/${d.customerId}`)}`,
  recovered: (d: { email: string | null; amount: number; currency: string; days: number }) =>
    `:white_check_mark: Recovered ${formatMoney(d.amount, d.currency)} from ${d.email ?? 'customer'} after ${d.days} day(s) in dunning.`,
  lost: (d: { email: string | null; amount: number; currency: string; mrr: number }) =>
    `:x: Lost to non-payment: ${d.email ?? 'customer'} (${formatMoney(d.amount, d.currency)} unpaid, ${formatMoney(d.mrr, d.currency)} MRR).`,
  cancelScheduled: (d: { email: string | null; plan: string | null; mrr: number; currency: string; at: Date | null; reason: string | null }) =>
    `:hourglass: Cancellation scheduled: ${d.email ?? 'customer'} (${d.plan ?? 'plan'}, ${formatMoney(d.mrr, d.currency)} MRR) ends ${fmtDate(d.at)}${d.reason ? `, reason: ${d.reason}` : ''}. Save window is open.`,
  dispute: (d: { amount: number; currency: string; reason: string; chargeId: string; mode: string }) =>
    `:rotating_light: Dispute opened: ${formatMoney(d.amount, d.currency)}, reason "${d.reason}". Respond before the deadline. ${dash(d.mode, `payments/${d.chargeId}`)}`,
};

function dash(mode: string, path: string) {
  return `https://dashboard.stripe.com/${mode === 'live' ? '' : 'test/'}${path}`;
}
