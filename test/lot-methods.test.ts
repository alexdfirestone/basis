import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, DisposalMethod, Instrument, PortfolioState } from '../src/core/types.js';
import { D } from '../src/core/money.js';

const equity: Instrument = { id: 'E', assetClass: 'equity', name: 'Equity', currency: 'USD' };
const bond: Instrument = { id: 'B', assetClass: 'bond', name: 'Bond', currency: 'USD', faceValue: '1000', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' };
function event(id: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: '2025-01-02', recordedAt: '2025-01-02T12:00:00Z', ...fields };
}
function buy(id: string, quantity: string, price: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return event(id, 'BUY', { instrumentId: 'E', quantity, price, settlementDate: '2025-01-03', ...fields });
}
function sell(id: string, quantity: string, price: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return event(id, 'SELL', { instrumentId: 'E', quantity, price, settlementDate: '2025-01-03', ...fields });
}
function book(): AccountingEngine {
  const engine = new AccountingEngine([equity]);
  engine.apply(buy('a', '10', '10'));
  engine.apply(buy('b', '5', '30'));
  engine.apply(buy('c', '20', '20'));
  return engine;
}
const total = (values: string[]) => values.reduce((sum, value) => sum.add(value), new D(0)).toFixed();
function snapshot(state: PortfolioState): string {
  return JSON.stringify(state, (_key, value: unknown) => value instanceof Map ? [...value.entries()] : value);
}

for (const [method, cost, lotIds] of [
  ['FIFO', '160', ['a', 'b']], ['LIFO', '240', ['c']],
  ['HIFO', '290', ['b', 'c']], ['LOFO', '140', ['a', 'c']],
] as [DisposalMethod, string, string[]][]) {
  test(`${method} uses correct unit basis and leaves a reconcilable lot audit trail`, () => {
    const engine = book();
    engine.apply(sell('sale', '12', '40', { disposalMethod: method, fee: '3' }));
    const state = engine.states.get('P')!, rows = state.disposals!;
    assert.deepEqual(rows.map(row => row.lotId), lotIds);
    assert.equal(total(rows.map(row => row.quantity)), '12');
    assert.equal(total(rows.map(row => row.cost)), cost);
    assert.equal(total(rows.map(row => row.proceeds)), '480');
    assert.equal(total(rows.map(row => row.fees)), '3');
    assert.equal(total(rows.map(row => row.realizedPnl)), new D(480).sub(cost).toFixed());
    assert.equal(state.realizedPnl, new D(480).sub(cost).toFixed());
    assert.equal(state.receivable, '477');
    assert.equal(state.positions.get('E')!.quantity, '23');
    assert.equal(total(state.positions.get('E')!.lots.map(lot => lot.cost)), new D(650).sub(cost).toFixed());
    for (const row of rows) {
      assert.equal(row.method, method); assert.equal(row.saleEventId, 'sale');
      assert.equal(row.buyEventId, row.lotId); assert.equal(row.portfolioId, 'P'); assert.equal(row.instrumentId, 'E');
      assert.ok(Object.isFrozen(row), 'Disposal records must be frozen');
    }
  });
}

test('specific identification uses requested partial lots and preserves original acquisition metadata', () => {
  const engine = book();
  engine.apply(sell('sale', '12', '40', { disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'b', quantity: '4' }, { lotId: 'a', quantity: '8' }] }));
  const state = engine.states.get('P')!, rows = state.disposals!;
  assert.deepEqual(rows.map(row => [row.lotId, row.quantity, row.cost]), [['b', '4', '120'], ['a', '8', '80']]);
  assert.equal(state.realizedPnl, '280');
  const a = state.positions.get('E')!.lots.find(lot => lot.id === 'a')!;
  assert.equal(a.quantity, '2'); assert.equal(a.cost, '20');
  assert.equal(a.originalQuantity, '10'); assert.equal(a.originalCost, '100');
});

test('cost-method ties use deterministic oldest-acquisition order', () => {
  for (const method of ['HIFO', 'LOFO'] as const) {
    const engine = new AccountingEngine([equity]);
    engine.apply(buy('first', '1', '10'));
    engine.apply(buy('second', '8', '10'));
    engine.apply(sell('sale', '2', '20', { disposalMethod: method }));
    assert.deepEqual(engine.states.get('P')!.disposals!.map(row => [row.lotId, row.quantity]), [['first', '1'], ['second', '1']]);
  }
});

