import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScenarioInput, ScenarioMethod } from '../src/validation/scenario-contract.js';
import { evaluateScenarioOracle, generateScenario } from '../src/validation/scenario-oracle.js';

test('independent equity book reconciles cash, realized gain, fee, dividend, flow-adjusted return and open lot', () => {
  const date = '2024-02-01', base = { portfolioId: 'P', recordedAt: date + 'T12:00:00Z', effectiveDate: date };
  const trade = { ...base, instrumentId: 'A', settlementDate: date };
  const input: ScenarioInput = { version: 1, id: 'hand-equity', seed: 0, scope: 'equity', method: 'FIFO', features: [],
    instruments: [{ id: 'A', name: 'A', assetClass: 'equity', currency: 'USD' }],
    events: [
      { ...base, id: 'capital', type: 'DEPOSIT', amount: '100' },
      { ...trade, id: 'purchase', type: 'BUY', quantity: '4', price: '5', fee: '1' },
      { ...base, id: 'pay', type: 'SETTLE', tradeId: 'purchase' },
      { ...base, id: 'div', type: 'DIVIDEND', instrumentId: 'A', amount: '2' },
      { ...trade, id: 'sale', type: 'SELL', quantity: '1', price: '8', fee: '0.5' },
      { ...base, id: 'external', type: 'DEPOSIT', amount: '10' },
    ],
    checkpoints: [{ id: 'fund', eventCount: 1, asOf: date, prices: { A: '5' }, externalFlows: { P: '100' } },
      { id: 'close', eventCount: 6, asOf: date, prices: { A: '6' }, externalFlows: { P: '10' } }] };
  const result = evaluateScenarioOracle(input), close = result.checkpoints[1];
  assert.deepEqual(close.accounting.find(r => r.portfolioId === 'P'), { portfolioId: 'P', cash: '91', receivable: '7.5', payable: '0',
    marketValue: '18', accruedIncome: '0', costBasis: '15', unrealizedPnl: '3', realizedPnl: '3', income: '2', fees: '1.5', nav: '116.5' });
  assert.equal(close.disposals[0].acquisitionFees, '0.25');
  assert.equal(close.lots[0].remainingAcquisitionFees, '0.75');
  assert.equal(close.lots[0].recognizedIncome, '2');
  assert.equal(close.holdings[0].openLots, 1);
  assert.deepEqual(close.journalAccounts.find(r => r.account === 'cash'), { portfolioId: 'P', account: 'cash', debit: '112', credit: '21' });
  assert.ok(result.performance.every(r => r.twr === '0.065'));
});

test('independent bond invoice recovers purchased interest; clean sale gain and accrual use distinct accounts', () => {
  const base = { portfolioId: 'P', recordedAt: '2024-01-01T12:00:00Z' };
  const input: ScenarioInput = { version: 1, id: 'hand-bond', seed: 0, scope: 'bond', method: 'FIFO', features: [],
    instruments: [{ id: 'B', name: 'B', assetClass: 'bond', currency: 'USD', issueDate: '2024-01-01', maturityDate: '2026-01-01',
      couponFrequency: 2, couponRate: '0.06', faceValue: '1000', dayCount: '30/360' }],
    events: [
      { ...base, id: 'capital', type: 'DEPOSIT', amount: '5000', effectiveDate: '2024-01-01' },
      { ...base, id: 'buy', type: 'BUY', instrumentId: 'B', quantity: '2', price: '98', effectiveDate: '2024-03-30', settlementDate: '2024-04-01' },
      { ...base, id: 'pay', type: 'SETTLE', tradeId: 'buy', effectiveDate: '2024-04-01' },
      { ...base, id: 'coupon', type: 'COUPON', instrumentId: 'B', amount: '60', effectiveDate: '2024-07-01' },
      { ...base, id: 'sale', type: 'SELL', instrumentId: 'B', quantity: '1', price: '102',
        effectiveDate: '2024-07-30', settlementDate: '2024-08-01' },
    ],
    checkpoints: [{ id: 'opening', eventCount: 1, asOf: '2024-01-01', externalFlows: { P: '5000' }, prices: { B: '98' } },
      { id: 'close', eventCount: 5, asOf: '2024-08-01', externalFlows: {}, prices: { B: '103' } }] };
  const result = evaluateScenarioOracle(input), close = result.checkpoints[1];
  assert.equal(close.lots[0].originalPurchasedAccrued, '30');
  assert.equal(close.income[0].recoveredAccrued, '30');
  assert.equal(close.disposals[0].earnedInterest, '5');
  assert.equal(close.disposals[0].realizedPnl, '40');
  assert.deepEqual(close.accounting[0], { portfolioId: 'P', cash: '3070', payable: '0', receivable: '1025',
    costBasis: '980', accruedIncome: '5', marketValue: '1030', unrealizedPnl: '50', realizedPnl: '40', fees: '0', income: '35', nav: '5130' });
  assert.equal(result.performance[0].twr, '0.026');
});

