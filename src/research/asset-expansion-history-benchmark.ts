import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import type { AccountingEvent } from '../core/types.js';
import type { ExpansionFixture } from '../validation/expansion-fixtures.js';
import { ledgerHistory } from '../reports/ledger-history.js';
import { scaleFixture, fingerprint, cpusAllowed } from './asset-expansion-benchmark.js';

const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const event=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>):AccountingEvent=>({id,portfolioId:'P',type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...fields});
/** Independent witness: the distribution offsets the fund price drop; discount
 * accretion is the only total return. Expected values predate all measured runs. */
export const historyFixture:ExpansionFixture={id:'ledger-history-fund-discount',
  instruments:[{id:'U',assetClass:'fund',currency:'USD',name:'History fund'},{id:'Z',assetClass:'discount-debt',currency:'USD',name:'History discount note',faceValue:'100',issueDate:'2025-01-01',maturityDate:'2025-01-05',accretionMethod:'STRAIGHT_LINE'}],
  events:[event('capital','DEPOSIT','2025-01-01',{amount:'1000'}),event('fund','BUY','2025-01-01',{instrumentId:'U',quantity:'10',price:'10',settlementDate:'2025-01-02'}),event('discount','BUY','2025-01-01',{instrumentId:'Z',quantity:'1',price:'96',settlementDate:'2025-01-02'}),
    event('settle-fund','SETTLE','2025-01-02',{tradeId:'fund'}),event('settle-discount','SETTLE','2025-01-02',{tradeId:'discount'}),event('distribution','FUND_DISTRIBUTION','2025-01-03',{instrumentId:'U',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'1',payDate:'2025-01-04'}),event('accretion','DISCOUNT_ACCRETION','2025-01-03',{instrumentId:'Z'})],
  asOf:'2025-01-03',prices:{U:'8',Z:'98'},expected:{accounting:{cash:'804',receivable:'20',payable:'0',marketValue:'178',costBasis:'188',unrealizedPnl:'-10',realizedPnl:'0',income:'12',fees:'0',accruedIncome:'0',nav:'1002'},
    lots:[{instrumentId:'U',lotId:'fund',quantity:'10',cost:'90'},{instrumentId:'Z',lotId:'discount',quantity:'1',cost:'98'}],holdings:{U:'10',Z:'1'}}};
