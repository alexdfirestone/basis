import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountingEngine,ReplayRequiredError} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {AccountingService} from '../src/api/service.js';
import {EventStore} from '../src/api/store.js';
const equity:Instrument={id:'E',name:'Batch equity',assetClass:'equity',currency:'USD'};
const bond:Instrument={id:'B',name:'Batch bond',assetClass:'bond',currency:'USD',faceValue:'1000',couponRate:'0.06',couponFrequency:2,issueDate:'2024-01-01',maturityDate:'2030-01-01',dayCount:'30/360'};
function event(id:string,type:AccountingEvent['type'],fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate:'2025-03-01',recordedAt:'2025-03-01T00:00:00Z',...fields}}
const buy=(id:string,quantity='2',price='10',fields:Partial<AccountingEvent>={})=>event(id,'BUY',{instrumentId:'E',quantity,price,settlementDate:'2025-03-02',...fields});
const snapshot=(e:AccountingEngine)=>JSON.stringify([...e.states],(_key,value:unknown)=>value instanceof Map?[...value]:value);
function starting(){const e=new AccountingEngine([equity]);e.replay([event('fund','DEPOSIT',{amount:'1000'}),buy('a'),buy('b','3','20')]);return e}

test('batch: abandoned or partially invalid speculative work cannot change source state or event identities',()=>{
 const e=starting(),before=snapshot(e),sale=event('sale','SELL',{instrumentId:'E',quantity:'3',price:'30',settlementDate:'2025-03-02'});
 e.prepareBatch([sale]);assert.equal(snapshot(e),before);
 assert.throws(()=>e.prepareBatch([sale,event('bad','SELL',{instrumentId:'E',quantity:'999',price:'30',settlementDate:'2025-03-02'})]));assert.equal(snapshot(e),before);
 const control=starting();control.apply(sale);e.apply(sale);assert.equal(snapshot(e),snapshot(control),'discarded stage cannot reserve identities or consume lots');
});

test('batch: committed state matches ordinary execution and commit is single-use',()=>{
 const e=starting(),control=starting(),events=[event('sa','SETTLE',{tradeId:'a',effectiveDate:'2025-03-02'}),event('sb','SETTLE',{tradeId:'b',effectiveDate:'2025-03-02'}),event('div','DIVIDEND',{instrumentId:'E',amount:'5',effectiveDate:'2025-03-03'})];
 const before=snapshot(e),prepared=e.prepareBatch(events);assert.equal(snapshot(e),before);for(const ev of events)control.apply(ev);prepared.commit();assert.equal(snapshot(e),snapshot(control));const committed=snapshot(e);assert.throws(()=>prepared.commit(),/already|committed/);assert.equal(snapshot(e),committed);
});

test('batch: direct apply, replay and competing committed batches invalidate older commit closures',()=>{
 for(const mutation of ['apply','replay','batch'] as const){
  const e=starting(),prepared=e.prepareBatch([event('staged-fund','DEPOSIT',{amount:'10'})]);
  if(mutation==='apply')e.apply(event('external-fund','DEPOSIT',{amount:'5'}));
  else if(mutation==='replay')e.replay([event('fund','DEPOSIT',{amount:'1000'}),buy('a'),buy('b','3','20')]);
  else e.prepareBatch([event('other-fund','DEPOSIT',{amount:'5'})]).commit();
  const after=snapshot(e);assert.throws(()=>prepared.commit(),/stale/);assert.equal(snapshot(e),after);
 }
});

test('batch: backdated and correcting events explicitly request canonical replay without partial publication',()=>{
 const e=starting(),before=snapshot(e);
 for(const ev of [event('backdated','DEPOSIT',{amount:'5',effectiveDate:'2025-02-28'}),buy('corrected','2','11',{supersedes:'a',recordedAt:'2025-03-05T00:00:00Z'})]){
  assert.throws(()=>e.prepareBatch([event('new','DEPOSIT',{amount:'7'}),ev]),ReplayRequiredError);assert.equal(snapshot(e),before);
 }
});

