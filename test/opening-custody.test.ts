import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine, selectEvents } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { D } from '../src/core/money.js';
import { eventSchema } from '../src/api/schemas.js';

const instrument:Instrument={id:'EQ',name:'Equity',currency:'USD',assetClass:'equity'};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T18:00:00Z',...fields};
}
function opening(){
  return event('statement','OPENING_CUSTODY','2024-12-31',{openingCustody:{
    currency:'USD',cash:'100',sourceRef:'statement/123',lots:[{instrumentId:'EQ',lotId:'B',acquiredDate:'2023-03-02',
      originalQuantity:'5',quantity:'5',originalCost:'12',cost:'12',sourceRef:'row/1'},
    {instrumentId:'EQ',lotId:'A',acquiredDate:'2023-03-01',originalQuantity:'10',quantity:'2',originalCost:'20',cost:'4',sourceRef:'row/2'}],
  }});
}

test('opening equity, dated lot lineage, prior-close entitlement and payment survive replay',()=>{
  const ex=event('ex','EQUITY_DIVIDEND_EX','2025-01-02',{instrumentId:'EQ',ordinaryPerShare:'1',payDate:'2025-01-07'});
  const sell=event('sell','SELL','2025-01-02',{instrumentId:'EQ',quantity:'2',price:'3',settlementDate:'2025-01-03'});
  const payment=event('pay','EQUITY_DIVIDEND_PAYMENT','2025-01-07',{instrumentId:'EQ',declarationId:'ex'});
  const events=[opening(),sell,ex,payment];
  assert.ok(events.every(e=>eventSchema.safeParse(e).success));
  const engine=new AccountingEngine([instrument]);
  engine.replay(events,{asOf:'2025-01-02'});
  let state=engine.states.get('P')!;
  assert.equal(state.openingEquity,'116');assert.equal(state.contributedCapital,'0');assert.equal(state.cash,'100');
  assert.equal(state.distributions!.get('ex')!.amount,'7');assert.equal(state.income,'7');
  assert.equal(state.disposals![0].buyEventId,'statement');assert.equal(state.disposals![0].lotId,'A');
  assert.equal(state.positions.get('EQ')!.lots.at(-1)!.openingSourceRef,'row/1');
  engine.replay(events);state=engine.states.get('P')!;
  assert.equal(state.cash,'107');assert.equal(state.receivable,'6');assert.equal(state.distributions!.size,0);
  assert.equal(state.journals.filter(j=>j.account==='opening_equity').at(0)?.credit,'116');
  assert.ok(state.journals.reduce((sum,row)=>sum.add(row.debit).sub(row.credit),new D(0)).isZero());
  engine.replay(events,{knownAt:'2024-12-30T23:59:59Z'});assert.equal(engine.states.size,0);
});

test('opening validation rejects incomplete or ambiguous statements atomically',()=>{
  for(const modify of [
    (e:AccountingEvent)=>{e.openingCustody!.lots[0].lotId='A'},
    (e:AccountingEvent)=>{e.openingCustody!.lots[0].acquiredDate='2025-01-01'},
    (e:AccountingEvent)=>{e.openingCustody!.lots[0].quantity='6'},
    (e:AccountingEvent)=>{e.openingCustody!.lots[0].accruedCost='2'},
    (e:AccountingEvent)=>{e.openingCustody!.lots[0].instrumentId='unknown'},
    (e:AccountingEvent)=>{Object.assign(e.openingCustody!,{receivable:'3'})},
  ]){
    const engine=new AccountingEngine([instrument]),e=opening();modify(e);
    assert.throws(()=>engine.apply(e));assert.equal(engine.states.size,0);
  }
  const e=opening(),selected=selectEvents([e]);e.openingCustody!.lots[0].cost='9';
  assert.equal(selected[0].openingCustody!.lots[0].cost,'12');
  const engine=new AccountingEngine([instrument]);engine.apply(opening());
  assert.throws(()=>engine.apply({...opening(),id:'second'}),/first portfolio event/);
  assert.throws(()=>engine.apply(event('B','BUY','2025-01-01',{instrumentId:'EQ',quantity:'1',price:'5',settlementDate:'2025-01-01'})),/collision/);
});

