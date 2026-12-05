import assert from 'node:assert/strict';
import test from 'node:test';
import type {AccountingEvent, Instrument} from '../src/core/types.js';
import {ledgerHistory, type LedgerHistoryInput} from '../src/reports/ledger-history.js';
import {D} from '../src/core/money.js';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';

const equity:Instrument={assetClass:'equity',id:'E',name:'Equity',currency:'USD'};
const day=(index:number)=>'2025-01-'+String(index).padStart(2,'0');
function event(id:string,type:AccountingEvent['type'],date:number,fields:Partial<AccountingEvent>):AccountingEvent {
  return {id,type,portfolioId:'A',effectiveDate:day(date),recordedAt:day(date)+'T12:00:00Z',...fields};
}
const source=[
  event('start','DEPOSIT',1,{amount:'100'}),
  event('b','BUY',1,{instrumentId:'E',price:'10',quantity:'5',settlementDate:day(2)}),
  event('bs','SETTLE',2,{tradeId:'b'}),
  event('div','DIVIDEND',2,{instrumentId:'E',amount:'5'}),
  event('add','DEPOSIT',2,{amount:'35'}),
  event('sale','SELL',3,{instrumentId:'E',quantity:'2',price:'15',fee:'1',settlementDate:day(4)}),
];
const request:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[
  {date:day(1),prices:{E:'10'}},{date:day(2),prices:{E:'12'}},{date:day(3),prices:{E:'15'}}]};
test('ledger closes distinguish performance, outside money and transfer from unrealized to realized',()=>{
  const result=ledgerHistory([equity],source,request);
  assert.deepEqual(result.snapshots.map(point=>point.nav),['100','150','164']);
  assert.deepEqual(result.periods.map(p=>p.externalFlowAtEnd),['35','0']);
  assert.deepEqual(result.periods.map(p=>p.pnl),['15','14']);
  assert.deepEqual(result.periods[1].pnlComponents,{realized:'10',unrealized:'5',recognizedIncome:'0',netAccruedIncome:'0',fees:'-1',rounding:'0'});
  // Independent wealth index: 100 invested grows to 115, then gains 14 per 150.
  const expected=new D(115).mul(164).div(150).div(100).sub(1);
  assert.ok(new D(result.timeWeightedReturn).sub(expected).abs().lt('1e-45'));
  const linked=Object.values(result.linkedContributions).reduce((sum,v)=>sum.add(v),new D(0));
  assert.equal(linked.toFixed(),result.timeWeightedReturn);
});
test('ledger history observes correction knowledge and selected portfolios',()=>{
  const events=[...source,event('other','DEPOSIT',1,{portfolioId:'B',amount:'200'}),
    event('d2','DIVIDEND',2,{instrumentId:'E',amount:'10',supersedes:'div',recordedAt:day(4)+'T00:00:00Z'})];
  const corrected=ledgerHistory([equity],events,request);
  assert.deepEqual(corrected.snapshots.map(p=>p.nav),['300','355','369']);
  const original=ledgerHistory([equity],events,{...request,portfolioIds:['A'],knownAt:day(3)+'T23:59:59Z'});
  assert.deepEqual(original.snapshots.map(p=>p.nav),['100','150','164']);
});
test('ledger history rejects missing marks, skipped external-flow dates and ambiguous flow timing',()=>{
  assert.throws(()=>ledgerHistory([equity],source,{...request,checkpoints:[request.checkpoints[0],request.checkpoints[2]]}),/flow.*checkpoint/i);
  assert.throws(()=>ledgerHistory([equity],source,{...request,checkpoints:[request.checkpoints[0],{date:day(2),prices:{}}]}),/price/i);
  const outOfOrder=[...source,event('late-div','DIVIDEND',2,{instrumentId:'E',amount:'1'})];
  assert.throws(()=>ledgerHistory([equity],outOfOrder,request),/end-of-day/i);
});

test('optional money-weighted return uses investor ledger flows and terminal valuation',()=>{
  const events=[event('capital','DEPOSIT',1,{amount:'100'}),
    event('purchase','BUY',1,{instrumentId:'E',quantity:'10',price:'10',settlementDate:day(1)}),
    event('settlement','SETTLE',1,{tradeId:'purchase'})];
  const result=ledgerHistory([equity],events,{flowTiming:'end-of-day',xirrBracket:[0,1],checkpoints:[
    {date:day(1),prices:{E:'10'}},{date:'2026-01-01',prices:{E:'11'}}]});
  assert.ok(Math.abs(result.moneyWeighted!.annualizedReturn-.1)<1e-10);
  assert.deepEqual(result.moneyWeighted!.flows,[{date:day(1),amount:'-100'},{date:'2026-01-01',amount:'110'}]);
  assert.equal(result.timeWeightedReturn,'0.1');
  assert.throws(()=>ledgerHistory([equity],events,{flowTiming:'end-of-day',xirrBracket:[-1,1],checkpoints:[
    {date:day(1),prices:{E:'10'}},{date:'2026-01-01',prices:{E:'11'}}]}),/bracket/);
});

