import { AccountingEngine, type EngineOptions } from '../core/engine.js';
import type { InstrumentModule, PortfolioState, ReportRow } from '../core/types.js';
import { holdingsReport } from '../reports/holdings.js';
import { accountingReport, consolidate, timeWeightedReturn, type ReturnPeriod } from '../reports/reports.js';
import { basisAdjustmentReport, disposalTaxLotReport, incomeTaxLotReport, openTaxLotReport } from '../reports/tax-lots.js';
import type { CheckpointOutcome, OutcomeRow, ScenarioAdapter, ScenarioInput, ScenarioMethod, ScenarioOutcome } from './scenario-contract.js';

export interface ScenarioAdapterOptions {
  name?: string;
  /** Complete module set supplied to the engine. Omit to use its current modules. */
  modules?: InstrumentModule[];
}

const methods: readonly ScenarioMethod[] = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'];
const identityFields = ['portfolioId', 'instrumentId', 'lotId', 'saleEventId', 'eventId', 'account', 'id'] as const;

/** Stable output order is convenient for saved witnesses; comparison is identity based. */
function sorted<T extends OutcomeRow>(rows: T[]): T[] {
  return rows.sort((a, b) => {
    for (const key of identityFields) {
      const left = String(a[key] ?? ''), right = String(b[key] ?? '');
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  });
}

// Journal amounts are already posted at 18 decimal places. Aggregate their
// exact coefficients without imposing the report implementation's precision.
function ledgerUnits(value: string): bigint {
  if (!/^-?\d+(?:\.\d{1,18})?$/.test(value)) throw new Error(`Invalid posted ledger decimal: ${value}`);
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  const units = BigInt(whole + fraction.padEnd(18, '0'));
  return value.startsWith('-') ? -units : units;
}

function ledgerText(units: bigint): string {
  const digits = (units < 0n ? -units : units).toString().padStart(19, '0');
  const fraction = digits.slice(-18).replace(/0+$/, '');
  return `${units < 0n ? '-' : ''}${digits.slice(0, -18)}${fraction ? '.' + fraction : ''}`;
}

function journalAccounts(states: Iterable<PortfolioState>): OutcomeRow[] {
  const accounts = new Map<string, { portfolioId: string; account: string; debit: bigint; credit: bigint }>();
  for (const state of states) for (const posting of state.journals) {
    const key = JSON.stringify([posting.portfolioId, posting.account]);
    let account = accounts.get(key);
    if (!account) {
      account = { portfolioId: posting.portfolioId, account: posting.account, debit: 0n, credit: 0n };
      accounts.set(key, account);
    }
    account.debit += ledgerUnits(posting.debit);
    account.credit += ledgerUnits(posting.credit);
  }
  return sorted([...accounts.values()].map(account => ({
    portfolioId: account.portfolioId, account: account.account,
    debit: ledgerText(account.debit), credit: ledgerText(account.credit),
  })));
}

function validateCheckpoints(input: ScenarioInput): void {
  if (input.version !== 1) throw new Error('Unsupported scenario input version');
  if (!methods.includes(input.method)) throw new Error('Unsupported scenario lot method');
  if (!input.checkpoints.length) throw new Error('A scenario requires at least one checkpoint');
  if (input.events.some(event => event.portfolioId === 'CONSOLIDATED')) throw new Error('CONSOLIDATED is a reserved portfolio ID');
  const ids = new Set<string>();
  let previousCount = 0, previousDate = '';
  for (const checkpoint of input.checkpoints) {
    if (!checkpoint.id || ids.has(checkpoint.id)) throw new Error('Scenario checkpoints require unique IDs');
    if (!Number.isSafeInteger(checkpoint.eventCount) || checkpoint.eventCount < previousCount || checkpoint.eventCount > input.events.length) {
      throw new Error('Scenario checkpoint eventCount must be an ordered event prefix');
    }
    if (checkpoint.asOf < previousDate) throw new Error('Scenario checkpoints require chronological report dates');
    ids.add(checkpoint.id); previousCount = checkpoint.eventCount; previousDate = checkpoint.asOf;
  }
}

/** Production implementation of the JSON-only boundary. This module deliberately
 * imports neither the scenario generator nor its independently computed outcomes.
 * Replacing the entire accounting system requires only another ScenarioAdapter.
 */
export function createScenarioAdapter(options: ScenarioAdapterOptions = {}): ScenarioAdapter {
  const modules = options.modules ? [...options.modules] : undefined;
  return {
    name: options.name ?? 'current-accounting-engine',
    evaluate(input: ScenarioInput): ScenarioOutcome {
      validateCheckpoints(input);
      // Detach caller inputs, including module-visible instruments and trade
      // events. Only contract inputs enter the implementation, never expectations.
      const instruments = structuredClone(input.instruments), events = structuredClone(input.events);
      const checkpoints = structuredClone(input.checkpoints);
      const portfolioIds = [...new Set(events.map(event => event.portfolioId))];
      const engineOptions: EngineOptions = { retainJournals: true, retainDisposals: true,
        ...(modules ? { modules } : {}),
        ...(input.method === 'POOLED_AVERAGE'
          ? { pooledAverageCostBooks: Object.fromEntries(portfolioIds.map(id => [id, instruments.map(instrument => instrument.id)])) }
          : { defaultDisposalMethod: input.method }),
      };
      const output: CheckpointOutcome[] = [];
      const rawAccounting: ReportRow[][] = [];
      for (const checkpoint of checkpoints) {
        const engine = new AccountingEngine(instruments, engineOptions);
        engine.replay(events.slice(0, checkpoint.eventCount), { asOf: checkpoint.asOf });
        const states = [...engine.states.values()];
        const accounting = accountingReport(states, engine.instruments, engine.modules, checkpoint.prices, checkpoint.asOf);
        const allAccounting = [...accounting, consolidate(accounting)];
        rawAccounting.push(allAccounting);
        output.push({
          id: checkpoint.id,
          accounting: sorted(allAccounting.map(row => {
            // This adapter admits the legacy equity/bond scalar outcome schema.
            // A nested extension cannot silently inherit its existing evidence.
            const scalar:Record<string,string>={};
            for(const [field,value] of Object.entries(row)){
              if(typeof value!=='string')throw new Error('Unsupported non-scalar scenario accounting field '+field);
              scalar[field]=value;
            }
            return scalar;
          })),
          holdings: sorted(holdingsReport(states, engine.instruments, engine.modules, checkpoint.prices, checkpoint.asOf).map(row => {
            const { cleanCostBasis, cleanMarketValue, accruedInterest, listedLots, ...rest } = row;
            if(listedLots)throw new Error('Legacy scalar scenario cannot encode listed holdings');
            return { ...rest, costBasis: cleanCostBasis, marketValue: cleanMarketValue, accruedIncome: accruedInterest };
          })),
          lots: sorted(openTaxLotReport(states, engine.instruments, engine.modules, checkpoint.prices, checkpoint.asOf).map(row => {
            const { remainingQuantity, remainingCleanCostBasis, remainingPurchasedAccrued, listedOrigin, ...rest } = row;
            if(listedOrigin)throw new Error('Legacy scalar scenario cannot encode listed lot lineage');
            return { ...rest, quantity: remainingQuantity, cost: remainingCleanCostBasis, accruedCost: remainingPurchasedAccrued };
          })),
          disposals: sorted(disposalTaxLotReport(states).map(row => ({
            portfolioId: row.portfolioId, instrumentId: row.instrumentId, lotId: row.lotId, saleEventId: row.saleEventId,
            quantity: row.quantity, cost: row.cost, proceeds: row.proceeds, accruedCost: row.accruedCost,
            accruedProceeds: row.accruedProceeds, fees: row.fees, realizedPnl: row.realizedPnl,
            earnedInterest: row.earnedInterest, acquisitionFees: row.acquisitionFees,
          }))),
          income: sorted(incomeTaxLotReport(states).map(row => ({
            portfolioId: row.portfolioId, instrumentId: row.instrumentId, lotId: row.lotId, eventId: row.eventId,
            grossAmount: row.grossAmount, recoveredAccrued: row.recoveredAccrued, earnedIncome: row.earnedIncome,
          }))),
          basis: sorted(basisAdjustmentReport(states).map(row => ({
            portfolioId: row.portfolioId, instrumentId: row.instrumentId, lotId: row.lotId, eventId: row.eventId,
            oldCost: row.oldCost, newCost: row.newCost, adjustment: row.adjustment,
          }))),
          journalAccounts: journalAccounts(states),
        });
      }
      const performance: ScenarioOutcome['performance'] = [];
      if (checkpoints.length > 1) for (const portfolioId of [...portfolioIds, 'CONSOLIDATED'].sort()) {
        const periods: ReturnPeriod[] = [];
        for (let index = 1; index < checkpoints.length; index++) {
          const previous = rawAccounting[index - 1].find(row => row.portfolioId === portfolioId);
          const current = rawAccounting[index].find(row => row.portfolioId === portfolioId);
          if (!previous || !current) throw new Error(`Portfolio ${portfolioId} must exist at every performance checkpoint`);
          const flow = portfolioId === 'CONSOLIDATED'
            ? ledgerText(Object.values(checkpoints[index].externalFlows).reduce((sum, value) => sum + ledgerUnits(value), 0n))
            : checkpoints[index].externalFlows[portfolioId] ?? '0';
          periods.push({ openingNav: previous.nav, closingNav: current.nav, externalFlowAtEnd: flow });
        }
        performance.push({ portfolioId, twr: timeWeightedReturn(periods) });
      }
      return { checkpoints: output, performance };
    },
  };
}

export const currentScenarioAdapter = createScenarioAdapter();
