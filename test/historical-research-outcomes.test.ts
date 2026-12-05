import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { D } from '../src/core/money.js';
import { AccountingEngine, type EngineOptions } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { ledgerHistory as productionHistory, type LedgerHistoryInput } from '../src/reports/ledger-history.js';
import { reportBundle } from '../src/reports/bundle.js';
import { equityModule } from '../src/instruments/equity.js';

// A candidate runs the very same independent assertions, not assertions regenerated
// from its own outputs. The optional environment variable is only a test adapter.
const ledgerHistory:typeof productionHistory = process.env.HISTORY_IMPLEMENTATION
  ? (await import(pathToFileURL(resolve(process.env.HISTORY_IMPLEMENTATION)).href)).ledgerHistory
  : productionHistory;

const event=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent=>
  ({id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields});
const instruments:Instrument[]=[
  {id:'E',assetClass:'equity',name:'Two equity acquisition lots',currency:'USD'},
  {id:'U',assetClass:'fund',name:'Distribution and reinvestment fund',currency:'USD'},
  {id:'F',assetClass:'future',name:'Margined long future',currency:'USD',multiplier:'10',expiryDate:'2025-03-01'},
];
const methods=['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const;
type Method=typeof methods[number];
const disposedCosts:Record<Method,string>={FIFO:'40',LIFO:'60',HIFO:'60',LOFO:'40',SPECIFIC:'50',POOLED_AVERAGE:'48'};
function mixedCase(method:Method) {
  const events:AccountingEvent[]=[
    event('capital','DEPOSIT','2024-12-30',{amount:'1000'}),
    event('foreign-capital','DEPOSIT','2024-12-30',{currency:'EUR',amount:'10',fxRate:'1'}),
    event('e1','BUY','2024-12-30',{instrumentId:'E',quantity:'2',price:'10',settlementDate:'2024-12-30'}),
    event('e2','BUY','2024-12-30',{instrumentId:'E',quantity:'3',price:'20',settlementDate:'2024-12-30'}),
    event('u1','BUY','2024-12-30',{instrumentId:'U',quantity:'4',price:'25',settlementDate:'2024-12-30'}),
    event('se1','SETTLE','2024-12-30',{tradeId:'e1'}),event('se2','SETTLE','2024-12-30',{tradeId:'e2'}),event('su1','SETTLE','2024-12-30',{tradeId:'u1'}),
    event('future','FUTURES_OPEN','2024-12-30',{instrumentId:'F',side:'LONG',quantity:'2',price:'50'}),
    event('margin','FUTURES_MARGIN','2024-12-30',{instrumentId:'F',direction:'POST',amount:'50'}),
    event('distribution','FUND_DISTRIBUTION','2024-12-31',{instrumentId:'U',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'2',payDate:'2025-01-02'}),
    event('dividend','DIVIDEND','2024-12-31',{instrumentId:'E',amount:'5'}),
    event('mark1','FUTURES_MARK','2024-12-31',{instrumentId:'F',price:'51'}),
    event('new-capital','DEPOSIT','2024-12-31',{amount:'219'}),
    event('reinvest','FUND_DISTRIBUTION_PAYMENT','2025-01-02',{instrumentId:'U',declarationId:'distribution',confirmedGrossAmount:'12',election:{kind:'REINVEST',price:'24',sharesIssued:'0.5'}}),
    event('sale','SELL','2025-01-02',{instrumentId:'E',quantity:'3',price:'30',fee:'1',settlementDate:'2025-01-03',
      ...(method==='SPECIFIC'?{lotSelections:[{lotId:'e1',quantity:'1'},{lotId:'e2',quantity:'2'}]}:{})}),
    event('mark2','FUTURES_MARK','2025-01-02',{instrumentId:'F',price:'48'}),
    event('withdrawal','WITHDRAWAL','2025-01-02',{amount:'73'}),
    event('settle-sale','SETTLE','2025-01-03',{tradeId:'sale'}),
    event('release','FUTURES_MARGIN','2025-01-03',{instrumentId:'F',direction:'RELEASE',amount:'50'}),
    event('close-future','FUTURES_CLOSE','2025-01-03',{instrumentId:'F',price:'48'}),
    event('exchange','FX_SPOT','2025-01-03',{payCurrency:'EUR',payAmount:'10',receiveCurrency:'USD',receiveAmount:'12',fxRates:{EUR:'1.2'}}),
    event('close-equity','SELL','2025-01-03',{instrumentId:'E',quantity:'2',price:'30',settlementDate:'2025-01-03',
      ...(method==='SPECIFIC'?{lotSelections:[{lotId:'e1',quantity:'1'},{lotId:'e2',quantity:'1'}]}:{})}),
    event('settle-close','SETTLE','2025-01-03',{tradeId:'close-equity'}),
  ];
  const input:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[
    {date:'2024-12-30',prices:{E:'16',U:'25',F:'50','FX:EUR':'1'}},
    {date:'2024-12-31',prices:{E:'25',U:'22',F:'51','FX:EUR':'1.1'}},
    {date:'2025-01-02',prices:{E:'30',U:'24',F:'48','FX:EUR':'1.2'}},
    {date:'2025-01-03',prices:{U:'24'}},
  ]};
  const options:EngineOptions=method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['E']}}:{defaultDisposalMethod:method};
  return {events,input,options};
}
function reconciles(result:ReturnType<typeof productionHistory>) {
  assert.equal(Object.values(result.linkedContributions).reduce((n,x)=>n.plus(x),new D(0)).toFixed(),result.timeWeightedReturn);
  for(const period of result.periods) {
    assert.equal(Object.values(period.pnlComponents).reduce((n,x)=>n.plus(x),new D(0)).toFixed(),period.pnl);
    assert.equal(Object.values(period.returnContributions).reduce((n,x)=>n.plus(x),new D(0)).toFixed(),period.periodReturn);
  }
}
for(const method of methods)test(`independent year-boundary mixed history preserves ${method} basis, internal flows and linked returns`,()=>{
  const {events,input,options}=mixedCase(method),cost=new D(disposedCosts[method]);
  const before=JSON.stringify({instruments,events,input,options});
  const result=ledgerHistory(instruments,events,input,options);
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1010','1300','1200','1200']);
  assert.deepEqual(result.periods.map(row=>row.externalFlowAtEnd),['219','-73','0']);
  assert.deepEqual(result.periods.map(row=>row.pnl),['71','-27','0']);
  assert.deepEqual(result.periods[0].pnlComponents,{realized:'20',unrealized:'42',recognizedIncome:'9',netAccruedIncome:'0',fees:'0',rounding:'0'});
  assert.deepEqual(result.periods[1].pnlComponents,{realized:new D(30).minus(cost).toFixed(),unrealized:cost.minus(56).toFixed(),recognizedIncome:'0',netAccruedIncome:'0',fees:'-1',rounding:'0'});
  assert.deepEqual(result.periods[2].pnlComponents,{realized:cost.minus(18).toFixed(),unrealized:new D(18).minus(cost).toFixed(),recognizedIncome:'0',netAccruedIncome:'0',fees:'0',rounding:'0'});
  // Hand-calculated wealth factors: 1081 / 1010, then 1273 / 1300.
  assert.ok(new D(result.timeWeightedReturn).minus(new D(63113).div(1313000)).abs().lt('1e-45'));
  const final=result.snapshots[3].portfolios[0];
  assert.equal(final.cash,'1092');assert.equal(final.marketValue,'108');assert.equal(final.costBasis,'104');
  assert.equal(final.realizedPnl,'32');assert.equal(final.unrealizedPnl,'4');assert.equal(final.income,'9');assert.equal(final.fees,'1');
  assert.equal(JSON.stringify({instruments,events,input,options}),before);
  reconciles(result);
  // Tax-lot expected values are also literal, not obtained from history outputs.
  const engine=new AccountingEngine(instruments,options);engine.replay(events,{asOf:'2025-01-02'});
  const bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,input.checkpoints[2].prices,'2025-01-02');
  assert.equal(bundle.holdings.find(row=>row.instrumentId==='E')!.quantity,'2');
  assert.equal(bundle.openTaxLots.filter(row=>row.instrumentId==='E').reduce((n,row)=>n.plus(row.remainingCleanCostBasis),new D(0)).toFixed(),new D(80).minus(cost).toFixed());
  assert.deepEqual(bundle.openTaxLots.filter(row=>row.instrumentId==='U').map(row=>[row.lotId,row.remainingQuantity,row.remainingCleanCostBasis]),[['u1','4','92'],['reinvest','0.5','12']]);
});

