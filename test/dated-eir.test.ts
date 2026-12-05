import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {D} from '../src/core/money.js';
import {datedFlows} from '../src/core/dated-eir.js';
const first='2024-04-30',last='2024-10-31',issue='2023-10-31';
const i:Instrument={id:'B',assetClass:'bond',currency:'USD',name:'Semiannual dated book',faceValue:'100',couponRate:'0.08',couponFrequency:2,dayCount:'ACT/ACT ICMA',issueDate:issue,maturityDate:last,schedule:{stub:'NONE',endOfMonth:true},effectiveInterest:{profile:'EFFECTIVE_ANNUAL_ACT365F_SEMIANNUAL_ICMA_USD_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',recognitionDates:[first,last]}};
const ev=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent=>({id,type,effectiveDate:date,recordedAt:date+'T10:00:00Z',portfolioId:'P',...fields});
const trade=(id:string,type:'BUY'|'SELL',date:string,price:string,invoice:string,accrued='0',q='1',fee='0',extra:Partial<AccountingEvent>={})=>[ev(id,type,date,{instrumentId:'B',settlementDate:date,quantity:q,price,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:invoice,fee,...extra}),ev(id+'-cash','SETTLE',date,{tradeId:id})];
const am=(d:string)=>ev('am'+d,'BOND_AMORTIZE',d,{instrumentId:'B'});
const cp=(d:string,amount:string)=>ev('cp'+d,'COUPON',d,{instrumentId:'B',amount});
const redeem=ev('par','BOND_REDEEM',last,{instrumentId:'B'});
const report=(e:AccountingEngine,d:string)=>reportBundle(e.states.values(),e.instruments,e.modules,{B:'100'},d);
const stub:Instrument={...i,faceValue:'182',issueDate:'2024-01-15',schedule:{stub:'SHORT_FIRST',endOfMonth:true}};
for(const [book,price,dirty,coupon,lastCoupon,life] of [
 [i,'108','108','4','4','0'],[stub,'106.32967','193.52','4.24','7.28','0'],
 [stub,'100.835165','183.52','4.24','7.28','10'],[stub,'111.824176','203.52','4.24','7.28','-10']
] as const){
 test('dated fixed cashflows '+book.issueDate+' '+dirty,()=>{
  const e=new AccountingEngine([book]);e.replay([ev('cash','DEPOSIT',book.issueDate!,{amount:'300'}),...trade('buy','BUY',book.issueDate!,price,dirty)]);
  const c=report(e,book.issueDate!).effectiveInterestCohorts![0];
  assert.deepEqual(c.flows.map(f=>[f.originalCouponAmount,f.originalPrincipalAmount]),[[coupon,'0'],[lastCoupon,book.faceValue]]);
  const yieldValue=new D(c.effectiveAnnualYield);
  if(life==='0')assert.equal(yieldValue.toFixed(),'0');else assert.equal(yieldValue.isPositive(),life==='10');
  const factor=new D(1).add(yieldValue);
  const reprice=c.flows.reduce((sum,f)=>sum.add(new D(f.originalCouponAmount!).add(f.originalPrincipalAmount!).div(factor.pow(new D((Date.parse(f.date)-Date.parse(book.issueDate!))/86400000).div(365)))),new D(0));
  assert.ok(reprice.sub(dirty).abs().lt('1e-24'));
  e.apply(am(first));e.apply(cp(first,coupon));if(life==='0')assert.equal(report(e,first).accounting[0].costBasis,new D(book.faceValue!).add(lastCoupon).toFixed());
  e.apply(am(last));e.apply(cp(last,lastCoupon));e.apply(redeem);
  const r=report(e,last).accounting[0];assert.equal(r.income,life);assert.equal(r.realizedPnl,'0');assert.equal(r.cash,new D(300).add(life).toFixed());
 });
}
test('long and short stubs integrate across the required reference grid',()=>{
 const longFirst={...stub,schedule:{stub:'LONG_FIRST' as const,endOfMonth:true}};
 assert.deepEqual(datedFlows(longFirst,'1',stub.issueDate!).map(f=>f.originalCouponAmount),['11.52']);
 // Last stub May1–July31 uses Apr30–Oct31 (92 of 184 elapsed days).
 for(const [kind,amounts] of [['SHORT_LAST',['4','2']],['LONG_LAST',['6']]] as const){
  const lastStub={...i,maturityDate:'2024-07-31',schedule:{stub:kind,endOfMonth:true}};
  assert.deepEqual(datedFlows(lastStub,'1',issue).map(f=>f.originalCouponAmount),amounts);
 }
 assert.throws(()=>datedFlows(stub,'0.001',stub.issueDate!),/exact cents/);
 const rational={...stub,faceValue:'100'};
 assert.throws(()=>datedFlows(rational,'1',stub.issueDate!),/exact cents/);
 assert.equal(datedFlows(rational,'1820000000000000000',stub.issueDate!)[0].originalCouponAmount,'4240000000000000000');
});
for(const method of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const){
 test('midperiod accrued and acquisition-fee lineage under '+method,()=>{
  const mid='2024-01-30',j={...i,effectiveInterest:{...i.effectiveInterest!,recognitionDates:[mid,first,last]}};
  const e=new AccountingEngine([j],method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['B']}}:{});
  e.replay([ev('capital','DEPOSIT',issue,{amount:'600'}),...trade('A','BUY',issue,'108','216.04','0','2','0.04'),am(mid),...trade('B','BUY',mid,'100','204.06','4','2','0.06')]);
  const select=method==='POOLED_AVERAGE'?{}:method==='SPECIFIC'?{disposalMethod:method,lotSelections:[{lotId:'B',quantity:'1.5'}]}:{disposalMethod:method};
  for(const event of trade('sale','SELL',mid,'101','154.48','3','1.5','0.02',select))e.apply(event);
  const book=report(e,mid),sale=book.disposalTaxLots[0],fromA=['FIFO','HIFO','POOLED_AVERAGE'].includes(method);
  assert.equal(sale.lotId,fromA?'A':'B');
  assert.equal(sale.accruedCost,fromA?'0':'3');assert.equal(sale.acquisitionFees,fromA?'0.03':'0.045');
  assert.equal(sale.cost,method==='POOLED_AVERAGE'?'154.5':fromA?'159':'150');
  assert.equal(book.accounting[0].fees,'0.12');assert.equal(book.accounting[0].nav,'589.38');
  if(method==='POOLED_AVERAGE')assert.deepEqual(book.effectiveInterestCohorts!.map(c=>c.quantity),['1.25','1.25']);
  e.apply(am(first));e.apply(cp(first,'10'));e.apply(am(last));e.apply(cp(last,'10'));e.apply(redeem);
  assert.equal(report(e,last).accounting[0].cash,'604.38');
 });
}
test('aggregate exact cents cannot conceal a half-cent per selected physical allocation',()=>{
 const mid='2024-01-30',j={...i,effectiveInterest:{...i.effectiveInterest!,recognitionDates:[mid,first,last]}},e=new AccountingEngine([j]);
 e.replay([ev('cash','DEPOSIT',issue,{amount:'5'}),...trade('A','BUY',issue,'108','0.27','0','0.0025'),...trade('B','BUY',issue,'108','0.27','0','0.0025'),am(mid)]);
 const before=structuredClone(e.states.get('P'));
 const sale=trade('sale','SELL',mid,'100','0.25','0','0.0025','0',{disposalMethod:'SPECIFIC',lotSelections:[{lotId:'A',quantity:'0.00125'},{lotId:'B',quantity:'0.00125'}]})[0];
 assert.throws(()=>e.apply(sale),/exact cents/);assert.deepEqual(e.states.get('P'),before);
});
test('unsupported adjusted, deferred, excessive and nonsemiannual schedules reject',()=>{
 for(const j of [{...i,schedule:undefined},{...i,dayCount:'ACT/365F' as const},{...i,couponFrequency:1},{...i,maturityDate:'2070-10-31'},
  {...i,schedule:{...i.schedule,businessDayConvention:'FOLLOWING' as const,calendar:{id:'X',validFrom:issue,validThrough:last,holidays:[],weekendDays:[0,6]}}}]){
  assert.throws(()=>new AccountingEngine([j]));
 }
});
test('ordinary, dated and annotated fixed bonds share a portfolio without changing yields or marking state',()=>{
 const date='2025-01-15',ordinary:Instrument={...i,id:'O',issueDate:date,maturityDate:'2027-01-15',couponFrequency:1,couponRate:'0.1',dayCount:'ACT/365F',schedule:undefined,
 effectiveInterest:{...i.effectiveInterest!,profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:['2026-01-15','2027-01-15']}};
 const dated:Instrument={...i,issueDate:date,maturityDate:'2026-01-15',schedule:{stub:'NONE'},effectiveInterest:{...i.effectiveInterest!,recognitionDates:['2025-07-15','2026-01-15']}};
 const annotated:Instrument={...dated,id:'G',effectiveInterest:undefined,couponRate:'0.0362',couponEntitlement:{profile:'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',periodStart:date,periodEnd:'2025-07-15',exDate:'2025-07-06',detachDate:'2025-07-07',paymentDate:'2025-07-15',couponPerUnit:'1.81'}};
 const e=new AccountingEngine([ordinary,dated,annotated]);e.apply(ev('fund','DEPOSIT',date,{amount:'1000'}));
 for(const [id,price] of [['O','120'],['B','108'],['G','100']]){
  const [b,c]=trade(id,'BUY',date,price,price);e.apply({...b,instrumentId:id});e.apply(c);
 }
 const before=structuredClone(e.states.get('P')),marks={O:'120',B:'108',G:'100'};
 const bundle=reportBundle(e.states.values(),e.instruments,e.modules,marks,date);assert.equal(bundle.accounting[0].nav,'1000');
 assert.equal(bundle.openTaxLots.length,3);assert.deepEqual(bundle.effectiveInterestCohorts!.map(c=>c.effectiveAnnualYield),['0','0']);
 reportBundle(e.states.values(),e.instruments,e.modules,marks,'2025-02-15');assert.deepEqual(e.states.get('P'),before);
});
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('dated EIR corrections, atomic rejection, reporting frequency and SQLite reopen',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'eir-bond-')),file=join(dir,'ledger.sqlite');
 async function open(){
  const store=new EventStore(file),server=makeServer(store);
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  return {post:async(path:string,payload:unknown,status=200)=>{
   const res=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
   const v=await res.json();assert.equal(res.status,status,JSON.stringify(v));return v;
  },close:async()=>{await new Promise<void>(r=>server.close(()=>r()));store.close()}};
 }
 let api=await open();
 try{

  await api.post('/instruments',[stub],201);
  const start=stub.issueDate!,[buy,cash]=trade('orig','BUY',start,'106.32967','193.52');
  await api.post('/events',[ev('fund','DEPOSIT',start,{amount:'300'}),buy,cash],201);
  await api.post('/events',[am(first),cp(first,'4.25')],400);
  const req={asOf:first,prices:{B:'100'},includeJournals:true};
  await api.post('/reports/bundle',req,400);await api.post('/events',[am(first),cp(first,'4.24')],201);
  const original=await api.post('/reports/bundle',req);
  assert.equal(original.accounting[0].income,'0');assert.equal(original.accounting[0].costBasis,'189.28');
  await api.post('/events',[{...buy,id:'changed',supersedes:'orig',recordedAt:'2025-01-01T12:00:00Z',price:'100.835165',confirmedInvoiceAmount:'183.52'}],201);
  const old={...req,knownAt:'2024-12-31T23:59:59Z'},current=await api.post('/reports/bundle',req);
  assert.equal(current.effectiveInterestCohorts[0].acquisitionId,'changed');assert.ok(new D(current.effectiveInterestCohorts[0].effectiveAnnualYield).gt(0));
  assert.deepEqual({...await api.post('/reports/bundle',old),knownAt:null},original);
  await api.post('/events',[am(last),cp(last,'7.28'),redeem],201);
  const cp1={date:start,prices:{B:'100'}},cp2={date:first,prices:{B:'100'}},cp3={date:last,prices:{B:'100'}};
  const hist=(points:typeof cp1[])=>api.post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:points});
  const sparse=await hist([cp1,cp3]),dense=await hist([cp1,cp2,cp3]);assert.deepEqual(sparse.snapshots.at(-1),dense.snapshots.at(-1));assert.equal(dense.snapshots.at(-1).nav,'310');
  await api.close();api=await open();assert.deepEqual(await api.post('/reports/bundle',req),current);
  assert.deepEqual({...await api.post('/reports/bundle',old),knownAt:null},original);assert.deepEqual(await hist([cp1,cp2,cp3]),dense);
 }finally{await api.close();rmSync(dir,{recursive:true,force:true})}
});

