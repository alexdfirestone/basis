import { positive, validDate } from '../../core/money.js';
import type { Instrument, InstrumentModule } from '../../core/types.js';
import { bondModule, couponDates, dayCountParts, usesContractDayCount } from '../../instruments/bond.js';

const scheduleLimit = 256;

interface Schedule {
  dates: string[];
  recentlyUsed?: { date: string; convention: Instrument['dayCount'] } & ReturnType<typeof dayCountParts>;
}

function previousCoupon(dates: string[], date: string): string {
  let low = 0;
  let high = dates.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (dates[middle] <= date) low = middle + 1;
    else high = middle;
  }
  return dates[low - 1];
}

export function createCandidate(): InstrumentModule {
  const schedules = new Map<string, Schedule>();
  return {
    ...bondModule,
    accruedInterest(instrument, quantity, date) {
      if (usesContractDayCount(instrument)) return bondModule.accruedInterest(instrument, quantity, date);
      const units = positive(quantity, 'quantity', true);
      validDate(date);
      if (date < instrument.issueDate! || date >= instrument.maturityDate!) return '0';

      // Calendar identity follows the terms, including when an instrument is edited.
      const key = JSON.stringify([instrument.issueDate, instrument.maturityDate, instrument.couponFrequency]);
      let schedule = schedules.get(key);
      if (!schedule) {
        schedule = { dates: couponDates(instrument) };
        if (schedules.size >= scheduleLimit) schedules.delete(schedules.keys().next().value!);
        schedules.set(key, schedule);
      }
      const principalTimesRate = units
        .mul(instrument.faceValue ?? '100').mul(instrument.couponRate!);
      const recent = schedule.recentlyUsed;
      if (recent && recent.date === date && recent.convention === instrument.dayCount) {
        return principalTimesRate.mul(recent.numerator).div(recent.denominator).toFixed();
      }
      const previous = previousCoupon(schedule.dates, date);
      const parts = dayCountParts(previous, date, instrument.dayCount);
      schedule.recentlyUsed = { date, convention: instrument.dayCount, ...parts };
      return principalTimesRate.mul(parts.numerator).div(parts.denominator).toFixed();
    },
  };
}

export const bondCandidate = createCandidate();
