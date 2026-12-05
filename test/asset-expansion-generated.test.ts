import test from 'node:test';
import assert from 'node:assert/strict';
import {generateExpansionFixtures,multiplyFixtureDecimal} from '../src/validation/expansion-generated.js';
import {runExpansionScenarioChecks} from '../src/validation/expansion-checks.js';

test('metamorphic literal transforms use exact arithmetic and deterministic bounded seeds',()=>{
  assert.equal(multiplyFixtureDecimal('-3.49',17),'-59.33');assert.equal(multiplyFixtureDecimal('0.000000000000000001',999),'0.000000000000000999');
  const a=generateExpansionFixtures(419,2),b=generateExpansionFixtures(419,2),other=generateExpansionFixtures(420,2);
  assert.equal(a.length,58);assert.deepEqual(a,b);assert.notDeepEqual(a,other);
  for(const [seed,cases] of [[-1,1],[0,0],[0,257]])assert.throws(()=>generateExpansionFixtures(seed,cases));
});
for(const seed of [419,117,20261201])test('all expansion families preserve independent values under scale and calendar translation: '+seed,()=>{
  const result=runExpansionScenarioChecks(generateExpansionFixtures(seed,4));assert.equal(result.passed,true);assert.equal(result.evaluated,116);
});
