import assert from 'node:assert/strict';
import test from 'node:test';
import { D } from '../src/core/money.js';
import type { Instrument } from '../src/core/types.js';
import { bondModule as bond, couponDates, couponSchedule, firstCouponAfter, yearFraction } from '../src/instruments/bond.js';

function terms(overrides: Partial<Instrument> = {}): Instrument {
  return { id: 'B', name: 'Fixed coupon', assetClass: 'bond', currency: 'USD', couponRate: '0.06',
    couponFrequency: 2, dayCount: 'ACT/365', issueDate: '2023-08-31', maturityDate: '2025-08-31', ...overrides };
}

test('bond terms enforce currency, class, numeric limits, calendars and regular periods', () => {
  assert.equal(bond.assetClass, 'bond');
  bond.validate(terms({couponRate: '0'}));
  for (const overrides of [
    { id: '' }, { id: '  ' }, { id: 100 }, { assetClass: 'equity' }, { currency: 'ZZZ' }, { faceValue: '0' }, { faceValue: '-1' },
    { couponRate: '-0.01' }, { couponRate: undefined }, { couponRate: '1e-2' }, { couponFrequency: undefined },
    { couponFrequency: 3 }, { dayCount: undefined }, { dayCount: 'ACT/999' }, { issueDate: undefined },
    { maturityDate: undefined }, { issueDate: '2023-02-29' }, { issueDate: '2025-08-31' },
    { issueDate: '2026-08-31' }, { issueDate: '2023-08-30' },
  ]) assert.throws(() => bond.validate(terms(overrides as Partial<Instrument>)), JSON.stringify(overrides));
});

test('coupon dates follow the maturity anchor across short months and leap years', () => {
  assert.deepEqual(couponDates(terms()), ['2023-08-31','2024-02-29','2024-08-31','2025-02-28','2025-08-31']);
  for (const [maturity, expected] of [
    ['2024-04-30', ['2024-01-31','2024-02-29','2024-03-31','2024-04-30']],
    ['2024-05-30', ['2024-01-30','2024-02-29','2024-03-30','2024-04-30','2024-05-30']],
    ['0000-03-31', ['0000-01-31','0000-02-29','0000-03-31']],
    ['0100-01-31', ['0099-11-30','0099-12-31','0100-01-31']],
  ] as const) {
    const instrument = terms({issueDate: expected[0], maturityDate: maturity, couponFrequency: 12});
    bond.validate(instrument);
    assert.deepEqual(couponDates(instrument), expected);
  }
});

test('the 100-year schedule limit uses elapsed calendar years at every frequency', () => {
  for (const frequency of [1, 2, 4, 12]) {
    const instrument = terms({issueDate:'1900-02-28', maturityDate:'2000-02-29', couponFrequency:frequency});
    bond.validate(instrument);
    assert.equal(couponSchedule(instrument).length, 100 * frequency + 1);
    assert.throws(() => bond.validate({...instrument, issueDate:'1899-02-28'}), /100 years/);
  }
});

test('coupon lookup is strictly after the date, including empty and exhausted schedules', () => {
  const dates = couponSchedule(terms());
  for (const [date, index] of [['2020-01-01',0],['2023-08-31',1],['2024-02-28',1],['2024-02-29',2],
    ['2025-08-31',5],['2026-01-01',5]] as const) assert.equal(firstCouponAfter(dates,date),index);
  assert.equal(firstCouponAfter([], '2020-01-01'),0);
});

test('cached schedules survive caller edits, instrument edits and calendar eviction', () => {
  const instrument = terms();
  const expected = couponDates(instrument);
  const snapshot = couponSchedule(instrument);
  assert.throws(() => (snapshot as string[]).pop(), TypeError);
  couponDates(instrument).splice(0, 3);
  instrument.couponFrequency = 4;
  assert.equal(couponDates(instrument).length, 9);
  assert.deepEqual(couponDates(terms({id:'ANOTHER'})),expected);
  for (let year = 2200; year < 2460; year++) {
    const dates = couponDates(terms({issueDate:year+'-01-01', maturityDate:(year+1)+'-01-01', couponFrequency:1}));
    assert.deepEqual(dates,[year+'-01-01',(year+1)+'-01-01']);
  }
  assert.deepEqual(couponDates(terms()), expected);
  assert.deepEqual(snapshot,expected);
});

