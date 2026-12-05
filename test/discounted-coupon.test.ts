import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {D} from '../src/core/money.js';

const issue='2025-01-14',assign='2025-11-02',end='2026-01-14';
const bond:Instrument={id:'B',name:'Synthetic coupon-only assignment',currency:'USD',assetClass:'bond',faceValue:'100',couponRate:'0.1',couponFrequency:1,dayCount:'ACT/365F',
 issueDate:issue,maturityDate:end,effectiveInterest:{cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',profile:'DISCOUNTED_COUPON_ASSIGNMENT_USD_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',assignmentDate:assign,recognitionDates:[assign,end]}};
const ev=(id:string,type:AccountingEvent['type'],date:string,extra:Partial<AccountingEvent>={}):AccountingEvent=>({id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...extra});
const cash=(id:string,date:string)=>ev(id+'-cash','SETTLE',date,{tradeId:id});
const buy=ev('acq','BUY',assign,{instrumentId:'B',quantity:'1',price:'80',settlementDate:assign,confirmedAccruedAmount:'8',confirmedInvoiceAmount:'88'});
const detach=ev('assign','BOND_EIR_DETACH',assign,{instrumentId:'B'}),amort=ev('recognize','BOND_AMORTIZE',end,{instrumentId:'B'}),
 roll=ev('roll','BOND_EIR_ROLL',end,{instrumentId:'B'}),pay=ev('coupon','BOND_EIR_CLAIM_PAYMENT',end,{instrumentId:'B',amount:'10'}),
 redeem=ev('principal','BOND_REDEEM',end,{instrumentId:'B'});
function report(e:AccountingEngine,date:string,mark='8'){
 return reportBundle(e.states.values(),e.instruments,e.modules,{B:'82','CLAIM:B':mark},date);
}
for(const [sold,signed,dirty,remaining,interest,finalCash] of [['0','0','0','1','22','110'],['0.4','-0.8','32','0.6','14','102'],['1','-2','80','0','2','90']]){
 test('discounted claim survives ex sale of '+sold,()=>{
  assert.equal((Date.parse(assign)-Date.parse(issue))/86400000,292);
  const e=new AccountingEngine([bond]);e.replay([ev('fund','DEPOSIT',assign,{amount:'88'}),buy,cash('acq',assign),detach]);
  const d=report(e,assign),claim=d.discountedCouponClaims![0];
  assert.equal(claim.nominal,'10');assert.equal(claim.originalContra,'-2');assert.equal(claim.remainingNet,'8');
  assert.equal(d.openTaxLots[0].remainingCleanCostBasis,'82');assert.equal(d.openTaxLots[0].currentSignedAccrualCarry,'-2');
  assert.equal(d.accounting[0].nav,'88');assert.equal(d.accounting[0].income,'0');
  assert.equal(report(e,assign,'10').accounting[0].nav,'90');
  if(sold!=='0'){e.apply(ev('sell','SELL',assign,{instrumentId:'B',quantity:sold,price:'82',settlementDate:assign,confirmedAccruedAmount:signed,confirmedInvoiceAmount:dirty}));e.apply(cash('sell',assign))}
  const x=report(e,assign);assert.equal(x.discountedCouponClaims![0].remainingNet,'8');assert.equal(x.accounting[0].nav,'88');assert.equal(x.lotReconciliation[0].reconciled,true);
  if(sold!=='0'){assert.equal(x.disposalTaxLots[0].localRemovedSignedAccrualCarry,signed);assert.equal(x.disposalTaxLots[0].realizedPnl,'0')}
  assert.throws(()=>report(e,end),/recognition/);
  e.apply(amort);if(remaining!=='0'){e.apply(roll);e.apply(redeem)}e.apply(pay);
  const result=report(e,end),state=e.states.get('P')!;
  assert.equal(result.accounting[0].cash,finalCash);assert.equal(result.accounting[0].income,interest);
  assert.equal(result.accounting[0].receivable,'0');assert.equal(result.accounting[0].realizedPnl,'0');assert.equal(result.discountedCouponClaims![0].remainingNet,'0');
  const total=result.incomeTaxLots.filter(r=>r.type==='EIR_CLAIM_ACCRETION').reduce((s,r)=>s.add(r.earnedIncome),new D(0));assert.equal(total.toFixed(),'2');
  for(const id of new Set(state.journals.map(j=>j.eventId)))assert.equal(state.journals.filter(j=>j.eventId===id).reduce((n,j)=>n.add(j.debit).sub(j.credit),new D(0)).toFixed(),'0');
 });
}
test('pooled ex sale reduces security cohorts proportionally and preserves every full claim',()=>{
 const e=new AccountingEngine([bond],{pooledAverageCostBooks:{P:['B']}});
 e.replay([ev('fund','DEPOSIT',assign,{amount:'198'}),buy,cash('acq',assign),
  {...buy,id:'at-par',price:'102',confirmedInvoiceAmount:'110'},cash('at-par',assign),detach]);
 const initial=report(e,assign);
 assert.deepEqual(initial.discountedCouponClaims!.map(c=>[c.acquisitionId,c.nominal,c.originalNet]),[['acq','10','8'],['at-par','10','10']]);
 const sell=ev('half','SELL',assign,{instrumentId:'B',quantity:'1',price:'92',settlementDate:assign,confirmedAccruedAmount:'-2',confirmedInvoiceAmount:'90'});
 e.apply(sell);e.apply(cash('half',assign));const remaining=report(e,assign);
 assert.deepEqual(remaining.openTaxLots.map(l=>l.lotId),['at-par']);
 assert.deepEqual(remaining.effectiveInterestCohorts!.map(c=>[c.quantity,c.cleanCarrying]),[['0.5','41'],['0.5','51']]);
 assert.deepEqual(remaining.discountedCouponClaims!.map(c=>c.remainingNet),['8','10']);
 e.apply(amort);e.apply(roll);e.apply(redeem);e.apply({...pay,amount:'20'});
 const final=report(e,end);assert.equal(final.accounting[0].cash,'210');assert.equal(final.accounting[0].income,'12');assert.equal(final.accounting[0].realizedPnl,'0');
 assert.deepEqual(final.effectiveInterestCohorts!.map(c=>c.quantity),['0','0']);
});
test('missing assignment, settlement, market mark, accretion and receipt errors leave evidence intact',()=>{
 const e=new AccountingEngine([bond]);e.replay([ev('fund','DEPOSIT',assign,{amount:'88'}),buy]);
 assert.throws(()=>e.apply(detach),/completed cum/);e.apply(cash('acq',assign));
 assert.throws(()=>report(e,assign),/Missing discounted coupon assignment/);assert.throws(()=>e.apply(amort),/Missing discounted coupon assignment/);e.apply(detach);
 assert.throws(()=>reportBundle(e.states.values(),e.instruments,e.modules,{B:'82'},assign),/claim market mark/);
 for(const v of [{...detach,id:'again'},{...pay,effectiveDate:assign},{...roll,effectiveDate:assign},{...amort,effectiveDate:assign}]){
  const before=structuredClone(e.states.get('P'));assert.throws(()=>e.apply(v));assert.deepEqual(e.states.get('P'),before);
 }
 e.apply(amort);e.apply(roll);e.apply(redeem);
 assert.throws(()=>e.apply({...pay,amount:'8'}),/Wrong discounted/);e.apply(pay);assert.throws(()=>e.apply({...pay,id:'twice'}),/receipt/);
 const v=reportBundle(e.states.values(),e.instruments,e.modules,{B:'100'},end);
 assert.equal(v.discountedCouponClaims![0].paid,true);
});

import {checkAssignment,planAssignedCoupon,discountedClaims} from '../src/core/discounted-coupon.js';
import {EventStore} from '../src/api/store.js';
import {AccountingService} from '../src/api/service.js';
import {eventSchema,instrumentSchema} from '../src/api/schemas.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('discounted assignment input guards and limited-history balance initialization',()=>{
 const i={...bond,faceValue:undefined},e=new AccountingEngine([i],{retainDisposals:false});
 e.apply(ev('fund','DEPOSIT',assign,{amount:'88'}));assert.throws(()=>e.apply(detach),/cum acquisition/);
 e.apply(buy);e.apply(cash('acq',assign));const state=e.states.get('P')!,position=state.positions.get('B')!;
 delete state.signedAccrualAdjustment;delete state.purchasedAccrued;delete position.lots[0].income;delete position.lots[0].localIncome;
 assert.doesNotThrow(()=>checkAssignment(i,{...position,eirCohorts:undefined},assign,true));
 assert.throws(()=>e.apply({...amort,effectiveDate:assign}),/No discounted coupon assignment/);e.apply(detach);
 assert.throws(()=>planAssignedCoupon(state,{...detach,type:'SELL'},i,e.modules.get('bond')!,e.instruments,()=>{},false,false),/Unknown assigned/);
 assert.equal(discountedClaims({...state,positions:new Map([['other',{...position,eirAssignment:undefined}]])},{}).rows.length,0);
 e.apply(amort);assert.throws(()=>report(e,end),/Missing assigned security carry roll/);
 const conflict:Instrument={id:'CLAIM:B',currency:'USD',name:'Reserved mark collision',assetClass:'equity'};
 assert.throws(()=>new AccountingEngine([conflict,bond]),/conflicts/);
});
test('discounted claims replay corrected purchase economics, report marks and history after SQLite reopen',()=>{
 const dir=mkdtempSync(join(tmpdir(),'discounted-coupon-')),path=join(dir,'ledger.sqlite');
 let store=new EventStore(path),s=new AccountingService(store);
 const read=(knownAt?:string)=>JSON.parse(s.reportJson('bundle',{asOf:assign,prices:{B:'82','CLAIM:B':'8'},includeJournals:true,knownAt}));
 const history=()=>JSON.parse(s.ledgerHistoryJson({flowTiming:'end-of-day',checkpoints:[{date:assign,prices:{B:'82','CLAIM:B':'8'}},{date:end,prices:{B:'100'}}]}));
 try{
  store.appendInstruments([instrumentSchema.parse(bond)]);
  const full=[ev('capital','DEPOSIT',assign,{amount:'110'}),buy,cash('acq',assign),detach,amort,roll,redeem,pay];
  assert.throws(()=>s.appendEvents([...full.slice(0,-1),{...pay,amount:'8'}].map(v=>eventSchema.parse(v))),/Wrong discounted claim/);
  s.appendEvents(full.map(v=>eventSchema.parse(v)));
  const orig=read(),before=history();assert.equal(orig.discountedCouponClaims[0].remainingNet,'8');assert.equal(before.snapshots.at(-1).nav,'132');
  const correction={...buy,id:'corrected',supersedes:'acq',recordedAt:'2026-02-01T12:00:00Z',price:'102',confirmedInvoiceAmount:'110'};
  s.appendEvents([eventSchema.parse(correction)]);const current=read(),after=history();
  assert.equal(current.discountedCouponClaims[0].remainingNet,'10');assert.equal(current.discountedCouponClaims[0].unrealized,'-2');
  assert.equal(after.snapshots.at(-1).nav,'110');assert.equal(after.periods[0].pnlComponents.rounding,'0');
  const cutoff='2026-01-31T23:59:59Z';assert.deepEqual({...read(cutoff),knownAt:null},orig);
  store.close();store=new EventStore(path);s=new AccountingService(store);
  assert.deepEqual(read(),current);assert.deepEqual({...read(cutoff),knownAt:null},orig);assert.deepEqual(history(),after);
 }finally{store.close();rmSync(dir,{recursive:true,force:true})}
});
test('assignment calendar must be explicit, interior and included among recognition dates',()=>{
 for(const changes of [{assignmentDate:undefined},{assignmentDate:issue},{recognitionDates:[end]}])
  assert.throws(()=>new AccountingEngine([{...bond,effectiveInterest:{...bond.effectiveInterest!,...changes}}]));
});

