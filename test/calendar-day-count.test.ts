import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { D } from '../src/core/money.js';
import { instrumentSchema } from '../src/api/schemas.js';
import { adjustBusinessDay, buildCouponPeriods, createHolidayCalendar } from '../src/core/calendar.js';
import { dayCountRatio } from '../src/core/day-count.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument, Position } from '../src/core/types.js';
import { assertBondCouponHistory, assertBondTradeEntitlement, bondCouponAmount, bondModule, bondPaymentDates, dayCountParts } from '../src/instruments/bond.js';
import { reportBundle } from '../src/reports/bundle.js';

const terms = {issueDate: '2025-01-01', maturityDate: '2025-03-01', couponFrequency: 12};
const calendar = {id: 'supplied-2025', validFrom: '2025-01-01', validThrough: '2025-12-31', holidays: [] as string[], weekendDays: [0,6]};
const bond: Instrument = {...terms, id:'B', assetClass:'bond', name:'Monthly actual days', currency:'USD',
  couponRate:'1', faceValue:'360', dayCount:'ACT/360', schedule:{businessDayConvention:'FOLLOWING', calendar}};
function event(id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return {id, type, effectiveDate:date, recordedAt:date + 'T12:00:00Z', portfolioId:'P', ...fields};
}
test('bounded calendars follow the supplied weekend and holiday list, even across a calendar month boundary', () => {
  const input = {...calendar, weekendDays: [5,6], holidays: ['2025-08-28','2025-08-31']};
  const frozen = createHolidayCalendar(input);
  input.holidays.length = 0;
  assert.equal(adjustBusinessDay('2025-08-28','MODIFIED_FOLLOWING',frozen),'2025-08-27');
  assert.equal(adjustBusinessDay('2025-08-28','FOLLOWING',frozen),'2025-09-01');
  assert.equal(adjustBusinessDay('2025-08-30','PRECEDING',frozen),'2025-08-27');
  assert.equal(adjustBusinessDay('2025-08-30','UNADJUSTED',frozen),'2025-08-30');
  assert.throws(() => adjustBusinessDay('2025-08-30','FOLLOWING'), /explicit/);
  assert.throws(() => adjustBusinessDay('2025-02-29','FOLLOWING',frozen), /date/);
  assert.throws(() => adjustBusinessDay('2025-08-31','FOLLOWING',{...frozen,validThrough:'2025-08-31'}), /coverage/);
  assert.throws(() => createHolidayCalendar({...input, holidays:['2024-01-01']}), /coverage/);
  assert.throws(() => createHolidayCalendar({...input, weekendDays:[0,0]}), /weekend/);
  assert.throws(() => createHolidayCalendar({...input, weekendDays:[0,1,2,3,4,5,6]}), /weekend/);
});
test('nominal periods preserve the original roll and exact ICMA fractions through short and long first stubs', () => {
  const stub = {issueDate:'2023-11-15', maturityDate:'2025-02-28', couponFrequency:2};
  const short = buildCouponPeriods({...stub, stub:'SHORT_FIRST'}), long = buildCouponPeriods({...stub, stub:'LONG_FIRST'});
  assert.deepEqual(short[0], {accrualStart:'2023-11-15', accrualEnd:'2024-02-29', paymentDate:'2024-02-29',
    referencePeriods:[{start:'2023-08-31',end:'2024-02-29'}]});
  assert.equal(long[0].accrualEnd,'2024-08-31');
  assert.deepEqual(dayCountRatio(stub.issueDate,'2024-08-31','ACT/ACT ICMA',{frequency:2,referencePeriods:long[0].referencePeriods}),
    {numerator:72n,denominator:91n}); // 106/(2*182) + 184/(2*184)
  assert.throws(() => dayCountRatio(stub.issueDate,'2024-08-31','ACT/ACT ICMA',{frequency:2,referencePeriods:short[0].referencePeriods}), /cover/);
  assert.throws(() => dayCountRatio('2024-01-10','2024-01-11','ACT/ACT ICMA',
    {frequency:2,referencePeriods:[{start:'2024-01-10', end:'2024-07-11'}]}), /roll day/);
  assert.throws(() => dayCountRatio('2024-01-10','2024-01-11','ACT/ACT ICMA'), /reference/);
  assert.deepEqual(dayCountRatio('2019-12-31','2020-01-02','ACT/ACT ISDA'),{numerator:731n,denominator:133590n});
  assert.deepEqual(dayCountRatio('2099-01-01','2101-01-01','ACT/ACT ISDA'),{numerator:2n,denominator:1n});
});
test('deferred coupons and redemption preserve daily NAV and prior ownership on ledger and lot reports', () => {
  assert.ok(instrumentSchema.safeParse(bond).success);
  const supplied = {...calendar, holidays: [] as string[]};
  const engine = new AccountingEngine([{...bond, schedule:{...bond.schedule,calendar:supplied}}]);
  supplied.holidays.push('2025-02-03');
  assert.deepEqual(bondPaymentDates(engine.instruments.get('B')!),['2025-02-03','2025-03-03']);
  assert.equal(bondCouponAmount(bond,'1','2025-02-03'),'31');
  engine.apply(event('capital','DEPOSIT',terms.issueDate,{amount:'1000'}));
  engine.apply(event('buy','BUY',terms.issueDate,{instrumentId:'B',quantity:'1',price:'100',settlementDate:terms.issueDate}));
  engine.apply(event('settle','SETTLE',terms.issueDate,{tradeId:'buy'}));
  function report(asOf: string) {
    const bundle = reportBundle(engine.states.values(),engine.instruments,engine.modules,{B:'100'},asOf);
    const account = bundle.accounting[0];
    assert.equal(bundle.lotReconciliation[0].reconciled,true);
    return [account.cash,account.accruedIncome,account.income,account.nav];
  }
  assert.deepEqual(report('2025-01-31'),['640','30','0','1030']);
  assert.deepEqual(report('2025-02-01'),['640','31','0','1031']);
  assert.deepEqual(report('2025-02-02'),['640','32','0','1032']);
  assert.throws(() => engine.apply(event('gap-sale','SELL','2025-02-02',
    {instrumentId:'B',quantity:'1',price:'100',settlementDate:'2025-02-02'})), /deferred/);
  assert.throws(() => report('2025-02-03'), /Missing coupon/);
  engine.apply(event('coupon','COUPON','2025-02-03',{instrumentId:'B',amount:'31'}));
  assert.deepEqual(report('2025-02-03'),['671','2','31','1033']);
  assert.deepEqual(report('2025-03-01'),['671','28','31','1059']);
  assert.deepEqual(report('2025-03-02'),['671','28','31','1059']);
  assert.throws(() => engine.apply(event('early','BOND_REDEEM','2025-03-01',{instrumentId:'B'})), /maturity/);
  engine.apply(event('last-coupon','COUPON','2025-03-03',{instrumentId:'B',amount:'28'}));
  engine.apply(event('redeem','BOND_REDEEM','2025-03-03',{instrumentId:'B'}));
  assert.deepEqual(report('2025-03-03'),['1059','0','59','1059']);
});
test('financial admission rejects early payments, including modified following, and requires explicit stub instructions', () => {
  const issueDate = '2025-07-31', maturityDate = '2025-08-31';
  for (const convention of ['MODIFIED_FOLLOWING','PRECEDING'] as const) {
    const schedule = {calendar,businessDayConvention: convention};
    assert.equal(buildCouponPeriods({...terms, issueDate,maturityDate,...schedule})[0].paymentDate,'2025-08-29');
    assert.throws(() => bondModule.validate({...bond,issueDate,maturityDate,schedule}), /unearned/);
  }
  assert.throws(() => bondModule.validate({...bond,issueDate:'2025-01-05',schedule:undefined}), /Stub/);
  const explicit: Instrument = {...bond,issueDate:'2025-01-05',schedule:{stub:'LONG_FIRST'}};
  assert.equal(bondCouponAmount(explicit,'1','2025-03-01'),'55');
  assert.equal(bondModule.accruedInterest(explicit,'1','2025-02-01'),'27');
});

