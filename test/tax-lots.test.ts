import test from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from 'decimal.js';
import { D } from '../src/core/money.js';
import { AccountingEngine } from '../src/core/engine.js';
import { bondModule } from '../src/instruments/index.js';
import type { AccountingEvent, DisposalMethod, Instrument } from '../src/core/types.js';
import { accountingReport } from '../src/reports/reports.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, reconcileTaxLots } from '../src/reports/tax-lots.js';
const Exact=Decimal.clone({precision:D.precision+96,rounding:Decimal.ROUND_HALF_EVEN});
const equity:Instrument={id:'E',name:'Equity',currency:'USD',assetClass:'equity'};
const bond:Instrument={id:'B',name:'Bond',currency:'USD',assetClass:'bond',faceValue:'100',couponRate:'0.05',couponFrequency:2,issueDate:'2025-01-01',maturityDate:'2026-01-01',dayCount:'ACT/365'};
function event(id:string,type:AccountingEvent['type'],fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate:'2025-03-01',recordedAt:'2025-03-01T00:00:00Z',...fields}}
function holding(method:DisposalMethod='FIFO'){
 const e=new AccountingEngine([equity,bond]);
 e.replay([event('fund','DEPOSIT',{amount:'10000'}),
 event('e1','BUY',{instrumentId:'E',quantity:'2',price:'10',fee:'0.10',settlementDate:'2025-03-02'}),
 event('e2','BUY',{instrumentId:'E',quantity:'3',price:'20',fee:'0.30',settlementDate:'2025-03-02'}),
 event('b1','BUY',{instrumentId:'B',quantity:'1',price:'98',settlementDate:'2025-03-02'}),
 event('b2','BUY',{instrumentId:'B',quantity:'2',price:'99',settlementDate:'2025-03-02'}),
 event('sold','SELL',{instrumentId:'E',quantity:'1',price:'25',fee:'0.01',settlementDate:'2025-03-02',disposalMethod:method,...(method==='SPECIFIC'?{lotSelections:[{lotId:'e2',quantity:'1'}]}:{})})]);
 return e;
}
const prices={E:'30',B:'101'};
test('exact bond lot accrual is not reduced by allocating a rounded repeating position amount',()=>{
 const instrument:Instrument={...bond,faceValue:'250',couponRate:'0.06',issueDate:'2024-01-01',maturityDate:'2030-01-01',dayCount:'30/360'};
 const engine=new AccountingEngine([instrument]);
 for(const [id,quantity] of [['a','3.75'],['b','7']]) engine.apply(event(id,'BUY',{instrumentId:'B',quantity,price:'100',effectiveDate:'2024-07-02',recordedAt:'2024-07-02T12:00:00Z',settlementDate:'2024-07-03'}));
 const rows=openTaxLotReport(engine.states.values(),engine.instruments,engine.modules,{B:'100'},'2024-07-03');
 // Independent finite arithmetic: 3.75 units * 250 face * .06 * 2 / 360.
 assert.equal(rows[0].accruedMarketValue,'0.3125');
 const report=accountingReport(engine.states.values(),engine.instruments,engine.modules,{B:'100'},'2024-07-03');
 assert.equal(rows.reduce((s,r)=>s.add(r.accruedMarketValue),new Exact(0)).toFixed(),report[0].accruedIncome);
 assert.equal(reconcileTaxLots(rows,report)[0].reconciled,true);
});
test('a nonlinear custom accrual cannot create a negative final lot allocation',()=>{
 const module={...bondModule,accruedInterest(){return '1';}};
 const engine=new AccountingEngine([bond],{modules:[module]});
 for(const id of ['a','b','c']) engine.apply(event(id,'BUY',{instrumentId:'B',quantity:'1',price:'100',settlementDate:'2025-03-02'}));
 assert.throws(()=>openTaxLotReport(engine.states.values(),engine.instruments,engine.modules,{B:'100'},'2025-03-03'),/nonnegative lot allocation/);
});
test('mixed-asset open lots reconcile exactly to clean cost, market, accrual and NAV',()=>{
 const e=holding(),rows=openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2025-03-03');
 const accounting=accountingReport(e.states.values(),e.instruments,e.modules,prices,'2025-03-03');
 const reconciled=reconcileTaxLots(rows,accounting);assert.equal(reconciled.length,1);assert.equal(reconciled[0].reconciled,true);
 const lot=rows.find(r=>r.lotId==='e1')!;assert.equal(lot.originalQuantity,'2');assert.equal(lot.originalCleanCostBasis,'20');assert.equal(lot.remainingQuantity,'1');assert.equal(lot.remainingCleanCostBasis,'10');assert.equal(lot.unitCleanCostBasis,'10');assert.equal(lot.unrealizedCleanPnl,'20');assert.equal(lot.acquisitionFees,'0.1');assert.equal(lot.remainingAcquisitionFees,'0.05');
 const bonds=rows.filter(r=>r.instrumentId==='B');const accrued=bonds.reduce((sum,r)=>sum.add(r.accruedMarketValue),new Exact(0));assert.equal(accrued.toFixed(),e.modules.get('bond')!.accruedInterest(bond,'3','2025-03-03'));
});
test('disposal report preserves selected buy lot and detached immutable snapshots for each method',()=>{
 for(const [method,lotId,cost] of [['FIFO','e1','10'],['LIFO','e2','20'],['HIFO','e2','20'],['LOFO','e1','10'],['SPECIFIC','e2','20']] as const){
  const e=holding(method),rows=disposalTaxLotReport(e.states.values());assert.equal(rows.length,1);const row=rows[0];assert.equal(row.method,method);assert.equal(row.lotId,lotId);assert.equal(row.buyEventId,lotId);assert.equal(row.saleEventId,'sold');assert.equal(row.cost,cost);assert.equal(row.proceeds,'25');assert.equal(row.fees,'0.01');assert.equal(row.realizedPnl,new Exact(25).sub(cost).toFixed());assert.equal(Object.isFrozen(row),true);assert.notEqual(row,e.states.get('P')!.disposals![0]);
 }
});
test('lot report reconciliation identifies missing or changed cost and market data',()=>{
 const e=holding(),rows=openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2025-03-03'),report=accountingReport(e.states.values(),e.instruments,e.modules,prices,'2025-03-03');
 assert.equal(reconcileTaxLots(rows.slice(1),report)[0].reconciled,false);
 const corrupt=rows.map((row,index)=>index===0?{...row,accruedMarketValue:new Exact(row.accruedMarketValue).add('1e-18').toFixed()}:row);
 assert.equal(reconcileTaxLots(corrupt,report)[0].reconciled,false,'A minimum-ledger-unit discrepancy must not be hidden by report allocation');
 assert.throws(()=>reconcileTaxLots(rows,[]),/Missing portfolio/);
});
test('tiny market allocations remain nonnegative and preserve position value',()=>{
 const e=new AccountingEngine([equity]);e.replay([event('fund','DEPOSIT',{amount:'1'}),...['a','b','c'].map(id=>event(id,'BUY',{instrumentId:'E',quantity:'0.6',price:'0',settlementDate:'2025-03-02'}))]);
 const rows=openTaxLotReport(e.states.values(),e.instruments,e.modules,{E:'0.000000000000000001'},'2025-03-03');
 assert.ok(rows.every(r=>new Exact(r.cleanMarketValue).gte(0)));
 assert.equal(rows.reduce((sum,r)=>sum.add(r.cleanMarketValue),new Exact(0)).toFixed(),'0.0000000000000000018');
});
test('tax-lot reports retain missing coupon and maturity guards',()=>{
 const e=holding();assert.throws(()=>openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2025-07-01'),/Missing coupon/);assert.throws(()=>openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2026-01-01'),/redemption/);
});
test('lot income report is detached and keeps historical income on disposed lots',()=>{
 const e=holding();e.apply(event('div','DIVIDEND',{instrumentId:'E',amount:'4',effectiveDate:'2025-03-03'}));
 e.apply(event('close-equity','SELL',{instrumentId:'E',quantity:'4',price:'30',effectiveDate:'2025-03-04',settlementDate:'2025-03-05'}));assert.equal(e.states.get('P')!.positions.get('E')!.lots.length,0);
 const rows=incomeTaxLotReport(e.states.values());assert.equal(rows.length,2);assert.equal(rows.reduce((sum,r)=>sum.add(r.grossAmount),new Exact(0)).toFixed(),'4');assert.ok(rows.every(Object.isFrozen));assert.notEqual(rows[0],e.states.get('P')!.lotIncome![0]);
});
