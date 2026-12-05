import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine, selectEvents } from '../src/core/engine.js';
import { bondModule, couponDates } from '../src/instruments/bond.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';

const equity: Instrument = { id: 'EQ', assetClass: 'equity', name: 'Equity', currency: 'USD' };
const bond: Instrument = { id: 'BOND', assetClass: 'bond', name: 'Bond', currency: 'USD', faceValue: '1000', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' };
function event(id: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P1', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z', ...fields };
}
function balanced(engine: AccountingEngine) {
  for (const state of engine.states.values()) {
    const byEvent = new Map<string, InstanceType<typeof D>>();
    for (const row of state.journals) byEvent.set(row.eventId, (byEvent.get(row.eventId) ?? new D(0)).add(row.debit).sub(row.credit));
    for (const sum of byEvent.values()) assert.equal(sum.toFixed(), '0');
  }
}
test('FIFO realizes clean gains, expensed fees and funded settlement reconcile exactly', () => {
  const engine = new AccountingEngine([equity]);
  engine.replay([
    event('fund', 'DEPOSIT', { amount: '10000' }),
    event('b1', 'BUY', { instrumentId: 'EQ', quantity: '10', price: '100', fee: '2', settlementDate: '2025-01-02' }),
    event('b2', 'BUY', { instrumentId: 'EQ', quantity: '10', price: '120', fee: '3', settlementDate: '2025-01-02' }),
    event('sb1', 'SETTLE', { tradeId: 'b1', effectiveDate: '2025-01-02' }),
    event('sb2', 'SETTLE', { tradeId: 'b2', effectiveDate: '2025-01-02' }),
    event('s1', 'SELL', { instrumentId: 'EQ', quantity: '15', price: '130', fee: '5', effectiveDate: '2025-01-03', settlementDate: '2025-01-04' }),
    event('ss1', 'SETTLE', { tradeId: 's1', effectiveDate: '2025-01-04' }),
    event('div', 'DIVIDEND', { instrumentId: 'EQ', amount: '10', effectiveDate: '2025-01-05' }),
  ]);
  const s = engine.states.get('P1')!, p = s.positions.get('EQ')!;
  assert.equal(s.cash, '9750'); assert.equal(s.realizedPnl, '350'); assert.equal(s.fees, '10'); assert.equal(s.income, '10');
  assert.equal(s.payable, '0'); assert.equal(s.receivable, '0'); assert.equal(p.quantity, '5'); assert.equal(p.lots.length, 1); assert.equal(p.lots[0].cost, '600');
  balanced(engine);
});
test('bond purchased accrued is recovered separately from earned coupon income', () => {
  assert.equal(bondModule.tradePrincipal(bond, '2', '98'), '1960');
  assert.equal(bondModule.accruedInterest(bond, '2', '2025-04-01'), '30');
  assert.equal(bondModule.marketValue(bond, '2', '101', '2025-04-01'), '2020');
  const engine = new AccountingEngine([bond]);
  engine.replay([
    event('fund', 'DEPOSIT', { amount: '10000' }),
    event('buy', 'BUY', { instrumentId: 'BOND', quantity: '2', price: '98', effectiveDate: '2025-03-31', settlementDate: '2025-04-01' }),
    event('settle', 'SETTLE', { tradeId: 'buy', effectiveDate: '2025-04-01' }),
    event('coupon', 'COUPON', { instrumentId: 'BOND', amount: '60', effectiveDate: '2025-07-01' }),
  ]);
  const s = engine.states.get('P1')!;
  assert.equal(s.cash, '8070'); assert.equal(s.purchasedAccrued, '0'); assert.equal(s.income, '30'); assert.equal(s.positions.get('BOND')!.lots[0].cost, '1960');
  balanced(engine);
});
test('bond sale splits principal gain and accrued income', () => {
  const engine = new AccountingEngine([bond]);
  engine.replay([
    event('fund', 'DEPOSIT', { amount: '10000' }),
    event('buy', 'BUY', { instrumentId: 'BOND', quantity: '2', price: '98', effectiveDate: '2025-03-31', settlementDate: '2025-04-01' }),
    event('settle', 'SETTLE', { tradeId: 'buy', effectiveDate: '2025-04-01' }),
    event('sell', 'SELL', { instrumentId: 'BOND', quantity: '1', price: '101', effectiveDate: '2025-04-30', settlementDate: '2025-05-01' }),
  ]);
  const s = engine.states.get('P1')!;
  assert.equal(s.receivable, '1030'); assert.equal(s.realizedPnl, '30'); assert.equal(s.income, '5'); assert.equal(s.purchasedAccrued, '15');
  balanced(engine);
});
test('duplicate events are idempotent, changed payloads and duplicate settlements reject atomically', () => {
  const engine = new AccountingEngine([equity]);
  const fund = event('fund', 'DEPOSIT', { amount: '1000' });
  engine.apply(fund); engine.apply(fund);
  assert.equal(engine.states.get('P1')!.cash, '1000');
  assert.throws(() => engine.apply({ ...fund, amount: '2000' }), /Conflicting/);
  engine.apply(event('buy', 'BUY', { instrumentId: 'EQ', quantity: '2', price: '100', settlementDate: '2025-01-02' }));
  engine.apply(event('settle', 'SETTLE', { tradeId: 'buy', effectiveDate: '2025-01-02' }));
  const before = JSON.stringify(engine.states.get('P1')!);
  assert.throws(() => engine.apply(event('twice', 'SETTLE', { tradeId: 'buy', effectiveDate: '2025-01-02' })), /already settled/);
  assert.throws(() => engine.apply(event('bad-sell', 'SELL', { instrumentId: 'EQ', quantity: '3', price: '100', effectiveDate: '2025-01-02', settlementDate: '2025-01-03' })), /Insufficient holdings/);
  assert.equal(JSON.stringify(engine.states.get('P1')!), before);
  assert.equal(engine.states.get('P1')!.positions.get('EQ')!.quantity, '2');
});
test('as-known corrections replay original trade references without rewriting history', () => {
  const events = [event('fund', 'DEPOSIT', { amount: '1000' }),
    event('buy', 'BUY', { instrumentId: 'EQ', quantity: '2', price: '100', settlementDate: '2025-01-02' }),
    event('settle', 'SETTLE', { tradeId: 'buy', effectiveDate: '2025-01-02' }),
    event('corrected', 'BUY', { supersedes: 'buy', instrumentId: 'EQ', quantity: '3', price: '100', settlementDate: '2025-01-02', recordedAt: '2025-02-01T00:00:00Z' })];
  const engine = new AccountingEngine([equity]);
  engine.replay(events, { asOf: '2025-01-31', knownAt: '2025-01-31T23:59:59Z' });
  assert.equal(engine.states.get('P1')!.cash, '800');
  engine.replay(events, { asOf: '2025-01-31', knownAt: '2025-02-02T00:00:00Z' });
  assert.equal(engine.states.get('P1')!.cash, '700'); assert.equal(engine.states.get('P1')!.positions.get('EQ')!.quantity, '3');
  balanced(engine);
});
test('failed replay leaves the previous complete snapshot intact', () => {
  const engine = new AccountingEngine([equity]); engine.apply(event('fund', 'DEPOSIT', { amount: '100' }));
  assert.throws(() => engine.replay([event('withdraw', 'WITHDRAWAL', { amount: '200' })]), /Insufficient cash/);
  assert.equal(engine.states.get('P1')!.cash, '100');
});
test('end-of-month schedule and supported day counts follow explicit rules', () => {
  const eom = { ...bond, issueDate: '2024-02-29', maturityDate: '2026-02-28' };
  bondModule.validate(eom);
  assert.deepEqual(couponDates(eom), ['2024-02-29', '2024-08-31', '2025-02-28', '2025-08-31', '2026-02-28']);
  assert.equal(bondModule.accruedInterest(eom, '1', '2024-03-31'), '5');
  assert.equal(bondModule.accruedInterest({ ...bond, dayCount: 'ACT/365' }, '1', '2025-01-02'), new D(60).div(365).toFixed());
  assert.throws(() => bondModule.validate({ ...bond, issueDate: '2024-02-01' }), /Stub/);
  assert.throws(() => selectEvents([event('bad', 'DEPOSIT', { amount: '1', effectiveDate: '2025-02-30' })]), /Invalid date/);
});
test('coupon duplicates, missing coupon history and entitlement boundaries fail closed', () => {
  const engine = new AccountingEngine([bond]);
  engine.apply(event('fund', 'DEPOSIT', { amount: '10000' }));
  engine.apply(event('buy', 'BUY', { instrumentId: 'BOND', quantity: '2', price: '98', effectiveDate: '2025-03-31', settlementDate: '2025-04-01' }));
  assert.throws(() => engine.apply(event('cross', 'BUY', { instrumentId: 'BOND', quantity: '1', price: '98', effectiveDate: '2025-06-30', settlementDate: '2025-07-01' })), /entitlement/);
  assert.throws(() => engine.apply(event('missed', 'SELL', { instrumentId: 'BOND', quantity: '2', price: '99', effectiveDate: '2025-07-02', settlementDate: '2025-07-03' })), /Missing coupon/);
  engine.apply(event('coupon', 'COUPON', { instrumentId: 'BOND', amount: '60', effectiveDate: '2025-07-01' }));
  const cash = engine.states.get('P1')!.cash;
  assert.throws(() => engine.apply(event('coupon-again', 'COUPON', { instrumentId: 'BOND', amount: '60', effectiveDate: '2025-07-01' })), /already paid/);
  assert.equal(engine.states.get('P1')!.cash, cash);
});
test('same-date correction preserves original transaction order', () => {
  const engine = new AccountingEngine([equity]);
  engine.replay([
    event('fund', 'DEPOSIT', { amount: '10000' }),
    event('buy', 'BUY', { instrumentId: 'EQ', quantity: '2', price: '100', settlementDate: '2025-01-02' }),
    event('sell', 'SELL', { instrumentId: 'EQ', quantity: '1', price: '110', settlementDate: '2025-01-02' }),
    event('revision', 'BUY', { instrumentId: 'EQ', quantity: '3', price: '100', settlementDate: '2025-01-02', supersedes: 'buy', recordedAt: '2025-02-01T00:00:00Z' }),
  ]);
  assert.equal(engine.states.get('P1')!.positions.get('EQ')!.quantity, '2');
  assert.equal(engine.states.get('P1')!.realizedPnl, '10');
});
test('large FIFO queues preserve exact remaining cost across amortized compaction', () => {
  const engine = new AccountingEngine([equity], { retainJournals: false });
  for (let i = 0; i < 2100; i++) engine.apply(event(`buy-${i}`, 'BUY', { instrumentId: 'EQ', quantity: '1', price: String(i + 1), settlementDate: '2025-01-02' }));
  for (let i = 0; i < 2099; i++) engine.apply(event(`sell-${i}`, 'SELL', { instrumentId: 'EQ', quantity: '1', price: '2100', settlementDate: '2025-01-02' }));
  const position = engine.states.get('P1')!.positions.get('EQ')!;
  assert.equal(position.quantity, '1'); assert.equal(position.lots.reduce((sum, lot) => sum.add(lot.cost), new D(0)).toFixed(), '2100');
  assert.equal(engine.states.get('P1')!.realizedPnl, '2203950');
});
