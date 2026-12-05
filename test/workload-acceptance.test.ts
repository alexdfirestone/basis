import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { D } from '../src/core/money.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { openTaxLotReport, reconcileTaxLots, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport } from '../src/reports/tax-lots.js';
import { buildWorkload, resolveWorkload, WORKLOAD_SHAPES, type WorkloadShape, type WorkloadMethod } from '../src/data/workloads.js';

const Exact = Decimal.clone({ precision: D.precision + 96, rounding: Decimal.ROUND_HALF_EVEN });
const methods = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as const;
const quantum = 10n ** 18n;
const units = (value: string) => {
  assert.match(value, /^\d+(?:\.\d{1,18})?$/);
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * quantum + BigInt(fraction.padEnd(18, '0'));
};
const amount = (value: bigint) => new Exact(value.toString()).div(quantum.toString());
const sum = (values: Iterable<string>) => [...values].reduce((total, value) => total.add(value), new Exact(0));
const digest = (events: Iterable<AccountingEvent>) => {
  const hash = createHash('sha256');
  for (const event of events) hash.update(JSON.stringify(event)).update('\n');
  return hash.digest('hex');
};
function nearReport(actual: string, expected: Decimal) {
  // These bounded fixtures allow 20 decimal-exponent guard digits for the
  // module's finite-precision report values (1e-140 at precision 160). Cash,
  // quantity, capital, fees, cost and journal comparisons below remain exact.
  const tolerance = new Exact(10).pow(20 - D.precision);
  assert.ok(new Exact(actual).sub(expected).abs().lt(tolerance), `${actual} differs from report oracle ${expected}`);
}

/** Independent regular-calendar construction for the generated fixed-rate bonds. */
function paymentDates(instrument: Instrument): string[] {
  const maturity = new Date(instrument.maturityDate!);
  const day = maturity.getUTCDate();
  const month = maturity.getUTCFullYear() * 12 + maturity.getUTCMonth();
  const dates: string[] = [];
  // Generated calendars use the first or fifteenth, so neither EOM nor stubs
  // require copying the production schedule implementation into this oracle.
  assert.ok(day === 1 || day === 15);
  for (let current = month; ; current -= 12 / instrument.couponFrequency!) {
    const date = new Date(Date.UTC(Math.floor(current / 12), current % 12, day)).toISOString().slice(0, 10);
    if (date < instrument.issueDate!) break;
    dates.unshift(date);
  }
  assert.equal(dates[0], instrument.issueDate);
  return dates;
}
function accrued(instrument: Instrument, quantity: string, date: string): Decimal {
  if (instrument.assetClass === 'equity') return new Exact(0);
  const previous = paymentDates(instrument).filter(payment => payment <= date).at(-1)!;
  const from = new Date(previous), to = new Date(date);
  let numerator: number, denominator: number;
  if (instrument.dayCount === 'ACT/365') {
    numerator = (Date.parse(date) - Date.parse(previous)) / 86400000; denominator = 365;
  } else {
    // Calendar anchors are 1/15: NASD's start-EOM branch is inapplicable.
    numerator = 360 * (to.getUTCFullYear() - from.getUTCFullYear()) + 30 * (to.getUTCMonth() - from.getUTCMonth()) + to.getUTCDate() - from.getUTCDate(); denominator = 360;
  }
  return new Exact(quantity).mul(instrument.faceValue!).mul(instrument.couponRate!).mul(numerator).div(denominator);
}
function principal(instrument: Instrument, event: AccountingEvent): Decimal {
  return new Exact(event.quantity!).mul(event.price!).mul(instrument.assetClass === 'bond' ? new Exact(instrument.faceValue!).div(100) : 1).toDecimalPlaces(18);
}
function compact(shape: WorkloadShape, method: WorkloadMethod = 'FIFO', transactions = 360) {
  return resolveWorkload(shape, 'small', { seed: 7193, transactions, portfolios: 4, instruments: 12, holdingsPerPortfolio: 4, method });
}

