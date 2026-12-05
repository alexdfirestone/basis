import assert from 'node:assert/strict';
import test from 'node:test';
import {D} from '../src/core/money.js';
import type {AccountingEvent, Instrument} from '../src/core/types.js';
import {ledgerHistory, type LedgerHistoryInput} from '../src/reports/ledger-history.js';
import {IncrementalLedgerHistory} from '../src/reports/incremental-history.js';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';

const equity:Instrument={id:'E',assetClass:'equity',currency:'USD',name:'Flow timing test equity'};
const day=(n:number)=>`2025-01-${String(n).padStart(2,'0')}`;
const event=(id:string,type:AccountingEvent['type'],date:number,fields:Partial<AccountingEvent>={}):AccountingEvent=>({
  id,type,portfolioId:'P',effectiveDate:day(date),recordedAt:day(date)+'T12:00:00Z',...fields,
});
const initial=[event('capital','DEPOSIT',1,{amount:'100'}),
  event('buy','BUY',1,{instrumentId:'E',quantity:'5',price:'10',settlementDate:day(1)}),
  event('settle','SETTLE',1,{tradeId:'buy'})];
const events=[...initial,event('deposit','DEPOSIT',2,{amount:'50'}),event('withdraw','WITHDRAWAL',3,{amount:'20'})];
const checkpoints=[{date:day(1),prices:{E:'10'}},{date:day(2),prices:{E:'12'}},{date:day(3),prices:{E:'14'}}];
const beginning:LedgerHistoryInput={flowTiming:'beginning-of-day',checkpoints};
const near=(actual:string,expected:InstanceType<typeof D>)=>assert(new D(actual).sub(expected).abs().lt('1e-45'),actual);

test('beginning-of-day flows adjust invested capital and retain exact linked attribution',()=>{
  const result=ledgerHistory([equity],events,beginning);
  assert.deepEqual(result.snapshots.map(s=>s.nav),['100','160','150']);
  assert.deepEqual(result.periods.map(p=>p.externalFlowAtStart),['50','-20']);
  assert.deepEqual(result.periods.map(p=>p.externalFlowAtEnd),['0','0']);
  assert.deepEqual(result.periods.map(p=>p.returnCapitalBase),['150','140']);
  assert.deepEqual(result.periods.map(p=>p.pnl),['10','10']);
  near(result.periods[0].periodReturn,new D(1).div(15));
  near(result.periods[1].periodReturn,new D(1).div(14));
  // (160 / 150) * (150 / 140) - 1 = 1 / 7.
  near(result.timeWeightedReturn,new D(1).div(7));
  assert.equal(result.periods.at(-1)!.linkedTwr,result.timeWeightedReturn);
  assert.equal(Object.values(result.linkedContributions).reduce((s,v)=>s.add(v),new D(0)).toFixed(),result.timeWeightedReturn);
  for(const p of result.periods)assert.equal(Object.values(p.returnContributions).reduce((s,v)=>s.add(v),new D(0)).toFixed(),p.periodReturn);
});

test('existing end-of-day output retains its original denominator and field shape',()=>{
  const result=ledgerHistory([equity],events,{...beginning,flowTiming:'end-of-day'});
  assert.deepEqual(result.periods.map(p=>p.externalFlowAtEnd),['50','-20']);
  assert.equal(result.timeWeightedReturn,'0.16875');
  for(const p of result.periods){assert(!Object.hasOwn(p,'externalFlowAtStart'));assert(!Object.hasOwn(p,'returnCapitalBase'));}
});

