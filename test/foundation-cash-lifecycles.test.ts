import assert from 'node:assert/strict';
import test from 'node:test';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent, Instrument, PortfolioState} from '../src/core/types.js';
import {eventSchema} from '../src/api/schemas.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory,type LedgerHistoryInput} from '../src/reports/ledger-history.js';

const bond:Instrument = {id:'B', assetClass:'bond', name:'Fixed coupon', currency:'USD', faceValue:'1000',
  couponRate:'0.06', couponFrequency:2, dayCount:'30/360', issueDate:'2024-07-01', maturityDate:'2025-07-01'};
const equity:Instrument = {id:'E', assetClass:'equity', name:'Tender equity', currency:'USD'};
function e(id:string, type:AccountingEvent['type'], date:string, terms:Partial<AccountingEvent>={}):AccountingEvent {
  return {id, type, effectiveDate:date, recordedAt:date+'T12:00:00Z', portfolioId:'P', ...terms};
}
const state = (engine:AccountingEngine):PortfolioState => engine.states.get('P')!;
const jan='2025-01-31', apr='2025-04-01', maturity='2025-07-01';
const bondEvents = [
  e('cap','DEPOSIT',jan,{amount:'5000'}),
  e('discount','BUY',jan,{instrumentId:'B',quantity:'2',price:'99',fee:'2',settlementDate:jan}),
  e('settle-discount','SETTLE',jan,{tradeId:'discount'}),
  e('premium','BUY',apr,{instrumentId:'B',quantity:'1',price:'101',fee:'1',settlementDate:apr}),
  e('settle-premium','SETTLE',apr,{tradeId:'premium'}),
  e('partial','SELL',apr,{instrumentId:'B',quantity:'0.5',price:'100',fee:'0.25',settlementDate:apr,disposalMethod:'HIFO'}),
  e('settle-partial','SETTLE',apr,{tradeId:'partial'}),
  e('final-coupon','COUPON',maturity,{instrumentId:'B',amount:'75'}),
  e('principal','BOND_REDEEM',maturity,{instrumentId:'B'}),
];
const early='2025-01-02', late='2025-01-03', settlement='2025-01-04';
const pooled = {pooledAverageCostBooks:{P:['E']}};
const tenderEvents = [
  e('cash','DEPOSIT',early,{amount:'1000'}),
  e('a','BUY',early,{instrumentId:'E',quantity:'3',price:'10',fee:'0.3',settlementDate:early}),
  e('sa','SETTLE',early,{tradeId:'a'}),
  e('b','BUY',early,{instrumentId:'E',quantity:'1',price:'50',fee:'0.4',settlementDate:settlement}),
  e('sale','SELL',early,{instrumentId:'E',quantity:'1.5',price:'24',fee:'0.05',settlementDate:settlement}),
  e('tender','EQUITY_CASH_TENDER',late,{instrumentId:'E',cashPerShare:'22.5'}),
  e('sb','SETTLE',settlement,{tradeId:'b'}),
  e('ss','SETTLE',settlement,{tradeId:'sale'}),
];

test('final coupon recovers only unsold accrued interest, then par redemption realizes clean gain by acquisition',()=>{
  const engine=new AccountingEngine([bond]);
  engine.replay(bondEvents);
  const s=state(engine), bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,{},maturity);
  assert.deepEqual([s.cash,s.purchasedAccrued,s.realizedPnl,s.income,s.fees],['5064.25','0','10','57.5','3.25']);
  assert.deepEqual(bundle.incomeTaxLots.map(r=>[r.lotId,r.grossAmount,r.recoveredAccrued,r.earnedIncome]),
    [['discount','60','10','50'],['premium','15','7.5','7.5']]);
  assert.deepEqual(bundle.disposalTaxLots.map(r=>[r.method,r.buyEventId,r.quantity,r.cost,r.proceeds,r.accruedCost,
    r.originalAccruedCost,r.acquisitionFees,r.realizedPnl]),[
    ['HIFO','premium','0.5','505','500','7.5','15','0.5','-5'],
    ['MATURITY','discount','2','1980','2000','0','10','2','20'],
    ['MATURITY','premium','0.5','505','500','0','15','0.5','-5'],
  ]);
  assert.deepEqual(s.journals.filter(j=>j.eventId==='principal').map(j=>[j.account,j.lotId,j.debit,j.credit]),[
    ['investments','discount','0','1980'],['realized_pnl','discount','0','20'],
    ['investments','premium','0','505'],['realized_pnl','premium','5','0'],['cash',undefined,'2500','0'],
  ]);
  assert.equal(bundle.accounting[0].nav,'5064.25');
  assert.deepEqual(bundle.openTaxLots,[]); assert.equal(bundle.lotReconciliation[0].reconciled,true);
});

