import { D, assertLedgerAmount, decimal, positive, validDate } from './money.js';
import { currencyCode, periodInterest, termModules } from '../instruments/term-contracts.js';
import type {
  AccountingEvent, AssetClass, ForeignCashBalance, Instrument, InstrumentModule, Lot, LotDisposal,
  LotIncome, PortfolioState, Position, ReportRow, TermAssetClass, TermEventType,
} from './types.js';

type Money = InstanceType<typeof D>;
type Post = (account: string, signed: Money, lotId?: string,local?:Money,currency?:string) => void;
const zero = () => new D(0);
const rounded = (value: Money) => value.toDecimalPlaces(18);
function checked(value: Money, label: string) {
  assertLedgerAmount(value, label);
  return value.toFixed();
}
const moduleByClass = new Map(termModules.map(module => [module.assetClass, module]));
export function isTermAsset(assetClass: AssetClass): assetClass is TermAssetClass {
  return moduleByClass.has(assetClass);
}

const eventFields: Record<TermEventType, string[]> = {
  FX_SPOT: ['payCurrency', 'receiveCurrency', 'payAmount', 'receiveAmount', 'fxRates'],
  FORWARD_OPEN: [], FORWARD_DELIVER: ['fxRates'],
  FRN_SUBSCRIBE: ['quantity'], FRN_FIX: ['benchmarkRate'], FRN_COUPON: ['amount'], FRN_REDEEM: [],
  OPTION_OPEN: ['quantity', 'price'], OPTION_EXPIRE: ['underlyingPrice'],
  REPO_OPEN: [], REPO_CLOSE: ['amount'],
  SWAP_OPEN: [], SWAP_FIX: ['benchmarkRate'], SWAP_PAY: ['amount'], SWAP_SETTLE: [],
};
const envelopes = new Set(['id', 'portfolioId', 'type', 'effectiveDate', 'recordedAt', 'supersedes']);
function requireFields(event: AccountingEvent, allowed: string[]) {
  for (const key of Object.keys(event)) {
    if (!envelopes.has(key) && !allowed.includes(key)) throw new Error('Unsupported ' + event.type + ' field: ' + key);
  }
}
export function isTermEvent(event: AccountingEvent): boolean {
  if (Object.hasOwn(eventFields, event.type)) return true;
  const hasTerms = event.currency !== undefined || event.fxRate !== undefined || event.fxRates !== undefined ||
    event.payCurrency !== undefined || event.receiveCurrency !== undefined || event.payAmount !== undefined ||
    event.receiveAmount !== undefined || event.benchmarkRate !== undefined || event.underlyingPrice !== undefined;
  if (!hasTerms) return false;
  if (event.type === 'DEPOSIT' || event.type === 'WITHDRAWAL') return true;
  throw new Error('Currency or contract fields are incompatible with ' + event.type);
}

function fxRate(currency: string, rate: string | undefined) {
  if (currency !== 'USD') return positive(rate, 'USD rate for ' + currency);
  if (rate !== undefined && !positive(rate, 'USD rate').eq(1)) throw new Error('USD rate must be one');
  return new D(1);
}
function translated(units: Money, rate: Money) {
  const result = rounded(units.mul(rate));
  if (!units.isZero() && result.isZero()) throw new Error('Currency transaction rounds to zero');
  assertLedgerAmount(result, 'USD value');
  return result;
}
export function foreignCashValuation(state: PortfolioState, prices: Record<string,string>) {
  let market = zero(), cost = zero();
  const rows: NonNullable<ReportRow['currencyCash']> = [];
  for (const [currency, balance] of state.foreignCash ?? []) {
    if (new D(balance.quantity).isZero()) continue;
    const key = 'FX:' + currency;
    const value = rounded(new D(balance.quantity).mul(fxRate(currency, Object.hasOwn(prices, key) ? prices[key] : undefined)));
    rows.push({currency, quantity: balance.quantity, costBasis: balance.basis, marketValue: value.toFixed(),
      unrealizedPnl: value.sub(balance.basis).toFixed()});
    market = market.add(value);
    cost = cost.add(balance.basis);
  }
  return {market: market.toFixed(), cost: cost.toFixed(), unrealized: market.sub(cost).toFixed(), rows};
}

/** Stage currency purchases and weighted-basis disposals together. USD journals
 * carry each foreign account at historical book cost until its currency is spent. */
