import type Stripe from 'stripe';
import type { Plan } from '../config.ts';
import type { StripeApi } from '../stripe/client.ts';
import type { SubscriptionItemRecord } from '../types.ts';
import type { Logger } from '../log.ts';
import { AppError } from '../context.ts';

export interface ResolvedPrice {
  priceId: string;
  plan: Plan;
}

export type SyncAction = 'ok' | 'created' | 'updated';

/**
 * The plan catalog is the allowlist of what can be bought. Clients only ever send a plan key;
 * the price, currency and trial come from config/plans.json + Stripe, never from the request.
 * Prices are found by Stripe `lookup_key` (= plan key), so price changes need no code change.
 */
export class PlanCatalog {
  readonly plans: Plan[];
  private cache = new Map<string, { priceId: string; at: number }>();
  private priceToPlan = new Map<string, string>();
  private ttlMs: number;

  constructor(plans: Plan[], ttlMs = 10 * 60_000) {
    this.plans = plans;
    this.ttlMs = ttlMs;
  }

  get(key: string): Plan | undefined {
    return this.plans.find((p) => p.key === key);
  }

  require(key: string): Plan {
    const plan = this.get(key);
    if (!plan) throw new AppError(400, 'unknown_plan', `unknown plan "${key}"`, { plans: this.plans.map((p) => p.key) });
    return plan;
  }

  planKeyFor = (item: SubscriptionItemRecord): string | null => {
    if (item.lookupKey && this.get(item.lookupKey)) return item.lookupKey;
    return this.priceToPlan.get(item.priceId) ?? null;
  };

  async resolvePrice(stripe: StripeApi, key: string, log?: Logger): Promise<ResolvedPrice> {
    const plan = this.require(key);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return { priceId: hit.priceId, plan };
    const res = await stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
    const price = res.data[0];
    if (!price) {
      throw new AppError(503, 'price_not_synced', `no active Stripe price with lookup_key "${key}". Run: billing plans sync`);
    }
    const drift = priceDrift(plan, price);
    if (drift) log?.warn('Stripe price differs from config/plans.json; Stripe wins. Run `billing plans sync` to update.', { plan: key, drift });
    this.cache.set(key, { priceId: price.id, at: Date.now() });
    this.priceToPlan.set(price.id, key);
    return { priceId: price.id, plan };
  }

  /** Creates missing products/prices in Stripe and replaces changed prices (moving the lookup key). */
  async sync(stripe: StripeApi, opts: { dryRun?: boolean } = {}): Promise<Array<{ plan: string; action: SyncAction; priceId: string | null; detail?: string }>> {
    const results: Array<{ plan: string; action: SyncAction; priceId: string | null; detail?: string }> = [];
    const products = new Map<string, string>();
    for await (const p of listAll((starting_after) => stripe.products.list({ active: true, limit: 100, ...(starting_after ? { starting_after } : {}) }))) {
      const name = p.metadata?.catalog_product;
      if (name) products.set(name, p.id);
    }
    for (const plan of this.plans) {
      const existing = (await stripe.prices.list({ lookup_keys: [plan.key], active: true, limit: 1 })).data[0];
      const drift = existing ? priceDrift(plan, existing) : 'missing';
      if (existing && !drift) {
        results.push({ plan: plan.key, action: 'ok', priceId: existing.id });
        this.priceToPlan.set(existing.id, plan.key);
        continue;
      }
      if (opts.dryRun) {
        results.push({ plan: plan.key, action: existing ? 'updated' : 'created', priceId: existing?.id ?? null, detail: `dry run: ${drift}` });
        continue;
      }
      let productId = products.get(plan.product);
      if (!productId) {
        const product = await stripe.products.create(
          { name: plan.product, ...(plan.description ? { description: plan.description } : {}), metadata: { catalog_product: plan.product } },
          { idempotencyKey: `product:${plan.product}` },
        );
        productId = product.id;
        products.set(plan.product, productId);
      }
      const price = await stripe.prices.create({
        product: productId,
        currency: plan.currency,
        unit_amount: plan.amount,
        recurring: { interval: plan.interval, interval_count: plan.intervalCount },
        lookup_key: plan.key,
        transfer_lookup_key: true, // moves the key from the old price, so checkout switches atomically
        nickname: plan.key,
        metadata: { plan: plan.key },
      });
      this.cache.delete(plan.key);
      this.priceToPlan.set(price.id, plan.key);
      results.push({ plan: plan.key, action: existing ? 'updated' : 'created', priceId: price.id, ...(existing ? { detail: drift ?? undefined } : {}) });
    }
    return results;
  }
}

export function priceDrift(plan: Plan, price: Stripe.Price): string | null {
  const diffs: string[] = [];
  if (price.unit_amount !== plan.amount) diffs.push(`amount ${price.unit_amount} -> ${plan.amount}`);
  if (price.currency !== plan.currency) diffs.push(`currency ${price.currency} -> ${plan.currency}`);
  if (price.recurring?.interval !== plan.interval) diffs.push(`interval ${price.recurring?.interval} -> ${plan.interval}`);
  if ((price.recurring?.interval_count ?? 1) !== plan.intervalCount) diffs.push(`interval_count ${price.recurring?.interval_count} -> ${plan.intervalCount}`);
  return diffs.length ? diffs.join(', ') : null;
}

async function* listAll<T extends { id: string }>(page: (startingAfter?: string) => Promise<Stripe.ApiList<T>>): AsyncGenerator<T> {
  let after: string | undefined;
  for (let i = 0; i < 50; i++) {
    const res = await page(after);
    for (const item of res.data) yield item;
    if (!res.has_more || !res.data.length) return;
    after = res.data[res.data.length - 1]!.id;
  }
}