test('bond acquisition correction revises cash settlement, disposal lineage and full history only when known',()=>{
  const corrected = [...bondEvents,{...bondEvents[1],id:'discount-v2',price:'98',supersedes:'discount',recordedAt:'2025-07-02T00:00:00Z'}];
  const engine=new AccountingEngine([bond]); engine.replay(corrected);
  assert.deepEqual([state(engine).cash,state(engine).realizedPnl,state(engine).disposals![1].buyEventId],['5084.25','30','discount-v2']);
  const input:LedgerHistoryInput={flowTiming:'end-of-day' as const,checkpoints:[{date:apr,prices:{B:'100'}},{date:maturity,prices:{}}]};
  assert.deepEqual(ledgerHistory([bond],corrected,input).snapshots.map(r=>r.nav),['5046.75','5084.25']);
  const history=ledgerHistory([bond],corrected,{...input,knownAt:maturity+'T23:59:59Z'});
  assert.deepEqual(history.snapshots.map(r=>r.nav),['5026.75','5064.25']);
  assert.deepEqual(history.periods[0].pnlComponents,{realized:'15',unrealized:'-15',recognizedIncome:'57.5',netAccruedIncome:'-20',fees:'0',rounding:'0'});
});

test('whole-position tender closes the remaining elected pool, preserves fees and settles outstanding cash later',()=>{
  const engine=new AccountingEngine([equity],pooled);
  for(const event of tenderEvents.slice(0,6))engine.apply(event);
  const s=state(engine),pos=s.positions.get('E')!;
  assert.deepEqual([s.cash,s.payable,s.receivable,s.realizedPnl,s.income,s.fees,pos.quantity,pos.lots.length],
    ['1025.95','50.4','35.95','12.25','0','0.75','0',0]);
  assert.deepEqual(s.disposals!.filter(r=>r.method==='CASH_TENDER').map(r=>[r.lotId,r.originalCost,r.originalQuantity,
    r.originalAcquisitionFees,r.quantity,r.cost,r.proceeds,r.realizedPnl,r.acquisitionFees]),[
    ['a','30','3','0.3','1.5','30','33.75','3.75','0.15'],['b','50','1','0.4','1','20','22.5','2.5','0.4'],
  ]);
  for(const event of tenderEvents.slice(6))engine.apply(event);
  assert.deepEqual([s.cash,s.payable,s.receivable,s.pendingTrades.size],['1011.5','0','0',0]);
  const revised=[...tenderEvents,{...tenderEvents[5],id:'revised-tender',supersedes:'tender',cashPerShare:'22.75',recordedAt:'2025-01-05T00:00:00Z'}];
  const input:LedgerHistoryInput={flowTiming:'end-of-day' as const,checkpoints:[{date:early,prices:{E:'22'}},{date:late,prices:{}},{date:settlement,prices:{}}]};
  assert.deepEqual(ledgerHistory([equity],revised,input,pooled).snapshots.map(r=>r.nav),['1010.25','1012.125','1012.125']);
  assert.deepEqual(ledgerHistory([equity],revised,{...input,knownAt:settlement+'T23:59:59Z'},pooled).snapshots.map(r=>r.nav),['1010.25','1011.5','1011.5']);
});