test('GBP partial ex sale retains the entire discounted claim and historical base cost',()=>{
 const gbp:Instrument={...bond,currency:'GBP',effectiveInterest:{...bond.effectiveInterest!,profile:'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1',recognitionFx:{[assign]:'1.4',[end]:'1.5'}}};
 const at=(event:AccountingEvent,fxRate:string)=>({...event,fxRate});
 const engine=new AccountingEngine([gbp]);
 engine.replay([ev('fund','DEPOSIT',assign,{currency:'GBP',amount:'88',fxRate:'1.25'}),at(buy,'1.25'),at(cash('acq',assign),'1.25')]);
 assert.throws(()=>engine.apply(at({...detach,effectiveDate:'2025-11-03'},'1.4')),/canonical GBP recognition FX|Missing discounted/);
 assert.throws(()=>engine.apply(at(detach,'1.3')),/canonical GBP recognition FX/);
 engine.apply(at(detach,'1.4'));
 const snapshot=(date:string,fx:string)=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{B:'82','CLAIM:B':'8','FX:GBP':fx},date);
 const opening=snapshot(assign,'1.4');
 assert.equal(opening.accounting[0].nav,'123.2');
 assert.equal(opening.openTaxLots[0].remainingCleanCostBasis,'102.5');
 engine.apply(ev('sell','SELL',assign,{fxRate:'1.4',instrumentId:'B',quantity:'0.4',price:'82',settlementDate:assign,confirmedAccruedAmount:'-0.8',confirmedInvoiceAmount:'32'}));
 engine.apply(at(cash('sell',assign),'1.4'));
 const partial=snapshot(assign,'1.4'),claim=partial.discountedCouponClaims![0],sale=partial.disposalTaxLots[0];
 assert.equal(claim.remainingNet,'8');assert.equal(claim.remainingBase,'10');assert.equal(claim.claimFxUnrealized,'1.2');
 assert.equal(sale.cost,'41');assert.equal(sale.removedSignedAccrualCarry,'-1');assert.equal(sale.accruedFxRealized,'-0.12');
 for(const event of [amort,roll,redeem,pay])engine.apply(at(event,'1.5'));
 const last=snapshot(end,'1.5');
 const journal=engine.states.get('P')!.journals;
 for(const [account,release] of [['issuer_coupon_receivable','-12.5'],['coupon_claim_discount_contra','-0.5']]){
  const rows=journal.filter(j=>j.account===account),net=(selected:typeof rows)=>selected.reduce((n,j)=>n.add(j.debit).sub(j.credit),new D(0)).toFixed();
  assert.equal(net(rows.filter(j=>j.eventId==='coupon')),release);assert.equal(net(rows),'0');
 }
 assert.equal(last.accounting[0].nav,'153');
 assert.equal(last.accounting[0].income,'21');
 assert.equal(last.accounting[0].realizedPnl,'18.8');
 assert.equal(last.discountedCouponClaims![0].claimRealizedFx,'2');
 assert.equal(new D(last.accounting[0].nav).sub(110).sub(last.accounting[0].income).sub(last.accounting[0].realizedPnl).toFixed(),'3.2');
 assert.equal(last.lotReconciliation[0].reconciled,true);
});