export function currencyBook(state: PortfolioState, instruments: Map<string,Instrument>, post: Post, audit=false) {
  const foreignCash = new Map(state.foreignCash);
  let cash = new D(state.cash), realized = zero(), capital = new D(state.contributedCapital);
  function move(currency: string, units: Money, value: Money, receipt: boolean) {
    if (currency === 'USD') {
      cash = receipt ? cash.add(units) : cash.sub(units);
      if (cash.lt(0)) throw new Error('Insufficient USD cash');
      assertLedgerAmount(cash, 'USD cash');
      post('cash', receipt ? units : units.neg(),undefined,audit?(receipt?units:units.neg()):undefined,audit?currency:undefined);
      return {bookAmount:units,gain:zero()};
    }
    if (instruments.has('FX:' + currency)) throw new Error('Instrument ID conflicts with FX mark for ' + currency);
    const previous: ForeignCashBalance = foreignCash.get(currency) ?? {quantity: '0', basis: '0'};
    const quantity = new D(previous.quantity), basis = new D(previous.basis);
    if (!receipt && units.gt(quantity)) throw new Error('Insufficient ' + currency + ' cash');
    if (units.isZero()) return {bookAmount:zero(),gain:zero()};
    const bookAmount = receipt ? value : units.eq(quantity) ? basis : rounded(basis.mul(units).div(quantity));
    const delta = receipt ? bookAmount : bookAmount.neg();
    const nextQuantity = receipt ? quantity.add(units) : quantity.sub(units);
    if (nextQuantity.isZero()) foreignCash.delete(currency);
    else foreignCash.set(currency, {quantity: checked(nextQuantity, 'currency units'), basis: checked(basis.add(delta), 'currency basis')});
    post('cash:' + currency, delta,undefined,audit?(receipt?units:units.neg()):undefined,audit?currency:undefined);
    if (!receipt) {
      const gain = value.sub(bookAmount);
      realized = realized.add(gain);
      post(audit?'cash_fx_realized':'realized_pnl', gain.neg(),undefined,audit?zero():undefined,audit?currency:undefined);
    }
    return {bookAmount,gain:receipt?zero():value.sub(bookAmount)};
  }
  function exchange(terms: Pick<Instrument, 'payCurrency'|'receiveCurrency'|'payAmount'|'receiveAmount'>,
                    rates: AccountingEvent['fxRates'], spot: boolean) {
    const pay = currencyCode(terms.payCurrency), receive = currencyCode(terms.receiveCurrency);
    if (pay === receive || !rates || typeof rates !== 'object' || Array.isArray(rates)) throw new Error('Two currencies and dated FX rates required');
    for (const key of Object.keys(rates)) if (key !== pay && key !== receive) throw new Error('Unrelated transaction FX rate ' + key);
    const payUnits = positive(terms.payAmount, 'pay amount'), receiveUnits = positive(terms.receiveAmount, 'receive amount');
    const payRate = fxRate(pay, Object.hasOwn(rates, pay) ? rates[pay] : undefined);
    const receiveRate = fxRate(receive, Object.hasOwn(rates, receive) ? rates[receive] : undefined);
    if (spot && !payUnits.mul(payRate).eq(receiveUnits.mul(receiveRate))) throw new Error('Spot legs must have equal translated values');
    const payValue = translated(payUnits, payRate), receiveValue = translated(receiveUnits, receiveRate);
    if(audit&&spot)post('fx_clearing',payValue,undefined,payUnits,pay);
    move(pay, payUnits, payValue, false);
    move(receive, receiveUnits, receiveValue, true);
    if(audit&&spot)post('fx_clearing',receiveValue.neg(),undefined,receiveUnits.neg(),receive);
    const gain = receiveValue.sub(payValue);
    realized = realized.add(gain);
    post('realized_pnl', gain.neg());
    return gain;
  }
  function flow(event: AccountingEvent) {
    const currency = currencyCode(event.currency ?? 'USD'), units = positive(event.amount, 'cash flow amount');
    const value = translated(units, fxRate(currency, event.fxRate)), receipt = event.type === 'DEPOSIT';
    move(currency, units, value, receipt);
    const signed = receipt ? value : value.neg();
    capital = capital.add(signed);
    assertLedgerAmount(capital, 'contributed capital');
    post('capital', signed.neg(),undefined,audit?units.mul(receipt?-1:1):undefined,audit?currency:undefined);
  }
  function commitPlan(additionalGain = zero()) {
    const totalGain = checked(new D(state.realizedPnl).add(realized).add(additionalGain), 'realized gain');
    return () => {
      state.cash = cash.toFixed();
      state.foreignCash = foreignCash;
      state.contributedCapital = capital.toFixed();
      state.realizedPnl = totalGain;
    };
  }
  return {exchange, flow, move, commitPlan};
}