function independentBook(shape: WorkloadShape, method: WorkloadMethod) {
  const data = buildWorkload(compact(shape, method));
  const instruments = new Map(data.instruments.map(instrument => [instrument.id, instrument]));
  const events = [...data.events];
  const portfolios = [...new Set(events.map(event => event.portfolioId))];
  const engine = new AccountingEngine(data.instruments, {
    retainJournals: true, retainDisposals: true,
    defaultDisposalMethod: method === 'POOLED_AVERAGE' ? 'FIFO' : method,
    ...(method === 'POOLED_AVERAGE' ? { pooledAverageCostBooks: Object.fromEntries(portfolios.map(id => [id, data.instruments.map(instrument => instrument.id)])) } : {}),
  });
  const quantities = new Map<string, bigint>();
  const cash = new Map<string, Decimal>(), capital = new Map<string, Decimal>(), fees = new Map<string, Decimal>(), boughtCost = new Map<string, Decimal>();
  const pending = new Map<string, { event: AccountingEvent; invoice: Decimal }>();
  const ids = new Set<string>(), incomeEvents = new Map<string, AccountingEvent>();
  let previousDate = '', trades = 0, sales = 0;
  const add = (map: Map<string, Decimal>, key: string, value: Decimal) => map.set(key, (map.get(key) ?? new Exact(0)).add(value));
  for (const event of events) {
    assert.ok(!ids.has(event.id)); ids.add(event.id);
    assert.ok(event.effectiveDate >= previousDate, `Out of order ${event.id}`); previousDate = event.effectiveDate;
    assert.ok(event.effectiveDate <= data.asOf);
    if (event.type === 'DEPOSIT' || event.type === 'WITHDRAWAL') {
      const flow = new Exact(event.amount!).mul(event.type === 'DEPOSIT' ? 1 : -1);
      add(cash, event.portfolioId, flow); add(capital, event.portfolioId, flow);
    } else if (event.type === 'BUY' || event.type === 'SELL') {
      trades++; if (event.type === 'SELL') sales++;
      const instrument = instruments.get(event.instrumentId!)!, key = `${event.portfolioId}/${instrument.id}`;
      const quantity = units(event.quantity!), previous = quantities.get(key) ?? 0n;
      assert.ok(quantity > 0n); assert.ok(event.type === 'BUY' || quantity <= previous, `Oversold ${key}`);
      quantities.set(key, previous + (event.type === 'BUY' ? quantity : -quantity));
      assert.ok(![0, 6].includes(new Date(event.effectiveDate).getUTCDay()), 'Trading must follow the declared weekday-only calendar');
      assert.ok(event.settlementDate! > event.effectiveDate, 'Trade and settlement must be distinct days');
      if (instrument.assetClass === 'bond') assert.ok(paymentDates(instrument).every(date => date < event.effectiveDate || date > event.settlementDate!), `Unsupported coupon interval ${event.id}`);
      const clean = principal(instrument, event), fee = new Exact(event.fee ?? 0);
      const invoice = clean.add(accrued(instrument, event.quantity!, event.settlementDate!).toDecimalPlaces(18)).add(event.type === 'BUY' ? fee : fee.neg());
      pending.set(event.id, { event, invoice }); add(fees, event.portfolioId, fee);
      if (event.type === 'BUY') add(boughtCost, event.portfolioId, clean);
    } else if (event.type === 'SETTLE') {
      const trade = pending.get(event.tradeId!); assert.ok(trade, `Unmatched settlement ${event.id}`);
      assert.equal(event.portfolioId, trade.event.portfolioId); assert.equal(event.effectiveDate, trade.event.settlementDate);
      add(cash, event.portfolioId, trade.invoice.mul(trade.event.type === 'BUY' ? -1 : 1)); pending.delete(event.tradeId!);
    } else {
      const instrument = instruments.get(event.instrumentId!)!, held = quantities.get(`${event.portfolioId}/${instrument.id}`) ?? 0n;
      assert.ok(held > 0n, 'Income on a closed holding'); assert.ok(new Exact(event.amount!).gt(0));
      if (event.type === 'COUPON') {
        assert.equal(instrument.assetClass, 'bond'); assert.ok(paymentDates(instrument).includes(event.effectiveDate));
        const expected = amount(held).mul(instrument.faceValue!).mul(instrument.couponRate!).div(instrument.couponFrequency!).toDecimalPlaces(18);
        assert.equal(new Exact(event.amount!).toFixed(), expected.toFixed(), 'Scheduled coupon amount');
      } else assert.equal(instrument.assetClass, 'equity');
      incomeEvents.set(event.id, event); add(cash, event.portfolioId, new Exact(event.amount!));
    }
    engine.apply(event);
  }
  assert.equal(trades, data.config.transactions); assert.ok(sales > 0, `${shape} must exercise disposals`);
  assert.equal([...engine.states.values()].reduce((count, state) => count + state.pendingTrades.size, 0), pending.size);
  if (shape === 'quarter-end-burst') assert.ok(pending.size > 0); else assert.equal(pending.size, 0);
  for (const { event } of pending.values()) assert.ok(event.settlementDate! > data.asOf);
  const states = [...engine.states.values()];
  const reports = accountingReport(states, engine.instruments, engine.modules, data.prices, data.asOf);
  const holdings = holdingsReport(states, engine.instruments, engine.modules, data.prices, data.asOf);
  const lots = openTaxLotReport(states, engine.instruments, engine.modules, data.prices, data.asOf);
  const disposals = disposalTaxLotReport(states), income = incomeTaxLotReport(states), basis = basisAdjustmentReport(states);
  assert.ok(reconcileTaxLots(lots, reports).every(row => row.reconciled));
  for (const report of reports) {
    const state = engine.states.get(report.portfolioId)!;
    assert.equal(report.cash, cash.get(report.portfolioId)!.toFixed(), 'Independent settled cash invoices');
    assert.equal(state.contributedCapital, capital.get(report.portfolioId)!.toFixed());
    assert.equal(report.fees, (fees.get(report.portfolioId) ?? new Exact(0)).toFixed());
    const invoices = [...pending.values()].filter(row => row.event.portfolioId === report.portfolioId);
    assert.equal(report.payable, invoices.filter(row => row.event.type === 'BUY').reduce((total, row) => total.add(row.invoice), new Exact(0)).toFixed());
    assert.equal(report.receivable, invoices.filter(row => row.event.type === 'SELL').reduce((total, row) => total.add(row.invoice), new Exact(0)).toFixed());
    let expectedMarket = new Exact(0), expectedAccrual = new Exact(0);
    for (const position of state.positions.values()) {
      const instrument = instruments.get(position.instrumentId)!, quantity = amount(quantities.get(`${state.portfolioId}/${position.instrumentId}`) ?? 0n);
      assert.equal(position.quantity, quantity.toFixed());
      assert.equal(sum(position.lots.map(lot => lot.quantity)).toFixed(), quantity.toFixed());
      expectedMarket = expectedMarket.add(quantity.mul(data.prices[instrument.id]).mul(instrument.assetClass === 'bond' ? new Exact(instrument.faceValue!).div(100) : 1));
      expectedAccrual = expectedAccrual.add(accrued(instrument, quantity.toFixed(), data.asOf));
    }
    nearReport(report.marketValue, expectedMarket); nearReport(report.accruedIncome, expectedAccrual);
    nearReport(report.nav, new Exact(report.cash).add(report.receivable).sub(report.payable).add(expectedMarket).add(expectedAccrual));
    const held = holdings.filter(row => row.portfolioId === report.portfolioId);
    assert.equal(sum(held.map(row => row.cleanCostBasis)).toFixed(), report.costBasis);
    nearReport(sum(held.map(row => row.cleanMarketValue)).toFixed(), expectedMarket);
    nearReport(sum(held.map(row => row.accruedInterest)).toFixed(), expectedAccrual);
    const disposed = disposals.filter(row => row.portfolioId === report.portfolioId), earned = income.filter(row => row.portfolioId === report.portfolioId);
    assert.equal(sum(held.map(row => row.cleanCostBasis)).add(sum(disposed.map(row => row.cost))).toFixed(), boughtCost.get(report.portfolioId)!.toFixed());
    assert.equal(sum(disposed.map(row => row.realizedPnl)).toFixed(), report.realizedPnl);
    assert.equal(sum(earned.map(row => row.earnedIncome)).add(sum(disposed.map(row => row.earnedInterest))).toFixed(), report.income);
    assert.equal(sum(basis.filter(row => row.portfolioId === report.portfolioId).map(row => row.adjustment)).toFixed(), '0');
    const journalBalance = new Map<string, Decimal>();
    for (const posting of state.journals) add(journalBalance, posting.eventId, new Exact(posting.debit).sub(posting.credit));
    for (const value of journalBalance.values()) assert.equal(value.toFixed(), '0');
  }
  for (const [id, event] of incomeEvents) assert.equal(sum(income.filter(row => row.eventId === id).map(row => row.grossAmount)).toFixed(), new Exact(event.amount!).toFixed());
  assert.ok([...disposals, ...income, ...basis].every(Object.isFrozen));
  const economicEvents = events.map(({ disposalMethod: _method, lotSelections: _selections, ...event }) => event);
  return { engine, events, economicDigest: digest(economicEvents), nav: consolidate(reports).nav, incomeRows: income.length };
}

