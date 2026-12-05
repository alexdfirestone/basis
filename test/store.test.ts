import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {EventStore,canonicalJson} from '../src/api/store.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
const instrument:Instrument={id:'A',name:'Equity',assetClass:'equity',currency:'USD'};
const event:AccountingEvent={id:'fund',portfolioId:'P',type:'DEPOSIT',amount:'100',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z'};
function temporary(){const dir=mkdtempSync(join(tmpdir(),'portfolio-store-'));return {dir,path:join(dir,'book.sqlite')}}
test('nested lot selections are preserved and canonical regardless of property order',()=>{
 assert.equal(canonicalJson({lotSelections:[{lotId:'B',quantity:'3'}],id:'S'}),'{"id":"S","lotSelections":[{"lotId":"B","quantity":"3"}]}');
 const store=new EventStore(':memory:');try{
  const sell={...event,id:'sell',type:'SELL' as const,lotSelections:[{lotId:'B',quantity:'3'}]};
  store.appendEvents([sell]);store.appendEvents([{...sell,lotSelections:[{quantity:'3',lotId:'B'}]}]);assert.deepEqual(store.events()[0],sell);
  assert.throws(()=>store.appendEvents([{...sell,lotSelections:[{lotId:'C',quantity:'3'}]}]),/collision/);
 }finally{store.close()}
});
test('restart and failed batch preserve complete source plus audit chain',()=>{
 const t=temporary();let store=new EventStore(t.path);try{
 store.appendInstruments([instrument]);store.appendEvents([event]);const first=store.verifyIntegrity();
 assert.throws(()=>store.appendEvents([{...event,id:'second'},{...event,amount:'200'}]),/collision/);
 assert.equal(store.events().length,1);assert.deepEqual(store.verifyIntegrity(),first);store.close();store=new EventStore(t.path);
 assert.deepEqual(store.verifyIntegrity(),first);assert.deepEqual(store.eventPage(0,1),[{sequence:1,event}]);assert.deepEqual(store.eventPage(1,1),[]);
 }finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
test('audit detects payload, index and chain tampering',()=>{
 for(const mutation of ["UPDATE events SET payload='{}'", "UPDATE events SET portfolio_id='altered'", "UPDATE audit_log SET entry_hash='bad'", "DELETE FROM audit_log"]){
  const store=new EventStore(':memory:');try{store.appendEvents([event]);store.db.exec(mutation);assert.throws(()=>store.verifyIntegrity(),/mismatch|Unaudited/)}finally{store.close()}
 }
});
test('online backup restores a verified consistent source history',async()=>{
 const t=temporary(),store=new EventStore(t.path);try{
 store.appendInstruments([instrument]);store.appendEvents([event]);const destination=join(t.dir,'backup.sqlite');const expected=store.verifyIntegrity();const result=await store.backup(destination);assert.equal(result.headHash,expected.headHash);assert.ok(result.pages>0);
 const restored=new EventStore(destination);try{assert.deepEqual(restored.events(),store.events());assert.deepEqual(restored.verifyIntegrity(),expected)}finally{restored.close()}
 await assert.rejects(store.backup(destination),/new file/);
 }finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
test('legacy store migration baselines existing rows without rewriting history',()=>{
 const t=temporary();const legacy=new DatabaseSync(t.path);legacy.exec('CREATE TABLE instruments(id TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE events(id TEXT PRIMARY KEY,portfolio_id TEXT NOT NULL,effective_date TEXT NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL);');legacy.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(event.id,event.portfolioId,event.effectiveDate,event.recordedAt,JSON.stringify(event));legacy.close();
 const store=new EventStore(t.path);try{assert.equal(store.verifyIntegrity().entries,1);store.appendEvents([event]);assert.equal(store.verifyIntegrity().entries,1);assert.deepEqual(store.events(),[event])}finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
test('pooled book election is immutable, durable, and required before trading history',()=>{
 const t=temporary();let store=new EventStore(t.path);try{
 store.appendInstruments([instrument]);store.appendEvents([event]);
 const policy={portfolioId:'P',instrumentId:'A',method:'POOLED_AVERAGE' as const};
 store.appendBookPolicies([policy]);
 store.appendEvents([{...event,id:'buy',type:'BUY',instrumentId:'A',quantity:'1',price:'100',settlementDate:'2025-01-02'}]);
 const before=store.verifyIntegrity();store.appendBookPolicies([policy]);assert.deepEqual(store.verifyIntegrity(),before);
 assert.throws(()=>store.appendBookPolicies([{...policy,method:'FIFO' as 'POOLED_AVERAGE'}]),/Invalid book/);
 store.appendEvents([{...event,id:'other-buy',portfolioId:'Q',type:'BUY',instrumentId:'A',quantity:'1',price:'100',settlementDate:'2025-01-02'}]);
 assert.throws(()=>store.appendBookPolicies([{...policy,portfolioId:'Q'}]),/before any trading/);
 const checkpoint=store.verifyIntegrity();store.close();store=new EventStore(t.path);assert.deepEqual(store.bookPolicies(),[policy]);assert.deepEqual(store.verifyIntegrity(),checkpoint);
 assert.throws(()=>store.appendBookPolicies([{...policy,instrumentId:'missing'}]),/Unknown policy instrument/);
 }finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
test('book policy batches rollback and backup keeps elected policy with verified audit chain',async()=>{
 const t=temporary(),store=new EventStore(t.path);try{
 store.appendInstruments([instrument]);const policy={portfolioId:'P',instrumentId:'A',method:'POOLED_AVERAGE' as const};const before=store.verifyIntegrity();
 assert.throws(()=>store.appendBookPolicies([policy,{...policy,instrumentId:'missing'}]),/Unknown policy/);assert.deepEqual(store.bookPolicies(),[]);assert.deepEqual(store.verifyIntegrity(),before);
 store.appendBookPolicies([policy]);const destination=join(t.dir,'policy-backup.sqlite');await store.backup(destination);const restored=new EventStore(destination);try{assert.deepEqual(restored.bookPolicies(),[policy]);assert.deepEqual(restored.verifyIntegrity(),store.verifyIntegrity())}finally{restored.close()}
 store.db.exec("UPDATE book_policies SET portfolio_id='wrong'");assert.throws(()=>store.verifyIntegrity(),/index mismatch/);
 }finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
test('v2 to current migration preserves the existing audit head and admits policy entries',()=>{
 const t=temporary();let store=new EventStore(t.path);try{
 store.appendInstruments([instrument]);store.appendEvents([event]);const head=store.verifyIntegrity().headHash;
 // Construct the exact v2 audit constraint/source schema for a migration regression.
 store.db.exec(`DROP TABLE market_observations;DROP TABLE book_policies;ALTER TABLE audit_log RENAME TO audit_log_v3;
 CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
 INSERT INTO audit_log SELECT * FROM audit_log_v3;DROP TABLE audit_log_v3;DELETE FROM schema_migrations WHERE version>=3;PRAGMA user_version=2;`);
 store.close();store=new EventStore(t.path);assert.equal(store.verifyIntegrity().headHash,head);assert.equal(store.verifyIntegrity().schemaVersion,4);
 store.appendBookPolicies([{portfolioId:'P',instrumentId:'A',method:'POOLED_AVERAGE'}]);assert.equal(store.verifyIntegrity().entries,3);
 }finally{store.close();rmSync(t.dir,{recursive:true,force:true})}
});
