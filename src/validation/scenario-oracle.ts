import { Decimal } from 'decimal.js';
import type { AccountingEvent, Instrument } from '../core/types.js';
import type { CheckpointOutcome, OutcomeRow, ScenarioCheckpoint, ScenarioCorpus, ScenarioInput, ScenarioMethod, ScenarioOutcome, ScenarioScope } from './scenario-contract.js';

// All book entries are signed integer multiples of one ledger quantum. The
// independent decimal context is used only for unrounded valuation and returns.
const R = Decimal.clone({ precision: 256, rounding: Decimal.ROUND_HALF_EVEN });
const S = 10n ** 18n;
function amount(value: string): bigint {
  if (!/^-?\d+(?:\.\d{1,18})?$/.test(value)) throw Error('Unsupported oracle amount ' + value);
  const [whole, fraction = ''] = value.replace('-', '').split('.');
  const units = BigInt(whole + fraction.padEnd(18, '0'));
  return value.startsWith('-') ? -units : units;
}
function format(value: bigint): string {
  const digits = (value < 0n ? -value : value).toString().padStart(19, '0');
  return ((value < 0n ? '-' : '') + digits.slice(0, -18) + '.' + digits.slice(-18)).replace(/0+$/, '').replace(/\.$/, '');
}
function round(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw Error('Invalid fractional denominator');
  if (n < 0n) return -round(-n, d);
  const q = n / d, r = 2n * (n % d);
  return q + (r > d || (r === d && q % 2n === 1n) ? 1n : 0n);
}
const sum = (values: bigint[]) => values.reduce((s, v) => s + v, 0n);
function allocate(total: bigint, weights: bigint[]): bigint[] {
  const denominator = sum(weights);
  let prefix = 0n, previous = 0n;
  return weights.map(weight => {
    prefix += weight;
    const boundary = round(total * prefix, denominator), part = boundary - previous;
    previous = boundary;
    return part;
  });
}
function valuation(i: Instrument, q: bigint, price: string) {
  return new R(format(q)).mul(price).mul(i.assetClass === 'bond' ? new R(i.faceValue ?? '100').div(100) : 1);
}
function accrual(i: Instrument, q: bigint, date: string): [bigint, bigint] {
  if (i.assetClass === 'equity') return [0n, 1n];
  // The generator uses day-one regular coupons, before maturity. Count from the
  // most recent contractual boundary, including the boundary on payment day.
  const start = new Date(i.issueDate!), end = new Date(date);
  if (date < i.issueDate! || date >= i.maturityDate!) return [0n, 1n];
  if (start.getUTCDate() !== 1) throw Error('Oracle requires day-one regular bond schedules');
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  const period = 12 / i.couponFrequency!;
  start.setUTCMonth(start.getUTCMonth() + months - months % period);
  const actual = i.dayCount === 'ACT/365';
  const days = actual ? (end.getTime() - start.getTime()) / 86400000 :
    (months % period) * 30 + end.getUTCDate() - 1;
  return [q * amount(i.faceValue ?? '100') * amount(i.couponRate!) * BigInt(days), S * S * (actual ? 365n : 360n)];
}
const decimalUnits = (value: bigint) => new R(format(value));
function accruedMark(i: Instrument, q: bigint, date: string) {
  const [n, d] = accrual(i, q, date);
  return new R(n.toString()).div(d.toString()).div(S.toString());
}

