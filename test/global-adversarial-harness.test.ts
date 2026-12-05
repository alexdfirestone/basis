import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountingService } from '../src/api/service.js';
import { evaluateGlobalAttack, generateGlobalAttacks, isGlobalInfrastructureFailure, minimizeGlobalCheckpoints, parseGlobalAttackArgs, runGlobalAttacks, validateGlobalCorpus } from '../src/validation/global-adversarial-loop.js';

test('global CLI rejects unknown, duplicate, missing and out-of-domain options', () => {
  for (const args of [['--unknown','1'], ['--seed'], ['--seed','1','--seed','2'], ['--seed','-1'], ['--seed','1.5'], ['--seed','1e2'],
    ['--seed','4294967296'], ['--cases-per-family','0'], ['--cases-per-family','10001'], ['--cases-per-family','Infinity'], ['--output','']]) {
    assert.throws(() => parseGlobalAttackArgs(args), args.join(' '));
  }
  assert.deepEqual(parseGlobalAttackArgs(['--seed','0','--cases-per-family','1','--output','out','--corpus','corpus.json']),
    { seed: 0, count: 1, output: 'out', corpusPath: 'corpus.json' });
});

test('saved global corpus rejects traversal, duplicate IDs, unknown families and incomplete expected shapes', () => {
  const base = generateGlobalAttacks(91, 1); validateGlobalCorpus(base, 91);
  const reject = (change: (c: Record<string, any>[]) => void) => { const c = structuredClone(base); change(c); assert.throws(() => validateGlobalCorpus(c, 91)); };
  for (const id of ['../outside', '/tmp/outside', 'a.b', '', 'A']) reject(c => { c[0].id = id; });
  reject(c => { c[1].id = c[0].id; }); reject(c => { c[0].family = 'unreviewed'; }); reject(c => { c[0].seed = 92; });
  reject(c => { delete c[0].queries[0].expected; }); reject(c => { delete c[0].queries[0].expected.accounting.nav; });
  reject(c => { c[0].queries[0].asOf = '2025-02-31'; }); reject(c => { c[0].instruments[0].ignoredEconomics = '1'; });
  reject(c => { c[0].events[0].amount = 'NaN'; }); reject(c => { c[0].unexpected = true; });
  reject(c => { c[0].queries[0].expected.openTaxLots[0].lotId = undefined; });
});

test('fatal corpus failures leave status evidence; existing output and replay parameter bounds remain protected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'global-harness-invalid-'));
  try {
    const source = join(dir, 'bad.json'), output = join(dir, 'run'); writeFileSync(source, '{broken');
    assert.throws(() => runGlobalAttacks(91, 1, output, source));
    const before = readFileSync(join(output, 'results.json'), 'utf8'), status = JSON.parse(before);
    assert.equal(status.status, 'failed'); assert.equal(status.fatal, true); assert.ok(status.error);
    assert.throws(() => runGlobalAttacks(91, 1, output, source), /Output exists/);
    assert.equal(readFileSync(join(output, 'results.json'), 'utf8'), before);
    assert.throws(() => runGlobalAttacks(0x100000000, 1, join(dir, 'bad-seed'), source), /uint32/);
    assert.throws(() => runGlobalAttacks(91, 0, join(dir, 'bad-count'), source), /between/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('global adapters never receive independent expectations, including rejection and reopen paths', () => {
  const original = AccountingService.prototype.reportJson;
  AccountingService.prototype.reportJson = function(kind, input) {
    assert.ok(Object.keys(input).every(key => ['asOf','knownAt','prices','includeJournals'].includes(key)));
    assert.equal(Object.hasOwn(input, 'expected'), false);
    return original.call(this, kind, input);
  };
  try { evaluateGlobalAttack(generateGlobalAttacks(91, 1).find(c => c.family === 'atomic-missing-settlement-fx')!); }
  finally { AccountingService.prototype.reportJson = original; }
});

test('checkpoint minimization preserves the original financial failure and warm-up markets', () => {
  const c = generateGlobalAttacks(91, 1).find(c => c.family === 'bond-purchased-accrual-fx')!;
  c.queries.at(-1)!.expected.accounting.nav = '999';
  let originalError: unknown;
  try { evaluateGlobalAttack(c); } catch (error) { originalError = error; }
  assert.ok(originalError instanceof Error);
  assert.equal((originalError as NodeJS.ErrnoException).code, 'ERR_ASSERTION', 'The intentional NAV mismatch must execute before it can be minimized');
  const reduced = minimizeGlobalCheckpoints(c, originalError);
  assert.equal(reduced.queries.length, 1); assert.equal(reduced.queries[0].asOf, '2026-01-01');
  assert.deepEqual(reduced.events, c.events); assert.deepEqual(reduced.warmupPrices, c.warmupPrices);
  assert.throws(() => evaluateGlobalAttack(reduced), error => error instanceof Error && error.message === originalError.message);
  assert.equal(minimizeGlobalCheckpoints(c, new Error('unrelated')), c);
});

test('infrastructure failures retain the complete original book without running minimization', () => {
  const c = generateGlobalAttacks(91, 1).find(c => c.family === 'bond-purchased-accrual-fx')!;
  // Accessing queries would start candidate selection; infrastructure failures
  // must return the original book without attempting another financial replay.
  const unread = new Proxy(c, { get(target, key, receiver) {
    if (key === 'queries') assert.fail('Infrastructure failure must not enter minimization');
    return Reflect.get(target, key, receiver);
  } });
  for (const code of ['ENOSPC', 'EIO', 'ENOMEM', 'EMFILE', 'EACCES', 'EPERM', 'ENOENT', 'ECONNRESET', 'ETIMEDOUT', 'SQLITE_FULL', 'SQLITE_IOERR_WRITE']) {
    const error = Object.assign(new Error('execution failed'), { code });
    assert.equal(isGlobalInfrastructureFailure(error), true);
    assert.equal(minimizeGlobalCheckpoints(unread, error), unread);
    assert.equal(minimizeGlobalCheckpoints(unread, new Error('child failed', { cause: error })), unread);
  }
  assert.equal(isGlobalInfrastructureFailure(Object.assign(new Error('NAV differs'), { code: 'ERR_ASSERTION' })), false);
  assert.equal(isGlobalInfrastructureFailure(new Error('missing financial mark')), false);
  assert.equal(isGlobalInfrastructureFailure('plain error'), false);
});

test('global evidence binds actual driver, implementation bytes, runtime and dependencies deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'global-harness-binding-'));
  try {
    const source = join(dir, 'case.json'); writeFileSync(source, JSON.stringify([generateGlobalAttacks(91, 1)[0]]));
    const report = runGlobalAttacks(91, 1, join(dir, 'run'), source);
    assert.equal(report.status, 'passed'); assert.equal(report.sourceUnchanged, true);
    const names = Object.keys(report.sourceFiles), sorted = names.slice().sort(); assert.deepEqual(names, sorted);
    assert.match(report.sourceFiles[relative(process.cwd(), report.runtime.executingDriver)], /^[0-9a-f]{64}$/);
    assert.match(report.sourceFiles['runtime:' + process.execPath], /^[0-9a-f]{64}$/);
    assert.ok(names.some(name => name.includes('node_modules/decimal.js/')));
    assert.ok(names.some(name => name.includes('node_modules/zod/')));
    assert.ok(names.some(name => name.endsWith('/core/engine.js') || name === 'src/core/engine.ts'));
    assert.ok(report.originalCorpusSha256);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
