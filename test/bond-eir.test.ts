import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {createEirCohort} from '../src/core/bond-eir.js';
import {bondModule} from '../src/instruments/bond.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {Instrument,AccountingEvent} from '../src/core/types.js';
import {D} from '../src/core/money.js';

const start='2025-01-15',one='2026-01-15',two='2027-01-15';
function instrument(coupon:string,more:Partial<Instrument>={}):Instrument{
 return{id:'B',assetClass:'bond',name:'Ordinary USD fixed coupon',currency:'USD',faceValue:'100',couponRate:new D(coupon).div(100).toFixed(),
  dayCount:'ACT/365F',couponFrequency:1,issueDate:start,maturityDate:two,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:[one,two]},...more};
}
function ev(id:string,type:AccountingEvent['type'],date:string,v:Partial<AccountingEvent>={}):AccountingEvent{
 return{id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...v};
}
function trade(id:string,type:'BUY'|'SELL',date:string,price:string,q='1',accrued='0',fee='0'){
 const amount=new D(price).mul(q).toDecimalPlaces(2).add(accrued).add(type==='BUY'?fee:new D(fee).neg()).toFixed();
 return [ev(id,type,date,{instrumentId:'B',quantity:q,price,fee,settlementDate:date,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:amount}),
 ev(id+'-cash','SETTLE',date,{tradeId:id})];
}
const amort=(d:string)=>ev('amort'+d,'BOND_AMORTIZE',d,{instrumentId:'B'});
const coupon=(d:string,amount:string)=>ev('coupon'+d,'COUPON',d,{instrumentId:'B',amount});
const redeem=ev('principal','BOND_REDEEM',two,{instrumentId:'B'});
const view=(e:AccountingEngine,d:string,price:string)=>reportBundle(e.states.values(),e.instruments,e.modules,{B:price},d);

