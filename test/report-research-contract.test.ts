import assert from 'node:assert/strict';
import test from 'node:test';
import { D } from '../src/core/money.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { Instrument, InstrumentModule, PortfolioState, Position } from '../src/core/types.js';
import { bondModule, equityModule } from '../src/instruments/index.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { basisAdjustmentReport, disposalTaxLotReport, incomeTaxLotReport, openTaxLotReport, reconcileTaxLots } from '../src/reports/tax-lots.js';
import { generateScenario } from '../src/validation/scenario-oracle.js';
import { currentScenarioAdapter } from '../src/validation/scenario-adapter.js';
import { compareScenarioOutcomes } from '../src/validation/scenario-compare.js';
import type { ScenarioMethod } from '../src/validation/scenario-contract.js';

const bond = (): Instrument => ({ id: 'B', name: 'Repeated-quantity bond', assetClass: 'bond', currency: 'USD',
  faceValue: '250', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' });
const equity = (): Instrument => ({ id: 'E', name: 'Equity', assetClass: 'equity', currency: 'USD' });
function state(portfolioId: string, positions: Position[]): PortfolioState {
  return { portfolioId, cash: '10000', receivable: '0', payable: '0', contributedCapital: '10000',
    fees: '0', income: '0', realizedPnl: '0', positions: new Map(positions.map(p => [p.instrumentId, p])), journals: [], pendingTrades: new Map() };
}
function position(instrumentId: string, quantities: string[], costs: string[]): Position {
  return { instrumentId, quantity: quantities.reduce((s, q) => s.add(q), new D(0)).toFixed(), realizedPnl: '0', income: '0',
    lots: quantities.map((quantity, i) => ({ id: instrumentId + '-' + i, quantity, cost: costs[i], acquiredDate: '2024-07-02',
      accruedCost: '0', income: String(i), originalQuantity: quantity, originalCost: costs[i] })) };
}
function book() {
  const instruments = new Map([['B', bond()], ['E', equity()]]);
  const modules: Map<string, InstrumentModule> = new Map([['bond', bondModule], ['equity', equityModule]]);
  const states = [state('P', [position('B', ['3.75', '7', '3.75', '7', '1'], ['900', '1710', '905', '1720', '245']),
    position('E', ['1', '2', '1'], ['10', '22', '13'])])];
  return { states, instruments, modules, prices: { B: '100', E: '15' }, asOf: '2024-07-03' };
}
type Book = ReturnType<typeof book>;
function bundle(b: Book, iterable: () => Iterable<PortfolioState> = () => b.states) {
  const accounting = accountingReport(iterable(), b.instruments, b.modules, b.prices, b.asOf);
  const holdings = holdingsReport(iterable(), b.instruments, b.modules, b.prices, b.asOf);
  const lots = openTaxLotReport(iterable(), b.instruments, b.modules, b.prices, b.asOf);
  return { accounting, consolidated: consolidate(accounting), holdings, lots,
    reconciliation: reconcileTaxLots(lots, accounting), disposals: disposalTaxLotReport(iterable()),
    income: incomeTaxLotReport(iterable()), basis: basisAdjustmentReport(iterable()) };
}

test('report search contract: nonadjacent equal quantities retain exact individual interest and final residual', () => {
  const b = book(), result = bundle(b), rows = result.lots.filter(r => r.instrumentId === 'B');
  // Per unit: 250 * .06 * 2 / 360 = 1/12. Position: 22.5 / 12 = 1.875.
  // Four nonfinal allocations floor to18dp; the final lot receives the exact remainder.
  assert.deepEqual(rows.map(r => r.accruedMarketValue), ['0.3125', '0.583333333333333333', '0.3125', '0.583333333333333333', '0.083333333333333334']);
  assert.deepEqual(rows.map(r => r.cleanMarketValue), ['937.5', '1750', '937.5', '1750', '250']);
  assert.deepEqual(rows.map(r => r.unrealizedCleanPnl), ['37.5', '40', '32.5', '30', '5']);
  assert.deepEqual(rows.map(r => r.recognizedIncome), ['0', '1', '2', '3', '4']);
  assert.equal(result.holdings[0].accruedInterest, '1.875');
  assert.equal(result.holdings[0].cleanCostBasis, '5480');
  assert.ok(result.reconciliation.every(r => r.reconciled));
});

test('report search contract: repeated calls re-read date, instrument terms, quotes, and module replacement', () => {
  const b = book(); bundle(b);
  b.prices.B = '96'; b.instruments.get('B')!.couponRate = '0.12'; b.asOf = '2024-07-04';
  let result = bundle(b);
  assert.equal(result.holdings[0].cleanMarketValue, '5400');
  assert.equal(result.holdings[0].accruedInterest, '5.625');
  assert.equal(result.lots[0].accruedMarketValue, '0.9375');
  b.instruments.get('B')!.faceValue = '100';
  result = bundle(b);
  assert.equal(result.holdings[0].cleanMarketValue, '2160');
  assert.equal(result.holdings[0].accruedInterest, '2.25');
  b.modules.set('bond', { ...bondModule, accruedInterest(_instrument, quantity) { return new D(quantity).mul('0.5').toFixed(); } });
  result = bundle(b);
  assert.equal(result.holdings[0].accruedInterest, '11.25');
  assert.equal(result.lots[0].accruedMarketValue, '1.875');
  assert.ok(result.reconciliation.every(r => r.reconciled));
});

test('report search contract: equal instrument quantities do not alias portfolio basis, lot shape, or NAV', () => {
  const b = book();
  const alternate = position('B', ['10', '12.5'], ['2400', '3000']);
  b.states.push(state('Q', [alternate])); b.states[1].cash = '250';
  const first = bundle(b), p = first.holdings.find(r => r.portfolioId === 'P' && r.instrumentId === 'B')!, q = first.holdings.find(r => r.portfolioId === 'Q')!;
  assert.equal(p.quantity, q.quantity); assert.equal(p.cleanMarketValue, q.cleanMarketValue);
  assert.equal(p.cleanCostBasis, '5480'); assert.equal(q.cleanCostBasis, '5400');
  assert.equal(p.openLots, 5); assert.equal(q.openLots, 2); assert.notEqual(p.portfolioNav, q.portfolioNav);
  const untouched = structuredClone(first);
  first.lots[0].remainingCleanCostBasis = '-1'; first.holdings[0].quantity = '999'; first.accounting[0].nav = '-100';
  assert.deepEqual(bundle(b), untouched, 'a consumer cannot poison later report calls');
  b.states[1].positions.get('B')!.lots[0].cost = '2300'; b.states[1].cash = '300';
  const changed = bundle(b);
  assert.equal(changed.holdings.find(r => r.portfolioId === 'Q')!.cleanCostBasis, '5300');
  assert.equal(changed.accounting.find(r => r.portfolioId === 'Q')!.nav, '5926.875');
  assert.deepEqual(changed.lots.filter(r => r.portfolioId === 'P'), untouched.lots.filter(r => r.portfolioId === 'P'));
});

test('report search contract: one-shot state iterators preserve every row and order', () => {
  const b = book(); b.states.push(state('Q', [position('E', ['4'], ['33'])]));
  const expected = bundle(b);
  let visits = 0;
  function* once() { for (const s of b.states) { visits++; yield s; } }
  assert.deepEqual(bundle(b, once), expected);
  assert.equal(visits, b.states.length * 6, 'each report consumes its own iterable exactly once');
});

test('report search contract: cached valuations never bypass current invalid-input or lifecycle gates', () => {
  const readers = [accountingReport, holdingsReport, openTaxLotReport];
  for (const read of readers) {
    const b = book(); read(b.states, b.instruments, b.modules, b.prices, b.asOf);
    b.prices.B = '-1'; assert.throws(() => read(b.states, b.instruments, b.modules, b.prices, b.asOf), /price/);
    b.prices.B = '100'; b.modules.delete('bond'); assert.throws(() => read(b.states, b.instruments, b.modules, b.prices, b.asOf), /module/);
    b.modules.set('bond', bondModule); b.states[0].positions.get('B')!.lots[0].acquiredDate = '2024-01-02';
    assert.throws(() => read(b.states, b.instruments, b.modules, b.prices, b.asOf), /Missing coupon/);
    b.states[0].positions.get('B')!.paidCouponDates = ['2024-07-01'];
    read(b.states, b.instruments, b.modules, b.prices, b.asOf);
    assert.throws(() => read(b.states, b.instruments, b.modules, b.prices, '2030-01-01'), /redemption/);
  }
});

test('report search contract: ordered wide basis rounding survives fast-path fallback and a reordered book', () => {
  const b = book(); b.states = [state('P', [position('E', ['1', '1', '1'], ['1e161', '1', '-1e161'])])];
  assert.equal(accountingReport(b.states, b.instruments, b.modules, b.prices, b.asOf)[0].costBasis, '0');
  assert.equal(holdingsReport(b.states, b.instruments, b.modules, b.prices, b.asOf)[0].cleanCostBasis, '0');
  b.states[0].positions.get('E')!.lots.reverse();
  const lots = b.states[0].positions.get('E')!.lots;
  [lots[1], lots[2]] = [lots[2], lots[1]];
  assert.deepEqual(lots.map(l => l.cost), ['-1e161', '1e161', '1']);
  assert.equal(accountingReport(b.states, b.instruments, b.modules, b.prices, b.asOf)[0].costBasis, '1');
  assert.equal(holdingsReport(b.states, b.instruments, b.modules, b.prices, b.asOf)[0].cleanCostBasis, '1');
});

test('report search contract: mixed-policy reports remain detached across lifecycle calls and independent outcomes', async () => {
  const methods: ScenarioMethod[] = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'];
  for (const method of methods) {
    const corpus = generateScenario(301126, 'mixed', method);
    const expectedInput = structuredClone(corpus.input);
    const outcome = await currentScenarioAdapter.evaluate(corpus.input);
    assert.ok(compareScenarioOutcomes(corpus.expected, outcome).passed, method);
    assert.deepEqual(corpus.input, expectedInput);
    const checkpoint = corpus.input.checkpoints.find(c => c.id === 'resale')!;
    const portfolios = [...new Set(corpus.input.events.map(e => e.portfolioId))];
    const engine = new AccountingEngine(corpus.input.instruments, method === 'POOLED_AVERAGE'
      ? { pooledAverageCostBooks: Object.fromEntries(portfolios.map(p => [p, corpus.input.instruments.map(i => i.id)])) }
      : { defaultDisposalMethod: method });
    engine.replay(corpus.input.events.slice(0, checkpoint.eventCount), { asOf: checkpoint.asOf });
    const history = () => ({ disposal: disposalTaxLotReport(engine.states.values()), income: incomeTaxLotReport(engine.states.values()), basis: basisAdjustmentReport(engine.states.values()) });
    const first = history(), saved = structuredClone(first);
    for (const rows of Object.values(first)) for (const row of rows) {
      assert.ok(Object.isFrozen(row));
      assert.throws(() => { (row as unknown as Record<string, unknown>).instrumentId = 'CORRUPTED'; }, TypeError);
    }
    first.disposal.reverse(); first.income.length = 0; first.basis.reverse();
    assert.deepEqual(history(), saved, method + ': history arrays and rows must be detached');
    if (method === 'POOLED_AVERAGE') assert.ok(saved.basis.length > 0);
  }
});