interface Lot {
  id: string; date: string; q: bigint; cost: bigint; accrued: bigint; fee: bigint; income: bigint;
  initialQ: bigint; initialCost: bigint; initialAccrued: bigint; initialFee: bigint;
}
interface Holding { lots: Lot[]; realized: bigint; income: bigint }
interface Book {
  holdings: Map<string, Holding>; pending: Map<string, { value: bigint; buy: boolean }>;
  accounts: Map<string, [bigint, bigint]>; disposals: OutcomeRow[]; income: OutcomeRow[]; basis: OutcomeRow[];
}
const book = (): Book => ({ holdings: new Map(), pending: new Map(), accounts: new Map(), disposals: [], income: [], basis: [] });
function journal(b: Book, account: string, debit: bigint) {
  if (!debit) return;
  const total = b.accounts.get(account) ?? [0n, 0n];
  if (debit > 0n) total[0] += debit; else total[1] -= debit;
  b.accounts.set(account, total);
}
function balance(b: Book, account: string) {
  const [dr, cr] = b.accounts.get(account) ?? [0n, 0n];
  return dr - cr;
}
type Values = Record<string, string | bigint | number | null>;
function row(values: Values): OutcomeRow {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'bigint' ? format(v) : v]));
}

function apply(b: Book, e: AccountingEvent, instruments: Map<string, Instrument>, policy: ScenarioMethod) {
  if (e.type === 'DEPOSIT' || e.type === 'WITHDRAWAL') {
    const cash = amount(e.amount!) * (e.type === 'DEPOSIT' ? 1n : -1n);
    journal(b, 'cash', cash); journal(b, 'capital', -cash);
    return;
  }
  if (e.type === 'SETTLE') {
    const trade = b.pending.get(e.tradeId!);
    if (!trade) throw Error('Settlement without corresponding trade');
    const cash = trade.buy ? -trade.value : trade.value;
    journal(b, 'cash', cash); journal(b, trade.buy ? 'trade_payable' : 'trade_receivable', -cash);
    b.pending.delete(e.tradeId!);
    return;
  }
  const i = instruments.get(e.instrumentId!)!;
  const h = b.holdings.get(i.id) ?? { lots: [], income: 0n, realized: 0n };
  b.holdings.set(i.id, h);
  const keys = { portfolioId: e.portfolioId, instrumentId: i.id };
  if (e.type === 'DIVIDEND' || e.type === 'COUPON') {
    const gross = amount(e.amount!), parts = allocate(gross, h.lots.map(l => l.q));
    journal(b, 'cash', gross);
    for (const [index, l] of h.lots.entries()) {
      const recovered = e.type === 'COUPON' ? l.accrued : 0n, earned = parts[index] - recovered;
      h.income += earned; l.income += earned; l.accrued -= recovered;
      journal(b, 'purchased_accrued_interest', -recovered); journal(b, 'income', -earned);
      b.income.push(row({ ...keys, lotId: l.id, eventId: e.id, grossAmount: parts[index], recoveredAccrued: recovered, earnedIncome: earned }));
    }
    return;
  }
  const q = amount(e.quantity!), fee = amount(e.fee ?? '0');
  const unitPrice = amount(e.price!);
  const principal = i.assetClass === 'equity' ? round(q * unitPrice, S) :
    round(q * unitPrice * amount(i.faceValue ?? '100'), 100n * S * S);
  const interest = round(...accrual(i, q, e.settlementDate!));
  const buy = e.type === 'BUY', value = principal + interest + (buy ? fee : -fee);
  journal(b, 'fees', fee);
  journal(b, buy ? 'trade_payable' : 'trade_receivable', buy ? -value : value);
  b.pending.set(e.id, { value, buy });
  const pooled = policy === 'POOLED_AVERAGE';
  function adjust(l: Lot, target: bigint) {
    if (target === l.cost) return;
    const delta = target - l.cost;
    b.basis.push(row({ ...keys, lotId: l.id, eventId: e.id, oldCost: l.cost, newCost: target, adjustment: delta }));
    journal(b, 'investments', delta); l.cost = target;
  }
  if (buy) {
    journal(b, 'investments', principal); journal(b, 'purchased_accrued_interest', interest);
    h.lots.push({ id: e.id, date: e.effectiveDate, q, initialQ: q, initialCost: principal, cost: principal,
      initialAccrued: interest, accrued: interest, initialFee: fee, fee, income: 0n });
    if (pooled) {
      const parts = allocate(sum(h.lots.map(l => l.cost)), h.lots.map(l => l.q));
      h.lots.forEach((l, k) => adjust(l, parts[k]));
    }
    return;
  }
  const method = e.disposalMethod ?? policy;
  const ranked = [...h.lots];
  if (method === 'LIFO') ranked.reverse();
  if (method === 'HIFO' || method === 'LOFO') ranked.sort((a, b) => {
    const cmp = a.initialCost * b.initialQ - b.initialCost * a.initialQ;
    return Math.sign(Number(cmp)) * (method === 'HIFO' ? -1 : 1);
  });
  let remaining = q;
  const selections: { l: Lot; qty: bigint }[] = [];
  if (method === 'SPECIFIC') {
    for (const s of e.lotSelections!) selections.push({ l: h.lots.find(l => l.id === s.lotId)!, qty: amount(s.quantity) });
  } else {
    for (const l of ranked) {
      if (!remaining) break;
      const qty = remaining < l.q ? remaining : l.q;
      selections.push({ l, qty }); remaining -= qty;
    }
  }
  const weights = selections.map(s => s.qty);
  if (sum(weights) !== q) throw Error('Selected quantity mismatch');
  const totalCost = sum(h.lots.map(l => l.cost));
  const costs = pooled ? allocate(round(totalCost * q, sum(h.lots.map(l => l.q))), weights) :
    selections.map(({ l, qty }) => round(qty * l.cost, l.q));
  if (pooled) {
    const open = h.lots.map(l => l.q - (selections.find(s => s.l === l)?.qty ?? 0n));
    const leftovers = sum(open) ? allocate(totalCost - sum(costs), open) : open;
    h.lots.forEach((l, k) => adjust(l, leftovers[k] + (costs[selections.findIndex(s => s.l === l)] ?? 0n)));
  }
  const proceeds = allocate(principal, weights), accruals = allocate(interest, weights), fees = allocate(fee, weights);
  selections.forEach(({ l, qty }, k) => {
    const recovered = round(l.accrued * qty, l.q), acquisitionFees = round(l.fee * qty, l.q);
    const earned = accruals[k] - recovered, gain = proceeds[k] - costs[k];
    journal(b, 'investments', -costs[k]); journal(b, 'income', -earned);
    journal(b, 'purchased_accrued_interest', -recovered); journal(b, 'realized_pnl', -gain);
    b.disposals.push(row({ ...keys, lotId: l.id, saleEventId: e.id, quantity: qty, cost: costs[k], proceeds: proceeds[k],
      accruedCost: recovered, accruedProceeds: accruals[k], fees: fees[k], realizedPnl: gain, earnedInterest: earned, acquisitionFees }));
    l.q -= qty; l.cost -= costs[k]; l.accrued -= recovered; l.fee -= acquisitionFees; l.income += earned;
    h.realized += gain; h.income += earned;
  });
  h.lots = h.lots.filter(l => l.q > 0n);
}