for(const [price,c,y,b1,inc1,inc2] of [
 ['78.4','10','0.25','88','19.6','22'],['110','5','0','105','0','0'],
 ['107.2','30','0.25','104','26.8','26'],['167.5','4','-0.2','130','-33.5','-26']
])test('effective interest and redemption '+price,()=>{
 const i=instrument(c),e=new AccountingEngine([i]);
 e.replay([ev('fund','DEPOSIT',start,{amount:price}),...trade('purchase','BUY',start,price)]);
 const initial=view(e,start,price).effectiveInterestCohorts![0];
 assert.ok(new D(initial.effectiveAnnualYield).sub(y).abs().lt('1e-25'));assert.ok(new D(initial.pvResidual).abs().lt('1e-24'));
 assert.throws(()=>view(e,one,b1),/Missing required/);
 e.apply(amort(one));e.apply(coupon(one,c));
 const v=view(e,one,b1);assert.equal(v.accounting[0].costBasis,b1);assert.equal(v.accounting[0].income,inc1);
 assert.equal(v.effectiveInterestCohorts![0].cleanCarrying,b1);assert.equal(v.lotReconciliation[0].reconciled,true);
 assert.equal(view(e,one,'90').accounting[0].costBasis,b1);
 e.apply(amort(two));e.apply(coupon(two,c));e.apply(redeem);
 const terminal=view(e,two,'100');assert.equal(terminal.accounting[0].cash,new D(100).add(new D(c).mul(2)).toFixed());
 assert.equal(terminal.accounting[0].income,new D(inc1).add(inc2).toFixed());
 assert.equal(terminal.effectiveInterestCohorts![0].quantity,'0');assert.equal(terminal.accounting[0].realizedPnl,'0');
});
test('pooled physical closure preserves both original-yield amortization cohorts',()=>{
 const first='2024-03-01',d1='2025-03-01',d2='2026-03-01',d3='2027-03-01';
 const i=instrument('10',{issueDate:first,maturityDate:d3,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:[d1,d2,d3]}});
 const e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['B']}});
 e.replay([ev('fund','DEPOSIT',first,{amount:'200.72'}),...trade('low','BUY',first,'70.72'),...trade('high','BUY',first,'130'),amort(d1),coupon(d1,'20'),...trade('sell','SELL',d1,'99.2')]);
 const sold=view(e,d1,'99.2');assert.deepEqual(sold.effectiveInterestCohorts!.map(c=>[c.acquisitionId,c.quantity,c.cleanCarrying]),[['low','0.5','39.2'],['high','0.5','60']]);
 assert.deepEqual(sold.openTaxLots.map(l=>l.lotId),['high']);assert.equal(sold.accounting[0].costBasis,'99.2');
 const before=sold.accounting[0].income;e.apply(amort(d2));e.apply(coupon(d2,'10'));
 const v=view(e,d2,'99');assert.equal(v.accounting[0].costBasis,'99');assert.equal(new D(v.accounting[0].income).sub(before).toFixed(),'9.8');
 e.apply(amort(d3));e.apply(coupon(d3,'10'));e.apply({...redeem,effectiveDate:d3,recordedAt:d3+'T12:00:00Z'});
 const end=view(e,d3,'100');assert.equal(new D(end.accounting[0].income).sub(v.accounting[0].income).toFixed(),'11');
 assert.deepEqual(end.effectiveInterestCohorts!.map(c=>[c.quantity,c.cleanCarrying]),[['0','0'],['0','0']]);
});
test('scaled fractional-period cash book, fee exclusion and direct anchor valuation',()=>{
 const issue='2025-01-14',buy='2025-03-28',interim='2025-06-09',maturity='2026-01-14';
 const i=instrument('10',{issueDate:issue,maturityDate:maturity,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:[interim,maturity]}});
 const e=new AccountingEngine([i]);
 e.replay([ev('fund','DEPOSIT',buy,{amount:'45057'}),...trade('initial','BUY',buy,'43.056','1000','2000','1'),amort(interim)]);
 const v=view(e,interim,'52.32');assert.equal(v.accounting[0].costBasis,'52320');assert.equal(v.accounting[0].fees,'1');
 assert.equal(v.accounting[0].income,'9264');assert.equal(v.holdings[0].accruedInterest,'4000');
 assert.ok(new D(v.effectiveInterestCohorts![0].effectiveAnnualYield).sub('2.0517578125').abs().lt('1e-25'));
 e.apply(amort(maturity));e.apply(coupon(maturity,'10000'));e.apply({...redeem,effectiveDate:maturity,recordedAt:maturity+'T12:00:00Z'});
 assert.equal(view(e,maturity,'100').accounting[0].income,'64944');
});
for(const [method,closed,cost,gain,endIncome] of [
 ['FIFO','L1','78.4','20.8','17.68'],['LIFO','L2','120','-20.8','59.28'],
 ['HIFO','L2','120','-20.8','59.28'],['LOFO','L1','78.4','20.8','17.68'],['SPECIFIC','L2','120','-20.8','59.28']
] as const)test(method+' EIR disposition releases the selected cohort',()=>{
 const end='2028-01-15',i=instrument('10',{maturityDate:end,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:[one,two,end]}});
 const e=new AccountingEngine([i]),[sell,settle]=trade('sale','SELL',one,'99.2');
 e.replay([ev('fund','DEPOSIT',start,{amount:'200.72'}),...trade('L1','BUY',start,'70.72'),...trade('L2','BUY',start,'130'),amort(one),coupon(one,'20'),
 {...sell,disposalMethod:method,...(method==='SPECIFIC'?{lotSelections:[{lotId:'L2',quantity:'1'}]}:{})},settle,amort(two),coupon(two,'10'),amort(end),coupon(end,'10'),
 {...redeem,effectiveDate:end,recordedAt:end+'T12:00:00Z'}]);
 const v=view(e,end,'100'),row=v.disposalTaxLots[0];assert.equal(row.buyEventId,closed);assert.equal(row.cost,cost);assert.equal(row.realizedPnl,gain);
 assert.equal(v.accounting[0].income,endIncome);assert.equal(v.accounting[0].nav,'239.2');
});
test('unsupported terms, extra recognition, unsettled purchase and missing confirmations reject',()=>{
 const bond=instrument('10');
 for(const changed of [{currency:'EUR'},{schedule:{}},{couponRate:'0'},{recognitionDates:[]},{couponFrequency:2},{maturityDate:'2029-01-15'}]){
  const i='recognitionDates' in changed?{...bond,effectiveInterest:{...bond.effectiveInterest!,recognitionDates:[]}}:{...bond,...changed};
  assert.throws(()=>new AccountingEngine([i as Instrument]));
 }
 const bad=[['2026-02-30',two],[two,one],['2024-12-31',one,two],[one,'2027-02-15']];
 for(const dates of bad)assert.throws(()=>new AccountingEngine([{...bond,effectiveInterest:{...bond.effectiveInterest!,recognitionDates:dates}}]));
 const e=new AccountingEngine([bond]);e.apply(ev('fund','DEPOSIT',start,{amount:'200'}));const [buy,cash]=trade('b','BUY',start,'78.4');
 for(const malformed of [{confirmedInvoiceAmount:'78.39'},{fee:'0.001'},{quantity:'0.00001'},{confirmedAccruedAmount:undefined},{settlementDate:'2025-01-16'},{price:'0',confirmedInvoiceAmount:'0'}])
  assert.throws(()=>e.apply({...buy,...malformed}));
 e.apply(buy);assert.throws(()=>view(e,start,'78.4'),/settlement/);
 assert.throws(()=>e.apply(amort(one)),/unconfirmed/);e.apply(cash);
 assert.throws(()=>e.apply(amort('2025-02-01')),/recognition/);
 assert.throws(()=>e.apply(trade('sell','SELL','2025-02-01','78.4')[0]),/recognition/);
 e.apply(amort(one));assert.throws(()=>e.apply({...amort(one),id:'extra'}),/duplicate/);
});

