import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { equityModule } from '../src/instruments/index.js';
import { createScenarioAdapter, currentScenarioAdapter } from '../src/validation/scenario-adapter.js';
import { compareScenarioOutcomes } from '../src/validation/scenario-compare.js';
import type { ScenarioInput, ScenarioMethod } from '../src/validation/scenario-contract.js';

const equity: Instrument = { id: 'EQ', assetClass: 'equity', name: 'Adapter fixture equity', currency: 'USD' };
function event(id: string, date: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, portfolioId: 'P1', effectiveDate: date, recordedAt: date + 'T12:00:00Z', type, ...fields };
}
function lifecycle(): ScenarioInput {
  return {
    version: 1, id: 'adapter-literal-lifecycle', seed: 1, scope: 'equity', method: 'FIFO', instruments: [equity], features: [],
    events: [
      event('fund-p1', '2024-01-01', 'DEPOSIT', { amount: '1000' }),
      event('fund-p2', '2024-01-01', 'DEPOSIT', { portfolioId: 'P2', amount: '500' }),
      event('buy-p1', '2024-01-02', 'BUY', { instrumentId: 'EQ', quantity: '2', price: '10', fee: '1', settlementDate: '2024-01-03' }),
      event('buy-p2', '2024-01-02', 'BUY', { portfolioId: 'P2', instrumentId: 'EQ', quantity: '4', price: '5', settlementDate: '2024-01-03' }),
      event('settle-buy-p1', '2024-01-03', 'SETTLE', { tradeId: 'buy-p1' }),
      event('settle-buy-p2', '2024-01-03', 'SETTLE', { portfolioId: 'P2', tradeId: 'buy-p2' }),
      event('dividend-p1', '2024-01-04', 'DIVIDEND', { instrumentId: 'EQ', amount: '4' }),
      event('sell-p1', '2024-01-04', 'SELL', { instrumentId: 'EQ', quantity: '1', price: '15', fee: '0.5', settlementDate: '2024-01-05' }),
      event('settle-sell-p1', '2024-01-05', 'SETTLE', { tradeId: 'sell-p1' }),
      event('more-capital', '2024-01-05', 'DEPOSIT', { amount: '100' }),
    ],
    checkpoints: [
      { id: 'funded', eventCount: 2, asOf: '2024-01-01', prices: { EQ: '12' }, externalFlows: {} },
      { id: 'acquired', eventCount: 6, asOf: '2024-01-03', prices: { EQ: '12' }, externalFlows: {} },
      { id: 'income-sale-capital', eventCount: 10, asOf: '2024-01-05', prices: { EQ: '15' }, externalFlows: { P1: '100' } },
    ],
  };
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('scenario adapter: independent literal lifecycle exposes actual reports and external-flow-adjusted returns', async () => {
  const input = freeze(lifecycle()), original = JSON.stringify(input);
  const outcome = await currentScenarioAdapter.evaluate(input);
  assert.equal(JSON.stringify(input), original);
  assert.deepEqual(outcome.checkpoints.map(checkpoint => checkpoint.id), ['funded', 'acquired', 'income-sale-capital']);
  assert.equal(outcome.checkpoints[0].lots.length, 0);
  assert.equal(outcome.checkpoints[1].disposals.length, 0);
  const final = outcome.checkpoints[2];
  assert.deepEqual(final.accounting, [
    { portfolioId: 'CONSOLIDATED', cash: '1577.5', receivable: '0', payable: '0', marketValue: '75', accruedIncome: '0', costBasis: '30', unrealizedPnl: '45', realizedPnl: '5', income: '4', fees: '1.5', nav: '1652.5' },
    { portfolioId: 'P1', cash: '1097.5', receivable: '0', payable: '0', marketValue: '15', accruedIncome: '0', costBasis: '10', unrealizedPnl: '5', realizedPnl: '5', income: '4', fees: '1.5', nav: '1112.5' },
    { portfolioId: 'P2', cash: '480', receivable: '0', payable: '0', marketValue: '60', accruedIncome: '0', costBasis: '20', unrealizedPnl: '40', realizedPnl: '0', income: '0', fees: '0', nav: '540' },
  ]);
  assert.deepEqual(final.disposals, [{ portfolioId: 'P1', instrumentId: 'EQ', lotId: 'buy-p1', saleEventId: 'sell-p1', quantity: '1', cost: '10', proceeds: '15', accruedCost: '0', accruedProceeds: '0', fees: '0.5', realizedPnl: '5', earnedInterest: '0', acquisitionFees: '0.5' }]);
  assert.deepEqual(final.income, [{ portfolioId: 'P1', instrumentId: 'EQ', lotId: 'buy-p1', eventId: 'dividend-p1', grossAmount: '4', recoveredAccrued: '0', earnedIncome: '4' }]);
  assert.deepEqual(final.basis, []);
  assert.deepEqual(final.journalAccounts.filter(row => row.portfolioId === 'P1'), [
    { portfolioId: 'P1', account: 'capital', debit: '0', credit: '1100' },
    { portfolioId: 'P1', account: 'cash', debit: '1118.5', credit: '21' },
    { portfolioId: 'P1', account: 'fees', debit: '1.5', credit: '0' },
    { portfolioId: 'P1', account: 'income', debit: '0', credit: '4' },
    { portfolioId: 'P1', account: 'investments', debit: '20', credit: '10' },
    { portfolioId: 'P1', account: 'realized_pnl', debit: '0', credit: '5' },
    { portfolioId: 'P1', account: 'trade_payable', debit: '21', credit: '21' },
    { portfolioId: 'P1', account: 'trade_receivable', debit: '14.5', credit: '14.5' },
  ]);
  const p1Lot = final.lots.find(row => row.portfolioId === 'P1')!;
  assert.equal(p1Lot.quantity, '1');
  assert.equal(p1Lot.cost, '10');
  assert.equal(p1Lot.accruedCost, '0');
  assert.equal(p1Lot.originalQuantity, '2');
  assert.equal(p1Lot.originalCleanCostBasis, '20');
  assert.equal(p1Lot.acquisitionFees, '1');
  assert.equal(p1Lot.remainingAcquisitionFees, '0.5');
  assert.equal(p1Lot.recognizedIncome, '4');
  assert.equal(p1Lot.holdingDays, 3);
  assert.equal(final.holdings[0].openLots, 1);
  assert.equal(final.holdings[0].realizedPnl, '5');
  assert.equal(final.holdings[0].recognizedIncome, '4');
  const expected = structuredClone(outcome);
  // Independent literal economic result; intermediate period returns cancel.
  expected.performance = [{ portfolioId: 'CONSOLIDATED', twr: '0.035' }, { portfolioId: 'P1', twr: '0.0125' }, { portfolioId: 'P2', twr: '0.08' }];
  assert.deepEqual(compareScenarioOutcomes(expected, outcome).failures, []);
});

test('scenario adapter: all six book policies reach the corresponding independent disposal basis', async () => {
  const costs: Record<ScenarioMethod, string> = { FIFO: '50', LIFO: '70', HIFO: '80', LOFO: '40', SPECIFIC: '40', POOLED_AVERAGE: '60' };
  for (const [method, expectedCost] of Object.entries(costs) as [ScenarioMethod, string][]) {
    const events = [event('fund', '2024-01-01', 'DEPOSIT', { amount: '1000' })];
    for (const [index, price] of ['10', '30', '20'].entries()) events.push(event(`buy-${index}`, '2024-01-02', 'BUY', {
      instrumentId: 'EQ', quantity: '2', price, settlementDate: '2024-01-03',
    }));
    events.push(event('sale', '2024-01-04', 'SELL', { instrumentId: 'EQ', quantity: '3', price: '40', settlementDate: '2024-01-05',
      ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'buy-2', quantity: '1' }, { lotId: 'buy-0', quantity: '2' }] } : {}),
    }));
    const input: ScenarioInput = {
      version: 1, id: `adapter-policy-${method}`, seed: 1, scope: 'equity', method, instruments: [equity], events, features: [],
      checkpoints: [
        { id: 'funded', eventCount: 1, asOf: '2024-01-01', prices: { EQ: '40' }, externalFlows: {} },
        { id: 'disposed', eventCount: events.length, asOf: '2024-01-04', prices: { EQ: '40' }, externalFlows: {} },
      ],
    };
    const final = (await currentScenarioAdapter.evaluate(input)).checkpoints[1];
    assert.equal(String(final.disposals.reduce((total, row) => total + Number(row.cost), 0)), expectedCost, method);
    assert.equal(final.holdings[0].costBasis, String(120 - Number(expectedCost)), method);
    assert.equal(final.basis.length > 0, method === 'POOLED_AVERAGE', method);
  }
});

