import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountingService, type AccountingReportInput, type AccountingReportKind } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { D } from '../src/core/money.js';
import { equityModule } from '../src/instruments/equity.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { reportBundle } from '../src/reports/bundle.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, reconcileTaxLots } from '../src/reports/tax-lots.js';

const kinds: AccountingReportKind[] = ['holdings', 'accounting', 'tax-lots', 'bundle'];
const equity: Instrument = { id: 'E', assetClass: 'equity', name: 'Equity', currency: 'USD' };
const bond: Instrument = { id: 'B', assetClass: 'bond', name: 'Regular bond', currency: 'USD',
  issueDate: '2025-01-01', maturityDate: '2027-01-01', couponRate: '0.06', couponFrequency: 2, dayCount: '30/360' };
function event(id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields };
}
const query = (asOf: string, more: Partial<AccountingReportInput> = {}): AccountingReportInput =>
  ({ asOf, prices: { E: '40', B: '101' }, includeJournals: false, ...more });

/** A fresh full-history engine is the differential oracle, never another
 * service instance or a service with only its response cache disabled. The
 * policy test below independently anchors basis, realized income and NAV. */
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
let readSequence = 0;
function check(service: AccountingService, store: EventStore, kind: AccountingReportKind, input: AccountingReportInput): any {
  // A changing unused quote forces a response-cache miss without changing any
  // report amount or replay cutoff. Retained engine projections remain eligible.
  // Each successful response is then read twice to cover the response-cache hit.
  const request = { ...input, prices: { ...input.prices, __guard_unused_quote__: String(++readSequence) } };
  let expected: unknown;
  try { expected = fresh(store, kind, input); }
  catch (error) {
    assert.ok(error instanceof Error);
    assert.throws(() => service.reportJson(kind, request), { name: error.name, message: error.message });
    return undefined;
  }
  const json = service.reportJson(kind, request);
  const result = JSON.parse(json);
  assert.deepEqual(result, expected, `${kind} ${JSON.stringify(input)}`);
  assert.equal(service.reportJson(kind, request), json, 'The response-cache hit must preserve the complete response');
  return result;
}
function mixedHistory(): AccountingEvent[] {
  return [
    event('q-fund', 'DEPOSIT', '2025-01-01', { portfolioId: 'Q', amount: '200' }),
    event('p-fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }),
    event('equity-a', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '4', price: '10', settlementDate: '2025-01-03' }),
    event('bond-a', 'BUY', '2025-01-02', { instrumentId: 'B', quantity: '2', price: '98', settlementDate: '2025-01-03' }),
    event('settle-e-a', 'SETTLE', '2025-01-03', { tradeId: 'equity-a' }),
    event('settle-b-a', 'SETTLE', '2025-01-03', { tradeId: 'bond-a' }),
    event('equity-b', 'BUY', '2025-01-04', { instrumentId: 'E', quantity: '2', price: '30', settlementDate: '2025-01-05' }),
    event('settle-e-b', 'SETTLE', '2025-01-05', { tradeId: 'equity-b' }),
    event('equity-sale', 'SELL', '2025-01-06', { instrumentId: 'E', quantity: '1', price: '50', disposalMethod: 'HIFO', settlementDate: '2025-01-07' }),
    event('settle-sale', 'SETTLE', '2025-01-07', { tradeId: 'equity-sale' }),
    event('equity-income', 'DIVIDEND', '2025-01-08', { instrumentId: 'E', amount: '5' }),
    event('bond-coupon', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: '6' }),
    event('bond-sale', 'SELL', '2025-07-02', { instrumentId: 'B', quantity: '1', price: '101', settlementDate: '2025-07-03' }),
  ];
}

