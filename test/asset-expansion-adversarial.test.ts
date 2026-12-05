import assert from 'node:assert/strict';
import test from 'node:test';
import {AccountingEngine,type EngineOptions} from '../src/core/engine.js';
import type {AccountingEvent,DisposalMethod} from '../src/core/types.js';
import {getExpansionFixtures} from '../src/validation/expansion-fixtures.js';
import {accountingReport} from '../src/reports/reports.js';
import {reportBundle} from '../src/reports/bundle.js';

const fixture=(id:string)=>getExpansionFixtures().find(f=>f.id===id)!;
const event=(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:'P',type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...terms});
const snapshot=(engine:AccountingEngine)=>JSON.stringify([...engine.states],(_key,value)=>value instanceof Map?[...value]:value);
const row=(engine:AccountingEngine,date:string,prices:Record<string,string>)=>accountingReport(engine.states.values(),engine.instruments,engine.modules,prices,date)[0];
const methods=['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const;

for(const method of methods)test('fund ROC changes disposal basis and selection: '+method,()=>{
  const f=fixture('fund-entitlement'),options:EngineOptions=method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['F']}}:{defaultDisposalMethod:method};
  const engine=new AccountingEngine(f.instruments,options);
  const sale=event('sale','SELL','2025-01-04',{instrumentId:'F',quantity:'2',price:'5',settlementDate:'2025-01-04',...(method==='SPECIFIC'?{lotSelections:[{lotId:'A',quantity:'1'},{lotId:'B',quantity:'1'}]}:{})});
  engine.replay([...f.events,sale,event('sale-settle','SETTLE','2025-01-04',{tradeId:'sale'}),fixture('fund-cash-payment').events.at(-1)!]);
  const expected={FIFO:['18','12'],LIFO:['6','0'],HIFO:['6','0'],LOFO:['18','12'],SPECIFIC:['12','6'],POOLED_AVERAGE:['9.6','3.6']}[method];
  const actual=row(engine,'2025-01-05',{F:'5'});
  assert.equal(actual.costBasis,expected[0]);assert.equal(actual.realizedPnl,expected[1]);assert.equal(actual.nav,'116.5');assert.equal(actual.cash,'101.5');assert.equal(actual.income,'7.5');
  assert.equal(engine.states.get('P')!.positions.get('F')!.quantity,'3');
});

for(const method of methods)test('discount accretion before partial disposal: '+method,()=>{
  const f=fixture('discount-halfway'),options:EngineOptions=method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['D']}}:{defaultDisposalMethod:method};
  const engine=new AccountingEngine(f.instruments,options);
  const events=[event('deposit','DEPOSIT','2025-01-01',{amount:'1000'}),
    event('A','BUY','2025-01-01',{instrumentId:'D',quantity:'2',price:'80',settlementDate:'2025-01-01'}),event('As','SETTLE','2025-01-01',{tradeId:'A'}),
    event('B','BUY','2025-01-01',{instrumentId:'D',quantity:'2',price:'90',settlementDate:'2025-01-01'}),event('Bs','SETTLE','2025-01-01',{tradeId:'B'}),
    event('acc','DISCOUNT_ACCRETION','2025-01-06',{instrumentId:'D'}),event('sale','SELL','2025-01-06',{instrumentId:'D',quantity:'2',price:'97',settlementDate:'2025-01-06',...(method==='SPECIFIC'?{lotSelections:[{lotId:'A',quantity:'1'},{lotId:'B',quantity:'1'}]}:{})}),event('ss','SETTLE','2025-01-06',{tradeId:'sale'})];
  engine.replay(events);
  const expected={FIFO:['190','14'],LIFO:['180','4'],HIFO:['180','4'],LOFO:['190','14'],SPECIFIC:['185','9'],POOLED_AVERAGE:['185','9']}[method];
  const actual=row(engine,'2025-01-06',{D:'97'});
  assert.equal(actual.costBasis,expected[0]);assert.equal(actual.realizedPnl,expected[1]);assert.equal(actual.cash,'854');assert.equal(actual.income,'30');assert.equal(actual.nav,'1048');
  engine.apply(event('redeem','DISCOUNT_MATURITY','2025-01-11',{instrumentId:'D'}));
  assert.equal(row(engine,'2025-01-11',{}).cash,'1054');
});

