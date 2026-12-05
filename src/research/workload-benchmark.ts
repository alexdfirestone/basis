import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { Decimal } from 'decimal.js';
import { AccountingEngine } from '../core/engine.js';
import { D } from '../core/money.js';
import type { AccountingEvent, Instrument, PortfolioState, ReportRow } from '../core/types.js';
import { buildWorkload } from '../data/workloads.js';
import type { WorkloadConfig } from '../data/workload-profiles.js';
import { accountingReport, consolidate } from '../reports/reports.js';
import { holdingsReport, type HoldingRow } from '../reports/holdings.js';
import { openTaxLotReport, reconcileTaxLots, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, type OpenTaxLotRow } from '../reports/tax-lots.js';

// The reference must retain more digits than the implementation being graded.
const reportPrecision = D.precision;
const referencePrecision = reportPrecision + 64;
const Wide = Decimal.clone({ precision: referencePrecision, rounding: Decimal.ROUND_HALF_EVEN });
const navRelativeTolerance = new Wide(10).pow(2 - reportPrecision);
const navTolerancePolicy = `(1 + sum(abs(identity terms including reported NAV))) * 1e${2 - reportPrecision} per portfolio; ${referencePrecision}-digit evaluation of ${reportPrecision}-significant-digit report arithmetic`;
const SCALE = 10n ** 18n;
export interface WorkloadWorkerOptions { workload: WorkloadConfig; samples: number; history?: 'full' | 'lots'; batchSize?: number }
export interface ReportMeasurement { firstMs: number; warmSamplesMs: number[]; warmMedianMs: number; maxMs: number; rows: number; digest: string }
export interface WorkloadWorkerResult {
  version: 1; config: WorkloadConfig; history: 'full' | 'lots'; samples: number;
  datasetHash: string; seedHash: string; seedPath: string; digests: Record<string, string>;
  datasetSetupMs: number; constructorMs: number; generationMs: number; accountingMs: number; observationMs: number; ingestionWallMs: number;
  reports: Record<string, ReportMeasurement>; observed: Record<string, unknown>;
  invariants: { quantities: boolean; pendingTrades: boolean; capital: boolean; nav: boolean; navMaxAbsoluteError: string; navMaximumAllowedError: string; navTolerancePolicy: string; holdings: boolean; taxLots: boolean; income: boolean; disposals: boolean; journals: boolean | null; deterministicReports: boolean };
  memory: { before: MemorySample; afterIngestion: MemorySample; afterReports: MemorySample; peakRssMiB: number; heapLimitMiB: number };
  notes: string[];
}
interface MemorySample { rssMiB: number; heapUsedMiB: number; heapTotalMiB: number; externalMiB: number }
function memory(): MemorySample { const m = process.memoryUsage(); return { rssMiB: m.rss / 1024 ** 2, heapUsedMiB: m.heapUsed / 1024 ** 2, heapTotalMiB: m.heapTotal / 1024 ** 2, externalMiB: m.external / 1024 ** 2 }; }
export function median(values: number[]): number {
  if (!values.length || values.some(v => !Number.isFinite(v))) throw new Error('Expected finite nonempty observations');
  const sorted = [...values].sort((a, b) => a - b), at = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2;
}
export function decimalUnits(text: string): bigint {
  if (typeof text !== 'string' || !/^-?\d+(?:\.\d{1,18})?$/.test(text)) throw new Error(`Expected decimal with at most 18 places: ${text}`);
  const negative = text.startsWith('-'), [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const value = BigInt(whole) * SCALE + BigInt(fraction.padEnd(18, '0'));
  return negative ? -value : value;
}
function key(portfolio: string, instrument: string): string { return JSON.stringify([portfolio, instrument]); }
function increment(map: Map<string, number>, value: string): void { map.set(value, (map.get(value) ?? 0) + 1); }
function topShare(map: Map<string, number>, fraction: number): number {
  const values = [...map.values()].sort((a, b) => b - a), total = values.reduce((a, b) => a + b, 0);
  return total ? values.slice(0, Math.max(1, Math.ceil(values.length * fraction))).reduce((a, b) => a + b, 0) / total : 0;
}
function distribution(values: number[]) { const sorted = [...values].sort((a, b) => a - b); return { p50: sorted.length ? median(sorted) : 0, p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] : 0, max: sorted.at(-1) ?? 0 }; }
/** Row framing avoids materializing a second giant JSON string for a report. */
export function digestRows(rows: Iterable<unknown>): string { const hash = createHash('sha256'); for (const row of rows) hash.update(JSON.stringify(row)).update('\n'); return hash.digest('hex'); }
export function verifyNavIdentity(row: ReportRow, state: Pick<PortfolioState, 'contributedCapital' | 'purchasedAccrued'>): { error: string; tolerance: string } {
  const terms = [state.contributedCapital, row.realizedPnl, row.income, row.fees, row.unrealizedPnl, row.accruedIncome, state.purchasedAccrued ?? '0', row.nav].map(value => new Wide(value));
  if (terms.some(value => !value.isFinite())) throw new Error('Nonfinite NAV identity term');
  const expected = terms[0].add(terms[1]).add(terms[2]).sub(terms[3]).add(terms[4]).add(terms[5]).sub(terms[6]);
  const error = expected.sub(terms[7]).abs(), tolerance = terms.reduce((sum, term) => sum.add(term.abs()), new Wide(1)).mul(navRelativeTolerance);
  if (error.gt(tolerance)) throw new Error(`NAV identity failed: ${row.portfolioId}: ${error} exceeds ${tolerance}`);
  return { error: error.toFixed(), tolerance: tolerance.toFixed() };
}

