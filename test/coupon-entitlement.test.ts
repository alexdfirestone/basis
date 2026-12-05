import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { D } from '../src/core/money.js';

const start='2027-01-15', exDate='2027-07-06', detach='2027-07-07', end='2027-07-15';
const gilt:Instrument={id:'G',name:'Fixed coupon',currency:'GBP',assetClass:'bond',issueDate:start,maturityDate:'2028-01-15',couponRate:'0.0362',faceValue:'100',couponFrequency:2,dayCount:'ACT/ACT ICMA',
 couponEntitlement:{cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'UK_GILT_SETTLED_NOMINAL',periodStart:start,periodEnd:end,exDate,detachDate:detach,paymentDate:end,couponPerUnit:'1.81'}};
function ev(id:string,type:AccountingEvent['type'],effectiveDate:string,fields:Partial<AccountingEvent>={}):AccountingEvent{
 return {id,type,effectiveDate,portfolioId:'P',recordedAt:'2027-09-01T00:00:00Z',...fields};
}
const fund=ev('capital','DEPOSIT',start,{currency:'GBP',amount:'1000',fxRate:'1.25'});
function trade(id:string,type:'BUY'|'SELL',date:string,accrued:string,invoice:string,fxRate='1.25',quantity='1',price='100'){
 return [ev(id,type,date,{instrumentId:'G',quantity,price,fxRate,settlementDate:date,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:invoice}),
   ev(id+'-cash','SETTLE',date,{tradeId:id,fxRate})];
}
const register=(quantity='1')=>ev('register','BOND_REGISTER',exDate,{instrumentId:'G',registeredQuantity:quantity});
const det=ev('detach','BOND_DETACH',detach,{instrumentId:'G',fxRate:'1.4'}),roll=ev('roll','BOND_COUPON_ROLL',end,{instrumentId:'G',fxRate:'1.5'});
const pay=(amount='1.81')=>ev('cash-coupon','BOND_ISSUER_PAYMENT',end,{instrumentId:'G',fxRate:'1.5',amount});
const cum=[fund,...trade('l1','BUY',start,'0','100')];
function report(e:AccountingEngine,date:string,fx='1.5'){
 return reportBundle(e.states.values(),e.instruments,e.modules,{G:'100','FX:GBP':fx},date);
}
function journal(e:AccountingEngine){
 const byEvent=new Map<string,InstanceType<typeof D>>();
 for(const r of e.states.get('P')!.journals)byEvent.set(r.eventId,(byEvent.get(r.eventId)??new D(0)).add(r.debit).sub(r.credit));
 for(const [id,sum]of byEvent)assert.equal(sum.toFixed(),'0',id);
}
test('nominal issuer claim and signed carry remain independently marked and settled',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register(),det]);
 const b=report(e,detach,'1.4');
 assert.equal(b.openTaxLots[0].localCurrentSignedAccrualCarry,'-1.81');
 assert.equal(b.openTaxLots[0].currentSignedAccrualCarry,'-2.534');
 assert.equal(b.holdings[0].localAccruedInterest,'-0.08');
 assert.equal(b.couponClaims![0].localFace,'1.81');assert.equal(b.accounting[0].income,'0');assert.equal(b.lotReconciliation[0].reconciled,true);
 e.apply(roll);e.apply(pay());const c=report(e,end);
 assert.equal(c.accounting[0].nav,'1502.715');assert.equal(c.accounting[0].income,'2.715');
 assert.equal(c.incomeTaxLots[0].accruedFxRealized,'-0.181');assert.equal(c.couponClaims![0].claimFxRealized,'0.181');
 assert.equal(c.couponClaims![0].status,'PAID'); assert.equal(c.openTaxLots[0].currentSignedAccrualCarry,'0');journal(e);
 const h=ledgerHistory([gilt],[...cum,register(),det,roll,pay()],{flowTiming:'end-of-day',checkpoints:[{date:start,prices:{G:'100','FX:GBP':'1.25'}},{date:detach,prices:{G:'100','FX:GBP':'1.4'}},{date:end,prices:{G:'100','FX:GBP':'1.5'}}]});
 for(const period of h.periods)assert.equal(period.pnlComponents.rounding,'0');
});
test('ex sale leaves the claim open without retaining security basis',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register(),det,...trade('sale','SELL',detach,'-0.08','99.92','1.4')]);
 const b=report(e,detach,'1.4');assert.equal(b.disposalTaxLots[0].localEarnedInterest,'1.73');assert.equal(b.disposalTaxLots[0].localRemovedSignedAccrualCarry,'-1.81');
 assert.equal(b.openTaxLots.length,0);assert.equal(b.couponClaims![0].localFace,'1.81');
 e.apply({...pay(),effectiveDate:'2027-07-16'});assert.equal(report(e,'2027-07-16').couponClaims![0].status,'PAID');journal(e);
});
test('ex buyer rolls a rebate into income without a claim',()=>{
 const e=new AccountingEngine([gilt]);e.replay([fund,...trade('ex','BUY',detach,'-0.08','99.92'),roll]);
 const c=report(e,end);assert.equal(c.incomeTaxLots[0].localEarnedIncome,'0.08');assert.equal(c.incomeTaxLots[0].accruedFxRealized,'-0.02');
 assert.equal(c.openTaxLots[0].localOriginalPurchasedAccrued,'-0.08');assert.equal(c.openTaxLots[0].remainingPurchasedAccrued,'0');journal(e);
});
test('checkpoint requires registration, detachment and roll for an entitled open holding',()=>{
 const e=new AccountingEngine([gilt]);e.replay(cum);assert.throws(()=>report(e,exDate),/registration/);
 e.apply(register());assert.throws(()=>report(e,detach),/detachment/);
 e.apply(det);assert.throws(()=>report(e,end),/roll/);
 const fresh=new AccountingEngine([gilt]);fresh.replay(cum);
 assert.throws(()=>fresh.apply({...cum[1],id:'late',settlementDate:detach,effectiveDate:exDate}),/crosses/);
});
test('round issuer face once per holding and recognize the difference against contractual coupon',()=>{
 const tiny={...gilt,couponRate:'0.0002',couponEntitlement:{...gilt.couponEntitlement!,couponPerUnit:'0.01'}};
 for(const split of [false,true]){
  const e=new AccountingEngine([tiny]);
  const buys=split?[...trade('one','BUY',start,'0','75','1.25','0.75'),...trade('two','BUY',start,'0','75','1.25','0.75')]:trade('one','BUY',start,'0','150','1.25','1.5');
  e.replay([fund,...buys,register('1.5'),det]);const b=report(e,detach,'1.4');
  assert.equal(b.accounting[0].couponClaimFaceValue,'0.028');assert.equal(b.accounting[0].income,'0.007');
  assert.equal(b.holdings[0].localCurrentSignedAccrualCarry,'-0.015');
  assert.equal(b.incomeTaxLots.reduce((s,r)=>s.add(r.localEarnedIncome!),new D(0)).toFixed(),'0.005');
  e.apply(roll);e.apply(pay('0.02'));const c=report(e,end);assert.equal(c.accounting[0].nav,'1500.03');
  assert.equal(c.accounting[0].income,'0.0295');journal(e);
 }
});
test('pooled clean cost preserves each acquisition invoice and its own transformed signed carry',()=>{
 const e=new AccountingEngine([gilt],{pooledAverageCostBooks:{P:['G']}});
 e.replay([fund,...trade('lot1','BUY','2027-03-04','0.48','100.48'),...trade('lot2','BUY','2027-06-14','1.5','101.5'),register('2'),det]);
 const prior=report(e,detach,'1.4');
 assert.deepEqual(prior.openTaxLots.map(l=>[l.localOriginalPurchasedAccrued,l.localRemainingPurchasedAccrued,l.localCurrentSignedAccrualCarry]),[['0.48','0.48','-1.33'],['1.5','1.5','-0.31']]);
 e.replay([fund,...trade('lot1','BUY','2027-03-04','0.48','100.48'),...trade('lot2','BUY','2027-06-14','1.5','101.5'),register('2'),det,...trade('sale','SELL',detach,'-0.08','99.92','1.4'),roll,pay('3.62')]);
 const c=report(e,end);assert.equal(c.disposalTaxLots[0].localRemovedSignedAccrualCarry,'-1.33');
 assert.equal(c.disposalTaxLots[0].localEarnedInterest,'1.25');assert.equal(c.incomeTaxLots[0].localEarnedIncome,'0.31');
 assert.equal(c.incomeTaxLots[0].localGrossEntitlementAllocated,'1.81');assert.equal(c.openTaxLots[0].localOriginalPurchasedAccrued,'1.5');journal(e);
});
test('UK gilt profile rejects the final coupon which detaches principal',()=>{
 assert.throws(()=>new AccountingEngine([{...gilt,maturityDate:end}]),/principal entitlement/);
});
test('an interim coupon after a prior period retains the same lot and income economics',()=>{
 const seasoned:Instrument={...gilt,issueDate:'2026-07-15'};
 const e=new AccountingEngine([seasoned]);e.replay([...cum,register(),det,roll,pay()]);
 const b=report(e,end);
 assert.equal(b.accounting[0].nav,'1502.715');
 assert.equal(b.accounting[0].income,'2.715');
 assert.equal(b.openTaxLots[0].originalPurchasedAccrued,'0');
 assert.equal(b.openTaxLots[0].currentSignedAccrualCarry,'0');
 assert.equal(b.couponClaims![0].localFace,'1.81');
 assert.equal(b.couponClaims![0].status,'PAID');journal(e);
 const overlapping:Instrument={...seasoned,schedule:{businessDayConvention:'FOLLOWING',calendar:{
  id:'SYNTHETIC-PRIOR-DEFERRED',validFrom:'2026-01-01',validThrough:'2028-12-31',weekendDays:[0,6],holidays:[start]}}};
 assert.throws(()=>new AccountingEngine([overlapping]),/complete matching period/);
});
test('rolled security earns the next period while the previous claim remains outstanding',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register(),det,roll]);
 const next=report(e,'2027-07-16');
 assert.equal(next.couponClaims![0].status,'OPEN');
 assert.equal(next.holdings[0].localAccruedInterest,new D('1.81').div(184).toFixed());
});
test('zero aggregate issuer cash closes entitlement at detachment without payment',()=>{
 const bond={...gilt,couponRate:'0.03',couponEntitlement:{...gilt.couponEntitlement!,couponPerUnit:'1.5'}};
 for(const quantities of [['0.001'],['0.0005','0.0005']]){
  const e=new AccountingEngine([bond]);
  const buys=quantities.flatMap((q,k)=>trade('buy'+k,'BUY',start,'0',new D(q).mul(100).toFixed(),'1.25',q));
  e.replay([fund,...buys,register('0.001'),det]);
  const b=report(e,detach);
  for(const row of b.couponClaims!){
   assert.equal(row.status,'NO_CASH_DUE');assert.equal(row.remainingLocalCarrying,'0');assert.equal(row.paymentEventId,undefined);
  }
  assert.equal(b.accounting[0].income,'-0.0021');
  e.apply({...roll,fxRate:'1.4'});
  assert.equal(report(e,end).accounting[0].income,'0');
  assert.throws(()=>e.apply(pay('0.01')),/match open claim/);journal(e);
 }
});

