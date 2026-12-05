import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingService } from '../src/api/service.js';
import { D } from '../src/core/money.js';
import { equityModule } from '../src/instruments/equity.js';
import { makeServer } from '../src/api/server.js';
import { EventStore } from '../src/api/store.js';
import type { AccountingEvent } from '../src/core/types.js';

const input = { asOf: '2025-04-01', prices: {}, includeJournals: true };
function deposit(id: string, amount: string): AccountingEvent {
  return { id, type: 'DEPOSIT', amount, portfolioId: 'P', effectiveDate: input.asOf, recordedAt: '2025-04-01T00:00:00Z' };
}
test('catchup reads committed rows once and preserves journals across retries', () => {
  const store = new EventStore(':memory:');
  try {
    const service = new AccountingService(store);
    const one = deposit('one', '10');
    service.appendEvents([one]);
    service.reportJson('bundle', input);
    const two = deposit('two', '20');
    service.appendEvents([one, two, two]);
    const expected = new AccountingService(store, {maxEntries: 0}).reportJson('bundle', input);
    const history = store.events;
    store.events = () => { throw new Error('unexpected full history read'); };
    try { assert.equal(service.reportJson('bundle', input), expected); }
    finally { store.events = history; }
  } finally { store.close(); }
});
test('retrying a superseded deposit never authorizes a withdrawal against nonexistent cash', () => {
  const store = new EventStore(':memory:');
  try {
    const service = new AccountingService(store);
    const original = deposit('original', '100');
    service.appendEvents([original]);
    service.appendEvents([{ ...deposit('replacement', '1'), supersedes: original.id }]);
    service.appendEvents([original]);
    assert.throws(() => service.appendEvents([{ ...deposit('withdraw', '50'), type: 'WITHDRAWAL' }]), /Insufficient/);
    assert.equal(store.events().length, 2);
    assert.equal(JSON.parse(service.reportJson('accounting', input)).total.cash, '1');
  } finally { store.close(); }
});
test('source event limit includes its boundary and zero keeps serialized response caching', () => {
  for(const limit of [0,1,2]){
    const store=new EventStore(':memory:');
    try {
      const service=new AccountingService(store,{maxProjectionEvents:limit});
      service.appendEvents([deposit('one','1')]);
      service.reportJson('bundle',input);
      service.appendEvents([deposit('two','2')]);
      const read=store.events.bind(store);
      let historyReads=0;
      store.events=()=>{historyReads++;return read()};
      const actual=service.reportJson('bundle',input);
      assert.equal(historyReads,limit===2?0:1);
      assert.equal(service.reportJson('bundle',input),actual);
      assert.equal(service.cacheStats().hits,1);
      assert.equal(actual,new AccountingService(store,{maxEntries:0}).reportJson('bundle',input));
    }finally{store.close()}
  }
});

test('changed Decimal formatting rebuilds projection on a response-cache miss', () => {
  const store=new EventStore(':memory:');
  const expPos=D.toExpPos;
  try {
    const service=new AccountingService(store);
    service.appendEvents([deposit('one','1')]);
    service.reportJson('bundle',input);
    const read=store.events.bind(store);
    let historyReads=0;
    store.events=()=>{historyReads++;return read()};
    D.set({toExpPos:3});
    const query={...input,prices:{unused:'3'}};
    const actual=service.reportJson('bundle',query);
    assert.equal(historyReads,1);
    assert.equal(actual,new AccountingService(store,{maxEntries:0}).reportJson('bundle',query));
  } finally { D.set({toExpPos:expPos});store.close(); }
});
test('checking module eligibility never calls a user-installed method getter', () => {
  const store=new EventStore(':memory:');
  const original=Object.getOwnPropertyDescriptor(equityModule,'marketValue')!;
  try {
    const service=new AccountingService(store);
    service.appendEvents([deposit('one','1')]);
    service.reportJson('bundle',input);
    Object.defineProperty(equityModule,'marketValue',{configurable:true,get(){throw new Error('unexpected getter access')}});
    const read=store.events.bind(store);
    let historyReads=0;
    store.events=()=>{historyReads++;return read()};
    service.reportJson('bundle',{...input,prices:{unused:'4'}});
    assert.equal(historyReads,1);
  } finally {Object.defineProperty(equityModule,'marketValue',original);store.close();}
});
test('HTTP factory forwards projection limit to the accounting service', async () => {
  const store=new EventStore(':memory:');
  const server=makeServer(store,{}, {maxProjectionEvents:0});
  try {
    store.appendEvents([deposit('one','1')]);
    const read=store.events.bind(store);
    let historyReads=0;
    store.events=()=>{historyReads++;return read()};
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/reports/bundle';
    for(const price of ['1','2','2']){
      const reply=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...input,prices:{unused:price}})});
      assert.equal(reply.status,200);
      await reply.json();
    }
    assert.equal(historyReads,2);
  } finally {await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();}
});

