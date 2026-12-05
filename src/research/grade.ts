import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { D } from '../core/money.js';
import { AccountingEngine } from '../core/engine.js';
import type { AccountingEvent, Instrument, InstrumentModule, ReportRow } from '../core/types.js';
import { bondModule, equityModule, defaultModules } from '../instruments/index.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, reconcileTaxLots } from '../reports/tax-lots.js';
import { accountingReport, consolidate } from '../reports/reports.js';
import { assetValidationProfiles, verifyValidationRegistry } from '../validation/registry.js';
import { AssetCheckFailure, type AssetCheckResult } from '../validation/checks.js';
import type { Grade } from './runner.js';
import { gradeExpansionModule, expansionResearchClasses } from './expansion-grade.js';

const equity: Instrument = { id: 'E1', name: 'Benchmark equity', assetClass: 'equity', currency: 'USD' };
const bond: Instrument = {
  id: 'B1', name: 'Fixed coupon', assetClass: 'bond', currency: 'USD', couponRate: '0.042875',
  couponFrequency: 2, issueDate: '2012-02-29', maturityDate: '2040-02-29', dayCount: '30/360',
};
const quarterly: Instrument = {
  ...bond, id: 'B2', couponFrequency: 4, issueDate: '2011-06-15', maturityDate: '2041-06-15',
  faceValue: '1000', couponRate: '0.063125', dayCount: 'ACT/365',
};

function outcome(op: () => unknown) {
  try { return { value: op() }; }
  catch (err) { return { error: err instanceof Error ? `${err.name} ${err.message}` : String(err) }; }
}

/** Independent of timing data. Compare exact strings and rejected inputs across each public method. */
function checkContract(candidate: InstrumentModule) {
  const reference = candidate.assetClass === 'bond' ? bondModule : equityModule;
  let checks = 0;
  function compare(label: string, op: (module: InstrumentModule) => unknown) {
    assert.deepStrictEqual(outcome(() => op(candidate)), outcome(() => op(reference)), label);
    checks++;
  }
  const invalid = candidate.assetClass === 'bond' ? [
    { ...bond, couponFrequency: 3 }, { ...bond, issueDate: '2012-02-28' },
    { ...bond, faceValue: '-100' }, { ...bond, couponRate: '-0.01' }, { ...bond, maturityDate: '2041-02-29' },
  ] : [{ ...equity, id: '' }, { ...bond }];
  for (const instrument of invalid) compare(`invalid terms ${checks}`, m => m.validate(Object.freeze(instrument)));
  const valid: Instrument[] = candidate.assetClass === 'bond' ? [
    bond, quarterly, { ...bond, couponFrequency: 1, couponRate: '0' },
    { ...quarterly, couponFrequency: 12, issueDate: '2017-12-31', maturityDate: '2038-12-31', dayCount: '30/360' },
    { ...bond, couponRate: '0.017125000008', faceValue: '37.65', dayCount: 'ACT/365' },
  ] : [equity];
  const dates = ['2012-02-28', '2012-02-29', '2023-02-27', '2023-02-28', '2024-02-28', '2024-02-29',
    '2024-03-01', '2024-03-15', '2024-08-30', '2024-08-31', '2024-09-01', '2039-12-31', '2040-02-29', '2041-06-16'];
  const quantities = ['0', '0.000000000000000001', '1', '17.30625', '9823400.307812'];
  for (const instrument of valid) {
    Object.freeze(instrument);
    compare(`validate ${instrument.id}`, m => m.validate(instrument));
    for (const date of dates) {
      for (const [i, quantity] of quantities.entries()) {
        const price = ['0', '0.00625', '99.9375', '100.001', '147.001230000000000001'][i];
        const label = `${instrument.id} at ${date} quantity ${quantity} price ${price}`;
        compare(`principal ${label}`, m => m.tradePrincipal(instrument, quantity, price));
        compare(`interest ${label}`, m => m.accruedInterest(instrument, quantity, date));
        compare(`market value ${label}`, m => m.marketValue(instrument, quantity, price, date));
      }
    }
    compare('invalid date', m => m.accruedInterest(instrument, '2', '2023-02-29'));
    for (const value of ['-1', '1e2', '0.0000000000000000001']) {
      compare('invalid quantity', m => m.accruedInterest(instrument, value, '2024-02-17'));
      compare('invalid price', m => m.tradePrincipal(instrument, '1', value));
    }
  }
  return checks;
}

const disposalMethods = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as const;
type GradedMethod = typeof disposalMethods[number];

