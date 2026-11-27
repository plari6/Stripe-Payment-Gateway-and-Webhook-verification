import type {
  ClaimResult,
  CustomerRecord,
  DunningCase,
  DunningStatus,
  EventRecord,
  EventStatus,
  NotificationRecord,
  SubscriptionRecord,
} from '../types.ts';

export interface NewEvent {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  payload: unknown;
}

export interface Repo {
  readonly kind: 'mongo' | 'memory';
  init(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  // customers
  getCustomerByUserId(userId: string): Promise<CustomerRecord | null>;
  getCustomerByStripeId(stripeCustomerId: string): Promise<CustomerRecord | null>;
  upsertCustomer(c: Pick<CustomerRecord, 'userId' | 'email' | 'stripeCustomerId'> & { trialUsed?: boolean }): Promise<CustomerRecord>;

  // subscriptions
  /** Applies the record unless newer Stripe data is already stored. Returns the previous record. */
  applySubscription(rec: SubscriptionRecord): Promise<{ applied: boolean; previous: SubscriptionRecord | null }>;
  getSubscription(stripeSubscriptionId: string): Promise<SubscriptionRecord | null>;
  /** All subscriptions of a user (by userId, or by their Stripe customer id), newest first. */
  listSubscriptionsForUser(userId: string, stripeCustomerId?: string): Promise<SubscriptionRecord[]>;
  listSubscriptions(): Promise<SubscriptionRecord[]>;

  // webhook events (idempotency + audit + replay)
  /** Atomically claims an event for processing. 'duplicate' = already processed, 'busy' = another worker holds it. */
  claimEvent(e: NewEvent, lockMs?: number): Promise<ClaimResult>;
  finishEvent(id: string, status: Exclude<EventStatus, 'processing'>, outcome: string, error?: string): Promise<void>;
  getEvent(id: string): Promise<EventRecord | null>;
  listEvents(filter?: { status?: EventStatus; limit?: number }): Promise<EventRecord[]>;

  // dunning
  getDunningCase(invoiceId: string): Promise<DunningCase | null>;
  saveDunningCase(c: DunningCase): Promise<void>;
  listDunningCases(filter?: { status?: DunningStatus; customerId?: string; subscriptionId?: string; since?: Date }): Promise<DunningCase[]>;
  listDueReminders(now: Date): Promise<DunningCase[]>;

  // notifications (outbox)
  /** Inserts a notification once per key. Returns false if the key already exists. */
  enqueueNotification(n: NotificationRecord): Promise<boolean>;
  listPendingNotifications(now: Date, limit?: number): Promise<NotificationRecord[]>;
  updateNotification(key: string, patch: Partial<NotificationRecord>): Promise<void>;
  listNotifications(limit?: number): Promise<NotificationRecord[]>;
}
