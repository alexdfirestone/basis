import assert from 'node:assert/strict';
import test from 'node:test';
import { completeModuleCoverage } from '../src/validation/gate.js';
import { assetValidationProfiles, verifyValidationRegistry } from '../src/validation/registry.js';
import { defaultModules } from '../src/instruments/index.js';
import { parseValidationOptions } from '../src/validation/cli.js';
import { runMutationCampaign } from '../src/validation/mutations.js';

test('asset admission rejects missing or duplicate validators and empty contracts', () => {
  verifyValidationRegistry();
  assert.throws(() => verifyValidationRegistry(defaultModules, assetValidationProfiles.slice(0, 1)), /requires/);
  assert.throws(() => verifyValidationRegistry([...defaultModules, defaultModules[0]]), /Duplicate/);
  assert.throws(() => verifyValidationRegistry(defaultModules, [...assetValidationProfiles, assetValidationProfiles[0]]), /Duplicate/);
  assert.throws(() => verifyValidationRegistry(defaultModules, assetValidationProfiles.map(p => ({ ...p, scope: [] }))), /Incomplete/);
});
test('coverage admission uses actual counts and refuses missing or partial evidence', () => {
  const row = { path: '/module.js', totalLineCount: 100000, coveredLineCount: 100000, totalBranchCount: 12, coveredBranchCount: 12, totalFunctionCount: 4, coveredFunctionCount: 4 };
  assert.equal(completeModuleCoverage([row], '/module.js'), row);
  assert.throws(() => completeModuleCoverage([], '/module.js'), /Missing/);
  assert.throws(() => completeModuleCoverage([row, row], '/module.js'), /ambiguous/);
  assert.throws(() => completeModuleCoverage([{ ...row, coveredLineCount: 99999 }], '/module.js'), /Incomplete/);
  assert.throws(() => completeModuleCoverage([{ ...row, coveredFunctionCount: 3 }], '/module.js'), /Incomplete/);
});
test('financial helper ownership rejects duplicate, wildcard and escaping paths', () => {
  const bond = assetValidationProfiles.find(profile => profile.assetClass === 'bond')!;
  assert.deepEqual(bond.coverageHelpers, ['core/bond-conversion.js','core/bond-options.js','core/nominal-debt.js','reports/nominal-debt.js','core/dated-eir.js','core/tips.js','core/tips-ledger.js','reports/tips.js','core/financing-types.js','core/financing.js','core/financing-custody.js','core/financing-cash.js','reports/financing.js','reports/financing-detail.js','core/financing-bond.js','core/coupon-entitlement.js','core/coupon-events.js','core/discounted-coupon-pool.js','core/security-currency.js','core/coupon-transfer.js','core/bond-eir.js','core/discounted-coupon.js']);
  for (const coverageHelpers of [['core/coupon-events.js', 'core/coupon-events.js'], ['../outside.js'],
    ['/tmp/helper.js'], ['core/*.js'], ['core//coupon-events.js'], [bond.moduleFile]]) {
    assert.throws(() => verifyValidationRegistry(defaultModules,
      assetValidationProfiles.map(profile => profile === bond ? { ...profile, coverageHelpers } : profile)), /helper coverage ownership/);
  }
});
test('validation loop options have explicit work bounds and reject ambiguous flags', () => {
  assert.equal(parseValidationOptions([]).rounds, 3);
  assert.equal(parseValidationOptions([]).regressionTimeoutMs, 10800000);
  assert.equal(parseValidationOptions(['--regression-timeout-ms','1000']).regressionTimeoutMs, 1000);
  assert.throws(()=>parseValidationOptions(['--regression-timeout-ms','10800001']));
  assert.throws(()=>parseValidationOptions(['--budget-ms','14400001']));
  assert.equal(parseValidationOptions(['--seed', '0', '--cases', '1']).seed, 0);
  assert.equal(parseValidationOptions(['--timeout-ms', '3600000']).timeoutMs, 3600000);
  assert.throws(() => parseValidationOptions(['--timeout-ms', '3600001']));
  for (const args of [['--rounds', '0'], ['--cases', '257'], ['--seed', '-1'], ['--output'], ['--wat', 'x'], ['--cases', '1', '--cases', '2']]) assert.throws(() => parseValidationOptions(args));
});
test('every module method has a semantic mutation and all reviewed faults are caught', () => {
  for (const profile of assetValidationProfiles) {
    const module = defaultModules.find(item => item.assetClass === profile.assetClass)!;
    const result = runMutationCampaign(profile, module, { seed: 419, cases: 1 });
    assert.equal(result.passed, true, JSON.stringify(result.outcomes));
    assert.deepEqual(new Set(result.outcomes.map(item => item.target)), new Set(['validate', 'tradePrincipal', 'marketValue', 'accruedInterest']));
    assert.ok(result.outcomes.every(item => item.status === 'killed' && item.reproduction));
  }
});
