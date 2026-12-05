import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { IncrementalLedgerHistory } from '../src/reports/incremental-history.js';

const date=(day:number)=>'2025-01-0'+day;
const event=(id:string,type:AccountingEvent['type'],day:number,data:Partial<AccountingEvent>):AccountingEvent=>({
  id,type,portfolioId:'P',effectiveDate:date(day),recordedAt:date(day)+'T12:00:00Z',...data,
});
const catalog:Instrument[]=[{id:'F',assetClass:'fund',currency:'EUR',name:'Foreign fund'}];
const source=[
  event('p-capital','DEPOSIT',1,{currency:'EUR',amount:'500',fxRate:'1.1'}),
  event('q-capital','DEPOSIT',1,{portfolioId:'Q',amount:'100'}),
  event('buy','BUY',1,{instrumentId:'F',quantity:'20',price:'10',fxRate:'1.2',settlementDate:date(2)}),
  event('settle','SETTLE',2,{tradeId:'buy',fxRate:'1.3'}),
  event('declare','FUND_DISTRIBUTION',3,{instrumentId:'F',ordinaryPerShare:'0.5',capitalGainPerShare:'0',returnOfCapitalPerShare:'2',payDate:date(4),fxRate:'1.5'}),
  event('pay','FUND_DISTRIBUTION_PAYMENT',4,{instrumentId:'F',declarationId:'declare',confirmedGrossAmount:'50',election:{kind:'REINVEST',sharesIssued:'2',price:'20'},fxRate:'1.6'}),
];
const input={flowTiming:'end-of-day' as const,checkpoints:['1.2','1.3','1.55','1.6'].map((fx,k)=>({date:date(k+1),prices:{F:'12','FX:EUR':fx}}))};
const options={pooledAverageCostBooks:{P:['F']}};

test('foreign checkpoints detach receivables, restore pooled basis, and reprice or revise independently',()=>{
  const history=new IncrementalLedgerHistory({checkpointStride:1,maxCheckpoints:8});
  const first=history.project(catalog,source,input,options);
  assert.equal(first.snapshots.at(-1)!.nav,'1018.4');
  assert.equal(history.stats.fallback,false);
  assert.equal(history.stats.checkpointCount,4);
  const declaration=first.snapshots[2].portfolios.find(row=>row.portfolioId==='P')!;
  assert.equal(declaration.pendingCurrencyBalances![0].bookAmount,'75');
  declaration.pendingCurrencyBalances![0].bookAmount='9999';
  declaration.currencyCash![0].quantity='0';

  const changed=[...source,{...source.at(-1)!,id:'pay-amended',supersedes:'pay',recordedAt:'2025-02-01T12:00:00Z',
    election:{kind:'REINVEST' as const,sharesIssued:'2',price:'19'},fxRate:'1.7'}];
  const result=history.project(catalog,changed,input,options);
  assert.equal(JSON.stringify(result),JSON.stringify(ledgerHistory(catalog,changed,input,options)));
  assert.equal(history.stats.reusedSnapshots,3);assert.equal(history.stats.restoredDate,date(3));assert.equal(history.stats.replayedEvents,1);
  const p=result.snapshots.at(-1)!.portfolios.find(row=>row.portfolioId==='P')!;
  assert.equal(p.nav,'921.6');assert.equal(p.realizedPnl,'42');assert.equal(p.costBasis,'256.6');assert.equal(p.cash,'499.2');

  const subset={...input,portfolioIds:['P']};
  assert.equal(history.project(catalog,changed,subset,options).snapshots.at(-1)!.nav,'921.6');
  assert.equal(history.stats.subsetSnapshots,4);
  const historical={...input,knownAt:'2025-01-31T00:00:00Z'};
  assert.equal(history.project(catalog,changed,historical,options).snapshots.at(-1)!.nav,'1018.4');

  const repriced=structuredClone(input);repriced.checkpoints[0].prices['FX:EUR']='1.25';
  const marked=history.project(catalog,changed,repriced,options);
  assert.deepEqual(marked,ledgerHistory(catalog,changed,repriced,options));
  assert.equal(marked.snapshots[0].nav,'775');assert.equal(marked.snapshots[0].portfolios.find(row=>row.portfolioId==='P')!.unsettledFxUnrealized,'-10');
  assert.equal(history.stats.replayedEvents,0);
});