import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('HTTP, SQLite reopen and historical correction retain date-specific carrying and yield',async()=>{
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
  await api.post('/instruments',[instrument('10')],201);
  const [buy,cash]=trade('b','BUY',start,'100');
  await api.post('/events',[ev('fund','DEPOSIT',start,{amount:'100'}),buy,cash],201);
  await api.post('/events',[amort(one),coupon(one,'11')],400);
  const atOne={asOf:one,prices:{B:'90'},includeJournals:true};
  await api.post('/reports/bundle',atOne,400);
  await api.post('/events',[amort(one),coupon(one,'10')],201);
  const original=await api.post('/reports/bundle',atOne);
  assert.equal(original.accounting[0].income,'10');assert.equal(original.accounting[0].costBasis,'100');assert.equal(original.accounting[0].nav,'100');
  const corrected={...buy,id:'b-corrected',supersedes:'b',recordedAt:'2026-02-01T12:00:00Z',price:'78.4',confirmedInvoiceAmount:'78.4'};
  await api.post('/events',[corrected],201);
  const current=await api.post('/reports/bundle',atOne);
  assert.equal(current.accounting[0].nav,'121.6');assert.equal(current.accounting[0].income,'19.6');assert.equal(current.accounting[0].costBasis,'88');
  const cohort=current.effectiveInterestCohorts[0];assert.equal(cohort.acquisitionId,corrected.id);
  assert.equal(cohort.movements[0].previousCarrying,'78.4');assert.equal(cohort.movements[0].nextCarrying,'88');
  const oldInput={...atOne,knownAt:'2026-01-31T23:59:59Z'};
  assert.deepEqual({...await api.post('/reports/bundle',oldInput),knownAt:null},original);
  const historyQuery={flowTiming:'end-of-day',checkpoints:[{date:start,prices:{B:'78.4'}},{date:'2025-06-01',prices:{B:'80'}},{date:one,prices:{B:'90'}}]};
  const history=await api.post('/reports/ledger-history',historyQuery);
  assert.equal(history.snapshots.at(-1).nav,'121.6');
  assert.equal(history.snapshots.at(-1).cumulativePnl.recognizedIncome,'19.6');
  const fewer=await api.post('/reports/ledger-history',{...historyQuery,checkpoints:[historyQuery.checkpoints[0],historyQuery.checkpoints[2]]});
  assert.deepEqual(fewer.snapshots.at(-1),history.snapshots.at(-1));
  assert.deepEqual((await api.post('/reports/tax-lots',atOne)).effectiveInterestCohorts,current.effectiveInterestCohorts);
  await api.close();api=await open();
  assert.deepEqual(await api.post('/reports/bundle',atOne),current);
  assert.deepEqual({...await api.post('/reports/bundle',oldInput),knownAt:null},original);
  assert.deepEqual(await api.post('/reports/ledger-history',historyQuery),history);
 }finally{await api.close();rmSync(dir,{recursive:true,force:true})}
});
test('numerically unrepresentable or negative scheduled clean targets reject the acquisition',()=>{
 const i=instrument('10',{faceValue:undefined,issueDate:one,maturityDate:two,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:[two]}});
 const e=new AccountingEngine([i]);e.apply(ev('fund','DEPOSIT',one,{amount:'1000'}));
 for(const [price,error] of [['200',/representable precision/],['145',/reproduce acquisition invoice/]] as const){
  const v=trade('stress','BUY','2027-01-14',price,'1','9.97')[0];
  assert.throws(()=>e.apply(v),error);
 }
 const j=instrument('10',{faceValue:undefined,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',recognitionDates:['2025-07-15',one,two]}});
 const deep=new AccountingEngine([j]);deep.apply(ev('fund','DEPOSIT',start,{amount:'100'}));
 assert.throws(()=>deep.apply(trade('discount','BUY',start,'0.01')[0]),/Negative scheduled clean/);
 const normal=new AccountingEngine([{...j,effectiveInterest:undefined}]);assert.equal(normal.instruments.size,1);
});
test('pooled reacquisition after full disposal leaves its closed predecessor at zero',()=>{
 const e=new AccountingEngine([instrument('10')],{pooledAverageCostBooks:{P:['B']}});
 e.replay([ev('fund','DEPOSIT',start,{amount:'100'}),...trade('original','BUY',start,'78.4'),amort(one),coupon(one,'10'),...trade('close','SELL',one,'88'),
  ...trade('reopen','BUY',one,'88'),amort(two),coupon(two,'10'),redeem]);
 const c=view(e,two,'100').effectiveInterestCohorts!;
 assert.deepEqual(c.map(l=>[l.acquisitionId,l.quantity,l.cleanCarrying]),[['original','0','0'],['reopen','0','0']]);
 assert.equal(c[0].movements.at(-1)!.eventId,'close');assert.equal(c[1].movements.at(-1)!.eventId,'principal');
});
test('virtual cohort weights retain proportional subquantum economics',()=>{
 const scenarios=[
  {units:['1','1','1','1','1'],sold:'2',expected:['0.6','0.6','0.6','0.6','0.6']},
  {units:['1','9'],sold:'1',expected:['0.9','8.1']},
  {units:['3','1','6'],sold:'2',expected:['2.4','0.8','4.8']},
 ];
 const amount=(q:string)=>new D(q).div('1e18').toFixed();
 for(const c of scenarios){
  const i=instrument('10',{faceValue:'1000000000000000000'}),e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['B']}});
  const total=c.units.reduce((a,b)=>a.add(b),new D(0));
  e.apply(ev('fund','DEPOSIT',start,{amount:total.toFixed()}));
  for(const [k,q] of c.units.entries()){
   const id='buy'+k; e.apply(ev(id,'BUY',start,{instrumentId:'B',quantity:amount(q),price:'100',settlementDate:start,confirmedAccruedAmount:'0',confirmedInvoiceAmount:q}));
   e.apply(ev(id+'cash','SETTLE',start,{tradeId:id}));
  }
  e.apply(amort(one));e.apply(coupon(one,total.mul('0.1').toFixed()));
  e.apply(ev('exit','SELL',one,{instrumentId:'B',quantity:amount(c.sold),price:'100',settlementDate:one,confirmedAccruedAmount:'0',confirmedInvoiceAmount:c.sold}));
  e.apply(ev('cash','SETTLE',one,{tradeId:'exit'}));
  const cohorts=view(e,one,'100').effectiveInterestCohorts!;
  assert.deepEqual(cohorts.map(row=>row.quantity),c.expected.map(amount));
  assert.equal(cohorts.reduce((n,r)=>n.add(r.cleanCarrying),new D(0)).toFixed(),total.sub(c.sold).toFixed());
 }
});

