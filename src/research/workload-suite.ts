import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname, resolve, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { resolveWorkload, type WorkloadConfig, type WorkloadOverrides } from '../data/workload-profiles.js';
import { buildWorkload } from '../data/workloads.js';
import { median, type WorkloadWorkerOptions, type WorkloadWorkerResult } from './workload-benchmark.js';

export const WORKLOAD_SUITE_SHAPES: WorkloadConfig['shape'][] = ['concentrated-active', 'broad-index', 'sma-many-accounts', 'high-turnover', 'bond-income-ladder', 'mixed-balanced', 'deep-tax-lots', 'quarter-end-burst'];
export interface WorkloadSuiteOptions {
  shapes: WorkloadConfig['shape'][]; sizes: WorkloadConfig['size'][]; methods: WorkloadConfig['method'][]; seeds: number[];
  repeats: number; samples: number; heapMb: number; timeoutMs: number; maxRuntimeMs: number; output: string;
  history?: 'full' | 'lots'; orderSeed?: number;
  caseFile?: string;
  continueOnError?: boolean;
  overrides?: Partial<Pick<WorkloadConfig, 'transactions' | 'portfolios' | 'instruments' | 'holdingsPerPortfolio'>>;
}
interface CaseDefinition { id: string; axis: string; shape: WorkloadConfig['shape']; size: WorkloadConfig['size']; overrides?: WorkloadOverrides }
interface SuiteCase { caseId: string; config: WorkloadConfig; seedPath: string; seedHash: string; id?: string; axis?: string }
interface SuiteRun { caseId: string; repeat: number; result: WorkloadWorkerResult; id?: string; axis?: string }
interface SuiteSummary {
  caseId: string; config: WorkloadConfig; history: string; repeats: number; datasetHash: string;
  datasetSetupMedianMs: number; constructorMedianMs: number; accountingMedianMs: number; ingestionWallMedianMs: number; generationMedianMs: number; observationMedianMs: number; peakRssMedianMiB: number;
  reports: Record<string, { firstMedianMs: number; warmMedianMs: number; rows: number }>;
  observed: Record<string, unknown>;
  id?: string; axis?: string;
}
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
export async function compiledSourceHash(root: string) {
  const files: Record<string, string> = {};
  async function walk(path: string): Promise<void> {
    const entries = (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.endsWith('.js')) files[relative(root, file)] = sha(await readFile(file));
    }
  }
  await walk(root); if (!Object.keys(files).length) throw new Error('No compiled source files found');
  return { digest: sha(JSON.stringify(files)), files };
}
function shuffled<T>(input: T[], seed: number): T[] {
  const result = [...input]; let state = seed >>> 0;
  for (let i = result.length - 1; i > 0; i--) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; const j = Math.floor(state / 2 ** 32 * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
  return result;
}
export function compareRepeatedWorkloads(a: WorkloadWorkerResult, b: WorkloadWorkerResult): string[] {
  const errors: string[] = [];
  if (JSON.stringify(a.config) !== JSON.stringify(b.config) || a.history !== b.history || a.samples !== b.samples) errors.push('Run configuration mismatch');
  if (a.datasetHash !== b.datasetHash || a.seedHash !== b.seedHash) errors.push('Input digest mismatch');
  const names = new Set([...Object.keys(a.digests), ...Object.keys(b.digests)]);
  for (const name of names) if (a.digests[name] !== b.digests[name]) errors.push(`Exact digest mismatch: ${name}`);
  if (JSON.stringify(a.observed) !== JSON.stringify(b.observed)) errors.push('Observed workload shape changed between repetitions');
  if (JSON.stringify(a.invariants) !== JSON.stringify(b.invariants)) errors.push('Accounting invariants changed between repetitions');
  return errors;
}
async function launchWorker(options: WorkloadWorkerOptions, directory: string, timeoutMs: number, heapMb: number): Promise<WorkloadWorkerResult> {
  const configPath = join(directory, `config-${randomUUID()}.json`); await writeFile(configPath, JSON.stringify(options, null, 2));
  const source = join(dirname(fileURLToPath(import.meta.url)), 'workload-benchmark.js');
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, source, '--config', configPath], {
      cwd: process.cwd(), env: { TZ: 'UTC', LANG: 'C.UTF-8', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', failure: Error | undefined, bytes = 0;
    const timeout = setTimeout(() => { failure = new Error(`Worker exceeded ${timeoutMs} ms`); child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 32 * 1024 ** 2) { failure = new Error('Worker exceeded 32 MiB output cap'); child.kill('SIGKILL'); } else stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-32_768); });
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure || code !== 0) { reject(failure ?? new Error(`Worker exited ${code}: ${stderr}`)); return; }
      try {
        const result = JSON.parse(stdout.trim()) as WorkloadWorkerResult;
        if (result.version !== 1 || !(result.accountingMs > 0) || !(result.memory?.peakRssMiB > 0) || !result.digests || !result.observed || !result.reports?.accounting) throw new Error('Malformed worker result');
        for (const [name, value] of Object.entries(result.invariants)) if (typeof value === 'boolean' && !value) throw new Error(`Failed worker invariant: ${name}`);
        accept(result);
      } catch (error) { reject(new Error(`Invalid worker JSON: ${String(error)} ${stderr}`)); }
    });
  });
}
export async function runWorkloadSuite(options: WorkloadSuiteOptions): Promise<Record<string, unknown>> {
  for (const name of ['repeats', 'samples', 'heapMb', 'timeoutMs', 'maxRuntimeMs'] as const) if (!Number.isSafeInteger(options[name]) || options[name] < 1) throw new Error(`Invalid ${name}`);
  if (options.repeats > 30 || options.samples > 15 || !options.shapes.length || !options.sizes.length || !options.methods.length || !options.seeds.length || options.seeds.some(seed => !Number.isSafeInteger(seed))) throw new Error('Invalid workload matrix');
  if (options.orderSeed !== undefined && !Number.isSafeInteger(options.orderSeed)) throw new Error('Invalid order seed');
  const cases: SuiteCase[] = [], definitions: { config: WorkloadConfig; id?: string; axis?: string }[] = [];
  let caseInput: { path: string; sha256: string; definitions: CaseDefinition[] } | undefined;
  if (options.caseFile) {
    const path = resolve(options.caseFile), raw = await readFile(path), parsed = JSON.parse(raw.toString()) as { version: number; cases: CaseDefinition[] };
    if (parsed.version !== 1 || !Array.isArray(parsed.cases) || !parsed.cases.length) throw new Error('Cases file must contain version:1 and a nonempty cases array');
    const ids = new Set<string>();
    for (const test of parsed.cases) {
      if (!test || typeof test.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(test.id) || ids.has(test.id) || typeof test.axis !== 'string' || !test.axis || test.axis.length > 100) throw new Error('Cases need unique simple IDs and named axes');
      if (Object.keys(test).some(name => !['id', 'axis', 'shape', 'size', 'overrides'].includes(name))) throw new Error('Unknown case field');
      ids.add(test.id); definitions.push({ config: resolveWorkload(test.shape, test.size, test.overrides ?? {}), id: test.id, axis: test.axis });
    }
    caseInput = { path, sha256: sha(raw), definitions: parsed.cases };
  } else {
    for (const shape of options.shapes) for (const size of options.sizes) for (const method of options.methods) for (const seed of options.seeds) definitions.push({ config: resolveWorkload(shape, size, { ...options.overrides, method, seed }) });
  }
  for (const definition of definitions) {
    const { config, id, axis } = definition;
    const caseId = `${id ?? `${config.shape}-${config.size}-${config.method}-${config.seed}`}-${sha(JSON.stringify(config)).slice(0, 8)}`;
    if (cases.some(value => value.caseId === caseId)) throw new Error('Duplicate workload matrix entry');
    const workload = buildWorkload(config), seedPath = resolve(workload.seedPath);
    cases.push({ caseId, config, seedPath, seedHash: sha(await readFile(seedPath)), ...(id ? { id, axis } : {}) });
  }
  const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'), sources = await compiledSourceHash(sourceRoot);
  const output = resolve(options.output), directory = `${output}.workers`;
  await mkdir(directory, { recursive: true }); await mkdir(dirname(output), { recursive: true });
  const jobs = shuffled(cases.flatMap(test => Array.from({ length: options.repeats }, (_, repeat) => ({ test, repeat }))), options.orderSeed ?? 7919);
  const runs: SuiteRun[] = [], failures: { caseId: string; repeat: number; error: string }[] = [];
  const start = performance.now(); let status = 'complete';
  const environment = { node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryMiB: totalmem() / 1024 ** 2 };
  const common = { version: 1, createdAt: new Date().toISOString(), options, cases, caseInput, sources, environment };
  for (let index = 0; index < jobs.length; index++) {
    const { test, repeat } = jobs[index], remaining = Math.floor(options.maxRuntimeMs - (performance.now() - start));
    if (remaining <= 0) { status = 'budget-exhausted'; break; }
    process.stderr.write(`Workload ${index + 1}/${jobs.length}: ${test.config.shape}/${test.config.size}/${test.config.method} seed ${test.config.seed}, repeat ${repeat + 1}/${options.repeats}\n`);
    let phase: 'before' | 'worker' | 'verification' = 'before';
    try {
      if ((await compiledSourceHash(sourceRoot)).digest !== sources.digest || sha(await readFile(test.seedPath)) !== test.seedHash || caseInput && sha(await readFile(caseInput.path)) !== caseInput.sha256) throw new Error('Sources, seed or case file changed before workload execution');
      phase = 'worker';
      const result = await launchWorker({ workload: test.config, samples: options.samples, ...(options.history ? { history: options.history } : {}) }, directory, Math.min(options.timeoutMs, remaining), options.heapMb);
      phase = 'verification';
      if ((await compiledSourceHash(sourceRoot)).digest !== sources.digest || sha(await readFile(test.seedPath)) !== test.seedHash || result.seedHash !== test.seedHash || caseInput && sha(await readFile(caseInput.path)) !== caseInput.sha256) throw new Error('Sources, seed or case file changed during workload execution');
      if (JSON.stringify(result.config) !== JSON.stringify(test.config)) throw new Error('Worker changed the requested workload');
      const first = runs.find(run => run.caseId === test.caseId);
      if (first) { const differences = compareRepeatedWorkloads(first.result, result); if (differences.length) throw new Error(differences.join('; ')); }
      const run = { caseId: test.caseId, repeat, result, ...(test.id ? { id: test.id, axis: test.axis } : {}) }; runs.push(run);
      await writeFile(join(directory, `result-${test.caseId}-${repeat}.json`), JSON.stringify(run, null, 2));
    } catch (error) {
      status = performance.now() - start >= options.maxRuntimeMs ? 'budget-exhausted' : 'failed';
      failures.push({ caseId: test.caseId, repeat, error: error instanceof Error ? error.message : String(error) });
      await writeFile(join(directory, `failure-${test.caseId}-${repeat}.json`), JSON.stringify(failures.at(-1), null, 2));
      if (!options.continueOnError || phase !== 'worker' || status === 'budget-exhausted') break;
      // Independent capacity failures may be followed by other cases, but a source
      // mutation never permits continued measurement under a stale provenance hash.
      if ((await compiledSourceHash(sourceRoot)).digest !== sources.digest || sha(await readFile(test.seedPath)) !== test.seedHash || caseInput && sha(await readFile(caseInput.path)) !== caseInput.sha256) {
        failures.push({ caseId: test.caseId, repeat, error: 'Sources, seed or case file changed during failed worker; continuation aborted' }); break;
      }
    }
    await writeFile(output, JSON.stringify({ ...common, status: 'running', elapsedMs: performance.now() - start, runs, failures, correctnessPassed: false }, null, 2));
  }
  const summaries: SuiteSummary[] = [];
  for (const test of cases) {
    const group = runs.filter(run => run.caseId === test.caseId).map(run => run.result); if (!group.length) continue;
    const reports: SuiteSummary['reports'] = {};
    for (const name of Object.keys(group[0].reports)) reports[name] = { firstMedianMs: median(group.map(run => run.reports[name].firstMs)), warmMedianMs: median(group.map(run => run.reports[name].warmMedianMs)), rows: group[0].reports[name].rows };
    summaries.push({ caseId: test.caseId, config: test.config, history: group[0].history, repeats: group.length, datasetHash: group[0].datasetHash, ...(test.id ? { id: test.id, axis: test.axis } : {}),
      datasetSetupMedianMs: median(group.map(run => run.datasetSetupMs)), constructorMedianMs: median(group.map(run => run.constructorMs)), accountingMedianMs: median(group.map(run => run.accountingMs)), ingestionWallMedianMs: median(group.map(run => run.ingestionWallMs)), generationMedianMs: median(group.map(run => run.generationMs)), observationMedianMs: median(group.map(run => run.observationMs)), peakRssMedianMiB: median(group.map(run => run.memory.peakRssMiB)), reports, observed: group[0].observed });
  }
  const complete = status === 'complete' && runs.length === jobs.length;
  const manifest = { ...common, status, elapsedMs: performance.now() - start, expectedRuns: jobs.length, completedRuns: runs.length, runs, failures, summaries, correctnessPassed: complete,
    performanceAssessment: options.repeats >= 3 ? 'Repeated fresh-process descriptive medians, not a confidence interval or production tail-latency guarantee' : 'Single/limited process capacity probes; insufficient repeats for a repeatability claim',
    notes: ['No baseline or performance-improvement claim: this evaluates the current implementation on distinct workload shapes.',
      'Job order is seeded and shuffled. All workers run sequentially with scrubbed environments and explicit time, output and V8 old-space limits. This is reviewed code, not a hostile-code sandbox.',
      'All successful same-config/seed repeats must match complete input, state and report digests and observed shape statistics.',
      'Any exception, OOM, timeout, input/source change or incomplete budget makes correctnessPassed false; partial successes remain in the manifest. Optional continueOnError permits other independent cases after a worker failure, never after provenance mutation or output nondeterminism.',
      'Requested universes, traded coverage and final open holdings are separate dimensions. Synthetic volume is not a claim about an actual firm.',
    ] };
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('workload-suite [--cases cases.json | --shapes all|csv --sizes small,medium --methods FIFO|csv --seeds 4261,9919 --transactions N --portfolios N --instruments N --holdings-per-portfolio N] [--repeats 3 --samples 5 --history full|lots --heap-mb 4096 --timeout-ms 600000 --max-runtime-ms 1800000 --continue-on-error --output artifacts/workloads/suite.json]'); return;
  }
  const known = new Set(['--cases', '--shapes', '--sizes', '--methods', '--seeds', '--repeats', '--samples', '--transactions', '--portfolios', '--instruments', '--holdings-per-portfolio', '--history', '--heap-mb', '--timeout-ms', '--max-runtime-ms', '--output', '--order-seed']);
  const supplied = new Map<string, string>();
  for (let i = 0; i < args.length;) {
    if (args[i] === '--continue-on-error' && !supplied.has(args[i])) { supplied.set(args[i], 'true'); i++; continue; }
    if (!known.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || supplied.has(args[i])) throw new Error(`Invalid, missing or repeated argument ${args[i]}`);
    supplied.set(args[i], args[i + 1]); i += 2;
  }
  if (supplied.has('--cases') && ['--shapes', '--sizes', '--methods', '--seeds', '--transactions', '--portfolios', '--instruments', '--holdings-per-portfolio'].some(name => supplied.has(name))) throw new Error('--cases is exclusive with matrix/dimension flags; put dimensions and seeds in the case definitions');
  const value = (name: string, fallback: string) => supplied.get(name) ?? fallback;
  const shapes = value('--shapes', 'all') === 'all' ? WORKLOAD_SUITE_SHAPES : value('--shapes', 'all').split(',') as WorkloadConfig['shape'][];
  const overrides: WorkloadSuiteOptions['overrides'] = {};
  for (const [flag, name] of [['--transactions', 'transactions'], ['--portfolios', 'portfolios'], ['--instruments', 'instruments'], ['--holdings-per-portfolio', 'holdingsPerPortfolio']] as const) if (supplied.has(flag)) overrides[name] = Number(supplied.get(flag));
  const options: WorkloadSuiteOptions = { shapes, sizes: value('--sizes', 'small,medium').split(',') as WorkloadConfig['size'][], methods: value('--methods', 'FIFO').split(',') as WorkloadConfig['method'][], seeds: value('--seeds', '4261').split(',').map(Number),
    repeats: Number(value('--repeats', '3')), samples: Number(value('--samples', '5')), heapMb: Number(value('--heap-mb', '4096')), timeoutMs: Number(value('--timeout-ms', '600000')), maxRuntimeMs: Number(value('--max-runtime-ms', '1800000')), output: value('--output', 'artifacts/workloads/suite.json'), orderSeed: Number(value('--order-seed', '7919')), overrides,
    ...(supplied.has('--cases') ? { caseFile: value('--cases', '') } : {}),
    ...(supplied.has('--continue-on-error') ? { continueOnError: true } : {}),
    ...(supplied.has('--history') ? { history: value('--history', 'lots') as 'full' | 'lots' } : {}) };
  const result = await runWorkloadSuite(options);
  console.log(JSON.stringify({ status: result.status, correctnessPassed: result.correctnessPassed, expectedRuns: result.expectedRuns, completedRuns: result.completedRuns, failures: result.failures, output: options.output }, null, 2));
  if (result.status !== 'complete' || result.correctnessPassed !== true) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
