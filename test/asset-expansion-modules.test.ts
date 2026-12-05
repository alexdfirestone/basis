import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultModules } from '../src/instruments/index.js';
import { runExpansionModuleChecks } from '../src/validation/expansion-module-checks.js';

for(const assetClass of ['fund','discount-debt','future'] as const)test(`${assetClass}: independent callback oracle and invalid terms`,()=>{
  const module=defaultModules.find(module=>module.assetClass===assetClass)!;
  const result=runExpansionModuleChecks(assetClass,module,{seed:117,cases:32});
  assert.ok(result.checks>100);
});
