import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventStore } from '../src/api/store.js';
import type { MarketObservation } from '../src/core/market-data.js';
import type { AssetClass, Instrument } from '../src/core/types.js';

const asOf = '2025-04-22', source = 'Provider-Δ';
const date = (day: number, time='12:00:00') => '2025-04-' + String(day).padStart(2,'0') + 'T' + time + 'Z';
const row = (id: string, terms: Partial<MarketObservation>={}): MarketObservation => ({
  id, source, key:'FX:EUR', currency:'USD', kind:'FX', convention:'USD_PER_UNIT', value:'1.1', observedAt:date(21), recordedAt:date(21), ...terms,
});
const request = (terms: Record<string,unknown>={}) => ({asOf,source,keys:['FX:EUR'],maxAgeDays:2,...terms});
const equity = (id: string): Instrument => ({id,name:'Equity ' + id,assetClass:'equity',currency:'EUR'});
function memory(check: (store: EventStore) => void) {
  const store = new EventStore(':memory:');
  try { check(store); } finally { store.close(); }
}

test('date and knowledge cutoffs select one revision per observation without changing the economic date', () => memory(store => {
  const original = row('original',{recordedAt:date(21,'12:00:00.1')});
  const correction = row('revision-1',{supersedes:'original',value:'1.2',recordedAt:date(22,'00:00:00')});
  const second = row('revision-2',{supersedes:'revision-1',value:'1.3',recordedAt:date(23,'00:00:00')});
  const late = row('late',{observedAt:date(22,'23:59:59.999'), recordedAt:date(24),value:'1.4'});
  store.appendMarketObservations([original,correction,second,late,
    row('future',{observedAt:date(23,'00:00:00'), recordedAt:date(23,'00:00:00'),value:'9'}),
    row('other-provider',{source:'Second',observedAt:date(22),recordedAt:date(22),value:'8'})]);
  function selected(knownAt?: string) {
    const resolved=store.resolveMarketData(request({knownAt}));
    return [resolved.prices['FX:EUR'],resolved.observations[0].id,resolved.observations[0].ageDays];
  }
  assert.throws(() => selected(date(21,'12:00:00.099')), /Missing/);
  assert.deepEqual(selected(date(21,'12:00:00.100')),['1.1','original',1]);
  assert.deepEqual(selected(date(22,'00:00:00')),['1.2','revision-1',1]);
  assert.deepEqual(selected(date(23,'00:00:00')),['1.3','revision-2',1]);
  assert.deepEqual(selected(),['1.4','late',0]);
  assert.equal(store.resolveMarketData(request({asOf:'2025-04-21',maxAgeDays:0})).prices['FX:EUR'],'1.3');
  assert.throws(() => store.resolveMarketData(request({knownAt:date(23),maxAgeDays:0})), /Stale/);
  assert.throws(() => store.resolveMarketData(request({keys:['FX:EUR','FX:JPY']})), /Missing/);
  assert.throws(() => store.resolveMarketData(request({keys:['FX:EUR','FX:EUR']})), /Duplicate/);
}));

test('retries normalize equivalent timestamps and amounts, and a conflict rolls back the entire market batch', () => memory(store => {
  const original = row('a',{value:'1.100000',observedAt:date(21,'12:00:00.00')});
  const child = row('b',{supersedes:'a',recordedAt:date(22),value:'1.25'});
  store.appendMarketObservations([original,child]);
  const before = store.verifyIntegrity(), observations = store.marketObservations();
  store.appendMarketObservations([row('a'),{...child,value:'1.2500'}]);
  assert.deepEqual(store.verifyIntegrity(),before);
  for (const invalid of [
    {...child,value:'1.3'}, row('root-conflict'), {...child,id:'branch'}, {...child,id:'absent',supersedes:'not-here'},
    {...child,id:'time',supersedes:'b'}, {...child,id:'swap-key',supersedes:'b',key:'FX:GBP',recordedAt:date(23)},
    {...child,id:'swap-src',supersedes:'b',source:'changed',recordedAt:date(23)},
    {...child,id:'swap-time',supersedes:'b',observedAt:date(20),recordedAt:date(23)},
  ]) {
    assert.throws(() => store.appendMarketObservations([row('prefix',{key:'FX:CHF'}),invalid]));
    assert.deepEqual(store.verifyIntegrity(),before);
    assert.deepEqual(store.marketObservations(),observations);
  }
  const updated=row('c',{supersedes:'b',value:'1.3333',recordedAt:date(23)});
  store.appendMarketObservations([updated]);
  assert.equal(store.resolveMarketData(request()).prices['FX:EUR'],'1.3333');
}));

