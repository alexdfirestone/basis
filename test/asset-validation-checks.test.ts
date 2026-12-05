import test from 'node:test';
import assert from 'node:assert/strict';
import { equityModule, bondModule } from '../src/instruments/index.js';
import type { InstrumentModule } from '../src/core/types.js';
import { AssetCheckFailure, assetCheckMethods, runAssetChecks } from '../src/validation/checks.js';

for (const module of [equityModule, bondModule]) {
  test(`asset validation: ${module.assetClass} independent seeded oracle spans every lot policy and economic/report lifecycle`, () => {
    const result = runAssetChecks(module.assetClass, module, { seed: 419, cases: 8 });
    assert.ok(result.checks > 3000);
    assert.deepEqual(result.methodCounts, Object.fromEntries(assetCheckMethods.map(method => [method, 8])));
    for (const name of ['accounting', 'holdings', 'openTaxLots', 'disposalTaxLots', 'incomeTaxLots', 'basisAdjustments', 'lotReconciliation']) assert.ok(result.reportRows[name] > 0, name);
    for (const scenario of ['seeded-pending-settlement', 'seeded-partial-disposal', 'income-and-report-oracles', 'atomic-rejection-and-full-liquidation', 'replay-and-idempotency', 'portfolio-isolation', 'historical-correction', 'exact-split-merge', 'ledger-halfway-invoice', 'ledger-product-domain-rejection', 'aggregate-quantity-domain-rejection', 'mixed-magnitude-ledger-quantum']) assert.ok(result.scenarios.includes(scenario));
  });
  test(`asset validation: ${module.assetClass} witnesses reproduce exactly while new seeds change independent inputs`, () => {
    const a = runAssetChecks(module.assetClass, module, { seed: 99187, cases: 3 });
    const b = runAssetChecks(module.assetClass, module, { seed: 99187, cases: 3 });
    assert.deepEqual(a, b);
    const c = runAssetChecks(module.assetClass, module, { seed: 99188, cases: 3 });
    assert.notEqual(a.inputHash, c.inputHash);
    assert.notEqual(a.outputHash, c.outputHash);
  });
  test(`asset validation: ${module.assetClass} direct economic mutants fail with a reproducible financial assertion`, () => {
    const mutants: InstrumentModule[] = [
      { ...module, validate() {} },
      { ...module, tradePrincipal() { return '0'; } },
      { ...module, marketValue() { return '0'; } },
      { ...module, accruedInterest() { return module.assetClass === 'equity' ? '0.01' : '0'; } },
    ];
    for (const mutant of mutants) assert.throws(() => runAssetChecks(module.assetClass, mutant, { seed: 7, cases: 1 }), error => {
      assert.ok(error instanceof AssetCheckFailure);
      assert.equal(error.reproduction.assetClass, module.assetClass);
      assert.equal(error.reproduction.seed, 7);
      assert.ok(error.reproduction.operation);
      assert.ok(error.reproduction.instruments.length > 0);
      assert.notEqual(error.reproduction.expected, undefined);
      assert.doesNotThrow(() => JSON.stringify(error.reproduction));
      return true;
    });
  });
}

test('asset validation: invalid configuration and harness programming failures do not count as economic mutation kills', () => {
  for (const options of [{ seed: -1, cases: 1 }, { seed: 2 ** 32, cases: 1 }, { seed: 1.5, cases: 1 }, { seed: 1, cases: 0 }, { seed: 1, cases: 257 }]) assert.throws(() => runAssetChecks('equity', equityModule, options), RangeError);
  assert.throws(() => runAssetChecks('unknown' as never, equityModule, { seed: 1, cases: 1 }), RangeError);
  assert.throws(() => runAssetChecks('equity', bondModule, { seed: 1, cases: 1 }), TypeError);
  assert.throws(() => runAssetChecks('equity', { ...equityModule, validate() { throw new TypeError('programming defect'); } }, { seed: 1, cases: 1 }), error => error instanceof TypeError && !(error instanceof AssetCheckFailure));
});


test('asset validation: a principal failure preserves the actual principal operation and arguments', () => {
  for (const module of [equityModule, bondModule]) {
    const wrongPrincipal: InstrumentModule = { ...module, tradePrincipal() { return '1'; } };
    assert.throws(() => runAssetChecks(module.assetClass, wrongPrincipal, { seed: 419, cases: 1 }), error => {
      assert.ok(error instanceof AssetCheckFailure);
      assert.equal(error.message, 'independent principal invoice');
      assert.equal(error.reproduction.operation?.name, 'tradePrincipal');
      assert.equal(error.reproduction.operation?.args.length, 3);
      assert.deepEqual(error.reproduction.operation?.args.slice(1), ['0', '120']);
      assert.equal(error.reproduction.expected, '0');
      assert.equal(error.reproduction.actual, '1');
      return true;
    });
  }
});
