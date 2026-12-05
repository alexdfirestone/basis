import test from 'node:test';
import assert from 'node:assert/strict';
import { assertGlobalExpected, evaluateGlobalAttack, generateGlobalAttacks, globalRoundRatio } from '../src/validation/global-adversarial-loop.js';

test('global oracle independently rounds signed half-even ties', () => {
  assert.deepEqual([1n, 3n, 5n, -1n, -3n, -5n].map(n => globalRoundRatio(n, 2n)), [0n, 2n, 2n, 0n, -2n, -2n]);
  assert.deepEqual(generateGlobalAttacks(73013, 1), generateGlobalAttacks(73013, 1));
  assert.notDeepEqual(generateGlobalAttacks(73013, 1), generateGlobalAttacks(73019, 1));
});
const cases = generateGlobalAttacks(73013, 2);
for (const family of [...new Set(cases.map(c => c.family))]) test('independent global adversarial outcomes: ' + family, () => {
  for (const c of cases.filter(c => c.family === family)) evaluateGlobalAttack(c);
});
test('global comparator rejects omitted or changed financial fields and extra rows', () => {
  const expected = { accounting: { nav: '7' }, disposalTaxLots: [] };
  const actual = { accounting: [{ portfolioId: 'P', nav: '7' }], lotReconciliation: [{ portfolioId: 'P', reconciled: true }], disposalTaxLots: [] } as unknown as Parameters<typeof assertGlobalExpected>[0];
  assertGlobalExpected(actual, expected);
  assert.throws(() => assertGlobalExpected({ ...actual, accounting: [] }, expected));
  assert.throws(() => assertGlobalExpected({ ...actual, accounting: [{ portfolioId: 'P', nav: '8' }] as typeof actual.accounting }, expected));
  assert.throws(() => assertGlobalExpected({ ...actual, accounting: [{ portfolioId: 'OTHER', nav: '7' }] as typeof actual.accounting }, expected));
  assert.throws(() => assertGlobalExpected({ ...actual, lotReconciliation: [] }, expected));
  assert.throws(() => assertGlobalExpected({ ...actual, disposalTaxLots: [{}] as typeof actual.disposalTaxLots }, expected));
});
