import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { AccountingService, type AccountingReportInput, type AccountingReportKind } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { reportBundle } from '../src/reports/bundle.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, reconcileTaxLots } from '../src/reports/tax-lots.js';

const equity: Instrument = { id: 'E', assetClass: 'equity', name: 'Equity', currency: 'USD' };
const bond: Instrument = { id: 'B', assetClass: 'bond', name: 'Regular bond', currency: 'USD',
  issueDate: '2025-01-01', maturityDate: '2026-01-01', couponRate: '0.06', couponFrequency: 2, dayCount: '30/360' };
const kinds: AccountingReportKind[] = ['holdings', 'accounting', 'tax-lots', 'bundle'];
function event(id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields };
}
function query(asOf = '2025-01-31', more: Partial<AccountingReportInput> = {}): AccountingReportInput {
  return { asOf, knownAt: '2025-01-31T23:59:59Z', prices: { E: '20', B: '101' }, includeJournals: false, ...more };
}

/** Reconstruct every expected response from durable history in a new engine.
 * No service, retained engine or response-cache entry supplies expected state.
 * Independent literal cash, basis, income, realized P&L and NAV anchors below
 * additionally prevent shared financial arithmetic from defining the answer. */
function fresh(store: EventStore, kind: AccountingReportKind, input: AccountingReportInput): unknown {
  const pooled: Record<string, string[]> = Object.create(null);
  for (const policy of store.bookPolicies()) (pooled[policy.portfolioId] ??= []).push(policy.instrumentId);
  const engine = new AccountingEngine(store.instruments(), {
    retainJournals: true, retainDisposals: true, pooledAverageCostBooks: pooled,
  });
  engine.replay(store.events(), { asOf: input.asOf, knownAt: input.knownAt });
  const selected = input.portfolioIds ? new Set(input.portfolioIds) : undefined;
  const states = [...engine.states.values()].filter(state => !selected || selected.has(state.portfolioId));
  const args = [states, engine.instruments, engine.modules, input.prices, input.asOf] as const;
  if (kind === 'bundle') return { asOf: input.asOf, knownAt: input.knownAt ?? null, ...reportBundle(...args),
    ...(input.includeJournals ? { journals: states.flatMap(state => state.journals) } : {}) };
  if (kind === 'holdings') return { asOf: input.asOf, knownAt: input.knownAt ?? null, holdings: holdingsReport(...args) };
  const rows = accountingReport(...args);
  if (kind === 'tax-lots') {
    const lots = openTaxLotReport(...args);
    return { asOf: input.asOf, openLots: lots, disposals: disposalTaxLotReport(states), income: incomeTaxLotReport(states),
      basisAdjustments: basisAdjustmentReport(states), reconciliation: reconcileTaxLots(lots, rows) };
  }
  return { asOf: input.asOf, knownAt: input.knownAt ?? null, portfolios: rows, total: consolidate(rows),
    positions: states.map(state => ({ portfolioId: state.portfolioId, positions: [...state.positions.values()]
      .map(position => ({ ...position, lots: position.lots.filter(lot => Number(lot.quantity) > 0) })) })),
    ...(input.includeJournals ? { journals: states.flatMap(state => state.journals) } : {}) };
}
interface ReadTrace { count: () => number; observations: number[] }
function requestWithUnusedQuote(input: AccountingReportInput): AccountingReportInput {
  // Preserve economic inputs and replay cutoffs but force a response-cache miss.
  return { ...input, prices: { ...input.prices, ['__update_guard_' + randomUUID()]: '1' } };
}
function check(service: AccountingService, store: EventStore, kind: AccountingReportKind,
  input: AccountingReportInput, trace?: ReadTrace): any {
  const expected = fresh(store, kind, input), request = requestWithUnusedQuote(input);
  const before = trace?.count();
  const json = service.reportJson(kind, request), actual = JSON.parse(json);
  assert.deepEqual(actual, expected, `${kind} ${JSON.stringify(input)}`);
  assert.equal(service.reportJson(kind, request), json, 'Repeated response-cache hit changed the response');
  if (trace) trace.observations.push(trace.count() - before!);
  return actual;
}
function checkError(service: AccountingService, store: EventStore, input: AccountingReportInput, pattern: RegExp): void {
  let expected: Error | undefined;
  try { fresh(store, 'bundle', input); } catch (error) { assert.ok(error instanceof Error); expected = error; }
  assert.ok(expected, 'The independent fresh report must reject this financial state');
  assert.match(expected.message, pattern);
  assert.throws(() => service.reportJson('bundle', requestWithUnusedQuote(input)), { name: expected.name, message: expected.message });
}

