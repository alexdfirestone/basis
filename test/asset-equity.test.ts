import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { equityModule } from '../src/instruments/equity.js';
import { accountingReport } from '../src/reports/reports.js';

const equity: Instrument = { id: 'SHARE', name: 'Ordinary shares', assetClass: 'equity', currency: 'USD' };
const date = '2024-02-29';

test('equity registration enforces identity, asset class and denomination', () => {
  assert.equal(equityModule.assetClass, 'equity');
  equityModule.validate(equity);
  for (const change of [{ id: '' }, { id: '  ' }, { id: 42 }, { assetClass: 'bond' }, { currency: 'ZZZ' }]) {
    assert.throws(() => equityModule.validate({ ...equity, ...change } as unknown as Instrument), /Invalid equity/);
  }
});

test('equity quantities and quotes give dollar amounts per share at trade and valuation', () => {
  const cases = [
    ['2.5', '12.34', '30.85'],
    ['0', '720', '0'],
    ['720', '0', '0'],
    ['0.000000000000000001', '0.000000000000000001', '0.' + '0'.repeat(35) + '1'],
    ['999999999999999999999999999999', '9', '8999999999999999999999999999991'],
    ['9007199254740993', '1.000000000000000001', '9007199254740993.009007199254740993'],
  ];
  for (const [shares, quote, expected] of cases) {
    assert.equal(equityModule.tradePrincipal(equity, shares, quote), expected);
    assert.equal(equityModule.marketValue(equity, shares, quote, date), expected);
  }
});

test('equity valuation uses the registered module’s pricing method with the original inputs', () => {
  const calls: unknown[][] = [];
  const module = { ...equityModule, tradePrincipal(...args: Parameters<typeof equityModule.tradePrincipal>) {
    calls.push(args);
    return '27.75';
  } };
  assert.equal(module.marketValue(equity, '3', '9.25', date), '27.75');
  assert.deepEqual(calls, [[equity, '3', '9.25']]);
});

test('equity trade and valuation reject malformed quotes and quantities in either argument', () => {
  const invalid = ['-0.01', 'NaN', 'Infinity', '', ' 2', '1e2', '1.0000000000000000001', '1' + '0'.repeat(30)];
  for (const bad of invalid) {
    for (const [shares, quote, label] of [[bad, '1', 'quantity'], ['1', bad, 'price']]) {
      assert.throws(() => equityModule.tradePrincipal(equity, shares, quote), new RegExp(label));
      assert.throws(() => equityModule.marketValue(equity, shares, quote, date), new RegExp(label));
    }
  }
});

test('equity never earns bond accrual even when optional bond metadata is present', () => {
  const instrument = { ...equity, faceValue: '1000', couponRate: '0.25', couponFrequency: 2 };
  for (const badDate of ['2023-02-29', '2024-02-30', '2024-2-2', '']) {
    assert.throws(() => equityModule.marketValue(instrument, '1', '4', badDate), /Invalid date/);
    assert.throws(() => equityModule.accruedInterest(instrument, '1', badDate), /Invalid date/);
  }
  for (const day of ['2024-01-01', date, '2024-07-01']) {
    for (const invalid of ['-1', '1e2', '1' + '0'.repeat(30)]) {
      assert.throws(() => equityModule.accruedInterest(instrument, invalid, day), /quantity/);
    }
  }
  for (const shares of ['0', '0.01', '999999999999999999999999999999']) {
    for (const day of ['2024-01-01', date, '2024-07-01']) {
      assert.equal(equityModule.accruedInterest(instrument, shares, day), '0');
    }
  }
});

function event(id: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent>): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields };
}

test('equity fractional sale, dividend and settlement reconcile to the investor’s wealth', () => {
  const engine = new AccountingEngine([equity]);
  const trade = { instrumentId: equity.id, settlementDate: date };
  engine.apply(event('fund', 'DEPOSIT', { amount: '100' }));
  engine.apply(event('buy', 'BUY', { ...trade, quantity: '2.5', price: '12.34', fee: '0.15' }));
  engine.apply(event('settleBuy', 'SETTLE', { tradeId: 'buy' }));
  engine.apply(event('div', 'DIVIDEND', { instrumentId: equity.id, amount: '1.25' }));
  const sale = event('sell', 'SELL', { ...trade, quantity: '1', price: '11.04', fee: '0.04' });
  const before = structuredClone(engine.states);
  for (const rejected of [
    { ...sale, quantity: '2.500000000000000001' }, { ...sale, quantity: '0' },
    { ...sale, price: '-1' }, event('coupon', 'COUPON', { instrumentId: equity.id, amount: '1' }),
  ]) {
    assert.throws(() => engine.apply(rejected));
    assert.deepEqual(engine.states, before);
  }
  engine.apply(sale);
  const report = () => accountingReport(engine.states.values(), engine.instruments, engine.modules, { SHARE: '13' }, date)[0];
  // Opening cash less 31 paid, plus 1.25 dividend. The buyer owes 11 net.
  // Remaining 1.5 shares cost 18.51 and are worth 19.50 at the close.
  assert.deepEqual(report(), { portfolioId: 'P', cash: '70.25', receivable: '11', payable: '0',
    marketValue: '19.5', accruedIncome: '0', costBasis: '18.51', unrealizedPnl: '0.99',
    realizedPnl: '-1.3', income: '1.25', fees: '0.19', nav: '100.75' });
  engine.apply(event('settleSell', 'SETTLE', { tradeId: 'sell' }));
  assert.equal(report().cash, '81.25');
  assert.equal(report().receivable, '0');
  assert.equal(report().nav, '100.75');
  const state = engine.states.get('P')!;
  assert.equal(state.purchasedAccrued, '0');
  assert.equal(state.lotIncome![0].recoveredAccrued, '0');
  assert.equal(state.disposals![0].earnedInterest, '0');
});

test('sub-ledger equity fractions round half-even on booking and retain precision at valuation', () => {
  // 0.5 and 1.5 ledger quanta tie to even coefficients 0 and 2.
  for (const [price, marked, booked] of [
    ['0.000000000000000001', '0.0000000000000000005', '0'],
    ['0.000000000000000003', '0.0000000000000000015', '0.000000000000000002'],
  ]) {
    const engine = new AccountingEngine([equity]);
    engine.apply(event('buy', 'BUY', { instrumentId: equity.id, quantity: '0.5', price, settlementDate: date }));
    const [row] = accountingReport(engine.states.values(), engine.instruments, engine.modules, { SHARE: price }, date);
    assert.equal(row.payable, booked);
    assert.equal(row.costBasis, booked);
    assert.equal(row.marketValue, marked);
  }
});
