import {treasuryAccrued,validateTreasuryFrn} from './treasury-frn.js';
import { validateOtcInstrument } from '../core/otc-terms.js';
import { D, decimal, positive, validDate } from '../core/money.js';
import type { Instrument, InstrumentModule, TermAssetClass } from '../core/types.js';

export function currencyCode(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) throw new Error('Expected a three-letter currency code');
  return value;
}

const termFields: Record<TermAssetClass, readonly string[]> = {
  'fx-forward': ['issueDate','maturityDate','payCurrency','payAmount','receiveCurrency','receiveAmount'],
  'floating-rate-note': ['issueDate','maturityDate','paymentDates','faceValue','spread','treasuryFrn'],
  'listed-option': ['listedTerms','expiryDate','optionType','strike','multiplier'],
  repo: ['repoProfile','issueDate','maturityDate','repoSide','principal','fixedRate','collateralInstrumentId','collateralQuantity'],
  swap: ['issueDate','maturityDate','paymentDates','notional','fixedRate','swapSide'],
};
const commonTerms = new Set(['id','assetClass','currency','name']);

function requireTerms(instrument: Instrument, assetClass: TermAssetClass) {
  if (!instrument.id?.trim() || instrument.currency !== 'USD' || instrument.assetClass !== assetClass)
    throw new Error('Invalid ' + assetClass + ' instrument');
  for (const key of Object.keys(instrument)) {
    if (!commonTerms.has(key) && !termFields[assetClass].includes(key)) throw new Error('Unsupported ' + assetClass + ' term: ' + key);
  }
}

function requireTermDates(instrument: Instrument) {
  validDate(instrument.issueDate ?? '');
  validDate(instrument.maturityDate ?? '');
  if (instrument.issueDate! >= instrument.maturityDate!) throw new Error('Maturity must follow issue date');
}

function requireSchedule(instrument: Instrument) {
  requireTermDates(instrument);
  const dates = instrument.paymentDates;
  if (!Array.isArray(dates) || !dates.length) throw new Error('Payment schedule required');
  let start = instrument.issueDate!;
  for (const end of dates) {
    validDate(end);
    if (end <= start) throw new Error('Invalid payment period');
    start = end;
  }
  if (start !== instrument.maturityDate) throw new Error('Last payment must be at maturity');
}

function lifecycleTrade(): never { throw new Error('Use the instrument-specific opening and settlement events'); }
function zeroAccrued(_instrument: Instrument, quantity: string, date: string): string {
  validDate(date);
  positive(quantity, 'quantity', true);
  return '0';
}
function periodFixingRequired(): never { throw new Error('Accrual requires the current period and its fixing'); }
function singleDeal(quantity: string) {
  const units = positive(quantity, 'contract quantity', true);
  if (!units.eq(0) && !units.eq(1)) throw new Error('Only a whole deal can be valued');
  return units;
}
function signedMark(_instrument: Instrument, quantity: string, price: string, date: string): string {
  validDate(date);
  return singleDeal(quantity).mul(decimal(price, 'signed clean mark')).toFixed();
}
export function periodInterest(principal: string, rate: string, start: string, date: string) {
  validDate(start);
  validDate(date);
  if (date < start) throw new Error('Interest date precedes period');
  const days = (Date.parse(date) - Date.parse(start)) / 86_400_000;
  return new D(principal).mul(rate).mul(days).div(365).toDecimalPlaces(18);
}

export const forwardModule: InstrumentModule = {
  assetClass: 'fx-forward',
  validate(instrument) {
    if(instrument.otcTerms)return validateOtcInstrument(instrument);
    requireTerms(instrument, 'fx-forward');
    requireTermDates(instrument);
    if (currencyCode(instrument.payCurrency) === currencyCode(instrument.receiveCurrency)) throw new Error('Currencies must differ');
    positive(instrument.payAmount, 'deliverable pay amount');
    positive(instrument.receiveAmount, 'deliverable receive amount');
  },
  tradePrincipal: lifecycleTrade, accruedInterest: zeroAccrued, marketValue: signedMark,
};

