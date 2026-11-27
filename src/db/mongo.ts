import { MongoClient, MongoServerError, type Collection, type Db, type Filter } from 'mongodb';
import type { NewEvent, Repo } from './repo.ts';
import type { ClaimResult, CustomerRecord, DunningCase, EventRecord, NotificationRecord, SubscriptionRecord } from '../types.ts';

type WithId<T> = T & { _id: string };

const strip = <T>(doc: (T & { _id?: unknown }) | null): T | null => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest as T;
};

const isDuplicateKey = (err: unknown) => err instanceof MongoServerError && err.code === 11000;

const EVENT_TTL_DAYS = 90;
const NOTIFICATION_TTL_DAYS = 180;

/**
 * MongoDB repository. Natural keys are used as _id (user id, Stripe ids, dedupe keys), so unique
 * constraints are enforced by the database itself, also across several app instances.
 */
export class MongoRepo implements Repo {
  readonly kind = 'mongo' as const;
  private client: MongoClient;
  private db: Db;
  private customers: Collection<WithId<CustomerRecord>>;
  private subscriptions: Collection<WithId<SubscriptionRecord>>;
  private events: Collection<WithId<EventRecord>>;
  private dunning: Collection<WithId<DunningCase>>;
  private notifications: Collection<WithId<NotificationRecord>>;

  constructor(uri: string, dbName: string, client?: MongoClient) {
    this.client = client ?? new MongoClient(uri, { serverSelectionTimeoutMS: 8000, appName: 'stripe-saas-billing' });
    this.db = this.client.db(dbName);
    this.customers = this.db.collection('customers');
    this.subscriptions = this.db.collection('subscriptions');
    this.events = this.db.collection('webhook_events');
    this.dunning = this.db.collection('dunning_cases');
    this.notifications = this.db.collection('notifications');
  }

  async init() {
    await this.client.connect();
    await Promise.all([
      this.customers.createIndex({ stripeCustomerId: 1 }, { unique: true }),
      this.subscriptions.createIndex({ userId: 1 }),
      this.subscriptions.createIndex({ stripeCustomerId: 1 }),
      this.subscriptions.createIndex({ status: 1 }),
      this.events.createIndex({ status: 1, receivedAt: -1 }),
      this.events.createIndex({ receivedAt: 1 }, { expireAfterSeconds: EVENT_TTL_DAYS * 86400 }),
      this.dunning.createIndex({ status: 1, nextReminderAt: 1 }),
      this.dunning.createIndex({ stripeCustomerId: 1 }),
      this.dunning.createIndex({ stripeSubscriptionId: 1 }),
      this.notifications.createIndex({ status: 1, nextAttemptAt: 1 }),
      this.notifications.createIndex({ createdAt: 1 }, { expireAfterSeconds: NOTIFICATION_TTL_DAYS * 86400 }),
    ]);
  }
  async ping() {
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }
  async close() {
    await this.client.close();
  }

  // ---- customers
  async getCustomerByUserId(userId: string) {
    return strip<CustomerRecord>(await this.customers.findOne({ _id: userId }));
  }
  async getCustomerByStripeId(id: string) {
    return strip<CustomerRecord>(await this.customers.findOne({ stripeCustomerId: id }));
  }
  async upsertCustomer(c: Pick<CustomerRecord, 'userId' | 'email' | 'stripeCustomerId'> & { trialUsed?: boolean }) {
    const now = new Date();
    const set: Partial<CustomerRecord> = { userId: c.userId, email: c.email, stripeCustomerId: c.stripeCustomerId, updatedAt: now };
    if (c.trialUsed !== undefined) set.trialUsed = c.trialUsed;
    const setOnInsert: Partial<CustomerRecord> = { createdAt: now };
    if (c.trialUsed === undefined) setOnInsert.trialUsed = false;
    const doc = await this.customers.findOneAndUpdate(
      { _id: c.userId },
      { $set: set, $setOnInsert: setOnInsert },
      { upsert: true, returnDocument: 'after' },
    );
    return strip<CustomerRecord>(doc)!;
  }

