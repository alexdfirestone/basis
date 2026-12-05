import {treasuryAccrued} from './treasury-frn.js';
import type { Instrument, InstrumentModule, Position } from '../core/types.js';
import { D, positive, validDate } from '../core/money.js';
import { buildCouponPeriods, businessDayConventions, createHolidayCalendar, stubConventions, type BondScheduleOptions, type CouponPeriod } from '../core/calendar.js';
import { dayCountConventions, dayCountRatio, thirtyDays, type DayCountRatio, type IcmaReference } from '../core/day-count.js';
import { supportedSecurityCurrency } from '../core/security-currency.js';

const preparedOptions = new WeakSet<BondScheduleOptions>();
export function immutableBondSchedule(options: BondScheduleOptions): BondScheduleOptions {
  if (preparedOptions.has(options)) return options;
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !['stub','endOfMonth','businessDayConvention','calendar'].includes(key))) throw new Error('Unsupported bond schedule options');
  if (options.stub !== undefined && !stubConventions.includes(options.stub)) throw new Error('Unsupported stub convention');
  if (options.endOfMonth !== undefined && typeof options.endOfMonth !== 'boolean') throw new Error('Invalid end-of-month roll');
  if (options.businessDayConvention !== undefined && !businessDayConventions.includes(options.businessDayConvention)) throw new Error('Unsupported business-day convention');
  const copy = Object.freeze({...options, ...(options.calendar === undefined ? {} : {calendar: createHolidayCalendar(options.calendar)})});
  preparedOptions.add(copy);
  return copy;
}
interface Calendar {
  dates: readonly string[];
  payments: readonly string[];
  periods: readonly CouponPeriod[];
  deferred: boolean;
  dayCounts: Map<string, { previous: string; 'ACT/365'?: number; '30/360'?: number }>;
}
const calendars = new Map<string, Calendar>();
let lastCalendar: {issue: Instrument['issueDate']; maturity: Instrument['maturityDate']; frequency: Instrument['couponFrequency'];
  options?: BondScheduleOptions; calendar: Calendar} | undefined;