test('per-portfolio defaults and per-sale overrides remain independent', () => {
  const engine = new AccountingEngine([equity], { defaultDisposalMethod: 'LIFO', portfolioDisposalMethods: { P: 'HIFO' } });
  for (const portfolioId of ['P', 'Q']) {
    for (const [id, price] of [['low', '10'], ['high', '30'], ['middle', '20']]) engine.apply(buy(`${portfolioId}-${id}`, '2', price, { portfolioId }));
    engine.apply(sell(`${portfolioId}-sale`, '1', '40', { portfolioId }));
  }
  assert.equal(engine.states.get('P')!.disposals![0].lotId, 'P-high');
  assert.equal(engine.states.get('Q')!.disposals![0].lotId, 'Q-middle');
  engine.apply(sell('override', '1', '40', { disposalMethod: 'FIFO' }));
  assert.equal(engine.states.get('P')!.disposals!.at(-1)!.lotId, 'P-low');
});

test('switching disposal methods handles sparse queues without resurrecting closed lots', () => {
  const engine = new AccountingEngine([equity]);
  for (let i = 1; i <= 120; i++) engine.apply(buy(`lot-${i}`, '1', String(i)));
  engine.apply(sell('lifo', '20', '200', { disposalMethod: 'LIFO' }));
  engine.apply(sell('fifo', '20', '200', { disposalMethod: 'FIFO' }));
  engine.apply(sell('hifo', '5', '200', { disposalMethod: 'HIFO' }));
  engine.apply(sell('lofo', '5', '200', { disposalMethod: 'LOFO' }));
  engine.apply(sell('specific', '1', '200', { disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'lot-50', quantity: '1' }] }));
  const state = engine.states.get('P')!, position = state.positions.get('E')!;
  assert.equal(position.quantity, '69'); assert.equal(total(position.lots.map(lot => lot.cost)), '4185');
  assert.equal(new Set(state.disposals!.map(row => row.lotId)).size, 51);
  assert.equal(total(state.disposals!.map(row => row.cost)), '3075');
  assert.equal(state.realizedPnl, '7125');
});

test('invalid specific allocations fail atomically, including foreign and already closed lots', () => {
  const engine = book();
  engine.apply(buy('foreign-portfolio', '4', '10', { portfolioId: 'Q' }));
  engine.apply(sell('closed', '5', '40', { disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'b', quantity: '5' }] }));
  const invalid: Partial<AccountingEvent>[] = [
    { lotSelections: [{ lotId: 'missing', quantity: '1' }] },
    { lotSelections: [{ lotId: 'foreign-portfolio', quantity: '1' }] },
    { lotSelections: [{ lotId: 'b', quantity: '1' }] },
    { lotSelections: [{ lotId: 'a', quantity: '0.5' }, { lotId: 'a', quantity: '0.5' }] },
    { lotSelections: [{ lotId: 'a', quantity: '0.5' }] },
    { quantity: '11', lotSelections: [{ lotId: 'a', quantity: '11' }] },
    { lotSelections: [{ lotId: 'a', quantity: '-1' }, { lotId: 'c', quantity: '2' }] },
    { lotSelections: [] }, {},
  ];
  for (let i = 0; i < invalid.length; i++) {
    const before = snapshot(engine.states.get('P')!);
    assert.throws(() => engine.apply(sell(`invalid-${i}`, '1', '40', { disposalMethod: 'SPECIFIC', ...invalid[i] })), `Invalid case ${i} must reject`);
    assert.equal(snapshot(engine.states.get('P')!), before, `Invalid case ${i} mutated accounting state`);
  }
});

