import { decimal, positive, validDate } from '../core/money.js';
import type { Instrument, InstrumentModule } from '../core/types.js';

export interface LoanTerms {
  facilityKind:'REVOLVER'|'DELAYED_DRAW_TERM';
  committedAmount:string;
  dayCount:'ACT/360'|'ACT/365F';
  rateKind:'FIXED'|'EXPLICIT_RESET';
  fixedRate?:string;
  spread?:string;
  commitmentFeeRate:string;
  upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT';
  undrawnValuation:'ZERO_UNDRAWN';
  recognition:'EXPLICIT_PERIOD_ACCRUAL';
  pikAvailability:'USES_REVOLVER_LIMIT';
}

export function loanMoney(value:string|undefined, label:string, allowZero=false) {
  const parsed=positive(value,label,allowZero);
  if(parsed.dp()>2)throw new Error(label+' requires USD cents');
  return parsed;
}

const termsKeys=['facilityKind','committedAmount','dayCount','rateKind','fixedRate','spread','commitmentFeeRate',
  'upfrontFeePolicy','undrawnValuation','recognition','pikAvailability'];
const instrumentKeys=['id','assetClass','currency','name','issueDate','maturityDate','loanTerms','creditTerms'];
export function validateLoanTerms(instrument:Instrument) {
  const t=instrument.loanTerms;
  if(instrument.assetClass!=='loan' || !t || !instrument.id?.trim() || typeof instrument.name!=='string' ||
     instrument.currency!=='USD' || Object.keys(instrument).some(key=>!instrumentKeys.includes(key)) ||
     Object.keys(t).some(key=>!termsKeys.includes(key)))throw new Error('Invalid loan instrument');
  const c=instrument.creditTerms;
  if(c!==undefined && (!c || Object.keys(c).some(k=>!['profile','impairmentPolicy','retainedRightsValuation'].includes(k)) ||
    c.profile!=='CONFIRMED_USD_LENDER_WORKOUT_V1' || c.impairmentPolicy!=='DIRECT_CLEAN_BASIS_WRITE_DOWN' ||
    c.retainedRightsValuation!=='ZERO_UNTIL_CONFIRMED_RECOVERY'))throw new Error('Unsupported credit workout terms');
  validDate(instrument.issueDate!); validDate(instrument.maturityDate!);
  if(instrument.issueDate!>=instrument.maturityDate! || !['REVOLVER','DELAYED_DRAW_TERM'].includes(t.facilityKind) ||
    !['ACT/360','ACT/365F'].includes(t.dayCount) || t.upfrontFeePolicy!=='EXPLICIT_EARNED_AND_BASIS_DISCOUNT' ||
    t.undrawnValuation!=='ZERO_UNDRAWN' || t.recognition!=='EXPLICIT_PERIOD_ACCRUAL' ||
    t.pikAvailability!=='USES_REVOLVER_LIMIT')throw new Error('Unsupported loan policy');
  loanMoney(t.committedAmount,'committedAmount'); positive(t.commitmentFeeRate,'commitmentFeeRate',true);
  if(t.rateKind==='FIXED' && t.spread===undefined)positive(t.fixedRate,'fixedRate',true);
  else if(t.rateKind==='EXPLICIT_RESET' && t.fixedRate===undefined)decimal(t.spread!,'spread');
  else throw new Error('Invalid loan rate terms');
}
export const loanModule:InstrumentModule={
  assetClass:'loan',validate:validateLoanTerms,
  tradePrincipal(){throw new Error('Use loan-specific funding and repayment');},
  accruedInterest(){throw new Error('Loan accrual requires facility state');},
  marketValue(_instrument,quantity,price){
    return loanMoney(quantity,'funded principal',true).mul(positive(price,'loan clean price',true)).div(100).toFixed();
  }
};