{
const bond:Instrument={...gilt,id:'B'},terms=bond.couponEntitlement!;
const gapEvents:AccountingEvent[]=[fund,...trade('L1','BUY',start,'0','100'),register(),det,...trade('sell','SELL',detach,'-0.03','39.97','1.25','0.4'),roll,pay()].map(e=>e.instrumentId?{...e,instrumentId:'B'}:e);
function book(){return new AccountingEngine([bond],{pooledAverageCostBooks:{P:['B']}})}
test('full pooled sale releases all signed accrual and preserves both issuer claims',()=>{
 const e=book(),[fund,buy,settle,reg,det,sell,saleCash,,pay]=gapEvents;
 e.replay([{...fund,amount:'1000'},buy,settle,{...buy,id:'L2'},{...settle,id:'L2-cash',tradeId:'L2'},{...reg,registeredQuantity:'2'},det,{...sell,disposalMethod:undefined,lotSelections:undefined,quantity:'2',confirmedAccruedAmount:'-0.16',confirmedInvoiceAmount:'199.84'},saleCash]);
 const view=(date:string)=>reportBundle(e.states.values(),e.instruments,e.modules,{B:'100','FX:GBP':'1.25'},date);
 const v=view(det.effectiveDate);
 assert.equal(v.openTaxLots.length,0);
 assert.deepEqual(v.couponClaims!.map(r=>[r.sourceLotId,r.localFace,r.status]),[['L1','1.81','OPEN'],['L2','1.81','OPEN']]);
 assert.deepEqual(v.disposalTaxLots.map(r=>[r.localRemovedSignedAccrualCarry,r.localEarnedInterest]),[['-1.81','1.73'],['-1.81','1.73']]);
 e.apply({...pay,amount:'3.62'});
 assert.deepEqual(view(pay.effectiveDate).couponClaims!.map(r=>r.status),['PAID','PAID']);
});
test('instrument setup rejects unsupported currency, keys, schedule and coupon amounts',()=>{
 for(const [i,pattern] of [
  [{...bond,currency:'USD',couponEntitlement:{...terms,profile:'UK_GILT_SETTLED_NOMINAL'}},/Unsupported clean-cost coupon profile/],
  [{...bond,couponEntitlement:{...terms,unknown:true}},/Unsupported entitlement term/],
  [{...bond,couponEntitlement:{...terms,exDate:detach}},/matching period/],
  [{...bond,couponEntitlement:{...terms,couponPerUnit:'2'}},/does not match/]
 ] as const)assert.throws(()=>new AccountingEngine([i as Instrument]),pattern);
 assert.doesNotThrow(()=>new AccountingEngine([{...bond,couponEntitlement:undefined}]));
});
test('generic final periods fail at setup even before the first trade',()=>{
 const generic={...bond,maturityDate:end,couponEntitlement:{...terms,profile:'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL' as const}};
 assert.throws(()=>new AccountingEngine([generic]),/Generic coupon profile supports interim periods only/);
});
test('known profile requires previous holdings for explicit register',()=>{
 const e=book(),fund=gapEvents.find(x=>x.type==='DEPOSIT')!,reg=gapEvents.find(x=>x.type==='BOND_REGISTER')!;e.apply(fund);
 assert.throws(()=>e.apply(reg),/position history/);
});
test('annotated USD trade rejects non-unit USD conversion',()=>{
 const usd:Instrument={...bond,currency:'USD',couponEntitlement:{...terms,profile:'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL'}};
 const e=new AccountingEngine([usd]),fund=gapEvents.find(x=>x.type==='DEPOSIT')!,buy=gapEvents.find(x=>x.type==='BUY')!;
 e.apply({...fund,currency:undefined,fxRate:undefined});
 assert.throws(()=>e.apply({...buy,fxRate:'1.25'}),/USD FX rate must be one/);
 assert.doesNotThrow(()=>e.apply({...buy,fxRate:'1'}));
});
test('registration rejects unsettled ex-date purchase; settling allows exact registration',()=>{
 const [fund,buy,settle]=gapEvents,reg=gapEvents.find(x=>x.type==='BOND_REGISTER')!;
 const e=book();e.replay([{...fund,amount:'1000'},buy,settle]);
 e.apply({...buy,id:'second',effectiveDate:exDate,settlementDate:exDate,confirmedAccruedAmount:'1.72',confirmedInvoiceAmount:'101.72'});
 assert.throws(()=>e.apply({...reg,registeredQuantity:'2'}),/complete settled holding/);
 e.apply({...settle,id:'second-cash',tradeId:'second',effectiveDate:exDate});
 assert.doesNotThrow(()=>e.apply({...reg,registeredQuantity:'2'}));
});
test('following-payment schedule keeps unpaid old claim and one day of new interest separate',()=>{
 const paymentDate='2027-07-19';
 const instrument:Instrument={...bond,schedule:{businessDayConvention:'FOLLOWING',calendar:{id:'SYNTHETIC',validFrom:'2027-01-01',validThrough:'2028-12-31',weekendDays:[0,6],holidays:['2027-07-15','2027-07-16']}},couponEntitlement:{...terms,paymentDate}};
 const e=new AccountingEngine([instrument]);
 e.replay(gapEvents.filter(x=>!['SELL','BOND_ISSUER_PAYMENT'].includes(x.type)&&x.tradeId!=='sell'));
 const view=(date:string)=>reportBundle(e.states.values(),e.instruments,e.modules,{B:'100','FX:GBP':'1.25'},date);
 assert.equal(view(end).holdings[0].localAccruedInterest,'0');
 const next=view('2027-07-16');
 assert.equal(next.couponClaims![0].localFace,'1.81');
 assert.equal(next.couponClaims![0].status,'OPEN');
 assert.ok(Math.abs(Number(next.holdings[0].localAccruedInterest)-1.81/184)<1e-17);
});
}
test('unannotated foreign bond rejects an explicit registration without posting',()=>{
 const e=new AccountingEngine([{...gilt,couponEntitlement:undefined}]);e.apply(fund);
 const before=e.states.get('P')!.journals.length;
 assert.throws(()=>e.apply(register()),/requires an entitlement profile/);
 assert.equal(e.states.get('P')!.journals.length,before);
});
test('omitting lot history leaves coupon cash and balances intact',()=>{
 const e=new AccountingEngine([gilt],{retainDisposals:false,retainJournals:false});
 e.replay([...cum,register(),det,roll,pay()]);
 const a=report(e,end).accounting[0];
 assert.equal(a.nav,'1502.715');assert.equal(a.income,'2.715');assert.equal(a.couponClaims![0].status,'PAID');
 assert.equal(e.states.get('P')!.journals.length,0);
});

