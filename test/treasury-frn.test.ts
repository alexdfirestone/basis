import test from 'node:test';
import assert from 'node:assert/strict';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {AccountingEngine} from '../src/core/engine.js';
import {treasuryAccrued} from '../src/instruments/treasury-frn.js';
import {reportBundle} from '../src/reports/bundle.js';
const cfr:Instrument={id:'F',name:'Treasury FRN',assetClass:'floating-rate-note',currency:'USD',issueDate:'2012-07-31',maturityDate:'2012-10-31',paymentDates:['2012-10-31'],faceValue:'100',spread:'0.0012',
 treasuryFrn:{profile:'TREASURY_13_WEEK_DAILY_ACT360_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',completeThrough:'2012-08-31',holidays:[],auctions:[
 ['2012-07-23','0.095022819'],['2012-07-30','0.110030595'],['2012-08-06','0.100025284'],['2012-08-13','0.110030595'],['2012-08-20','0.105028183'],['2012-08-27','0.105027876']].map(([auctionDate,indexPercent])=>({auctionDate,indexPercent}))}};
test('published July 2012 reopened-note accrued, issue lockout and negative spread floor',()=>{
 new AccountingEngine([cfr]);
 assert.equal(treasuryAccrued(cfr,'1','2012-08-01','mark'),'0.000597286');
 assert.equal(treasuryAccrued(cfr,'1','2012-08-31','mark'),'0.019432992');
 assert.equal(treasuryAccrued(cfr,'1000','2012-08-31','invoice'),'19.433');
 assert.equal(treasuryAccrued({...cfr,spread:'-0.0015'},'1','2012-08-31','mark'),'0');
 assert.throws(()=>treasuryAccrued(cfr,'1','2012-09-01','mark'),/Incomplete/);
});
const start='2025-01-02',pay='2025-04-02';
const note:Instrument={...cfr,issueDate:start,maturityDate:pay,paymentDates:[pay],spread:'0',treasuryFrn:{...cfr.treasuryFrn!,completeThrough:pay,holidays:['2025-01-01'],auctions:Array.from({length:15},(_,k)=>({auctionDate:new Date(Date.parse('2024-12-23')+k*7*86400000).toISOString().slice(0,10),indexPercent:'3.6'}))}};
function ev(id:string,type:AccountingEvent['type'],date:string,extra:Partial<AccountingEvent>={}):AccountingEvent{
 return{id,type,portfolioId:'P',recordedAt:date+'T18:00:00Z',effectiveDate:date,...extra};
}
test('secondary clean invoice, bought accrued recovery, partial ex income and redemption',()=>{
 const engine=new AccountingEngine([note]);const d='2025-01-13',s='2025-02-03';
 engine.replay([ev('fund','DEPOSIT',start,{amount:'200'}),ev('buy','BUY',d,{instrumentId:'F',quantity:'2',price:'99',settlementDate:d,confirmedAccruedAmount:'0.22',confirmedInvoiceAmount:'198.22'}),ev('buycash','SETTLE',d,{tradeId:'buy'})]);
 const snap=(date:string)=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{F:'100'},date);
 assert.equal(snap(d).accounting[0].nav,'202');
 engine.apply(ev('sale','SELL',s,{instrumentId:'F',quantity:'1',price:'100',settlementDate:s,confirmedAccruedAmount:'0.32',confirmedInvoiceAmount:'100.32'}));
 engine.apply(ev('salecash','SETTLE',s,{tradeId:'sale'}));
 assert.equal(snap(s).accounting[0].income,'0.21');
 assert.throws(()=>snap(pay),/Matured|Missing coupon/);
 engine.apply(ev('coupon','COUPON',pay,{instrumentId:'F',amount:'0.9'}));
 engine.apply(ev('principal','BOND_REDEEM',pay,{instrumentId:'F'}));
 const final=snap(pay);assert.equal(final.accounting[0].cash,'203');assert.equal(final.accounting[0].income,'1');assert.equal(final.accounting[0].realizedPnl,'2');
});

