import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boltzmannProbabilities, selectParent, paretoArchive, seededRandom, temperatureAt, type Candidate } from '../src/research/selection.js';
import { runReviewedCandidate, snapshot } from '../src/research/runner.js';
import { compareCandidate, prepareProposal } from '../src/research/experiment.js';
import { advanceLoop } from '../src/research/loop.js';

const candidate = (id: string, runtimeMs: number, peakRssMb = 10, correct = true): Candidate => ({ id, path: id, correct, metrics: { runtimeMs, peakRssMb } });
test('Boltzmann has stable weights, gates incorrect results and converges to fastest', () => {
  const list = [candidate('fast', 1), candidate('slow', 100), candidate('wrong', .001, 1, false), candidate('bad', NaN)];
  const weights = boltzmannProbabilities(list, .1);
  assert.equal(weights[2], 0); assert.equal(weights[3], 0); assert.ok(weights[0]! > .99);
  assert.deepEqual(boltzmannProbabilities(list, 0), [1, 0, 0, 0]);
  assert.equal(selectParent(list, 0, () => .999).id, 'fast');
  assert.throws(() => boltzmannProbabilities([candidate('wrong', 1, 1, false)], 1), /No correct/);
  assert.throws(() => boltzmannProbabilities(list, -1), /Temperature/);
});
test('Pareto keeps speed/memory tradeoffs and excludes invalid candidates', () => {
  const archive = paretoArchive([candidate('fast', 1, 100), candidate('small', 10, 1), candidate('dominated', 20, 101), candidate('wrong', .01, .01, false)]);
  assert.deepEqual(archive.map(x => x.id), ['fast', 'small']);
});
test('Seeds and proposal parent choices are reproducible', () => {
  const a = seededRandom(42), b = seededRandom(42);
  assert.deepEqual(Array.from({ length: 100 }, a), Array.from({ length: 100 }, b));
  const archive = [candidate('a', 1), candidate('b', 2)];
  assert.deepEqual(prepareProposal(archive, 3), prepareProposal(archive, 3));
  assert.equal(temperatureAt(1000), .03);
});
test('Runner refuses unreviewed code, enforces timeout and snapshots protected files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-research-'));
  try {
    const grader = join(root, 'grader.cjs'), source = join(root, 'candidate.cjs'), protectedFile = join(root, 'contract.txt');
    await writeFile(source, '// candidate'); await writeFile(protectedFile, 'fixed');
    await writeFile(grader, 'console.log(JSON.stringify({correct:true,metrics:{runtimeMs:1,peakRssMb:10}}))');
    const options = { projectRoot: root, graderPath: grader, candidatePath: source, protectedPaths: [protectedFile], reviewed: true };
    await assert.rejects(runReviewedCandidate({ ...options, reviewed: false }), /Unreviewed/);
    const result = await runReviewedCandidate(options); assert.equal(result.grade.correct, true); assert.equal(result.sourceSha256.length, 64);
    assert.equal(Object.keys(await snapshot([protectedFile])).length, 1);
    await writeFile(grader, 'while(true) {}');
    await assert.rejects(runReviewedCandidate({ ...options, timeoutMs: 100 }), /wall-time/);
    await writeFile(grader, 'console.log("not a grade")');
    await assert.rejects(runReviewedCandidate(options), /exactly one JSON/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('Child cannot write protected files or spawn children, and receives no inherited secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-research-'));
  try {
    const grader = join(root, 'grader.cjs'), source = join(root, 'candidate.cjs'), protectedFile = join(root, 'contract.txt');
    await writeFile(source, '// candidate'); await writeFile(protectedFile, 'fixed');
    await writeFile(grader, `const fs=require('node:fs');const cp=require('node:child_process');let blocked=0;try{fs.writeFileSync(${JSON.stringify(protectedFile)},'bad')}catch(e){if(e.code==='ERR_ACCESS_DENIED')blocked++}try{cp.spawnSync(process.execPath,['-e','1'])}catch(e){if(e.code==='ERR_ACCESS_DENIED')blocked++}console.log(JSON.stringify({correct:blocked===2&&!process.env.PORTFOLIO_TEST_SECRET,metrics:{runtimeMs:1,peakRssMb:10}}));`);
    process.env.PORTFOLIO_TEST_SECRET = 'do-not-inherit';
    const result = await runReviewedCandidate({ projectRoot: root, graderPath: grader, candidatePath: source, protectedPaths: [protectedFile], reviewed: true });
    assert.equal(result.grade.correct, true); assert.equal(await readFile(protectedFile, 'utf8'), 'fixed');
  } finally { delete process.env.PORTFOLIO_TEST_SECRET; await rm(root, { recursive: true, force: true }); }
});
test('Experiment records paired trials and excludes incorrect candidates from archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-research-'));
  try {
    const grader = join(root, 'grader.cjs'), source = join(root, 'candidate.cjs');
    await writeFile(source, '// candidate');
    await writeFile(grader, `const reference=process.argv[2]==='--reference';console.log(JSON.stringify({correct:reference,metrics:{runtimeMs:reference?10:1,peakRssMb:10}}))`);
    const result = await compareCandidate({ projectRoot: root, graderPath: grader, candidatePath: source, protectedPaths: [grader], reviewed: true, repeats: 2, outputDirectory: join(root, 'runs') });
    assert.equal(result.trials.length, 4); assert.equal(result.candidate.correct, false); assert.equal(result.runtimeSpeedup, 10); assert.deepEqual(result.archive.map(x => x.id), ['reference']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('Durable loop waits for real model output, resumes selected parent, and refuses unreviewed proposals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-loop-'));
  try {
    const options = { directory: root, initialArchive: [candidate('reference', 10)], maxIterations: 2, maxRuntimeMs: 600_000,
      experiment: { projectRoot: root, graderPath: join(root, 'never-executed.cjs'), protectedPaths: [], repeats: 1 } };
    const pending = await advanceLoop(options);
    assert.equal(pending.status, 'awaiting-model'); assert.equal(pending.pending?.parent.id, 'reference'); assert.equal(pending.iteration, 0);
    await writeFile(join(root, 'response-0.json'), JSON.stringify({ parentId: 'reference', candidateId: 'proposal', compiledPath: 'candidate.js', model: 'Astra', reviewed: false, rationale: 'Test gate' }));
    const blocked = await advanceLoop(options);
    assert.equal(blocked.status, 'awaiting-review'); assert.equal(blocked.iteration, 0); assert.deepEqual(blocked.experiments, []);
    assert.deepEqual(blocked.pending, pending.pending);
  } finally { await rm(root, { recursive: true, force: true }); }
});
