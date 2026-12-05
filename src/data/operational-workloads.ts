import { D, validDate } from '../core/money.js';
import type { AccountingEvent, Instrument } from '../core/types.js';

export const OPERATIONAL_FAMILIES = ['daily-bulk', 'small-batches', 'retry-bursts', 'late-corrections', 'mixed-queries'] as const;
export type OperationalFamily = typeof OPERATIONAL_FAMILIES[number];
export type OperationalSize = 'small' | 'medium';
export type OperationalReportKind = 'accounting' | 'holdings' | 'tax-lots';
export interface OperationalConfig {
  family: OperationalFamily; size: OperationalSize; seed: number; transactions: number;
  portfolios: number; instruments: number; holdingsPerPortfolio: number;
}
export interface OperationalBatch {
  from: number; to: number; effectiveDate: string; retry: boolean; query?: OperationalReportKind;
}
export interface OperationalPlan {
  family: OperationalFamily; batches: OperationalBatch[]; corrections: AccountingEvent[];
  knownAtBefore: string; knownAtAfter: string; expectedCorrectionCashReduction: string;
  originalEvents: number; originalTrades: number; attemptedEvents: number;
  correctionFraction: number; batchLimit: number;
}
export function operationalConfig(family: OperationalFamily, size: OperationalSize, overrides: Partial<Pick<OperationalConfig, 'seed'|'transactions'|'portfolios'|'instruments'|'holdingsPerPortfolio'>> = {}): OperationalConfig {
  if (!OPERATIONAL_FAMILIES.includes(family) || !['small', 'medium'].includes(size)) throw new Error('Unknown operational family or size');
  if (Object.keys(overrides).some(key => !['seed', 'transactions', 'portfolios', 'instruments', 'holdingsPerPortfolio'].includes(key))) throw new Error('Unknown operational override');
  const config: OperationalConfig = { family, size, seed: 19427,
    ...(size === 'small' ? { transactions: 5_000, portfolios: 10, instruments: 100, holdingsPerPortfolio: 10 }
      : { transactions: 50_000, portfolios: 50, instruments: 500, holdingsPerPortfolio: 20 }), ...overrides };
  for (const key of ['transactions', 'portfolios', 'instruments', 'holdingsPerPortfolio'] as const)
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`Invalid operational ${key}`);
  if (!Number.isSafeInteger(config.seed) || config.seed < 0 || config.seed > 0xffffffff || config.holdingsPerPortfolio > config.instruments || config.portfolios * config.holdingsPerPortfolio > config.transactions)
    throw new Error('Invalid operational seed or opening-book capacity');
  return config;
}

/** An immutable operation plan over the same underlying book. Batch boundaries preserve
 * economic order; read checkpoints occur only after complete dates, including coupon events. */
export function planOperationalWorkload(family: OperationalFamily, events: AccountingEvent[], instruments: Instrument[], asOf: string): OperationalPlan {
  if (!OPERATIONAL_FAMILIES.includes(family)) throw new Error('Unknown operational family');
  validDate(asOf);
  if (!events.length) throw new Error('An operational book needs source events');
  const ids = new Set<string>(); let previousDate = '', latestRecorded = -Infinity;
  for (const event of events) {
    validDate(event.effectiveDate);
    const recorded = Date.parse(event.recordedAt);
    if (!event.id || ids.has(event.id) || event.supersedes || event.effectiveDate < previousDate || event.effectiveDate > asOf || !Number.isFinite(recorded))
      throw new Error('Base operational events must be unique, uncorrected, valid and economically ordered through asOf');
    ids.add(event.id); previousDate = event.effectiveDate; latestRecorded = Math.max(latestRecorded, recorded);
  }
  const batchLimit = family === 'small-batches' ? 16 : family === 'mixed-queries' || family === 'retry-bursts' ? 256 : 1_000;
  const batches: OperationalBatch[] = [], dayEnds: number[] = [];
  for (let from = 0; from < events.length;) {
    let end = from + 1;
    while (end < events.length && events[end].effectiveDate === events[from].effectiveDate) end++;
    for (let start = from; start < end; start += batchLimit) {
      batches.push({ from: start, to: Math.min(start + batchLimit, end), effectiveDate: events[from].effectiveDate,
        retry: family === 'retry-bursts' && batches.length % 3 === 2 });
    }
    dayEnds.push(batches.length - 1); from = end;
  }
  if (family === 'mixed-queries') {
    const kinds: OperationalReportKind[] = ['accounting', 'holdings', 'tax-lots'];
    // No arbitrary mid-date snapshot: an income date can contain many portfolio entitlements.
    for (let index = 0; index < kinds.length; index++) {
      const day = dayEnds[Math.min(dayEnds.length - 1, Math.floor((index + 1) * dayEnds.length / 4))];
      if (batches[day].query === undefined) batches[day].query = kinds[index];
    }
  }
  const knownAtBefore = new Date(latestRecorded).toISOString();
  const knownAtAfter = new Date(latestRecorded + 86_400_000).toISOString();
  const equityIds = new Set(instruments.filter(instrument => instrument.assetClass === 'equity').map(instrument => instrument.id));
  const originalTrades = events.filter(event => event.type === 'BUY' || event.type === 'SELL').length;
  const eligible = events.filter(event => event.type === 'BUY' && equityIds.has(event.instrumentId!));
  const wanted = family === 'late-corrections' ? Math.min(1_000, Math.max(1, Math.ceil(originalTrades * .005))) : 0;
  if (wanted && !eligible.length) throw new Error('Price-correction workload needs an equity purchase');
  const selected = eligible.slice(0, wanted);
  let reduction = new D(0);
  const corrections = selected.map((event, index): AccountingEvent => {
    const id = `operational-correction-${index}-${event.id}`;
    if (ids.has(id)) throw new Error('Operational correction ID collides with source');
    reduction = reduction.add(new D(event.quantity!).mul('.01'));
    return { ...event, id, supersedes: event.id, price: new D(event.price!).add('.01').toFixed(), recordedAt: knownAtAfter };
  });
  return { family, batches, corrections, knownAtBefore, knownAtAfter, expectedCorrectionCashReduction: reduction.toFixed(),
    originalEvents: events.length, originalTrades, attemptedEvents: events.length + corrections.length + batches.reduce((sum, batch) => sum + (batch.retry ? batch.to - batch.from : 0), 0),
    correctionFraction: originalTrades ? corrections.length / originalTrades : 0, batchLimit };
}
