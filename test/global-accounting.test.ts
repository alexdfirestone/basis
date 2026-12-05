import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {D} from '../src/core/money.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';

const day=(n:number)=>'2025-01-'+String(n).padStart(2,'0');
const ev=(id:string,type:AccountingEvent['type'],n:number,terms:Partial<AccountingEvent>):AccountingEvent=>
  ({id,type,portfolioId:'P',effectiveDate:day(n),recordedAt:'2025-02-01T00:00:00Z',...terms});
const fund:Instrument={id:'F',assetClass:'fund',currency:'EUR',name:'EUR fund'};
const events:AccountingEvent[]=[
  ev('capital','DEPOSIT',1,{currency:'EUR',amount:'500',fxRate:'1.1'}),
  ev('trade','BUY',1,{instrumentId:'F',quantity:'20',price:'10',fxRate:'1.2',settlementDate:day(2)}),
  ev('pay-trade','SETTLE',2,{tradeId:'trade',fxRate:'1.3'}),
  ev('declare','FUND_DISTRIBUTION',3,{instrumentId:'F',payDate:day(4),ordinaryPerShare:'0.5',capitalGainPerShare:'0',returnOfCapitalPerShare:'2',fxRate:'1.5'}),
  ev('pay-div','FUND_DISTRIBUTION_PAYMENT',4,{instrumentId:'F',declarationId:'declare',confirmedGrossAmount:'50',election:{kind:'REINVEST',price:'20',sharesIssued:'2'},fxRate:'1.6'}),
];
function bundle(engine:AccountingEngine,n:number,prices:Record<string,string>){
  return reportBundle(engine.states.values(),engine.instruments,engine.modules,prices,day(n));
}
function verifyJournal(engine:AccountingEngine) {
  const sums=new Map<string,InstanceType<typeof D>>();
  for(const r of engine.states.get('P')!.journals)sums.set(r.eventId,(sums.get(r.eventId)??new D(0)).add(r.debit).sub(r.credit));
  for(const [id,sum] of sums)assert.equal(sum.toFixed(),'0',id);
}
test('foreign fund separates historical cost returned, distribution income, settlement FX and reinvestment',()=>{
  const engine=new AccountingEngine([fund]);engine.replay(events,{asOf:day(3)});
  const declared=bundle(engine,3,{F:'12','FX:EUR':'1.55'}),r=declared.accounting[0];
  assert.equal(r.receivable,'77.5');assert.equal(r.unsettledFxUnrealized,'2.5');
  assert.equal(r.realizedPnl,'32');assert.equal(r.income,'15');
  assert.deepEqual(r.pendingCurrencyBalances,[{tradeId:'declare',currency:'EUR',side:'DISTRIBUTION',localAmount:'50',bookAmount:'75',marketAmount:'77.5',unrealizedPnl:'2.5'}]);
  assert.equal(declared.openTaxLots[0].remainingCleanCostBasis,'192');assert.equal(declared.openTaxLots[0].localRemainingCleanCostBasis,'160');
  engine.apply(events[4]);const paid=bundle(engine,4,{F:'12','FX:EUR':'1.6'});
  assert.equal(paid.accounting[0].nav,'918.4');assert.equal(paid.accounting[0].cash,'496');assert.equal(paid.accounting[0].realizedPnl,'37');
  assert.equal(paid.holdings[0].localRecognizedIncome,'10');assert.equal(paid.holdings[0].realizedPnl,'12');
  assert.equal(paid.holdings[0].securityFxRealized,'12');assert.equal(paid.accounting[0].unrealizedPnl,'316.4');
  assert.equal(paid.lotReconciliation[0].reconciled,true);
  assert.deepEqual(paid.openTaxLots.map(l=>[l.lotId,l.localRemainingCleanCostBasis,l.remainingCleanCostBasis]),[['trade','160','192'],['pay-div','40','64']]);
  const history=ledgerHistory([fund],events,{checkpoints:[{date:day(1),prices:{F:'10','FX:EUR':'1.2'}},{date:day(4),prices:{F:'12','FX:EUR':'1.6'}}],flowTiming:'end-of-day'});
  assert.equal(history.periods[0].pnlComponents.rounding,'0');
  verifyJournal(engine);
});
test('corrected foreign declaration must match the independently supplied payment',()=>{
  const engine=new AccountingEngine([fund]);engine.replay(events);
  const amended={...events[3],id:'new-declare',supersedes:'declare',ordinaryPerShare:'0.75',recordedAt:'2025-03-01T00:00:00Z'};
  assert.throws(()=>engine.replay([...events,amended]),/match/);
  assert.equal(bundle(engine,4,{F:'12','FX:EUR':'1.6'}).accounting[0].nav,'918.4');
  const payment={...events[4],id:'new-pay',supersedes:'pay-div',confirmedGrossAmount:'55',recordedAt:'2025-03-01T00:00:00Z'};
  engine.replay([...events,amended,payment]);assert.equal(bundle(engine,4,{F:'12','FX:EUR':'1.6'}).accounting[0].nav,'926.4');
  engine.replay([...events,amended,payment],{knownAt:'2025-02-28T00:00:00Z'});assert.equal(bundle(engine,4,{F:'12','FX:EUR':'1.6'}).accounting[0].nav,'918.4');
});
test('foreign discount debt accrues local yield at recognition FX and realizes remaining FX at maturity',()=>{
  const i:Instrument={id:'D',name:'discount',currency:'EUR',assetClass:'discount-debt',issueDate:day(1),maturityDate:day(11),faceValue:'100'};
  const source=[ev('d','DEPOSIT',1,{currency:'EUR',amount:'100',fxRate:'1'}),ev('buy','BUY',1,{instrumentId:'D',quantity:'1',price:'80',fxRate:'1.25',settlementDate:day(1)}),
    ev('settle','SETTLE',1,{tradeId:'buy',fxRate:'1.1'}),ev('accrete','DISCOUNT_ACCRETION',6,{instrumentId:'D',fxRate:'1.4'}),
    ev('redeem','DISCOUNT_MATURITY',11,{instrumentId:'D',fxRate:'1.5'})];
  const engine=new AccountingEngine([i]);engine.replay(source,{asOf:day(6)});
  const mid=bundle(engine,6,{D:'90','FX:EUR':'1.4'});assert.equal(mid.openTaxLots[0].localRemainingCleanCostBasis,'90');assert.equal(mid.openTaxLots[0].remainingCleanCostBasis,'114');
  engine.apply(source[4]);const end=bundle(engine,11,{'FX:EUR':'1.5'});assert.equal(end.accounting[0].nav,'180');
  assert.equal(end.accounting[0].income,'29');assert.equal(end.accounting[0].realizedPnl,'41');assert.equal(end.accounting[0].foreignCashUnrealized,'10');
  assert.equal(end.disposalTaxLots[0].localCost,'100');assert.equal(end.disposalTaxLots[0].cost,'129');assert.equal(end.disposalTaxLots[0].securityFxRealized,'21');
  verifyJournal(engine);
});