test('projection contract: query order, retention modes and mutable query inputs cannot reuse the wrong state', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity, bond]); store.appendEvents(mixedHistory());
    const service = new AccountingService(store, { maxEntries: 2 });
    const requests = [query('2025-01-02'), query('2025-07-02', { includeJournals: true }),
      query('2025-01-07', { portfolioIds: ['P'] }), query('2025-01-03', { portfolioIds: ['Q'], includeJournals: true }),
      query('2025-07-02', { portfolioIds: [] }), query('2025-07-02', { portfolioIds: ['P'], includeJournals: false }),
      query('2025-01-07', { knownAt: '2025-01-04T23:59:59Z' }), query('2025-01-01', { prices: {} }),
      query('2025-07-02', { knownAt: '2025-01-04T23:59:59Z' }), query('2025-07-02', { includeJournals: true })];
    for (const input of requests) for (const kind of kinds) check(service, store, kind, input);
    const mutable = query('2025-07-02', { portfolioIds: ['P'] });
    const first = check(service, store, 'bundle', mutable);
    first.openTaxLots[0].remainingQuantity = '999'; first.journals = ['caller edit'];
    mutable.prices.E = '43'; mutable.portfolioIds!.splice(0);
    assert.equal(check(service, store, 'bundle', mutable).consolidation[0].nav, '0');
    mutable.portfolioIds!.push('Q', 'P', 'Q'); mutable.includeJournals = true;
    const all = check(service, store, 'bundle', mutable);
    assert.deepEqual(all.accounting.map((row: { portfolioId: string }) => row.portfolioId), ['Q', 'P']);
    assert.ok(all.journals.length > 0); assert.ok(all.disposalTaxLots.length > 0); assert.ok(all.incomeTaxLots.length > 0);
    delete mutable.prices.B; check(service, store, 'bundle', mutable);
    mutable.prices.B = '102'; check(service, store, 'bundle', mutable);
  } finally { store.close(); }
});

test('projection contract: all six lot policies preserve literal basis, realized P&L, income and NAV across appends', () => {
  const costs = { FIFO: 50, LIFO: 70, HIFO: 80, LOFO: 40, SPECIFIC: 40, POOLED_AVERAGE: 60 } as const;
  for (const [method, disposedCost] of Object.entries(costs) as [keyof typeof costs, number][]) {
    const store = new EventStore(':memory:');
    try {
      store.appendInstruments([equity]);
      if (method === 'POOLED_AVERAGE') store.appendBookPolicies([{ portfolioId: 'P', instrumentId: 'E', method }]);
      const service = new AccountingService(store, { maxEntries: 2 });
      service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' })]);
      check(service, store, 'holdings', query('2025-01-01'));
      service.appendEvents(['10', '30', '20'].map((price, index) => event(`buy-${index}`, 'BUY', '2025-01-02', {
        instrumentId: 'E', quantity: '2', price, settlementDate: '2025-01-03' })));
      check(service, store, 'accounting', query('2025-01-02'));
      service.appendEvents([0, 1, 2].map(index => event(`settle-${index}`, 'SETTLE', '2025-01-03', { tradeId: `buy-${index}` })));
      check(service, store, 'holdings', query('2025-01-03'));
      service.appendEvents([event('sale', 'SELL', '2025-01-04', { instrumentId: 'E', quantity: '3', price: '40', settlementDate: '2025-01-05',
        ...(method === 'POOLED_AVERAGE' ? {} : { disposalMethod: method }),
        ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'buy-2', quantity: '1' }, { lotId: 'buy-0', quantity: '2' }] } : {}) })]);
      check(service, store, 'bundle', query('2025-01-04'));
      service.appendEvents([event('settle-sale', 'SETTLE', '2025-01-05', { tradeId: 'sale' }),
        event('income', 'DIVIDEND', '2025-01-06', { instrumentId: 'E', amount: '6' })]);
      const final = check(service, store, 'bundle', query('2025-01-06', { includeJournals: true }));
      assert.equal(final.holdings[0].quantity, '3', method);
      assert.equal(final.holdings[0].cleanCostBasis, String(120 - disposedCost), method);
      assert.equal(final.accounting[0].realizedPnl, String(120 - disposedCost), method);
      assert.equal(final.accounting[0].unrealizedPnl, String(disposedCost), method);
      assert.equal(final.accounting[0].income, '6', method);
      assert.equal(final.accounting[0].cash, '1006', method);
      assert.equal(final.accounting[0].nav, '1126', method);
      assert.equal(final.disposalTaxLots.reduce((sum: number, row: { cost: string }) => sum + Number(row.cost), 0), disposedCost, method);
      assert.equal(final.incomeTaxLots.reduce((sum: number, row: { grossAmount: string }) => sum + Number(row.grossAmount), 0), 6, method);
      assert.equal(final.basisAdjustments.length > 0, method === 'POOLED_AVERAGE', method);
      assert.ok(final.lotReconciliation.every((row: { reconciled: boolean }) => row.reconciled));
      assert.ok(final.journals.length > 0);
      for (const kind of kinds) check(service, store, kind, query('2025-01-02', { includeJournals: true }));
    } finally { store.close(); }
  }
});