function calendarFor(instrument: Instrument): Calendar {
  const {maturityDate: maturity, couponFrequency: frequency} = instrument;
  const issue=instrument.tipsTerms?.datedDate??instrument.issueDate;
  if (typeof issue !== 'string' || typeof maturity !== 'string') throw new Error('Invalid bond dates');
  if (typeof frequency !== 'number') throw new Error('Unsupported coupon frequency');
  const options = instrument.schedule === undefined ? undefined : immutableBondSchedule(instrument.schedule);
  if (lastCalendar && lastCalendar.issue === issue && lastCalendar.maturity === maturity && lastCalendar.frequency === frequency && lastCalendar.options === options)
    return lastCalendar.calendar;
  const key = JSON.stringify([issue, maturity, frequency, options]);
  let calendar = calendars.get(key);
  if (!calendar) {
    const periods = buildCouponPeriods({...options, issueDate: issue, maturityDate: maturity, couponFrequency: frequency});
    if (periods.some(p => p.paymentDate < p.accrualEnd)) throw new Error('Early bond payments require unearned-interest accounting');
    const dates = Object.freeze([issue!, ...periods.map(p => p.accrualEnd)]);
    const payments = Object.freeze(periods.map(p => p.paymentDate));
    calendar = {dates, periods, payments, deferred: periods.some(p => p.accrualEnd !== p.paymentDate), dayCounts: new Map()};
    if (calendars.size === 256) calendars.delete(calendars.keys().next().value!);
    calendars.set(key, calendar);
  }
  lastCalendar = {issue, maturity, frequency, options, calendar};
  return calendar;
}
export function bondPeriods(instrument:Instrument){return calendarFor(instrument).periods}
export function couponSchedule(instrument: Instrument): readonly string[] { return calendarFor(instrument).dates; }
export function couponDates(instrument: Instrument): string[] { return couponSchedule(instrument).slice(); }
export function regularActualCoupon(instrument:Instrument,start:string):boolean {
  const periods=calendarFor(instrument).periods,index=periods.findIndex(p=>p.accrualStart===start),period=periods[index];
  return instrument.dayCount==='ACT/ACT ICMA'&&!!period&&period.referencePeriods.length===1&&
    period.referencePeriods[0].start===start&&period.referencePeriods[0].end===period.accrualEnd&&
    (!index||periods[index-1].paymentDate<=start);
}
export function bondPaymentDates(instrument: Instrument): readonly string[] { return instrument.treasuryFrn?instrument.paymentDates!:calendarFor(instrument).payments; }
export function bondRedemptionDate(instrument: Instrument): string {
  return instrument.schedule ? bondPaymentDates(instrument).at(-1)! : instrument.maturityDate!;
}
export function usesContractDayCount(instrument: Instrument): boolean {
  return instrument.schedule !== undefined || (instrument.dayCount !== 'ACT/365' && instrument.dayCount !== '30/360');
}
// Binary search assumes a sorted schedule of ISO dates and an ISO search date.
export function firstCouponAfter(dates: readonly string[], date: string): number {
  let lo = 0, hi = dates.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dates[mid] <= date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const daysPerYear = { 'ACT/365': 365, '30/360': 360 } as const;
type Convention = keyof typeof daysPerYear;

function elapsedDays(from: string, to: string, convention: Convention): number {
  if (convention === 'ACT/365') return (Date.parse(to) - Date.parse(from)) / 86400000;
  return thirtyDays(from, to, false);
}
export function dayCountParts(from: string, to: string, convention: Instrument['dayCount'], reference?: IcmaReference): {numerator: number; denominator: number} {
  validDate(from); validDate(to);
  if (to < from) throw new Error('Invalid year fraction period');
  if (convention === 'ACT/365' || convention === '30/360')
    return {numerator: elapsedDays(from, to, convention), denominator: daysPerYear[convention]};
  if (!convention) throw new Error('Unsupported day-count convention');
  const {numerator, denominator} = dayCountRatio(from, to, convention, reference);
  // Within four-digit years ISDA's denominator divides 365 * 366. For ICMA,
  // full periods add 1/frequency and at most two partial periods remain:
  // denominator <= 12 * 366², numerator < 10001 * 12 * 366². Both fit exactly
  // in a Number. Fixed-denominator conventions have still smaller bounds.
  return {numerator: Number(numerator), denominator: Number(denominator)};
}
export function yearFraction(from: string, to: string, convention: Instrument['dayCount'], reference?: IcmaReference): string {
  if (!convention) throw new Error('Unsupported day-count convention');
  const {numerator, denominator} = dayCountRatio(from, to, convention, reference);
  return new D(numerator.toString()).div(denominator.toString()).toFixed();
}
function periodRatio(instrument: Instrument, period: CouponPeriod, through: string) {
  return dayCountRatio(period.accrualStart, through, instrument.dayCount!,
    {frequency: instrument.couponFrequency!, referencePeriods: period.referencePeriods});
}
function interest(instrument: Instrument, units: InstanceType<typeof D>, ratio: DayCountRatio): string {
  return units.mul(instrument.faceValue ?? '100').mul(instrument.couponRate!).mul(ratio.numerator.toString()).div(ratio.denominator.toString()).toFixed();
}
/** Contractual gross coupon before the cash currency's invoice rounding. */
export function bondCouponAmount(instrument: Instrument, quantity: string, paymentDate: string): string {
  if(instrument.treasuryFrn)return treasuryAccrued(instrument,quantity,paymentDate,'coupon');
  const calendar = calendarFor(instrument), index = calendar.payments.indexOf(paymentDate);
  if (index < 0) throw new Error('Coupon must occur on a scheduled payment date');
  const units = positive(quantity, 'quantity', true);
  if (!usesContractDayCount(instrument)) return units.mul(instrument.faceValue ?? '100').mul(instrument.couponRate!).div(instrument.couponFrequency!).toFixed();
  const period = calendar.periods[index];
  return interest(instrument, units, periodRatio(instrument, period, period.accrualEnd));
}
function scheduledAccrual(instrument: Instrument, units: InstanceType<typeof D>, date: string): string {
  const calendar = calendarFor(instrument);
  if (date < instrument.issueDate! || date >= calendar.payments.at(-1)!) return '0';
  const index = firstCouponAfter(calendar.dates, date) - 1;
  const period = calendar.periods[index], previous = calendar.periods[index - 1];
  let ratio = period ? periodRatio(instrument, period, date) : {numerator: 0n, denominator: 1n};
  if (previous && previous.paymentDate > date) {
    const due = periodRatio(instrument, previous, previous.accrualEnd);
    ratio = {numerator: due.numerator * ratio.denominator + ratio.numerator * due.denominator, denominator: due.denominator * ratio.denominator};
  }
  return interest(instrument, units, ratio);
}
export function assertBondTradeDates(instrument: Instrument, tradeDate: string, settlementDate: string): void {
  validDate(tradeDate); validDate(settlementDate);
  if (tradeDate < instrument.issueDate! || settlementDate < tradeDate || settlementDate >= instrument.maturityDate!)
    throw new Error('Bond trade or settlement outside supported lifecycle');
  if (!instrument.schedule) return;
  const calendar = calendarFor(instrument);
  if (calendar.deferred && calendar.periods.some(p => p.paymentDate > p.accrualEnd && tradeDate < p.paymentDate && settlementDate >= p.accrualEnd))
    throw new Error('Bond trade crosses a deferred coupon entitlement boundary');
}
export function assertBondCouponHistory(instrument: Instrument, position: Position, date: string, inclusive = false): void {
  if (!new D(position.quantity).gt(0) || !instrument.treasuryFrn&&new D(instrument.couponRate!).isZero()) return;
  const first = position.lots.reduce((earliest, lot) => new D(lot.quantity).gt(0) && lot.acquiredDate < earliest ? lot.acquiredDate : earliest, date);
  const missing = bondPaymentDates(instrument).find(d => d > first && (inclusive ? d <= date : d < date) && !position.paidCouponDates?.includes(d) && !(instrument.couponEntitlement?.paymentDate===d&&position.couponState?.rollEventId));
  if (missing) throw new Error('Missing coupon payment ' + missing);
}
export function assertBondTradeEntitlement(instrument: Instrument, position: Position, tradeDate: string, settlementDate: string): void {
  assertBondTradeDates(instrument, tradeDate, settlementDate);
  if (!instrument.treasuryFrn&&new D(instrument.couponRate!).isZero()) return;
  const dates = bondPaymentDates(instrument);
  const next = dates[firstCouponAfter(dates, tradeDate)];
  if ((next && next <= settlementDate) || (dates.includes(tradeDate) && !position.paidCouponDates?.includes(tradeDate) && !(instrument.couponEntitlement?.paymentDate===tradeDate&&position.couponState?.rollEventId) &&
      position.lots.some(lot => lot.acquiredDate < tradeDate && new D(lot.quantity).gt(0))))
    throw new Error('Bond trade crosses an unpaid coupon entitlement boundary');
}
// Exact coefficient arithmetic handles bounded decimal terms. Products of the
// three 48-digit operands and a year of days fit in 160 significant digits,
// so the only rounding operation in this domain is the final division.
interface Factor { coefficient: bigint; scale: number }
const factors = new Map<string, Factor>();
const powers = Array.from({length: 164}, (_, i) => 10n ** BigInt(i));
function factor(text: string): Factor | undefined {
  const hit = factors.get(text);
  if (hit) return hit;
  if (typeof text !== 'string' || text.length > 49 || !/^\d{1,30}(?:\.\d{1,18})?$/.test(text)) return undefined;
  const point = text.indexOf('.');
  const parsed = { coefficient: BigInt(point < 0 ? text : text.slice(0, point) + text.slice(point + 1)),
    scale: point < 0 ? 0 : text.length - point - 1 };
  if (factors.size >= 1024) factors.clear();
  factors.set(text, parsed);
  return parsed;
}

function scaledText(coefficient: bigint, scale: number): string {
  if (!scale) return coefficient.toString();
  const digits = coefficient.toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, -scale), fraction = digits.slice(-scale).replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}

