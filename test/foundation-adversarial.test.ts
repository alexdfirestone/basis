import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { eventSchema } from '../src/api/schemas.js';
import type { LedgerHistoryInput } from '../src/reports/ledger-history.js';

const day = (n: number) => `2025-01-${String(n).padStart(2, '0')}`;
const equity = (id: string): Instrument => ({ id, name: id, assetClass: 'equity', currency: 'USD' });
const event = (id: string, type: AccountingEvent['type'], n: number, fields: Partial<AccountingEvent> = {}): AccountingEvent =>
  ({ id, type, portfolioId: 'P', effectiveDate: day(n), recordedAt: day(n) + 'T12:00:00Z', ...fields });
const snapshot = (engine: AccountingEngine) => JSON.stringify([...engine.states], (_key, value) => value instanceof Map || value instanceof Set ? [...value] : value);
const opening = (instrumentId = 'E', id = 'A'): AccountingEvent[] => [
  event('capital', 'DEPOSIT', 1, { amount: '1000' }),
  event(id, 'BUY', 1, { instrumentId, quantity: '10', price: '10', settlementDate: day(1) }),
  event('settle-A', 'SETTLE', 1, { tradeId: id }),
];

// These IDs are intentionally legal strings. A caller-controlled event identity
// must never alias an internally generated lot identity, including after closure.
for (const type of ['EQUITY_MERGER', 'EQUITY_SPINOFF'] as const) {
  for (const closed of [false, true]) test(`generated ${type} lot identity cannot be reused by BUY after closed=${closed}`, () => {
    const child = JSON.stringify(['action', 'A']);
    const engine = new AccountingEngine([equity('E'), equity('T')]);
    engine.replay([...opening(), event('action', type, 2, { instrumentId: 'E', targetInstrumentId: 'T', ratio: '1', ...(type === 'EQUITY_SPINOFF' ? { basisFraction: '0.5' } : {}) })]);
    if (closed) engine.apply(event('sell-child', 'SELL', 3, { instrumentId: 'T', quantity: '10', price: '20', settlementDate: day(3) }));
    const before = snapshot(engine);
    assert.throws(() => engine.apply(event(child, 'BUY', 4, { instrumentId: 'T', quantity: '1', price: '20', settlementDate: day(4) })), /collision|identity|reserved|lot ID/i);
    assert.equal(snapshot(engine), before, 'rejected identity alias cannot change lots or journal');
  });

  for (const closed of [false, true]) test(`${type} successor cannot alias an earlier literal acquisition after closed=${closed}`, () => {
    const child = JSON.stringify(['action', 'A']);
    const engine = new AccountingEngine([equity('E'), equity('T')]);
    engine.replay([...opening(), event(child, 'BUY', 1, { instrumentId: 'T', quantity: '1', price: '20', settlementDate: day(1) })]);
    if (closed) engine.apply(event('sell-literal', 'SELL', 1, { instrumentId: 'T', quantity: '1', price: '21', settlementDate: day(1) }));
    const before = snapshot(engine);
    assert.throws(() => engine.apply(event('action', type, 2, { instrumentId: 'E', targetInstrumentId: 'T', ratio: '1', ...(type === 'EQUITY_SPINOFF' ? { basisFraction: '0.5' } : {}) })), /collision|identity|reserved|lot ID/i);
    assert.equal(snapshot(engine), before);
  });
}

test('noncolliding JSON-shaped and Unicode event IDs remain valid', () => {
  const engine = new AccountingEngine([equity('E')]);
  const id = JSON.stringify(['not-a-real-action', 'lot "Ω"']);
  engine.replay(opening('E', id));
  engine.apply(event('sell', 'SELL', 2, { instrumentId: 'E', quantity: '2', price: '15', settlementDate: day(2), disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: id, quantity: '2' }] }));
  assert.equal(engine.states.get('P')!.positions.get('E')!.quantity, '8');
  assert.equal(engine.states.get('P')!.realizedPnl, '10');
});

