import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { eventSchema } from '../src/api/schemas.js';
const A:Instrument={id:'A',name:'A',assetClass:'equity',currency:'USD'}, B={...A,id:'B'};
const start='2025-03-04',day10='2025-03-14',end='2025-03-24',fundDate='2025-03-03';
const terms:Instrument={id:'R',name:'repo',assetClass:'repo',repoProfile:'SECURED_REPO_ACT_360_V1',repoSide:'BORROW',currency:'USD',
  principal:'900',fixedRate:'0.036',issueDate:start,maturityDate:end,collateralInstrumentId:'A',collateralQuantity:'100'};
const prices={A:'10',B:'9'};
function e(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields};
}
const loan={instrumentId:'R',contractId:'C'};
function prepare(side:'BORROW'|'LEND',options:{settlementProfile?:AccountingEvent['settlementProfile'];capital?:string;instrument?:Instrument}={}){
  const instrument={...terms,...options.instrument,repoSide:side};
  const instruments=[A,B,instrument];
  const engine=new AccountingEngine(instruments,{financingAudit:true});
  const events=[e('fund','DEPOSIT',fundDate,{amount:options.capital??(side==='BORROW'?'2900':'2000')})];
  if(side==='BORROW')for(const [instrumentId,price] of [['A','10'],['B','9']]){
    events.push(e('buy'+instrumentId,'BUY',fundDate,{instrumentId,quantity:'100',price,settlementDate:fundDate}),
      e('settle'+instrumentId,'SETTLE',fundDate,{tradeId:'buy'+instrumentId}));
  }
  const settlementProfile=options.settlementProfile??'GROSS_V1';
  events.push(e('open','REPO_FINANCE_OPEN',start,{...loan,allocationId:'first',counterpartyId:'bank',haircut:'0.1',
    fundingProfile:'PREFUNDED_ONLY',settlementProfile,settlementDate:start,...(side==='BORROW'?{lotId:'buyA'}:{})}));
  engine.replay(events);
  function apply(event:AccountingEvent){assert.ok(eventSchema.safeParse(event).success);engine.apply(event);events.push(event)}
  const snapshot=(date:string)=>reportBundle(engine.states.values(),engine.instruments,engine.modules,prices,date,{includeFinancing:true}).accounting[0];
  const sub=()=>apply(e('sub','REPO_SUBSTITUTE',day10,{...loan,allocationId:'first',targetAllocationId:'second',newCollateralInstrumentId:'B',newCollateralQuantity:'100',...(side==='BORROW'?{lotId:'buyB'}:{})}));
  const margin=()=>{
    apply(e('call','REPO_MARGIN_CALL',day10,{...loan,callId:'margin-call',collateralMark:'9',amount:'90.9'}));
    apply(e('post','REPO_MARGIN_TRANSFER',day10,{...loan,callId:'margin-call',allocationId:'margin',amount:'90.9'}));
  };
  const close=(amount:string,date=end)=>apply(e('close','REPO_TERMINATE',date,{...loan,settlementDate:date,settlementProfile,amount}));
  return {instruments,engine,events,apply,snapshot,sub,margin,close};
}
test('B09 and B10 repo principal, substitutions, restrictions, interest and cash margin are independently conserved',()=>{
  for(const side of ['BORROW','LEND'] as const){
    const b=prepare(side);b.sub();b.margin();
    const asOf=b.snapshot(day10),later=b.snapshot(end);
    const v=later.financing!.repoValues[0];
    assert.deepEqual([v.exposure,v.cashMargin,v.haircutValue,v.requiredMargin,v.marginDeficiency],['901.8','90.9','810','91.8','0.9']);
    if(side==='BORROW'){
      assert.deepEqual([asOf.cash,asOf.receivable,asOf.payable,asOf.nav],['1809.1','90.9','900.9','2899.1']);
      assert.throws(()=>b.engine.apply(e('sell','SELL',day10,{instrumentId:'B',quantity:'1',price:'9',settlementDate:day10})),/loaned or pledged/);
    }else assert.deepEqual([asOf.cash,asOf.receivable,asOf.payable,asOf.nav],['1190.9','900.9','90.9','2000.9']);
    assert.equal(asOf.financing!.reconciliation!.navCapitalPlusPnl.residual,'0');
    b.close('901.8');
    const final=b.snapshot(end);
    assert.deepEqual([final.cash,final.nav,final.income,final.financing!.repoValues[0].status],side==='BORROW'?['998.2','2898.2','-1.8','CLOSED']:['2001.8','2001.8','1.8','CLOSED']);
    const history=ledgerHistory(b.instruments,b.events,{flowTiming:'end-of-day',checkpoints:[{date:start,prices},{date:day10,prices},{date:end,prices}]});
    assert.equal(history.periods[0].pnlComponents.netAccruedIncome,side==='BORROW'?'-0.9':'0.9');
  }
});
test('B11 negative rate with same-contract settlement and amended principal use exact principal-day timeline',()=>{
  const b=prepare('BORROW',{instrument:{...terms,principal:'400',fixedRate:'-0.036'},settlementProfile:'SIMULTANEOUS_SAME_CONTRACT_V1'});
  const mark=b.snapshot(day10);assert.equal(mark.financing!.repoInterestReceivables,'0.4');
  b.close('399.6',day10);assert.equal(b.snapshot(day10).income,'0.4');
  const a=prepare('LEND');a.apply(e('amend','REPO_PRINCIPAL_AMEND',day10,{...loan,newPrincipal:'600'}));
  assert.equal(a.snapshot(end).financing!.repoInterestReceivables,'1.5');a.close('601.5');assert.equal(a.snapshot(end).nav,'2001.5');
});
test('gross termination cannot use pending margin refund; same-contract simultaneous settlement can',()=>{
  for(const settlementProfile of ['GROSS_V1','SIMULTANEOUS_SAME_CONTRACT_V1'] as const){
    const b=prepare('BORROW',{capital:'1902',settlementProfile});b.sub();b.margin();
    assert.equal(b.snapshot(end).cash,'811.1');
    if(settlementProfile==='GROSS_V1'){
      const before=structuredClone(b.engine.states);assert.throws(()=>b.close('901.8'),/gross repo/);assert.deepEqual(b.engine.states,before);
    }else{b.close('901.8');assert.equal(b.snapshot(end).cash,'0.2')}
  }
});
test('repo invalid amendments, pledges, substitutions, margin overdraws and wrong close terms are atomic',()=>{
  const b=prepare('BORROW');
  const call=e('call','REPO_MARGIN_CALL',day10,{...loan,callId:'margin',amount:'90.9',collateralMark:'9'});
  const x=(type:AccountingEvent['type'],fields:Partial<AccountingEvent>={})=>e('bad',type,day10,{...loan,...fields});
  function rejects(event:AccountingEvent,reason:RegExp){
    const before=structuredClone(b.engine.states);assert.throws(()=>b.engine.apply(event),reason);assert.deepEqual(b.engine.states,before);
  }
  rejects(x('REPO_SUBSTITUTE',{contractId:'',allocationId:'first'}),/identifier/);
  rejects(x('REPO_SUBSTITUTE',{price:'8'}),/Unsupported/);rejects(x('REPO_PRINCIPAL_AMEND',{instrumentId:'A',newPrincipal:'1'}),/terms required/);
  rejects(x('REPO_PRINCIPAL_AMEND',{contractId:'other',newPrincipal:'1'}),/unknown/);
  rejects(x('REPO_PRINCIPAL_AMEND',{newPrincipal:'900'}),/change/);
  rejects(x('REPO_SUBSTITUTE',{allocationId:'bad'}),/active named/);
  const sub=x('REPO_SUBSTITUTE',{allocationId:'first',targetAllocationId:'second',newCollateralInstrumentId:'B',newCollateralQuantity:'100',lotId:'buyB'});
  rejects({...sub,targetAllocationId:'first'},/Duplicate collateral/);rejects({...sub,newCollateralInstrumentId:'R'},/equity collateral/);
  rejects({...sub,lotId:'unknown'},/owned settled/);rejects({...sub,newCollateralQuantity:'101'},/exceeds available/);
  rejects(x('REPO_FINANCE_OPEN',{counterpartyId:'b',settlementDate:day10,allocationId:'dupe',haircut:'0',fundingProfile:'PREFUNDED_ONLY',settlementProfile:'GROSS_V1'}),/opening terms/);
  b.sub();rejects({...call,amount:'91'},/Call must match/);b.apply(call);rejects({...call,id:'second-call'},/Outstanding or duplicate/);
  const m=x('REPO_MARGIN_TRANSFER',{allocationId:'cash',callId:'margin',amount:'90.91'});rejects(m,/Unapproved/);
  b.apply({...m,id:'post',amount:'90.9'});rejects(x('REPO_MARGIN_RELEASE',{allocationId:'unknown',amount:'10'}),/Unknown cash margin/);
  rejects(x('REPO_MARGIN_RELEASE',{allocationId:'cash',amount:'91'}),/exceeds collateral/);
  b.apply(e('partial','REPO_MARGIN_RELEASE',day10,{...loan,allocationId:'cash',amount:'20'}));
  assert.equal(b.snapshot(day10).financing!.repoValues[0].cashMargin,'70.9');
  rejects(x('REPO_TERMINATE',{settlementDate:day10,settlementProfile:'GROSS_V1',amount:'900'}),/Incorrect agreed/);
  assert.throws(()=>b.snapshot('2025-03-25'),/accrual interval/);
  assert.throws(()=>prepare('LEND',{capital:'899'}),/Insufficient unrestricted/);
  const rev=prepare('LEND');assert.throws(()=>rev.engine.apply({...sub,lotId:'foreign'}),/memorandum/);
  const instrument:Instrument={...terms,id:'R2'},eng=new AccountingEngine([A,B,instrument]);
  for(const extra of [{settlementProfile:undefined},{settlementProfile:'GROSS_V1' as const,haircut:'1'}]){
    assert.throws(()=>eng.apply(e('bad','REPO_FINANCE_OPEN',start,{...loan,instrumentId:'R2',lotId:'buyA',allocationId:'release',counterpartyId:'b',fundingProfile:'PREFUNDED_ONLY',haircut:'0',settlementDate:start,...extra})),/opening terms|haircut/);
  }
});
test('old aggregate collateral reservation and pending purchase cannot secure a second named contract',()=>{
  const legacy:Instrument={...terms,id:'old',name:'legacy',repoProfile:undefined};delete legacy.repoProfile;
  const eng=new AccountingEngine([A,B,terms,legacy]);const prior=prepare('BORROW').events.slice(0,-1);
  eng.replay([...prior,e('legacy','REPO_OPEN',start,{instrumentId:'old'})]);
  const lend=e('l','LEND_OPEN',start,{instrumentId:'A',contractId:'L',counterpartyId:'c',quantity:'1',allocationId:'l',lotId:'buyA',fundingProfile:'PREFUNDED_ONLY',settlementDate:start});
  assert.throws(()=>eng.apply(lend),/settled unencumbered/);
  const open=e('named','REPO_FINANCE_OPEN',start,{...loan,allocationId:'A',lotId:'buyA',counterpartyId:'bank',haircut:'0',fundingProfile:'PREFUNDED_ONLY',settlementProfile:'GROSS_V1',settlementDate:start});
  assert.throws(()=>eng.apply(open),/owned settled/);
  const pending=new AccountingEngine([A,B,terms]);pending.replay(prior.filter(e=>e.id!=='settleA'));
  assert.throws(()=>pending.apply(open),/owned settled/);
  const b=prepare('BORROW');b.sub();
  b.apply(e('first','REPO_MARGIN_CALL',day10,{...loan,callId:'one',collateralMark:'9',amount:'90.9'}));
  assert.throws(()=>b.apply(e('other','REPO_MARGIN_CALL',day10,{...loan,callId:'two',collateralMark:'9',amount:'90.9'})),/Outstanding/);
  b.apply(e('deliver','REPO_MARGIN_TRANSFER',day10,{...loan,callId:'one',allocationId:'margin',amount:'90.9'}));
  b.apply(e('later','REPO_MARGIN_CALL',end,{...loan,callId:'two',collateralMark:'9',amount:'0.9'}));
});
