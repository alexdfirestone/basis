import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cpus, release, totalmem } from 'node:os';
import { generateHistoricalWorkload, validateHistoricalResult, type HistoricalWorkload, type HistoricalWorkloadConfig } from './historical-workload.js';
import { historicalResearchFingerprint, type HistoricalResearchPlan } from './historical-research.js';
import type { AccountingEvent } from '../core/types.js';
import type { AccountingService } from '../api/service.js';
import type { EventStore } from '../api/store.js';
import type { ledgerHistory } from '../reports/ledger-history.js';

interface Implementation {id:string;moduleRoot:string;sourceRoots?:string[]}
interface Cell {id:string;workload:HistoricalWorkloadConfig;marketDataPath?:string}
export interface HistoricalServicePlan {
  version:1;phase:'smoke'|'measurement';purpose:string;implementations:Implementation[];cells:Cell[];
  repeats:number;orderSeed:number;timeoutMs:number;batchSize?:number;evidencePaths?:string[];
}
export interface HistoricalServiceJob {id:string;implementation:Implementation;cell:Cell;repeat:number;cpu:number;batchSize:number}
interface Metric {phase:string;status:'passed'|'failed';wallMs:number;cpuMs:number;processPeakRssMb:number;rssMb:number;heapUsedMb:number;databaseBytes:number;outputBytes?:number;outputHash?:string}
interface Result {status:'passed'|'failed';stage:string;node:string;error?:string;inputHash?:string;inputUnchanged?:boolean;workload?:unknown;
  metrics:Metric[];correction?:{event:AccountingEvent;signedDelta:string;expectedHash:string};checks?:unknown;cacheStats?:unknown;audit?:unknown}
type HistoryResult=ReturnType<typeof ledgerHistory>;
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const hash=(value:unknown)=>sha(JSON.stringify(value));
const json=(file:string,value:unknown)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n');
function cents(text:string):bigint {assert.match(text,/^-?\d+(?:\.\d{1,2})?$/,'Witness amounts must have cent precision');const negative=text.startsWith('-'),[whole,part='']=(negative?text.slice(1):text).split('.');return BigInt(whole+part.padEnd(2,'0'))*(negative?-1n:1n)}
function money(value:bigint):string {const sign=value<0n?'-':'',s=(value<0n?-value:value).toString().padStart(3,'0'),tail=s.slice(-2).replace(/0+$/,'');return sign+s.slice(0,-2)+(tail?'.'+tail:'')}
const plus=(text:string,delta:bigint)=>money(cents(text)+delta);
function inputHash(workload:HistoricalWorkload):string {const digest=createHash('sha256');for(const key of ['instruments','events'] as const){digest.update(key+'\n');for(const row of workload[key])digest.update(JSON.stringify(row)+'\n')}for(const key of ['input','options','expected','metadata'] as const)digest.update(key+'\n'+JSON.stringify(workload[key])+'\n');return digest.digest('hex')}
function bytes(path:string):number {return ['', '-wal','-shm'].reduce((total,suffix)=>{try{return total+statSync(path+suffix).size}catch{return total}},0)}

/** A terminal cash correction leaves investment profit and all return factors unchanged.
 * A private oracle profile avoids modifying other portfolios that share a sleeve. */