test('scenario generation is deterministic across seeds, creates all book policies and realizes cross-lot liquidations', () => {
  for (const method of ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as ScenarioMethod[]) {
    const c = generateScenario(42, 'mixed', method), closed = c.expected.checkpoints.find(p => p.id === 'liquidated')!;
    assert.equal(closed.lots.length, 0);
    assert.ok(c.expected.checkpoints.at(-1)!.lots.length >= 4);
    assert.ok(closed.disposals.length > c.input.events.filter(e => e.type === 'SELL').length);
    assert.equal(c.input.instruments.length, 2);
    assert.ok(closed.income.some(r => r.instrumentId === 'EQ') && closed.income.some(r => r.instrumentId === 'FI'));
    assert.equal(closed.basis.length > 0, method === 'POOLED_AVERAGE');
    assert.equal(c.expected.performance.length, 3);
  }
  const a = generateScenario(7, 'bond', 'LIFO'), b = generateScenario(8, 'bond', 'LIFO');
  assert.deepEqual(generateScenario(7, 'bond', 'LIFO'), a);
  assert.notDeepEqual(a.input.events, b.input.events);
  assert.notEqual(a.input.instruments[0].dayCount, b.input.instruments[0].dayCount);
});

test('six hand-selected tax-lot policies conserve initial basis but realize different amounts', () => {
  const date = '2024-03-15', base = { portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z' };
  const trade = { ...base, instrumentId: 'A', settlementDate: date };
  const expected = [
    ['FIFO', '60', '40', '65'], ['LIFO', '70', '30', '55'], ['HIFO', '80', '20', '45'],
    ['LOFO', '45', '55', '80'], ['SPECIFIC', '75', '25', '50'], ['POOLED_AVERAGE', '62.5', '37.5', '62.5'],
  ] as const;
  for (const [method, soldCost, remainingBasis, gain] of expected) {
    const input: ScenarioInput = { version: 1, id: method, seed: 0, scope: 'equity', method, features: [],
      instruments: [{ id: 'A', name: 'A', assetClass: 'equity', currency: 'USD' }],
      events: [
        { ...base, id: 'capital', type: 'DEPOSIT', amount: '200' },
        ...['10', '40', '20', '30'].map((price, i) => ({ ...trade, id: 'l' + i, type: 'BUY' as const, quantity: '1', price })),
        { ...trade, id: 'sale', type: 'SELL', quantity: '2.5', price: '50', ...(method === 'SPECIFIC' ? {
          lotSelections: [{ lotId: 'l3', quantity: '1' }, { lotId: 'l1', quantity: '1' }, { lotId: 'l0', quantity: '0.5' }] } : {}) },
      ], checkpoints: [{ id: 'end', eventCount: 6, asOf: date, prices: { A: '50' }, externalFlows: { P: '200' } }] };
    const [close] = evaluateScenarioOracle(input).checkpoints;
    assert.equal(close.accounting[0].costBasis, remainingBasis, method);
    assert.equal(close.accounting[0].realizedPnl, gain, method);
    assert.equal(close.accounting[0].nav, '300', method);
    // Exact halves let this hand-worked example sum in integer half-dollar units.
    assert.equal(close.disposals.reduce((acc, r) => acc + Number(r.cost) * 2, 0), Number(soldCost) * 2, method);
  }
});

test('oracle refuses invalid generation parameters, malformed checkpoint prefixes and misstated capital flows', () => {
  for (const seed of [-1, 2 ** 32, NaN, 1.5]) assert.throws(() => generateScenario(seed, 'equity', 'FIFO'), /seed/);
  const { input } = generateScenario(19, 'equity', 'FIFO');
  const change = (first: Partial<ScenarioInput['checkpoints'][number]>) =>
    ({ ...input, checkpoints: [{ ...input.checkpoints[0], ...first }, ...input.checkpoints.slice(1)] });
  assert.throws(() => evaluateScenarioOracle(change({ externalFlows: { P1: '90000' } })), /cash flow/);
  assert.throws(() => evaluateScenarioOracle(change({ eventCount: -1 })), /prefix/);
  assert.throws(() => evaluateScenarioOracle(change({ id: input.checkpoints[1].id })), /identity/);
});

test('a non-final bond lot at an exact accrued-interest quantum retains the full 0.3125', () => {
  const corpus = generateScenario(199, 'bond', 'HIFO');
  const sale = corpus.expected.checkpoints.find(c => c.id === 'sale-pending')!;
  const lot = sale.lots.find(l => l.lotId === 'e0011')!;
  // 3.75 × $250 par × 6% annual rate × 2/360 = $0.3125 exactly.
  assert.equal(lot.quantity, '3.75');
  assert.equal(lot.accruedMarketValue, '0.3125');
  assert.equal(lot.dirtyMarketValue, '820.625');
});

test('two externally funded mark periods compound to 8 percent', () => {
  const input: ScenarioInput = { version: 1, seed: 0, scope: 'equity', method: 'FIFO', id: 'two-period-twr', features: [],
    instruments: [{ id: 'X', name: 'X', assetClass: 'equity', currency: 'USD' }],
    events: [
      { id: 'fund', type: 'DEPOSIT', amount: '100', effectiveDate: '2024-01-01' },
      { id: 'buy', type: 'BUY', instrumentId: 'X', quantity: '10', price: '10', settlementDate: '2024-01-02', effectiveDate: '2024-01-02' },
      { id: 'pay', type: 'SETTLE', tradeId: 'buy', effectiveDate: '2024-01-02' },
      { id: 'add', type: 'DEPOSIT', amount: '80', effectiveDate: '2024-04-01' },
      { id: 'remove', type: 'WITHDRAWAL', amount: '20', effectiveDate: '2024-07-01' },
    ].map(e => ({ ...e, portfolioId: 'P', recordedAt: e.effectiveDate + 'T12:00:00Z' })) as ScenarioInput['events'],
    checkpoints: [
      { id: 'start', eventCount: 1, asOf: '2024-01-01', prices: { X: '10' }, externalFlows: { P: '100' } },
      { id: 'rise', eventCount: 4, asOf: '2024-04-01', prices: { X: '12' }, externalFlows: { P: '80' } },
      { id: 'fall', eventCount: 5, asOf: '2024-07-01', prices: { X: '10' }, externalFlows: { P: '-20' } },
    ] };
  const result = evaluateScenarioOracle(input);
  assert.deepEqual(result.checkpoints.map(c => c.accounting[0].nav), ['100', '200', '160']);
  // (200 - 80) / 100 × (160 + 20) / 200 - 1.
  assert.equal(result.performance[0].twr, '0.08');
});

test('selling before the first coupon divides purchased interest between buyer reimbursement and coupon recovery', () => {
  const inputs: Omit<ScenarioInput['events'][number], 'portfolioId' | 'recordedAt'>[] = [
    { id: 'fund', type: 'DEPOSIT', amount: '5000', effectiveDate: '2024-01-01' },
    { id: 'buy', type: 'BUY', instrumentId: 'B', quantity: '2', price: '98', effectiveDate: '2024-03-30', settlementDate: '2024-04-01' },
    { id: 'pay', type: 'SETTLE', tradeId: 'buy', effectiveDate: '2024-04-01' },
    { id: 'sell', type: 'SELL', instrumentId: 'B', quantity: '0.5', price: '102', effectiveDate: '2024-04-29', settlementDate: '2024-05-01' },
    { id: 'receive', type: 'SETTLE', tradeId: 'sell', effectiveDate: '2024-05-01' },
    { id: 'payment', type: 'COUPON', instrumentId: 'B', amount: '45', effectiveDate: '2024-07-01' },
  ];
  const input: ScenarioInput = { version: 1, id: 'pre-coupon', seed: 0, method: 'FIFO', scope: 'bond', features: [],
    instruments: [{ id: 'B', name: 'B', assetClass: 'bond', currency: 'USD', issueDate: '2024-01-01', maturityDate: '2026-01-01',
      couponRate: '0.06', couponFrequency: 2, faceValue: '1000', dayCount: '30/360' }],
    events: inputs.map(e => ({ ...e, portfolioId: 'P', recordedAt: e.effectiveDate + 'T12:00:00Z' })),
    checkpoints: [
      { id: 'funded', eventCount: 1, asOf: '2024-01-01', prices: { B: '100' }, externalFlows: { P: '5000' } },
      { id: 'sold', eventCount: 5, asOf: '2024-05-01', prices: { B: '100' }, externalFlows: {} },
      { id: 'paid', eventCount: 6, asOf: '2024-07-01', prices: { B: '100' }, externalFlows: {} },
    ] };
  const [, sold, paid] = evaluateScenarioOracle(input).checkpoints;
  // Acquired interest $30. The sale disposes of one quarter of the two units.
  assert.equal(sold.disposals[0].accruedCost, '7.5');
  assert.equal(sold.disposals[0].accruedProceeds, '10');
  assert.equal(sold.disposals[0].earnedInterest, '2.5');
  assert.equal(sold.lots[0].accruedCost, '22.5');
  assert.equal(paid.income[0].grossAmount, '45');
  assert.equal(paid.income[0].recoveredAccrued, '22.5');
  assert.equal(paid.income[0].earnedIncome, '22.5');
  assert.equal(paid.accounting[0].income, '25');
  assert.equal(paid.accounting[0].nav, '5075');
});

test('seeded sales before income and method changes only advertise exercised features', () => {
  for (const scope of ['equity', 'bond', 'mixed'] as const) {
    const { input, expected } = generateScenario(0, scope, 'FIFO');
    assert.ok(input.features.includes('pre-income-disposal'));
    assert.ok(input.features.includes('per-sale-policy-change'));
    assert.ok(input.events.some(e => e.type === 'SELL' && e.disposalMethod && e.disposalMethod !== 'FIFO'));
    const sale = expected.checkpoints.find(c => c.id === 'pre-income-sale')!;
    assert.ok(sale.disposals.length > 0);
    if (scope !== 'equity') assert.ok(sale.disposals.some(r => r.instrumentId === 'FI' && r.accruedCost !== '0'));
  }
  for (const method of ['SPECIFIC', 'POOLED_AVERAGE'] as const) {
    const { input } = generateScenario(0, 'mixed', method);
    assert.ok(!input.features.includes('per-sale-policy-change'));
  }
  const original = generateScenario(199, 'bond', 'HIFO');
  assert.ok(!original.input.features.includes('pre-income-disposal'));
  assert.ok(!original.input.features.includes('per-sale-policy-change'));
});