test('published Treasury stub cash agrees at cents and DMO regular gilt accrual agrees at six places', () => {
  const reference = JSON.parse(readFileSync('data/global-reference/normalized/global-reference.json','utf8')) as
    {observations:{id:string;value:string}[]};
  const observed = new Map(reference.observations.map(r => [r.id,r.value]));
  for (const [stub, issueDate, firstPayment, principal, rate, published] of [
    ['SHORT_FIRST','1990-07-02','1990-12-31','20000','0.08375','828.40'],
    ['LONG_FIRST','1990-12-03','1991-08-15','7000','0.07875','386.47'],
  ] as const) {
    const prefix = 'treasury-coupon-example-' + (stub === 'SHORT_FIRST' ? 'short' : 'long');
    assert.deepEqual(['principal','couponRate','couponCash'].map(field => observed.get(prefix + '-' + field)),[principal,rate,published]);
    const terms: Instrument = {...bond,issueDate,maturityDate:firstPayment,dayCount:'ACT/ACT ICMA',couponFrequency:2,
      couponRate:rate,faceValue:principal,schedule:{stub}};
    const raw = new D(bondCouponAmount(terms,'1',firstPayment));
    assert.equal(raw.toFixed(2),published);
    const publishedIntermediate = stub === 'SHORT_FIRST' ? '828.39674008' : '386.474184670';
    assert.equal(raw.eq(publishedIntermediate),false);
  }
  const gilt: Instrument = {...bond,issueDate:'1998-08-10',maturityDate:'1999-02-10',dayCount:'ACT/ACT ICMA',couponFrequency:2,
    currency:'GBP',faceValue:'100',couponRate:'0.06',schedule:undefined};
  const interest = bondModule.accruedInterest(gilt,'1','1998-11-01');
  assert.equal(observed.get('dmo-1998-regular-ai-accrued'),'1.353261');
  assert.equal(new D(interest).toFixed(6),'1.353261');
  // Treasury's FRN illustration explicitly rounds each day's accrual per 100
  // to nine places before projecting its 92-day cash. The general ACT/360
  // fraction supplies the day count; this is a separate product rounding rule.
  const projectedRate = observed.get('treasury-act360-projected-frn-20120731-couponRate');
  assert.equal(projectedRate,'0.00215022819');
  assert.deepEqual(dayCountRatio('2012-07-31','2012-10-31','ACT/360'),{numerator:23n,denominator:90n});
  const daily = new D(100).mul(projectedRate).div(360).toDecimalPlaces(9);
  assert.equal(daily.toFixed(9),observed.get('treasury-act360-projected-frn-20120731-dailyInterest'));
  assert.equal(daily.mul(92).toFixed(9),observed.get('treasury-act360-projected-frn-20120731-projectedCouponCash'));
});

