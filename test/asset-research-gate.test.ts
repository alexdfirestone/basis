import test from 'node:test';
import assert from 'node:assert/strict';
import { equityModule, bondModule } from '../src/instruments/index.js';
import type { InstrumentModule } from '../src/core/types.js';
import { gradeModule, researchValidationSeeds, researchValidationCasesPerSeed } from '../src/research/grade.js';
import { paretoArchive } from '../src/research/selection.js';
import { prepareProposal } from '../src/research/experiment.js';

interface ValidationDetails {
  stage?: string; failureKind?: string; reproduction?: { scenario: string; expected: unknown; actual: unknown; events: unknown[] };
  validation?: { profileVersion: number; status: string; seeds: number[]; casesPerSeed: number; checks: number;
    runs: { seed: number; cases: number; inputHash: string; outputHash: string; checks: number }[] };
}
for (const module of [equityModule, bondModule]) {
  test(`research admission: ${module.assetClass} control passes independent registered asset checks before archive eligibility`, () => {
    const grade = gradeModule(module);
    assert.equal(grade.correct, true, JSON.stringify(grade.details));
    const validation = (grade.details as ValidationDetails).validation!;
    assert.equal(validation.profileVersion, module.assetClass === 'equity' ? 8 : 11);
    assert.equal(validation.status, 'passed');
    assert.deepEqual(validation.seeds, [...researchValidationSeeds]);
    assert.equal(validation.casesPerSeed, researchValidationCasesPerSeed);
    assert.equal(validation.runs.length, 2);
    assert.ok(validation.checks > 1000);
    for (const run of validation.runs) {
      assert.equal(run.cases, 3);
      assert.match(run.inputHash, /^[a-f0-9]{64}$/); assert.match(run.outputHash, /^[a-f0-9]{64}$/);
    }
    assert.notEqual(validation.runs[0].inputHash, validation.runs[1].inputHash);
  });
  test(`research admission: ${module.assetClass} one-quantum invoice defect is rejected and preserves the financial witness`, () => {
    // This actual previously observed defect lives outside the older benchmark
    // quantities, so a timed-report/baseline-only comparison would miss it.
    const bad: InstrumentModule = { ...module, tradePrincipal(instrument, quantity, price) {
      if (quantity === '1000001.500000000000000001' && price === '0.999999999999999999') return '1000001.499999999999';
      return module.tradePrincipal(instrument, quantity, price);
    } };
    const grade = gradeModule(bad), details = grade.details as ValidationDetails;
    assert.equal(grade.correct, false);
    assert.equal(details.stage, 'independent-asset-validation');
    assert.equal(details.failureKind, 'independent-financial-assertion');
    assert.equal(details.validation!.status, 'failed');
    assert.equal(details.reproduction!.scenario, 'ledger-halfway-invoice');
    assert.equal(details.reproduction!.expected, '1000001.499999999998999999');
    assert.equal(details.reproduction!.actual, '1000001.499999999999');
    assert.ok(details.reproduction!.events.length > 0);
    assert.deepEqual(paretoArchive([{ id: 'broken', path: 'local-candidate', correct: grade.correct, metrics: grade.metrics }]), []);
  });
}

test('research admission rejects asset classes without an explicit independent validation profile', () => {
  const unknown = { ...equityModule, assetClass: 'future-class' } as unknown as InstrumentModule;
  const grade = gradeModule(unknown);
  assert.equal(grade.correct, false);
  assert.equal((grade.details as ValidationDetails).stage, 'registered-asset-profile');
  assert.match((grade.details as { error: string }).error, /No independent validation profile/);
});

test('research proposals explicitly protect independent validator source and compiled code', () => {
  const proposal = prepareProposal([{ id: 'reference', path: '--reference', correct: true, metrics: { runtimeMs: 10, peakRssMb: 10 } }], 0);
  assert.ok(proposal.protectedContracts.includes('src/validation/'));
  assert.ok(proposal.protectedContracts.includes('dist/src/validation/'));
});
