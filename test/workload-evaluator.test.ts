import test from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from 'decimal.js';
import { D } from '../src/core/money.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument, ReportRow } from '../src/core/types.js';
import { resolveWorkload } from '../src/data/workload-profiles.js';
import { WorkloadObserver, decimalUnits, validateIndependentBook, runWorkloadWorker, verifyNavIdentity } from '../src/research/workload-benchmark.js';
import { compareRepeatedWorkloads } from '../src/research/workload-suite.js';

const instrument: Instrument = { id: 'E', name: 'Fixture equity', assetClass: 'equity', currency: 'USD' };
const stamp = '2025-01-02T00:00:00.000Z';
function fixture() {
  const engine = new AccountingEngine([instrument]), observer = new WorkloadObserver(new Map([['E', instrument]]), 1);
  const events: AccountingEvent[] = [
    { id: 'fund', portfolioId: 'P', type: 'DEPOSIT', amount: '1000', effectiveDate: '2025-01-02', recordedAt: stamp },
    { id: 'buy', portfolioId: 'P', instrumentId: 'E', type: 'BUY', quantity: '2.25', price: '10', fee: '0', effectiveDate: '2025-01-02', settlementDate: '2025-01-03', recordedAt: stamp },
    { id: 'settle', portfolioId: 'P', type: 'SETTLE', tradeId: 'buy', effectiveDate: '2025-01-03', recordedAt: '2025-01-03T00:00:00.000Z' },
    { id: 'income', portfolioId: 'P', instrumentId: 'E', type: 'DIVIDEND', amount: '4.5', effectiveDate: '2025-01-04', recordedAt: '2025-01-04T00:00:00.000Z' },
    { id: 'sell', portfolioId: 'P', instrumentId: 'E', type: 'SELL', quantity: '0.5', price: '12', fee: '0', effectiveDate: '2025-01-05', settlementDate: '2025-01-06', recordedAt: '2025-01-05T00:00:00.000Z' },
  ];
  for (const event of events) { observer.observe(event); engine.apply(event); }
  return { engine, observer, states: [...engine.states.values()] };
}

test('independent workload observer preserves fractional units and rejects impossible input lifecycle', () => {
  assert.equal(decimalUnits('0.000000000000000001'), 1n);
  assert.equal(decimalUnits('-1.25'), -1250000000000000000n);
  assert.throws(() => decimalUnits('1e-3'));
  assert.throws(() => decimalUnits('0.0000000000000000001'));
  const { observer } = fixture();
  assert.equal(observer.postOpeningBuys, 0); assert.equal(observer.postOpeningSells, 1);
  assert.equal(observer.pending.size, 1);
  assert.throws(() => observer.observe({ id: 'bad', portfolioId: 'P', instrumentId: 'E', type: 'SELL', quantity: '2', price: '10', effectiveDate: '2025-01-07', settlementDate: '2025-01-08', recordedAt: stamp }), /oversells/);
  assert.throws(() => new WorkloadObserver(new Map([['E', instrument]])).observe({ id: 's', portfolioId: 'P', type: 'SETTLE', tradeId: 'missing', effectiveDate: '2025-01-02', recordedAt: stamp }), /Invalid settlement/);
});

test('independent workload reconciliation detects corrupt quantities, pending totals, capital and income', () => {
  const good = fixture(); assert.ok(Object.values(validateIndependentBook(good.states, good.observer, 'full')).every(Boolean));
  assert.throws(() => validateIndependentBook([], good.observer, 'full'), /Independent workload book failed/);
  assert.throws(() => validateIndependentBook([...good.states, ...good.states], good.observer, 'full'), /Independent workload book failed/);
  for (const corrupt of [
    (state: typeof good.states[0]) => { state.positions.get('E')!.quantity = '9'; },
    (state: typeof good.states[0]) => { state.receivable = '7'; },
    (state: typeof good.states[0]) => { state.contributedCapital = '1001'; },
    (state: typeof good.states[0]) => { state.lotIncome = [{ ...state.lotIncome![0], grossAmount: '4' }]; },
    (state: typeof good.states[0]) => { state.lotIncome = [{ ...state.lotIncome![0], instrumentId: 'wrong' }]; },
    (state: typeof good.states[0]) => { state.lotIncome = [{ ...state.lotIncome![0], portfolioId: 'wrong' }]; },
    (state: typeof good.states[0]) => { state.lotIncome = [{ ...state.lotIncome![0], effectiveDate: '2025-01-05' }]; },
    (state: typeof good.states[0]) => { state.disposals = []; },
    (state: typeof good.states[0]) => { state.disposals = [{ ...state.disposals![0], instrumentId: 'wrong' }]; },
    (state: typeof good.states[0]) => { state.disposals = [{ ...state.disposals![0], portfolioId: 'wrong' }]; },
    (state: typeof good.states[0]) => { state.disposals = [{ ...state.disposals![0], disposedDate: '2025-01-04' }]; },
    (state: typeof good.states[0]) => { state.income = '5'; },
    (state: typeof good.states[0]) => { state.realizedPnl = '2'; },
    (state: typeof good.states[0]) => { state.journals[0] = { ...state.journals[0], debit: '999' }; },
    (state: typeof good.states[0]) => { state.journals[0] = { ...state.journals[0], portfolioId: 'wrong' }; },
  ]) { const f = fixture(); corrupt(f.states[0]); assert.throws(() => validateIndependentBook(f.states, f.observer, 'full'), /Independent workload book failed/); }
});