test('projection contract: bond coupon and six lot policies retain literal clean basis, income and dirty NAV', () => {
  const costs = { FIFO: 298, LIFO: 302, HIFO: 304, LOFO: 296, SPECIFIC: 296, POOLED_AVERAGE: 300 } as const;
  for (const [method, disposedCost] of Object.entries(costs) as [keyof typeof costs, number][]) {
    const store = new EventStore(':memory:');
    try {
      store.appendInstruments([bond]);
      if (method === 'POOLED_AVERAGE') store.appendBookPolicies([{ portfolioId: 'P', instrumentId: 'B', method }]);
      const service = new AccountingService(store, { maxEntries: 2 });
      service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }),
        ...['98', '102', '100'].map((price, index) => event(`buy-${index}`, 'BUY', '2025-01-01', {
          instrumentId: 'B', quantity: '2', price, settlementDate: '2025-01-01' })),
        ...[0, 1, 2].map(index => event(`settle-${index}`, 'SETTLE', '2025-01-01', { tradeId: `buy-${index}` }))]);
      const accrued = check(service, store, 'bundle', query('2025-04-01'));
      assert.equal(accrued.accounting[0].accruedIncome, '9', method);
      assert.equal(accrued.accounting[0].nav, '1015', method);
      service.appendEvents([event('coupon', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: '18' }),
        event('sale', 'SELL', '2025-07-02', { instrumentId: 'B', quantity: '3', price: '101', settlementDate: '2025-07-02',
          ...(method === 'POOLED_AVERAGE' ? {} : { disposalMethod: method }),
          ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'buy-2', quantity: '1' }, { lotId: 'buy-0', quantity: '2' }] } : {}) }),
        event('settle-sale', 'SETTLE', '2025-07-02', { tradeId: 'sale' })]);
      const result = check(service, store, 'bundle', query('2025-07-02', { includeJournals: true }));
      assert.equal(result.holdings[0].quantity, '3', method);
      assert.equal(result.holdings[0].cleanCostBasis, String(600 - disposedCost), method);
      assert.equal(result.accounting[0].cash, '721.05', method);
      assert.equal(result.accounting[0].income, '18.05', method);
      assert.equal(result.accounting[0].accruedIncome, '0.05', method);
      assert.equal(result.accounting[0].realizedPnl, String(303 - disposedCost), method);
      assert.equal(result.accounting[0].unrealizedPnl, String(disposedCost - 297), method);
      assert.equal(result.accounting[0].nav, '1024.1', method);
      assert.equal(result.disposalTaxLots.reduce((sum: number, row: { cost: string }) => sum + Number(row.cost), 0), disposedCost, method);
      assert.equal(result.incomeTaxLots.reduce((sum: number, row: { grossAmount: string }) => sum + Number(row.grossAmount), 0), 18, method);
      assert.ok(result.lotReconciliation.every((row: { reconciled: boolean }) => row.reconciled));
      for (const kind of kinds) check(service, store, kind, query('2025-04-01', { includeJournals: true }));
    } finally { store.close(); }
  }
});