test('mixed yields retain virtual half-cohorts and the pooled sale realizes zero at its average basis',()=>{
 const i=instrument('10',{faceValue:'10000000000000000000'});
 const e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['B']}});
 e.apply(ev('fund','DEPOSIT',start,{amount:'19.84'}));
 const quantum='0.000000000000000001';
 function enter(id:string,type:'BUY'|'SELL',date:string,price:string,invoice:string){
   e.apply(ev(id,type,date,{instrumentId:'B',price,quantity:quantum,settlementDate:date,confirmedAccruedAmount:'0',confirmedInvoiceAmount:invoice}));
   e.apply(ev(id+'-cash','SETTLE',date,{tradeId:id}));
 }
 enter('discount','BUY',start,'78.4','7.84');enter('zero','BUY',start,'120','12');
 e.apply(amort(one));e.apply(coupon(one,'2'));enter('half','SELL',one,'99','9.9');
 const report=view(e,one,'99');
 assert.deepEqual(report.effectiveInterestCohorts!.map(c=>[c.virtualCohortQuantity,c.cleanCarrying]),[['0.0000000000000000005','4.4'],['0.0000000000000000005','5.5']]);
 assert.equal(report.accounting[0].realizedPnl,'0');
 e.apply(amort(two));e.apply(coupon(two,'1'));e.apply(redeem);
 const final=view(e,two,'100');assert.equal(final.accounting[0].cash,'22.9');
 assert.equal(final.accounting[0].income,'3.06');assert.equal(final.accounting[0].realizedPnl,'0');
});

