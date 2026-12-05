import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Decimal } from 'decimal.js';
import { performanceBooks, performanceSizes, performanceShapes, type PerformanceSize } from '../data/performance-workloads.js';
import { timeWeightedReturn, moneyWeightedReturn } from '../reports/reports.js';

const Wide = Decimal.clone({precision: 72});
function sourceHashes() {
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const modules = ['research/performance-workloads', 'data/performance-workloads', 'reports/reports', 'core/money'];
  return Object.fromEntries(modules.map(name => {
    const relativePath = name + extension;
    const bytes = readFileSync(fileURLToPath(new URL('../' + relativePath, import.meta.url)));
    return [relativePath, createHash('sha256').update(bytes).digest('hex')];
  }));
}

function metrics() {
  return {books: 0, periods: 0, cashFlows: 0, maxTwrError: 0, maxXirrError: 0};
}

export function runPerformanceWorkload(size: PerformanceSize, seed = 419) {
  const startedAt = new Date().toISOString(), start = performance.now();
  const sources = sourceHashes();
  const inputs = createHash('sha256'), results = createHash('sha256');
  const totals = metrics();
  const byShape = Object.fromEntries(performanceShapes.map(shape => [shape, metrics()]));
  const kernelMs = {firstPass: {twr: 0, xirr: 0}, immediateRepeat: {twr: 0, xirr: 0}};
  let failure: {message: string; book: number | null; shape: string | null; stage: string} | null = null;
  let bookId: number | null = null, shape: string | null = null, stage = 'generation';
  try {
    for (const book of performanceBooks(size, seed)) {
      bookId = book.id;
      shape = book.shape;
      stage = 'hashInputs';
      inputs.update(JSON.stringify(book) + '\n');
      for (const pass of ['firstPass', 'immediateRepeat'] as const) {
        stage = pass + '.twr';
        const twrStart = performance.now();
        const twr = timeWeightedReturn(book.periods);
        kernelMs[pass].twr += performance.now() - twrStart;
        stage = pass + '.xirr';
        const xirrStart = performance.now();
        const xirr = moneyWeightedReturn(book.flows, -0.25, 0.5);
        kernelMs[pass].xirr += performance.now() - xirrStart;
        stage = pass + '.oracle';
        const twrError = new Wide(twr).minus(book.expectedTwr).abs().toNumber();
        const xirrError = Math.abs(xirr - book.annualRate);
        for (const summary of [totals, byShape[shape]]) {
          summary.maxTwrError = Math.max(summary.maxTwrError, twrError);
          summary.maxXirrError = Math.max(summary.maxXirrError, xirrError);
        }
        if (!(twrError <= 1e-28 && xirrError <= 1e-11)) {
          throw new Error(`TWR actual ${twr}, expected ${book.expectedTwr}; XIRR actual ${xirr}, expected ${book.annualRate}`);
        }
        results.update(JSON.stringify([book.id, pass, twr, xirr]) + '\n');
      }
      for (const summary of [totals, byShape[shape]]) {
        summary.books++;
        summary.periods += book.periods.length;
        summary.cashFlows += book.flows.length;
      }
      bookId = null;
      shape = null;
      stage = 'generation';
    }
  } catch (error) {
    failure = {message: error instanceof Error ? error.message : String(error), book: bookId, shape, stage};
  }
  const createdAt = new Date().toISOString();
  return {dataset: 'Standalone hypothetical valuation histories and separate investor cash flows', size, seed,
    status: failure ? 'failed' : 'passed', failure, startedAt, createdAt, elapsedMs: performance.now() - start,
    timingScope: 'Elapsed time covers source hashing, generation, kernel calls, oracle checks and digest updates through completion or failure. Kernel times cover only successful calls. Process peak RSS includes startup.',
    peakRssKiB: process.resourceUsage().maxRSS, sources, dimensions: performanceSizes[size], ...totals, byShape,
    inputSha256: inputs.digest('hex'), outputSha256: results.digest('hex'), kernelMs, node: process.version};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const size = (process.argv[2] ?? 'small') as PerformanceSize;
  const seed = Number(process.argv[3] ?? 419);
  const path = process.argv[4] ?? `artifacts/workloads/performance-${size}-${seed}.json`;
  const report = runPerformanceWorkload(size, seed);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  console.log(path);
  if (report.status === 'failed') {
    console.error(report.failure);
    process.exitCode = 1;
  }
}
