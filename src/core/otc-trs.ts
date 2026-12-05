import { D,positive } from './money.js';
import type { OtcLeg,OtcLot,TrsReset,TrsTerms } from './otc-types.js';
import type { AccountingEvent } from './types.js';

export function trsAccrual(t:TrsTerms,lot:OtcLot,asOf:string){
  const p=t.periods[lot.trsResets!.length],side=lot.side==='LONG'?1:-1;
  const end=asOf<p.end?asOf:p.end;
  const elapsed=Math.max(0,(Date.parse(end)-Date.parse(p.start))/86400000);
  const distributions=lot.trsDistributions!.filter(d=>d.periodEnd===p.end&&d.exDate<=asOf);
  const dividend=distributions.reduce((sum,d)=>sum.add(d.signedUsd),new D(0));
  const financing=new D(t.financingNotional).mul(lot.remainingQuantity).mul(t.fixedRate).mul(-side).mul(elapsed).div(360);
  return {period:p,distributions,dividend,financing};
}
export function registerTrsDistribution(t:TrsTerms,lot:OtcLot,e:AccountingEvent){
  const p=t.periods[lot.trsResets!.length],source=e.sourceCorporateEventId;
  if(!source||e.effectiveDate<p.start||e.effectiveDate>=p.end||lot.trsDistributions!.some(d=>d.sourceCorporateEventId===source))
    throw new Error('TRS requires a unique corporate source and an in-period ex date');
  const perShare=positive(e.cashPerShare,'gross reference distribution');
  const amount=perShare.mul(lot.remainingQuantity).mul(t.referenceUnits).mul(lot.side==='LONG'?1:-1);
  lot.trsDistributions!.push({eventId:e.id,sourceCorporateEventId:source,exDate:e.effectiveDate,periodEnd:p.end,cashPerShare:perShare.toFixed(),signedUsd:amount.toFixed()});
}
export function resetTrs(t:TrsTerms,lot:OtcLot,e:AccountingEvent):TrsReset {
  const a=trsAccrual(t,lot,e.effectiveDate),p=a.period;
  if(e.effectiveDate!==p.end||e.periodEnd!==p.end||!e.fixingSourceId)throw new Error('TRS reset requires the contractual date and reference price source');
  const original=lot.trsResets!.at(-1)?.closingReferencePrice??t.startingPrice,end=positive(e.referencePrice,'confirmed reference price',true);
  const change=end.sub(original).mul(t.referenceUnits).mul(lot.remainingQuantity).mul(lot.side==='LONG'?1:-1);
  const leg=(role:OtcLeg['role'],value:InstanceType<typeof D>)=>({role,id:JSON.stringify([lot.openingId,e.id,role]),signedUsd:value.toDecimalPlaces(2).toFixed()});
  const legs=[leg('PRICE_RETURN',change),leg('DISTRIBUTION',a.dividend),leg('FINANCING',a.financing)];
  return {eventId:e.id,periodStart:p.start,periodEnd:p.end,groupId:JSON.stringify([lot.openingId,e.id,'TRS']),openingReferencePrice:original,closingReferencePrice:end.toFixed(),
    sourceId:e.fixingSourceId,distributionIds:a.distributions.map(d=>d.eventId),legs,priceReturnAnalytic:change.toDecimalPlaces(18).toFixed(),distributionAnalytic:a.dividend.toDecimalPlaces(18).toFixed(),
    financingAnalytic:a.financing.toDecimalPlaces(18).toFixed(),roundingIncome:new D(legs[1].signedUsd).add(legs[2].signedUsd).sub(a.dividend.toDecimalPlaces(18)).sub(a.financing.toDecimalPlaces(18)).toFixed()};
}