test('beginning flow timing requires proper event order and an immediately preceding close',()=>{
  const dividend=event('income','DIVIDEND',2,{instrumentId:'E',amount:'5'});
  assert.throws(()=>ledgerHistory([equity],[...initial,dividend,events[3]],beginning),/Beginning-of-day.*follows an economic event/);
  assert.doesNotThrow(()=>ledgerHistory([equity],[...initial,events[3],dividend],beginning));
  assert.throws(()=>ledgerHistory([equity],[...initial,events[3],dividend],{...beginning,flowTiming:'end-of-day'}),/End-of-day.*precedes an economic event/);
  assert.throws(()=>ledgerHistory([equity],[...initial,event('late','DEPOSIT',3,{amount:'50'})],
    {...beginning,checkpoints:[checkpoints[0],checkpoints[2]]}),/previous-calendar-day closing checkpoint/);
  assert.throws(()=>ledgerHistory([equity],events,{...beginning,checkpoints:[checkpoints[0],checkpoints[2]]}),/flow.*closing checkpoint/);
});

test('start-of-day withdrawals cannot exhaust return capital or overspend settled cash',()=>{
  const request:LedgerHistoryInput={flowTiming:'beginning-of-day',checkpoints:[{date:day(1),prices:{}},{date:day(2),prices:{}}]};
  assert.throws(()=>ledgerHistory([],[event('cash','DEPOSIT',1,{amount:'100'}),event('all','WITHDRAWAL',2,{amount:'100'})],request),
    /Positive capital after beginning-of-day external flows/);
  assert.throws(()=>ledgerHistory([],[event('cash','DEPOSIT',1,{amount:'100'}),event('too-much','WITHDRAWAL',2,{amount:'101'})],request),
    /Insufficient cash/);
});

test('cached and selected history relinks valuations when only flow timing changes',()=>{
  const all=[...events,event('other','DEPOSIT',1,{portfolioId:'Q',amount:'1000'})];
  const cache=new IncrementalLedgerHistory({checkpointStride:1,bookValuationReuse:true});
  const end={...beginning,flowTiming:'end-of-day' as const};
  let reused=false;
  for(const request of [end,beginning,{...beginning,portfolioIds:['P']},{...beginning,portfolioIds:['P']},end]) {
    assert.deepEqual(cache.project([equity],all,request),ledgerHistory([equity],all,request));
    reused ||= cache.stats.reusedSnapshots>0;
  }
  assert(reused);
});

test('beginning-of-day money-weighted cash flow export retains real flow amounts and dates',()=>{
  const result=ledgerHistory([equity],events,{...beginning,xirrBracket:[0,1e15]});
  assert.deepEqual(result.moneyWeighted!.flows,[{date:day(1),amount:'-100'},{date:day(2),amount:'-50'},{date:day(3),amount:'170'}]);
});

test('an opening custody balance is not a period contribution or new earned income',()=>{
  const opening:AccountingEvent={id:'opening',type:'OPENING_CUSTODY',portfolioId:'P',effectiveDate:'2024-12-31',recordedAt:'2024-12-31T23:00:00Z',
    openingCustody:{currency:'USD',cash:'50',sourceRef:'fixture:opening',lots:[{
      instrumentId:'E',lotId:'opening-lot',acquiredDate:'2024-01-01',originalQuantity:'5',quantity:'5',originalCost:'50',cost:'50',sourceRef:'fixture:lot',
    }]}};
  const request:LedgerHistoryInput={flowTiming:'beginning-of-day',checkpoints:[{date:'2024-12-31',prices:{E:'10'}},{date:day(1),prices:{E:'12'}}]};
  const result=ledgerHistory([equity],[opening,event('cash','DEPOSIT',1,{amount:'50'})],request);
  assert.deepEqual(result.snapshots.map(s=>s.contributedCapital),['0','50']);
  assert.deepEqual(result.snapshots.map(s=>s.cumulativePnl.recognizedIncome),['0','0']);
  assert.equal(result.periods[0].externalFlowAtStart,'50');
  assert.equal(result.periods[0].pnl,'10');
  near(result.timeWeightedReturn,new D(1).div(15));
  const cache=new IncrementalLedgerHistory({checkpointStride:1});
  assert.deepEqual(cache.project([equity],[opening,event('cash','DEPOSIT',1,{amount:'50'})],request),result);
  assert.deepEqual(cache.project([equity],[opening,event('cash','DEPOSIT',1,{amount:'50'})],request),result);
});

