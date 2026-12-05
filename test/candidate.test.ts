import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument } from '../src/core/types.js';
import { bondModule } from '../src/instruments/bond.js';
import { createCandidate } from '../src/research/candidates/bond.js';
import { createCandidate as createCandidateV2 } from '../src/research/candidates/bond-v2.js';

function bond(overrides: Partial<Instrument> = {}): Instrument {
  return { id: 'B', name: 'fixed rate', assetClass: 'bond', currency: 'USD',
    issueDate: '2016-02-29', maturityDate: '2032-02-29', couponFrequency: 2,
    couponRate: '0.06', dayCount: '30/360', ...overrides };
}

test('coupon reset, maturity, US 30/360, clean price and default face', () => {
  const module = createCandidate(), instrument = bond();
  module.validate(instrument);
  assert.equal(module.accruedInterest(instrument, '1', '2023-11-30'), '1.5');
  for (const date of ['2016-02-28', '2016-02-29', '2023-02-28', '2024-02-29', '2024-08-31', '2032-02-29', '2032-03-01']) {
    assert.equal(module.accruedInterest(instrument, '25', date), '0');
  }
  assert.equal(module.tradePrincipal(instrument, '12.5', '98.75'), '1234.375');
  assert.equal(module.marketValue(instrument, '12.5', '98.75', '2023-11-30'), '1234.375');
  assert.throws(() => module.accruedInterest(instrument, '1', '2023-02-29'), /Invalid date/);
});

test('same instrument ID and in-place changes reuse only applicable calendar terms', () => {
  const instrument = bond(), module = createCandidate();
  const quantities = ['0.000000000000000001', '81.2760187', '500.125'];
  const check = () => {
    for (const date of ['2024-07-12', '2024-02-29', '2024-03-01', '2024-02-28']) {
      for (const quantity of quantities) assert.equal(module.accruedInterest(instrument, quantity, date), bondModule.accruedInterest(instrument, quantity, date));
    }
  };
  check();
  Object.assign(instrument, { couponRate: '0.247512313781', faceValue: '37.65007', dayCount: 'ACT/365' });
  check();
  Object.assign(instrument, { couponFrequency: 4, issueDate: '2014-03-15', maturityDate: '2034-03-15' });
  check();
});

test('eviction and date-order changes preserve exact reference accrual', () => {
  const module = createCandidate(), instruments: Instrument[] = [];
  for (let i = 0; i < 263; i++) {
    const suffix = `${String(i % 12 + 1).padStart(2, '0')}-${String(Math.floor(i / 12) + 1).padStart(2, '0')}`;
    instruments.push(bond({ issueDate: `2019-${suffix}`, maturityDate: `2028-${suffix}`, dayCount: i % 2 ? '30/360' : 'ACT/365' }));
  }
  for (const instrument of [...instruments, ...instruments.slice(0, 8)]) {
    const quantity = '2.000000000000000001', date = '2024-02-28';
    assert.equal(module.accruedInterest(instrument, quantity, date), bondModule.accruedInterest(instrument, quantity, date));
  }
});


test('active bond candidates multiply integer day counts before division and reject invalid out-of-term quantities', () => {
  const instrument = bond({issueDate: '2024-01-01', maturityDate: '2026-01-01', faceValue: '100', couponRate: '1', dayCount: 'ACT/365'});
  // 3.65 units × 100 face × 1 annual rate × 1 day / 365 = exactly 1.
  for (const create of [createCandidate, createCandidateV2]) {
    const module = create(); module.validate(instrument);
    for (let repeat = 0; repeat < 2; repeat++) assert.equal(module.accruedInterest(instrument, '3.65', '2025-01-02'), '1');
    for (const date of ['2023-12-31', '2026-01-01']) {
      assert.equal(module.accruedInterest(instrument, '0', date), '0');
      for (const quantity of ['-1', '1e2', '0.0000000000000000001']) assert.throws(() => module.accruedInterest(instrument, quantity, date));
    }
    assert.throws(() => module.marketValue(instrument, '1', '100', '2025-02-30'), /Invalid date/);
  }
});
