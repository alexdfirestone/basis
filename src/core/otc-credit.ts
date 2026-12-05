import { checkOwnedDisposal } from './financing-custody.js';
import { D,positive,assertLedgerAmount } from './money.js';
import { planDisposal } from './lots.js';
import type { AccountingEvent,Instrument,LotDisposal,PortfolioState,Position } from './types.js';
import type { CdsTerms,OtcClaim,OtcLot } from './otc-types.js';
import type { OtcPost } from './otc-ledger.js';
type Money=InstanceType<typeof D>;
export type CreditEvent='CDS_TRIGGER'|'CDS_AUCTION'|'CDS_PHYSICAL_SETTLE'|'CDS_PREMIUM_RESET';
const d=(v:string|number=0)=>new D(v);
const checked=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
const cents=(v:Money)=>v.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
export function creditPremium(t:CdsTerms,l:OtcLot,asOf:string){
  const credit=l.credit!,p=t.periods[credit.premiumResets.length];
  if(credit.status!=='ACTIVE'||!p)return d();
  const last=asOf<p.end?asOf:p.end;
  const days=Math.max(0,(Date.parse(last)-Date.parse(p.start))/86400000);
  return d(t.notional).mul(l.remainingQuantity).mul(t.premiumRate).mul(days).mul(l.side==='LONG'?-1:1).div(360);
}
export function validatePhysicalBond(t:CdsTerms,lots:Map<string,Instrument>){
  const b=lots.get(t.deliverableInstrumentId!);
  if(b?.assetClass!=='bond'||b.currency!=='USD'||b.nominalDebtTerms||b.tipsTerms||b.couponEntitlement||Object.hasOwn(b,'effectiveInterest')||!b.faceValue||!d(b.couponRate!).isZero()||b.maturityDate!<=t.protectionPaymentDate)
    throw new Error('Declared physical settlement requires a registered USD zero-coupon deliverable bond');
  return b;
}
export function planCreditEvent(state:PortfolioState,l:OtcLot,t:CdsTerms,e:AccountingEvent,type:CreditEvent,instruments:Map<string,Instrument>,post:OtcPost,retain:boolean,pooled:boolean,hasEventId:(id:string)=>boolean){
  const c=l.credit!,long=l.side==='LONG',sgn=long?1:-1,units=d(l.remainingQuantity),creditNotional=d(t.notional).mul(units);
  let cash=d(state.cash),earned=d(state.income),realized=d(state.realizedPnl),recv=d(state.receivable),pay=d(state.payable),bondCommit:(()=>void)|undefined;
  const p=t.periods[c.premiumResets.length],id=l.openingId,gid=(role:string)=>JSON.stringify([id,e.id,role]);
  const usd=(a:string,v:Money,lot=id,claim?:string,instrument?:string)=>post(a,v,lot,claim,'USD',v,instrument);
  function claim(kind:OtcClaim['kind'],v:Money,date:string,groupId=gid(kind)){
    const key=gid(kind),asset=v.gte(0);if(asset)recv=recv.add(v);else pay=pay.sub(v);
    usd(asset?'otc_receivable':'otc_payable',v,id,key);
    const amount=checked(v),row:OtcClaim={id:key,groupId,openingId:id,originEventId:e.id,effectiveDate:e.effectiveDate,paymentDate:date,
      kind,currency:'USD',signedUsd:amount,remainingSignedUsd:amount,status:v.isZero()?'NO_CASH_DUE':'OPEN'};
    l.claims.push(row);return row;
  }
  function premium(until:string,payment:string){
    const value=cents(creditPremium(t,l,until)),row=claim('CREDIT_PREMIUM',value,payment);
    usd('otc_credit_premium_income',value.neg(),id,row.id);earned=earned.add(value);l.income=checked(d(l.income).add(value));
    c.premiumResets.push({eventId:e.id,start:p.start,end:until,amount:value.toFixed(),claimId:row.id});
  }
  function cashLoss(rate:Money){
    if(rate.gt(1))throw new Error('Credit recovery exceeds par');
    const loss=cents(creditNotional.mul(d(1).sub(rate)).mul(sgn)),row=claim('CREDIT_LOSS',loss,t.protectionPaymentDate);
    usd('otc_credit_protection_realized',loss.neg(),id,row.id);realized=realized.add(loss);l.cleanRealized=checked(d(l.cleanRealized).add(loss));
    c.recoveryFraction=rate.toFixed();c.lossAmount=loss.toFixed();c.status='CASH_FIXED';l.remainingQuantity='0';
  }
  if(type==='CDS_PREMIUM_RESET'){
    if(c.status!=='ACTIVE'||!p||p.end!==e.effectiveDate||e.periodEnd!==p.end)throw new Error('Wrong scheduled CDS premium reset');
    premium(p.end,p.paymentDate);
    if(c.premiumResets.length===t.periods.length){c.status='EXPIRED';l.remainingQuantity='0';}
  }else if(type==='CDS_TRIGGER'){
    if(c.status!=='ACTIVE'||!p||e.effectiveDate<p.start||e.effectiveDate>p.end||e.creditEventType!==t.creditEventType||!e.fixingSourceId)
      throw new Error('Invalid credit event confirmation or accrual cutoff');
    if(t.settlementMode!=='PHYSICAL_BOND'&&e.referencePrice!==undefined)throw new Error('Cash default trigger cannot supply an undeclared bond price');
    premium(e.effectiveDate,t.protectionPaymentDate);
    c.triggerId=e.id;c.triggerDate=e.effectiveDate;c.triggerSource=e.fixingSourceId;
    if(t.settlementMode==='FIXED_RECOVERY_CASH')cashLoss(d(t.fixedRecovery));
    else if(t.settlementMode==='AUCTION_CASH')c.status='AUCTION_PENDING';
    else{
      const b=validatePhysicalBond(t,instruments),face=positive(b.faceValue,'unit bond face'),q=creditNotional.div(face);
      if(!q.mul(face).eq(creditNotional)||q.decimalPlaces()>18||!cents(creditNotional).eq(creditNotional))throw new Error('Physical contract face not representable in settled bond units or USD cents');
      const price=positive(e.referencePrice,'confirmed trigger bond price per 100',true),value=creditNotional.mul(price).div(100).toDecimalPlaces(18);
      const group=gid('PHYSICAL'),par=claim('PHYSICAL_PAR',creditNotional.mul(sgn),t.protectionPaymentDate,group);
      const security=claim('PHYSICAL_SECURITY',value.mul(-sgn),t.protectionPaymentDate,group);
      security.deliveryInstrumentId=b.id;security.deliveryQuantity=q.toFixed();
      // A worthless bond is still physically deliverable.
      security.status='OPEN';
      const gain=creditNotional.sub(value).mul(sgn);
      usd('otc_credit_protection_realized',gain.neg(),id,group);realized=realized.add(gain);l.cleanRealized=checked(d(l.cleanRealized).add(gain));
      c.status='PHYSICAL_PENDING';c.physical={instrumentId:b.id,quantity:q.toFixed(),triggerPrice:price.toFixed(),triggerValue:value.toFixed(),sourceId:e.fixingSourceId,
        cashClaimId:par.id,securityClaimId:security.id};l.remainingQuantity='0';
    }
  }else if(type==='CDS_AUCTION'){
    if(c.status!=='AUCTION_PENDING'||!e.fixingSourceId||e.effectiveDate>t.protectionPaymentDate)throw new Error('Auction requires a prior confirmed credit event and source');
    c.auctionId=e.id;c.auctionSource=e.fixingSourceId;cashLoss(positive(e.auctionPrice,'auction recovery as fraction of par',true));
  }else{
    const physical=c.physical;
    if(!physical||c.status!=='PHYSICAL_PENDING'||e.effectiveDate<t.protectionPaymentDate||!e.fixingSourceId||pooled)throw new Error('Invalid physical delivery date, profile or named-lot basis policy');
    const bond=validatePhysicalBond(t,instruments),q=d(physical.quantity),face=d(bond.faceValue),price=positive(e.referencePrice,'confirmed delivery price',true);
    if(e.effectiveDate>=bond.maturityDate!)throw new Error('Deliverable bond matured before physical settlement');
    const current=q.mul(face).mul(price).div(100).toDecimalPlaces(18),oldValue=d(physical.triggerValue),par=q.mul(face);
    const base=state.positions.get(bond.id),owned:Position=base?{...base,lots:base.lots.map(l=>({...l}))}:{instrumentId:bond.id,quantity:'0',lots:[],income:'0',realizedPnl:'0'};
    const delta=oldValue.sub(current).mul(sgn);let disposal:Readonly<LotDisposal>|undefined;
    if(long){
      if(!e.bondLotId||state.pendingTrades.has(e.bondLotId)||state.encumbered?.has(bond.id))throw new Error('Settled unencumbered named bond lot required for physical settlement');
      const a=planDisposal(owned,q,'SPECIFIC',[{lotId:e.bondLotId,quantity:q.toFixed()}])[0],b=a.lot;
      checkOwnedDisposal(state,bond.id,[a]);
      const gain=current.sub(a.cost);owned.quantity=checked(d(owned.quantity).sub(q));owned.realizedPnl=checked(d(owned.realizedPnl).add(gain));
      b.quantity=d(b.quantity).sub(q).toFixed();b.cost=d(b.cost).sub(a.cost).toFixed();b.remainingAcquisitionFees=d(b.remainingAcquisitionFees??0).sub(a.acquisitionFees).toFixed();
      owned.lots=owned.lots.filter(l=>!d(l.quantity).isZero());
      disposal=Object.freeze({id:JSON.stringify([e.id,b.id]),portfolioId:l.portfolioId,instrumentId:bond.id,lotId:b.id,buyEventId:b.openingEventId??b.id,saleEventId:e.id,
        acquiredDate:b.acquiredDate,disposedDate:e.effectiveDate,method:'CDS_DELIVERY',quantity:q.toFixed(),originalQuantity:b.originalQuantity!,originalCost:b.originalCost!,
        originalAccruedCost:'0',originalAcquisitionFees:b.acquisitionFees??'0',cost:a.cost.toFixed(),proceeds:current.toFixed(),accruedCost:'0',accruedProceeds:'0',
        realizedPnl:gain.toFixed(),fees:'0',earnedInterest:'0',acquisitionFees:a.acquisitionFees.toFixed()});
      physical.buyerLotId=b.id;physical.disposalPnl=gain.toFixed();realized=realized.add(gain);
      usd('investments',a.cost.neg(),b.id,undefined,bond.id);usd('realized_pnl',gain.neg(),b.id,undefined,bond.id);
    }else{
      if(e.bondLotId!==undefined||cash.lt(par))throw new Error('Seller physical settlement requires gross USD and a newly received bond lot');
      const lotId=JSON.stringify([e.id,'DELIVERED_BOND']);
      if(hasEventId(lotId)||owned.corporateLotIds?.has(lotId))throw new Error('Delivered bond lot identity collision');
      owned.corporateLotIds=new Set([...(owned.corporateLotIds??[]),lotId]);
      owned.quantity=checked(d(owned.quantity).add(q));owned.lots.push({id:lotId,openingEventId:e.id,quantity:q.toFixed(),cost:checked(current),originalQuantity:q.toFixed(),originalCost:current.toFixed(),acquiredDate:e.effectiveDate,
        accruedCost:'0',originalAccruedCost:'0',remainingAcquisitionFees:'0',acquisitionFees:'0',income:'0'});
      physical.receivedLotId=lotId;usd('investments',current,lotId,undefined,bond.id);
    }
    bondCommit=()=>{state.positions.set(bond.id,owned);if(disposal&&retain)state.disposals!.push(disposal)};
    for(const row of l.claims.filter(row=>row.id===physical.securityClaimId||row.id===physical.cashClaimId)){
      const v=d(row.remainingSignedUsd),isAsset=row.kind==='PHYSICAL_PAR'?long:!long;
      if(isAsset)recv=recv.sub(v);else pay=pay.add(v);
      usd(isAsset?'otc_receivable':'otc_payable',v.neg(),id,row.id);row.remainingSignedUsd='0';row.status='PAID';row.paymentId=e.id;row.paidDate=e.effectiveDate;
    }
    cash=cash.add(par.mul(sgn));usd('cash',par.mul(sgn));
    usd('otc_delivery_reclassification',delta.neg(),id,physical.securityClaimId);realized=realized.add(delta);l.cleanRealized=checked(d(l.cleanRealized).add(delta));
    physical.deliveryId=e.id;physical.deliverySource=e.fixingSourceId;physical.deliveryPrice=price.toFixed();physical.deliveryValue=current.toFixed();physical.derivativeReclassification=delta.toFixed();c.status='PHYSICALLY_SETTLED';
  }
  const next={cash:checked(cash),income:checked(earned),realizedPnl:checked(realized),receivable:checked(recv),payable:checked(pay)};
  return ()=>{bondCommit?.();Object.assign(state,next)};
}
