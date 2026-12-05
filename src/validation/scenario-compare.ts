import type { ScenarioOutcome } from './scenario-contract.js';

export interface OutcomeMismatch { path: string; expected: unknown; actual: unknown }
export interface OutcomeComparison { passed: boolean; checks: number; failures: OutcomeMismatch[] }
const identities = ['portfolioId', 'instrumentId', 'lotId', 'saleEventId', 'eventId', 'account', 'id'] as const;
const decimalFields = new Set([
  'cash', 'receivable', 'payable', 'contributedCapital', 'marketValue', 'accruedIncome', 'costBasis',
  'unrealizedPnl', 'realizedPnl', 'income', 'fees', 'nav', 'quantity', 'cleanCostBasis', 'cleanMarketValue',
  'accruedInterest', 'dirtyMarketValue', 'recognizedIncome', 'portfolioNav', 'navWeight', 'cost',
  'accruedCost', 'remainingAcquisitionFees', 'proceeds', 'accruedProceeds', 'earnedInterest', 'acquisitionFees',
  'originalQuantity', 'originalCost', 'originalAccruedCost', 'originalAcquisitionFees', 'grossAmount',
  'recoveredAccrued', 'earnedIncome', 'oldCost', 'newCost', 'adjustment', 'balance', 'debit', 'credit',
  'remainingQuantity', 'remainingCleanCostBasis', 'remainingPurchasedAccrued', 'unitCleanCostBasis',
  'accruedMarketValue', 'unrealizedCleanPnl', 'unreceivedEarnedInterest', 'originalCleanCostBasis',
  'originalPurchasedAccrued', 'twr',
]);
// Only unrounded report calculations may differ in their insignificant tail.
// Every ledger amount and quantity remains exact, including a 1e-18 difference.
const reportFractions = new Set(['accruedIncome', 'accruedInterest', 'accruedMarketValue', 'unreceivedEarnedInterest',
  'dirtyMarketValue', 'nav', 'portfolioNav', 'navWeight', 'unitCleanCostBasis', 'marketValue',
  'cleanMarketValue', 'unrealizedPnl', 'unrealizedCleanPnl']);
function rational(value: unknown): [bigint, bigint] | undefined {
  if (typeof value !== 'string' || value.length > 1024 || !/^-?\d+(?:\.\d+)?$/.test(value)) return undefined;
  const negative = value.startsWith('-'), [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  return [(negative ? -1n : 1n) * BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
}
function abs(value: bigint) { return value < 0n ? -value : value; }

/** Closed-schema, identity-aware comparison of black-box financial outcomes.
 * Array order is not an accounting contract. Missing/extra/duplicate identities
 * and fields fail even where aggregate totals happen to agree. */
export function compareScenarioOutcomes(expected: ScenarioOutcome, actual: unknown): OutcomeComparison {
  const result: OutcomeComparison = { passed: true, checks: 0, failures: [] };
  const check = (condition: boolean, path: string, want: unknown, got: unknown) => {
    result.checks++;
    if (!condition) { result.passed = false; if (result.failures.length < 100) result.failures.push({ path, expected: want, actual: got ?? null }); }
  };
  const walk = (want: unknown, got: unknown, path: string, field = ''): void => {
    if (Array.isArray(want)) {
      check(Array.isArray(got), path, 'array', typeof got);
      if (!Array.isArray(got)) return;
      check(want.length === got.length, path + '.length', want.length, got.length);
      const rows = (values: unknown[], side: string) => {
        const map = new Map<string, unknown>();
        for (const [index, value] of values.entries()) {
          if (value === null || typeof value !== 'object' || Array.isArray(value)) { check(false, `${path}.${side}[${index}]`, 'object row', value); continue; }
          const row = value as Record<string, unknown>;
          const keys = identities.filter(key => Object.hasOwn(row, key));
          const identity = JSON.stringify(keys.map(key => [key, row[key]]));
          check(keys.length > 0 && keys.every(key => typeof row[key] === 'string'), `${path}.${side}[${index}].identity`, 'string identity fields', identity);
          check(!map.has(identity), `${path}.${side}[${index}].duplicate`, 'unique row identity', identity);
          map.set(identity, row);
        }
        return map;
      };
      const left = rows(want, 'expected'), right = rows(got, 'actual');
      for (const [key, value] of left) {
        check(right.has(key), `${path}[${key}]`, 'present', right.has(key) ? 'present' : 'missing');
        if (right.has(key)) walk(value, right.get(key), `${path}[${key}]`);
      }
      for (const key of right.keys()) if (!left.has(key)) check(false, `${path}[${key}]`, 'absent', 'unexpected row');
      return;
    }
    if (want !== null && typeof want === 'object') {
      check(got !== null && typeof got === 'object' && !Array.isArray(got), path, 'object', got);
      if (got === null || typeof got !== 'object' || Array.isArray(got)) return;
      const left = want as Record<string, unknown>, right = got as Record<string, unknown>;
      check(JSON.stringify(Object.keys(left).sort()) === JSON.stringify(Object.keys(right).sort()), path + '.fields', Object.keys(left).sort(), Object.keys(right).sort());
      for (const key of Object.keys(left)) walk(left[key], right[key], path + '.' + key, key);
      return;
    }
    if (typeof want === 'string' && decimalFields.has(field)) {
      const w = rational(want), g = rational(got);
      check(!!w && !!g, path + '.decimal', 'plain finite decimal string', got);
      if (!w || !g) return;
      const difference = abs(w[0] * g[1] - g[0] * w[1]);
      if (field === 'twr' || reportFractions.has(field)) {
        const digits = field === 'twr' ? 28 : 130;
        const scale = abs(w[0]) > w[1] ? abs(w[0]) : w[1];
        check(difference * 10n ** BigInt(digits) <= scale * g[1], path, want, got);
      } else check(difference === 0n, path, want, got);
      return;
    }
    check(Object.is(want, got), path, want, got);
  };
  walk(expected, actual, '$');
  return result;
}