import { planCouponEvent } from '../src/core/coupon-events.js';
import { checkCouponPhase } from '../src/core/coupon-entitlement.js';

test('planner rejects a non-coupon dispatch or conflicting claim key before posting',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register()]);
 const state=e.states.get('P')!,posted:string[]=[];
 const invoke=(event:AccountingEvent)=>planCouponEvent(state,event,gilt,e.instruments,account=>posted.push(account),true);
 assert.throws(()=>invoke({...det,type:'BUY'}),/Invalid coupon event/);
 const detached=new AccountingEngine([gilt]);detached.replay([...cum,register(),det]);
 state.couponClaims=new Map(detached.states.get('P')!.couponClaims);
 const old=structuredClone(state);
 assert.throws(()=>invoke(det),/Duplicate detached claim/);
 assert.deepEqual(posted,[]);assert.deepEqual(state,old);
 assert.doesNotThrow(()=>checkCouponPhase({...gilt,couponEntitlement:undefined},state.positions.get('G')!,end,true));
});
test('optional zero balances initialize consistently at detachment and roll',()=>{
 const tiny:Instrument={...gilt,couponRate:'0.03',couponEntitlement:{...gilt.couponEntitlement!,couponPerUnit:'1.5'}};
 const e=new AccountingEngine([tiny]);
 e.replay([fund,...trade('l1','BUY',start,'0','0.10','1.25','0.001'),register('0.001')]);
 const state=e.states.get('P')!,lot=state.positions.get('G')!.lots[0];
 delete state.signedAccrualAdjustment;delete state.purchasedAccrued;delete lot.income;delete lot.localIncome;
 e.apply(det);
 const initial=state.positions.get('G')!.lots[0];
 assert.equal(initial.income,'-0.0021');assert.equal(initial.localIncome,'-0.0015');
 const other=new AccountingEngine([gilt]);other.replay([...cum,register(),det]);
 const otherState=other.states.get('P')!,otherLot=otherState.positions.get('G')!.lots[0];
 delete otherLot.income;delete otherLot.localIncome;delete otherLot.accruedCost;
 other.apply(roll);
 const rolled=otherState.positions.get('G')!.lots[0];
 assert.equal(rolled.income,'2.715');assert.equal(rolled.localIncome,'1.81');
 assert.equal(rolled.signedAccrualCarry,'0');
});
test('missing signed carry rejects detachment before committing a claim',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register()]);
 const state=e.states.get('P')!;
 delete state.positions.get('G')!.lots[0].localSignedAccrualCarry;
 const before=structuredClone(state);
 assert.throws(()=>e.apply(det),/Invalid argument/);
 assert.deepEqual(state,before);
});
test('duplicate detach, roll and receipt cannot alter the journal or entitlement',()=>{
 const e=new AccountingEngine([gilt]);e.replay([...cum,register(),det]);
 for(const [phase,pattern] of [[det,/Detachment requires/],[roll,/Invalid coupon period roll/],[pay(),/unpaid detached coupon/]] as const){
  if(phase.type!=='BOND_DETACH')e.apply(phase);
  const before=structuredClone(e.states.get('P')!);
  assert.throws(()=>e.apply({...phase,id:phase.id+'-duplicate'}),pattern);
  assert.deepEqual(e.states.get('P'),before);
 }
});

