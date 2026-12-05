import { D,decimal,positive,validDate,assertLedgerAmount } from './money.js';
import { couponSchedule,firstCouponAfter } from '../instruments/bond.js';
import type { Instrument,Position,AccountingEvent,PortfolioState } from './types.js';
import type { TipsFactor } from './tips-types.js';
type Money=InstanceType<typeof D>;
const day=86400000;
export function validateTips(i:Instrument){
  const t=i.tipsTerms!;
  if(t.profile!=='USD_TIPS_INDEXED_PRINCIPAL_ABSOLUTE_DISCOUNT_V1'||t.cashPolicy!=='MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'||
    Object.keys(t).some(k=>!['profile','cashPolicy','datedDate','originalIssueDate','datedReferenceCpi'].includes(k))||
    i.assetClass!=='bond'||i.currency!=='USD'||i.couponFrequency!==2||i.dayCount!=='ACT/ACT ICMA'||i.schedule||i.treasuryFrn||i.listedTerms||i.securityCashPolicy||i.effectiveInterest||i.couponEntitlement||i.accretionMethod)throw new Error('Unsupported indexed Treasury agreement');
  validDate(t.datedDate);validDate(t.originalIssueDate);
  positive(i.faceValue,'original face');positive(i.couponRate,'real rate');positive(t.datedReferenceCpi,'dated reference CPI');
  if(i.issueDate!==t.originalIssueDate||t.datedDate>t.originalIssueDate||t.originalIssueDate>=i.maturityDate!)throw new Error('Invalid Treasury dated date or original issue date');
  couponSchedule(i); // The shared calendar rejects undeclared stubs and excessive terms.
}
export function tipsFactor(i:Instrument,e:AccountingEvent,books:Iterable<PortfolioState>):TipsFactor {
  if(e.factorDate!==e.effectiveDate||!e.sourceRef?.trim()||e.effectiveDate<i.tipsTerms!.datedDate||e.effectiveDate>i.maturityDate!)throw new Error('Invalid observation value date or provenance');
  if(e.sourceRetrievedAt!==undefined){
    const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(e.sourceRetrievedAt);
    if(!m||!Number.isFinite(Date.parse(e.sourceRetrievedAt))||Number(m[1].slice(11,13))>23||Number(m[1].slice(14,16))>59||Number(m[1].slice(17,19))>59)throw new Error('Invalid source retrieval timestamp');
    validDate(m[1].slice(0,10));
    const retrievalNs=BigInt(Date.parse(m[1]+'Z'))*1000000n+BigInt((m[2]??'').padEnd(9,'0'));
    if(retrievalNs>BigInt(Date.parse(e.recordedAt))*1000000n)throw new Error('Observation recorded before its source retrieval');
  }
  const cpi=positive(e.referenceCpi,'reference CPI'),ratio=positive(e.indexRatio,'index ratio');
  const denominator=positive(i.tipsTerms!.datedReferenceCpi,'dated CPI');
  const scale='1000000000000000000',c=BigInt(cpi.mul(scale).toFixed()),b=BigInt(denominator.mul(scale).toFixed());
  const sixPlaces=c*1000000n/b,fivePlaces=(sixPlaces+5n)/10n;
  if(!ratio.mul(100000).eq(fivePlaces.toString()))throw new Error('Index ratio contradicts the dated reference CPI');
  for(const peer of books){
    if(peer.portfolioId===e.portfolioId)continue;
    const row=peer.positions.get(i.id)?.tips?.factors.find(v=>v.factorDate===e.effectiveDate);
    if(row&&(!cpi.eq(row.referenceCpi)||!ratio.eq(row.indexRatio)))throw new Error('Contradictory cross-portfolio Treasury observation');
  }
  return {...(e.sourceRetrievedAt?{sourceRetrievedAt:e.sourceRetrievedAt}:{}),eventId:e.id,factorDate:e.effectiveDate,referenceCpi:cpi.toFixed(),indexRatio:ratio.toFixed(),sourceRef:e.sourceRef,recordedAt:e.recordedAt};
}
export function requireTipsDay(p:Position,date:string){
  const factor=p.tips?.lastFactor;
  if(!factor||factor.factorDate!==date)throw new Error('Missing Treasury observation on '+date);
  return factor;
}
export function requireNextTipsDay(p:Position,date:string){
  const old=p.tips?.lastFactor;
  if(old&&(date<=old.factorDate||new D(p.quantity).gt(0)&&Date.parse(date)-Date.parse(old.factorDate)!==day))throw new Error('Duplicate or missing held calendar-day Treasury observation');
}
export function tipsValue(i:Instrument,q:Money,ratio:Money,date:string,price:Money){
  const dates=couponSchedule(i),n=firstCouponAfter(dates,date),start=dates[n-1],end=dates[n];
  const principal=q.mul(i.faceValue!).mul(ratio),market=principal.mul(price).div(100);
  const accrued=end&&start?principal.mul(i.couponRate!).mul(Date.parse(date)-Date.parse(start)).div(2*(Date.parse(end)-Date.parse(start))):new D(0);
  return {principal,market,accrued};
}
export function tipsCash(v:Money){return v.toDecimalPlaces(2,D.ROUND_HALF_EVEN)}
export function tipsLedger(v:Money){const a=v.toDecimalPlaces(18,D.ROUND_HALF_EVEN);assertLedgerAmount(a);return a;}
export function tipsConfirmed(s:string|undefined,v:Money,name:string){if(!decimal(s!,name).eq(v))throw new Error('Incorrect confirmed '+name);}