test('projection contract: correction chains, superseded retries and later appends agree with durable full history', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity]); const service = new AccountingService(store, { maxEntries: 2 });
    const buy = event('buy', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '10', price: '20', settlementDate: '2025-01-03' });
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }), buy,
      event('settle-buy', 'SETTLE', '2025-01-03', { tradeId: 'buy' }),
      event('sale', 'SELL', '2025-01-04', { instrumentId: 'E', quantity: '5', price: '30', settlementDate: '2025-01-05',
        disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'buy', quantity: '5' }] }),
      event('settle-sale', 'SETTLE', '2025-01-05', { tradeId: 'sale' })]);
    check(service, store, 'bundle', query('2025-01-10', { includeJournals: true }));
    const corrected = { ...buy, id: 'buy-corrected', supersedes: 'buy', price: '22', recordedAt: '2025-01-08T12:00:00Z' };
    service.appendEvents([corrected]);
    const revised = check(service, store, 'bundle', query('2025-01-10', { includeJournals: true }));
    assert.equal(revised.disposalTaxLots[0].lotId, 'buy-corrected'); assert.equal(revised.disposalTaxLots[0].realizedPnl, '40');
    const integrity = store.verifyIntegrity();
    service.appendEvents([buy]); service.appendEvents([corrected]);
    assert.deepEqual(store.verifyIntegrity(), integrity);
    for (const kind of kinds) check(service, store, kind, query('2025-01-10', { includeJournals: true }));
    service.appendEvents([{ ...corrected, id: 'buy-revised-again', supersedes: 'buy-corrected', price: '23', recordedAt: '2025-01-09T12:00:00Z' }]);
    const known = check(service, store, 'bundle', query('2025-01-10', { knownAt: '2025-01-07T23:59:59Z', includeJournals: true }));
    assert.equal(known.disposalTaxLots[0].realizedPnl, '50');
    const latest = check(service, store, 'bundle', query('2025-01-10'));
    assert.equal(latest.disposalTaxLots[0].realizedPnl, '35');
    service.appendEvents([event('backdated-fund', 'DEPOSIT', '2025-01-01', { amount: '7', recordedAt: '2025-01-10T12:00:00Z' })]);
    check(service, store, 'accounting', query('2025-01-10'));
    service.appendEvents([event('same-day-income', 'DIVIDEND', '2025-01-05', { instrumentId: 'E', amount: '5', recordedAt: '2025-01-10T12:00:00Z' })]);
    check(service, store, 'bundle', query('2025-01-10', { includeJournals: true }));
    service.appendEvents([event('new-fund', 'DEPOSIT', '2025-01-11', { amount: '3' })]);
    assert.equal(check(service, store, 'bundle', query('2025-01-11')).accounting[0].cash, '935');
  } finally { store.close(); }
});

test('projection contract: a superseded retry cannot create phantom cash for a later withdrawal', () => {
  const store = new EventStore(':memory:');
  try {
    const service = new AccountingService(store, { maxEntries: 2 });
    const original = event('fund', 'DEPOSIT', '2025-01-01', { amount: '100' });
    const corrected = { ...original, id: 'corrected-fund', supersedes: original.id, amount: '80', recordedAt: '2025-01-02T12:00:00Z' };
    service.appendEvents([original]);
    service.appendEvents([corrected]);
    assert.equal(check(service, store, 'bundle', query('2025-01-02')).accounting[0].cash, '80');
    const beforeRetry = store.verifyIntegrity();
    service.appendEvents([original]);
    assert.deepEqual(store.verifyIntegrity(), beforeRetry, 'A retry must not append a durable event');
    assert.equal(check(service, store, 'bundle', query('2025-01-02')).accounting[0].cash, '80');

    // The corrected deposit contributes exactly 80. Replaying an already stored,
    // superseded deposit into a validation cache must not manufacture another 100.
    assert.throws(() => service.appendEvents([event('spend-phantom', 'WITHDRAWAL', '2025-01-03', { amount: '100' })]), /Insufficient/);
    assert.deepEqual(store.verifyIntegrity(), beforeRetry, 'Rejected withdrawal must leave durable history unchanged');
    service.appendEvents([event('valid-spend', 'WITHDRAWAL', '2025-01-03', { amount: '30' })]);
    const result = check(service, store, 'bundle', query('2025-01-03', { includeJournals: true }));
    assert.equal(result.accounting[0].cash, '50');
    assert.equal(result.accounting[0].nav, '50');
    assert.equal(result.accounting[0].realizedPnl, '0');
    for (const kind of kinds) check(service, store, kind, query('2025-01-03', { includeJournals: true }));
  } finally { store.close(); }
});