test('historical revisions preserve settlement and specific-lot references without leaking later knowledge',()=>{
  const {events,input,options}=mixedCase('SPECIFIC');
  const sale=events.find(row=>row.id==='sale')!;
  events.push({...sale,id:'sale-v2',price:'31',supersedes:'sale',recordedAt:'2025-01-06T12:00:00Z'});
  events.push({...sale,id:'sale-v3',price:'32',supersedes:'sale-v2',recordedAt:'2025-01-07T12:00:00Z'});
  const original=ledgerHistory(instruments,events,{...input,knownAt:'2025-01-05T23:59:59Z'},options);
  const firstRevision=ledgerHistory(instruments,events,{...input,knownAt:'2025-01-06T23:59:59Z'},options);
  const latest=ledgerHistory(instruments,events,input,options);
  assert.deepEqual(original.snapshots.map(row=>row.nav),['1010','1300','1200','1200']);
  assert.deepEqual(firstRevision.snapshots.map(row=>row.nav),['1010','1300','1203','1203']);
  assert.deepEqual(latest.snapshots.map(row=>row.nav),['1010','1300','1206','1206']);
  assert.equal(firstRevision.snapshots[3].portfolios[0].cash,'1095');
  assert.equal(latest.snapshots[3].portfolios[0].cash,'1098');
  assert.equal(latest.snapshots[3].portfolios[0].realizedPnl,'38');
  for(const result of [original,firstRevision,latest])reconciles(result);
});