  // ---- subscriptions
  async applySubscription(rec: SubscriptionRecord) {
    const previous = strip<SubscriptionRecord>(await this.subscriptions.findOne({ _id: rec.stripeSubscriptionId }));
    const { userId, ...rest } = rec;
    const update: Record<string, unknown> = { $set: rest as Partial<SubscriptionRecord> };
    // Never erase a known userId with null (some events lack metadata).
    if (userId) (update.$set as Record<string, unknown>).userId = userId;
    else update.$setOnInsert = { userId: null };
    try {
      // The sourceTime filter makes stale (out-of-order) data a no-op; on a stale match the
      // upsert tries to insert a duplicate _id and fails with E11000, which we treat as "skipped".
      const res = await this.subscriptions.updateOne(
        { _id: rec.stripeSubscriptionId, sourceTime: { $lte: rec.sourceTime } } as Filter<WithId<SubscriptionRecord>>,
        update,
        { upsert: true },
      );
      return { applied: res.matchedCount + res.upsertedCount > 0, previous };
    } catch (err) {
      if (isDuplicateKey(err)) return { applied: false, previous };
      throw err;
    }
  }
  async getSubscription(id: string) {
    return strip<SubscriptionRecord>(await this.subscriptions.findOne({ _id: id }));
  }
  async listSubscriptionsForUser(userId: string, customerId?: string) {
    const or: Filter<WithId<SubscriptionRecord>>[] = [{ userId }];
    if (customerId) or.push({ stripeCustomerId: customerId });
    const docs = await this.subscriptions.find({ $or: or }).sort({ sourceTime: -1 }).toArray();
    return docs.map((d) => strip<SubscriptionRecord>(d)!);
  }
  async listSubscriptions() {
    return (await this.subscriptions.find({}).toArray()).map((d) => strip<SubscriptionRecord>(d)!);
  }

  // ---- events
  async claimEvent(e: NewEvent, lockMs = 60_000): Promise<ClaimResult> {
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + lockMs);
    try {
      await this.events.insertOne({ _id: e.id, ...e, status: 'processing', attempts: 1, lockedUntil, receivedAt: now });
      return 'claimed';
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }
    // Re-claim a failed event, or one whose worker died (lock expired).
    const reclaimed = await this.events.findOneAndUpdate(
      { _id: e.id, $or: [{ status: 'failed' }, { status: 'processing', lockedUntil: { $lt: now } }] },
      { $set: { status: 'processing', lockedUntil, payload: e.payload }, $inc: { attempts: 1 } },
    );
    if (reclaimed) return 'claimed';
    const existing = await this.events.findOne({ _id: e.id }, { projection: { status: 1 } });
    return existing?.status === 'processing' ? 'busy' : 'duplicate';
  }
  async finishEvent(id: string, status: EventRecord['status'], outcome: string, error?: string) {
    const set: Partial<EventRecord> = { status, outcome, processedAt: new Date() };
    if (error) set.error = error;
    await this.events.updateOne({ _id: id }, { $set: set, $unset: { lockedUntil: '', ...(error ? {} : { error: '' }) } });
  }
  async getEvent(id: string) {
    return strip<EventRecord>(await this.events.findOne({ _id: id }));
  }
  async listEvents(filter: { status?: EventRecord['status']; limit?: number } = {}) {
    const q: Filter<WithId<EventRecord>> = filter.status ? { status: filter.status } : {};
    const docs = await this.events.find(q).sort({ receivedAt: -1 }).limit(filter.limit ?? 50).toArray();
    return docs.map((d) => strip<EventRecord>(d)!);
  }

  // ---- dunning
  async getDunningCase(id: string) {
    return strip<DunningCase>(await this.dunning.findOne({ _id: id }));
  }
  async saveDunningCase(c: DunningCase) {
    await this.dunning.replaceOne({ _id: c.invoiceId }, { ...c, updatedAt: new Date() }, { upsert: true });
  }
  async listDunningCases(f: { status?: DunningCase['status']; customerId?: string; subscriptionId?: string; since?: Date } = {}) {
    const q: Filter<WithId<DunningCase>> = {};
    if (f.status) q.status = f.status;
    if (f.customerId) q.stripeCustomerId = f.customerId;
    if (f.subscriptionId) q.stripeSubscriptionId = f.subscriptionId;
    if (f.since) q.$or = [{ startedAt: { $gte: f.since } }, { resolvedAt: { $gte: f.since } }];
    const docs = await this.dunning.find(q).sort({ startedAt: -1 }).toArray();
    return docs.map((d) => strip<DunningCase>(d)!);
  }
  async listDueReminders(now: Date) {
    const docs = await this.dunning.find({ status: 'open', nextReminderAt: { $ne: null, $lte: now } }).toArray();
    return docs.map((d) => strip<DunningCase>(d)!);
  }

  // ---- notifications
  async enqueueNotification(n: NotificationRecord) {
    try {
      await this.notifications.insertOne({ _id: n.key, ...n });
      return true;
    } catch (err) {
      if (isDuplicateKey(err)) return false;
      throw err;
    }
  }
  async listPendingNotifications(now: Date, limit = 50) {
    const docs = await this.notifications.find({ status: 'pending', nextAttemptAt: { $lte: now } }).sort({ createdAt: 1 }).limit(limit).toArray();
    return docs.map((d) => strip<NotificationRecord>(d)!);
  }
  async updateNotification(key: string, patch: Partial<NotificationRecord>) {
    await this.notifications.updateOne({ _id: key }, { $set: patch });
  }
  async listNotifications(limit = 50) {
    const docs = await this.notifications.find({}).sort({ createdAt: -1 }).limit(limit).toArray();
    return docs.map((d) => strip<NotificationRecord>(d)!);
  }
}
