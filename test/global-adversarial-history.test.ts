import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AccountingEvent } from '../src/core/types.js';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';

const e = (id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent>): AccountingEvent =>
  ({ id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields });

test('foreign external flow uses dated FX, old knowledge and cache invalidation through SQLite restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'global-history-')), path = join(directory, 'history.sqlite');
  let store = new EventStore(path);
  try {
    store.appendInstruments([{ id: 'E', currency: 'EUR', name: 'Euro share', assetClass: 'equity' }]);
    const service = new AccountingService(store);
    const funding = e('later-capital', 'DEPOSIT', '2025-01-07', { currency: 'EUR', amount: '100', fxRate: '1.5' });
    service.appendEvents([
      e('capital', 'DEPOSIT', '2025-01-02', { currency: 'EUR', amount: '1000', fxRate: '1' }),
      e('buy', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '10', price: '10', fxRate: '1', settlementDate: '2025-01-06' }),
      e('settle', 'SETTLE', '2025-01-06', { tradeId: 'buy', fxRate: '1' }), funding,
    ]);
    const input = { flowTiming: 'end-of-day' as const, portfolioIds: ['P'], checkpoints: [
      { date: '2025-01-06', prices: { E: '10', 'FX:EUR': '1' } },
      { date: '2025-01-07', prices: { E: '10', 'FX:EUR': '1.2' } },
    ] };
    const check = (s: AccountingService, knownAt: string | undefined, capital: string, flow: string, twr: string) => {
      const result = JSON.parse(s.ledgerHistoryJson({ ...input, knownAt }));
      assert.equal(result.snapshots[0].nav, '1000');
      assert.equal(result.snapshots[1].nav, '1320');
      assert.equal(result.snapshots[1].contributedCapital, capital);
      assert.equal(result.periods[0].externalFlowAtEnd, flow);
      assert.equal(result.timeWeightedReturn, twr);
      return result;
    };
    check(service, undefined, '1150', '150', '0.17');
    service.appendEvents([{ ...funding, id: 'later-capital-revised', supersedes: 'later-capital', fxRate: '1.6', recordedAt: '2025-01-10T12:00:00Z' }]);
    check(service, undefined, '1160', '160', '0.16');
    check(service, '2025-01-09T12:00:00Z', '1150', '150', '0.17');
    input.checkpoints[1].prices['FX:EUR'] = '1.25';
    const changed = JSON.parse(service.ledgerHistoryJson({ ...input, knownAt: '2025-01-09T12:00:00Z' }));
    assert.equal(changed.snapshots[1].nav, '1375');
    assert.equal(changed.timeWeightedReturn, '0.225');
    input.checkpoints[1].prices['FX:EUR'] = '1.2';
    const integrity = store.verifyIntegrity(); store.close(); store = new EventStore(path);
    assert.deepEqual(store.verifyIntegrity(), integrity);
    const reopened = new AccountingService(store);
    check(reopened, undefined, '1160', '160', '0.16');
    check(reopened, '2025-01-09T12:00:00Z', '1150', '150', '0.17');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
