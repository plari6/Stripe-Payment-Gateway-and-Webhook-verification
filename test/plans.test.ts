import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlanCatalog } from '../src/billing/plans.ts';
import { FakeStripe } from '../src/stripe/fake.ts';
import { loadPlans } from '../src/config.ts';
import type { AppError } from '../src/context.ts';

test('sync creates products and prices once, then reports ok', async () => {
  const plans = loadPlans();
  const fake = new FakeStripe();
  const catalog = new PlanCatalog(plans);
  const first = await catalog.sync(fake);
  assert.deepEqual(first.map((r) => r.action), ['created', 'created', 'created']);
  assert.equal(fake.productsById.size, 2, 'Pro monthly and yearly share one product');
  const second = await catalog.sync(fake);
  assert.deepEqual(second.map((r) => r.action), ['ok', 'ok', 'ok']);
});

test('a changed amount creates a new price and moves the lookup key', async () => {
  const plans = loadPlans();
  const fake = new FakeStripe();
  await new PlanCatalog(plans).sync(fake);
  const changed = plans.map((p) => (p.key === 'pro-monthly' ? { ...p, amount: 11900 } : p));
  const catalog = new PlanCatalog(changed);
  const dry = await catalog.sync(fake, { dryRun: true });
  assert.equal(dry.find((r) => r.plan === 'pro-monthly')?.action, 'updated');
  assert.equal(fake.pricesById.size, 3, 'dry run changes nothing');
  await catalog.sync(fake);
  const { priceId } = await catalog.resolvePrice(fake, 'pro-monthly');
  assert.equal(fake.pricesById.get(priceId)?.unit_amount, 11900);
  const holders = [...fake.pricesById.values()].filter((p) => p.lookup_key === 'pro-monthly');
  assert.equal(holders.length, 1);
});

test('resolvePrice fails clearly when prices are not synced', async () => {
  const catalog = new PlanCatalog(loadPlans());
  await assert.rejects(catalog.resolvePrice(new FakeStripe(), 'pro-monthly'), (e: AppError) => e.code === 'price_not_synced');
  await assert.rejects(catalog.resolvePrice(new FakeStripe(), 'nope'), (e: AppError) => e.code === 'unknown_plan');
});

test('plan file validation', () => {
  assert.throws(() => loadPlans('does/not/exist.json'), /not found/);
});
