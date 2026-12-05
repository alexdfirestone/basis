import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkload, resolveWorkload, WORKLOAD_SHAPES, WORKLOAD_SIZES, type WorkloadConfig, type WorkloadOverrides } from '../src/data/workloads.js';

test('all catalog sizes have valid independent dimensions and explicit reproducible date boundaries', () => {
  for (const shape of WORKLOAD_SHAPES) for (const size of WORKLOAD_SIZES) {
    const config = resolveWorkload(shape, size);
    assert.ok(config.transactions >= config.portfolios * config.holdingsPerPortfolio);
    assert.ok(config.holdingsPerPortfolio <= config.instruments);
    assert.equal(config.asOf, '2025-12-31');
    assert.ok(config.startDate < config.asOf);
    assert.ok(Object.isFrozen(config));
  }
  assert.equal(resolveWorkload('deep-tax-lots','small').startDate,'2023-01-03');
  assert.equal(resolveWorkload('sma-many-accounts','small').startDate,'2024-01-02');
  assert.equal(resolveWorkload('high-turnover','small').startDate,'2025-10-01');
});

test('workload overrides reject impossible dimensions, ignored fields and invalid boundaries', () => {
  const valid = { transactions:1000, portfolios:4, instruments:20, holdingsPerPortfolio:5 };
  for (const invalid of [
    { transactions:0 }, { portfolios:0 }, { instruments:1 }, { holdingsPerPortfolio:21 },
    { transactions:19 }, { seed:-1 }, { seed:2**32 }, { seed:NaN }, { seed:1.5 },
    { transactions:10000001 }, { method:'AVERAGE' }, { unrecognized:true },
  ]) assert.throws(() => resolveWorkload('mixed-balanced','small',{...valid,...invalid} as WorkloadOverrides));
  const config=resolveWorkload('mixed-balanced','small',valid);
  assert.throws(()=>buildWorkload({...config,asOf:'2026-01-01'} as unknown as WorkloadConfig),/date boundaries/);
});

test('a fully allocated opening-only broad book remains a valid income history without invented turnover', () => {
  const workload=buildWorkload(resolveWorkload('broad-index','small',{transactions:32,portfolios:4,instruments:8,holdingsPerPortfolio:8}));
  const events=[...workload.events];
  assert.equal(workload.openingTrades,32);
  assert.equal(events.filter(event=>event.type==='BUY').length,32);
  assert.equal(events.filter(event=>event.type==='SELL').length,0);
  assert.equal(events.filter(event=>event.type==='SETTLE').length,32);
  assert.equal(events.filter(event=>event.type==='DIVIDEND').length,128);
});

test('replicated broad models exercise distinct instruments while preserving within-model overlap', () => {
  const workload=buildWorkload(resolveWorkload('broad-index','small',{transactions:2000,portfolios:8,instruments:64,holdingsPerPortfolio:16}));
  const first=[...workload.events].filter(event=>event.type==='BUY'||event.type==='SELL').slice(0,workload.openingTrades);
  const names=(p:number)=>first.filter(event=>event.portfolioId===`P${p}`).map(event=>event.instrumentId!);
  assert.equal(new Set(first.map(event=>event.instrumentId)).size,64);
  assert.equal(names(0).length,16);
  assert.deepEqual(names(0),names(4));
  assert.notDeepEqual(names(0),names(1));
});
