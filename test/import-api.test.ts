import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {AccountingService} from '../src/api/service.js';
import {commitImport} from '../src/api/import-workflow.js';
import {syntheticNote} from '../src/validation/memory-note-checks.js';
import {makeServer} from '../src/api/server.js';
import {EventStore,canonicalJson} from '../src/api/store.js';

const source={sha256:'a'.repeat(64),page:1,row:'cash-1'};
const value={type:'DEPOSIT',id:'dep',portfolioId:'P',effectiveDate:'2025-03-01',recordedAt:'2025-03-01T08:00:00Z',amount:'100'};
const packet={adapterVersion:'custody-demo/1',instruments:[],openingEvents:[],events:[{source,value}]};
const digest=(x:unknown)=>createHash('sha256').update(canonicalJson(x)).digest('hex');

test('pinned workflow validates privately, commits atomically, compares scoped observations and replays original receipts',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'import-http-')),file=join(dir,'book.sqlite');
  let store=new EventStore(file);
  let server=makeServer(store,{readToken:'read',writeToken:'write'});
  async function listen(){await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))}
  async function close(){await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()}
  async function post(route:string,body:unknown,token='read',status=200){
    const response=await fetch('http://127.0.0.1:'+(server.address() as {port:number}).port+route,{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body),
    });
    const json=await response.json() as Record<string,any>;
    assert.equal(response.status,status,JSON.stringify(json));
    return json;
  }
  try{
    await listen();
    const old=store.revisionToken();
    const valid=await post('/v1/imports/validate',{packet});
    assert.equal(valid.valid,true);
    assert.equal(valid.packetDigest,digest(packet));
    assert.equal(store.revisionToken(),old);
    const commit={packet,expectedHead:valid.auditHead,packetDigest:valid.packetDigest,idempotencyKey:'run-1'};
    await post('/v1/imports/commit',commit,'read',401);
    const tampered={...packet,events:[{source:{...source,row:'different'},value}]};
    await post('/v1/imports/commit',{...commit,packet:tampered},'write',409);
    const bad={...packet,instruments:[{source,value:{id:'E',currency:'USD',assetClass:'equity',name:'Equity'}}],events:[
      ...packet.events,{source,value:{...value,id:'bad',type:'SELL',instrumentId:'E',quantity:'1',price:'2',settlementDate:'2025-03-03',amount:undefined}},
    ]};
    const failed=await post('/v1/imports/validate',{packet:bad});
    assert.equal(failed.valid,false);
    await post('/v1/imports/commit',{...commit,packet:bad,packetDigest:digest(bad)},'write',400);
    assert.deepEqual(store.events(),[]);
    assert.deepEqual(store.instruments(),[]);
    assert.equal(store.auditHead(),valid.auditHead);
    const receipt=await post('/v1/imports/commit',commit,'write',201);
    assert.equal(receipt.auditHead,store.auditHead());
    await post('/v1/imports/commit',{...commit,idempotencyKey:'stale'},'write',409);
    const query={asOf:'2025-03-01',prices:{},portfolioIds:['P']};
    const obs={path:['portfolios',{where:{portfolioId:'P'}},'nav'],expected:'100.001',tolerance:'0.001',source};
    const reconcile={expectedHead:receipt.auditHead,report:{kind:'accounting',input:query},observations:[obs]};
    const matched=await post('/v1/reconciliations',reconcile);
    assert.equal(matched.passed,true);
    assert.equal(matched.coverage,'submitted-fields');
    assert.equal(matched.comparisons[0].difference,'-0.001');
    const pinned=await post('/v1/reports/accounting',{...query,expectedHead:receipt.auditHead});
    assert.equal(pinned.reportDigest,matched.reportDigest);
    const missed=await post('/v1/reconciliations',{...reconcile,observations:[{...obs,path:['missing']},{...obs,tolerance:'0.0009'}]});
    assert.deepEqual(missed.comparisons.map((r:{passed:boolean})=>r.passed),[false,false]);
    const invalid=await post('/v1/imports/validate',{packet:{...packet,events:[{source,value:{...value,amount:3}}]}});
    assert.ok(invalid.errors.some((error:{path:(string|number)[]})=>error.path.join('.')==='events.0.value.amount'));
    await close();store=new EventStore(file);server=makeServer(store,{readToken:'read',writeToken:'write'});await listen();
    assert.deepEqual(await post('/v1/reconciliations',reconcile),matched);
    await post('/events',[{...value,id:'later'}],'write',201);
    assert.deepEqual(await post('/v1/imports/commit',commit,'write',201),receipt);
    await post('/v1/imports/commit',{...commit,packet:tampered,packetDigest:digest(tampered)},'write',409);
    await post('/v1/reconciliations',reconcile,'read',409);
    await post('/v1/reports/accounting',{...query,expectedHead:receipt.auditHead},'read',409);
    store.db.prepare('UPDATE import_receipts SET packet=? WHERE id=?').run(canonicalJson(tampered),commit.idempotencyKey);
    assert.throws(()=>store.verifyIntegrity(),/receipt or ledger anchor mismatch/);
    const tail=store.auditHead();
    const altered:Record<string,unknown>={...receipt,packetDigest:digest(tampered)};
    store.db.prepare('UPDATE import_receipts SET receipt=? WHERE id=?').run(canonicalJson(altered),commit.idempotencyKey);
    assert.equal(store.auditHead(),tail);
    assert.throws(()=>store.verifyIntegrity(),/receipt or ledger anchor mismatch/);
    const {auditHead,...forgedMarker}=altered;
    store.db.prepare('UPDATE import_receipts SET marker=? WHERE id=?').run(canonicalJson(forgedMarker),commit.idempotencyKey);
    assert.equal(store.auditHead(),tail);
    assert.throws(()=>store.verifyIntegrity(),/Audit source mismatch/);
  }finally{if(server.listening)await close();rmSync(dir,{recursive:true,force:true})}
});


test('first import preserves every legacy v5 audit entry and instrument fact',()=>{
  const store=new EventStore(':memory:');
  try{
    const note=syntheticNote(),day=note.noteTerms!.periods[0].fixDate;
    store.appendInstruments([note]);
    new AccountingService(store).appendLedgerBatch([{
      id:'observation',type:'NOTE_OBSERVATION',instrumentId:note.id,effectiveDate:day,index:1,
      levels:{A:'55',B:'220',C:'280'},observedCloseAt:day+'T20:00:00Z',
      evidenceAvailableAt:day+'T20:05:00Z',recordedAt:day+'T21:00:00Z',sourceRef:'agent-1',
    }],[]);
    const facts=store.instrumentFacts();
    const prior=store.db.prepare('SELECT * FROM audit_log ORDER BY sequence').all();
    assert.equal(store.verifyIntegrity().schemaVersion,5);
    const receipt=commitImport(store,{packet,packetDigest:digest(packet),idempotencyKey:'first',expectedHead:store.auditHead()});
    assert.equal(store.auditHead(),receipt.auditHead);
    assert.equal(store.verifyIntegrity().schemaVersion,6);
    assert.deepEqual(store.instrumentFacts(),facts);
    const rows=store.db.prepare('SELECT * FROM audit_log ORDER BY sequence').all();
    assert.deepEqual(rows.slice(0,prior.length),prior);
    assert.deepEqual(rows.slice(prior.length).map(row=>row.entity),['event','import-packet']);
  }finally{store.close()}
});