for(const [kind,start,end,face,price,dirty,legs] of [
 ['LONG_FIRST','2024-01-15',last,'182','106.32967','193.52',[[last,'11.52']]],
 ['SHORT_LAST',issue,'2024-07-31',undefined,'106','106',[[first,'4'],['2024-07-31','2']]],
 ['LONG_LAST',issue,'2024-07-31',undefined,'106','106',[['2024-07-31','6']]]
] as const){
 test('native zero-yield purchase through final redemption for '+kind,()=>{
  const j:Instrument={...i,faceValue:face,issueDate:start,maturityDate:end,schedule:{stub:kind,endOfMonth:true},effectiveInterest:{...i.effectiveInterest!,recognitionDates:legs.map(([date])=>date)}};
  const e=new AccountingEngine([j]);e.replay([ev('fund','DEPOSIT',start,{amount:'300'}),...trade('buy','BUY',start,price,dirty)]);
  for(const [date,cash] of legs){e.apply(am(date));e.apply(cp(date,cash))}
  e.apply({...redeem,effectiveDate:end});const state=report(e,end).accounting[0];
  assert.equal(state.cash,'300');assert.equal(state.realizedPnl,'0');assert.equal(state.income,'0');
 });
}

test('dated original yield and indexed Treasury purchases share cash, with instrument-scoped detail and no duplicate issue-date accrual',async()=>{
 const {AccountingService}=await import('../src/api/service.js');
 const {EventStore}=await import('../src/api/store.js');
 const store=new EventStore(':memory:');
 try{
  const service=new AccountingService(store);
  const ti:Instrument={id:'T',name:'Indexed Treasury',assetClass:'bond',currency:'USD',issueDate:issue,maturityDate:first,dayCount:'ACT/ACT ICMA',couponFrequency:2,couponRate:'0.04',faceValue:'1000',
   tipsTerms:{profile:'USD_TIPS_INDEXED_PRINCIPAL_ABSOLUTE_DISCOUNT_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',datedDate:issue,originalIssueDate:issue,datedReferenceCpi:'100'}};
  store.appendInstruments([i,ti]);
  service.appendEvents([ev('capital','DEPOSIT',issue,{amount:'3000'}),...trade('D0','BUY',issue,'108','108'),
   ev('factor','TIPS_INDEX',issue,{instrumentId:'T',factorDate:issue,referenceCpi:'100',indexRatio:'1',sourceRef:'synthetic'}),
   ev('T0','BUY',issue,{instrumentId:'T',quantity:'1',price:'98',fee:'0',confirmedCleanAmount:'980',confirmedAccruedAmount:'0',confirmedInvoiceAmount:'980'})]);
  const input={includeJournals:true,asOf:issue,prices:{T:'100',B:'100'}};
  const bundle=JSON.parse(service.reportJson('bundle',input));
  const row=bundle.accounting[0];
  assert.deepEqual([row.cash,row.costBasis,row.marketValue,row.accruedIncome,row.unrealizedPnl,row.nav],['1912','1088','1100','0','12','3012']);
  assert.equal(bundle.lotReconciliation[0].reconciled,true);
  for(const id of ['T','B']){
   const tax=JSON.parse(service.reportJson('tax-lots',{...input,instrumentIds:[id]}));
   assert.deepEqual(tax.openLots.map((l:{instrumentId:string})=>l.instrumentId),[id]);
   assert.equal(tax.tipsDetails.length,id==='T'?1:0);
   assert.equal(tax.effectiveInterestCohorts.length,id==='B'?1:0);
  }
 }finally{store.close()}
});
