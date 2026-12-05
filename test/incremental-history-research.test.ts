import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { readFailedIncrementalWorker, runIncrementalHistoryWorker, validateIncrementalResearchPlan, type IncrementalJob, type IncrementalResearchPlan } from '../src/research/incremental-history-research.js';

const fixture=`
export function generateDailyHistoryWorkload(){
 const events=[{id:'deposit',portfolioId:'P',type:'DEPOSIT',effectiveDate:'2024-01-02',recordedAt:'2024-01-02T00:00:00Z',amount:'100'}];
 const input={flowTiming:'end-of-day',checkpoints:[{date:'2024-01-02',prices:{}},{date:'2024-01-03',prices:{}}]};
 return {instruments:[],stages:[{id:'cold',events,input,expected:'100'},{id:'repeat',events,input,expected:'100'}],metadata:{events:1}};
}
export function validateDailyHistoryResult(workload,stage,result){if(result.value!==stage.expected)throw Error('independent accounting mismatch');return {checks:1}};
`;
function setup(folder:string,code:string,mode:'full'|'incremental'='full'):IncrementalJob {
  const workloadModulePath=join(folder,'fixture.mjs'),modulePath=join(folder,'candidate.mjs');writeFileSync(workloadModulePath,fixture);writeFileSync(modulePath,code);
  return{id:'harness-test',cell:{id:'tiny',workload:{seed:1},heapMb:256,cpuCount:1},implementation:{id:'candidate',mode,modulePath},repeat:0,cpus:[0],workloadModulePath};
}
test('incremental harness retains exact failing stage without invented timing',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'incremental-harness-'));try{
    const job=setup(dir,"export function ledgerHistory(){throw Error('deliberate query failure')}");
    const result=await runIncrementalHistoryWorker(job,join(dir,'progress.json'));
    assert.equal(result.status,'failed');assert.equal(result.stage,'query:cold');assert.deepEqual(result.trials,[]);assert.match(result.error!,/deliberate query failure/);
    assert.ok(result.generation!.wallMs>=0);assert.ok(result.inputHash);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
test('incremental harness retains measured wrong output and independently rejects it',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'incremental-harness-'));try{
    const job=setup(dir,"export function ledgerHistory(){return {value:'999'}}");
    const result=await runIncrementalHistoryWorker(job,join(dir,'progress.json'));
    assert.equal(result.status,'failed');assert.equal(result.stage,'independent-outcomes:cold');assert.equal(result.trials.length,1);
    assert.ok(result.trials[0].bytes>0);assert.ok(result.trials[0].outputHash);assert.match(result.error!,/independent accounting mismatch/);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
test('one projector persists across measured stages and exposes per-query work',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'incremental-harness-'));try{
    const job=setup(dir,"export class IncrementalLedgerHistory { calls=0; project(){this.calls++;return {value:'100'}}get stats(){return {calls:this.calls,replayedEvents:this.calls===1?1:0}}}",'incremental');
    const result=await runIncrementalHistoryWorker(job,join(dir,'progress.json'));
    assert.equal(result.status,'passed',result.error);assert.equal(result.inputUnchanged,true);assert.deepEqual(result.stageIds,['cold','repeat']);
    assert.deepEqual(result.trials.map(t=>t.projectionStats),[{calls:1,replayedEvents:1},{calls:2,replayedEvents:0}]);
    assert.equal(result.trials[0].outputHash,result.trials[1].outputHash);assert.equal(result.trials[0].inputHash,result.trials[1].inputHash);
    assert.equal(JSON.parse(readFileSync(join(dir,'progress.json'),'utf8')).status,'passed');
  }finally{rmSync(dir,{recursive:true,force:true})}
});
test('an implementation cannot mutate inputs while preserving apparently valid reports',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'incremental-harness-'));try{
    const job=setup(dir,"export function ledgerHistory(instruments,events){events[0].amount='200';return {value:'100'}}");
    const result=await runIncrementalHistoryWorker(job,join(dir,'progress.json'));
    assert.equal(result.status,'failed');assert.equal(result.stage,'input-immutability');assert.equal(result.inputUnchanged,false);assert.equal(result.trials.length,2);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
test('a truncated progress sidecar remains a failed worker rather than aborting the campaign',()=>{
  const dir=mkdtempSync(join(tmpdir(),'incremental-harness-'));try{
    const path=join(dir,'progress.json');writeFileSync(path,'{"stage":"query:cold",');const failed=readFailedIncrementalWorker(path);
    assert.equal(failed.status,'failed');assert.equal(failed.stage,'worker-process');assert.deepEqual(failed.trials,[]);assert.match(failed.error!,/unreadable progress/);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
test('confirmation rejects an underpowered repeat count before creating evidence',()=>{
  const plan:IncrementalResearchPlan={version:1,phase:'confirmation',purpose:'test low repeats',implementations:[{id:'full',mode:'full',modulePath:'unused'}],cells:[{id:'tiny',workload:{seed:1},heapMb:256,cpuCount:1}],repeats:2,orderSeed:1,timeoutMs:1000};
  assert.throws(()=>validateIncrementalResearchPlan(plan),/at least seven/);
});