test('the accounting constructor rejects ambiguous or mistyped schedule instructions', () => {
  for (const [schedule, expected] of [
    [null, /schedule options/], [[], /schedule options/], [{adjustAccrual:true}, /schedule options/],
    [{stub:'SHORT'}, /stub convention/], [{endOfMonth:'false'}, /end-of-month/],
    [{businessDayConvention:'MODIFIED'}, /business-day convention/],
  ] as const) {
    assert.throws(() => new AccountingEngine([{...bond,schedule:schedule as Instrument['schedule']}]),expected);
  }
});

test('public day counts preserve legacy day totals and expose exact multi-year accrual fractions', () => {
  assert.deepEqual(dayCountParts('2024-02-29','2024-03-31','30/360'),{numerator:30,denominator:360});
  assert.deepEqual(dayCountParts('2024-02-29','2024-03-31','30E/360'),{numerator:31,denominator:360});
  assert.deepEqual(dayCountParts('2019-12-31','2020-01-02','ACT/ACT ISDA'),{numerator:731,denominator:133590});
  assert.deepEqual(dayCountParts('0000-01-01','9999-01-01','ACT/ACT ISDA'),{numerator:9999,denominator:1});
  const january = (year:number) => String(year).padStart(4,'0') + '-01-01';
  const references = Array.from({length:9999}, (_, y) => ({start:january(y),end:january(y+1)}));
  // Leap-year 0000 contributes 184/366, then 9997 whole years, then 181/365.
  assert.deepEqual(dayCountParts('0000-07-01','9998-07-01','ACT/ACT ICMA',{frequency:1,referencePeriods:references}),
    {numerator:667816318,denominator:66795});
  assert.throws(() => dayCountParts('2023-12-31','2023-12-30','ACT/360'), /period/);
  assert.throws(() => dayCountParts('2023-12-30','2023-12-31',undefined), /convention/);
  assert.throws(() => dayCountParts('2023-12-30','2023-12-31','ACT/ACT ICMA'), /reference/);
});

