import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, platform, arch, totalmem } from 'node:os';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { paretoArchive, selectParent, seededRandom, temperatureAt, type Candidate, type Metrics } from './selection.js';
import { runReviewedCandidate, type RunOptions, type RunResult } from './runner.js';

export interface ExperimentOptions extends Omit<RunOptions, 'candidatePath'> {
  candidatePath: string; candidateId?: string; parentId?: string; repeats?: number;
  seed?: number; outputDirectory?: string; provenance?: Record<string, unknown>;
}
export interface ExperimentManifest {
  schemaVersion: 1; id: string; timestamp: string; candidate: Candidate; baseline: Candidate;
  parentId?: string; runtimeSpeedup: number; reportSpeedup?: number;
  trials: { label: 'baseline' | 'candidate'; result: RunResult }[];
  config: { repeats: number; seed: number; timeoutMs: number; heapMb: number; args: string[] };
  host: { node: string; platform: string; arch: string; cpu: string; logicalCpus: number; totalMemoryMb: number };
  provenance: Record<string, unknown>; archive: Candidate[];
  interpretation: string;
}
const median = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2; };
export function aggregateMetrics(results: RunResult[]): Metrics {
  if (!results.length) throw new Error('No trials');
  const report = results.map(x => x.grade.metrics.reportMs);
  const cpu=results.map(x=>x.grade.metrics.cpuMs);
  return { runtimeMs: median(results.map(x => x.grade.metrics.runtimeMs)), peakRssMb: Math.max(...results.map(x => x.grade.metrics.peakRssMb)),
    ...(cpu.every((x):x is number=>x!==undefined)?{cpuMs:median(cpu)}:{}),
    ...(report.every((x): x is number => x !== undefined) ? { reportMs: median(report) } : {}) };
}
export async function compareCandidate(options: ExperimentOptions): Promise<ExperimentManifest> {
  const repeats = options.repeats ?? 3, seed = options.seed ?? 42;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 100) throw new Error('Repeats must be 1..100');
  const trials: ExperimentManifest['trials'] = [];
  // Fresh child processes, paired rounds with seeded randomized order to reduce time-order bias.
  const random = seededRandom(seed);
  for (let round = 0; round < repeats; round++) {
    const labels: ('baseline' | 'candidate')[] = random() < 0.5 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    for (const label of labels) trials.push({ label, result: await runReviewedCandidate({ ...options, candidatePath: label === 'baseline' ? '--reference' : options.candidatePath }) });
  }
  const baselineResults = trials.filter(t => t.label === 'baseline').map(t => t.result);
  const candidateResults = trials.filter(t => t.label === 'candidate').map(t => t.result);
  if (!baselineResults.every(x => x.grade.correct)) throw new Error('Reference correctness failed: experiment is invalid');
  const baseline: Candidate = { id: 'reference', path: '--reference', correct: true, metrics: aggregateMetrics(baselineResults), sourceSha256: baselineResults[0]!.sourceSha256 };
  const candidate: Candidate = { id: options.candidateId ?? `candidate-${randomUUID()}`, path: resolve(options.candidatePath),
    correct: candidateResults.every(x => x.grade.correct), metrics: aggregateMetrics(candidateResults), sourceSha256: candidateResults[0]!.sourceSha256, ...(options.parentId ? { parentId: options.parentId } : {}) };
  if (new Set(candidateResults.map(r => r.sourceSha256)).size !== 1 || new Set(trials.map(r => JSON.stringify(r.result.protectedSha256))).size !== 1) throw new Error('Source changed between trial repetitions');
  const archive = paretoArchive([baseline, candidate]);
  const manifest: ExperimentManifest = {
    schemaVersion: 1, id: randomUUID(), timestamp: new Date().toISOString(), candidate, baseline,
    ...(options.parentId ? { parentId: options.parentId } : {}), runtimeSpeedup: baseline.metrics.runtimeMs / candidate.metrics.runtimeMs,
    ...(baseline.metrics.reportMs && candidate.metrics.reportMs ? { reportSpeedup: baseline.metrics.reportMs / candidate.metrics.reportMs } : {}),
    trials, config: { repeats, seed, timeoutMs: options.timeoutMs ?? 30_000, heapMb: options.heapMb ?? 256, args: options.args ?? [] },
    host: { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown', logicalCpus: cpus().length, totalMemoryMb: Math.round(totalmem() / 1024 ** 2) },
    provenance: options.provenance ?? {}, archive,
    interpretation: 'Local reviewed-code experiment. Speedups are workload-specific, not institutional production claims. Correctness gate is limited to the recorded grader; independent review and broader held-out data are still required.',
  };
  if (options.outputDirectory) {
    await mkdir(options.outputDirectory, { recursive: true });
    await writeFile(join(options.outputDirectory, `${manifest.id}.json`), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  }
  return manifest;
}
export interface ProposalRequest {
  schemaVersion: 1; modelRole: 'Astra'; iteration: number; seed: number; temperature: number;
  assetClass?: string;
  parent: Candidate; permittedChange: string; protectedContracts: string[];
  outputContract: { format: 'typescript-module'; exports: string[] }; instructions: string;
}
/** Produces a durable model request; it does not pretend a model call has happened. */
export function prepareProposal(archive: Candidate[], iteration: number, seed = 42, assetClass?:string): ProposalRequest {
  const temperature = temperatureAt(iteration);
  const parent = selectParent(archive, temperature, seededRandom(seed + iteration));
  return { schemaVersion: 1, modelRole: 'Astra', iteration, seed, temperature, parent,...(assetClass?{assetClass}:{}),
    permittedChange: 'Instrument module implementation only. Preserve the InstrumentModule contract and all accounting semantics.',
    protectedContracts: ['src/core/types.ts', 'src/core/engine.ts', 'src/instruments/', 'src/reports/', 'src/validation/', 'dist/src/validation/', 'src/research/', 'dist/src/research/', 'test/'],
    outputContract: { format: 'typescript-module', exports: ['createCandidate'] },
    instructions: (assetClass?`Optimize the registered ${assetClass} module in this research cell. `:'')+'Research the selected parent and profiling evidence. Return a TypeScript instrument module and a rationale. Do not edit grading code, reference implementations, accounting conventions or fixtures. No network, filesystem, process, clock, or random access from the module. State algorithmic complexity and memory tradeoffs. A controller will independently grade correctness before considering speed.',
  };
}
export async function loadArchive(path: string): Promise<Candidate[]> {
  const value = JSON.parse(await readFile(path, 'utf8')) as Candidate[] | ExperimentManifest;
  const archive = Array.isArray(value) ? value : value.archive;
  if (!Array.isArray(archive)) throw new Error('Expected an archive array or experiment manifest');
  return archive;
}