test('year fractions match hand-counted ACT/365 and US 30/360 day totals', () => {
  for (const [a,b,actual,thirty] of [
    ['2024-02-28','2024-03-01',2,3], ['2024-02-29','2024-03-31',31,30],
    ['2023-02-28','2024-02-29',366,360], ['2024-01-29','2024-01-31',2,2],
    ['2024-01-30','2024-01-31',1,0], ['2024-01-31','2024-02-29',29,29],
    ['0000-02-28','0000-03-01',2,3], ['0000-02-29','0000-03-31',31,30],
  ] as const) {
    assert.equal(yearFraction(a,b,'ACT/365'),new D(actual).div(365).toFixed());
    assert.equal(yearFraction(a,b,'30/360'),new D(thirty).div(360).toFixed());
  }
  for (const convention of ['ACT/365','30/360'] as const) {
    assert.throws(() => yearFraction('2023-02-29','2023-03-01',convention));
    assert.throws(() => yearFraction('2023-02-28','bogus',convention));
  }
  assert.throws(() => yearFraction('2024-01-01','2024-01-02',undefined));
});

test('clean prices scale by face and quantity with fixed-point input limits', () => {
  for (const [face, quantity, price, expected] of [
    [undefined,'1.25','98.5','123.125'], ['1000','1.25','98.5','1231.25'],
    ['100','0','100','0'], ['100','2','0','0'], ['100.00','1','100','100'],
    ['100','0.000000000000000001','0.000000000000000001','0.'+'0'.repeat(35)+'1'],
    ['100','0'.repeat(45)+'2','100','200'], ['100','9'.repeat(30),'1','9'.repeat(30)],
  ] as const) {
    const instrument = terms({faceValue:face});
    assert.equal(bond.tradePrincipal(instrument,quantity,price),expected);
    assert.equal(bond.marketValue(instrument,quantity,price,'2024-01-01'),expected);
  }
  for (const bad of ['-1','1e2','NaN','Infinity','0.'+'0'.repeat(18)+'1','1'+'0'.repeat(30)]) {
    assert.throws(() => bond.tradePrincipal(terms(),bad,'100'));
    assert.throws(() => bond.tradePrincipal(terms(),'2',bad));
    assert.throws(() => bond.tradePrincipal(terms({faceValue:'1000'}),'2',bad));
  }
  assert.throws(() => bond.tradePrincipal(terms({faceValue:'0'}),'1','0'));
});

test('accrual resets at coupons and shares calendars without leaking rate or convention', () => {
  const actual = terms({couponRate:'0.365',faceValue:'1000'});
  const thirty = terms({couponRate:'0.36',dayCount:'30/360',faceValue:'1000'});
  for (const [date, daysActual, daysThirty] of [
    ['2023-08-30',0,0], ['2023-08-31',0,0], ['2024-02-28',181,178], ['2024-02-29',0,0],
    ['2024-03-01',1,1], ['2024-03-31',31,30], ['2025-08-31',0,0], ['2026-01-01',0,0],
  ] as const) {
    // The terms give one dollar per day per bond under the respective convention.
    for (const [instrument,days] of [[actual,daysActual],[thirty,daysThirty]] as const) {
      const amount = new D(bond.accruedInterest(instrument,'2.5',date));
      assert.ok(amount.minus(new D(days).mul('2.5')).abs().lt('1e-35'),date);
    }
  }
  for (let day=1; day<=12; day++) bond.accruedInterest(actual,'1','2024-03-'+String(day).padStart(2,'0'));
  for (let n=0; n<2; n++) assert.equal(new D(bond.accruedInterest(actual,'1','2024-03-01')).toFixed(8),'1.00000000');
  assert.equal(bond.accruedInterest(terms({couponRate:'0'}),'3','2024-03-01'),'0');
  assert.equal(bond.accruedInterest(terms(),'0','2024-03-01'),'0');
  assert.throws(() => bond.accruedInterest(actual,'1','2023-02-29'));
  for (const date of ['2020-01-01','2024-03-01','2025-08-31'])
    assert.throws(() => bond.accruedInterest(actual,'-1',date));
});