test('coupon-day trades are ex coupon and cannot erase or claim the prior-close entitlement',()=>{
  const engine=new AccountingEngine([bond]);
  const date='2025-01-01', prev='2024-12-01', buy=e('buy','BUY',date,{instrumentId:'B',quantity:'1',price:'100',settlementDate:date});
  engine.apply(e('capital','DEPOSIT',prev,{amount:'10000'}));
  engine.apply({...buy,id:'old',effectiveDate:prev,settlementDate:prev});
  const sale=e('sell','SELL',date,{instrumentId:'B',quantity:'1',price:'100',settlementDate:date});
  assert.throws(()=>engine.apply(sale),/entitlement/); assert.throws(()=>engine.apply(buy),/entitlement/);
  engine.apply(e('coupon','COUPON',date,{instrumentId:'B',amount:'30'})); engine.apply(sale); engine.apply(buy);
  assert.deepEqual(state(engine).lotIncome!.map(r=>[r.lotId,r.grossAmount]),[['old','30']]);
  assert.equal(state(engine).positions.get('B')!.lots[0].accruedCost,'0');
  const newBook=new AccountingEngine([bond]); newBook.apply(buy);
  assert.throws(()=>newBook.apply(e('phantom','COUPON',date,{instrumentId:'B',amount:'30'})),/prior-close/);
  newBook.apply(sale);
  assert.throws(()=>engine.apply({...buy,id:'cross',effectiveDate:'2025-06-30',settlementDate:maturity}),/lifecycle|entitlement/);
});

test('at maturity and cash tender, largest remainders conserve half-even cash amounts through 18 places',()=>{
  const tinyBond={...bond,faceValue:'0.5',couponRate:'0'};
  for(const instrument of [equity,tinyBond]){
    const engine=new AccountingEngine([instrument]);
    for (const [i,quantity] of ['0.000000000000000001','0.000000000000000003'].entries())
      engine.apply(e('lot-'+i,'BUY',jan,{instrumentId:instrument.id,quantity,price:'0',settlementDate:jan}));
    engine.apply(instrument.assetClass==='bond'?e('close','BOND_REDEEM',maturity,{instrumentId:'B'}):
      e('close','EQUITY_CASH_TENDER',maturity,{instrumentId:'E',cashPerShare:'0.5'}));
    assert.equal(state(engine).cash,'0.000000000000000002');
    assert.deepEqual(state(engine).disposals!.map(r=>r.proceeds),['0.000000000000000001','0.000000000000000001']);
    assert.deepEqual(state(engine).lotIncome,[]);
  }
  // A positive contractual coupon below half of one ledger unit still has a
  // verifiable zero cash amount. It must be recorded before principal.
  const engine=new AccountingEngine([{...bond,faceValue:'1',couponRate:'0.1'}]);
  engine.apply(e('tiny','BUY',apr,{instrumentId:'B',quantity:'0.000000000000000001',price:'0',settlementDate:apr}));
  engine.apply(e('paid','COUPON',maturity,{instrumentId:'B',amount:'0'}));
  engine.apply(e('redemption','BOND_REDEEM',maturity,{instrumentId:'B'}));
  assert.equal(state(engine).cash,'0.000000000000000001');
});

