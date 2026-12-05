import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument, PortfolioState } from '../src/core/types.js';
import { D } from '../src/core/money.js';
import { bondModule, couponDates, couponSchedule } from '../src/instruments/bond.js';
import { openTaxLotReport } from '../src/reports/tax-lots.js';

const terms = (): Instrument => ({ id: 'B', name: 'Bond', assetClass: 'bond', currency: 'USD', issueDate: '2020-02-29', maturityDate: '2032-02-29', couponFrequency: 2, couponRate: '0.06', dayCount: '30/360' });

test('public coupon date copies can be edited independently of shared calendars', () => {
  const instrument = terms(), borrowed = couponDates(instrument);
  const expected = [...borrowed];
  borrowed.splice(0, borrowed.length, '1900-01-01');
  assert.deepEqual(couponDates(instrument), expected);
  assert.ok(Object.isFrozen(couponSchedule(instrument)));
  instrument.couponFrequency = 4;
  assert.ok(couponDates(instrument).includes('2024-05-31'));
});

test('each open-lot report values positions once and reflects edits to quotes, terms and open lots', () => {
  const instrument = terms();
  const position = { instrumentId: 'B', quantity: '3', realizedPnl: '0', income: '0', lots: [
    { id: 'a', quantity: '1', cost: '99', acquiredDate: '2024-09-01' },
    { id: 'b', quantity: '2', cost: '199', acquiredDate: '2024-09-02' },
  ] };
  const state: PortfolioState = { portfolioId: 'P', cash:'500', payable:'0', receivable:'0', fees:'0', income:'0', realizedPnl:'0', contributedCapital:'500', positions:new Map([['B',position]]), journals:[], pendingTrades:new Map() };
  let calls = 0;
  const module = { ...bondModule, marketValue(...args: Parameters<typeof bondModule.marketValue>) { calls++; return bondModule.marketValue(...args); } };
  const prices = { B: '100' }, instruments = new Map([['B', instrument]]), modules = new Map([['bond', module]]);
  const report = () => openTaxLotReport([state], instruments, modules, prices, '2024-11-30');
  assert.deepEqual(report().map(x => [x.cleanMarketValue, x.accruedMarketValue]), [['100','1.5'],['200','3']]);
  assert.equal(calls, 1);
  prices.B = '98'; instrument.couponRate = '0.04'; position.lots[0].cost = '95';
  assert.deepEqual(report().map(x => [x.cleanMarketValue, x.accruedMarketValue,x.unrealizedCleanPnl]), [['98','1','3'],['196','2','-3']]);
  position.lots[0].acquiredDate = '2024-01-01';
  assert.throws(report, /Missing coupon B on 2024-02-29/);
});


test('par pricing preserves the intermediate precision boundary on large fractional quantities', () => {
  for (const quantity of ['27.125', '123456789012345678901.123456789012345678', '12345678901234567890123456789.123456789012345678']) {
    for (const price of ['0', '98.75', '29765643210.123456789012345678']) {
      const expected = new D(quantity).mul(100).mul(price).div(100).toFixed();
      assert.equal(bondModule.tradePrincipal(terms(), quantity, price), expected);
    }
  }
});

test('cost aggregation preserves ordered Decimal rounding when input precision or subtotal leaves the fixed-point range', async () => {
  const { accountingReport } = await import('../src/reports/reports.js');
  const { equityModule } = await import('../src/instruments/equity.js');
  const instrument: Instrument = {id:'E', name:'Equity', currency:'USD', assetClass:'equity'};
  const boundaries = ['0.000000000000000001', '9999999999999999999999.999999999999999999',
    '0.000000000000000001', '-9999999999999999999999.999999999999999999',
    '0.000000000000000000013', '9e45', '-9e45', '-0.003125', '0.5000'];
  for (let start=0; start<boundaries.length; start++) {
    const costs = boundaries.slice(start).concat(boundaries.slice(0,start));
    const lots = costs.map((cost,i)=>({id:String(i),acquiredDate:'2024-01-02',quantity:'1',cost}));
    const position = {instrumentId:'E',quantity:String(lots.length),lots,realizedPnl:'0',income:'0'};
    const state: PortfolioState = {portfolioId:'P',cash:'0',payable:'0',receivable:'0',contributedCapital:'0',fees:'0',realizedPnl:'0',income:'0',positions:new Map([['E',position]]),journals:[],pendingTrades:new Map()};
    const [actual] = accountingReport([state],new Map([['E',instrument]]),new Map([['equity',equityModule]]),{E:'1'},'2024-07-08');
    const expected = costs.reduce((sum,cost)=>sum.plus(new D(cost)),new D(0));
    assert.equal(actual.costBasis,expected.toFixed());
  }
});

