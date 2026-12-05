import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
const dates=['2025-01-09','2025-07-09','2026-01-09','2026-07-09','2027-01-09','2027-07-09','2028-01-09','2028-07-09','2029-01-09','2029-07-09'];
const prior=(date:string)=>new Date(Date.parse(date)-86400000).toISOString().slice(0,10);
const bond:Instrument={id:'ARG',assetClass:'bond',name:'Argentine 1% 2029 installment witness',currency:'USD',faceValue:'1000',couponRate:'0.01',couponFrequency:2,issueDate:'2024-01-09',maturityDate:'2029-07-09',dayCount:'30/360',
  nominalDebtTerms:{profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',sourceId:'SEC-2020-ARG-99.7',aggregation:'SINGLE_REGISTERED_ACCOUNT_V1',principalSchedulePolicy:'CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1',denomination:{minimumOriginalPrincipal:'1',originalPrincipalIncrement:'1'},installments:dates.map((date,n)=>({date,recordDate:prior(date),paymentDate:date,remainingPrincipalPerUnit:String(900-100*n)}))}};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:'2026-12-02T12:00:00Z',...(type==='DEPOSIT'?{}:{instrumentId:'ARG'}),...fields};
}
function trade(id:string,type:'BUY'|'SELL',date:string,quantity:string,price:string,clean:string,fee='0',ai='0',total=clean){
  return event(id,type,date,{quantity,price,fee,confirmedCleanAmount:clean,confirmedAccruedAmount:ai,confirmedInvoiceAmount:total,settlementDate:date});
}
function principal(n:number,q='10',amount='1000'){
 return event('PP'+n,'BOND_PRINCIPAL_PAYMENT',dates[n],{sourceRef:'agent-confirmation-'+n,registeredQuantity:q,openingPrincipalPerUnit:String(1000-100*n),closingPrincipalPerUnit:String(900-100*n),amount});
}
function initial(options={}){
 const engine=new AccountingEngine([bond],options);engine.apply(event('F','DEPOSIT','2024-07-09',{amount:'20000'}));
 engine.apply(trade('A','BUY','2024-07-09','6','95','5700','6','0','5706'));engine.apply(trade('B','BUY','2024-07-09','4','105','4200','4','0','4204'));return engine;
}
function bundle(e:AccountingEngine,date:string){return reportBundle(e.states.values(),e.instruments,e.modules,{ARG:'100'},date)}
test('source schedule repays original lots proportionately while later accrual and purchases use outstanding face',()=>{
 const e=initial();assert.equal(bundle(e,'2024-07-09').accounting[0].nav,'20090');
 e.apply(event('C0','COUPON',dates[0],{amount:'50'}));assert.throws(()=>bundle(e,dates[0]),/principal payment/);
 e.apply(principal(0));let b=bundle(e,dates[0]);assert.equal(b.accounting[0].nav,'20140');assert.equal(b.accounting[0].cash,'11140');assert.equal(b.accounting[0].costBasis,'8910');
 assert.deepEqual(b.disposalTaxLots.map(x=>[x.lotId,x.quantity,x.affectedUnits,x.cost,x.proceeds,x.realizedPnl,x.acquisitionFees]),[['A','0','6','570','600','30','0.6'],['B','0','4','420','400','-20','0.4']]);
 assert.equal(b.nominalDebt![0].outstandingPrincipal,'9000');assert.equal(b.holdings[0].quantity,'10');
 e.apply(event('C1','COUPON',dates[1],{amount:'45'}));e.apply(principal(1));b=bundle(e,dates[1]);assert.equal(b.accounting[0].nav,'20185');
 e.apply(trade('D','BUY',dates[1],'1','100','800'));assert.equal(bundle(e,dates[1]).nominalDebt![0].outstandingPrincipal,'8800');
 e.apply(trade('S','SELL',dates[1],'1','100','800'));assert.equal(bundle(e,dates[1]).disposalTaxLots.at(-1)!.cost,'760');
});
test('amortizing bond distinguishes rejection, post-payment entry without former ownership, and final unit disposal',()=>{
 const e=initial();assert.throws(()=>e.apply(principal(0)),/coupon/);e.apply(event('C0','COUPON',dates[0],{amount:'50'}));
 for(const change of [{registeredQuantity:'11'},{closingPrincipalPerUnit:'800'},{openingPrincipalPerUnit:'900'},{amount:'999'},{sourceRef:''},{quantity:'10'}]){
  assert.throws(()=>e.apply({...principal(0),...change}));assert.equal(e.states.get('P')!.cash,'10140');
 }
 e.apply(principal(0));assert.throws(()=>e.apply({...principal(0),id:'again'}));
 for(let n=1;n<10;n++){e.apply(event('C'+n,'COUPON',dates[n],{amount:String(50-5*n)}));e.apply(principal(n));}
 const b=bundle(e,dates[9]);assert.equal(b.nominalDebt![0].currentFace,'0');assert.equal(b.disposalTaxLots.at(-1)!.method,'MATURITY');assert.equal(b.holdings.length,0);assert.equal(b.accounting[0].nav,'20365');
 const later=new AccountingEngine([bond]);later.apply(event('fund','DEPOSIT',dates[1],{amount:'1000'}));later.apply(trade('late','BUY',dates[1],'1','100','800'));assert.equal(bundle(later,dates[1]).accounting[0].marketValue,'800');
});
test('nominal debt registration excludes invalid or unpriced schedules and conflicting carrying agreements',()=>{
 const t=bond.nominalDebtTerms!,reg=(change:Partial<Instrument>)=>new AccountingEngine([{...bond,...change}]);
 for(const term of [{...t,sourceId:' '},{...t,installments:[]},{...t,installments:[{date:dates[0],recordDate:prior(dates[0]),paymentDate:dates[0],remainingPrincipalPerUnit:'1000'}]},{...t,installments:[{date:dates[0],recordDate:prior(dates[0]),paymentDate:dates[0],remainingPrincipalPerUnit:'0'}]},
   {...t,installments:[{date:'2024-11-01',recordDate:'2024-10-31',paymentDate:'2024-11-01',remainingPrincipalPerUnit:'0'}]},{...t,installments:[{date:dates[9],recordDate:prior(dates[9]),paymentDate:dates[9],remainingPrincipalPerUnit:'500'}]},
   {...t,installments:[{date:dates[9],recordDate:prior(dates[9]),paymentDate:dates[9],remainingPrincipalPerUnit:'0',unpriced:true}]}])assert.throws(()=>reg({nominalDebtTerms:term}));
 assert.throws(()=>reg({accretionMethod:'EFFECTIVE_INTEREST'}));assert.throws(()=>reg({currency:'EUR'}));assert.throws(()=>reg({couponRate:'0'}));
 const e=initial();for(const proposal of [trade('X','BUY',dates[0],'1','100','1000'),{...trade('X','BUY','2024-07-10','1','95','950'),confirmedCleanAmount:'949'},
  {...trade('X','BUY','2024-07-10','1','95','950'),settlementDate:'2024-07-11'},event('redeem','BOND_REDEEM','2024-07-10')])assert.throws(()=>e.apply(proposal));
});
test('market sales use six adjusted-basis elections while the compulsory reduction preserves each entitled cohort',()=>{
 const refs=[['FIFO','A','855'],['LIFO','C','765'],['HIFO','B','945'],['LOFO','C','765'],['SPECIFIC','B','945'],['POOLED_AVERAGE','A','879.545454545454545455']] as const;
 for(const [method,lotId,basis] of refs){
  const pooled=method==='POOLED_AVERAGE',e=initial(pooled?{pooledAverageCostBooks:{P:['ARG']}}:{});
  e.apply(event('C0','COUPON',dates[0],{amount:'50'}));e.apply(principal(0));e.apply(trade('C','BUY',dates[0],'1','85','765'));
  e.apply({...trade('S','SELL',dates[0],'1','100','900'),...(!pooled?{disposalMethod:method}:{}),...(method==='SPECIFIC'?{lotSelections:[{lotId:'B',quantity:'1'}]}:{})});
  const r=bundle(e,dates[0]),last=r.disposalTaxLots.at(-1)!;assert.equal(last.method,method);assert.equal(last.lotId,lotId);assert.equal(last.cost,basis);
  assert.deepEqual(r.nominalDebt![0].movements[0].lots.map(l=>[l.lotId,l.retiredPrincipal]),[['A','600'],['B','400']]);
 }
});
test('purchased post-amortization interest is recovered once and the published amount belongs to prior-close copies',()=>{
 const events:AccountingEvent[]=[event('fund','DEPOSIT','2025-04-09',{amount:'3000'}),trade('Z','BUY','2025-04-09','1','100','900','0','2.25','902.25'),trade('A','BUY','2025-04-10','1','100','900','0','2.28','902.28'),
  event('C1','COUPON',dates[1],{amount:'9'}),principal(1,'2','200')];
 const e=new AccountingEngine([bond]);e.replay(events);const b=bundle(e,dates[1]);assert.equal(b.accounting[0].income,'4.47');assert.equal(b.accounting[0].nav,'3004.47');
 assert.deepEqual(b.nominalDebt![0].movements[0].lots.map(l=>l.lotId),['Z','A']);
 b.nominalDebt![0].movements[0].lots[0].cash='changed';assert.equal(bundle(e,dates[1]).nominalDebt![0].movements[0].lots[0].cash,'100');
});
test('FIFO acquired interest and fees survive pooled clean-cost sales and subsequent scheduled principal',()=>{
 const e=new AccountingEngine([bond],{pooledAverageCostBooks:{P:['ARG']}});
 e.apply(event('F','DEPOSIT','2024-07-09',{amount:'3000'}));
 e.apply(trade('A','BUY','2024-07-09','1','95','950','2','0','952'));
 e.apply(trade('B','BUY','2024-10-09','1','105','1050','7','2.5','1059.5'));
 e.apply(trade('S','SELL','2024-10-10','1','100','1000','1','2.53','1001.53'));
 let b=bundle(e,'2024-10-10');assert.deepEqual([b.disposalTaxLots[0].lotId,b.disposalTaxLots[0].cost,b.disposalTaxLots[0].accruedCost,b.disposalTaxLots[0].acquisitionFees],['A','1000','0','2']);
 assert.deepEqual([b.openTaxLots[0].lotId,b.openTaxLots[0].remainingPurchasedAccrued,b.openTaxLots[0].remainingAcquisitionFees],['B','2.5','7']);
 e.apply(event('C0','COUPON',dates[0],{amount:'5'}));e.apply(principal(0,'1','100'));b=bundle(e,dates[0]);
 assert.equal(b.accounting[0].income,'5.03');assert.equal(b.nominalDebt![0].lots[0].remainingAcquisitionFees,'6.3');assert.equal(b.nominalDebt![0].lots[0].purchaseFace,'1000');
});
test('ordinary securities can share the registered amortizing portfolio without acquiring principal movements',()=>{
 const plain={...bond,id:'N',nominalDebtTerms:undefined};const e=new AccountingEngine([bond,plain]);
 e.apply(event('F','DEPOSIT','2024-07-09',{amount:'2500'}));e.apply(event('N1','BUY','2024-07-09',{instrumentId:'N',quantity:'1',price:'100',settlementDate:'2024-07-09'}));e.apply(event('NS','SETTLE','2024-07-09',{instrumentId:undefined,tradeId:'N1'}));const empty=reportBundle(e.states.values(),e.instruments,e.modules,{N:'100'},'2024-07-09');assert.equal(empty.nominalDebt,undefined);
 e.apply(trade('A','BUY','2024-07-09','1','95','950'));const mixed=reportBundle(e.states.values(),e.instruments,e.modules,{N:'100',ARG:'100'},'2024-07-09');assert.equal(mixed.nominalDebt!.length,1);assert.equal(mixed.accounting[0].nav,'2550');
});
test('issuer source denomination, aggregate holder size and final integer installment residual are explicit',()=>{
 const t=bond.nominalDebtTerms!;
 const i:Instrument={...bond,faceValue:'1001',nominalDebtTerms:{...t,installments:dates.map((date,n)=>({date,recordDate:prior(date),paymentDate:date,remainingPrincipalPerUnit:String(n===9?0:901-100*n)})),denomination:{minimumOriginalPrincipal:'1001',originalPrincipalIncrement:'1001'}}};
 for(const d of [{minimumOriginalPrincipal:'1000',originalPrincipalIncrement:'3'},{minimumOriginalPrincipal:'1',originalPrincipalIncrement:'1',extra:'invalid'}])
   assert.throws(()=>new AccountingEngine([{...i,nominalDebtTerms:{...i.nominalDebtTerms!,denomination:d}}]));
 const e=new AccountingEngine([i]);e.apply(event('F','DEPOSIT','2028-07-09',{amount:'500'}));
 assert.throws(()=>e.apply(trade('bad','BUY','2028-07-09','0.5','100','100.5')),/denomination/);
 e.apply(trade('B','BUY','2028-07-09','2','100','402'));assert.throws(()=>e.apply(trade('small','SELL','2028-07-09','1.5','100','301.50')),/denomination/);
 e.apply(event('C8','COUPON',dates[8],{amount:'2.01'}));e.apply({...principal(8,'2','200'),openingPrincipalPerUnit:'201',closingPrincipalPerUnit:'101'});
 e.apply(event('C9','COUPON',dates[9],{amount:'1.01'}));e.apply({...principal(9,'2','202'),openingPrincipalPerUnit:'101'});
 const b=reportBundle(e.states.values(),e.instruments,e.modules,{},dates[9]);assert.equal(b.accounting[0].cash,'503.02');assert.deepEqual(b.nominalDebt![0].movements.map(m=>m.principalCash),['200','202']);
});
test('record-close applies before coupon and installment, then a new payment-day purchaser receives post-paydown units',()=>{
 const t=bond.nominalDebtTerms!,row=t.installments[0];
 for(const mismatch of [{recordDate:'2025-01-07'},{paymentDate:'2025-01-10'}])assert.throws(()=>new AccountingEngine([{...bond,nominalDebtTerms:{...t,installments:[{...row,...mismatch},...t.installments.slice(1)]}}]),/prior-calendar-close/);
 const e=new AccountingEngine([bond]);e.apply(event('F','DEPOSIT','2025-01-08',{amount:'3000'}));
 e.apply(trade('A','BUY','2025-01-08','1','100','1000','0','4.97','1004.97'));
 const b=trade('B','BUY',dates[0],'1','100','900');assert.throws(()=>e.apply(b));e.apply(event('C','COUPON',dates[0],{amount:'5'}));
 assert.throws(()=>e.apply(b));e.apply(principal(0,'1','100'));e.apply(b);
 const r=bundle(e,dates[0]);assert.equal(r.nominalDebt![0].outstandingPrincipal,'1800');assert.deepEqual(r.nominalDebt![0].movements[0].lots.map(l=>l.lotId),['A']);
 assert.equal(r.incomeTaxLots[0].lotId,'A');assert.equal(r.incomeTaxLots[0].earnedIncome,'0.03');assert.equal(r.accounting[0].nav,'3000.03');
});