export function historicalServiceCorrection(workload:HistoricalWorkload) {
  assert.equal(workload.input.knownAt,undefined,'Correction experiment requires current knowledge');
  const date=workload.input.checkpoints.at(-1)!.date;
  const target=workload.events.findLast(event=>event.effectiveDate===date&&(event.type==='DEPOSIT'||event.type==='WITHDRAWAL')&&!event.supersedes);
  assert.ok(target,'Terminal external flow required');assert.ok(!target.currency||target.currency==='USD','Terminal flow must be USD');
  assert.ok(!workload.events.some(event=>event.supersedes===target.id),'Choose an unrevised terminal flow');
  const delta=target.type==='DEPOSIT'?2500n:-2500n;
  let latest=-Infinity;for(const event of workload.events)latest=Math.max(latest,Date.parse(event.recordedAt));
  const correction:AccountingEvent={...target,id:'research-flow-'+sha(target.id).slice(0,24),amount:plus(target.amount!,2500n),
    supersedes:target.id,recordedAt:new Date(latest+86400000).toISOString()};
  assert.ok(!workload.events.some(event=>event.id===correction.id),'Correction ID collision');
  const adjust=(checkpoints:HistoricalWorkload['expected']['checkpoints'])=>checkpoints.map((point,index)=>index!==checkpoints.length-1?point:{...point,
    contributedCapital:plus(point.contributedCapital,delta),accounting:{...point.accounting,
      cash:plus(point.accounting.cash,delta),nav:plus(point.accounting.nav,delta),
      ...(point.accounting.baseCash===undefined?{}:{baseCash:plus(point.accounting.baseCash,delta)})}});
  const expected={...workload.expected,checkpoints:adjust(workload.expected.checkpoints)};
  if(workload.metadata.shape==='portfolios') {
    const unit=Number(target.portfolioId.slice(1));assert.equal(target.portfolioId,'P'+unit);assert.ok(unit>=0&&unit<workload.metadata.units);
    const profiles=[...(workload.expected.profiles??[{checkpoints:workload.expected.unitCheckpoints,finalLots:workload.expected.finalLots}])];
    const indices=[...(workload.expected.unitProfileIndices??Array(workload.metadata.units).fill(0))];
    const source=profiles[indices[unit]];assert.ok(source,'Missing expected portfolio profile');
    indices[unit]=profiles.length;profiles.push({...source,checkpoints:adjust(source.checkpoints)});
    expected.profiles=profiles;expected.unitProfileIndices=indices;
  }
  return {event:correction,delta,signedDelta:money(delta),expectedWorkload:{...workload,expected}};
}
function verifyCorrection(original:HistoryResult,corrected:HistoryResult,workload:HistoricalWorkload,change:ReturnType<typeof historicalServiceCorrection>) {
  const validation=validateHistoricalResult(change.expectedWorkload,corrected);
  const normalized=structuredClone(corrected),last=normalized.snapshots.at(-1)!,period=normalized.periods.at(-1)!;
  const portfolio=last.portfolios.find(row=>row.portfolioId===change.event.portfolioId);assert.ok(portfolio,'Affected portfolio missing');
  last.nav=plus(last.nav,-change.delta);last.contributedCapital=plus(last.contributedCapital,-change.delta);
  portfolio.cash=plus(portfolio.cash,-change.delta);portfolio.nav=plus(portfolio.nav,-change.delta);
  if(portfolio.baseCash!==undefined)portfolio.baseCash=plus(portfolio.baseCash,-change.delta);
  period.closingNav=plus(period.closingNav,-change.delta);period.externalFlowAtEnd=plus(period.externalFlowAtEnd,-change.delta);
  assert.deepEqual(normalized,original,'Terminal correction changed something besides affected cash/NAV/capital/flow');
  validateHistoricalResult(workload,normalized);
  return {...validation,completeOutputInvariant:true};
}

