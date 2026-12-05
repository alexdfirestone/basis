import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingEngine } from '../src/core/engine.js';
import { EventStore } from '../src/api/store.js';
import { makeServer } from '../src/api/server.js';

test('currency mark namespace cannot be registered as a security',()=>{
  for(const id of ['FX:EUR','FX:GBP','FX:USD'])assert.throws(()=>new AccountingEngine([{id,name:id,assetClass:'equity',currency:'USD'}]),/reserved/);
});

test('a rejected currency-mark security leaves the existing foreign cash book reportable',async()=>{
  const store=new EventStore(':memory:'),server=makeServer(store);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const post=async(path:string,body:unknown)=>{
    const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json() as any};
  };
  try{
    const funded=await post('/events',[{id:'deposit',portfolioId:'P',type:'DEPOSIT',currency:'EUR',fxRate:'1.2',amount:'100',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z'}]);
    assert.equal(funded.status,201);
    const query={asOf:'2025-01-01',prices:{'FX:EUR':'1.2'}};
    const before=await post('/reports/accounting',query);
    assert.equal(before.status,200);assert.equal(before.body.portfolios[0].nav,'120');
    const rejected=await post('/instruments',[{id:'FX:EUR',name:'Collision',assetClass:'equity',currency:'USD'}]);
    assert.equal(rejected.status,400);assert.match(rejected.body.error,/reserved/);
    assert.equal(store.instruments().length,0);
    assert.deepEqual(await post('/reports/accounting',query),before);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()}
});