export const frnModule: InstrumentModule = {
  assetClass: 'floating-rate-note',
  validate(instrument) {
    requireTerms(instrument, 'floating-rate-note');
    requireSchedule(instrument);
    positive(instrument.faceValue, 'face value');
    decimal(instrument.spread ?? '', 'spread');
    if(instrument.treasuryFrn)validateTreasuryFrn(instrument);
  },
  tradePrincipal(i,q,price){if(!i.treasuryFrn)return lifecycleTrade();return positive(q,'quantity').mul(i.faceValue!).mul(positive(price,'clean quote',true)).div(100).toFixed()},
  accruedInterest(i,q,date){return i.treasuryFrn?treasuryAccrued(i,q,date,'mark'):periodFixingRequired()},
  marketValue(instrument, quantity, price, date) {
    validDate(date);
    return positive(quantity, 'quantity', true).mul(instrument.faceValue!).mul(positive(price, 'clean quote', true)).div(100).toFixed();
  },
};

export const optionModule: InstrumentModule = {
  assetClass: 'listed-option',
  validate(instrument) {
    requireTerms(instrument, 'listed-option');
    validDate(instrument.expiryDate ?? '');
    positive(instrument.multiplier, 'contract multiplier');
    positive(instrument.strike, 'strike');
    if (instrument.optionType !== 'CALL' && instrument.optionType !== 'PUT') throw new Error('Invalid option type');
  },
  tradePrincipal: lifecycleTrade, accruedInterest: zeroAccrued,
  marketValue(instrument, quantity, price, date) {
    validDate(date);
    const units = positive(quantity, 'contracts', true);
    if (!units.isInteger()) throw new Error('Whole option contracts required');
    return units.mul(instrument.multiplier!).mul(positive(price, 'premium', true)).toFixed();
  },
};

export const repoModule: InstrumentModule = {
  assetClass: 'repo',
  validate(instrument) {
    requireTerms(instrument, 'repo');
    requireTermDates(instrument);
    positive(instrument.principal, 'principal');
    if(instrument.repoProfile===undefined)positive(instrument.fixedRate, 'repo rate', true);
    else if(instrument.repoProfile==='SECURED_REPO_ACT_360_V1')decimal(instrument.fixedRate??'','signed fixed repo rate');
    else throw new Error('Unsupported repo profile');
    positive(instrument.collateralQuantity, 'collateral quantity');
    if (!instrument.collateralInstrumentId?.trim() || !['BORROW', 'LEND'].includes(instrument.repoSide ?? ''))
      throw new Error('Invalid repo direction or collateral');
  },
  tradePrincipal: lifecycleTrade,
  accruedInterest(instrument, quantity, date) {
    const units = singleDeal(quantity);
    if (date > instrument.maturityDate!) throw new Error('Overdue repo');
    return periodInterest(instrument.principal!, instrument.fixedRate!, instrument.issueDate!, date)
      .mul(units).mul(instrument.repoSide === 'BORROW' ? -1 : 1).toFixed();
  },
  marketValue(instrument, quantity, _price, date) {
    validDate(date);
    return singleDeal(quantity).mul(instrument.principal!).mul(instrument.repoSide === 'BORROW' ? -1 : 1).toFixed();
  },
};

export const swapModule: InstrumentModule = {
  assetClass: 'swap',
  validate(instrument) {
    if(instrument.otcTerms)return validateOtcInstrument(instrument);
    requireTerms(instrument, 'swap');
    requireSchedule(instrument);
    positive(instrument.notional, 'swap notional');
    decimal(instrument.fixedRate ?? '', 'fixed rate');
    if (instrument.swapSide !== 'PAY_FIXED' && instrument.swapSide !== 'RECEIVE_FIXED') throw new Error('Invalid swap direction');
  },
  tradePrincipal: lifecycleTrade, accruedInterest: periodFixingRequired, marketValue: signedMark,
};

export const termModules = [forwardModule, frnModule, optionModule, repoModule, swapModule];
