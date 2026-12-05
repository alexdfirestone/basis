import test from 'node:test';
import assert from 'node:assert/strict';
import {termModules} from '../src/instruments/term-contracts.js';
import {runTermModuleChecks,termSemanticMutations} from '../src/validation/term-module-checks.js';
import {AssetCheckFailure} from '../src/validation/checks.js';

for(const module of termModules){
  test(`${module.assetClass}: independent term callback values and boundary rejection`,()=>{
    const result=runTermModuleChecks(module.assetClass,module,{seed:117,cases:32});
    assert.ok(result.checks>100);
    assert.equal(result.inputHash,runTermModuleChecks(module.assetClass,module,{seed:117,cases:32}).inputHash);
  });
  test(`${module.assetClass}: every callback semantic fault is detected financially`,()=>{
    assert.equal(termSemanticMutations(module).length,4);
    for(const fault of termSemanticMutations(module))assert.throws(()=>runTermModuleChecks(module.assetClass,fault.module,{seed:117,cases:2}),AssetCheckFailure,fault.id);
  });
}