test('quote units and price signs match the valuation methods of every registered product', () => memory(store => {
  const classes: readonly AssetClass[] = ['equity','fund','future','listed-option','bond','discount-debt','floating-rate-note','fx-forward','swap','repo'];
  const instruments: Instrument[] = classes.map(assetClass => ({id:assetClass,name:assetClass,assetClass,currency:'USD'}));
  store.appendInstruments(instruments);
  for (const instrument of instruments) {
    const signed = ['swap','fx-forward'].includes(instrument.id);
    const convention = signed ? 'TOTAL_USD_PV' : ['bond','discount-debt','floating-rate-note'].includes(instrument.id) ? 'PER_100_FACE' : 'PER_UNIT';
    const price = row('px-'+instrument.id,{key:instrument.id,kind:'PRICE',convention,value:signed?'-12.5':'0'});
    if (instrument.assetClass==='repo') {
      assert.throws(() => store.appendMarketObservations([price]),/convention/);
      continue;
    }
    assert.throws(() => store.appendMarketObservations([{...price,currency:'JPY'}]), /currency/);
    assert.throws(() => store.appendMarketObservations([{...price,value:'0',convention:convention==='PER_UNIT'?'PER_100_FACE':'PER_UNIT'}]), /units/);
    if (!signed) assert.throws(() => store.appendMarketObservations([{...price,value:'-0.01'}]));
    store.appendMarketObservations([price]);
    assert.equal(store.resolveMarketData(request({keys:[instrument.id]})).prices[instrument.id],price.value);
  }
  for (const invalid of [row('fx-zero',{value:'0'}),row('fx-reversed',{currency:'GBP'}),row('fx-identity',{key:'FX:USD'}),
    row('unknown-security',{kind:'PRICE',key:'UNREGISTERED',convention:'PER_UNIT'})]) assert.throws(() => store.appendMarketObservations([invalid]));
}));

test('ill-formed Unicode in market source metadata cannot leave a committed but unverifiable audit entry', () => memory(store => {
  const before = store.verifyIntegrity();
  for (const field of ['id','source'] as const) {
    assert.throws(() => store.appendMarketObservations([row('bad',{[field]:'vendor\ud800'})]));
    assert.deepEqual(store.verifyIntegrity(),before);
  }
  store.appendMarketObservations([row('根',{source:'東京-👩‍💻'})]);
  assert.equal(store.verifyIntegrity().entries,1);
}));

test('audit checks every lookup and correction column against immutable market payloads',() => {
  for (const [column,replacement] of [
    ['id','changed-id'],['quote_key','FX:CAD'],['source','Elsewhere'],['observed_at',date(19)],['recorded_at',date(25)],['supersedes','unrelated'],
  ]) memory(store => {
    store.appendMarketObservations([row('base'),row('unrelated',{key:'FX:GBP'}),
      row('corrected',{supersedes:'base',recordedAt:date(22),value:'1.2'})]);
    store.db.prepare('UPDATE market_observations SET ' + column + '=? WHERE id=?').run(replacement,'corrected');
    assert.throws(() => store.verifyIntegrity(), /mismatch/);
  });
});

test('nested resolvers observe the same WAL snapshot across another connection committing corrections', () => {
  const directory = mkdtempSync(join(tmpdir(),'market-snapshot-')), path=join(directory,'source.sqlite');
  const reader = new EventStore(path), writer = new EventStore(path);
  try {
    writer.appendMarketObservations([row('one')]);
    reader.readSnapshot(() => {
      assert.equal(reader.resolveMarketData(request()).prices['FX:EUR'],'1.1');
      writer.appendMarketObservations([row('two',{supersedes:'one',recordedAt:date(23),value:'1.21'})]);
      assert.equal(reader.resolveMarketData(request()).prices['FX:EUR'],'1.1');
      assert.equal(reader.verifyIntegrity().entries,1);
    });
    assert.equal(reader.resolveMarketData(request()).prices['FX:EUR'],'1.21');
    assert.equal(reader.verifyIntegrity().entries,2);
  } finally { writer.close(); reader.close(); rmSync(directory,{recursive:true,force:true}); }
});

test('v3 to v4 preserves elected book audit bytes, and backup restores quote revision history and selected values', async () => {
  const directory = mkdtempSync(join(tmpdir(),'market-migrate-')), path=join(directory,'v3.sqlite');
  let store = new EventStore(path);
  try {
    store.appendInstruments([equity('E')]);
    store.appendBookPolicies([{portfolioId:'P',instrumentId:'E',method:'POOLED_AVERAGE'}]);
    const originalAudit=store.db.prepare('SELECT * FROM audit_log ORDER BY sequence').all();
    store.db.exec(`DROP TABLE market_observations;
      ALTER TABLE audit_log RENAME TO v4_log;
      CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event','book-policy')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
      INSERT INTO audit_log SELECT * FROM v4_log;
      DROP TABLE v4_log;
      DELETE FROM schema_migrations WHERE version=4;
      PRAGMA user_version=3;`);
    store.close(); store = new EventStore(path);
    assert.deepEqual(store.db.prepare('SELECT * FROM audit_log ORDER BY sequence').all(),originalAudit);
    assert.equal(store.verifyIntegrity().schemaVersion,4);
    store.appendMarketObservations([row('opening'),row('revision',{supersedes:'opening',recordedAt:date(22),value:'1.22'})]);
    const expected=store.verifyIntegrity(), copy=join(directory,'backup.sqlite');
    const backup=await store.backup(copy);
    assert.equal(backup.headHash,expected.headHash);
    const restored = new EventStore(copy);
    try {
      assert.deepEqual(restored.verifyIntegrity(),expected);
      assert.deepEqual(restored.bookPolicies(),store.bookPolicies());
      assert.deepEqual(restored.marketObservations(),store.marketObservations());
      assert.equal(restored.resolveMarketData(request({knownAt:date(21)})).prices['FX:EUR'],'1.1');
      assert.equal(restored.resolveMarketData(request()).prices['FX:EUR'],'1.22');
    } finally { restored.close(); }
  } finally { store.close(); rmSync(directory,{recursive:true,force:true}); }
});
