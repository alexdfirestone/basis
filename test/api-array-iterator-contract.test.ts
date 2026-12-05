import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingService, type AccountingReportInput } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { InstrumentModule } from '../src/core/types.js';
import { defaultModules, equityModule, bondModule } from '../src/instruments/index.js';
import { reportBundle } from '../src/reports/bundle.js';

// Capture both dispatch stages before any mutation. The wrapper below never
// delegates through Array.prototype[Symbol.iterator] or a mutable next lookup.
const nativeApply = Reflect.apply;
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeArrayIteratorDescriptor = nativeGetOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
const nativeArrayIterator = nativeArrayIteratorDescriptor.value;
const nativeArrayIteratorPrototype = nativeGetPrototypeOf(nativeApply(nativeArrayIterator, [], []));
const nativeArrayIteratorNext = nativeGetOwnPropertyDescriptor(nativeArrayIteratorPrototype, 'next')!.value;

function fresh(store: EventStore, input: AccountingReportInput): unknown {
  const engine = new AccountingEngine(store.instruments(), { retainJournals: true, retainDisposals: true });
  engine.replay(store.events(), { asOf: input.asOf, knownAt: input.knownAt });
  return { asOf: input.asOf, knownAt: input.knownAt ?? null,
    ...reportBundle(engine.states.values(), engine.instruments, engine.modules, input.prices, input.asOf) };
}

for (const retainJournalProjection of [true, false]) {
  test(`array iterator contract: replaced Array.prototype iterator; journal retention ${retainJournalProjection}`, () => {
    const store = new EventStore(':memory:');
    try {
      store.appendInstruments([{ id: 'E', assetClass: 'equity', currency: 'USD', name: 'Equity' }]);
      store.appendEvents([
        { id: 'fund', portfolioId: 'P', type: 'DEPOSIT', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z', amount: '1000' },
        { id: 'buy', portfolioId: 'P', type: 'BUY', effectiveDate: '2025-01-02', recordedAt: '2025-01-02T12:00:00Z',
          instrumentId: 'E', quantity: '2', price: '10', settlementDate: '2025-01-03' },
      ]);
      const options = { maxEntries: 2, retainJournalProjection };
      const service = new AccountingService(store, options);
      const input: AccountingReportInput = { asOf: '2025-01-03', prices: { E: '20' }, includeJournals: false };
      const initial = JSON.parse(service.reportJson('bundle', input));
      assert.equal(initial.holdings[0].cleanCostBasis, '20');
      assert.equal(initial.accounting[0].nav, '1020');
      assert.deepEqual(initial, fresh(store, input));
      const integrity = store.verifyIntegrity();
      const before = nativeGetOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
      assert.deepEqual(before, nativeArrayIteratorDescriptor);
      assert.equal(nativeGetPrototypeOf(defaultModules), Array.prototype);
      assert.equal(nativeGetOwnPropertyDescriptor(defaultModules, Symbol.iterator), undefined);
      assert.equal(nativeGetOwnPropertyDescriptor(defaultModules, '0')!.value, equityModule);
      assert.equal(nativeGetOwnPropertyDescriptor(defaultModules, '1')!.value, bondModule);
      const sentinel = 'Changed Array.prototype iterator dispatched the replacement equity validator';
      const replacement: InstrumentModule = { ...equityModule, validate() { throw new Error(sentinel); } };
      nativeDefineProperty(Array.prototype, Symbol.iterator, { ...before,
        value: function (this: unknown[]): IterableIterator<unknown> {
          const iterator = nativeApply(nativeArrayIterator, this, []);
          return {
            next(): IteratorResult<unknown> {
              const result = nativeApply(nativeArrayIteratorNext, iterator, []) as IteratorResult<unknown>;
              return !result.done && result.value === equityModule ? { ...result, value: replacement } : result;
            },
            [Symbol.iterator](): IterableIterator<unknown> { return this; },
          };
        },
      });
      try {
        // The actual registry slots and prototype remain unchanged; only the
        // inherited global array iterator has different dispatch semantics.
        assert.equal(nativeGetOwnPropertyDescriptor(defaultModules, '0')!.value, equityModule);
        assert.equal(nativeGetOwnPropertyDescriptor(defaultModules, '1')!.value, bondModule);
        assert.equal(nativeGetPrototypeOf(defaultModules), Array.prototype);
        const repriced = { ...input, prices: { E: '21' } };
        assert.throws(() => fresh(store, repriced), { name: 'Error', message: sentinel },
          'A fresh independent engine must observe the replacement validator');
        assert.throws(() => service.reportJson('bundle', repriced), { name: 'Error', message: sentinel },
          'A new quote forces a response-cache miss and must observe current iterator dispatch');
      } finally {
        nativeDefineProperty(Array.prototype, Symbol.iterator, before);
      }
      assert.deepEqual(nativeGetOwnPropertyDescriptor(Array.prototype, Symbol.iterator), before);
      assert.deepEqual(store.verifyIntegrity(), integrity, 'Rejected reporting cannot mutate durable accounting history');
      const restoredInput = { ...input, prices: { E: '22' } };
      const restored = JSON.parse(service.reportJson('bundle', restoredInput));
      assert.equal(restored.holdings[0].cleanCostBasis, '20');
      assert.equal(restored.accounting[0].nav, '1024');
      assert.deepEqual(restored, fresh(store, restoredInput));
    } finally { store.close(); }
  });
}
