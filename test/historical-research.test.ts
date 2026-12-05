import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runHistoricalResearchWorker, runHistoricalResearch, type HistoricalResearchPlan } from '../src/research/historical-research.js';

test('historical harness preserves failed query stage without inventing query timing',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'history-harness-'));
  try{
    const modulePath=join(folder,'throws.mjs'),progress=join(folder,'progress.json');
    writeFileSync(modulePath,"export function ledgerHistory(){throw new Error('deliberate query failure')}\n");
    const result=await runHistoricalResearchWorker({id:'failure',cell:{id:'tiny',workload:{seed:23,shape:'portfolios',units:1,periods:1},heapMb:256,cpuCount:1},implementation:{id:'throws',modulePath},repeat:0,cpus:[0],warmQueries:0},progress);
    assert.equal(result.status,'failed');assert.equal(result.stage,'cold-query');
    assert.match(result.error!,/deliberate query failure/);assert.ok(result.generation!.wallMs>=0);assert.deepEqual(result.trials,[]);
    const preserved=JSON.parse(readFileSync(progress,'utf8'));
    assert.equal(preserved.status,'failed');assert.equal(preserved.stage,'cold-query');assert.ok(preserved.inputHash);
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('historical harness retains measured work but rejects wrong financial outcome',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'history-harness-'));
  try{
    const modulePath=join(folder,'wrong.mjs'),progress=join(folder,'progress.json');
    writeFileSync(modulePath,"export function ledgerHistory(){return {snapshots:[],periods:[],timeWeightedReturn:'999'}}\n");
    const result=await runHistoricalResearchWorker({id:'wrong',cell:{id:'tiny',workload:{seed:23,shape:'portfolios',units:1,periods:1},heapMb:256,cpuCount:1},implementation:{id:'wrong',modulePath},repeat:0,cpus:[0],warmQueries:0},progress);
    assert.equal(result.status,'failed');assert.equal(result.stage,'independent-outcomes-0');assert.equal(result.trials!.length,1);
    assert.ok(result.trials![0].wallMs>=0);assert.ok(result.trials![0].bytes>0);
    const preserved=JSON.parse(readFileSync(progress,'utf8'));assert.equal(preserved.trials.length,1);assert.equal(preserved.status,'failed');
  }finally{rmSync(folder,{recursive:true,force:true})}
});

test('confirmation cannot run with insufficient fresh paired repeats',async()=>{
  const plan:HistoricalResearchPlan={version:1,phase:'confirmation',purpose:'invalid low repetition',implementations:[{id:'native',modulePath:'not-used.js'}],cells:[{id:'tiny',workload:{seed:23,shape:'portfolios',units:1,periods:1},heapMb:256,cpuCount:1}],repeats:2,orderSeed:1,timeoutMs:1000};
  await assert.rejects(runHistoricalResearch(plan,'/tmp/not-created-history-research'),/at least seven/);
});
