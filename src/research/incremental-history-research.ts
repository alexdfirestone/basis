import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { cpus, freemem, platform, release, totalmem } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { AccountingEvent, Instrument } from '../core/types.js';
import type { EngineOptions } from '../core/engine.js';
import type { LedgerHistoryInput } from '../reports/ledger-history.js';
import { historicalResearchFingerprint, type HistoricalResearchPlan } from './historical-research.js';

export interface IncrementalImplementation {
  id:string; mode:'full'|'incremental'; modulePath:string; exportName?:string;
  options?:Record<string,unknown>; sourceRoots?:string[];
}
export interface IncrementalCell {
  id:string; workload:Record<string,unknown>; heapMb:number; cpuCount:number; marketDataPath?:string;
}
export interface IncrementalResearchPlan {
  version:1; phase:'smoke'|'discovery'|'confirmation'|'capacity'; purpose:string;
  implementations:IncrementalImplementation[]; cells:IncrementalCell[];
  repeats:number; orderSeed:number; timeoutMs:number; evidencePaths?:string[];
  /** Explicit fixture module for reproducibility and independently testable harness failures. */
  workloadModulePath?:string;
}
export interface IncrementalJob {
  id:string; cell:IncrementalCell; implementation:IncrementalImplementation;
  repeat:number; cpus:number[]; workloadModulePath?:string;
}
interface DailyStage {id:string;events:AccountingEvent[];input:LedgerHistoryInput;expected:unknown}
interface DailyWorkload {instruments:Instrument[];stages:DailyStage[];options?:EngineOptions;metadata:unknown}
interface WorkloadModule {
  generateDailyHistoryWorkload(config:Record<string,unknown>):DailyWorkload;
  validateDailyHistoryResult(workload:DailyWorkload,stage:DailyStage,result:unknown):unknown;
}
interface Projector {project(instruments:Instrument[],events:AccountingEvent[],input:LedgerHistoryInput,options?:EngineOptions):unknown;readonly stats:unknown}
interface Trial {
  stageId:string;inputHash:string;events:number;checkpoints:number;wallMs:number;cpuMs:number;
  bytes:number;outputHash:string;peakRssMb:number;rssMb:number;heapUsedMb:number;
  projectionStats:unknown;independentChecks?:unknown;
}
export interface IncrementalWorkerResult {
  status:'passed'|'failed';stage:string;error?:string;node:string;
  generation?:{wallMs:number;cpuMs:number;peakRssMb:number;rssMb:number};
  workload?:unknown;inputHash?:string;inputUnchanged?:boolean;implementationHash?:string;
  workloadModuleHash?:string;stageIds?:string[];trials:Trial[];
}
const serialize=(value:unknown)=>JSON.stringify(value,(_key,v)=>typeof v==='bigint'?v.toString():v);
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const hash=(value:unknown)=>sha(serialize(value));
const json=(file:string,value:unknown)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n');
const cpuMs=(start:NodeJS.CpuUsage)=>{const used=process.cpuUsage(start);return(used.user+used.system)/1000};
const median=(xs:number[])=>{const a=[...xs].sort((a,b)=>a-b);return(a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2};
function optionalRead(path:string):string|null {try{return readFileSync(path,'utf8').trim()}catch{return null}}
function affinity():number[]{
  const match=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);
  assert.ok(match,'CPU affinity unavailable');
  return match[1].split(',').flatMap(value=>{const[a,b]=value.split('-').map(Number);return Array.from({length:(b??a)-a+1},(_,i)=>a+i)});
}
function fixturePath(explicit?:string){return resolve(explicit??'dist/src/research/daily-history-workload.js')}
/** Incremental digest avoids one giant serialization of a multi-million-event stage. */
function stageHash(workload:DailyWorkload,stage:DailyStage):string {
  const digest=createHash('sha256');
  for(const [name,rows]of [['instruments',workload.instruments],['events',stage.events]] as const){
    digest.update(name+'\n'+rows.length+'\n');for(const row of rows)digest.update(serialize(row)+'\n');
  }
  digest.update(serialize({input:stage.input,options:workload.options,expected:stage.expected}));return digest.digest('hex');
}
function workloadHash(workload:DailyWorkload):string{return hash({metadata:workload.metadata,stages:workload.stages.map(stage=>({id:stage.id,hash:stageHash(workload,stage)}))})}

