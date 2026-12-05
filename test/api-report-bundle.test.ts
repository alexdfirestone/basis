import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServer } from '../src/api/server.js';
import { AccountingService, type AccountingReportInput } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import type { AccountingEvent } from '../src/core/types.js';

const input: AccountingReportInput = { asOf: '2025-03-05', prices: { E: '24' }, includeJournals: false };
function event(id: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent>): AccountingEvent {
  return { id, type, portfolioId: 'P', effectiveDate: '2025-03-01', recordedAt: '2025-03-01T09:00:00Z', ...fields };
}
function seed(store: EventStore) {
  store.appendInstruments([{ id: 'E', name: 'Equity', assetClass: 'equity', currency: 'USD' }]);
  store.appendBookPolicies([{ portfolioId: 'P', instrumentId: 'E', method: 'POOLED_AVERAGE' }]);
  store.appendEvents([
    event('deposit', 'DEPOSIT', { amount: '1000' }),
    event('buy-a', 'BUY', { instrumentId: 'E', quantity: '4', price: '10', settlementDate: '2025-03-02' }),
    event('buy-b', 'BUY', { instrumentId: 'E', quantity: '4', price: '20', settlementDate: '2025-03-02' }),
    event('sale', 'SELL', { instrumentId: 'E', quantity: '2', price: '30', settlementDate: '2025-03-02' }),
    event('dividend', 'DIVIDEND', { instrumentId: 'E', amount: '12' }),
    event('second-account', 'DEPOSIT', { portfolioId: 'Q', amount: '125' }),
  ]);
}

test('bundle endpoint returns all report rows and selected journals using the report read token', async () => {
  const store = new EventStore(':memory:');
  const server = makeServer(store, { readToken: 'read', writeToken: 'write' });
  try {
    seed(store);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    async function post(kind: string, body: unknown) {
      const response = await fetch(base + '/reports/' + kind, {
        method: 'POST', headers: { authorization: 'Bearer read', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return await response.json() as Record<string, any>;
    }
    const query = { ...input, portfolioIds: ['P'], includeJournals: true };
    const bundle = await post('bundle', query);
    const accounting = await post('accounting', query);
    const lots = await post('tax-lots', query);
    const holdings = await post('holdings', query);
    assert.deepEqual(bundle, {
      asOf: input.asOf, knownAt: null, accounting: accounting.portfolios, consolidation: [accounting.total],
      holdings: holdings.holdings, openTaxLots: lots.openLots, lotReconciliation: lots.reconciliation,
      disposalTaxLots: lots.disposals, incomeTaxLots: lots.income, basisAdjustments: lots.basisAdjustments,
      journals: accounting.journals,
    });
    assert.equal(bundle.accounting.length, 1);
    assert.equal(bundle.accounting[0].portfolioId, 'P');
    assert.ok(bundle.journals.length > 0);
    for (const rows of [bundle.disposalTaxLots, bundle.incomeTaxLots, bundle.basisAdjustments]) assert.ok(rows.length > 0);
    const all = await post('bundle', { asOf: input.asOf, prices: input.prices });
    assert.deepEqual(all.accounting.map((row: { portfolioId: string }) => row.portfolioId), ['P', 'Q']);
    assert.ok(!Object.hasOwn(all, 'journals'));
    const empty = await post('bundle', { ...input, portfolioIds: [] });
    assert.deepEqual(empty.accounting, []);
    assert.equal(empty.consolidation[0].nav, '0');
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test('bundle caching tracks quote changes, store revisions and historical cutoffs', () => {
  const store = new EventStore(':memory:');
  try {
    seed(store);
    const service = new AccountingService(store);
    const first = service.reportJson('bundle', input);
    assert.equal(service.reportJson('bundle', input), first);
    assert.equal(service.cacheStats().hits, 1);
    assert.equal(service.cacheStats().misses, 1);
    const repriced = JSON.parse(service.reportJson('bundle', { ...input, prices: { E: '25' } }));
    assert.equal(repriced.holdings[0].cleanMarketValue, '150');
    assert.equal(service.cacheStats().misses, 2);

    const knownAt = '2025-03-05T23:59:59Z';
    const asKnown = service.reportJson('bundle', { ...input, knownAt });
    store.appendEvents([event('late-sale', 'SELL', { instrumentId: 'E', quantity: '1', price: '25',
      effectiveDate: '2025-03-03', recordedAt: '2025-03-06T00:00:00Z', settlementDate: '2025-03-04' })]);
    const updated = JSON.parse(service.reportJson('bundle', input));
    assert.equal(updated.holdings[0].quantity, '5');
    assert.ok(updated.disposalTaxLots.some((row: { saleEventId: string }) => row.saleEventId === 'late-sale'));
    assert.ok(updated.lotReconciliation[0].reconciled);
    assert.equal(service.cacheStats().misses, 4);
    assert.equal(service.reportJson('bundle', { ...input, knownAt }), asKnown);
    assert.equal(JSON.parse(asKnown).knownAt, knownAt);
    const earlier = JSON.parse(service.reportJson('bundle', { ...input, asOf: '2025-03-02' }));
    assert.deepEqual(earlier.openTaxLots, JSON.parse(first).openTaxLots.map((row: { asOf: string; holdingDays: number }) =>
      ({ ...row, asOf: '2025-03-02', holdingDays: row.holdingDays - 3 })));
  } finally {
    store.close();
  }
});
