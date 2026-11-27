import type { NewEvent, Repo } from './repo.ts';
import type { ClaimResult, CustomerRecord, DunningCase, EventRecord, NotificationRecord, SubscriptionRecord } from '../types.ts';

const clone = <T>(v: T): T => structuredClone(v);

/** In-memory repository with the same semantics as MongoRepo. Used by tests and the offline demo. */
export class MemoryRepo implements Repo {
  readonly kind = 'memory' as const;
  customers = new Map<string, CustomerRecord>();
  subscriptions = new Map<string, SubscriptionRecord>();
  events = new Map<string, EventRecord>();
  dunning = new Map<string, DunningCase>();
  notifications = new Map<string, NotificationRecord>();

  async init() {}
  async ping() {
    return true;
  }
  async close() {}

  async getCustomerByUserId(userId: string) {
    const c = this.customers.get(userId);
    return c ? clone(c) : null;
  }
  async getCustomerByStripeId(id: string) {
    for (const c of this.customers.values()) if (c.stripeCustomerId === id) return clone(c);
    return null;
  }
  async upsertCustomer(c: Pick<CustomerRecord, 'userId' | 'email' | 'stripeCustomerId'> & { trialUsed?: boolean }) {
    const now = new Date();
    const prev = this.customers.get(c.userId);
    const next: CustomerRecord = {
      userId: c.userId,
      email: c.email,
      stripeCustomerId: c.stripeCustomerId,
      trialUsed: c.trialUsed ?? prev?.trialUsed ?? false,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.customers.set(c.userId, next);
    return clone(next);
  }

  async applySubscription(rec: SubscriptionRecord) {
    const prev = this.subscriptions.get(rec.stripeSubscriptionId) ?? null;
    if (prev && prev.sourceTime > rec.sourceTime) return { applied: false, previous: clone(prev) };
    const merged = { ...rec, userId: rec.userId ?? prev?.userId ?? null };
    this.subscriptions.set(rec.stripeSubscriptionId, clone(merged));
    return { applied: true, previous: prev ? clone(prev) : null };
  }
  async getSubscription(id: string) {
    const s = this.subscriptions.get(id);
    return s ? clone(s) : null;
  }
  async listSubscriptionsForUser(userId: string, customerId?: string) {
    return [...this.subscriptions.values()]
      .filter((s) => s.userId === userId || (customerId && s.stripeCustomerId === customerId))
      .sort((a, b) => b.sourceTime - a.sourceTime)
      .map(clone);
  }
  async listSubscriptions() {
    return [...this.subscriptions.values()].map(clone);
  }

  async claimEvent(e: NewEvent, lockMs = 60_000): Promise<ClaimResult> {
    const now = new Date();
    const prev = this.events.get(e.id);
    if (!prev) {
      this.events.set(e.id, { ...e, status: 'processing', attempts: 1, lockedUntil: new Date(now.getTime() + lockMs), receivedAt: now });
      return 'claimed';
    }
    if (prev.status === 'processed' || prev.status === 'ignored') return 'duplicate';
    if (prev.status === 'processing' && prev.lockedUntil && prev.lockedUntil > now) return 'busy';
    prev.status = 'processing';
    prev.attempts += 1;
    prev.lockedUntil = new Date(now.getTime() + lockMs);
    prev.payload = e.payload;
    return 'claimed';
  }
  async finishEvent(id: string, status: EventRecord['status'], outcome: string, error?: string) {
    const e = this.events.get(id);
    if (!e) return;
    e.status = status;
    e.outcome = outcome;
    e.error = error;
    e.processedAt = new Date();
    delete e.lockedUntil;
  }
  async getEvent(id: string) {
    const e = this.events.get(id);
    return e ? clone(e) : null;
  }
  async listEvents(filter: { status?: EventRecord['status']; limit?: number } = {}) {
    return [...this.events.values()]
      .filter((e) => !filter.status || e.status === filter.status)
      .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
      .slice(0, filter.limit ?? 50)
      .map(clone);
  }

  async getDunningCase(id: string) {
    const c = this.dunning.get(id);
    return c ? clone(c) : null;
  }
  async saveDunningCase(c: DunningCase) {
    this.dunning.set(c.invoiceId, clone({ ...c, updatedAt: new Date() }));
  }
  async listDunningCases(f: { status?: DunningCase['status']; customerId?: string; subscriptionId?: string; since?: Date } = {}) {
    return [...this.dunning.values()]
      .filter(
        (c) =>
          (!f.status || c.status === f.status) &&
          (!f.customerId || c.stripeCustomerId === f.customerId) &&
          (!f.subscriptionId || c.stripeSubscriptionId === f.subscriptionId) &&
          (!f.since || c.startedAt >= f.since || (c.resolvedAt !== null && c.resolvedAt >= f.since)),
      )
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      .map(clone);
  }
  async listDueReminders(now: Date) {
    return [...this.dunning.values()]
      .filter((c) => c.status === 'open' && c.nextReminderAt !== null && c.nextReminderAt <= now)
      .map(clone);
  }

  async enqueueNotification(n: NotificationRecord) {
    if (this.notifications.has(n.key)) return false;
    this.notifications.set(n.key, clone(n));
    return true;
  }
  async listPendingNotifications(now: Date, limit = 50) {
    return [...this.notifications.values()]
      .filter((n) => n.status === 'pending' && n.nextAttemptAt <= now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map(clone);
  }
  async updateNotification(key: string, patch: Partial<NotificationRecord>) {
    const n = this.notifications.get(key);
    if (n) Object.assign(n, patch);
  }
  async listNotifications(limit = 50) {
    return [...this.notifications.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(clone);
  }
}