export async function runIncrementalHistoryWorker(job:IncrementalJob,progressPath:string):Promise<IncrementalWorkerResult>{
  const record:IncrementalWorkerResult={status:'failed',stage:'fixture-import',node:process.version,trials:[]};
  const stage=(name:string)=>{record.stage=name;json(progressPath,{...record,updatedAt:new Date().toISOString()})};
  try{
    stage('fixture-import');const workloadModulePath=fixturePath(job.workloadModulePath);
    record.workloadModuleHash=sha(readFileSync(workloadModulePath));
    const module=await import(pathToFileURL(workloadModulePath).href) as WorkloadModule;
    assert.equal(typeof module.generateDailyHistoryWorkload,'function');assert.equal(typeof module.validateDailyHistoryResult,'function');
    const config=job.cell.marketDataPath?{...job.cell.workload,marketData:JSON.parse(readFileSync(resolve(job.cell.marketDataPath),'utf8'))}:job.cell.workload;
    stage('generation');const start=performance.now(),cpu=process.cpuUsage();
    const workload=module.generateDailyHistoryWorkload(config);
    record.generation={wallMs:performance.now()-start,cpuMs:cpuMs(cpu),peakRssMb:process.resourceUsage().maxRSS/1024,rssMb:process.memoryUsage().rss/1024**2};
    record.workload=workload.metadata;record.stageIds=workload.stages.map(s=>s.id);
    assert.ok(record.stageIds.length>0,'No workload stages');assert.equal(new Set(record.stageIds).size,record.stageIds.length,'Duplicate stage ID');
    stage('input-fingerprint');record.inputHash=workloadHash(workload);
    const stageHashes=workload.stages.map(s=>stageHash(workload,s));
    stage('implementation-import');const modulePath=resolve(job.implementation.modulePath);
    record.implementationHash=sha(readFileSync(modulePath));const imported=await import(pathToFileURL(modulePath).href);
    const exported=imported[job.implementation.exportName??(job.implementation.mode==='full'?'ledgerHistory':'IncrementalLedgerHistory')];
    assert.equal(typeof exported,'function','Missing implementation export');
    let projector:Projector|undefined;
    // Construction is part of the first query timer, so setup cost is not hidden.
    for(let index=0;index<workload.stages.length;index++){
      const operation=workload.stages[index];stage('query:'+operation.id);
      const queryStart=performance.now(),queryCpu=process.cpuUsage();
      if(job.implementation.mode==='incremental'&&!projector)projector=new exported(job.implementation.options??{}) as Projector;
      const result=job.implementation.mode==='full'
        ?await exported(workload.instruments,operation.events,operation.input,workload.options)
        :await projector!.project(workload.instruments,operation.events,operation.input,workload.options);
      const serialized=JSON.stringify(result);
      const wallMs=performance.now()-queryStart,consumed=cpuMs(queryCpu),peakRssMb=process.resourceUsage().maxRSS/1024,memory=process.memoryUsage();
      const trial:Trial={stageId:operation.id,inputHash:stageHashes[index],events:operation.events.length,checkpoints:operation.input.checkpoints.length,
        wallMs,cpuMs:consumed,bytes:Buffer.byteLength(serialized),outputHash:sha(serialized),peakRssMb,rssMb:memory.rss/1024**2,heapUsedMb:memory.heapUsed/1024**2,
        projectionStats:projector?structuredClone(projector.stats):null};
      record.trials.push(trial);stage('independent-outcomes:'+operation.id);
      trial.independentChecks=module.validateDailyHistoryResult(workload,operation,result)??null;
    }
    stage('input-immutability');record.inputUnchanged=workloadHash(workload)===record.inputHash;
    assert.ok(record.inputUnchanged,'Query modified workload, request, expectation or metadata');
    assert.equal(sha(readFileSync(modulePath)),record.implementationHash,'Implementation changed during worker');
    assert.equal(sha(readFileSync(workloadModulePath)),record.workloadModuleHash,'Workload module changed during worker');
    record.status='passed';stage('complete');
  }catch(error){record.error=error instanceof Error?error.stack:String(error)}
  json(progressPath,{...record,updatedAt:new Date().toISOString()});return record;
}