function periodStart(instrument: Instrument, index: number) {
  return index ? instrument.paymentDates![index - 1] : instrument.issueDate!;
}
function couponAccrual(instrument: Instrument, position: Position, date: string) {
  const term = position.term!, start = periodStart(instrument, term.couponIndex);
  if (date < start) throw new Error('Valuation predates current coupon period');
  if (date === start) return zero();
  if (term.benchmarkRate === undefined) throw new Error('Missing period benchmark fixing');
  if (instrument.assetClass === 'floating-rate-note') {
    const principal = new D(instrument.faceValue!).mul(position.quantity).toFixed();
    return periodInterest(principal, new D(term.benchmarkRate).add(instrument.spread!).toFixed(), start, date);
  }
  // Each contractual leg settles at ledger precision before netting.
  const fixed = periodInterest(instrument.notional!, instrument.fixedRate!, start, date);
  const floating = periodInterest(instrument.notional!, term.benchmarkRate, start, date);
  return instrument.swapSide === 'PAY_FIXED' ? floating.sub(fixed) : fixed.sub(floating);
}
export function termValuation(instrument: Instrument, position: Position, prices: Record<string,string>, asOf: string,
                              module = moduleByClass.get(instrument.assetClass)) {
  validDate(asOf);
  const term = position.term;
  if (!module || !term) throw new Error('Missing contract state or instrument module');
  if (term.closed) return {market: '0', accrued: '0', cost: '0'};
  if (asOf < term.openedDate || asOf >= (instrument.expiryDate ?? instrument.maturityDate!))
    throw new Error('Open contract outside valuation lifecycle: ' + instrument.id);
  const couponProduct = instrument.assetClass === 'floating-rate-note' || instrument.assetClass === 'swap';
  if (couponProduct && instrument.paymentDates![term.couponIndex] <= asOf) throw new Error('Overdue coupon for ' + instrument.id);
  const price = instrument.assetClass === 'repo' ? '0' : Object.hasOwn(prices, instrument.id) ? prices[instrument.id] : undefined;
  if (price === undefined) throw new Error('Missing price for ' + instrument.id);
  const market = module.marketValue(instrument, position.quantity, price, asOf);
  const accrued = couponProduct ? couponAccrual(instrument, position, asOf).toFixed() :
    module.accruedInterest(instrument, position.quantity, asOf);
  const cost = instrument.assetClass === 'repo' ? new D(instrument.principal!).mul(instrument.repoSide === 'LEND' ? 1 : -1).toFixed()
    : position.lots.reduce((total, lot) => total.add(lot.cost), zero()).toFixed();
  return {market, accrued, cost};
}

/** Borrowers can pledge only settled equities. Unsettled sales already reduce
 * position.quantity on trade date and are therefore absent from available units. */
export function freeSettledEquity(state: PortfolioState, instrumentId: string) {
  let available = new D(state.positions.get(instrumentId)?.quantity ?? 0).sub(state.encumbered?.get(instrumentId) ?? 0);
  for (const trade of state.pendingTrades.values()) for (const leg of trade.unsettledEquities ?? []) {
    if (leg.instrumentId === instrumentId) available = available.sub(leg.quantity);
  }
  return available;
}

/** Corporate actions transform a pending purchase's security units too. Its
 * cash invoice still settles by the original trade ID. */
