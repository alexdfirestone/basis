import { D } from '../core/money.js';
import type { Instrument, InstrumentModule } from '../core/types.js';
import { nativeBondAccruedInterest, couponSchedule, dayCountParts, firstCouponAfter } from '../instruments/bond.js';
import { AllocationDecimal } from './allocation-decimal.js';

const powers = Array.from({length: 37}, (_, i) => 10n ** BigInt(i));
function boundedFactor(text: string | undefined) {
  if (typeof text !== 'string' || text.length > 49 || !/^\d{1,30}(?:\.\d{1,18})?$/.test(text)) return undefined;
  const point = text.indexOf('.');
  return point < 0 ? { coefficient: BigInt(text), scale: 0 }
    : { coefficient: BigInt(text.slice(0, point) + text.slice(point + 1)), scale: text.length - point - 1 };
}

/** Floor each nonfinal built-in bond lot's own accrual to 18 places. */
export function prepareLotAccrual(instrument: Instrument, module: InstrumentModule, asOf: string) {
  if (instrument.schedule !== undefined || module.accruedInterest !== nativeBondAccruedInterest || instrument.assetClass !== 'bond' ||
      D.precision !== 160 || D.rounding !== D.ROUND_HALF_EVEN ||
      (instrument.dayCount !== 'ACT/365' && instrument.dayCount !== '30/360') ||
      !instrument.issueDate || !instrument.maturityDate || asOf < instrument.issueDate || asOf >= instrument.maturityDate) return undefined;
  const face = boundedFactor(instrument.faceValue ?? '100'), rate = boundedFactor(instrument.couponRate);
  if (!face || !rate) return undefined;
  // A prior custom callback may have changed these terms since accounting.
  // When eager preparation fails, retain the module's original error order:
  // each lot date is checked before any required nonfinal lot valuation.
  let days: ReturnType<typeof dayCountParts>;
  try {
    const dates = couponSchedule(instrument);
    const previous = dates[firstCouponAfter(dates, asOf) - 1];
    days = dayCountParts(previous, asOf, instrument.dayCount);
  } catch {
    return undefined;
  }
  const numerator = face.coefficient * rate.coefficient * BigInt(days.numerator) * powers[18];
  const denominator = BigInt(days.denominator) * powers[face.scale + rate.scale];
  return (quantity: string) => {
    const units = boundedFactor(quantity);
    if (!units) return undefined;
    // Before flooring, the exact amount has magnitude < 2e90 and denominator
    // at most 365 * 10^54. If it differs from an 18-place boundary, that
    // difference is >= 1/(365 * 10^54), even after placing the two expressions
    // over a common denominator. A 160-digit rounding error is at most 5e-70.
    // Thus the module's full-precision division and this exact rational always
    // fall on the same side of the boundary. A terminating boundary is exact.
    const coefficient = numerator * units.coefficient / (denominator * powers[units.scale]);
    return new AllocationDecimal(coefficient.toString() + 'e-18');
  };
}