test('XIRR preserves small same-day residuals and roots across a 600-order cash-flow range', async () => {
  const {moneyWeightedReturn} = await import('../src/reports/reports.js');
  const duplicate = [1e300, -23, -1e300].map(amount => ({date:'2025-01-01',amount}));
  duplicate.push({date:'2026-01-01',amount:25.3});
  assert.ok(Math.abs(moneyWeightedReturn(duplicate) - .1) < 1e-12);
  const years = (Date.parse('2100-01-01') - Date.parse('2000-01-01')) / 86400000 / 365;
  const expected = Math.expm1(600 * Math.LN10 / years);
  const actual = moneyWeightedReturn([{date:'2000-01-01',amount:-1e-300}, {date:'2100-01-01',amount:1e300}],0,2e6);
  assert.ok(Math.abs(actual / expected - 1) < 1e-11);
});

test('bond integer day-count division matches the full rounded Decimal quotient for normal and boundary terms', async () => {
  const { dayCountParts } = await import('../src/instruments/bond.js');
  const instrument = terms();
  const operands = [
    '0', '1', '0002.400', '0.000000000000000001', '90', '365', '0.000000000000000073',
    '999999999999999999999999999999.999999999999999999',
  ];
  for (const convention of ['ACT/365', '30/360'] as const) for (const date of ['2024-02-29','2024-03-01','2024-08-30']) {
    instrument.dayCount = convention;
    const {numerator,denominator} = dayCountParts('2024-02-29',date,convention);
    for (const quantity of operands) for (const face of operands) for (const rate of operands) {
      instrument.faceValue = face;
      instrument.couponRate = rate;
      const expected = new D(quantity).mul(face).mul(rate).mul(numerator).div(denominator).toFixed();
      assert.equal(bondModule.accruedInterest(instrument, quantity, date), expected);
    }
  }
  instrument.faceValue = '1.25e4';
  instrument.couponRate = '0.035';
  assert.equal(bondModule.accruedInterest(instrument, '2', '2024-03-01'), new D('2').mul('1.25e4').mul('0.035').div(360).toFixed());
});

test('bond accrual rejects all trailing ECMAScript line terminators in quantity, face and rate', () => {
  for (const suffix of ['\n','\r','\u2028','\u2029']) {
    const date = '2024-03-15';
    assert.throws(()=>bondModule.accruedInterest(terms(),'1' + suffix,date), { message: 'Invalid quantity' });
    for (const field of ['faceValue', 'couponRate'] as const) {
      const text = '1' + suffix, instrument = {...terms(), [field]: text};
      assert.throws(()=>bondModule.accruedInterest(instrument,'1',date), { message: '[DecimalError] Invalid argument: ' + text });
    }
  }
});

test('basis buckets preserve every decimal scale and resume ordered arithmetic for wide terms', async () => {
  const {accountingReport} = await import('../src/reports/reports.js');
  const {equityModule} = await import('../src/instruments/equity.js');
  const instrument: Instrument = {id:'E',name:'Equity',assetClass:'equity',currency:'USD'};
  const scales = ['1', ...Array.from({length:18}, (_, i) => '-000.' + '0'.repeat(i) + '7')];
  const mixed = ['9999999999999999999999.999999999999999999','9999999999999999999999.999999999999999999', ...scales,
    '1e200', '0.000000000000000001', '-1e200', ...scales, '0x10', '1.2345678901234567890123456789'];
  for (const costs of [scales, mixed, [...mixed].reverse()]) {
    const lots = costs.map((cost,i)=>({id:String(i),acquiredDate:'2024-01-02',quantity:'1',cost}));
    const position = {instrumentId:'E',quantity:String(lots.length),lots,realizedPnl:'0',income:'0'};
    const state: PortfolioState = {portfolioId:'P',cash:'0',payable:'0',receivable:'0',contributedCapital:'0',fees:'0',realizedPnl:'0',income:'0',positions:new Map([['E',position]]),journals:[],pendingTrades:new Map()};
    const [row] = accountingReport([state],new Map([['E',instrument]]),new Map([['equity',equityModule]]),{E:'3'},'2024-02-01');
    assert.equal(row.costBasis, costs.reduce((sum,cost)=>sum.add(cost),new D(0)).toFixed());
    for (const suffix of ['\n','\r','\u2028','\u2029']) {
      const text = '1' + suffix;
      lots[0].cost = text;
      assert.throws(()=>accountingReport([state],new Map([['E',instrument]]),new Map([['equity',equityModule]]),{E:'3'},'2024-02-01'),
        {message: '[DecimalError] Invalid argument: '+text});
    }
  }
});
