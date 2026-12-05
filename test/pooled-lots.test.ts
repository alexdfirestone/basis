import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument, PortfolioState } from '../src/core/types.js';
import { D } from '../src/core/money.js';

const equity: Instrument = { id: 'E', assetClass: 'equity', name: 'Equity', currency: 'USD' };
function event(id: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: '2025-01-02', recordedAt: '2025-01-02T12:00:00Z', ...fields };
}
function buy(id: string, quantity: string, price: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return event(id, 'BUY', { instrumentId: 'E', quantity, price, settlementDate: '2025-01-03', ...fields });
}
function sell(id: string, quantity: string, price: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return event(id, 'SELL', { instrumentId: 'E', quantity, price, settlementDate: '2025-01-03', ...fields });
}
const total = (values: string[]) => values.reduce((sum, value) => sum.add(value), new D(0)).toFixed();
const snapshot = (state: PortfolioState) => JSON.stringify(state, (_key, value: unknown) => value instanceof Map ? [...value.entries()] : value);
const pooled = () => new AccountingEngine([equity], { pooledAverageCostBooks: { P: ['E'] } });

test('book configuration is copied and deeply frozen across replay', () => {
  const config = { pooledAverageCostBooks: { P: ['E'] }, portfolioDisposalMethods: { P: 'LIFO' as const } };
  const engine = new AccountingEngine([equity], config);
  config.pooledAverageCostBooks.P.length = 0;
  assert.equal(engine.options.pooledAverageCostBooks!.P.length, 1);
  assert.throws(() => engine.options.pooledAverageCostBooks!.P.push('other'), TypeError);
  assert.ok(Object.isFrozen(engine.options)); assert.ok(Object.isFrozen(engine.options.portfolioDisposalMethods));
  const events = [buy('a', '10', '10'), buy('b', '10', '30'), sell('s', '5', '40')];
  engine.replay(events);
  assert.equal(engine.states.get('P')!.disposals![0].method, 'POOLED_AVERAGE');
  assert.equal(engine.states.get('P')!.disposals![0].cost, '100');
});

test('pooled average book rebases open lots while preserving original acquisition basis', () => {
  const engine = pooled();
  engine.apply(buy('a', '10', '10')); engine.apply(buy('b', '10', '30'));
  const state = engine.states.get('P')!, lots = state.positions.get('E')!.lots;
  assert.deepEqual(lots.map(lot => [lot.id, lot.quantity, lot.cost, lot.originalCost]), [['a', '10', '200', '100'], ['b', '10', '200', '300']]);
  const adjustments = state.basisAdjustments!.filter(row => row.eventId === 'b');
  assert.equal(total(adjustments.map(row => row.adjustment)), '0');
  assert.deepEqual(adjustments.filter(row => row.adjustment !== '0').map(row => [row.lotId, row.oldCost, row.newCost, row.adjustment]), [['a', '100', '200', '100'], ['b', '300', '200', '-100']]);
  assert.ok(adjustments.every(row => row.reason === 'POOLED_AVERAGE_PURCHASE' && Object.isFrozen(row)));
});

test('buy, partial sale, new purchase and sale use the changing pooled average exactly', () => {
  const engine = pooled();
  engine.apply(buy('a', '10', '10')); engine.apply(buy('b', '10', '30'));
  engine.apply(sell('s1', '5', '40'));
  assert.equal(engine.states.get('P')!.disposals![0].cost, '100');
  engine.apply(buy('c', '5', '60'));
  assert.deepEqual(engine.states.get('P')!.positions.get('E')!.lots.filter(lot => new D(lot.quantity).gt(0)).map(lot => [lot.id, lot.quantity, lot.cost]), [['a', '5', '150'], ['b', '10', '300'], ['c', '5', '150']]);
  engine.apply(sell('s2', '12', '50'));
  const state = engine.states.get('P')!, rows = state.disposals!, second = rows.filter(row => row.saleEventId === 's2');
  assert.deepEqual(second.map(row => [row.lotId, row.quantity, row.cost]), [['a', '5', '150'], ['b', '7', '210']]);
  assert.ok(rows.every(row => row.method === 'POOLED_AVERAGE'));
  assert.equal(total(rows.map(row => row.cost)), '460'); assert.equal(state.realizedPnl, '340');
  assert.equal(state.positions.get('E')!.quantity, '8'); assert.equal(total(state.positions.get('E')!.lots.map(lot => lot.cost)), '240');
  assert.equal(total(state.basisAdjustments!.map(row => row.adjustment)), '0');
  assert.equal(state.journals.reduce((sum, row) => sum.add(row.debit).sub(row.credit), new D(0)).toFixed(), '0');
});

