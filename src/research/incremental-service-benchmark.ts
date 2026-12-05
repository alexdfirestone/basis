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
import type { AccountingService, ReportCacheOptions } from '../api/service.js';
import type { EventStore } from '../api/store.js';
import type { ledgerHistory, LedgerHistoryInput } from '../reports/ledger-history.js';

interface Implementation {id:string;moduleRoot:string;sourceRoots?:string[];serviceOptions?:ReportCacheOptions}
interface Cell {id:string;workload:HistoricalWorkloadConfig;marketDataPath?:string}
export interface IncrementalServicePlan {
  version:1;phase:'smoke'|'discovery'|'confirmation';purpose:string;implementations:Implementation[];cells:Cell[];
  repeats:number;orderSeed:number;timeoutMs:number;batchSize?:number;evidencePaths?:string[];
}
export interface IncrementalServiceJob {id:string;implementation:Implementation;cell:Cell;repeat:number;cpu:number;batchSize:number}
interface Metric {historyStats?:unknown;validationStats?:unknown;phase:string;status:'passed'|'failed';wallMs:number;cpuMs:number;processPeakRssMb:number;rssMb:number;heapUsedMb:number;databaseBytes:number;outputBytes?:number;outputHash?:string}
interface Result {status:'passed'|'failed';stage:string;node:string;error?:string;inputHash?:string;inputUnchanged?:boolean;workload?:unknown;
  metrics:Metric[];repricing?:unknown;secondCorrection?:unknown;expectedEventCount?:number;correction?:{event:AccountingEvent;signedDelta:string;expectedHash:string};checks?:unknown;cacheStats?:unknown;audit?:unknown}
type HistoryResult=ReturnType<typeof ledgerHistory>;
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const hash=(value:unknown)=>sha(JSON.stringify(value));
const json=(file:string,value:unknown)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n');
function cents(text:string):bigint {assert.match(text,/^-?\d+(?:\.\d{1,2})?$/,'Witness amounts must have cent precision');const negative=text.startsWith('-'),[whole,part='']=(negative?text.slice(1):text).split('.');return BigInt(whole+part.padEnd(2,'0'))*(negative?-1n:1n)}
function money(value:bigint):string {const sign=value<0n?'-':'',s=(value<0n?-value:value).toString().padStart(3,'0'),tail=s.slice(-2).replace(/0+$/,'');return sign+s.slice(0,-2)+(tail?'.'+tail:'')}
const plus=(text:string,delta:bigint)=>money(cents(text)+delta);
function inputHash(workload:HistoricalWorkload):string {const digest=createHash('sha256');for(const key of ['instruments','events'] as const){digest.update(key+'\n');for(const row of workload[key])digest.update(JSON.stringify(row)+'\n')}for(const key of ['input','options','expected','metadata'] as const)digest.update(key+'\n'+JSON.stringify(workload[key])+'\n');return digest.digest('hex')}
function bytes(path:string):number {return ['', '-wal','-shm'].reduce((total,suffix)=>{try{return total+statSync(path+suffix).size}catch{return total}},0)}