test('batch: nested specific selectors canonicalize object keys and preparation snapshots mutable inputs',()=>{
 const e=starting(),control=starting();
 const sale=event('specific','SELL',{instrumentId:'E',quantity:'2',price:'30',settlementDate:'2025-03-02',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'b',quantity:'1'},{lotId:'a',quantity:'1'}]});
 const pristine=structuredClone(sale),prepared=e.prepareBatch([sale]);sale.price='999';sale.lotSelections![0].quantity='99';sale.lotSelections![1].lotId='missing';prepared.commit();control.apply(pristine);assert.equal(snapshot(e),snapshot(control));
 const reordered={...pristine,lotSelections:pristine.lotSelections!.map(s=>({quantity:s.quantity,lotId:s.lotId}))};const before=snapshot(e);e.prepareBatch([reordered]).commit();assert.equal(snapshot(e),before);
 assert.throws(()=>e.prepareBatch([{...pristine,lotSelections:[...pristine.lotSelections!].reverse()}]),/Conflicting duplicate/);assert.equal(snapshot(e),before);
});

test('batch: FIFO queue heads survive staged disposal and subsequent direct disposal',()=>{
 const e=new AccountingEngine([equity]),control=new AccountingEngine([equity]);
 for(let i=0;i<40;i++){const ev=buy(`lot-${i}`,'1',String(10+i));e.apply(ev);control.apply(ev)}
 const first=event('first-sale','SELL',{instrumentId:'E',quantity:'5',price:'100',settlementDate:'2025-03-02'});e.apply(first);control.apply(first);
 assert.ok(e.states.get('P')!.positions.get('E')!.lots.some(l=>l.quantity==='0'),'fixture must contain an untrimmed FIFO prefix');
 const next=event('staged-sale','SELL',{instrumentId:'E',quantity:'33',price:'100',settlementDate:'2025-03-02'});const before=snapshot(e);const prepared=e.prepareBatch([next]);assert.equal(snapshot(e),before);prepared.commit();control.apply(next);
 const finish=event('finish','SELL',{instrumentId:'E',quantity:'1',price:'100',settlementDate:'2025-03-02'});e.apply(finish);control.apply(finish);assert.equal(snapshot(e),snapshot(control));assert.equal(e.states.get('P')!.positions.get('E')!.quantity,'1');
});

test('batch: retrying an older identical event alongside a new append does not require replay',()=>{
 const e=starting(),control=starting(),settlement=event('settle-a','SETTLE',{tradeId:'a',effectiveDate:'2025-03-02'});e.apply(settlement);control.apply(settlement);
 const retry=buy('a'),next=event('next','DEPOSIT',{amount:'5',effectiveDate:'2025-03-03'});
 const prepared=e.prepareBatch([retry,next]);control.apply(retry);control.apply(next);prepared.commit();assert.equal(snapshot(e),snapshot(control));
});

test('batch: pooled rebasing and coupon payment do not mutate original lots before commit',()=>{
 const options={pooledAverageCostBooks:{P:['E']}};const e=new AccountingEngine([equity,bond],options),control=new AccountingEngine([equity,bond],options);
 const initial=[event('fund','DEPOSIT',{amount:'10000'}),buy('old','2','10'),buy('bond-buy','2','98',{instrumentId:'B'})];for(const ev of initial){e.apply(ev);control.apply(ev)}
 const firstBatch=[buy('new','3','30'),event('settle-bond','SETTLE',{tradeId:'bond-buy',effectiveDate:'2025-03-02'})],before=snapshot(e);const prepared=e.prepareBatch(firstBatch);assert.equal(snapshot(e),before);prepared.commit();for(const ev of firstBatch)control.apply(ev);assert.equal(snapshot(e),snapshot(control));
 const coupon=event('coupon','COUPON',{instrumentId:'B',amount:'60',effectiveDate:'2025-07-01'}),beforeCoupon=snapshot(e);e.prepareBatch([coupon]);assert.equal(snapshot(e),beforeCoupon);e.prepareBatch([coupon]).commit();control.apply(coupon);assert.equal(snapshot(e),snapshot(control));assert.deepEqual(e.states.get('P')!.positions.get('B')!.paidCouponDates,['2025-07-01']);
});

class InterleavingStore extends EventStore {
 afterDurableCommit?:()=>void;
 beforeInstrumentRead?:()=>void;
 override prepareAndAppendEvents<T>(items:AccountingEvent[],prepare:(revision:string)=>T):{prepared:T;revision:string}{const result=super.prepareAndAppendEvents(items,prepare);const callback=this.afterDurableCommit;this.afterDurableCommit=undefined;callback?.();return result}
 override instruments():Instrument[]{const callback=this.beforeInstrumentRead;this.beforeInstrumentRead=undefined;callback?.();return super.instruments()}
}
function fixture(){const dir=mkdtempSync(join(tmpdir(),'portfolio-batch-audit-')),path=join(dir,'book.sqlite'),store=new InterleavingStore(path);store.appendInstruments([equity]);const service=new AccountingService(store);return {dir,path,store,service,close:()=>{store.close();rmSync(dir,{recursive:true,force:true})}}}
const reportInput={asOf:'2025-03-05',prices:{E:'20'},includeJournals:false};
function total(service:AccountingService){return (JSON.parse(service.reportJson('accounting',reportInput)) as {total:{cash:string;nav:string}}).total}

