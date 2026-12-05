import { validDate } from './money.js';

export const businessDayConventions = ['UNADJUSTED', 'FOLLOWING', 'MODIFIED_FOLLOWING', 'PRECEDING'] as const;
export const stubConventions = ['NONE', 'SHORT_FIRST', 'LONG_FIRST', 'SHORT_LAST', 'LONG_LAST'] as const;
export type BusinessDayConvention = typeof businessDayConventions[number];
export type StubConvention = typeof stubConventions[number];

export interface HolidayCalendar {
  readonly id: string;
  readonly validFrom: string;
  readonly validThrough: string;
  readonly weekendDays: readonly number[]; // UTC weekday, Sunday = 0
  readonly holidays: readonly string[];
}
export interface BondScheduleOptions {
  readonly stub?: StubConvention;
  readonly endOfMonth?: boolean;
  readonly businessDayConvention?: BusinessDayConvention;
  readonly calendar?: HolidayCalendar;
}
export interface ReferencePeriod { readonly start: string; readonly end: string }
export interface CouponPeriod {
  readonly accrualStart: string;
  readonly accrualEnd: string;
  readonly paymentDate: string;
  readonly referencePeriods: readonly ReferencePeriod[];
}
export interface CouponScheduleTerms extends BondScheduleOptions {
  readonly issueDate: string;
  readonly maturityDate: string;
  readonly couponFrequency: number;
}