test('HTTP foreign fund payments survive reopening and reject inconsistent revisions atomically',async()=>{
  const [{makeServer},{EventStore},{mkdtempSync,rmSync},{tmpdir},{join}]=await Promise.all([
    import('../src/api/server.js'),import('../src/api/store.js'),import('node:fs'),import('node:os'),import('node:path')]);
  const dir=mkdtempSync(join(tmpdir(),'foreign-fund-http-')),file=join(dir,'events.sqlite');
  async function open(){
    const store=new EventStore(file),server=makeServer(store);
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    return {store,async post(path:string,body:unknown,status:number){
      const address=server.address();assert.ok(address&&typeof address!=='string');
      const response=await fetch('http://127.0.0.1:'+address.port+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      const text=await response.text();assert.equal(response.status,status,text);return JSON.parse(text);
    },async close(){await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));store.close();}};
  }
  let app=await open();
  const query={asOf:day(4),prices:{F:'12','FX:EUR':'1.6'},includeJournals:true};
  try{
    await app.post('/instruments',[fund],201);await app.post('/events',events,201);
    const first=await app.post('/reports/bundle',query,200),revision=app.store.revisionToken();
    assert.equal(first.accounting[0].nav,'918.4');
    const bad={...events[3],id:'bad-declaration',supersedes:'declare',ordinaryPerShare:'0.99',recordedAt:'2025-03-01T00:00:00Z'};
    await app.post('/events',[bad],400);assert.equal(app.store.revisionToken(),revision);
    await app.close();app=await open();assert.deepEqual(await app.post('/reports/bundle',query,200),first);
  }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
});
