import { D, assertLedgerAmount, positive } from './money.js';
import { allocateMoney } from './lots.js';
import { invoice } from './security-currency.js';
import { currencyBook } from './term-contracts.js';
import { checkCouponPhase, pendingEntitlementTrade } from './coupon-entitlement.js';
import type { AccountingEvent, CouponCarryRecord, Instrument, Lot, LotIncome, PortfolioState, Position } from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string,local?:Money,currency?:string)=>void;
const zero=()=>new D(0);
function checked(n:Money,label:string){assertLedgerAmount(n,label);return n.toFixed();}
export function securityEventRate(currency:string,e:AccountingEvent){
  if(currency!=='USD')return positive(e.fxRate,'security FX rate');
  if(e.fxRate!==undefined&&!positive(e.fxRate,'USD FX rate').eq(1))throw new Error('USD FX rate must be one');
  return new D(1);
}
export function planCouponEvent(state:PortfolioState,e:AccountingEvent,i:Instrument,instruments:Map<string,Instrument>,post:Post,retain:boolean,audit=false){
  const t=i.couponEntitlement,old=state.positions.get(i.id);
  if(!t)throw new Error('Explicit coupon event requires an entitlement profile');
  if(!old)throw new Error('Coupon event without position history');
  const p:Position={...old,lots:old.lots.map(l=>({...l})),couponState:{...old.couponState}};
  const phase=p.couponState!,open=p.lots.filter(l=>new D(l.quantity).gt(0)),claims=new Map(state.couponClaims);
  const records:CouponCarryRecord[]=[],incomes:LotIncome[]=[];
  const fx=e.type==='BOND_REGISTER'?new D(1):securityEventRate(i.currency,e);
  const base=(n:Money)=>n.mul(fx).toDecimalPlaces(18);
  const cash=currencyBook(state,instruments,post,audit);
  let receivable=new D(state.receivable),adjustment=new D(state.signedAccrualAdjustment??0),purchased=new D(state.purchasedAccrued??0);
  let income=new D(state.income),gain=zero();
  checkCouponPhase(i,p,e.effectiveDate,false);
  function carry(l:Lot,next:Money,local:Money,reason:CouponCarryRecord['reason']){
    // DETACH and ROLL both parse the two signed balances before calling carry.
    const before=l.signedAccrualCarry!,priorLocal=l.localSignedAccrualCarry!;
    l.signedAccrualCarry=checked(next,'signed carrying');l.localSignedAccrualCarry=checked(local,'local signed carrying');
    if(retain)records.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,date:e.effectiveDate,reason,
      quantity:l.quantity,currency:i.currency,previousSignedAccrualCarry:before,nextSignedAccrualCarry:l.signedAccrualCarry,
      localPreviousSignedAccrualCarry:priorLocal,localNextSignedAccrualCarry:l.localSignedAccrualCarry});
  }
  if(e.type==='BOND_REGISTER'){
    if(e.fxRate!==undefined||e.effectiveDate!==t.exDate||phase.registerEventId||!open.length||pendingEntitlementTrade(state,i.id)||
        !positive(e.registeredQuantity,'registered quantity').eq(p.quantity))throw new Error('Registered quantity must match complete settled holding at cutoff close');
    phase.registerEventId=e.id;phase.registeredQuantity=p.quantity;
  }else if(e.type==='BOND_DETACH'){
    if(e.effectiveDate!==t.detachDate||!phase.registerEventId||phase.detachEventId||phase.registeredQuantity!==p.quantity||!open.length)
      throw new Error('Detachment requires prior register and its intact lot ownership');
    const theoretical=new D(p.quantity).mul(t.couponPerUnit),carrying=theoretical.toDecimalPlaces(18);
    const total=invoice(theoretical,i.currency,t.cashPolicy),weights=open.map(l=>new D(l.quantity));
    const local=allocateMoney(total,weights),usd=allocateMoney(base(total),weights);
    const localCarry=allocateMoney(carrying,weights),usdCarry=allocateMoney(base(carrying),weights);
    for(const [k,l] of open.entries()){
      const claimId=JSON.stringify([e.id,l.id]);
      if(claims.has(claimId))throw new Error('Duplicate detached claim');
      const rounding=local[k].sub(localCarry[k]),roundingUsd=usd[k].sub(usdCarry[k]);
      claims.set(claimId,{claimId,portfolioId:e.portfolioId,instrumentId:i.id,sourceLotId:l.id,acquisitionId:l.id,acquiredDate:l.acquiredDate,
        registerEventId:phase.registerEventId,detachEventId:e.id,periodEnd:t.periodEnd,paymentDate:t.paymentDate,quantity:l.quantity,currency:i.currency,
        baseCurrency:'USD',localFace:local[k].toFixed(),contractualCoupon:localCarry[k].toFixed(),baseContractualCoupon:usdCarry[k].toFixed(),
        localRoundingIncome:rounding.toFixed(),baseRoundingIncome:roundingUsd.toFixed(),originalBaseCarrying:usd[k].toFixed(),remainingLocalCarrying:local[k].toFixed(),remainingBaseCarrying:usd[k].toFixed(),
        detachFxRate:fx.toFixed(),acquisitionFxRate:l.acquisitionFxRate!,status:total.isZero()?'NO_CASH_DUE':'OPEN'});
      carry(l,new D(l.signedAccrualCarry!).sub(usdCarry[k]),new D(l.localSignedAccrualCarry!).sub(localCarry[k]),'DETACH');
      post('issuer_coupon_receivable',usd[k],l.id,audit?local[k]:undefined,audit?i.currency:undefined);post('signed_accrual_carrying',usdCarry[k].neg(),l.id,audit?localCarry[k].neg():undefined,audit?i.currency:undefined);
      if(!rounding.isZero()||!roundingUsd.isZero()){
        income=income.add(roundingUsd);
        p.income=checked(new D(p.income).add(roundingUsd),'position income');p.localIncome=checked(new D(p.localIncome??0).add(rounding),'local position income');
        l.income=checked(new D(l.income??0).add(roundingUsd),'lot income');l.localIncome=checked(new D(l.localIncome??0).add(rounding),'local lot income');
        post('issuer_coupon_rounding_income',roundingUsd.neg(),l.id,audit?rounding.neg():undefined,audit?i.currency:undefined);
        if(retain)incomes.push({id:JSON.stringify([e.id,l.id,'COUPON_ROUNDING']),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:e.effectiveDate,
          type:'COUPON_ROUNDING',quantity:l.quantity,currency:i.currency,baseCurrency:'USD',fxRate:fx.toFixed(),grossAmount:'0',localGrossAmount:'0',
          recoveredAccrued:'0',localRecoveredAccrued:'0',earnedIncome:roundingUsd.toFixed(),localEarnedIncome:rounding.toFixed(),accruedFxRealized:'0'});
      }
    }
    adjustment=adjustment.sub(base(carrying));receivable=receivable.add(base(total));phase.detachEventId=e.id;
  }else if(e.type==='BOND_COUPON_ROLL'){
    if(e.effectiveDate!==t.periodEnd||phase.rollEventId||phase.registerEventId&&!phase.detachEventId||!open.length)throw new Error('Invalid coupon period roll');
    let cumulativeEarned=zero(),allocatedEarned=zero();
    for(const l of open){
      const localCarry=new D(l.localSignedAccrualCarry!),bookCarry=new D(l.signedAccrualCarry!);
      const localEarned=localCarry.neg();
      cumulativeEarned=cumulativeEarned.add(localEarned);
      const boundary=base(cumulativeEarned),earned=boundary.sub(allocatedEarned),recoveryFx=bookCarry.neg().sub(earned);
      allocatedEarned=boundary;
      p.income=checked(new D(p.income).add(earned),'position income');p.localIncome=checked(new D(p.localIncome??0).add(localEarned),'local position income');
      p.realizedPnl=checked(new D(p.realizedPnl).add(recoveryFx),'position gain');p.securityFxRealized=checked(new D(p.securityFxRealized??0).add(recoveryFx),'security FX gain');
      l.income=checked(new D(l.income??0).add(earned),'lot income');l.localIncome=checked(new D(l.localIncome??0).add(localEarned),'local lot income');
      const orig=new D(l.accruedCost??0);
      adjustment=adjustment.add(orig).sub(bookCarry);purchased=purchased.sub(orig);income=income.add(earned);gain=gain.add(recoveryFx);
      if(retain)incomes.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:e.effectiveDate,
        type:'COUPON_ROLL',quantity:l.quantity,grossAmount:'0',recoveredAccrued:orig.toFixed(),earnedIncome:earned.toFixed(),currency:i.currency,baseCurrency:'USD',fxRate:fx.toFixed(),
        localGrossAmount:'0',localRecoveredAccrued:l.localAccruedCost!,localEarnedIncome:localEarned.toFixed(),accruedFxRealized:recoveryFx.toFixed(),
        grossEntitlementAllocated:orig.sub(bookCarry).toFixed(),localGrossEntitlementAllocated:new D(l.localAccruedCost!).sub(localCarry).toFixed(),
        releasedSignedAccrualCarry:bookCarry.toFixed(),localReleasedSignedAccrualCarry:localCarry.toFixed()});
      carry(l,zero(),zero(),'ROLL');l.accruedCost='0';l.localAccruedCost='0';
      post('signed_accrual_carrying',bookCarry.neg(),l.id,audit?localCarry.neg():undefined,audit?i.currency:undefined);post('income',earned.neg(),l.id,audit?localEarned.neg():undefined,audit?i.currency:undefined);post('realized_accrual_fx',recoveryFx.neg(),l.id,audit?zero():undefined,audit?i.currency:undefined);
    }
    phase.rollEventId=e.id;
  }else if(e.type==='BOND_ISSUER_PAYMENT'){
    checkCouponPhase(i,p,e.effectiveDate,true);
    if(e.effectiveDate<t.paymentDate||!phase.detachEventId||phase.paymentEventId)throw new Error('Payment requires an unpaid detached coupon');
    const rows=[...claims.values()].filter(c=>c.instrumentId===i.id&&c.detachEventId===phase.detachEventId&&c.status==='OPEN');
    const gross=rows.reduce((sum,c)=>sum.add(c.localFace),zero());
    if(!rows.length||!positive(e.amount,'confirmed coupon payment',true).eq(gross))throw new Error('Issuer payment must match open claim face');
    const paid=allocateMoney(base(gross),rows.map(c=>new D(c.quantity)));
    for(const [k,c] of rows.entries()){
      const book=new D(c.remainingBaseCarrying),claimGain=paid[k].sub(book);gain=gain.add(claimGain);receivable=receivable.sub(book);
      claims.set(c.claimId,{...c,remainingBaseCarrying:'0',remainingLocalCarrying:'0',status:'PAID',paidDate:e.effectiveDate,paymentEventId:e.id,paymentFxRate:fx.toFixed(),
        basePayment:paid[k].toFixed(),claimFxRealized:claimGain.toFixed()});
      post('issuer_coupon_receivable',book.neg(),c.sourceLotId,audit?new D(c.remainingLocalCarrying).neg():undefined,audit?i.currency:undefined);post('realized_coupon_claim_fx',claimGain.neg(),c.sourceLotId,audit?zero():undefined,audit?i.currency:undefined);
    }
    cash.move(i.currency,gross,base(gross),true);phase.paymentEventId=e.id;
  }else throw new Error('Invalid coupon event');
  const changes={receivable:checked(receivable,'receivable'),purchasedAccrued:checked(purchased,'purchased accrual'),signedAccrualAdjustment:checked(adjustment,'signed carry adjustment'),income:checked(income,'income')};
  const commitCash=cash.commitPlan(gain);
  return ()=>{commitCash();Object.assign(state,changes);state.positions.set(i.id,p);state.couponClaims=claims;
    if(retain){state.couponCarryRecords=[...(state.couponCarryRecords??[]),...records];for(const row of incomes)state.lotIncome!.push(Object.freeze(row));}};
}
