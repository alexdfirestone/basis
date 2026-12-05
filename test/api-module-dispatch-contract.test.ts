import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingService, type AccountingReportInput } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { InstrumentModule } from '../src/core/types.js';
import { defaultModules, equityModule, bondModule } from '../src/instruments/index.js';
import { reportBundle } from '../src/reports/bundle.js';

const registryPrototype = Object.getPrototypeOf(defaultModules);
const nativeArrayIterator = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!.value;
const nativeArrayIteratorPrototype = Object.getPrototypeOf(Reflect.apply(nativeArrayIterator, [], []));

function fresh(store: EventStore, input: AccountingReportInput): unknown {
  const engine = new AccountingEngine(store.instruments(), { retainJournals: true, retainDisposals: true });
  engine.replay(store.events(), { asOf: input.asOf, knownAt: input.knownAt });
  return { asOf: input.asOf, knownAt: input.knownAt ?? null,
    ...reportBundle(engine.states.values(), engine.instruments, engine.modules, input.prices, input.asOf) };
}
function failure(run: () => unknown): Error | undefined {
  try { run(); } catch (error) { assert.ok(error instanceof Error); return error; }
  return undefined;
}
function restoreProperty(object: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(object, key, descriptor);
  else Reflect.deleteProperty(object, key);
}
interface DispatchCase {
  name: string;
  getter?: boolean;
  install: (replacement: InstrumentModule, onGetter: () => void) => () => void;
}
const cases: DispatchCase[] = [
  {
    name: 'an own registry iterator function',
    install(replacement) {
      const before = Object.getOwnPropertyDescriptor(defaultModules, Symbol.iterator);
      Object.defineProperty(defaultModules, Symbol.iterator, { configurable: true, writable: true,
        value: function* () { yield replacement; yield bondModule; } });
      return () => restoreProperty(defaultModules, Symbol.iterator, before);
    },
  },
  {
    name: 'an own registry iterator getter without extra getter probes', getter: true,
    install(replacement, onGetter) {
      const before = Object.getOwnPropertyDescriptor(defaultModules, Symbol.iterator);
      Object.defineProperty(defaultModules, Symbol.iterator, { configurable: true,
        get() {
          onGetter();
          return function* () { yield replacement; yield bondModule; };
        } });
      return () => restoreProperty(defaultModules, Symbol.iterator, before);
    },
  },
  {
    name: 'a changed registry-array prototype iterator',
    install(replacement) {
      const before = Object.getPrototypeOf(defaultModules), changed = Object.create(before);
      Object.defineProperty(changed, Symbol.iterator, { configurable: true, writable: true,
        value: function* () { yield replacement; yield bondModule; } });
      Object.setPrototypeOf(defaultModules, changed);
      return () => { Object.setPrototypeOf(defaultModules, before); };
    },
  },
  {
    name: 'a native array iterator next wrapper that replaces only equity-module yields',
    install(replacement) {
      const before = Object.getOwnPropertyDescriptor(nativeArrayIteratorPrototype, 'next')!;
      Object.defineProperty(nativeArrayIteratorPrototype, 'next', { ...before,
        value: function (this: unknown, ...args: unknown[]) {
          const result = Reflect.apply(before.value, this, args) as IteratorResult<unknown>;
          return !result.done && result.value === equityModule ? { ...result, value: replacement } : result;
        } });
      return () => { Object.defineProperty(nativeArrayIteratorPrototype, 'next', before); };
    },
  },
];

for (const retainJournalProjection of [true, false]) for (const dispatch of cases) {
  test(`module dispatch contract: ${dispatch.name}; journal retention ${retainJournalProjection}`, () => {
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
      // All cases leave the two ordinary array slots native. Iterator dispatch,
      // rather than element identity, determines the module used by fresh replay.
      assert.equal(Object.getPrototypeOf(defaultModules), registryPrototype);
      assert.equal(Object.getOwnPropertyDescriptor(defaultModules, '0')!.value, equityModule);
      assert.equal(Object.getOwnPropertyDescriptor(defaultModules, '1')!.value, bondModule);
      const rejection = 'Public registry dispatched the replacement equity validator';
      const replacement: InstrumentModule = { ...equityModule, validate() { throw new Error(rejection); } };
      let getterCalls = 0;
      const restore = dispatch.install(replacement, () => { getterCalls++; });
      try {
        const repriced = { ...input, prices: { E: '21' } };
        const expected = failure(() => fresh(store, repriced));
        assert.ok(expected, 'Fresh replay must observe the replacement validator');
        assert.equal(expected.message, rejection);
        const expectedGetterCalls = getterCalls;
        if (dispatch.getter) assert.equal(expectedGetterCalls, 1, 'Fresh constructor reads the iterator getter exactly once before validation rejects');
        getterCalls = 0;
        const actual = failure(() => service.reportJson('bundle', repriced));
        if (dispatch.getter) assert.equal(getterCalls, expectedGetterCalls, 'Eligibility checks must not invoke the iterator getter as an extra probe');
        assert.ok(actual, 'A response-cache miss must use the current public module dispatch');
        assert.equal(actual.name, expected.name);
        assert.equal(actual.message, rejection);
      } finally { restore(); }
      assert.deepEqual(store.verifyIntegrity(), integrity, 'A reporting failure cannot modify durable accounting history');
      const restoredInput = { ...input, prices: { E: '22' } };
      const restored = JSON.parse(service.reportJson('bundle', restoredInput));
      assert.equal(restored.holdings[0].cleanCostBasis, '20');
      assert.equal(restored.accounting[0].nav, '1024');
      assert.deepEqual(restored, fresh(store, restoredInput));
    } finally { store.close(); }
  });
}
