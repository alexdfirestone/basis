import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historicalServiceCorrection, runHistoricalServiceWorker, runHistoricalServiceBenchmark, type HistoricalServiceJob, type HistoricalServicePlan } from '../src/research/historical-service-benchmark.js';
import { generateHistoricalWorkload, validateHistoricalResult } from '../src/research/historical-workload.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';

test('service correction gives exactly one heterogeneous portfolio a private expected profile',()=>{
  const workload=generateHistoricalWorkload({seed:19,shape:'portfolios',units:5,periods:2,heterogeneous:true});
  const before=JSON.stringify(workload),change=historicalServiceCorrection(workload);
  assert.equal(change.signedDelta,'-25');assert.equal(change.event.amount,'75');
  const unit=Number(change.event.portfolioId.slice(1)),indices=change.expectedWorkload.expected.unitProfileIndices!;
  assert.ok(indices[unit]>=workload.expected.profiles!.length);
  for(let index=0;index<indices.length;index++)if(index!==unit)assert.equal(indices[index],workload.expected.unitProfileIndices![index]);
  const result=ledgerHistory(workload.instruments,[...workload.events,change.event],workload.input,workload.options);
  assert.equal(validateHistoricalResult(change.expectedWorkload,result).status,'passed');
  assert.equal(result.timeWeightedReturn,workload.expected.timeWeightedReturn);
  assert.equal(JSON.stringify(workload),before,'Original independent oracle was mutated');
});

test('service worker measures real SQLite validation, uncached/cached reads, correction and restart',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'history-service-'));
  try{
    const job:HistoricalServiceJob={id:'tiny',implementation:{id:'current',moduleRoot:fileURLToPath(new URL('../src/',import.meta.url))},
      cell:{id:'tiny',workload:{seed:23,shape:'portfolios',units:2,periods:1,heterogeneous:true}},repeat:0,cpu:0,batchSize:0};
    const result=await runHistoricalServiceWorker(job,folder);
    assert.equal(result.status,'passed',result.error);assert.equal(result.inputUnchanged,true);
    assert.equal(result.metrics.length,11);
    for(const metric of result.metrics){assert.equal(metric.status,'passed');assert.ok(metric.wallMs>=0);assert.ok(metric.cpuMs>=0);assert.ok(metric.processPeakRssMb>0)}
    const metric=(phase:string)=>result.metrics.find(row=>row.phase===phase)!;
    assert.ok(metric('validated-durable-ingestion').databaseBytes>0);
    assert.equal(metric('uncached-service-report').outputHash,metric('response-cache-hit').outputHash);
    assert.equal(metric('corrected-service-report').outputHash,metric('corrected-restart-report').outputHash);
    assert.notEqual(metric('uncached-service-report').outputHash,metric('corrected-service-report').outputHash);
    assert.equal(JSON.parse(readFileSync(join(folder,'progress.json'),'utf8')).status,'passed');
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('service worker preserves generation and import failure without claiming query timing',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'history-service-failure-'));
  try{
    const result=await runHistoricalServiceWorker({id:'missing',implementation:{id:'missing',moduleRoot:join(folder,'absent')},
      cell:{id:'tiny',workload:{seed:23,shape:'portfolios',units:1,periods:1}},repeat:0,cpu:0,batchSize:0},folder);
    assert.equal(result.status,'failed');assert.equal(result.stage,'implementation-import');
    assert.equal(result.metrics.length,1);assert.equal(result.metrics[0].phase,'generation');
    assert.ok(result.inputHash);assert.ok(result.error);
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('service measurement refuses insufficient paired repetitions before creating outputs',async()=>{
  const plan:HistoricalServicePlan={version:1,phase:'measurement',purpose:'invalid repeat count',repeats:1,orderSeed:1,timeoutMs:1000,
    implementations:[{id:'current',moduleRoot:'not-used'}],cells:[{id:'tiny',workload:{seed:1,shape:'portfolios',units:1,periods:1}}]};
  await assert.rejects(runHistoricalServiceBenchmark(plan,'/tmp/not-created-service-campaign'),/three fresh/);
});
