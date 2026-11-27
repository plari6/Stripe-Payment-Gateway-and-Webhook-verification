# Stripe Payment Gateway & Webhook Verification

A secure billing backend for subscription SaaS. It runs Stripe Checkout for recurring plans, verifies every Stripe webhook, keeps subscription state in MongoDB, tells your app who may use the paid product, and recovers failed payments with a dunning flow (emails, grace period, retry when the card is updated, team alerts).

**Stack:** TypeScript (Node 24, no build step) - Stripe SDK 23, Express 5, MongoDB driver 7, zod. Stripe payloads move money, so wrong fields should be caught by types, not by customers.

```
SaaS app ──POST /api/checkout──▶ billing ──▶ Stripe Checkout (hosted, PCI-free)
                                   ▲
Stripe ──POST /webhooks/stripe─────┘  verify signature → dedupe → apply → notify
                                         │
SaaS app ──GET /api/access/:userId──▶ { hasAccess, reason, graceUntil, updatePaymentUrl }
```

## Try it in 30 seconds (no keys, no database)

```bash
npm install
node bin/billing.ts simulate            # 5 scenarios through the real webhook pipeline
node bin/billing.ts serve --demo        # click through it at http://localhost:4242
```

`simulate` prints a timeline like this:

```
[day 44] Next month: renewal fails, card declined
    webhook invoice.payment_failed                   200 dunning_started
    webhook customer.subscription.updated            200 subscription_past_due
    -> [email to jane@customer.io] Your Acme SaaS payment didn't go through
    -> [team] :warning: Payment failed: $99.00 from jane@customer.io (attempt 1)
    access: GRANTED (grace_period)

[day 47] Customer clicks the email link and saves a new card
    webhook customer.updated                         200 payment_method_updated:retried_1_of_1
    webhook invoice.paid                             200 dunning_recovered
    -> [email to jane@customer.io] Payment received - thank you!
    access: GRANTED (active)
```

Scenarios: `recovered`, `lost`, `3ds`, `cancel`, `security` (forged, tampered, replayed and duplicate webhooks).

The `--demo` server has a pricing page, a simulated Checkout, and an account page with buttons such as "Renewal fails", "Customer updates card" and "Skip 3 days". It shows access, dunning cases and every email and team alert as they happen.

## What it does

| Area | Details |
|---|---|
| Checkout | Subscription Checkout Sessions from a plan allowlist (`config/plans.json`). Clients send a plan key, never a price. One Stripe customer per user, free trial once per user, promo codes, optional Stripe Tax, idempotency keys (double-click safe), 409 if the user already subscribes. |
| Webhook security | Signature check on the raw bytes (Stripe SDK `constructEvent`), 5-minute replay window, several secrets for zero-downtime rotation, livemode guard (test events never touch live data), 512 KB body limit, rate limit. |
| Reliability | Event id stored with an atomic claim (duplicates → 200, concurrent copy → 409, failure → 500 so Stripe retries). Subscriptions fetched fresh from Stripe, so out-of-order events cannot roll state back. Event log with `replay`, `reconcile` for missed webhooks. |
| Access control | `GET /api/access/:userId` → `active`, `trialing`, `canceling`, `grace_period`, `past_due_grace_expired`, `payment_required`, `paused`, `canceled`, `no_subscription`. |
| Failed payments | Dunning case per unpaid invoice: first notice, reminders, final notice (days `0,3,5,6`), grace period (7 days), hosted invoice link in every email, 3D Secure emails, immediate retry when the customer saves a new card, case closed as recovered or lost. |
| Notifications | Outbox in MongoDB: each email/alert has a dedupe key and is sent once, with backoff retries. Email via Resend (or a JSONL outbox file), team alerts to Slack. |
| Reporting | MRR/ARR, trial pipeline, at-risk MRR, open dunning, recovered vs lost revenue, recovery rate, churn. |

## Setup with Stripe (test mode)