interface Config{replicas:number;shape:'portfolios'|'instruments';heapMb:number;cpuCount:number;cpus:number[];repeat:number}
function runWorker(config:Config){
  const workload=scaleFixture(historyFixture,config.replicas,config.shape);
  const opening:Record<string,string>={};
  for(let i=0;i<config.replicas;i++){const prefix=config.shape==='instruments'?`r${i}:`:'';opening[prefix+'U']='10';opening[prefix+'Z']='96'}
  const input={flowTiming:'end-of-day' as const,checkpoints:[{date:'2025-01-01',prices:opening},{date:historyFixture.asOf,prices:workload.prices}]};
  const started=performance.now(),cpu=process.cpuUsage();
  const result=ledgerHistory(workload.instruments,workload.events,input,workload.options),json=JSON.stringify(result);
  const wallMs=performance.now()-started,used=process.cpuUsage(cpu),peakRssMb=process.resourceUsage().maxRSS/1024;
  assert.equal(result.timeWeightedReturn,'0.002');
  assert.equal(result.snapshots[0].nav,String(1000*config.replicas));
  assert.equal(result.snapshots[1].nav,String(1002*config.replicas));
  assert.equal(result.periods[0].externalFlowAtEnd,'0');
  assert.equal(result.periods[0].pnl,String(2*config.replicas));
  assert.equal(result.periods[0].pnlComponents.recognizedIncome,String(12*config.replicas));
  assert.equal(result.periods[0].pnlComponents.unrealized,String(-10*config.replicas));
  for(const row of result.snapshots[1].portfolios){const expected=workload.expected.get(row.portfolioId)!;for(const [field,value] of Object.entries(expected))assert.equal((row as unknown as Record<string,string>)[field],value)}
  return {status:'passed',...config,events:workload.events.length,portfolios:workload.expected.size,instruments:workload.instruments.length,checkpoints:2,wallMs,cpuMs:(used.user+used.system)/1000,peakRssMb,bytes:Buffer.byteLength(json),outputHash:hash(result),timeWeightedReturn:result.timeWeightedReturn,node:process.version};
}
async function campaign(args:string[]){
  const flags=new Map<string,string>(),allowed=new Set(['--output','--scales','--shapes','--heaps','--cpu-counts','--repeats']);
  for(let i=0;i<args.length;i+=2){if(!allowed.has(args[i])||!args[i+1]||flags.has(args[i]))throw new Error('Invalid option '+args[i]);flags.set(args[i],args[i+1])}
  const numbers=(key:string,fallback:string)=>{const values=(flags.get(key)??fallback).split(',').map(Number);if(values.some(n=>!Number.isSafeInteger(n)||n<1))throw new Error('Invalid '+key);return values};
  const output=resolve(flags.get('--output')??join('artifacts','asset-expansion-history',new Date().toISOString().replace(/[:.]/g,'-'))),scales=numbers('--scales','10,100,1000'),heaps=numbers('--heaps','512'),cpuCounts=numbers('--cpu-counts','1'),repeats=numbers('--repeats','2')[0];
  const shapes=(flags.get('--shapes')??'portfolios,instruments').split(',') as Config['shape'][];
  const affinity=cpusAllowed();
  if(shapes.some(s=>!['portfolios','instruments'].includes(s))||scales.some(n=>n>100000)||heaps.some(n=>n<64||n>8192)||cpuCounts.some(n=>n>affinity.length)||repeats>20)throw new Error('Unsupported workload or resource limits');
  mkdirSync(dirname(output),{recursive:true});mkdirSync(output);
  const sources=fingerprint(),startedAt=new Date().toISOString();
  writeFileSync(join(output,'oracle.json'),JSON.stringify({fixture:historyFixture,openingPrices:{U:'10',Z:'96'},expectedTwr:'0.002',expectedPnl:'2',income:'12',unrealized:'-10'},null,2)+'\n');
  writeFileSync(join(output,'sources.json'),JSON.stringify(sources,null,2)+'\n');
  const results:Record<string,unknown>[]=[];
  for(const replicas of scales)for(const shape of shapes)for(const heapMb of heaps)for(const cpuCount of cpuCounts)for(let repeat=0;repeat<repeats;repeat++){
    const config:Config={replicas,shape,heapMb,cpuCount,cpus:affinity.slice(0,cpuCount),repeat},id=`${replicas}-${shape}-${heapMb}mb-${cpuCount}cpu-r${repeat}`,path=join(output,id+'.config.json');writeFileSync(path,JSON.stringify(config));
    const run=spawnSync('taskset',['-c',config.cpus.join(','),process.execPath,`--max-old-space-size=${heapMb}`,resolve('dist/src/research/asset-expansion-history-benchmark.js'),'--worker',path],{encoding:'utf8',timeout:120000,maxBuffer:4*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}});
    let result:Record<string,unknown>;try{result=JSON.parse(run.stdout)}catch{result={status:'failed',error:'Invalid worker output'}}
    if(run.status!==0||run.error)result={...result,status:'failed',error:run.error?.message??result.error??'Worker exited '+run.status};
    results.push({id,...result});writeFileSync(join(output,id+'.json'),JSON.stringify(results.at(-1),null,2)+'\n');writeFileSync(join(output,id+'.stderr.log'),run.stderr??'');
    process.stderr.write(id+': '+result.status+'\n');
  }
  const sourceUnchanged=fingerprint().digest===sources.digest;
  const summary={status:sourceUnchanged&&results.every(row=>row.status==='passed')?'passed':'failed',startedAt,finishedAt:new Date().toISOString(),sourceUnchanged,sourceDigest:sources.digest,workers:results.length,results,
    interpretation:'Each fresh worker measures one full ledger-history query including replay, two dated valuations, attribution and serialization; not directly comparable to warm point-in-time report timings. Synthetic independent witness replication, explicit end-of-day flow convention, CPU affinity and V8 old-space limits; no cloud dollar estimate or production scale claim.'};
  writeFileSync(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify({output,status:summary.status,workers:results.length}));if(summary.status!=='passed')process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){if(process.argv[2]==='--worker'){try{console.log(JSON.stringify(runWorker(JSON.parse(readFileSync(process.argv[3],'utf8')))))}catch(error){console.log(JSON.stringify({status:'failed',error:error instanceof Error?error.stack:String(error)}));process.exitCode=1}}else await campaign(process.argv.slice(2))}