test('update projection contract: a fixed report cutoff tracks new trades, settlements, income and ignored retries', t => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity]);
    const originalEvents = store.events.bind(store);
    let historyReads = 0;
    store.events = () => { historyReads++; return originalEvents(); };
    const trace: ReadTrace = { count: () => historyReads, observations: [] };
    const service = new AccountingService(store, { maxEntries: 2 });
    const input = query();
    const read = () => check(service, store, 'bundle', input, trace);
    const fund = event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' });
    service.appendEvents([fund]);
    assert.equal(read().accounting[0].cash, '1000');
    const buy = event('buy', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '2', price: '10', settlementDate: '2025-01-03' });
    service.appendEvents([buy]);
    let report = read();
    assert.equal(report.accounting[0].cash, '1000');
    assert.equal(report.accounting[0].payable, '20');
    assert.equal(report.accounting[0].nav, '1020');
    assert.equal(report.holdings[0].cleanCostBasis, '20');
    const settleBuy = event('settle-buy', 'SETTLE', '2025-01-03', { tradeId: 'buy' });
    service.appendEvents([settleBuy]);
    assert.equal(read().accounting[0].cash, '980');
    const income = event('income', 'DIVIDEND', '2025-01-04', { instrumentId: 'E', amount: '5' });
    service.appendEvents([income]);
    report = read();
    assert.equal(report.accounting[0].cash, '985');
    assert.equal(report.accounting[0].income, '5');
    const sale = event('sale', 'SELL', '2025-01-05', { instrumentId: 'E', quantity: '1', price: '30', settlementDate: '2025-01-06' });
    service.appendEvents([sale]);
    report = read();
    assert.equal(report.accounting[0].cash, '985');
    assert.equal(report.accounting[0].receivable, '30');
    assert.equal(report.accounting[0].realizedPnl, '20');
    assert.equal(report.holdings[0].quantity, '1');
    assert.equal(report.holdings[0].cleanCostBasis, '10');
    const settleSale = event('settle-sale', 'SETTLE', '2025-01-06', { tradeId: 'sale' });
    service.appendEvents([settleSale]);
    report = read();
    assert.equal(report.accounting[0].cash, '1015');
    assert.equal(report.accounting[0].receivable, '0');
    assert.equal(report.accounting[0].nav, '1035');
    const audit = store.verifyIntegrity();
    service.appendEvents([fund, buy, settleBuy, income, sale, settleSale, settleSale]);
    assert.deepEqual(store.verifyIntegrity(), audit);
    assert.deepEqual(read(), report);
    for (const kind of kinds) check(service, store, kind, { ...input, includeJournals: true });
    // Informational control: optimized implementations can avoid full source
    // reads here; the original full-replay implementation must still pass.
    t.diagnostic('Report-only full-history source reads by checkpoint: ' + JSON.stringify(trace.observations));
  } finally { store.close(); }
});