test('foreign checkpoint admission preserves bounds and uncovered-source validation',()=>{
  const bounded=new IncrementalLedgerHistory({maxBytes:1});
  assert.deepEqual(bounded.project(catalog,source,input,options),ledgerHistory(catalog,source,input,options));
  assert.equal(bounded.stats.fallback,true);assert.equal(bounded.stats.retainedBytes,0);
  const h=new IncrementalLedgerHistory({checkpointStride:1});
  h.project(catalog,source,input,options);
  const invalid=[...source,event('bad','WITHDRAWAL',4,{portfolioId:'Q',amount:'101'})];
  assert.throws(()=>h.project(catalog,invalid,{...input,portfolioIds:['P']},options),/Insufficient/);
  assert.deepEqual(h.project(catalog,source,input,options),ledgerHistory(catalog,source,input,options));
});

test('a restored closed equity position retains its local sale receivable until settlement',()=>{
  const equity:Instrument={id:'E',assetClass:'equity',currency:'EUR',name:'Foreign equity'};
  const events=[
    event('fund','DEPOSIT',1,{currency:'EUR',amount:'100',fxRate:'1'}),
    event('buy','BUY',1,{instrumentId:'E',quantity:'1',price:'100',fxRate:'1',settlementDate:date(1)}),
    event('settle-buy','SETTLE',1,{tradeId:'buy',fxRate:'1'}),
    event('sell','SELL',2,{instrumentId:'E',quantity:'1',price:'110',fxRate:'1.2',settlementDate:date(4)}),
    event('settle-sell','SETTLE',4,{tradeId:'sell',fxRate:'1.3'}),
  ];
  const checkpoints=[{date:date(1),prices:{E:'100','FX:EUR':'1'} as Record<string,string>},
    ...['1.5','1.4','1.6'].map((fx,index)=>({date:date(index+2),prices:{'FX:EUR':fx}}))];
  const request={flowTiming:'end-of-day' as const,checkpoints},h=new IncrementalLedgerHistory({checkpointStride:1});
  const initial=h.project([equity],events,request);
  assert.equal(initial.snapshots[2].portfolios[0].receivable,'154');
  assert.equal(initial.snapshots[2].portfolios[0].marketValue,'0');
  assert.equal(initial.snapshots[3].portfolios[0].realizedPnl,'43');
  const amended=[...events,{...events[4],id:'adjusted-settlement',supersedes:'settle-sell',fxRate:'1.2',recordedAt:'2025-02-01T00:00:00Z'}];
  const revised=h.project([equity],amended,request);assert.deepEqual(revised,ledgerHistory([equity],amended,request));
  assert.equal(h.stats.restoredDate,date(3));assert.equal(h.stats.replayedEvents,1);
  const terminal=revised.snapshots[3].portfolios[0];
  assert.equal(terminal.nav,'176');assert.equal(terminal.foreignCashBasis,'132');assert.equal(terminal.realizedPnl,'32');
});