test('public calendar helpers reject malformed and irregular terms before caching', () => {
  for (const overrides of [
    {couponFrequency: 7}, {couponFrequency: undefined}, {issueDate: undefined}, {maturityDate: undefined},
    {issueDate:'2023-07-31'}, {issueDate:'2023-08-30'}, {issueDate:'2029-01-01'},
  ]) {
    const instrument = terms(overrides);
    assert.throws(() => couponSchedule(instrument));
    assert.throws(() => couponDates(instrument));
  }
  for (const convention of ['ACT/365','30/360'] as const)
    assert.throws(() => yearFraction('2024-05-02','2024-05-01',convention));
});

test('coupon accrual keeps half-unit ties exact through the invoice boundary', () => {
  // One unit is 10^-18 dollars. Multiplying by face equal to the day-count
  // denominator leaves exactly days/2 units of interest at the 50% coupon rate.
  for (const [dayCount,faceValue] of [['ACT/365','365'],['30/360','360']] as const) {
    const instrument = terms({issueDate:'2024-01-01',maturityDate:'2025-01-01',dayCount,faceValue,couponRate:'0.5'});
    for (const [date,days] of [['2024-01-02',1n],['2024-01-04',3n],['2024-01-06',5n]] as const) {
      const raw = bond.accruedInterest(instrument,'0.000000000000000001',date);
      assert.equal(raw,'0.'+(days*5n).toString().padStart(19,'0'));
      const whole = days / 2n;
      const rounded = whole + whole % 2n;
      assert.equal(new D(raw).toFixed(18),'0.'+rounded.toString().padStart(18,'0'));
    }
  }
  assert.throws(() => bond.marketValue(terms(),'1','99','2023-02-29'));
});

test('public accrual retains Decimal semantics for extended spellings and changed contexts', () => {
  const query = (instrument: Instrument, quantity: string) => bond.accruedInterest(instrument, quantity, '2024-03-01');
  const instrument = terms({faceValue: '100', couponRate: '0.05'});
  // Both day-count calendars have one day from the preceding leap-day coupon.
  const expected = (quantity: string, face: string, rate: string) => new D(quantity).mul(face).mul(rate).div(365).toFixed();
  const leadingZeros = '0'.repeat(55)+'2';
  assert.equal(query(instrument, leadingZeros), expected(leadingZeros, '100', '0.05'));
  for (const rate of ['0.05e0', 0.05 as unknown as string, '0.05' + '0'.repeat(50)]) {
    assert.equal(query({...instrument, couponRate:rate},'2'), expected('2','100',rate));
  }
  const {precision,rounding} = D;
  try {
    D.set({precision: 37});
    assert.equal(query(instrument,'2'), expected('2','100','0.05'));
    D.set({precision,rounding:D.ROUND_DOWN});
    assert.equal(query(instrument,'2'), expected('2','100','0.05'));
  } finally {
    D.set({precision,rounding});
  }
  // A caller can invoke a module directly on unvalidated terms. Preserve the
  // Decimal failure both with canonical operands and with Decimal-only syntax.
  for (const rate of ['0.05','5e-2']) {
    assert.throws(()=>query({...instrument,couponRate:rate,dayCount:'unknown' as Instrument['dayCount']},'2'), /Invalid argument/);
  }
});

test('factor cache eviction preserves a bond accrual on returning to its original operands', () => {
  const instrument = terms({faceValue:'100',couponRate:'0.05'});
  for (let units = 1; units < 1200; units++) {
    const quantity = String(units);
    assert.equal(bond.accruedInterest(instrument,quantity,'2024-03-01'),
      new D(quantity).mul(100).mul('0.05').div(365).toFixed());
  }
  assert.equal(bond.accruedInterest(instrument,'1','2024-03-01'),new D(5).div(365).toFixed());
});