function accrualRatio(numerator: bigint, scale: number, denominator: bigint): string {
  if (numerator === 0n) return '0';
  if (numerator % denominator === 0n) return scaledText(numerator / denominator, scale);
  // The exponent here describes the unscaled rational. Shifting the decimal
  // point by the input scale cannot change its significant-digit rounding.
  let exponent = numerator.toString().length - 3; // denominators are 360 and 365
  if (exponent >= 0 ? numerator < denominator * powers[exponent] : numerator * powers[-exponent] < denominator) exponent--;
  const shift = 159 - exponent, scaled = numerator * powers[shift];
  let quotient = scaled / denominator;
  const twiceRemainder = (scaled % denominator) * 2n;
  // A tie cannot occur. Denominator 365 is odd. For 360, scaled has
  // at least 15 factors of ten, so its remainder is divisible by 40 and
  // cannot equal 180. The half-even result rounds up only above half.
  if (twiceRemainder > denominator) quotient++;
  return scaledText(quotient, scale + shift);
}
// Valuation methods receive validated instruments from the registry.
export const bondModule: InstrumentModule = {
  assetClass: 'bond',
  validate(instrument) {
    if(instrument.accretionMethod!==undefined)throw new Error('accretionMethod is a discount-debt term');
    if (typeof instrument.id !== 'string' || !instrument.id.trim() || instrument.assetClass !== 'bond' || !supportedSecurityCurrency(instrument.currency)) throw new Error('Invalid bond instrument');
    positive(instrument.faceValue ?? '100', 'faceValue');
    positive(instrument.couponRate, 'couponRate', true);
    if (!instrument.dayCount || !dayCountConventions.includes(instrument.dayCount)) throw new Error('Unsupported day-count convention');
    couponSchedule(instrument);
  },
  tradePrincipal(instrument, quantity, price) {
    const units = positive(quantity, 'quantity', true), face = instrument.faceValue ?? '100';
    // A par denomination of 100 cancels the price-per-hundred conversion.
    if (face === '100') return units.mul(positive(price, 'price', true)).toFixed();
    return units.mul(positive(face, 'faceValue')).mul(positive(price, 'price', true)).div(100).toFixed();
  },
  accruedInterest(instrument, quantity, date) {
    const units = positive(quantity, 'quantity', true);
    validDate(date);
    if (usesContractDayCount(instrument)) return scheduledAccrual(instrument, units, date);
    if (date < instrument.issueDate! || date >= instrument.maturityDate!) return '0';
    const calendar = calendarFor(instrument);
    const faceText = instrument.faceValue ?? '100', rateText = instrument.couponRate!;
    const quantityFactor = factor(quantity), face = factor(faceText), rate = factor(rateText);
    const exact = quantityFactor && face && rate && D.precision === 160 && D.rounding === D.ROUND_HALF_EVEN;
    // Nonstandard spellings and wider public inputs retain the original arithmetic.
    const annual = exact ? undefined : units.mul(faceText).mul(rateText);
    let day = calendar.dayCounts.get(date);
    if (!day) {
      day = { previous: calendar.dates[firstCouponAfter(calendar.dates, date) - 1] };
      if (calendar.dayCounts.size === 8) calendar.dayCounts.delete(calendar.dayCounts.keys().next().value!);
      calendar.dayCounts.set(date, day);
    }
    const convention = instrument.dayCount as Convention;
    const days = day[convention] ??= elapsedDays(day.previous, date, convention);
    const denominator = daysPerYear[convention];
    if (exact && (denominator === 365 || denominator === 360)) {
      return accrualRatio(quantityFactor.coefficient * face.coefficient * rate.coefficient * BigInt(days),
        quantityFactor.scale + face.scale + rate.scale, BigInt(denominator));
    }
    return annual!.mul(days).div(denominator).toFixed();
  },
  marketValue(instrument, quantity, price, date) {
    validDate(date);
    return this.tradePrincipal(instrument, quantity, price);
  },
};

export const nativeBondAccruedInterest = bondModule.accruedInterest;

export const originalBondMethods = Object.freeze({ ...bondModule });
