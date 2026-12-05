import { advancedReferenceEnvironment, advancedProfileContracts, verifyAdvancedReferences } from './advanced-references.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultModules } from '../instruments/index.js';
import { D } from '../core/money.js';
import { assetValidationProfiles, verifyValidationRegistry } from './registry.js';
import { completeModuleCoverage, type CoverageFile } from './gate.js';
import { parseScenarioOptions, runScenarioLoop } from './scenario-loop.js';
import { getExpansionFixtures } from './expansion-fixtures.js';
import { getTermFixtures } from './term-fixtures.js';
import { generateExpansionFixtures } from './expansion-generated.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
export interface ValidationOptions { rounds: number; cases: number; seed: number; timeoutMs: number; regressionTimeoutMs: number; budgetMs: number; output: string }
export function parseValidationOptions(args: string[]): ValidationOptions {
  const values = new Map<string, string>(), allowed = new Set(['--rounds', '--cases', '--seed', '--timeout-ms', '--regression-timeout-ms', '--budget-ms', '--output']);
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.has(args[i]) || values.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid validation option: ${args[i]}`);
    values.set(args[i], args[i + 1]);
  }
  const number = (key: string, fallback: number, min: number, max: number) => {
    const n = values.has(key) ? Number(values.get(key)) : fallback;
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${key}`);
    return n;
  };
  return { rounds: number('--rounds', 3, 1, 20), cases: number('--cases', 16, 1, 256), seed: number('--seed', 419, 0, 0xffffffff),
    timeoutMs: number('--timeout-ms', 180_000, 1000, 3_600_000), regressionTimeoutMs: number('--regression-timeout-ms', 10_800_000, 1000, 10_800_000), budgetMs: number('--budget-ms', 14_400_000, 1000, 14_400_000),
    output: resolve(values.get('--output') ?? join(root, 'artifacts/asset-validation', new Date().toISOString().replace(/[:.]/g, '-'))) };
}

function fingerprint() {
  const files: Record<string, string> = {};
  const visit = (path: string, allFiles = false) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) visit(full, allFiles);
      else if (allFiles || /\.(?:ts|js|json)$/.test(entry.name)) files[relative(root, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  for (const folder of ['src', 'test', 'dist']) visit(join(root, folder));
  // External source bytes, normalized observations and independent normalization
  // code are part of reference admission, not mutable context beside the test.
  // Include legacy workload seeds and raw observations as well as reference books.
  visit(join(root, 'data'), true);
  visit(join(root, 'test/oracles/coupon'), true);
  visit(join(root, 'test/oracles/coupon-transfer'), true);
  visit(join(root, 'test/oracles/ordinary-eir'), true);
  visit(join(root, 'test/oracles/treasury-frn'), true);
  visit(join(root, 'test/oracles/coupon-v07'), true);
  visit(join(root, 'test/oracles/ordinary-eir-v02'), true);
  visit(join(root, 'test/oracles/detached-eir'), true);
  visit(join(root, 'test/oracles/detached-eir-v05'), true);
  visit(join(root, 'test/oracles/detached-eir-v06'), true);
  visit(join(root, 'test/oracles/corporate-v05'), true);
  visit(join(root, 'test/oracles/financing-v01'), true);
  visit(join(root, 'test/oracles/listed-v04'), true);
  visit(join(root, 'test/oracles'), true);
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) files[name] = createHash('sha256').update(readFileSync(join(root, name))).digest('hex');
  return { digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files };
}

async function child(args: string[], timeoutMs: number, extraEnv: Record<string, string> = {}) {
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string; error?: string }>(accept => {
    const processChild = spawn(process.execPath, args, { cwd: root, env: { TZ: 'UTC', LANG: 'C.UTF-8', NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, error: string | undefined;
    const timer = setTimeout(() => { error = `Validation worker exceeded ${timeoutMs} ms`; processChild.kill('SIGKILL'); }, timeoutMs);
    processChild.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 16 * 1024 ** 2) { error = 'Validation output exceeded 16 MiB'; processChild.kill('SIGKILL'); } else stdout += chunk; });
    processChild.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    processChild.once('error', cause => { error = cause.message; });
    processChild.once('close', exitCode => { clearTimeout(timer); accept({ exitCode, stdout, stderr, ...(error ? { error } : {}) }); });
  });
}

