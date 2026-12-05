export const WORKLOAD_SHAPES = ['concentrated-active', 'broad-index', 'sma-many-accounts', 'high-turnover', 'bond-income-ladder', 'mixed-balanced', 'deep-tax-lots', 'quarter-end-burst'] as const;
export const WORKLOAD_SIZES = ['small', 'medium', 'large'] as const;
export type WorkloadShape = typeof WORKLOAD_SHAPES[number];
export type WorkloadSize = typeof WORKLOAD_SIZES[number];
export type WorkloadMethod = 'FIFO' | 'LIFO' | 'HIFO' | 'LOFO' | 'SPECIFIC' | 'POOLED_AVERAGE';
export interface WorkloadDimensions { transactions: number; portfolios: number; instruments: number; holdingsPerPortfolio: number }
export interface WorkloadConfig extends WorkloadDimensions { shape: WorkloadShape; size: WorkloadSize; seed: number; method: WorkloadMethod; startDate: string; asOf: '2025-12-31' }
export interface WorkloadProfile {
  description: string; seedFile: string; bondFraction: number; startDate: string;
  saleProbability: number; quarterlyDividends: boolean; monthlyFlows: boolean;
  sizes: Record<WorkloadSize, WorkloadDimensions>;
}
const dim = (transactions: number, portfolios: number, instruments: number, holdingsPerPortfolio: number): WorkloadDimensions => ({ transactions, portfolios, instruments, holdingsPerPortfolio });
const brk = 'data/berkshire-2025q3-seed.json', ivv = 'data/ivv-2026-11-27-seed.json';
export const WORKLOAD_PROFILES: Record<WorkloadShape, WorkloadProfile> = {
  'concentrated-active': { description: 'Unequal active equity books with concentrated source-weighted holdings and activity.', seedFile: brk, bondFraction: 0, startDate: '2025-01-02', saleProbability: .32, quarterlyDividends: true, monthlyFlows: false,
    sizes: { small: dim(10000,8,80,20), medium: dim(100000,40,200,25), large: dim(1000000,200,1000,30) } },
  'broad-index': { description: 'Broad overlapping equity models, low ordinary activity and quarterly rebalance waves.', seedFile: ivv, bondFraction: 0, startDate: '2025-01-02', saleProbability: .18, quarterlyDividends: true, monthlyFlows: false,
    sizes: { small: dim(10000,4,505,505), medium: dim(100000,40,1010,505), large: dim(1000000,200,5050,505) } },
  'sma-many-accounts': { description: 'Many small overlapping model accounts, fractional quantities, uneven account sizes and periodic flows.', seedFile: ivv, bondFraction: 0, startDate: '2024-01-02', saleProbability: .30, quarterlyDividends: true, monthlyFlows: true,
    sizes: { small: dim(10000,200,150,20), medium: dim(100000,2000,300,20), large: dim(1000000,20000,1000,20) } },
  'high-turnover': { description: 'Hot-account trading with paired purchases and sales, frequent round trips and shallow surviving lots.', seedFile: ivv, bondFraction: 0, startDate: '2025-10-01', saleProbability: .5, quarterlyDividends: false, monthlyFlows: false,
    sizes: { small: dim(10000,8,50,8), medium: dim(100000,40,200,10), large: dim(1000000,200,500,12) } },
  'bond-income-ladder': { description: 'Staggered semiannual bond coupons and maturities; income, accrued interest and retained history dominate reports.', seedFile: brk, bondFraction: 1, startDate: '2025-01-02', saleProbability: .22, quarterlyDividends: false, monthlyFlows: false,
    sizes: { small: dim(10000,8,120,30), medium: dim(100000,50,1000,80), large: dim(500000,200,5000,100) } },
  'mixed-balanced': { description: 'Overlapping equity and fixed-bond books with cash flows, dividends, staggered coupons and partial disposals.', seedFile: ivv, bondFraction: .4, startDate: '2025-01-02', saleProbability: .35, quarterlyDividends: true, monthlyFlows: true,
    sizes: { small: dim(10000,10,150,30), medium: dim(100000,100,1500,60), large: dim(1000000,500,10000,100) } },
  'deep-tax-lots': { description: 'Three-year accumulated acquisitions in few positions; small partial sales leave deep tax-lot inventories.', seedFile: brk, bondFraction: 0, startDate: '2023-01-03', saleProbability: .08, quarterlyDividends: true, monthlyFlows: true,
    sizes: { small: dim(10000,2,8,4), medium: dim(100000,4,16,4), large: dim(500000,10,40,4) } },
  'quarter-end-burst': { description: 'Concentrated December rebalance traffic and explicit unsettled year-end receivables/payables.', seedFile: ivv, bondFraction: 0, startDate: '2025-01-02', saleProbability: .4, quarterlyDividends: true, monthlyFlows: false,
    sizes: { small: dim(10000,20,200,30), medium: dim(100000,200,2000,40), large: dim(1000000,1000,10000,60) } },
};
export type WorkloadOverrides = Partial<WorkloadDimensions & { seed: number; method: WorkloadMethod }>;
export function resolveWorkload(shape: WorkloadShape, size: WorkloadSize, overrides: WorkloadOverrides = {}): WorkloadConfig {
  if (!WORKLOAD_SHAPES.includes(shape) || !WORKLOAD_SIZES.includes(size)) throw new Error('Unknown workload shape or size');
  const allowed = new Set(['transactions','portfolios','instruments','holdingsPerPortfolio','seed','method']);
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key => !allowed.has(key))) throw new Error('Unknown workload override');
  const p = WORKLOAD_PROFILES[shape];
  const config: WorkloadConfig = { shape, size, ...p.sizes[size], seed: 7319, method: 'FIFO', ...overrides, startDate: p.startDate, asOf: '2025-12-31' };
  for (const key of ['transactions','portfolios','instruments','holdingsPerPortfolio'] as const) if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`Invalid workload ${key}`);
  if (!Number.isSafeInteger(config.seed) || config.seed < 0 || config.seed > 0xffffffff) throw new Error('Workload seed must be a uint32');
  if (!['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'].includes(config.method)) throw new Error('Invalid workload method');
  if (config.holdingsPerPortfolio > config.instruments) throw new Error('Holdings per portfolio exceed instrument universe');
  if (!Number.isSafeInteger(config.portfolios * config.holdingsPerPortfolio) || config.transactions < config.portfolios * config.holdingsPerPortfolio) throw new Error('Trade budget must cover the maximum opening book');
  if (config.transactions > 10000000 || config.portfolios > 100000 || config.instruments > 1000000) throw new Error('Workload exceeds supported research generation bounds');
  return Object.freeze(config);
}