test('pooled policy scope is a portfolio-instrument book and does not alter unpooled defaults', () => {
  const second: Instrument = { ...equity, id: 'F' };
  const engine = new AccountingEngine([equity, second], { defaultDisposalMethod: 'HIFO', pooledAverageCostBooks: { P: ['E'] } });
  for (const [portfolioId, instrumentId] of [['P', 'E'], ['P', 'F'], ['Q', 'E']]) {
    engine.apply(buy(`${portfolioId}${instrumentId}-a`, '10', '10', { portfolioId, instrumentId }));
    engine.apply(buy(`${portfolioId}${instrumentId}-b`, '10', '30', { portfolioId, instrumentId }));
    engine.apply(sell(`${portfolioId}${instrumentId}-sale`, '5', '40', { portfolioId, instrumentId }));
  }
  const pooledRows = engine.states.get('P')!.disposals!.filter(row => row.instrumentId === 'E');
  const otherInstrumentRows = engine.states.get('P')!.disposals!.filter(row => row.instrumentId === 'F');
  const otherPortfolioRows = engine.states.get('Q')!.disposals!;
  assert.equal(total(pooledRows.map(row => row.cost)), '100'); assert.ok(pooledRows.every(row => row.method === 'POOLED_AVERAGE'));
  assert.equal(total(otherInstrumentRows.map(row => row.cost)), '150'); assert.ok(otherInstrumentRows.every(row => row.method === 'HIFO'));
  assert.equal(total(otherPortfolioRows.map(row => row.cost)), '150'); assert.ok(otherPortfolioRows.every(row => row.method === 'HIFO'));
});

test('pooled books reject sale-level lot selection and method overrides atomically', () => {
  const engine = pooled(); engine.apply(buy('a', '10', '10')); engine.apply(buy('b', '10', '30'));
  const before = snapshot(engine.states.get('P')!);
  for (const disposalMethod of ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC'] as const) {
    assert.throws(() => engine.apply(sell(`bad-${disposalMethod}`, '1', '40', { disposalMethod, ...(disposalMethod === 'SPECIFIC' ? { lotSelections: [{ lotId: 'a', quantity: '1' }] } : {}) })));
    assert.equal(snapshot(engine.states.get('P')!), before);
  }
  assert.throws(() => engine.apply(sell('implicit-specific', '1', '40', { lotSelections: [{ lotId: 'a', quantity: '1' }] })));
  assert.equal(snapshot(engine.states.get('P')!), before);
});

test('pooled half-even residual follows remaining holdings when the carrying lot closes', () => {
  const engine = pooled();
  engine.apply(buy('a', '0.2', '0')); engine.apply(buy('b', '0.1', '0.00000000000000001'));
  const expectedCosts = ['0', '0', '0.000000000000000001'];
  for (let index = 0; index < 3; index++) {
    engine.apply(sell(`s${index}`, '0.1', '1'));
    const state = engine.states.get('P')!, rows = state.disposals!.filter(row => row.saleEventId === `s${index}`), lots = state.positions.get('E')!.lots;
    assert.equal(total(rows.map(row => row.cost)), expectedCosts[index]);
    assert.ok(lots.every(lot => new D(lot.cost).gte(0)), 'Rounding may not create negative basis');
    assert.ok(lots.filter(lot => new D(lot.quantity).eq(0)).every(lot => new D(lot.cost).eq(0)), 'Closed lots cannot retain stranded basis');
    assert.equal(new D(total(state.disposals!.map(row => row.cost))).add(total(lots.map(lot => lot.cost))).toFixed(), '0.000000000000000001');
  }
  const state = engine.states.get('P')!;
  assert.equal(state.positions.get('E')!.quantity, '0'); assert.equal(total(state.positions.get('E')!.lots.map(lot => lot.cost)), '0');
  assert.equal(total(state.basisAdjustments!.map(row => row.adjustment)), '0');
});

test('pooled correction replay recomputes historical basis without changing prior-known results', () => {
  const engine = pooled();
  const events = [buy('a', '10', '10'), buy('b', '10', '30'), sell('s', '5', '40'), buy('b-corrected', '10', '50', { supersedes: 'b', recordedAt: '2025-02-01T00:00:00Z' })];
  engine.replay(events, { knownAt: '2025-01-31T23:59:59Z' });
  assert.equal(total(engine.states.get('P')!.disposals!.map(row => row.cost)), '100');
  engine.replay(events, { knownAt: '2025-02-02T00:00:00Z' });
  assert.equal(total(engine.states.get('P')!.disposals!.map(row => row.cost)), '150');
  assert.equal(engine.states.get('P')!.realizedPnl, '50');
  assert.equal(total(engine.states.get('P')!.positions.get('E')!.lots.map(lot => lot.cost)), '450');
});