/** Emit the observable as-of book, using raw NAVs for subsequent return periods. */
function snapshot(books: Map<string, Book>, instruments: Map<string, Instrument>, c: ScenarioCheckpoint) {
  const out: CheckpointOutcome = { id: c.id, accounting: [], holdings: [], lots: [], disposals: [], income: [], basis: [], journalAccounts: [] };
  const navs = new Map<string, Decimal>();
  const mark = (x: Decimal) => x.toFixed();
  for (const [portfolioId, b] of books) {
    let market = new R(0), accrued = new R(0), basis = 0n;
    for (const [id, h] of b.holdings) {
      if (!h.lots.length) continue;
      const i = instruments.get(id)!, keys = { portfolioId, instrumentId: id };
      const qty = sum(h.lots.map(l => l.q)), cost = sum(h.lots.map(l => l.cost));
      const clean = valuation(i, qty, c.prices[id]), interest = accruedMark(i, qty, c.asOf);
      market = market.plus(clean); accrued = accrued.plus(interest); basis += cost;
      out.holdings.push(row({ ...keys, assetClass: i.assetClass, currency: i.currency, quantity: qty, costBasis: cost, marketValue: mark(clean), accruedIncome: mark(interest),
        openLots: h.lots.length, dirtyMarketValue: mark(clean.plus(interest)), recognizedIncome: h.income,
        realizedPnl: h.realized, unrealizedPnl: mark(clean.minus(format(cost))) }));
      let allocatedClean = new R(0), allocatedInterest = new R(0);
      for (const [index, l] of h.lots.entries()) {
        const last = index === h.lots.length - 1;
        // The report allocation convention rounds non-final rows toward zero at the
        // ledger quantum. An approximate day fraction can cross that boundary.
        const [numerator, denominator] = accrual(i, l.q, c.asOf);
        const lotClean = last ? clean.minus(allocatedClean) :
          valuation(i, l.q, c.prices[id]).toDecimalPlaces(18, Decimal.ROUND_DOWN);
        const lotInterest = last ? interest.minus(allocatedInterest) : decimalUnits(numerator / denominator);
        allocatedClean = allocatedClean.plus(lotClean); allocatedInterest = allocatedInterest.plus(lotInterest);
        out.lots.push(row({ ...keys, assetClass: i.assetClass, currency: i.currency, lotId: l.id, buyEventId: l.id,
          acquiredDate: l.date, asOf: c.asOf, holdingDays: (Date.parse(c.asOf) - Date.parse(l.date)) / 86400000,
          quantity: l.q, cost: l.cost, accruedCost: l.accrued, originalQuantity: l.initialQ, originalCleanCostBasis: l.initialCost,
          originalPurchasedAccrued: l.initialAccrued, acquisitionFees: l.initialFee, remainingAcquisitionFees: l.fee,
          unitCleanCostBasis: new R(l.cost.toString()).div(l.q.toString()).toFixed(), cleanMarketValue: lotClean.toFixed(),
          accruedMarketValue: lotInterest.toFixed(), dirtyMarketValue: lotClean.plus(lotInterest).toFixed(),
          unrealizedCleanPnl: lotClean.minus(format(l.cost)).toFixed(), unreceivedEarnedInterest: lotInterest.minus(format(l.accrued)).toFixed(),
          recognizedIncome: l.income }));
      }
    }
    const cash = balance(b, 'cash'), payable = -balance(b, 'trade_payable'), receivable = balance(b, 'trade_receivable');
    const nav = decimalUnits(cash + receivable - payable).plus(market).plus(accrued);
    navs.set(portfolioId, nav);
    for (const holding of out.holdings.filter(x => x.portfolioId === portfolioId)) {
      holding.portfolioNav = nav.toFixed();
      holding.navWeight = nav.gt(0) ? new R(String(holding.dirtyMarketValue)).div(nav).toFixed() : null;
    }
    out.accounting.push(row({ portfolioId, cash, receivable, payable, marketValue: mark(market), accruedIncome: mark(accrued),
      costBasis: basis, unrealizedPnl: mark(market.minus(format(basis))), realizedPnl: -balance(b, 'realized_pnl'),
      income: -balance(b, 'income'), fees: balance(b, 'fees'), nav: mark(nav) }));
    out.disposals.push(...b.disposals); out.basis.push(...b.basis); out.income.push(...b.income);
    for (const [account, [debit, credit]] of b.accounts) out.journalAccounts.push(row({ portfolioId, account, debit, credit }));
  }
  const consolidated: OutcomeRow = { portfolioId: 'CONSOLIDATED' };
  for (const key of Object.keys(out.accounting[0] ?? {}).filter(k => k !== 'portfolioId')) {
    consolidated[key] = out.accounting.reduce((v, r) => v.plus(String(r[key])), new R(0)).toFixed();
  }
  out.accounting.push(consolidated);
  navs.set('CONSOLIDATED', new R(String(consolidated.nav)));
  return { out, navs };
}

