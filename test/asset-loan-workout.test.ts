import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountingEngine } from '../src/core/engine.js';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';
import { makeServer } from '../src/api/server.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { reportBundle } from '../src/reports/bundle.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent, DisposalMethod, Instrument } from '../src/core/types.js';
import type { RightItem } from '../src/core/loan-workout.js';

const start='2025-01-01',end='2025-01-31',maturity='2025-03-31',late='2025-04-10';
const instrument:Instrument={id:'L',name:'Workout credit',currency:'USD',assetClass:'loan',issueDate:start,maturityDate:maturity,
  loanTerms:{facilityKind:'REVOLVER',committedAmount:'10000',rateKind:'FIXED',fixedRate:'0.06',commitmentFeeRate:'0.0036',dayCount:'ACT/360',
    upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT',undrawnValuation:'ZERO_UNDRAWN',recognition:'EXPLICIT_PERIOD_ACCRUAL',pikAvailability:'USES_REVOLVER_LIMIT'},
  creditTerms:{profile:'CONFIRMED_USD_LENDER_WORKOUT_V1',impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN',retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY'}};
const ev=(type:AccountingEvent['type'],id:string,date=end,fields:Partial<AccountingEvent>={}):AccountingEvent=>({type,id,portfolioId:'P',
  effectiveDate:date,recordedAt:date+'T12:00:00Z',...(type==='DEPOSIT'?{}:{instrumentId:'L'}),...fields});
const base=[ev('DEPOSIT','capital',start,{amount:'20000'}),ev('LOAN_OPEN','open',start),
  ev('LOAN_DRAW','D',start,{quantity:'6000',earnedFee:'0',discountFee:'0',confirmedCash:'6000'})];
const accrual=ev('LOAN_ACCRUE','accrual',end,{confirmedInterest:'30',confirmedCommitmentFee:'1.2'});
const notice=ev('LOAN_DEFAULT_NOTICE','default',end,{undrawnElection:'CANCEL_UNDRAWN'}),non=ev('LOAN_NONACCRUAL','non');
const reversal=ev('LOAN_REVERSE_ACCRUAL','reverse',end,{confirmedInterest:'30',confirmedCommitmentFee:'1.2',rightElection:'RETAIN_RIGHT'});
const impairment=ev('LOAN_IMPAIR','impair',end,{amount:'2400',lotReductions:[{lotId:'D',amount:'2400'}]});
const charge=ev('LOAN_CHARGE_OFF','off','2025-02-10',{quantity:'6000',rightElection:'RETAIN_RIGHT'});
const principal=(amount:string):RightItem=>({bucket:'PRINCIPAL',sourceEventId:'off',lotId:'D',amount});
const interest=(amount:string):RightItem=>({bucket:'INTEREST',sourceEventId:'reverse',lotId:'D',accrualEventId:'accrual',amount});
const fee=(amount:string):RightItem=>({bucket:'COMMITMENT_FEE',sourceEventId:'reverse',amount});
const recovery=ev('LOAN_RECOVERY','recover',late,{confirmedCash:'1520',rightItems:[principal('1500'),interest('20')]});
const release=ev('LOAN_RELEASE_RIGHTS','release',late,{rightItems:[principal('4500'),interest('10'),fee('1.2')]});
const initial=[...base,accrual],distress=[...initial,notice,non,reversal,impairment],N=[...distress,charge,recovery,release];
function bundle(e:AccountingEngine,date:string,price='60'){
  const r=reportBundle(e.states.values(),e.instruments,e.modules,{L:price},date);assert.ok(r.lotReconciliation[0].reconciled);return r;
}
function row(e:AccountingEngine,date:string,price='60'){return bundle(e,date,price).accounting[0];}
function check(e:AccountingEngine,date:string,expected:string[],price='60'){
  const r=row(e,date,price);assert.deepEqual([r.cash,r.marketValue,r.costBasis,r.receivable,r.income,r.realizedPnl,r.unrealizedPnl,r.nav],expected);
}
test('6B1 literal workout N from distressed mark to impairment, zero-basis retained right and actual post-maturity recovery',()=>{
  const e=new AccountingEngine([instrument]);e.replay(initial);
  check(e,end,['14000','3600','6000','31.2','31.2','0','-2400','17631.2']);
  e.apply(notice);e.apply(non);check(e,end,['14000','3600','6000','31.2','31.2','0','-2400','17631.2']);
  e.apply(reversal);check(e,end,['14000','3600','6000','0','0','0','-2400','17600']);
  e.apply(impairment);check(e,end,['14000','3600','3600','0','0','-2400','0','17600']);
  const before=bundle(e,end),credit=before.accounting[0].loanFacilities![0].credit!;
  assert.deepEqual([credit.originalCommitment,credit.cancelledUndrawn,credit.cancellationEventId,credit.cancellationDate],['10000','4000','default',end]);
  assert.equal(before.openTaxLots[0].originalCleanCostBasis,'6000');assert.equal(before.basisAdjustments[0].adjustment,'-2400');
  assert.deepEqual(before.incomeTaxLots.map(r=>[r.type,r.earnedIncome]),[['LOAN_INTEREST','30'],['LOAN_INTEREST_REVERSAL','-30']]);
  e.apply(charge);check(e,'2025-02-10',['14000','0','0','0','0','-6000','0','14000']);
  const after=bundle(e,'2025-02-10');assert.equal(after.disposalTaxLots[0].cost,'3600');assert.equal(after.disposalTaxLots[0].creditAction,'CHARGE_OFF');
  e.apply(recovery);check(e,late,['15520','0','0','0','20','-4500','0','15520']);
  const v=row(e,late).loanFacilities![0].credit!;assert.deepEqual([v.retainedPrincipal,v.retainedInterest,v.retainedFee,v.impairments,v.chargedOffBasis,
    v.chargedOffFace,v.principalRecoveries,v.interestRecoveries],['4500','10','1.2','2400','3600','6000','1500','20']);
  e.apply(release);e.apply(ev('LOAN_CLOSE','close',late));check(e,late,['15520','0','0','0','20','-4500','0','15520']);
  assert.equal(row(e,late).loanFacilities![0].credit!.retainedPrincipal,'0');
  const history=ledgerHistory([instrument],N,{flowTiming:'end-of-day',checkpoints:[{date:start,prices:{L:'100'}},{date:end,prices:{L:'60'}},
    {date:'2025-02-10',prices:{}},{date:late,prices:{}}]});
  assert.equal(history.timeWeightedReturn,'-0.224');
});
test('6B1 default and nonaccrual cure independently, permanent cancellation, suspended days and retained legal fee base',()=>{
  const e=new AccountingEngine([instrument]);e.replay([...initial,{...notice,undrawnElection:'KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING'}]);
  const after='2025-02-10',resume='2025-02-20';
  assert.deepEqual([row(e,after).accruedIncome,row(e,after).loanFacilities![0].availableCommitment,row(e,after).loanFacilities![0].credit!.legalUndrawnCommitment],
    ['10.4','0','4000']);
  e.apply(ev('LOAN_ACCRUE','second',after,{confirmedInterest:'10',confirmedCommitmentFee:'0.4'}));e.apply({...non,effectiveDate:after});
  assert.equal(row(e,resume).accruedIncome,'0');
  e.apply(ev('LOAN_CURE','resume',resume,{cureScope:'ACCRUAL_ONLY'}));
  assert.equal(row(e,resume).loanFacilities![0].credit!.defaulted,true);
  assert.throws(()=>e.apply(ev('LOAN_CAPITALIZE','xx',resume,{amount:'1'})),/suspends/);
  const next='2025-03-02';assert.equal(row(e,next).accruedIncome,'10.4');
  e.apply(ev('LOAN_ACCRUE','third',next,{confirmedInterest:'10',confirmedCommitmentFee:'0.4'}));
  e.apply(ev('LOAN_CURE','clear',next,{cureScope:'DEFAULT_ONLY'}));assert.equal(row(e,next).loanFacilities![0].availableCommitment,'4000');
  const c=new AccountingEngine([instrument]);c.replay([...initial,notice,non]);
  c.apply(ev('LOAN_REPAY','rep',after,{quantity:'1000',confirmedCash:'1000'}));
  c.apply(ev('LOAN_CURE','restore',after,{cureScope:'BOTH'}));
  const fc=row(c,after).loanFacilities![0];assert.equal(fc.availableCommitment,'0');assert.equal(fc.credit!.legalUndrawnCommitment,'0');
  assert.equal(row(c,'2025-03-12').accruedIncome,'25');
});
test('6B1 PIK write-off does not reverse receivable already consumed; unreversed booked interest still settles in cash',()=>{
  const e=new AccountingEngine([instrument]);e.replay([...initial,ev('LOAN_CAPITALIZE','K',end,{amount:'10'}),non]);
  assert.throws(()=>e.apply(reversal),/Invalid loan accrual reversal/);
  e.apply(ev('LOAN_CHARGE_OFF','pikoff',end,{quantity:'10',rightElection:'RELEASE_RIGHT',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'K',quantity:'10'}]}));
  e.apply(ev('LOAN_COLLECT','cash',end,{cashInterest:'20',commitmentFee:'1.2',confirmedCash:'21.2'}));
  const r=bundle(e,end,'100');assert.deepEqual([r.accounting[0].income,r.accounting[0].realizedPnl,r.accounting[0].receivable,r.accounting[0].nav],
    ['31.2','-10','0','20021.2']);assert.equal(r.disposalTaxLots[0].lotId,'K');
});
for(const method of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const)test('6B1 partial basis write-down and charge-off under '+method,()=>{
  const flat:Instrument={...instrument,loanTerms:{...instrument.loanTerms!,fixedRate:'0',commitmentFeeRate:'0'}};
  const e=new AccountingEngine([flat],method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['L']}}:{});
  const advance=(id:string,discount:string,net:string)=>ev('LOAN_DRAW',id,start,{quantity:'100',earnedFee:'0',discountFee:discount,confirmedCash:net});
  const imp=ev('LOAN_IMPAIR','I',start,{amount:'30',...(method==='POOLED_AVERAGE'?{}:{lotReductions:[{lotId:'A',amount:'30'}]})});
  const off=ev('LOAN_CHARGE_OFF','O',start,{quantity:'50',rightElection:'RETAIN_RIGHT',...(method==='POOLED_AVERAGE'?{}:{disposalMethod:method as DisposalMethod}),
    ...(method==='SPECIFIC'?{lotSelections:[{lotId:'B',quantity:'50'}]}:{})});
  e.replay([base[0],base[1],advance('A','0','100'),advance('B','10','90'),imp,{...non,effectiveDate:start},off]);
  const r=bundle(e,start,'100'),d=r.disposalTaxLots[0];
  const expected=method==='POOLED_AVERAGE'?['A','40','120']:method==='FIFO'||method==='LOFO'?['A','35','125']:['B','45','115'];
  assert.deepEqual([d.lotId,d.cost,r.accounting[0].costBasis],expected);assert.equal(r.accounting[0].nav,'19960');
  assert.equal(r.accounting[0].loanFacilities![0].credit!.retainedPrincipal,'50');
});
test('6B1 late default and maturity cap; expiry, duplicate, wrong claim/bucket/portfolio and legal releases',()=>{
  const i={...instrument,maturityDate:end},e=new AccountingEngine([i]);e.replay([...initial,{...notice,effectiveDate:late}, {...non,effectiveDate:late}]);
  const r=row(e,late);assert.equal(r.accruedIncome,'0');assert.equal(r.loanFacilities![0].availableCommitment,'0');
  e.apply({...reversal,effectiveDate:late,rightsExpiryDate:late});
  const recoverFee=ev('LOAN_RECOVERY','recfee',late,{confirmedCash:'1.2',rightItems:[fee('1.2')]});
  e.apply(recoverFee);assert.equal(row(e,late).loanFacilities![0].credit!.feeRecoveries,'1.2');
  const after='2025-04-11',before=structuredClone(e.states);
  for(const invalid of [
    ev('LOAN_RECOVERY','expired',after,{confirmedCash:'2',rightItems:[interest('2')]}),
    ev('LOAN_RECOVERY','dup',late,{confirmedCash:'2',rightItems:[interest('1'),interest('1')]}),
    ev('LOAN_RELEASE_RIGHTS','foreign',after,{rightItems:[{...interest('2'),lotId:'Foreign'}]}),
    {...recoverFee,id:'duplicate'}, {...recoverFee,portfolioId:'other',id:'wrong'},
    ev('LOAN_CURE','latecure',late,{cureScope:'BOTH'}),ev('LOAN_CLOSE','close',late)])
    {assert.throws(()=>e.apply(invalid));assert.deepEqual(e.states,before);}
  e.apply(ev('LOAN_RELEASE_RIGHTS','release_expired',after,{rightItems:[interest('30')]}));
  assert.equal(row(e,after).loanFacilities![0].credit!.retainedInterest,'0');
});
test('6B1 corrected original draw, accrual and charge-off rewrite dependent claim references with durable atomicity',()=>{
  const dir=mkdtempSync(join(tmpdir(),'workout-')),path=join(dir,'book.sqlite');let store=new EventStore(path);
  try{
    store.appendInstruments([instrument]);let service=new AccountingService(store);service.appendEvents(N);
    const get=(knownAt?:string)=>JSON.parse(service.reportJson('bundle',{asOf:late,prices:{},includeJournals:true,knownAt}));
    const old=get(),when='2025-05-01T12:00:00Z';
    service.appendEvents([{...base[2],id:'D2',supersedes:'D',recordedAt:when},{...accrual,id:'a2',supersedes:'accrual',recordedAt:when},
      {...charge,id:'off2',supersedes:'off',recordedAt:when}]);
    const revised=get();assert.equal(revised.accounting[0].nav,'15520');assert.equal(old.accounting[0].nav,get(late+'T23:59:59Z').accounting[0].nav);
    const rights=revised.accounting[0].loanFacilities[0].credit.rights;
    assert.ok(rights.some((r:RightItem)=>r.sourceEventId==='off2'&&r.lotId==='D2'));assert.ok(rights.some((r:RightItem)=>r.accrualEventId==='a2'));
    const stamp=store.revisionToken();assert.throws(()=>service.appendEvents([{...recovery,id:'broken',supersedes:'recover',recordedAt:'2025-05-02T12:00:00Z',confirmedCash:'1999'}]));
    assert.equal(store.revisionToken(),stamp);assert.deepEqual(get(),revised);
    store.close();store=new EventStore(path);service=new AccountingService(store);assert.deepEqual(get(),revised);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('6B1 HTTP rejects mismatched recovery atomically and preserves exact recalculated history after SQLite reopen',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'workout-http-')),path=join(dir,'test.sqlite');
  async function serve(write:boolean) {
    const store=new EventStore(path),server=makeServer(store);
    await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
    const url='http://127.0.0.1:'+String((server.address() as {port:number}).port);
    const post=async(path:string,data:unknown)=>{const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});return {status:r.status,body:await r.json() as any};};
    try{
      if(write){
        assert.equal((await post('/instruments',[instrument,{id:'E',assetClass:'equity',currency:'USD',name:'Other asset'}])).status,201);
        const equity=ev('BUY','eq',start,{instrumentId:'E',quantity:'2',price:'100',settlementDate:start});
        const settle={...ev('SETTLE','s',start,{tradeId:'eq'}),instrumentId:undefined};
        assert.equal((await post('/events',[...base,equity,settle,...N.slice(3,-2)])).status,201);
        const revision=store.revisionToken();assert.equal((await post('/events',[recovery,{...release,rightItems:[principal('5000')]}])).status,400);
        assert.equal(store.revisionToken(),revision);
        assert.equal((await post('/events',[recovery,release])).status,201);
        assert.equal((await post('/events',[{...reversal,rightItems:[]}])).status,400);
        assert.equal((await post('/events',[{...charge,id:'off2',supersedes:'off',recordedAt:'2025-05-10T16:00:00Z'}])).status,201);
      }
      const r=await post('/reports/accounting',{asOf:late,prices:{E:'110'},includeJournals:true});assert.equal(r.status,200);assert.equal(r.body.total.nav,'15540');
      const h=await post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[{date:start,prices:{L:'100',E:'100'}},{date:late,prices:{E:'110'}}]});
      assert.equal(h.status,200);assert.equal(h.body.timeWeightedReturn,'-0.223');return {r:r.body,h:h.body};
    }finally{await new Promise<void>(done=>server.close(()=>done()));store.close();}
  }
  try{const saved=await serve(true);assert.deepEqual(await serve(false),saved);}finally{rmSync(dir,{recursive:true,force:true});}
});
test('6B1 strict component references, timing, capacity and financial confirmation rejection is atomic',async()=>{
  const {planWorkout}=await import('../src/core/loan-workout.js');
  const e=new AccountingEngine([instrument]);e.replay(initial);const before=structuredClone(e.states);
  for(const invalid of [
    {...non,id:'wrong',rightElection:'RETAIN_RIGHT' as const},ev('LOAN_CHARGE_OFF','release_no_status',end,{quantity:'1',rightElection:'RETAIN_RIGHT'}),
    ev('LOAN_DEFAULT_NOTICE','bad',end,{undrawnElection:'UNKNOWN' as never}),{...notice,effectiveDate:'2025-02-01'},
    {...impairment,amount:'6001'}, {...impairment,lotReductions:undefined}, {...impairment,lotReductions:[]},
    {...impairment,lotReductions:[{lotId:'D',amount:'2000'},{lotId:'D',amount:'400'}]},
    {...impairment,lotReductions:[{lotId:'Unknown',amount:'2400'}]}, {...impairment,lotReductions:[{lotId:'D',amount:'6001'}]},
    {...impairment,lotReductions:[{lotId:'D',amount:'1'}]},
    {...reversal,rightElection:undefined},{...reversal,rightsExpiryDate:start},{...reversal,rightElection:'RELEASE_RIGHT' as const,rightsExpiryDate:end},
    ev('DEPOSIT','wrong',end,{amount:'1',rightItems:[]}),
  ]){assert.throws(()=>e.apply(invalid));assert.deepEqual(e.states,before);}
  assert.throws(()=>new AccountingEngine([{...instrument,creditTerms:{...instrument.creditTerms!,other:1} as never}]));
  const noCredit=new AccountingEngine([{...instrument,creditTerms:undefined}]);noCredit.replay(initial);assert.throws(()=>noCredit.apply(non),/profile/);
  assert.throws(()=>planWorkout(e.states.get('P')!,{...notice,effectiveDate:'2024-12-31'},instrument,false,'FIFO',()=>{},true),/before issue/);
  const shorter={...instrument,maturityDate:end};const expired=new AccountingEngine([shorter]);expired.replay(initial);
  assert.throws(()=>expired.apply({...impairment,effectiveDate:late}),/confirmed workout/);
  expired.apply({...non,effectiveDate:late});expired.apply(ev('LOAN_REPAY','part',late,{quantity:'100',confirmedCash:'100'}));
  assert.equal(row(expired,late).cash,'14100');
  e.apply(non);assert.throws(()=>e.apply({...non,id:'again'}),/already/);
  e.apply(reversal);
  for(const invalid of [ev('LOAN_RELEASE_RIGHTS','empty',end,{rightItems:[]}),
    ev('LOAN_RELEASE_RIGHTS','bad',end,{rightItems:[{...fee('1'),extra:'bad'} as never]}),
    ev('LOAN_RELEASE_RIGHTS','wrongBucket',end,{rightItems:[{...fee('1'),lotId:null} as never]}),
    ev('LOAN_RECOVERY','wrongCash',end,{confirmedCash:'2',rightItems:[fee('1')]}),
  ])assert.throws(()=>e.apply(invalid));
});
test('6B1 pooled residual reallocations maintain journal-to-lot equality for chargeoff and repayment',()=>{
  for(const off of [true,false]){
    const e=new AccountingEngine([instrument],{pooledAverageCostBooks:{P:['L']}});
    const legs=[['x','1','0','1'],['y','1','0','1'],['z','4','2','2']].map(([id,quantity,discountFee,confirmedCash])=>
      ev('LOAN_DRAW',id,start,{quantity,discountFee,confirmedCash,earnedFee:'0'}));
    e.replay([...base.slice(0,2),...legs,{...non,effectiveDate:start}]);
    const bad=ev('LOAN_IMPAIR','mistake',start,{amount:'1',lotReductions:[{lotId:'z',amount:'1'}]});
    assert.throws(()=>e.apply(bad),/Pooled/);
    e.apply(off?ev('LOAN_CHARGE_OFF','reduce',start,{quantity:'1',rightElection:'RETAIN_RIGHT'}):ev('LOAN_REPAY','reduce',start,{quantity:'1',confirmedCash:'1'}));
    const s=e.states.get('P')!,r=bundle(e,start,'100');assert.ok(r.basisAdjustments.filter(r=>r.eventId==='reduce').length===2);
    for(const id of ['x','y','z']){
      const amount=s.journals.filter(j=>j.account==='investments'&&j.lotId===id).reduce((d,j)=>d.add(j.debit).sub(j.credit),new D(0));
      assert.equal(amount.toFixed(),s.positions.get('L')!.lots.find(l=>l.id===id)?.cost??'0');
    }
  }
});
test('6B1 oldest unpaid earned slices reverse across closed and partially consumed claims; fee-only reversal',()=>{
  const e=new AccountingEngine([instrument]);e.replay([...initial,ev('LOAN_COLLECT','already',end,{cashInterest:'30',commitmentFee:'0',confirmedCash:'30'})]);
  const feb='2025-02-10',march='2025-03-02';
  e.apply(ev('LOAN_ACCRUE','feb',feb,{confirmedInterest:'10',confirmedCommitmentFee:'0.4'}));
  e.apply(ev('LOAN_ACCRUE','march',march,{confirmedInterest:'20',confirmedCommitmentFee:'0.8'}));
  e.apply({...non,effectiveDate:march});delete e.states.get('P')!.positions.get('L')!.lots[0].income;
  e.apply({...reversal,effectiveDate:march,confirmedInterest:'8',confirmedCommitmentFee:'0'});
  e.apply({...reversal,id:'feeOnly',effectiveDate:march,confirmedInterest:'0',confirmedCommitmentFee:'2.4'});
  e.apply(ev('LOAN_REPAY','retire',march,{quantity:'6000',confirmedCash:'6000'}));
  e.apply({...reversal,id:'after_repay',effectiveDate:march,confirmedInterest:'10',confirmedCommitmentFee:'0'});
  const f=e.states.get('P')!.positions.get('L')!.loanFacility!;
  assert.equal(f.interestDue,'12');
  const w=row(e,march).loanFacilities![0].credit!;
  assert.equal(w.retainedInterest,'18');assert.equal(w.retainedFee,'2.4');
  f.claims.at(-1)!.remaining='0';assert.throws(()=>e.apply({...reversal,id:'inconsistent',effectiveDate:march,confirmedInterest:'1',confirmedCommitmentFee:'0'}),/Inconsistent/);
});
test('6B1 irreversible cancellation records delayed-draw balance and cannot be repeated to reopen capacity',()=>{
  const term={...instrument,loanTerms:{...instrument.loanTerms!,facilityKind:'DELAYED_DRAW_TERM' as const}};
  const e=new AccountingEngine([term]);e.replay([...initial,notice]);
  assert.throws(()=>e.apply({...notice,id:'twice'}));
  e.apply(ev('LOAN_CURE','c',end,{cureScope:'DEFAULT_ONLY'}));
  e.apply({...notice,id:'second'});const w=row(e,end).loanFacilities![0].credit!;
  assert.equal(w.cancellationEventId,'default');assert.equal(w.cancelledUndrawn,'4000');
});
test('6B1 pooled confirmed aggregate impairment permits the exact single-quantum residual redistribution',()=>{
  const i={...instrument,loanTerms:{...instrument.loanTerms!,committedAmount:'5000000000000000'}};
  const e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['L']}});
  const draws=[['A','3022299987812513.36','0.29'],['B','0.01','0.01'],['C','1499678972187664.34','0.29']].map(([id,quantity,confirmedCash])=>
    ev('LOAN_DRAW',id,start,{quantity,confirmedCash,discountFee:new D(quantity).sub(confirmedCash).toFixed(),earnedFee:'0'}));
  e.replay([base[0],base[1],...draws]);
  const before=['0.394331112237044289','0.000000000000000001','0.19566888776295571'];
  const after=['0.387647534063535063','0.000000000000000002','0.192352465936464935'];
  const allocations=['A','B','C'].map((lotId,k)=>({lotId,amount:new D(before[k]).sub(after[k]).toFixed()}));
  const write=ev('LOAN_IMPAIR','I',start,{amount:'0.01',lotReductions:allocations});
  assert.throws(()=>e.apply({...write,lotReductions:allocations.map(r=>({...r,amount:new D(r.amount).abs().toFixed()}))}),/confirmation/);
  e.apply(write);
  const state=e.states.get('P')!,lots=state.positions.get('L')!.lots,adjustments=state.basisAdjustments!.filter(r=>r.eventId==='I');
  assert.deepEqual(lots.map(l=>l.originalCost),['0.29','0.01','0.29']);assert.deepEqual(lots.map(l=>l.cost),after);
  assert.deepEqual(adjustments.map(a=>a.oldCost),before);assert.deepEqual(adjustments.map(a=>a.newCost),after);
  const nat=state.journals.filter(j=>j.eventId==='I');
  assert.deepEqual(nat.filter(j=>j.account==='investments').map(j=>new D(j.debit).sub(j.credit).toFixed()),allocations.map(r=>new D(r.amount).neg().toFixed()));
  assert.equal(nat.filter(j=>j.account==='loan_credit_loss').reduce((s,j)=>s.add(j.debit).sub(j.credit),new D(0)).toFixed(),'0.01');
});
test('6B1 retained legal right remains collectable after cure and maturity even after funded principal disappears',()=>{
  const i={...instrument,loanTerms:{...instrument.loanTerms!,fixedRate:'0',commitmentFeeRate:'0'}};
  const e=new AccountingEngine([i]);e.replay([...base,{...non,effectiveDate:start},{...charge,effectiveDate:start},
    ev('LOAN_CURE','c',end,{cureScope:'ACCRUAL_ONLY'}),ev('LOAN_ACCRUE','through',maturity,{confirmedInterest:'0',confirmedCommitmentFee:'0'}),
    ev('LOAN_RECOVERY','post',late,{rightItems:[principal('100')],confirmedCash:'100'}),
    ev('LOAN_RELEASE_RIGHTS','release',late,{rightItems:[principal('5900')]}),ev('LOAN_CLOSE','close',late)]);
  const r=row(e,late);assert.equal(r.cash,'14100');assert.equal(r.realizedPnl,'-5900');assert.equal(r.nav,'14100');
});
