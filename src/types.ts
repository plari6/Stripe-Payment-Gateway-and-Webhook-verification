/** Records stored in MongoDB (or the in-memory repo). Amounts are always integer minor units (cents). */

export interface CustomerRecord {
  userId: string;
  email: string;
  stripeCustomerId: string;
  /** True once this user has started any trial; trials are given once per user. */
  trialUsed?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type SubscriptionStatus =
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused';

export interface SubscriptionItemRecord {
  priceId: string;
  lookupKey: string | null;
  productId: string | null;
  quantity: number;
  unitAmount: number | null;
  currency: string;
  interval: string | null;
  intervalCount: number;
}

export interface SubscriptionRecord {
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  userId: string | null;
  status: SubscriptionStatus;
  planKey: string | null;
  items: SubscriptionItemRecord[];
  currency: string;
  /** Monthly recurring revenue at list price, in minor units. */
  mrr: number;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: Date | null;
  canceledAt: Date | null;
  endedAt: Date | null;
  trialEnd: Date | null;
  cancellationReason: string | null;
  /** When the subscription first became past_due (start of the grace period). */
  pastDueSince: Date | null;
  /** Unix seconds of the newest Stripe data applied; older data is ignored (out-of-order webhooks). */
  sourceTime: number;
  updatedAt: Date;
}

export type EventStatus = 'processing' | 'processed' | 'failed' | 'ignored';

export interface EventRecord {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  status: EventStatus;
  attempts: number;
  outcome?: string;
  error?: string;
  lockedUntil?: Date;
  receivedAt: Date;
  processedAt?: Date;
  payload: unknown;
}

export type ClaimResult = 'claimed' | 'duplicate' | 'busy';

export type DunningStatus = 'open' | 'recovered' | 'lost';

export interface DunningCase {
  invoiceId: string;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string;
  userId: string | null;
  email: string | null;
  amountDue: number;
  currency: string;
  hostedInvoiceUrl: string | null;
  attemptCount: number;
  nextPaymentAttempt: Date | null;
  lastFailureMessage: string | null;
  lastFailureCode: string | null;
  status: DunningStatus;
  /** Index into DUNNING_SCHEDULE_DAYS of the next reminder to send. */
  reminderStep: number;
  nextReminderAt: Date | null;
  remindersSent: number;
  actionRequired: boolean;
  startedAt: Date;
  resolvedAt: Date | null;
  recoveredAmount: number;
  resolution: string | null;
  updatedAt: Date;
}

export type NotificationChannel = 'email' | 'team';
export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export interface NotificationRecord {
  /** Unique dedupe key, e.g. "dunning:in_123:step:1". The same key is never sent twice. */
  key: string;
  channel: NotificationChannel;
  template: string;
  to: string | null;
  subject: string;
  text: string;
  html?: string;
  status: NotificationStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastError?: string;
  createdAt: Date;
  sentAt?: Date;
}

export interface AccessDecision {
  userId: string;
  hasAccess: boolean;
  reason:
    | 'active'
    | 'trialing'
    | 'grace_period'
    | 'canceling'
    | 'past_due_grace_expired'
    | 'payment_required'
    | 'canceled'
    | 'paused'
    | 'no_subscription';
  plan: string | null;
  status: SubscriptionStatus | null;
  subscriptionId: string | null;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  updatePaymentUrl: string | null;
}
