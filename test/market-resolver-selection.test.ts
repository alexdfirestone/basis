import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventStore } from '../src/api/store.js';
import type { MarketObservation } from '../src/core/market-data.js';

const ts = (day:number, time='12:00:00.000') => '2025-04-' + String(day).padStart(2,'0') + 'T' + time + 'Z';
const p = (id:string,key:string,source:string,observedAt:string,recordedAt:string,value:string,supersedes?:string):MarketObservation => ({
  id,key,source,observedAt,recordedAt,value,supersedes,kind:'FX',currency:'USD',convention:'USD_PER_UNIT',evidenceHash:'ab'.repeat(32),
});
const eur='FX:EUR', gbp='FX:GBP', keys=[gbp,eur];
const source = {[eur]:'central-bank',[gbp]:'vendor'};
const request = {keys,source,asOf:'2025-04-22',maxAgeDays:10};
const quotes = [
  p('eur-old',eur,'central-bank',ts(20),ts(20),'1.101'),
  p('eur-old-r1',eur,'central-bank',ts(20),ts(22,'10:00:00.000'),'1.102','eur-old'),
  p('eur-old-r2',eur,'central-bank',ts(20),ts(27),'1.103','eur-old-r1'),
  p('eur-next',eur,'central-bank',ts(21,'09:00:00.001'),ts(23,'08:00:00.001'),'1.201'),
  p('eur-next-r1',eur,'central-bank',ts(21,'09:00:00.001'),ts(25),'1.202','eur-next'),
  p('eur-next-r2',eur,'central-bank',ts(21,'09:00:00.001'),ts(26),'1.203','eur-next-r1'),
  p('eur-after-close',eur,'central-bank',ts(23,'00:00:00.000'),ts(23,'00:00:00.000'),'1.301'),
  p('eur-other-source',eur,'vendor',ts(22,'23:59:59.999'),ts(22,'23:59:59.999'),'9'),
  p('gbp-morning',gbp,'vendor',ts(22,'08:30:00.000'),ts(22,'09:00:00.000'),'1.31'),
  p('gbp-close',gbp,'vendor',ts(22,'23:59:59.999'),ts(22,'23:59:59.999'),'1.41'),
  p('gbp-other-source',gbp,'central-bank',ts(22,'23:59:59.999'),ts(22,'23:59:59.999'),'8'),
];

test('multi-source lookup selects observation time before revision time, with exact source provenance and canonical boundaries', () => {
  const store=new EventStore(':memory:');
  try {
    store.appendMarketObservations(quotes);
    for(const [knownAt,expected] of [
      [ts(22,'10:00:00.000'),[['gbp-morning','1.31',0],['eur-old-r1','1.102',2]]],
      [ts(22,'23:59:59.999'),[['gbp-close','1.41',0],['eur-old-r1','1.102',2]]],
      [ts(23,'08:00:00.000'),[['gbp-close','1.41',0],['eur-old-r1','1.102',2]]],
      [ts(23,'08:00:00.001'),[['gbp-close','1.41',0],['eur-next','1.201',1]]],
      [ts(25),[['gbp-close','1.41',0],['eur-next-r1','1.202',1]]],
      [undefined,[['gbp-close','1.41',0],['eur-next-r2','1.203',1]]],
    ] as const) {
      const result=store.resolveMarketData({...request,knownAt});
      assert.deepEqual(result.observations.map(r=>[r.id,r.value,r.ageDays]),expected);
      assert.deepEqual(Object.entries(result.prices),[[gbp,expected[0][1]],[eur,expected[1][1]]]);
      assert.deepEqual({...result.source as Record<string,string>},source);
      assert.equal(result.knownAt,knownAt);
    }
    const updated=store.resolveMarketData(request).observations[1];
    assert.deepEqual(updated,{id:'eur-next-r2',source:'central-bank',key:eur,kind:'FX',currency:'USD',convention:'USD_PER_UNIT',
      value:'1.203',observedAt:'2025-04-21T09:00:00.001Z',recordedAt:'2025-04-26T12:00:00.000Z',
      supersedes:'eur-next-r1',evidenceHash:'ab'.repeat(32),ageDays:1});
    assert.equal(store.resolveMarketData({...request,keys:[eur],source:'central-bank',asOf:'2025-04-20'}).observations[0].id,'eur-old-r2');
    assert.equal(store.resolveMarketData({...request,keys:[eur],source:'central-bank',asOf:'2025-04-23'}).observations[0].id,'eur-after-close');
  } finally { store.close(); }
});

