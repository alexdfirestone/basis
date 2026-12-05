import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { cpus, freemem, platform, release, totalmem } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { generateHistoricalWorkload, validateHistoricalResult } from './historical-workload.js';

type WorkloadConfig = Parameters<typeof generateHistoricalWorkload>[0];
interface Implementation {
  id: string;
  modulePath: string;
  exportName?: string;
  /** Additional source/build directories, e.g. an isolated baseline checkout. */
  sourceRoots?: string[];
}
interface Cell { id: string; workload: WorkloadConfig; heapMb: number; cpuCount: number; marketDataPath?: string }
export interface HistoricalResearchPlan {
  version: 1;
  phase: 'smoke' | 'discovery' | 'confirmation' | 'capacity';
  purpose: string;
  implementations: Implementation[];
  cells: Cell[];
  repeats: number;
  orderSeed: number;
  timeoutMs: number;
  /** Zero by default. These are complete repeat queries, not report-only queries. */
  warmQueries?: number;
  evidencePaths?: string[];
}
interface Job { id: string; cell: Cell; implementation: Implementation; repeat: number; cpus: number[]; warmQueries: number }
interface Trial { wallMs: number; cpuMs: number; bytes: number; outputHash: string; peakRssMb: number; rssMb: number; heapUsedMb: number }
interface WorkerResult {
  status: 'passed' | 'failed'; stage: string; error?: string; node: string;
  generation?: {wallMs: number; cpuMs: number; peakRssMb: number; rssMb: number};
  workload?: unknown; inputHash?: string; inputUnchanged?: boolean; independentChecks?: unknown;
  implementationHash?: string; trials?: Trial[];
}
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const cpuTime = (start: NodeJS.CpuUsage) => { const use = process.cpuUsage(start); return (use.user + use.system) / 1000; };
const median = (xs: number[]) => { const a = [...xs].sort((a,b)=>a-b); return (a[Math.floor((a.length-1)/2)] + a[Math.floor(a.length/2)]) / 2; };
function randomSource(seed: number) { let state = seed >>> 0; return () => {state = (Math.imul(state,1664525)+1013904223)>>>0;return state / 2**32;}; }
function shuffle<T>(values: T[], random: () => number): T[] { const a = [...values]; for(let i=a.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a; }
function allowedCpus(): number[] {
  const match = readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);
  if(!match) throw new Error('CPU affinity is unavailable');
  return match[1].split(',').flatMap(part=>{const [lo,hi]=part.split('-').map(Number);return Array.from({length:(hi??lo)-lo+1},(_,i)=>lo+i);});
}
function optionalRead(file: string): string | null {try{return readFileSync(file,'utf8').trim();}catch{return null;}}
/** No single giant input JSON string is materialized for the event corpus. */
function workloadHash(workload: ReturnType<typeof generateHistoricalWorkload>): string {
  const digest = createHash('sha256');
  for(const key of ['instruments','events'] as const) {
    digest.update(key+'\n'+workload[key].length+'\n');
    for(const row of workload[key])digest.update(JSON.stringify(row)+'\n');
  }
  for(const key of ['input','options','expected','metadata'] as const)digest.update(key+'\n'+JSON.stringify(workload[key])+'\n');
  return digest.digest('hex');
}
export function historicalResearchFingerprint(plan: HistoricalResearchPlan) {
  const files: Record<string,string> = {};
  function visit(path: string) {
    if(!existsSync(path))throw new Error('Missing fingerprint path '+path);
    const entries = readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));
    for(const entry of entries){const file=join(path,entry.name);if(entry.isDirectory()){if(entry.name!=='node_modules')visit(file);}else if(/\.(ts|js|mjs|cjs|json|py|patch|csv|jsonl|xml)$/.test(entry.name))files[relative(process.cwd(),file)]=sha(readFileSync(file));}
  }
  for(const folder of ['src','test','dist/src'])visit(resolve(folder));
  for(const file of ['package.json','package-lock.json','tsconfig.json',...(plan.evidencePaths??[]),...plan.cells.flatMap(cell=>cell.marketDataPath?[cell.marketDataPath]:[])])files[relative(process.cwd(),resolve(file))]=sha(readFileSync(resolve(file)));
  for(const implementation of plan.implementations){
    const modulePath=resolve(implementation.modulePath);files[relative(process.cwd(),modulePath)]=sha(readFileSync(modulePath));
    for(const folder of implementation.sourceRoots??[dirname(modulePath)])visit(resolve(folder));
  }
  const ordered = Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)));
  return {digest:hash(ordered),files:ordered};
}
export async function runHistoricalResearchWorker(job: Job, progressPath: string): Promise<WorkerResult> {
  const record: WorkerResult = {status:'failed',stage:'generation',node:process.version};
  const stage=(name:string)=>{record.stage=name;writeFileSync(progressPath,JSON.stringify({...record,updatedAt:new Date().toISOString()})+'\n');};
  try {
    stage('generation');
    const start=performance.now(),cpu=process.cpuUsage();
    const config=job.cell.marketDataPath?{...job.cell.workload,marketData:JSON.parse(readFileSync(resolve(job.cell.marketDataPath),'utf8'))}:job.cell.workload;
    const workload=generateHistoricalWorkload(config);
    record.generation={wallMs:performance.now()-start,cpuMs:cpuTime(cpu),peakRssMb:process.resourceUsage().maxRSS/1024,rssMb:process.memoryUsage().rss/1024**2};
    record.workload=workload.metadata;
    stage('input-fingerprint');record.inputHash=workloadHash(workload);
    stage('implementation-import');
    const modulePath=resolve(job.implementation.modulePath);
    record.implementationHash=sha(readFileSync(modulePath));
    const imported=await import(pathToFileURL(modulePath).href);
    const query=imported[job.implementation.exportName??'ledgerHistory'];
    assert.equal(typeof query,'function','Missing ledgerHistory export');
    record.trials=[];
    let result: ReturnType<typeof import('../reports/ledger-history.js').ledgerHistory> | undefined;
    for(let i=0;i<=job.warmQueries;i++){
      stage(i===0?'cold-query':'warm-query-'+i);
      const queryStart=performance.now(),queryCpu=process.cpuUsage();
      result=await query(workload.instruments,workload.events,workload.input,workload.options);
      const serialized=JSON.stringify(result);
      const wallMs=performance.now()-queryStart,consumed=cpuTime(queryCpu);
      // Capture high-water before hashing or checking independent financial results.
      const peakRssMb=process.resourceUsage().maxRSS/1024,memory=process.memoryUsage();
      record.trials.push({wallMs,cpuMs:consumed,bytes:Buffer.byteLength(serialized),outputHash:sha(serialized),peakRssMb,rssMb:memory.rss/1024**2,heapUsedMb:memory.heapUsed/1024**2});
      stage('independent-outcomes-'+i);
      record.independentChecks=validateHistoricalResult(workload,result!);
    }
    stage('input-immutability');
    record.inputUnchanged=workloadHash(workload)===record.inputHash;
    assert.ok(record.inputUnchanged,'Query modified workload, input, oracle or metadata');
    assert.ok(record.trials.every(trial=>trial.outputHash===record.trials![0].outputHash),'Repeated queries changed complete output');
    assert.equal(sha(readFileSync(modulePath)),record.implementationHash,'Implementation file changed');
    record.status='passed';stage('complete');
  } catch(error) {record.error=error instanceof Error?error.stack:String(error);}
  writeFileSync(progressPath,JSON.stringify({...record,updatedAt:new Date().toISOString()})+'\n');
  return record;
}
function validatePlan(plan: HistoricalResearchPlan) {
  assert.equal(plan.version,1,'Unsupported plan version');
  assert.ok(['smoke','discovery','confirmation','capacity'].includes(plan.phase),'Invalid phase');
  assert.ok(typeof plan.purpose==='string'&&plan.purpose.length>0,'Document purpose');
  assert.ok(Number.isSafeInteger(plan.repeats)&&plan.repeats>=1&&plan.repeats<=50,'Invalid repeat count');
  if(plan.phase==='confirmation')assert.ok(plan.repeats>=7,'Confirmation requires at least seven fresh paired repeats');
  assert.ok(Number.isSafeInteger(plan.timeoutMs)&&plan.timeoutMs>=1000&&plan.timeoutMs<=1800000,'Invalid timeout');
  assert.ok(Number.isSafeInteger(plan.orderSeed),'Invalid order seed');
  assert.ok(Number.isSafeInteger(plan.warmQueries??0)&&(plan.warmQueries??0)>=0&&(plan.warmQueries??0)<=5,'Invalid warm query count');
  assert.ok(plan.implementations.length>=1&&plan.implementations.length<=12,'Invalid implementation count');
  assert.equal(new Set(plan.implementations.map(x=>x.id)).size,plan.implementations.length,'Duplicate implementation ID');
  assert.ok(plan.cells.length>0&&plan.cells.length<=100,'Invalid cell count');
  assert.equal(new Set(plan.cells.map(x=>x.id)).size,plan.cells.length,'Duplicate cell ID');
  const cpuList=allowedCpus();
  for(const item of [...plan.cells,...plan.implementations])assert.match(item.id,/^[a-zA-Z0-9_-]{1,100}$/,'Unsafe ID');
  for(const cell of plan.cells){assert.ok(!(cell.marketDataPath&&cell.workload.marketData),'Choose inline marketData or marketDataPath');assert.ok(Number.isSafeInteger(cell.heapMb)&&cell.heapMb>=128&&cell.heapMb<=8192,'Heap ceiling must be 128–8192 MiB');assert.ok(Number.isSafeInteger(cell.cpuCount)&&cell.cpuCount>=1&&cell.cpuCount<=cpuList.length,'Unavailable affinity');}
}
export async function runHistoricalResearch(plan: HistoricalResearchPlan, output: string) {
  validatePlan(plan);output=resolve(output);mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  // This immutable snapshot is written before the first candidate sees a workload.
  const sources=historicalResearchFingerprint(plan),startedAt=new Date().toISOString(),random=randomSource(plan.orderSeed),affinity=allowedCpus();
  const jobs: Job[]=[];
  for(let repeat=0;repeat<plan.repeats;repeat++)for(const cell of shuffle(plan.cells,random))for(const implementation of shuffle(plan.implementations,random))jobs.push({id:`${cell.id}-r${repeat}-${implementation.id}`,cell,implementation,repeat,cpus:affinity.slice(0,cell.cpuCount),warmQueries:plan.warmQueries??0});
  writeFileSync(join(output,'plan.json'),JSON.stringify({plan,planHash:hash(plan),startedAt,sourceDigest:sources.digest,jobs},null,2)+'\n');
  writeFileSync(join(output,'sources.json'),JSON.stringify(sources,null,2)+'\n');
  // Preserve executable bytes as well as hashes before any timed worker starts.
  // Later research iterations may intentionally replace a candidate or builder.
  for (const [file, expectedHash] of Object.entries(sources.files)) {
    const absolute = resolve(file), within = relative(process.cwd(), absolute);
    if (within.startsWith('../') || within === '..') throw new Error('Snapshot sources must be inside the workspace');
    const destination = join(output, 'source-snapshot', within);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(absolute, destination);
    assert.equal(sha(readFileSync(destination)), expectedHash, 'Source changed while archiving ' + file);
  }
  writeFileSync(join(output,'environment.json'),JSON.stringify({node:process.version,platform:platform(),kernel:release(),cpus:cpus().map(c=>c.model),allowedCpus:affinity,totalMemoryBytes:totalmem(),freeMemoryBytes:freemem(),cgroupCpuMax:optionalRead('/sys/fs/cgroup/cpu.max'),cgroupMemoryMax:optionalRead('/sys/fs/cgroup/memory.max'),interpretation:'CPU affinity is not a CPU reservation. V8 old-space is not an RSS cap. Process peak RAM includes generation, input hashing, module import and all timed queries. Checks run after each timed query; cold peak precedes checks.'},null,2)+'\n');
  const records: (WorkerResult & {id:string;repeat:number;cellId:string;implementationId:string;exitStatus:number|null;signal:string|null;executionError:string|null;processWallMs:number})[]=[];
  for(const job of jobs){
    const configPath=join(output,job.id+'.config.json');writeFileSync(configPath,JSON.stringify(job,null,2)+'\n');
    const processStarted=performance.now();
    const run=spawnSync('taskset',['-c',job.cpus.join(','),process.execPath,`--max-old-space-size=${job.cell.heapMb}`,resolve('dist/src/research/historical-research.js'),'--worker',configPath],{encoding:'utf8',timeout:plan.timeoutMs,killSignal:'SIGKILL',maxBuffer:16*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
    const processWallMs=performance.now()-processStarted;
    writeFileSync(join(output,job.id+'.stdout.log'),run.stdout??'');writeFileSync(join(output,job.id+'.stderr.log'),run.stderr??'');
    let result: WorkerResult;
    try{result=JSON.parse(run.stdout);}catch{
      const progressPath=join(output,job.id+'.config.json.worker-progress.json');
      const partial=existsSync(progressPath)?JSON.parse(readFileSync(progressPath,'utf8')):{};
      result={...partial,status:'failed',stage:partial.stage??'worker-process',error:'No valid JSON result',node:process.version};
    }
    if(run.status!==0||run.error)result={...result,status:'failed',error:run.error?.message??result.error??'Worker exited '+run.status};
    const record={...result,id:job.id,repeat:job.repeat,cellId:job.cell.id,implementationId:job.implementation.id,exitStatus:run.status,signal:run.signal,executionError:run.error?.message??null,processWallMs};
    records.push(record);writeFileSync(join(output,job.id+'.json'),JSON.stringify(record,null,2)+'\n');
    writeFileSync(join(output,'progress.json'),JSON.stringify({startedAt,updatedAt:new Date().toISOString(),plannedWorkers:jobs.length,completedWorkers:records.length,passedWorkers:records.filter(r=>r.status==='passed').length,latestId:record.id},null,2)+'\n');
    process.stderr.write(`${records.length}/${jobs.length} ${record.id}: ${record.status}${record.trials?.[0]?' '+record.trials[0].wallMs.toFixed(1)+' ms':''}\n`);
  }
  const after=historicalResearchFingerprint(plan),sourceUnchanged=after.digest===sources.digest;
  if(!sourceUnchanged)writeFileSync(join(output,'sources-after.json'),JSON.stringify(after,null,2)+'\n');
  const cells=plan.cells.map(cell=>{
    const rows=records.filter(r=>r.cellId===cell.id),passed=rows.filter(r=>r.status==='passed');
    const expectedWorkers=plan.repeats*plan.implementations.length;
    const outputParity=passed.length===expectedWorkers&&new Set(passed.map(r=>r.trials?.[0].outputHash)).size===1;
    const inputParity=passed.length===expectedWorkers&&new Set(passed.map(r=>r.inputHash)).size===1;
    const eligible=sourceUnchanged&&outputParity&&inputParity&&passed.every(r=>r.inputUnchanged);
    const implementations=plan.implementations.map(implementation=>{const matching=passed.filter(r=>r.implementationId===implementation.id),trials=matching.map(r=>r.trials![0]);return {id:implementation.id,successfulRepeats:trials.length,plannedRepeats:plan.repeats,...(trials.length?{wallMs:median(trials.map(t=>t.wallMs)),cpuMs:median(trials.map(t=>t.cpuMs)),peakRssMb:median(trials.map(t=>t.peakRssMb)),maximumPeakRssMb:Math.max(...trials.map(t=>t.peakRssMb)),reportBytes:trials[0].bytes}:{} )};});
    const measured=implementations.filter(i=>i.successfulRepeats===plan.repeats&&i.wallMs!==undefined);
    const frontier=eligible?measured.filter(c=>!measured.some(o=>o!==c&&o.wallMs!<=c.wallMs!&&o.cpuMs!<=c.cpuMs!&&o.peakRssMb!<=c.peakRssMb!&&(o.wallMs!<c.wallMs!||o.cpuMs!<c.cpuMs!||o.peakRssMb!<c.peakRssMb!))).map(c=>c.id):[];
    return {id:cell.id,config:cell,eligible,inputParity,outputParity,implementations,frontier};
  });
  const summary={version:1,phase:plan.phase,startedAt,finishedAt:new Date().toISOString(),planHash:hash(plan),sourceDigest:sources.digest,sourceUnchanged,status:cells.every(c=>c.eligible)?'passed':'failed',plannedWorkers:jobs.length,completedWorkers:records.length,passedWorkers:records.filter(r=>r.status==='passed').length,cells,
    interpretation:'Cold full ledger-history call (selection, replay, valuation and returns) plus JSON serialization is the primary query measurement; fixture construction is measured separately, module import and input fingerprinting are excluded. Parent process wall time includes all worker stages and remains available for killed workers. Warm queries follow untimed independent checks, so their peak RAM includes those checks. Independent financial assertions and full output hash parity gate eligibility. First implementation is the control for paired analysis. Observed Pareto uses medians on the same workload only; it does not establish significance or promotion. Failed/time-limited workers remain in raw artifacts and cannot enter the frontier. Frontier eligibility conservatively requires every implementation and planned repeat in the cell to pass; a failing candidate excludes that entire cell from frontier selection.'};
  writeFileSync(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify({output,status:summary.status,workers:records.length,passedWorkers:summary.passedWorkers}));
  if(summary.status!=='passed')process.exitCode=1;
  return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv[2]==='--worker'){const result=await runHistoricalResearchWorker(JSON.parse(readFileSync(process.argv[3],'utf8')),process.argv[3]+'.worker-progress.json');console.log(JSON.stringify(result));if(result.status!=='passed')process.exitCode=1;}
  else {
    const args=process.argv.slice(2),flags=new Map<string,string>();
    for(let i=0;i<args.length;i+=2){if(!['--plan','--output'].includes(args[i])||!args[i+1]||flags.has(args[i]))throw new Error('Use --plan <json> --output <new directory>');flags.set(args[i],args[i+1]);}
    if(!flags.has('--plan')||!flags.has('--output'))throw new Error('Use --plan <json> --output <new directory>');
    await runHistoricalResearch(JSON.parse(readFileSync(flags.get('--plan')!,'utf8')),flags.get('--output')!);
  }
}