test('correcting a merger target and later specific sale follows latest successor scope', () => {
  const instruments = [equity('E'), equity('T'), equity('U')];
  const action = event('action', 'EQUITY_MERGER', 2, { instrumentId: 'E', targetInstrumentId: 'T', ratio: '1' });
  const sell = event('sell', 'SELL', 3, { instrumentId: 'T', quantity: '2', price: '20', settlementDate: day(3), disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: JSON.stringify(['action', 'A']), quantity: '2' }] });
  const events = [...opening(), action, sell, event('ss', 'SETTLE', 3, { tradeId: 'sell' }),
    { ...action, id: 'action-r1', supersedes: 'action', targetInstrumentId: 'U', recordedAt: day(4) + 'T12:00:00Z' },
    { ...sell, id: 'sell-r1', supersedes: 'sell', instrumentId: 'U', recordedAt: day(4) + 'T12:00:00Z' }];
  const engine = new AccountingEngine(instruments); engine.replay(events);
  const s = engine.states.get('P')!;
  assert.deepEqual([s.cash, s.realizedPnl, s.positions.get('U')!.quantity, s.positions.get('U')!.lots[0].cost], ['940', '20', '8', '80']);
  assert.equal(s.disposals![0].lotId, JSON.stringify(['action-r1', 'A']));
  engine.replay(events, { knownAt: day(3) + 'T23:59:59Z' });
  assert.equal(engine.states.get('P')!.positions.get('T')!.quantity, '8');
  assert.equal(engine.states.get('P')!.positions.has('U'), false);
});

const legacyInvalid: [AccountingEvent['type'], Partial<AccountingEvent>, Partial<AccountingEvent>][] = [
  ['BUY', { instrumentId: 'E', quantity: '1', price: '10', settlementDate: day(2) }, { amount: '7' }],
  ['BUY', { instrumentId: 'E', quantity: '1', price: '10', settlementDate: day(2) }, { tradeId: 'unrelated' }],
  ['SELL', { instrumentId: 'E', quantity: '1', price: '10', settlementDate: day(2) }, { amount: '7' }],
  ['SETTLE', { tradeId: 'A' }, { fee: '3' }],
  ['SETTLE', { tradeId: 'A' }, { quantity: '3' }],
  ['DIVIDEND', { instrumentId: 'E', amount: '10' }, { fee: '3' }],
  ['DIVIDEND', { instrumentId: 'E', amount: '10' }, { quantity: '3' }],
  ['COUPON', { instrumentId: 'B', amount: '10' }, { fee: '3' }],
];
for (const [type, required, ignored] of legacyInvalid) test(`${type} rejects unsupported economic ${Object.keys(ignored)[0]} instead of dropping it`, () => {
  const bad = event('bad', type, 2, { ...required, ...ignored });
  assert.equal(eventSchema.safeParse(bad).success, false, 'wire schema rejects unsupported economics');
  if (type === 'COUPON') return; // Bond setup is separately covered; the shape itself must reject.
  const engine = new AccountingEngine([equity('E')]);
  engine.replay(opening().slice(0, 2));
  const before = snapshot(engine);
  assert.throws(() => engine.apply(bad), /unsupported|field/i);
  assert.equal(snapshot(engine), before);
});

function twoBooks(): AccountingEvent[] {
  return ['P', 'Q'].flatMap(portfolioId => [
    event(portfolioId + '-capital', 'DEPOSIT', 1, { portfolioId, amount: '1000' }),
    event(portfolioId + '-buy', 'BUY', 1, { portfolioId, instrumentId: 'E', quantity: '10', price: '10', settlementDate: day(2) }),
    event(portfolioId + '-settle', 'SETTLE', 2, { portfolioId, tradeId: portfolioId + '-buy' }),
  ]);
}
const historyInput = (portfolioIds?: string[]): LedgerHistoryInput => ({
  flowTiming: 'end-of-day', ...(portfolioIds ? { portfolioIds } : {}),
  checkpoints: [1, 2, 3].map(n => ({ date: day(n), prices: { E: n === 3 ? '20' : '10' } })),
});
const reportInput = { asOf: day(3), prices: { E: '20' }, includeJournals: true };
const capitalRevision = (id: string, amount: string, supersedes = 'P-capital'): AccountingEvent =>
  event(id, 'DEPOSIT', 1, { amount, supersedes, recordedAt: day(8) + 'T12:00:00Z' });