/** Independent share/capital/pending book; it never reads engine state while observing input. */
export class WorkloadObserver {
  readonly portfolios = new Set<string>();
  readonly quantities = new Map<string, bigint>();
  readonly capital = new Map<string, bigint>();
  readonly pending = new Map<string, { portfolioId: string; settlementDate: string; side: 'BUY' | 'SELL' }>();
  readonly income = new Map<string, { amount: bigint; portfolioId: string; instrumentId: string; date: string; type: 'DIVIDEND' | 'COUPON' }>();
  readonly sold = new Map<string, { quantity: bigint; portfolioId: string; instrumentId: string; date: string }>();
  readonly portfolioTrades = new Map<string, number>();
  readonly instrumentTrades = new Map<string, number>();
  readonly dailyTrades = new Map<string, number>();
  readonly eventTypes: Record<string, number> = {};
  readonly assetClassTrades: Record<string, number> = {};
  readonly postOpeningPortfolioTrades = new Map<string, number>();
  readonly postOpeningInstrumentTrades = new Map<string, number>();
  readonly postOpeningDailyTrades = new Map<string, number>();
  readonly postOpeningAssetClassTrades: Record<string, number> = {};
  postOpeningBuys = 0; postOpeningSells = 0; trades = 0;
  buyQuantity = 0n; sellQuantity = 0n; fullLiquidations = 0; partialSales = 0; peakPendingTrades = 0; fractionalTrades = 0;
  firstDate = ''; lastDate = '';
  constructor(readonly instruments: Map<string, Instrument>, readonly openingTrades = 0) {}
  observe(event: AccountingEvent): void {
    if (event.supersedes) throw new Error('Streaming workload evaluator requires economic-order events; revision workloads use the separate replay evaluator');
    if (this.lastDate && event.effectiveDate < this.lastDate) throw new Error('Workload events are out of economic order');
    this.firstDate ||= event.effectiveDate; this.lastDate = event.effectiveDate;
    this.portfolios.add(event.portfolioId);
    this.eventTypes[event.type] = (this.eventTypes[event.type] ?? 0) + 1;
    if (event.type === 'DEPOSIT' || event.type === 'WITHDRAWAL') {
      const amount = decimalUnits(event.amount!); this.capital.set(event.portfolioId, (this.capital.get(event.portfolioId) ?? 0n) + (event.type === 'DEPOSIT' ? amount : -amount));
    } else if (event.type === 'BUY' || event.type === 'SELL') {
      const instrument = this.instruments.get(event.instrumentId!); if (!instrument) throw new Error('Unknown input instrument');
      const quantity = decimalUnits(event.quantity!); if (quantity <= 0n) throw new Error('Nonpositive trade quantity');
      const id = key(event.portfolioId, instrument.id), held = this.quantities.get(id) ?? 0n;
      if (event.type === 'SELL' && quantity > held) throw new Error('Input oversells independent quantity book');
      if (event.type === 'SELL') { this.sellQuantity += quantity; this.sold.set(event.id, { quantity, portfolioId: event.portfolioId, instrumentId: instrument.id, date: event.effectiveDate }); if (quantity === held) this.fullLiquidations++; else this.partialSales++; }
      else this.buyQuantity += quantity;
      this.quantities.set(id, held + (event.type === 'BUY' ? quantity : -quantity));
      if (this.pending.has(event.id)) throw new Error('Duplicate outstanding trade ID');
      this.pending.set(event.id, { portfolioId: event.portfolioId, settlementDate: event.settlementDate!, side: event.type });
      this.peakPendingTrades = Math.max(this.peakPendingTrades, this.pending.size);
      increment(this.portfolioTrades, event.portfolioId); increment(this.instrumentTrades, instrument.id); increment(this.dailyTrades, event.effectiveDate);
      this.assetClassTrades[instrument.assetClass] = (this.assetClassTrades[instrument.assetClass] ?? 0) + 1;
      this.trades++;
      if (this.trades > this.openingTrades) {
        if (event.type === 'BUY') this.postOpeningBuys++; else this.postOpeningSells++;
        increment(this.postOpeningPortfolioTrades, event.portfolioId); increment(this.postOpeningInstrumentTrades, instrument.id); increment(this.postOpeningDailyTrades, event.effectiveDate);
        this.postOpeningAssetClassTrades[instrument.assetClass] = (this.postOpeningAssetClassTrades[instrument.assetClass] ?? 0) + 1;
      }
      if (quantity % SCALE !== 0n) this.fractionalTrades++;
    } else if (event.type === 'SETTLE') {
      const pending = this.pending.get(event.tradeId!);
      if (!pending || pending.portfolioId !== event.portfolioId || pending.settlementDate > event.effectiveDate) throw new Error('Invalid settlement in independent pending book');
      this.pending.delete(event.tradeId!);
    } else if(event.type==='DIVIDEND'||event.type==='COUPON') {
      if (this.income.has(event.id)) throw new Error('Duplicate income event');
      this.income.set(event.id, { amount: decimalUnits(event.amount!), portfolioId: event.portfolioId, instrumentId: event.instrumentId!, date: event.effectiveDate, type: event.type });
    } else throw new Error('Legacy workload oracle does not support '+event.type);
  }
}

