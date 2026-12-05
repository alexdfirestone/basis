import {D} from '../core/money.js';
import type {Instrument,PortfolioState} from '../core/types.js';

/** Expose recorded observations and the nominal lineage of each remaining native lot. */
export function tipsDetails(states:Iterable<PortfolioState>,instruments:Map<string,Instrument>){
  const tipsDetails=[];
  for(const s of states)for(const p of s.positions.values()){
    if(!p.tips)continue;
    const i=instruments.get(p.instrumentId)!,factor=p.tips.lastFactor!,face=new D(i.faceValue!),ratio=new D(factor.indexRatio);
    const nominal=face.mul(p.quantity);
    tipsDetails.push({portfolioId:s.portfolioId,instrumentId:i.id,datedDate:i.tipsTerms!.datedDate,originalIssueDate:i.tipsTerms!.originalIssueDate,datedReferenceCpi:i.tipsTerms!.datedReferenceCpi,
      nominalQuantity:p.quantity,nominalPrincipal:nominal.toFixed(),indexedPrincipal:nominal.mul(ratio).toFixed(),indexRatio:factor.indexRatio,
      factorDate:factor.factorDate,sourceEventId:factor.eventId,redemptionId:p.tips.redemptionId??null,observations:p.tips.factors.map(f=>({...f})),
      lots:p.lots.map(l=>({lotId:l.id,purchaseRatio:l.tipsLot!.purchaseRatio,indexIncome:l.tipsLot!.indexIncome,floorIncome:l.tipsLot!.floorIncome,
        nominalQuantity:l.quantity,nominalPrincipal:face.mul(l.quantity).toFixed(),indexedPrincipal:face.mul(l.quantity).mul(ratio).toFixed(),
        originalCleanCost:l.originalCost!,remainingAdjustedCleanBasis:l.cost,originalPurchasedAccrued:l.originalAccruedCost!,purchasedAccrued:l.accruedCost!}))});
  }
  return tipsDetails.length?{tipsDetails}:{};
}