test('adaptive detail retains both capabilities across repricing and an ordinary append', () => {
  const store=new EventStore(':memory:');
  try {
    const service=new AccountingService(store);
    service.appendEvents([deposit('one','1')]);
    service.reportJson('accounting',input);
    service.reportJson('tax-lots',{...input,includeJournals:false});
    service.appendEvents([deposit('two','2')]);
    const expected=new AccountingService(store,{maxEntries:0}).reportJson('bundle',input);
    const read=store.events;
    store.events=()=>{throw new Error('unexpected full replay after detail upgrade')};
    try {assert.equal(service.reportJson('bundle',input),expected);}
    finally {store.events=read;}
  } finally {store.close();}
});
test('canonical corrected projection serves same-revision reads and rebuilds after an append', () => {
  const store=new EventStore(':memory:');
  try {
    const service=new AccountingService(store);
    service.appendEvents([deposit('one','100')]);
    service.appendEvents([{...deposit('replace','1'),supersedes:'one'}]);
    service.reportJson('bundle',input);
    const read=store.events.bind(store);
    let historyReads=0;
    store.events=()=>{historyReads++;return read();};
    assert.equal(JSON.parse(service.reportJson('accounting',input)).total.cash,'1');
    assert.equal(historyReads,0);
    service.appendEvents([deposit('two','2')]);
    const before=historyReads;
    assert.equal(JSON.parse(service.reportJson('accounting',input)).total.cash,'3');
    assert.equal(historyReads,before+1);
  } finally {store.close();}
});

test('temporary journal misses preserve pending lean deltas, prior cutoffs and response-cache hits', () => {
  const store=new EventStore(':memory:');
  try {
    const service=new AccountingService(store,{retainJournalProjection:false});
    const lean={...input,includeJournals:false};
    service.appendEvents([deposit('one','1')]);
    service.reportJson('accounting',lean);
    service.appendEvents([deposit('two','2')]);
    const reference=new AccountingService(store,{maxEntries:0});
    const expected=reference.reportJson('accounting',lean);
    const read=store.events.bind(store);
    let reads=0;
    store.events=()=>{reads++;return read();};
    for(const asOf of [input.asOf,'2025-03-31','2025-04-02']) {
      const request={...input,asOf};
      const count=reads;
      const actual=service.reportJson('accounting',request);
      assert.equal(reads,count+1);
      assert.equal(service.reportJson('accounting',request),actual);
      assert.equal(reads,count+1);
      assert.equal(actual,reference.reportJson('accounting',request));
    }
    assert.throws(()=>service.reportJson('bundle',{...input,asOf:'invalid'}));
    const before=reads;
    assert.equal(service.reportJson('accounting',lean),expected);
    assert.equal(reads,before);
    store.appendEvents([deposit('three','3')]);
    assert.equal(JSON.parse(service.reportJson('accounting',input)).total.cash,'6');
    const after=reads;
    assert.equal(JSON.parse(service.reportJson('accounting',lean)).total.cash,'6');
    assert.equal(reads,after+1);
  } finally {store.close();}
});
test('a cold temporary journal report never seeds a lean projection', () => {
  const store=new EventStore(':memory:');
  try {
    store.appendEvents([deposit('one','1')]);
    const service=new AccountingService(store,{retainJournalProjection:false});
    service.reportJson('accounting',input);
    const read=store.events.bind(store);
    let reads=0;
    store.events=()=>{reads++;return read();};
    const lean={...input,includeJournals:false};
    service.reportJson('accounting',lean);
    assert.equal(reads,1);
    service.reportJson('accounting',{...lean,prices:{unused:'10'}});
    assert.equal(reads,1);
  }finally{store.close();}
});
