import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import type { AccountingEvent, Instrument, PortfolioState } from '../core/types.js';

export type SystemMethod = 'FIFO' | 'LIFO' | 'HIFO' | 'LOFO' | 'SPECIFIC' | 'POOLED_AVERAGE';
export interface SystemProfile { name: string; transactions: number; portfolios: number; instruments: number; retainHistory: boolean; methods: SystemMethod[]; description: string }
export const SYSTEM_PROFILES: Record<string, SystemProfile> = {
  dense: { name: 'dense', transactions: 40_000, portfolios: 2, instruments: 10, retainHistory: false, methods: ['FIFO', 'HIFO'], description: 'Concentrated positions, repeated purchases and disposals, deep surviving lot inventories; generated sale probability 35% where holdings exist.' },
  wide: { name: 'wide', transactions: 15_000, portfolios: 250, instruments: 2_000, retainHistory: false, methods: ['FIFO'], description: 'Wide portfolio/instrument coverage; sparse touches create a buy-heavy workload, not a high-turnover proxy.' },
  history: { name: 'history', transactions: 8_000, portfolios: 10, instruments: 100, retainHistory: true, methods: ['FIFO'], description: 'Retains full journal, disposal, income and basis-adjustment history; includes serialization/digest checks outside timed report kernels.' },
  methods: { name: 'methods', transactions: 1_500, portfolios: 4, instruments: 12, retainHistory: true, methods: ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'], description: 'Small six-method matrix with full history, exact lot/report equivalence and deterministic explicit specific-lot selections.' },
  reports: { name: 'reports', transactions: 100_000, portfolios: 1_000, instruments: 100_000, retainHistory: false, methods: ['FIFO'], description: 'Optional large report-focused workload: 100,000 distinct positions when scale=1 because each initial trade touches a different instrument. All-buy setup isolates broad report aggregation rather than disposal throughput.' },
};
export interface SystemWorkerConfig { moduleRoot: string; dataRoot: string; seedPath: string; profile: SystemProfile; method: SystemMethod; seed: number; samples: number; analyticsCases: number; batchPlan?: BatchPlan; batchTargetMs?: number }
export interface Timing { samplesMs: number[]; p50Ms: number; maxMs: number; firstMs: number; warmP50Ms: number | null; warmMaxMs: number | null;
  measurement?: 'calibration-single-call' | 'fixed-common-batch'; batchIterations?: number; batchElapsedMs?: number[]; warmupMs?: number; belowTargetSamples?: number }
export interface BatchSpecification { iterations: number; estimatedSingleCallMs: number; estimatedBatchMs: number; targetMs: number; capped: boolean }
export type BatchPlan = Record<string, BatchSpecification>;
export interface SystemWorkerResult {
  version: 2; config: SystemWorkerConfig; datasetHash: string; seedHash: string; generationMs: number; accountingMs: number; constructorMs: number;
  reports: Record<string, Timing>; peakRssMb: number; retained: Record<string, number>; eventTypes: Record<string, number>;
  digests: Record<string, string>; numericAnalytics: Record<string, unknown>; invariants: { settled: boolean; quantities: boolean; taxLotsReconciled: boolean };
  notes: string[];
}
function stable(value: unknown): unknown {
  if (value instanceof Map) return [...value.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([k, v]) => [k, stable(v)]);
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Nonfinite report result');
  return value;
}
export function canonicalHash(value: unknown): string { return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
export function timing(samplesMs: number[]): Timing {
  const sorted = [...samplesMs].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  const warm = samplesMs.slice(1).sort((a, b) => a - b), warmMid = Math.floor(warm.length / 2);
  return { samplesMs, p50Ms: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2, maxMs: sorted[sorted.length - 1]!, firstMs: samplesMs[0]!, warmP50Ms: warm.length ? warm.length % 2 ? warm[warmMid]! : (warm[warmMid - 1]! + warm[warmMid]!) / 2 : null, warmMaxMs: warm.length ? warm[warm.length - 1]! : null };
}
/** Only frozen-baseline calibration determines counts; candidates never calibrate their own work. */
export function calibrateReportBatches(reports: Record<string, Timing>, targetMs = 50, maximumIterations = 1024): BatchPlan {
  if (!Number.isFinite(targetMs) || targetMs <= 0 || !Number.isSafeInteger(maximumIterations) || maximumIterations < 1 || maximumIterations > 1024) throw new Error('Invalid batch calibration bounds');
  return Object.fromEntries(Object.entries(reports).map(([name, measurement]) => {
    const duration = measurement.warmP50Ms ?? measurement.p50Ms;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Invalid calibration duration for ${name}`);
    const desired = Math.max(1, Math.ceil(targetMs / duration)), iterations = Math.min(maximumIterations, desired);
    return [name, { iterations, estimatedSingleCallMs: duration, estimatedBatchMs: iterations * duration, targetMs, capped: desired > maximumIterations }];
  }));
}
export async function runSystemWorker(config: SystemWorkerConfig): Promise<SystemWorkerResult> {
  if (!Number.isInteger(config.samples) || config.samples < 1 || config.samples > 30 || !Number.isInteger(config.analyticsCases) || config.analyticsCases < 1 || config.analyticsCases > 10_000) throw new Error('Invalid report sample/case counts');
  const load = (file: string, root = config.moduleRoot) => import(pathToFileURL(resolve(root, file)).href);
  const [{ AccountingEngine }, { D }, reports, lots, generator] = await Promise.all([load('core/engine.js'), load('core/money.js'), load('reports/reports.js'), load('reports/tax-lots.js'), load('data/generator.js', config.dataRoot)]);
  const options = { transactions: config.profile.transactions, portfolios: config.profile.portfolios, instruments: config.profile.instruments, seed: config.seed, seedPath: config.seedPath, bondFraction: .3 };
  const generationStart = performance.now();
  const instruments: Instrument[] = generator.generateInstruments(options), prices = generator.generatePrices(instruments);
  const events: AccountingEvent[] = [...generator.generateEvents(options)];
  const generationMs = performance.now() - generationStart;
  const datasetHash = canonicalHash({ instruments, prices, events, asOf: generator.BENCHMARK_AS_OF });
  const eventTypes: Record<string, number> = {};
  for (const event of events) eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
  const constructorStart = performance.now();
  const engine = new AccountingEngine(instruments, { retainJournals: config.profile.retainHistory, retainDisposals: config.profile.retainHistory,
    defaultDisposalMethod: config.method === 'POOLED_AVERAGE' ? 'FIFO' : config.method,
    ...(config.method === 'POOLED_AVERAGE' ? { pooledAverageCostBooks: Object.fromEntries(Array.from({ length: config.profile.portfolios }, (_, i) => [`P${i}`, instruments.map(x => x.id)])) } : {}) });
  const constructorMs = performance.now() - constructorStart;
  const accountingStart = performance.now();
  const applied = createHash('sha256');
  for (const original of events) {
    let event = original;
    if (config.method === 'SPECIFIC' && event.type === 'SELL') {
      const position = engine.states.get(event.portfolioId).positions.get(event.instrumentId);
      let remaining = new D(event.quantity); const selections = [];
      // The selection policy is part of the benchmark input contract, not module code.
      for (let i = position.lots.length - 1; i >= 0 && remaining.gt(0); i--) {
        const quantity = D.min(remaining, position.lots[i].quantity);
        if (quantity.gt(0)) { selections.push({ lotId: position.lots[i].id, quantity: quantity.toFixed() }); remaining = remaining.sub(quantity); }
      }
      if (!remaining.isZero()) throw new Error('Specific-lot selection has insufficient holdings');
      event = { ...event, disposalMethod: 'SPECIFIC', lotSelections: selections };
      applied.update(JSON.stringify(event.lotSelections));
    }
    engine.apply(event);
  }
  const accountingMs = performance.now() - accountingStart;
  const states = [...engine.states.values()] as PortfolioState[];
  let quantities = true, settled = true;
  const retained = { events: events.length, portfolios: states.length, positions: 0, openLots: 0, storedLots: 0, journalEntries: 0, disposalRows: 0, incomeRows: 0, basisAdjustmentRows: 0, eventFingerprints: engine.seen instanceof Map ? engine.seen.size : -1 };
  for (const state of states) {
    settled &&= state.pendingTrades.size === 0 && new D(state.payable).isZero() && new D(state.receivable).isZero();
    retained.journalEntries += state.journals.length; retained.disposalRows += state.disposals?.length ?? 0; retained.incomeRows += state.lotIncome?.length ?? 0; retained.basisAdjustmentRows += state.basisAdjustments?.length ?? 0;
    for (const position of state.positions.values()) {
      retained.positions++; retained.storedLots += position.lots.length;
      const open = position.lots.filter(lot => new D(lot.quantity).gt(0)); retained.openLots += open.length;
      quantities &&= open.reduce((q, lot) => q.add(lot.quantity), new D(0)).eq(position.quantity);
    }
  }
  const digests: Record<string, string> = { specificSelections: applied.digest('hex') };
  // Closed zero-quantity lot tombstones are an internal representation choice.
  digests.state = canonicalHash(states.map(state => ({ portfolioId: state.portfolioId, cash: state.cash, payable: state.payable, receivable: state.receivable, contributedCapital: state.contributedCapital, realizedPnl: state.realizedPnl, income: state.income, fees: state.fees, purchasedAccrued: state.purchasedAccrued,
    journals: state.journals, disposals: state.disposals, lotIncome: state.lotIncome, basisAdjustments: state.basisAdjustments, pendingTrades: state.pendingTrades,
    positions: new Map([...state.positions].map(([id, position]) => [id, { instrumentId: position.instrumentId, quantity: position.quantity, realizedPnl: position.realizedPnl, income: position.income, paidCouponDates: position.paidCouponDates,
      lots: position.lots.filter(lot => new D(lot.quantity).gt(0)).map(lot => ({ id: lot.id, quantity: lot.quantity, cost: lot.cost, acquiredDate: lot.acquiredDate, accruedCost: lot.accruedCost, originalQuantity: lot.originalQuantity, originalCost: lot.originalCost, originalAccruedCost: lot.originalAccruedCost, acquisitionFees: lot.acquisitionFees, remainingAcquisitionFees: lot.remainingAcquisitionFees, income: lot.income })) }])) })));
  const timings: Record<string, Timing> = {};
  function measure<T>(name: string, fn: () => T, exact = true): T {
    if (config.batchPlan) {
      const specification = config.batchPlan[name];
      if (!specification || !Number.isSafeInteger(specification.iterations) || specification.iterations < 1 || specification.iterations > 1024) throw new Error(`Missing/invalid common batch specification for ${name}`);
      const count = specification.iterations;
      const firstStart = performance.now(); let result = fn(); const firstMs = performance.now() - firstStart;
      const firstHash = canonicalHash(result), batchElapsedMs: number[] = [];
      // A fixed common warm-up batch precedes measurement on both implementations.
      const warmupStart = performance.now(); for (let iteration = 0; iteration < count; iteration++) result = fn(); const warmupMs = performance.now() - warmupStart;
      if (canonicalHash(result) !== firstHash) throw new Error(`Nondeterministic warmup report ${name}`);
      for (let sample = 0; sample < config.samples; sample++) {
        const start = performance.now(); for (let iteration = 0; iteration < count; iteration++) result = fn();
        batchElapsedMs.push(performance.now() - start);
        if (canonicalHash(result) !== firstHash) throw new Error(`Nondeterministic report ${name}`);
      }
      const summary = timing(batchElapsedMs.map(duration => duration / count));
      timings[name] = { ...summary, firstMs, warmP50Ms: summary.p50Ms, warmMaxMs: summary.maxMs, measurement: 'fixed-common-batch', batchIterations: count, batchElapsedMs, warmupMs, belowTargetSamples: batchElapsedMs.filter(duration => duration < specification.targetMs).length };
      if (exact) digests[name] = firstHash; return result;
    }
    const samples: number[] = []; let result!: T; let firstHash: string | undefined;
    for (let i = 0; i < config.samples; i++) {
      const start = performance.now(); result = fn(); samples.push(performance.now() - start);
      const digest = canonicalHash(result);
      if (firstHash !== undefined && digest !== firstHash) throw new Error(`Nondeterministic report ${name}`);
      firstHash = digest;
    }
    timings[name] = { ...timing(samples), measurement: 'calibration-single-call' }; if (exact) digests[name] = firstHash!; return result;
  }
  const accounting = measure('accounting', () => reports.accountingReport(states, engine.instruments, engine.modules, prices, generator.BENCHMARK_AS_OF));
  measure('consolidation', () => reports.consolidate(accounting));
  const openLots = measure('openTaxLots', () => lots.openTaxLotReport(states, engine.instruments, engine.modules, prices, generator.BENCHMARK_AS_OF));
  const reconciliation = measure('lotReconciliation', () => lots.reconcileTaxLots(openLots, accounting));
  measure('disposalTaxLots', () => lots.disposalTaxLotReport(states));
  measure('incomeTaxLots', () => lots.incomeTaxLotReport(states));
  measure('basisAdjustments', () => lots.basisAdjustmentReport(states));
  const cases = Array.from({ length: config.analyticsCases }, (_, index) => index);
  measure('timeWeightedReturn', () => cases.map(index => reports.timeWeightedReturn(Array.from({ length: 24 }, (_, period) => ({ openingNav: String(100_000 + index * 100 + period * 500), closingNav: String(100_700 + index * 100 + period * 500), externalFlowAtEnd: '200' })))));
  const numericAnalytics: Record<string, unknown> = {};
  numericAnalytics.moneyWeightedReturn = measure('moneyWeightedReturn', () => cases.map(index => reports.moneyWeightedReturn([{ date: '2024-01-01', amount: -100_000 - index }, { date: '2024-07-01', amount: -2_000 }, { date: '2025-01-01', amount: 111_000 + index } ])), false);
  numericAnalytics.attribution = measure('attribution', () => cases.map(index => reports.brinsonFachler([{ portfolioWeight: .6, benchmarkWeight: .5, portfolioReturn: .1 + index / 1e6, benchmarkReturn: .08 }, { portfolioWeight: .4, benchmarkWeight: .5, portfolioReturn: .03, benchmarkReturn: .04 }])), false);
  numericAnalytics.bondAnalytics = measure('bondAnalytics', () => cases.map(index => reports.bondAnalytics(Array.from({ length: 20 }, (_, period) => ({ years: (period + 1) / 2, amount: period === 19 ? 102.5 : 2.5 })), .03 + index / 1e6)), false);
  const taxLotsReconciled = reconciliation.every((row: { reconciled: boolean }) => row.reconciled);
  if (!quantities || !settled || !taxLotsReconciled) throw new Error('Accounting invariants failed');
  return { version: 2, config, datasetHash, seedHash: createHash('sha256').update(readFileSync(config.seedPath)).digest('hex'), generationMs, accountingMs, constructorMs, reports: timings,
    peakRssMb: process.resourceUsage().maxRSS / 1024, retained, eventTypes, digests, numericAnalytics,
    invariants: { quantities, settled, taxLotsReconciled }, notes: [
      'Generation materializes the same frozen-generator inputs before timing accounting; peak RSS includes inputs, reports, digests and accounting state.',
      'Accounting timing includes specific-lot selection preparation and hashing when SPECIFIC is selected; other report/hash serialization is outside accounting/report timings.',
      config.batchPlan ? 'Protocol v2: first observed report call is separate; measured samples are common-count warmed batches normalized per call. Counts derive only from frozen-baseline calibration. Raw batch durations and caps remain visible.' : 'Protocol v2 calibration only: single-call samples choose fixed common batch counts; calibration timings are excluded from before/after comparisons.',
      'Report digests check the first result, the fixed warm-up batch final result and every measured batch final result outside timing. Intermediate results are not hashed; this is reviewed deterministic code, not an adversarial execution grader.',
      'TWR/XIRR/attribution/bond analytics measure valid standalone analytic kernels on deterministic synthetic inputs, not a complete performance-history pipeline.',
      'Income/basis report row counts may be zero. Lifecycle fixtures are independently verified elsewhere; public holdings seeds are not real transaction histories.',
    ] };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--config');
  if (index < 0 || !process.argv[index + 1]) throw new Error('Usage: system-benchmark --config <worker-config.json>');
  runSystemWorker(JSON.parse(readFileSync(process.argv[index + 1], 'utf8'))).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error); process.exitCode = 1; });
}
