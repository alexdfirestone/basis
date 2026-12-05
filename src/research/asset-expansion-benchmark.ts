import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { AccountingEngine, type EngineOptions } from '../core/engine.js';
import type { AccountingEvent, Instrument, PortfolioState } from '../core/types.js';
import { reportBundle } from '../reports/bundle.js';
import { accountingReport, consolidate } from '../reports/reports.js';
import { holdingsReport } from '../reports/holdings.js';
import { contractPositionReport } from '../reports/position-reports.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, reconcileTaxLots } from '../reports/tax-lots.js';
import { getExpansionFixtures, type ExpansionFixture } from '../validation/expansion-fixtures.js';
import { seededRandom } from './selection.js';

type Shape='portfolios'|'instruments';
type Strategy='bundle'|'separate';
interface WorkerConfig {fixture:ExpansionFixture; replicas:number; shape:Shape; strategy:Strategy; measurements:number; heapMb:number; cpuCount:number; cpus:number[]}
interface Workload {instruments:Instrument[];events:AccountingEvent[];prices:Record<string,string>;options:EngineOptions;expected:Map<string,Record<string,string>>;expectedLots:{portfolioId:string;instrumentId:string;lotId:string;quantity:string;cost:string}[];expectedHoldings:{portfolioId:string;instrumentId:string;quantity:string}[];expectedDisposals?:number}
const hash=(value:unknown)=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
function multiply(text:string,n:number):string {
  assert.match(text,/^-?\d+(?:\.\d+)?$/);
  const negative=text.startsWith('-'),[whole,tail='']=text.replace(/^-/,'').split('.');
  const digits=(BigInt(whole+tail)*BigInt(n)).toString().padStart(tail.length+1,'0');
  const fraction=tail.length?digits.slice(-tail.length).replace(/0+$/,''):'';
  const result=(tail.length?digits.slice(0,-tail.length):digits)+(fraction?'.'+fraction:'');
  return negative&&result!=='0'?'-'+result:result;
}
function remapLot(id:string,eventIds:Map<string,string>):string {
  const direct=eventIds.get(id);if(direct)return direct;
  if(!id.startsWith('['))return id;
  let parsed:unknown;try{parsed=JSON.parse(id)}catch{return id}
  return Array.isArray(parsed)&&parsed.length===2&&parsed.every(item=>typeof item==='string')?
    JSON.stringify([eventIds.get(parsed[0])??parsed[0],remapLot(parsed[1],eventIds)]):id;
}
/** Each replica retains the oracle's cash flows. Instrument breadth combines the
 * replicas into one book with distinct securities; portfolio breadth shares terms. */
