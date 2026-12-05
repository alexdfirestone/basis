import {test} from 'node:test';
import assert from 'node:assert/strict';
import {qualifyImportWorkflow} from '../src/validation/import-workflow.js';

test('90-day opening import through HTTP reproduces every frozen report, survives reopen and corrections',async()=>{
  const result=await qualifyImportWorkflow();
  assert.equal(result.status,'passed');
  assert.equal(result.coverage.dailyRowsPerRun,360);
  assert.equal(result.coverage.lotRowsPerRun,1934);
  assert.equal(result.normalizedRuns['before-reopen'],result.normalizedRuns['after-reopen']);
});
