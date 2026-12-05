import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { basisAdjustmentReport, disposalTaxLotReport, incomeTaxLotReport, openTaxLotReport, reconcileTaxLots } from '../src/reports/tax-lots.js';

function book() {
  const instruments: Instrument[] = [
    { id: 'E', assetClass: 'equity', name: 'Equity', currency: 'USD' },
    { id: 'B', assetClass: 'bond', name: 'Bond', currency: 'USD', issueDate: '2025-01-01',
      maturityDate: '2030-01-01', couponFrequency: 2, couponRate: '0.06', dayCount: 'ACT/365' },
  ];
  const engine = new AccountingEngine(instruments, { pooledAverageCostBooks: { P: ['E'] } });
  const apply = (portfolioId: string, type: AccountingEvent['type'], id: string, fields: Partial<AccountingEvent>) =>
    engine.apply({ id, portfolioId, type, effectiveDate: '2025-03-01', recordedAt: '2025-03-01T12:00:00Z', ...fields });
  apply('P', 'DEPOSIT', 'deposit', { amount: '900' });
  for (const [id, instrumentId, quantity, price] of [
    ['a', 'E', '4', '13'], ['b', 'E', '2', '9'], ['c', 'B', '1', '99.75'], ['d', 'B', '3', '98.25'],
  ]) apply('P', 'BUY', id, { instrumentId, quantity, price, settlementDate: '2025-03-02' });
  apply('P', 'DIVIDEND', 'income', { instrumentId: 'E', amount: '16' });
  apply('P', 'SELL', 'sale', { instrumentId: 'E', quantity: '1', price: '20', settlementDate: '2025-03-02' });
  apply('Q', 'DEPOSIT', 'cash-only', { amount: '120' });
  return engine;
}

function standalone(engine: AccountingEngine, prices: Record<string, string>, asOf: string) {
  const states = [...engine.states.values()];
  const args = [states, engine.instruments, engine.modules, prices, asOf] as const;
  const accounting = accountingReport(...args);
  const consolidation = [consolidate(accounting)];
  const holdings = holdingsReport(...args);
  const openTaxLots = openTaxLotReport(...args);
  return { accounting, consolidation, holdings, openTaxLots, lotReconciliation: reconcileTaxLots(openTaxLots, accounting),
    disposalTaxLots: disposalTaxLotReport(states), incomeTaxLots: incomeTaxLotReport(states), basisAdjustments: basisAdjustmentReport(states) };
}

test('one bundle prices each position once and matches eight detached reports across requests', () => {
  const engine = book(), prices = { E: '20', B: '101' };
  let calls = 0;
  for (const [asset, instrumentModule] of engine.modules) {
    engine.modules.set(asset, { ...instrumentModule, marketValue(...args) {
      calls++;
      return instrumentModule.marketValue(...args);
    } });
  }
  const check = (asOf: string) => {
    const expected = standalone(engine, prices, asOf);
    calls = 0;
    const rows = reportBundle(engine.states.values(), engine.instruments, engine.modules, prices, asOf);
    assert.equal(calls, 2);
    assert.deepEqual(rows, expected);
    assert.ok(rows.lotReconciliation.every(row => row.reconciled));
    for (const history of [rows.incomeTaxLots, rows.disposalTaxLots, rows.basisAdjustments]) {
      assert.ok(history.length > 0 && history.every(Object.isFrozen));
    }
    return rows;
  };
  const first = check('2025-03-03');
  first.accounting[0].nav = '1';
  prices.B = '100.333333333333333333';
  engine.instruments.get('B')!.couponRate = '0.04';
  engine.states.get('P')!.positions.get('B')!.lots[1].cost = '82.71875';
  const second = check('2025-04-18');
  assert.notEqual(second.accounting[0].nav, '1');
  assert.notEqual(first.holdings[1].accruedInterest, second.holdings[1].accruedInterest);
  assert.notEqual(first.openTaxLots.at(-1)!.remainingCleanCostBasis, second.openTaxLots.at(-1)!.remainingCleanCostBasis);
});

test('bundle applies the standalone price, lifecycle and lot gates in report order', () => {
  const engine = book();
  function sameFailure(prices: Record<string, string>, asOf: string, message: RegExp) {
    let expected: Error | undefined;
    try { standalone(engine, prices, asOf); } catch (error) { expected = error as Error; }
    assert.ok(expected);
    assert.match(expected.message, message);
    assert.throws(() => reportBundle(engine.states.values(), engine.instruments, engine.modules, prices, asOf),
      { name: expected.name, message: expected.message });
  }
  const prices = { E: '100', B: '100' };
  sameFailure({ E: '100' }, '2025-03-15', /price/);
  sameFailure(prices, '2030-01-01', /redemption/);
  sameFailure(prices, '2025-07-15', /Missing coupon/);
  const position = engine.states.get('P')!.positions.get('E')!;
  position.lots[0].acquiredDate = '2025-03-20';
  sameFailure(prices, '2025-03-15', /Invalid open lot/);
  position.quantity = '6';
  sameFailure(prices, '2025-03-15', /quantity mismatch/);
});

test('lot validation retains the wider positive-quantity sum for unbounded or negative public lot edits', () => {
  const engine = book(), prices = { E: '20', B: '100' };
  const position = engine.states.get('P')!.positions.get('E')!;
  position.quantity = '1';
  for (const [a, b] of [['1', '1e-176'], ['-1', '2']]) {
    position.lots[0].quantity = a; position.lots[1].quantity = b;
    assert.throws(() => standalone(engine, prices, '2025-03-03'), /Lot quantity mismatch/);
    assert.throws(() => reportBundle(engine.states.values(), engine.instruments, engine.modules, prices, '2025-03-03'), /Lot quantity mismatch/);
  }
  position.lots[0].quantity = '0'; position.lots[1].quantity = '1';
  assert.deepEqual(reportBundle(engine.states.values(), engine.instruments, engine.modules, prices, '2025-03-03'),
    standalone(engine, prices, '2025-03-03'));
});
