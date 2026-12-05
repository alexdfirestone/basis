import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventStore } from '../src/api/store.js';
import { makeServer } from '../src/api/server.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';

const date=(day:number)=>`2025-01-${String(day).padStart(2,'0')}`;
function event(id:string,type:AccountingEvent['type'],day:number,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date(day),recordedAt:date(day)+'T12:00:00Z',...fields};
}
async function open(path:string) {
  const store=new EventStore(path),server=makeServer(store);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  return {store,async post(path:string,body:unknown,status=200):Promise<any> {
    const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const payload=await response.json();assert.equal(response.status,status,JSON.stringify(payload));return payload;
  },async close(){await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()}};
}
const instruments:Instrument[]=[
  {id:'U',name:'Fund',assetClass:'fund',currency:'USD'},
  {id:'D',name:'Bill',assetClass:'discount-debt',currency:'USD',faceValue:'100',issueDate:date(1),maturityDate:date(5)},
  ...['E','S','M'].map(id=>({id,name:id,assetClass:'equity' as const,currency:'USD' as const})),
  {id:'F',name:'Future',assetClass:'future',currency:'USD',multiplier:'10',expiryDate:date(10)},
];
const history:AccountingEvent[]=[
  event('capital','DEPOSIT',1,{amount:'10000'}),
  event('fund-buy','BUY',1,{instrumentId:'U',quantity:'10',price:'10',settlementDate:date(1)}),
  event('fund-settle','SETTLE',1,{tradeId:'fund-buy'}),
  event('debt-buy','BUY',1,{instrumentId:'D',quantity:'1',price:'96',settlementDate:date(1)}),
  event('debt-settle','SETTLE',1,{tradeId:'debt-buy'}),
  event('equity-buy','BUY',1,{instrumentId:'E',quantity:'4',price:'20',settlementDate:date(1)}),
  event('equity-settle','SETTLE',1,{tradeId:'equity-buy'}),
  event('future-open','FUTURES_OPEN',1,{instrumentId:'F',quantity:'2',price:'100',side:'LONG'}),
  event('future-margin','FUTURES_MARGIN',1,{instrumentId:'F',amount:'200',direction:'POST'}),
  event('distribution','FUND_DISTRIBUTION',2,{instrumentId:'U',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'1',payDate:date(3)}),
  event('split','EQUITY_SPLIT',2,{instrumentId:'E',ratio:'2'}),
  event('spin','EQUITY_SPINOFF',3,{instrumentId:'E',targetInstrumentId:'S',ratio:'0.5',basisFraction:'0.25'}),
  event('payment','FUND_DISTRIBUTION_PAYMENT',3,{instrumentId:'U',declarationId:'distribution',confirmedGrossAmount:'20',election:{kind:'CASH'}}),
  event('accretion','DISCOUNT_ACCRETION',3,{instrumentId:'D'}),
  event('variation','FUTURES_MARK',3,{instrumentId:'F',price:'101'}),
  event('merger','EQUITY_MERGER',4,{instrumentId:'E',targetInstrumentId:'M',ratio:'0.5'}),
  event('maturity','DISCOUNT_MATURITY',5,{instrumentId:'D'}),
  event('future-close','FUTURES_CLOSE',5,{instrumentId:'F',price:'102'}),
  event('margin-release','FUTURES_MARGIN',5,{instrumentId:'F',amount:'200',direction:'RELEASE'}),
];
const query={asOf:date(5),prices:{U:'8',S:'5',M:'15'},includeJournals:true};