function validateParameters(seed: number, scope: ScenarioScope, method: ScenarioMethod) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw Error('Expected unsigned 32-bit seed');
  if (!['equity', 'bond', 'mixed'].includes(scope)) throw Error('Unsupported scenario scope');
  if (!['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'].includes(method)) throw Error('Unsupported lot method');
}

export function evaluateScenarioOracle(input: ScenarioInput): ScenarioOutcome {
  validateParameters(input.seed, input.scope, input.method);
  if (input.version !== 1 || !input.checkpoints.length) throw Error('Unsupported scenario format');
  const ids = new Set<string>();
  let previousDate = '';

  const instruments = new Map(input.instruments.map(i => [i.id, i])), books = new Map<string, Book>();
  const growth = new Map<string, Decimal>(), checkpoints: CheckpointOutcome[] = [];
  let previous = new Map<string, Decimal>(), cursor = 0;
  for (const checkpoint of input.checkpoints) {
    if (!checkpoint.id || ids.has(checkpoint.id) || checkpoint.asOf < previousDate) throw Error('Invalid checkpoint identity or date');
    ids.add(checkpoint.id); previousDate = checkpoint.asOf;
    const flows = new Map<string, bigint>();
    if (!Number.isSafeInteger(checkpoint.eventCount) || checkpoint.eventCount < cursor || checkpoint.eventCount > input.events.length) throw Error('Invalid checkpoint prefix');
    while (cursor < checkpoint.eventCount) {
      const e = input.events[cursor++], b = books.get(e.portfolioId) ?? book();
      if (e.effectiveDate > checkpoint.asOf) throw Error('Checkpoint precedes included event');
      if (e.type === 'DEPOSIT' || e.type === 'WITHDRAWAL') {
        if (e.effectiveDate !== checkpoint.asOf) throw Error('External cash flow must occur at period end');
        flows.set(e.portfolioId, (flows.get(e.portfolioId) ?? 0n) + amount(e.amount!) * (e.type === 'DEPOSIT' ? 1n : -1n));
      }
      books.set(e.portfolioId, b); apply(b, e, instruments, input.method);
    }
    for (const id of new Set([...flows.keys(), ...Object.keys(checkpoint.externalFlows)])) {
      if ((flows.get(id) ?? 0n) !== amount(checkpoint.externalFlows[id] ?? '0')) throw Error('Incorrect external cash flow');
    }
    const { out, navs } = snapshot(books, instruments, checkpoint);
    checkpoints.push(out);
    for (const [id, nav] of navs) {
      const opening = previous.get(id), factor = growth.get(id) ?? new R(1);
      if (checkpoints.length > 1 && (!opening || opening.lte(0))) throw Error('Positive opening NAV required');
      const flow = id === 'CONSOLIDATED' ? Object.values(checkpoint.externalFlows).reduce((v, f) => v.plus(f), new R(0)) :
        new R(checkpoint.externalFlows[id] ?? '0');
      growth.set(id, opening ? factor.mul(nav.minus(flow).div(opening)) : factor);
    }
    previous = navs;
  }
  return { checkpoints, performance: (checkpoints.length < 2 ? [] : [...growth]).map(([portfolioId, g]) => ({ portfolioId, twr: g.minus(1).toFixed() })) };
}

