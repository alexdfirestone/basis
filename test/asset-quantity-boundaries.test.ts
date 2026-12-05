import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, AssetClass, DisposalMethod, Instrument } from '../src/core/types.js';
import { accountingReport } from '../src/reports/reports.js';
import { openTaxLotReport } from '../src/reports/tax-lots.js';

const SCALE = 1_000_000_000_000_000_000n;
// Independent fixed-point arithmetic: never use the accounting Decimal for the oracle.
function units(value: string): bigint {
  const negative = value.startsWith('-'), text = negative ? value.slice(1) : value;
  const [integer, fraction = ''] = text.split('.');
  assert.ok(fraction.length <= 18, `Non-ledger precision: ${value}`);
  return (BigInt(integer) * SCALE + BigInt(fraction.padEnd(18, '0'))) * (negative ? -1n : 1n);
}
function instrument(assetClass: AssetClass): Instrument {
  return { id: 'A', name: 'Boundary fixture', assetClass, currency: 'USD', ...(assetClass === 'bond' ? {
    faceValue: '100', couponRate: '0', couponFrequency: 2,
    issueDate: '2020-01-01', maturityDate: '2030-01-01', dayCount: 'ACT/365' as const,
  } : {}) };
}
function trade(id: string, type: 'BUY' | 'SELL', quantity: string, extra: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, type, portfolioId: 'P', instrumentId: 'A', quantity, price: '0',
    effectiveDate: '2025-01-02', settlementDate: '2025-01-03', recordedAt: '2025-01-02T00:00:00Z', ...extra };
}
function exactBook(engine: AccountingEngine) {
  for (const state of engine.states.values()) {
    for (const position of state.positions.values()) {
      assert.equal(position.lots.reduce((sum, lot) => sum + units(lot.quantity), 0n), units(position.quantity));
    }
    const balances = new Map<string, bigint>();
    for (const row of state.journals) balances.set(row.eventId, (balances.get(row.eventId) ?? 0n) + units(row.debit) - units(row.credit));
    for (const value of balances.values()) assert.equal(value, 0n, 'Journal does not conserve exact 18-decimal units');
  }
}

for (const assetClass of ['equity', 'bond'] as const) {
  test(`${assetClass} quantity boundary: aggregate overflow is atomic and does not reserve its event ID`, () => {
    const engine = new AccountingEngine([instrument(assetClass)]);
    engine.apply(trade('first', 'BUY', '500000000000000000000000000000'));
    const before = structuredClone(engine.states);
    assert.throws(() => engine.apply(trade('overflow', 'BUY', '500000000000000000000000000000')), /quantity exceeds supported range/);
    assert.deepEqual(engine.states, before);
    engine.apply(trade('overflow', 'BUY', '400000000000000000000000000000'));
    assert.equal(engine.states.get('P')!.positions.get('A')!.quantity, '900000000000000000000000000000');
    assert.equal(accountingReport(engine.states.values(), engine.instruments, engine.modules, { A: '0' }, '2025-01-02')[0].nav, '0');
    exactBook(engine);
  });

  test(`${assetClass} quantity boundary: microscopic quantities survive large positions under all lot policies`, () => {
    const methods = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as const;
    for (const method of methods) {
      const engine = new AccountingEngine([instrument(assetClass)], method === 'POOLED_AVERAGE'
        ? { pooledAverageCostBooks: { P: ['A'] } }
        : { defaultDisposalMethod: method as DisposalMethod });
      engine.apply(trade('large', 'BUY', '100000000000000000000000000000', { price: '1' }));
      engine.apply(trade('micro', 'BUY', '0.000000000000000001', { price: '1' }));
      assert.equal(units(engine.states.get('P')!.positions.get('A')!.quantity), 10n ** 47n + 1n);
      engine.apply(trade('partial', 'SELL', '0.000000000000000001', { price: '1', ...(method === 'SPECIFIC'
        ? { lotSelections: [{ lotId: 'large', quantity: '0.000000000000000001' }] } : {}) }));
      assert.equal(units(engine.states.get('P')!.positions.get('A')!.quantity), 10n ** 47n);
      exactBook(engine);
      const lots = openTaxLotReport(engine.states.values(), engine.instruments, engine.modules, { A: '1' }, '2025-01-02');
      assert.equal(lots.reduce((sum, lot) => sum + units(lot.remainingQuantity), 0n), 10n ** 47n);
      assert.equal(lots.reduce((sum, lot) => sum + units(lot.remainingCleanCostBasis), 0n), 10n ** 47n);
      const position = engine.states.get('P')!.positions.get('A')!;
      const selections = position.lots.filter(lot => units(lot.quantity) > 0n).map(lot => ({ lotId: lot.id, quantity: lot.quantity }));
      engine.apply(trade('close', 'SELL', position.quantity, { price: '1', ...(method === 'SPECIFIC' ? { lotSelections: selections } : {}) }));
      exactBook(engine);
      assert.equal(position.quantity, '0');
      assert.equal(engine.states.get('P')!.disposals!.reduce((sum, row) => sum + units(row.quantity), 0n), 10n ** 47n + 1n);
      assert.equal(engine.states.get('P')!.realizedPnl, '0');
    }
  });

  test(`${assetClass} quantity boundary: an extra microscopic specific selection is rejected`, () => {
    const engine = new AccountingEngine([instrument(assetClass)]);
    engine.apply(trade('large', 'BUY', '100000000000000000000000000000'));
    engine.apply(trade('micro', 'BUY', '0.000000000000000001'));
    const before = structuredClone(engine.states);
    const sale = trade('sale', 'SELL', '100000000000000000000000000000', { disposalMethod: 'SPECIFIC', lotSelections: [
      { lotId: 'large', quantity: '100000000000000000000000000000' }, { lotId: 'micro', quantity: '0.000000000000000001' },
    ] });
    assert.throws(() => engine.apply(sale), /Selected lot quantities must equal sale quantity/);
    assert.deepEqual(engine.states, before);
    engine.apply({ ...sale, lotSelections: [sale.lotSelections![0]] });
    assert.equal(engine.states.get('P')!.positions.get('A')!.quantity, '0.000000000000000001');
    exactBook(engine);
  });

  test(`${assetClass} invoice boundary: multiply before rounding once to 18 decimals`, () => {
    const engine = new AccountingEngine([instrument(assetClass)]);
    const quantity = '1000001.500000000000000001', price = '0.999999999999999999';
    // Exact product is 1000001.499999999998999999499999999999999999.
    const expected = '1000001.499999999998999999';
    engine.apply(trade('invoice', 'BUY', quantity, { price }));
    assert.equal(engine.states.get('P')!.payable, expected);
    assert.equal(engine.states.get('P')!.positions.get('A')!.lots[0].cost, expected);
    engine.apply(trade('close', 'SELL', quantity, { price }));
    assert.equal(engine.states.get('P')!.receivable, expected);
    assert.equal(engine.states.get('P')!.realizedPnl, '0');
    exactBook(engine);
  });

  test(`${assetClass} invoice boundary: oversized principal plus small fee rejects before publication`, () => {
    const engine = new AccountingEngine([instrument(assetClass)]);
    const event = trade('oversized', 'BUY', '100000000000000000000000000000', { price: '100000000000000000000000000000', fee: '1' });
    assert.throws(() => engine.apply(event), /Out of range journal posting/);
    assert.equal(engine.states.size, 0);
    engine.apply({ ...event, price: '0' });
    assert.equal(engine.states.get('P')!.payable, '1');
    assert.equal(engine.states.get('P')!.fees, '1');
    exactBook(engine);
  });
}