test('projection contract: failed validation or SQL commit cannot poison later reports or write validation', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity]); const service = new AccountingService(store, { maxEntries: 2 });
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '100' })]);
    check(service, store, 'bundle', query('2025-01-10', { includeJournals: true }));
    const before = store.verifyIntegrity();
    assert.throws(() => service.appendEvents([event('first', 'DEPOSIT', '2025-01-02', { amount: '1000' }),
      event('bad', 'WITHDRAWAL', '2025-01-02', { amount: '10000' })]), /Insufficient/);
    assert.deepEqual(store.verifyIntegrity(), before);
    check(service, store, 'accounting', query('2025-01-10'));
    store.db.exec("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON events WHEN NEW.id='fail-insert' BEGIN SELECT RAISE(ABORT,'forced persistence failure'); END;");
    assert.throws(() => service.appendEvents([event('large-fund', 'DEPOSIT', '2025-01-02', { amount: '10000' }),
      event('fail-insert', 'DEPOSIT', '2025-01-02', { amount: '1' })]), /forced persistence failure/);
    assert.deepEqual(store.verifyIntegrity(), before);
    assert.throws(() => service.appendEvents([event('spend-phantom', 'WITHDRAWAL', '2025-01-03', { amount: '500' })]), /Insufficient/);
    assert.throws(() => service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '101' })]), /Conflicting|collision/);
    service.appendEvents([event('valid-spend', 'WITHDRAWAL', '2025-01-03', { amount: '20' })]);
    assert.equal(check(service, store, 'bundle', query('2025-01-10', { includeJournals: true })).accounting[0].cash, '80');
  } finally { store.close(); }
});

test('projection contract: external definitions, policies, events and reopened stores invalidate every retained view', () => {
  const dir = mkdtempSync(join(tmpdir(), 'api-projection-')), path = join(dir, 'book.sqlite');
  const first = new EventStore(path), second = new EventStore(path);
  try {
    first.appendInstruments([equity]); const service = new AccountingService(first, { maxEntries: 2 });
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' })]);
    check(service, first, 'bundle', query('2025-01-05'));
    second.appendInstruments([{ ...equity, id: 'OTHER' }]);
    second.appendBookPolicies([{ portfolioId: 'Q', instrumentId: 'OTHER', method: 'POOLED_AVERAGE' }]);
    second.appendEvents([event('q-fund', 'DEPOSIT', '2025-01-02', { portfolioId: 'Q', amount: '200' }),
      event('q-buy-a', 'BUY', '2025-01-02', { portfolioId: 'Q', instrumentId: 'OTHER', quantity: '2', price: '10', settlementDate: '2025-01-03' }),
      event('q-buy-b', 'BUY', '2025-01-04', { portfolioId: 'Q', instrumentId: 'OTHER', quantity: '2', price: '20', settlementDate: '2025-01-05' })]);
    const input = query('2025-01-05', { prices: { OTHER: '30' }, portfolioIds: ['Q'], includeJournals: true });
    const other = check(service, first, 'bundle', input);
    assert.equal(other.holdings[0].cleanCostBasis, '60'); assert.ok(other.basisAdjustments.length > 0);
    service.appendEvents([event('local-fund', 'DEPOSIT', '2025-01-06', { amount: '10' })]);
    second.appendEvents([event('external-fund', 'DEPOSIT', '2025-01-03', { amount: '5', recordedAt: '2025-01-07T12:00:00Z' })]);
    const all = query('2025-01-07', { prices: { OTHER: '31' }, includeJournals: true });
    assert.equal(check(service, first, 'bundle', all).accounting.find((row: { portfolioId: string }) => row.portfolioId === 'P').cash, '1015');
    const reopened = new EventStore(path);
    try { const restarted = new AccountingService(reopened); for (const kind of kinds) check(restarted, reopened, kind, all); }
    finally { reopened.close(); }
  } finally { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('projection contract: errors in unselected books and coupon lifecycle gates are not skipped by selection or reuse', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity, bond]); const service = new AccountingService(store, { maxEntries: 2 });
    service.appendEvents([event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }),
      event('q-fund', 'DEPOSIT', '2025-01-01', { portfolioId: 'Q', amount: '100' }),
      event('bond', 'BUY', '2025-01-02', { instrumentId: 'B', quantity: '2', price: '100', settlementDate: '2025-01-03' })]);
    check(service, store, 'bundle', query('2025-06-30'));
    check(service, store, 'bundle', query('2025-07-02'));
    service.appendEvents([event('coupon', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: '6' })]);
    assert.equal(check(service, store, 'bundle', query('2025-07-02')).incomeTaxLots[0].grossAmount, '6');
    check(service, store, 'bundle', query('2027-01-01'));
    check(service, store, 'bundle', query('2025-06-30'));
    // An unchecked external writer is legal at the store boundary. Reports
    // historically validate all books before applying a portfolio selection.
    store.appendEvents([event('invalid-unselected-sale', 'SELL', '2025-07-02', {
      instrumentId: 'E', quantity: '1', price: '10', settlementDate: '2025-07-03' })]);
    for (const portfolioIds of [['Q'], []]) for (const kind of kinds) {
      assert.throws(() => service.reportJson(kind, query('2025-07-02', { portfolioIds })), /Insufficient/);
      check(service, store, kind, query('2025-07-02', { portfolioIds }));
    }
    check(service, store, 'bundle', query('2025-07-01', { portfolioIds: ['Q'] }));
  } finally { store.close(); }
});

