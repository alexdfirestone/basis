import { D, positive, validDate } from '../core/money.js';
import type { Instrument, InstrumentModule } from '../core/types.js';

export interface StructuredPeriod {periodId:string;recordDate:string;effectDate:string;dueDate:string;startFactorMonth:string;endFactorMonth:string}
export interface AgencyTerms {
  profile:'AGENCY_MONTHLY_FACTOR_V1'; originalIssueFace:string; openingFactor:string; openingDate:string;
  accruedQuoteKey:string; annualCoupon:string;lag:'45_DAY'|'55_DAY'|'75_DAY';periods:readonly StructuredPeriod[];
}
export function factor(value:string|undefined) {
  const n=positive(value,'pool factor',true);
  if(n.gt(1)||n.dp()>8)throw new Error('Pool factor outside eight-decimal closed unit interval');return n;
}
export function structuredMoney(value:string|undefined,label:string,zero=false) {
  const n=positive(value,label,zero);if(n.dp()>2)throw new Error(label+' must be stated in USD cents');return n;
}
export function sameFields(o:object,allowed:readonly string[]) {
  if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).some(k=>!allowed.includes(k)))throw new Error('Unsupported structured terms or event field');
}
function month(date:string,delta:number) {
  const d=new Date(date.slice(0,7)+'-01T00:00:00Z');d.setUTCMonth(d.getUTCMonth()+delta);return d.toISOString().slice(0,7);
}
export function validateAgency(i:Instrument){
  sameFields(i,['id','assetClass','currency','name','structuredTerms']);
  const t=i.structuredTerms;
  if(i.assetClass!=='agency-mbs'||i.currency!=='USD'||!i.id?.trim()||typeof i.name!=='string'||!t)throw new Error('Invalid USD agency pass-through');
  sameFields(t,['profile','originalIssueFace','openingFactor','openingDate','accruedQuoteKey','annualCoupon','lag','periods']);
  if(t.profile!=='AGENCY_MONTHLY_FACTOR_V1'||!['45_DAY','55_DAY','75_DAY'].includes(t.lag)||typeof t.accruedQuoteKey!=='string'||
    !t.accruedQuoteKey.trim()||t.accruedQuoteKey===i.id||t.accruedQuoteKey.startsWith('FX:')||!Array.isArray(t.periods)||!t.periods.length)
    throw new Error('Invalid agency convention, accrued quote key or schedule');
  structuredMoney(t.originalIssueFace,'original issue face');factor(t.openingFactor);positive(t.annualCoupon,'coupon',true);validDate(t.openingDate);
  if(!factor(t.openingFactor).gt(0))throw new Error('Opening pass-through must have funded principal');
  let lastEffect=t.openingDate,lastDue='';
  const ids=new Set<string>();
  for(const p of t.periods){
    sameFields(p,['periodId','recordDate','effectDate','dueDate','startFactorMonth','endFactorMonth']);
    validDate(p.recordDate);validDate(p.effectDate);validDate(p.dueDate);
    const offset=t.lag==='75_DAY'?-1:0;
    if(typeof p.periodId!=='string'||!p.periodId.trim()||ids.has(p.periodId)||p.recordDate<lastEffect||p.effectDate<p.recordDate||p.dueDate<p.effectDate||
      lastDue&&month(lastDue,1)!==p.dueDate.slice(0,7)||p.startFactorMonth!==month(p.dueDate,offset-1)||p.endFactorMonth!==month(p.dueDate,offset))
      throw new Error('Invalid, skipped or wrong-lag agency period');
    ids.add(p.periodId);lastEffect=p.effectDate;lastDue=p.dueDate;
  }
}
export function validateStructuredCatalog(items:Iterable<Instrument>) {
  const ids=new Set<string>(),keys=new Set<string>(),bondKeys=new Set<string>();
  for(const i of items) {
    if(keys.has(i.id))throw new Error('Instrument ID collides with accrued quote key');
    if(i.assetClass==='bond'&&i.currency==='USD'){
      const bondKey='ACCRUED:'+i.id;if(keys.has(bondKey))throw new Error('Structured key collides with supplied bond accrued key');bondKeys.add(bondKey);
    }
    ids.add(i.id);const key=(i.structuredTerms??i.absTerms)?.accruedQuoteKey;
    if(key!==undefined){
      if(ids.has(key)||keys.has(key)||bondKeys.has(key)||key.startsWith('FX:'))throw new Error('Duplicate or incompatible accrued quote key');
      keys.add(key);
    }
  }
}
export function immutableStructuredTerms(t:AgencyTerms):AgencyTerms {
  return Object.freeze({...t,periods:Object.freeze(t.periods.map(p=>Object.freeze({...p})))});
}
export const agencyModule:InstrumentModule={
  assetClass:'agency-mbs',validate:validateAgency,
  tradePrincipal(){throw new Error('Agency trades require effective factor and settlement boundary');},
  accruedInterest(){throw new Error('Agency accrued requires supplied ex-claim mark and current face');},
  marketValue(_i,currentFace,quote){
    if(typeof currentFace!=='string'||!/^\d+(?:\.\d+)?$/.test(currentFace))throw new Error('Invalid current funded principal');
    const face=new D(currentFace);if(face.gte('1e30')||face.dp()>26)throw new Error('Current funded face outside structured domain');
    return face.mul(positive(quote,'clean price',true)).div(100).toFixed();
  }
};