test('expanded instruments survive HTTP, SQLite restart, correction replay and ledger-history attribution',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'portfolio-expansion-http-')),path=join(folder,'ledger.sqlite');
  let app=await open(path);
  try{
    await app.post('/instruments',instruments,201);
    await app.post('/events',history,201);
    const original=await app.post('/reports/bundle',query);
    const row=original.accounting[0];
    // 10,000 - (100+96+80) + distribution 20 + bill redemption 100 + total variation 40.
    assert.equal(row.cash,'9884');assert.equal(row.marketValue,'160');assert.equal(row.costBasis,'170');
    assert.equal(row.realizedPnl,'40');assert.equal(row.income,'14');assert.equal(row.unrealizedPnl,'-10');
    assert.equal(row.nav,'10044');assert.equal(row.collateral,'0');assert.equal(row.receivable,'0');assert.equal(row.payable,'0');
    assert.equal(original.openTaxLots.length,3);assert.ok(original.lotReconciliation[0].reconciled);
    assert.deepEqual(original.holdings.map((h:any)=>[h.instrumentId,h.quantity]).sort(),[['M','4'],['S','4'],['U','10']]);
    assert.deepEqual(original.disposalTaxLots.map((d:any)=>[d.method,d.proceeds,d.cost]).sort(),[['FUTURES_CLOSE','40','0'],['MATURITY','100','100']]);
    const balances=new Map<string,number>();
    for(const entry of original.journals)balances.set(entry.eventId,(balances.get(entry.eventId)??0)+Number(entry.debit)-Number(entry.credit));
    assert.ok([...balances.values()].every(value=>value===0));
    const ledger=await app.post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[
      {date:date(1),prices:{U:'10',D:'96',E:'20',F:'100'}},{date:date(5),prices:query.prices}]});
    assert.equal(ledger.timeWeightedReturn,'0.0044');assert.equal(ledger.periods[0].pnl,'44');
    assert.deepEqual(ledger.periods[0].pnlComponents,{realized:'40',unrealized:'-10',recognizedIncome:'14',netAccruedIncome:'0',fees:'0',rounding:'0'});
    const revision=app.store.revisionToken();
    await app.post('/events',history,201);assert.equal(app.store.revisionToken(),revision);
    const correction=event('reclass','FUND_DISTRIBUTION',2,{instrumentId:'U',ordinaryPerShare:'0.5',capitalGainPerShare:'0',returnOfCapitalPerShare:'1.5',payDate:date(3),supersedes:'distribution',recordedAt:date(10)+'T00:00:00Z'});
    await app.post('/events',[correction],201);
    const corrected=await app.post('/reports/bundle',query);
    assert.equal(corrected.accounting[0].cash,'9884');assert.equal(corrected.accounting[0].income,'9');
    assert.equal(corrected.accounting[0].costBasis,'165');assert.equal(corrected.accounting[0].nav,'10044');
    const known=await app.post('/reports/bundle',{...query,knownAt:date(6)+'T00:00:00Z'});
    assert.deepEqual({...known,knownAt:null},original);
    const afterCorrection=app.store.revisionToken();
    await app.post('/events',[history.find(e=>e.id==='distribution')],201);assert.equal(app.store.revisionToken(),afterCorrection);
    assert.deepEqual(await app.post('/reports/bundle',query),corrected);
    await app.close();app=await open(path);
    assert.deepEqual(await app.post('/reports/bundle',query),corrected);
    assert.deepEqual({...await app.post('/reports/bundle',{...query,knownAt:date(6)+'T00:00:00Z'}),knownAt:null},original);
  }finally{await app.close();rmSync(folder,{recursive:true,force:true})}
});

test('expanded HTTP writes preserve durable state on economic and SQL failures',async()=>{
  const app=await open(':memory:');
  try{
    await app.post('/instruments',instruments,201);await app.post('/events',history,201);
    const before=await app.post('/reports/bundle',query),revision=app.store.revisionToken(),count=app.store.events().length;
    const integrity=app.store.verifyIntegrity();
    await app.post('/events',[
      event('must-rollback','DEPOSIT',6,{amount:'100'}),
      event('second-payment','FUND_DISTRIBUTION_PAYMENT',6,{instrumentId:'U',declarationId:'distribution',confirmedGrossAmount:'20',election:{kind:'CASH'}}),
    ],400);
    assert.equal(app.store.events().length,count);assert.equal(app.store.revisionToken(),revision);
    assert.deepEqual(await app.post('/reports/bundle',query),before);
    app.store.db.exec("CREATE TEMP TRIGGER deny_insert BEFORE INSERT ON events WHEN NEW.id='sql-failure' BEGIN SELECT RAISE(ABORT,'injected SQL failure'); END");
    // Schema changes invalidate projections even without source-row changes.
    // Compare failed-write atomicity against the post-DDL revision.
    const triggerRevision=app.store.revisionToken();assert.notEqual(triggerRevision,revision);
    await app.post('/events',[event('sql-failure','DEPOSIT',6,{amount:'100'})],400);
    assert.equal(app.store.events().length,count);assert.equal(app.store.revisionToken(),triggerRevision);
    assert.deepEqual(app.store.verifyIntegrity(),integrity);
    app.store.db.exec('DROP TRIGGER deny_insert');
    const removedTriggerRevision=app.store.revisionToken();assert.notEqual(removedTriggerRevision,triggerRevision);
    await app.post('/events',[{...event('unknown-economics','FUTURES_OPEN',6,{instrumentId:'F',quantity:'1',price:'100',side:'LONG'}),leverage:'50'}],400);
    await app.post('/instruments',[{id:'unsupported',name:'Fund',assetClass:'fund',currency:'USD',withholdingRate:'0.2'}],400);
    assert.equal(app.store.revisionToken(),removedTriggerRevision);assert.deepEqual(await app.post('/reports/bundle',query),before);
    assert.deepEqual(app.store.verifyIntegrity(),integrity);
  }finally{await app.close()}
});
