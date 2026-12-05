import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent} from '../src/core/types.js';
import {getTermFixtures} from '../src/validation/term-fixtures.js';
import {accountingReport} from '../src/reports/reports.js';

const fixture=(id:string)=>getTermFixtures().find(f=>f.id===id)!;
const e=(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:'P',type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...terms});
const snapshot=(engine:AccountingEngine)=>JSON.stringify([...engine.states],(_key,value)=>value instanceof Map?[...value]:value);
const load=(id:string)=>{const f=fixture(id),engine=new AccountingEngine(f.instruments);engine.replay(f.events);return {f,engine}};
const row=(engine:AccountingEngine,asOf:string,prices:Record<string,string>)=>accountingReport(engine.states.values(),engine.instruments,engine.modules,prices,asOf)[0];

test('FX spot rejects inconsistent cash legs atomically, withdrawals cannot create negative balances',()=>{
  const {engine}=load('fx-withdrawal'),before=snapshot(engine);
  assert.throws(()=>engine.apply(e('bad','FX_SPOT','2025-01-05',{payCurrency:'EUR',payAmount:'12',receiveCurrency:'GBP',receiveAmount:'11',fxRates:{EUR:'1.5',GBP:'1.8'}})),/agree|match|equal|same|translated/i);
  assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('excess','WITHDRAWAL','2025-01-05',{currency:'EUR',fxRate:'1.5',amount:'61'})),/Insufficient/);
  assert.equal(snapshot(engine),before);assert.equal(engine.states.get('P')!.contributedCapital,'150');
  assert.throws(()=>row(engine,'2025-01-05',{}),/rate/i);
  engine.apply(e('all','WITHDRAWAL','2025-01-05',{currency:'EUR',fxRate:'1.5',amount:'60'}));
  assert.equal(row(engine,'2025-01-05',{}).nav,'84','zero foreign balance needs no rate');
});

test('failed FX batch does not mutate committed currency basis maps',()=>{
  const {engine}=load('fx-funding'),before=snapshot(engine);
  assert.throws(()=>engine.prepareBatch([e('good','FX_SPOT','2025-01-03',{payCurrency:'EUR',payAmount:'60',receiveCurrency:'USD',receiveAmount:'84',fxRates:{EUR:'1.4'}}),e('bad','WITHDRAWAL','2025-01-03',{currency:'EUR',fxRate:'1.4',amount:'91'})]));
  assert.equal(snapshot(engine),before);
});

test('forward delivery rejects early, partial, duplicate and unfunded settlement',()=>{
  const {engine,f}=load('forward-negative-mark'),before=snapshot(engine);
  assert.throws(()=>engine.apply(e('early','FORWARD_DELIVER','2025-03-14',{instrumentId:'F',fxRates:{EUR:'1.3'}})),/maturity/);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('partial','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',quantity:'0.5',fxRates:{EUR:'1.3'}})),/Unsupported/);assert.equal(snapshot(engine),before);
  const poor=new AccountingEngine(f.instruments);poor.replay(f.events.map(x=>x.type==='DEPOSIT'?{...x,amount:'119'}:x));const prior=snapshot(poor);
  assert.throws(()=>poor.apply(e('deliver','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',fxRates:{EUR:'1.3'}})),/Insufficient/);assert.equal(snapshot(poor),prior);
  engine.apply(e('deliver','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',fxRates:{EUR:'1.3'}}));
  assert.equal(engine.states.get('P')!.realizedPnl,'10');
  assert.throws(()=>engine.apply(e('again','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',fxRates:{EUR:'1.3'}})),/not open/);
});

test('FRN must have a fixing, exact coupon and final payment before redemption',()=>{
  const f=fixture('frn-accrual'),engine=new AccountingEngine(f.instruments);engine.replay(f.events.slice(0,-1));
  assert.throws(()=>row(engine,'2025-03-15',{N:'98'}),/fixing/);
  engine.apply(f.events.at(-1)!);const before=snapshot(engine);
  assert.throws(()=>engine.apply({...f.events.at(-1)!,id:'duplicate'}),/once/);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('wrong','FRN_COUPON','2025-05-27',{instrumentId:'N',amount:'21'})),/Incorrect/);assert.equal(snapshot(engine),before);
  assert.throws(()=>row(engine,'2025-05-27',{N:'100'}),/Overdue/);
  assert.throws(()=>engine.apply(e('redemption','FRN_REDEEM','2025-10-20',{instrumentId:'N'})),/coupon/);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('secondary','BUY','2025-01-02',{instrumentId:'N',quantity:'1',price:'99',settlementDate:'2025-01-02'})),/specific|lifecycle|contract/i);
});

