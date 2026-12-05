import {performance} from 'node:perf_hooks';
import {writeFileSync,mkdirSync,readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {equityModule} from './instruments/equity.js';
import type {DisposalMethod} from './core/types.js';
import {AccountingEngine} from './core/engine.js';
import {D} from './core/money.js';
import {generateEvents,generateInstruments,generatePrices,BENCHMARK_AS_OF} from './data/generator.js';
import {openTaxLotReport,reconcileTaxLots} from './reports/tax-lots.js';
import {accountingReport,consolidate} from './reports/reports.js';
const arg=(key:string,fallback:number)=>{const i=process.argv.indexOf(`--${key}`);return i<0?fallback:Number(process.argv[i+1])};
const seedArg=process.argv.indexOf('--seed-path');
const options={...(seedArg<0?{}:{seedPath:process.argv[seedArg+1]}),transactions:arg('transactions',10000),portfolios:arg('portfolios',10),instruments:arg('instruments',100),seed:arg('seed',42)};
const instruments=generateInstruments(options),prices=generatePrices(instruments);
const methodArg=process.argv.indexOf('--method'), method=(methodArg<0?'FIFO':process.argv[methodArg+1]) as DisposalMethod;
if(!['FIFO','LIFO','HIFO','LOFO'].includes(method))throw new Error('Benchmark supports FIFO/LIFO/HIFO/LOFO; SPECIFIC requires explicit lot selections');
const candidateArg=process.argv.indexOf('--candidate');
const candidate=candidateArg<0?undefined:await import(pathToFileURL(process.argv[candidateArg+1]).href);
const retainHistory=process.argv.includes('--retain-history');
const engine=new AccountingEngine(instruments,{retainJournals:retainHistory,retainDisposals:retainHistory,defaultDisposalMethod:method,...(candidate?{modules:[equityModule,candidate.createCandidate()]}:{})});
const start=performance.now();let events=0;
for(const event of generateEvents(options)){engine.apply(event);events++;if(events%500000===0)process.stderr.write(`Processed ${events} events in ${((performance.now()-start)/1000).toFixed(1)}s\n`)}
const ingestionMs=performance.now()-start;
const reportTimes:number[]=[];let rows=accountingReport(engine.states.values(),engine.instruments,engine.modules,prices,BENCHMARK_AS_OF);
for(let i=0;i<7;i++){const t=performance.now();rows=accountingReport(engine.states.values(),engine.instruments,engine.modules,prices,BENCHMARK_AS_OF);reportTimes.push(performance.now()-t)}
let lots=0,positions=0,maxReconciliationError=new D(0);
for(const s of engine.states.values()){
  if(s.pendingTrades.size||!new D(s.payable).isZero()||!new D(s.receivable).isZero())throw new Error('Unsettled generated history');
  for(const p of s.positions.values()){positions++;lots+=p.lots.length;const quantity=p.lots.reduce((v,l)=>v.add(l.quantity),new D(0));if(!quantity.eq(p.quantity))throw new Error('Lot quantity mismatch')}
}
for(const r of rows){const s=engine.states.get(r.portfolioId)!;const expected=new D(s.contributedCapital).add(r.realizedPnl).add(r.income).sub(r.fees).add(r.unrealizedPnl).add(r.accruedIncome).sub(s.purchasedAccrued??'0');const diff=new D(r.nav).sub(expected).abs();maxReconciliationError=D.max(maxReconciliationError,diff);if(diff.gt('0.00000001'))throw new Error(`NAV reconciliation failed ${r.portfolioId}: ${diff}`)}
let lotReportMs:number|undefined,lotReconciled:boolean|undefined;
if(retainHistory){const t=performance.now();const lotRows=openTaxLotReport(engine.states.values(),engine.instruments,engine.modules,prices,BENCHMARK_AS_OF);lotReconciled=reconcileTaxLots(lotRows,rows).every(x=>x.reconciled);if(!lotReconciled)throw new Error('Lot report reconciliation failed');lotReportMs=performance.now()-t;}
const sorted=[...reportTimes].sort((a,b)=>a-b),total=consolidate(rows);
const sourceHash=createHash('sha256');for(const f of ['dist/src/core/engine.js','dist/src/reports/reports.js','dist/src/data/generator.js'])sourceHash.update(readFileSync(f));
const implementationFiles=readdirSync('dist/src',{recursive:true}).map(String).filter(f=>f.endsWith('.js')).sort();
const implementationHash=createHash('sha256');for(const file of implementationFiles)implementationHash.update(file).update('\0').update(readFileSync(`dist/src/${file}`)).update('\0');
const result={sourceHash:sourceHash.digest('hex'),implementation:{sha256:implementationHash.digest('hex'),files:implementationFiles.length},version:1,retainHistory,lotReportMs,lotReconciled,at:new Date().toISOString(),options,disposalMethod:method,candidate:candidateArg<0?'reference':process.argv[candidateArg+1],events,positions,lots,ingestionMs,eventsPerSecond:events/(ingestionMs/1000),report:{samplesMs:reportTimes,medianMs:sorted[3],maxMs:sorted[6]},peakRssMb:process.resourceUsage().maxRSS/1024,correctness:{lotQuantities:true,allTradesSettled:true,maxNavReconciliationError:maxReconciliationError.toFixed(),scope:'invariants; independent fixtures are in npm test'},total,reportHash:createHash('sha256').update(JSON.stringify(rows)).digest('hex'),seedHash:createHash('sha256').update(readFileSync(options.seedPath??'data/berkshire-2025q3-seed.json')).digest('hex'),environment:{node:process.version,cpu:os.cpus()[0]?.model,logicalCpus:os.cpus().length,totalMemoryGiB:os.totalmem()/1024**3},notes:['Ingestion includes deterministic generation, validation, deduplication and in-memory accounting; excludes SQLite persistence.','Seven warm report samples; max is not a statistical p99.',retainHistory?'Complete journal and disposal history retained; lot report reconciliation included.':'Journals balanced per event but not retained; disposal records disabled; event fingerprints and open lots retained.','Synthetic trading and prices; holdings distribution informed by real 13F.']};
mkdirSync('artifacts',{recursive:true});const out=`artifacts/benchmark-${options.transactions}-${options.portfolios}-${options.instruments}-${method}-${candidate?'candidate':'reference'}${retainHistory?'-history':''}.json`;writeFileSync(out,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