test('batch SQL: insert failure rolls back source and audit, then identical retry publishes once',()=>{
 const f=fixture();try{
  f.service.appendEvents([event('fund','DEPOSIT',{amount:'1000'})]);const before=total(f.service),audit=f.store.verifyIntegrity(),stats=f.service.validationStats();
  f.store.db.exec("CREATE TEMP TRIGGER fail_second BEFORE INSERT ON events WHEN NEW.id='second' BEGIN SELECT RAISE(ABORT,'injected write failure'); END");
  const events=[buy('first'),buy('second','3','20')];assert.throws(()=>f.service.appendEvents(events),/injected write failure/);assert.deepEqual(total(f.service),before);assert.equal(f.store.events().length,1);assert.equal(f.store.verifyIntegrity().headHash,audit.headHash);assert.equal(f.service.validationStats().incrementalBatches,stats.incrementalBatches);
  f.store.db.exec('DROP TRIGGER fail_second');f.service.appendEvents(events);assert.equal(f.store.events().length,3);assert.equal(total(f.service).nav,'1020');
  const accepted=total(f.service);f.service.appendEvents(events);assert.deepEqual(total(f.service),accepted);assert.equal(f.store.events().length,3);f.store.verifyIntegrity();
 }finally{f.close()}
});

test('batch service: backdated funding and corrected trades use full replay and preserve prior-known reports',()=>{
 const f=fixture();try{
  f.service.appendEvents([event('fund','DEPOSIT',{amount:'1000'}),buy('buy','2','10')]);
  f.service.appendEvents([event('late','DEPOSIT',{amount:'50',effectiveDate:'2025-02-28',recordedAt:'2025-03-04T00:00:00Z'})]);
  f.service.appendEvents([buy('correction','2','15',{supersedes:'buy',recordedAt:'2025-03-05T00:00:00Z'})]);
  assert.equal(total(f.service).nav,'1060');assert.equal(f.service.validationStats().replayFallbacks,2);
  const old=JSON.parse(f.service.reportJson('accounting',{...reportInput,knownAt:'2025-03-02T23:59:59Z'}));assert.equal(old.total.nav,'1020');f.store.verifyIntegrity();
 }finally{f.close()}
});

test('batch service: external valid commit after local SQL commit cannot be mislabeled as projected revision',()=>{
 const f=fixture();let writer:EventStore|undefined;try{
  f.service.appendEvents([event('fund','DEPOSIT',{amount:'100'})]);writer=new EventStore(f.path);const external=new AccountingService(writer);
  f.store.afterDurableCommit=()=>external.appendEvents([event('external','DEPOSIT',{amount:'100'})]);
  f.service.appendEvents([event('local','WITHDRAWAL',{amount:'50'})]);
  // This is valid only if the external deposit has been incorporated in the validation projection.
  f.service.appendEvents([event('after','WITHDRAWAL',{amount:'120'})]);assert.equal(total(f.service).cash,'30');assert.ok(f.service.validationStats().rebuilds>=2);assert.equal(f.store.events().length,4);f.store.verifyIntegrity();
 }finally{writer?.close();f.close()}
});

test('batch service: report snapshot stays internally consistent while a valid external writer commits',()=>{
 const f=fixture();let writer:EventStore|undefined;try{
  f.service.appendEvents([event('fund','DEPOSIT',{amount:'1000'}),buy('buy','2','10')]);writer=new EventStore(f.path);const external=new AccountingService(writer);
  f.store.beforeInstrumentRead=()=>external.appendEvents([event('external','DEPOSIT',{amount:'100'})]);
  assert.equal(total(f.service).nav,'1020','first report must retain its already-open SQLite snapshot');
  assert.equal(total(f.service).nav,'1120','next request must invalidate the earlier snapshot cache');const before=f.service.cacheStats().hits;assert.equal(total(f.service).nav,'1120');assert.equal(f.service.cacheStats().hits,before+1);f.store.verifyIntegrity();
 }finally{writer?.close();f.close()}
});
