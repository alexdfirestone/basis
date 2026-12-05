import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import type { Metrics } from './selection.js';

export interface Grade { correct: boolean; metrics: Metrics; details?: unknown }
export interface RunOptions {
  projectRoot: string; graderPath: string; candidatePath: string;
  protectedPaths: string[]; reviewed: boolean; timeoutMs?: number; heapMb?: number;
  maxOutputBytes?: number; args?: string[];
}
export interface RunResult {
  grade: Grade; elapsedMs: number; stderr: string;
  sourceSha256: string; protectedSha256: Record<string, string>;
}
export const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');
export async function snapshot(paths: string[]): Promise<Record<string, string>> {
  const output: Record<string, string> = {};
  async function visit(path: string): Promise<void> {
    const info = await stat(path);
    if (info.isDirectory()) { for (const child of (await readdir(path)).sort()) await visit(resolve(path, child)); }
    else if (info.isFile()) output[resolve(path)] = sha256(await readFile(path));
  }
  for (const path of paths) await visit(path);
  return Object.fromEntries(Object.entries(output).sort(([a], [b]) => a.localeCompare(b)));
}
function inside(root: string, path: string): boolean { const rel = relative(root, path); return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep); }
/** Only reviewed local code: Node permissions are defense in depth, NOT a hostile-code sandbox. */
export async function runReviewedCandidate(options: RunOptions): Promise<RunResult> {
  if (!options.reviewed) throw new Error('Unreviewed candidate execution blocked: this host has no verified network-isolated sandbox');
  const root = resolve(options.projectRoot), grader = resolve(options.graderPath);
  const reference = options.candidatePath === '--reference';
  const candidate = reference ? '--reference' : resolve(options.candidatePath);
  if (!inside(root, grader) || !reference && !inside(root, candidate)) throw new Error('Grader and candidate must be inside project root');
  const timeout = options.timeoutMs ?? 30_000, heap = options.heapMb ?? 256, maxOutput = options.maxOutputBytes ?? 1_048_576;
  if (!Number.isInteger(timeout) || timeout < 1 || !Number.isInteger(heap) || heap < 32 || !Number.isInteger(maxOutput) || maxOutput < 128) throw new Error('Invalid process limits');
  const before = await snapshot(options.protectedPaths);
  const sourceSha256 = reference ? sha256(JSON.stringify(before)) : sha256(await readFile(candidate));
  const start = performance.now();
  let processError: Error | undefined;
  let stdout = '', stderr = '';
  try {
    await new Promise<void>((done, reject) => {
      const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${root}`, `--max-old-space-size=${heap}`, '--disable-proto=throw', grader, candidate, ...(options.args ?? [])], {
        cwd: root, env: { NODE_ENV: 'test', TZ: 'UTC', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let failure: Error | undefined;
      const timer = setTimeout(() => { failure = new Error(`Candidate exceeded ${timeout}ms wall-time limit`); child.kill('SIGKILL'); }, timeout);
      let bytes = 0;
      const collect = (kind: 'stdout' | 'stderr', data: Buffer): void => {
        bytes += data.length;
        if (bytes > maxOutput) { failure = new Error('Candidate output limit exceeded'); child.kill('SIGKILL'); return; }
        if (kind === 'stdout') stdout += data.toString(); else stderr += data.toString();
      };
      child.stdout.on('data', data => collect('stdout', data)); child.stderr.on('data', data => collect('stderr', data));
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', (code, signal) => { clearTimeout(timer); failure ? reject(failure) : code !== 0 ? reject(new Error(`Candidate exited ${code ?? signal}: ${stderr.slice(-2000)}`)) : done(); });
    });
  } catch (error) { processError = error instanceof Error ? error : new Error(String(error)); }
  const after = await snapshot(options.protectedPaths);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Protected source changed during trial; discard run and investigate');
  if (!reference && sha256(await readFile(candidate)) !== sourceSha256) throw new Error('Candidate source changed during trial');
  if (processError) throw processError;
  let grade: Grade;
  try { grade = JSON.parse(stdout.trim()) as Grade; } catch { throw new Error('Grader must emit exactly one JSON result'); }
  if (typeof grade.correct !== 'boolean' || !grade.metrics || !Number.isFinite(grade.metrics.runtimeMs) || grade.metrics.runtimeMs <= 0 || !Number.isFinite(grade.metrics.peakRssMb) || grade.metrics.peakRssMb <= 0
    || grade.metrics.reportMs !== undefined && (!Number.isFinite(grade.metrics.reportMs) || grade.metrics.reportMs <= 0)
    || grade.metrics.cpuMs !== undefined && (!Number.isFinite(grade.metrics.cpuMs) || grade.metrics.cpuMs <= 0)) throw new Error('Invalid grader result');
  return { grade, elapsedMs: performance.now() - start, stderr, sourceSha256, protectedSha256: before };
}
