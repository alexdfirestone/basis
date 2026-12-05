import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {incrementalServiceRepricing,runIncrementalServiceWorker,runIncrementalServiceBenchmark,type IncrementalServicePlan} from '../src/research/incremental-service-benchmark.js';
import {generateHistoricalWorkload,validateHistoricalResult} from '../src/research/historical-workload.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';

test('terminal equity repricing has independent complete monetary and return expectations across book shapes',()=>{
  for(const shape of ['portfolios','breadth','turnover'] as const){
    const original=generateHistoricalWorkload({seed:47,shape,units:shape==='turnover'?1:5,periods:2,heterogeneous:shape!=='turnover'});
    const before=JSON.stringify(original),marked=incrementalServiceRepricing(original);
    const actual=ledgerHistory(marked.instruments,marked.events,marked.input,marked.options);
    assert.equal(validateHistoricalResult(marked,actual).status,'passed');
    assert.notEqual(marked.expected.timeWeightedReturn,original.expected.timeWeightedReturn);
    assert.notEqual(marked.expected.checkpoints.at(-1)!.accounting.unrealizedPnl,original.expected.checkpoints.at(-1)!.accounting.unrealizedPnl);
    assert.deepEqual(marked.expected.checkpoints.slice(0,-1),original.expected.checkpoints.slice(0,-1));
    assert.deepEqual(marked.expected.finalLots,original.expected.finalLots);
    assert.equal(JSON.stringify(original),before,'Repricing mutated original input or oracle');
  }
});

test('SQLite companion validates genuine repricing, two chained corrections, cache miss/hit and reopened parity',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'incremental-service-'));
  try{
    const result=await runIncrementalServiceWorker({id:'tiny',implementation:{id:'current',moduleRoot:fileURLToPath(new URL('../src/',import.meta.url)),
      serviceOptions:{historyCheckpointStride:1,maxHistoryCheckpoints:8,maxHistoryBytes:16*1024**2}},cell:{id:'tiny',workload:{seed:29,shape:'portfolios',units:2,periods:2,heterogeneous:true}},repeat:0,cpu:0,batchSize:0},folder);
    assert.equal(result.status,'passed',result.error);assert.equal(result.inputUnchanged,true);assert.equal(result.metrics.length,14);
    const metric=(name:string)=>result.metrics.find(row=>row.phase===name)!;
    assert.equal(metric('uncached-service-report').outputHash,metric('response-cache-hit').outputHash);
    assert.notEqual(metric('uncached-service-report').outputHash,metric('repriced-service-report').outputHash);
    assert.notEqual(metric('repriced-service-report').outputHash,metric('cold-corrected-service-report').outputHash);
    assert.notEqual(metric('cold-corrected-service-report').outputHash,metric('warm-corrected-service-report').outputHash);
    assert.equal(metric('warm-corrected-service-report').outputHash,metric('corrected-restart-report').outputHash);
    assert.equal(metric('response-cache-hit').historyStats,undefined);
    assert.ok((metric('repriced-service-report').historyStats as {reusedSnapshots:number}).reusedSnapshots>0);
    for(const row of result.metrics){assert.equal(row.status,'passed');assert.ok(row.wallMs>=0);assert.ok(row.cpuMs>=0);assert.ok(row.processPeakRssMb>0)}
    assert.ok(metric('validated-durable-ingestion').databaseBytes>0);
    assert.equal(JSON.parse(readFileSync(join(folder,'progress.json'),'utf8')).status,'passed');
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('failed service import preserves the prior generation without inventing query results',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'incremental-service-failed-'));
  try{
    const result=await runIncrementalServiceWorker({id:'absent',implementation:{id:'absent',moduleRoot:join(folder,'absent')},
      cell:{id:'tiny',workload:{seed:29,shape:'portfolios',units:1,periods:1}},repeat:0,cpu:0,batchSize:0},folder);
    assert.equal(result.status,'failed');assert.equal(result.stage,'implementation-import');assert.ok(result.error);
    assert.equal(result.metrics.length,1);assert.equal(result.metrics[0].phase,'generation');
    assert.ok(result.inputHash);assert.ok(result.repricing);
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('service confirmation refuses undersampled plans before creating evidence',async()=>{
  const plan:IncrementalServicePlan={version:1,phase:'confirmation',purpose:'invalid',repeats:3,orderSeed:1,timeoutMs:1000,
    implementations:[{id:'current',moduleRoot:'unused'}],cells:[{id:'tiny',workload:{seed:1,shape:'portfolios',units:1,periods:1}}]};
  await assert.rejects(runIncrementalServiceBenchmark(plan,'/tmp/no-service-confirmation-created'),/at least seven/);
});