const usdCoupon:Instrument={...gilt,currency:'USD',couponEntitlement:{...gilt.couponEntitlement!,profile:'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL'}};
const usdFund={...fund,currency:undefined,fxRate:undefined};
test('annotated cash policy is required and rejects unknown versions at setup',()=>{
 for(const cashPolicy of [undefined,'UNKNOWN']){
  const instrument={...usdCoupon,couponEntitlement:{...usdCoupon.couponEntitlement,cashPolicy}} as Instrument;
  assert.throws(()=>new AccountingEngine([instrument]),/coupon cash policy/);
 }
});
test('USD invoice rounds clean and signed accrued separately and enforces fee denomination',()=>{
 const e=new AccountingEngine([usdCoupon]);e.apply(usdFund);
 const [buy,settle]=trade('usd','BUY','2027-05-15','0.01','0.51','1','0.005','99.2');
 for(const invalid of [{confirmedAccruedAmount:'0.006'},{confirmedInvoiceAmount:'0.50'},{fee:'0.005'}]){
  assert.throws(()=>e.apply({...buy,...invalid}),/invoice|minor units/);
 }
 e.apply({...buy,fee:'0.01',confirmedInvoiceAmount:'0.52'});const state=e.states.get('P')!;
 assert.equal(state.payable,'0.52');assert.equal(state.fees,'0.01');
 const lot=state.positions.get('G')!.lots[0];assert.equal(lot.cost,'0.5');assert.equal(lot.accruedCost,'0.01');
 e.apply(settle);assert.equal(state.payable,'0');assert.equal(state.cash,'999.48');
});
test('USD issuer cash rounds half even on the holding and preserves contractual carrying',()=>{
 for(const [quantity,contract,face,rounding] of [['0.005','0.005','0','-0.005'],['0.015','0.015','0.02','0.005'],['0.025','0.025','0.02','-0.005']]){
  const i={...usdCoupon,couponRate:'0.02',couponEntitlement:{...usdCoupon.couponEntitlement!,couponPerUnit:'1'}};
  const e=new AccountingEngine([i]);
  e.replay([usdFund,...trade('l1','BUY',start,'0',new D(quantity).mul(100).toFixed(),'1',quantity),register(quantity),{...det,fxRate:'1'}]);
  const state=e.states.get('P')!,claim=[...state.couponClaims!.values()][0];
  assert.equal(claim.contractualCoupon,contract);assert.equal(claim.localFace,face);assert.equal(claim.localRoundingIncome,rounding);
  assert.equal(claim.status,face==='0'?'NO_CASH_DUE':'OPEN');assert.equal(state.positions.get('G')!.lots[0].signedAccrualCarry,'-'+contract);
 }
});
test('unannotated USD clean principal keeps ledger precision',()=>{
 const e=new AccountingEngine([{...usdCoupon,couponEntitlement:undefined}]);e.apply(usdFund);
 const [buy]=trade('legacy','BUY',start,'0','0','1','0.005','99.2');
 const {confirmedInvoiceAmount,confirmedAccruedAmount,fxRate,...plain}=buy;
 e.apply(plain);
 assert.equal(e.states.get('P')!.payable,'0.496');
});