test('opening cash correction changes historical return denominator; later trade correction cannot reuse stale economic state', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity('E')]);
    const service = new AccountingService(store);
    service.appendEvents(twoBooks());
    const before = JSON.parse(service.ledgerHistoryJson(historyInput(['P'])));
    assert.equal(before.timeWeightedReturn, '0.1');
    service.appendEvents([capitalRevision('P-capital-r1', '2000')]);
    const cashOnly = JSON.parse(service.ledgerHistoryJson(historyInput(['P'])));
    assert.equal(cashOnly.snapshots[0].nav, '2000');
    assert.equal(cashOnly.snapshots.at(-1).nav, '2100');
    assert.equal(cashOnly.timeWeightedReturn, '0.05');
    assert.equal(cashOnly.periods.at(-1).pnl, '100');
    service.appendEvents([{ ...twoBooks()[1], id: 'P-buy-r1', supersedes: 'P-buy', price: '12', recordedAt: day(9) + 'T12:00:00Z' }]);
    const reports = JSON.parse(service.reportJson('accounting', reportInput));
    const p = reports.portfolios.find((row: { portfolioId: string }) => row.portfolioId === 'P');
    const q = reports.portfolios.find((row: { portfolioId: string }) => row.portfolioId === 'Q');
    assert.deepEqual([p.cash, p.costBasis, p.nav], ['1880', '120', '2080']);
    assert.deepEqual([q.cash, q.costBasis, q.nav], ['900', '100', '1100']);
    const correctedHistory = JSON.parse(service.ledgerHistoryJson(historyInput(['P'])));
    // The opening mark remains10 while corrected trade cost is12: the opening
    // NAV is1980, already including the20 loss. Later marked gain100 /1980 =5/99.
    assert.equal(correctedHistory.snapshots[0].nav, '1980');
    assert.equal(correctedHistory.periods.at(-1).pnl, '100');
    assert.equal(correctedHistory.timeWeightedReturn, '0.' + '05'.repeat(24));
    assert.equal(JSON.parse(service.ledgerHistoryJson({ ...historyInput(['P']), knownAt: day(7) + 'T23:59:59Z' })).timeWeightedReturn, '0.1');
    assert.equal(JSON.parse(service.ledgerHistoryJson({ ...historyInput(['P']), knownAt: day(8) + 'T23:59:59Z' })).timeWeightedReturn, '0.05');
  } finally { store.close(); }
});

test('invalid correction batch leaves the certified book, audit head and cached reports unchanged', () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity('E')]);
    const service = new AccountingService(store); service.appendEvents(twoBooks());
    service.appendEvents([capitalRevision('P-capital-r1', '2000')]);
    const before = service.reportJson('bundle', reportInput), audit = store.verifyIntegrity(), count = store.events().length;
    assert.throws(() => service.appendEvents([
      capitalRevision('P-capital-r2', '2500', 'P-capital-r1'),
      event('impossible', 'WITHDRAWAL', 3, { portfolioId: 'Q', amount: '10000', recordedAt: day(9) + 'T12:00:00Z' }),
    ]), /Insufficient/);
    assert.equal(store.events().length, count);
    assert.deepEqual(store.verifyIntegrity(), audit);
    assert.equal(service.reportJson('bundle', reportInput), before);
    service.appendEvents([capitalRevision('P-capital-r2', '2500', 'P-capital-r1')]);
    const p = JSON.parse(service.reportJson('accounting', reportInput)).portfolios.find((r: { portfolioId: string }) => r.portfolioId === 'P');
    assert.deepEqual([p.cash, p.nav], ['2400', '2600']);
  } finally { store.close(); }
});