test('update projection contract: large batches, backdates and invisible rows preserve both fixed cutoffs', () => {
  const store = new EventStore(':memory:');
  try {
    const service = new AccountingService(store, { maxEntries: 2 }), input = query();
    const read = (next = input) => check(service, store, 'bundle', next);
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' })]);
    assert.equal(read().accounting[0].cash, '1000');
    const largeBatch = Array.from({ length: 600 }, (_, index) => event(`fund-${index}`, 'DEPOSIT', '2025-01-02', { amount: '1' }));
    service.appendEvents(largeBatch);
    assert.equal(read().accounting[0].cash, '1600');
    service.appendEvents([...largeBatch, event('new-fund', 'DEPOSIT', '2025-01-03', { amount: '2' })]);
    assert.equal(read().accounting[0].cash, '1602');
    service.appendEvents([event('future-economic', 'DEPOSIT', '2025-02-01', { amount: '50', recordedAt: '2025-01-03T12:00:00Z' })]);
    assert.equal(read().accounting[0].cash, '1602');
    assert.equal(read({ ...input, asOf: '2025-02-01' }).accounting[0].cash, '1652');
    assert.equal(read().accounting[0].cash, '1602');
    service.appendEvents([event('future-knowledge', 'DEPOSIT', '2025-01-04', { amount: '7', recordedAt: '2025-03-01T12:00:00Z' })]);
    assert.equal(read().accounting[0].cash, '1602');
    assert.equal(read({ ...input, knownAt: '2025-03-01T23:59:59Z' }).accounting[0].cash, '1609');
    assert.equal(read().accounting[0].cash, '1602');
    service.appendEvents([event('backdated', 'DEPOSIT', '2025-01-01', { amount: '3', recordedAt: '2025-01-05T12:00:00Z' })]);
    assert.equal(read().accounting[0].cash, '1605');
    const allVisible = read({ ...input, asOf: '2025-02-01', knownAt: '2025-03-01T23:59:59Z' });
    assert.equal(allVisible.accounting[0].cash, '1662');
    assert.equal(allVisible.accounting[0].nav, '1662');
    for (const kind of kinds) check(service, store, kind, { ...input, includeJournals: true });
    assert.equal(read({ ...input, portfolioIds: [] }).consolidation[0].nav, '0');
  } finally { store.close(); }
});

test('update projection contract: corrected holdings cannot be enlarged by retries before later valid disposals', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity]);
    const service = new AccountingService(store, { maxEntries: 2 });
    const input = query('2025-01-31', { knownAt: '2025-02-28T23:59:59Z' });
    const read = (next = input) => check(service, store, 'bundle', next);
    const buy = event('buy', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '4', price: '10', settlementDate: '2025-01-02' });
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }), buy,
      event('settle-buy', 'SETTLE', '2025-01-02', { tradeId: 'buy' })]);
    assert.equal(read().accounting[0].nav, '1040');
    const correction = { ...buy, id: 'corrected-buy', quantity: '3', price: '12', supersedes: buy.id, recordedAt: '2025-02-01T12:00:00Z' };
    service.appendEvents([correction]);
    let report = read();
    assert.equal(report.accounting[0].cash, '964');
    assert.equal(report.holdings[0].quantity, '3');
    assert.equal(report.holdings[0].cleanCostBasis, '36');
    assert.equal(report.accounting[0].nav, '1024');
    assert.equal(read({ ...input, knownAt: '2025-01-31T23:59:59Z' }).accounting[0].nav, '1040');
    assert.deepEqual(read(), report);
    const audit = store.verifyIntegrity();
    service.appendEvents([buy]);
    assert.deepEqual(store.verifyIntegrity(), audit);
    assert.deepEqual(read(), report);
    assert.throws(() => service.appendEvents([event('invalid-sale', 'SELL', '2025-01-04', {
      instrumentId: 'E', quantity: '4', price: '20', settlementDate: '2025-01-05' })]), /Insufficient holdings/);
    assert.deepEqual(store.verifyIntegrity(), audit);
    service.appendEvents([event('valid-sale', 'SELL', '2025-01-05', {
      instrumentId: 'E', quantity: '2', price: '20', settlementDate: '2025-01-06', disposalMethod: 'SPECIFIC',
      lotSelections: [{ lotId: 'buy', quantity: '2' }] }),
      event('settle-sale', 'SETTLE', '2025-01-06', { tradeId: 'valid-sale' })]);
    report = read();
    assert.equal(report.accounting[0].cash, '1004');
    assert.equal(report.accounting[0].realizedPnl, '16');
    assert.equal(report.holdings[0].quantity, '1');
    assert.equal(report.holdings[0].cleanCostBasis, '12');
    assert.equal(report.accounting[0].nav, '1024');
    assert.equal(report.disposalTaxLots[0].lotId, 'corrected-buy');
    service.appendEvents([event('backdated-income', 'DIVIDEND', '2025-01-04', {
      instrumentId: 'E', amount: '6', recordedAt: '2025-02-02T12:00:00Z' })]);
    report = read();
    assert.equal(report.accounting[0].cash, '1010');
    assert.equal(report.accounting[0].income, '6');
    assert.equal(report.accounting[0].nav, '1030');
    for (const kind of kinds) check(service, store, kind, { ...input, includeJournals: true });
  } finally { store.close(); }
});

