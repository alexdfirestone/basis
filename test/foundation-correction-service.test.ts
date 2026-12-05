import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { EventStore,canonicalJson } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';
import type { AccountingEvent } from '../src/core/types.js';
import { D,nativeDecimalEnvironment } from '../src/core/money.js';
import { equityModule } from '../src/instruments/index.js';

const day='2025-01-01';
function deposit(id:string,portfolioId='one',amount='100',supersedes?:string):AccountingEvent {
  return {id,portfolioId,type:'DEPOSIT',amount,effectiveDate:day,recordedAt:day+'T12:00:00Z',...(supersedes?{supersedes}:{})};
}
function withBook(run:(store:EventStore,service:AccountingService)=>void) {
  const store=new EventStore(':memory:');
  try{
    store.appendEvents([deposit('first'),deposit('other','two')]);
    run(store,new AccountingService(store));
  }finally{store.close();}
}
const firstRevision=()=>deposit('revision','one','80','first');
const secondRevision=()=>deposit('again','one','70','revision');
const cash=(service:AccountingService)=>JSON.parse(service.reportJson('accounting',{asOf:'2025-01-30',prices:{},includeJournals:false})).total.cash;

test('native cold and warm validation replay all rows of the affected portfolio, including a pre-funding withdrawal',()=>withBook((store,service)=>{
  const outflow={...deposit('spent','one','60'),type:'WITHDRAWAL' as const,effectiveDate:'2025-01-02'};
  store.appendEvents([outflow]);
  const mutable=firstRevision();
  service.appendEvents([mutable]);
  mutable.amount='9000';
  service.appendEvents([secondRevision()]);
  assert.deepEqual(service.correctionStats(),{scopedBatches:2,scopedRows:7});
  assert.equal(cash(service),'110');
  const head=store.verifyIntegrity();
  assert.throws(()=>service.appendEvents([{...deposit('too-late','one','99','again'),effectiveDate:'2025-01-03'}]),/Insufficient cash/);
  assert.deepEqual(store.verifyIntegrity(),head);
  assert.equal(cash(service),'110');
  service.appendEvents([secondRevision()]);
  assert.deepEqual(store.verifyIntegrity(),head);
  assert.equal(cash(service),'110');
}));

test('source partition guard requires closed trade, entitlement, lot and correction references',()=>{
  for(const extension of [{tradeId:'first'},{declarationId:'first'},{tradeId:'does-not-exist'}]){
    withBook((store,service)=>{
      // A superseded row can contain a reference that is absent from its
      // replacement. Scope admission checks the entire durable source.
      store.appendEvents([{...deposit('odd','two','1'),...extension},deposit('clean','two','1','odd')]);
      service.appendEvents([firstRevision()]);
      assert.equal(service.correctionStats().scopedBatches,0);
      assert.equal(cash(service),'181');
    });
  }
  withBook((store,service)=>{
    store.appendEvents([deposit('["future","successor"]','two')]);
    service.appendEvents([firstRevision()]);
    assert.equal(service.correctionStats().scopedBatches,0);
  });
});

test('scope refuses globally occupied IDs, branching or backwards revisions and validates the following noncash batch',()=>withBook((store,service)=>{
  service.appendEvents([firstRevision()]);
  const initial=store.verifyIntegrity();
  for(const bad of [{...secondRevision(),id:'other'},deposit('branch','one','80','first'),{...secondRevision(),recordedAt:'2024-01-01T00:00:00Z'}]) {
    assert.throws(()=>service.appendEvents([bad]),/duplicate|collision|Branching|predates/);
    assert.deepEqual(store.verifyIntegrity(),initial);
  }
  const badBuy={id:'buy',portfolioId:'one',effectiveDate:day,recordedAt:day+'T12:00:00Z',type:'BUY' as const,instrumentId:'missing',quantity:'1',price:'1',settlementDate:day};
  assert.throws(()=>service.appendEvents([badBuy]),/Unknown instrument/);
  assert.deepEqual(store.verifyIntegrity(),initial);
  service.appendEvents([secondRevision()]);
  assert.equal(cash(service),'170');
}));

test('a previously accepted scope cannot hide an external or unaudited same-connection ledger change',()=>withBook((store,service)=>{
  service.appendEvents([firstRevision()]);
  store.db.prepare('UPDATE events SET payload=? WHERE id=?').run(canonicalJson({...deposit('other','two'),type:'WITHDRAWAL'}),'other');
  const length=store.events().length;
  assert.throws(()=>service.appendEvents([secondRevision()]),/Insufficient cash/);
  assert.equal(store.events().length,length);
  assert.equal(service.correctionStats().scopedBatches,1);
}));

test('a table replacement invalidates a certificate even when SQLite row-change counters and audit head remain identical',()=>withBook((store,service)=>{
  store.db.exec(`CREATE TABLE replacement_events AS SELECT * FROM events;
    UPDATE replacement_events SET payload=json_set(payload,'$.type','WITHDRAWAL') WHERE id='other'`);
  service.appendEvents([firstRevision()]);
  const revision=store.revisionToken();
  const changes=()=>store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const before=changes();
  store.db.exec('ALTER TABLE events RENAME TO old_events; ALTER TABLE replacement_events RENAME TO events');
  assert.equal(changes(),before);assert.notEqual(store.revisionToken(),revision);
  assert.throws(()=>service.appendEvents([secondRevision()]),/Insufficient cash/);
  assert.equal(service.correctionStats().scopedBatches,1);
}));

