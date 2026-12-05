import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseScenarioOptions, runScenarioLoop } from '../src/validation/scenario-loop.js';
import { generateScenario } from '../src/validation/scenario-oracle.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
test('scenario limits bind total work and require a reviewed external adapter', () => {
  const options = parseScenarioOptions(['--rounds','2','--cases','2','--seed','4294967295']);
  assert.equal(options.rounds,2);
  assert.equal(options.seed,4294967295);
  for (const args of [['--rounds','0'],['--rounds','2','--max-cases','18'],['--seed','-1'],['--cases','1e1'],
    ['--timeout-ms','80'],['--seed','1','--seed','2'],['--unknown'],['--adapter','/tmp/mod.mjs'],
    ['--reviewed'],['--adapter','relative.js','--reviewed'],['--adapter','/tmp/mod.ts','--reviewed']])
    assert.throws(()=>parseScenarioOptions(args),JSON.stringify(args));
});

test('replay preserves inputs, detects a faulty adapter, excludes expected values and refuses output reuse', async t => {
  const dir=mkdtempSync(join(tmpdir(),'scenario-loop-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const corpus=generateScenario(17,'equity','FIFO');
  const fixture={...corpus,inputHash:digest(corpus.input),expectedHash:digest(corpus.expected)};
  const path=join(dir,'saved.json'), adapter=join(dir,'reviewed.mjs');
  writeFileSync(path,JSON.stringify(fixture));
  // Node itself can add NODE_V8_COVERAGE to descendants during native coverage,
  // even when spawn receives an explicit scrubbed environment.
  writeFileSync(adapter,`export default {name:'incomplete reports', evaluate(input) {
    if ('expected' in input || Object.keys(process.env).some(key => !['TZ','LANG','NODE_ENV','NODE_V8_COVERAGE'].includes(key))) throw Error('Input isolation failed');
    return {checkpoints:[],performance:[]};
  }};`);
  const options=parseScenarioOptions(['--output',join(dir,'run'),'--rounds','0','--replay',path,'--adapter',adapter,'--reviewed']);
  const result=await runScenarioLoop(options);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.strictPass,false);
  assert.equal(result.failed,1);
  assert.equal(result.timingEligible,false);
  assert.equal(result.records[0].elapsedMs,undefined);
  assert.equal(result.records[0].source,'replay');
  assert.equal(result.records[0].inputHash,fixture.inputHash);
  const example=JSON.parse(readFileSync(join(options.output,result.records[0].counterexample!),'utf8'));
  assert.deepEqual(example.input,fixture.input);
  assert.deepEqual(example.expected,fixture.expected);
  assert.deepEqual(example.actual,{checkpoints:[],performance:[]});
  assert.ok(example.failure.length);
  assert.equal(readdirSync(join(options.output,'corpus')).length,1);
  await assert.rejects(runScenarioLoop(options),/EEXIST/);
  writeFileSync(adapter,"export default {name:'stalled', evaluate() { return new Promise(() => setInterval(() => {}, 1000)); }};");
  const timed=await runScenarioLoop({...options,timeoutMs:150,output:join(dir,'timeout')});
  assert.equal(timed.failed,1);
  const timedCase=JSON.parse(readFileSync(join(dir,'timeout',timed.records[0].counterexample!),'utf8'));
  assert.match(timedCase.failure,/timeout/);
  assert.equal(timedCase.actual,null);
  const tampered={...fixture,input:{...fixture.input,seed:18}};
  writeFileSync(path,JSON.stringify(tampered));
  const rejected=await runScenarioLoop({...options,output:join(dir,'tampered')});
  assert.equal(rejected.evaluated,0);
  assert.match(rejected.errors[0],/evidence hash/);
});