test('opening bond accrued carrying amount is recovered separately from current income',()=>{
  const bond:Instrument={id:'B',assetClass:'bond',name:'Plain bond',currency:'USD',faceValue:'100',
    couponRate:'0.06',couponFrequency:2,issueDate:'2023-03-31',maturityDate:'2026-03-31',dayCount:'ACT/ACT ICMA',schedule:{endOfMonth:true}};
  const e=opening();e.openingCustody!.lots=[{instrumentId:'B',lotId:'old',acquiredDate:'2023-04-01',
    originalQuantity:'100',quantity:'100',originalCost:'10000',cost:'10000',accruedCost:'151.65',originalAccruedCost:'0',sourceRef:'custody/lot'}];
  const engine=new AccountingEngine([bond]);
  engine.replay([e,event('coupon','COUPON','2025-03-31',{instrumentId:'B',amount:'300'})]);
  const state=engine.states.get('P')!;
  assert.equal(state.cash,'400');assert.equal(state.income,'148.35');assert.equal(state.purchasedAccrued,'0');
  assert.equal(state.lotIncome![0].recoveredAccrued,'151.65');
  assert.equal(state.positions.get('B')!.lots[0].originalAccruedCost,'0');
});

test('statement revisions respect knownAt and imported lot IDs remain stable across other revisions',()=>{
  const old=opening(),revised=opening();
  Object.assign(revised,{id:'revised',supersedes:'statement',recordedAt:'2025-01-03T09:00:00Z'});
  revised.openingCustody!.cash='110';
  const other=event('A','DEPOSIT','2025-01-01',{portfolioId:'other',amount:'5'});
  const correction={...other,id:'A-restated',supersedes:'A',amount:'7',recordedAt:'2025-01-03T10:00:00Z'};
  const sell=event('dispose','SELL','2025-01-02',{instrumentId:'EQ',quantity:'1',price:'4',settlementDate:'2025-01-03',
    disposalMethod:'SPECIFIC',lotSelections:[{lotId:'A',quantity:'1'}]});
  const log=[old,revised,other,correction,sell],engine=new AccountingEngine([instrument]);
  engine.replay(log,{knownAt:'2025-01-02T23:59:59Z'});assert.equal(engine.states.get('P')!.cash,'100');
  engine.replay(log);const state=engine.states.get('P')!;
  assert.equal(state.cash,'110');assert.equal(state.disposals![0].buyEventId,'revised');
  assert.equal(state.disposals![0].lotId,'A');
});

test('custody HIFO includes remaining acquisition fees when ranking current per-share basis',()=>{
  const events=[opening(),
    event('C','BUY','2025-01-01',{instrumentId:'EQ',quantity:'1',price:'2',fee:'1',settlementDate:'2025-01-02'}),
    event('sale','SELL','2025-01-03',{instrumentId:'EQ',quantity:'1',price:'5',disposalMethod:'HIFO',settlementDate:'2025-01-06'})];
  const engine=new AccountingEngine([instrument]);engine.replay(events);
  const sale=engine.states.get('P')!.disposals![0];
  assert.equal(sale.lotId,'C');assert.equal(sale.cost,'2');assert.equal(sale.acquisitionFees,'1');
});

test('closing statement excludes same-day activity and corrections that overlap the close',()=>{
  const date='2024-12-31';
  const cash=event('cash','DEPOSIT',date,{amount:'7'});
  const buy=event('buy','BUY',date,{instrumentId:'EQ',quantity:'1',price:'3',settlementDate:'2025-01-02'});
  const ex=event('ex','EQUITY_DIVIDEND_EX',date,{instrumentId:'EQ',ordinaryPerShare:'1',payDate:'2025-01-03'});
  for(const overlap of [cash,buy,ex]){
    const engine=new AccountingEngine([instrument]);
    engine.apply(opening());assert.throws(()=>engine.apply(overlap));assert.equal(engine.states.get('P')!.cash,'100');
    for(const log of [[opening(),overlap],[overlap,opening()]])assert.throws(()=>engine.replay(log));
  }
  const later={...cash,effectiveDate:'2025-01-01',recordedAt:'2025-01-01T18:00:00Z'};
  const revised={...cash,id:'cash-revised',supersedes:'cash',recordedAt:'2025-01-02T18:00:00Z'};
  const log=[opening(),later,revised],engine=new AccountingEngine([instrument]);
  engine.replay(log,{knownAt:later.recordedAt});assert.equal(engine.states.get('P')!.cash,'107');
  assert.throws(()=>engine.replay(log),/statement close/);assert.equal(engine.states.get('P')!.cash,'107');
  engine.replay([opening(),{...cash,portfolioId:'separate'}]);assert.equal(engine.states.get('separate')!.cash,'7');
});