test('fully floored quarter records zero income and permits redemption only after zero coupon confirmation',()=>{
 const i={...note,spread:'-0.05'},e=new AccountingEngine([i]);
 e.replay([ev('f','DEPOSIT',start,{amount:'100'}),ev('b','BUY',start,{instrumentId:'F',quantity:'1',price:'100',settlementDate:start,confirmedAccruedAmount:'0',confirmedInvoiceAmount:'100'}),ev('cash','SETTLE',start,{tradeId:'b'})]);
 assert.throws(()=>e.apply(ev('bad','BOND_REDEEM',pay,{instrumentId:'F'})),/final coupon/);
 e.apply(ev('zero','COUPON',pay,{instrumentId:'F',amount:'0'}));
 e.apply(ev('par','BOND_REDEEM',pay,{instrumentId:'F'}));
 assert.equal(e.states.get('P')!.cash,'100');assert.equal(e.states.get('P')!.income,'0');
});
test('weekly gaps, unsupported dates and ambiguous auction inputs reject',()=>{
 const terms=cfr.treasuryFrn!,auctions=[...terms.auctions];
 const reject=(v:Partial<typeof terms>)=>assert.throws(()=>new AccountingEngine([{...cfr,treasuryFrn:{...terms,...v}}]));
 reject(Object.assign({...terms}, {benchmarkTenor:'26-week'}));reject({auctions:[{...auctions[0],...{highRate:'0.095'}}]});
 reject({auctions:[]});reject({holidays:['invalid']});reject({completeThrough:'2012-07-29'});
 reject({auctions:auctions.slice(1)});reject({auctions:auctions.filter((a,k)=>k!==2)});
 reject({auctions:[auctions[0],auctions[0]]});reject({auctions:[{...auctions[0],indexPercent:'0.1234567891'}]});
 reject({auctions:[auctions[0],{...auctions[1],auctionDate:'2012-07-29'}]});
 reject({auctions:[...auctions,{...auctions.at(-1)!,auctionDate:'2012-08-28'}]});
 assert.throws(()=>new AccountingEngine([{...note,maturityDate:'2025-04-06',paymentDates:['2025-04-06']}]),/regular Treasury quarters/);
 assert.throws(()=>treasuryAccrued(cfr,'1','2012-07-30','mark'),/before/);
 const mondayHoliday={...note,treasuryFrn:{...note.treasuryFrn!,holidays:['2025-01-01','2025-01-20'],auctions:note.treasuryFrn!.auctions.map(a=>a.auctionDate==='2025-01-20'?{...a,auctionDate:'2025-01-21'}:a)}};
 new AccountingEngine([mondayHoliday]);
});
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('secondary FRN HTTP rollback, historical correction, cache and SQLite reopen',async()=>{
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

  await api.post('/instruments',[note],201);
  const d='2025-01-13';
  const b=ev('buy','BUY',d,{instrumentId:'F',quantity:'1',price:'99',settlementDate:d,confirmedAccruedAmount:'0.11',confirmedInvoiceAmount:'99.11'});
  await api.post('/events',[ev('fund','DEPOSIT',start,{amount:'100'}),b,ev('cash','SETTLE',d,{tradeId:'buy'})],201);
  const req={asOf:d,prices:{F:'100'},includeJournals:true};
  const first=await api.post('/reports/bundle',req);assert.equal(first.accounting[0].nav,'101');
  await api.post('/events',[ev('cp','COUPON',pay,{instrumentId:'F',amount:'0.91'}),ev('par','BOND_REDEEM',pay,{instrumentId:'F'})],400);
  const correction={...b,id:'b2',supersedes:'buy',recordedAt:'2025-04-03T12:00:00Z',price:'98',confirmedInvoiceAmount:'98.11'};
  await api.post('/events',[correction],201);assert.equal((await api.post('/reports/bundle',req)).accounting[0].nav,'102');
  const oldReq={...req,knownAt:'2025-04-01T23:59:59Z'};assert.equal((await api.post('/reports/bundle',oldReq)).accounting[0].nav,'101');
  await api.post('/events',[ev('cp','COUPON',pay,{instrumentId:'F',amount:'0.9'}),ev('par','BOND_REDEEM',pay,{instrumentId:'F'})],201);
  const hist={flowTiming:'end-of-day',checkpoints:[{date:d,prices:{F:'100'}},{date:pay,prices:{F:'100'}}]};
  const snapshot=await api.post('/reports/ledger-history',hist);assert.equal(snapshot.snapshots.at(-1).nav,'102.79');
  await api.close();api=await open();assert.deepEqual(await api.post('/reports/ledger-history',hist),snapshot);
  assert.equal((await api.post('/reports/bundle',oldReq)).accounting[0].nav,'101');
 }finally{await api.close();rmSync(dir,{recursive:true,force:true})}
});
test('payment lockout defers the Monday reset and next quarter resumes with new rate',()=>{
 const through='2025-04-04',i:Instrument={...note,maturityDate:'2025-07-02',paymentDates:[pay,'2025-07-02'],treasuryFrn:{...note.treasuryFrn!,completeThrough:through,
  auctions:note.treasuryFrn!.auctions.map(a=>a.auctionDate==='2025-03-31'?{...a,indexPercent:'7.2'}:a)}};
 new AccountingEngine([i]);
 assert.equal(treasuryAccrued(i,'1',pay,'coupon'),'0.9');
 assert.equal(treasuryAccrued(i,'1',pay,'mark'),'0');
 assert.equal(treasuryAccrued(i,'1',through,'mark'),'0.03');
 const e=new AccountingEngine([i]);e.apply(ev('cap','DEPOSIT',start,{amount:'1000'}));
 assert.throws(()=>e.apply(ev('bad','BUY','2025-01-04',{instrumentId:'F',quantity:'1',price:'100',settlementDate:'2025-01-06',confirmedAccruedAmount:'0.04',confirmedInvoiceAmount:'100.04'})),/business dates/);
});
test('pooled FRN sale releases average clean and FIFO purchased accrued',()=>{
 const e=new AccountingEngine([note],{pooledAverageCostBooks:{P:['F']}});
 e.apply(ev('fund','DEPOSIT',start,{amount:'300'}));
 for(const [id,date,price,accrued,invoice] of [['a',start,'99','0','99'],['b','2025-01-22','101','0.2','101.2']]){
  e.apply(ev(id,'BUY',date,{instrumentId:'F',quantity:'1',price,settlementDate:date,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:invoice}));e.apply(ev(id+'cash','SETTLE',date,{tradeId:id}));
 }
 const d='2025-02-03';
 e.apply(ev('s','SELL',d,{instrumentId:'F',quantity:'1',price:'100',settlementDate:d,confirmedAccruedAmount:'0.32',confirmedInvoiceAmount:'100.32'}));e.apply(ev('scash','SETTLE',d,{tradeId:'s'}));
 const lot=e.states.get('P')!.positions.get('F')!.lots[0];assert.equal(lot.originalAccruedCost,'0.2');assert.equal(lot.accruedCost,'0.2');assert.equal(lot.cost,'100');
 e.apply(ev('c','COUPON',pay,{instrumentId:'F',amount:'0.9'}));e.apply(ev('r','BOND_REDEEM',pay,{instrumentId:'F'}));assert.equal(e.states.get('P')!.cash,'301.02');
});

