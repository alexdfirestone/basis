import { createHash } from 'node:crypto';
import { AccountingEngine } from '../core/engine.js';
import type { AccountingEvent, AssetClass, Instrument, InstrumentModule, PortfolioState } from '../core/types.js';
import type { EngineOptions } from '../core/engine.js';
import { accountingReport, consolidate } from '../reports/reports.js';
import { holdingsReport } from '../reports/holdings.js';
import { openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, reconcileTaxLots } from '../reports/tax-lots.js';

export const assetCheckMethods = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as const;
export type AssetCheckMethod = typeof assetCheckMethods[number];
export interface AssetCheckOptions { seed: number; cases: number }
export interface AssetReproduction {
  assetClass: AssetClass; seed: number; caseIndex: number; scenario: string; method?: AssetCheckMethod;
  instruments: Instrument[]; events: AccountingEvent[]; prices: Record<string, string>; asOf: string;
  expected?: unknown; actual?: unknown; operation?: { name: string; args: unknown[] }; variants?: { name: string; events: AccountingEvent[] }[];
}
/** A failed financial assertion, distinct from a harness/setup/programming exception. */
export class AssetCheckFailure extends Error {
  constructor(message: string, readonly reproduction: AssetReproduction) { super(message); this.name = 'AssetCheckFailure'; }
}
export interface AssetCheckResult {
  assetClass: AssetClass; seed: number; cases: number; checks: number;
  scenarios: string[]; scenarioCounts: Record<string, number>; methodCounts: Record<AssetCheckMethod, number>;
  reportRows: Record<string, number>; inputHash: string; outputHash: string;
  oracle: string; limitations: string[];
}
const SCALE = 10n ** 18n;
function fraction(value: string): [bigint, bigint] {
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error(`Non-decimal oracle input ${value}`);
  const sign = value.startsWith('-') ? -1n : 1n, [whole, part = ''] = value.replace(/^-/, '').split('.');
  return [sign * BigInt(whole + part), 10n ** BigInt(part.length)];
}
function units(value: string): bigint {
  const [n, d] = fraction(value);
  if (SCALE % d !== 0n) throw new Error(`Ledger value exceeds 18 places: ${value}`);
  return n * (SCALE / d);
}
function decimal(value: bigint): string {
  const sign = value < 0n ? '-' : '', digits = (value < 0n ? -value : value).toString().padStart(19, '0');
  const tail = digits.slice(-18).replace(/0+$/, '');
  return sign + digits.slice(0, -18) + (tail ? '.' + tail : '');
}
function rounded(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error('Positive rational denominator required');
  const sign = n < 0n ? -1n : 1n, a = n < 0n ? -n : n, q = a / d, r = a % d;
  return sign * (q + (2n * r > d || (2n * r === d && q % 2n === 1n) ? 1n : 0n));
}
function product(...values: string[]): bigint {
  let n = SCALE, d = 1n;
  for (const value of values) { const [vn, vd] = fraction(value); n *= vn; d *= vd; }
  return rounded(n, d);
}
function sum(values: string[]): bigint { return values.reduce((total, value) => total + units(value), 0n); }
function serialized(value: unknown): string { return JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item); }
function independentPrincipal(instrument: Instrument, quantity: string, price: string): bigint {
  return instrument.assetClass === 'equity' ? product(quantity, price) : product(quantity, instrument.faceValue ?? '100', price, '0.01');
}
// These are explicitly invoiced fixture dates, not the production coupon/calendar algorithm.
function accruedInvoice(instrument: Instrument, quantity: string, date: string): bigint {
  if (instrument.assetClass === 'equity') return 0n;
  const days: Record<string, [number, number]> = {
    '2025-03-01': [59, 60], '2025-04-01': [90, 90], '2025-07-01': [0, 0], '2025-07-02': [1, 1],
  };
  const pair = days[date];
  if (!pair) throw new Error('No independent invoice for fixture date');
  const actual = instrument.dayCount === 'ACT/365', dayCount = pair[actual ? 0 : 1];
  const [qn, qd] = fraction(quantity), [fn, fd] = fraction(instrument.faceValue ?? '100'), [rn, rd] = fraction(instrument.couponRate!);
  return rounded(qn * fn * rn * BigInt(dayCount) * SCALE, qd * fd * rd * BigInt(actual ? 365 : 360));
}
function event(id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent {
  return { id, portfolioId: 'P', type, effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields };
}
function instrumentFor(assetClass: AssetClass, index = 0): Instrument {
  return assetClass === 'equity' ? { id: 'ASSET', name: 'Validation equity', assetClass, currency: 'USD' }
    : { id: 'ASSET', name: 'Validation fixed-rate bond', assetClass, currency: 'USD', faceValue: index % 3 === 0 ? '1000' : '100',
      couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: index % 2 ? 'ACT/365' : '30/360' };
}

/** Independent, bounded financial checks for the currently supported equity/bond scopes.
 * A new asset must supply its own validated lifecycle and numerical oracles; this
 * function rejects unknown classes instead of silently treating them as equities.
 */
export function runAssetChecks(assetClass: AssetClass, module: InstrumentModule, options: AssetCheckOptions): AssetCheckResult {
  if (!['equity', 'bond'].includes(assetClass)) throw new RangeError('No financial oracle registered for asset class');
  if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff || !Number.isSafeInteger(options.cases) || options.cases < 1 || options.cases > 256) throw new RangeError('Validation requires uint32 seed and 1..256 cases');
  if (!module || module.assetClass !== assetClass || ['validate', 'tradePrincipal', 'marketValue', 'accruedInterest'].some(name => typeof (module as unknown as Record<string, unknown>)[name] !== 'function')) throw new TypeError('Invalid module supplied to validation harness');
  const input = createHash('sha256'), output = createHash('sha256');
  const result: AssetCheckResult = { assetClass, seed: options.seed, cases: options.cases, checks: 0, scenarios: [], scenarioCounts: {},
    methodCounts: Object.fromEntries(assetCheckMethods.map(method => [method, 0])) as Record<AssetCheckMethod, number>, reportRows: {}, inputHash: '', outputHash: '',
    oracle: 'Independent BigInt rational invoices and half-even ledger rounding; direct known-answer module fixtures; invariant and metamorphic report checks.',
    limitations: ['Seeded books use three equal-sized acquisitions, partial disposal, one income date, and full liquidation; this is not exhaustive state-space exploration.',
      'Only the supported long-only USD equity and regular fixed-rate bond lifecycle is covered. Corporate actions, FX, shorting, stubs and redemption are outside this oracle.',
      'Report reconciliation is supplementary; independent invoice and basis answers establish financial expectations. No comparison to an earlier implementation is used.'] };
  let context: AssetReproduction = { assetClass, seed: options.seed, caseIndex: -1, scenario: 'module-contract', instruments: [instrumentFor(assetClass)], events: [], prices: {}, asOf: '2025-03-01' };
  const scenario = (name: string) => { context.scenario = name; if (!result.scenarios.includes(name)) result.scenarios.push(name); result.scenarioCounts[name] = (result.scenarioCounts[name] ?? 0) + 1; };
  const check = (condition: unknown, label: string, expected?: unknown, actual?: unknown) => {
    result.checks++;
    if (!condition) throw new AssetCheckFailure(label, { ...context, instruments: structuredClone(context.instruments), events: structuredClone(context.events), prices: { ...context.prices }, expected, actual });
  };
  const equal = (actual: string, expected: bigint, label: string) => {
    let observed: bigint;
    try { observed = units(actual); } catch { check(false, label, decimal(expected), actual); return; }
    check(observed === expected, label, decimal(expected), actual);
  };
  const reject = (action: () => unknown, label: string) => { let rejected = false; try { action(); } catch (error) { if (error instanceof AssetCheckFailure) throw error; rejected = true; } check(rejected, label, 'rejection', 'accepted'); };
  const accept = (action: () => unknown, label: string) => {
    try { return action(); } catch (error) {
      if (error instanceof AssetCheckFailure || error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error;
      check(false, label, 'accepted valid fixture', error instanceof Error ? error.message : String(error));
    }
  };
  const invoke = (name: 'validate' | 'tradePrincipal' | 'marketValue' | 'accruedInterest', args: unknown[]) => {
    context.operation = { name, args: structuredClone(args) };
    input.update(serialized(context.operation) + '\n');
    const before = serialized(args);
    const result = (module[name] as (...args: unknown[]) => unknown).apply(module, args);
    check(serialized(args) === before, 'module mutated caller-owned inputs', before, serialized(args));
    return result;
  };
  const exact = (actual: string, expected: bigint, label: string) => equal(actual, expected, label);
  const nearRational = (actual: string, n: bigint, d: bigint, label: string) => {
    let an: bigint, ad: bigint;
    try { [an, ad] = fraction(actual); } catch { check(false, label, `${n}/${d}`, actual); return; }
    const delta = an * d - n * ad, absolute = delta < 0n ? -delta : delta;
    // This bound is only for the module's unrounded wide-precision fractional accrual.
    check(absolute * 10n ** 30n < d * ad, label, `${n}/${d}; absolute error <1e-30`, actual);
  };
  scenario('module-known-answers');
  for (const index of [0, 1, 2]) {
    const instrument = instrumentFor(assetClass, index); if (index === 2 && assetClass === 'bond') delete instrument.faceValue;
    context.instruments = [instrument];
    accept(() => invoke('validate', [instrument]), 'valid instrument rejected');
    for (const [quantity, price] of [['0', '120'], ['2.75', '103.125'], ['1000000.125', '0.000001'], ['0.000000000000000001', '0']]) {
      input.update(serialized({ instrument, quantity, price }) + '\n');
      const expected = independentPrincipal(instrument, quantity, price);
      const principal = accept(() => invoke('tradePrincipal', [instrument, quantity, price]), 'valid principal rejected') as string;
      exact(principal, expected, 'independent principal invoice');
      const market = accept(() => invoke('marketValue', [instrument, quantity, price, '2025-03-01']), 'valid valuation rejected') as string;
      exact(market, expected, 'independent clean market value');
      output.update(serialized({ principal, market }) + '\n');
    }
    const accrued = accept(() => invoke('accruedInterest', [instrument, '2.75', '2025-03-01']), 'valid accrual rejected') as string;
    if (assetClass === 'equity') exact(accrued, 0n, 'equity has no accrued interest');
    else {
      const face = BigInt(instrument.faceValue ?? '100'), actual = instrument.dayCount === 'ACT/365';
      nearRational(accrued, 275n * face * 6n * BigInt(actual ? 59 : 60), 100n * 100n * BigInt(actual ? 365 : 360), 'independent accrued-interest fraction');
    }
    output.update(accrued + '\n');
    reject(() => invoke('validate', [{ ...instrument, currency: 'ZZZ' }]), 'unsupported currency accepted');
    reject(() => invoke('validate', [{ ...instrument, id: '' }]), 'empty instrument identity accepted');
    reject(() => invoke('validate', [{ ...instrument, assetClass: assetClass === 'equity' ? 'bond' : 'equity' }]), 'wrong module asset class accepted');
    for (const bad of ['-1', 'NaN', 'Infinity', '1e3', '0.0000000000000000001']) {
      reject(() => invoke('tradePrincipal', [instrument, bad, '10']), 'invalid quantity accepted');
      reject(() => invoke('marketValue', [instrument, '1', bad, '2025-03-01']), 'invalid mark accepted');
    }
  }
  // Fixed witnesses sit at the ledger quantum and aggregate domain boundaries.
  // They deliberately use exact integer rationals rather than the production Decimal context.
  const boundaryInstrument = instrumentFor(assetClass, 1);
  if (assetClass === 'bond') { boundaryInstrument.faceValue = '100'; boundaryInstrument.couponRate = '0'; }
  const boundaryDate = '2025-03-01';
  const boundaryEngine = () => new AccountingEngine([boundaryInstrument], { modules: [module] });
  const exactJournals = (engine: AccountingEngine) => {
    const balances = new Map<string, bigint>();
    for (const portfolio of engine.states.values()) for (const line of portfolio.journals) balances.set(line.eventId, (balances.get(line.eventId) ?? 0n) + units(line.debit) - units(line.credit));
    check([...balances.values()].every(value => value === 0n), 'boundary journal loses a ledger quantum', 'all event totals zero', [...balances].map(([id, value]) => [id, decimal(value)]));
  };
  const beginBoundary = (name: string, events: AccountingEvent[]) => {
    context = { assetClass, seed: options.seed, caseIndex: -1, scenario: name, instruments: [boundaryInstrument], events, prices: { [boundaryInstrument.id]: '0' }, asOf: boundaryDate };
    scenario(name); input.update(serialized(context) + '\n');
  };
  const doubleRound = event('boundary-double-round', 'BUY', boundaryDate, { instrumentId: boundaryInstrument.id,
    quantity: '1000001.500000000000000001', price: '0.999999999999999999', settlementDate: boundaryDate });
  beginBoundary('ledger-halfway-invoice', [doubleRound]);
  const invoiced = boundaryEngine(); invoiced.apply(doubleRound);
  const exactInvoice = independentPrincipal(boundaryInstrument, doubleRound.quantity!, doubleRound.price!);
  equal(invoiced.states.get('P')!.payable, exactInvoice, 'half-even invoice must not double round');
  equal(invoiced.states.get('P')!.positions.get(boundaryInstrument.id)!.lots[0].cost, exactInvoice, 'lot cost must retain exact invoice quantum');
  exactJournals(invoiced); output.update(serialized(invoiced.states) + '\n');

  const huge = event('boundary-huge', 'BUY', boundaryDate, { instrumentId: boundaryInstrument.id,
    quantity: '100000000000000000000000000000', price: '100000000000000000000000000000', fee: '1', settlementDate: boundaryDate });
  beginBoundary('ledger-product-domain-rejection', [huge]);
  const giant = boundaryEngine(), beforeGiant = serialized(giant.states);
  reject(() => giant.apply(huge), 'out-of-domain product accepted');
  check(serialized(giant.states) === beforeGiant, 'oversized invoice mutated state');
  const recoveredHuge = { ...huge, quantity: '1', price: '1', fee: '0' };
  context.events = [recoveredHuge]; context.operation = { name: 'apply-after-rejection', args: [{ rejected: huge, retry: recoveredHuge }] }; giant.apply(recoveredHuge);
  equal(giant.states.get('P')!.payable, SCALE, 'rejected invoice poisoned event identity'); exactJournals(giant);
  output.update(serialized(giant.states) + '\n');

  const halfLimit = event('boundary-half-limit', 'BUY', boundaryDate, { instrumentId: boundaryInstrument.id,
    quantity: '500000000000000000000000000000', price: '0', settlementDate: boundaryDate });
  const excessQuantity = { ...halfLimit, id: 'boundary-excess-quantity' };
  beginBoundary('aggregate-quantity-domain-rejection', [halfLimit, excessQuantity]);
  const aggregate = boundaryEngine(); aggregate.apply(halfLimit); const beforeAggregate = serialized(aggregate.states);
  reject(() => aggregate.apply(excessQuantity), 'aggregate holding at domain limit accepted');
  check(serialized(aggregate.states) === beforeAggregate, 'aggregate holding overflow mutated state');
  const validRetry = { ...excessQuantity, quantity: '0.000000000000000001' };
  context.events = [halfLimit, validRetry]; context.operation = { name: 'apply-after-rejection', args: [{ rejected: excessQuantity, retry: validRetry }] }; aggregate.apply(validRetry);
  equal(aggregate.states.get('P')!.positions.get(boundaryInstrument.id)!.quantity, units(halfLimit.quantity!) + 1n, 'aggregate quantity retry lost a quantum');
  exactJournals(aggregate); output.update(serialized(aggregate.states) + '\n');

  const largeCash = event('boundary-large-cash', 'DEPOSIT', boundaryDate, { amount: '100000000000000000000000000000' });
  const tinyCash = event('boundary-tiny-cash', 'DEPOSIT', boundaryDate, { amount: '0.000000000000000001' });
  const largeHolding = { ...huge, id: 'boundary-large-holding', price: '0', fee: '0' };
  const tinyHolding = { ...largeHolding, id: 'boundary-tiny-holding', quantity: '0.000000000000000001' };
  beginBoundary('mixed-magnitude-ledger-quantum', [largeCash, tinyCash, largeHolding, tinyHolding]);
  const mixedMagnitude = boundaryEngine(); mixedMagnitude.replay(context.events);
  equal(mixedMagnitude.states.get('P')!.cash, units(largeCash.amount!) + 1n, 'large cash plus tiny flow lost a ledger quantum');
  equal(mixedMagnitude.states.get('P')!.contributedCapital, units(largeCash.amount!) + 1n, 'large capital plus tiny flow lost a ledger quantum');
  equal(mixedMagnitude.states.get('P')!.positions.get(boundaryInstrument.id)!.quantity, units(largeHolding.quantity!) + 1n, 'large holding plus tiny trade lost a quantity quantum');
  const boundaryHoldings = holdingsReport(mixedMagnitude.states.values(), mixedMagnitude.instruments, mixedMagnitude.modules, context.prices, boundaryDate);
  equal(boundaryHoldings[0].quantity!, units(largeHolding.quantity!) + 1n, 'holding report lost a quantity quantum');
  exactJournals(mixedMagnitude); output.update(serialized(mixedMagnitude.states) + '\n');

  let state = options.seed >>> 0;
  const next = (limit: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % limit; };
  for (let caseIndex = 0; caseIndex < options.cases; caseIndex++) {
    const instrument = instrumentFor(assetClass, caseIndex), q = BigInt(1 + next(40)) * SCALE / 4n, quantity = decimal(q);
    const low = BigInt(5000 + next(4000)) * SCALE / 100n, middle = low + BigInt(100 + next(400)) * SCALE / 100n, high = middle + BigInt(100 + next(400)) * SCALE / 100n;
    const prices = [decimal(low), decimal(high), decimal(middle)], mark = decimal(high + 3n * SCALE);
    const principal = prices.map(price => independentPrincipal(instrument, quantity, price)), totalCost = principal.reduce((a, b) => a + b, 0n);
    const buyAccrued = accruedInvoice(instrument, quantity, '2025-03-01'), saleAccrued = accruedInvoice(instrument, quantity, '2025-04-01');
    const salePrincipal = independentPrincipal(instrument, quantity, mark), remainingQuantity = decimal(2n * q);
    const incomeGross = assetClass === 'equity' ? product(remainingQuantity, '0.25') : product(remainingQuantity, instrument.faceValue ?? '100', '0.03');
    const fee = BigInt(1 + next(5)) * SCALE / 100n, capital = 10000000n * SCALE;
    const afterIncomeCash = capital - totalCost - 3n * buyAccrued - 3n * fee + salePrincipal + saleAccrued - fee + incomeGross;
    const afterIncomeEarned = saleAccrued + incomeGross - 3n * buyAccrued;
    for (const method of assetCheckMethods) {
      const prefix = `${assetClass}-${options.seed}-${caseIndex}-${method}`;
      const ids = [0, 1, 2].map(i => `${prefix}-buy-${i}`), selected = method === 'LIFO' ? 2 : method === 'HIFO' || method === 'SPECIFIC' ? 1 : 0;
      const cost = method === 'POOLED_AVERAGE' ? rounded(totalCost, 3n) : principal[selected];
      const policy: EngineOptions = { modules: [module], defaultDisposalMethod: method === 'POOLED_AVERAGE' ? 'FIFO' : method,
        ...(method === 'POOLED_AVERAGE' ? { pooledAverageCostBooks: { P: [instrument.id], Q: [instrument.id] } } : {}) };
      const engine = new AccountingEngine([instrument], policy), executed: AccountingEvent[] = [];
      context = { assetClass, seed: options.seed, caseIndex, scenario: 'seeded-book', method, instruments: [instrument], events: executed, prices: { [instrument.id]: mark }, asOf: '2025-07-01' };
      result.methodCounts[method]++;
      const apply = (item: AccountingEvent) => { context.events = [...executed, item]; engine.apply(item); executed.push(item); context.events = executed; };
      const verifyReport = (asOf: string, expected: { quantity: bigint; cash: bigint; payable: bigint; receivable: bigint; basis: bigint; realized: bigint; income: bigint; fees: bigint; accrued?: bigint }) => {
        context.asOf = asOf;
        const states = [...engine.states.values()], rows = accountingReport(states, engine.instruments, engine.modules, context.prices, asOf);
        check(rows.length === 1, 'unexpected accounting portfolio count', 1, rows.length);
        const row = rows[0], market = independentPrincipal(instrument, decimal(expected.quantity), mark);
        for (const [field, value] of Object.entries({ cash: expected.cash, payable: expected.payable, receivable: expected.receivable, costBasis: expected.basis, realizedPnl: expected.realized, income: expected.income, fees: expected.fees, marketValue: market })) {
          const actual=row[field as keyof typeof row];
          if(typeof actual!=='string')throw new Error('Expected scalar accounting field '+field);
          equal(actual, value, `independent report ${field}`);
        }
        if (expected.accrued !== undefined) {
          equal(row.accruedIncome, expected.accrued, 'independent report accrued income');
          equal(row.nav, expected.cash + expected.receivable - expected.payable + market + expected.accrued, 'independent report NAV');
        }
        const holding = holdingsReport(states, engine.instruments, engine.modules, context.prices, asOf), lots = openTaxLotReport(states, engine.instruments, engine.modules, context.prices, asOf);
        const disposals = disposalTaxLotReport(states), income = incomeTaxLotReport(states), basis = basisAdjustmentReport(states), checks = reconcileTaxLots(lots, rows);
        check(checks.every(item => item.reconciled), 'open-lot reconciliation failed', true, checks);
        check(holding.length === (expected.quantity ? 1 : 0), 'holding report coverage mismatch');
        if (holding.length) { equal(holding[0].quantity!, expected.quantity, 'independent holding quantity'); equal(holding[0].cleanMarketValue, market, 'independent holding mark'); equal(holding[0].cleanCostBasis, expected.basis, 'independent holding basis'); }
        check(sum(lots.map(item => item.remainingQuantity)) === expected.quantity, 'open-lot quantity conservation');
        check(sum(lots.map(item => item.remainingCleanCostBasis)) === expected.basis, 'open-lot cost conservation');
        check(sum(disposals.map(item => item.cost)) + expected.basis === totalCost, 'acquisition cost conservation');
        check(sum(disposals.map(item => item.realizedPnl)) === expected.realized, 'realized lot P&L conservation');
        check(sum(income.map(item => item.earnedIncome)) + sum(disposals.map(item => item.earnedInterest)) === expected.income, 'lot income conservation');
        check(sum(basis.map(item => item.adjustment)) === 0n, 'basis reallocation creates or destroys cost');
        check([...disposals, ...income, ...basis].every(Object.isFrozen), 'historical report rows are mutable');
        check([...lots, ...disposals, ...income, ...basis].every(item => item.portfolioId === 'P' && item.instrumentId === instrument.id && ids.includes(item.lotId)), 'report acquisition lineage mismatch');
        check(disposals.every(item => [prefix + '-partial', prefix + '-close'].includes(item.saleEventId) && item.buyEventId === item.lotId), 'disposal event lineage mismatch');
        check(income.every(item => item.eventId === prefix + '-income' && item.effectiveDate === '2025-07-01'), 'income event lineage mismatch');
        check(sum(income.map(item => item.grossAmount)) === incomeGross, 'independent gross income allocation');
        const journalBalances = new Map<string, bigint>();
        for (const line of engine.states.get('P')!.journals) journalBalances.set(line.eventId, (journalBalances.get(line.eventId) ?? 0n) + units(line.debit) - units(line.credit));
        check([...journalBalances.values()].every(value => value === 0n), 'journal unbalanced under exact arithmetic');
        check(serialized(consolidate(rows)) === serialized({ ...row, portfolioId: 'CONSOLIDATED' }), 'consolidation changes one-book economics');
        for (const [name, report] of Object.entries({ accounting: rows, holdings: holding, openTaxLots: lots, disposalTaxLots: disposals, incomeTaxLots: income, basisAdjustments: basis, lotReconciliation: checks })) {
          result.reportRows[name] = (result.reportRows[name] ?? 0) + report.length; output.update(name + '\n' + serialized(report) + '\n');
        }
        const repeat = accountingReport(states, engine.instruments, engine.modules, context.prices, asOf);
        check(serialized(repeat) === serialized(rows), 'repeated accounting report changed');
      };
      scenario('seeded-pending-settlement');
      apply(event(`${prefix}-fund`, 'DEPOSIT', '2025-03-01', { amount: decimal(capital) }));
      for (let i = 0; i < 3; i++) apply(event(ids[i], 'BUY', '2025-03-01', { instrumentId: instrument.id, quantity, price: prices[i], fee: decimal(fee), settlementDate: '2025-03-01' }));
      equal(engine.states.get('P')!.cash, capital, 'trade must not prematurely settle cash');
      equal(engine.states.get('P')!.payable, totalCost + 3n * buyAccrued + 3n * fee, 'independent pending purchase invoice');
      check(engine.states.get('P')!.pendingTrades.size === 3, 'pending purchase count');
      for (const id of ids) apply(event(`settle-${id}`, 'SETTLE', '2025-03-02', { tradeId: id }));
      const sale = event(`${prefix}-partial`, 'SELL', '2025-04-01', { instrumentId: instrument.id, quantity, price: mark, fee: decimal(fee), settlementDate: '2025-04-01',
        ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: ids[selected], quantity }] } : {}) });
      apply(sale);
      equal(engine.states.get('P')!.receivable, salePrincipal + saleAccrued - fee, 'independent pending sale invoice');
      apply(event(`${prefix}-settle-partial`, 'SETTLE', '2025-04-02', { tradeId: sale.id }));
      scenario('seeded-partial-disposal');
      equal(decimal(sum(engine.states.get('P')!.disposals!.map(row => row.cost))), cost, 'independent disposal-method basis');
      equal(engine.states.get('P')!.realizedPnl, salePrincipal - cost, 'independent partial realized P&L');
      if (assetClass === 'bond') reject(() => accountingReport(engine.states.values(), engine.instruments, engine.modules, context.prices, '2025-07-01'), 'unpaid coupon silently reported');
      scenario('income-and-report-oracles');
      const payment = event(`${prefix}-income`, assetClass === 'equity' ? 'DIVIDEND' : 'COUPON', '2025-07-01', { instrumentId: instrument.id, amount: decimal(incomeGross) });
      const beforeWrongIncome = serialized(engine.states);
      const wrongIncome = { ...payment, type: assetClass === 'equity' ? 'COUPON' as const : 'DIVIDEND' as const };
      context.events = [...executed, wrongIncome];
      reject(() => engine.apply(wrongIncome), 'incompatible income accepted');
      context.events = executed;
      check(serialized(engine.states) === beforeWrongIncome, 'rejected income mutated state');
      apply(payment);
      verifyReport('2025-07-01', { quantity: 2n * q, cash: afterIncomeCash, payable: 0n, receivable: 0n, basis: totalCost - cost, realized: salePrincipal - cost, income: afterIncomeEarned, fees: 4n * fee, accrued: 0n });
      const beforeMissingPrice = serialized(engine.states);
      context.operation = { name: 'holdingsReport', args: [{ prices: {}, asOf: '2025-07-01' }] };
      reject(() => holdingsReport(engine.states.values(), engine.instruments, engine.modules, {}, '2025-07-01'), 'missing mark silently accepted');
      delete context.operation;
      check(serialized(engine.states) === beforeMissingPrice, 'failed report mutated state');
      scenario('atomic-rejection-and-full-liquidation');
      const selectedFinal = ids.filter((_, i) => i !== selected).map(lotId => ({ lotId, quantity }));
      const close = event(`${prefix}-close`, 'SELL', '2025-07-02', { instrumentId: instrument.id, quantity: remainingQuantity, price: decimal(high + 5n * SCALE), fee: decimal(fee), settlementDate: '2025-07-02', ...(method === 'SPECIFIC' ? { lotSelections: selectedFinal } : {}) });
      const beforeReject = serialized(engine.states);
      const oversell = { ...close, quantity: decimal(4n * q) };
      context.events = [...executed, oversell];
      reject(() => engine.apply(oversell), 'oversell accepted');
      context.events = executed;
      check(serialized(engine.states) === beforeReject, 'oversell mutated accounting state');
      apply(close); // The same ID must remain usable after a rejected event.
      apply(event(`${prefix}-settle-close`, 'SETTLE', '2025-07-02', { tradeId: close.id }));
      const finalPrincipal = independentPrincipal(instrument, remainingQuantity, close.price!), finalAccrued = accruedInvoice(instrument, remainingQuantity, '2025-07-02');
      const finalCash = afterIncomeCash + finalPrincipal + finalAccrued - fee, finalRealized = salePrincipal + finalPrincipal - totalCost, finalIncome = afterIncomeEarned + finalAccrued;
      verifyReport('2025-07-02', { quantity: 0n, cash: finalCash, payable: 0n, receivable: 0n, basis: 0n, realized: finalRealized, income: finalIncome, fees: 5n * fee, accrued: 0n });
      check(finalCash === capital + finalRealized + finalIncome - 5n * fee, 'independent completed-cycle capital identity');
      input.update(serialized({ instrument, method, events: executed, prices: context.prices }) + '\n');
      scenario('replay-and-idempotency');
      const original = serialized(engine.states);
      engine.apply(executed.at(-1)!); check(serialized(engine.states) === original, 'exact duplicate append changed state');
      engine.replay(executed); check(serialized(engine.states) === original, 'replay differs from streamed history');
      engine.replay([...executed, executed[1]]); check(serialized(engine.states) === original, 'duplicate replay changed state');
      // Across economic dates input arrival order can change; same-date order remains semantically meaningful.
      const buckets = [...new Set(executed.map(row => row.effectiveDate))].reverse().flatMap(date => executed.filter(row => row.effectiveDate === date));
      engine.replay(buckets); check(serialized(engine.states) === original, 'economic-date reorder changed replay');
      scenario('portfolio-isolation');
      const foreign = executed.map(row => ({ ...row, id: 'Q-' + row.id, portfolioId: 'Q', ...(row.tradeId ? { tradeId: 'Q-' + row.tradeId } : {}), ...(row.lotSelections ? { lotSelections: row.lotSelections.map(item => ({ ...item, lotId: 'Q-' + item.lotId })) } : {}) }));
      const combined = new AccountingEngine([instrument], policy); combined.replay([...executed, ...foreign]);
      check(serialized(combined.states.get('P')) === serialized(engine.states.get('P')), 'foreign portfolio changed original portfolio');
      equal(combined.states.get('Q')!.cash, finalCash, 'isolated portfolio cash');
      scenario('historical-correction');
      const replacement = { ...executed[1], id: `${prefix}-corrected`, price: decimal(units(executed[1].price!) + SCALE / 100n), supersedes: executed[1].id, recordedAt: '2025-07-03T12:00:00Z' };
      context.events = [...executed, replacement];
      context.operation = { name: 'replay', args: [{ knownAt: '2025-07-02T23:59:59Z' }] };
      engine.replay([...executed, replacement], { knownAt: '2025-07-02T23:59:59Z' }); check(serialized(engine.states) === original, 'late correction leaked into earlier knownAt view');
      context.operation = { name: 'replay', args: [{ knownAt: '2025-07-04T00:00:00Z' }] };
      engine.replay([...executed, replacement], { knownAt: '2025-07-04T00:00:00Z' });
      const changed = independentPrincipal(instrument, quantity, '0.01');
      equal(engine.states.get('P')!.cash, finalCash - changed, 'corrected acquisition cash delta');
      equal(engine.states.get('P')!.realizedPnl, finalRealized - changed, 'corrected acquisition realized delta');
      equal(engine.states.get('P')!.income, finalIncome, 'price correction changed income');
    }
  }
  // Exact-quantum split/merge fixture avoids pretending rounding-sensitive splits are invariant.
  scenario('exact-split-merge');
  const instrument = instrumentFor(assetClass), date = '2025-03-01', initial = event('split-fund', 'DEPOSIT', date, { amount: '100000' });
  const runSplit = (quantities: string[]) => {
    const engine = new AccountingEngine([instrument], { modules: [module] });
    const events = [initial, ...quantities.map((quantity, i) => event(`split-buy-${i}`, 'BUY', date, { instrumentId: instrument.id, quantity, price: '100', settlementDate: date }))];
    context.variants ??= []; context.variants.push({ name: quantities.join('+'), events });
    engine.replay(events); const row = accountingReport(engine.states.values(), engine.instruments, engine.modules, { [instrument.id]: '101' }, date)[0];
    return row;
  };
  context = { assetClass, seed: options.seed, caseIndex: -1, scenario: 'exact-split-merge', instruments: [instrument], events: [initial], prices: { [instrument.id]: '101' }, asOf: date };
  check(serialized(runSplit(['4'])) === serialized(runSplit(['1', '3'])), 'exact-quantum acquisition split changes aggregate economics');
  result.inputHash = input.digest('hex'); result.outputHash = output.digest('hex');
  return result;
}