// Sale principal is 1.25 × 98.20. Each policy selects a different clean basis.
const expectedRealized: Record<Exclude<GradedMethod, 'POOLED_AVERAGE'>, string> = {
  FIFO: '0.734375', LIFO: '-3.5', HIFO: '-13.03125', LOFO: '19.625', SPECIFIC: '-4.771875',
};

// Independently calculated with Python Decimal at precision 80 and ROUND_HALF_EVEN
// to 18 places: 1.25*98.2 - round18(((13+i+.375)*97.6125 +
// 2.5*(108.625+82.5+101))*1.25/(13+i+.375+7.5)).
const expectedPooledRealized = ['0.841036676646706587', '0.836160714285714286', '0.831711065573770492', '0.827634162303664921'];

function makeEvents(portfolios: number, method: GradedMethod = 'FIFO'): AccountingEvent[] {
  const events: AccountingEvent[] = [];
  for (let i = 0; i < portfolios; i++) {
    const portfolioId = `P${i}`;
    const add = (key: string, date: string, event: Partial<AccountingEvent> & Pick<AccountingEvent, 'type'>) => {
      events.push({ id: `${portfolioId}-${key}`, portfolioId, effectiveDate: date, recordedAt: `${date}T12:00:00.000Z`, ...event });
    };
    add('fund', '2023-11-28', { type: 'DEPOSIT', amount: '1000000' });
    for (const [id, price] of [['E1', '81.32'], ['B1', '97.6125'], ['B2', '101.75']]) {
      add(id, '2023-11-29', { type: 'BUY', instrumentId: id, price, quantity: `${13+i}.375`, fee: '0.75', settlementDate: '2023-11-30' });
      add(`settle-${id}`, '2023-11-30', { type: 'SETTLE', tradeId: `${portfolioId}-${id}` });
    }
    const quarterlyPayment = new D(`${13 + i}.375`).mul(quarterly.faceValue!).mul(quarterly.couponRate!).div(4).toFixed();
    add('dec-coupon', '2023-12-15', { type: 'COUPON', instrumentId: 'B2', amount: quarterlyPayment });
    add('mar-coupon', '2024-03-15', { type: 'COUPON', instrumentId: 'B2', amount: quarterlyPayment });
    for (const [lot, price, bought, settled] of [
      ['second', '108.625', '2024-01-04', '2024-01-05'], ['third', '82.5', '2024-01-08', '2024-01-09'],
      ['fourth', '101', '2024-01-10', '2024-01-11'],
    ]) {
      add(lot, bought, { type: 'BUY', instrumentId: 'B1', price, quantity: '2.5', settlementDate: settled });
      add(`settle-${lot}`, settled, { type: 'SETTLE', tradeId: `${portfolioId}-${lot}` });
    }
    add('dividend', '2024-01-31', { type: 'DIVIDEND', instrumentId: 'E1', amount: '9.75' });
    const disposal = method === 'SPECIFIC'
      ? { disposalMethod: method, lotSelections: [{ lotId: `${portfolioId}-B1`, quantity: '0.75' }, { lotId: `${portfolioId}-second`, quantity: '0.5' }] }
      : method === 'POOLED_AVERAGE' ? {} : { disposalMethod: method };
    add('sale', '2024-02-01', { type: 'SELL', ...disposal, instrumentId: 'B1', price: '98.2', quantity: '1.25', fee: '0.4', settlementDate: '2024-02-02' });
    add('settle-sale', '2024-02-02', { type: 'SETTLE', tradeId: `${portfolioId}-sale` });
    const coupon = new D(`${19 + i}.625`).mul(100).mul(bond.couponRate!).div(2);
    add('coupon', '2024-02-29', { type: 'COUPON', instrumentId: 'B1', amount: coupon.toFixed() });
  }
  return events;
}

function replayBook(candidate: InstrumentModule, events: AccountingEvent[], asOf: string, method: GradedMethod = 'FIFO') {
  const modules = candidate.assetClass === 'bond' ? [equityModule, candidate] : [candidate, bondModule];
  const pooledAverageCostBooks = method === 'POOLED_AVERAGE' ? Object.fromEntries([...new Set(events.map(event => event.portfolioId))].map(id => [id, ['B1']])) : undefined;
  const engine = new AccountingEngine([equity, bond, quarterly], { modules, ...(pooledAverageCostBooks ? { pooledAverageCostBooks } : {}) });
  engine.replay(events, { asOf });
  return engine;
}

const prices = { E1: '83.72', B1: '98.18', B2: '100.625' };
function report(engine: AccountingEngine, date: string) {
  return accountingReport(engine.states.values(), engine.instruments, engine.modules, prices, date);
}