test('GBP calendar requires an FX rate for every recognition date',()=>{
 const baseTerms={...bond.effectiveInterest!,profile:'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1' as const};
 const badSchedules:(Record<string,string>|undefined)[]=[undefined,{[assign]:'1.25'},{[assign]:'1.4',[end]:'0'},{[assign]:'1.4','2026-02-14':'1.5'}];for(const recognitionFx of badSchedules){
  assert.throws(()=>new AccountingEngine([{...bond,currency:'GBP',effectiveInterest:{...baseTerms,recognitionFx}}]),/recognition FX/);
 }
});

test('nonpooled selected disposal preserves the untouched assigned cohort and both claims',()=>{
 const e=new AccountingEngine([bond]);e.replay([ev('fund','DEPOSIT',assign,{amount:'198'}),buy,cash('acq',assign),
  {...buy,id:'par',price:'102',confirmedInvoiceAmount:'110'},cash('par',assign),detach]);
 e.apply(ev('first','SELL',assign,{instrumentId:'B',price:'82',quantity:'1',settlementDate:assign,confirmedInvoiceAmount:'80',confirmedAccruedAmount:'-2'}));
 e.apply(cash('first',assign));const after=report(e,assign);
 assert.deepEqual(after.effectiveInterestCohorts!.map(c=>[c.quantity,c.baseCleanCarrying]),[['0','0'],['1','102']]);
 assert.deepEqual(after.discountedCouponClaims!.map(c=>c.remainingBase),['8','10']);
 e.apply(amort);e.apply(roll);e.apply(redeem);e.apply({...pay,amount:'20'});
 assert.equal(report(e,end).accounting[0].cash,'200');
});