// Independent rational return calculation for the repriced oracle. This uses
// only independently expected ledger amounts, never a production report.
type Fraction={n:bigint;d:bigint};
const gcd=(a:bigint,b:bigint):bigint=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){const r=a%b;a=b;b=r}return a||1n};
const fraction=(n:bigint,d=1n):Fraction=>{assert.ok(d!==0n);if(d<0n){n=-n;d=-d}const g=gcd(n,d);return{n:n/g,d:d/g}};
const add=(a:Fraction,b:Fraction)=>fraction(a.n*b.d+b.n*a.d,a.d*b.d);
const mul=(a:Fraction,b:Fraction)=>fraction(a.n*b.n,a.d*b.d);
const returnScale=10n**48n;
function returnUnits(f:Fraction){const sign=f.n<0n?-1n:1n,n=(f.n<0n?-f.n:f.n)*returnScale;let q=n/f.d;const r=n%f.d;if(r*2n>f.d||r*2n===f.d&&q%2n!==0n)q++;return sign*q}
function returnText(n:bigint){const sign=n<0n?'-':'',s=(n<0n?-n:n).toString().padStart(49,'0'),tail=s.slice(-48).replace(/0+$/,'');return sign+s.slice(0,-48)+(tail?'.'+tail:'')}
const components=['realized','unrealized','recognizedIncome','netAccruedIncome','fees','rounding'] as const;
function independentReturns(points:HistoricalWorkload['expected']['checkpoints']) {
  let wealth=fraction(1n);const linked=Object.fromEntries(components.map(k=>[k,fraction(0n)])) as Record<typeof components[number],Fraction>,periodReturns:string[]=[];
  for(let i=1;i<points.length;i++){
    const open=points[i-1],close=points[i],base=cents(open.accounting.nav),flow=cents(close.contributedCapital)-cents(open.contributedCapital);
    const pnl=cents(close.accounting.nav)-base-flow,rate=fraction(pnl,base);let accounted=0n;
    periodReturns.push(returnText(returnUnits(rate)));
    for(const key of components){const delta=cents(close.cumulativePnl[key])-cents(open.cumulativePnl[key]);accounted+=delta;linked[key]=add(linked[key],mul(wealth,fraction(delta,base)))}
    assert.equal(accounted,pnl);wealth=mul(wealth,add(fraction(1n),rate));
  }
  const total=add(wealth,fraction(-1n)),units=Object.fromEntries(components.map(key=>[key,returnUnits(linked[key])])) as Record<typeof components[number],bigint>;
  units.rounding+=returnUnits(total)-Object.values(units).reduce((a,b)=>a+b,0n);
  return{timeWeightedReturn:returnText(returnUnits(total)),periodReturns,linkedContributions:Object.fromEntries(components.map(key=>[key,returnText(units[key])]))};
}

/** Reprice only the terminal equity marks by exactly USD1. Lot quantities from
 * the independent oracle determine market value and unrealized profit changes. */
export function incrementalServiceRepricing(workload:HistoricalWorkload):HistoricalWorkload {
  const equityIds=new Set(workload.instruments.filter(instrument=>instrument.assetClass==='equity').map(instrument=>instrument.id));
  const baseEquityIds=new Set([...equityIds].map(id=>id.replace(/^u\d+:/,'')));
  const delta=(lots:HistoricalWorkload['expected']['finalLots'])=>lots.reduce((total,lot)=>total+(baseEquityIds.has(lot.instrumentId)?BigInt(lot.quantity)*100n:0n),0n);
  const adjust=(points:HistoricalWorkload['expected']['checkpoints'],amount:bigint)=>points.map((point,index)=>index!==points.length-1?point:{...point,
    accounting:{...point.accounting,marketValue:plus(point.accounting.marketValue,amount),unrealizedPnl:plus(point.accounting.unrealizedPnl,amount),nav:plus(point.accounting.nav,amount)},
    cumulativePnl:{...point.cumulativePnl,unrealized:plus(point.cumulativePnl.unrealized,amount)}});
  const profiles=workload.expected.profiles?.map(profile=>({...profile,checkpoints:adjust(profile.checkpoints,delta(profile.finalLots))}));
  const total=workload.expected.profiles?workload.expected.unitProfileIndices!.reduce((n,index)=>n+delta(workload.expected.profiles![index].finalLots),0n):delta(workload.expected.finalLots)*BigInt(workload.metadata.units);
  const checkpoints=adjust(workload.expected.checkpoints,total);
  const marks=workload.input.checkpoints.map((mark,index)=>index!==workload.input.checkpoints.length-1?mark:{...mark,prices:Object.fromEntries(Object.entries(mark.prices).map(([id,price])=>[id,equityIds.has(id)?plus(price,100n):price]))});
  assert.ok(total>0n,'Repricing must change an actually held equity');
  return{...workload,input:{...workload.input,checkpoints:marks},expected:{...workload.expected,checkpoints,unitCheckpoints:adjust(workload.expected.unitCheckpoints,delta(workload.expected.finalLots)),
    ...(profiles?{profiles}:{}),...independentReturns(checkpoints)}};
}