/** Bounded, revision-bound validate → adversarial rounds → mutation → admission loop. */
export async function runValidationLoop(options: ValidationOptions) {
  parseValidationOptions(['--rounds', String(options.rounds), '--cases', String(options.cases), '--seed', String(options.seed),
    '--timeout-ms', String(options.timeoutMs), '--regression-timeout-ms', String(options.regressionTimeoutMs), '--budget-ms', String(options.budgetMs), '--output', options.output]);
  // Refuse to erase either successful evidence or a previous failure reproduction.
  mkdirSync(options.output, { recursive: false });
  const startedAt = new Date().toISOString(), start = performance.now();
  const sources = fingerprint(), runs: unknown[] = [];
  const assets = assetValidationProfiles.map(profile => ({ assetClass: profile.assetClass, profileVersion: profile.version,
    scope: profile.scope, unsupported: profile.unsupported, status: 'not-validated', coverage: null as CoverageFile | null, helperCoverage: [] as CoverageFile[],
    roundsPassed: 0, repeatabilityPassed: false, mutations: null as unknown, failures: [] as string[] }));
  const failures: string[] = [];
  let tests: unknown = null, complexScenarios: unknown = null, expansionScenarios:unknown = null,
    referenceScenarios:unknown = null, foundationScenarios:unknown = null,
    globalReferences:unknown = null, globalAdversaries:unknown = null, couponReferences:unknown = null,
    couponTransferReferences:unknown = null, ordinaryEirReferences:unknown = null, detachedEirReferences:unknown = null, treasuryFrnReferences:unknown = null, corporateReferences:unknown = null, financingReferences:unknown = null, listedReferences:unknown = null, advancedReferences:Record<string,unknown> | null = null, status = 'running';
  const save = () => writeFileSync(join(options.output, 'validation.json'), JSON.stringify({ version: 1, startedAt,
    finishedAt: status === 'running' ? null : new Date().toISOString(), status, options, sources,
    numericPolicy: { significantDigits: D.precision, ledgerDecimalPlaces: 18, absoluteLedgerAndQuantityLimitExclusive: '1e30' },
    node: process.version, elapsedMs: performance.now() - start, tests, assets, runs, complexScenarios, expansionScenarios,
    referenceScenarios, foundationScenarios, globalReferences, globalAdversaries, couponReferences, couponTransferReferences, ordinaryEirReferences, detachedEirReferences, treasuryFrnReferences, corporateReferences, financingReferences, listedReferences, advancedReferences, failures,
    interpretation: 'Validated only for the listed scope, this exact source revision, and these executed cases. 100% native V8 module coverage and semantic mutations do not prove absence of accounting defects or cover unsupported lifecycles.',
    nextAction: status === 'passed' ? 'Re-run admission after every implementation or scope change; rotate seeds and retain every new failure as a regression.' : 'Preserve reproduction; reduce the failing case; repair implementation or declare/reject unsupported behavior; add regression; rebuild and start a new output directory. Never promote a failing revision.',
  }, null, 2) + '\n');
  const unchanged = () => { if (fingerprint().digest !== sources.digest) throw new Error('Source or compiled implementation changed during validation'); };
  const remaining = (limit = options.timeoutMs) => { const n = Math.floor(options.budgetMs - (performance.now() - start)); if (n < 1000) throw new Error('Validation total budget exhausted'); return Math.min(limit, n); };
  save();
  try {
    verifyValidationRegistry();
    // A new instrument cannot inherit the existing two-class outcome evidence.
    // Extend the independent scenario generator/oracle and its scope registry
    // before adding another class to this list.
    for (const profile of assetValidationProfiles) if (!['equity', 'bond','fund','discount-debt','future','fx-forward','floating-rate-note','listed-option','repo','swap'].includes(profile.assetClass) && !Object.hasOwn(advancedProfileContracts, profile.assetClass)) {
      throw new Error(`Missing independent complex-scenario contract for ${profile.assetClass}`);
    }
    // Freeze independent financial expectations before executing this revision.
    const expansionCorpus=join(options.output,'expansion-corpus.json');
    const expansionFixtures=[...getExpansionFixtures(),...getTermFixtures()];
    for(let round=0;round<options.rounds;round++)expansionFixtures.push(...generateExpansionFixtures((options.seed+Math.imul(round,0x9e3779b9))>>>0,options.cases));
    writeFileSync(expansionCorpus,JSON.stringify(expansionFixtures,null,2)+'\n');
    const owned = new Set(assetValidationProfiles.flatMap(profile => [profile.moduleFile, ...(profile.coverageHelpers ?? [])]));
    for (const entry of readdirSync(join(root, 'dist/src/instruments'))) {
      if (entry.endsWith('.js') && entry !== 'index.js' && !owned.has('instruments/' + entry)) throw new Error(`Instrument implementation lacks explicit validation ownership: ${entry}`);
    }
    for (const profile of assetValidationProfiles) if (!existsSync(join(root, 'dist/test', profile.unitFile))) throw new Error(`Missing asset unit suite ${profile.unitFile}`);
    const helpers = new Set(assetValidationProfiles.flatMap(profile => profile.coverageHelpers ?? []));
    for (const entry of readdirSync(join(root, 'dist/src/core'))) {
      if (entry.startsWith('coupon-') && entry.endsWith('.js') && !helpers.has('core/' + entry)) {
        throw new Error('Coupon implementation lacks explicit validation ownership: ' + entry);
      }
    }
    const testFiles = readdirSync(join(root, 'dist/test')).filter(name => name.endsWith('.test.js')).sort().map(name => join(root, 'dist/test', name));
    if (!testFiles.length) throw new Error('No regression tests found');
    process.stderr.write(`Regression and coverage gate: ${testFiles.length} test files\n`);
    const unit = await child(['--max-old-space-size=4096', '--test', '--test-concurrency=1', '--experimental-test-coverage',
      '--test-coverage-include=dist/src/instruments/*.js', ...[...helpers].map(file => '--test-coverage-include=dist/src/' + file), '--test-coverage-lines=100', '--test-coverage-branches=100', '--test-coverage-functions=100',
      `--test-reporter=${join(root, 'dist/src/validation/coverage-reporter.js')}`, ...testFiles], remaining(options.regressionTimeoutMs),
      { COUPON_GATE_OUTPUT: join(options.output, 'coupon-reference'),
        COUPON_TRANSFER_GATE_OUTPUT: join(options.output, 'coupon-transfer-reference'),
        ORDINARY_EIR_GATE_OUTPUT: join(options.output, 'ordinary-eir-reference'),
        EIR_CACHE_REGRESSION_OUTPUT: join(options.output, 'eir-cache-regression'),
        DETACHED_EIR_GATE_OUTPUT: join(options.output, 'detached-eir-reference'),
        CORPORATE_GATE_OUTPUT: join(options.output, 'corporate-reference'),
        FINANCING_GATE_OUTPUT: join(options.output, 'financing-reference'),
        LISTED_GATE_OUTPUT: join(options.output, 'listed-reference'),
        ...advancedReferenceEnvironment(options.output),
        TREASURY_FRN_GATE_OUTPUT: join(options.output, 'treasury-frn-reference') });
    writeFileSync(join(options.output, 'tests.ndjson'), unit.stdout); writeFileSync(join(options.output, 'tests.stderr.log'), unit.stderr);
    const events = unit.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const summary = events.filter(event => event.type === 'test:summary' && !event.data.file).at(-1)?.data;
    const coverage = events.filter(event => event.type === 'test:coverage').at(-1)?.data.summary;
    tests = { exitCode: unit.exitCode, summary, coverage, error: unit.error };
    unchanged();
    if (unit.error || unit.exitCode !== 0 || !summary?.success || !summary.counts.tests || summary.counts.failed || summary.counts.cancelled || summary.counts.skipped || summary.counts.todo || !coverage?.files) throw new Error('Regression or coverage gate failed; inspect tests.ndjson and tests.stderr.log');
    const couponReport = 'coupon-reference/results.json';
    const coupon = JSON.parse(readFileSync(join(options.output, couponReport), 'utf8'));
    if (coupon.status !== 'passed' || coupon.format !== 'javascript' || coupon.sourceUnchanged !== true ||
      coupon.packetManifestSha256 !== 'f279694c8a6fdd1f73d1c1c277aaa20f0564db3c42a647fd71e738c0e1ea0238' ||
      coupon.caseExecutions !== 331 || coupon.passed !== 331 || coupon.rows?.length !== 331 || coupon.checks < 93_848 ||
      !coupon.rows.every((row: { passed: boolean; checks: number }) => row.passed && row.checks > 0)) {
      throw new Error('Independent compiled coupon reference gate is missing or incomplete');
    }
    couponReferences = { status: coupon.status, format: coupon.format, sourceUnchanged: coupon.sourceUnchanged,
      sourceDigest: coupon.sourceDigest, packetManifestSha256: coupon.packetManifestSha256, suites: coupon.suites, caseExecutions: coupon.caseExecutions,
      checks: coupon.checks, report: couponReport };
    const transferReport = 'coupon-transfer-reference/results.json';
    const transfer = JSON.parse(readFileSync(join(options.output, transferReport), 'utf8'));
    if (transfer.status !== 'passed' || transfer.format !== 'javascript' || transfer.sourceUnchanged !== true ||
      transfer.packetManifestSha256 !== 'd5a113e1300cb15ce47c5a7acb729156d35a0af82b6dddb926cd11cb009b1f6a' ||
      transfer.caseExecutions !== 122 || transfer.passed !== 122 || transfer.rows?.length !== 122 || transfer.checks < 135_358 ||
      !transfer.rows.every((row: { passed: boolean; checks: number }) => row.passed && row.checks > 0)) {
      throw new Error('Independent compiled coupon transfer gate is missing or incomplete');
    }
    couponTransferReferences = { status: transfer.status, format: transfer.format, sourceUnchanged: transfer.sourceUnchanged,
      sourceDigest: transfer.sourceDigest, packetManifestSha256: transfer.packetManifestSha256, suites: transfer.suites,
      caseExecutions: transfer.caseExecutions, checks: transfer.checks, report: transferReport };
    const eirReport = 'ordinary-eir-reference/results.json';
    const eir = JSON.parse(readFileSync(join(options.output, eirReport), 'utf8'));
    if (eir.status !== 'passed' || eir.format !== 'javascript' || eir.sourceUnchanged !== true ||
      eir.packetManifestSha256 !== 'cc495c60af890a4b727655b08a77b63f2378ecf638271da9e6dad867fc96bfee' ||
      eir.caseExecutions !== 118 || eir.passed !== 118 || eir.rows?.length !== 118 || eir.checks < 27_627 ||
      eir.pvAudit?.status !== 'passed' || eir.pvAudit.cases !== 98 || eir.pvAudit.cohorts !== 154 || eir.pvAudit.checks !== 308 ||
      !eir.rows.every((row: { passed: boolean; checks: number }) => row.passed && row.checks > 0)) {
      throw new Error('Independent compiled ordinary EIR reference gate is missing or incomplete');
    }
    ordinaryEirReferences = { status: eir.status, format: eir.format, sourceUnchanged: eir.sourceUnchanged,
      sourceDigest: eir.sourceDigest, packetManifestSha256: eir.packetManifestSha256, suites: eir.suites,
      caseExecutions: eir.caseExecutions, checks: eir.checks, pvAudit: eir.pvAudit, report: eirReport };
    const detachedReport = 'detached-eir-reference/results.json';
    const detached = JSON.parse(readFileSync(join(options.output, detachedReport), 'utf8'));
    if (detached.status !== 'passed' || detached.format !== 'javascript' || detached.sourceUnchanged !== true ||
      detached.packetManifestSha256 !== '88ec3b1385532441b76ddda0dace61059fba40dba8336984993ed560e2e45bc9' ||
      detached.caseExecutions !== 187 || detached.passed !== 187 || detached.rows?.length !== 187 || detached.checks < 46_841 ||
      detached.pvAudit?.status !== 'passed' || detached.pvAudit.cases !== 166 || detached.pvAudit.cohorts !== 192 || detached.pvAudit.checks !== 960 ||
      !detached.rows.every((row: { passed: boolean; checks: number }) => row.passed && row.checks > 0)) {
      throw new Error('Independent compiled assigned discounted-coupon EIR reference gate is missing or incomplete');
    }
    detachedEirReferences = { status: detached.status, format: detached.format, sourceUnchanged: detached.sourceUnchanged,
      sourceDigest: detached.sourceDigest, packetManifestSha256: detached.packetManifestSha256, suites: detached.suites,
      caseExecutions: detached.caseExecutions, checks: detached.checks, pvAudit: detached.pvAudit, report: detachedReport };
    const frnReport = 'treasury-frn-reference/gate-summary.json';
    const frn = JSON.parse(readFileSync(join(options.output, frnReport), 'utf8'));
    const frnCounts = { nativeBooks: 18, nativeSnapshots: 99, nativeAssertions: 10172,
      atomicInvalidCases: 25, operationalBooks: 6, operationalSnapshots: 36,
      operationalOutcomeAssertions: 3588, transportAndLifecycleChecks: 525,
      mixedViews: 3, mixedAssertions: 110, directAccrualInvoiceCouponProbes: 438 };
    if (frn.status !== 'passed' || frn.sourceUnchanged !== true || resolve(frn.candidate) !== resolve(root) ||
      frn.packetManifestSha256 !== 'a7590575000d4f7d6e54df416a8e31e9951a1cb5ea6ea88becd4455a478db671' ||
      !Object.entries(frnCounts).every(([key, count]) => frn.counts?.[key] === count)) {
      throw new Error('Independent compiled Treasury FRN reference gate is missing or incomplete');
    }
    treasuryFrnReferences = { status: frn.status, sourceUnchanged: frn.sourceUnchanged,
      sourceDigest: frn.sourceDigest, packetManifestSha256: frn.packetManifestSha256,
      counts: frn.counts, report: frnReport };
    const corporateReport = 'corporate-reference/admission-summary.json';
    const corporate = JSON.parse(readFileSync(join(options.output, corporateReport), 'utf8'));
    const { verifyEvidence: verifyCorporateEvidence } = await import(pathToFileURL(join(root, 'test/oracles/corporate-v05/verify.mjs')).href);
    const corporateVerified = verifyCorporateEvidence(join(options.output, 'corporate-reference'), root,
      'b4b7dd9d36cd38d82a883956a5d0fee2ef35dcc5b92dec263aee0fb0c8fb1e43');
    if (JSON.stringify(corporate) !== JSON.stringify(corporateVerified)) throw new Error('Corporate admission summary differs from independently rechecked financial evidence');
    const corporateCounts = { nativeEconomicCases: 97, nativeRejectedCases: 17, persistentBooks: 11,
      persistentHttpResponses: 248, mixedScopeExecutions: 15, mixedHttpResponses: 102,
      atomicInvalidCases: 17, runnableFinancialMutants: 7 };
    if (corporate.status !== 'passed' || corporate.format !== 'javascript' || corporate.sourceUnchanged !== true ||
      resolve(corporate.candidate) !== resolve(root) ||
      corporate.packetManifestSha256 !== 'b4b7dd9d36cd38d82a883956a5d0fee2ef35dcc5b92dec263aee0fb0c8fb1e43' ||
      corporate.upstreamPacketManifestSha256 !== '02e9b81615c77fb33058512037cbe35d2f8a4d6fde77f5b936d6d9d2864cf72b' ||
      !Object.entries(corporateCounts).every(([key, count]) => corporate.counts?.[key] === count) ||
      corporate.financialMutationWitnesses?.length !== 7 ||
      !corporate.financialMutationWitnesses.every((row: { baselinePassed: boolean; completed: boolean; numericWitnesses: unknown[] }) =>
        row.baselinePassed && row.completed && row.numericWitnesses.length > 0)) {
      throw new Error('Independent corporate financial gate is missing or incomplete');
    }
    corporateReferences = { status: corporate.status, format: corporate.format, sourceUnchanged: corporate.sourceUnchanged,
      sourceDigest: corporate.sourceDigest, packetManifestSha256: corporate.packetManifestSha256,
      upstreamPacketManifestSha256: corporate.upstreamPacketManifestSha256, counts: corporate.counts,
      runnableFinancialMutants: corporate.financialMutationWitnesses.length, report: corporateReport };
    const financingReport = 'financing-reference/admission-summary.json';
    const financing = JSON.parse(readFileSync(join(options.output, financingReport), 'utf8'));
    const { verifyEvidence: verifyFinancingEvidence } = await import(pathToFileURL(join(root,
      'test/oracles/financing-v01/verify.mjs')).href);
    const financingVerified = verifyFinancingEvidence(join(options.output, 'financing-reference'), root,
      'a91852b340d1100287ea2d15fb04f9a4b845ffacd147b9386da7c7bab6f8abed');
    if (JSON.stringify(financing) !== JSON.stringify(financingVerified)) {
      throw new Error('Financing admission summary differs from independently rechecked financial evidence');
    }
    const financingCounts = { positiveCases: 52, positiveSnapshots: 460, fullOutcomeComparisons: 2760, rejectionCases: 75, rejectionChecks: 300, shortEndpointChecks: 12784, mixedEndpointChecks: 912, securityEndpointChecks: 912, securityCorrectionEndpointChecks: 1824, namespaceChecks: 2712, repoRiskChecks: 708, runnableFinancialMutants: 6 };
    if (financing.status !== 'passed' || financing.format !== 'javascript' || financing.sourceUnchanged !== true ||
      resolve(financing.candidate) !== resolve(root) ||
      financing.packetManifestSha256 !== 'a91852b340d1100287ea2d15fb04f9a4b845ffacd147b9386da7c7bab6f8abed' ||
      financing.upstreamPacketManifestSha256 !== 'bbf3f6fe5a45d41bd9acd659f754cfe2a5a6d2ed6339a8060484441699240fd5' ||
      !Object.entries(financingCounts).every(([key, count]) => financing.counts?.[key] === count) ||
      financing.financialMutationWitnesses?.length !== 6 ||
      !financing.financialMutationWitnesses.every((row: { baselinePassed: boolean; completed: boolean; financialWitnesses: unknown[] }) =>
        row.baselinePassed && row.completed && row.financialWitnesses.length > 0)) {
      throw new Error('Independent financing financial gate is missing or incomplete');
    }
    financingReferences = { status: financing.status, format: financing.format, sourceUnchanged: financing.sourceUnchanged,
      sourceDigest: financing.sourceDigest, packetManifestSha256: financing.packetManifestSha256,
      upstreamPacketManifestSha256: financing.upstreamPacketManifestSha256, counts: financing.counts,
      runnableFinancialMutants: financing.financialMutationWitnesses.length, report: financingReport };

    const listedReport = 'listed-reference/admission-summary.json';
    const listed = JSON.parse(readFileSync(join(options.output, listedReport), 'utf8'));
    const { verifyEvidence: verifyListedEvidence } = await import(pathToFileURL(join(root,
      'test/oracles/listed-v04/verify.mjs')).href);
    const listedVerified = verifyListedEvidence(join(options.output, 'listed-reference'), root,
      '69ff6678c8ebdcbd97a42356278cd9ca0a0a1e1bb2c34f1d0b2824f9ef46fcfc');
    if (JSON.stringify(listed) !== JSON.stringify(listedVerified)) {
      throw new Error('Listed admission summary differs from independently rechecked financial evidence');
    }
    const listedCounts = {"baseBooks": 123, "basePointRecords": 2755, "baseHistoryRecords": 615, "baseCorrectionWrites": 1, "baseCutoffRecords": 104, "baseBoundaryRecords": 14, "baseComparisons": 371322, "mixedEconomicCheckpoints": 14, "mixedComparisons": 532, "repairHttpRecords": 60, "repairFinancialWitnesses": 17, "compositionRecords": 785, "compositionComparisons": 35638, "legacyQuoteTests": 19, "runnableFinancialMutants": 23};
    if (listed.status !== 'passed' || listed.format !== 'javascript' || listed.sourceUnchanged !== true ||
      resolve(listed.candidate) !== resolve(root) ||
      listed.packetManifestSha256 !== '69ff6678c8ebdcbd97a42356278cd9ca0a0a1e1bb2c34f1d0b2824f9ef46fcfc' ||
      listed.upstreamPacketManifestSha256 !== '51fa2990996446316ca7e70a7be3c49287d00b8d658ea7888f3561a1f8bcb53a' ||
      !Object.entries(listedCounts).every(([key, count]) => listed.counts?.[key] === count) ||
      listed.financialMutationWitnesses?.length !== 23 || listed.sqliteIntegrityChecks !== 173 ||
      !listed.financialMutationWitnesses.every((row: { baselinePassed: boolean; completed: boolean; field: unknown[] }) =>
        row.baselinePassed && row.completed && row.field.length > 0)) {
      throw new Error('Independent listed financial gate is missing or incomplete');
    }
    listedReferences = { status: listed.status, format: listed.format, sourceUnchanged: listed.sourceUnchanged,
      sourceDigest: listed.sourceDigest, packetManifestSha256: listed.packetManifestSha256,
      upstreamPacketManifestSha256: listed.upstreamPacketManifestSha256, counts: listed.counts,
      runnableFinancialMutants: listed.financialMutationWitnesses.length, sqliteIntegrityChecks: listed.sqliteIntegrityChecks, report: listedReport };

    advancedReferences = await verifyAdvancedReferences(root, options.output);
    for (const profile of assetValidationProfiles) {
      for (const gate of advancedProfileContracts[profile.assetClass] ?? []) {
        const reference = advancedReferences[gate] as {status?:string} | undefined;
        if (reference?.status !== 'passed') throw new Error(`Missing mandatory ${gate} for ${profile.assetClass}`);
      }
    }
    unchanged();

    for (const [index, profile] of assetValidationProfiles.entries()) {
      assets[index].coverage = completeModuleCoverage(coverage.files, join(root, 'dist/src', profile.moduleFile));
      assets[index].helperCoverage = (profile.coverageHelpers ?? []).map(file => completeModuleCoverage(coverage.files, join(root, 'dist/src', file)));
    }
    save();
    for (const [index, profile] of assetValidationProfiles.entries()) {
      const asset = assets[index];
      let reference: { inputHash: string; outputHash: string } | undefined;
      for (let round = 0; round <= options.rounds; round++) {
        // Last round repeats the original seed in a fresh process to check deterministic outputs.
        const repeat = round === options.rounds, seed = repeat ? options.seed : (options.seed + Math.imul(round, 0x9e3779b9)) >>> 0;
        const id = `${profile.assetClass}-${repeat ? 'repeat' : 'round-' + round}`;
        process.stderr.write(`${id}: seed ${seed}, ${options.cases} cases per lot policy\n`);
        const configPath = join(options.output, id + '.config.json');
        writeFileSync(configPath, JSON.stringify({ assetClass: profile.assetClass, kind: 'checks', seed, cases: options.cases }));
        const execution = await child(['--max-old-space-size=2048', join(root, 'dist/src/validation/worker.js'), configPath], remaining());
        writeFileSync(join(options.output, id + '.stderr.log'), execution.stderr);
        let payload; try { payload = JSON.parse(execution.stdout); } catch { payload = { status: 'error', error: execution.error ?? execution.stdout.slice(-4000) }; }
        const record = { id, seed, repeat, exitCode: execution.exitCode, error: execution.error, ...payload };
        writeFileSync(join(options.output, id + '.json'), JSON.stringify(record, null, 2) + '\n'); runs.push(record);
        unchanged();
        if (execution.error || execution.exitCode !== 0 || payload.status !== 'passed') { asset.failures.push(id); save(); throw new Error(`Asset financial gate failed: ${id}`); }
        if (repeat) {
          if (!reference || payload.result.inputHash !== reference.inputHash || payload.result.outputHash !== reference.outputHash) throw new Error(`Nondeterministic asset input/output: ${profile.assetClass}`);
          asset.repeatabilityPassed = true;
        } else { reference ??= payload.result; asset.roundsPassed++; }
        save();
      }
      const id = profile.assetClass + '-mutations', configPath = join(options.output, id + '.config.json');
      writeFileSync(configPath, JSON.stringify({ assetClass: profile.assetClass, kind: 'mutations', seed: options.seed, cases: Math.min(options.cases, 3) }));
      process.stderr.write(`${id}: every reviewed fault must be detected by a financial assertion\n`);
      const execution = await child(['--max-old-space-size=2048', join(root, 'dist/src/validation/worker.js'), configPath], remaining());
      writeFileSync(join(options.output, id + '.stderr.log'), execution.stderr);
      let payload; try { payload = JSON.parse(execution.stdout); } catch { payload = { status: 'error', error: execution.error ?? execution.stdout.slice(-4000) }; }
      writeFileSync(join(options.output, id + '.json'), JSON.stringify({ exitCode: execution.exitCode, ...payload }, null, 2) + '\n');
      asset.mutations = payload; unchanged();
      if (execution.error || execution.exitCode !== 0 || payload.status !== 'passed' || !payload.result?.passed || !payload.result.total) { asset.failures.push(id); save(); throw new Error(`Mutation gate failed: ${profile.assetClass}`); }
      asset.status = 'validated-for-declared-scope'; save();
    }
    const scenarioBudget = Math.min(7_200_000, Math.floor(options.budgetMs - (performance.now() - start)));
    if (scenarioBudget < 1000) throw new Error('No budget remains for independent complex-scenario admission');
    process.stderr.write('Black-box outcome gate: equity, bond and mixed books across all six lot policies\n');
    const scenarioResult = await runScenarioLoop(parseScenarioOptions(['--rounds', '1', '--cases', '2', '--seed', String(options.seed),
      '--max-cases', '36', '--budget-ms', String(scenarioBudget), '--timeout-ms', String(Math.min(options.timeoutMs, 30000)),
      '--output', join(options.output, 'scenarios')]));
    complexScenarios = { strictPass: scenarioResult.strictPass, evaluated: scenarioResult.evaluated,
      checks: scenarioResult.checks, errors: scenarioResult.errors, report: 'scenarios/scenario-report.json' };
    unchanged();
    if (!scenarioResult.strictPass) throw new Error('Independent complex-scenario outcome gate failed; inspect scenarios/counterexamples');
    const expansionRuns=[];
    for(let repeat=0;repeat<2;repeat++){
      const execution=await child(['--max-old-space-size=2048',join(root,'dist/src/validation/expansion-scenario-worker.js'),expansionCorpus],remaining());
      writeFileSync(join(options.output,`expansion-${repeat}.stderr.log`),execution.stderr);
      let payload;try{payload=JSON.parse(execution.stdout)}catch{throw new Error('Invalid expansion scenario worker output')}
      writeFileSync(join(options.output,`expansion-${repeat}.json`),JSON.stringify(payload,null,2)+'\n');
      unchanged();
      if(execution.error||execution.exitCode!==0||payload.status!=='passed'||!payload.result?.passed||!payload.result.evaluated)throw new Error('Independent expansion scenario gate failed');
      if(repeat && (payload.result.inputHash!==expansionRuns[0].inputHash||payload.result.outputHash!==expansionRuns[0].outputHash))throw new Error('Nondeterministic expansion lifecycle outcomes');
      expansionRuns.push(payload.result);
    }
    expansionScenarios={runs:expansionRuns,corpus:'expansion-corpus.json',repeatable:true};
    save();
    const referenceRuns=[];
    for(let repeat=0;repeat<2;repeat++){
      const directory=join(options.output,`references-${repeat}`);
      const args=['--max-old-space-size=2048',join(root,'dist/src/validation/reference-loop.js'),
        '--output',directory,'--seed',String(options.seed),'--cases',String(Math.min(options.cases*2,64)),
        '--service-every','4'];
      if(repeat)args.push('--replay-corpus',join(options.output,'references-0/corpus.json'));
      process.stderr.write(`External-field and independent daily reference gate: fresh process ${repeat+1}\n`);
      const execution=await child(args,remaining());
      writeFileSync(join(options.output,`references-${repeat}.stderr.log`),execution.stderr);
      writeFileSync(join(options.output,`references-${repeat}.stdout.log`),execution.stdout);
      unchanged();
      const resultPath=join(directory,'reference-validation.json');
      if(execution.error||execution.exitCode!==0||!existsSync(resultPath))throw new Error(`Reference reconciliation worker failed: ${repeat}`);
      const payload=JSON.parse(readFileSync(resultPath,'utf8'));
      if(payload.status!=='passed'||payload.sourceUnchanged!==true||!payload.counts?.cases||!payload.counts.checks||
        payload.counts.failedCases||payload.counts.failedRuns||payload.externalReturnKernel?.status!=='passed')
        throw new Error('Reference financial outcome gate failed');
      if(repeat&&(payload.inputHash!==referenceRuns[0].inputHash||payload.expectedHash!==referenceRuns[0].expectedHash||
        payload.outputHash!==referenceRuns[0].outputHash))throw new Error('Nondeterministic reference input or financial outcomes');
      referenceRuns.push({status:payload.status,counts:payload.counts,inputHash:payload.inputHash,expectedHash:payload.expectedHash,
        outputHash:payload.outputHash,sourceDigest:payload.sourceDigest,report:`references-${repeat}/reference-validation.json`});
      referenceScenarios={runs:referenceRuns,repeatable:referenceRuns.length===2,
        scope:'Externally printed fields and issuer examples are distinguished from reconstructed openings and independently generated daily books. Missing external daily marks/lot histories remain explicit.'};
      save();
    }
    const foundationRuns:{status:string;cases:number;checks:number;corpusSha256:string;checkedOutcomeHash:string;sourceDigest:string;report:string}[]=[];
    for(let repeat=0;repeat<2;repeat++){
      const directory=join(options.output,`foundation-${repeat}`);
      const args=['--max-old-space-size=2048',join(root,'dist/src/validation/foundation-adversarial-loop.js'),
        '--output',directory,'--seed',String(options.seed),'--cases-per-family',String(Math.min(options.cases,32))];
      if(repeat)args.push('--corpus',join(options.output,'foundation-0/corpus.json'));
      process.stderr.write(`Generated foundation adversaries: fresh process ${repeat+1}\n`);
      const execution=await child(args,remaining());
      writeFileSync(join(options.output,`foundation-${repeat}.stderr.log`),execution.stderr);
      writeFileSync(join(options.output,`foundation-${repeat}.stdout.log`),execution.stdout);
      unchanged();
      const resultPath=join(directory,'results.json');
      if(execution.error||execution.exitCode!==0||!existsSync(resultPath))throw new Error(`Foundation adversarial worker failed: ${repeat}`);
      const payload=JSON.parse(readFileSync(resultPath,'utf8'));
      if(payload.status!=='passed'||payload.sourceUnchanged!==true||!payload.totalCases||!payload.checks||payload.totalCases!==payload.passedCases)
        throw new Error('Foundation adversarial financial gate failed');
      const checkedOutcomeHash=createHash('sha256').update(JSON.stringify(payload.rows)).digest('hex');
      if(repeat&&(payload.corpusSha256!==foundationRuns[0].corpusSha256||checkedOutcomeHash!==foundationRuns[0].checkedOutcomeHash))
        throw new Error('Nondeterministic foundation corpus or checked assertions');
      foundationRuns.push({status:payload.status,cases:payload.totalCases,checks:payload.checks,corpusSha256:payload.corpusSha256,
        checkedOutcomeHash,sourceDigest:payload.sourceDigest,report:`foundation-${repeat}/results.json`});
      foundationScenarios={runs:foundationRuns,repeatable:foundationRuns.length===2,
        scope:'Six bounded generated adversarial families. Repeatability binds the frozen expected corpus and the result of every declared assertion, not unasserted private engine state.'};
      save();
    }
    const globalReferenceRuns:{status:string;counts:Record<string,number>;protocolCoverage:unknown;inputHash:string;expectedHash:string;outputHash:string;sourceDigest:string;report:string}[]=[];
    for(let repeat=0;repeat<2;repeat++){
      const directory=join(options.output,`global-references-${repeat}`);
      const args=['--max-old-space-size=2048',join(root,'dist/src/validation/global-reference-loop.js'),
        '--output',directory,'--seed',String(options.seed),'--cases',String(Math.min(options.cases,24)),'--service-every','4'];
      if(repeat)args.push('--replay-corpus',join(options.output,'global-references-0/corpus.json'));
      process.stderr.write(`Global local/base financial reference gate: fresh process ${repeat+1}\n`);
      const execution=await child(args,remaining());
      writeFileSync(join(options.output,`global-references-${repeat}.stderr.log`),execution.stderr);
      writeFileSync(join(options.output,`global-references-${repeat}.stdout.log`),execution.stdout);
      unchanged();
      const resultPath=join(directory,'global-reference-validation.json');
      if(execution.error||execution.exitCode!==0||!existsSync(resultPath))throw new Error(`Global reference worker failed: ${repeat}`);
      const payload=JSON.parse(readFileSync(resultPath,'utf8'));
      if(payload.status!=='passed'||payload.sourceUnchanged!==true||!payload.counts?.cases||!payload.counts.runs||!payload.counts.checks||
        payload.counts.failedCases||payload.counts.failedRuns||!Array.isArray(payload.runs)||payload.runs.some((run:{outputHash?:string})=>!run.outputHash))
        throw new Error('Global independent financial outcome gate failed');
      const protocol=payload.protocolCoverage;
      if(protocol?.validatorVersion!==1||protocol.currentOutcomeVersion!==2||protocol.mode!=='current-v2'||
        protocol.admissionEligible!==true||protocol.mandatoryContractValidated!==true||protocol.legacySyntheticCases!==0||
        !Number.isSafeInteger(protocol.completeOutcomeCases)||protocol.completeOutcomeCases<=0||
        protocol.completeHistoryCases!==protocol.completeOutcomeCases||!Number.isSafeInteger(protocol.scopedExternalCases)||protocol.scopedExternalCases<0||
        protocol.completeOutcomeCases+protocol.scopedExternalCases!==payload.counts.cases)
        throw new Error('Global reference corpus lacks mandatory complete v2 accounting and historical outcomes');
      const outputHash=createHash('sha256').update(JSON.stringify(payload.runs.map((run:{caseId:string;mode:string;outputHash:string})=>({caseId:run.caseId,mode:run.mode,outputHash:run.outputHash})))).digest('hex');
      if(repeat&&(payload.inputHash!==globalReferenceRuns[0].inputHash||payload.expectedHash!==globalReferenceRuns[0].expectedHash||outputHash!==globalReferenceRuns[0].outputHash||
        JSON.stringify(protocol)!==JSON.stringify(globalReferenceRuns[0].protocolCoverage)))
        throw new Error('Nondeterministic global input, expectations or actual financial outcomes');
      globalReferenceRuns.push({status:payload.status,counts:payload.counts,protocolCoverage:protocol,inputHash:payload.inputHash,expectedHash:payload.expectedHash,
        outputHash,sourceDigest:payload.sourceDigest,report:`global-references-${repeat}/global-reference-validation.json`});
      globalReferences={runs:globalReferenceRuns,repeatable:globalReferenceRuns.length===2,
        scope:'Independent complete synthetic local/base daily books and explicitly field-scoped public statement/issuer anchors. Reconstructed fields are not externally observed facts.'};save();
    }
    const globalAttackRuns:{status:string;cases:number;checks:number;corpusSha256:string;outputHash:string;sourceDigest:string;report:string}[]=[];
    for(let repeat=0;repeat<2;repeat++){
      const directory=join(options.output,`global-adversaries-${repeat}`);
      const args=['--max-old-space-size=2048',join(root,'dist/src/validation/global-adversarial-loop.js'),
        '--output',directory,'--seed',String(options.seed),'--cases-per-family',String(Math.min(options.cases,16))];
      if(repeat)args.push('--corpus',join(options.output,'global-adversaries-0/corpus.json'));
      process.stderr.write(`Global generated adversaries: fresh process ${repeat+1}\n`);
      const execution=await child(args,remaining());
      writeFileSync(join(options.output,`global-adversaries-${repeat}.stderr.log`),execution.stderr);
      writeFileSync(join(options.output,`global-adversaries-${repeat}.stdout.log`),execution.stdout);
      unchanged();
      const resultPath=join(directory,'results.json');
      if(execution.error||execution.exitCode!==0||!existsSync(resultPath))throw new Error(`Global adversarial worker failed: ${repeat}`);
      const payload=JSON.parse(readFileSync(resultPath,'utf8'));
      if(payload.status!=='passed'||payload.sourceUnchanged!==true||!payload.totalCases||!payload.checks||payload.totalCases!==payload.passedCases)
        throw new Error('Global adversarial financial gate failed');
      const outcomes=createHash('sha256');
      for(const row of payload.rows){
        if(typeof row.id!=='string'||!/^[-_a-zA-Z0-9]+$/.test(row.id)||row.status!=='passed')throw new Error('Invalid global outcome identity');
        outcomes.update(row.id+'\0');outcomes.update(readFileSync(join(directory,row.id+'.outcome.json')));
      }
      const outputHash=outcomes.digest('hex');
      if(repeat&&(payload.corpusSha256!==globalAttackRuns[0].corpusSha256||outputHash!==globalAttackRuns[0].outputHash))
        throw new Error('Nondeterministic global adversarial corpus or saved actual outcomes');
      globalAttackRuns.push({status:payload.status,cases:payload.totalCases,checks:payload.checks,corpusSha256:payload.corpusSha256,
        outputHash,sourceDigest:payload.sourceDigest,report:`global-adversaries-${repeat}/results.json`});
      globalAdversaries={runs:globalAttackRuns,repeatable:globalAttackRuns.length===2,
        scope:'Bounded generated foreign-security accounting, full service/reopen outcomes and atomic rejection checks. No exhaustive claim.'};save();
    }
    status = 'passed';
  } catch (error) {
    failures.push(error instanceof Error ? error.stack ?? error.message : String(error)); status = 'failed';
    // No partial profile result is an admission for a failed suite revision.
    for (const asset of assets) asset.status = 'not-validated';
  }
  save(); return { status, output: join(options.output, 'validation.json'), assets: assets.map(({ assetClass, status }) => ({ assetClass, status })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseValidationOptions(process.argv.slice(2));
  mkdirSync(resolve(options.output, '..'), { recursive: true });
  const result = await runValidationLoop(options); console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'passed') process.exitCode = 1;
}
