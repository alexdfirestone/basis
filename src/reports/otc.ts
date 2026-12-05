import { creditPremium } from '../core/otc-credit.js';
import { checkXccyPhase,xccyAccrual } from '../core/otc-xccy.js';
import { markRate } from '../core/security-currency.js';
import { trsAccrual } from '../core/otc-trs.js';
import { overnightAccrual } from '../core/otc-accrual.js';
import { D,decimal } from '../core/money.js';
import type { OtcLot,OtcTerms,ValuedOtcLot } from '../core/otc-types.js';

export function valueOtcLot(lot:OtcLot,t:OtcTerms,prices:Record<string,string>,asOf:string):ValuedOtcLot {
  const open=new D(lot.remainingQuantity).gt(0),side=lot.side==='LONG'?1:-1;
  let clean=new D(0),fixed=new D(0),floating=new D(0),intervals:ValuedOtcLot['accrualIntervals']=[];
  let premium=new D(0),deliveryGain=new D(0);
  let dividend=new D(0),financing=new D(0),fxAccrued=new D(0),foreignLocal=new D(0),usdLeg=new D(0);
  if(open){
    if(t.profile==='USD_SETTLED_NDF_V1'&&asOf>t.fixingDate)throw new Error('Missing NDF fixing for outstanding lot');
    if(t.profile==='FX_SWAP_DELIVERABLE_V1'&&asOf>(lot.exchanges.length?t.far.date:t.near.date))throw new Error('Missing scheduled deliverable FX exchange');
    const mark=Object.hasOwn(prices,lot.instrumentId)?prices[lot.instrumentId]:'';
    clean=decimal(mark,'supplied signed OTC clean mark').mul(lot.remainingQuantity).mul(side);
    if(t.profile==='USD_RATE_CAP_FLOOR_V1'&&asOf>t.caplets[lot.option!.realizations.length].fixingDate)throw new Error('Missing contractual caplet fixing');
    if(t.profile==='USD_EUROPEAN_SWAPTION_V1'&&asOf>t.expiryDate)throw new Error('Missing exercise or lapse decision');
    if(t.profile==='USD_CDS_V1'){
      const c=lot.credit!,p=t.periods[c.premiumResets.length];
      if(c.status==='ACTIVE'&&asOf>p.end||c.status==='AUCTION_PENDING'&&asOf>t.protectionPaymentDate)throw new Error('Missing due credit premium reset or auction fixing');
      premium=creditPremium(t,lot,asOf).toDecimalPlaces(18);
    }else if(t.profile==='USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1'){
      checkXccyPhase(t,lot,asOf);
      const a=xccyAccrual(t,lot,asOf);
      usdLeg=a.usd.toDecimalPlaces(18);foreignLocal=a.foreign.toDecimalPlaces(18);
      fxAccrued=usdLeg.add(a.foreign.isZero()?0:a.foreign.mul(markRate(t.foreignCurrency,prices)).toDecimalPlaces(18));
    }else if(t.profile==='USD_EQUITY_TRS_V1'){
      const a=trsAccrual(t,lot,asOf);if(asOf>a.period.end)throw new Error('Missing TRS period reset');
      dividend=a.dividend.toDecimalPlaces(18);financing=a.financing.toDecimalPlaces(18);
    }else if(t.profile==='USD_SOFR_OIS_V1'){
      const p=t.periods[lot.resets.length];
      if(asOf>p.end)throw new Error('Missing contractual OIS coupon reset');
      const v=overnightAccrual(t,lot,p,asOf);
      fixed=new D(v.fixed);floating=new D(v.floating);intervals=v.intervals;
    }
  }
  const accrued=fixed.add(floating).add(dividend).add(financing).add(fxAccrued).add(premium);
  let pay=new D(0),receive=new D(0),assetFx=new D(0),liabilityFx=new D(0);
  const copy=structuredClone(lot);
  for(const c of copy.claims){
    const basis=new D(c.remainingSignedUsd);
    let v=c.currency!=='USD'&&c.status==='OPEN'?new D(c.remainingLocalSigned!).mul(markRate(c.currency,prices)).toDecimalPlaces(18):basis;
    if(c.kind==='PHYSICAL_SECURITY'){
      if(c.status==='OPEN'){
        const key=c.deliveryInstrumentId!,quote=decimal(Object.hasOwn(prices,key)?prices[key]:'','supplied deliverable clean mark');
        if(quote.lt(0))throw new Error('Negative deliverable debt price');
        const par=lot.claims.find(r=>r.id===lot.credit!.physical!.cashClaimId)!;
        v=new D(par.signedUsd).neg().mul(quote).div(100).toDecimalPlaces(18);
      }
      c.currentSignedUsd=v.toFixed();c.unrealizedFx='0';deliveryGain=deliveryGain.add(v.sub(basis));
    }
    if(c.recognitionFx){c.currentSignedUsd=v.toFixed();c.unrealizedFx=v.sub(basis).toFixed();}
    const liability=c.kind==='PHYSICAL_SECURITY'?lot.side==='LONG':new D(c.remainingLocalSigned??c.remainingSignedUsd).lt(0);
    if(liability){pay=pay.sub(v);liabilityFx=liabilityFx.sub(v.sub(basis));}else{receive=receive.add(v);assetFx=assetFx.add(v.sub(basis));}
  }
  return {...copy,cleanCarryingUsd:lot.xccy?.carryingUsd??lot.option?.remainingPremiumBasisUsd??lot.acquiredBasisUsd??'0',claimFxUnrealizedUsd:assetFx.sub(liabilityFx).sub(deliveryGain).toFixed(),...(lot.credit?{physicalDeliveryUnrealizedUsd:deliveryGain.toFixed(),accruedCreditPremiumUsd:premium.toFixed()}:{}),
    claimAssetAdjustmentUsd:assetFx.toFixed(),claimLiabilityAdjustmentUsd:liabilityFx.toFixed(),
    ...(lot.xccy?{accruedForeignLocal:foreignLocal.toFixed(),accruedUsdLeg:usdLeg.toFixed()}:{}),...(t.profile==='USD_EQUITY_TRS_V1'?{accruedReferenceDistributionUsd:dividend.toFixed(),accruedFinancingUsd:financing.toFixed()}:{}),asOf,cleanFairValueUsd:clean.toFixed(),accruedFixedUsd:fixed.toFixed(),accruedFloatingUsd:floating.toFixed(),accruedIncomeUsd:accrued.toFixed(),
    dirtyValueUsd:clean.add(accrued).toFixed(),outstandingPayUsd:pay.toFixed(),outstandingReceiveUsd:receive.toFixed(),accrualIntervals:intervals};
}
