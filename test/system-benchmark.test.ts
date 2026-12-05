import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calibrateReportBatches, timing, type SystemWorkerResult } from '../src/research/system-benchmark.js';
import { compareSystemResults } from '../src/research/system-experiment.js';

test('frozen-baseline calibration uses warm samples, rounds up and bounds common work', () => {
  const plan = calibrateReportBatches({ small: timing([20, .5, .5, .5]), large: timing([300, 200, 200]), tiny: timing([1, .001, .001]) }, 50);
  assert.equal(plan.small.iterations, 100); assert.equal(plan.small.estimatedBatchMs, 50);
  assert.equal(plan.large.iterations, 1); assert.equal(plan.large.capped, false);
  assert.equal(plan.tiny.iterations, 1024); assert.equal(plan.tiny.capped, true);
  assert.equal(plan.tiny.targetMs, 50);
  assert.throws(() => calibrateReportBatches({ bad: timing([0, 0]) }), /Invalid calibration/);
  assert.throws(() => calibrateReportBatches({}, 0), /Invalid batch/);
});

test('comparison rejects unequal batch plans and unilateral workload count changes', () => {
  const plan = calibrateReportBatches({ accounting: timing([2, 1, 1]) }, 50);
  const result = {
    version: 2, config: { batchPlan: plan }, datasetHash: 'same-input', seedHash: 'same-seed', digests: { state: 'same-output' },
    numericAnalytics: { yield: .05 }, invariants: { settled: true, quantities: true, taxLotsReconciled: true },
    reports: { accounting: { ...timing([1, 1, 1]), measurement: 'fixed-common-batch', batchIterations: 50 } },
  } as unknown as SystemWorkerResult;
  assert.deepEqual(compareSystemResults(result, structuredClone(result)), []);
  const changedPlan = structuredClone(result); changedPlan.config.batchPlan!.accounting.iterations = 25;
  assert.ok(compareSystemResults(result, changedPlan).some(error => error.includes('batch plan mismatch')));
  const changedExecution = structuredClone(result); changedExecution.reports.accounting.batchIterations = 25;
  assert.ok(compareSystemResults(result, changedExecution).some(error => error.includes('configured plan')));
  const wrongOutput = structuredClone(result); wrongOutput.digests.state = 'different';
  assert.ok(compareSystemResults(result, wrongOutput).some(error => error.includes('Exact digest')));
});