test('malformed, premature, duplicate and overflowing lifecycle events preserve the complete book',()=>{
  const bonds=new AccountingEngine([bond,equity]); bonds.replay(bondEvents.slice(0,-2));
  function rejected(engine:AccountingEngine,event:AccountingEvent,pattern:RegExp) {
    const before=structuredClone(engine.states);
    assert.throws(()=>engine.apply(event),pattern); assert.deepEqual(engine.states,before);
  }
  const principal=bondEvents.at(-1)!;
  rejected(bonds,{...principal,effectiveDate:'2025-06-30'},/maturity/);
  rejected(bonds,principal,/final coupon/);
  rejected(bonds,{...bondEvents.at(-2)!,amount:'74.99'},/scheduled/);
  rejected(bonds,{...principal,quantity:'1'},/Unsupported/);
  rejected(bonds,{...principal,instrumentId:'E'},/instrument/);
  // The shared wire now carries confirmed TIPS cash. An ordinary bond still
  // rejects that field after its instrument profile is resolved.
  assert.equal(eventSchema.safeParse({...principal,amount:'2500'}).success,true);
  rejected(bonds,{...principal,amount:'2500'},/indexed Treasury terms/);
  const before=structuredClone(bonds.states);
  assert.throws(()=>bonds.prepareBatch([bondEvents.at(-2)!,{...principal,fee:'1'}]),/Unsupported/);
  assert.deepEqual(bonds.states,before);
  bonds.prepareBatch(bondEvents.slice(-2)).commit(); bonds.apply(principal);
  rejected(bonds,{...principal,id:'twice'},/open position/);
  const shares=new AccountingEngine([equity,bond],pooled); shares.replay(tenderEvents.slice(0,5));
  const tender=tenderEvents[5];
  for(const wrong of [{ratio:'2'},{targetInstrumentId:'B'},{quantity:'1'},{amount:'50'},{fee:'2'}]){
    assert.equal(eventSchema.safeParse({...tender,...wrong}).success,false);
    rejected(shares,{...tender,...wrong},/Unsupported/);
  }
  for (const rate of ['0','-1','1e3','NaN'])rejected(shares,{...tender,cashPerShare:rate},/cash per share/);
  rejected(shares,{...tender,cashPerShare:'999999999999999999999999999999'},/range/);
  rejected(shares,{...tender,instrumentId:'B'},/instrument/);
  shares.apply(tender); shares.apply(tender);
  rejected(shares,{...tender,id:'twice'},/open position/);
});

test('cash tender consumes pending equity delivery legs while preserving the payable; pledged equity rejects',()=>{
  const repo:Instrument={id:'R',name:'Repo',assetClass:'repo',currency:'USD',repoSide:'BORROW',principal:'100',fixedRate:'0',
    issueDate:late,maturityDate:settlement,collateralInstrumentId:'E',collateralQuantity:'1'};
  const engine=new AccountingEngine([equity,repo]); engine.replay(tenderEvents.slice(0,6));
  const s=state(engine);
  assert.deepEqual(s.pendingTrades.get('b')!.unsettledEquities,[]); assert.equal(s.payable,'50.4');
  engine.apply(e('fresh','BUY',late,{instrumentId:'E',quantity:'1',price:'1',settlementDate:late}));
  engine.apply(e('sf','SETTLE',late,{tradeId:'fresh'}));
  engine.apply(e('repo','REPO_OPEN',late,{instrumentId:'R'}));
  const before=structuredClone(engine.states);
  assert.throws(()=>engine.apply({...tenderEvents[5],id:'locked'}),/pledged collateral/);
  assert.deepEqual(engine.states,before);
});

test('tender of a spin-off lot retains parent acquisition and action provenance after a corrected distribution ratio',()=>{
  const child={...equity,id:'C'}, events=[
    e('lot','BUY',early,{instrumentId:'E',quantity:'50',price:'110',fee:'10',settlementDate:early}),
    e('spin','EQUITY_SPINOFF',late,{instrumentId:'E',targetInstrumentId:'C',ratio:'0.2',basisFraction:'0.042'}),
    e('exit','EQUITY_CASH_TENDER',settlement,{instrumentId:'C',cashPerShare:'26.38'}),
    e('spin-revision','EQUITY_SPINOFF',late,{instrumentId:'E',targetInstrumentId:'C',ratio:'0.21',basisFraction:'0.042',
      supersedes:'spin',recordedAt:'2025-01-05T00:00:00Z'}),
  ];
  const engine=new AccountingEngine([equity,child]);
  engine.replay(events,{knownAt:settlement+'T23:59:59Z'});
  const closed=()=>state(engine).disposals![0];
  assert.deepEqual([closed().lotId,closed().sourceLotId,closed().actionId,closed().acquiredDate,closed().quantity,closed().cost,
    closed().proceeds,closed().realizedPnl,closed().acquisitionFees],['["spin","lot"]','lot','spin',early,'10','231','263.8','32.8','0.42']);
  engine.replay(events);
  assert.deepEqual([closed().lotId,closed().sourceLotId,closed().actionId,closed().quantity,closed().cost,closed().proceeds,
    closed().realizedPnl],['["spin-revision","lot"]','lot','spin-revision','10.5','231','276.99','45.99']);
  assert.equal(state(engine).positions.get('E')!.lots[0].cost,'5269');
});