1. `cp .env.example .env` and fill in `STRIPE_SECRET_KEY`, `MONGODB_URI` and `APP_API_KEY` (24+ random characters).
2. Create the products and prices: `node bin/billing.ts plans sync` (it is safe to run again; a changed amount creates a new price and moves the lookup key).
3. Forward webhooks locally: `stripe listen --forward-to localhost:4242/webhooks/stripe`, and put the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET`.
4. `node bin/billing.ts doctor`, then `npm start`.
5. Create a checkout: `node bin/billing.ts checkout --user u1 --email you@example.com --plan pro-monthly`, open the URL and pay with `4242 4242 4242 4242`.
6. Test failures with `stripe trigger invoice.payment_failed`, or Stripe test clocks. Card `4000 0000 0000 0341` attaches but fails on charge.

For production, create a webhook endpoint in the Dashboard at `https://your-domain/webhooks/stripe` with the events `doctor` lists. Turn on Smart Retries and the Customer Portal in Billing settings.

## API (for your SaaS backend)

All `/api/*` routes except `/api/plans` require `Authorization: Bearer $APP_API_KEY`. Without `APP_API_KEY` they return 503 (fail closed).

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/plans` | Public plan list for a pricing page |
| POST | `/api/checkout` | `{ userId, email, plan, quantity? }` → `{ url, sessionId, trialDays }` (redirect the user to `url`) |
| POST | `/api/portal` | `{ userId, returnUrl? }` → `{ url }` (update card, change plan, invoices, cancel) |
| GET | `/api/access/:userId` | `{ hasAccess, reason, plan, status, graceUntil, updatePaymentUrl }` |
| GET | `/api/report?days=30` | JSON billing report |
| POST | `/webhooks/stripe` | Stripe only (signature required) |
| GET | `/health` | DB + Stripe mode |

Gate features with `hasAccess`. When `reason` is `grace_period`, show a banner that links to `updatePaymentUrl`.

## CLI

```
billing serve [--demo]           HTTP server + dunning scheduler
billing simulate [scenario|all]  offline scenarios (no keys)
billing doctor                   config, MongoDB, Stripe key, webhook secret, plan prices
billing plans list | sync [--dry-run]
billing checkout --user --email --plan [--quantity]
billing portal --user
billing access <userId>
billing report [--days 30] [--json]
billing reconcile [--dry-run]    repair local state from Stripe
billing dunning run              send due reminders (if you prefer cron over the built-in scheduler)
billing events [--status failed] / replay <eventId>
billing notifications
billing verify-signature --payload body.json --header "t=...,v1=..." [--secret whsec_...]
billing send-event --url https://host/webhooks/stripe [--bad-signature]
```

## Deploy

`docker compose up -d` starts MongoDB and the service (`/health` healthcheck, runs as a non-root user). Stripe requires HTTPS for live webhooks, so put it behind a TLS proxy and set `TRUST_PROXY=1`. Several instances can run at once: event claims and notification keys are enforced by MongoDB unique ids.

## Tests

```bash
npm test     # tsc + 59 tests: webhook crypto, normalisation, access rules, checkout params,
             # processor (idempotency, ordering, failures, dunning), HTTP, CLI, MongoDB repo
```

The MongoDB tests start a real `mongod` with `mongodb-memory-server` (downloaded on first run), or use `MONGODB_TEST_URI`. No test needs network access to Stripe: a stateful `FakeStripe` produces events in the current API shape (`2026-11-18`). The `simulate` command and the `--demo` server use the same fake.

## Project layout

```
bin/billing.ts            CLI
src/http/                 Express app, security middleware, demo pages
src/billing/              checkout, access rules, webhook processor, dunning, reports, simulator
src/stripe/               typed client surface, webhook verification, normalisation, FakeStripe
src/db/                   Repo interface, MongoRepo, MemoryRepo
src/notify/               email templates, Resend/Slack/file senders, outbox dispatcher
config/plans.json         plan catalog
```

## License

MIT