/** Generated regular-coupon, USD long-only market. Quarter-share lots and a
 * deterministic stream vary quantities, quotes, fees and marks independently. */
export function generateScenario(seed: number, scope: ScenarioScope, method: ScenarioMethod): ScenarioCorpus {
  validateParameters(seed, scope, method);
  let state = seed >>> 0;
  const pick = (count: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return Math.floor(((bits ^ (bits >>> 14)) >>> 0) / 4294967296 * count);
  };
  const instruments: Instrument[] = [];
  if (scope !== 'bond') instruments.push({ id: 'EQ', name: 'Common stock', assetClass: 'equity', currency: 'USD' });
  if (scope !== 'equity') instruments.push({ id: 'FI', name: 'Regular coupon note', assetClass: 'bond', currency: 'USD',
    couponRate: ['0.03', '0.045', '0.06'][pick(3)], faceValue: ['100', '250', '1000'][pick(3)],
    issueDate: '2023-01-01', maturityDate: '2028-01-01', couponFrequency: 2,
    dayCount: (seed >>> 0) % 2 ? '30/360' : 'ACT/365' });
  const portfolios = ['P1', 'P2'], events: AccountingEvent[] = [], checkpoints: ScenarioCheckpoint[] = [];
  const splitLots = new Map<string, { id: string; units: number }[]>();
  const available = new Map<string, number>();
  const order = (p: string, day: string, type: AccountingEvent['type'], fields: Partial<AccountingEvent>) => {
    const id = 'e' + String(events.length + 1).padStart(4, '0');
    events.push({ id, portfolioId: p, type, effectiveDate: day, recordedAt: day + 'T12:00:00Z', ...fields });
    return id;
  };
  function checkpoint(id: string, day: string, externalFlows: Record<string, string> = {}) {
    const prices = Object.fromEntries(instruments.map(i => [i.id, String((i.assetClass === 'equity' ? 20 : 75) + pick(50) + pick(4) / 4)]));
    checkpoints.push({ id, eventCount: events.length, asOf: day, prices, externalFlows });
  }
  const includeEarlySale = seed % 4 < 2;
  const alternatives = (['FIFO', 'LIFO', 'HIFO', 'LOFO'] as const).filter(option => option !== method);
  let switchedPolicy = false;
  const pending: { p: string; id: string }[] = [];
  function settle(day: string) {
    for (const { p, id } of pending.splice(0)) order(p, day, 'SETTLE', { tradeId: id });
  }
  function each(fn: (p: string, i: Instrument, key: string) => void) {
    for (const p of portfolios) for (const i of instruments) fn(p, i, p + '/' + i.id);
  }
  function trade(p: string, i: Instrument, key: string, day: string, settlementDate: string, units: number, buy: boolean) {
    const lots = splitLots.get(key) ?? [], holding = available.get(key) ?? 0;
    const fields: Partial<AccountingEvent> = { instrumentId: i.id, quantity: String(units / 4),
      price: String((i.assetClass === 'bond' ? 82 : 12) + pick(30) + pick(4) / 4),
      fee: String((1 + pick(97)) / 100), settlementDate };
    if (!buy && seed % 8 < 3 && method !== 'SPECIFIC' && method !== 'POOLED_AVERAGE'
      && day === '2024-08-05') {
      fields.disposalMethod = alternatives[pick(alternatives.length)];
      switchedPolicy = true;
    }
    if (method === 'SPECIFIC' && !buy) {
      fields.disposalMethod = 'SPECIFIC';
      const offset = pick(lots.length);
      let remaining = units;
      fields.lotSelections = [];
      for (const lot of [...lots.slice(offset), ...lots.slice(0, offset)]) {
        const take = Math.min(remaining, lot.units);
        if (take) fields.lotSelections.push({ lotId: lot.id, quantity: String(take / 4) });
        lot.units -= take; remaining -= take;
      }
      if (remaining) throw Error('Generator exhausted the selected lots');
    }
    const id = order(p, day, buy ? 'BUY' : 'SELL', fields);
    pending.push({ p, id }); available.set(key, holding + (buy ? units : -units));
    if (buy) lots.push({ id, units });
    splitLots.set(key, lots.filter(l => l.units > 0));
  }
  for (const p of portfolios) order(p, '2024-02-01', 'DEPOSIT', { amount: '100000' });
  checkpoint('funded', '2024-02-01', { P1: '100000', P2: '100000' });
  for (let k = 0; k < 4; k++) {
    const day = '2024-03-0' + (1 + 2 * k), settlement = '2024-03-0' + (2 + 2 * k);
    each((p, i, key) => trade(p, i, key, day, settlement, 5 + 4 * k + pick(3), true));
    if (k === 3) checkpoint('acquisitions-pending', day);
    settle(settlement);
  }
  // Vary topology as well as numeric values. Additional purchases change lot
  // selectors and coupon allocations differently across books and securities.
  const extraRounds = pick(4);
  for (let k = 0; k < extraRounds; k++) {
    const day = '2024-03-' + (11 + 3 * k), settlement = '2024-03-' + (12 + 3 * k);
    each((p, i, key) => { if (pick(3)) trade(p, i, key, day, settlement, 1 + pick(15), true); });
    settle(settlement);
  }
  checkpoint('acquisitions-settled', '2024-04-15');
  if (includeEarlySale) {
    each((p, i, key) => trade(p, i, key, '2024-04-18', '2024-04-20',
      Math.floor(available.get(key)! / (3 + pick(3))), false));
    settle('2024-04-20'); checkpoint('pre-income-sale', '2024-04-20');
  }
  each((p, i, key) => {
    const units = available.get(key)!;
    const income = i.assetClass === 'bond'
      ? new R(units).div(4).mul(i.faceValue!).mul(i.couponRate!).div(i.couponFrequency!).toFixed()
      : new R(units).mul(1 + pick(10)).div(16).toFixed();
    order(p, '2024-07-01', i.assetClass === 'bond' ? 'COUPON' : 'DIVIDEND', { instrumentId: i.id, amount: income });
  });
  checkpoint('income-paid', '2024-07-01');
  each((p, i, key) => trade(p, i, key, '2024-07-03', '2024-07-05', Math.ceil(available.get(key)! / 2), false));
  checkpoint('sale-pending', '2024-07-03');
  settle('2024-07-05');
  each((p, i, key) => trade(p, i, key, '2024-07-08', '2024-07-09', 7 + pick(11), true));
  settle('2024-07-09');
  const externalFlows: Record<string, string> = {};
  for (const p of portfolios) {
    const deposit = p === 'P1', value = 200 + pick(800);
    order(p, '2024-07-12', deposit ? 'DEPOSIT' : 'WITHDRAWAL', { amount: String(value) });
    externalFlows[p] = String(deposit ? value : -value);
  }
  checkpoint('external-flows', '2024-07-12', externalFlows);
  each((p, i, key) => trade(p, i, key, '2024-08-05', '2024-08-07', 3 + pick(5), false));
  settle('2024-08-07'); checkpoint('resale', '2024-08-07');
  if (pick(2)) {
    each((p, i, key) => { if (pick(2)) trade(p, i, key, '2024-08-08', '2024-08-09', 1 + pick(5), false); });
    settle('2024-08-09');
  }
  each((p, i, key) => trade(p, i, key, '2024-08-12', '2024-08-14', available.get(key)!, false));
  settle('2024-08-14'); checkpoint('liquidated', '2024-08-14');
  each((p, i, key) => trade(p, i, key, '2024-08-20', '2024-08-22', 3 + pick(10), true));
  settle('2024-08-22'); checkpoint('reopened', '2024-08-22');
  const input: ScenarioInput = { version: 1, id: [scope, method, seed].join('-'), seed, scope, method, instruments, events, checkpoints,
    features: ['unequal-fractional-lots', 'fees', 'partial-disposals', 'late-purchase', 'income', 'settlement',
      'external-flows', 'two-portfolios', 'price-shocks', 'liquidation', 'reopening',
      ...(includeEarlySale ? ['pre-income-disposal'] : []), ...(switchedPolicy ? ['per-sale-policy-change'] : [])] };
  return { version: 1, oracleVersion: 2, input, expected: evaluateScenarioOracle(input) };
}
