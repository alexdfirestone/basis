import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compareCandidate, prepareProposal, type ExperimentOptions, type ProposalRequest } from './experiment.js';
import { paretoArchive, type Candidate } from './selection.js';

export interface ProposalResponse { parentId: string; candidateId: string; compiledPath: string; model: string; reviewed: boolean; rationale: string }
export interface LoopState {
  assetClass?:string;
  version: 1; seed: number; iteration: number; archive: Candidate[];
  experiments: string[]; pending?: ProposalRequest; elapsedMs: number;
  status: 'awaiting-model' | 'awaiting-review' | 'ready' | 'budget-exhausted';
}
export interface LoopOptions {
  assetClass?:string;
  directory: string; initialArchive: Candidate[]; seed?: number;
  maxIterations: number; maxRuntimeMs: number;
  experiment: Omit<ExperimentOptions, 'candidatePath' | 'candidateId' | 'parentId' | 'reviewed'>;
}
/** Durable file-exchange loop. Model output is external and never fabricated. */
export async function advanceLoop(options: LoopOptions): Promise<LoopState> {
  if (!Number.isInteger(options.maxIterations) || options.maxIterations < 1 || !Number.isFinite(options.maxRuntimeMs) || options.maxRuntimeMs <= 0) throw new Error('Explicit positive loop budgets required');
  await mkdir(options.directory, { recursive: true });
  const path = join(options.directory, 'state.json');
  let state: LoopState;
  try { state = JSON.parse(await readFile(path, 'utf8')) as LoopState; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    state = { version: 1, seed: options.seed ?? 42, iteration: 0, archive: paretoArchive(options.initialArchive), experiments: [], elapsedMs: 0, status: 'ready',...(options.assetClass?{assetClass:options.assetClass}:{}) };
  }
  if (state.version !== 1 || !Array.isArray(state.archive) || !Number.isInteger(state.iteration) || !Number.isFinite(state.elapsedMs)) throw new Error('Invalid loop state');
  if(state.assetClass!==options.assetClass)throw new Error('Research loop asset class cannot change; use a separate research cell');
  async function save(): Promise<void> {
    const temp = `${path}.tmp`; await writeFile(temp, JSON.stringify(state, null, 2) + '\n'); await rename(temp, path);
  }
  const start = performance.now();
  while (state.iteration < options.maxIterations && state.elapsedMs + performance.now() - start < options.maxRuntimeMs) {
    const request = state.pending ?? prepareProposal(state.archive, state.iteration, state.seed,options.assetClass);
    state.pending = request; state.status = 'awaiting-model';
    const requestPath = join(options.directory, `request-${state.iteration}.json`);
    await writeFile(requestPath, JSON.stringify(request, null, 2) + '\n'); await save();
    let proposal: ProposalResponse;
    try { proposal = JSON.parse(await readFile(join(options.directory, `response-${state.iteration}.json`), 'utf8')) as ProposalResponse; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
    if (proposal.parentId !== request.parent.id || typeof proposal.candidateId !== 'string' || !proposal.candidateId || typeof proposal.compiledPath !== 'string' || typeof proposal.model !== 'string' || !proposal.model || typeof proposal.rationale !== 'string') throw new Error('Model response does not match selected parent or response contract');
    if (proposal.reviewed !== true) { state.status = 'awaiting-review'; break; }
    // Reserve the worst-case child run time before starting a complete paired experiment.
    const worstCase = (options.experiment.repeats ?? 3) * 2 * (options.experiment.timeoutMs ?? 30_000);
    if (state.elapsedMs + performance.now() - start + worstCase > options.maxRuntimeMs) { state.status = 'budget-exhausted'; break; }
    const manifest = await compareCandidate({ ...options.experiment, candidatePath: resolve(options.experiment.projectRoot, proposal.compiledPath), candidateId: proposal.candidateId,
      parentId: proposal.parentId, reviewed: true, provenance: { ...options.experiment.provenance, model: proposal.model, rationale: proposal.rationale, loopIteration: state.iteration, selectedParent: request.parent.id } });
    state.archive = paretoArchive([...state.archive.filter(x => x.id !== 'reference'), manifest.baseline, manifest.candidate]);
    state.experiments.push(manifest.id); state.iteration++; delete state.pending; state.status = 'ready'; await save();
  }
  state.elapsedMs += performance.now() - start;
  if (state.iteration >= options.maxIterations || state.elapsedMs >= options.maxRuntimeMs) state.status = 'budget-exhausted';
  await save(); return state;
}
