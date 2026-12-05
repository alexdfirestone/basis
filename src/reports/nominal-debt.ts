import {conversionValues} from '../core/bond-conversion.js';
import {D} from '../core/money.js';
import type {Instrument,PortfolioState} from '../core/types.js';

export function nominalDebtRows(states:PortfolioState[],instruments:Map<string,Instrument>,prices:Record<string,string>){
  const rows=[],options=[],conversions=[];
  for(const state of states)for(const position of state.positions.values()){
    if(position.bondConversions)conversions.push(...conversionValues(position,prices).map(r=>({portfolioId:state.portfolioId,instrumentId:position.instrumentId,...r})));
    if(position.bondOptions)options.push({portfolioId:state.portfolioId,instrumentId:position.instrumentId,...structuredClone(position.bondOptions)});
    const principal=position.nominalDebt;
    if(!principal)continue;
    const instrument=instruments.get(position.instrumentId)!,terms=instrument.nominalDebtTerms!;
    const currentFace=new D(principal.currentFace);
    rows.push({portfolioId:state.portfolioId,instrumentId:instrument.id,profile:terms.profile,contractSource:terms.sourceId,principalSchedulePolicy:terms.principalSchedulePolicy,aggregation:terms.aggregation,denomination:{...terms.denomination},
      originalFace:instrument.faceValue!,currentFace:principal.currentFace,units:position.quantity,
      outstandingPrincipal:currentFace.mul(position.quantity).toFixed(),movements:structuredClone(principal.movements),
      lots:position.lots.map(l=>({lotId:l.id,acquisitionDate:l.acquiredDate,originalUnits:l.originalQuantity!,remainingUnits:l.quantity,
        purchaseFace:l.purchasePrincipalPerUnit!,originalPurchasedPrincipal:new D(l.purchasePrincipalPerUnit!).mul(l.originalQuantity!).toFixed(),
        remainingPrincipal:currentFace.mul(l.quantity).toFixed(),originalCleanBasis:l.originalCost!,remainingCleanBasis:l.cost,
        originalBoughtInterest:l.originalAccruedCost!,remainingBoughtInterest:l.accruedCost!,originalAcquisitionFees:l.acquisitionFees!,remainingAcquisitionFees:l.remainingAcquisitionFees!}))});
  }
  return {...(rows.length?{nominalDebt:rows}:{}),...(options.length?{bondOptions:options}:{}),...(conversions.length?{bondConversions:conversions}:{})};
}