test('purchased bond coupon interest is not counted as performance when cash coupon arrives',()=>{
  const bond:Instrument={id:'B',assetClass:'bond',currency:'USD',name:'Semiannual 30/360 bond',faceValue:'100',couponRate:'0.12',couponFrequency:2,dayCount:'30/360',issueDate:'2024-01-01',maturityDate:'2026-01-01'};
  const events=[event('capital','DEPOSIT','2024-04-01',{amount:'2000'}),
    event('purchase','BUY','2024-04-01',{instrumentId:'B',quantity:'10',price:'99',settlementDate:'2024-04-01'}),
    event('settlement','SETTLE','2024-04-01',{tradeId:'purchase'}),
    event('coupon','COUPON','2024-07-01',{instrumentId:'B',amount:'60'})];
  const result=ledgerHistory([bond],events,{flowTiming:'end-of-day',checkpoints:[
    {date:'2024-04-01',prices:{B:'99'}},{date:'2024-06-01',prices:{B:'100'}},{date:'2024-07-01',prices:{B:'100'}}]});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['2000','2030','2040']);
  assert.deepEqual(result.periods.map(row=>row.pnl),['30','10']);
  assert.deepEqual(result.periods[0].pnlComponents,{realized:'0',unrealized:'10',recognizedIncome:'0',netAccruedIncome:'20',fees:'0',rounding:'0'});
  assert.deepEqual(result.periods[1].pnlComponents,{realized:'0',unrealized:'0',recognizedIncome:'30',netAccruedIncome:'-20',fees:'0',rounding:'0'});
  assert.equal(result.timeWeightedReturn,'0.02');reconciles(result);
});

test('portfolio filters exclude other capital-flow dates and valuations but preserve input validation',()=>{
  const equity:Instrument={id:'E',assetClass:'equity',currency:'USD',name:'Only unselected book holds it'};
  const events=[event('p-capital','DEPOSIT','2025-01-01',{amount:'1000'}),
    event('q-capital','DEPOSIT','2025-01-01',{portfolioId:'Q',amount:'100'}),
    event('q-buy','BUY','2025-01-01',{portfolioId:'Q',instrumentId:'E',quantity:'1',price:'10',settlementDate:'2025-01-01'}),
    event('q-settle','SETTLE','2025-01-01',{portfolioId:'Q',tradeId:'q-buy'}),
    event('q-capital2','DEPOSIT','2025-01-02',{portfolioId:'Q',amount:'50'})];
  const input:LedgerHistoryInput={flowTiming:'end-of-day',portfolioIds:['P'],checkpoints:[{date:'2025-01-01',prices:{}},{date:'2025-01-03',prices:{}}]};
  const result=ledgerHistory([equity],events,input);
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1000','1000']);assert.equal(result.timeWeightedReturn,'0');
  assert.throws(()=>ledgerHistory([equity],[...events,event('invalid-q-sale','SELL','2025-01-03',{portfolioId:'Q',instrumentId:'E',quantity:'2',price:'10',settlementDate:'2025-01-03'})],input),/Insufficient holdings/);
  assert.throws(()=>ledgerHistory([equity],[...events,{...events[1],amount:'101'}],input),/Conflicting duplicate/);
  assert.throws(()=>ledgerHistory([equity],[...events,event('invalid-future','DEPOSIT','2026-02-30',{portfolioId:'Q',amount:'5'})],input),/date/i);
});

