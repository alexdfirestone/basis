import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import { D } from '../src/core/money.js';
import type { Instrument, InstrumentModule, PortfolioState, Position } from '../src/core/types.js';
import { bondModule } from '../src/instruments/bond.js';
import { equityModule } from '../src/instruments/equity.js';
import { openTaxLotReport } from '../src/reports/tax-lots.js';

const Wide = Decimal.clone({ precision: D.precision + 64, rounding: Decimal.ROUND_HALF_EVEN });
const date = '2024-02-21';
function position(id: string, quantities: string[], costs: string[] = []): Position {
  const lots = quantities.map((quantity, i) => ({ id: String(i), acquiredDate: '2024-02-01', quantity, cost: costs[i] ?? '1.001' }));
  return { instrumentId: id, lots, quantity: quantities.reduce((a, b) => a.add(b), new Wide(0)).toFixed(), realizedPnl: '0', income: '0' };
}
function state(portfolioId: string, ...positions: Position[]): PortfolioState {
  return { portfolioId, cash: '0', payable: '0', receivable: '0', contributedCapital: '0', fees: '0', income: '0', realizedPnl: '0',
    positions: new Map(positions.map(p => [p.instrumentId, p])), journals: [], pendingTrades: new Map() };
}
const equity: Instrument = { id: 'E', assetClass: 'equity', currency: 'USD', name: 'Equity' };
const bond: Instrument = { id: 'A', assetClass: 'bond', currency: 'USD', name: 'Bond', faceValue: '100',
  issueDate: '2024-01-01', maturityDate: '2032-01-01', couponFrequency: 2, couponRate: '0.07', dayCount: 'ACT/365' };

test('repeated lot sizes across positions and different bond terms retain each own market, accrual and residual', () => {
  const a = { ...bond }, b = { ...bond, id: 'B', couponRate: '0.06', faceValue: '250', dayCount: '30/360' as const };
  const instruments = new Map([['A', a], ['B', b]]), modules = new Map([['bond', bondModule]]);
  const states = [state('One', position('A', ['3.75','7','3.75','8','2.5']), position('B', ['2.5','3.75','7','3.75','8'])),
    state('Two', position('B', ['7','8','3.75','2.5','3.75']), position('A', ['3.75','7','3.75','1','14']))];
  const prices = { A: '99.75', B: '102.125' };
  for (let run = 0; run < 2; run++) {
    const rows = openTaxLotReport(states, instruments, modules, prices, date);
    for (const s of states) for (const p of s.positions.values()) {
      const i = instruments.get(p.instrumentId)!, selected = rows.filter(r => r.portfolioId === s.portfolioId && r.instrumentId === p.instrumentId);
      const market = new Wide(bondModule.marketValue(i, p.quantity, prices[i.id as keyof typeof prices], date));
      const totalAccrued = new Wide(bondModule.accruedInterest(i, p.quantity, date));
      let marketSum = new Wide(0), interestSum = new Wide(0);
      for (let index = 0; index < p.lots.length; index++) {
        const lot = p.lots[index], last = index + 1 === p.lots.length;
        const clean = last ? market.sub(marketSum) : market.mul(lot.quantity).div(p.quantity).toDP(18, Decimal.ROUND_DOWN);
        const interest = last ? totalAccrued.sub(interestSum) : new Wide(bondModule.accruedInterest(i, lot.quantity, date)).toDP(18, Decimal.ROUND_DOWN);
        assert.deepEqual([selected[index].cleanMarketValue, selected[index].accruedMarketValue, selected[index].dirtyMarketValue],
          [clean.toFixed(), interest.toFixed(), clean.add(interest).toFixed()]);
        marketSum = marketSum.add(clean);
        interestSum = interestSum.add(interest);
      }
    }
    a.couponRate = '0.00375';
    prices.B = '103.50';
  }
});
test('custom coupon modules see nonadjacent equal quantities in their original order', () => {
  const observed: string[] = [];
  const mod: InstrumentModule = { ...bondModule, accruedInterest(_i, q) { observed.push(q); return q; } };
  openTaxLotReport([state('P', position('A', ['3','7','3','3','8','1']))], new Map([['A',bond]]), new Map([['bond',mod]]), { A: '100' }, date);
  assert.deepEqual(observed, ['25','3','7','3','8']);
});
test('unit cost equals full accounting division for short, fractional and extreme inputs', () => {
  const costs = ['-0','0.000000000000000001','9.999999999999999999','-1000009.00999999999',
    '0000000000001.000','1' + '0'.repeat(62), '9'.repeat(63), '9'.repeat(170), '2e-200'];
  const quantities = ['1','2','3','7','11','19','999983','999999999','1000000000','0.00125','1.000'];
  const positions = costs.map((cost, i) => state(String(i), position('E', quantities, quantities.map(() => cost))));
  const rows = openTaxLotReport(positions, new Map([['E', equity]]), new Map([['equity', equityModule]]), { E: '3.25' }, date);
  for (const row of rows) assert.equal(row.unitCleanCostBasis, new D(row.remainingCleanCostBasis).div(row.remainingQuantity).toFixed());
});