test('an unsettled short future adds only signed variation, while posted margin stays in NAV',()=>{
  const future:Instrument={assetClass:'future',id:'F',name:'Index contract',currency:'USD',expiryDate:'2025-03-01',multiplier:'10'};
  const history=[
    event('capital','DEPOSIT',1,{amount:'1000'}),
    event('short','FUTURES_OPEN',1,{instrumentId:'F',side:'SHORT',quantity:'2',price:'100'}),
    event('margin','FUTURES_MARGIN',1,{instrumentId:'F',direction:'POST',amount:'200'}),
    event('mark','FUTURES_MARK',3,{instrumentId:'F',price:'104'}),
  ];
  const ledger=ledgerHistory([future],history,{flowTiming:'end-of-day',checkpoints:[
    {date:day(1),prices:{F:'100'}},{date:day(2),prices:{F:'105'}},{date:day(3),prices:{F:'104'}}]});
  assert.deepEqual(ledger.snapshots.map(s=>s.nav),['1000','900','920']);
  assert.equal(ledger.snapshots[1].portfolios[0].collateral,'200');
  assert.equal(ledger.snapshots[1].portfolios[0].futuresVariation,'-100');
  assert.equal(ledger.periods[1].pnlComponents.realized,'-80');
  assert.equal(ledger.periods[1].pnlComponents.unrealized,'100');
  assert.equal(ledger.timeWeightedReturn,'-0.08');
  const engine=new AccountingEngine([future]);
  engine.replay(history,{asOf:day(2)});
  const bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,{F:'105'},day(2));
  assert.equal(bundle.holdings[0].quantity,'-2');
  assert.equal(bundle.holdings[0].cleanMarketValue,'-100');
  assert.equal(bundle.openTaxLots.length,0);
  assert.equal(bundle.lotReconciliation[0].expectedNav,'900');
  assert.equal(bundle.lotReconciliation[0].reconciled,true);
  assert.deepEqual(bundle.contractPositions,[{portfolioId:'A',instrumentId:'F',assetClass:'future',openingId:'short',openedDate:day(1),asOf:day(2),
    status:'OPEN',quantity:'-2',openingQuantity:'-2',carryingCost:'0',marketValue:'-100',accruedIncome:'0',realizedPnl:'0',recognizedIncome:'0',collateral:'200',
    openingPrice:'100',settlementPrice:'100',cumulativeVariation:'0',closedDate:null}]);
});

test('fund income, return of capital and discount accretion transfer value only once',()=>{
  const fund:Instrument={id:'U',name:'Unit fund',currency:'USD',assetClass:'fund'};
  const debt:Instrument={id:'Z',name:'Discount note',currency:'USD',assetClass:'discount-debt',faceValue:'100',issueDate:day(1),maturityDate:day(5)};
  const history=[
    event('capital','DEPOSIT',1,{amount:'1000'}),
    event('fund','BUY',1,{instrumentId:'U',price:'10',quantity:'10',settlementDate:day(2)}),
    event('note','BUY',1,{instrumentId:'Z',price:'96',quantity:'1',settlementDate:day(2)}),
    event('sf','SETTLE',2,{tradeId:'fund'}),event('sz','SETTLE',2,{tradeId:'note'}),
    event('dist','FUND_DISTRIBUTION',3,{instrumentId:'U',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'1',payDate:day(4)}),
    event('acc','DISCOUNT_ACCRETION',3,{instrumentId:'Z'}),
  ];
  const result=ledgerHistory([fund,debt],history,{flowTiming:'end-of-day',checkpoints:[
    {date:day(1),prices:{U:'10',Z:'96'}},{date:day(3),prices:{U:'8',Z:'98'}}]});
  // Distribution exchanges $20 of market value for a $20 receivable.
  // The note alone supplies the $2 economic gain.
  assert.equal(result.snapshots[1].nav,'1002');
  assert.equal(result.snapshots[1].portfolios[0].receivable,'20');
  assert.equal(result.periods[0].pnlComponents.recognizedIncome,'12');
  assert.equal(result.periods[0].pnlComponents.unrealized,'-10');
  assert.equal(result.timeWeightedReturn,'0.002');
  assert.throws(()=>ledgerHistory([fund,debt],history,{flowTiming:'end-of-day',checkpoints:[
    {date:day(1),prices:{U:'10',Z:'96'}},{date:day(4),prices:{U:'8',Z:'99'}}]}),/accretion through/);
  assert.throws(()=>ledgerHistory([fund,debt],history,{flowTiming:'end-of-day',checkpoints:[
    {date:day(1),prices:{U:'10',Z:'96'}},{date:day(5),prices:{U:'8',Z:'100'}}]}),/redemption/);
});