test('pooled thirds converge to one principal with their historical base carrying',()=>{
 const gbp:Instrument={...bond,currency:'GBP',effectiveInterest:{...bond.effectiveInterest!,profile:'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1',recognitionFx:{[assign]:'1.4',[end]:'1.5'}}};
 const engine=new AccountingEngine([gbp],{pooledAverageCostBooks:{P:['B']}});
 engine.apply(ev('fund','DEPOSIT',assign,{currency:'GBP',amount:'264',fxRate:'1.25'}));
 for(const id of ['A','B','C']){
  engine.apply({...buy,id,fxRate:'1.25'});
  engine.apply({...cash(id,assign),fxRate:'1.25'});
 }
 engine.apply({...detach,fxRate:'1.4'});
 engine.apply(ev('sale','SELL',assign,{instrumentId:'B',quantity:'2',price:'82',settlementDate:assign,confirmedAccruedAmount:'-4',confirmedInvoiceAmount:'160',fxRate:'1.4'}));
 engine.apply({...cash('sale',assign),fxRate:'1.4'});
 engine.apply({...amort,fxRate:'1.5'});
 const position=engine.states.get('P')!.positions.get('B')!;
 assert.deepEqual(position.eirCohorts!.map(c=>[c.cleanCarrying,c.baseCleanCarrying]),[
  ['33.333333333333333333','43.166666666666666667'],
  ['33.333333333333333334','43.166666666666666666'],
  ['33.333333333333333333','43.166666666666666667'],
 ]);
 assert.deepEqual(position.lots.map(l=>[l.localCost,l.cost]),[['100','129.5']]);
 engine.apply({...roll,fxRate:'1.5'});engine.apply({...redeem,fxRate:'1.5'});
 const {accounting}=reportBundle(engine.states.values(),engine.instruments,engine.modules,{B:'100','CLAIM:B':'10','FX:GBP':'1.5'},end);
 assert.deepEqual([accounting[0].income,accounting[0].realizedPnl,accounting[0].nav],['39','44','435']);
});

