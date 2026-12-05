import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine, selectEvents } from '../src/core/engine.js';
import { defaultModules } from '../src/instruments/index.js';
import { reportBundle } from '../src/reports/bundle.js';
import { assertGlobalExpected, generateGlobalAttacks } from '../src/validation/global-adversarial-loop.js';

function reinvestmentCase() {
  const c = generateGlobalAttacks(73013, 2).find(c => c.family === 'fund-entitlement-after-liquidation' && c.events.at(-1)?.election?.kind === 'REINVEST');
  assert.ok(c); return c;
}
for (const corrected of [false, true]) test('adversarial source mutation cannot change selected foreign reinvestment; corrected=' + corrected, () => {
  const c = reinvestmentCase(), selected = selectEvents(c.events);
  const payment = c.events.at(-1)!;
  if (corrected) c.events.push({ ...c.events[0], id: 'capital-revised', supersedes: 'capital', recordedAt: '2025-02-01T12:00:00Z' });
  const correctionSelected = corrected ? selectEvents(c.events) : selected;
  const election = payment.election!;
  assert.equal(election.kind, 'REINVEST');
  if (election.kind === 'REINVEST') election.sharesIssued = '1000';
  assert.deepEqual(correctionSelected.find(e => e.id === 'payment')!.election, { kind: 'REINVEST', price: '10', sharesIssued: '1.5' });
});

test('reversed input order preserves independent foreign ex-date and payment history', () => {
  const c = reinvestmentCase(), engine = new AccountingEngine(c.instruments);
  // Every event in this fixture has a distinct economic date, so there is no
  // same-date sequence ambiguity hidden by this ordering assertion.
  assert.equal(new Set(c.events.map(e => e.effectiveDate)).size, c.events.length);
  engine.replay(c.events.slice().reverse());
  const q = c.queries.at(-1)!;
  assertGlobalExpected(reportBundle(engine.states.values(), engine.instruments, engine.modules, q.prices, q.asOf), q.expected);
});

test('adversarial callback mutation cannot rewrite future foreign payment economics during replay', () => {
  const c = reinvestmentCase(), original = defaultModules.find(m => m.assetClass === 'fund')!;
  const modules = defaultModules.map(module => module === original ? { ...module, tradePrincipal(...args: Parameters<typeof module.tradePrincipal>) {
    const election = c.events.at(-1)!.election!;
    if (election.kind === 'REINVEST') election.sharesIssued = '1000';
    return original.tradePrincipal(...args);
  } } : module);
  const engine = new AccountingEngine(c.instruments, { modules });
  engine.replay(c.events);
  const q = c.queries.at(-1)!;
  assertGlobalExpected(reportBundle(engine.states.values(), engine.instruments, engine.modules, q.prices, q.asOf), q.expected);
});