test('cohort quantity policy is required in direct instrument setup',()=>{
 for(const policy of [undefined,'BOUNDED_LARGEST_REMAINDER_18DP_V1']){
  const i=instrument('10');Object.assign(i.effectiveInterest!,{cohortQuantityPolicy:policy});
  assert.throws(()=>new AccountingEngine([i]),/Unsupported effective-interest terms/);
 }
});

test('an extreme partial sale preserves the small economic cohort in scientific notation',()=>{
 const i=instrument('10',{faceValue:'100000000000000000'}),e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['B']}});
 e.apply(ev('fund','DEPOSIT',start,{amount:'1000000000000000000.1'}));
 const placements=[['small','0.000000000000000001','0.1'],['large','10','1000000000000000000']];
 for(const [id,q,invoice] of placements){
  e.apply(ev(id,'BUY',start,{instrumentId:'B',quantity:q,price:'100',settlementDate:start,confirmedAccruedAmount:'0',confirmedInvoiceAmount:invoice}));
  e.apply(ev(id+'cash','SETTLE',start,{tradeId:id}));
 }
 e.apply(amort(one));e.apply(coupon(one,'100000000000000000.01'));
 e.apply(ev('exit','SELL',one,{instrumentId:'B',quantity:'10',price:'100',settlementDate:one,confirmedAccruedAmount:'0',confirmedInvoiceAmount:'1000000000000000000'}));
 e.apply(ev('exit-cash','SETTLE',one,{tradeId:'exit'}));
 const rows=view(e,one,'100').effectiveInterestCohorts!;
 assert.match(rows[0].virtualCohortQuantity,/e-38$/);
 assert.equal(rows.reduce((sum,row)=>sum.add(row.virtualCohortQuantity),new D(0)).toFixed(),'0.000000000000000001');
 e.apply(amort(two));e.apply(coupon(two,'0.01'));e.apply(redeem);
 assert.equal(view(e,two,'100').accounting[0].realizedPnl,'0');
});

test('pooled ordinary EIR keeps FIFO purchased accrual and fees apart from virtual yield weights',()=>{
 const mid='2025-06-10',i=instrument('10');
 i.effectiveInterest={...i.effectiveInterest!,recognitionDates:[mid,one,two]};
 const e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['B']}});
 const events=[ev('fund','DEPOSIT',start,{amount:'304'}),...trade('L1','BUY','2025-03-29','118','1','2','1'),
  amort(mid),...trade('L2','BUY',mid,'116','1','4','3'),...trade('sale','SELL',mid,'116','1','4')];
 e.replay(events);
 const v=view(e,mid,'116'),sold=v.disposalTaxLots[0],held=v.openTaxLots[0];
 assert.deepEqual([sold.lotId,sold.accruedCost,sold.earnedInterest,sold.acquisitionFees],['L1','2','2','1']);
 assert.deepEqual([held.lotId,held.remainingPurchasedAccrued,held.remainingAcquisitionFees],['L2','4','3']);
 assert.deepEqual([v.accounting[0].income,v.accounting[0].nav],['0','300']);
 assert.deepEqual(v.effectiveInterestCohorts!.map(c=>c.virtualCohortQuantity),['0.5','0.5']);
 e.apply(amort(one));e.apply(coupon(one,'10'));
 const paid=view(e,one,'110').incomeTaxLots.find(l=>l.eventId==='coupon'+one)!;
 assert.deepEqual([paid.lotId,paid.recoveredAccrued,paid.earnedIncome],['L2','4','6']);
});

