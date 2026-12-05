import test from 'node:test';
import assert from 'node:assert/strict';
import { EventStore } from '../src/api/store.js';

// These were independently reproduced against the immutable pre-expansion
// baseline. They are preexisting durable-index defects, not new FX behavior.
for (const field of ['instrumentId', 'eventId', 'portfolioId', 'policyPortfolioId'] as const) {
  test('ill-formed UTF-16 ' + field + ' cannot commit or corrupt the audit index', () => {
    const store = new EventStore(':memory:');
    try {
      const instrument = { id: 'E', name: 'E', assetClass: 'equity' as const, currency: 'USD' as const };
      if (field === 'policyPortfolioId') store.appendInstruments([instrument]);
      const before = store.verifyIntegrity();
      const bad = 'bad-' + String.fromCharCode(0xd800);
      const cash = { id: 'valid', portfolioId: 'P', type: 'DEPOSIT' as const, amount: '1', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z' };
      assert.throws(() => {
        if (field === 'instrumentId') store.appendInstruments([instrument, { ...instrument, id: bad }]);
        else if (field === 'policyPortfolioId') store.appendBookPolicies([
          { portfolioId: 'valid', instrumentId: 'E', method: 'POOLED_AVERAGE' },
          { portfolioId: bad, instrumentId: 'E', method: 'POOLED_AVERAGE' },
        ]);
        else store.appendEvents([cash, { ...cash, id: field === 'eventId' ? bad : 'bad-portfolio', portfolioId: field === 'portfolioId' ? bad : 'P' }]);
      }, /UTF|unicode|well.formed/i);
      assert.deepEqual(store.verifyIntegrity(), before);
      assert.equal(store.events().length, 0);
      assert.equal(store.bookPolicies().length, 0);
      assert.equal(store.instruments().length, field === 'policyPortfolioId' ? 1 : 0);
    } finally { store.close(); }
  });
}

test('valid astral Unicode and NUL indexed strings retain their exact source identity', () => {
  const store = new EventStore(':memory:');
  try {
    const instrumentId = 'share-😀\0tail', portfolioId = 'book-𐐀\0tail', eventId = 'deposit-💶\0tail';
    const instrument = { id: instrumentId, name: 'Unicode control', assetClass: 'equity' as const, currency: 'USD' as const };
    const event = { id: eventId, portfolioId, type: 'DEPOSIT' as const, amount: '1', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T12:00:00Z' };
    store.appendInstruments([instrument]);
    store.appendBookPolicies([{ portfolioId, instrumentId, method: 'POOLED_AVERAGE' }]);
    store.appendEvents([event]);
    assert.deepEqual(store.instruments(), [instrument]);
    assert.deepEqual(store.events(), [event]);
    assert.deepEqual(store.bookPolicies(), [{ portfolioId, instrumentId, method: 'POOLED_AVERAGE' }]);
    assert.equal(store.verifyIntegrity().entries, 3);
  } finally { store.close(); }
});
