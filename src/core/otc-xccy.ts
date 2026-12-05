import { D,assertLedgerAmount,positive } from './money.js';
import { invoice } from './security-currency.js';
import { currencyBook } from './term-contracts.js';
import type { AccountingEvent,Instrument,PortfolioState } from './types.js';
import type { OtcLot,XccyTerms } from './otc-types.js';
import type { OtcPost } from './otc-ledger.js';
type Money=InstanceType<typeof D>;
export type XccyEvent='XCCY_EXCHANGE'|'XCCY_NOTIONAL_RESET'|'XCCY_COUPON_RESET'|'XCCY_PAYMENT';
const d=(s:string|number=0)=>new D(s);
const valid=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
const cash=(v:Money,c:string)=>invoice(v,c,'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1');
const round=(v:Money)=>v.toDecimalPlaces(18);
export function checkXccyPhase(t:XccyTerms,l:OtcLot,date:string){
  const x=l.xccy!,p=t.periods[x.coupons.length],due=(day:string)=>day<date;
  if(!x.transfers.length&&due(t.periods[0].start))throw new Error('Missing initial XCCY principal transfer');
  if(p&&due(p.end))throw new Error('Missing XCCY coupon reset');
  if(t.principalResetDates.some(day=>due(day)&&!x.transfers.some(tr=>tr.phase==='RESET'&&tr.date===day)))throw new Error('Missing contractual XCCY notional reset');
  if(!l.closedDate&&due(t.periods.at(-1)!.end))throw new Error('Missing final XCCY exchange');
}
export function xccyAccrual(t:XccyTerms,l:OtcLot,asOf:string){
  const x=l.xccy!,p=t.periods[x.coupons.length];
  if(!p||!x.transfers.length)return {usd:d(),foreign:d()};
  const cutoff=asOf<p.end?asOf:p.end,days=Math.max(0,(Date.parse(cutoff)-Date.parse(p.start))/86400000);
  const size=d(l.remainingQuantity).mul(l.side==='LONG'?1:-1).mul(days);
  return {usd:size.mul(t.usdNotional).mul(t.usdFixedRate).div(360),foreign:size.neg().mul(x.foreignNotional).mul(t.foreignFixedRate).div(360)};
}
export function planXccy(state:PortfolioState,l:OtcLot,t:XccyTerms,e:AccountingEvent,type:XccyEvent,instruments:Map<string,Instrument>,post:OtcPost){
  const x=l.xccy!,id=l.openingId,foreign=t.foreignCurrency,spot=positive(e.fxRate,'XCCY transaction FX'),source=e.fixingSourceId;
  if(!source)throw new Error('XCCY fixing source required');
  checkXccyPhase(t,l,e.effectiveDate);
  const group=(role:string)=>JSON.stringify([id,e.id,role]);
  const sign=l.side==='LONG'?1:-1,q=d(l.remainingQuantity),current=d(x.foreignNotional);
  let fees=d(state.fees),income=d(state.income),receivable=d(state.receivable),payable=d(state.payable),extra=d();
  let currency='USD',local=d(),cashGain=d(),released=d(),claimId:string|undefined;
  const book=currencyBook(state,instruments,(account,v)=>{
    if(account==='realized_pnl'){cashGain=cashGain.sub(v);post('cash_fx_realized',v,id,claimId,currency,d());}
    else{if(currency===foreign&&v.lt(0))released=released.sub(v);post(account,v,id,claimId,currency,local);}
  });
  const move=(code:string,signed:Money,rate:Money,claim?:string)=>{
    currency=code;local=signed;claimId=claim;
    const base=round(signed.mul(rate));
    book.move(code,signed.abs(),base.abs(),signed.gte(0));
    return base;
  };
  const confirm=(a:Money,b:Money)=>{
    if(!positive(e.usdAmount,'confirmed USD cash',true).eq(a.abs())||!positive(e.foreignAmount,'confirmed foreign cash',true).eq(b.abs()))
      throw new Error('XCCY cash confirmation mismatch');
  };
  if(type==='XCCY_EXCHANGE'||type==='XCCY_NOTIONAL_RESET'){
    const reset=type==='XCCY_NOTIONAL_RESET',initial=!x.transfers.length,phase=reset?'RESET':initial?'INITIAL':'FINAL';
    const expected=initial?t.periods[0].start:t.periods.at(-1)!.end;
    if(reset){
      if(initial||!t.principalResetDates.includes(e.effectiveDate)||x.transfers.some(a=>a.phase==='RESET'&&a.date===e.effectiveDate)||
        t.periods[x.coupons.length]?.start!==e.effectiveDate)throw new Error('XCCY reset requires the next contractual accrual boundary');
    }else if(e.phase!==phase||e.effectiveDate!==expected||!initial&&x.coupons.length!==t.periods.length)throw new Error('Incorrect initial or final XCCY principal phase');
    const updated=reset?cash(d(t.usdNotional).div(spot),foreign):current;
    if(reset&&(!positive(e.newForeignNotional,'new foreign notional').eq(updated)||updated.isZero()))throw new Error('Invalid confirmed FX-derived foreign principal');
    const us=reset?d():d(t.usdNotional).mul(q).mul(initial?-sign:sign);
    const fc=(reset?updated.sub(current):current).mul(q).mul(reset||initial?sign:-sign);
    if(!cash(us,'USD').eq(us)||!cash(fc,foreign).eq(fc))throw new Error('Principal transfer off currency cash grid');
    if(!reset)confirm(us,fc);
    const usb=move('USD',us,d(1)),fcb=move(foreign,fc,spot),amount=usb.add(fcb),old=d(x.carryingUsd);
    post('otc_principal_carrying',usb.neg(),id,undefined,'USD',us.neg());post('otc_principal_carrying',fcb.neg(),id,undefined,foreign,fc.neg());
    if(phase==='FINAL'){
      extra=amount.sub(old);post('otc_principal_carrying',extra,id,undefined,'USD',extra);post('otc_derivative_realized',extra.neg(),id,undefined,'USD',extra.neg());
      l.cleanRealized=valid(d(l.cleanRealized).add(extra));x.carryingUsd='0';l.remainingQuantity='0';
    }else x.carryingUsd=valid(old.sub(amount));
    x.foreignNotional=updated.toFixed();x.transfers.push({eventId:e.id,date:e.effectiveDate,phase,previousForeignNotional:current.toFixed(),newForeignNotional:updated.toFixed(),
      signedUsdCash:us.toFixed(),signedForeignCash:fc.toFixed(),fxRate:spot.toFixed(),sourceId:source,signedBaseCashValue:amount.toFixed(),previousCarryingUsd:old.toFixed(),
      endingCarryingUsd:x.carryingUsd,releasedCashBasisUsd:released.toFixed(),cashRealizedFx:cashGain.toFixed(),derivativeRealized:extra.toFixed()});
  }else if(type==='XCCY_COUPON_RESET'){
    const p=t.periods[x.coupons.length];
    if(!x.transfers.length||!p||p.end!==e.effectiveDate||e.periodEnd!==p.end)throw new Error('Wrong XCCY coupon period');
    const accrual=xccyAccrual(t,l,p.end),us=cash(accrual.usd,'USD'),fc=cash(accrual.foreign,foreign),g=group('XCCY');
    let earned=d();
    for(const [role,cc,amount,fx] of [['XCCY_USD_INTEREST','USD',us,d(1)],['XCCY_FOREIGN_INTEREST',foreign,fc,spot]] as const){
      const base=round(amount.mul(fx)),receive=amount.gte(0),identity=group(role);
      if(receive)receivable=receivable.add(base);else payable=payable.sub(base);
      post(receive?'otc_receivable':'otc_payable',base,id,identity,cc,amount);post('otc_'+role.toLowerCase(),base.neg(),id,identity,cc,amount.neg());
      l.claims.push({id:identity,groupId:g,openingId:id,originEventId:e.id,effectiveDate:e.effectiveDate,paymentDate:p.paymentDate,kind:role,currency:cc,
        signedUsd:valid(base),remainingSignedUsd:base.toFixed(),localSigned:amount.toFixed(),remainingLocalSigned:amount.toFixed(),recognitionFx:fx.toFixed(),status:amount.isZero()?'NO_CASH_DUE':'OPEN'});
      earned=earned.add(base);
    }
    income=income.add(earned);l.income=valid(d(l.income).add(earned));x.coupons.push({eventId:e.id,periodStart:p.start,periodEnd:p.end,groupId:g,foreignNotional:current.toFixed(),
      usdLocal:us.toFixed(),foreignLocal:fc.toFixed(),recognizedUsd:earned.toFixed(),fxRate:spot.toFixed(),sourceId:source});
  }else{
    const claims=l.claims.filter(c=>c.groupId===e.obligationId);
    if(!claims.some(c=>c.status==='OPEN')||claims.some(c=>c.paymentDate>e.effectiveDate))throw new Error('Unknown, paid or not-yet-due XCCY claim group');
    const us=d(claims[0].remainingLocalSigned),fc=d(claims[1].remainingLocalSigned);
    confirm(us,fc);
    const fee=positive(e.fee??'0','XCCY settlement fee',true);
    if(!cash(fee,'USD').eq(fee)||d(state.cash).lt(D.max(0,us.neg()).add(fee)))throw new Error('XCCY gross payment and fee require prefunded USD');
    move('USD',fee.neg(),d(1));post('fees',fee,id,undefined,'USD',fee);fees=fees.add(fee);
    for(const c of claims){
      if(c.status!=='OPEN')continue;
      const amount=d(c.remainingLocalSigned),fx=c.currency==='USD'?d(1):spot;
      const base=move(c.currency,amount,fx,c.id),original=d(c.remainingSignedUsd),gain=base.sub(original);
      if(amount.gt(0))receivable=receivable.sub(original);else payable=payable.add(original);
      post(amount.gt(0)?'otc_receivable':'otc_payable',original.neg(),id,c.id,c.currency,amount.neg());post('otc_claim_fx_realized',gain.neg(),id,c.id,c.currency,d());
      extra=extra.add(gain);c.claimFxRealized=gain.toFixed();c.remainingSignedUsd='0';c.remainingLocalSigned='0';c.paymentFx=fx.toFixed();c.status='PAID';c.paymentId=e.id;c.paidDate=e.effectiveDate;
    }
    x.claimFxRealized=valid(d(x.claimFxRealized).add(extra));x.payments.push({eventId:e.id,date:e.effectiveDate,groupId:e.obligationId!,signedUsdCash:us.toFixed(),signedForeignCash:fc.toFixed(),
      spot:spot.toFixed(),sourceId:source,feeUsd:fee.toFixed(),claimFxRealized:extra.toFixed(),cashRealizedFx:cashGain.toFixed(),releasedCashBasisUsd:released.toFixed(),claimIds:claims.map(c=>c.id)});
  }
  const commit=book.commitPlan(extra),next={fees:valid(fees),income:valid(income),receivable:valid(receivable),payable:valid(payable)};
  return ()=>{commit();Object.assign(state,next)};
}