test('workload evaluator grades actual lifecycle reports and detects drift across repeat results', async () => {
  const workload = resolveWorkload('mixed-balanced', 'small', { transactions: 200, portfolios: 4, instruments: 20, holdingsPerPortfolio: 4, seed: 419 });
  const result = await runWorkloadWorker({ workload, samples: 1 });
  assert.equal(result.observed.trades, 200); assert.ok(result.reports.incomeTaxLots.rows > 0);
  assert.ok(result.reports.holdings.rows > 0); assert.ok(result.reports.openTaxLots.rows >= result.reports.holdings.rows);
  assert.equal(result.observed.pendingTrades, 0); assert.equal(result.invariants.journals, true);
  assert.ok(Number(result.observed.openingTrades) > 0 && Number(result.observed.openingTrades) <= 16);
  assert.equal((result.observed.postOpening as { trades: number }).trades, 200 - Number(result.observed.openingTrades));
  assert.deepEqual(compareRepeatedWorkloads(result, structuredClone(result)), []);
  const wrong = structuredClone(result); wrong.digests.holdings = 'wrong';
  assert.ok(compareRepeatedWorkloads(result, wrong).some(error => error.includes('Exact digest mismatch')));
  const changed = structuredClone(result); changed.observed.sellTrades = -1;
  assert.ok(compareRepeatedWorkloads(result, changed).some(error => error.includes('shape changed')));
});

test('quarter-end evaluator preserves real pending trade exposure instead of requiring every book settled', async () => {
  const workload = resolveWorkload('quarter-end-burst', 'small', { transactions: 100, portfolios: 2, instruments: 10, holdingsPerPortfolio: 3, seed: 419 });
  const result = await runWorkloadWorker({ workload, samples: 1 });
  assert.ok(Number(result.observed.pendingTrades) > 0);
  assert.equal(result.invariants.pendingTrades, true); assert.equal(result.invariants.taxLots, true);
  assert.equal(result.observed.lastEventDate, '2025-12-31');
});

test('NAV bound follows the active precision with a wider oracle and rejects a ledger-quantum error', () => {
  const Exact = Decimal.clone({ precision: D.precision + 96, rounding: Decimal.ROUND_HALF_EVEN });
  const accruedIncome = new D(1).div(3).toFixed();
  const row: ReportRow = { portfolioId: 'P', cash: '100', receivable: '0', payable: '0', marketValue: '0', accruedIncome, costBasis: '0', unrealizedPnl: '0', realizedPnl: '0', income: '0', fees: '0', nav: new D(100).add(accruedIncome).toFixed() };
  const state = { contributedCapital: '100', purchasedAccrued: '0' };
  const checked = verifyNavIdentity(row, state);
  const independentError = new Exact(state.contributedCapital).add(accruedIncome).sub(row.nav).abs();
  assert.ok(independentError.gt(0));
  assert.equal(checked.error, independentError.toFixed());
  const independentBound = new Exact(1).add(state.contributedCapital).add(accruedIncome).add(row.nav).mul(new Exact(10).pow(2 - D.precision));
  assert.equal(checked.tolerance, independentBound.toFixed());
  assert.ok(new Exact(checked.tolerance).lt('1e-18'));
  assert.throws(() => verifyNavIdentity({ ...row, nav: new Exact(row.nav).add('1e-18').toFixed() }, state), /NAV identity failed/);
  // The minimum ledger quantum must also fail at the largest accepted account magnitude.
  const largeState = { contributedCapital: '999999999999999999999999999999', purchasedAccrued: '0' };
  const large = { ...row, cash: largeState.contributedCapital, accruedIncome: '0', nav: largeState.contributedCapital };
  assert.equal(verifyNavIdentity(large, largeState).error, '0');
  assert.throws(() => verifyNavIdentity({ ...large, nav: new Exact(large.nav).add('1e-18').toFixed() }, largeState), /NAV identity failed/);
  assert.throws(() => verifyNavIdentity({ ...row, accruedIncome: 'NaN' }, state), /Nonfinite NAV/);
});
