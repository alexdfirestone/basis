import { positive, validDate } from '../../core/money.js';
import type { InstrumentModule } from '../../core/types.js';
import { bondModule, couponDates, dayCountParts, usesContractDayCount } from '../../instruments/bond.js';

const maxCalendars = 256;
const maxValuationDates = 8;

interface Fractions {
  previousCoupon: string;
  actual?: ReturnType<typeof dayCountParts>;
  thirty?: ReturnType<typeof dayCountParts>;
}

interface Calendar {
  dates: string[];
  fractions: Map<string, Fractions>;
}

function previousCoupon(dates: readonly string[], date: string): string {
  let lo = 0;
  let hi = dates.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (dates[middle] <= date) lo = middle + 1;
    else hi = middle;
  }
  return dates[lo - 1];
}

/** Each cache stores a fixed number of entries and evicts in insertion order. */
function insert<V>(cache: Map<string, V>, key: string, value: V, limit: number): void {
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

export function createCandidate(): InstrumentModule {
  const calendars = new Map<string, Calendar>();
  let lastValidDate: string | undefined;
  return {
    ...bondModule,
    accruedInterest(instrument, quantity, date) {
      if (usesContractDayCount(instrument)) return bondModule.accruedInterest(instrument, quantity, date);
      const units = positive(quantity, 'quantity', true);
      // Reporting many positions on one date only needs one successful date validation.
      if (lastValidDate === undefined || date !== lastValidDate) {
        validDate(date);
        lastValidDate = date;
      }
      if (date < instrument.issueDate! || date >= instrument.maturityDate!) return '0';

      const key = JSON.stringify([instrument.issueDate, instrument.maturityDate, instrument.couponFrequency]);
      let calendar = calendars.get(key);
      if (!calendar) {
        calendar = { dates: couponDates(instrument), fractions: new Map() };
        insert(calendars, key, calendar, maxCalendars);
      }
      const principalTimesRate = units
        .mul(instrument.faceValue ?? '100').mul(instrument.couponRate!);
      let day = calendar.fractions.get(date);
      if (!day) {
        day = { previousCoupon: previousCoupon(calendar.dates, date) };
        insert(calendar.fractions, date, day, maxValuationDates);
      }
      const convention = instrument.dayCount === 'ACT/365' ? 'actual' : 'thirty';
      const parts = day[convention] ??= dayCountParts(day.previousCoupon, date, instrument.dayCount);
      return principalTimesRate.mul(parts.numerator).div(parts.denominator).toFixed();
    },
  };
}