test('missing and stale prices retain request-order errors, including when a different source has a fresh mark', () => {
  const store=new EventStore(':memory:');
  try {
    store.appendMarketObservations(quotes);
    const mixedSources = {[eur]:'central-bank',[gbp]:'empty-source'};
    assert.throws(()=>store.resolveMarketData({...request,keys:[eur,gbp],source:mixedSources,maxAgeDays:0}),/Stale market observation FX:EUR: 1 days/);
    assert.throws(()=>store.resolveMarketData({...request,keys:[gbp,eur],source:mixedSources,maxAgeDays:0}),/Missing market observation FX:GBP/);
    assert.throws(()=>store.resolveMarketData({...request,knownAt:ts(22,'08:59:59.999')}),/Missing market observation FX:GBP/);
    assert.throws(()=>store.resolveMarketData({...request,keys:[eur],source:'central-bank',asOf:'2025-04-19'}),/Missing market observation FX:EUR/);
  } finally { store.close(); }
});

test('two-source resolution stays on the same WAL snapshot while both quotes are revised', () => {
  const folder=mkdtempSync(join(tmpdir(),'latest-market-snapshot-')), path=join(folder,'quotes.sqlite');
  const reader=new EventStore(path),writer=new EventStore(path);
  try {
    writer.appendMarketObservations([quotes[0],quotes[8]]);
    reader.readSnapshot(()=>{
      assert.equal(reader.resolveMarketData({...request,keys:[eur],source:'central-bank'}).observations[0].id,'eur-old');
      writer.appendMarketObservations([quotes[1],p('gbp-revision',gbp,'vendor',ts(22,'08:30:00.000'),ts(24),'1.32','gbp-morning')]);
      assert.deepEqual(reader.resolveMarketData(request).observations.map(r=>r.id),['gbp-morning','eur-old']);
    });
    assert.deepEqual(reader.resolveMarketData(request).observations.map(r=>r.id),['gbp-revision','eur-old-r1']);
  } finally { reader.close(); writer.close(); rmSync(folder,{recursive:true,force:true}); }
});

test('batched source choices preserve exact text and request order across 501 keys', () => {
  const store=new EventStore(':memory:');
  try {
    const keys=Array.from({length:501},(_,i)=>'Equity '+i);
    keys[1]='Equity\u0000🌐"\\one';
    keys[3]='Equity\u0000🌐"\\two';
    const feeds=['feed\u0000🌐"\\one','feed\u0000🌐"\\two'];
    const source=Object.fromEntries(keys.map((key,i)=>[key,feeds[i%2]]));
    store.appendInstruments(keys.map(id=>({id,name:'Equity',assetClass:'equity',currency:'USD'})));
    const observations=keys.flatMap((key,i)=>feeds.map((feed,j)=>({
      ...p('q-'+i+'-'+j,key,feed,ts(22),ts(22),String(j+1)),
      kind:'PRICE' as const,convention:'PER_UNIT' as const,
    })));
    store.appendMarketObservations(observations);
    assert.throws(()=>store.resolveMarketData({...request,keys:Array(1),source:feeds[0]}),
      /Provided value cannot be bound to SQLite parameter 2/);
    const selected=store.resolveMarketData({...request,keys:keys.slice().reverse(),source});
    assert.deepEqual(selected.observations.map(q=>[q.id,q.key,q.source,q.value]),
      keys.map((key,i)=>['q-'+i+'-'+i%2,key,source[key],String(i%2+1)]).reverse());
    assert.throws(()=>store.resolveMarketData({...request,keys:['bad\ud800'],source:feeds[0]}),/Invalid quote key/);
    assert.throws(()=>store.resolveMarketData({...request,keys,source:'bad\udc00'}),/Invalid quote source/);
  } finally { store.close(); }
});

test('a later economic observation takes priority only after its original is known', () => {
  const store=new EventStore(':memory:');
  try {
    const quote=(id:string,observed:number,recorded:number,value:string,previous?:string)=>
      p(id,eur,'bank',ts(observed),ts(recorded),value,previous);
    store.appendMarketObservations([
      quote('early',1,1,'1'),quote('early-r1',1,4,'2','early'),
      quote('late',3,7,'3'),quote('late-r1',3,8,'4','late'),quote('late-r2',3,10,'5','late-r1'),
      quote('early-r2',1,11,'6','early-r1'),
    ]);
    const selection={keys:[eur],source:'bank',asOf:'2025-04-03',maxAgeDays:5};
    for(const [known,expected] of [[3,'early'],[6,'early-r1'],[7,'late'],[9,'late-r1'],[10,'late-r2'],[11,'late-r2']] as const){
      assert.equal(store.resolveMarketData({...selection,knownAt:ts(known)}).observations[0].id,expected);
    }
  } finally {store.close();}
});