test('ledger boundary: accumulated balances reject overflow and preserve microscopic cash units', () => {
  const engine = new AccountingEngine([]);
  const deposit = (id: string, amount: string): AccountingEvent => ({ id, amount, type: 'DEPOSIT', portfolioId: 'P', effectiveDate: '2025-01-02', recordedAt: '2025-01-02T00:00:00Z' });
  engine.apply(deposit('first', '100000000000000000000000000000'));
  engine.apply(deposit('micro', '0.000000000000000001'));
  assert.equal(units(engine.states.get('P')!.cash), 10n ** 47n + 1n);
  const before = structuredClone(engine.states);
  assert.throws(() => engine.apply(deposit('overflow', '900000000000000000000000000000')), /Out of range cash/);
  assert.deepEqual(engine.states, before);
  engine.apply(deposit('overflow', '1'));
  assert.equal(units(engine.states.get('P')!.cash), 10n ** 47n + SCALE + 1n);
  exactBook(engine);
});

test('pooled ledger boundary: rebased lot and aggregate basis overflow reject atomically', () => {
  for (const quantity of ['1', '100']) {
    const engine = new AccountingEngine([instrument('equity')], { pooledAverageCostBooks: { P: ['A'] } });
    engine.replay([
      { id: 'fund', type: 'DEPOSIT', portfolioId: 'P', amount: '900000000000000000000000000000', effectiveDate: '2025-01-01', recordedAt: '2025-01-01T00:00:00Z' },
      trade('first', 'BUY', '100', { price: '9000000000000000000000000000' }),
      { id: 'settle', type: 'SETTLE', portfolioId: 'P', tradeId: 'first', effectiveDate: '2025-01-03', recordedAt: '2025-01-03T00:00:00Z' },
      { id: 'income', type: 'DIVIDEND', portfolioId: 'P', instrumentId: 'A', amount: '900000000000000000000000000000', effectiveDate: '2025-01-04', recordedAt: '2025-01-04T00:00:00Z' },
    ]);
    const before = structuredClone(engine.states);
    const second = trade('second', 'BUY', quantity, { price: quantity === '1' ? '900000000000000000000000000000' : '9000000000000000000000000000',
      effectiveDate: '2025-01-05', settlementDate: '2025-01-06', recordedAt: '2025-01-05T00:00:00Z' });
    assert.throws(() => engine.apply(second), quantity === '1' ? /Out of range pooled lot cost/ : /Out of range pooled cost basis/);
    assert.deepEqual(engine.states, before);
    engine.apply({ ...second, price: '0' });
    exactBook(engine);
    const position = engine.states.get('P')!.positions.get('A')!;
    assert.equal(position.lots.reduce((sum, lot) => sum + units(lot.cost), 0n), 9n * 10n ** 47n);
    // The corrected book remains disposable; the failed rebase left no latent poison.
    engine.apply(trade('close', 'SELL', position.quantity, { effectiveDate: '2025-01-05', settlementDate: '2025-01-06', recordedAt: '2025-01-05T00:00:00Z' }));
    assert.equal(position.quantity, '0'); exactBook(engine);
  }
});