for (const kind of ['supersedes', 'tradeId', 'lotId'] as const) test(`cash correction cannot make cross-portfolio ${kind} references valid`, () => {
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity('E')]);
    const service = new AccountingService(store); service.appendEvents(twoBooks());
    service.appendEvents([capitalRevision('P-capital-r1', '2000')]);
    const before = service.reportJson('bundle', reportInput), count = store.events().length;
    const bad = kind === 'supersedes' ? { ...capitalRevision('bad', '3000', 'Q-capital') } :
      kind === 'tradeId' ? event('bad', 'SETTLE', 3, { tradeId: 'Q-buy' }) :
      event('bad', 'SELL', 3, { instrumentId: 'E', quantity: '1', price: '20', settlementDate: day(3), disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'Q-buy', quantity: '1' }] });
    assert.throws(() => service.appendEvents([bad]), /same portfolio|Unknown|already settled|closed lot/i);
    assert.equal(store.events().length, count);
    assert.equal(service.reportJson('bundle', reportInput), before);
  } finally { store.close(); }
});

test('external invalid source append invalidates prior cash-correction validation certificate', () => {
  const folder = mkdtempSync(join(tmpdir(), 'foundation-external-'));
  const path = join(folder, 'book.sqlite'); const store = new EventStore(path); let writer: EventStore | undefined;
  try {
    store.appendInstruments([equity('E')]);
    const service = new AccountingService(store); service.appendEvents(twoBooks());
    service.appendEvents([capitalRevision('P-capital-r1', '2000')]);
    writer = new EventStore(path);
    writer.appendEvents([event('invalid-external-Q', 'WITHDRAWAL', 3, { portfolioId: 'Q', amount: '5000' })]);
    const head = store.verifyIntegrity().headHash, count = store.events().length;
    assert.throws(() => service.appendEvents([capitalRevision('P-capital-r2', '2500', 'P-capital-r1')]), /Insufficient/);
    assert.equal(store.events().length, count); assert.equal(store.verifyIntegrity().headHash, head);
    assert.throws(() => new AccountingService(store).reportJson('accounting', reportInput), /Insufficient/);
  } finally { writer?.close(); store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('reopening retains corrected cash, specific lots and historical knowledge cutoffs', () => {
  const folder = mkdtempSync(join(tmpdir(), 'foundation-reopen-')); const path = join(folder, 'book.sqlite');
  let store = new EventStore(path);
  try {
    store.appendInstruments([equity('E')]); let service = new AccountingService(store); service.appendEvents(twoBooks());
    service.appendEvents([capitalRevision('P-capital-r1', '2000')]);
    service.appendEvents([{ ...twoBooks()[1], id: 'P-buy-r1', supersedes: 'P-buy', price: '12', recordedAt: day(9) + 'T12:00:00Z' }]);
    const before = service.reportJson('bundle', reportInput), head = store.verifyIntegrity().headHash;
    store.close(); store = new EventStore(path); service = new AccountingService(store);
    assert.equal(store.verifyIntegrity().headHash, head); assert.equal(service.reportJson('bundle', reportInput), before);
    assert.equal(JSON.parse(service.ledgerHistoryJson(historyInput(['P']))).timeWeightedReturn, '0.' + '05'.repeat(24));
    service.appendEvents([event('sale', 'SELL', 4, { instrumentId: 'E', quantity: '2', price: '20', settlementDate: day(4), disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: 'P-buy', quantity: '2' }] }), event('sale-settled', 'SETTLE', 4, { tradeId: 'sale' })]);
    const r = JSON.parse(service.reportJson('accounting', { ...reportInput, asOf: day(4) }));
    const p = r.portfolios.find((row: { portfolioId: string }) => row.portfolioId === 'P');
    assert.deepEqual([p.cash, p.costBasis, p.realizedPnl, p.nav], ['1920', '96', '16', '2080']);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});