function taxLotReports(engine: AccountingEngine, asOf: string, portfolioReports: ReportRow[]) {
  const open = openTaxLotReport(engine.states.values(), engine.instruments, engine.modules, prices, asOf);
  const reconciliations = reconcileTaxLots(open, portfolioReports);
  assert.ok(reconciliations.every(row => row.reconciled), `Open tax lots do not reconcile at ${asOf}`);
  return { open, disposals: disposalTaxLotReport(engine.states.values()), income: incomeTaxLotReport(engine.states.values()), basisAdjustments: [...engine.states.values()].flatMap(state => state.basisAdjustments ?? []), reconciliations };
}

function compareBooks(candidate: InstrumentModule) {
  const dates = ['2023-11-29', '2023-12-15', '2024-02-01', '2024-02-28', '2024-02-29', '2024-03-15'];
  let rows = 0;
  for (const method of disposalMethods) {
    const events = makeEvents(4, method);
    for (const date of dates) {
      const expectedEngine = replayBook(bondModule, events, date, method);
      const actualEngine = replayBook(candidate, events, date, method);
      assert.deepStrictEqual(actualEngine.states, expectedEngine.states, `${method} journal, lots and ledger at ${date}`);
      const expected = report(expectedEngine, date), actual = report(actualEngine, date);
      assert.deepStrictEqual(actual, expected, `${method} portfolio reports at ${date}`);
      assert.deepStrictEqual(taxLotReports(actualEngine, date, actual), taxLotReports(expectedEngine, date, expected), `${method} open, disposed and income lot reports at ${date}`);
      assert.deepStrictEqual(consolidate(actual), consolidate(expected), `${method} consolidated report at ${date}`);
      if (date >= '2024-02-01') {
        for (const row of actual) {
          const expectedPnl = method === 'POOLED_AVERAGE' ? expectedPooledRealized[Number(row.portfolioId.slice(1))] : expectedRealized[method];
          assert.equal(row.realizedPnl, expectedPnl, `${method} clean realized P&L for ${row.portfolioId}`);
        }
      }
      rows += actual.length;
    }
  }
  return rows;
}

/** Time a cold replay plus reporting days across the same static ending book. Inputs are prepared outside the timer. */
function measure(candidate: InstrumentModule) {
  const portfolios = 48, days = 32;
  const events = makeEvents(portfolios);
  const dates = Array.from({ length: days }, (_, i) => new Date(Date.UTC(2024, 2, i + 15)).toISOString().slice(0, 10));
  const digest = createHash('sha256');
  const started = performance.now();
  const engine = replayBook(candidate, events, '2024-03-15');
  const reportStarted = performance.now();
  let lastReport: ReportRow[] = [];
  for (const date of dates) {
    lastReport = report(engine, date);
    digest.update(JSON.stringify(lastReport));
  }
  const taxLots = taxLotReports(engine, dates.at(-1)!, lastReport);
  digest.update(JSON.stringify(taxLots));
  const lastNav = consolidate(lastReport).nav;
  const finished = performance.now();
  return {
    metrics: { runtimeMs: finished - started, reportMs: finished - reportStarted, peakRssMb: process.resourceUsage().maxRSS / 1024 },
    details: { portfolios, valuationDays: days, events: events.length, endingOpenLots: taxLots.open.length, endingDisposals: taxLots.disposals.length, endingIncomeRows: taxLots.income.length, lastNav, reportsSha256: digest.digest('hex') },
  };
}

async function loadCandidate(path: string | undefined, assetClass?:string): Promise<InstrumentModule> {
  if (path === '--reference') {
    const reference=defaultModules.find(module=>module.assetClass===(assetClass??'bond'));
    if(!reference)throw new Error('Unknown research asset class');
    return reference;
  }
  if (!path || !isAbsolute(path)) throw new Error('Expected absolute path to compiled candidate module, or --reference');
  const exports = await import(pathToFileURL(path).href);
  const candidate = exports.createCandidate ? exports.createCandidate() : exports.bondCandidate ?? exports.equityCandidate ?? exports.default;
  if (!candidate || !assetValidationProfiles.some(profile=>profile.assetClass===candidate.assetClass)) throw new Error('Expected a registered InstrumentModule export');
  if(assetClass && candidate.assetClass!==assetClass)throw new Error('Candidate asset class differs from requested research cell');
  if(!assetClass && !['equity','bond'].includes(candidate.assetClass))throw new Error('Expanded instrument research requires an explicit --asset cell');
  for (const name of ['validate', 'tradePrincipal', 'accruedInterest', 'marketValue']) {
    if (typeof candidate[name] !== 'function') throw new Error(`Missing method ${name}`);
  }
  return candidate;
}