export function readFailedIncrementalWorker(progressPath:string):IncrementalWorkerResult {
  let partial:Partial<IncrementalWorkerResult>={};let progressError='';
  try{if(existsSync(progressPath))partial=JSON.parse(readFileSync(progressPath,'utf8'))}catch(error){progressError='; unreadable progress: '+String(error)}
  return {...partial,status:'failed',stage:typeof partial.stage==='string'?partial.stage:'worker-process',node:partial.node??process.version,
    trials:Array.isArray(partial.trials)?partial.trials:[],error:'No valid worker JSON result'+progressError};
}
export function validateIncrementalResearchPlan(plan:IncrementalResearchPlan):void {
  assert.equal(plan.version,1,'Unsupported plan version');assert.ok(['smoke','discovery','confirmation','capacity'].includes(plan.phase),'Invalid phase');
  assert.ok(typeof plan.purpose==='string'&&plan.purpose.length>0,'Document purpose');
  assert.ok(Number.isSafeInteger(plan.repeats)&&plan.repeats>=1&&plan.repeats<=100,'Invalid repeats');
  if(plan.phase==='confirmation')assert.ok(plan.repeats>=7,'Confirmation requires at least seven fresh paired repeats');
  assert.ok(Number.isSafeInteger(plan.timeoutMs)&&plan.timeoutMs>=1000&&plan.timeoutMs<=1800000,'Invalid timeout');assert.ok(Number.isSafeInteger(plan.orderSeed),'Invalid seed');
  assert.ok(plan.implementations.length>=1&&plan.implementations.length<=12,'Invalid implementation count');assert.ok(plan.cells.length>=1&&plan.cells.length<=100,'Invalid cell count');
  const cpus=affinity();
  for(const items of [plan.cells,plan.implementations]){assert.equal(new Set(items.map(item=>item.id)).size,items.length,'Duplicate ID');for(const item of items)assert.match(item.id,/^[A-Za-z0-9_-]{1,100}$/,'Unsafe ID')}
  for(const implementation of plan.implementations)assert.ok(['full','incremental'].includes(implementation.mode),'Invalid implementation mode');
  for(const cell of plan.cells){assert.ok(!(cell.marketDataPath&&cell.workload.marketData),'Choose marketData or marketDataPath');assert.ok(Number.isSafeInteger(cell.heapMb)&&cell.heapMb>=128&&cell.heapMb<=8192,'Invalid heap ceiling');assert.ok(Number.isSafeInteger(cell.cpuCount)&&cell.cpuCount>=1&&cell.cpuCount<=cpus.length,'Unavailable affinity')}
}
function fingerprint(plan:IncrementalResearchPlan){
  const adapted:HistoricalResearchPlan={...plan,repeats:Math.min(plan.repeats,50),
    implementations:plan.implementations.map(item=>({id:item.id,modulePath:item.modulePath,sourceRoots:item.sourceRoots})),
    cells:plan.cells.map(cell=>({...cell,workload:cell.workload as unknown as HistoricalResearchPlan['cells'][number]['workload']})),
    evidencePaths:[...(plan.evidencePaths??[]),fixturePath(plan.workloadModulePath)]};
  return historicalResearchFingerprint(adapted);
}
type RecordResult=IncrementalWorkerResult&{id:string;repeat:number;cellId:string;implementationId:string;exitStatus:number|null;signal:string|null;executionError:string|null;processWallMs:number};
export async function runIncrementalHistoryResearch(plan:IncrementalResearchPlan,output:string){
  validateIncrementalResearchPlan(plan);output=resolve(output);mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  const sources=fingerprint(plan),startedAt=new Date().toISOString(),allowed=affinity();let rng=plan.orderSeed>>>0;
  const shuffle=<T>(values:T[])=>{const a=[...values];for(let i=a.length-1;i>0;i--){rng=(Math.imul(rng,1664525)+1013904223)>>>0;const j=rng%(i+1);[a[i],a[j]]=[a[j],a[i]]}return a};
  const jobs:IncrementalJob[]=[];for(let repeat=0;repeat<plan.repeats;repeat++)for(const cell of shuffle(plan.cells))for(const implementation of shuffle(plan.implementations))jobs.push({id:`${cell.id}-r${repeat}-${implementation.id}`,cell,implementation,repeat,cpus:allowed.slice(0,cell.cpuCount),workloadModulePath:plan.workloadModulePath});
  json(join(output,'plan.json'),{plan,planHash:hash(plan),startedAt,sourceDigest:sources.digest,jobs});json(join(output,'sources.json'),sources);
  for(const[file,digest]of Object.entries(sources.files)){
    const within=relative(process.cwd(),resolve(file));assert.ok(within!=='..'&&!within.startsWith('../'),'Snapshot outside workspace');
    const target=join(output,'source-snapshot',within);mkdirSync(dirname(target),{recursive:true});copyFileSync(resolve(file),target);assert.equal(sha(readFileSync(target)),digest,'Source changed while archiving '+file);
  }
  json(join(output,'environment.json'),{node:process.version,platform:platform(),kernel:release(),cpuModel:cpus()[0]?.model,allowedCpus:allowed,totalMemoryBytes:totalmem(),freeMemoryBytes:freemem(),cgroupCpuMax:optionalRead('/sys/fs/cgroup/cpu.max'),cgroupMemoryMax:optionalRead('/sys/fs/cgroup/memory.max'),
    interpretation:'Workers are sequential and fresh; operation stages reuse one projector. Affinity is not a reservation and V8 old-space is not an RSS limit. RSS peaks include generation, retained stage inputs and prior independent checks. No GC is forced. Module import and fixture generation are outside query timing; projector construction is in first query.'});
  const records:RecordResult[]=[];
  for(const job of jobs){
    const config=join(output,job.id+'.config.json');json(config,job);const start=performance.now();
    const child=spawnSync('taskset',['-c',job.cpus.join(','),process.execPath,`--max-old-space-size=${job.cell.heapMb}`,resolve('dist/src/research/incremental-history-research.js'),'--worker',config],{encoding:'utf8',timeout:plan.timeoutMs,killSignal:'SIGKILL',maxBuffer:32*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
    writeFileSync(join(output,job.id+'.stdout.log'),child.stdout??'');writeFileSync(join(output,job.id+'.stderr.log'),child.stderr??'');
    let result:IncrementalWorkerResult;
    try{result=JSON.parse(child.stdout);assert.ok(Array.isArray(result.trials)&&typeof result.stage==='string','Invalid worker JSON')}catch{result=readFailedIncrementalWorker(config+'.worker-progress.json')}
    if(child.status!==0||child.error)result={...result,status:'failed',error:child.error?.message??result.error??'Worker exited '+child.status};
    const record:RecordResult={...result,id:job.id,repeat:job.repeat,cellId:job.cell.id,implementationId:job.implementation.id,exitStatus:child.status,signal:child.signal,executionError:child.error?.message??null,processWallMs:performance.now()-start};
    records.push(record);json(join(output,job.id+'.json'),record);json(join(output,'progress.json'),{startedAt,updatedAt:new Date().toISOString(),plannedWorkers:jobs.length,completedWorkers:records.length,passedWorkers:records.filter(row=>row.status==='passed').length,latestId:job.id});
    process.stderr.write(`${records.length}/${jobs.length} ${job.id}: ${record.status} (${record.trials.length} queries)\n`);
  }
  const after=fingerprint(plan),sourceUnchanged=after.digest===sources.digest;if(!sourceUnchanged)json(join(output,'sources-after.json'),after);
  const cells=plan.cells.map(cell=>{
    const rows=records.filter(row=>row.cellId===cell.id),passed=rows.filter(row=>row.status==='passed');
    const expected=plan.repeats*plan.implementations.length,ids=rows.find(row=>row.stageIds?.length)?.stageIds??[];
    const complete=passed.length===expected&&ids.length>0&&passed.every(row=>serialize(row.stageIds)===serialize(ids)&&serialize(row.trials.map(t=>t.stageId))===serialize(ids));
    const inputParity=complete&&new Set(passed.map(row=>row.inputHash)).size===1;
    const outputParity=complete&&ids.every(id=>new Set(passed.map(row=>row.trials.find(t=>t.stageId===id)!.outputHash)).size===1);
    const eligible=sourceUnchanged&&inputParity&&outputParity&&passed.every(row=>row.inputUnchanged);
    const stages=ids.map(id=>({id,inputParity:complete&&new Set(passed.map(row=>row.trials.find(t=>t.stageId===id)!.inputHash)).size===1,
      implementations:plan.implementations.map(implementation=>{const trials=passed.filter(row=>row.implementationId===implementation.id).flatMap(row=>row.trials.filter(t=>t.stageId===id));
        return{id:implementation.id,successfulRepeats:trials.length,plannedRepeats:plan.repeats,...(trials.length?{wallMs:median(trials.map(t=>t.wallMs)),cpuMs:median(trials.map(t=>t.cpuMs)),peakRssMb:median(trials.map(t=>t.peakRssMb)),maximumPeakRssMb:Math.max(...trials.map(t=>t.peakRssMb)),rssMb:median(trials.map(t=>t.rssMb)),reportBytes:trials[0].bytes,events:trials[0].events,checkpoints:trials[0].checkpoints}:{} )};})}));
    const sequences=plan.implementations.map(implementation=>{const workers=passed.filter(row=>row.implementationId===implementation.id);return{id:implementation.id,successfulRepeats:workers.length,...(workers.length?{wallMs:median(workers.map(row=>row.trials.reduce((sum,t)=>sum+t.wallMs,0))),cpuMs:median(workers.map(row=>row.trials.reduce((sum,t)=>sum+t.cpuMs,0))),peakRssMb:median(workers.map(row=>Math.max(...row.trials.map(t=>t.peakRssMb))))}:{})}});
    return{id:cell.id,config:cell,eligible,inputParity,outputParity,stageIds:ids,stages,sequences};
  });
  const summary={version:1,phase:plan.phase,startedAt,finishedAt:new Date().toISOString(),planHash:hash(plan),sourceDigest:sources.digest,sourceUnchanged,status:cells.every(cell=>cell.eligible)?'passed':'failed',plannedWorkers:jobs.length,completedWorkers:records.length,passedWorkers:records.filter(row=>row.status==='passed').length,cells,
    interpretation:'Each stage times complete query, incremental validation/search/restore/capture and JSON serialization; first stage includes projector construction. Fixture generation, module import, input hashes, output hashes, stats reads and independent assertions are outside timing. Later RSS peaks include all earlier stages and checks. Input immutability, independent accounting and exact serialized-output parity gate every cell. Entire operation sequence reuses one projector; corrections may branch to base history as explicitly generated. n=1 is capacity evidence only. No candidate promotion or outlier exclusion.'};
  json(join(output,'summary.json'),summary);return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv[2]==='--worker'){
    const result=await runIncrementalHistoryWorker(JSON.parse(readFileSync(process.argv[3],'utf8')),process.argv[3]+'.worker-progress.json');console.log(JSON.stringify(result));if(result.status!=='passed')process.exitCode=1;
  }else{
    const args=process.argv.slice(2),flags=new Map<string,string>();for(let i=0;i<args.length;i+=2){assert.ok(['--plan','--output'].includes(args[i])&&args[i+1]&&!flags.has(args[i]),'Use --plan <json> --output <new directory>');flags.set(args[i],args[i+1])}
    assert.ok(flags.has('--plan')&&flags.has('--output'),'Use --plan <json> --output <new directory>');
    const result=await runIncrementalHistoryResearch(JSON.parse(readFileSync(flags.get('--plan')!,'utf8')),flags.get('--output')!);console.log(JSON.stringify({status:result.status,workers:result.completedWorkers,passed:result.passedWorkers}));if(result.status!=='passed')process.exitCode=1;
  }
}
