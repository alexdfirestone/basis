import test from 'node:test';
import assert from 'node:assert/strict';
import { adjustBusinessDay, buildCouponPeriods, createHolidayCalendar } from '../src/core/calendar.js';
import { dayCountRatio } from '../src/core/day-count.js';

// Literal dates and fractions are independently specified. Schedule output is
// never fed back to the expected-value side of a numerical assertion.
const calendar = () => createHolidayCalendar({ id: 'bounded-fixture', validFrom: '2023-01-01', validThrough: '2026-12-31',
  holidays: ['2024-01-01', '2024-03-29', '2024-04-01', '2024-12-25', '2025-01-01'], weekendDays: [0, 6] });
const rational = (from: string, to: string, convention: Parameters<typeof dayCountRatio>[2], numerator: bigint, denominator: bigint,
  options?: Parameters<typeof dayCountRatio>[3]) => assert.deepEqual(dayCountRatio(from, to, convention, options), { numerator, denominator });

test('independent calendar attacks: holiday cluster and modified month boundary', () => {
  const c = calendar();
  assert.equal(adjustBusinessDay('2024-03-29', 'FOLLOWING', c), '2024-04-02');
  assert.equal(adjustBusinessDay('2024-03-31', 'MODIFIED_FOLLOWING', c), '2024-03-28');
  assert.equal(adjustBusinessDay('2024-03-31', 'PRECEDING', c), '2024-03-28');
  assert.equal(adjustBusinessDay('2024-03-31', 'UNADJUSTED', c), '2024-03-31');
  assert.equal(adjustBusinessDay('2024-04-02', 'MODIFIED_FOLLOWING', c), '2024-04-02');
  assert.throws(() => adjustBusinessDay('2024-03-31', 'FOLLOWING'));
  const narrow = createHolidayCalendar({ id: 'finite', validFrom: '2024-03-01', validThrough: '2024-03-31', holidays: ['2024-03-29'], weekendDays: [0, 6] });
  assert.throws(() => adjustBusinessDay('2024-03-31', 'FOLLOWING', narrow), /range|valid|coverage|bound/i);
  assert.throws(() => adjustBusinessDay('2024-02-29', 'PRECEDING', narrow), /range|valid|coverage|bound/i);
});

test('independent calendar attacks: caller mutation and non-Western weekend', () => {
  const input = { id: 'custom-weekend', validFrom: '2024-01-01', validThrough: '2024-12-31', holidays: ['2024-04-07'], weekendDays: [5, 6] };
  const c = createHolidayCalendar(input);
  input.holidays.length = 0; input.weekendDays.length = 0;
  assert.equal(adjustBusinessDay('2024-04-05', 'FOLLOWING', c), '2024-04-08');
  assert.equal(adjustBusinessDay('2024-04-05', 'PRECEDING', c), '2024-04-04');
});

test('independent exact day-count attacks: leap ISDA and distinct February rules', () => {
  rational('2023-12-31', '2024-03-01', 'ACT/ACT ISDA', 3711n, 22265n);
  rational('2024-02-29', '2025-02-28', 'ACT/365F', 1n, 1n);
  rational('2024-02-29', '2025-02-28', 'ACT/360', 73n, 72n);
  rational('2024-02-29', '2024-03-31', '30U/360', 1n, 12n);
  rational('2024-02-29', '2024-03-31', '30E/360', 31n, 360n);
  rational('2024-01-31', '2024-02-29', '30E/360', 29n, 360n);
  rational('2024-02-29', '2024-02-29', 'ACT/ACT ISDA', 0n, 1n);
  assert.throws(() => dayCountRatio('2024-03-01', '2024-02-29', 'ACT/ACT ISDA'));
});

