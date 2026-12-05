import { D,assertLedgerAmount,decimal,positive } from './money.js';
import type { AccountingEvent,Instrument,PortfolioState,Position } from './types.js';
import type { CapTerms,OptionRealization,OtcLot,RateOptionState,SwaptionTerms } from './otc-types.js';
import type { OtcPost } from './otc-ledger.js';
type RateTerms=CapTerms|SwaptionTerms;
type RateOptionEvent='CAPLET_FIX'|'SWAPTION_EXERCISE'|'SWAPTION_LAPSE';
const d=(v:string|number=0)=>new D(v);
type Money=InstanceType<typeof D>;
const cents=(v:Money)=>v.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
const checked=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
export function validateSwaptionDelivery(t:SwaptionTerms,instruments:Map<string,Instrument>){
  const underlying=instruments.get(t.underlyingSwapInstrumentId!),u=underlying?.otcTerms;
  if(u?.profile!=='USD_SOFR_OIS_V1'||underlying!.issueDate!==t.expiryDate||!d(t.notional).eq(u.notional)||!d(t.strikeRate).eq(u.fixedRate)||
    u.swapSide!==(t.optionStyle==='PAYER'?'PAY_FIXED':'RECEIVE_FIXED'))throw new Error('Swaption requires matching registered OIS, fixed direction, notional, strike and start');
  return underlying!;
}
export function rateOptionOpening(t:RateTerms,lot:OtcLot):RateOptionState {
  const q=d(lot.originalQuantity).mul(lot.side==='LONG'?1:-1);
  const legs=t.profile==='USD_RATE_CAP_FLOOR_V1'?t.caplets.map(c=>c.premiumPerUnit):[t.premiumPerUnit];
  const premium=checked(legs.reduce((s,p)=>s.add(cents(q.mul(p))),d()));
  return {originalPremiumBasisUsd:premium,remainingPremiumBasisUsd:premium,realizations:[]};
}
export function planRateOption(state:PortfolioState,l:OtcLot,t:RateTerms,e:AccountingEvent,type:RateOptionEvent,instruments:Map<string,Instrument>,post:OtcPost,
    hasEventId:(id:string)=>boolean){
  const option=l.option!,q=d(l.remainingQuantity),s=l.side==='LONG'?1:-1,qty=q.mul(s),id=l.openingId;
  let realized=d(state.realizedPnl),recv=d(state.receivable),pay=d(state.payable),commitUnderlying:(()=>void)|undefined;
  const usd=(a:string,v:Money,lot=id,claim?:string)=>post(a,v,lot,claim,'USD',v);
  function record(kind:OptionRealization['kind'],value:Money,basis:Money,details:Partial<OptionRealization>){
    const gain=value.sub(basis);
    option.realizations.push({eventId:e.id,date:e.effectiveDate,kind,signedConsiderationUsd:checked(value),releasedPremiumBasisUsd:checked(basis),realizedUsd:checked(gain),...details});
    option.remainingPremiumBasisUsd=checked(d(option.remainingPremiumBasisUsd).sub(basis));l.cleanRealized=checked(d(l.cleanRealized).add(gain));realized=realized.add(gain);
    usd('otc_option_basis',basis.neg());usd('otc_option_realized',gain.neg());
  }
  function claim(role:'CAPLET'|'SWAPTION',v:Money,date:string){
    const identity=JSON.stringify([id,e.id,role]),receive=v.gte(0),value=checked(v);
    if(receive)recv=recv.add(v);else pay=pay.sub(v);
    usd(receive?'otc_receivable':'otc_payable',v,id,identity);
    l.claims.push({id:identity,groupId:identity,openingId:id,originEventId:e.id,effectiveDate:e.effectiveDate,paymentDate:date,kind:role,currency:'USD',
      signedUsd:value,remainingSignedUsd:value,status:v.isZero()?'NO_CASH_DUE':'OPEN'});return identity;
  }
  if(type==='CAPLET_FIX'){
    if(t.profile!=='USD_RATE_CAP_FLOOR_V1')throw new Error('Cap or floor profile required');
    const p=t.caplets[option.realizations.length];
    if(e.effectiveDate!==p.fixingDate||!e.fixingSourceId)throw new Error('Incorrect caplet fixing date or source');
    const rate=decimal(e.benchmarkRate!,'confirmed rate'),intrinsic=D.max(0,rate.sub(t.strikeRate).mul(t.optionStyle==='CAP'?1:-1));
    const days=(Date.parse(p.end)-Date.parse(p.start))/86400000,value=cents(qty.mul(t.notional).mul(intrinsic).mul(days).div(360));
    const basis=cents(qty.mul(p.premiumPerUnit)),claimId=claim('CAPLET',value,p.paymentDate);
    record('CAPLET',value,basis,{observedRate:rate.toFixed(),sourceId:e.fixingSourceId,claimId,accrualStart:p.start,accrualEnd:p.end,paymentDate:p.paymentDate});
    if(option.realizations.length===t.caplets.length)l.remainingQuantity='0';
  }else{
    if(t.profile!=='USD_EUROPEAN_SWAPTION_V1'||e.effectiveDate!==t.expiryDate)throw new Error('European expiry required for swaption decision');
    const basis=d(option.remainingPremiumBasisUsd);
    if(type==='SWAPTION_LAPSE')record('LAPSE',d(),basis,{});
    else{
      const rate=decimal(e.benchmarkRate!,'confirmed swap rate'),intrinsic=rate.sub(t.strikeRate).mul(t.optionStyle==='PAYER'?1:-1);
      if(intrinsic.lte(0)||!e.fixingSourceId)throw new Error('Exercise requires positive intrinsic rate and a named fixing');
      if(t.settlementMode==='CASH_CONFIRMED'){
        if(e.exerciseSwapFairValue!==undefined)throw new Error('Cash exercise does not deliver a swap');
        const annuity=positive(e.cashAnnuity,'confirmed PV annuity'),value=cents(qty.mul(t.notional).mul(annuity).mul(intrinsic)),claimId=claim('SWAPTION',value,t.paymentDate);
        record('CASH_EXERCISE',value,basis,{observedRate:rate.toFixed(),annuity:annuity.toFixed(),sourceId:e.fixingSourceId,claimId,paymentDate:t.paymentDate});
      }else{
        if(e.cashAnnuity!==undefined)throw new Error('Physical exercise cannot include a cash annuity');
        const instrument=validateSwaptionDelivery(t,instruments),fv=positive(e.exerciseSwapFairValue,'agreed delivered swap fair value'),value=qty.mul(fv).toDecimalPlaces(18);
        const createdId=JSON.stringify([e.id,'UNDERLYING_SWAP']),original=state.positions.get(instrument.id);
        const underlying:Position=original?{...original,otcLots:structuredClone(original.otcLots!)}:{instrumentId:instrument.id,quantity:'0',income:'0',realizedPnl:'0',lots:[],otcLots:[]};
        if(hasEventId(createdId)||underlying.otcLots!.some(x=>x.openingId===createdId))throw new Error('Swaption delivery opening lot identity collides');
        const carrying=checked(value);
        underlying.otcLots!.push({portfolioId:l.portfolioId,instrumentId:instrument.id,openingId:createdId,openedDate:e.effectiveDate,profile:'USD_SOFR_OIS_V1',side:l.side,
          originalQuantity:q.toFixed(),remainingQuantity:q.toFixed(),openingFeeUsd:'0',acquiredBasisUsd:carrying,originalAcquiredBasisUsd:carrying,sourceOptionLotId:id,sourceExerciseId:e.id,
          cleanRealized:'0',income:'0',claims:[],resets:[],settlements:[],exchanges:[],closures:[],fixings:[]});
        underlying.quantity=checked(d(underlying.quantity).add(qty));commitUnderlying=()=>state.positions.set(instrument.id,underlying);
        post('otc_acquired_swap_basis',value,createdId,undefined,'USD',value,instrument.id);
        record('PHYSICAL_EXERCISE',value,basis,{observedRate:rate.toFixed(),sourceId:e.fixingSourceId,createdSwapLotId:createdId,createdSwapInstrumentId:instrument.id});
      }
    }
    l.remainingQuantity='0';
  }
  const balances={receivable:checked(recv),payable:checked(pay),realizedPnl:checked(realized)};
  return ()=>{commitUnderlying?.();Object.assign(state,balances)};
}
