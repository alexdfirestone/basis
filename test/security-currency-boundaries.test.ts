import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import { couponClaimValuation, invoice, markRate, pendingCurrencyValuation } from '../src/core/security-currency.js';
import type { CouponClaim, PortfolioState } from '../src/core/types.js';

function cashState(): PortfolioState {
  const engine = new AccountingEngine([]);
  engine.apply({ id: 'fund', type: 'DEPOSIT', portfolioId: 'P', effectiveDate: '2027-01-01', recordedAt: '2027-01-01T12:00:00Z', amount: '100' });
  return engine.states.get('P')!;
}

test('currency helpers reject unsupported denominations and absent or inherited FX quotes', () => {
  assert.throws(() => invoice(new D('1'), 'ZZZ'), /Unsupported security currency/);
  assert.throws(() => markRate('GBP', {}), /FX:GBP/);
  assert.throws(() => markRate('GBP', Object.create({ 'FX:GBP': '1.25' })), /FX:GBP/);
  assert.equal(markRate('GBP', { 'FX:GBP': '1.25' }).toFixed(), '1.25');
});

test('a zero foreign trade obligation does not invent an FX requirement or gain', () => {
  const engine = new AccountingEngine([{ id: 'G', assetClass: 'equity', name: 'Free shares', currency: 'GBP' }]);
  engine.apply({ id: 'free', type: 'BUY', portfolioId: 'P', instrumentId: 'G', quantity: '1', price: '0',
    fxRate: '1.25', effectiveDate: '2027-01-01', settlementDate: '2027-01-02', recordedAt: '2027-01-01T12:00:00Z' });
  assert.deepEqual(pendingCurrencyValuation(engine.states.get('P')!, {}), {
    receivable: '0', payable: '0', unrealized: '0', rows: [{ tradeId: 'free', currency: 'GBP', side: 'BUY',
      localAmount: '0', bookAmount: '0', marketAmount: '0', unrealizedPnl: '0' }],
  });
});

test('legacy state without coupon records values no invented claim', () => {
  const state = cashState();
  delete state.couponClaims;
  assert.deepEqual(couponClaimValuation(state, {}), { rows: [], market: '0', cost: '0', gain: '0' });
});

test('raw valuation guards handle zero outstanding claim amounts without a missing FX lookup', () => {
  // Defensive report-input coverage, not an admitted event-book scenario:
  // valid new zero-cash entitlements use NO_CASH_DUE, never OPEN.
  const claim: CouponClaim = {
    claimId: 'zero', portfolioId: 'P', instrumentId: 'G', sourceLotId: 'lot', acquisitionId: 'buy',
    acquiredDate: '2027-01-15', registerEventId: 'register', detachEventId: 'detach',
    periodEnd: '2027-07-15', paymentDate: '2027-07-15', quantity: '1', currency: 'GBP', baseCurrency: 'USD',
    localFace: '0', originalBaseCarrying: '0', remainingLocalCarrying: '0', remainingBaseCarrying: '0',
    detachFxRate: '1.25', acquisitionFxRate: '1.25', status: 'OPEN', contractualCoupon: '0',
    baseContractualCoupon: '0', localRoundingIncome: '0', baseRoundingIncome: '0',
  };
  const state = cashState(); state.couponClaims = new Map([[claim.claimId, claim]]);
  const result = couponClaimValuation(state, {});
  assert.equal(result.market, '0'); assert.equal(result.cost, '0'); assert.equal(result.gain, '0');
  assert.equal(result.rows.length, 1); assert.equal(result.rows[0].marketValue, '0');
  assert.equal(result.rows[0].unrealizedFx, '0'); assert.equal(result.rows[0].status, 'OPEN');
  assert.deepEqual(state.couponClaims.get('zero'), claim);
});