test('contract coupon uses default face and excludes dates outside the payment lifecycle', () => {
  const terms: Instrument = {...bond, faceValue:undefined, couponRate:'0.36'};
  assert.equal(bondCouponAmount(terms,'2','2025-02-03'),'6.2');
  assert.throws(() => bondCouponAmount(terms,'2','2025-02-01'), /scheduled payment/);
  assert.equal(bondModule.accruedInterest(terms,'2','2024-12-31'),'0');
  assert.equal(bondModule.accruedInterest(terms,'2','2025-03-02'),'5.6');
  assert.equal(bondModule.accruedInterest(terms,'2','2025-03-03'),'0');
  assert.equal(bondModule.accruedInterest(terms,'2','2025-03-04'),'0');
});

test('coupon history and trade entitlement follow prior-close open lots and contractual settlement', () => {
  const terms: Instrument = {...bond, schedule:undefined, dayCount:'30/360'};
  const payment='2025-02-01';
  const position: Position = {instrumentId:terms.id,quantity:'1',realizedPnl:'0',income:'0',lots:[
    {id:'closed',acquiredDate:'2025-01-04',quantity:'0',cost:'0'},
    {id:'live',acquiredDate:'2025-01-20',quantity:'1',cost:'360'},
  ]};
  assert.doesNotThrow(() => assertBondCouponHistory(terms,position,payment));
  assert.throws(() => assertBondCouponHistory(terms,position,payment,true), /Missing coupon payment 2025-02-01/);
  assert.throws(() => assertBondCouponHistory(terms,position,'2025-02-02'), /Missing coupon payment/);
  assert.throws(() => assertBondTradeEntitlement(terms,position,'2025-01-30',payment), /unpaid coupon/);
  assert.throws(() => assertBondTradeEntitlement(terms,position,payment,payment), /unpaid coupon/);
  const firstDayLot = {...position,lots:[position.lots[0],{...position.lots[1],acquiredDate:payment}]};
  assert.doesNotThrow(() => assertBondTradeEntitlement(terms,firstDayLot,payment,payment));
  assert.doesNotThrow(() => assertBondCouponHistory(terms,firstDayLot,'2025-02-02',true));
  const paid = {...position,paidCouponDates:[payment]};
  assert.doesNotThrow(() => assertBondTradeEntitlement(terms,paid,payment,'2025-02-02'));
  assert.doesNotThrow(() => assertBondCouponHistory(terms,paid,'2025-02-02',true));
  assert.throws(() => assertBondTradeEntitlement(terms,paid,payment,'2025-01-31'), /lifecycle/);
  assert.throws(() => assertBondTradeEntitlement(terms,paid,'2025-02-28','2025-03-01'), /lifecycle/);
});
