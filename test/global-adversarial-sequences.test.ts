import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateGlobalSequenceAttacks } from '../src/validation/global-adversarial-sequences.js';
import { assertGlobalExpected, assertGlobalHistory, evaluateGlobalAttack, validateGlobalCorpus } from '../src/validation/global-adversarial-loop.js';

test('stateful sequence oracle imports no production financial implementation', () => {
  const source=readFileSync(resolve('src/validation/global-adversarial-sequences.ts'),'utf8');
  const runtime=[...source.matchAll(/^import(?! type\b).*from ['"]([^'"]+)['"]/gm)].map(m=>m[1]);
  assert.deepEqual(runtime,['node:assert/strict']);
});

test('stateful generated financial sequences vary length, order, marks and selected lots across all currency/policy pairs', () => {
  const cases=generateGlobalSequenceAttacks(99133,6);validateGlobalCorpus(cases,99133);
  assert.deepEqual(cases,generateGlobalSequenceAttacks(99133,6));
  assert.notDeepEqual(cases[0].events,generateGlobalSequenceAttacks(99139,1)[0].events);
  assert.ok(new Set(cases.map(c=>c.events.length)).size>=3);
  assert.ok(new Set(cases.map(c=>c.histories![0].checkpoints.length)).size>=3);
  assert.ok(new Set(cases.map(c=>c.events.map(e=>e.type+':'+(e.instrumentId??'')).join('|'))).size===cases.length);
  for(const currency of ['USD','EUR','JPY']){
    const methods=new Set(cases.flatMap(c=>c.events.filter(e=>e.type==='SELL'&&e.instrumentId===currency+'-S').map(e=>c.pooledInstruments!.includes(e.instrumentId!)?'POOLED_AVERAGE':e.disposalMethod)));
    assert.deepEqual([...methods].sort(),['FIFO','HIFO','LIFO','LOFO','POOLED_AVERAGE','SPECIFIC']);
  }
  let partial=0,overlapping=0;
  for(const c of cases){
    const old=c.histories![0],current=c.histories![1];
    assert.notEqual(old.expected.timeWeightedReturn,current.expected.timeWeightedReturn,'late dated-flow correction changes exact TWR');
    assert.equal(old.expected.snapshots.at(-1)!.nav,current.expected.snapshots.at(-1)!.nav,'same currency units retain terminal marked NAV');
    assert.notEqual(old.expected.snapshots.at(-1)!.contributedCapital,current.expected.snapshots.at(-1)!.contributedCapital);
    assert.deepEqual(c.queries.at(-1)!.expected.openTaxLots,[]);
    assert.deepEqual(c.queries.at(-1)!.expected.pendingCurrencyBalances,[]);
    const records=c.queries.at(-1)!.expected.disposalTaxLots!;
    partial+=records.filter(r=>BigInt(String(r.quantity))<BigInt(String(r.originalQuantity))).length;
    overlapping+=c.queries.filter(q=>q.expected.pendingCurrencyBalances!.some(r=>r.side==='BUY')&&q.expected.pendingCurrencyBalances!.some(r=>r.side==='SELL')).length;
    assert.ok(records.length>3,'multiple nontrivial disposal lineages survive terminal liquidation');
    assert.ok(c.queries.some(q=>q.expected.openTaxLots!.length>=6),'overlapping acquisitions remain visible');
  }
  assert.ok(partial>10);assert.ok(overlapping>0);
});

test('sequence generator guards zero and absorbing xorshift seed edges', () => {
  for(const seed of [0,0x9e3779b9,0xffffffff]){
    const c=generateGlobalSequenceAttacks(seed,1)[0];
    assert.ok(c.events.length>20);assert.ok(c.histories![0].checkpoints.length>=18);
    assert.ok(new Set(c.events.filter(e=>e.type==='BUY').map(e=>e.price)).size>3);
  }
});

test('stateful history and currency comparators detect monetary, identity and missing-row mutations', () => {
  const c=generateGlobalSequenceAttacks(99143,1)[0],result=evaluateGlobalAttack(c,false);
  const outputs=result.outcomes as {mode:string;asOf?:string;knownAt?:string;actual:any}[];
  const h=outputs.find(o=>o.mode==='core-history')!;
  const damageHistory=(mutate:(actual:any)=>void)=>{const actual=structuredClone(h.actual);mutate(actual);assert.throws(()=>assertGlobalHistory(actual,c.histories![0].expected));};
  damageHistory(a=>{a.snapshots[2].contributedCapital='1';});
  damageHistory(a=>{a.periods[1].pnlComponents.realized='1';});
  damageHistory(a=>{a.periods[0].externalFlowAtEnd='1';});
  damageHistory(a=>{a.timeWeightedReturn='0';});
  damageHistory(a=>{a.snapshots.pop();});
  const query=c.queries.find(q=>q.expected.pendingCurrencyBalances!.length>0)!;
  const bundle=outputs.find(o=>o.mode==='core'&&o.asOf===query.asOf&&o.knownAt===query.knownAt)!.actual;
  const damageBook=(mutate:(actual:any)=>void)=>{const actual=structuredClone(bundle);mutate(actual);assert.throws(()=>assertGlobalExpected(actual,query.expected));};
  damageBook(a=>{a.accounting[0].currencyCash[0].costBasis='1';});
  damageBook(a=>{a.accounting[0].currencyCash[1].quantity='1';});
  damageBook(a=>{a.accounting[0].pendingCurrencyBalances[0].tradeId='wrong';});
  damageBook(a=>{a.accounting[0].pendingCurrencyBalances=[];});
});
