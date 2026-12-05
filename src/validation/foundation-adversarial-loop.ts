/** Bounded adversarial corpus. Expected money uses integer ledger units and
 * rational arithmetic; no production arithmetic, lot planner or report helper
 * participates in constructing expectations. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccountingEngine } from '../core/engine.js';
import type { AccountingEvent, Instrument, PortfolioState } from '../core/types.js';
import { AccountingService } from '../api/service.js';
import { EventStore } from '../api/store.js';
import { accountingReport } from '../reports/reports.js';

const unit = 10n ** 18n;
function money(n: bigint): string {
  const sign = n < 0n ? '-' : ''; const x = n < 0n ? -n : n;
  const fraction = (x % unit).toString().padStart(18, '0').replace(/0+$/, '');
  return sign + (x / unit) + (fraction ? '.' + fraction : '');
}
function units(s: string): bigint {
  const sign = s.startsWith('-') ? -1n : 1n; const [whole, frac = ''] = s.replace(/^-/, '').split('.');
  assert.ok(frac.length <= 18, 'Expected ledger amount has at most18 fractional places');
  return sign * (BigInt(whole) * unit + BigInt(frac.padEnd(18, '0')));
}
function roundRatio(n: bigint, d: bigint): bigint {
  assert.ok(n >= 0n && d > 0n); const q = n / d, r = n % d;
  return q + (r * 2n > d || r * 2n === d && q % 2n === 1n ? 1n : 0n);
}
function returnRatio(n: bigint, d: bigint): string {
  const scale = 10n ** 48n, value = roundRatio(n * scale, d);
  return `${value / scale}.${(value % scale).toString().padStart(48, '0')}`.replace(/\.?0+$/, '') || '0';
}
const equity = (id: string): Instrument => ({ id, name: id, currency: 'USD', assetClass: 'equity' });
const ev = (id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent =>
  ({ id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields });
type Expected = { fields: Record<string, string>; positions: Record<string, { quantity: string; cost: string }>; pending: number; nav: string; disposalProceeds?: string[]; incomeGross?: string[] };
export interface FoundationAttack {
  id: string; family: string; seed: number; instruments: Instrument[]; events: AccountingEvent[];
  reject?: string; expected?: Expected; date?: string; prices?: Record<string, string>;
  continuation?: AccountingEvent[]; continued?: Expected;
  batches?: AccountingEvent[][]; portfolios?: { id: string; capital: string; quantity: string; cost: string; cash: string; nav: string; twr: string }[];
}

export function generateFoundationAttacks(seed: number, count: number): FoundationAttack[] {
  assert.ok(Number.isSafeInteger(seed) && seed >= 0 && Number.isSafeInteger(count) && count > 0 && count <= 10000);
  let state = seed >>> 0;
  const rand = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const cases: FoundationAttack[] = [];
  const add = (family: string, index: number, data: Omit<FoundationAttack, 'id'|'family'|'seed'>) => cases.push({ id: `${family}-${seed}-${index}`, family, seed, ...data });
  for (let i = 0; i < count; i++) {
    const q = BigInt(1 + rand(7)), price = BigInt(5 + rand(20));
    const actionId = ['action', 'quoted "action"', '行动 Ω', 'line\nseparator'][rand(4)] + '-' + i;
    const lotId = ['A', 'quote"lot', 'é-利息'][rand(3)] + '-' + i;
    const child = JSON.stringify([actionId, lotId]), closed = rand(2) === 1, reverse = rand(2) === 1;
    const type = rand(2) ? 'EQUITY_MERGER' : 'EQUITY_SPINOFF';
    const cash = ev('cash', 'DEPOSIT', '2025-01-01', { amount: '10000' });
    const buy = ev(lotId, 'BUY', '2025-01-01', { instrumentId: 'E', quantity: q.toString(), price: price.toString(), settlementDate: '2025-01-01' });
    const action = ev(actionId, type, '2025-01-02', { instrumentId: 'E', targetInstrumentId: 'T', ratio: '1', ...(type === 'EQUITY_SPINOFF' ? { basisFraction: '0.25' } : {}) });
    const alias = ev(child, 'BUY', reverse ? '2025-01-01' : '2025-01-04', { instrumentId: 'T', quantity: '1', price: '3', settlementDate: reverse ? '2025-01-01' : '2025-01-04' });
    const sale = ev('close-before-alias', 'SELL', reverse ? '2025-01-01' : '2025-01-03', { instrumentId: 'T', quantity: reverse ? '1' : q.toString(), price: '4', settlementDate: reverse ? '2025-01-01' : '2025-01-03' });
    add('lot-identity', i, { instruments: [equity('E'), equity('T')], events: reverse ? [cash, buy, alias, ...(closed ? [sale] : []), action] : [cash, buy, action, ...(closed ? [sale] : []), alias], reject: 'collision|identity|reserved|lot ID' });

    const invalidTypes: [AccountingEvent['type'], Partial<AccountingEvent>, Partial<AccountingEvent>][] = [
      ['DIVIDEND', { instrumentId: 'E', amount: '10' }, { fee: String(1 + rand(5)) }],
      ['BUY', { instrumentId: 'E', quantity: '1', price: '2', settlementDate: '2025-01-02' }, { amount: '9' }],
      ['SELL', { instrumentId: 'E', quantity: '1', price: '2', settlementDate: '2025-01-02' }, { tradeId: 'ignored' }],
      ['SETTLE', { tradeId: lotId }, { fee: '2' }],
    ];
    const invalid = invalidTypes[rand(invalidTypes.length)];
    add('ignored-economics', i, { instruments: [equity('E')], events: [cash, buy, ev('unsupported', invalid[0], '2025-01-02', { ...invalid[1], ...invalid[2] })], reject: 'Unsupported|unsupported|field' });

    const bond: Instrument = { id: 'B', name: 'Fixed bond', assetClass: 'bond', currency: 'USD', faceValue: '1000', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-07-01', maturityDate: '2025-07-01', dayCount: '30/360' };
    const q2 = BigInt(1 + rand(5)), cleanPrice = BigInt(96 + rand(9)), fee = BigInt(rand(4));
    const oldCost = q * cleanPrice * 10n, gain = 1010n * q - oldCost, income = 5n * q + 30n * q2;
    const finalCash = (20000n + gain + income - fee) * unit;
    const bondEvents: AccountingEvent[] = [
      ev('funding', 'DEPOSIT', '2024-12-01', { amount: '20000' }),
      ev('old', 'BUY', '2024-12-01', { instrumentId: 'B', quantity: q.toString(), price: cleanPrice.toString(), fee: fee.toString(), settlementDate: '2024-12-01' }),
      ev('old-settle', 'SETTLE', '2024-12-01', { tradeId: 'old' }),
      ev('coupon-first', 'COUPON', '2025-01-01', { instrumentId: 'B', amount: (30n * q).toString() }),
      ev('liquidate', 'SELL', '2025-01-01', { instrumentId: 'B', quantity: q.toString(), price: '101', settlementDate: '2025-01-01' }),
      ev('liquidate-settle', 'SETTLE', '2025-01-01', { tradeId: 'liquidate' }),
      ev('reopen', 'BUY', '2025-01-01', { instrumentId: 'B', quantity: q2.toString(), price: '100', settlementDate: '2025-01-01' }),
      ev('reopen-settle', 'SETTLE', '2025-01-01', { tradeId: 'reopen' }),
      ev('coupon-final', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: (30n * q2).toString() }),
      ev('maturity', 'BOND_REDEEM', '2025-07-01', { instrumentId: 'B' }),
    ];
    add('coupon-reopen', i, { instruments: [bond], events: bondEvents, date: '2025-07-01', prices: {}, expected: { fields: { cash: money(finalCash), income: income.toString(), realizedPnl: gain.toString(), fees: fee.toString(), purchasedAccrued: '0', payable: '0', receivable: '0' }, positions: { B: { quantity: '0', cost: '0' } }, pending: 0, nav: money(finalCash), disposalProceeds: [(1010n * q).toString(), (1000n * q2).toString()], incomeGross: [(30n * q).toString(), (30n * q2).toString()] } });

    const aq = BigInt(1 + rand(6)), bq = BigInt(1 + rand(6)), ap = BigInt(5 + rand(20)), bp = BigInt(5 + rand(20));
    const aCost = aq * ap * unit, bCost = bq * bp * unit, feeA = BigInt(rand(3)) * unit, feeB = BigInt(rand(3)) * unit;
    const childA = JSON.stringify(['spin', 'a']);
    const tenderCash = (3n * aq + 6n * bq) * unit, saleCash = 5n * aq * unit, realized = tenderCash + saleCash - (aCost + bCost) / 4n;
    const atTender = 10000n * unit - aCost - feeA + tenderCash, settledCash = atTender - bCost - feeB + saleCash;
    const residualBasis = (aCost + bCost) * 3n / 4n, nav = settledCash + 10n * (aq + bq) * unit;
    const tenderEvents: AccountingEvent[] = [cash,
      ev('a', 'BUY', '2025-01-01', { instrumentId: 'E', quantity: aq.toString(), price: ap.toString(), fee: money(feeA), settlementDate: '2025-01-01' }),
      ev('as', 'SETTLE', '2025-01-01', { tradeId: 'a' }),
      ev('b', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: bq.toString(), price: bp.toString(), fee: money(feeB), settlementDate: '2025-01-06' }),
      ev('spin', 'EQUITY_SPINOFF', '2025-01-03', { instrumentId: 'E', targetInstrumentId: 'S', ratio: '0.5', basisFraction: '0.25' }),
      ev('partial', 'SELL', '2025-01-03', { instrumentId: 'S', quantity: money(aq * unit / 4n), price: '20', settlementDate: '2025-01-06', disposalMethod: 'SPECIFIC', lotSelections: [{ lotId: childA, quantity: money(aq * unit / 4n) }] }),
      ev('tender', 'EQUITY_CASH_TENDER', '2025-01-04', { instrumentId: 'S', cashPerShare: '12' }),
    ];
    const expected: Expected = { fields: { cash: money(atTender), income: '0', realizedPnl: money(realized), fees: money(feeA + feeB), purchasedAccrued: '0', payable: money(bCost + feeB), receivable: money(saleCash) }, positions: { E: { quantity: (aq + bq).toString(), cost: money(residualBasis) }, S: { quantity: '0', cost: '0' } }, pending: 2, nav: money(nav), disposalProceeds: [money(saleCash), (3n * aq).toString(), (6n * bq).toString()] };
    add('inherited-tender-settlement', i, { instruments: [equity('E'), equity('S')], events: tenderEvents, date: '2025-01-04', prices: { E: '10' }, expected, continuation: [ev('bs', 'SETTLE', '2025-01-06', { tradeId: 'b' }), ev('ps', 'SETTLE', '2025-01-06', { tradeId: 'partial' })], continued: { ...expected, fields: { ...expected.fields, cash: money(settledCash), payable: '0', receivable: '0' }, pending: 0 } });

    const tinyQuantities = [BigInt(1 + rand(19)), BigInt(1 + rand(19)), BigInt(1 + rand(19))];
    const totalQty = tinyQuantities.reduce((a, b) => a + b, 0n), coupon = roundRatio(totalQty, 20n), principal = roundRatio(totalQty, 2n);
    const floors = tinyQuantities.map(x => x / 2n), order = tinyQuantities.map((x, index) => ({ index, r: x % 2n })).sort((a, b) => Number(b.r - a.r) || a.index - b.index);
    const remainderUnits = Number(principal - floors.reduce((a, b) => a + b, 0n));
    for (let n = 0; n < remainderUnits; n++) floors[order[n].index]++;
    assert.equal(floors.reduce((a, b) => a + b, 0n), principal, 'Independent expected disposal allocations conserve cash');
    let priorAllocation = 0n, cumulative = 0n;
    const coupons = tinyQuantities.map(x => { cumulative += x; const next = roundRatio(coupon * cumulative, totalQty); const value = next - priorAllocation; priorAllocation = next; return value; });
    add('tiny-coupon-redemption', i, { instruments: [{ ...bond, faceValue: '0.5', couponRate: '0.2' }], events: [
      ...tinyQuantities.map((x, index) => ev('tiny-' + index, 'BUY', '2025-01-01', { instrumentId: 'B', quantity: money(x), price: '0', settlementDate: '2025-01-01' })),
      ...tinyQuantities.map((_x, index) => ev('tiny-settle-' + index, 'SETTLE', '2025-01-01', { tradeId: 'tiny-' + index })),
      ev('tiny-coupon', 'COUPON', '2025-07-01', { instrumentId: 'B', amount: money(coupon) }),
      ev('tiny-redeem', 'BOND_REDEEM', '2025-07-01', { instrumentId: 'B' }),
    ], date: '2025-07-01', prices: {}, expected: { fields: { cash: money(principal + coupon), income: money(coupon), realizedPnl: money(principal), fees: '0', purchasedAccrued: '0', payable: '0', receivable: '0' }, positions: { B: { quantity: '0', cost: '0' } }, pending: 0, nav: money(principal + coupon), disposalProceeds: floors.map(money), incomeGross: coupons.map(money) } });

    const books = 2 + rand(4), quantity = BigInt(1 + rand(15)), newCapital = BigInt(11000 + rand(20) * 100);
    const ids = Array.from({ length: books }, (_v, index) => index ? 'book-' + index : ['P', 'quoted "book"', 'Ω\nportfolio'][rand(3)]);
    const initial: AccountingEvent[] = ids.flatMap((portfolioId, index) => [
      ev('capital-' + index, 'DEPOSIT', '2025-01-01', { portfolioId, amount: '10000' }),
      ev('buy-' + index, 'BUY', '2025-01-01', { portfolioId, instrumentId: 'E', quantity: quantity.toString(), price: '10', settlementDate: '2025-01-02' }),
      ev('settle-' + index, 'SETTLE', '2025-01-02', { portfolioId, tradeId: 'buy-' + index }),
    ]);
    const revisions = [ev('cash-revised', 'DEPOSIT', '2025-01-01', { portfolioId: ids[0], amount: newCapital.toString(), supersedes: 'capital-0', recordedAt: '2025-01-08T12:00:00Z' }),
      { ...initial[1], id: 'buy-revised', price: '11', supersedes: 'buy-0', recordedAt: '2025-01-09T12:00:00Z' }];
    add('cash-certificate-noncash-correction', i, { instruments: [equity('E')], events: [...initial, ...revisions], batches: [initial, [revisions[0]], [revisions[1]]], portfolios: ids.map((id, index) => {
      const capital = index ? 10000n : newCapital, cost = quantity * (index ? 10n : 11n), cashAmount = capital - cost;
      return { id, capital: capital.toString(), quantity: quantity.toString(), cost: cost.toString(), cash: cashAmount.toString(), nav: (cashAmount + 15n * quantity).toString(), twr: returnRatio(5n * quantity, capital - (index ? 0n : quantity)) };
    }) });
  }
  return cases;
}

function stateSnapshot(engine: AccountingEngine) { return JSON.stringify([...engine.states], (_key, value) => value instanceof Map || value instanceof Set ? [...value] : value); }
function assertExpected(engine: AccountingEngine, expected: Expected, date: string, prices: Record<string, string>): number {
  const state = engine.states.get('P')!; let checks = 0;
  for (const [key, value] of Object.entries(expected.fields)) { assert.equal((state as unknown as Record<string, unknown>)[key], value, key); checks++; }
  assert.equal(state.pendingTrades.size, expected.pending); checks++;
  for (const [id, row] of Object.entries(expected.positions)) {
    const p = state.positions.get(id)!; assert.ok(p, 'position ' + id); assert.equal(p.quantity, row.quantity); checks += 2;
    assert.equal(money(p.lots.reduce((n, lot) => n + units(lot.cost), 0n)), row.cost); checks++;
    assert.equal(new Set(p.lots.map(lot => lot.id)).size, p.lots.length, 'unique live lot identities'); checks++;
    assert.equal(money(p.lots.reduce((n, lot) => n + units(lot.quantity), 0n)), p.quantity); checks++;
  }
  assert.equal(accountingReport(engine.states.values(), engine.instruments, engine.modules, prices, date)[0].nav, expected.nav); checks++;
  if (expected.disposalProceeds) { assert.deepEqual(state.disposals!.map(r => r.proceeds), expected.disposalProceeds); checks++; }
  if (expected.incomeGross) { assert.deepEqual(state.lotIncome!.map(r => r.grossAmount), expected.incomeGross); checks++; }
  const journal = new Map<string, bigint>();
  for (const row of state.journals) journal.set(row.eventId, (journal.get(row.eventId) ?? 0n) + units(row.debit) - units(row.credit));
  for (const [id, balance] of journal) { assert.equal(balance, 0n, 'journal ' + id); checks++; }
  return checks;
}
export function evaluateFoundationAttack(c: FoundationAttack): { checks: number; detail?: unknown } {
  if (c.batches) {
    const batches = c.batches;
    const store = new EventStore(':memory:'); let checks = 0;
    try {
      store.appendInstruments(c.instruments); const service = new AccountingService(store);
      for (const batch of batches) service.appendEvents(batch);
      const report = JSON.parse(service.reportJson('accounting', { asOf: '2025-01-03', prices: { E: '15' }, includeJournals: false }));
      for (const p of c.portfolios!) {
        const actual = report.portfolios.find((r: { portfolioId: string }) => r.portfolioId === p.id);
        assert.deepEqual([actual.costBasis, actual.cash, actual.nav], [p.cost, p.cash, p.nav]); checks += 3;
        const history = JSON.parse(service.ledgerHistoryJson({ flowTiming: 'end-of-day', portfolioIds: [p.id], checkpoints: [{ date: '2025-01-01', prices: { E: '10' } }, { date: '2025-01-03', prices: { E: '15' } }] }));
        assert.equal(history.timeWeightedReturn, p.twr); checks++;
        assert.equal(history.snapshots[0].contributedCapital, p.capital); checks++;
      }
      const before = service.reportJson('bundle', { asOf: '2025-01-03', prices: { E: '15' }, includeJournals: true }), integrity = store.verifyIntegrity();
      assert.throws(() => service.appendEvents([{ ...batches[1][0], id: 'branch', amount: '20000' }]), /Branching/); checks++;
      assert.deepEqual(store.verifyIntegrity(), integrity); checks++;
      assert.equal(service.reportJson('bundle', { asOf: '2025-01-03', prices: { E: '15' }, includeJournals: true }), before); checks++;
      return { checks };
    } finally { store.close(); }
  }
  const engine = new AccountingEngine(c.instruments);
  if (c.reject) {
    engine.replay(c.events.slice(0, -1)); const before = stateSnapshot(engine);
    assert.throws(() => engine.replay(c.events), new RegExp(c.reject)); assert.equal(stateSnapshot(engine), before);
    return { checks: 2 };
  }
  engine.replay(c.events); let checks = assertExpected(engine, c.expected!, c.date!, c.prices!);
  if (c.continuation) { engine.prepareBatch(c.continuation).commit(); checks += assertExpected(engine, c.continued!, c.continuation.at(-1)!.effectiveDate, c.prices!); }
  return { checks };
}
function hash(data: string | Buffer) { return createHash('sha256').update(data).digest('hex'); }
function sourceFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  function visit(dir: string) { for (const item of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, item.name); if (item.isDirectory()) visit(path); else if (item.isFile()) files[relative(process.cwd(), path)] = hash(readFileSync(path)); } }
  visit(resolve('src'));
  for (const name of ['package.json', 'package-lock.json']) files[name] = hash(readFileSync(name));
  return files;
}
export function runFoundationAttacks(seed: number, count: number, output: string, corpusPath?: string) {
  if (existsSync(output)) throw new Error('Output exists; preserve earlier trials'); mkdirSync(output, { recursive: true });
  const startedAt = new Date().toISOString(), sources = sourceFiles();
  const supplied = corpusPath ? readFileSync(corpusPath) : undefined;
  const corpus: FoundationAttack[] = supplied ? JSON.parse(supplied.toString()) : generateFoundationAttacks(seed, count);
  assert.ok(Array.isArray(corpus) && corpus.length && corpus.every(c => c.seed === seed && typeof c.family === 'string' && Array.isArray(c.events)), 'Saved corpus must match the declared seed');
  const corpusText = JSON.stringify(corpus, null, 2) + '\n';
  writeFileSync(join(output, 'corpus.json'), corpusText); // Freeze before evaluation.
  const rows = corpus.map(c => { try { return { id: c.id, family: c.family, status: 'passed', ...evaluateFoundationAttack(c) }; } catch (error) {
    const message = error instanceof Error ? error.message : String(error); writeFileSync(join(output, c.id + '.failure.json'), JSON.stringify({ case: c, error: message, stack: error instanceof Error ? error.stack : null }, null, 2) + '\n');
    return { id: c.id, family: c.family, status: 'failed', checks: 0, error: message };
  } });
  const after = sourceFiles(), sourceUnchanged = JSON.stringify(after) === JSON.stringify(sources);
  const families = [...new Set(corpus.map(c => c.family))].map(family => ({ family, cases: rows.filter(r => r.family === family).length, passed: rows.filter(r => r.family === family && r.status === 'passed').length, checks: rows.filter(r => r.family === family).reduce((n, r) => n + r.checks, 0) }));
  const report = { version: 1, startedAt, finishedAt: new Date().toISOString(), seed, casesPerFamily: count, corpusSource: corpusPath ?? null, originalCorpusSha256: supplied ? hash(supplied) : null, status: sourceUnchanged && rows.every(r => r.status === 'passed') ? 'passed' : 'failed', sourceUnchanged, sourceFiles: sources, sourceDigest: hash(JSON.stringify(sources)), corpusSha256: hash(corpusText), totalCases: rows.length, passedCases: rows.filter(r => r.status === 'passed').length, checks: rows.reduce((n, r) => n + r.checks, 0), families, rows, scope: 'Six bounded generated adversarial families. Integer/rational literal expectations, input frozen before execution. Not arbitrary lifecycle fuzzing or external custodian reconciliation. Timings are not performance evidence.' };
  writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n'); return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const get = (name: string, fallback: string) => { const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1]; };
  const seed = Number(get('--seed', '6203')), count = Number(get('--cases-per-family', '32')), out = get('--output', `artifacts/foundation-reconciliation-20261201/adversarial-${seed}`);
  const corpus = get('--corpus', '');
  const r = runFoundationAttacks(seed, count, out, corpus || undefined); console.log(JSON.stringify({ status: r.status, seed, cases: r.totalCases, passed: r.passedCases, checks: r.checks, sourceUnchanged: r.sourceUnchanged }));
  if (r.status !== 'passed') process.exitCode = 1;
}