test('unsettled cash transfers do not fabricate return and stale marks cannot be reused across calls',()=>{
  const equity:Instrument={id:'E',assetClass:'equity',currency:'USD',name:'Changing market inputs'};
  const events=[event('capital','DEPOSIT','2025-01-01',{amount:'100'}),
    event('purchase','BUY','2025-01-01',{instrumentId:'E',quantity:'5',price:'10',settlementDate:'2025-01-03'}),
    event('settlement','SETTLE','2025-01-03',{tradeId:'purchase'})];
  const input:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[{date:'2025-01-01',prices:{E:'10'}},{date:'2025-01-03',prices:{E:'12'}}]};
  assert.equal(ledgerHistory([equity],events,input).timeWeightedReturn,'0.1');
  input.checkpoints[1].prices.E='8';
  assert.equal(ledgerHistory([equity],events,input).timeWeightedReturn,'-0.1');
  input.checkpoints[1].prices.E='10';
  const flat=ledgerHistory([equity],events,input);
  assert.equal(flat.timeWeightedReturn,'0');assert.equal(flat.periods[0].pnl,'0');
  assert.equal(flat.snapshots[0].portfolios[0].cash,'100');assert.equal(flat.snapshots[0].portfolios[0].payable,'50');
  assert.equal(flat.snapshots[1].portfolios[0].cash,'50');assert.equal(flat.snapshots[1].portfolios[0].payable,'0');
});

test('daily capital-flow checkpoints cannot be skipped or reordered by an optimized history query',()=>{
  const {events,input,options}=mixedCase('FIFO');
  assert.throws(()=>ledgerHistory(instruments,events,{...input,checkpoints:[input.checkpoints[0],input.checkpoints[2],input.checkpoints[3]]},options),/flow.*checkpoint/i);
  assert.throws(()=>ledgerHistory(instruments,events,{...input,checkpoints:[input.checkpoints[0],input.checkpoints[2],input.checkpoints[1]]},options),/dates must increase/);
  assert.throws(()=>ledgerHistory(instruments,[...events,event('after-flow','DIVIDEND','2024-12-31',{instrumentId:'E',amount:'1'})],input,options),/End-of-day external flow precedes/);
});