const prepared = new WeakMap<HolidayCalendar, ReadonlySet<string>>();
const dayMillis = 86_400_000;
export function actualDays(start: string, end: string): number {
  validDate(start);
  validDate(end);
  return (Date.parse(end) - Date.parse(start)) / dayMillis;
}
export function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month + 1, 0);
  return date.getUTCDate();
}
function iso(date: Date): string {
  const text = date.toISOString();
  if (text.length !== 24) throw new Error('Date exceeds supported four-digit calendar years');
  return text.slice(0, 10);
}
function monthAt(anchor: Date, offset: number, eom: boolean): string {
  const date = new Date(0);
  date.setUTCFullYear(anchor.getUTCFullYear(), anchor.getUTCMonth() + offset, 1);
  const last = daysInMonth(date.getUTCFullYear(), date.getUTCMonth());
  date.setUTCDate(eom ? last : Math.min(anchor.getUTCDate(), last));
  return iso(date);
}
function covers(calendar: HolidayCalendar, date: string): void {
  if (date < calendar.validFrom || date > calendar.validThrough) throw new Error('Date outside holiday calendar coverage: ' + date);
}
export function createHolidayCalendar(input: HolidayCalendar): HolidayCalendar {
  if (prepared.has(input)) return input;
  if (!input || typeof input.id !== 'string' || !input.id.trim()) throw new Error('Holiday calendar requires an id');
  validDate(input.validFrom);
  validDate(input.validThrough);
  if (input.validFrom > input.validThrough) throw new Error('Invalid holiday calendar bounds');
  if (!Array.isArray(input.weekendDays) || input.weekendDays.length > 6 ||
      new Set(input.weekendDays).size !== input.weekendDays.length ||
      [...input.weekendDays].some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Invalid weekend weekdays');
  if (!Array.isArray(input.holidays)) throw new Error('Holiday calendar requires explicit holidays');
  const holidays = new Set<string>();
  for (const date of input.holidays) {
    validDate(date);
    covers(input, date);
    if (holidays.has(date)) throw new Error('Duplicate holiday: ' + date);
    holidays.add(date);
  }
  const calendar = Object.freeze({id: input.id, validFrom: input.validFrom, validThrough: input.validThrough,
    weekendDays: Object.freeze([...input.weekendDays]), holidays: Object.freeze([...holidays])});
  prepared.set(calendar, holidays);
  return calendar;
}
export function adjustBusinessDay(date: string, convention: BusinessDayConvention, calendar?: HolidayCalendar): string {
  validDate(date);
  if (!businessDayConventions.includes(convention)) throw new Error('Unsupported business-day convention');
  const rules = calendar === undefined ? undefined : createHolidayCalendar(calendar);
  if (rules) covers(rules, date);
  if (convention === 'UNADJUSTED') return date;
  if (!rules) throw new Error('Business-day adjustment requires an explicit holiday calendar');
  const holidays = prepared.get(rules)!;
  const month = date.slice(0, 7);
  let direction = convention === 'PRECEDING' ? -1 : 1;
  let cursor = new Date(date), candidate = date;
  while (rules.weekendDays.includes(cursor.getUTCDay()) || holidays.has(candidate)) {
    cursor.setUTCDate(cursor.getUTCDate() + direction);
    // Modified following reverses as soon as the month would change. This also
    // permits a month-end adjustment at the edge of a supplied calendar year.
    if (direction === 1 && convention === 'MODIFIED_FOLLOWING' && cursor.getUTCMonth() !== Number(month.slice(-2)) - 1) {
      cursor = new Date(date);
      candidate = date;
      direction = -1;
      continue;
    }
    candidate = iso(cursor);
    covers(rules, candidate);
  }
  return candidate;
}

/** First stubs use the maturity grid; last stubs use the issue grid.
 * Always advance from the original anchor to prevent February roll drift. */
export function buildCouponPeriods(terms: CouponScheduleTerms): readonly CouponPeriod[] {
  const {issueDate, maturityDate, couponFrequency} = terms;
  validDate(issueDate);
  validDate(maturityDate);
  if (issueDate >= maturityDate) throw new Error('Invalid bond term');
  if (![1, 2, 4, 12].includes(couponFrequency)) throw new Error('Unsupported coupon frequency');
  const start = new Date(issueDate), end = new Date(maturityDate);
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  if (months > 1200) throw new Error('Bond schedule exceeds 100 years');
  const stub = terms.stub === undefined ? 'NONE' : terms.stub;
  if (!stubConventions.includes(stub)) throw new Error('Unsupported stub convention');
  const forwards = stub === 'SHORT_LAST' || stub === 'LONG_LAST';
  const anchor = forwards ? start : end;
  const anchorIsEom = anchor.getUTCDate() === daysInMonth(anchor.getUTCFullYear(), anchor.getUTCMonth());
  const eom = terms.endOfMonth === undefined ? anchorIsEom : terms.endOfMonth;
  if (typeof eom !== 'boolean' || (eom && !anchorIsEom)) throw new Error('End-of-month schedules require a month-end anchor');
  const calendar = terms.calendar === undefined ? undefined : createHolidayCalendar(terms.calendar);
  if (calendar) { covers(calendar, issueDate); covers(calendar, maturityDate); }
  const adjustment = terms.businessDayConvention === undefined ? 'UNADJUSTED' : terms.businessDayConvention;
  const step = (forwards ? 12 : -12) / couponFrequency;
  const limit = forwards ? maturityDate : issueDate;
  const grid: string[] = [forwards ? issueDate : maturityDate];
  for (let offset = step; ; offset += step) {
    const next = monthAt(anchor, offset, eom);
    grid.push(next);
    if (forwards ? next >= limit : next <= limit) break;
  }
  const irregular = grid.at(-1) !== limit;
  if (irregular && stub === 'NONE') throw new Error('Stub coupon periods require an explicit stub convention');
  if (!forwards) grid.reverse();
  const periods: {accrualStart: string; accrualEnd: string; referencePeriods: ReferencePeriod[]}[] = [];
  for (let i = 1; i < grid.length; i++) {
    periods.push({accrualStart: i === 1 ? issueDate : grid[i - 1], accrualEnd: i === grid.length - 1 ? maturityDate : grid[i],
      referencePeriods: [Object.freeze({start: grid[i - 1], end: grid[i]})]});
  }
  if (irregular && (stub === 'LONG_FIRST' || stub === 'LONG_LAST')) {
    if (periods.length < 2) throw new Error('Long stub requires an adjacent regular period');
    const index = forwards ? periods.length - 2 : 0;
    const [a,b] = periods.splice(index, 2);
    periods.splice(index, 0, {accrualStart: a.accrualStart, accrualEnd: b.accrualEnd, referencePeriods: [...a.referencePeriods, ...b.referencePeriods]});
  }
  let previous = issueDate;
  return Object.freeze(periods.map(period => {
    const paymentDate = adjustBusinessDay(period.accrualEnd, adjustment, calendar);
    if (paymentDate <= previous || paymentDate <= period.accrualStart) throw new Error('Adjusted payment dates must increase after the period starts');
    previous = paymentDate;
    return Object.freeze({...period, paymentDate, referencePeriods: Object.freeze(period.referencePeriods)});
  }));
}