/** A terminal cash correction leaves investment profit and all return factors unchanged.
 * A private oracle profile avoids modifying other portfolios that share a sleeve. */
export function incrementalServiceCorrection(workload:HistoricalWorkload) {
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
export function verifyIncrementalServiceCorrection(original:HistoryResult,corrected:HistoryResult,workload:HistoricalWorkload,change:ReturnType<typeof incrementalServiceCorrection>) {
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

export async function runIncrementalServiceWorker(job:IncrementalServiceJob,output:string):Promise<Result> {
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
  function query(name:string,input:LedgerHistoryInput):HistoryResult {
    const serialized=measure(name,()=>service!.ledgerHistoryJson(input)),metric=result.metrics.at(-1)!;
    const instrumented=service as unknown as {historyStats?:()=>unknown;validationStats?:()=>unknown};
    // Cached responses do not execute the projector; never label stale stats
    // from the preceding query as work performed by the cache-hit stage.
    if(name!=='response-cache-hit')metric.historyStats=instrumented.historyStats?.();
    metric.validationStats=instrumented.validationStats?.();
    metric.outputBytes=Buffer.byteLength(serialized);metric.outputHash=sha(serialized);stage(name+'-independent-checks');return JSON.parse(serialized);
  }
  try {
    const workload=measure('generation',()=>generateHistoricalWorkload(job.cell.marketDataPath?{...job.cell.workload,marketData:JSON.parse(readFileSync(resolve(job.cell.marketDataPath),'utf8'))}:job.cell.workload));
    result.workload=workload.metadata;result.inputHash=inputHash(workload);
    const repriced=incrementalServiceRepricing(workload),repricedHash=inputHash(repriced);
    result.repricing={inputHash:repricedHash,expectedHash:hash(repriced.expected),scope:'USD1 higher terminal marks for held equities; no event changes'};
    const change=incrementalServiceCorrection(repriced);result.correction={event:change.event,signedDelta:change.signedDelta,expectedHash:hash(change.expectedWorkload.expected)};
    const change2={...incrementalServiceCorrection(change.expectedWorkload),event:{...change.event,id:change.event.id+'-second',supersedes:change.event.id,
      amount:plus(change.event.amount!,2500n),recordedAt:new Date(Date.parse(change.event.recordedAt)+86400000).toISOString()}};
    result.secondCorrection={event:change2.event,signedDelta:change2.signedDelta,expectedHash:hash(change2.expectedWorkload.expected)};
    stage('implementation-import');const root=resolve(job.implementation.moduleRoot);
    const {EventStore:Store}=await import(pathToFileURL(join(root,'api/store.js')).href) as typeof import('../api/store.js');
    const {AccountingService:Service}=await import(pathToFileURL(join(root,'api/service.js')).href) as typeof import('../api/service.js');
    const {AccountingEngine:Engine}=await import(pathToFileURL(join(root,'core/engine.js')).href) as typeof import('../core/engine.js');
    const cache:ReportCacheOptions={maxEntries:4,maxBytes:128*1024**2,maxProjectionEvents:0,...job.implementation.serviceOptions};
    const open=()=>{store=new Store(database);service=new Service(store,cache)};
    const close=()=>{store?.close();store=undefined;service=undefined};
    measure('validated-durable-ingestion',()=>{
      open();new Engine(workload.instruments,workload.options);store!.appendInstruments(workload.instruments);
      const policies=Object.entries(workload.options.pooledAverageCostBooks??{}).flatMap(([portfolioId,ids])=>ids.map(instrumentId=>({portfolioId,instrumentId,method:'POOLED_AVERAGE' as const})));
      if(policies.length)store!.appendBookPolicies(policies);
      for(const event of workload.events)if(event.type==='SELL')assert.ok(event.disposalMethod||event.lotSelections,'Service fixture requires explicit sale elections');
      const batch=job.batchSize||workload.events.length;
      for(let start=0;start<workload.events.length;start+=batch)service!.appendEvents(workload.events.slice(start,start+batch));
      close();
    });
    measure('reopen-with-integrity-check',open);
    const original=query('uncached-service-report',workload.input),originalChecks=validateHistoricalResult(workload,original);
    const before=service!.cacheStats();const cached=query('response-cache-hit',workload.input);
    assert.deepEqual(cached,original);assert.equal(service!.cacheStats().hits,before.hits+1,'Identical request did not hit response cache');
    const beforeReprice=service!.cacheStats();const marked=query('repriced-service-report',repriced.input),repricedChecks=validateHistoricalResult(repriced,marked);
    assert.equal(service!.cacheStats().misses,beforeReprice.misses+1,'Changed prices did not miss response cache');assert.notDeepEqual(marked,original,'Reprice did not change output');
    result.cacheStats={before,after:service!.cacheStats(),beforeReprice,configured:cache};
    // Reports do not warm append validation. The first correction therefore
    // exercises a cold validator; the second uses the retained corrected engine.
    measure('cold-validated-correction-append',()=>service!.appendEvents([change.event]));
    const corrected=query('cold-corrected-service-report',repriced.input),correctedChecks=verifyIncrementalServiceCorrection(marked,corrected,repriced,change);
    measure('warm-validated-correction-append',()=>service!.appendEvents([change2.event]));
    const twice=query('warm-corrected-service-report',repriced.input),secondChecks=verifyIncrementalServiceCorrection(corrected,twice,change.expectedWorkload,change2);
    measure('restart-with-integrity-check',()=>{close();open()});
    const restarted=query('corrected-restart-report',repriced.input);assert.deepEqual(restarted,twice,'Restart changed corrected report');
    verifyIncrementalServiceCorrection(corrected,restarted,change.expectedWorkload,change2);
    result.audit=measure('final-audit-check',()=>store!.verifyIntegrity());
    result.expectedEventCount=workload.events.length+2;
    const durable=store!.events();assert.equal(durable.length,result.expectedEventCount,'Durable event count mismatch');
    assert.deepEqual(durable.find(event=>event.id===change.event.id),change.event);assert.deepEqual(durable.find(event=>event.id===change2.event.id),change2.event);
    result.checks={original:originalChecks,repriced:repricedChecks,firstCorrection:correctedChecks,secondCorrection:secondChecks,restartParity:true,correctionPayloads:true};
    result.inputUnchanged=inputHash(workload)===result.inputHash&&inputHash(repriced)===repricedHash;assert.ok(result.inputUnchanged,'Service modified source or expected corpus');
    measure('final-close',close);result.status='passed';stage('complete');
  } catch(error){result.error=error instanceof Error?error.stack:String(error)}
  finally {try{store?.close()}catch{}}
  json(progress,{...result,updatedAt:new Date().toISOString()});return result;
}

function affinity():number[]{const match=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);assert.ok(match,'CPU affinity unavailable');return match[1].split(',').flatMap(part=>{const [lo,hi]=part.split('-').map(Number);return Array.from({length:(hi??lo)-lo+1},(_,index)=>lo+index)})}
function fingerprint(plan:IncrementalServicePlan){const adapted:HistoricalResearchPlan={version:1,phase:'smoke',purpose:plan.purpose,repeats:plan.repeats,orderSeed:plan.orderSeed,timeoutMs:plan.timeoutMs,evidencePaths:plan.evidencePaths,
  implementations:plan.implementations.map(item=>({id:item.id,modulePath:join(item.moduleRoot,'api/service.js'),sourceRoots:item.sourceRoots??[item.moduleRoot]})),cells:plan.cells.map(cell=>({...cell,heapMb:2048,cpuCount:1}))};return historicalResearchFingerprint(adapted)}
function validatePlan(plan:IncrementalServicePlan){assert.equal(plan.version,1);assert.ok(['smoke','discovery','confirmation'].includes(plan.phase));assert.ok(plan.purpose?.length);assert.ok(Number.isSafeInteger(plan.orderSeed));
  assert.ok(Number.isSafeInteger(plan.repeats)&&plan.repeats<=31&&plan.repeats>=(plan.phase==='confirmation'?7:1),'Confirmation requires at least seven fresh paired repeats, all phases at most31');
  assert.ok(Number.isSafeInteger(plan.timeoutMs)&&plan.timeoutMs>=1000&&plan.timeoutMs<=1800000);assert.ok(Number.isSafeInteger(plan.batchSize??10000)&&(plan.batchSize??10000)>=0);
  for(const items of [plan.cells,plan.implementations]){assert.ok(items.length>=1&&items.length<=20);assert.equal(new Set(items.map(item=>item.id)).size,items.length);for(const item of items)assert.match(item.id,/^[A-Za-z0-9_-]{1,100}$/)}
  for(const cell of plan.cells)assert.ok(!(cell.marketDataPath&&cell.workload.marketData),'Choose one market data source');}
export async function runIncrementalServiceBenchmark(plan:IncrementalServicePlan,output:string){
  validatePlan(plan);output=resolve(output);mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  const sources=fingerprint(plan),allowed=affinity(),startedAt=new Date().toISOString();let randomState=plan.orderSeed>>>0;
  const shuffled=<T>(input:T[])=>{const a=[...input];for(let i=a.length-1;i>0;i--){randomState=(Math.imul(randomState,1664525)+1013904223)>>>0;const j=randomState%(i+1);[a[i],a[j]]=[a[j],a[i]]}return a};
  const jobs:IncrementalServiceJob[]=[];for(let repeat=0;repeat<plan.repeats;repeat++)for(const cell of shuffled(plan.cells))for(const implementation of shuffled(plan.implementations))jobs.push({id:`${cell.id}-r${repeat}-${implementation.id}`,cell,implementation,repeat,cpu:allowed[0],batchSize:plan.batchSize??10000});
  json(join(output,'plan.json'),{plan,planHash:hash(plan),jobs,startedAt,sourceDigest:sources.digest});json(join(output,'sources.json'),sources);
  for(const [file,digest]of Object.entries(sources.files)){const within=relative(process.cwd(),resolve(file));assert.ok(within!=='..'&&!within.startsWith('../'),'Archive source must be inside workspace');const target=join(output,'source-snapshot',within);mkdirSync(dirname(target),{recursive:true});copyFileSync(resolve(file),target);assert.equal(sha(readFileSync(target)),digest,'Source changed during archive')}
  json(join(output,'environment.json'),{node:process.version,kernel:release(),cpuModel:cpus()[0]?.model,allowedCpus:allowed,affinity:[allowed[0]],heapMb:2048,totalMemoryBytes:totalmem(),responseCacheBytes:128*1024**2,
    scope:'Actual AccountingService and local durable SQLite, not HTTP/network. Filesystem/OS caches are not flushed. Reopened reports use a new service and empty response cache. Peak RSS is process lifetime high-water, including generation, earlier stages and untimed independent checks. CPU affinity is not a reservation; heap ceiling is not an RSS ceiling.'});
  const records:(Result&{id:string;cellId:string;implementationId:string;repeat:number;exitStatus:number|null;signal:string|null;processWallMs:number})[]=[];
  for(const job of jobs){const config=join(output,job.id+'.config.json'),folder=join(output,job.id);json(config,job);const start=performance.now();
    const child=spawnSync('taskset',['-c',String(job.cpu),process.execPath,'--max-old-space-size=2048',resolve('dist/src/research/incremental-service-benchmark.js'),'--worker',config,folder],{encoding:'utf8',timeout:plan.timeoutMs,killSignal:'SIGKILL',maxBuffer:16*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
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
    const correctionParity=new Set(passed.map(row=>hash([row.correction,row.secondCorrection,row.repricing]))).size===1;
    const phases=['uncached-service-report','response-cache-hit','repriced-service-report','cold-corrected-service-report','warm-corrected-service-report','corrected-restart-report'];
    const outputParity=phases.every(phase=>new Set(passed.map(row=>row.metrics.find(metric=>metric.phase===phase)?.outputHash)).size===1&&passed.every(row=>row.metrics.some(metric=>metric.phase===phase&&metric.outputHash)));
    return{id:cell.id,eligible:sourceUnchanged&&inputParity&&correctionParity&&outputParity&&passed.every(row=>row.inputUnchanged),inputParity,correctionParity,outputParity,
      implementations:plan.implementations.map(implementation=>{const rows=passed.filter(row=>row.implementationId===implementation.id);return{id:implementation.id,repeats:rows.length,stages:[...new Set(rows.flatMap(row=>row.metrics.map(metric=>metric.phase)))].map(phase=>{const measured=rows.flatMap(row=>row.metrics.filter(metric=>metric.phase===phase));return{phase,wallMs:median(measured.map(metric=>metric.wallMs)),cpuMs:median(measured.map(metric=>metric.cpuMs)),processPeakRssMb:median(measured.map(metric=>metric.processPeakRssMb)),databaseBytes:median(measured.map(metric=>metric.databaseBytes)),outputBytes:measured[0].outputBytes}})}})};});
  const summary={version:1,status:cells.every(cell=>cell.eligible)?'passed':'failed',startedAt,finishedAt:new Date().toISOString(),planHash:hash(plan),sourceDigest:sources.digest,sourceUnchanged,workers:records.length,passed:records.filter(row=>row.status==='passed').length,cells,
    interpretation:'Fresh process per implementation/repeat/cell; paired order randomized. Timings include actual service validation and FULL-synchronous SQLite commits. Ingestion includes database creation, instrument validation, selected event batch size and close/checkpoint. Reopen phases include mandatory source integrity verification. Report phases include SQLite reads, canonical replay, calculations and service JSON serialization. Cache-hit and repricing cache-miss are verified. Terminal equity price rises USD1 independently recompute NAV/P&L/linkedreturns. Two successive +25USD terminal-flow corrections preserve investment P&L/TWR; first append starts with cold validation state, second with retained warm validation state. Source read/replay/commit costs are included. Checkpoints remain in memory; serialized retainedBytes is not durable disk or resident RAM. Audits, output hashing and financial checks are outside query timing. Peak RSS remains cumulative and cannot be attributed exclusively to a phase. No disk-cache flushing, network measurement or automatic promotion. Connection/service reopen is in the same worker and retains JIT/module/OS caches.'};
  json(join(output,'summary.json'),summary);return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv[2]==='--worker'){const result=await runIncrementalServiceWorker(JSON.parse(readFileSync(process.argv[3],'utf8')),process.argv[4]);console.log(JSON.stringify(result));if(result.status!=='passed')process.exitCode=1;}
  else{const args=process.argv.slice(2),flags=new Map<string,string>();for(let i=0;i<args.length;i+=2){assert.ok(['--plan','--output'].includes(args[i])&&args[i+1]&&!flags.has(args[i]),'Use --plan <json> --output <new directory>');flags.set(args[i],args[i+1])}assert.ok(flags.has('--plan')&&flags.has('--output'));const result=await runIncrementalServiceBenchmark(JSON.parse(readFileSync(flags.get('--plan')!,'utf8')),flags.get('--output')!);console.log(JSON.stringify({status:result.status,workers:result.workers,passed:result.passed}));if(result.status!=='passed')process.exitCode=1;}
}