test('two-and-a-half-unit pooled sale preserves remaining FIFO fee and purchased accrued',()=>{
 const e=new AccountingEngine([note],{pooledAverageCostBooks:{P:['F']}});
 e.apply(ev('fund','DEPOSIT',start,{amount:'1000'}));
 for(const [id,date,q,price,fee,accrued,invoice] of [['A',start,'2','98','0.02','0','196.02'],['B','2025-01-10','3','102','0.06','0.24','306.30']]){
  e.apply(ev(id,'BUY',date,{instrumentId:'F',quantity:q,price,fee,settlementDate:date,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:invoice}));
  e.apply(ev(id+'cash','SETTLE',date,{tradeId:id}));
 }
 const sold='2025-02-03';
 e.apply(ev('s','SELL',sold,{instrumentId:'F',quantity:'2.5',price:'103',settlementDate:sold,confirmedAccruedAmount:'0.80',confirmedInvoiceAmount:'258.30'}));
 e.apply(ev('scash','SETTLE',sold,{tradeId:'s'}));
 const s=e.states.get('P')!,book=reportBundle(e.states.values(),e.instruments,e.modules,{F:'103'},sold);
 assert.deepEqual(s.disposals!.map(r=>[r.lotId,r.cost,r.accruedCost,r.acquisitionFees]),[['A','200.8','0','0.02'],['B','50.2','0.04','0.01']]);
 assert.equal(s.income,'0.76');assert.equal(s.realizedPnl,'6.5');
 assert.equal(book.openTaxLots[0].remainingCleanCostBasis,'251');
 assert.equal(s.positions.get('F')!.lots[0].accruedCost,'0.2');assert.equal(s.purchasedAccrued,'0.2');
 assert.equal(s.positions.get('F')!.lots[0].remainingAcquisitionFees,'0.05');
 e.apply(ev('c','COUPON',pay,{instrumentId:'F',amount:'2.25'}));e.apply(ev('r','BOND_REDEEM',pay,{instrumentId:'F'}));
 assert.equal(s.purchasedAccrued,'0');assert.equal(s.income,'2.81');
 assert.equal(s.cash,'1008.23');
});

test('one portfolio reports the Treasury float, a fixed bond and an annotated fixed coupon together',()=>{
 const date='2025-01-15';
 const fixed:Instrument={id:'B',name:'Fixed',assetClass:'bond',currency:'USD',issueDate:date,maturityDate:'2026-01-15',faceValue:'100',couponRate:'0.0362',couponFrequency:2,dayCount:'ACT/ACT ICMA'};
 const annotated:Instrument={...fixed,id:'G',couponEntitlement:{profile:'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',periodStart:date,periodEnd:'2025-07-15',exDate:'2025-07-06',detachDate:'2025-07-07',paymentDate:'2025-07-15',couponPerUnit:'1.81'}};
 const e=new AccountingEngine([note,fixed,annotated]);
 e.apply(ev('fund','DEPOSIT',start,{amount:'1000'}));
 for(const [instrumentId,d] of [['F',start],['B',date],['G',date]]){
  e.apply(ev(instrumentId,'BUY',d,{instrumentId,quantity:'1',price:'100',settlementDate:d,...(instrumentId==='B'?{}:{confirmedAccruedAmount:'0',confirmedInvoiceAmount:'100'})}));
  e.apply(ev(instrumentId+'cash','SETTLE',d,{tradeId:instrumentId}));
 }
 const book=reportBundle(e.states.values(),e.instruments,e.modules,{F:'100',B:'100',G:'100'},date);
 assert.equal(book.accounting[0].nav,'1000.13');assert.equal(book.accounting[0].cash,'700');assert.equal(book.openTaxLots.length,3);
});
