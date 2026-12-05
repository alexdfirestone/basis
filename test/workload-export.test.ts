import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportWorkload } from '../src/data/export-workload.js';
import { buildWorkload, resolveWorkload } from '../src/data/workloads.js';
import { AccountingEngine } from '../src/core/engine.js';
import { accountingReport } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';

test('exported corpus replays to the same accounting and holdings with verified file hashes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'portfolio-corpus-'));
  try {
    const config = resolveWorkload('mixed-balanced', 'small', { transactions: 400, portfolios: 4, instruments: 12, holdingsPerPortfolio: 3, seed: 719 });
    const book = buildWorkload(config), directory = join(temp, 'book');
    const manifest = await exportWorkload(config, directory);
    assert.equal(manifest.status, 'complete');
    for (const [name, metadata] of Object.entries(manifest.files)) {
      const data = await readFile(join(directory, name));
      assert.equal(data.length, metadata.bytes);
      assert.equal(createHash('sha256').update(data).digest('hex'), metadata.sha256);
    }
    const events = (await readFile(join(directory, 'events.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.length, manifest.events);
    assert.equal(events.filter(e => e.type === 'BUY' || e.type === 'SELL').length, 400);
    const instruments = JSON.parse(await readFile(join(directory, 'instruments.json'), 'utf8'));
    const prices = JSON.parse(await readFile(join(directory, 'prices.json'), 'utf8'));
    const direct = new AccountingEngine(book.instruments), restored = new AccountingEngine(instruments);
    for (const event of book.events) direct.apply(event);
    for (const event of events) restored.apply(event);
    const account = (engine: AccountingEngine) => accountingReport(engine.states.values(), engine.instruments, engine.modules, prices, manifest.asOf);
    const holdings = (engine: AccountingEngine) => holdingsReport(engine.states.values(), engine.instruments, engine.modules, prices, manifest.asOf);
    assert.deepEqual(account(restored), account(direct));
    assert.deepEqual(holdings(restored), holdings(direct));
    const original = await readFile(join(directory, 'manifest.json'));
    await assert.rejects(exportWorkload(config, directory), /EEXIST/);
    assert.deepEqual(await readFile(join(directory, 'manifest.json')), original);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
