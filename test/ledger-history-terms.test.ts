import assert from 'node:assert/strict';
import test from 'node:test';
import { D } from '../src/core/money.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { AccountingEngine } from '../src/core/engine.js';
import { reportBundle } from '../src/reports/bundle.js';

const event=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent=>
  ({id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields});
function reconciles(result:ReturnType<typeof ledgerHistory>) {
  const total=Object.values(result.linkedContributions).reduce((sum,value)=>sum.plus(value),new D(0));
  assert.equal(total.toFixed(),result.timeWeightedReturn);
  for(const period of result.periods)assert.equal(Object.values(period.pnlComponents).reduce((sum,value)=>sum.plus(value),new D(0)).toFixed(),period.pnl);
}
test('foreign cash history translates actual flows and separates currency basis releases from marks',()=>{
  const source=[event('a','DEPOSIT','2025-01-01',{currency:'EUR',amount:'100',fxRate:'1.2'}),
    event('b','DEPOSIT','2025-01-01',{currency:'EUR',amount:'50',fxRate:'1.5'}),
    event('exchange','FX_SPOT','2025-01-02',{payCurrency:'EUR',payAmount:'60',receiveCurrency:'USD',receiveAmount:'84',fxRates:{EUR:'1.4'}}),
    event('out','WITHDRAWAL','2025-01-03',{currency:'EUR',amount:'30',fxRate:'1.5'})];
  const checkpoints=[{date:'2025-01-01',prices:{'FX:EUR':'1.3'}},{date:'2025-01-02',prices:{'FX:EUR':'1.4'}},{date:'2025-01-03',prices:{'FX:EUR':'1.5'}}];
  const result=ledgerHistory([],source,{flowTiming:'end-of-day',checkpoints});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['195','210','174']);
  assert.deepEqual(result.periods.map(row=>row.externalFlowAtEnd),['0','-45']);
  assert.deepEqual(result.periods.map(row=>row.pnl),['15','9']);
  assert.equal(result.snapshots[2].portfolios[0].baseCash,'84');
  assert.deepEqual(result.snapshots[2].portfolios[0].currencyCash,[{currency:'EUR',quantity:'60',costBasis:'78',marketValue:'90',unrealizedPnl:'12'}]);
  assert.ok(new D(result.timeWeightedReturn).sub(new D(8).div(65)).abs().lt('1e-45'));
  reconciles(result);
  assert.throws(()=>ledgerHistory([],source,{flowTiming:'end-of-day',checkpoints:[checkpoints[0],{date:'2025-01-03',prices:{}}]}),/rate.*EUR/);
  const engine=new AccountingEngine([]);engine.replay(source);
  const bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,checkpoints[2].prices,checkpoints[2].date);
  assert.equal(bundle.lotReconciliation[0].reconciled,true);
  assert.equal(bundle.contractPositions,undefined);
});
test('deliverable forward historical mark becomes realized gain then FX exposure without double counting',()=>{
  const instrument:Instrument={id:'F',assetClass:'fx-forward',currency:'USD',name:'EUR forward',issueDate:'2025-01-01',maturityDate:'2025-03-15',payCurrency:'USD',payAmount:'120',receiveCurrency:'EUR',receiveAmount:'100'};
  const events=[event('capital','DEPOSIT','2025-01-01',{amount:'1000'}),event('open','FORWARD_OPEN','2025-01-01',{instrumentId:'F'}),
    event('deliver','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',fxRates:{EUR:'1.3'}})];
  const result=ledgerHistory([instrument],events,{flowTiming:'end-of-day',checkpoints:[
    {date:'2025-01-01',prices:{F:'0'}},{date:'2025-02-01',prices:{F:'-7'}},
    {date:'2025-03-15',prices:{'FX:EUR':'1.3'}},{date:'2025-03-16',prices:{'FX:EUR':'1.25'}}]});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1000','993','1010','1005']);
  assert.equal(result.timeWeightedReturn,'0.005');
  assert.equal(result.periods[1].pnlComponents.realized,'10');
  assert.equal(result.periods[1].pnlComponents.unrealized,'7');
  assert.equal(result.periods[2].pnlComponents.unrealized,'-5');reconciles(result);
});
test('FRN history rolls accrued coupons into recognized income and redeemed principal',()=>{
  const instrument:Instrument={id:'N',assetClass:'floating-rate-note',currency:'USD',name:'FRN',issueDate:'2025-01-01',maturityDate:'2025-10-20',paymentDates:['2025-05-27','2025-10-20'],faceValue:'100',spread:'0.01'};
  const events=[event('capital','DEPOSIT','2025-01-01',{amount:'2000'}),event('open','FRN_SUBSCRIBE','2025-01-01',{instrumentId:'N',quantity:'10'}),
    event('fix1','FRN_FIX','2025-01-01',{instrumentId:'N',benchmarkRate:'0.04'}),
    event('coupon1','FRN_COUPON','2025-05-27',{instrumentId:'N',amount:'20'}),event('fix2','FRN_FIX','2025-05-27',{instrumentId:'N',benchmarkRate:'0.06'}),
    event('coupon2','FRN_COUPON','2025-10-20',{instrumentId:'N',amount:'28'}),event('maturity','FRN_REDEEM','2025-10-20',{instrumentId:'N'})];
  const result=ledgerHistory([instrument],events,{flowTiming:'end-of-day',checkpoints:[{date:'2025-01-01',prices:{N:'100'}},
    {date:'2025-03-15',prices:{N:'98'}},{date:'2025-05-27',prices:{N:'100'}},{date:'2025-10-20',prices:{}}]});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['2000','1990','2020','2048']);
  assert.equal(result.periods[1].pnlComponents.recognizedIncome,'20');
  assert.equal(result.periods[1].pnlComponents.netAccruedIncome,'-10');
  assert.equal(result.periods[1].pnlComponents.unrealized,'20');
  assert.equal(result.timeWeightedReturn,'0.024');reconciles(result);
});
test('swap historical profit distinguishes signed clean value from net accrued legs',()=>{
  const instrument:Instrument={id:'S',assetClass:'swap',currency:'USD',name:'Swap',issueDate:'2025-01-01',maturityDate:'2025-10-20',paymentDates:['2025-05-27','2025-10-20'],notional:'1000000',fixedRate:'0.05',swapSide:'PAY_FIXED'};
  const events=[event('capital','DEPOSIT','2025-01-01',{amount:'1000'}),event('open','SWAP_OPEN','2025-01-01',{instrumentId:'S'}),
    event('fix','SWAP_FIX','2025-01-01',{instrumentId:'S',benchmarkRate:'0.06'})];
  const result=ledgerHistory([instrument],events,{flowTiming:'end-of-day',checkpoints:[{date:'2025-01-01',prices:{S:'0'}},{date:'2025-03-15',prices:{S:'-500'}}]});
  assert.deepEqual(result.snapshots.map(row=>row.nav),['1000','2500']);
  assert.equal(result.periods[0].pnlComponents.unrealized,'-500');
  assert.equal(result.periods[0].pnlComponents.netAccruedIncome,'2000');
  assert.equal(result.timeWeightedReturn,'1.5');reconciles(result);
  const engine=new AccountingEngine([instrument]);engine.replay(events);
  const bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,{S:'-500'},'2025-03-15');
  assert.equal(bundle.openTaxLots.length,0);
  assert.equal(bundle.lotReconciliation[0].reconciled,true);
  assert.equal(bundle.contractPositions![0].openingId,'open');
  assert.equal(bundle.contractPositions![0].marketValue,'-500');
  assert.equal(bundle.contractPositions![0].accruedIncome,'2000');
});