test('direct bond lot flooring agrees with the full accounting quotient at exact and neighboring 18-place boundaries', async () => {
  const {prepareLotAccrual} = await import('../src/reports/bond-lot-accrual.js');
  const maximum = '9'.repeat(30) + '.' + '9'.repeat(18);
  const minimum = '0.000000000000000001';
  for (const convention of ['ACT/365','30/360'] as const) {
    const denominator = convention === 'ACT/365' ? 365 : 360;
    const faces = [minimum, maximum, String(denominator - 1) + '.' + '9'.repeat(18),
      String(denominator), String(denominator) + '.000000000000000001','100'];
    for (const face of faces) for (const rate of [minimum,'0.06','1',maximum]) {
      const instrument = {...bond, faceValue:face, couponRate:rate, dayCount:convention,
        issueDate:'2024-01-01', maturityDate:'2030-01-01'};
      const floor = prepareLotAccrual(instrument,bondModule,'2024-01-02')!;
      for (const quantity of [minimum,'1','2.500','0003.750',maximum]) {
        const expected = new D(quantity).mul(face).mul(rate).div(denominator).toDecimalPlaces(18, Decimal.ROUND_DOWN);
        assert.equal(floor(quantity)?.toFixed(),expected.toFixed());
      }
      assert.equal(floor('1e0'),undefined);
      assert.equal(floor('0'.repeat(50)+'1'),undefined);
    }
  }
});

test('lot reports preserve module validation and fallback for a nonstandard bond quantity', () => {
  const report = () => openTaxLotReport([state('P',position('A',['1e0','1']))],new Map([['A',bond]]),
    new Map([['bond',bondModule]]),{A:'100'},date);
  assert.throws(report, {message:'Invalid quantity'});
});

test('preparing a bond coupon preserves single-lot and date gate behavior after a callback invalidates later terms', () => {
  const run = (quantities: string[], future: boolean) => {
    const instrument = {...bond};
    const custom: InstrumentModule = {...equityModule, accruedInterest(_i, q) {
      if (q === '1') instrument.couponFrequency = 3;
      return q;
    }};
    const later = position('A',quantities);
    if (future) later.lots[0].acquiredDate = '2026-01-01';
    const rows = openTaxLotReport([state('First',position('E',['1','7'])),state('Second',later)],
      new Map([['A',instrument],['E',equity]]),new Map([['bond',bondModule],['equity',custom]]),{A:'100',E:'25'},date);
    return rows.filter(r=>r.portfolioId==='Second');
  };
  assert.equal(run(['4'],false).length,1);
  assert.throws(()=>run(['1','3'],true), /Invalid open lot/);
  assert.throws(()=>run(['1','3'],false), /Unsupported coupon frequency/);
});
