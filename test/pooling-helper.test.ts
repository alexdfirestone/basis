import test from 'node:test';
import assert from 'node:assert/strict';
import { rebasePool, pooledSaleCost } from '../src/core/pooling.js';
import { D } from '../src/core/money.js';
import type { Lot } from '../src/core/types.js';

const lot = (id: string, quantity: string, cost: string): Lot => ({ id, quantity, cost, acquiredDate: '2025-01-02', originalQuantity: quantity, originalCost: cost });
test('pooled basis preserves original provenance and plans exact average sale cost', () => {
  const lots = [lot('a', '10', '100'), lot('b', '20', '500')];
  const plan = rebasePool(lots);
  assert.deepEqual(plan.map(p => p.newCost), ['200', '400']);
  assert.equal(plan[0].lot, lots[0]); assert.deepEqual(lots.map(l => l.cost), ['100', '500']);
  assert.equal(pooledSaleCost(lots, '12'), '240'); assert.equal(pooledSaleCost(lots, '30'), '600');
});
test('pooled rounding assigns exact nonnegative tiny residuals', () => {
  const lots = [lot('a', '1', '0'), lot('b', '1', '0'), lot('c', '1', '0.000000000000000001')];
  const plan = rebasePool(lots);
  assert.deepEqual(plan.map(p => p.newCost), ['0', '0.000000000000000001', '0']);
  assert.equal(pooledSaleCost(lots, '1.5'), '0');
  assert.equal(pooledSaleCost(lots, '3'), '0.000000000000000001');
});
test('pool helper rejects invalid pools and out-of-range disposals', () => {
  assert.throws(() => rebasePool([lot('a', '-1', '1')]), /nonnegative/);
  assert.throws(() => rebasePool([lot('a', '1', 'NaN')]), /Invalid/);
  assert.throws(() => rebasePool([lot('a', '0', '1')]), /Closed/);
  assert.throws(() => rebasePool([lot('a', '1', '1'), lot('a', '1', '1')]), /unique/);
  assert.throws(() => rebasePool([], new D(1)), /empty/);
  assert.throws(() => pooledSaleCost([lot('a', '1', '1')], '2'), /exceeds/);
  assert.throws(() => pooledSaleCost([lot('a', '1', '1')], '0'), /positive/);
  assert.deepEqual(rebasePool([lot('a', '0', '0')]), []);
});
test('integer intermediates retain fractional basis beyond Decimal default precision', () => {
  const lots = [lot('a', '1', '1000000000000000000000000.000000000000000001'), lot('b', '1', '1000000000000000000000000.000000000000000003')];
  assert.equal(pooledSaleCost(lots, '1'), '1000000000000000000000000.000000000000000002');
  assert.deepEqual(rebasePool(lots).map(p => p.newCost), ['1000000000000000000000000.000000000000000002', '1000000000000000000000000.000000000000000002']);
});