test('independent ICMA attacks: short and long first coupon reference periods', () => {
  const short = buildCouponPeriods({ issueDate: '2024-02-10', maturityDate: '2025-03-31', couponFrequency: 2, stub: 'SHORT_FIRST', endOfMonth: true });
  assert.deepEqual(short.map(p => [p.accrualStart, p.accrualEnd, p.paymentDate]), [
    ['2024-02-10', '2024-03-31', '2024-03-31'], ['2024-03-31', '2024-09-30', '2024-09-30'], ['2024-09-30', '2025-03-31', '2025-03-31'],
  ]);
  assert.deepEqual(short[0].referencePeriods, [{ start: '2023-09-30', end: '2024-03-31' }]);
  rational('2024-02-10', '2024-03-31', 'ACT/ACT ICMA', 25n, 183n, { frequency: 2, referencePeriods: [{ start: '2023-09-30', end: '2024-03-31' }] });
  const long = buildCouponPeriods({ issueDate: '2024-02-10', maturityDate: '2025-03-31', couponFrequency: 2, stub: 'LONG_FIRST', endOfMonth: true });
  assert.deepEqual(long.map(p => [p.accrualStart, p.accrualEnd]), [['2024-02-10', '2024-09-30'], ['2024-09-30', '2025-03-31']]);
  assert.deepEqual(long[0].referencePeriods, [{ start: '2023-09-30', end: '2024-03-31' }, { start: '2024-03-31', end: '2024-09-30' }]);
  rational('2024-02-10', '2024-09-30', 'ACT/ACT ICMA', 233n, 366n, { frequency: 2,
    referencePeriods: [{ start: '2023-09-30', end: '2024-03-31' }, { start: '2024-03-31', end: '2024-09-30' }] });
});

test('independent ICMA attacks: short and long final stubs', () => {
  const short = buildCouponPeriods({ issueDate: '2023-09-30', maturityDate: '2024-08-10', couponFrequency: 2, stub: 'SHORT_LAST', endOfMonth: true });
  assert.deepEqual(short.map(p => [p.accrualStart, p.accrualEnd]), [['2023-09-30', '2024-03-31'], ['2024-03-31', '2024-08-10']]);
  assert.deepEqual(short[1].referencePeriods, [{ start: '2024-03-31', end: '2024-09-30' }]);
  rational('2024-03-31', '2024-08-10', 'ACT/ACT ICMA', 22n, 61n, { frequency: 2, referencePeriods: [{ start: '2024-03-31', end: '2024-09-30' }] });
  const long = buildCouponPeriods({ issueDate: '2023-09-30', maturityDate: '2024-08-10', couponFrequency: 2, stub: 'LONG_LAST', endOfMonth: true });
  assert.deepEqual(long.map(p => [p.accrualStart, p.accrualEnd]), [['2023-09-30', '2024-08-10']]);
  rational('2023-09-30', '2024-08-10', 'ACT/ACT ICMA', 105n, 122n, { frequency: 2,
    referencePeriods: [{ start: '2023-09-30', end: '2024-03-31' }, { start: '2024-03-31', end: '2024-09-30' }] });
});

test('independent schedule attacks: rolling preserves contractual accrual and fail-closed reference coverage', () => {
  const periods = buildCouponPeriods({ issueDate: '2023-09-30', maturityDate: '2024-09-30', couponFrequency: 2, endOfMonth: true,
    businessDayConvention: 'FOLLOWING', calendar: calendar() });
  assert.deepEqual(periods.map(p => [p.accrualStart, p.accrualEnd, p.paymentDate]), [
    ['2023-09-30', '2024-03-31', '2024-04-02'], ['2024-03-31', '2024-09-30', '2024-09-30'],
  ]);
  assert.throws(() => buildCouponPeriods({ issueDate: '2024-02-10', maturityDate: '2025-03-31', couponFrequency: 2, stub: 'NONE' }));
  assert.throws(() => dayCountRatio('2024-02-10', '2024-09-30', 'ACT/ACT ICMA', { frequency: 2,
    referencePeriods: [{ start: '2024-03-31', end: '2024-09-30' }] }), /cover|reference|period/i);
  assert.throws(() => dayCountRatio('2024-02-10', '2024-09-30', 'ACT/ACT ICMA', { frequency: 2,
    referencePeriods: [{ start: '2023-09-30', end: '2024-03-31' }, { start: '2024-03-01', end: '2024-09-30' }] }), /overlap|reference|period/i);
});