test('cached basis above eight lots invalidates on sale, reinvestment and both sides of corporate actions',()=>{
  const catalogue:Instrument[]=['E','C','T'].map(id=>({id,assetClass:'equity',currency:'USD',name:id}));
  catalogue.push({id:'U',assetClass:'fund',currency:'USD',name:'Many fund lots'});
  const events:AccountingEvent[]=[event('capital','DEPOSIT','2025-01-01',{amount:'1000'})];
  for(const [id,prices] of [['E',Array.from({length:10},(_,i)=>String(10+i))],['U',Array(9).fill('10')],['C',Array(8).fill('3.2')],['T',Array(8).fill('1.6')]] as [string,string[]][]) {
    for(const [i,price] of prices.entries()) {
      events.push(event(`${id}${i}`,'BUY','2025-01-01',{instrumentId:id,quantity:'1',price,settlementDate:'2025-01-01'}));
      events.push(event(`settle-${id}${i}`,'SETTLE','2025-01-01',{tradeId:`${id}${i}`}));
    }
  }
  events.push(
    event('split','EQUITY_SPLIT','2025-01-03',{instrumentId:'E',ratio:'2'}),
    event('roc','FUND_DISTRIBUTION','2025-01-03',{instrumentId:'U',ordinaryPerShare:'0',capitalGainPerShare:'0',returnOfCapitalPerShare:'1',payDate:'2025-01-04'}),
    event('sale','SELL','2025-01-04',{instrumentId:'E',quantity:'3',price:'8',settlementDate:'2025-01-04'}),
    event('sale-settle','SETTLE','2025-01-04',{tradeId:'sale'}),
    event('reinvest','FUND_DISTRIBUTION_PAYMENT','2025-01-04',{instrumentId:'U',declarationId:'roc',confirmedGrossAmount:'9',election:{kind:'REINVEST',price:'9',sharesIssued:'1'}}),
    event('spin','EQUITY_SPINOFF','2025-01-05',{instrumentId:'E',targetInstrumentId:'C',ratio:'0.5',basisFraction:'0.2'}),
    event('merge','EQUITY_MERGER','2025-01-06',{instrumentId:'C',targetInstrumentId:'T',ratio:'2'}),
  );
  const input:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[
    {date:'2025-01-01',prices:{E:'14.5',U:'10',C:'3.2',T:'1.6'}},
    {date:'2025-01-02',prices:{E:'14.5',U:'10',C:'3.2',T:'1.6'}},
    {date:'2025-01-03',prices:{E:'8',U:'9',C:'3.2',T:'1.6'}},
    {date:'2025-01-04',prices:{E:'8',U:'9',C:'3.2',T:'1.6'}},
    {date:'2025-01-05',prices:{E:'6.4',U:'9',C:'3.2',T:'1.6'}},
    {date:'2025-01-06',prices:{E:'6.4',U:'9',T:'1.6'}},
    {date:'2025-01-07',prices:{E:'6.4',U:'9',T:'1.6'}},
  ]};
  const result=ledgerHistory(catalogue,events,input);
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1000','1000','1015','1015','1015','1015','1015']);
  assert.deepEqual(result.snapshots.map(row=>row.portfolios[0].costBasis),['273.4','273.4','264.4','257.9','257.9','257.9','257.9']);
  assert.deepEqual(result.periods.map(row=>row.pnl),['0','15','0','0','0','0']);
  assert.equal(result.snapshots[6].portfolios[0].realizedPnl,'8.5');
  assert.equal(result.snapshots[6].portfolios[0].unrealizedPnl,'6.5');
  assert.equal(result.timeWeightedReturn,'0.015');reconciles(result);
  // A corrected sale must rebuild historical basis, including later successor lots.
  const sale=events.find(row=>row.id==='sale')!;
  const revised=[...events,{...sale,id:'sale-v2',price:'9',supersedes:'sale',recordedAt:'2025-01-10T12:00:00Z'}];
  const corrected=ledgerHistory(catalogue,revised,input);
  assert.equal(corrected.snapshots[6].nav,'1018');assert.equal(corrected.snapshots[6].portfolios[0].realizedPnl,'11.5');
  assert.equal(corrected.snapshots[6].portfolios[0].costBasis,'257.9');
  assert.equal(ledgerHistory(catalogue,revised,{...input,knownAt:'2025-01-09T23:59:59Z'}).snapshots[6].nav,'1015');
});

test('custom instrument callbacks preserve per-date prices, dispatch and full catalog validation',()=>{
  const catalogue:Instrument[]=[{id:'E',assetClass:'equity',currency:'USD',name:'Custom valued equity'}];
  const calls:string[]=[];
  const module={...equityModule,
    validate(instrument:Instrument) {calls.push('validate:'+instrument.id);equityModule.validate(instrument)},
    marketValue(instrument:Instrument,quantity:string,price:string,date:string) {
      calls.push([instrument.id,quantity,price,date].join(':'));
      assert.equal(this,module);
      return new D(this.tradePrincipal(instrument,quantity,price)).plus(date==='2025-01-02'?'7':'0').toFixed();
    },
  };
  const events=[event('capital','DEPOSIT','2025-01-01',{amount:'1000'})];
  for(let i=0;i<9;i++)events.push(event('buy'+i,'BUY','2025-01-01',{instrumentId:'E',quantity:'1',price:'10',settlementDate:'2025-01-01'}),event('settle'+i,'SETTLE','2025-01-01',{tradeId:'buy'+i}));
  const input:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[{date:'2025-01-01',prices:{E:'10'}},{date:'2025-01-02',prices:{E:'11'}},{date:'2025-01-03',prices:{E:'12'}}]};
  const result=ledgerHistory(catalogue,events,input,{modules:[module]});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1000','1016','1018']);
  assert.deepEqual(calls,['validate:E','E:9:10:2025-01-01','E:9:11:2025-01-02','E:9:12:2025-01-03']);
  assert.equal(result.timeWeightedReturn,'0.018');reconciles(result);
});