test('custody bond lots allocate rounded accrued interest without a negative final remainder',()=>{
  const bond:Instrument={id:'B',name:'Coupon bond',assetClass:'bond',currency:'USD',faceValue:'100',couponRate:'0.06',couponFrequency:2,
    issueDate:'2024-09-30',maturityDate:'2026-09-30',dayCount:'ACT/ACT ICMA'};
  const opening:AccountingEvent={id:'opening-bond',type:'OPENING_CUSTODY',portfolioId:'P',effectiveDate:'2024-12-31',recordedAt:'2024-12-31T23:00:00Z',
    openingCustody:{currency:'USD',cash:'0',sourceRef:'fixture:bond-opening',lots:[
      {instrumentId:'B',lotId:'large',acquiredDate:'2024-09-30',originalQuantity:'99.9999',quantity:'99.9999',originalCost:'9999.99',cost:'9999.99',accruedCost:'151.65',originalAccruedCost:'0',sourceRef:'fixture:large'},
      {instrumentId:'B',lotId:'tiny',acquiredDate:'2024-10-01',originalQuantity:'0.0001',quantity:'0.0001',originalCost:'0.01',cost:'0.01',accruedCost:'0',originalAccruedCost:'0',sourceRef:'fixture:tiny'},
    ]}};
  const engine=new AccountingEngine([bond]);engine.replay([opening]);
  const result=reportBundle(engine.states.values(),engine.instruments,engine.modules,{B:'100'},'2025-01-03');
  assert.equal(result.accounting[0].accruedIncome,'156.59');
  assert.deepEqual(result.openTaxLots.map(l=>[l.lotId,l.accruedMarketValue,l.openingSourceRef]),
    [['large','156.59','fixture:large'],['tiny','0','fixture:tiny']]);
  assert(result.lotReconciliation[0].reconciled);
});

test('prior-close equity and fund entitlements permit beginning-of-day cash flows',()=>{
  for(const assetClass of ['equity','fund'] as const){
    const instrument:Instrument={id:'E',name:'Income instrument',currency:'USD',assetClass};
    const opening:AccountingEvent={id:'opening',type:'OPENING_CUSTODY',portfolioId:'P',effectiveDate:'2024-12-31',recordedAt:'2024-12-31T23:00:00Z',
      openingCustody:{currency:'USD',cash:'50',sourceRef:'fixture:opening',lots:[{
        instrumentId:'E',lotId:'opening-lot',acquiredDate:'2024-01-01',originalQuantity:'5',quantity:'5',originalCost:'50',cost:'50',sourceRef:'fixture:lot',
      }]}};
    const income=event('ex',assetClass==='equity'?'EQUITY_DIVIDEND_EX':'FUND_DISTRIBUTION',1,
      {instrumentId:'E',ordinaryPerShare:'1',payDate:day(3),...(assetClass==='fund'?{capitalGainPerShare:'0',returnOfCapitalPerShare:'0'}:{})});
    const request:LedgerHistoryInput={flowTiming:'beginning-of-day',checkpoints:[{date:'2024-12-31',prices:{E:'10'}},{date:day(1),prices:{E:'10'}}]};
    const rows=[opening,event('start-flow','DEPOSIT',1,{amount:'50'}),income];
    const result=ledgerHistory([instrument],rows,request);
    assert.equal(result.snapshots[1].nav,'155');
    assert.equal(result.periods[0].pnl,'5');
    near(result.timeWeightedReturn,new D(1).div(30));
    const cache=new IncrementalLedgerHistory({checkpointStride:1});
    assert.deepEqual(cache.project([instrument],rows,request),result);
    assert.deepEqual(cache.project([instrument],rows,request),result);
  }
});