export async function runHistoricalServiceWorker(job:HistoricalServiceJob,output:string):Promise<Result> {
  mkdirSync(output,{recursive:true});const database=join(output,'portfolio.sqlite'),progress=join(output,'progress.json');
  assert.ok(!existsSync(database),'Fresh database required');
  const result:Result={status:'failed',stage:'generation',node:process.version,metrics:[]};
  let store:EventStore|undefined,service:AccountingService|undefined;
  function stage(name:string){result.stage=name;json(progress,{...result,updatedAt:new Date().toISOString()})}
  function measure<T>(name:string,run:()=>T):T {
    stage(name);const start=performance.now(),cpu=process.cpuUsage();let passed=false;
    try{const value=run();passed=true;return value}finally{
      const used=process.cpuUsage(cpu),memory=process.memoryUsage();result.metrics.push({phase:name,status:passed?'passed':'failed',wallMs:performance.now()-start,
        cpuMs:(used.user+used.system)/1000,processPeakRssMb:process.resourceUsage().maxRSS/1024,rssMb:memory.rss/1024**2,heapUsedMb:memory.heapUsed/1024**2,databaseBytes:bytes(database)});
    }
  }
  function query(name:string):HistoryResult {const serialized=measure(name,()=>service!.ledgerHistoryJson(workload.input));const metric=result.metrics.at(-1)!;metric.outputBytes=Buffer.byteLength(serialized);metric.outputHash=sha(serialized);stage(name+'-independent-checks');return JSON.parse(serialized)}
  let workload:HistoricalWorkload;
  try {
    workload=measure('generation',()=>generateHistoricalWorkload(job.cell.marketDataPath?{...job.cell.workload,marketData:JSON.parse(readFileSync(resolve(job.cell.marketDataPath),'utf8'))}:job.cell.workload));
    result.workload=workload.metadata;result.inputHash=inputHash(workload);
    const change=historicalServiceCorrection(workload);result.correction={event:change.event,signedDelta:change.signedDelta,expectedHash:hash(change.expectedWorkload.expected)};
    stage('implementation-import');const root=resolve(job.implementation.moduleRoot);
    const {EventStore:Store}=await import(pathToFileURL(join(root,'api/store.js')).href) as typeof import('../api/store.js');
    const {AccountingService:Service}=await import(pathToFileURL(join(root,'api/service.js')).href) as typeof import('../api/service.js');
    const {AccountingEngine:Engine}=await import(pathToFileURL(join(root,'core/engine.js')).href) as typeof import('../core/engine.js');
    const cache={maxEntries:4,maxBytes:128*1024**2,maxProjectionEvents:0};
    const open=()=>{store=new Store(database);service=new Service(store,cache)};
    const close=()=>{store?.close();store=undefined;service=undefined};
    measure('validated-durable-ingestion',()=>{
      open();new Engine(workload.instruments,workload.options);store!.appendInstruments(workload.instruments);
      const policies=Object.entries(workload.options.pooledAverageCostBooks??{}).flatMap(([portfolioId,ids])=>ids.map(instrumentId=>({portfolioId,instrumentId,method:'POOLED_AVERAGE' as const})));
      if(policies.length)store!.appendBookPolicies(policies);
      // The service intentionally has no process-local default-method override.
      for(const event of workload.events)if(event.type==='SELL')assert.ok(event.disposalMethod||event.lotSelections,'Service fixture must explicitly elect disposal on every sale');
      const batch=job.batchSize||workload.events.length;
      for(let start=0;start<workload.events.length;start+=batch)service!.appendEvents(workload.events.slice(start,start+batch));
      close();
    });
    measure('reopen-with-integrity-check',open);
    const original=query('uncached-service-report');const originalChecks=validateHistoricalResult(workload,original);
    const before=service!.cacheStats();const cached=query('response-cache-hit');assert.deepEqual(cached,original);assert.equal(service!.cacheStats().hits,before.hits+1,'Identical request did not hit response cache');
    result.cacheStats={before,after:service!.cacheStats(),configuredBytes:cache.maxBytes};
    measure('validated-correction-append',()=>service!.appendEvents([change.event]));
    const corrected=query('corrected-service-report');const correctedChecks=verifyCorrection(original,corrected,workload,change);
    measure('restart-with-integrity-check',()=>{close();open()});
    const restarted=query('corrected-restart-report');assert.deepEqual(restarted,corrected,'Restart changed corrected report');
    verifyCorrection(original,restarted,workload,change);
    result.audit=measure('final-audit-check',()=>store!.verifyIntegrity());
    assert.equal(store!.events().length,workload.events.length+1,'Durable event count mismatch');
    result.checks={original:originalChecks,corrected:correctedChecks,restartParity:true};
    result.inputUnchanged=inputHash(workload)===result.inputHash;assert.ok(result.inputUnchanged,'Service modified source or expected corpus');
    measure('final-close',close);result.status='passed';stage('complete');
  } catch(error){result.error=error instanceof Error?error.stack:String(error)}
  finally {try{store?.close()}catch{}}
  json(progress,{...result,updatedAt:new Date().toISOString()});return result;
}

function affinity():number[]{const match=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);assert.ok(match,'CPU affinity unavailable');return match[1].split(',').flatMap(part=>{const [lo,hi]=part.split('-').map(Number);return Array.from({length:(hi??lo)-lo+1},(_,index)=>lo+index)})}
function fingerprint(plan:HistoricalServicePlan){const adapted:HistoricalResearchPlan={version:1,phase:'smoke',purpose:plan.purpose,repeats:plan.repeats,orderSeed:plan.orderSeed,timeoutMs:plan.timeoutMs,evidencePaths:plan.evidencePaths,
  implementations:plan.implementations.map(item=>({id:item.id,modulePath:join(item.moduleRoot,'api/service.js'),sourceRoots:item.sourceRoots??[item.moduleRoot]})),cells:plan.cells.map(cell=>({...cell,heapMb:2048,cpuCount:1}))};return historicalResearchFingerprint(adapted)}
