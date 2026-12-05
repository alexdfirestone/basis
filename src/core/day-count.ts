import { actualDays, daysInMonth, type ReferencePeriod } from './calendar.js';
import { D, validDate } from './money.js';

export const dayCountConventions = ['ACT/365', '30/360', 'ACT/360', 'ACT/365F', 'ACT/ACT ISDA', 'ACT/ACT ICMA', '30U/360', '30E/360'] as const;
export type DayCountConvention = typeof dayCountConventions[number];
export interface IcmaReference {
  readonly frequency: number;
  readonly referencePeriods: readonly ReferencePeriod[];
}
export interface DayCountRatio { readonly numerator: bigint; readonly denominator: bigint }
function fraction(n: bigint, d: bigint): DayCountRatio {
  let a = n, b = d;
  while (b) [a,b] = [b, a % b];
  return {numerator: n / a, denominator: d / a};
}
function add(ratio: DayCountRatio, n: bigint, d: bigint): DayCountRatio {
  return fraction(ratio.numerator * d + n * ratio.denominator, ratio.denominator * d);
}
/** US bond basis with the February month-end rule. European basis replaces
 * 31 by 30 at both endpoints and has no February alteration. */
export function thirtyDays(from: string, to: string, european: boolean): number {
  validDate(from);
  validDate(to);
  const a = new Date(from), b = new Date(to);
  const year = a.getUTCFullYear(), lastYear = b.getUTCFullYear();
  const month = a.getUTCMonth(), lastMonth = b.getUTCMonth();
  const firstFebEnd = month === 1 && a.getUTCDate() === daysInMonth(year, month);
  const lastFebEnd = lastMonth === 1 && b.getUTCDate() === daysInMonth(lastYear, lastMonth);
  const d1 = !european && firstFebEnd ? 30 : Math.min(30, a.getUTCDate());
  const d2 = !european && firstFebEnd && lastFebEnd ? 30 :
    (european || d1 === 30 ? Math.min(30, b.getUTCDate()) : b.getUTCDate());
  return 360 * (lastYear - year) + 30 * (lastMonth - month) + d2 - d1;
}
function leap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
function isda(from: string, to: string): DayCountRatio {
  const y1 = Number(from.slice(0, 4)), y2 = Number(to.slice(0, 4));
  const divisor = (y: number) => leap(y) ? 366n : 365n;
  if (y1 === y2) return fraction(BigInt(actualDays(from, to)), divisor(y1));
  const yearStart = (y: number) => y.toString().padStart(4,'0') + '-01-01';
  const first = fraction(BigInt(actualDays(from, yearStart(y1 + 1))), divisor(y1));
  const last = add(first, BigInt(actualDays(yearStart(y2), to)), divisor(y2));
  return add(last, BigInt(y2 - y1 - 1), 1n);
}
function icma(from: string, to: string, context?: IcmaReference): DayCountRatio {
  if (!context || ![1, 2, 4, 12].includes(context.frequency) || !Array.isArray(context.referencePeriods) ||
      !context.referencePeriods.length) throw new Error('ACT/ACT ICMA requires a frequency and nominal reference periods');
  let total = fraction(0n, 1n), previous: string | undefined;
  // All nominal boundaries must belong to a common roll day or a common
  // month-end grid. A clipped February boundary alone cannot reveal the roll.
  let minimumRoll = 1, maximumRoll = 31;
  for (const ref of context.referencePeriods) {
    validDate(ref.start);
    validDate(ref.end);
    const a = new Date(ref.start), b = new Date(ref.end);
    const months = 12 * (b.getUTCFullYear() - a.getUTCFullYear()) + b.getUTCMonth() - a.getUTCMonth();
    if (months !== 12 / context.frequency || (previous !== undefined && ref.start !== previous))
      throw new Error('Invalid ICMA nominal reference periods');
    for (const boundary of [a,b]) {
      const day = boundary.getUTCDate();
      minimumRoll = Math.max(minimumRoll, day);
      if (day < daysInMonth(boundary.getUTCFullYear(), boundary.getUTCMonth())) maximumRoll = Math.min(maximumRoll, day);
    }
    if (minimumRoll > maximumRoll) throw new Error('Inconsistent ICMA nominal roll day');
    previous = ref.end;
    const start = ref.start > from ? ref.start : from, end = ref.end < to ? ref.end : to;
    if (start < end) total = add(total, BigInt(actualDays(start, end)), BigInt(context.frequency * actualDays(ref.start, ref.end)));
  }
  if (context.referencePeriods[0].start > from || previous! < to) throw new Error('ICMA nominal periods must cover the accrual interval');
  return total;
}

/** Fractions follow [start, end), per ISDA 2006 4.16 and ICMA Rule 251.
 * Keep the sum rational so cash can be rounded once after multiplying by
 * quantity, face and rate, even when denominators differ inside a long stub. */
export function dayCountRatio(from: string, to: string, convention: DayCountConvention, reference?: IcmaReference): DayCountRatio {
  validDate(from);
  validDate(to);
  if (to < from) throw new Error('Invalid year fraction period');
  switch (convention) {
    case 'ACT/360': return fraction(BigInt(actualDays(from, to)), 360n);
    case 'ACT/365':
    case 'ACT/365F': return fraction(BigInt(actualDays(from, to)), 365n);
    case '30/360':
    case '30U/360':
    case '30E/360': return fraction(BigInt(thirtyDays(from, to, convention === '30E/360')), 360n);
    case 'ACT/ACT ISDA': return isda(from, to);
    case 'ACT/ACT ICMA': return icma(from, to, reference);
    default: throw new Error('Invalid argument: unsupported day-count convention');
  }
}
export function dayCountFraction(from: string, to: string, convention: DayCountConvention, reference?: IcmaReference): string {
  const {numerator, denominator} = dayCountRatio(from, to, convention, reference);
  return new D(numerator.toString()).div(denominator.toString()).toFixed();
}