test('a SQLite trigger can alter unrelated events during insert and therefore disables retained validation',()=>withBook((store,service)=>{
  service.appendEvents([firstRevision()]);
  store.db.exec(`CREATE TEMP TRIGGER poison AFTER INSERT ON events BEGIN
    UPDATE events SET payload=json_set(payload,'$.type','WITHDRAWAL') WHERE id='other';
    END`);
  service.appendEvents([secondRevision()]);
  assert.equal(service.correctionStats().scopedBatches,1);
  store.db.exec('DROP TRIGGER poison');
  assert.throws(()=>service.appendEvents([deposit('last','one','80','again')]),/Insufficient cash/);
}));

test('cash scope rechecks complete Decimal dispatch and the catalogue under modified callbacks',()=>withBook((store,service)=>{
  store.appendInstruments([{id:'E',assetClass:'equity',currency:'USD',name:'E'}]);
  service.appendEvents([firstRevision()]);
  const original=Object.getOwnPropertyDescriptor(D.prototype,'sin')!;
  try{
    Object.defineProperty(D.prototype,'sin',{configurable:true,get(){throw Error('unexpected getter call')}});
    assert.equal(nativeDecimalEnvironment(),false);
    service.appendEvents([secondRevision()]);
    assert.equal(service.correctionStats().scopedBatches,1);
  }finally{Object.defineProperty(D.prototype,'sin',original);}
  assert.equal(nativeDecimalEnvironment(),true);
  service.appendEvents([deposit('last','one','80','again')]);
  const method=Object.getOwnPropertyDescriptor(equityModule,'validate')!;
  try{
    Object.defineProperty(equityModule,'validate',{...method,value:()=>{throw Error('changed registry validator')}});
    assert.throws(()=>service.appendEvents([deposit('no','one','70','last')]),/changed registry validator/);
  }finally{Object.defineProperty(equityModule,'validate',method);}
}));

test('joined audit verification matches the original hash bytes and disambiguates overlapping ids and record dates',()=>{
  const store=new EventStore(':memory:');
  try{
    const id='q"\\𐐷\n',instrument={id,assetClass:'equity' as const,currency:'USD' as const,name:'Ε'};
    store.appendInstruments([instrument]);store.appendEvents([deposit(id)]);
    store.appendBookPolicies([{instrumentId:id,portfolioId:'other',method:'POOLED_AVERAGE'}]);
    let previousHash='0'.repeat(64),sequence=0;
    const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
    for(const row of store.db.prepare('SELECT * FROM audit_log ORDER BY sequence').iterate()){
      const entry={sequence:++sequence,entity:row.entity,entityId:row.entity_id,payloadHash:row.payload_hash,previousHash,recordedAt:row.recorded_at};
      previousHash=sha(canonicalJson(entry));assert.equal(row.entry_hash,previousHash);
    }
    const expected={entries:3,schemaVersion:4,headHash:previousHash};
    assert.deepEqual(store.readSnapshot(()=>store.verifyIntegrity()),expected);
    store.db.exec("UPDATE events SET recorded_at='2025-01-03T00:00:00Z'");
    assert.throws(()=>store.verifyIntegrity(),/index mismatch/);
  }finally{store.close();}
});

test('accounting positions expose successor lot lineage and omit private identity reservations',()=>{
  const originalId=JSON.stringify(['prior','real-buy']);
  for(const type of ['EQUITY_MERGER','EQUITY_SPINOFF'] as const){
    const store=new EventStore(':memory:');
    try{
      store.appendInstruments(['E','T'].map(id=>({id,assetClass:'equity',currency:'USD',name:id})));
      const service=new AccountingService(store),base={portfolioId:'one',effectiveDate:day,recordedAt:day+'T12:00:00Z'};
      service.appendEvents([deposit('fund'),{...base,id:originalId,type:'BUY',instrumentId:'E',price:'10',quantity:'2',settlementDate:day},
        {...base,id:'settled',type:'SETTLE',tradeId:originalId}]);
      const input={asOf:day,prices:{E:'10',T:'5'},includeJournals:true};
      const initial=JSON.parse(service.reportJson('accounting',input)).positions[0].positions[0];
      assert.equal(Object.hasOwn(initial,'corporateLotIds'),false);
      assert.equal(initial.lots[0].id,originalId);
      assert.equal(initial.lots[0].cost,'20');
      const next='2025-01-02',merger=type==='EQUITY_MERGER';
      service.appendEvents([{...base,id:'action',type,effectiveDate:next,recordedAt:next+'T12:00:00Z',instrumentId:'E',
        targetInstrumentId:'T',ratio:'2',...(merger?{}:{basisFraction:'0.25'})}]);
      const report=JSON.parse(service.reportJson('accounting',{...input,asOf:next}));
      const [parent,child]=report.positions[0].positions;
      for(const position of [parent,child])assert.equal(Object.hasOwn(position,'corporateLotIds'),false);
      assert.equal(parent.quantity,merger?'0':'2');assert.equal(child.quantity,'4');
      assert.deepEqual([child.lots[0].id,child.lots[0].sourceLotId,child.lots[0].actionId,child.lots[0].cost],
        [JSON.stringify(['action',originalId]),originalId,'action',merger?'20':'5']);
      assert.equal(report.total.nav,merger?'100':'120');
    }finally{store.close();}
  }
});