test('fractional allocation assigns the rounding remainder exactly once', () => {
  const engine = new AccountingEngine([equity]);
  engine.apply(buy('tiny-a', '0.3', '0.7'));
  engine.apply(buy('tiny-b', '0.7', '0.11'));
  engine.apply(buy('tiny-c', '1', '0.13'));
  engine.apply(sell('fractional-sale', '1.7', '0.333333333333333333', { fee: '0.01', disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'tiny-c', quantity: '0.7' }, { lotId: 'tiny-a', quantity: '0.3' }, { lotId: 'tiny-b', quantity: '0.7' }] }));
  const state = engine.states.get('P')!, rows = state.disposals!;
  assert.equal(total(rows.map(row => row.quantity)), '1.7');
  assert.equal(total(rows.map(row => row.proceeds)), '0.566666666666666666');
  assert.equal(total(rows.map(row => row.cost)), '0.378');
  assert.equal(total(rows.map(row => row.fees)), '0.01');
  assert.equal(total(rows.map(row => row.realizedPnl)), state.realizedPnl);
  assert.equal(total(state.positions.get('E')!.lots.map(lot => lot.cost)), '0.039');
});

test('specific bond disposals separate clean cost, purchased accrual and earned interest', () => {
  const engine = new AccountingEngine([bond]);
  engine.apply(buy('bond-a', '2', '98', { instrumentId: 'B', effectiveDate: '2025-03-31', settlementDate: '2025-04-01' }));
  engine.apply(buy('bond-b', '1', '99', { instrumentId: 'B', effectiveDate: '2025-04-15', settlementDate: '2025-04-16' }));
  engine.apply(sell('bond-sale', '1.5', '101', { instrumentId: 'B', effectiveDate: '2025-04-30', settlementDate: '2025-05-01', disposalMethod: 'SPECIFIC', fee: '1', lotSelections: [{ lotId: 'bond-b', quantity: '1' }, { lotId: 'bond-a', quantity: '0.5' }] }));
  const state = engine.states.get('P')!, rows = state.disposals!;
  assert.equal(total(rows.map(row => row.cost)), '1480');
  assert.equal(total(rows.map(row => row.proceeds)), '1515');
  assert.equal(total(rows.map(row => row.accruedCost)), '25');
  assert.equal(total(rows.map(row => row.accruedProceeds)), '30');
  assert.equal(total(rows.map(row => row.earnedInterest)), '5');
  assert.equal(total(rows.map(row => row.realizedPnl)), '35');
  assert.equal(state.purchasedAccrued, '22.5');
  assert.equal(state.receivable, '1544');
});

test('corrections remap specific lot identifiers and historical views remain reproducible', () => {
  const engine = new AccountingEngine([equity]);
  const events = [
    buy('original', '5', '10'),
    sell('sale', '2', '30', { disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'original', quantity: '2' }] }),
    buy('corrected', '5', '12', { supersedes: 'original', recordedAt: '2025-02-01T00:00:00Z' }),
  ];
  engine.replay(events, { knownAt: '2025-01-31T23:59:59Z' });
  assert.equal(engine.states.get('P')!.disposals![0].cost, '20');
  engine.replay(events, { knownAt: '2025-02-02T00:00:00Z' });
  const row = engine.states.get('P')!.disposals![0];
  assert.equal(row.lotId, 'corrected'); assert.equal(row.cost, '24'); assert.equal(row.realizedPnl, '36');
});

test('disposal retention can be disabled without changing accounting', () => {
  const normal = new AccountingEngine([equity]), compact = new AccountingEngine([equity], { retainDisposals: false });
  const events = [buy('a', '2', '10'), buy('b', '2', '30'), sell('sale', '3', '40', { disposalMethod: 'HIFO' })];
  normal.replay(events); compact.replay(events);
  assert.equal(compact.states.get('P')!.disposals?.length ?? 0, 0);
  assert.equal(compact.states.get('P')!.realizedPnl, normal.states.get('P')!.realizedPnl);
  assert.equal(compact.states.get('P')!.receivable, normal.states.get('P')!.receivable);
});

test('unsupported pooled methods and contradictory allocation instructions reject explicitly', () => {
  assert.throws(() => new AccountingEngine([equity], { defaultDisposalMethod: 'AVERAGE_COST' as DisposalMethod }));
  const engine = book();
  const before = snapshot(engine.states.get('P')!);
  assert.throws(() => engine.apply(sell('pooled', '1', '40', { disposalMethod: 'AVERAGE_COST' as DisposalMethod })));
  assert.throws(() => engine.apply(sell('contradictory', '1', '40', { disposalMethod: 'FIFO', lotSelections: [{ lotId: 'c', quantity: '1' }] })));
  assert.equal(snapshot(engine.states.get('P')!), before);
});

