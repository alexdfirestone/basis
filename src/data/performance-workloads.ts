import { Decimal } from 'decimal.js';
import type { CashFlow, ReturnPeriod } from '../reports/reports.js';

const Wide = Decimal.clone({precision: 72});
export const performanceSizes = {
  small: {books: 6, periods: 24, flows: 8},
  medium: {books: 300, periods: 120, flows: 36},
  large: {books: 10_000, periods: 252, flows: 96},
} as const;
export type PerformanceSize = keyof typeof performanceSizes;
export const performanceShapes = ['daily-balanced', 'monthly-flows', 'daily-drawdown'] as const;
const dayMs = 86_400_000;
const iso = (day: number) => new Date(day).toISOString().slice(0, 10);

export function* performanceBooks(size: PerformanceSize, seed = 419) {
  if (!Object.hasOwn(performanceSizes, size) || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('Invalid performance size or unsigned 32-bit seed');
  }
  const spec = performanceSizes[size];
  for (let book = 0; book < spec.books; book++) {
    let state = (seed + Math.imul(book + 1, 2654435761)) >>> 0;
    function integer(limit: number) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor(state / 4294967296 * limit);
    }
    const shape = performanceShapes[book % performanceShapes.length];
    const monthly = shape === 'monthly-flows';
    const periods: ReturnPeriod[] = [];
    const valuationDates: string[] = [];
    let nav = new Wide(100_000 + integer(5_000_000));
    let growth = new Wide(1);
    let day = Date.UTC(2000 + book % 4, 0, 1);
    for (let p = 0; p < spec.periods; p++) {
      if (monthly) day = Date.UTC(2000 + book % 4, p + 1, 0);
      else {
        do { day += dayMs; } while ([0, 6].includes(new Date(day).getUTCDay()));
      }
      valuationDates.push(iso(day));
      let basisPoints = monthly ? integer(801) - 350 : integer(161) - 75;
      if (shape === 'daily-drawdown') {
        const phase = p % 42;
        basisPoints += phase < 4 ? -350 : phase < 12 ? 140 : 0;
      }
      const factor = new Wide(1).plus(new Wide(basisPoints).div(10_000));
      const beforeFlow = nav.times(factor);
      const flow = monthly || p % 11 === 0
        ? beforeFlow.times((p % 2 ? -1 : 1) * (1 + integer(monthly ? 15 : 3))).div(100).toDecimalPlaces(2)
        : new Wide(0);
      const close = beforeFlow.plus(flow).toDecimalPlaces(30);
      periods.push({openingNav: nav.toFixed(), closingNav: close.toFixed(), externalFlowAtEnd: flow.toFixed()});
      nav = close;
      growth = growth.times(factor);
    }

    // Separate investor illustration. Accumulate irregular contributions forward
    // to terminal liquidation at a prescribed annual effective rate (ACT/365).
    const annualRate = [-0.035, 0, 0.0725, 0.135][book % 4];
    const flows: CashFlow[] = [];
    day = Date.UTC(1998 + book % 5, 0, 2);
    let balance = 0;
    for (let i = 0; i < spec.flows; i++) {
      const gap = i ? 7 + integer(140) : 0;
      day += gap * dayMs;
      balance *= (1 + annualRate) ** (gap / 365);
      const amount = i === spec.flows - 1 ? balance : -(i === 0 ? 250000 : 500 + integer(25000));
      flows.push({date: iso(day), amount});
      balance -= amount;
    }
    yield {id: book, shape, periods, valuationDates, expectedTwr: growth.minus(1).toFixed(), flows, annualRate};
  }
}