test('scenario adapter: unrounded bond report values and exact large journal totals survive projection', async () => {
  const bond: Instrument = { id: 'BOND', assetClass: 'bond', name: 'Regular bond', currency: 'USD', couponRate: '0.05', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2026-01-01', dayCount: 'ACT/365' };
  const input: ScenarioInput = { version: 1, id: 'raw-report-precision', seed: 1, scope: 'bond', method: 'FIFO', instruments: [bond], features: [],
    events: [event('fund', '2024-01-01', 'DEPOSIT', { amount: '1000' }), event('buy', '2024-01-02', 'BUY', { instrumentId: 'BOND', quantity: '1', price: '100', settlementDate: '2024-01-02' })],
    checkpoints: [{ id: 'bond-mark', eventCount: 2, asOf: '2024-02-02', prices: { BOND: '100' }, externalFlows: {} }],
  };
  const result = await currentScenarioAdapter.evaluate(input), accrued = result.checkpoints[0].holdings[0].accruedIncome;
  // 100 * .05 * 32 / 365 = 32 / 73, whose unrounded expansion repeats.
  assert.equal(typeof accrued, 'string');
  assert.ok(String(accrued).startsWith('0.4383561643835616438356164383561643835616438356'));
  assert.ok(String(accrued).length > 100);
  assert.deepEqual(result.performance, []);
  const huge = '100000000000000000000000000000';
  const exact = huge + '.000000000000000001';
  input.scope = 'equity'; input.instruments = [];
  input.events = [event('big', '2024-01-01', 'DEPOSIT', { amount: huge }), event('tiny', '2024-01-02', 'DEPOSIT', { amount: '0.000000000000000001' })];
  input.checkpoints = [{ id: 'exact-journal', eventCount: 2, asOf: '2024-01-02', prices: {}, externalFlows: {} }];
  const journal = (await currentScenarioAdapter.evaluate(input)).checkpoints[0].journalAccounts;
  assert.deepEqual(journal, [{ portfolioId: 'P1', account: 'capital', debit: '0', credit: exact }, { portfolioId: 'P1', account: 'cash', debit: exact, credit: '0' }]);
});

test('scenario adapter: substituted instrument code reaches reports and the black-box comparison detects its error', async () => {
  const input = lifecycle(), expected = await currentScenarioAdapter.evaluate(input);
  const faulty = createScenarioAdapter({ name: 'wrong-equity-mark', modules: [{ ...equityModule, marketValue() { return '0'; } }] });
  assert.equal(faulty.name, 'wrong-equity-mark');
  const comparison = compareScenarioOutcomes(expected, await faulty.evaluate(input));
  assert.equal(comparison.passed, false);
  assert.ok(comparison.failures.some(failure => failure.path.endsWith('.marketValue')));
});

test('scenario adapter: malformed checkpoint prefixes and reserved portfolio identities fail explicitly', async () => {
  for (const mutate of [
    (input: ScenarioInput) => { input.checkpoints[1].eventCount = input.events.length + 1; },
    (input: ScenarioInput) => { input.checkpoints[1].eventCount = 1; },
    (input: ScenarioInput) => { input.checkpoints[1].id = input.checkpoints[0].id; },
    (input: ScenarioInput) => { input.checkpoints[1].asOf = '2023-01-01'; },
    (input: ScenarioInput) => { input.events[0].portfolioId = 'CONSOLIDATED'; },
  ]) {
    const input = lifecycle(); mutate(input);
    await assert.rejects(async () => currentScenarioAdapter.evaluate(input), /checkpoint|CONSOLIDATED/);
  }
});