for (const shape of WORKLOAD_SHAPES) {
  test(`workload acceptance: ${shape} preserves independently invoiced economics under all six lot policies`, () => {
    let first: ReturnType<typeof independentBook> | undefined;
    for (const method of methods) {
      const result = independentBook(shape, method);
      if (!first) first = result;
      else {
        assert.equal(result.economicDigest, first.economicDigest, 'Lot policy must not silently change the workload');
        assert.equal(result.nav, first.nav, 'Economic NAV must be independent of lot basis policy');
      }
    }
  });
}

test('workload acceptance: reusable streams reproduce exact inputs and a changed seed changes the trades', () => {
  for (const shape of WORKLOAD_SHAPES) {
    const config = compact(shape), data = buildWorkload(config);
    const first = digest(data.events);
    assert.equal(digest(data.events), first, `${shape} reusable stream`);
    assert.equal(digest(buildWorkload(config).events), first, `${shape} independent construction`);
    assert.notEqual(digest(buildWorkload({ ...config, seed: config.seed + 1 }).events), first, `${shape} alternate seed`);
  }
  // A one-bond model cannot trade around its coupon boundary. The deferred
  // daily budget must be private to each iterator, including interleaving.
  const single = buildWorkload(resolveWorkload('bond-income-ladder', 'small', { transactions: 720, portfolios: 1, instruments: 1, holdingsPerPortfolio: 1, seed: 17 }));
  const first = digest(single.events);
  assert.equal(digest(single.events), first);
  const left = single.events[Symbol.iterator](), right = single.events[Symbol.iterator]();
  while (true) { const a = left.next(), b = right.next(); assert.deepEqual(a, b); if (a.done) break; }
});