test('projection contract: a changed public module method invalidates state on a response-cache miss', () => {
  const store = new EventStore(':memory:'), original = equityModule.tradePrincipal;
  try {
    store.appendInstruments([equity]); store.appendEvents([
      event('fund', 'DEPOSIT', '2025-01-01', { amount: '1000' }),
      event('buy', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '2', price: '10', settlementDate: '2025-01-03' })]);
    const service = new AccountingService(store, { maxEntries: 2 });
    assert.equal(check(service, store, 'bundle', query('2025-01-02')).holdings[0].cleanCostBasis, '20');
    equityModule.tradePrincipal = (...args) => new D(original(...args)).add('1').toFixed();
    assert.equal(check(service, store, 'bundle', query('2025-01-02')).holdings[0].cleanCostBasis, '21');
    equityModule.tradePrincipal = original;
    assert.equal(check(service, store, 'bundle', query('2025-01-02')).holdings[0].cleanCostBasis, '20');
  } finally { equityModule.tradePrincipal = original; store.close(); }
});

test('projection contract: a changed Decimal precision invalidates previously rounded replay state', () => {
  const store = new EventStore(':memory:'), precision = D.precision, rounding = D.rounding;
  try {
    store.appendInstruments([equity]); store.appendEvents([
      event('fund', 'DEPOSIT', '2025-01-01', { amount: '999999999999999999999999999999' }),
      event('buy', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '999999.123456789012345678',
        price: '123456789012345678901.123456789012345678', settlementDate: '2025-01-03' })]);
    const service = new AccountingService(store, { maxEntries: 2 });
    const input = query('2025-01-02', { prices: { E: '123456789012345678901.123456789012345678' } });
    const precise = check(service, store, 'bundle', input);
    D.set({ precision: 40, rounding: D.ROUND_DOWN });
    const changed = check(service, store, 'bundle', input);
    assert.notEqual(changed.holdings[0].cleanCostBasis, precise.holdings[0].cleanCostBasis);
    D.set({ precision, rounding });
    assert.deepEqual(check(service, store, 'bundle', input), precise);
  } finally { D.set({ precision, rounding }); store.close(); }
});