test('ex-date sales retain entitlement and ex-date buys receive none regardless of source order',()=>{
  const f=fixture('fund-entitlement'),engine=new AccountingEngine(f.instruments);
  const day=[event('sale','SELL','2025-01-03',{instrumentId:'F',quantity:'2',price:'5',settlementDate:'2025-01-03'}),event('ss','SETTLE','2025-01-03',{tradeId:'sale'}),event('late','BUY','2025-01-03',{instrumentId:'F',quantity:'1',price:'5',settlementDate:'2025-01-03'}),event('ls','SETTLE','2025-01-03',{tradeId:'late'})];
  engine.replay([...f.events.slice(0,-1),...day,f.events.at(-1)!,fixture('fund-cash-payment').events.at(-1)!]);
  const actual=row(engine,'2025-01-05',{F:'5'});
  assert.equal(actual.cash,'96.5');assert.equal(actual.costBasis,'23');assert.equal(actual.realizedPnl,'12');assert.equal(actual.income,'7.5');assert.equal(actual.nav,'116.5');
  assert.ok(!engine.states.get('P')!.lotIncome!.some(r=>r.lotId==='late'));
});

test('late classification correction preserves confirmed payment cash and rewrites historical basis',()=>{
  const f=fixture('fund-cash-payment'),original=f.events.find(e=>e.type==='FUND_DISTRIBUTION')!;
  const corrected={...original,id:'reclassification',supersedes:original.id,recordedAt:'2025-02-01T00:00:00Z',ordinaryPerShare:'2',returnOfCapitalPerShare:'1'};
  const engine=new AccountingEngine(f.instruments);
  engine.replay([...f.events,corrected],{knownAt:'2025-01-31T23:59:59Z'});
  assert.equal(row(engine,f.asOf,f.prices).income,'7.5');
  engine.replay([...f.events,corrected]);const actual=row(engine,f.asOf,f.prices);
  assert.equal(actual.cash,'91.5');assert.equal(actual.costBasis,'21');assert.equal(actual.income,'12.5');assert.equal(actual.realizedPnl,'0');assert.equal(actual.unrealizedPnl,'4');assert.equal(actual.nav,'116.5');
  const before=snapshot(engine);
  assert.throws(()=>engine.replay([...f.events,{...corrected,ordinaryPerShare:'1'}]),/Payment does not match/);
  assert.equal(snapshot(engine),before,'failed replay cannot commit revised lots or cash');
});

for(const id of ['fund-entitlement','discount-halfway','split-spinoff-merger','future-long-mark'])test('failed preparation preserves every ledger object: '+id,()=>{
  const f=fixture(id),engine=new AccountingEngine(f.instruments,f.options);engine.replay(f.events);const before=snapshot(engine);
  const bad=id==='fund-entitlement'?event('bad','FUND_DISTRIBUTION_PAYMENT','2025-01-05',{instrumentId:'F',declarationId:'declaration',confirmedGrossAmount:'17.5',election:{kind:'REINVEST',price:'10',sharesIssued:'2'}}):
    id==='discount-halfway'?event('bad','DISCOUNT_MATURITY','2025-01-07',{instrumentId:'D'}):
    id==='split-spinoff-merger'?event('bad','EQUITY_SPINOFF','2025-01-05',{instrumentId:'M',targetInstrumentId:'S',ratio:'1',basisFraction:'1.1'}):
    event('bad','FUTURES_MARK','2025-01-04',{instrumentId:'X',price:'0'});
  assert.throws(()=>engine.prepareBatch([event('preface','DEPOSIT',bad.effectiveDate,{amount:'1'}),bad]));
  assert.equal(snapshot(engine),before);
});