test('original-yield reuse preserves individual acquisition records and all ordered solve inputs',()=>{
  const catalogue=new Map<string,Instrument>();
  const terms=instrument('10');
  function compare(id:string,bond=terms,date=start,qty='1',clean='78.4',accrued='0'){
    const args=[bond,ev(id,'BUY',date,{settlementDate:date}),new D(qty),new D(clean),new D(accrued),bondModule] as const;
    const cold=createEirCohort(...args);
    const result=createEirCohort(...args,catalogue);
    assert.deepEqual(result,cold);
    return result;
  }
  const a=compare('a'),b=compare('b',{...terms,id:'OTHER'},start,'1','77.4','1');
  assert.equal(a.effectiveAnnualYield,b.effectiveAnnualYield);
  assert.equal(a.pvResidual,b.pvResidual);
  assert.notStrictEqual(a.flows,b.flows);assert.notStrictEqual(a.flows[0],b.flows[0]);
  assert.notStrictEqual(a.movements,b.movements);
  a.flows[0].couponPerUnit='invalid-mutated-lot';
  assert.equal(b.flows[0].couponPerUnit,'10');compare('third');
  compare('different-quantity',terms,start,'1.25');
  compare('different-dirty',terms,start,'1','79.4');
  compare('different-settlement',terms,'2025-01-16');
  compare('different-coupon',instrument('9'));
  compare('different-principal',{...terms,faceValue:'105'});
  compare('different-flows',{...terms,maturityDate:one,effectiveInterest:{...terms.effectiveInterest!,recognitionDates:[one]}});
  const badModule={...bondModule,accruedInterest:()=>{throw Error('per-lot recognition must execute')}};
  assert.throws(()=>createEirCohort(terms,ev('bad','BUY',start,{settlementDate:start}),new D(1),new D('78.4'),new D(0),badModule,catalogue),/per-lot recognition/);
});

test('original-yield memo honors changed Decimal operations and the independent solve constructor',()=>{
  const i=instrument('10'),date=start,decimal=D.prototype;
  const args=[i,ev('a','BUY',date,{settlementDate:date}),new D(1),new D('78.4'),new D(0),bondModule] as const;
  const warm=new Map<string,Instrument>(),cold=new Map<string,Instrument>();
  const control=createEirCohort(...args,warm),exp=decimal.exp;
  let solver:typeof D|undefined;
  try{
    decimal.exp=function(){solver=this.constructor as typeof D;throw Error('observe solve dispatch')};
    for(const catalogue of [warm,cold])assert.throws(()=>createEirCohort(...args,catalogue),/observe solve dispatch/);
  }finally{decimal.exp=exp}
  assert.ok(solver);assert.notEqual(solver,D);
  const originalMin=solver.min;
  try{
    solver.min=()=>{throw Error('observe private clone static')};
    for(const catalogue of [warm,cold])assert.throws(()=>createEirCohort(...args,catalogue),/observe private clone static/);
  }finally{solver.min=originalMin}
  for(const catalogue of [warm,cold])assert.deepEqual(createEirCohort(...args,catalogue),control);
});

test('repeated EIR purchases preserve corrected and historical acquisition identities and complete bundle data',()=>{
  const i=instrument('10');
  const sources=[ev('fund','DEPOSIT',start,{amount:'300'}),...trade('first','BUY',start,'78.4'),...trade('second','BUY',start,'78.4')];
  const recordedAt='2025-02-01T12:00:00Z',correction={...sources[3],id:'second-new',supersedes:'second',recordedAt,price:'100',confirmedInvoiceAmount:'100'};
  function render(events:AccountingEvent[],knownAt?:string){
    const engine=new AccountingEngine([i]);engine.replay(events,{asOf:start,knownAt});
    return {...view(engine,start,'90'),journals:engine.states.get('P')!.journals};
  }
  const both=[...sources,correction];
  assert.deepEqual(render(both,'2025-01-31T23:59:59Z'),render(sources));
  const corrected=render(both,recordedAt),expected=render([...sources.slice(0,3),{...correction,supersedes:undefined},{...sources[4],tradeId:'second-new'}]);
  assert.deepEqual(corrected,expected);
  assert.deepEqual(corrected.effectiveInterestCohorts!.map(c=>[c.acquisitionId,c.originalClean]),[['first','78.4'],['second-new','100']]);
});

test('bounded original-yield entries remain exact across eviction and oversized legal cashflow terms',()=>{
  const catalogue=new Map<string,Instrument>();
  const terms=instrument('10');
  function equal(i:Instrument,q:number,clean:string){
    const args=[i,ev('row','BUY',start,{settlementDate:start}),new D(q),new D(clean),new D(0),bondModule] as const;
    assert.deepEqual(createEirCohort(...args,catalogue),createEirCohort(...args));
  }
  // Zero yield is exact for all sizes. Distinct dirty invoices and quantities force distinct entries.
  for(let q=1;q<=33;q++)equal(terms,q,String(120*q));
  equal(terms,1,'120');
  equal({...terms,faceValue:'100.'+'0'.repeat(4096)},1,'120');
});
