import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus, totalmem } from 'node:os';
import { SYSTEM_PROFILES, canonicalHash, timing, calibrateReportBatches, type BatchPlan, type SystemMethod, type SystemProfile, type SystemWorkerConfig, type SystemWorkerResult } from './system-benchmark.js';

export const DEFAULT_SYSTEM_GATE_METRICS = ['accountingMs', 'reports.accounting', 'reports.consolidation', 'reports.openTaxLots', 'reports.lotReconciliation', 'reports.disposalTaxLots', 'reports.incomeTaxLots', 'reports.basisAdjustments', 'reports.timeWeightedReturn', 'reports.moneyWeightedReturn', 'reports.attribution', 'reports.bondAnalytics'];

export interface SystemExperimentOptions {
  baseline: string; current: string; output: string; seedPath: string; profiles: string[];
  repeats: number; seed: number; samples: number; analyticsCases: number; scale: number;
  timeoutMs: number; heapMb: number; regressionLimit: number; gateMetrics: string[];
  maxRuntimeMs: number; candidateLabel: string;
  batchTargetMs?: number; methodsTransactions?: number;
}
interface Pair { profile: string; method: SystemMethod; repeat: number; order: string[]; baseline: SystemWorkerResult; current: SystemWorkerResult; equivalent: boolean; differences: string[] }
interface Summary { profile: string; method: SystemMethod; metric: string; baselineMedian: number; currentMedian: number; pairedRatios: number[]; pairedRatioMedian: number; speedup: number; gated: boolean; gateSkipReason?: string; regression: boolean }
function rng(seed: number): () => number { let state = seed >>> 0; return () => { state += 0x6d2b79f5; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
async function hashTree(root: string): Promise<{ digest: string; files: Record<string, string> }> {
  const files: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name), info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else if (name.endsWith('.js') || name.endsWith('.json')) files[relative(root, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  }
  await walk(root); if (!Object.keys(files).length) throw new Error(`No compiled sources under ${root}`);
  return { digest: canonicalHash(files), files };
}
function numericDifferences(left: unknown, right: unknown, path = 'analytics', out: string[] = []): string[] {
  if (typeof left === 'number' && typeof right === 'number') {
    // Annual returns, attribution effects and bond measures use double precision.
    const tolerance = 1e-10 + 1e-9 * Math.max(Math.abs(left), Math.abs(right));
    if (!Number.isFinite(left) || !Number.isFinite(right) || Math.abs(left - right) > tolerance) out.push(`${path}: ${left} vs ${right} (tolerance ${tolerance})`);
  } else if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) out.push(`${path}: array length mismatch`);
    else left.forEach((value, index) => numericDifferences(value, right[index], `${path}[${index}]`, out));
  } else if (left && right && typeof left === 'object' && typeof right === 'object') {
    const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
    if (Object.keys(a).sort().join('|') !== Object.keys(b).sort().join('|')) out.push(`${path}: key mismatch`);
    else for (const key of Object.keys(a)) numericDifferences(a[key], b[key], `${path}.${key}`, out);
  } else if (left !== right) out.push(`${path}: type/value mismatch`);
  return out;
}
export function compareSystemResults(baseline: SystemWorkerResult, current: SystemWorkerResult): string[] {
  const errors: string[] = [];
  if (canonicalHash(baseline.config.batchPlan ?? {}) !== canonicalHash(current.config.batchPlan ?? {})) errors.push('Common report batch plan mismatch');
  for (const name of Object.keys(baseline.reports)) {
    if (baseline.reports[name]?.batchIterations !== current.reports[name]?.batchIterations || baseline.reports[name]?.measurement !== current.reports[name]?.measurement) errors.push(`Measurement protocol mismatch: ${name}`);
    for (const result of [baseline, current]) if (result.config.batchPlan && (result.reports[name]?.batchIterations !== result.config.batchPlan[name]?.iterations || result.reports[name]?.measurement !== 'fixed-common-batch')) errors.push(`Measured batch does not match configured plan: ${name}`);
  }
  if (baseline.datasetHash !== current.datasetHash || baseline.seedHash !== current.seedHash) errors.push('Input dataset/seed mismatch');
  const names = new Set([...Object.keys(baseline.digests), ...Object.keys(current.digests)]);
  for (const name of names) if (baseline.digests[name] !== current.digests[name]) errors.push(`Exact digest mismatch: ${name}`);
  if (!Object.values(baseline.invariants).every(Boolean) || !Object.values(current.invariants).every(Boolean)) errors.push('Accounting invariants failed');
  return numericDifferences(baseline.numericAnalytics, current.numericAnalytics, 'analytics', errors);
}
function metrics(result: SystemWorkerResult): Record<string, number> {
  return { generationMs: result.generationMs, constructorMs: result.constructorMs, accountingMs: result.accountingMs, peakRssMb: result.peakRssMb,
    ...Object.fromEntries(Object.entries(result.reports).map(([name, value]) => [`reports.${name}`, value.p50Ms])),
    ...Object.fromEntries(Object.entries(result.reports).map(([name, value]) => [`reportsFirst.${name}`, value.firstMs])),
    ...Object.fromEntries(Object.entries(result.reports).filter(([, value]) => value.warmP50Ms !== null).map(([name, value]) => [`reportsWarm.${name}`, value.warmP50Ms!])),
    ...Object.fromEntries(Object.entries(result.reports).map(([name, value]) => [`reportsMax.${name}`, value.maxMs])) };
}
async function worker(config: SystemWorkerConfig, directory: string, options: SystemExperimentOptions): Promise<SystemWorkerResult> {
  const path = join(directory, `worker-${randomUUID()}.json`); await writeFile(path, JSON.stringify(config));
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'system-benchmark.js');
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${options.heapMb}`, workerPath, '--config', path], {
      cwd: process.cwd(), env: { TZ: 'UTC', LANG: 'C.UTF-8', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', failure: Error | undefined, bytes = 0;
    const timeout = setTimeout(() => { failure = new Error(`Worker exceeded ${options.timeoutMs}ms`); child.kill('SIGKILL'); }, options.timeoutMs);
    child.stdout.on('data', (data: Buffer) => { bytes += data.length; if (bytes > 16 * 1024 ** 2) { failure = new Error('Worker output cap exceeded'); child.kill('SIGKILL'); } else stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(-16_384); });
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure || code !== 0) { reject(failure ?? new Error(`Worker exited ${code}: ${stderr}`)); return; }
      try {
        const result = JSON.parse(stdout.trim()) as SystemWorkerResult;
        if (result.version !== 2 || !result.digests || !result.reports || !(result.accountingMs > 0) || !(result.peakRssMb > 0)) throw new Error('Invalid worker result');
        accept(result);
      } catch (error) { reject(new Error(`Worker did not emit a valid result: ${String(error)} ${stderr}`)); }
    });
  });
}
export async function runSystemExperiment(options: SystemExperimentOptions): Promise<Record<string, unknown>> {
  for (const field of ['repeats', 'samples', 'analyticsCases', 'heapMb', 'timeoutMs', 'maxRuntimeMs'] as const) if (!Number.isSafeInteger(options[field]) || options[field] <= 0) throw new Error(`Invalid ${field}`);
  if (!Number.isSafeInteger(options.seed) || !options.profiles.length || !options.gateMetrics.length) throw new Error('A deterministic integer seed, profiles and explicit gate metrics are required');
  if (!Number.isFinite(options.regressionLimit) || options.regressionLimit <= 1 || !Number.isFinite(options.scale) || options.scale <= 0 || options.repeats > 30) throw new Error('Invalid regression limit, scale, or repetitions');
  const batchTargetMs = options.batchTargetMs ?? 50;
  if (!Number.isFinite(batchTargetMs) || batchTargetMs <= 0 || batchTargetMs > 1000 || options.methodsTransactions !== undefined && (!Number.isSafeInteger(options.methodsTransactions) || options.methodsTransactions < 1)) throw new Error('Invalid batch target or methods transaction override');
  const profileList: SystemProfile[] = options.profiles.map(name => { const profile = SYSTEM_PROFILES[name]; if (!profile) throw new Error(`Unknown profile ${name}`); return { ...profile, transactions: name === 'methods' && options.methodsTransactions !== undefined ? options.methodsTransactions : Math.max(1, Math.round(profile.transactions * options.scale)) }; });
  const baselineRoot = resolve(options.baseline), currentRoot = resolve(options.current);
  const harnessRoot = dirname(fileURLToPath(import.meta.url));
  const sources = { baseline: await hashTree(baselineRoot), current: await hashTree(currentRoot), harness: await hashTree(harnessRoot), seed: createHash('sha256').update(await readFile(options.seedPath)).digest('hex') };
  const directory = `${resolve(options.output)}.workers`; await mkdir(directory, { recursive: true }); await mkdir(dirname(resolve(options.output)), { recursive: true });
  const random = rng(options.seed), pairs: Pair[] = [], start = performance.now();
  const calibrations: { profile: string; method: SystemMethod; baselineSourceHash: string; result: SystemWorkerResult; batchPlan: BatchPlan }[] = [];
  let status = 'complete', error: string | undefined;
  try {
    outer: for (const profile of profileList) for (const method of profile.methods) {
      if (performance.now() - start + 3 * options.timeoutMs > options.maxRuntimeMs) { status = 'budget-exhausted'; break outer; }
      process.stderr.write(`${profile.name}/${method}: frozen-baseline report calibration\n`);
      const calibration = await worker({ moduleRoot: baselineRoot, dataRoot: baselineRoot, seedPath: resolve(options.seedPath), profile, method, seed: options.seed, samples: Math.max(5, options.samples), analyticsCases: options.analyticsCases }, directory, options);
      const batchPlan = calibrateReportBatches(calibration.reports, batchTargetMs);
      calibrations.push({ profile: profile.name, method, baselineSourceHash: sources.baseline.digest, result: calibration, batchPlan });
      await writeFile(join(directory, `calibration-${profile.name}-${method}.json`), JSON.stringify(calibrations[calibrations.length - 1], null, 2));
      for (let repeat = 0; repeat < options.repeats; repeat++) {
      if (performance.now() - start + 2 * options.timeoutMs > options.maxRuntimeMs) { status = 'budget-exhausted'; break outer; }
      const order: ('baseline' | 'current')[] = random() < .5 ? ['baseline', 'current'] : ['current', 'baseline'];
      const results: Partial<Record<'baseline' | 'current', SystemWorkerResult>> = {};
      for (const side of order) {
        process.stderr.write(`${profile.name}/${method} pair ${repeat + 1}/${options.repeats}: ${side}\n`);
        results[side] = await worker({ moduleRoot: side === 'baseline' ? baselineRoot : currentRoot, dataRoot: baselineRoot, seedPath: resolve(options.seedPath), profile, method, seed: options.seed, samples: options.samples, analyticsCases: options.analyticsCases, batchPlan, batchTargetMs }, directory, options);
      }
      const differences = compareSystemResults(results.baseline!, results.current!);
      if (options.gateMetrics.some(name => !(name in metrics(results.baseline!)))) throw new Error('Unknown performance gate metric');
      pairs.push({ profile: profile.name, method, repeat, order, baseline: results.baseline!, current: results.current!, equivalent: differences.length === 0, differences });
      // Durable checkpoint of every completed pair; unfinished/failed experiments are never silently discarded.
      await writeFile(join(directory, `pair-${profile.name}-${method}-${repeat}.json`), JSON.stringify(pairs[pairs.length - 1], null, 2));
      const hashesNow = { baseline: (await hashTree(baselineRoot)).digest, current: (await hashTree(currentRoot)).digest, harness: (await hashTree(harnessRoot)).digest, seed: createHash('sha256').update(await readFile(options.seedPath)).digest('hex') };
      if (hashesNow.baseline !== sources.baseline.digest || hashesNow.current !== sources.current.digest || hashesNow.harness !== sources.harness.digest || hashesNow.seed !== sources.seed) throw new Error('Sources, harness or seed changed during experiment');
      if (differences.length) { status = 'correctness-failed'; break outer; }
      }
    }
  } catch (cause) { status = 'failed'; error = cause instanceof Error ? cause.message : String(cause); }
  const summaries: Summary[] = [];
  for (const profile of profileList) for (const method of profile.methods) {
    const group = pairs.filter(pair => pair.profile === profile.name && pair.method === method);
    if (!group.length) continue;
    for (const key of Object.keys(metrics(group[0]!.baseline))) {
      const baseline = group.map(pair => metrics(pair.baseline)[key]!), current = group.map(pair => metrics(pair.current)[key]!);
      const ratios = baseline.map((value, index) => current[index]! / value), pairedRatioMedian = timing(ratios).p50Ms;
      const historyCount = key.endsWith('.incomeTaxLots') ? 'incomeRows' : key.endsWith('.basisAdjustments') ? 'basisAdjustmentRows' : key.endsWith('.disposalTaxLots') ? 'disposalRows' : undefined;
      const emptyHistory = historyCount !== undefined && group.every(pair => pair.baseline.retained[historyCount] === 0 && pair.current.retained[historyCount] === 0);
      const gateSkipReason = options.gateMetrics.includes(key) && emptyHistory ? `No retained ${historyCount}; empty history getter is measured but does not exercise report work` : undefined;
      const gated = options.gateMetrics.includes(key) && !emptyHistory;
      const regression = gated && group.length >= 3 && pairedRatioMedian > options.regressionLimit && ratios.filter(ratio => ratio > options.regressionLimit).length >= Math.ceil(group.length * 2 / 3);
      summaries.push({ profile: profile.name, method, metric: key, baselineMedian: timing(baseline).p50Ms, currentMedian: timing(current).p50Ms, pairedRatios: ratios, pairedRatioMedian, speedup: 1 / pairedRatioMedian, gated, gateSkipReason, regression });
    }
  }
  const completed = status === 'complete';
  const manifest = { version: 2, measurementProtocol: 'frozen-baseline-common-batches-v2', id: randomUUID(), createdAt: new Date().toISOString(), candidateLabel: options.candidateLabel, status, error, elapsedMs: performance.now() - start,
    options: { ...options, batchTargetMs }, profiles: profileList, sources, calibrations, pairs, summaries,
    correctnessPassed: completed && pairs.every(pair => pair.equivalent), performanceGate: { assessable: completed && options.repeats >= 3, passed: completed && options.repeats >= 3 && !summaries.some(summary => summary.regression), regressionLimit: options.regressionLimit, gateMetrics: options.gateMetrics, regressions: summaries.filter(summary => summary.regression) },
    environment: { node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryMb: totalmem() / 1024 ** 2 },
    notes: ['Reviewed baseline/current code only; this worker launcher is not an untrusted-code sandbox.', 'Protocol v2: discarded frozen-baseline calibration determines identical report call counts for both implementations. Warm normalized batches are gated; the first observed call is separate. No calibration sample enters a performance comparison.', 'Accounting, lot and retained-history digests must match exactly. Analytic doubles use absolute 1e-10 + relative 1e-9 tolerance.', 'Exact comparison is to a frozen reference, not an independent oracle; independent test suites remain required.', 'Regression gate uses paired ratios, requires at least three pairs and two-thirds agreement. It is a heuristic, not a confidence interval.', 'No absolute machine-specific speed threshold. Gate metrics and permitted relative regression are recorded configuration.', 'Empty income/disposal/basis history getters are measured and explicitly marked skipped; nonempty retained histories are gated by default.', 'Only completed experiments can pass. Frozen generator inputs are identical on both sides.'] };
  await writeFile(resolve(options.output), JSON.stringify(manifest, null, 2) + '\n'); return manifest;
}
/** Evaluate prebuilt, reviewed proposals against one immutable oracle. Does not invent model calls or lineage. */
export async function runSystemSequence(options: SystemExperimentOptions, variants: { label: string; path: string }[], minimumImprovement = .03): Promise<Record<string, unknown>> {
  if (!variants.length || variants.some(variant => !variant.label || !variant.path) || minimumImprovement < 0 || minimumImprovement >= 1) throw new Error('Invalid candidate sequence');
  const start = performance.now(), entries: Record<string, unknown>[] = [];
  const output = resolve(options.output), directory = `${output}.sequence`; await mkdir(directory, { recursive: true });
  let winner = { label: 'frozen-baseline', path: options.baseline, objective: 1 }, stop = 'complete';
  for (let index = 0; index < variants.length; index++) {
    const variant = variants[index]!, remaining = Math.floor(options.maxRuntimeMs - (performance.now() - start));
    if (remaining < 2 * options.timeoutMs) { stop = 'budget-exhausted'; break; }
    const manifestPath = join(directory, `variant-${index}.json`);
    const manifest = await runSystemExperiment({ ...options, current: variant.path, candidateLabel: variant.label, output: manifestPath, maxRuntimeMs: remaining });
    const selected = (manifest.summaries as Summary[]).filter(summary => summary.gated);
    const objective = selected.length ? Math.exp(selected.reduce((sum, summary) => sum + Math.log(summary.pairedRatioMedian), 0) / selected.length) : Infinity;
    const gate = manifest.performanceGate as { assessable: boolean; passed: boolean };
    const accepted = Boolean(manifest.correctnessPassed) && gate.assessable && gate.passed && objective < winner.objective * (1 - minimumImprovement);
    const previousWinner = winner.label;
    if (accepted) winner = { label: variant.label, path: variant.path, objective };
    entries.push({ variant, manifestPath, status: manifest.status, correctnessPassed: manifest.correctnessPassed, performanceGate: gate, objective: Number.isFinite(objective) ? objective : null, accepted, previousWinner, selectedWinner: winner.label });
    await writeFile(output, JSON.stringify({ version: 1, status: 'running', elapsedMs: performance.now() - start, winner, minimumImprovement, entries }, null, 2));
  }
  const result = { version: 1, status: stop, elapsedMs: performance.now() - start, winner, minimumImprovement, entries,
    notes: ['Bounded sequential selection over prebuilt reviewed candidates, not an autonomous model-generation claim.', 'All correctness and paired-performance comparisons retain the same frozen baseline.', 'Selection objective is the geometric mean of current/reference paired median ratios for explicitly gated metrics; admission requires all regression gates and relative improvement over the incumbent.', 'No automatic file edits, deployment or source promotion. Winner is a recorded recommendation.'] };
  await writeFile(output, JSON.stringify(result, null, 2) + '\n'); return result;
}
async function main(): Promise<void> {
  const args = process.argv.slice(2), value = (name: string, fallback = '') => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? fallback; };
  const baseline = value('--baseline'), current = value('--current'), variants = value('--variants');
  if (!baseline || !current && !variants) throw new Error('Usage: system-experiment --baseline <frozen compiled src> --current <current compiled src> [--profiles dense,wide,history,methods --repeats 3 --output artifacts/system-research.json]; alternatively --variants <compiled-src-1>,<compiled-src-2>');
  const options: SystemExperimentOptions = { baseline, current, output: value('--output', `artifacts/system-${Date.now()}.json`), seedPath: value('--seed-path', 'data/berkshire-2025q3-seed.json'),
    profiles: value('--profiles', 'dense,wide,history,methods').split(','), repeats: Number(value('--repeats', '3')), seed: Number(value('--seed', '4261')), samples: Number(value('--samples', '5')), analyticsCases: Number(value('--analytics-cases', '100')), scale: Number(value('--scale', '1')),
    timeoutMs: Number(value('--timeout-ms', '120000')), heapMb: Number(value('--heap-mb', '1536')), regressionLimit: Number(value('--regression-limit', '1.2')),
    gateMetrics: value('--gate-metrics', DEFAULT_SYSTEM_GATE_METRICS.join(',')).split(','), maxRuntimeMs: Number(value('--max-runtime-ms', '1800000')), candidateLabel: value('--label', 'current-vs-frozen'), batchTargetMs: Number(value('--batch-target-ms', '50')),
    ...(value('--methods-transactions') ? { methodsTransactions: Number(value('--methods-transactions')) } : {}) };
  if (variants) { const result = await runSystemSequence(options, variants.split(',').map((path, index) => ({ label: `variant-${index + 1}`, path })), Number(value('--minimum-improvement', '.03'))); console.log(JSON.stringify(result, null, 2)); if (result.status !== 'complete') process.exitCode = 1; return; }
  const manifest = await runSystemExperiment(options);
  console.log(JSON.stringify({ status: manifest.status, error: manifest.error, correctnessPassed: manifest.correctnessPassed, performanceGate: manifest.performanceGate, output: value('--output', '(timestamped artifacts file)'), summaries: (manifest.summaries as Summary[]).filter(summary => summary.gated) }, null, 2));
  if (manifest.status !== 'complete' || !manifest.correctnessPassed) process.exitCode = 1;
  else if ((manifest.performanceGate as { assessable: boolean; passed: boolean }).assessable && !(manifest.performanceGate as { passed: boolean }).passed) process.exitCode = 2;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