test('every method converges to identical realized economics after complete fractional liquidation', () => {
  for (const method of ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC'] as const) {
    const engine = new AccountingEngine([equity], { defaultDisposalMethod: method });
    engine.apply(buy('a', '0.3', '7')); engine.apply(buy('b', '0.7', '11')); engine.apply(buy('c', '1.1', '13'));
    engine.apply(sell('s1', '0.2', '10', { fee: '0.01', ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'c', quantity: '0.2' }] } : {}) }));
    engine.apply(sell('s2', '0.6', '30', { fee: '0.01', ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'a', quantity: '0.3' }, { lotId: 'b', quantity: '0.3' }] } : {}) }));
    engine.apply(sell('s3', '1.3', '40', { fee: '0.01', ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'b', quantity: '0.4' }, { lotId: 'c', quantity: '0.9' }] } : {}) }));
    const state = engine.states.get('P')!;
    assert.equal(state.realizedPnl, '47.9', method); assert.equal(state.fees, '0.03', method);
    assert.equal(state.positions.get('E')!.quantity, '0', method);
    assert.equal(total(state.positions.get('E')!.lots.map(lot => lot.cost)), '0', method);
    assert.equal(total(state.disposals!.map(row => row.cost)), '24.1', method);
    assert.equal(total(state.disposals!.map(row => row.proceeds)), '72', method);
    assert.equal(total(state.disposals!.map(row => row.fees)), '0.03', method);
    assert.equal(state.journals.reduce((sum, row) => sum.add(row.debit).sub(row.credit), new D(0)).toFixed(), '0', method);
  }
});

test('acquisition fees and dividend income retain exact per-lot provenance', () => {
  const engine = new AccountingEngine([equity]);
  engine.apply(buy('a', '3', '10', { fee: '0.3' }));
  engine.apply(buy('b', '7', '20', { fee: '0.7' }));
  engine.apply(event('dividend', 'DIVIDEND', { instrumentId: 'E', amount: '0.01' }));
  engine.apply(sell('sale', '2', '30', { disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'a', quantity: '2' }] }));
  const state = engine.states.get('P')!, rows = state.lotIncome!;
  assert.deepEqual(rows.map(row => [row.lotId, row.grossAmount, row.earnedIncome]), [['a', '0.003', '0.003'], ['b', '0.007', '0.007']]);
  assert.equal(total(rows.map(row => row.earnedIncome)), state.income);
  assert.ok(rows.every(row => Object.isFrozen(row)));
  const disposal = state.disposals![0], remaining = state.positions.get('E')!.lots.find(lot => lot.id === 'a')!;
  assert.equal(disposal.acquisitionFees, '0.2'); assert.equal(disposal.originalAcquisitionFees, '0.3');
  assert.equal(remaining.remainingAcquisitionFees, '0.1'); assert.equal(remaining.acquisitionFees, '0.3');
  assert.equal(state.fees, '1');
});

test('coupon recovery and earned income reconcile separately for every acquisition lot', () => {
  const engine = new AccountingEngine([bond]);
  engine.apply(buy('a', '0.5', '98', { instrumentId: 'B', effectiveDate: '2025-03-31', settlementDate: '2025-04-01' }));
  engine.apply(buy('b', '1.5', '99', { instrumentId: 'B', effectiveDate: '2025-04-30', settlementDate: '2025-05-01' }));
  engine.apply(event('coupon', 'COUPON', { instrumentId: 'B', amount: '60', effectiveDate: '2025-07-01' }));
  const state = engine.states.get('P')!, rows = state.lotIncome!;
  assert.deepEqual(rows.map(row => [row.lotId, row.grossAmount, row.recoveredAccrued, row.earnedIncome]), [['a', '15', '7.5', '7.5'], ['b', '45', '30', '15']]);
  assert.equal(state.income, '22.5'); assert.equal(state.purchasedAccrued, '0');
  assert.equal(total(state.positions.get('B')!.lots.map(lot => lot.income ?? '0')), '22.5');
  assert.equal(total(state.positions.get('B')!.lots.map(lot => lot.originalAccruedCost ?? '0')), '37.5');
});
