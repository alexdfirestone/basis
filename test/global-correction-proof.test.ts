import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';

const date='2025-01-02';
const event=(id:string,type:AccountingEvent['type'],data:Partial<AccountingEvent>):AccountingEvent=>({
  id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...data,
});
const instrument:Instrument={id:'E',name:'Foreign equity',currency:'EUR',assetClass:'equity'};
const query={asOf:date,prices:{E:'110','FX:EUR':'1.5'},includeJournals:true};
function seed(store:EventStore,lotId='p-buy') {
  store.appendInstruments([instrument]);
  store.appendEvents([
    event('p-funding','DEPOSIT',{amount:'200'}),event('q-funding','DEPOSIT',{portfolioId:'Q',currency:'EUR',amount:'100',fxRate:'1'}),
    event('p-exchange','FX_SPOT',{payCurrency:'USD',payAmount:'100',receiveCurrency:'EUR',receiveAmount:'100',fxRates:{EUR:'1'}}),
    event(lotId,'BUY',{instrumentId:'E',quantity:'1',price:'100',fxRate:'1.1',settlementDate:date}),event('p-settlement','SETTLE',{tradeId:lotId,fxRate:'1.2'}),
  ]);
}
const correction=(id:string,supersedes:string,amount:string)=>event(id,'DEPOSIT',{supersedes,amount,recordedAt:'2025-02-01T12:00:00Z'});

test('native foreign book can validate an isolated USD revision without skipping currency funding or durable rollback',()=>{
  const store=new EventStore(':memory:');
  try {
    seed(store);const service=new AccountingService(store);
    const prior=store.revisionToken();
    assert.throws(()=>service.appendEvents([correction('invalid','p-funding','90')]),/Insufficient/);
    assert.equal(store.revisionToken(),prior);assert.equal(service.correctionStats().scopedBatches,0);
    service.appendEvents([correction('a','p-funding','180')]);
    assert.deepEqual(service.correctionStats(),{scopedBatches:1,scopedRows:5});
    const row=JSON.parse(service.reportJson('bundle',query)).accounting.find((r:{portfolioId:string})=>r.portfolioId==='P');
    assert.equal(row.cash,'80');assert.equal(row.nav,'245');assert.equal(row.realizedPnl,'10');
    service.appendEvents([correction('b','a','220')]);
    assert.deepEqual(service.correctionStats(),{scopedBatches:2,scopedRows:11});
    assert.equal(JSON.parse(service.reportJson('bundle',query)).accounting.find((r:{portfolioId:string})=>r.portfolioId==='P').nav,'285');
    const unchanged=store.revisionToken();
    assert.throws(()=>service.appendEvents([correction('q-funding','b','225')]));
    assert.equal(store.revisionToken(),unchanged);assert.equal(service.correctionStats().scopedBatches,2);

    store.appendEvents([event('unrelated-invalid','WITHDRAWAL',{portfolioId:'Q',currency:'EUR',amount:'101',fxRate:'1'})]);
    const changed=store.revisionToken();
    assert.throws(()=>service.appendEvents([correction('c','b','230')]),/Insufficient/);
    assert.equal(store.revisionToken(),changed);assert.equal(service.correctionStats().scopedBatches,2);
  }finally{store.close();}
});

test('generated-identity namespace keeps an otherwise valid foreign book on full correction replay',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store,'["generated-looking","external"]');
    const service=new AccountingService(store);service.appendEvents([correction('valid','p-funding','180')]);
    assert.equal(service.correctionStats().scopedBatches,0);
    assert.equal(JSON.parse(service.reportJson('bundle',query)).accounting.find((r:{portfolioId:string})=>r.portfolioId==='P').nav,'245');
  }finally{store.close();}
});

test('a quote revision requires full source validation before renewing a foreign-book cash certificate',async()=>{
  const [{mkdtempSync,rmSync},{tmpdir},{join}]=await Promise.all([import('node:fs'),import('node:os'),import('node:path')]);
  const dir=mkdtempSync(join(tmpdir(),'foreign-correction-proof-')),path=join(dir,'book.sqlite');
  let store=new EventStore(path);
  try{
    seed(store);let service=new AccountingService(store);
    service.appendEvents([correction('a','p-funding','180')]);
    const latest=store.revisionToken(),rebuilds=service.validationStats().rebuilds;
    store.appendMarketObservations([{id:'eur-print',key:'FX:EUR',kind:'FX',currency:'USD',convention:'USD_PER_UNIT',
      value:'1.5',observedAt:date+'T16:00:00Z',recordedAt:date+'T17:00:00Z',source:'fixture'}]);
    assert.notEqual(store.revisionToken(),latest);
    service.appendEvents([correction('b','a','220')]);
    assert.equal(service.validationStats().rebuilds,rebuilds+1);
    assert.deepEqual(service.correctionStats(),{scopedBatches:2,scopedRows:11});
    const before=service.reportJson('bundle',query);
    store.close();store=new EventStore(path);service=new AccountingService(store);
    assert.equal(service.reportJson('bundle',query),before);
    service.appendEvents([correction('c','b','210')]);assert.equal(service.validationStats().rebuilds,1);
    assert.deepEqual(service.correctionStats(),{scopedBatches:1,scopedRows:7});
    const rows=JSON.parse(service.reportJson('bundle',query)).accounting;
    assert.equal(rows.find((r:{portfolioId:string})=>r.portfolioId==='P').nav,'275');
    assert.equal(rows.find((r:{portfolioId:string})=>r.portfolioId==='Q').nav,'150');
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('module and Decimal changes cannot conceal an invalid unrelated settlement behind a foreign-book certificate',async()=>{
  const [{D},{equityModule}]=await Promise.all([import('../src/core/money.js'),import('../src/instruments/equity.js')]);
  const nativePrincipal=equityModule.tradePrincipal,nativeMultiply=D.prototype.mul;
  const store=new EventStore(':memory:');
  try {
    seed(store);
    store.appendEvents([event('q-buy','BUY',{portfolioId:'Q',instrumentId:'E',quantity:'1',price:'71',fxRate:'1',settlementDate:date}),
      event('q-settle','SETTLE',{portfolioId:'Q',tradeId:'q-buy',fxRate:'1'})]);
    const service=new AccountingService(store);
    service.appendEvents([correction('a','p-funding','180')]);
    const before=store.revisionToken(),next=correction('b','a','220');
    equityModule.tradePrincipal=function(instrument,quantity,price){
      if(price==='71')throw new Error('Unrelated portfolio trade failed validation');
      return nativePrincipal.call(this,instrument,quantity,price);
    };
    assert.throws(()=>service.appendEvents([next]),/Unrelated portfolio/);
    equityModule.tradePrincipal=nativePrincipal;
    D.prototype.mul=function(value){const result=nativeMultiply.call(this,value);return this.eq(1)&&new D(value).eq(71)?result.add(100):result;};
    assert.throws(()=>service.appendEvents([next]),/Insufficient EUR cash/);
    D.prototype.mul=nativeMultiply;
    assert.equal(store.revisionToken(),before);
    assert.deepEqual(service.correctionStats(),{scopedBatches:1,scopedRows:5});
    assert.throws(()=>service.appendEvents([correction('cross-target','q-funding','220')]),/same portfolio/);
    assert.equal(store.revisionToken(),before);
    service.appendEvents([next]);
    assert.equal(service.correctionStats().scopedBatches,2);
  }finally{D.prototype.mul=nativeMultiply;equityModule.tradePrincipal=nativePrincipal;store.close();}
});
