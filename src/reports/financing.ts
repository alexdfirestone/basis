import { repoValue } from '../core/financing-repo.js';
import { checkShortBondReset } from '../core/financing-bond.js';
import { D, positive } from '../core/money.js';
import { markRate } from '../core/security-currency.js';
import type { FinancingReport, FinancingState } from '../core/financing-types.js';
import type { Instrument, InstrumentModule } from '../core/types.js';

export function valueFinancing(state:FinancingState,instruments:Map<string,Instrument>,modules:Map<string,InstrumentModule>,
    prices:Record<string,string>,asOf:string):FinancingReport {
  const copy=structuredClone(state);
  for(const contract of state.contracts)checkShortBondReset(state,instruments.get(contract.instrumentId)!,contract.contractId,asOf);
  let total=new D(0),accruedTotal=new D(0);
  const shortLots=copy.shortLots.map(lot=>{
    let market=new D(0),local=market,securityTrading=market,securityFx=market,localAI=market,baseAI=market;
    if(new D(lot.remainingQuantity).gt(0)){
      const instrument=instruments.get(lot.instrumentId)!;
      const price=positive(Object.hasOwn(prices,instrument.id)?prices[instrument.id]:undefined,'short mark '+instrument.id,true);
      const fx=instrument.currency==='USD'?new D(1):markRate(instrument.currency,prices);
      local=new D(modules.get(instrument.assetClass)!.marketValue(instrument,lot.remainingQuantity,price.toFixed(),asOf));
      if(!local.isFinite()||local.lt(0))throw new Error('Invalid short security mark');
      market=local.mul(fx).toDecimalPlaces(18);
      if(instrument.assetClass==='bond'){
        localAI=new D(modules.get('bond')!.accruedInterest(instrument,lot.remainingQuantity,asOf));
        if(!localAI.isFinite()||localAI.lt(0))throw new Error('Invalid short accrued mark');
        baseAI=localAI.mul(fx).toDecimalPlaces(18);accruedTotal=accruedTotal.add(baseAI);
      }
      securityTrading=new D(lot.remainingLocalCleanProceeds).sub(local).mul(fx).toDecimalPlaces(18);
      securityFx=new D(lot.remainingUsdCleanProceeds).sub(market).sub(securityTrading);
      total=total.add(market);
    }
    return {...lot,currentLocalAccruedLiability:localAI.toFixed(),currentUsdAccruedLiability:baseAI.toFixed(),currentLocalCleanLiability:local.toFixed(),currentUsdCleanLiability:market.toFixed(),
      securityTradingUnrealizedUsd:securityTrading.toFixed(),securityFxUnrealizedUsd:securityFx.toFixed()};
  });
  const valued=(currency:string,units:string,basis:string,sign:number)=>{
    const market=new D(units).isZero()?new D(0):new D(units).mul(currency==='USD'?1:markRate(currency,prices)).toDecimalPlaces(18);
    return {currentUsdValue:market.toFixed(),unrealizedFx:market.sub(basis).mul(sign).toFixed()};
  };
  let receivable=new D(0),payable=new D(0),posted=new D(0),refundable=new D(0),fxGain=new D(0);
  const obligations=copy.obligations.map(o=>{
    const receive=o.direction==='RECEIVE',v=valued(o.currency,o.remainingLocal,o.remainingUsdBasis,receive?1:-1);
    if(receive)receivable=receivable.add(v.currentUsdValue);else payable=payable.add(v.currentUsdValue);
    fxGain=fxGain.add(v.unrealizedFx);return {...o,...v};
  });
  const collateral=copy.collateral.map(c=>{
    if(c.assetKind==='SECURITY'){
      const q=new D(c.quantityOrLocalCash);
      const market=q.isZero()?q:q.mul(positive(Object.hasOwn(prices,c.instrumentIdOrCurrency)?prices[c.instrumentIdOrCurrency]:undefined,'supplied collateral mark',true));
      return {...c,currentUsdValue:market.toFixed(),unrealizedFx:'0'};
    }
    const asset=c.direction==='POSTED',v=valued(c.instrumentIdOrCurrency,c.quantityOrLocalCash,c.remainingUsdBasis,asset?1:-1);
    if(asset)posted=posted.add(v.currentUsdValue);else refundable=refundable.add(v.currentUsdValue);
    fxGain=fxGain.add(v.unrealizedFx);return {...c,...v};
  });
  let repoAssets=new D(0),repoLiabilities=new D(0),interestAssets=new D(0),interestLiabilities=new D(0);
  const repoValues=(copy.repos??[]).map(repo=>{
    const allocation=collateral.find(c=>c.contractId===repo.contractId&&c.allocationId===repo.activeAllocationId)!;
    const value=repoValue(copy,repo,asOf,prices[allocation.instrumentIdOrCurrency]);
    const interest=new D(value.signedInterest).mul(repo.side==='LEND'?1:-1);
    if(repo.side==='LEND')repoAssets=repoAssets.add(value.principal);else repoLiabilities=repoLiabilities.add(value.principal);
    if(interest.gte(0))interestAssets=interestAssets.add(interest);else interestLiabilities=interestLiabilities.sub(interest);
    return value;
  });
  return {...copy,shortLots,obligations,collateral,repoValues,repoAssets:repoAssets.toFixed(),repoLiabilities:repoLiabilities.toFixed(),
    repoInterestReceivables:interestAssets.toFixed(),repoInterestPayables:interestLiabilities.toFixed(),obligationReceivables:receivable.toFixed(),obligationPayables:payable.toFixed(),
    collateralReceivables:posted.toFixed(),collateralRefundLiabilities:refundable.toFixed(),financingFxUnrealized:fxGain.toFixed(),
    shortCleanLiability:total.toFixed(),shortAccruedLiability:accruedTotal.toFixed()};
}
