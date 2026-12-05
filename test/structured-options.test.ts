import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
const prev=(dt:string)=>new Date(Date.parse(dt)-86400000).toISOString().slice(0,10);
function contract(kind:'call'|'put'):Instrument{
 const put=kind==='put',maturity=put?'2030-06-01':'2029-08-01',periods=['2026-08-01','2027-02-01','2027-08-01','2028-02-01','2028-08-01','2029-02-01','2029-08-01'];
 return {id:'B',name:put?'Bilibili synthetic holder':'SM Energy synthetic holder',assetClass:'bond',currency:'USD',faceValue:'1000',issueDate:put?'2027-06-01':'2026-02-01',maturityDate:maturity,couponFrequency:2,dayCount:'30/360',couponRate:put?'0.00625':'0.0675',
  nominalDebtTerms:{profile:put?'USD_CONFIRMED_HOLDER_PUT_NOMINAL_COST_V1':'USD_CONFIRMED_PRORATA_CALL_NOMINAL_COST_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',sourceId:put?'SEC-BILI':'SEC-SM',aggregation:'SINGLE_REGISTERED_ACCOUNT_V1',principalSchedulePolicy:'CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1',denomination:{minimumOriginalPrincipal:put?'200000':'2000',originalPrincipalIncrement:'1000'},
    installments:[{date:maturity,recordDate:prev(maturity),paymentDate:maturity,remainingPrincipalPerUnit:'0'}],
    ...(put?{putTerms:{noticeFrom:'2028-05-01',acceptanceCutoffAt:'2028-05-22T14:00:00Z',withdrawalCutoffAt:'2028-05-24T14:00:00Z',recordDate:'2028-05-15',exerciseDate:'2028-06-01',pricePer100:'100'}}:
     {callTerms:{minimumNoticeDays:10,maximumNoticeDays:60,windows:[{startDate:'2026-08-01',endDate:'2027-07-31',pricePer100:'103.375'},{startDate:'2027-08-01',endDate:'2028-07-31',pricePer100:'101.688'},{startDate:'2028-08-01',endDate:'2029-07-31',pricePer100:'100'}],recordPeriods:periods.map(couponDate=>({couponDate,recordDate:couponDate.slice(0,4)+(couponDate.slice(5,7)==='08'?'-07-15':'-01-15')}))}})}};
}
function event(id:string,type:AccountingEvent['type'],date:string,x:Partial<AccountingEvent>={}):AccountingEvent{
 return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:'2029-01-02T08:00:00Z',...(type==='DEPOSIT'?{}:{instrumentId:'B'}),...x};
}
function trade(id:string,date:string,quantity:string,price:string,fee:string,clean:string,accrued:string,invoice:string,type:'BUY'|'SELL'='BUY'){return event(id,type,date,{quantity,price,fee,settlementDate:date,confirmedCleanAmount:clean,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:invoice})}
const callNotice=event('NOTICE','BOND_CALL_NOTICE','2026-08-18',{noticeId:'SM-call',sourceRef:'trustee-pro-rata',exerciseDate:'2026-09-01',paymentDate:'2026-09-03',registeredQuantity:'10',quantity:'5',price:'103.375'});
const callExercise=event('EXE','BOND_OPTION_EXERCISE','2026-09-01',{noticeId:'SM-call',claimId:'call-cash',sourceRef:'call-conf',quantity:'5',confirmedCleanAmount:'5168.75',confirmedAccruedAmount:'28.12',paymentDate:'2026-09-03'});
const putNotice=event('NOTICE','BOND_PUT_NOTICE','2028-05-10',{noticeId:'BILI-put',sourceRef:'holder-election',acceptedAt:'2028-05-10T11:00:00Z',quantity:'200',electedLots:[{lotId:'A',quantity:'200'}]});
const register=event('REG','BOND_PUT_REGISTER','2028-05-15',{sourceRef:'registrar',registerId:'MAY15',registeredQuantity:'401'});
const due=event('DUE','BOND_REGISTERED_COUPON_DUE','2028-06-01',{sourceRef:'issuer-coupon',registerId:'MAY15',claimId:'put-coupon',amount:'1253.12',paymentDate:'2028-06-03'});
const putExercise=event('EXE','BOND_OPTION_EXERCISE','2028-06-01',{noticeId:'BILI-put',claimId:'put-cash',sourceRef:'put-conf',quantity:'200',confirmedCleanAmount:'200000',confirmedAccruedAmount:'0',paymentDate:'2028-06-02'});
function pay(claimId:string,amount:string,date:string){return event(claimId+'-pay','BOND_OPTION_CASH_PAYMENT',date,{claimId,amount,sourceRef:'custodian-payment'})}
function initial(kind:'call'|'put'){
 const e=new AccountingEngine([contract(kind)]);
 if(kind==='call'){e.apply(event('F','DEPOSIT','2026-08-17',{amount:'20000'}));e.apply(trade('A','2026-08-17','6','96','6','5760','18','5784'));e.apply(trade('B','2026-08-17','4','104','4','4160','12','4176'))}
 else{e.apply(event('F','DEPOSIT','2027-12-01',{amount:'500000'}));e.apply(trade('A','2027-12-01','200','98','20','196000','0','196020'));e.apply(trade('B','2027-12-01','201','103','21','207030','0','207051'))}return e;
}
function bundle(e:AccountingEngine,date:string){return reportBundle(e.states.values(),e.instruments,e.modules,{B:'100'},date)}
test('SM 2029 pro rata call retains surviving units, acquired accrued, separate pending cash and identified interest component',()=>{
 const e=initial('call');assert.equal(bundle(e,'2026-08-17').accounting[0].nav,'20070');e.apply(callNotice);assert.throws(()=>bundle(e,'2026-09-01'),/exercise/);e.apply(callExercise);
 const b=bundle(e,'2026-09-01'),r=b.accounting[0];assert.deepEqual([r.cash,r.receivable,r.marketValue,r.costBasis,r.accruedIncome,r.realizedPnl,r.income,r.fees,r.nav],['10040','5196.87','5000','4960','28.125','208.75','13.12','10','20264.995']);
 assert.deepEqual(b.disposalTaxLots.map(x=>[x.lotId,x.quantity,x.cost,x.proceeds,x.accruedCost,x.earnedInterest]),[['A','3','2880','3101.25','9','7.872'],['B','2','2080','2067.5','6','5.248']]);
 assert.deepEqual(b.incomeTaxLots.map(x=>x.interestRecognitionId),b.disposalTaxLots.map(x=>x.interestRecognitionId));assert.equal(b.bondOptions![0].claims[0].status,'OPEN');
 e.apply(pay('call-cash','5196.87','2026-09-03'));const paid=bundle(e,'2026-09-03');assert.equal(paid.accounting[0].cash,'15236.87');assert.equal(paid.accounting[0].receivable,'0');
});
test('Bilibili holder put honors record-date gross coupon, denomination, explicit A election and separate settlements',()=>{
 const e=initial('put');assert.equal(bundle(e,'2027-12-01').accounting[0].nav,'497929');e.apply(putNotice);e.apply(register);assert.throws(()=>e.apply(putExercise),/registered coupon/);e.apply(due);e.apply(putExercise);
 const b=bundle(e,'2028-06-01'),r=b.accounting[0];assert.deepEqual([r.cash,r.receivable,r.marketValue,r.costBasis,r.realizedPnl,r.unrealizedPnl,r.income,r.fees,r.nav],['96929','201253.12','201000','207030','4000','-6030','1253.12','41','499182.12']);
 assert.deepEqual(b.bondOptions![0].claims.map(x=>[x.type,x.amount]),[['REGISTERED_COUPON','1253.12'],['PUT_CONSIDERATION','200000']]);
 e.apply(pay('put-cash','200000','2028-06-02'));e.apply(pay('put-coupon','1253.12','2028-06-03'));assert.equal(bundle(e,'2028-06-03').accounting[0].cash,'298182.12');
});
test('contract rejects incomplete legal call and put agreements, conflicting strategies and record gaps',()=>{
 const sm=contract('call'),t=sm.nominalDebtTerms!,c=t.callTerms!,b=contract('put'),put=b.nominalDebtTerms!.putTerms!;
 for(const change of [{...c,windows:[]},{...c,minimumNoticeDays:-1},{...c,recordPeriods:[]},{...c,recordPeriods:c.recordPeriods.map((r,n)=>n===1?{...r,recordDate:r.couponDate}:r)},
   {...c,windows:[{...c.windows[0],endDate:c.windows[0].startDate},c.windows[0]]},{...c,unused:true}])assert.throws(()=>new AccountingEngine([{...sm,nominalDebtTerms:{...t,callTerms:change}}]));
 const amort={...sm,nominalDebtTerms:{...t,profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1' as const}};assert.throws(()=>new AccountingEngine([amort]));
 assert.throws(()=>new AccountingEngine([{...sm,nominalDebtTerms:{...t,callTerms:undefined}}]));assert.throws(()=>new AccountingEngine([{...sm,nominalDebtTerms:{...t,installments:[{date:'2028-08-01',recordDate:'2028-07-31',paymentDate:'2028-08-01',remainingPrincipalPerUnit:'500'},...t.installments]}}]));
 for(const p of [{...put,recordDate:put.exerciseDate},{...put,withdrawalCutoffAt:'2028-05-20T00:00:00Z'}])assert.throws(()=>new AccountingEngine([{...b,nominalDebtTerms:{...b.nominalDebtTerms!,putTerms:p}}]));
 const fresh=new AccountingEngine([sm]);assert.throws(()=>fresh.apply(callNotice),/holder bond position/);
 const scheduled=new AccountingEngine([{...sm,nominalDebtTerms:{...t,profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1',callTerms:undefined}}]);assert.throws(()=>scheduled.apply(callNotice),/call or put agreement/);
 const e=initial('call');assert.throws(()=>e.apply(trade('gap','2027-01-20','2','100','0','2000','0','2000')),/record gap/);
});
test('call reservations survive eligible sales and reject overlapping confirmations and invalid cash',()=>{
 const e=initial('call');
 for(const change of [{sourceRef:''},{quantity:'1'},{registeredQuantity:'9'},{price:'101'},{exerciseDate:'2026-08-20'},{paymentDate:'2026-08-30'}])
  assert.throws(()=>e.apply({...callNotice,...change}));
 assert.throws(()=>e.apply({...putNotice,quantity:'2',effectiveDate:callNotice.effectiveDate}),/does not permit holder put/);
 e.apply(callNotice);assert.throws(()=>e.apply({...callNotice,id:'again'}),/Duplicate/);
 assert.throws(()=>e.apply({...callNotice,id:'over',noticeId:'other',quantity:'6'}),/Overlapping/);
 assert.throws(()=>e.apply({...trade('bad','2026-08-20','3','100','0','3000','10.69','3010.69','SELL'),disposalMethod:'SPECIFIC',lotSelections:[{lotId:'B',quantity:'3'}]}),/available/);
 e.apply(trade('good','2026-08-20','2','100','0','2000','7.12','2007.12','SELL'));
 assert.throws(()=>e.apply({...callExercise,claimId:'',confirmedCleanAmount:'5000'}));
 e.apply(callExercise);assert.throws(()=>e.apply({...callExercise,id:'twice'}));
 assert.throws(()=>e.apply({...pay('missing','100','2026-09-03')}));assert.throws(()=>e.apply(pay('call-cash','5000','2026-09-03')));assert.throws(()=>e.apply(pay('call-cash','5196.87','2026-09-02')));
 e.apply(pay('call-cash','5196.87','2026-09-03'));assert.equal(bundle(e,'2026-09-03').holdings[0].quantity,'3');
});
test('holder can withdraw an instruction in the approved window while registered coupons cannot be reassigned',()=>{
 const e=initial('put');assert.throws(()=>e.apply({...callNotice,quantity:'200',effectiveDate:putNotice.effectiveDate}),/does not permit this call/);
 assert.throws(()=>e.apply({...putNotice,acceptedAt:'2028-05-25T11:00:00Z'}));e.apply(putNotice);
 const withdrawal=event('W','BOND_PUT_WITHDRAW','2028-05-10',{noticeId:'BILI-put',sourceRef:'holder-withdraw',acceptedAt:'2028-05-10T13:00:00Z',quantity:'200',electedLots:[{lotId:'A',quantity:'200'}]});
 for(const change of [{noticeId:'notices'},{acceptedAt:'2028-05-10T10:00:00Z'},{electedLots:[{lotId:'B',quantity:'200'}]}])assert.throws(()=>e.apply({...withdrawal,...change}));
 e.apply(withdrawal);assert.equal(bundle(e,'2028-05-10').bondOptions![0].notices[0].status,'WITHDRAWN');assert.throws(()=>e.apply({...withdrawal,id:'twice'}));e.apply({...putNotice,id:'N2',noticeId:'reissued'});
 e.apply(register);assert.throws(()=>e.apply({...register,id:'reg2'}));assert.throws(()=>e.apply(trade('new','2028-05-20','200','100','0','200000','0','200000')),/registered coupon gap/);
 assert.throws(()=>e.apply(event('wrong','COUPON','2028-06-01',{amount:'1253.12'})),/registered coupon due/);
 assert.throws(()=>e.apply({...due,registerId:'wrong'}));assert.throws(()=>e.apply({...due,paymentDate:'2028-05-31'}));e.apply(due);
 assert.throws(()=>e.apply({...putExercise,noticeId:'reissued',claimId:'put-coupon'}),/Duplicate option cash claim/);
 e.apply({...putExercise,noticeId:'reissued'});assert.equal(bundle(e,'2028-06-01').accounting[0].receivable,'201253.12');
});
test('partial withdrawal and separate pro-rata call notices preserve every remaining reserved lot',()=>{
 const put=initial('put');put.apply({...putNotice,quantity:'401',electedLots:[{lotId:'A',quantity:'200'},{lotId:'B',quantity:'201'}]});
 put.apply(event('W','BOND_PUT_WITHDRAW','2028-05-11',{noticeId:'BILI-put',sourceRef:'withdraw-B',acceptedAt:'2028-05-11T12:00:00Z',quantity:'201',electedLots:[{lotId:'B',quantity:'201'}]}));
 const active=bundle(put,'2028-05-11').bondOptions![0].notices[0];assert.equal(active.status,'OPEN');assert.deepEqual(active.selections,[{lotId:'A',quantity:'200'}]);
 const call=initial('call');call.apply(callNotice);call.apply({...callNotice,id:'N2',noticeId:'second',quantity:'2'});const notices=bundle(call,'2026-08-18').bondOptions![0].notices;assert.deepEqual(notices[1].selections,[{lotId:'A',quantity:'1.2'},{lotId:'B',quantity:'0.8'}]);
});
test('settled record-date purchase precedes register while same-date transfer after record is rejected',()=>{
 const e=new AccountingEngine([contract('put')]);e.apply(event('F','DEPOSIT','2028-05-15',{amount:'400000'}));
 e.apply(trade('A','2028-05-15','200','100','0','200000','569.44','200569.44'));e.apply({...register,registeredQuantity:'200'});
 assert.throws(()=>e.apply(trade('late','2028-05-15','200','100','0','200000','569.44','200569.44')),/gap/);
 assert.throws(()=>e.apply({...due,registerId:'MAY15',amount:'123'}));e.apply({...due,amount:'625'});assert.equal(bundle(e,'2028-06-01').accounting[0].income,'55.56');
});
test('holder may sell remaining settled debt after due phase and collect both registered claims after complete physical closure',()=>{
 const e=initial('put');e.apply(putNotice);e.apply(register);e.apply(due);e.apply(putExercise);
 e.apply(trade('S','2028-06-01','201','100','0','201000','0','201000','SELL'));const r=bundle(e,'2028-06-01');assert.equal(r.holdings.length,0);assert.equal(r.accounting[0].nav,'499182.12');assert.equal(r.bondOptions![0].claims.filter(c=>c.status==='OPEN').length,2);
 e.apply(pay('put-cash','200000','2028-06-02'));e.apply(pay('put-coupon','1253.12','2028-06-03'));assert.equal(bundle(e,'2028-06-03').accounting[0].cash,'499182.12');
});

test('an acquisition revision follows the original physical put election only at the revised knowledge time',()=>{
 const deposits=[event('F','DEPOSIT','2027-12-01',{amount:'500000'}),trade('A','2027-12-01','200','98','20','196000','0','196020'),trade('B','2027-12-01','201','103','21','207030','0','207051')];
 const correction={...deposits[1],id:'A-price-revision',supersedes:'A',recordedAt:'2030-01-09T10:00:00Z',price:'99',confirmedCleanAmount:'198000',confirmedInvoiceAmount:'198020'};
 const input=[...deposits,putNotice,register,due,putExercise,correction];
 for(const [knownAt,lot,realized] of [['2029-01-03T00:00:00Z','A','4000'],['2030-01-10T00:00:00Z','A-price-revision','2000']]){
   const e=new AccountingEngine([contract('put')]);e.replay(input,{knownAt});const r=bundle(e,'2028-06-01');
   assert.equal(r.bondOptions![0].notices[0].selections[0].lotId,lot);assert.equal(r.disposalTaxLots[0].lotId,lot);assert.equal(r.accounting[0].realizedPnl,realized);
 }
});
test('partial withdrawal checks the aggregate untendered denomination across separate open put notices',()=>{
 const e=initial('put');e.apply(putNotice);e.apply({...putNotice,id:'N-B',noticeId:'other',quantity:'201',electedLots:[{lotId:'B',quantity:'201'}]});
 assert.throws(()=>e.apply(event('tiny-remainder','BOND_PUT_WITHDRAW','2028-05-11',{noticeId:'other',sourceRef:'withdraw',acceptedAt:'2028-05-11T13:00:00Z',quantity:'1',electedLots:[{lotId:'B',quantity:'1'}]})),/denomination/);
 const notices=bundle(e,'2028-05-11').bondOptions![0].notices;assert.deepEqual(notices.map(n=>n.quantity),['200','201']);
});

test('local register and notice identities can repeat across portfolios and instruments in the same corrected book',()=>{
 const main=contract('put'),alternate={...main,id:'B2'};const inputs=[event('F','DEPOSIT','2027-12-01',{amount:'500000'}),trade('A','2027-12-01','200','98','20','196000','0','196020'),trade('B','2027-12-01','201','103','21','207030','0','207051'),putNotice,register,due,putExercise];
 const books=[['P','B',''],['P','B2','other-bond-'],['P2','B','other-account-']];
 const all=books.flatMap(([portfolioId,instrumentId,prefix])=>inputs.map(x=>({...x,id:prefix+x.id,portfolioId,...(x.instrumentId?{instrumentId}:{}),...(x.electedLots?{electedLots:x.electedLots.map(a=>({...a,lotId:prefix+a.lotId}))}:{})})));
 const fix={...inputs[1],id:'A-corrected',supersedes:'A',price:'99',confirmedCleanAmount:'198000',confirmedInvoiceAmount:'198020',recordedAt:'2030-01-09T10:00:00Z'};
 const e=new AccountingEngine([main,alternate]);e.replay([...all,fix]);const b=reportBundle(e.states.values(),e.instruments,e.modules,{B:'100',B2:'100'},'2028-06-01');
 for(const [portfolioId,instrumentId,prefix] of books){
   const row=b.bondOptions!.find(x=>x.portfolioId===portfolioId&&x.instrumentId===instrumentId)!;
   assert.equal(row.notices[0].selections[0].lotId,prefix?prefix+'A':'A-corrected');assert.equal(row.claims.length,2);assert.equal(row.register!.registerId,'MAY15');
   assert.equal(b.disposalTaxLots.find(x=>x.portfolioId===portfolioId&&x.instrumentId===instrumentId)!.realizedPnl,prefix?'4000':'2000');
 }
});
