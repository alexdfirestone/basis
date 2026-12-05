/** Independent bounded global-security oracle. Expected amounts use scaled
 * integers only; production arithmetic, valuation and lot planners never enter
 * expectation construction. USD is the explicitly admitted reporting base. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { AccountingEngine } from '../core/engine.js';
import type { AccountingEvent, Instrument } from '../core/types.js';
import { AccountingService } from '../api/service.js';
import { EventStore } from '../api/store.js';
import { reportBundle } from '../reports/bundle.js';
import { ledgerHistory } from '../reports/ledger-history.js';
import { date, decimal, eventSchema, instrumentSchema } from '../api/schemas.js';
import { generateGlobalSequenceAttacks } from './global-adversarial-sequences.js';

const scale = 10n ** 18n;
export function globalUnits(s: string): bigint {
  assert.match(s, /^-?\d+(?:\.\d{1,18})?$/);
  const negative = s.startsWith('-'), [whole, fraction = ''] = s.replace(/^-/, '').split('.');
  return (negative ? -1n : 1n) * (BigInt(whole) * scale + BigInt(fraction.padEnd(18, '0')));
}
export function globalMoney(n: bigint): string {
  const sign = n < 0n ? '-' : '', value = n < 0n ? -n : n;
  const fraction = (value % scale).toString().padStart(18, '0').replace(/0+$/, '');
  return sign + (value / scale) + (fraction ? '.' + fraction : '');
}
export function globalRoundRatio(n: bigint, denominator: bigint): bigint {
  assert.ok(denominator > 0n);
  const sign = n < 0n ? -1n : 1n, unsigned = n < 0n ? -n : n;
  const quotient = unsigned / denominator, remainder = unsigned % denominator;
  return sign * (quotient + (2n * remainder > denominator || 2n * remainder === denominator && quotient % 2n === 1n ? 1n : 0n));
}
const mul = (a: bigint, b: bigint) => globalRoundRatio(a * b, scale);
const u = globalUnits, m = globalMoney;
const event = (id: string, type: AccountingEvent['type'], date: string, fields: Partial<AccountingEvent> = {}): AccountingEvent =>
  ({ id, type, portfolioId: 'P', effectiveDate: date, recordedAt: date + 'T12:00:00Z', ...fields });
type Fields = Record<string, string | number | boolean | null>;
export interface GlobalExpected {
  accounting: Fields;
  holdings?: Fields[];
  openTaxLots?: Fields[];
  disposalTaxLots?: Fields[];
  incomeTaxLots?: Fields[];
  currencyCash?: Fields[];
  pendingCurrencyBalances?: Fields[];
}
export interface GlobalQuery { asOf: string; knownAt?: string; prices: Record<string, string>; expected: GlobalExpected }
export interface GlobalHistoryExpected {
  snapshots: { date:string;nav:string;contributedCapital:string;cumulativePnl:Record<string,string> }[];
  periods: { from:string;to:string;openingNav:string;closingNav:string;externalFlowAtEnd:string;pnl:string;periodReturn:string;pnlComponents:Record<string,string> }[];
  timeWeightedReturn:string;
}
export interface GlobalHistoryQuery { knownAt?:string;checkpoints:{date:string;prices:Record<string,string>}[];expected:GlobalHistoryExpected }
export interface GlobalAttack {
  id: string; family: string; seed: number; instruments: Instrument[]; events: AccountingEvent[]; queries: GlobalQuery[];
  pooled?: boolean; rejection?: { events: AccountingEvent[]; pattern: string };
  scope: string;
  warmupPrices?: Record<string, string>;
  pooledInstruments?: string[];
  histories?: GlobalHistoryQuery[];
}

export const globalAttackFamilies = Object.freeze(['trade-settlement-mark-fx', 'corrected-historical-fx', 'atomic-missing-settlement-fx',
  'currency-minor-half-even', 'local-base-lot-fifo', 'local-base-lot-lifo', 'local-base-lot-hifo', 'local-base-lot-lofo', 'local-base-lot-specific', 'local-base-lot-pooled_average',
  'foreign-income-lineage', 'bond-purchased-accrual-fx', 'fund-entitlement-after-liquidation', 'discount-accretion-local-base', 'fx-component-half-even',
  'pooled-fund-roc-exhaustion', 'foreign-tender-unsettled', 'icma-long-stub-fx-bridge','variable-global-sequence']);
export function validateGlobalParameters(seed: number, count: number): void {
  assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Seed must be a uint32');
  assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 10000, 'Cases per family must be between 1 and 10000');
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  assert.ok(Object.keys(value).every(key => allowed.includes(key)), 'Unknown ' + label + ' field');
}
function pricesShape(value: unknown): void {
  assert.ok(record(value), 'Prices must be a record');
  for (const price of Object.values(value)) decimal.parse(price);
}
export function validateGlobalCorpus(input: unknown, seed: number): asserts input is GlobalAttack[] {
  assert.ok(Array.isArray(input) && input.length > 0, 'Corpus must be a nonempty array');
  const ids = new Set<string>();
  for (const c of input) {
    assert.ok(record(c), 'Case must be an object');
    keys(c, ['id','family','seed','instruments','events','queries','pooled','rejection','scope','warmupPrices','pooledInstruments','histories'], 'case');
    assert.ok(typeof c.id === 'string' && /^[a-z][a-z0-9_-]*$/.test(c.id) && !ids.has(c.id), 'Case IDs must be unique safe names'); ids.add(c.id);
    assert.ok(typeof c.family === 'string' && globalAttackFamilies.includes(c.family), 'Unknown attack family');
    assert.equal(c.seed, seed, 'Saved corpus seed mismatch');
    assert.ok(typeof c.scope === 'string' && c.scope.length > 0, 'Case scope required');
    assert.ok(c.pooled === undefined || typeof c.pooled === 'boolean', 'Invalid pooled flag');
    assert.ok(Array.isArray(c.instruments) && c.instruments.length > 0, 'Instruments required'); c.instruments.forEach(i => instrumentSchema.parse(i));
    const instrumentIds=new Set((c.instruments as Instrument[]).map(i=>i.id));
    if(c.pooledInstruments!==undefined)assert.ok(Array.isArray(c.pooledInstruments)&&new Set(c.pooledInstruments).size===c.pooledInstruments.length&&c.pooledInstruments.every(id=>typeof id==='string'&&instrumentIds.has(id)), 'Invalid pooled instrument scope');
    assert.ok(Array.isArray(c.events) && c.events.length > 0, 'Events required'); c.events.forEach(e => eventSchema.parse(e));
    if (c.warmupPrices !== undefined) pricesShape(c.warmupPrices);
    if (c.rejection !== undefined) {
      assert.ok(record(c.rejection), 'Invalid rejection'); keys(c.rejection, ['events','pattern'], 'rejection');
      assert.ok(Array.isArray(c.rejection.events) && c.rejection.events.length > 0, 'Rejected events required'); c.rejection.events.forEach(e => eventSchema.parse(e));
      assert.ok(typeof c.rejection.pattern === 'string' && c.rejection.pattern.length > 0, 'Rejection pattern required'); new RegExp(c.rejection.pattern);
    }
    assert.ok(Array.isArray(c.queries) && c.queries.length > 0, 'Queries required');
    for (const q of c.queries) {
      assert.ok(record(q), 'Query must be an object'); keys(q, ['asOf','knownAt','prices','expected'], 'query'); date.parse(q.asOf); pricesShape(q.prices);
      assert.ok(q.knownAt === undefined || typeof q.knownAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(q.knownAt) && Number.isFinite(Date.parse(q.knownAt)), 'Invalid query knownAt');
      assert.ok(record(q.expected), 'Expected outcomes required'); keys(q.expected, ['accounting','holdings','openTaxLots','disposalTaxLots','incomeTaxLots','currencyCash','pendingCurrencyBalances'], 'expected');
      assert.ok(record(q.expected.accounting) && typeof q.expected.accounting.nav === 'string', 'Expected accounting NAV required'); decimal.parse(q.expected.accounting.nav);
      const fieldShape = (value: unknown) => { assert.ok(record(value) && Object.keys(value).length > 0, 'Expected fields required'); for (const field of Object.values(value)) assert.ok(field === null || typeof field === 'string' || typeof field === 'boolean' || typeof field === 'number' && Number.isFinite(field), 'Invalid expected scalar'); };
      fieldShape(q.expected.accounting);
      for (const key of ['holdings','openTaxLots','disposalTaxLots','incomeTaxLots']) if (q.expected[key] !== undefined) {
        assert.ok(Array.isArray(q.expected[key]), 'Expected rows must be arrays');
        for (const row of q.expected[key]) { fieldShape(row); assert.ok(typeof row[key === 'holdings' ? 'instrumentId' : 'lotId'] === 'string', 'Expected row identity required'); }
      }
      for(const key of ['currencyCash','pendingCurrencyBalances'])if(q.expected[key]!==undefined){assert.ok(Array.isArray(q.expected[key]),'Expected currency rows must be arrays');for(const row of q.expected[key]){fieldShape(row);assert.ok(typeof row.currency==='string','Expected currency identity required');if(key==='pendingCurrencyBalances')assert.ok(typeof row.tradeId==='string','Expected pending identity required');}}
    }
    if(c.histories!==undefined){assert.ok(Array.isArray(c.histories)&&c.histories.length>0,'History queries required');for(const h of c.histories){
      assert.ok(record(h),'History query must be an object');keys(h,['knownAt','checkpoints','expected'],'history query');
      assert.ok(h.knownAt===undefined||typeof h.knownAt==='string'&&Number.isFinite(Date.parse(h.knownAt)),'Invalid history knownAt');
      assert.ok(Array.isArray(h.checkpoints)&&h.checkpoints.length>=2,'At least two history checkpoints required');let previous='';
      for(const p of h.checkpoints){assert.ok(record(p),'Invalid history checkpoint');keys(p,['date','prices'],'history checkpoint');date.parse(p.date);assert.ok(typeof p.date==='string'&&p.date>previous,'History dates must increase');previous=p.date;pricesShape(p.prices);}
      assert.ok(record(h.expected),'History expectations required');keys(h.expected,['snapshots','periods','timeWeightedReturn'],'history expected');decimal.parse(h.expected.timeWeightedReturn);
      assert.ok(Array.isArray(h.expected.snapshots)&&h.expected.snapshots.length===h.checkpoints.length,'Expected history snapshot count');
      assert.ok(Array.isArray(h.expected.periods)&&h.expected.periods.length===h.checkpoints.length-1,'Expected history period count');
      const components=(value:unknown)=>{assert.ok(record(value),'Expected P&L components');const names=['realized','unrealized','recognizedIncome','netAccruedIncome','fees','rounding'];keys(value,names,'P&L component');for(const name of names)decimal.parse(value[name]);};
      for(const s of h.expected.snapshots){assert.ok(record(s),'Expected history snapshot');keys(s,['date','nav','contributedCapital','cumulativePnl'],'expected snapshot');date.parse(s.date);decimal.parse(s.nav);decimal.parse(s.contributedCapital);components(s.cumulativePnl);}
      for(const p of h.expected.periods){assert.ok(record(p),'Expected history period');keys(p,['from','to','openingNav','closingNav','externalFlowAtEnd','pnl','periodReturn','pnlComponents'],'expected period');date.parse(p.from);date.parse(p.to);for(const k of ['openingNav','closingNav','externalFlowAtEnd','pnl','periodReturn'])decimal.parse(p[k]);components(p.pnlComponents);}
    }}
  }
}

export function generateGlobalAttacks(seed: number, count: number): GlobalAttack[] {
  validateGlobalParameters(seed, count);
  let state = seed >>> 0;
  const rand = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  const cases: GlobalAttack[] = [];
  const add = (family: string, index: number, data: Omit<GlobalAttack, 'id' | 'family' | 'seed'>) => cases.push({ id: `${family}-${seed}-${index}`, family, seed, ...data, warmupPrices: { ...(data.warmupPrices ?? data.queries[0].prices) } });
  for (let i = 0; i < count; i++) {
    const currency = ['EUR', 'GBP', 'CAD', 'AUD', 'CHF'][rand(5)];
    const instruments: Instrument[] = [{ id: 'E', assetClass: 'equity', currency: currency as Instrument['currency'], name: 'Foreign share' }];
    const quantity = u(String(1 + rand(9))), price = u(String(5 + rand(15))), mark = price + u(String(1 + rand(7)));
    const funding = u('1000'), fundingRate = u(m(BigInt(10 + rand(5)) * scale / 10n));
    const tradeRate = BigInt(10 + rand(9)) * scale / 10n, settleRate = BigInt(10 + rand(9)) * scale / 10n;
    const localCost = mul(quantity, price), baseCost = mul(localCost, tradeRate), capital = mul(funding, fundingRate);
    const fx = BigInt(10 + rand(9)) * scale / 10n;
    const cashFunding = event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: m(funding), fxRate: m(fundingRate) });
    const buy = event('buy', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: m(quantity), price: m(price), fxRate: m(tradeRate), settlementDate: '2025-01-06' });
    const settle = event('buy-settle', 'SETTLE', '2025-01-06', { tradeId: 'buy', fxRate: m(settleRate) });
    const expectedBuy = (rate: bigint, settled: boolean): GlobalExpected => {
      const cashLocal = funding - (settled ? localCost : 0n), cashBasis = mul(cashLocal, fundingRate);
      const cash = mul(cashLocal, rate), market = mul(mul(quantity, mark), rate);
      const payable = settled ? 0n : mul(localCost, rate), pendingFx = settled ? 0n : baseCost - payable;
      const realized = settled ? baseCost - mul(localCost, fundingRate) : 0n;
      return { accounting: { cash: m(cash), receivable: '0', payable: m(payable), marketValue: m(market), costBasis: m(baseCost),
        realizedPnl: m(realized), income: '0', fees: '0', nav: m(cash - payable + market),
        unrealizedPnl: m(market - baseCost + cash - cashBasis + pendingFx), unsettledFxUnrealized: m(pendingFx) },
        holdings: [{ instrumentId: 'E', currency, quantity: m(quantity), cleanCostBasis: m(baseCost), cleanMarketValue: m(market), localCleanCostBasis: m(localCost), localCleanMarketValue: m(mul(quantity, mark)) }],
        openTaxLots: [{ lotId: 'buy', remainingQuantity: m(quantity), remainingCleanCostBasis: m(baseCost), localRemainingCleanCostBasis: m(localCost), acquisitionFxRate: m(tradeRate) }],
        disposalTaxLots: [], incomeTaxLots: [] };
    };
    const query = (asOf: string, rate: bigint, settled: boolean): GlobalQuery => ({ asOf, prices: { E: m(mark), ['FX:' + currency]: m(rate) }, expected: expectedBuy(rate, settled) });
    add('trade-settlement-mark-fx', i, { instruments, events: [cashFunding, buy, settle],
      queries: [query('2025-01-03', fx, false), query('2025-01-06', fx, true), query('2025-01-07', fx + u('0.3'), true)],
      scope: 'Independent local/security/cash/obligation bridge; trade and settlement FX differ; last checkpoint has no transactions.' });

    // A revision changes only the trade-date conversion; settlement still names
    // the original ID. Old knowledge must preserve the original USD basis.
    const revisedRate = tradeRate + u('0.1'), revisedCost = mul(localCost, revisedRate);
    const corrected = { ...buy, id: 'buy-corrected', supersedes: 'buy', fxRate: m(revisedRate), recordedAt: '2025-01-10T12:00:00Z' };
    const newExpected = expectedBuy(fx, true);
    newExpected.accounting.costBasis = m(revisedCost);
    newExpected.accounting.realizedPnl = m(revisedCost - mul(localCost, fundingRate));
    newExpected.accounting.unrealizedPnl = m(u(String(newExpected.accounting.unrealizedPnl)) - revisedCost + baseCost);
    Object.assign(newExpected.holdings![0], { cleanCostBasis: m(revisedCost) });
    Object.assign(newExpected.openTaxLots![0], { lotId: 'buy-corrected', remainingCleanCostBasis: m(revisedCost), acquisitionFxRate: m(revisedRate) });
    add('corrected-historical-fx', i, { instruments, events: [cashFunding, buy, settle, corrected], queries: [
      { ...query('2025-01-07', fx, true), knownAt: '2025-01-08T12:00:00Z' },
      { asOf: '2025-01-07', prices: { E: m(mark), ['FX:' + currency]: m(fx) }, expected: newExpected },
    ], scope: 'Correction resolves original settlement reference and separates current versus old knownAt; input mutation and service cache re-query checked.' });

    const bad = event('bad-settle', 'SETTLE', '2025-01-06', { tradeId: 'buy' });
    add('atomic-missing-settlement-fx', i, { instruments, events: [cashFunding, buy], queries: [query('2025-01-03', fx, false)],
      rejection: { events: [event('innocent', 'DEPOSIT', '2025-01-04', { amount: '1' }), bad], pattern: 'FX|fx|rate' },
      scope: 'Failed multi-event settlement must preserve USD cash, foreign cash, obligations, lots, journals, durable audit chain and cache.' });

    // Three exact minor-unit half ties: EUR 0.005 -> 0; 0.015 -> .02;
    // JPY .5 -> 0; 1.5 -> 2. A zero invoice is valid for an actual share gift.
    const roundedCurrency = rand(2) ? 'JPY' : 'EUR', places = roundedCurrency === 'JPY' ? 0 : 2;
    const coefficient = 1n + BigInt(rand(7)) * 2n;
    const exactPrice = coefficient * scale / (2n * 10n ** BigInt(places));
    const localRounded = globalRoundRatio(coefficient, 2n) * scale / 10n ** BigInt(places);
    const rate = u(roundedCurrency === 'JPY' ? '0.01' : '1.1'), amount = u('100');
    add('currency-minor-half-even', i, { instruments: [{ ...instruments[0], currency: roundedCurrency as Instrument['currency'] }], events: [
      event('capital', 'DEPOSIT', '2025-01-02', { currency: roundedCurrency, amount: '100', fxRate: m(rate) }),
      event('rounded', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '1', price: m(exactPrice), fxRate: m(rate), settlementDate: '2025-01-06' }),
    ], queries: [{ asOf: '2025-01-03', prices: { E: m(localRounded), ['FX:' + roundedCurrency]: m(rate) }, expected: {
      accounting: { cash: m(mul(amount, rate)), payable: m(mul(localRounded, rate)), costBasis: m(mul(localRounded, rate)), nav: m(mul(amount, rate)), realizedPnl: '0', income: '0', fees: '0' },
      openTaxLots: [{ lotId: 'rounded', localRemainingCleanCostBasis: m(localRounded), remainingCleanCostBasis: m(mul(localRounded, rate)) }],
    } }], scope: 'Literal currency-minor half-even tie oracle; does not use implementation currency metadata.' });

    for (const method of ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'] as const) {
      const pooled = method === 'POOLED_AVERAGE', takeA = ['FIFO', 'HIFO'].includes(method);
      const disposedBase = u(pooled ? '17.5' : takeA ? '20' : '15'), disposedLocal = u(pooled ? '12.5' : takeA ? '10' : '15');
      const acquisitionId = pooled || takeA ? 'a' : 'b';
      const sales = event('sale', 'SELL', '2025-01-07', { instrumentId: 'E', quantity: '1', price: '30', fxRate: '1.5', settlementDate: '2025-01-09',
        ...(pooled ? {} : { disposalMethod: method }), ...(method === 'SPECIFIC' ? { lotSelections: [{ lotId: 'b', quantity: '1' }] } : {}) });
      const expected = (settled: boolean): GlobalExpected => {
        const cash = u(settled ? '1176' : '1140'), cashBasis = u(settled ? '1001' : '950'), receivable = u(settled ? '0' : '36');
        const realized = u(settled ? '71' : '65') - disposedBase, cost = u('70') - disposedBase;
        return { accounting: { cash: m(cash), receivable: m(receivable), payable: '0', marketValue: '108', costBasis: m(cost),
          realizedPnl: m(realized), income: '0', fees: '0', nav: '1284', unrealizedPnl: m(u('108') - cost + cash - cashBasis - (settled ? 0n : u('9'))) },
          holdings: [{ instrumentId: 'E', quantity: '3', cleanCostBasis: m(cost), localCleanCostBasis: m(u('50') - disposedLocal) }],
          disposalTaxLots: [{ lotId: acquisitionId, method, quantity: '1', cost: m(disposedBase), proceeds: '45', realizedPnl: m(u('45') - disposedBase), localCost: m(disposedLocal), localProceeds: '30', localRealizedPnl: m(u('30') - disposedLocal) }], incomeTaxLots: [] };
      };
      add('local-base-lot-' + method.toLowerCase(), i, { instruments, pooled, events: [
        event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: '1000', fxRate: '1' }),
        event('a', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '2', price: '10', fxRate: '2', settlementDate: '2025-01-03' }),
        event('as', 'SETTLE', '2025-01-03', { tradeId: 'a', fxRate: '1.3' }),
        event('b', 'BUY', '2025-01-06', { instrumentId: 'E', quantity: '2', price: '15', fxRate: '1', settlementDate: '2025-01-06' }),
        event('bs', 'SETTLE', '2025-01-06', { tradeId: 'b', fxRate: '1.8' }), sales,
        event('ss', 'SETTLE', '2025-01-09', { tradeId: 'sale', fxRate: '1.7' }),
      ], queries: ['2025-01-07', '2025-01-09'].map((asOf, j) => ({ asOf, prices: { E: '30', ['FX:' + currency]: '1.2' }, expected: expected(Boolean(j)) })),
      scope: 'All five selectors plus explicit pooled book; intentionally inverted local/base HIFO order; receivable FX and settlement cash basis.' });
    }

    const income = mul(quantity, u('2')), dividendRate = u('1.7'), localCash = funding - localCost + income;
    const cashBasis = mul(funding - localCost, fundingRate) + mul(income, dividendRate);
    const foreignCashValue = mul(localCash, fx), marketValue = mul(mul(quantity, mark), fx);
    add('foreign-income-lineage', i, { instruments, events: [cashFunding, buy, settle,
      event('dividend', 'DIVIDEND', '2025-01-07', { instrumentId: 'E', amount: m(income), fxRate: m(dividendRate) })],
      queries: [{ asOf: '2025-01-08', prices: { E: m(mark), ['FX:' + currency]: m(fx) }, expected: {
        accounting: { cash: m(foreignCashValue), receivable: '0', payable: '0', income: m(mul(income, dividendRate)),
          realizedPnl: m(baseCost - mul(localCost, fundingRate)), nav: m(foreignCashValue + marketValue),
          unrealizedPnl: m(foreignCashValue - cashBasis + marketValue - baseCost) },
        incomeTaxLots: [{ lotId: 'buy', eventId: 'dividend', quantity: m(quantity), grossAmount: m(mul(income, dividendRate)), earnedIncome: m(mul(income, dividendRate)), recoveredAccrued: '0' }],
      } }], scope: 'Dividend belongs to the original foreign acquisition and enters foreign cash at the payment FX rate.' });

    add('bond-purchased-accrual-fx', i, { instruments: [{ id: 'B', name: 'Foreign fixed bond', assetClass: 'bond', currency: currency as Instrument['currency'],
      faceValue: '3650', couponRate: '0.1', couponFrequency: 1, dayCount: 'ACT/365', issueDate: '2025-01-01', maturityDate: '2026-01-01' }], events: [
      event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: '5000', fxRate: '1' }),
      event('bond-buy', 'BUY', '2025-01-11', { instrumentId: 'B', quantity: '1', price: '100', fxRate: '1.2', settlementDate: '2025-01-21' }),
      event('bond-settle', 'SETTLE', '2025-01-21', { tradeId: 'bond-buy', fxRate: '1.3' }),
      event('coupon', 'COUPON', '2026-01-01', { instrumentId: 'B', amount: '365', fxRate: '1.5' }),
      event('redeem', 'BOND_REDEEM', '2026-01-01', { instrumentId: 'B', fxRate: '1.6' }),
    ], queries: [
      { asOf: '2025-01-21', prices: { B: '100', ['FX:' + currency]: '1.4' }, expected: {
        accounting: { cash: '1862', payable: '0', receivable: '0', marketValue: '5110', accruedIncome: '28', costBasis: '4380', realizedPnl: '734', income: '0', nav: '7000' },
        openTaxLots: [{ lotId: 'bond-buy', remainingCleanCostBasis: '4380', localRemainingCleanCostBasis: '3650', remainingPurchasedAccrued: '24', localRemainingPurchasedAccrued: '20' }],
      } },
      { asOf: '2026-01-01', prices: { ['FX:' + currency]: '1.7' }, expected: {
        accounting: { cash: '9086.5', payable: '0', receivable: '0', marketValue: '0', accruedIncome: '0', costBasis: '0', realizedPnl: '2200', income: '517.5', nav: '9086.5', unrealizedPnl: '1369' },
        openTaxLots: [], holdings: [],
        disposalTaxLots: [{ lotId: 'bond-buy', method: 'MATURITY', quantity: '1', cost: '4380', proceeds: '5840', realizedPnl: '1460', localCost: '3650', localProceeds: '3650', localRealizedPnl: '0' }],
        incomeTaxLots: [{ lotId: 'bond-buy', eventId: 'coupon', quantity: '1', grossAmount: '547.5', recoveredAccrued: '24', earnedIncome: '517.5', localGrossAmount: '365', localRecoveredAccrued: '20', localEarnedIncome: '345', accruedFxRealized: '6' }],
      } },
    ], scope: 'Purchased coupon interest is local20/historicalUSD24; recovered local20 at1.5 realizes USD6 FX separately from USD517.5 earned coupon income; redemption FX remains in disposal history.' });

    const reinvest = rand(2) === 1;
    add('fund-entitlement-after-liquidation', i, { instruments: [{ ...instruments[0], assetClass: 'fund' }], events: [
      event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: '1000', fxRate: '1' }),
      event('fund-buy', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '2', price: '10', fxRate: '1.2', settlementDate: '2025-01-06' }),
      event('fund-settle', 'SETTLE', '2025-01-06', { tradeId: 'fund-buy', fxRate: '1.3' }),
      event('declaration', 'FUND_DISTRIBUTION', '2025-01-07', { instrumentId: 'E', ordinaryPerShare: '1', capitalGainPerShare: '0.5', returnOfCapitalPerShare: '8', payDate: '2025-01-13', fxRate: '1.4' }),
      event('sale', 'SELL', '2025-01-08', { instrumentId: 'E', quantity: '2', price: '12', fxRate: '1.6', settlementDate: '2025-01-10' }),
      event('sale-settle', 'SETTLE', '2025-01-10', { tradeId: 'sale', fxRate: '1.7' }),
      event('payment', 'FUND_DISTRIBUTION_PAYMENT', '2025-01-13', { instrumentId: 'E', declarationId: 'declaration', confirmedGrossAmount: '19', fxRate: '1.8',
        election: reinvest ? { kind: 'REINVEST', price: '10', sharesIssued: '1.5' } : { kind: 'CASH' } }),
    ], queries: [
      { asOf: '2025-01-07', prices: { E: '10', ['FX:' + currency]: '1.5' }, expected: {
        accounting: { cash: '1470', payable: '0', receivable: '28.5', marketValue: '30', costBasis: '4.8', realizedPnl: '7.2', income: '4.2', nav: '1528.5', unrealizedPnl: '517.1' },
        openTaxLots: [{ lotId: 'fund-buy', remainingQuantity: '2', remainingCleanCostBasis: '4.8', localRemainingCleanCostBasis: '4' }],
      } },
      { asOf: '2025-01-13', prices: { E: '10', ['FX:' + currency]: '2' }, expected: {
        accounting: { cash: reinvest ? '2016' : '2046', payable: '0', receivable: '0', marketValue: reinvest ? '30' : '0', costBasis: reinvest ? '27' : '0', realizedPnl: '50.8', income: '4.2', nav: '2046', unrealizedPnl: '991' },
        openTaxLots: reinvest ? [{ lotId: 'payment', remainingQuantity: '1.5', remainingCleanCostBasis: '27', localRemainingCleanCostBasis: '15', acquisitionFxRate: '1.8' }] : [],
        disposalTaxLots: [{ lotId: 'fund-buy', quantity: '2', cost: '4.8', proceeds: '38.4', realizedPnl: '33.6', localCost: '4', localProceeds: '24', localRealizedPnl: '20' }],
        incomeTaxLots: [
          { lotId: 'fund-buy', eventId: 'declaration', type: 'FUND_ORDINARY', quantity: '2', grossAmount: '2.8', earnedIncome: '2.8' },
          { lotId: 'fund-buy', eventId: 'declaration', type: 'FUND_CAPITAL_GAIN', quantity: '2', grossAmount: '1.4', earnedIncome: '1.4' },
          { lotId: 'fund-buy', eventId: 'declaration', type: 'FUND_RETURN_OF_CAPITAL', quantity: '2', grossAmount: '22.4', earnedIncome: '0', localExcessGain: '0', securityFxRealized: '3.2' },
        ],
      } },
    ], scope: 'Ex-date income and ROC receivable survives full sale; payment FX realizes independently; optional reinvestment opens new payment-date basis while closed-lot entitlement survives.' });

    add('discount-accretion-local-base', i, { instruments: [{ id: 'D', assetClass: 'discount-debt', name: 'Foreign discount debt', currency: currency as Instrument['currency'],
      faceValue: '100', issueDate: '2025-01-01', maturityDate: '2025-01-11', accretionMethod: 'STRAIGHT_LINE' }], events: [
      event('capital', 'DEPOSIT', '2025-01-01', { currency, amount: '1000', fxRate: '1' }),
      event('discount-buy', 'BUY', '2025-01-01', { instrumentId: 'D', quantity: '1', price: '90', fxRate: '1.2', settlementDate: '2025-01-01' }),
      event('discount-settle', 'SETTLE', '2025-01-01', { tradeId: 'discount-buy', fxRate: '1.3' }),
      event('accrete', 'DISCOUNT_ACCRETION', '2025-01-06', { instrumentId: 'D', fxRate: '1.4' }),
      event('mature', 'DISCOUNT_MATURITY', '2025-01-11', { instrumentId: 'D', fxRate: '1.6' }),
    ], queries: [
      { asOf: '2025-01-06', prices: { D: '95', ['FX:' + currency]: '1.5' }, expected: {
        accounting: { cash: '1365', marketValue: '142.5', costBasis: '115', realizedPnl: '18', income: '7', unrealizedPnl: '482.5', nav: '1507.5' },
        openTaxLots: [{ lotId: 'discount-buy', remainingQuantity: '1', remainingCleanCostBasis: '115', localRemainingCleanCostBasis: '95' }],
      } },
      { asOf: '2025-01-11', prices: { ['FX:' + currency]: '1.7' }, expected: {
        accounting: { cash: '1717', marketValue: '0', costBasis: '0', realizedPnl: '55', income: '15', unrealizedPnl: '647', nav: '1717' }, openTaxLots: [],
        disposalTaxLots: [{ lotId: 'discount-buy', cost: '123', proceeds: '160', realizedPnl: '37', localCost: '100', localProceeds: '100', localRealizedPnl: '0' }],
        incomeTaxLots: [{ eventId: 'accrete', lotId: 'discount-buy', earnedIncome: '7', localEarnedIncome: '5' }, { eventId: 'mature', lotId: 'discount-buy', earnedIncome: '8', localEarnedIncome: '5' }],
      } },
    ], scope: 'Local contractual accretion uses independently literal half-period target; base carrying cost accumulates each dated income FX rather than replacing historical basis.' });

    const buyRate = u('1.23456789012345675'), sellRate = u('1.11111111111111115');
    const buyPrincipal = mul(u('0.01'), buyRate), buyFee = buyPrincipal;
    const salePrincipal = mul(u('0.03'), sellRate), saleFee = mul(u('0.01'), sellRate);
    const buyGain = buyPrincipal + buyFee - u('0.02');
    const saleGain = salePrincipal - buyPrincipal, saleSettlementGain = u('0.034') - (salePrincipal - saleFee);
    add('fx-component-half-even', i, { instruments, events: [
      event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: '1', fxRate: '1' }),
      event('tiny-buy', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '1', price: '0.01', fee: '0.01', fxRate: m(buyRate), settlementDate: '2025-01-06' }),
      event('tiny-settle', 'SETTLE', '2025-01-06', { tradeId: 'tiny-buy', fxRate: m(buyRate) }),
      event('tiny-sale', 'SELL', '2025-01-07', { instrumentId: 'E', quantity: '1', price: '0.03', fee: '0.01', fxRate: m(sellRate), settlementDate: '2025-01-09' }),
      event('sale-settle', 'SETTLE', '2025-01-09', { tradeId: 'tiny-sale', fxRate: '1.7' }),
    ], queries: [
      { asOf: '2025-01-06', prices: { E: '0.01', ['FX:' + currency]: '2' }, expected: {
        accounting: { cash: '1.96', payable: '0', receivable: '0', marketValue: '0.02', costBasis: m(buyPrincipal), fees: m(buyFee),
          realizedPnl: m(buyGain), income: '0', nav: '1.98', unrealizedPnl: m(u('1') - buyPrincipal) },
        openTaxLots: [{ lotId: 'tiny-buy', remainingQuantity: '1', remainingCleanCostBasis: m(buyPrincipal), localRemainingCleanCostBasis: '0.01', remainingAcquisitionFees: m(buyFee) }],
      } },
      { asOf: '2025-01-09', prices: { ['FX:' + currency]: '2' }, expected: {
        accounting: { cash: '2', payable: '0', receivable: '0', marketValue: '0', costBasis: '0', fees: m(buyFee + saleFee),
          realizedPnl: m(buyGain + saleGain + saleSettlementGain), income: '0', nav: '2', unrealizedPnl: '0.986' }, openTaxLots: [],
        disposalTaxLots: [{ lotId: 'tiny-buy', quantity: '1', cost: m(buyPrincipal), proceeds: m(salePrincipal), fees: m(saleFee), acquisitionFees: m(buyFee), realizedPnl: m(saleGain), localCost: '0.01', localProceeds: '0.03', localFees: '0.01', localAcquisitionFees: '0.01' }],
      } },
    ], scope: 'Independent signed integer half-even conversion of principal and fees; component sum deliberately differs by a ledger unit from converting the local net obligation, requiring explicit settlement FX residual conservation.' });

    const remainingPool = globalRoundRatio(u('80') * u('30'), u('70'));
    const firstPoolLot = globalRoundRatio(remainingPool, 4n);
    add('pooled-fund-roc-exhaustion', i, { instruments: [{ ...instruments[0], assetClass: 'fund' }], pooled: true, events: [
      event('capital', 'DEPOSIT', '2025-01-01', { currency, amount: '1000', fxRate: '1' }),
      event('a', 'BUY', '2025-01-02', { instrumentId: 'E', quantity: '1', price: '10', fxRate: '2', settlementDate: '2025-01-02' }),
      event('as', 'SETTLE', '2025-01-02', { tradeId: 'a', fxRate: '1.3' }),
      event('b', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '3', price: '20', fxRate: '1', settlementDate: '2025-01-03' }),
      event('bs', 'SETTLE', '2025-01-03', { tradeId: 'b', fxRate: '1.4' }),
      event('roc-first', 'FUND_DISTRIBUTION', '2025-01-07', { instrumentId: 'E', ordinaryPerShare: '0', capitalGainPerShare: '0', returnOfCapitalPerShare: '10', fxRate: '1.5', payDate: '2025-01-08' }),
      event('pay-first', 'FUND_DISTRIBUTION_PAYMENT', '2025-01-08', { instrumentId: 'E', declarationId: 'roc-first', confirmedGrossAmount: '40', election: { kind: 'CASH' }, fxRate: '1.7' }),
      event('roc-last', 'FUND_DISTRIBUTION', '2025-01-09', { instrumentId: 'E', ordinaryPerShare: '0', capitalGainPerShare: '0', returnOfCapitalPerShare: '10', fxRate: '1.6', payDate: '2025-01-10' }),
      event('pay-last', 'FUND_DISTRIBUTION_PAYMENT', '2025-01-10', { instrumentId: 'E', declarationId: 'roc-last', confirmedGrossAmount: '40', election: { kind: 'CASH' }, fxRate: '1.7' }),
      event('sale', 'SELL', '2025-01-13', { instrumentId: 'E', quantity: '4', price: '10', fxRate: '1.8', settlementDate: '2025-01-15' }),
      event('sale-settle', 'SETTLE', '2025-01-15', { tradeId: 'sale', fxRate: '1.9' }),
    ], queries: [
      { asOf: '2025-01-07', prices: { E: '20', ['FX:' + currency]: '1.5' }, expected: {
        accounting: { cash: '1395', receivable: '60', payable: '0', marketValue: '120', costBasis: m(remainingPool),
          realizedPnl: m(remainingPool - u('10')), income: '0', nav: '1575', unrealizedPnl: m(u('585') - remainingPool) },
        openTaxLots: [{ lotId: 'a', remainingQuantity: '1', remainingCleanCostBasis: m(firstPoolLot), localRemainingCleanCostBasis: '7.5' },
          { lotId: 'b', remainingQuantity: '3', remainingCleanCostBasis: m(remainingPool - firstPoolLot), localRemainingCleanCostBasis: '22.5' }],
      } },
      { asOf: '2025-01-15', prices: { ['FX:' + currency]: '2' }, expected: {
        accounting: { cash: '2100', receivable: '0', payable: '0', marketValue: '0', costBasis: '0', realizedPnl: '142', income: '0', nav: '2100', unrealizedPnl: '958' }, openTaxLots: [],
        disposalTaxLots: [{ lotId: 'a', quantity: '1', method: 'POOLED_AVERAGE', cost: '0', proceeds: '18', localCost: '0', localProceeds: '10' },
          { lotId: 'b', quantity: '3', method: 'POOLED_AVERAGE', cost: '0', proceeds: '54', localCost: '0', localProceeds: '30' }],
        incomeTaxLots: [{ lotId: 'a', eventId: 'roc-first', type: 'FUND_RETURN_OF_CAPITAL', localExcessGain: '0', earnedIncome: '0' },
          { lotId: 'b', eventId: 'roc-first', type: 'FUND_RETURN_OF_CAPITAL', localExcessGain: '0', earnedIncome: '0' },
          { lotId: 'a', eventId: 'roc-last', type: 'FUND_RETURN_OF_CAPITAL', localExcessGain: '2.5', earnedIncome: '0' },
          { lotId: 'b', eventId: 'roc-last', type: 'FUND_RETURN_OF_CAPITAL', localExcessGain: '7.5', earnedIncome: '0' }],
      } },
    ], scope: 'Two separately pooled local/USD acquisitions, fractional historical basis recovery, second ROC exhausts basis and creates local excess gain, full sale removes every rounded residual while historical entitlements survive.' });

    const cashConsumed = globalRoundRatio(u('1042') * u('20'), u('1030'));
    add('foreign-tender-unsettled', i, { instruments, events: [
      event('capital', 'DEPOSIT', '2025-01-02', { currency, amount: '1000', fxRate: '1' }),
      event('buy', 'BUY', '2025-01-03', { instrumentId: 'E', quantity: '2', price: '10', fxRate: '1.2', settlementDate: '2025-01-06' }),
      event('tender', 'EQUITY_CASH_TENDER', '2025-01-04', { instrumentId: 'E', cashPerShare: '15', fxRate: '1.4' }),
      event('settle', 'SETTLE', '2025-01-06', { tradeId: 'buy', fxRate: '1.6' }),
    ], queries: [
      { asOf: '2025-01-04', prices: { ['FX:' + currency]: '1.5' }, expected: {
        accounting: { cash: '1545', payable: '30', receivable: '0', costBasis: '0', marketValue: '0', income: '0', realizedPnl: '18', unrealizedPnl: '497', nav: '1515' },
        openTaxLots: [], holdings: [], disposalTaxLots: [{ lotId: 'buy', saleEventId: 'tender', method: 'CASH_TENDER', quantity: '2', cost: '24', proceeds: '42', realizedPnl: '18', localCost: '20', localProceeds: '30', localRealizedPnl: '10' }],
      } },
      { asOf: '2025-01-06', prices: { ['FX:' + currency]: '1.8' }, expected: {
        accounting: { cash: '1818', payable: '0', receivable: '0', costBasis: '0', marketValue: '0', income: '0', realizedPnl: m(u('42') - cashConsumed), unrealizedPnl: m(u('776') + cashConsumed), nav: '1818' },
        openTaxLots: [], holdings: [], disposalTaxLots: [{ lotId: 'buy', saleEventId: 'tender', method: 'CASH_TENDER', quantity: '2', cost: '24', proceeds: '42', realizedPnl: '18', localCost: '20', localProceeds: '30', localRealizedPnl: '10' }],
      } },
    ], scope: 'Tender closes a trade-date holding while its acquisition payable remains outstanding; later settlement consumes a mixed-basis currency pool without losing closed-lot history.' });

    add('icma-long-stub-fx-bridge', i, { instruments: [{ id: 'B', name: 'Long first coupon', assetClass: 'bond', currency: currency as Instrument['currency'],
      faceValue: '366', couponRate: '1', couponFrequency: 2, dayCount: 'ACT/ACT ICMA', issueDate: '2024-02-10', maturityDate: '2025-03-31', schedule: { stub: 'LONG_FIRST', endOfMonth: true } }], events: [
      event('capital', 'DEPOSIT', '2024-02-10', { currency, amount: '1000', fxRate: '1' }),
      event('stub-buy', 'BUY', '2024-02-10', { instrumentId: 'B', quantity: '1', price: '100', fxRate: '1.1', settlementDate: '2024-02-10' }),
      event('stub-settle', 'SETTLE', '2024-02-10', { tradeId: 'stub-buy', fxRate: '1.2' }),
      event('long-coupon', 'COUPON', '2024-09-30', { instrumentId: 'B', amount: '233', fxRate: '1.3' }),
      event('regular-coupon', 'COUPON', '2025-03-31', { instrumentId: 'B', amount: '183', fxRate: '1.5' }),
      event('stub-redeem', 'BOND_REDEEM', '2025-03-31', { instrumentId: 'B', fxRate: '1.6' }),
    ], queries: [
      { asOf: '2024-03-31', prices: { B: '100', ['FX:' + currency]: '1.25' }, expected: {
        accounting: { cash: '792.5', marketValue: '457.5', costBasis: '402.6', accruedIncome: '62.5', realizedPnl: '36.6', income: '0', unrealizedPnl: '213.4', nav: '1312.5' },
      } },
      { asOf: '2024-09-30', prices: { B: '100', ['FX:' + currency]: '1.4' }, expected: {
        accounting: { cash: '1213.8', marketValue: '512.4', costBasis: '402.6', accruedIncome: '0', realizedPnl: '36.6', income: '302.9', unrealizedPnl: '386.7', nav: '1726.2' },
      } },
      { asOf: '2025-03-31', prices: { ['FX:' + currency]: '1.7' }, expected: {
        accounting: { cash: '2407.2', marketValue: '0', costBasis: '0', accruedIncome: '0', realizedPnl: '219.6', income: '577.4', unrealizedPnl: '610.2', nav: '2407.2' }, openTaxLots: [],
        incomeTaxLots: [{ eventId: 'long-coupon', lotId: 'stub-buy', grossAmount: '302.9', earnedIncome: '302.9', localGrossAmount: '233' },
          { eventId: 'regular-coupon', lotId: 'stub-buy', grossAmount: '274.5', earnedIncome: '274.5', localGrossAmount: '183' }],
        disposalTaxLots: [{ lotId: 'stub-buy', method: 'MATURITY', cost: '402.6', proceeds: '585.6', realizedPnl: '183', localCost: '366', localProceeds: '366' }],
      } },
    ], scope: 'Independent ICMA long-stub fractions: first50days/366 plus regular183/366 gives233local coupon on366face; next regular coupon183. Exercises calendar-day-count through foreign coupon/accrual/redemption accounting.' });
  }
  return [...cases,...generateGlobalSequenceAttacks(seed,count)];
}

type Bundle = ReturnType<typeof reportBundle>;
function fields(actual: unknown, expected: Fields, path: string): number {
  assert.ok(actual !== null && typeof actual === 'object', path + ' exists');
  for (const [key, value] of Object.entries(expected)) assert.equal((actual as Record<string, unknown>)[key], value, path + '.' + key);
  return Object.keys(expected).length + 1;
}
export function assertGlobalExpected(actual: Bundle, expected: GlobalExpected): number {
  assert.equal(actual.accounting.length, 1, 'exact portfolio count');
  assert.equal(actual.accounting[0].portfolioId, 'P', 'portfolio identity');
  let checks = 2 + fields(actual.accounting[0], expected.accounting, 'accounting');
  for (const key of ['holdings', 'openTaxLots', 'disposalTaxLots', 'incomeTaxLots'] as const) if (expected[key]) {
    assert.equal(actual[key].length, expected[key]!.length, key + ' exact row count'); checks++;
    for (let i = 0; i < expected[key]!.length; i++) checks += fields(actual[key][i], expected[key]![i], key + '[' + i + ']');
  }
  for(const key of ['currencyCash','pendingCurrencyBalances'] as const)if(expected[key]){
    const rows=actual.accounting[0][key]??[];
    assert.equal(rows.length,expected[key]!.length,key+' exact row count');checks++;
    for(let i=0;i<expected[key]!.length;i++)checks+=fields(rows[i],expected[key]![i],key+'['+i+']');
  }
  assert.equal(actual.lotReconciliation.length, 1, 'exact reconciliation count');
  assert.equal(actual.lotReconciliation[0].portfolioId, 'P', 'reconciliation identity');
  assert.ok(actual.lotReconciliation[0].reconciled, 'local/base lot reconciliation'); checks += 3;
  return checks;
}
export function assertGlobalHistory(actual: unknown, expected: GlobalHistoryExpected): number {
  assert.ok(record(actual),'History output exists');
  assert.equal(actual.timeWeightedReturn,expected.timeWeightedReturn,'history.timeWeightedReturn');
  assert.ok(Array.isArray(actual.snapshots)&&Array.isArray(actual.periods),'History rows exist');
  assert.equal(actual.snapshots.length,expected.snapshots.length,'history snapshot count');
  assert.equal(actual.periods.length,expected.periods.length,'history period count');let checks=4;
  const snapshots=actual.snapshots,periods=actual.periods;
  expected.snapshots.forEach((snapshot,i)=>{const {cumulativePnl,...scalars}=snapshot;checks+=fields(snapshots[i],scalars,'history.snapshots['+i+']');checks+=fields(snapshots[i].cumulativePnl,cumulativePnl,'history.snapshots['+i+'].cumulativePnl');});
  expected.periods.forEach((period,i)=>{const {pnlComponents,...scalars}=period;checks+=fields(periods[i],scalars,'history.periods['+i+']');checks+=fields(periods[i].pnlComponents,pnlComponents,'history.periods['+i+'].pnlComponents');});
  return checks;
}
const historyInput=(query:GlobalHistoryQuery)=>({flowTiming:'end-of-day' as const,portfolioIds:['P'],knownAt:query.knownAt,checkpoints:query.checkpoints});
function snapshot(value: unknown): string { return JSON.stringify(value, (_key, item) => item instanceof Map || item instanceof Set ? [...item] : item); }
export function evaluateGlobalAttack(c: GlobalAttack, serviceMode = true): { checks: number; outcomes: unknown[] } {
  const pooledInstruments=c.pooledInstruments??(c.pooled?['E']:[]);
  const options = pooledInstruments.length ? { pooledAverageCostBooks: { P: pooledInstruments } } : {};
  const outcomes: unknown[] = []; let checks = 0;
  const directory = serviceMode ? mkdtempSync(join(tmpdir(), 'portfolio-global-attack-')) : undefined;
  const storePath = directory ? join(directory, 'book.sqlite') : undefined;
  const store = storePath ? new EventStore(storePath) : undefined;
  let storeClosed = false;
  try {
    let service: AccountingService | undefined;
    if (store) {
      store.appendInstruments(c.instruments);
      if (pooledInstruments.length) store.appendBookPolicies(pooledInstruments.map(instrumentId=>({ portfolioId: 'P', instrumentId, method: 'POOLED_AVERAGE' })));
      service = new AccountingService(store);
      // Query each committed prefix to populate caches before a later revision.
      for (const e of c.events) {
        if(e.supersedes&&c.histories?.length){const actual=JSON.parse(service.ledgerHistoryJson(historyInput(c.histories[0])));outcomes.push({mode:'service-history-warmup',actual});}
        service.appendEvents([e]);
        if (e.type === 'SETTLE') service.reportJson('accounting', { asOf: e.effectiveDate, prices: c.warmupPrices ?? c.queries[0].prices, includeJournals: false });
      }
    }
    for(const query of c.histories??[]){
      const actual=ledgerHistory(c.instruments,c.events,historyInput(query),options);
      outcomes.push({mode:'core-history',knownAt:query.knownAt,actual});checks+=assertGlobalHistory(actual,query.expected);
      if(service){const actual=JSON.parse(service.ledgerHistoryJson(historyInput(query)));outcomes.push({mode:'service-history',knownAt:query.knownAt,actual});checks+=assertGlobalHistory(actual,query.expected);}
    }
    for (const query of c.queries) {
      const engine = new AccountingEngine(c.instruments, options);
      engine.replay(c.events, { asOf: query.asOf, knownAt: query.knownAt });
      const actual = reportBundle(engine.states.values(), engine.instruments, engine.modules, query.prices, query.asOf);
      outcomes.push({ mode: 'core', asOf: query.asOf, knownAt: query.knownAt, actual });
      checks += assertGlobalExpected(actual, query.expected);
      const journals = new Map<string, bigint>();
      for (const state of engine.states.values()) for (const j of state.journals) journals.set(j.eventId, (journals.get(j.eventId) ?? 0n) + u(j.debit) - u(j.credit));
      for (const [id, balance] of journals) { assert.equal(balance, 0n, 'journal balance ' + id); checks++; }
      if (service) {
        const input = { asOf: query.asOf, knownAt: query.knownAt, prices: query.prices, includeJournals: true };
        const before = service.reportJson('bundle', input), fromService: Bundle = JSON.parse(before);
        outcomes.push({ mode: 'service', asOf: query.asOf, knownAt: query.knownAt, actual: fromService });
        checks += assertGlobalExpected(fromService, query.expected);
        // A caller owns parsed JSON; mutating it must not poison stored cache.
        const mutable = JSON.parse(before) as Bundle;
        mutable.accounting[0].nav = '999';
        assert.equal(service.reportJson('bundle', input), before, 'detached cached response'); checks++;
      }
    }
    if (c.rejection) {
      const engine = new AccountingEngine(c.instruments, options); engine.replay(c.events);
      const before = snapshot(engine.states);
      assert.throws(() => engine.prepareBatch(c.rejection!.events).commit(), new RegExp(c.rejection.pattern)); checks++;
      assert.equal(snapshot(engine.states), before, 'core failure atomicity'); checks++;
      if (store && service) {
        const query = c.queries[0], input = { asOf: query.asOf, knownAt: query.knownAt, prices: query.prices, includeJournals: true };
        const cached = service.reportJson('bundle', input), integrity = snapshot(store.verifyIntegrity()), events = snapshot(store.events());
        assert.throws(() => service!.appendEvents(c.rejection!.events), new RegExp(c.rejection.pattern)); checks++;
        assert.equal(snapshot(store.verifyIntegrity()), integrity, 'audit failure atomicity'); checks++;
        assert.equal(snapshot(store.events()), events, 'source failure atomicity'); checks++;
        assert.equal(service.reportJson('bundle', input), cached, 'cached failure atomicity'); checks++;
      }
    }
    if (store && service && storePath) {
      const integrity = store.verifyIntegrity();
      store.close(); storeClosed = true;
      const reopened = new EventStore(storePath);
      try {
        assert.deepEqual(reopened.verifyIntegrity(), integrity, 'reopened durable audit chain'); checks++;
        const cold = new AccountingService(reopened);
        for (const query of c.queries) {
          const actual: Bundle = JSON.parse(cold.reportJson('bundle', { asOf: query.asOf, knownAt: query.knownAt, prices: query.prices, includeJournals: true }));
          outcomes.push({ mode: 'reopened-service', asOf: query.asOf, knownAt: query.knownAt, actual });
          checks += assertGlobalExpected(actual, query.expected);
        }
        for(const query of c.histories??[]){const actual=JSON.parse(cold.ledgerHistoryJson(historyInput(query)));outcomes.push({mode:'reopened-service-history',knownAt:query.knownAt,actual});checks+=assertGlobalHistory(actual,query.expected);}
      } finally { reopened.close(); }
    }
    return { checks, outcomes };
  } catch (error) {
    if (error instanceof Error) (error as Error & { globalOutcomes?: unknown[] }).globalOutcomes = outcomes;
    throw error;
  } finally {
    if (!storeClosed) store?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
function bindings(): Record<string, string> {
  const files: Record<string, string> = {};
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const visit = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a,b) => order(a.name,b.name))) { const file = join(dir, entry.name); if (entry.isDirectory()) visit(file); else if (entry.isFile()) files[relative(process.cwd(), file)] = hash(readFileSync(file)); } };
  visit(resolve('src'));
  // Compiled execution must attest the JavaScript actually loaded, even if it
  // differs from the current TypeScript source. TS execution binds its source.
  const executedRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if (executedRoot !== resolve('src')) visit(executedRoot);
  for (const file of ['package.json', 'package-lock.json']) files[file] = hash(readFileSync(file));
  files['runtime:' + process.execPath] = hash(readFileSync(process.execPath));
  const packages = new Set<string>();
  const bindPackage = (entry: string) => {
    let dir = dirname(entry);
    while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
    if (!existsSync(join(dir, 'package.json'))) throw new Error('Cannot bind runtime dependency ' + entry);
    if (packages.has(dir)) return; packages.add(dir); visit(dir);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), require = createRequire(join(dir, 'package.json'));
    for (const name of Object.keys(manifest.dependencies ?? {}).sort(order)) bindPackage(require.resolve(name));
    for (const name of Object.keys(manifest.optionalDependencies ?? {}).sort(order)) {
      try { bindPackage(require.resolve(name + '/package.json')); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
      }
    }
  };
  const require = createRequire(import.meta.url);
  for (const name of ['decimal.js', 'zod', 'tsx']) bindPackage(require.resolve(name));
  return Object.fromEntries(Object.entries(files).sort(([a],[b]) => order(a,b)));
}
/** Minimize checkpoints only: histories and financial expectations remain exact.
 * Removing financial events without recalculating the oracle would be unsound. */
