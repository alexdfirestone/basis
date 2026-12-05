import assert from 'node:assert/strict';
import {writeFileSync,mkdirSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {AccountingEngine} from './core/engine.js';
import {D} from './core/money.js';
import type {DisposalMethod} from './core/types.js';
import {generateDataset} from './data/generator.js';
import {accountingReport,consolidate} from './reports/reports.js';
import {openTaxLotReport,reconcileTaxLots} from './reports/tax-lots.js';
const dataset=generateDataset({transactions:10000,portfolios:20,instruments:500,seed:92});
const results=[];let expectedNav:string|undefined;
for(const method of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const){
 const engine=new AccountingEngine(dataset.instruments,{defaultDisposalMethod:method==='POOLED_AVERAGE'?'FIFO':method,retainJournals:false,...(method==='POOLED_AVERAGE'?{pooledAverageCostBooks:Object.fromEntries(Array.from({length:20},(_,i)=>['P'+i,dataset.instruments.map(x=>x.id)]))}:{})});const start=performance.now();
 for(const original of dataset.events){let event=original;if(method==='SPECIFIC'&&event.type==='SELL'){
  const lots=engine.states.get(event.portfolioId)!.positions.get(event.instrumentId!)!.lots;let remaining=new D(event.quantity!);const selections=[];
  for(let i=lots.length-1;i>=0&&!remaining.isZero();i--){const q=D.min(remaining,lots[i].quantity);if(q.gt(0)){selections.push({lotId:lots[i].id,quantity:q.toFixed()});remaining=remaining.sub(q)}}
  assert.equal(remaining.toFixed(),'0');event={...event,disposalMethod:'SPECIFIC',lotSelections:selections};
 }engine.apply(event)}
 const ingestionMs=performance.now()-start;const reportStart=performance.now();const rows=accountingReport(engine.states.values(),engine.instruments,engine.modules,dataset.prices,dataset.asOf);
 const lots=openTaxLotReport(engine.states.values(),engine.instruments,engine.modules,dataset.prices,dataset.asOf);const reconciliation=reconcileTaxLots(lots,rows);
 assert.ok(reconciliation.every(r=>r.reconciled),'Every open-lot report must reconcile');
 const total=consolidate(rows);if(expectedNav===undefined)expectedNav=total.nav;assert.equal(total.nav,expectedNav,'Disposal choice must not change economic NAV');
 let disposals=0;for(const state of engine.states.values()){disposals+=state.disposals?.length??0;const realized=(state.disposals??[]).reduce((s,d)=>s.add(d.realizedPnl),new D(0));assert.equal(realized.toFixed(),state.realizedPnl);}
 results.push({method,ingestionMs,accountingAndLotReportsMs:performance.now()-reportStart,nav:total.nav,realizedPnl:total.realizedPnl,unrealizedPnl:total.unrealizedPnl,openLots:lots.length,disposals,reconciliation});
}
mkdirSync('artifacts',{recursive:true});writeFileSync('artifacts/disposal-method-matrix.json',JSON.stringify({transactions:10000,events:dataset.events.length,portfolios:20,instruments:500,results},null,2));
console.log(JSON.stringify(results.map(({reconciliation,...r})=>r),null,2));
