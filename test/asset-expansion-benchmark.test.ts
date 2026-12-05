import assert from 'node:assert/strict';
import test from 'node:test';
import { scaleFixture } from '../src/research/asset-expansion-benchmark.js';
import { getExpansionFixtures, type ExpansionFixture } from '../src/validation/expansion-fixtures.js';
import type { EngineOptions } from '../src/core/engine.js';

const fixture=()=>getExpansionFixtures().find(row=>row.id==='fund-pooled-entitlement')!;
test('research replica mapping preserves source portfolio policies and namespaces lot references',()=>{
  const source=fixture();source.events=source.events.map(event=>({...event,portfolioId:'original'}));
  source.options={portfolioDisposalMethods:{original:'LIFO'},pooledAverageCostBooks:{original:['F']},retainJournals:false};
  const many=scaleFixture(source,2,'portfolios');
  assert.deepEqual(many.options,{retainJournals:false,portfolioDisposalMethods:{P0:'LIFO',P1:'LIFO'},pooledAverageCostBooks:{P0:['F'],P1:['F']}});
  assert.deepEqual(new Set(many.events.map(event=>event.portfolioId)),new Set(['P0','P1']));
  assert.equal(new Set(many.events.map(event=>event.id)).size,source.events.length*2);
  assert.equal(many.events.find(event=>event.id==='r1:A-settle')!.tradeId,'r1:A');
  const wide=scaleFixture(source,2,'instruments');
  assert.deepEqual(wide.options,{retainJournals:false,portfolioDisposalMethods:{P:'LIFO'},pooledAverageCostBooks:{P:['r0:F','r1:F']}});
  assert.deepEqual(wide.instruments.map(instrument=>instrument.id),['r0:F','r1:F']);
  assert.equal(wide.expected.get('P')!.nav,'233');
  const corporate=getExpansionFixtures().find(row=>row.id==='split-spinoff-merger')!;
  const action=scaleFixture(corporate,2,'instruments');
  assert.equal(action.events.find(event=>event.id==='r1:spinoff')!.targetInstrumentId,'r1:S');
  assert.ok(action.expectedLots.some(lot=>lot.lotId==='["r1:spinoff","r1:A"]'&&lot.instrumentId==='r1:S'));
});
test('research replica mapping rejects ambiguous portfolios and nonportable module options',()=>{
  const multi=fixture();multi.events[0].portfolioId='another';
  assert.throws(()=>scaleFixture(multi,2,'portfolios'),/one source portfolio/);
  const foreignPolicy=fixture();foreignPolicy.options={portfolioDisposalMethods:{other:'FIFO'}};
  assert.throws(()=>scaleFixture(foreignPolicy,2,'portfolios'),/different source portfolio/);
  const foreignPool=fixture();foreignPool.options={pooledAverageCostBooks:{P:['unknown']}};
  assert.throws(()=>scaleFixture(foreignPool,2,'portfolios'),/unknown instrument/);
  const moduleFixture=fixture();moduleFixture.options={modules:[]};
  assert.throws(()=>scaleFixture(moduleFixture,2,'portfolios'),/modules cannot/);
  const functionFixture=fixture();functionFixture.options={custom:()=>{}} as EngineOptions;
  assert.throws(()=>scaleFixture(functionFixture,2,'portfolios'),/serializable data/);
  const circular=fixture(),options:Record<string,unknown>={};options.nested=options;circular.options=options as EngineOptions;
  assert.throws(()=>scaleFixture(circular,2,'portfolios'),/Circular/);
  assert.throws(()=>scaleFixture({...fixture(),events:[]} as ExpansionFixture,2,'portfolios'),/one source portfolio/);
});