function stateDigest(states: PortfolioState[]): string {
  function* rows() {
    for (const state of states) {
      yield ['portfolio', state.portfolioId, state.cash, state.receivable, state.payable, state.contributedCapital, state.realizedPnl, state.income, state.fees, state.purchasedAccrued];
      for (const position of state.positions.values()) {
        yield ['position', state.portfolioId, position.instrumentId, position.quantity, position.realizedPnl, position.income, position.paidCouponDates];
        for (const lot of position.lots) if (decimalUnits(lot.quantity) !== 0n) yield ['lot', state.portfolioId, position.instrumentId, lot];
      }
      for (const row of state.pendingTrades) yield ['pending', state.portfolioId, row];
      for (const row of state.journals) yield ['journal', row];
      for (const row of state.disposals ?? []) yield ['disposal', row];
      for (const row of state.lotIncome ?? []) yield ['income', row];
      for (const row of state.basisAdjustments ?? []) yield ['basis', row];
    }
  }
  return digestRows(rows());
}

export function validateIndependentBook(states: PortfolioState[], observer: WorkloadObserver, history: 'full' | 'lots') {
  let quantities = true, pendingTrades = true, capital = true, income = true, disposals = true, journals = true;
  const stateIds = new Set(states.map(state => state.portfolioId));
  capital &&= stateIds.size === states.length && stateIds.size === observer.portfolios.size && [...observer.portfolios].every(id => stateIds.has(id));
  let pendingCount = 0;
  const seenPositions = new Set<string>(), seenIncome = new Map<string, bigint>(), seenSales = new Map<string, bigint>();
  for (const state of states) {
    let bookIncome = 0n, bookRealized = 0n, purchasedAccrued = 0n;
    capital &&= decimalUnits(state.contributedCapital) === (observer.capital.get(state.portfolioId) ?? 0n);
    for (const position of state.positions.values()) {
      const id = key(state.portfolioId, position.instrumentId); seenPositions.add(id);
      const lots = position.lots.reduce((sum, lot) => sum + decimalUnits(lot.quantity), 0n);
      purchasedAccrued += position.lots.reduce((sum, lot) => sum + decimalUnits(lot.accruedCost ?? '0'), 0n);
      quantities &&= lots === decimalUnits(position.quantity) && lots === (observer.quantities.get(id) ?? 0n);
    }
    let expectedPayable = 0n, expectedReceivable = 0n;
    for (const [id, trade] of state.pendingTrades) {
      pendingCount++; const expected = observer.pending.get(id);
      pendingTrades &&= expected?.portfolioId === state.portfolioId && expected?.side === trade.side && expected?.settlementDate === trade.settlementDate;
      if (trade.side === 'BUY') expectedPayable += decimalUnits(trade.amount); else expectedReceivable += decimalUnits(trade.amount);
    }
    pendingTrades &&= expectedPayable === decimalUnits(state.payable) && expectedReceivable === decimalUnits(state.receivable);
    for (const row of state.lotIncome ?? []) {
      const gross = decimalUnits(row.grossAmount), recovered = decimalUnits(row.recoveredAccrued), earned = decimalUnits(row.earnedIncome);
      const expected = observer.income.get(row.eventId);
      income &&= row.portfolioId === state.portfolioId && expected?.portfolioId === row.portfolioId && expected?.instrumentId === row.instrumentId && expected?.date === row.effectiveDate && expected?.type === row.type;
      income &&= gross - recovered === earned;
      bookIncome += earned;
      seenIncome.set(row.eventId, (seenIncome.get(row.eventId) ?? 0n) + gross);
    }
    for (const row of state.disposals ?? []) {
      const expected = observer.sold.get(row.saleEventId);
      disposals &&= row.portfolioId === state.portfolioId && expected?.portfolioId === row.portfolioId && expected?.instrumentId === row.instrumentId && expected?.date === row.disposedDate;
      disposals &&= decimalUnits(row.proceeds) - decimalUnits(row.cost) === decimalUnits(row.realizedPnl);
      disposals &&= decimalUnits(row.accruedProceeds) - decimalUnits(row.accruedCost) === decimalUnits(row.earnedInterest);
      bookIncome += decimalUnits(row.earnedInterest); bookRealized += decimalUnits(row.realizedPnl);
      seenSales.set(row.saleEventId, (seenSales.get(row.saleEventId) ?? 0n) + decimalUnits(row.quantity));
    }
    income &&= bookIncome === decimalUnits(state.income) && purchasedAccrued === decimalUnits(state.purchasedAccrued ?? '0');
    disposals &&= bookRealized === decimalUnits(state.realizedPnl);
    if (history === 'full') {
      let previous = '', balance = 0n;
      for (const row of state.journals) {
        journals &&= row.portfolioId === state.portfolioId;
        if (row.eventId !== previous) { journals &&= balance === 0n; previous = row.eventId; balance = 0n; }
        balance += decimalUnits(row.debit) - decimalUnits(row.credit);
      }
      journals &&= balance === 0n;
    }
  }
  quantities &&= [...observer.quantities].every(([id, quantity]) => quantity === 0n || seenPositions.has(id));
  pendingTrades &&= pendingCount === observer.pending.size;
  income &&= seenIncome.size === observer.income.size && [...observer.income].every(([id, expected]) => seenIncome.get(id) === expected.amount);
  disposals &&= seenSales.size === observer.sold.size && [...observer.sold].every(([id, expected]) => seenSales.get(id) === expected.quantity);
  if (!quantities || !pendingTrades || !capital || !income || !disposals || !journals) throw new Error(`Independent workload book failed: ${JSON.stringify({ quantities, pendingTrades, capital, income, disposals, journals })}`);
  return { quantities, pendingTrades, capital, income, disposals, journals: history === 'full' ? journals : null };
}