test('correcting a paid FRN fixing requires the independent payment confirmation to change too',()=>{
  const f=fixture('frn-redemption'),engine=new AccountingEngine(f.instruments);engine.replay(f.events);const before=snapshot(engine);
  const correction={...f.events.find(x=>x.id==='fix1')!,id:'fix1-corrected',supersedes:'fix1',recordedAt:'2025-11-01T00:00:00Z',benchmarkRate:'0.05'};
  assert.throws(()=>engine.replay([...f.events,correction]),/Incorrect confirmed/);assert.equal(snapshot(engine),before);
  const confirmed={...f.events.find(x=>x.id==='coupon1')!,id:'coupon1-corrected',supersedes:'coupon1',recordedAt:'2025-11-01T00:00:01Z',amount:'24'};
  engine.replay([...f.events,correction,confirmed],{knownAt:'2025-10-31T23:59:59Z'});assert.equal(row(engine,f.asOf,{}).income,'48');
  engine.replay([...f.events,correction,confirmed]);assert.equal(row(engine,f.asOf,{}).cash,'2052');assert.equal(row(engine,f.asOf,{}).income,'52');
});

test('option exercise requires whole contracts and a valid on-expiry print; no partial close',()=>{
  const f=fixture('option-mark'),empty=new AccountingEngine(f.instruments);empty.apply(f.events[0]);const before=snapshot(empty);
  assert.throws(()=>empty.apply({...f.events[1],quantity:'1.5'}),/Whole/);assert.equal(snapshot(empty),before);
  empty.apply(f.events[1]);const opened=snapshot(empty);
  for(const bad of [e('early','OPTION_EXPIRE','2025-03-14',{instrumentId:'O',underlyingPrice:'57'}),e('missing','OPTION_EXPIRE','2025-03-15',{instrumentId:'O'}),e('negative','OPTION_EXPIRE','2025-03-15',{instrumentId:'O',underlyingPrice:'-1'}),e('partial','OPTION_EXPIRE','2025-03-15',{instrumentId:'O',quantity:'1',underlyingPrice:'57'})]){assert.throws(()=>empty.apply(bad));assert.equal(snapshot(empty),opened)}
  assert.throws(()=>row(empty,'2025-03-15',{O:'7'}),/lifecycle/);
  empty.apply(e('expire','OPTION_EXPIRE','2025-03-15',{instrumentId:'O',underlyingPrice:'57'}));
  assert.equal(row(empty,'2025-03-15',{}).nav,'2600');assert.throws(()=>empty.apply(e('duplicate','OPTION_EXPIRE','2025-03-15',{instrumentId:'O',underlyingPrice:'57'})),/not open/);
});

test('repo prevents disposal and corporate actions on pledged collateral and rejects multiple overpledges',()=>{
  const f=fixture('repo-borrow-accrual'),second={...f.instruments[1],id:'R2',collateralQuantity:'3'},engine=new AccountingEngine([...f.instruments,second]);engine.replay(f.events);const before=snapshot(engine);
  assert.throws(()=>engine.apply(e('sale','SELL','2025-01-02',{instrumentId:'E',quantity:'3',price:'100',settlementDate:'2025-01-02'})),/collateral/);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('split','EQUITY_SPLIT','2025-01-02',{instrumentId:'E',ratio:'2'})),/collateral|pledged/i);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('overpledge','REPO_OPEN','2025-01-01',{instrumentId:'R2'})),/collateral/);assert.equal(snapshot(engine),before);
  engine.apply(e('free-sale','SELL','2025-01-02',{instrumentId:'E',quantity:'2',price:'100',settlementDate:'2025-01-02'}));engine.apply(e('free-settle','SETTLE','2025-01-02',{tradeId:'free-sale'}));
  assert.equal(engine.states.get('P')!.encumbered!.get('E'),'10');assert.equal(engine.states.get('P')!.positions.get('E')!.quantity,'10');
});

