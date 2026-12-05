/** Grading is an admission gate. An incorrect result can never gain selection weight. */
export interface Metrics { runtimeMs: number; peakRssMb: number; reportMs?: number; cpuMs?:number }
export interface Candidate {
  id: string; path: string; correct: boolean; metrics: Metrics;
  parentId?: string; generation?: number; sourceSha256?: string;
}
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state += 0x6d2b79f5; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function validCandidate(c: Candidate): boolean {
  return c.correct && Number.isFinite(c.metrics.runtimeMs) && c.metrics.runtimeMs > 0
    && Number.isFinite(c.metrics.peakRssMb) && c.metrics.peakRssMb > 0
    && (c.metrics.cpuMs===undefined || Number.isFinite(c.metrics.cpuMs)&&c.metrics.cpuMs>0)
    && (c.metrics.reportMs === undefined || Number.isFinite(c.metrics.reportMs) && c.metrics.reportMs > 0);
}
/** Legacy archives explore runtime. CPU-measured archives use equally weighted
 * normalized log costs, so latency, CPU and RAM all influence exploration. */
export function boltzmannProbabilities(candidates: Candidate[], temperature: number): number[] {
  if (!Number.isFinite(temperature) || temperature < 0) throw new Error('Temperature must be finite and nonnegative');
  const valid = candidates.filter(validCandidate);
  if (!valid.length) throw new Error('No correct, finite candidates');
  const axes:(keyof Metrics)[]=valid.every(c=>c.metrics.cpuMs!==undefined)?['runtimeMs','cpuMs','peakRssMb',...(valid.every(c=>c.metrics.reportMs!==undefined)?['reportMs' as const]:[])]:['runtimeMs'];
  const best=Object.fromEntries(axes.map(axis=>[axis,Math.min(...valid.map(c=>c.metrics[axis]!))]));
  const energy=(c:Candidate)=>axes.reduce((sum,axis)=>sum+Math.log(c.metrics[axis]!/best[axis]),0)/axes.length;
  const minimum=Math.min(...valid.map(energy));
  const weights = candidates.map(c => !validCandidate(c) ? 0 : temperature === 0
    ? Number(energy(c) === minimum)
    : Math.exp(-(energy(c) - minimum) / temperature));
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => w / total);
}
export function selectParent(candidates: Candidate[], temperature: number, random: () => number): Candidate {
  const probabilities = boltzmannProbabilities(candidates, temperature);
  const draw = random();
  if (!(draw >= 0 && draw < 1)) throw new Error('Random source must produce [0,1)');
  let cumulative = 0;
  for (let i = 0; i < candidates.length; i++) { cumulative += probabilities[i]!; if (draw < cumulative) return candidates[i]!; }
  for (let i = candidates.length - 1; i >= 0; i--) if (probabilities[i]! > 0) return candidates[i]!;
  throw new Error('No selectable candidate');
}
export function paretoArchive(candidates: Candidate[]): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) if (validCandidate(candidate)) unique.set(candidate.id, candidate);
  const valid = [...unique.values()];
  return valid.filter(c => !valid.some(other => {
    if(other.id===c.id)return false;
    // Unknown measurements cannot dominate a fully measured candidate.
    if((other.metrics.cpuMs===undefined)!==(c.metrics.cpuMs===undefined)||(other.metrics.reportMs===undefined)!==(c.metrics.reportMs===undefined))return false;
    const axes:(keyof Metrics)[]=['runtimeMs','peakRssMb',...(c.metrics.cpuMs!==undefined?['cpuMs' as const]:[]),...(c.metrics.reportMs!==undefined?['reportMs' as const]:[])];
    return axes.every(axis=>other.metrics[axis]!<=c.metrics[axis]!)&&axes.some(axis=>other.metrics[axis]!<c.metrics[axis]!);
  }));
}
export function temperatureAt(iteration: number, initial = 0.5, cooling = 0.95, floor = 0.03): number {
  if (!Number.isInteger(iteration) || iteration < 0 || initial <= 0 || cooling <= 0 || cooling > 1 || floor <= 0 || floor > initial) throw new Error('Invalid temperature schedule');
  return Math.max(floor, initial * cooling ** iteration);
}