test('reverse split and merger keep fractional shares, lineage and basis after a later sale',()=>{
  const f=fixture('split-spinoff-merger'),engine=new AccountingEngine(f.instruments);engine.replay(f.events);
  engine.apply(event('reverse','EQUITY_SPLIT','2025-01-05',{instrumentId:'M',ratio:'0.1'}));
  engine.apply(event('sale','SELL','2025-01-05',{instrumentId:'M',quantity:'0.2',price:'200',settlementDate:'2025-01-05'}));engine.apply(event('ss','SETTLE','2025-01-05',{tradeId:'sale'}));
  const b=reportBundle(engine.states.values(),engine.instruments,engine.modules,{M:'200',S:'5'},'2025-01-05');
  assert.equal(b.accounting[0].nav,'1045');assert.equal(b.accounting[0].realizedPnl,'25');assert.equal(b.accounting[0].costBasis,'65');
  assert.equal(b.disposalTaxLots[0].lotId,'["merger","A"]');assert.equal(b.disposalTaxLots[0].cost,'15');
  assert.equal(engine.states.get('P')!.positions.get('M')!.lots.find(l=>l.quantity!=='0')!.sourceLotId,'B');
});

test('futures mark is telescoping, duplicate retry is inert, and margin is not income',()=>{
  const f=fixture('future-long-mark'),engine=new AccountingEngine(f.instruments);engine.replay(f.events);
  const close=event('close','FUTURES_CLOSE','2025-01-04',{instrumentId:'X',price:'105'});engine.apply(close);const before=snapshot(engine);engine.apply(close);assert.equal(snapshot(engine),before);
  const state=engine.states.get('P')!;assert.equal(state.realizedPnl,'100');assert.equal(state.income,'0');assert.equal(state.contributedCapital,'1000');assert.equal(state.disposals![0].proceeds,'100');
  assert.throws(()=>engine.apply(event('close-again','FUTURES_CLOSE','2025-01-05',{instrumentId:'X',price:'105'})),/No open/);
  assert.throws(()=>engine.apply(event('margin-over','FUTURES_MARGIN','2025-01-05',{instrumentId:'X',amount:'101',direction:'RELEASE'})),/Insufficient/);assert.equal(snapshot(engine),before);
});

test('missing entitlement, invalid debt date and fractional contracts are rejected explicitly',()=>{
  const f=fixture('fund-cash-payment');assert.throws(()=>new AccountingEngine(f.instruments).replay(f.events.filter(e=>e.type!=='FUND_DISTRIBUTION')),/Payment does not match/);
  const d=fixture('discount-halfway');assert.throws(()=>new AccountingEngine(d.instruments).replay([...d.events,event('backward','DISCOUNT_ACCRETION','2025-01-12',{instrumentId:'D'})]),/Invalid discount/);
  const x=fixture('future-long-mark');assert.throws(()=>new AccountingEngine(x.instruments).replay(x.events.map(e=>e.type==='FUTURES_OPEN'?{...e,quantity:'1.5'}:e)),/Invalid futures opening/);
});

test('unsupported partial futures close, fees and cash merger consideration cannot be silently ignored',()=>{
  const f=fixture('future-long-mark'),engine=new AccountingEngine(f.instruments);engine.replay(f.events);
  const before=snapshot(engine);
  assert.throws(()=>engine.apply(event('partial','FUTURES_CLOSE','2025-01-04',{instrumentId:'X',quantity:'1',price:'105'})),/unsupported|field|partial|quantity/i);
  assert.equal(snapshot(engine),before);
  const empty=new AccountingEngine(f.instruments);empty.apply(f.events[0]);
  assert.throws(()=>empty.apply({...f.events[1],fee:'2'}),/unsupported|field|fee/i);
  const c=fixture('split-spinoff-merger'),corporate=new AccountingEngine(c.instruments);corporate.replay(c.events.slice(0,-1));
  assert.throws(()=>corporate.apply({...c.events.at(-1)!,amount:'10'}),/unsupported|field|cash|amount/i);
});
