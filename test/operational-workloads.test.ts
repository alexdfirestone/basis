import test from 'node:test';
import assert from 'node:assert/strict';
import { operationalConfig, planOperationalWorkload, OPERATIONAL_FAMILIES } from '../src/data/operational-workloads.js';
import { AccountingEngine } from '../src/core/engine.js';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { accountingReport } from '../src/reports/reports.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';

const instrument: Instrument = { id: 'E', assetClass: 'equity', currency: 'USD', name: 'Synthetic operational equity' };
function fixture(): AccountingEvent[] {
  const event = (id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent =>
    ({ id, type, portfolioId: 'P', effectiveDate: date, recordedAt: `${date}T00:00:00.000Z`, ...fields });
  const events: AccountingEvent[] = [event('fund', 'DEPOSIT', '2025-01-01', { amount: '100000' })];
  for (let day = 2; day <= 5; day++) {
    const date = `2025-01-0${day}`, previous = `2025-01-0${day - 1}`;
    if (day > 2) for (let i = 0; i < 40; i++) events.push(event(`settle-${previous}-${i}`, 'SETTLE', date, { tradeId: `buy-${previous}-${i}` }));
    for (let i = 0; i < 40; i++) events.push(event(`buy-${date}-${i}`, 'BUY', date, { instrumentId: 'E', quantity: '1.25', price: '10', fee: '0.01', settlementDate: `2025-01-0${day + 1}` }));
  }
  for (let i = 0; i < 40; i++) events.push(event(`settle-last-${i}`, 'SETTLE', '2025-01-06', { tradeId: `buy-2025-01-05-${i}` }));
  return events;
}

test('operational batch families preserve the source book and expose distinct attempts and complete-date queries', () => {
  const events = fixture(), original = structuredClone(events);
  const plans = OPERATIONAL_FAMILIES.map(family => planOperationalWorkload(family, events, [instrument], '2025-01-06'));
  for (const plan of plans) {
    assert.deepEqual(plan.batches.flatMap(batch => events.slice(batch.from, batch.to)), events);
    for (const batch of plan.batches) {
      assert.ok(batch.to - batch.from <= plan.batchLimit);
      assert.equal(events[batch.from].effectiveDate, events[batch.to - 1].effectiveDate);
      if (batch.query) assert.ok(batch.to === events.length || events[batch.to].effectiveDate > batch.effectiveDate);
    }
  }
  assert.ok(plans[1].batches.length > plans[0].batches.length * 3);
  assert.ok(plans[2].attemptedEvents > events.length);
  assert.equal(plans[4].batches.filter(batch => batch.query).length, 3);
  assert.deepEqual(events, original);
});

test('operational price backfill preserves quantity and settlement references and has a hand-calculated cash effect', () => {
  const events = fixture(), plan = planOperationalWorkload('late-corrections', events, [instrument], '2025-01-06');
  assert.equal(plan.corrections.length, 1); assert.equal(plan.expectedCorrectionCashReduction, '0.0125');
  assert.equal(plan.corrections[0].quantity, '1.25'); assert.equal(plan.corrections[0].price, '10.01');
  assert.equal(plan.corrections[0].supersedes, 'buy-2025-01-02-0');
  const original = new AccountingEngine([instrument]), corrected = new AccountingEngine([instrument]);
  original.replay(events); corrected.replay([...events, ...plan.corrections]);
  assert.equal(original.states.get('P')!.cash, '97998.4');
  assert.equal(corrected.states.get('P')!.cash, '97998.3875');
  assert.equal(corrected.states.get('P')!.pendingTrades.size, 0);
  const before = new AccountingEngine([instrument]); before.replay([...events, ...plan.corrections], { knownAt: plan.knownAtBefore });
  assert.deepEqual(before.states, original.states);
});

test('retry/correction operation plans keep durable idempotency, historical reports and failed-batch atomicity', () => {
  const events = fixture(), retries = planOperationalWorkload('retry-bursts', events, [instrument], '2025-01-06');
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([instrument]); const service = new AccountingService(store);
    for (const batch of retries.batches) {
      const items = events.slice(batch.from, batch.to); service.appendEvents(items);
      if (batch.retry) { const head = store.verifyIntegrity(); service.appendEvents(items); assert.deepEqual(store.verifyIntegrity(), head); }
    }
    assert.equal(store.events().length, events.length);
    const plan = planOperationalWorkload('late-corrections', events, [instrument], '2025-01-06'); service.appendEvents(plan.corrections);
    const query = { asOf: '2025-01-06', prices: { E: '12' }, includeJournals: false };
    const before = JSON.parse(service.reportJson('accounting', { ...query, knownAt: plan.knownAtBefore }));
    const after = JSON.parse(service.reportJson('accounting', query));
    assert.equal(before.total.cash, '97998.4'); assert.equal(after.total.cash, '97998.3875');
    const replay = new AccountingEngine([instrument]); replay.replay([...events, ...plan.corrections]);
    assert.deepEqual(after.portfolios, accountingReport(replay.states.values(), replay.instruments, replay.modules, query.prices, query.asOf));
    const audit = store.verifyIntegrity(), count = store.events().length;
    assert.throws(() => service.appendEvents([
      { id: 'atomic-fund', type: 'DEPOSIT', portfolioId: 'P', effectiveDate: query.asOf, recordedAt: plan.knownAtAfter, amount: '1' },
      { id: 'atomic-reject', type: 'WITHDRAWAL', portfolioId: 'P', effectiveDate: query.asOf, recordedAt: plan.knownAtAfter, amount: '1000000000' },
    ]), /Insufficient cash/);
    assert.equal(store.events().length, count); assert.deepEqual(store.verifyIntegrity(), audit);
    assert.deepEqual(JSON.parse(service.reportJson('accounting', query)), after);
  } finally { store.close(); }
});

test('operational configurations and plans reject unsupported or ambiguous input', () => {
  assert.throws(() => operationalConfig('unknown' as never, 'small'));
  assert.throws(() => operationalConfig('daily-bulk', 'enormous' as never));
  assert.throws(() => operationalConfig('daily-bulk', 'small', { transactions: 10 }));
  assert.throws(() => operationalConfig('daily-bulk', 'small', { seed: NaN }));
  assert.throws(() => operationalConfig('daily-bulk', 'small', { seed: -1 }));
  assert.throws(() => operationalConfig('daily-bulk', 'small', { instruments: 2 }));
  assert.throws(() => operationalConfig('daily-bulk', 'small', { family: 'retry-bursts' } as never));
  const events = fixture();
  assert.throws(() => planOperationalWorkload('daily-bulk', [], [instrument], '2025-01-06'));
  assert.throws(() => planOperationalWorkload('daily-bulk', [...events, events[0]], [instrument], '2025-01-06'));
  assert.throws(() => planOperationalWorkload('daily-bulk', events, [instrument], '2025-01-05'));
  assert.throws(() => planOperationalWorkload('late-corrections', events, [], '2025-01-06'));
});