export async function runWorkloadWorker(options: WorkloadWorkerOptions): Promise<WorkloadWorkerResult> {
  if (!Number.isSafeInteger(options.samples) || options.samples < 1 || options.samples > 15) throw new Error('samples must be 1..15');
  const batchSize = options.batchSize ?? 1024;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 16_384) throw new Error('batchSize must be 1..16384');
  const setupStart = performance.now();
  const workload = buildWorkload(options.workload), config = workload.config;
  const datasetSetupMs = performance.now() - setupStart;
  const history = options.history ?? (config.size === 'small' ? 'full' : 'lots');
  if (history !== 'full' && history !== 'lots') throw new Error('Invalid history mode');
  const instruments = new Map(workload.instruments.map(instrument => [instrument.id, instrument]));
  const observer = new WorkloadObserver(instruments, workload.openingTrades), before = memory(), constructorStart = performance.now();
  const engine = new AccountingEngine(workload.instruments, { retainJournals: history === 'full', retainDisposals: true,
    defaultDisposalMethod: config.method === 'POOLED_AVERAGE' ? 'FIFO' : config.method,
    ...(config.method === 'POOLED_AVERAGE' ? { pooledAverageCostBooks: Object.fromEntries(Array.from({ length: config.portfolios }, (_, p) => [`P${p}`, workload.instruments.map(i => i.id)])) } : {}) });
  const constructorMs = performance.now() - constructorStart;
  const input = createHash('sha256').update(JSON.stringify({ config, instruments: workload.instruments, prices: workload.prices, asOf: workload.asOf })).update('\n');
  const iterator = workload.events[Symbol.iterator]();
  let generationMs = 0, accountingMs = 0, observationMs = 0, totalEvents = 0, done = false;
  const wallStart = performance.now();
  while (!done) {
    const events: AccountingEvent[] = [], generated = performance.now();
    for (let i = 0; i < batchSize; i++) { const item = iterator.next(); if (item.done) { done = true; break; } events.push(item.value); }
    generationMs += performance.now() - generated;
    const observed = performance.now();
    for (const event of events) { input.update(JSON.stringify(event)).update('\n'); observer.observe(event); }
    observationMs += performance.now() - observed;
    const applied = performance.now(); for (const event of events) engine.apply(event); accountingMs += performance.now() - applied;
    totalEvents += events.length;
  }
  const ingestionWallMs = performance.now() - wallStart, afterIngestion = memory();
  const datasetHash = input.digest('hex'), states = [...engine.states.values()];
  if ((observer.eventTypes.BUY ?? 0) + (observer.eventTypes.SELL ?? 0) !== config.transactions) throw new Error('Generated trade count differs from requested count');
  if (observer.lastDate > workload.asOf) throw new Error('Future event included after report cutoff');
  const independent = validateIndependentBook(states, observer, history);
  const digests: Record<string, string> = { state: stateDigest(states) }, reports: Record<string, ReportMeasurement> = {};
  function measure<T>(name: string, fn: () => T[], verify?: (rows: T[]) => void): void {
    let firstMs = 0, digest = '', count = 0; const warmSamplesMs: number[] = [];
    for (let sample = 0; sample <= options.samples; sample++) {
      const start = performance.now(); const rows = fn(); const elapsed = performance.now() - start;
      const nextDigest = digestRows(rows);
      if (sample === 0) { firstMs = elapsed; digest = nextDigest; count = rows.length; if (verify) verify(rows); }
      else { if (digest !== nextDigest || rows.length !== count) throw new Error(`Nondeterministic report ${name}`); warmSamplesMs.push(elapsed); }
    }
    reports[name] = { firstMs, warmSamplesMs, warmMedianMs: median(warmSamplesMs), maxMs: Math.max(firstMs, ...warmSamplesMs), rows: count, digest };
    digests[name] = digest;
  }
  let accounting: ReportRow[] = [], maxNavError = new Wide(0), maxNavBound = new Wide(0);
  measure('accounting', () => accountingReport(states, engine.instruments, engine.modules, workload.prices, workload.asOf), rows => {
    accounting = rows;
    for (const row of rows) {
      const state = engine.states.get(row.portfolioId)!;
      const checked = verifyNavIdentity(row, state); maxNavError = Wide.max(maxNavError, checked.error); maxNavBound = Wide.max(maxNavBound, checked.tolerance);
    }
  });
  measure('consolidation', () => [consolidate(accounting)]);
  const holdingIndex = new Map<string, HoldingRow>();
  measure('holdings', () => holdingsReport(states, engine.instruments, engine.modules, workload.prices, workload.asOf), rows => {
    const totals = new Map<string, { cost: InstanceType<typeof D>; market: InstanceType<typeof D>; accrued: InstanceType<typeof D> }>();
    for (const row of rows) {
      const id = key(row.portfolioId, row.instrumentId);
      if (holdingIndex.has(id) || row.quantity===undefined || decimalUnits(row.quantity) !== observer.quantities.get(id)) throw new Error('Holding quantity or uniqueness mismatch');
      holdingIndex.set(id, row);
      const t = totals.get(row.portfolioId) ?? { cost: new D(0), market: new D(0), accrued: new D(0) };
      t.cost = t.cost.add(row.cleanCostBasis); t.market = t.market.add(row.cleanMarketValue); t.accrued = t.accrued.add(row.accruedInterest); totals.set(row.portfolioId, t);
      if (!new D(row.cleanMarketValue).add(row.accruedInterest).eq(row.dirtyMarketValue) || !new D(row.cleanMarketValue).sub(row.cleanCostBasis).eq(row.unrealizedPnl)) throw new Error('Holding valuation identity mismatch');
    }
    for (const row of accounting) {
      const t = totals.get(row.portfolioId) ?? { cost: new D(0), market: new D(0), accrued: new D(0) };
      if (!t.cost.eq(row.costBasis) || !t.market.eq(row.marketValue) || !t.accrued.eq(row.accruedIncome)) throw new Error('Holding accounting reconciliation failed');
    }
  });
  measure('openTaxLots', () => openTaxLotReport(states, engine.instruments, engine.modules, workload.prices, workload.asOf), rows => {
    // Store only per-position aggregates beyond this verification; individual lot report
    // arrays are released after reporting/reconciliation timing completes.
    const totals = new Map<string, { quantity: bigint; cost: Decimal; market: Decimal; accrued: Decimal; count: number }>();
    for (const row of rows) {
      const id = key(row.portfolioId, row.instrumentId), t = totals.get(id) ?? { quantity: 0n, cost: new Wide(0), market: new Wide(0), accrued: new Wide(0), count: 0 };
      t.quantity += decimalUnits(row.remainingQuantity); t.cost = t.cost.add(row.remainingCleanCostBasis); t.market = t.market.add(row.cleanMarketValue); t.accrued = t.accrued.add(row.accruedMarketValue); t.count++; totals.set(id, t);
    }
    if (totals.size !== holdingIndex.size) throw new Error('Lot and holding coverage mismatch');
    for (const [id, h] of holdingIndex) {
      const t = totals.get(id);
      if (!t || h.quantity===undefined || t.quantity !== decimalUnits(h.quantity) || !t.cost.eq(h.cleanCostBasis) || !t.market.eq(h.cleanMarketValue) || !t.accrued.eq(h.accruedInterest) || t.count !== h.openLots) throw new Error('Lot-to-holding reconciliation failed');
    }
    measure('lotReconciliation', () => reconcileTaxLots(rows, accounting), checks => { if (checks.some(row => !row.reconciled)) throw new Error('Tax-lot report reconciliation failed'); });
    holdingIndex.clear();
  });
  measure('disposalTaxLots', () => disposalTaxLotReport(states));
  measure('incomeTaxLots', () => incomeTaxLotReport(states));
  measure('basisAdjustments', () => basisAdjustmentReport(states));
  const lotDepths: number[] = [], openPortfolios = new Set<string>(), openInstruments = new Set<string>(); let positions = 0, storedPositions = 0, openLots = 0, storedLots = 0, journalRows = 0, disposalRows = 0, incomeRows = 0, basisRows = 0;
  for (const state of states) {
    journalRows += state.journals.length; disposalRows += state.disposals?.length ?? 0; incomeRows += state.lotIncome?.length ?? 0; basisRows += state.basisAdjustments?.length ?? 0;
    for (const position of state.positions.values()) {
      storedPositions++;
      storedLots += position.lots.length; const lots = position.lots.filter(lot => decimalUnits(lot.quantity) > 0n).length;
      if (decimalUnits(position.quantity) > 0n) { positions++; openLots += lots; lotDepths.push(lots); openPortfolios.add(state.portfolioId); openInstruments.add(position.instrumentId); }
    }
  }
  const dailyValues = [...observer.dailyTrades.values()], sells = observer.eventTypes.SELL ?? 0;
  const observed = { totalEvents, eventTypes: observer.eventTypes, trades: config.transactions, buyTrades: observer.eventTypes.BUY ?? 0, sellTrades: sells, sellFraction: sells / config.transactions,
    touchedPortfolios: observer.portfolioTrades.size, fundedPortfolios: states.length, touchedInstruments: observer.instrumentTrades.size, declaredInstruments: workload.instruments.length,
    openPortfolios: openPortfolios.size, openInstruments: openInstruments.size, storedPositions, positions, openLots, storedLots, lotDepth: distribution(lotDepths), portfolioActivity: distribution([...observer.portfolioTrades.values()]), instrumentActivity: distribution([...observer.instrumentTrades.values()]),
    portfolioActivityTop10Share: topShare(observer.portfolioTrades, .1), instrumentActivityTop10Share: topShare(observer.instrumentTrades, .1),
    busiestDayShare: dailyValues.length ? Math.max(...dailyValues) / config.transactions : 0, dailyTrades: Object.fromEntries(observer.dailyTrades), tradeDates: observer.dailyTrades.size,
    assetClassTrades: observer.assetClassTrades, fullLiquidations: observer.fullLiquidations, partialSales: observer.partialSales, fractionalTrades: observer.fractionalTrades,
    buyQuantityUnits18: observer.buyQuantity.toString(), sellQuantityUnits18: observer.sellQuantity.toString(), sellToBuyQuantityRatio: observer.buyQuantity ? new D(observer.sellQuantity.toString()).div(observer.buyQuantity.toString()).toNumber() : null,
    pendingTrades: observer.pending.size, peakPendingTrades: observer.peakPendingTrades, firstEventDate: observer.firstDate, lastEventDate: observer.lastDate,
    openingTrades: workload.openingTrades,
    postOpening: { trades: observer.postOpeningBuys + observer.postOpeningSells, buyTrades: observer.postOpeningBuys, sellTrades: observer.postOpeningSells,
      sellFraction: observer.postOpeningBuys + observer.postOpeningSells ? observer.postOpeningSells / (observer.postOpeningBuys + observer.postOpeningSells) : 0,
      portfolioActivityTop10Share: topShare(observer.postOpeningPortfolioTrades, .1), instrumentActivityTop10Share: topShare(observer.postOpeningInstrumentTrades, .1),
      busiestDayShare: observer.postOpeningDailyTrades.size ? Math.max(...observer.postOpeningDailyTrades.values()) / (observer.postOpeningBuys + observer.postOpeningSells) : 0,
      dailyTrades: Object.fromEntries(observer.postOpeningDailyTrades), assetClassTrades: observer.postOpeningAssetClassTrades,
    },
    retained: { journalRows, disposalRows, incomeRows, basisRows },
  };
  return { version: 1, config, history, samples: options.samples, datasetHash, seedHash: createHash('sha256').update(readFileSync(workload.seedPath)).digest('hex'), seedPath: workload.seedPath, digests,
    datasetSetupMs, constructorMs, generationMs, accountingMs, observationMs, ingestionWallMs, reports, observed,
    invariants: { ...independent, nav: true, navMaxAbsoluteError: maxNavError.toFixed(), navMaximumAllowedError: maxNavBound.toFixed(), navTolerancePolicy, holdings: true, taxLots: true, deterministicReports: true },
    memory: { before, afterIngestion, afterReports: memory(), peakRssMiB: process.resourceUsage().maxRSS / 1024, heapLimitMiB: getHeapStatistics().heap_size_limit / 1024 ** 2 },
    notes: [...workload.notes,
      'Dataset setup (seed read, instrument/model/calendar construction) and engine construction are recorded separately. Streaming batches separate generation, independent observation/hash work and engine.apply timing. Inclusive ingestion wall time is retained. No SQLite or HTTP work is included.',
      'Small workloads retain journals and all lot histories; lots mode retains disposal, income and basis history without journal rows.',
      'Report first calls are distinct from configurable warm calls; rows are hashed one at a time outside timing. First is not a cold OS cache guarantee.',
      `Independent BigInt18 quantities, capital, settlement counts, per-sale disposal quantities, per-income gross allocations and journal balances are exact. NAV uses a per-portfolio magnitude-scaled rounding bound for ${reportPrecision}-digit report arithmetic; actual error, bound and policy are recorded.`,
      'Trade quantities mix shares and bond face units: sell-to-buy quantity ratio describes generator activity and is not financial portfolio turnover. No actual firm transaction volume is asserted.',
      'Memory includes engine, generator and independent observation shadow books, retained subledgers and report allocations; peak RSS is not live retained heap and V8 old-space is not an RSS cap.',
    ] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--config');
  if (index < 0 || !process.argv[index + 1]) throw new Error('Usage: workload-benchmark --config <worker JSON>');
  runWorkloadWorker(JSON.parse(readFileSync(process.argv[index + 1], 'utf8'))).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error); process.exitCode = 1; });
}