test('update projection contract: coupon knowledge and maturity failures recover without losing later bond purchases', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([bond]);
    const service = new AccountingService(store, { maxEntries: 2 });
    const input = query('2025-07-31', { knownAt: '2025-08-31T23:59:59Z' });
    const read = (next = input) => check(service, store, 'bundle', next);
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }),
      event('buy', 'BUY', '2025-01-01', { instrumentId: 'B', quantity: '2', price: '98', settlementDate: '2025-01-01' }),
      event('settle-buy', 'SETTLE', '2025-01-01', { tradeId: 'buy' })]);
    checkError(service, store, input, /Missing coupon/);
    service.appendEvents([event('coupon', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: '6', recordedAt: '2025-08-15T12:00:00Z' })]);
    let report = read();
    assert.equal(report.accounting[0].cash, '810');
    assert.equal(report.accounting[0].income, '6');
    assert.equal(report.accounting[0].accruedIncome, '1');
    assert.equal(report.accounting[0].nav, '1013');
    checkError(service, store, { ...input, knownAt: '2025-08-01T23:59:59Z' }, /Missing coupon/);
    assert.deepEqual(read(), report);
    const earlier = read({ ...input, asOf: '2025-04-01' });
    assert.equal(earlier.accounting[0].cash, '804');
    assert.equal(earlier.accounting[0].accruedIncome, '3');
    assert.equal(earlier.accounting[0].nav, '1009');
    assert.deepEqual(read(), report);
    service.appendEvents([event('late-buy', 'BUY', '2025-07-31', {
      instrumentId: 'B', quantity: '1', price: '99', settlementDate: '2025-07-31', recordedAt: '2025-08-20T12:00:00Z' }),
      event('settle-late-buy', 'SETTLE', '2025-07-31', { tradeId: 'late-buy', recordedAt: '2025-08-20T12:00:00Z' })]);
    report = read();
    assert.equal(report.accounting[0].cash, '710.5');
    assert.equal(report.holdings[0].quantity, '3');
    assert.equal(report.holdings[0].cleanCostBasis, '295');
    assert.equal(report.accounting[0].accruedIncome, '1.5');
    assert.equal(report.accounting[0].nav, '1015');
    assert.equal(read({ ...input, knownAt: '2025-08-16T23:59:59Z' }).accounting[0].nav, '1013');
    assert.deepEqual(read(), report);
    service.appendEvents([event('future-fund', 'DEPOSIT', '2025-08-01', { amount: '1', recordedAt: '2025-08-21T12:00:00Z' })]);
    assert.deepEqual(read(), report);
    checkError(service, store, { ...input, asOf: '2026-01-01' }, /Matured bond/);
    assert.deepEqual(read(), report);
    const later = read({ ...input, asOf: '2025-09-01' });
    assert.equal(later.accounting[0].cash, '711.5');
    assert.equal(later.accounting[0].accruedIncome, '3');
    assert.equal(later.accounting[0].nav, '1017.5');
    for (const kind of kinds) check(service, store, kind, { ...input, includeJournals: true });
  } finally { store.close(); }
});