export function planCollateralAction(state: PortfolioState, event: AccountingEvent): () => void {
  if (state.encumbered?.has(event.instrumentId!)) throw new Error('Corporate action requires release of pledged collateral first');
  const edits = new Map<string, {instrumentId:string;quantity:string}[]>();
  for (const [id, trade] of state.pendingTrades) {
    const legs = trade.unsettledEquities;
    const source = legs?.find(leg => leg.instrumentId === event.instrumentId);
    if (!source || !legs) continue;
    if (event.type === 'EQUITY_CASH_TENDER') {
      // The monetary trade payable stays outstanding. Its retired shares can
      // no longer reserve units of a subsequent holding for repo collateral.
      edits.set(id, legs.filter(leg => leg.instrumentId !== source.instrumentId));
      continue;
    }
    const split = event.type === 'EQUITY_SPLIT';
    const targetId = split ? source.instrumentId : event.targetInstrumentId!;
    const transformed = new D(source.quantity).mul(positive(event.ratio, 'share ratio'));
    const quantities = new Map(legs.map(leg => [leg.instrumentId, leg.quantity]));
    if (event.type !== 'EQUITY_SPINOFF') quantities.delete(source.instrumentId);
    quantities.set(targetId, checked(transformed.add(quantities.get(targetId) ?? '0'), 'unsettled corporate action units'));
    edits.set(id, [...quantities].map(([instrumentId, quantity]) => ({instrumentId, quantity})));
  }
  return () => {
    for (const [id, unsettledEquities] of edits) state.pendingTrades.set(id, {...state.pendingTrades.get(id)!, unsettledEquities});
  };
}
function collateralCheck(state: PortfolioState, instrument: Instrument, instruments: Map<string,Instrument>) {
  const id = instrument.collateralInstrumentId!;
  if (instruments.get(id)?.assetClass !== 'equity') throw new Error('Repo collateral must reference a registered equity');
  if (instruments.get(id)?.currency !== 'USD') throw new Error('Foreign repo collateral is unsupported');
  if(instrument.repoSide==='BORROW' && (state.financing?.custody.some(c=>c.instrumentId===id && (new D(c.ownedLoaned).gt(0)||new D(c.ownedPledged).gt(0)))||state.financing?.collateral.some(c=>c.assetKind==='SECURITY'&&c.direction==='POSTED'&&c.instrumentIdOrCurrency===id&&new D(c.quantityOrLocalCash).gt(0))))throw new Error('Legacy repo lacks lot allocation on financed collateral');
  if (instrument.repoSide === 'BORROW' && freeSettledEquity(state, id).lt(instrument.collateralQuantity!))
    throw new Error('Insufficient settled, unencumbered collateral');
}

const eventAsset: Partial<Record<TermEventType, TermAssetClass>> = {
  FORWARD_OPEN: 'fx-forward', FORWARD_DELIVER: 'fx-forward',
  FRN_SUBSCRIBE: 'floating-rate-note', FRN_FIX: 'floating-rate-note', FRN_COUPON: 'floating-rate-note', FRN_REDEEM: 'floating-rate-note',
  OPTION_OPEN: 'listed-option', OPTION_EXPIRE: 'listed-option', REPO_OPEN: 'repo', REPO_CLOSE: 'repo',
  SWAP_OPEN: 'swap', SWAP_FIX: 'swap', SWAP_PAY: 'swap', SWAP_SETTLE: 'swap',
};
function openingLot(event: AccountingEvent, quantity: string, cost: string): Lot {
  return {id: event.id, quantity, cost, acquiredDate: event.effectiveDate, originalQuantity: quantity, originalCost: cost,
    originalAccruedCost: '0', accruedCost: '0', acquisitionFees: '0', remainingAcquisitionFees: '0', income: '0'};
}