export function scaleFixture(fixture:ExpansionFixture,replicas:number,shape:Shape):Workload {
  if(!Number.isSafeInteger(replicas)||replicas<1||replicas>100000)throw new Error('Invalid replica count');
  if(shape!=='portfolios'&&shape!=='instruments')throw new Error('Invalid replica shape');
  const sourcePortfolios=new Set(fixture.events.map(event=>event.portfolioId));
  if(sourcePortfolios.size!==1)throw new Error('Fixture replication requires exactly one source portfolio');
  const sourcePortfolio=[...sourcePortfolios][0];
  const serializableOptions=(value:unknown,ancestors=new Set<unknown>()):void=>{
    if(typeof value==='function'||typeof value==='symbol'||typeof value==='bigint')throw new Error('Fixture options must contain serializable data only');
    if(value&&typeof value==='object'){
      if(ancestors.has(value))throw new Error('Circular fixture options');
      ancestors.add(value);for(const item of Object.values(value))serializableOptions(item,ancestors);ancestors.delete(value);
    }
  };
  serializableOptions(fixture.options);
  if(fixture.options?.modules!==undefined)throw new Error('Explicit fixture modules cannot be replicated');
  const policyOptions=[fixture.options?.portfolioDisposalMethods,fixture.options?.pooledAverageCostBooks];
  for(const policy of policyOptions)if(Object.keys(policy??{}).some(id=>id!==sourcePortfolio))throw new Error('Fixture policy references a different source portfolio');
  const sourcePooled=fixture.options?.pooledAverageCostBooks?.[sourcePortfolio];
  if(sourcePooled?.some(id=>!fixture.instruments.some(instrument=>instrument.id===id)))throw new Error('Fixture policy references an unknown instrument');
  const instruments=new Map<string,Instrument>(),events:AccountingEvent[]=[],prices:Record<string,string>={},expected=new Map<string,Record<string,string>>();
  const expectedLots:Workload['expectedLots']=[],expectedHoldings:Workload['expectedHoldings']=[],pooled:Record<string,string[]>={},methods:NonNullable<EngineOptions['portfolioDisposalMethods']>={};
  for(let i=0;i<replicas;i++){
    const prefix=`r${i}:`,portfolioId=shape==='portfolios'?`P${i}`:'P';
    const instrumentIds=new Map(fixture.instruments.map(instrument=>[instrument.id,shape==='instruments'?prefix+instrument.id:instrument.id]));
    const eventIds=new Map(fixture.events.map(event=>[event.id,prefix+event.id]));
    for(const source of fixture.instruments){
      const instrument={...source,id:instrumentIds.get(source.id)!} as Instrument & Record<string,unknown>;
      for(const key of ['collateralInstrumentId','underlyingId'])if(typeof instrument[key]==='string')instrument[key]=instrumentIds.get(instrument[key] as string)??instrument[key];
      instruments.set(instrument.id,instrument);
    }
    for(const source of fixture.events){
      const event={...source,id:eventIds.get(source.id)!,portfolioId};
      for(const key of ['instrumentId','targetInstrumentId'] as const)if(event[key])event[key]=instrumentIds.get(event[key]!)??event[key];
      for(const key of ['tradeId','declarationId','supersedes'] as const)if(event[key])event[key]=eventIds.get(event[key]!)??event[key];
      if(event.lotSelections)event.lotSelections=event.lotSelections.map(row=>({...row,lotId:remapLot(row.lotId,eventIds)}));
      events.push(event);
    }
    for(const [key,value] of Object.entries(fixture.prices))prices[instrumentIds.get(key)??key]=value;
    expected.set(portfolioId,Object.fromEntries(Object.entries(fixture.expected.accounting).map(([key,value])=>[key,multiply(value,shape==='instruments'?replicas:1)])));
    for(const lot of fixture.expected.lots)expectedLots.push({...lot,portfolioId,instrumentId:instrumentIds.get(lot.instrumentId)!,lotId:remapLot(lot.lotId,eventIds)});
    for(const [instrumentId,quantity] of Object.entries(fixture.expected.holdings))expectedHoldings.push({portfolioId,instrumentId:instrumentIds.get(instrumentId)!,quantity});
    if(sourcePooled)(pooled[portfolioId]??=[]).push(...sourcePooled.map(id=>instrumentIds.get(id)!));
    const method=fixture.options?.portfolioDisposalMethods?.[sourcePortfolio];if(method)methods[portfolioId]=method;
  }
  const {portfolioDisposalMethods:_,pooledAverageCostBooks:__,...commonOptions}=fixture.options??{};
  const options={...commonOptions,...(Object.keys(pooled).length?{pooledAverageCostBooks:pooled}:{}),...(Object.keys(methods).length?{portfolioDisposalMethods:methods}:{})};
  return {instruments:[...instruments.values()],events,prices,options,expected,expectedLots,expectedHoldings,...(fixture.expected.disposals!==undefined?{expectedDisposals:fixture.expected.disposals*replicas}:{})};
}
function separate(states:PortfolioState[],engine:AccountingEngine,prices:Record<string,string>,asOf:string):ReturnType<typeof reportBundle> {
  const accounting=accountingReport(states,engine.instruments,engine.modules,prices,asOf);
  const holdings=holdingsReport(states,engine.instruments,engine.modules,prices,asOf);
  const openTaxLots=openTaxLotReport(states,engine.instruments,engine.modules,prices,asOf);
  const contractPositions=contractPositionReport(states,engine.instruments,engine.modules,prices,asOf);
  return {accounting,consolidation:[consolidate(accounting)],holdings,openTaxLots,...(contractPositions.length?{contractPositions}:{}),
    lotReconciliation:reconcileTaxLots(openTaxLots,accounting),disposalTaxLots:disposalTaxLotReport(states),incomeTaxLots:incomeTaxLotReport(states),basisAdjustments:basisAdjustmentReport(states)};
}
function cpuMs(start:NodeJS.CpuUsage):number{const used=process.cpuUsage(start);return (used.user+used.system)/1000}
function median(values:number[]):number{const sorted=[...values].sort((a,b)=>a-b);return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2}
function financialChecks(result:ReturnType<typeof reportBundle>,workload:Workload):number {
  assert.equal(result.accounting.length,workload.expected.size);let checks=1;
  for(const row of result.accounting){
    const expected=workload.expected.get(row.portfolioId);assert.ok(expected,'Unexpected accounting row '+row.portfolioId);
    for(const [key,value] of Object.entries(expected)){assert.equal((row as unknown as Record<string,string>)[key],value,row.portfolioId+':'+key);checks++}
  }
  const lots=result.openTaxLots.map(lot=>({portfolioId:lot.portfolioId,instrumentId:lot.instrumentId,lotId:lot.lotId,quantity:lot.remainingQuantity,cost:lot.remainingCleanCostBasis}));
  const order=(a:typeof lots[number],b:typeof lots[number])=>a.portfolioId.localeCompare(b.portfolioId)||a.instrumentId.localeCompare(b.instrumentId)||a.lotId.localeCompare(b.lotId);
  assert.deepEqual(lots.sort(order),[...workload.expectedLots].sort(order),'Complete open lot outcomes');checks++;
  const holdingOrder=(a:{portfolioId:string;instrumentId:string},b:{portfolioId:string;instrumentId:string})=>a.portfolioId.localeCompare(b.portfolioId)||a.instrumentId.localeCompare(b.instrumentId);
  assert.deepEqual(result.holdings.map(row=>({portfolioId:row.portfolioId,instrumentId:row.instrumentId,quantity:row.quantity})).sort(holdingOrder),[...workload.expectedHoldings].sort(holdingOrder),'Complete holding quantities');checks++;
  if(workload.expectedDisposals!==undefined){assert.equal(result.disposalTaxLots.length,workload.expectedDisposals,'Disposal count');checks++}
  assert.ok(result.lotReconciliation.every(row=>row.reconciled),'Lot reconciliation');checks++;
  return checks;
}
function worker(config:WorkerConfig){
  const workload=scaleFixture(config.fixture,config.replicas,config.shape);
  const replayStart=performance.now(),replayCpu=process.cpuUsage();
  const engine=new AccountingEngine(workload.instruments,workload.options);
  engine.replay(workload.events,{asOf:config.fixture.asOf});
  const replayMs=performance.now()-replayStart,replayCpuMs=cpuMs(replayCpu),states=[...engine.states.values()];
  const report=()=>config.strategy==='bundle'?reportBundle(states,engine.instruments,engine.modules,workload.prices,config.fixture.asOf):separate(states,engine,workload.prices,config.fixture.asOf);
  const trials:{wallMs:number;cpuMs:number;bytes:number;digest:string}[]=[];
  let final:ReturnType<typeof reportBundle>|undefined;
  for(let i=0;i<config.measurements;i++){
    const start=performance.now(),cpu=process.cpuUsage();
    final=report();const json=JSON.stringify(final);
    const wallMs=performance.now()-start,usedCpu=cpuMs(cpu);
    trials.push({wallMs,cpuMs:usedCpu,bytes:Buffer.byteLength(json),digest:hash(json)});
  }
  // Capture process high-water RAM before the independent untimed parity control.
  const peakRssMb=process.resourceUsage().maxRSS/1024,memory=process.memoryUsage();
  const checks=financialChecks(final!,workload);
  assert.ok(trials.every(trial=>trial.digest===trials[0].digest),'Unstable repeat outcomes');
  const control=config.strategy==='bundle'?separate(states,engine,workload.prices,config.fixture.asOf):reportBundle(states,engine.instruments,engine.modules,workload.prices,config.fixture.asOf);
  assert.deepEqual(control,final,'Exact standalone/fused report parity');
  return {status:'passed',fixture:config.fixture.id,strategy:config.strategy,shape:config.shape,replicas:config.replicas,
    events:workload.events.length,portfolios:states.length,instruments:workload.instruments.length,openLots:final!.openTaxLots.length,
    holdings:final!.holdings.length,incomeRows:final!.incomeTaxLots.length,basisAdjustmentRows:final!.basisAdjustments.length,disposalRows:final!.disposalTaxLots.length,
    heapLimitMb:config.heapMb,cpuCount:config.cpuCount,cpus:config.cpus,replayMs,replayCpuMs,peakRssMb,heapUsedMb:memory.heapUsed/1024**2,
    firstReportMs:trials[0].wallMs,reportMs:median(trials.slice(1).map(t=>t.wallMs)),reportCpuMs:median(trials.slice(1).map(t=>t.cpuMs)),reportBytes:trials[0].bytes,
    outputHash:trials[0].digest,checks:checks+2,trials,node:process.version};
}
export function fingerprint(){
  const files:Record<string,string>={};
  function visit(folder:string){for(const entry of readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const path=join(folder,entry.name);if(entry.isDirectory())visit(path);else if(/\.(?:js|ts|json)$/.test(entry.name))files[relative(process.cwd(),path)]=hash(readFileSync(path).toString())}}
  for(const dir of ['src','test','dist/src'])visit(resolve(dir));
  for(const file of ['package.json','package-lock.json','tsconfig.json'])files[file]=hash(readFileSync(file).toString());
  return {digest:hash(files),files};
}
export function cpusAllowed():number[]{
  const match=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);
  if(!match)throw new Error('Cannot establish CPU affinity');
  return match[1].split(',').flatMap(range=>{const [start,last]=range.split('-').map(Number);return Array.from({length:(last??start)-start+1},(_,i)=>start+i)});
}
export async function runExpansionBenchmark(args:string[]){
  const flags=new Map<string,string>();
  const names=new Set(['--output','--scales','--shapes','--heaps','--cpu-counts','--repeats','--fixture-ids','--timeout-ms']);
  for(let i=0;i<args.length;i+=2){if(!names.has(args[i])||!args[i+1]||flags.has(args[i]))throw new Error('Invalid benchmark option '+args[i]);flags.set(args[i],args[i+1])}
  const numbers=(key:string,fallback:string)=>{const result=(flags.get(key)??fallback).split(',').map(Number);if(result.some(value=>!Number.isSafeInteger(value)||value<1))throw new Error('Invalid '+key);return result};
  const output=resolve(flags.get('--output')??join('artifacts','asset-expansion-research',new Date().toISOString().replace(/[:.]/g,'-')));
  const scales=numbers('--scales','1,100,1000'),heaps=numbers('--heaps','512'),cpuCounts=numbers('--cpu-counts','1'),repeats=numbers('--repeats','2')[0],timeout=numbers('--timeout-ms','60000')[0];
  const shapes=(flags.get('--shapes')??'portfolios,instruments').split(',') as Shape[];
  if(shapes.some(shape=>!['portfolios','instruments'].includes(shape))||repeats>20||timeout>600000||scales.some(n=>n>100000)||heaps.some(n=>n<64||n>8192))throw new Error('Unsupported benchmark limits');
  let fixtures=getExpansionFixtures();
  const termPath=resolve('dist/src/validation/term-fixtures.js');
  if(existsSync(termPath)){const module=await import(pathToFileURL(termPath).href);fixtures.push(...module.getTermFixtures())}
  const ids=(flags.get('--fixture-ids')??'fund-reinvestment-residual,discount-halfway,split-spinoff-merger,future-short-mark').split(',');
  if(ids.some(id=>!fixtures.some(f=>f.id===id)))throw new Error('Unknown fixture ID');
  fixtures=fixtures.filter(fixture=>ids.includes(fixture.id));
  mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  // Expected values are preserved before launching any measured worker.
  writeFileSync(join(output,'oracle-corpus.json'),JSON.stringify(fixtures,null,2)+'\n');
  const sources=fingerprint(),affinity=cpusAllowed();
  if(cpuCounts.some(count=>count>affinity.length))throw new Error('Requested CPU affinity unavailable');
  const random=seededRandom(6102026),jobs:{id:string;config:WorkerConfig;repeat:number}[]=[];
  for(const fixture of fixtures)for(const replicas of scales)for(const shape of shapes)for(const heapMb of heaps)for(const cpuCount of cpuCounts)for(let repeat=0;repeat<repeats;repeat++){
    const strategies:Strategy[]=random()<0.5?['bundle','separate']:['separate','bundle'];
    for(const strategy of strategies)jobs.push({id:`${fixture.id}-${replicas}-${shape}-${heapMb}mb-${cpuCount}cpu-r${repeat}-${strategy}`,repeat,
      config:{fixture,replicas,shape,strategy,measurements:4,heapMb,cpuCount,cpus:affinity.slice(0,cpuCount)}});
  }
  const results:Record<string,unknown>[]=[],startedAt=new Date().toISOString();
  writeFileSync(join(output,'plan.json'),JSON.stringify({version:1,startedAt,sources,jobs:jobs.map(({id,config,repeat})=>({id,repeat,...config,fixture:config.fixture.id})),
    interpretation:'Synthetic replicas of independent financial witnesses. CPU affinity is not CPU reservation; max-old-space-size is a V8 old-space ceiling, not an RSS ceiling. First report and warm report serialization are measured separately; peak RSS includes workload construction, replay and report repeats before untimed parity controls. No model-code search or promotion is performed by this benchmark.'},null,2)+'\n');
  for(const job of jobs){
    const configFile=join(output,job.id+'.config.json');writeFileSync(configFile,JSON.stringify(job.config));
    const run=spawnSync('taskset',['-c',job.config.cpus.join(','),process.execPath,`--max-old-space-size=${job.config.heapMb}`,resolve('dist/src/research/asset-expansion-benchmark.js'),'--worker',configFile],{encoding:'utf8',timeout,maxBuffer:4*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
    let result:Record<string,unknown>;try{result=JSON.parse(run.stdout)}catch{result={status:'failed',error:'Invalid worker result',stdout:run.stdout?.slice(-2000)}}
    if(run.status!==0||run.error)result={...result,status:'failed',error:run.error?.message??result.error??'Worker exited '+run.status};
    const record={id:job.id,repeat:job.repeat,...result};results.push(record);
    writeFileSync(join(output,job.id+'.json'),JSON.stringify(record,null,2)+'\n');writeFileSync(join(output,job.id+'.stderr.log'),run.stderr??'');
    process.stderr.write(`${results.length}/${jobs.length} ${job.id}: ${result.status}\n`);
  }
  const unchanged=fingerprint().digest===sources.digest;
  const groups=new Map<string,Record<string,unknown>[]>();
  for(const row of results){if(row.status!=='passed')continue;const key=JSON.stringify([row.fixture,row.replicas,row.shape,row.heapLimitMb,row.cpuCount]);const list=groups.get(key)??[];list.push(row);groups.set(key,list)}
  const summaries=[...groups.entries()].map(([cell,rows])=>{
    const candidates=(['bundle','separate'] as const).map(strategy=>{const trials=rows.filter(row=>row.strategy===strategy);return {strategy,repeats:trials.length,reportMs:median(trials.map(row=>Number(row.reportMs))),reportCpuMs:median(trials.map(row=>Number(row.reportCpuMs))),peakRssMb:median(trials.map(row=>Number(row.peakRssMb))),events:trials[0]?.events,portfolios:trials[0]?.portfolios,instruments:trials[0]?.instruments,openLots:trials[0]?.openLots,reportBytes:trials[0]?.reportBytes}});
    const eligible=unchanged&&candidates.every(candidate=>candidate.repeats===repeats)&&new Set(rows.map(row=>row.outputHash)).size===1;
    const frontier=eligible?candidates.filter(c=>!candidates.some(other=>other!==c&&other.reportMs<=c.reportMs&&other.reportCpuMs<=c.reportCpuMs&&other.peakRssMb<=c.peakRssMb&&(other.reportMs<c.reportMs||other.reportCpuMs<c.reportCpuMs||other.peakRssMb<c.peakRssMb))):[];
    const best=frontier.length?Math.min(...frontier.map(c=>c.reportMs)):1,weights=frontier.map(c=>Math.exp(-Math.log(c.reportMs/best)/0.5)),total=weights.reduce((a,b)=>a+b,0),draw=random();let cumulative=0;
    const probabilities=frontier.map((candidate,index)=>({strategy:candidate.strategy,probability:weights[index]/total}));
    const selected=probabilities.find(candidate=>(cumulative+=candidate.probability)>draw)?.strategy??null;
    return {cell:JSON.parse(cell),eligible,candidates,frontier:frontier.map(c=>c.strategy),boltzmann:{temperature:0.5,draw,probabilities,selected,meaning:'Illustrative next-parent strategy selection only; no code generation or promotion.'}};
  });
  const summary={version:1,startedAt,finishedAt:new Date().toISOString(),sourceUnchanged:unchanged,sourceDigest:sources.digest,oracleDigest:hash(fixtures),
    status:unchanged&&results.every(row=>row.status==='passed')&&summaries.every(row=>row.eligible)?'passed':'failed',workers:results.length,passedWorkers:results.filter(row=>row.status==='passed').length,summaries};
  writeFileSync(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify({output,status:summary.status,workers:summary.workers,passedWorkers:summary.passedWorkers}));
  if(summary.status!=='passed')process.exitCode=1;
  return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv[2]==='--worker'){
    try{console.log(JSON.stringify(worker(JSON.parse(readFileSync(process.argv[3],'utf8')))))}catch(error){console.log(JSON.stringify({status:'failed',error:error instanceof Error?error.stack:String(error)}));process.exitCode=1}
  }else await runExpansionBenchmark(process.argv.slice(2));
}