test('pooled recognition translates the total booked local change at scheduled FX',()=>{
 const recognitionFx='1.000000000000000001';
 const gbp:Instrument={...bond,currency:'GBP',effectiveInterest:{...bond.effectiveInterest!,profile:'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1',recognitionFx:{[assign]:'1',[end]:recognitionFx}}};
 const engine=new AccountingEngine([gbp],{pooledAverageCostBooks:{P:['B']}});
 engine.apply(ev('fund','DEPOSIT',assign,{currency:'GBP',amount:'220',fxRate:'1'}));
 for(const id of ['A','B']){
  engine.apply({...buy,id,price:'102',confirmedInvoiceAmount:'110',fxRate:'1'});
  engine.apply({...cash(id,assign),fxRate:'1'});
 }
 engine.apply({...detach,fxRate:'1'});
 engine.apply(ev('sale','SELL',assign,{instrumentId:'B',quantity:'1.5',price:'102',settlementDate:assign,confirmedAccruedAmount:'-3',confirmedInvoiceAmount:'150',fxRate:'1'}));
 engine.apply({...cash('sale',assign),fxRate:'1'});
 engine.apply({...amort,fxRate:recognitionFx});
 const position=engine.states.get('P')!.positions.get('B')!;
 assert.deepEqual(position.eirCohorts!.map(c=>[c.cleanCarrying,c.baseCleanCarrying]),[
  ['25','25'],['25','24.999999999999999999'],
 ]);
 assert.deepEqual(position.lots.map(l=>[l.localCost,l.cost]),[['50','49.999999999999999999']]);
});