export function planTermEvent(state: PortfolioState, event: AccountingEvent, instruments: Map<string,Instrument>,
                              modules: Map<AssetClass, InstrumentModule>, post: Post, retain: boolean,audit=false): () => void {
  if (event.type === 'DEPOSIT' || event.type === 'WITHDRAWAL') {
    requireFields(event, ['currency', 'fxRate', 'amount']);
    const book = currencyBook(state, instruments, post,audit);
    book.flow(event);
    return book.commitPlan();
  }
  const type = event.type as TermEventType;
  if (type === 'FX_SPOT') {
    requireFields(event, eventFields[type]);
    const book = currencyBook(state, instruments, post,audit);
    book.exchange(event, event.fxRates, true);
    return book.commitPlan();
  }
  requireFields(event, ['instrumentId', ...eventFields[type]]);
  const instrument = instruments.get(event.instrumentId ?? '');
  if (!instrument || instrument.assetClass !== eventAsset[type]) throw new Error('Incorrect instrument for ' + type);
  const module = modules.get(instrument.assetClass)!;
  const previous = state.positions.get(instrument.id);
  const opening = ['FORWARD_OPEN','FRN_SUBSCRIBE','OPTION_OPEN','REPO_OPEN','SWAP_OPEN'].includes(type);
  if (opening && previous?.term) throw new Error('Contract already opened');
  if (!opening && (!previous?.term || previous.term.closed)) throw new Error('Contract is not open');
  if (opening && (type === 'OPTION_OPEN' ? event.effectiveDate >= instrument.expiryDate! : event.effectiveDate !== instrument.issueDate))
    throw new Error('Invalid contract opening date');
  const term = previous?.term ? {...previous.term} :
    {openingId: event.id, openedDate: event.effectiveDate, closed: false, couponIndex: 0, benchmarkRate: undefined};
  const position: Position = previous ? {...previous, term, lots: previous.lots.map(lot => ({...lot}))} :
    {instrumentId: instrument.id, term, quantity: '1', lots: [], realizedPnl: '0', income: '0'};
  let cash = new D(state.cash), income = new D(state.income), realized = new D(state.realizedPnl);
  let encumbered: Map<string,string> | undefined, commitDelivery: (() => void) | undefined;
  let incomeRecord: LotIncome | undefined, disposal: LotDisposal | undefined;
  function cashFlow(value: Money) {
    cash = cash.add(value);
    if (cash.lt(0)) throw new Error('Insufficient USD cash');
    assertLedgerAmount(cash, 'cash');
    post('cash', value, term.openingId);
  }
  function recognize(value: Money, kind: LotIncome['type']) {
    income = income.add(value);
    assertLedgerAmount(income, 'recognized income');
    position.income = checked(new D(position.income).add(value), 'contract income');
    const lot = position.lots[0];
    if (lot) lot.income = checked(new D(lot.income ?? '0').add(value), 'lot income');
    post('income', value.neg(), term.openingId);
    if (retain) incomeRecord = {id: JSON.stringify([event.id,term.openingId]), portfolioId: event.portfolioId,
      instrumentId: position.instrumentId, lotId: term.openingId, eventId: event.id, effectiveDate: event.effectiveDate,
      type: kind, quantity: position.quantity, grossAmount: value.toFixed(), recoveredAccrued: '0', earnedIncome: value.toFixed()};
  }
  function mature(date: string | undefined) {
    if (event.effectiveDate !== date) throw new Error('Settlement must occur at contractual maturity');
    term.closed = true;
  }
  function settleLot(proceeds: Money, method: 'MATURITY' | 'OPTION_EXPIRE') {
    const lot = position.lots[0], cost = new D(lot.cost), gain = proceeds.sub(cost);
    cashFlow(proceeds);
    post('investments', cost.neg(), lot.id);
    post('realized_pnl', gain.neg(), lot.id);
    realized = realized.add(gain);
    assertLedgerAmount(realized, 'realized gain');
    position.realizedPnl = checked(new D(position.realizedPnl).add(gain), 'contract realized gain');
    if (retain) disposal = {id: JSON.stringify([event.id,lot.id]), portfolioId: event.portfolioId, instrumentId: position.instrumentId,
      lotId: lot.id, buyEventId: lot.id, saleEventId: event.id, acquiredDate: lot.acquiredDate, disposedDate: event.effectiveDate,
      method, quantity: lot.quantity, originalQuantity: lot.originalQuantity!, originalCost: lot.originalCost!,
      originalAccruedCost:'0', originalAcquisitionFees:'0', cost: lot.cost, proceeds: proceeds.toFixed(), accruedCost:'0',
      accruedProceeds:'0', realizedPnl: gain.toFixed(), fees:'0', earnedInterest:'0', acquisitionFees:'0'};
    position.lots = [];
  }
  function reserveCollateral(reserve: boolean) {
    if (instrument!.repoSide !== 'BORROW') return;
    const id = instrument!.collateralInstrumentId!;
    encumbered = new Map(state.encumbered);
    const held = new D(encumbered.get(id) ?? 0), units = new D(instrument!.collateralQuantity!);
    const next = reserve ? held.add(units) : held.sub(units);
    if (next.lt(0)) throw new Error('Invalid collateral release');
    if (next.isZero()) encumbered.delete(id);
    else encumbered.set(id, checked(next, 'encumbered quantity'));
  }

  switch (type) {
    case 'FORWARD_OPEN':
    case 'SWAP_OPEN':
      break;
    case 'FORWARD_DELIVER': {
      mature(instrument.maturityDate);
      const book = currencyBook(state, instruments, post,audit);
      const gain = book.exchange(instrument, event.fxRates, false);
      position.realizedPnl = checked(new D(position.realizedPnl).add(gain), 'forward gain');
      commitDelivery = book.commitPlan();
      break;
    }
    case 'OPTION_OPEN':
    case 'FRN_SUBSCRIBE': {
      const units = positive(event.quantity, 'quantity');
      if (type === 'OPTION_OPEN' && !units.isInteger()) throw new Error('Whole option contracts required');
      const raw = type === 'OPTION_OPEN'
        ? module.marketValue(instrument, units.toFixed(), positive(event.price, 'option premium', true).toFixed(), event.effectiveDate)
        : units.mul(instrument.faceValue!).toFixed();
      const cost = rounded(new D(raw));
      if (cost.lt(0) || (type === 'FRN_SUBSCRIBE' && cost.isZero())) throw new Error('Invalid opening basis');
      position.quantity = units.toFixed();
      position.lots = [openingLot(event, position.quantity, checked(cost,'opening basis'))];
      cashFlow(cost.neg());
      post('investments', cost, event.id);
      break;
    }
    case 'OPTION_EXPIRE': {
      mature(instrument.expiryDate);
      const print = positive(event.underlyingPrice, 'expiry underlying price', true);
      const intrinsic = D.max(0, instrument.optionType === 'CALL' ? print.sub(instrument.strike!) : new D(instrument.strike!).sub(print));
      settleLot(rounded(intrinsic.mul(instrument.multiplier!).mul(position.quantity)), 'OPTION_EXPIRE');
      break;
    }
    case 'FRN_FIX':
    case 'SWAP_FIX': {
      const start = periodStart(instrument, term.couponIndex);
      if (!instrument.paymentDates![term.couponIndex] || event.effectiveDate !== start || term.benchmarkRate !== undefined)
        throw new Error('Fixing must occur once at the start of the current period');
      const benchmark = decimal(event.benchmarkRate ?? '', 'benchmark fixing');
      if (type === 'FRN_FIX' && benchmark.add(instrument.spread!).lt(0)) throw new Error('Negative FRN coupon unsupported');
      term.benchmarkRate = benchmark.toFixed();
      break;
    }
    case 'FRN_COUPON':
    case 'SWAP_PAY': {
      if (instrument.paymentDates![term.couponIndex] !== event.effectiveDate) throw new Error('Payment must match the next scheduled date');
      const expected = couponAccrual(instrument, position, event.effectiveDate);
      if (!expected.eq(decimal(event.amount ?? '', 'confirmed net payment'))) throw new Error('Incorrect confirmed coupon');
      cashFlow(expected);
      recognize(expected, type === 'FRN_COUPON' ? 'COUPON' : 'SWAP_INTEREST');
      term.couponIndex++;
      delete term.benchmarkRate;
      break;
    }
    case 'FRN_REDEEM':
    case 'SWAP_SETTLE':
      mature(instrument.maturityDate);
      if (term.couponIndex !== instrument.paymentDates!.length) throw new Error('Final coupon must be settled first');
      if (type === 'FRN_REDEEM') settleLot(new D(position.lots[0].cost), 'MATURITY');
      break;
    case 'REPO_OPEN': {
      if(instrument.repoProfile)throw new Error('Use named secured repo financing events');
      collateralCheck(state, instrument, instruments);
      reserveCollateral(true);
      const principal = new D(instrument.principal!).mul(instrument.repoSide === 'BORROW' ? 1 : -1);
      cashFlow(principal);
      post('repo_principal', principal.neg(), term.openingId);
      break;
    }
    case 'REPO_CLOSE': {
      mature(instrument.maturityDate);
      const principal = new D(instrument.principal!).mul(instrument.repoSide === 'BORROW' ? -1 : 1);
      const interest = new D(module.accruedInterest(instrument, '1', event.effectiveDate));
      const payment = principal.add(interest);
      if (!positive(event.amount, 'confirmed repo repayment').eq(payment.abs())) throw new Error('Incorrect repo repayment confirmation');
      cashFlow(payment);
      post('repo_principal', principal.neg(), term.openingId);
      recognize(interest, 'REPO_INTEREST');
      reserveCollateral(false);
      break;
    }
  }
  if (term.closed) position.quantity = '0';
  return () => {
    if (commitDelivery) commitDelivery();
    else {state.cash = cash.toFixed(); state.realizedPnl = realized.toFixed()}
    state.income = income.toFixed();
    if (encumbered) state.encumbered = encumbered;
    state.positions.set(position.instrumentId, position);
    if (incomeRecord) state.lotIncome!.push(Object.freeze(incomeRecord));
    if (disposal) state.disposals!.push(Object.freeze(disposal));
  };
}