test('repo cannot pledge unsettled acquisitions and failed maturity retains liability and collateral',()=>{
  const f=fixture('repo-borrow-accrual'),engine=new AccountingEngine(f.instruments);engine.replay(f.events.slice(0,2));const before=snapshot(engine);
  assert.throws(()=>engine.apply(f.events.at(-1)!),/collateral/);assert.equal(snapshot(engine),before);
  engine.replay(f.events);const opened=snapshot(engine);
  assert.throws(()=>engine.apply(e('close','REPO_CLOSE','2025-05-27',{instrumentId:'R',amount:'1020'})),/Insufficient/);assert.equal(snapshot(engine),opened);
  assert.throws(()=>engine.apply(e('partial','REPO_CLOSE','2025-05-27',{instrumentId:'R',amount:'1000'})),/Incorrect/);assert.equal(snapshot(engine),opened);
  const prepared=engine.prepareBatch([e('fund','DEPOSIT','2025-05-26',{amount:'20'}),e('close','REPO_CLOSE','2025-05-27',{instrumentId:'R',amount:'1020'})]);assert.equal(snapshot(engine),opened);prepared.commit();
  assert.equal(engine.states.get('P')!.encumbered!.size,0);assert.equal(row(engine,'2025-05-27',{E:'100'}).income,'-20');
});

test('swap coupon is net, signed and does not exchange the notional',()=>{
  const {f,engine}=load('swap-clean-mark-and-accrual'),before=snapshot(engine);
  assert.throws(()=>engine.apply(e('gross','SWAP_PAY','2025-05-27',{instrumentId:'S',amount:'24000'})),/Incorrect/);assert.equal(snapshot(engine),before);
  engine.apply(e('net','SWAP_PAY','2025-05-27',{instrumentId:'S',amount:'4000'}));assert.equal(engine.states.get('P')!.cash,'5000');assert.equal(engine.states.get('P')!.income,'4000');
  assert.throws(()=>row(engine,'2025-05-28',{S:'0'}),/fixing/);
  const receive=new AccountingEngine([{...f.instruments[0],swapSide:'RECEIVE_FIXED'}]);receive.replay(f.events.map(x=>x.type==='DEPOSIT'?{...x,amount:'10000'}:x));
  assert.equal(row(receive,'2025-03-15',{S:'500'}).accruedIncome,'-2000');
  receive.apply(e('net-pay','SWAP_PAY','2025-05-27',{instrumentId:'S',amount:'-4000'}));assert.equal(receive.states.get('P')!.cash,'6000');assert.equal(receive.states.get('P')!.income,'-4000');
});

test('swap rejects unfunded coupon, premature close, missing mark and duplicate settlement',()=>{
  const f=fixture('swap-final-settlement'),engine=new AccountingEngine(f.instruments);engine.replay(f.events.slice(0,5));const before=snapshot(engine);
  assert.throws(()=>engine.apply(e('unfunded','SWAP_PAY','2025-10-20',{instrumentId:'S',amount:'-8000'})),/Insufficient/);assert.equal(snapshot(engine),before);
  assert.throws(()=>engine.apply(e('early','SWAP_SETTLE','2025-06-01',{instrumentId:'S'})),/maturity/);assert.equal(snapshot(engine),before);
  assert.throws(()=>row(engine,'2025-06-01',{}),/Missing price/);
  engine.replay(f.events);assert.throws(()=>engine.apply(e('duplicate','SWAP_SETTLE','2025-10-20',{instrumentId:'S'})),/not open/);
});

test('term product policy and irrelevant cash fields reject instead of silently applying equity conventions',()=>{
  for(const id of ['forward-negative-mark','frn-accrual','option-mark','repo-lend-accrual','swap-clean-mark-and-accrual']){
    const f=fixture(id),instrument=f.instruments.at(-1)!;
    assert.throws(()=>new AccountingEngine(f.instruments,{pooledAverageCostBooks:{P:[instrument.id]}}),/pooled|policy|unsupported/i);
    const engine=new AccountingEngine(f.instruments);engine.apply(f.events[0]);const opening=f.events[1];const before=snapshot(engine);
    assert.throws(()=>engine.apply({...opening,fee:'1'}),/Unsupported/);assert.equal(snapshot(engine),before);
  }
});