export const researchValidationSeeds = [419, 99187] as const;
export const researchValidationCasesPerSeed = 3;

/** The performance archive only sees correct:true after independent registered
 * asset checks, differential contracts, and mixed-book reports all pass.
 */
export function gradeModule(candidate: InstrumentModule): Grade {
  if(expansionResearchClasses.some(assetClass=>assetClass===candidate.assetClass))return gradeExpansionModule(candidate);
  const started = performance.now();
  let stage = 'registered-asset-profile';
  let validation: { assetClass: string; profileVersion: number; scope: string[]; unsupported: string[];
    seeds: number[]; casesPerSeed: number; status: 'pending' | 'running' | 'passed' | 'failed'; checks: number;
    runs: Pick<AssetCheckResult, 'seed' | 'cases' | 'checks' | 'inputHash' | 'outputHash' | 'methodCounts' | 'reportRows' | 'scenarios'>[];
  } | undefined;
  try {
    verifyValidationRegistry();
    const profile = assetValidationProfiles.find(profile => profile.assetClass === candidate.assetClass);
    if (!profile) throw new Error(`No independent validation profile for asset class ${String(candidate.assetClass)}`);
    validation = { assetClass: profile.assetClass, profileVersion: profile.version, scope: [...profile.scope], unsupported: [...profile.unsupported],
      seeds: [...researchValidationSeeds], casesPerSeed: researchValidationCasesPerSeed, status: 'pending', checks: 0, runs: [] };
    // Snapshot performance before correctness work inflates process high-water RSS.
    // These measurements never grant eligibility if a later validation phase fails.
    stage = 'timed-report-comparison';
    const { metrics, details } = measure(candidate);
    const referenceDigest = measure(bondModule).details.reportsSha256;
    assert.equal(details.reportsSha256, referenceDigest, 'Timed report digest differs from reference');
    stage = 'independent-asset-validation';
    validation.status = 'running';
    for (const seed of researchValidationSeeds) {
      const checked = profile.check(candidate, { seed, cases: researchValidationCasesPerSeed });
      assert.equal(checked.assetClass, profile.assetClass, 'Validation returned the wrong asset profile');
      assert.equal(checked.seed, seed, 'Validation returned the wrong seed');
      assert.equal(checked.cases, researchValidationCasesPerSeed, 'Validation did not execute the requested case count');
      assert.ok(Number.isSafeInteger(checked.checks) && checked.checks > 0, 'Validation produced no financial assertions');
      assert.match(checked.inputHash, /^[a-f0-9]{64}$/, 'Validation did not record its input digest');
      assert.match(checked.outputHash, /^[a-f0-9]{64}$/, 'Validation did not record its result digest');
      const { cases, checks, inputHash, outputHash, methodCounts, reportRows, scenarios } = checked;
      validation.runs.push({ seed, cases, checks, inputHash, outputHash, methodCounts, reportRows, scenarios });
      validation.checks += checks;
    }
    validation.status = 'passed';
    stage = 'differential-contract';
    const contractChecks = checkContract(candidate);
    stage = 'mixed-book-comparison';
    const comparedPortfolioReports = compareBooks(candidate);
    return { correct: true, metrics, details: { ...details, contractChecks, comparedPortfolioReports, disposalMethods, validation, performanceEligible: true, metricScope: 'Candidate benchmark only; independent correctness checks are outside measured timings.' } };
  } catch (error) {
    if (validation?.status === 'running') validation.status = 'failed';
    const metrics = { runtimeMs: performance.now() - started, peakRssMb: process.resourceUsage().maxRSS / 1024 };
    return { correct: false, metrics, details: { stage, performanceEligible: false, metricScope: 'Failed-grade elapsed time; not accepted performance evidence.', error: error instanceof Error ? error.message.slice(0, 1500) : String(error),
      ...(validation ? { validation } : {}), ...(error instanceof AssetCheckFailure ? { failureKind: 'independent-financial-assertion', reproduction: error.reproduction } : { failureKind: 'contract-or-execution-failure' }) } };
  }
}

async function main() {
  const started = performance.now();
  try {
    console.log(JSON.stringify(gradeModule(await loadCandidate(process.argv[2],process.argv[3]))));
  } catch (error) {
    console.log(JSON.stringify({ correct: false, metrics: { runtimeMs: performance.now() - started, peakRssMb: process.resourceUsage().maxRSS / 1024 },
      details: { stage: 'candidate-load', error: error instanceof Error ? error.message.slice(0, 1500) : String(error) } }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