test('assigned pool retains FIFO purchased accrued at each acquisition FX',()=>{
 const gbp:Instrument={...bond,currency:'GBP',effectiveInterest:{...bond.effectiveInterest!,profile:'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1',recognitionFx:{[assign]:'1.4',[end]:'1.5'}}};
 const engine=new AccountingEngine([gbp],{pooledAverageCostBooks:{P:['B']}});
 engine.apply(ev('fund','DEPOSIT',assign,{currency:'GBP',amount:'176',fxRate:'1.3'}));
 for(const [id,fxRate] of [['A','1.25'],['B','1.35']]){
  engine.apply({...buy,id,fxRate});
  engine.apply({...cash(id,assign),fxRate});
 }
 const reallocation=engine.states.get('P')!.journals.filter(j=>j.eventId==='B'&&(j.debit==='0.4'||j.credit==='0.4'));
 assert.deepEqual(reallocation.map(j=>[j.lotId,j.account,j.debit,j.credit]),[
  ['A','signed_accrual_carrying','0.4','0'],['B','signed_accrual_carrying','0','0.4']
 ]);
 engine.apply({...detach,fxRate:'1.4'});
 engine.apply(ev('sale','SELL',assign,{instrumentId:'B',quantity:'1',price:'82',settlementDate:assign,confirmedAccruedAmount:'-2',confirmedInvoiceAmount:'80',fxRate:'1.4'}));
 engine.apply({...cash('sale',assign),fxRate:'1.4'});
 const b=reportBundle(engine.states.values(),engine.instruments,engine.modules,{B:'82','CLAIM:B':'8','FX:GBP':'1.4'},assign);
 assert.deepEqual(b.openTaxLots.map(l=>[l.lotId,l.originalPurchasedAccrued,l.remainingPurchasedAccrued,l.currentSignedAccrualCarry]),[
  ['B','10.8','10.8','-2.6'],
 ]);
 assert.deepEqual(b.disposalTaxLots.map(l=>[l.lotId,l.originalAccruedCost,l.accruedCost,l.removedSignedAccrualCarry]),[
  ['A','10','10','-2.6'],
 ]);
 engine.apply(ev('quarter','SELL',assign,{instrumentId:'B',quantity:'0.25',price:'82',settlementDate:assign,confirmedAccruedAmount:'-0.5',confirmedInvoiceAmount:'20',fxRate:'1.4'}));
 engine.apply({...cash('quarter',assign),fxRate:'1.4'});
 const remaining=engine.states.get('P')!.positions.get('B')!.lots[0];
 assert.deepEqual([remaining.accruedCost,remaining.localAccruedCost,remaining.signedAccrualCarry],['8.1','6','-1.95']);
});

test('entire pooled ex security sale releases every signed balance while its assigned claim survives',()=>{
 const e=new AccountingEngine([bond],{pooledAverageCostBooks:{P:['B']}});
 e.replay([ev('fund','DEPOSIT',assign,{amount:'88'}),buy,cash('acq',assign),detach,
   ev('sale-all','SELL',assign,{instrumentId:'B',quantity:'1',price:'82',settlementDate:assign,confirmedAccruedAmount:'-2',confirmedInvoiceAmount:'80'}),cash('sale-all',assign)]);
 const r=report(e,assign);
 assert.equal(r.openTaxLots.length,0);
 assert.deepEqual(r.disposalTaxLots.map(l=>[l.buyEventId,l.accruedCost,l.removedSignedAccrualCarry]),[['acq','8','-2']]);
 assert.deepEqual([r.accounting[0].cash,r.accounting[0].nav,r.discountedCouponClaims![0].remainingNet],['80','88','8']);
});
