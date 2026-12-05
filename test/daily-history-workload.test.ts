import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {AccountingEngine} from '../src/core/engine.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';
import {generateDailyHistoryWorkload,validateDailyHistoryResult,validateDailyHistoryPositions,type DailyMarketData} from '../src/research/daily-history-workload.js';
const marketData=JSON.parse(readFileSync('data/incremental-history/market-data.json','utf8')) as DailyMarketData;
const workload=generateDailyHistoryWorkload({seed:17,portfolios:5,days:22,securities:8,lots:2,turnover:1,marketData});
for(const stage of workload.stages)test('daily independent accounting and complete lots: '+stage.id,()=>{
  const result=ledgerHistory(workload.instruments,stage.events,stage.input,workload.options);
  assert.equal(validateDailyHistoryResult(workload,stage,result).status,'passed');
  const engine=new AccountingEngine(workload.instruments);engine.replay(stage.events,{asOf:stage.input.checkpoints.at(-1)!.date,knownAt:stage.input.knownAt});
  assert.equal(validateDailyHistoryPositions(workload,stage,engine.states).status,'passed');
});
test('normalized public snapshot has eight distinct daily paths, matching calendar and audited normalized bytes',()=>{
  assert.equal(marketData.equities.length,8);assert.equal(marketData.calendar.length,502);
  assert.equal(new Set(marketData.equities.map(e=>JSON.stringify(e.prices))).size,8);
  assert.ok(marketData.fx.length>490);assert.ok(marketData.equities.some(e=>e.assetClass==='fund'));
  const manifest=JSON.parse(readFileSync('data/incremental-history/manifest.json','utf8'));
  assert.equal(createHash('sha256').update(readFileSync('data/incremental-history/market-data.json')).digest('hex'),manifest.normalizedSha256);
});
test('actual trading holidays are absent and FX carries prior official observations',()=>{
  assert.equal(marketData.calendar.includes('2024-01-15'),false);
  const s=workload.stages.find(s=>s.id==='append-day')!;assert.equal(s.input.checkpoints.some(x=>x.date==='2024-01-15'),false);
  for(const mark of s.input.checkpoints)assert.match(mark.prices['FX:EUR'],/^\d+(\.\d{1,4})?$/);
});
test('scenarios meaningfully change economic values, basis, knowledge and selected identities',()=>{
  const stages=Object.fromEntries(workload.stages.map(s=>[s.id,s]));const base=stages['append-day'].expected;
  for(const id of ['revised-prices','recent-correction','old-correction','backdated-dividend'])assert.notDeepEqual(stages[id].expected.snapshots,base.snapshots,id);
  assert.deepEqual(stages['known-at'].expected.snapshots,stages['revised-prices'].expected.snapshots);
  assert.deepEqual(stages['selected-portfolios'].input.portfolioIds,['P4','P2','P0']);
  assert.deepEqual(Object.keys(stages['selected-portfolios'].expected.snapshots[0].portfolios),['P0','P2','P4']);
  assert.notEqual(stages['old-correction'].expected.snapshots[0].portfolios.P0.costBasis,base.snapshots[0].portfolios.P0.costBasis);
  assert.notEqual(stages['old-correction'].expected.books.P0.realizedPnl,base.books.P0.realizedPnl);
  const split=stages['terminal-split'].expected.books.P0.positions.S0;
  assert.equal(BigInt(split.quantity),BigInt(base.books.P0.positions.S0.quantity)*2n);
  assert.equal(split.lots.map(l=>Number(l.cost)).reduce((a,b)=>a+b,0),base.books.P0.positions.S0.lots.map(l=>Number(l.cost)).reduce((a,b)=>a+b,0));
});
test('stages retain the source prefix and capital is invested with a measured liquidity buffer',()=>{
  let previous:typeof workload.stages[number]['events']=[];
  for(const stage of workload.stages){assert.ok(stage.events.length>=previous.length);assert.deepEqual(stage.events.slice(0,previous.length),previous,stage.id);previous=stage.events}
  assert.equal(workload.metadata.cashBufferBps,2500);assert.ok(Number(workload.metadata.openingSecurityWeight)>0.75);assert.ok(Number(workload.metadata.openingSecurityWeight)<0.81);
  assert.ok(Number(workload.metadata.openingNetCashWeight)>0.19);assert.ok(Number(workload.metadata.openingNetCashWeight)<0.25);
  const correction=workload.stages.find(s=>s.id==='backdated-dividend')!;assert.equal(correction.events.filter(e=>e.supersedes).length,2);
});
test('oracle rejects an unexpected lot, modified basis, a missing book and P&L corruption',()=>{
  const stage=workload.stages.find(s=>s.id==='append-day')!,result=ledgerHistory(workload.instruments,stage.events,stage.input);
  result.snapshots[1].nav='0';assert.throws(()=>validateDailyHistoryResult(workload,stage,result),/NAV/);
  const engine=new AccountingEngine(workload.instruments);engine.replay(stage.events,{asOf:stage.input.checkpoints.at(-1)!.date});
  const position=engine.states.get('P0')!.positions.get('S0')!,lot=position.lots.find(l=>l.quantity!=='0')!;
  const before=lot.cost;lot.cost='1';assert.throws(()=>validateDailyHistoryPositions(workload,stage,engine.states));lot.cost=before;
  position.lots.push({...lot,id:'unexpected'});assert.throws(()=>validateDailyHistoryPositions(workload,stage,engine.states));position.lots.pop();
  engine.states.delete('P1');assert.throws(()=>validateDailyHistoryPositions(workload,stage,engine.states),/complete final books/);
});
for(const config of [
  {seed:101,portfolios:2,days:40,securities:2,lots:2,turnover:0},
  {seed:109,portfolios:5,days:41,securities:8,lots:8,turnover:3},
  {seed:113,portfolios:1,days:60,securities:16,lots:2,turnover:2},
])test('daily generator shape '+JSON.stringify(config),()=>{
  const w=generateDailyHistoryWorkload({...config,marketData});
  for(const stage of w.stages){const result=ledgerHistory(w.instruments,stage.events,stage.input,w.options);validateDailyHistoryResult(w,stage,result);const engine=new AccountingEngine(w.instruments);engine.replay(stage.events,{asOf:stage.input.checkpoints.at(-1)!.date,knownAt:stage.input.knownAt});validateDailyHistoryPositions(w,stage,engine.states)}
});
test('source/config failures are explicit and deterministic',()=>{
  for(const config of [{seed:-1},{seed:1,days:1},{seed:1,turnover:-1},{seed:1,securities:0},{seed:1,startIndex:490,days:60,marketData}])assert.throws(()=>generateDailyHistoryWorkload(config));
  const a=generateDailyHistoryWorkload({seed:5,portfolios:1,days:5,securities:4}),b=generateDailyHistoryWorkload({seed:5,portfolios:1,days:5,securities:4});assert.deepEqual(a,b);
});
