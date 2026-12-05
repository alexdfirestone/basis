/** Focused provenance probes against the immutable pre-expansion snapshot.
 * Classification compares baseline/current against explicit invariants; a
 * baseline failure never excuses a current failure. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccountingEngine, selectEvents } from '../core/engine.js';
import { EventStore } from '../api/store.js';
import { defaultModules } from '../instruments/index.js';
import { generateGlobalAttacks } from './global-adversarial-loop.js';

export async function probeGlobalBaseline(output: string) {
  if (existsSync(output)) throw new Error('Preserve previous probe evidence');
  mkdirSync(output, { recursive: true });
  const baselineRoot = resolve('experiments/instrument-completion-20261202/baseline/dist/src');
  const baselineEngine = await import(pathToFileURL(join(baselineRoot, 'core/engine.js')).href);
  const baselineStore = await import(pathToFileURL(join(baselineRoot, 'api/store.js')).href);
  const baselineModules = await import(pathToFileURL(join(baselineRoot, 'instruments/index.js')).href);
  const rows: unknown[] = [];
  for (const version of [
    { label: 'prechange-baseline', Engine: baselineEngine.AccountingEngine as typeof AccountingEngine, Store: baselineStore.EventStore as typeof EventStore, select: baselineEngine.selectEvents as typeof selectEvents, modules: baselineModules.defaultModules as typeof defaultModules },
    { label: 'current', Engine: AccountingEngine, Store: EventStore, select: selectEvents, modules: defaultModules },
  ]) {
    const originalCase = () => {
      const c = generateGlobalAttacks(73013, 2).find(c => c.family === 'fund-entitlement-after-liquidation' && c.events.at(-1)?.election?.kind === 'REINVEST')!;
      c.instruments = c.instruments.map(i => ({ ...i, currency: 'USD' }));
      c.events = c.events.map(({ currency: _currency, fxRate: _rate, ...e }) => e);
      return c;
    };
    const selectedInput = originalCase(), selected = version.select(selectedInput.events);
    const election = selectedInput.events.at(-1)!.election!;
    if (election.kind === 'REINVEST') election.sharesIssued = '1000';
    const selectedElection = selected.at(-1)!.election;
    rows.push({ version: version.label, probe: 'nested-election-selection-alias',
      expected: { kind: 'REINVEST', price: '10', sharesIssued: '1.5' }, actual: selected.at(-1)!.election,
      passed: selectedElection?.kind === 'REINVEST' && selectedElection.sharesIssued === '1.5' });
    const callbackCase = originalCase(), original = version.modules.find(m => m.assetClass === 'fund')!;
    const customModules = version.modules.map(module => module === original ? { ...module, tradePrincipal(...args: Parameters<typeof module.tradePrincipal>) {
      const e = callbackCase.events.at(-1)!.election!; if (e.kind === 'REINVEST') e.sharesIssued = '1000';
      return original.tradePrincipal(...args);
    } } : module);
    const engine = new version.Engine(callbackCase.instruments, { modules: customModules });
    let callbackError: string | null = null;
    try { engine.replay(callbackCase.events); } catch (error) { callbackError = error instanceof Error ? error.message : String(error); }
    rows.push({ version: version.label, probe: 'callback-future-election-alias', expected: { replayAccepted: true, remainingQuantity: '1.5', cash: '1008' },
      actual: { error: callbackError, remainingQuantity: engine.states.get('P')?.positions.get('E')?.quantity ?? null, cash: engine.states.get('P')?.cash ?? null },
      passed: callbackError === null && engine.states.get('P')?.positions.get('E')?.quantity === '1.5' && engine.states.get('P')?.cash === '1008' });
    for (const field of ['instrumentId', 'eventId', 'portfolioId'] as const) {
      const store = new version.Store(':memory:');
      try {
        const before = store.verifyIntegrity(); let appendError: string | null = null, integrityError: string | null = null;
        const malformed = 'bad-' + String.fromCharCode(0xd800);
        const input = field === 'instrumentId' ? [{ id: 'valid', name: 'valid', assetClass: 'equity' as const, currency: 'USD' as const },
          { id: malformed, name: 'malformed', assetClass: 'equity' as const, currency: 'USD' as const }] : [
          { id: 'valid', portfolioId: 'P', type: 'DEPOSIT' as const, amount: '1', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z' },
          { id: field === 'eventId' ? malformed : 'bad-portfolio', portfolioId: field === 'portfolioId' ? malformed : 'P', type: 'DEPOSIT' as const, amount: '1', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z' },
        ];
        try { if (field === 'instrumentId') store.appendInstruments(input as Parameters<typeof store.appendInstruments>[0]); else store.appendEvents(input as Parameters<typeof store.appendEvents>[0]); }
        catch (error) { appendError = error instanceof Error ? error.message : String(error); }
        let after: ReturnType<typeof store.verifyIntegrity> | null = null;
        try { after = store.verifyIntegrity(); } catch (error) { integrityError = error instanceof Error ? error.message : String(error); }
        rows.push({ version: version.label, probe: 'illformed-indexed-' + field, input, expected: 'Reject ill-formed UTF-16 atomically before SQLite replaces lone surrogate',
          actual: { appendError, integrityError, instruments: store.instruments(), events: store.events(), before, after },
          passed: appendError !== null && integrityError === null && JSON.stringify(before) === JSON.stringify(after) });
      } finally { store.close(); }
    }
  }
  const sourceFiles = ['core/engine.js', 'api/store.js'].map(file => ({ version: 'prechange-baseline', file: join(baselineRoot, file), sha256: createHash('sha256').update(readFileSync(join(baselineRoot, file))).digest('hex') }));
  const report = { runAt: new Date().toISOString(), classification: 'Baseline failures prove these defects predate global expansion. Current outcomes separately determine fix status.', sourceFiles, rows };
  writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n'); return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = process.argv[2] ?? 'artifacts/instrument-completion-20261202/global-baseline-probes';
  const report = await probeGlobalBaseline(output); console.log(JSON.stringify(report.rows));
}
