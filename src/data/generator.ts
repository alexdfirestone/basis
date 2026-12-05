import type { AccountingEvent, Dataset, Instrument } from '../core/types.js';
import { loadSeed } from './seed.js';

export interface GeneratorOptions { transactions: number; portfolios: number; instruments: number; seed?: number; bondFraction?: number; seedPath?: string }
export const workloadProfiles = {
  development: { transactions: 10_000, portfolios: 10, instruments: 100, seed: 42 },
  smaller: { transactions: 1_000_000, portfolios: 100, instruments: 10_000, seed: 42 },
  large: { transactions: 10_000_000, portfolios: 1_000, instruments: 100_000, seed: 42 },
} satisfies Record<string, GeneratorOptions>;
export const BENCHMARK_AS_OF = '2025-12-31';

function validate(o: GeneratorOptions) {
  for (const key of ['transactions','portfolios','instruments'] as const) if (!Number.isSafeInteger(o[key]) || o[key] < (key === 'transactions' ? 0 : 1)) throw new Error(`Invalid ${key}`);
  if (o.bondFraction !== undefined && (!Number.isFinite(o.bondFraction) || o.bondFraction < 0 || o.bondFraction > 1)) throw new Error('Invalid bondFraction');
  if (o.seed !== undefined && !Number.isSafeInteger(o.seed)) throw new Error('Invalid seed');
}
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state += 0x6D2B79F5; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

export function generateInstruments(options: GeneratorOptions): Instrument[] {
  validate(options);
  const holdings = loadSeed(options.seedPath).holdings;
  const bonds = Math.round(options.instruments * (options.bondFraction ?? 0.3));
  return Array.from({ length: options.instruments }, (_, index): Instrument => {
    const bond = index >= options.instruments - bonds;
    return bond ? { id: `B${index}`, name: `Synthetic fixed-rate bond ${index}`, assetClass: 'bond', currency: 'USD', faceValue: '100', couponRate: '0.05', couponFrequency: 2, issueDate: '2025-07-01', maturityDate: '2030-07-01', dayCount: index % 2 ? 'ACT/365' : '30/360' }
      : { id: `E${index}`, name: `${holdings[index % holdings.length].name} / synthetic ${index}`, assetClass: 'equity', currency: 'USD' };
  });
}
export function generatePrices(instruments: Instrument[]): Record<string, string> {
  return Object.fromEntries(instruments.map((instrument, index) => [instrument.id, instrument.assetClass === 'bond' ? (98 + index % 5).toFixed(2) : (20 + index % 480).toFixed(2)]));
}

// Weekday-only synthetic calendar, deliberately not an exchange holiday calendar.
const dates: string[] = [];
for (let day = Date.parse('2025-10-01'); day <= Date.parse('2025-12-31'); day += 86_400_000) {
  const d = new Date(day); if (![0,6].includes(d.getUTCDay())) dates.push(d.toISOString().slice(0,10));
}

/** Streams in economic order. Transactions counts BUY/SELL, not funding or settlement events.
 * State is O(touched positions + one trading day's settlements), not O(all events).
 */
export function* generateEvents(options: GeneratorOptions): Generator<AccountingEvent> {
  validate(options);
  const instruments = generateInstruments(options);
  const prices = generatePrices(instruments);
  const holdings = loadSeed(options.seedPath).holdings;
  const rng = seededRandom(options.seed ?? 42);
  const equityCount = instruments.filter(i => i.assetClass === 'equity').length;
  const cdf: number[] = []; let sum = 0;
  for (const holding of holdings) { sum += holding.weight; cdf.push(sum); }
  const balances = new Map<string, number>();
  const funding = (BigInt(Math.ceil(options.transactions / options.portfolios)) * 250_000n + 1_000_000n).toString();
  const stamp = (date: string) => `${date}T00:00:00.000Z`;
  for (let p = 0; p < options.portfolios; p++) yield { id: `fund-${p}`, portfolioId: `P${p}`, type: 'DEPOSIT', amount: funding, effectiveDate: dates[0], recordedAt: stamp(dates[0]) };
  let pending: AccountingEvent[] = [];
  let previousDay = 0;
  const tradingDays = dates.length - 1;
  for (let trade = 0; trade < options.transactions; trade++) {
    const day = Math.floor(trade / Math.max(options.transactions,1) * tradingDays);
    if (day !== previousDay) { yield* pending; pending = []; previousDay = day; }
    let index: number;
    if (trade < instruments.length) index = trade; // exercise every requested instrument when volume permits
    else if (equityCount && rng() < equityCount / instruments.length) {
      const sample = rng() * sum;
      let lo = 0, hi = cdf.length - 1;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (sample <= cdf[mid]) hi = mid; else lo = mid + 1; }
      const copies = Math.ceil(equityCount / holdings.length);
      index = (lo + Math.floor(rng() * copies) * holdings.length) % equityCount;
    } else index = equityCount < instruments.length ? equityCount + Math.floor(rng() * (instruments.length - equityCount)) : Math.floor(rng() * equityCount);
    const instrument = instruments[index];
    const portfolioId = `P${trade % options.portfolios}`;
    const key = `${portfolioId}:${instrument.id}`;
    const held = balances.get(key) ?? 0;
    const sell = held > 0 && rng() < 0.35;
    const quantity = sell ? Math.min(held, 1 + Math.floor(rng() * 100)) : 1 + Math.floor(rng() * 100);
    balances.set(key, held + (sell ? -quantity : quantity));
    const date = dates[day];
    const settlementDate = dates[day + 1];
    const id = `trade-${trade}`;
    yield { id, portfolioId, instrumentId: instrument.id, type: sell ? 'SELL' : 'BUY', quantity: String(quantity), price: (Number(prices[instrument.id]) * (0.98 + rng() * 0.04)).toFixed(4), fee: '0.01', effectiveDate: date, settlementDate, recordedAt: stamp(date) };
    pending.push({ id: `settle-${trade}`, portfolioId, type: 'SETTLE', tradeId: id, effectiveDate: settlementDate, recordedAt: stamp(settlementDate) });
  }
  yield* pending;
}

export function generateDataset(options: GeneratorOptions): Dataset {
  const instruments = generateInstruments(options);
  return { instruments, events: [...generateEvents(options)], prices: generatePrices(instruments), asOf: BENCHMARK_AS_OF };
}
