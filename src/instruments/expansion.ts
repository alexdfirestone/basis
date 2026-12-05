import { supportedSecurityCurrency } from '../core/security-currency.js';
import type { Instrument, InstrumentModule } from '../core/types.js';
import { positive, validDate } from '../core/money.js';

function definition(instrument:Instrument, expected:string):void {
  if(!instrument.id?.trim() || (expected==='future'?instrument.currency!=='USD':!supportedSecurityCurrency(instrument.currency)) || instrument.assetClass!==expected) throw new Error('Invalid '+expected+' instrument');
  const allowed=new Set(['id','name','currency','assetClass',...(expected==='fund'?['securityCashPolicy']:expected==='discount-debt'?['faceValue','issueDate','maturityDate','accretionMethod']:expected==='future'?['listedTerms','multiplier','expiryDate']:[])]);
  for(const [key,value] of Object.entries(instrument))if(value!==undefined&&!allowed.has(key))throw new Error('Unsupported '+expected+' term: '+key);
}
function noInterest(_instrument:Instrument,quantity:string,date:string):string {
  positive(quantity,'quantity',true); validDate(date); return '0';
}
export const fundModule:InstrumentModule={
  assetClass:'fund',validate(i){definition(i,'fund')},
  tradePrincipal(_i,q,p){return positive(q,'quantity',true).mul(positive(p,'price',true)).toFixed()},
  accruedInterest:noInterest,marketValue(i,q,p,d){validDate(d);return this.tradePrincipal(i,q,p)},
};
export const discountDebtModule:InstrumentModule={
  assetClass:'discount-debt',
  validate(i){
    definition(i,'discount-debt');positive(i.faceValue,'face value');validDate(i.issueDate??'');validDate(i.maturityDate??'');
    if(i.issueDate!>=i.maturityDate! || !['STRAIGHT_LINE','EFFECTIVE_INTEREST'].includes(i.accretionMethod??'STRAIGHT_LINE'))throw new Error('Invalid discount debt terms');
  },
  tradePrincipal(i,q,p){return positive(q,'quantity',true).mul(i.faceValue!).mul(positive(p,'price',true)).div(100).toFixed()},
  accruedInterest:noInterest,marketValue(i,q,p,d){validDate(d);return this.tradePrincipal(i,q,p)},
};
export const futuresModule:InstrumentModule={
  assetClass:'future',validate(i){definition(i,'future');positive(i.multiplier,'multiplier');validDate(i.expiryDate??'')},
  tradePrincipal(){throw new Error('Use the futures trade lifecycle')},
  accruedInterest:noInterest,
  marketValue(){throw new Error('Futures valuation requires a settlement price')},
};