function validatePlan(plan:HistoricalServicePlan){assert.equal(plan.version,1);assert.ok(['smoke','measurement'].includes(plan.phase));assert.ok(plan.purpose?.length);assert.ok(Number.isSafeInteger(plan.orderSeed));
  assert.ok(plan.phase==='smoke'?Number.isSafeInteger(plan.repeats)&&plan.repeats>=1&&plan.repeats<=3:plan.repeats===3,'Measurement requires three fresh paired repeats');
  assert.ok(Number.isSafeInteger(plan.timeoutMs)&&plan.timeoutMs>=1000&&plan.timeoutMs<=1800000);assert.ok(Number.isSafeInteger(plan.batchSize??10000)&&(plan.batchSize??10000)>=0);
  for(const items of [plan.cells,plan.implementations]){assert.ok(items.length>=1&&items.length<=20);assert.equal(new Set(items.map(item=>item.id)).size,items.length);for(const item of items)assert.match(item.id,/^[A-Za-z0-9_-]{1,100}$/)}
  for(const cell of plan.cells)assert.ok(!(cell.marketDataPath&&cell.workload.marketData),'Choose one market data source');}
export async function runHistoricalServiceBenchmark(plan:HistoricalServicePlan,output:string){
  validatePlan(plan);output=resolve(output);mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  const sources=fingerprint(plan),allowed=affinity(),startedAt=new Date().toISOString();let randomState=plan.orderSeed>>>0;
  const shuffled=<T>(input:T[])=>{const a=[...input];for(let i=a.length-1;i>0;i--){randomState=(Math.imul(randomState,1664525)+1013904223)>>>0;const j=randomState%(i+1);[a[i],a[j]]=[a[j],a[i]]}return a};
  const jobs:HistoricalServiceJob[]=[];for(let repeat=0;repeat<plan.repeats;repeat++)for(const cell of shuffled(plan.cells))for(const implementation of shuffled(plan.implementations))jobs.push({id:`${cell.id}-r${repeat}-${implementation.id}`,cell,implementation,repeat,cpu:allowed[0],batchSize:plan.batchSize??10000});
  json(join(output,'plan.json'),{plan,planHash:hash(plan),jobs,startedAt,sourceDigest:sources.digest});json(join(output,'sources.json'),sources);
  for(const [file,digest]of Object.entries(sources.files)){const within=relative(process.cwd(),resolve(file));assert.ok(within!=='..'&&!within.startsWith('../'),'Archive source must be inside workspace');const target=join(output,'source-snapshot',within);mkdirSync(dirname(target),{recursive:true});copyFileSync(resolve(file),target);assert.equal(sha(readFileSync(target)),digest,'Source changed during archive')}
  json(join(output,'environment.json'),{node:process.version,kernel:release(),cpuModel:cpus()[0]?.model,allowedCpus:allowed,affinity:[allowed[0]],heapMb:2048,totalMemoryBytes:totalmem(),responseCacheBytes:128*1024**2,
    scope:'Actual AccountingService and local durable SQLite, not HTTP/network. Filesystem/OS caches are not flushed. Reopened reports use a new service and empty response cache. Peak RSS is process lifetime high-water, including generation, earlier stages and untimed independent checks. CPU affinity is not a reservation; heap ceiling is not an RSS ceiling.'});
  const records:(Result&{id:string;cellId:string;implementationId:string;repeat:number;exitStatus:number|null;signal:string|null;processWallMs:number})[]=[];
  for(const job of jobs){const config=join(output,job.id+'.config.json'),folder=join(output,job.id);json(config,job);const start=performance.now();
    const child=spawnSync('taskset',['-c',String(job.cpu),process.execPath,'--max-old-space-size=2048',resolve('dist/src/research/historical-service-benchmark.js'),'--worker',config,folder],{encoding:'utf8',timeout:plan.timeoutMs,killSignal:'SIGKILL',maxBuffer:16*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
    writeFileSync(join(output,job.id+'.stdout.log'),child.stdout??'');writeFileSync(join(output,job.id+'.stderr.log'),child.stderr??'');
    let result:Result;try{result=JSON.parse(child.stdout);assert.ok(Array.isArray(result.metrics)&&typeof result.stage==='string','Invalid worker result')}catch{
      const progress=join(folder,'progress.json');let partial:Partial<Result>={node:process.version,metrics:[]};let progressError='';
      try{if(existsSync(progress))partial=JSON.parse(readFileSync(progress,'utf8'))}catch(error){progressError='; unreadable progress: '+String(error)}
      result={...partial,node:partial.node??process.version,metrics:Array.isArray(partial.metrics)?partial.metrics:[],status:'failed',stage:partial.stage??'worker-process',error:'Worker produced no valid JSON result'+progressError};
    }
    if(child.status!==0||child.error)result={...result,status:'failed',error:child.error?.message??result.error??'Worker exited '+child.status};
    const record={...result,id:job.id,cellId:job.cell.id,implementationId:job.implementation.id,repeat:job.repeat,exitStatus:child.status,signal:child.signal,processWallMs:performance.now()-start};records.push(record);json(join(output,job.id+'.json'),record);json(join(output,'progress.json'),{planned:jobs.length,finished:records.length,passed:records.filter(row=>row.status==='passed').length,last:job.id});process.stderr.write(`${records.length}/${jobs.length} ${job.id}: ${record.status}\n`);
  }
  const after=fingerprint(plan),sourceUnchanged=after.digest===sources.digest;if(!sourceUnchanged)json(join(output,'sources-after.json'),after);
  const median=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b);return(sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2};
  const cells=plan.cells.map(cell=>{const matching=records.filter(row=>row.cellId===cell.id),passed=matching.filter(row=>row.status==='passed');
    const inputParity=passed.length===plan.repeats*plan.implementations.length&&new Set(passed.map(row=>row.inputHash)).size===1;
    const correctionParity=new Set(passed.map(row=>hash(row.correction))).size===1;
    const phases=['uncached-service-report','response-cache-hit','corrected-service-report','corrected-restart-report'];
    const outputParity=phases.every(phase=>new Set(passed.map(row=>row.metrics.find(metric=>metric.phase===phase)?.outputHash)).size===1&&passed.every(row=>row.metrics.some(metric=>metric.phase===phase&&metric.outputHash)));
    return{id:cell.id,eligible:sourceUnchanged&&inputParity&&correctionParity&&outputParity&&passed.every(row=>row.inputUnchanged),inputParity,correctionParity,outputParity,
      implementations:plan.implementations.map(implementation=>{const rows=passed.filter(row=>row.implementationId===implementation.id);return{id:implementation.id,repeats:rows.length,stages:[...new Set(rows.flatMap(row=>row.metrics.map(metric=>metric.phase)))].map(phase=>{const measured=rows.flatMap(row=>row.metrics.filter(metric=>metric.phase===phase));return{phase,wallMs:median(measured.map(metric=>metric.wallMs)),cpuMs:median(measured.map(metric=>metric.cpuMs)),processPeakRssMb:median(measured.map(metric=>metric.processPeakRssMb)),databaseBytes:median(measured.map(metric=>metric.databaseBytes)),outputBytes:measured[0].outputBytes}})}})};});
  const summary={version:1,status:cells.every(cell=>cell.eligible)?'passed':'failed',startedAt,finishedAt:new Date().toISOString(),planHash:hash(plan),sourceDigest:sources.digest,sourceUnchanged,workers:records.length,passed:records.filter(row=>row.status==='passed').length,cells,
    interpretation:'Fresh process per implementation/repeat/cell; paired order randomized. Timings include actual service validation and FULL-synchronous SQLite commits. Ingestion includes database creation, instrument validation, selected event batch size and close/checkpoint. Reopen phases include mandatory source integrity verification. Report phases include SQLite reads, canonical replay, calculations and service JSON serialization. Cache-hit is verified. +25 USD terminal event correction changes only affected cash/NAV/capital/flow; independent expected profiles and full output invariance guard it. Audits, output hashing and financial checks are outside query timing. Peak RSS remains cumulative and cannot be attributed exclusively to a phase. No disk-cache flushing, network measurement, confidence interval or automatic promotion.'};
  json(join(output,'summary.json'),summary);return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv[2]==='--worker'){const result=await runHistoricalServiceWorker(JSON.parse(readFileSync(process.argv[3],'utf8')),process.argv[4]);console.log(JSON.stringify(result));if(result.status!=='passed')process.exitCode=1;}
  else{const args=process.argv.slice(2),flags=new Map<string,string>();for(let i=0;i<args.length;i+=2){assert.ok(['--plan','--output'].includes(args[i])&&args[i+1]&&!flags.has(args[i]),'Use --plan <json> --output <new directory>');flags.set(args[i],args[i+1])}assert.ok(flags.has('--plan')&&flags.has('--output'));const result=await runHistoricalServiceBenchmark(JSON.parse(readFileSync(flags.get('--plan')!,'utf8')),flags.get('--output')!);console.log(JSON.stringify({status:result.status,workers:result.workers,passed:result.passed}));if(result.status!=='passed')process.exitCode=1;}
}