test('restoring discount accretion preserves historic USD carrying cost when maturity FX is revised',()=>{
  const instrument:Instrument={id:'D',assetClass:'discount-debt',currency:'EUR',name:'Bill',faceValue:'100',issueDate:date(1),maturityDate:'2025-01-11'};
  const events=[
    event('capital','DEPOSIT',1,{currency:'EUR',amount:'100',fxRate:'1'}),
    event('subscribe','BUY',1,{instrumentId:'D',quantity:'1',price:'80',fxRate:'1.25',settlementDate:date(1)}),
    event('settlement','SETTLE',1,{tradeId:'subscribe',fxRate:'1.1'}),
    event('accrete','DISCOUNT_ACCRETION',6,{instrumentId:'D',fxRate:'1.4'}),
    event('mature','DISCOUNT_MATURITY',6,{instrumentId:'D',fxRate:'1.5',effectiveDate:'2025-01-11',recordedAt:'2025-01-11T12:00:00Z'}),
  ];
  const request={flowTiming:'end-of-day' as const,checkpoints:[
    {date:date(1),prices:{D:'80','FX:EUR':'1.25'}},{date:date(6),prices:{D:'90','FX:EUR':'1.4'}},
    {date:'2025-01-11',prices:{'FX:EUR':'1.5'} as Record<string,string>},
  ]};
  const h=new IncrementalLedgerHistory({checkpointStride:1});
  assert.equal(h.project([instrument],events,request).snapshots[2].portfolios[0].income,'29');
  const amended=[...events,{...events[4],id:'maturity-fx',supersedes:'mature',fxRate:'2',recordedAt:'2025-02-01T00:00:00Z'}];
  const revised=h.project([instrument],amended,request);assert.deepEqual(revised,ledgerHistory([instrument],amended,request));
  assert.equal(h.stats.restoredDate,date(6));assert.equal(h.stats.replayedEvents,1);
  const terminal=revised.snapshots[2].portfolios[0];assert.equal(terminal.nav,'180');assert.equal(terminal.income,'34');
  assert.equal(terminal.realizedPnl,'86');assert.equal(terminal.foreignCashUnrealized,'-40');
});

test('a restored fixed bond recovers its original purchased accrual after a coupon FX correction',()=>{
  const start='2024-08-01',mid='2024-12-01',end='2025-01-01';
  const bond:Instrument={id:'B',name:'Fixed bond',assetClass:'bond',currency:'EUR',faceValue:'100',couponRate:'0.072',
    couponFrequency:1,issueDate:'2024-01-01',maturityDate:end,dayCount:'30/360'};
  const dated=(id:string,type:AccountingEvent['type'],at:string,terms:Partial<AccountingEvent>)=>
    event(id,type,1,{effectiveDate:at,recordedAt:at+'T12:00:00Z',...terms});
  const events=[dated('euro','DEPOSIT',start,{currency:'EUR',amount:'110',fxRate:'1'}),
    dated('bond','BUY',start,{instrumentId:'B',quantity:'1',price:'100',fxRate:'1.25',settlementDate:start}),
    dated('settled','SETTLE',start,{tradeId:'bond',fxRate:'1.25'}),dated('coupon','COUPON',end,{instrumentId:'B',amount:'7.2',fxRate:'1.3'}),
    dated('redeem','BOND_REDEEM',end,{instrumentId:'B',fxRate:'1.3'})];
  const request={flowTiming:'end-of-day' as const,checkpoints:[{date:start,prices:{B:'100','FX:EUR':'1.25'}},
    {date:mid,prices:{B:'100','FX:EUR':'1.25'}},{date:end,prices:{'FX:EUR':'1.4'} as Record<string,string>}]};
  const h=new IncrementalLedgerHistory({checkpointStride:1});
  assert.equal(h.project([bond],events,request).snapshots[2].portfolios[0].income,'3.9');
  const amended=[...events,{...events[3],id:'coupon-final',supersedes:'coupon',fxRate:'1.4',recordedAt:'2025-02-01T00:00:00Z'}];
  const revised=h.project([bond],amended,request);assert.deepEqual(revised,ledgerHistory([bond],amended,request));
  assert.equal(h.stats.restoredDate,mid);assert.equal(h.stats.replayedEvents,2);
  const terminal=revised.snapshots[2].portfolios[0];
  assert.equal(terminal.income,'4.2');assert.equal(terminal.realizedPnl,'31.68');assert.equal(terminal.nav,'158.2');
});