test('workload acceptance: declared sizes are real independent axes, with sufficient opening-trade budgets', () => {
  assert.equal(new Set(WORKLOAD_SHAPES).size, 8);
  for (const shape of WORKLOAD_SHAPES) {
    const configs = ['small', 'medium', 'large'].map(size => resolveWorkload(shape, size as 'small' | 'medium' | 'large'));
    for (const config of configs) {
      assert.ok(config.transactions >= config.portfolios * config.holdingsPerPortfolio);
      assert.ok(config.holdingsPerPortfolio <= config.instruments);
    }
    assert.ok(configs[0].transactions < configs[1].transactions && configs[1].transactions < configs[2].transactions);
    assert.ok(configs[0].portfolios < configs[1].portfolios && configs[1].portfolios < configs[2].portfolios);
  }
  const small = resolveWorkload('broad-index', 'small'), large = resolveWorkload('broad-index', 'large');
  assert.equal(small.holdingsPerPortfolio, large.holdingsPerPortfolio, 'Broad books preserve the model breadth as accounts and replicated universes scale');
});

test('workload acceptance: impossible, malformed and unsupported configurations fail closed', () => {
  for (const key of ['transactions', 'portfolios', 'instruments', 'holdingsPerPortfolio'] as const) {
    for (const value of [-1, 0, .5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => resolveWorkload('mixed-balanced', 'small', { [key]: value }));
  }
  assert.throws(() => resolveWorkload('mixed-balanced', 'small', { portfolios: 10, holdingsPerPortfolio: 10, transactions: 99 }));
  assert.throws(() => resolveWorkload('mixed-balanced', 'small', { instruments: 4, holdingsPerPortfolio: 5 }));
  assert.throws(() => resolveWorkload('not-a-shape' as WorkloadShape, 'small'));
  assert.throws(() => resolveWorkload('mixed-balanced', 'not-a-size' as 'small'));
  assert.throws(() => resolveWorkload('mixed-balanced', 'small', { method: 'CHEAPEST' as WorkloadMethod }));
  assert.throws(() => resolveWorkload('mixed-balanced', 'small', { mystery: 3 } as never));
  const valid = compact('mixed-balanced');
  assert.throws(() => [...buildWorkload({ ...valid, transactions: -1 }).events]);
  assert.throws(() => buildWorkload({ ...valid, startDate: '2020-01-01' }));
  assert.throws(() => buildWorkload({ ...valid, asOf: '2024-12-31' } as never));
});

function shapeEvents(shape: WorkloadShape, overrides: { portfolios?: number; instruments?: number; holdingsPerPortfolio?: number } = {}) {
  const config = resolveWorkload(shape, 'small', { seed: 10191, transactions: 3000, portfolios: 12, instruments: 64, holdingsPerPortfolio: 8, ...overrides });
  const data = buildWorkload(config), events = [...data.events];
  const trades = events.filter(event => event.type === 'BUY' || event.type === 'SELL');
  const coverage = new Map<string, Set<string>>(), activity = new Map<string, number>();
  const positions = new Map<string, bigint>();
  let fullLiquidations = 0;
  for (const event of trades) {
    const assets = coverage.get(event.portfolioId) ?? new Set<string>(); assets.add(event.instrumentId!); coverage.set(event.portfolioId, assets);
    activity.set(event.portfolioId, (activity.get(event.portfolioId) ?? 0) + 1);
    const key = `${event.portfolioId}/${event.instrumentId}`, before = positions.get(key) ?? 0n, quantity = units(event.quantity!);
    const after = before + (event.type === 'BUY' ? quantity : -quantity); assert.ok(after >= 0n); positions.set(key, after);
    if (event.type === 'SELL' && after === 0n) fullLiquidations++;
  }
  assert.equal(trades.length, config.transactions);
  assert.equal(coverage.size, config.portfolios);
  return { config, data, events, trades, coverage, activity, fullLiquidations };
}

test('workload acceptance: broad index and many-account models exercise distinct breadth and fractional quantities', () => {
  const broad = shapeEvents('broad-index', { portfolios: 4, instruments: 80, holdingsPerPortfolio: 80 });
  for (const assets of broad.coverage.values()) assert.ok(assets.size >= 72, 'Broad books must actually touch their intended model breadth');
  const replicas = shapeEvents('broad-index', { portfolios: 12, instruments: 40, holdingsPerPortfolio: 10 });
  assert.equal(new Set([...replicas.coverage.values()].flatMap(assets => [...assets])).size, 40, 'Replicated broad models must exercise the larger active universe, not only register unused instruments');
  for (const assets of replicas.coverage.values()) assert.equal(assets.size, 10);
  const modelSignatures = [...replicas.coverage.values()].map(assets => [...assets].sort().join(','));
  assert.equal(new Set(modelSignatures).size, 4, 'Accounts share four distinct ten-security models');
  const sma = shapeEvents('sma-many-accounts', { portfolios: 80, instruments: 80, holdingsPerPortfolio: 12 });
  assert.equal(sma.coverage.size, 80);
  assert.ok(sma.trades.some(event => units(event.quantity!) % quantum !== 0n), 'SMA quantities must exercise fractional-share accounting');
  const books = [...sma.coverage.values()].slice(0, 20);
  let greatestOverlap = 0;
  for (let left = 0; left < books.length; left++) for (let right = left + 1; right < books.length; right++) {
    const intersection = [...books[left]].filter(id => books[right].has(id)).length;
    greatestOverlap = Math.max(greatestOverlap, intersection / new Set([...books[left], ...books[right]]).size);
  }
  assert.ok(greatestOverlap >= .5, 'Many accounts must share an actual model, not unrelated uniformly sampled universes');
  assert.ok(Date.parse(sma.data.asOf) - Date.parse(sma.config.startDate) > 600 * 86400000, 'SMA shape must span its stated multiyear history');
});

test('workload acceptance: concentrated and high-turnover books preserve concentration and actual sell activity', () => {
  const concentrated = shapeEvents('concentrated-active');
  for (const assets of concentrated.coverage.values()) assert.ok(assets.size <= concentrated.config.holdingsPerPortfolio * 2, 'A concentrated book cannot silently become the full registered universe');
  assert.ok(concentrated.fullLiquidations > 0, 'Active books must include full position closures as well as partial disposals');
  const active = shapeEvents('high-turnover');
  const sales = active.trades.filter(event => event.type === 'SELL');
  assert.ok(sales.length / active.trades.length > .3, 'A nominal high-turnover workload must execute sells, not oversell-fallback buys');
  const ongoing = active.trades.slice(active.data.openingTrades);
  for (let index = 0; index + 1 < ongoing.length; index += 2) {
    const buy = ongoing[index], sale = ongoing[index + 1];
    assert.equal(buy.type, 'BUY'); assert.equal(sale.type, 'SELL');
    assert.equal(sale.portfolioId, buy.portfolioId); assert.equal(sale.instrumentId, buy.instrumentId);
    assert.equal(sale.quantity, buy.quantity, 'Ongoing round trips must return incremental inventory to its standing opening level');
  }
  const counts = [...active.activity.values()].sort((left, right) => right - left);
  assert.ok(counts.slice(0, Math.ceil(counts.length * .2)).reduce((a, b) => a + b, 0) / active.trades.length > .5, 'Hot portfolios must produce observed activity concentration');
});

test('workload acceptance: bond and mixed workloads actually cross coupon dates and populate income history', () => {
  const ladder = shapeEvents('bond-income-ladder'), mixed = shapeEvents('mixed-balanced');
  assert.ok(ladder.data.instruments.every(instrument => instrument.assetClass === 'bond'));
  const coupons = ladder.events.filter(event => event.type === 'COUPON');
  assert.ok(coupons.length > 0);
  assert.ok(new Set(coupons.map(event => event.effectiveDate.slice(5, 7))).size >= 6, 'A ladder must exercise staggered payments across the year');
  const types = new Set(mixed.events.map(event => event.type));
  for (const required of ['DIVIDEND', 'COUPON', 'WITHDRAWAL'] as const) assert.ok(types.has(required), `Mixed books must exercise ${required}`);
  const instruments = new Map(mixed.data.instruments.map(instrument => [instrument.id, instrument]));
  assert.deepEqual(new Set(mixed.trades.map(event => instruments.get(event.instrumentId!)!.assetClass)), new Set(['equity', 'bond']));
  assert.ok(mixed.events.filter(event => event.type === 'DEPOSIT').length > mixed.config.portfolios, 'Recurring funding must be separate from initial capitalization');
});

test('workload acceptance: deep acquisitions and quarter-end operational bursts are visible in the output', () => {
  const deep = shapeEvents('deep-tax-lots', { portfolios: 2, instruments: 8, holdingsPerPortfolio: 4 });
  assert.ok(Date.parse(deep.data.asOf) - Date.parse(deep.config.startDate) > 1000 * 86400000);
  const engine = new AccountingEngine(deep.data.instruments, { retainJournals: false, retainDisposals: false });
  for (const event of deep.events) engine.apply(event);
  const depths = [...engine.states.values()].flatMap(state => [...state.positions.values()].map(position => position.lots.filter(lot => units(lot.quantity) > 0n).length));
  assert.ok(Math.max(...depths) > 100, 'Deep-lot output must create actual surviving acquisition depth');
  const burst = shapeEvents('quarter-end-burst');
  const quarterWeeks = burst.trades.filter(event => Number(event.effectiveDate.slice(5, 7)) % 3 === 0 && Number(event.effectiveDate.slice(8, 10)) >= 24);
  assert.ok(quarterWeeks.length / burst.trades.length > .35, 'Operational quarter-end bursts must concentrate actual trade arrivals');
  assert.ok(burst.trades.some(event => event.settlementDate! > burst.data.asOf), 'Year-end trade-date holdings must retain pending settlements');
  assert.ok(burst.events.filter(event => event.type === 'SETTLE').length < burst.trades.length);
});