const failureFingerprint = (error: unknown) => error instanceof Error ? error.name + '\n' + error.message : String(error);
/** A failed execution environment is not a financial counterexample to shrink. */
export function isGlobalInfrastructureFailure(error: unknown): boolean {
  const seen = new Set<Error>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && /^(?:E(?:NOSPC|IO|NOMEM|ACCES|PERM|MFILE|NFILE|NOENT|PIPE|CONNRESET|TIMEDOUT)|SQLITE_(?:FULL|IOERR|NOMEM|CANTOPEN)(?:_.*)?)$/.test(code)) return true;
  }
  return false;
}
export function minimizeGlobalCheckpoints(c: GlobalAttack, originalError: unknown): GlobalAttack {
  if (isGlobalInfrastructureFailure(originalError)) return c;
  const expectedFailure = failureFingerprint(originalError);
  for (const query of c.queries) {
    const reduced = { ...c, queries: [query], warmupPrices: { ...(c.warmupPrices ?? c.queries[0].prices) } };
    try { evaluateGlobalAttack(reduced); } catch (error) {
      if (isGlobalInfrastructureFailure(error)) return c;
      if (failureFingerprint(error) === expectedFailure) return reduced;
    }
  }
  return c;
}
export function runGlobalAttacks(seed: number, count: number, output: string, corpusPath?: string) {
  validateGlobalParameters(seed, count);
  if (existsSync(output)) throw new Error('Output exists; prior evidence must be preserved');
  mkdirSync(output, { recursive: true });
  const startedAt = new Date().toISOString();
  try {
  const supplied = corpusPath ? readFileSync(corpusPath, 'utf8') : undefined;
  const corpus: unknown = supplied === undefined ? generateGlobalAttacks(seed, count) : JSON.parse(supplied);
  validateGlobalCorpus(corpus, seed);
  const before = bindings();
  const frozen = JSON.stringify(corpus, null, 2) + '\n'; writeFileSync(join(output, 'corpus.json'), frozen);
  writeFileSync(join(output, 'results.json'), JSON.stringify({ version: 1, status: 'running', startedAt, seed, casesPerFamily: count, sourceDigest: hash(JSON.stringify(before)), corpusSha256: hash(frozen) }, null, 2) + '\n');
  const rows = corpus.map(c => {
    try { const outcome = evaluateGlobalAttack(c); writeFileSync(join(output, c.id + '.outcome.json'), JSON.stringify(outcome, null, 2) + '\n'); return { id: c.id, family: c.family, status: 'passed', checks: outcome.checks }; }
    catch (error) {
      const detail = { case: c, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null,
        actualOutcomes: error instanceof Error ? (error as Error & { globalOutcomes?: unknown[] }).globalOutcomes ?? [] : [],
        classification: isGlobalInfrastructureFailure(error) ? 'infrastructure failure; not a financial counterexample' : 'untriaged: implementation, oracle, or contract mismatch',
        failureFingerprint: failureFingerprint(error), minimized: minimizeGlobalCheckpoints(c, error),
        minimization: isGlobalInfrastructureFailure(error) ? 'not attempted: infrastructure failure; original case retained' : 'checkpoint-only; same error name/message required; entire financial history, warm-up prices and independent expected values preserved' };
      writeFileSync(join(output, c.id + '.failure.json'), JSON.stringify(detail, null, 2) + '\n');
      return { id: c.id, family: c.family, status: 'failed', checks: 0, error: detail.error };
    }
  });
  const after = bindings(), sourceUnchanged = JSON.stringify(before) === JSON.stringify(after);
  const report = { version: 1, startedAt, finishedAt: new Date().toISOString(), seed, casesPerFamily: count,
    corpusSource: corpusPath ?? null, originalCorpusSha256: supplied === undefined ? null : hash(supplied), corpusSha256: hash(frozen), sourceFiles: before, sourceDigest: hash(JSON.stringify(before)), sourceUnchanged,
    status: sourceUnchanged && rows.every(r => r.status === 'passed') ? 'passed' : 'failed', totalCases: rows.length, passedCases: rows.filter(r => r.status === 'passed').length,
    checks: rows.reduce((sum, row) => sum + row.checks, 0), families: [...new Set(corpus.map(c => c.family))], rows,
    runtime: { node: process.version, versions: process.versions, executingDriver: fileURLToPath(import.meta.url), executingImplementationRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..') },
    bindingScope: 'Current src tree, actual executing source/compiled implementation tree, package manifests, Node executable, decimal.js/zod/tsx package trees and installed declared runtime dependencies including optional native packages.',
    scope: 'Bounded independently specified USD-base foreign-security cases, core, SQLite service and reopened SQLite service. Many later families vary currency only; fresh seeds do not imply fresh financial structures. No external custodian observations, arbitrary-history fuzzing, non-USD reporting base, or complete world calendars. No performance evidence.' };
  writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n'); return report;
  } catch (error) {
    writeFileSync(join(output, 'results.json'), JSON.stringify({ version: 1, status: 'failed', fatal: true, startedAt, finishedAt: new Date().toISOString(), seed, casesPerFamily: count,
      error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null }, null, 2) + '\n');
    throw error;
  }
}
export function parseGlobalAttackArgs(argv: string[]) {
  const allowed = new Set(['--seed', '--cases-per-family', '--output', '--corpus']);
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) { const key = argv[i], value = argv[i + 1]; if (!allowed.has(key) || !value || value.startsWith('--') || args.has(key)) throw new Error('Invalid CLI option ' + key); args.set(key, value); }
  const seedText = args.get('--seed') ?? '73013', countText = args.get('--cases-per-family') ?? '8';
  assert.match(seedText, /^\d+$/, 'Seed must be an unsigned decimal integer'); assert.match(countText, /^\d+$/, 'Count must be an unsigned decimal integer');
  const seed = Number(seedText), count = Number(countText); validateGlobalParameters(seed, count);
  return { seed, count, output: args.get('--output') ?? `artifacts/instrument-completion-20261202/global-adversarial-${seed}`, corpusPath: args.get('--corpus') };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseGlobalAttackArgs(process.argv.slice(2));
  const report = runGlobalAttacks(args.seed, args.count, args.output, args.corpusPath);
  console.log(JSON.stringify({ status: report.status, cases: report.totalCases, passed: report.passedCases, checks: report.checks, sourceUnchanged: report.sourceUnchanged }));
  if (report.status !== 'passed') process.exitCode = 1;
}
