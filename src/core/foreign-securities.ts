import {guardBondOptionTrading,reservedQuantities} from './bond-options.js';
import {nominalBondAt,requireNominalTradeSize} from './nominal-debt.js';
import {treasuryAccrued,requireFrnBusinessDate} from '../instruments/treasury-frn.js';
import {datedEir,datedFlows} from './dated-eir.js';
import { openBondTransfer, planBondTransferEvent, verifyTransferBooks } from './coupon-transfer.js';
import {assignedProfile,releaseAssignedBase,assignmentAccrued,checkAssignment,planAssignedCoupon} from './discounted-coupon.js';
import { checkEirCashflows,createEirCohort,recognizeEir,releaseEir,requireEirRecognition } from './bond-eir.js';
import { checkOwnedDisposal } from './financing-custody.js';
import { D, assertLedgerAmount, decimal, positive, quantityAfter, validDate } from './money.js';
import { currencyBook } from './term-contracts.js';
import { checkCouponPhase, inCouponPeriod, signedCoupon } from './coupon-entitlement.js';
import { planCouponEvent, securityEventRate } from './coupon-events.js';
import { invoice } from './security-currency.js';
import { planAssignedCouponPool } from './discounted-coupon-pool.js';
import { allocateMoney, planDisposal, type LotAllocation } from './lots.js';
import { pooledSaleCost, rebasePool } from './pooling.js';
import { discountCarrying } from './discount-carry.js';
import { assertBondCouponHistory, assertBondTradeEntitlement, bondCouponAmount, bondPaymentDates, bondRedemptionDate } from '../instruments/bond.js';
import type { AccountingEvent, BasisAdjustment, CouponCarryRecord, DisposalMethod, Instrument, InstrumentModule, Lot, LotDisposal, LotIncome, PortfolioState, Position } from './types.js';

type Money = InstanceType<typeof D>;
type Post = (account:string, amount:Money, lotId?:string, local?:Money,currency?:string)=>void;
const zero = () => new D(0);
function checked(value:Money, label:string) {
  assertLedgerAmount(value,label);
  return value.toFixed();
}
function converted(local:Money, rate:Money) {
  const value=local.mul(rate).toDecimalPlaces(18);
  assertLedgerAmount(value,'translated security amount');
  return value;
}
function fraction(value:string, take:Money, available:string) {
  return take.eq(available) ? new D(value) : new D(value).mul(take).div(available).toDecimalPlaces(18);
}
const fields:Partial<Record<AccountingEvent['type'],string[]>>={
  BOND_EIR_DETACH:['instrumentId'],BOND_EIR_ROLL:['instrumentId'],BOND_EIR_CLAIM_PAYMENT:['instrumentId','amount'],
  BOND_AMORTIZE:['instrumentId'],
  BOND_DELIVERY:['instrumentId','transferId','tradeId','quantity','confirmedCleanAmount','confirmedAccruedAmount','confirmedInvoiceAmount'],
  BOND_DUE_BILL_FIX:['instrumentId','transferId','registerEventId','counterpartyRegisterEventId','counterpartyRegisteredQuantity','confirmedGrossAmount','dueDate'],
  BOND_DUE_BILL_PAYMENT:['instrumentId','transferId','fixEventId','amount'],
  BOND_REGISTER:['instrumentId','registeredAccountId','registeredQuantity'], BOND_DETACH:['instrumentId'], BOND_COUPON_ROLL:['instrumentId'], BOND_ISSUER_PAYMENT:['instrumentId','amount'],
  BUY:['instrumentId','confirmedCleanAmount','quantity','price','fee','settlementDate','confirmedAccruedAmount','confirmedInvoiceAmount','transferId','registeredAccountId','counterpartyAccountId'],
  SELL:['instrumentId','confirmedCleanAmount','quantity','price','fee','settlementDate','disposalMethod','lotSelections','confirmedAccruedAmount','confirmedInvoiceAmount','transferId','registeredAccountId','counterpartyAccountId'],
  SETTLE:['tradeId'], DIVIDEND:['instrumentId','amount'], COUPON:['instrumentId','amount'],
  BOND_REDEEM:['instrumentId'], EQUITY_CASH_TENDER:['instrumentId','cashPerShare'],
  DISCOUNT_ACCRETION:['instrumentId'], DISCOUNT_MATURITY:['instrumentId'],
  FUND_DISTRIBUTION:['instrumentId','payDate','ordinaryPerShare','capitalGainPerShare','returnOfCapitalPerShare'],
  FUND_DISTRIBUTION_PAYMENT:['instrumentId','declarationId','election','confirmedGrossAmount'],
};
function validateFields(event:AccountingEvent) {
  const allowed=fields[event.type];
  if(!allowed)throw new Error('Unsupported foreign security lifecycle '+event.type);
  const keys=new Set(['id','portfolioId','type','effectiveDate','recordedAt','supersedes','fxRate',...allowed]);
  for(const [key,value] of Object.entries(event))if(value!==undefined&&!keys.has(key))throw new Error('Unsupported '+key+' for foreign '+event.type);
}
export function planForeignSettlement(state:PortfolioState,e:AccountingEvent,instruments:Map<string,Instrument>,post:Post,audit=false) {
  validateFields(e);
  const pending=state.pendingTrades.get(e.tradeId!)!;
  if(e.effectiveDate<pending.settlementDate)throw new Error('Settlement precedes contractual settlement date');
  const rate=pending.currency?positive(e.fxRate,'settlement FX rate'):securityEventRate('USD',e), units=new D(pending.localAmount!), buy=pending.side==='BUY';
  const spot=converted(units,rate), historic=new D(pending.amount);
  const gain=buy?historic.sub(spot):spot.sub(historic);
  const cash=currencyBook(state,instruments,post,audit);
  cash.move(pending.currency??'USD',units,spot,!buy);
  post(buy?'trade_payable':'trade_receivable',buy?historic:historic.neg(),undefined,audit?(buy?units:units.neg()):undefined,audit?(pending.currency??'USD'):undefined);
  post('realized_settlement_fx',gain.neg(),undefined,audit?zero():undefined,audit?(pending.currency??'USD'):undefined);
  const field=buy?'payable':'receivable', next=checked(new D(state[field]).sub(historic),field);
  const settleCash=cash.commitPlan(gain);
  return ()=>{settleCash();state[field]=next;state.pendingTrades.delete(e.tradeId!);};
}

/** Events stage changes to detached lots and a currency cash plan before posting.
 * Local invoices are payable in currency minor units; allocation between lots
 * uses 18 places and assigns the remaining fraction on final disposal. */
export function planForeignSecurity(state:PortfolioState,e:AccountingEvent,i:Instrument,module:InstrumentModule,
  instruments:Map<string,Instrument>,pooled:boolean,defaultMethod:DisposalMethod,post:Post,retain:boolean,states:Map<string,PortfolioState>,audit=false) {
  validateFields(e);
  const nominal=i.nominalDebtTerms;
  if(nominal){
    guardBondOptionTrading(i,state.positions.get(i.id),e);
    if(!['BUY','SELL','COUPON'].includes(e.type)||e.fxRate!==undefined||e.type!=='COUPON'&&e.settlementDate!==e.effectiveDate)
      throw new Error('Scheduled-principal bonds require immediate USD trades or coupon payments');
    if(e.type==='BUY'||e.type==='SELL')requireNominalTradeSize(i,e,state.positions.get(i.id)?.quantity??'0');
    i=nominalBondAt(i,state.positions.get(i.id),e.effectiveDate,e.type!=='COUPON');
  }else if((e.type==='BUY'||e.type==='SELL')&&e.confirmedCleanAmount!==undefined)throw new Error('Confirmed clean amount requires a nominal principal schedule');
  const linkedProfile=i.couponEntitlement?.profile==='SETTLED_REGISTER_GROSS_PASS_THROUGH_V1';
  const linked=state.positions.get(i.id)?.bondTransfer;
  if(linkedProfile&&(e.type==='BUY'||e.type==='SELL')&&e.transferId!==undefined)validDate(e.settlementDate??'');
  if(!linkedProfile&&(e.transferId!==undefined||e.registeredAccountId!==undefined||e.counterpartyAccountId!==undefined))
    throw new Error('Transfer evidence requires linked settlement profile');
  if(['BOND_DELIVERY','BOND_DUE_BILL_FIX','BOND_DUE_BILL_PAYMENT'].includes(e.type)||linked&&['BOND_REGISTER','BOND_ISSUER_PAYMENT'].includes(e.type))
    return planBondTransferEvent(state,e,i,instruments,post,retain,states);
  if(e.type==='BOND_REGISTER'&&e.registeredAccountId!==undefined&&!linked)throw new Error('Register account requires a linked trade');
  if(linked&&e.type==='BOND_DETACH')throw new Error('Linked trade detaches at due-bill fixing');
  if(['BOND_REGISTER','BOND_DETACH','BOND_COUPON_ROLL','BOND_ISSUER_PAYMENT'].includes(e.type))return planCouponEvent(state,e,i,instruments,post,retain,audit);
  const terms=i.couponEntitlement,eir=i.effectiveInterest,frn=i.treasuryFrn;
  if(frn&&!['BUY','SELL','COUPON','BOND_REDEEM'].includes(e.type))throw new Error('Unsupported Treasury FRN lifecycle event');
  const assigned=assignedProfile(i);
  if(['BOND_EIR_DETACH','BOND_EIR_ROLL','BOND_EIR_CLAIM_PAYMENT'].includes(e.type)||assigned&&e.type==='BOND_AMORTIZE')
    return planAssignedCoupon(state,e,i,module,instruments,post,retain,pooled);
  const annotated=!!(terms&&e.settlementDate&&inCouponPeriod(terms,e.settlementDate));
  if(!annotated&&!eir&&!frn&&!nominal&&(e.confirmedInvoiceAmount!==undefined||e.confirmedAccruedAmount!==undefined))throw new Error('Invoice confirmations require an annotated coupon period');
  const rate=securityEventRate(i.currency,e), date=e.effectiveDate, currency=i.currency;
  const base=(value:Money)=>converted(value,rate);
  const entry=(name:string,usd:Money,lot:string|undefined,local:Money,negateLocal=false)=>
    post(name,usd,lot,audit?(negateLocal?local.neg():local):undefined,audit?currency:undefined);
  const localInvoice=(value:Money)=>invoice(value,currency,eir?.cashPolicy??(i.securityCashPolicy?'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1':terms?.cashPolicy??frn?.cashPolicy??nominal?.cashPolicy));
  function confirmed(input:string|undefined,label:string,allowZero=true) {
    const value=positive(input,label,allowZero);
    if(!value.eq(localInvoice(value)))throw new Error(label+' exceeds currency minor units');
    return value;
  }
  const existing=state.positions.get(i.id);
  const p:Position=existing?{...existing,lots:existing.lots.map(l=>({...l})),paidCouponDates:existing.paidCouponDates?.slice()}:
    {instrumentId:i.id,quantity:'0',lots:[],income:'0',realizedPnl:'0'};
  if(nominal)p.nominalDebt={currentFace:i.faceValue!,movements:existing?.nominalDebt?.movements??[]};
  if(terms){
    checkCouponPhase(i,p,date,false);
    if(e.type==='COUPON'&&date===terms.paymentDate)throw new Error('Use the declared coupon entitlement lifecycle');
    if((e.type==='BUY'||e.type==='SELL')&&((date===terms.exDate&&p.couponState?.registerEventId)||
      (date<=terms.exDate&&e.settlementDate!>terms.exDate)||(date<terms.periodEnd&&e.settlementDate!>=terms.periodEnd)))
      throw new Error('Trade crosses a coupon capture or roll boundary');
    if(date===terms.detachDate||date===terms.periodEnd)checkCouponPhase(i,p,date,true);
  }
  let signedAdjustment=new D(state.signedAccrualAdjustment??0);
  const cash=currencyBook(state,instruments,post,audit);
  const book={receivable:state.receivable,payable:state.payable,fees:state.fees,income:state.income,purchasedAccrued:state.purchasedAccrued??'0'};
  const add=(field:keyof typeof book,amount:Money)=>{book[field]=checked(new D(book[field]).add(amount),field);};
  let gain=zero(),pending:PortfolioState['pendingTrades'] extends Map<string,infer V>?V:never;
  let declarations:PortfolioState['distributions'];
  const disposals:LotDisposal[]=[], incomes:LotIncome[]=[], adjustments:BasisAdjustment[]=[];
  const tags={currency,baseCurrency:'USD' as const,fxRate:rate.toFixed()};
  function open() {if(!p.lots.length)throw new Error('Foreign lifecycle requires an open position');}
  function realize(amount:Money,local:Money,fx:Money) {
    gain=gain.add(amount);
    p.realizedPnl=checked(new D(p.realizedPnl).add(amount),'position realized gain');
    p.localRealizedPnl=checked(new D(p.localRealizedPnl??0).add(local),'local realized gain');
    p.securityFxRealized=checked(new D(p.securityFxRealized??0).add(fx),'security FX realized');
  }
  function recognize(lot:Lot,amount:Money,local:Money) {
    add('income',amount);
    p.income=checked(new D(p.income).add(amount),'position income');
    p.localIncome=checked(new D(p.localIncome??0).add(local),'local position income');
    lot.income=checked(new D(lot.income??0).add(amount),'lot income');
    lot.localIncome=checked(new D(lot.localIncome??0).add(local),'local lot income');
  }
  function addLot(q:Money,localCost:Money,localAccrued:Money,localFees:Money) {
    const cost=base(localCost), accrued=base(localAccrued), fees=base(localFees);
    if(i.securityCashPolicy){
      if(p.corporateLotIds?.has(e.id))throw Error('Security acquisition ID collision');
      p.corporateLotIds=new Set(p.corporateLotIds).add(e.id);
    }
    p.quantity=quantityAfter(new D(p.quantity),q).toFixed();
    p.lots.push({id:e.id,acquiredDate:date,quantity:q.toFixed(),originalQuantity:q.toFixed(),...(nominal?{adjustedBasis:true,purchasePrincipalPerUnit:i.faceValue!}:{}),
      cost:cost.toFixed(),originalCost:cost.toFixed(),accruedCost:accrued.toFixed(),originalAccruedCost:accrued.toFixed(),
      acquisitionFees:fees.toFixed(),remainingAcquisitionFees:fees.toFixed(),income:'0',
      currency,acquisitionFxRate:rate.toFixed(),localCost:localCost.toFixed(),localOriginalCost:localCost.toFixed(),
      localAccruedCost:localAccrued.toFixed(),localOriginalAccruedCost:localAccrued.toFixed(),localAcquisitionFees:localFees.toFixed(),
      localRemainingAcquisitionFees:localFees.toFixed(),localIncome:'0',...(terms||eir?{signedAccrualCarry:accrued.toFixed(),localSignedAccrualCarry:localAccrued.toFixed()}:{})});
    entry('investments',cost,e.id,localCost);entry(terms||assigned?'signed_accrual_carrying':'purchased_accrued_interest',accrued,e.id,localAccrued);
    add('purchasedAccrued',accrued);
  }
  function changeBasis(lot:Lot,newCost:string,localNewCost:string,reason:BasisAdjustment['reason']) {
    const oldCost=lot.cost,localOldCost=lot.localCost!;
    const delta=new D(newCost).sub(oldCost), localDelta=new D(localNewCost).sub(localOldCost);
    if(delta.isZero()&&localDelta.isZero())return;
    if(new D(newCost).lt(0)||new D(localNewCost).lt(0))throw new Error('Negative lot basis');
    lot.cost=checked(new D(newCost),'lot basis');lot.localCost=checked(new D(localNewCost),'local lot basis');
    if(reason!=='POOLED_AVERAGE_PURCHASE'&&reason!=='POOLED_AVERAGE_DISPOSAL')lot.adjustedBasis=true;
    entry('investments',delta,lot.id,localDelta);
    if(retain)adjustments.push({id:JSON.stringify([e.id,lot.id,reason,adjustments.length]),eventId:e.id,portfolioId:e.portfolioId,
      instrumentId:i.id,lotId:lot.id,effectiveDate:date,quantity:lot.quantity,reason,oldCost,newCost,adjustment:delta.toFixed(),
      currency,localOldCost,localNewCost,localAdjustment:localDelta.toFixed()});
  }
  const carryRecords:CouponCarryRecord[]=[];
  function rebaseCouponAccrual(reason:'POOLED_AVERAGE_PURCHASE'|'POOLED_AVERAGE_DISPOSAL',sales?:LotAllocation[]){
    const plan=planAssignedCouponPool(p.lots,sales);
    for(const [index,l] of p.lots.entries()){
      const n=plan.next[index],c=n.signedAccrualCarry.toFixed(),lc=n.localSignedAccrualCarry.toFixed();
      if(l.signedAccrualCarry===c&&l.localSignedAccrualCarry===lc)continue;
      if(retain)carryRecords.push({id:JSON.stringify([e.id,l.id,reason]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,date,reason,quantity:l.quantity,currency,
        previousPurchasedAccrued:l.accruedCost,nextPurchasedAccrued:l.accruedCost,localPreviousPurchasedAccrued:l.localAccruedCost,localNextPurchasedAccrued:l.localAccruedCost,
        previousSignedAccrualCarry:l.signedAccrualCarry!,nextSignedAccrualCarry:c,localPreviousSignedAccrualCarry:l.localSignedAccrualCarry!,localNextSignedAccrualCarry:lc});
      post('signed_accrual_carrying',n.signedAccrualCarry.sub(l.signedAccrualCarry!),l.id,audit?n.localSignedAccrualCarry.sub(l.localSignedAccrualCarry!):undefined,audit?currency:undefined);
      Object.assign(l,{signedAccrualCarry:c,localSignedAccrualCarry:lc});
    }
    return plan.removed;
  }
  function rebase(reason:BasisAdjustment['reason']) {
    if(!pooled||!p.lots.length)return;
    if(assigned&&reason==='POOLED_AVERAGE_PURCHASE')rebaseCouponAccrual(reason);
    const local=rebasePool(p.lots.map(l=>({...l,cost:l.localCost!})));
    for(const [idx,row] of rebasePool(p.lots).entries())changeBasis(row.lot,row.newCost,local[idx].newCost,reason);
  }
  function obligation(side:'BUY'|'SELL',localAmount:Money,amount:Money) {
    if(localAmount.lt(0)||amount.lt(0))throw new Error('Sale fees exceed proceeds');
    if(nominal){cash.move(currency,localAmount,amount,side==='SELL');return;}
    pending={side,amount:checked(amount,'trade obligation'),...(currency==='USD'?{}:{currency}),...(terms||eir||frn||i.securityCashPolicy?{instrumentId:i.id}:{}),localAmount:checked(localAmount,'local obligation'),settlementDate:e.settlementDate!};
    add(side==='BUY'?'payable':'receivable',amount);
    entry(side==='BUY'?'trade_payable':'trade_receivable',side==='BUY'?amount.neg():amount,undefined,localAmount,side==='BUY');
  }
  function dispose(q:Money,localPrincipal:Money,localAccrued:Money,localFee:Money,whole?:'MATURITY'|'CASH_TENDER') {
    const method=whole||pooled?'FIFO':e.disposalMethod??defaultMethod;
    const allocations=planDisposal(p,q,method,e.lotSelections,0,p.bondOptions?reservedQuantities(p.bondOptions):undefined);
    checkOwnedDisposal(state,i.id,allocations);
    if(datedEir(i))for(const allocation of allocations)datedFlows(i,allocation.quantity.toFixed(),date);
    const quantities=allocations.map(a=>a.quantity);
    const localProceeds=allocateMoney(localPrincipal,quantities), proceeds=allocateMoney(base(localPrincipal),quantities);
    const localAccrueds=allocateMoney(localAccrued,quantities), accrueds=allocateMoney(base(localAccrued),quantities);
    const localFees=allocateMoney(localFee,quantities),fees=allocateMoney(base(localFee),quantities);
    const localCosts=allocations.map(a=>fraction(a.lot.localCost!,a.quantity,a.lot.quantity));
    if(pooled&&!whole){
      const planPool=(local:boolean)=>{
        const lots=p.lots.map(l=>({...l,cost:local?l.localCost!:l.cost}));
        const pool=lots.reduce((n,l)=>n.add(l.cost),zero()), sold=new D(pooledSaleCost(lots,q.toFixed()));
        const allocated=allocateMoney(sold,quantities), index=new Map(allocations.map((a,k)=>[a.lot.id,k]));
        for(const l of lots){const k=index.get(l.id);if(k!==undefined)l.quantity=new D(l.quantity).sub(quantities[k]).toFixed();l.cost='0';}
        const remaining=new Map(rebasePool(lots,pool.sub(sold)).map(r=>[r.lot.id,r.newCost]));
        return {allocated,costs:p.lots.map(l=>new D(remaining.get(l.id)??0).add(allocated[index.get(l.id)!]??0).toFixed())};
      };
      const usd=planPool(false),local=planPool(true);
      p.lots.forEach((l,k)=>changeBasis(l,usd.costs[k],local.costs[k],'POOLED_AVERAGE_DISPOSAL'));
      allocations.forEach((a,k)=>{a.cost=usd.allocated[k];localCosts[k]=local.allocated[k];});
    }
    if(eir){
      const prior=p.eirCohorts!;
      releaseEir(p,e,assigned&&currency!=='USD'?allocations.map((a,k)=>({...a,cost:localCosts[k]})):allocations,pooled);
      if(assigned)releaseAssignedBase(prior,p.eirCohorts!,allocations,pooled);
    }
    const pooledAccrual=assigned&&pooled&&!whole?rebaseCouponAccrual('POOLED_AVERAGE_DISPOSAL',allocations):undefined;
    for(const [k,a] of allocations.entries()) {
      const l=a.lot,localRecovered=fraction(l.localAccruedCost!,a.quantity,l.quantity),localAcqFee=fraction(l.localRemainingAcquisitionFees!,a.quantity,l.quantity);
      const localCleanGain=localProceeds[k].sub(localCosts[k]), cleanGain=proceeds[k].sub(a.cost);
      const localCarry=pooledAccrual?.[k].localSignedAccrualCarry??(terms||assigned?fraction(l.localSignedAccrualCarry!,a.quantity,l.quantity):localRecovered);
      const usdCarry=pooledAccrual?.[k].signedAccrualCarry??(terms||assigned?fraction(l.signedAccrualCarry!,a.quantity,l.quantity):a.accruedCost);
      const localEarned=localAccrueds[k].sub(localCarry), earned=localCarry.isZero()?accrueds[k]:base(localEarned);
      const recoveryFx=accrueds[k].sub(usdCarry).sub(earned),cleanFx=cleanGain.sub(base(localCleanGain));
      realize(cleanGain.add(recoveryFx),localCleanGain,cleanFx.add(recoveryFx));recognize(l,earned,localEarned);
      add('purchasedAccrued',a.accruedCost.neg());
      entry('investments',a.cost.neg(),l.id,localCosts[k],true);entry('realized_pnl',cleanGain.neg(),l.id,localCleanGain,true);
      entry(terms||assigned?'signed_accrual_carrying':'purchased_accrued_interest',usdCarry.neg(),l.id,localCarry,true);entry('income',earned.neg(),l.id,localEarned,true);post('realized_accrual_fx',recoveryFx.neg(),l.id,audit?zero():undefined,audit?currency:undefined);
      const inherited=l.remainingInheritedBasisFx===undefined?undefined:fraction(l.remainingInheritedBasisFx,a.quantity,l.quantity);
      if(inherited)l.remainingInheritedBasisFx=checked(new D(l.remainingInheritedBasisFx!).sub(inherited),'remaining inherited FX');
      if(retain)disposals.push({...(inherited?{inheritedBasisFxRealized:inherited.toFixed(),basisSourceCurrency:l.basisSourceCurrency,
        predecessorLocalBasis:l.predecessorLocalBasis,predecessorSpotRate:l.predecessorSpotRate,predecessorBasisAtSpot:l.predecessorBasisAtSpot}:{}),id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,buyEventId:l.id,
        saleEventId:e.id,acquiredDate:l.acquiredDate,disposedDate:date,method:whole??(pooled?'POOLED_AVERAGE':method),
        quantity:a.quantity.toFixed(),originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:l.originalAccruedCost!,
        originalAcquisitionFees:l.acquisitionFees!,cost:a.cost.toFixed(),proceeds:proceeds[k].toFixed(),accruedCost:a.accruedCost.toFixed(),
        accruedProceeds:accrueds[k].toFixed(),realizedPnl:cleanGain.toFixed(),fees:fees[k].toFixed(),earnedInterest:earned.toFixed(),acquisitionFees:a.acquisitionFees.toFixed(),
        ...(l.exchangeLineage?{exchangeLineage:{...l.exchangeLineage}}:{}),...(l.actionId?{actionId:l.actionId,sourceLotId:l.sourceLotId,acquisitionId:l.acquisitionId,sourceAcquiredDate:l.sourceAcquiredDate,sourceCurrency:l.sourceCurrency,sourceAcquisitionFxRate:l.sourceAcquisitionFxRate,basisConversionFxRate:l.basisConversionFxRate}:{}),
        ...tags,acquisitionFxRate:l.acquisitionFxRate!,localOriginalCost:l.localOriginalCost!,localOriginalAccruedCost:l.localOriginalAccruedCost!,
        localOriginalAcquisitionFees:l.localAcquisitionFees!,localCost:localCosts[k].toFixed(),localProceeds:localProceeds[k].toFixed(),
        localAccruedCost:localRecovered.toFixed(),localAccruedProceeds:localAccrueds[k].toFixed(),localRealizedPnl:localCleanGain.toFixed(),
        localFees:localFees[k].toFixed(),localEarnedInterest:localEarned.toFixed(),localAcquisitionFees:localAcqFee.toFixed(),
        securityFxRealized:cleanFx.toFixed(),accruedFxRealized:recoveryFx.toFixed(),
        ...(terms||assigned?{removedSignedAccrualCarry:usdCarry.toFixed(),localRemovedSignedAccrualCarry:localCarry.toFixed()}:{})});
      if(terms||assigned){
        l.signedAccrualCarry=new D(l.signedAccrualCarry!).sub(usdCarry).toFixed();l.localSignedAccrualCarry=new D(l.localSignedAccrualCarry!).sub(localCarry).toFixed();
        signedAdjustment=signedAdjustment.add(a.accruedCost).sub(usdCarry);
      }
      l.quantity=new D(l.quantity).sub(a.quantity).toFixed();l.cost=new D(l.cost).sub(a.cost).toFixed();
      l.localCost=new D(l.localCost!).sub(localCosts[k]).toFixed();
      l.accruedCost=new D(l.accruedCost!).sub(a.accruedCost).toFixed();l.localAccruedCost=new D(l.localAccruedCost!).sub(localRecovered).toFixed();
      if(eir&&!assigned){l.signedAccrualCarry=l.accruedCost;l.localSignedAccrualCarry=l.localAccruedCost;}
      l.remainingAcquisitionFees=new D(l.remainingAcquisitionFees!).sub(a.acquisitionFees).toFixed();l.localRemainingAcquisitionFees=new D(l.localRemainingAcquisitionFees!).sub(localAcqFee).toFixed();
    }
    p.lots=p.lots.filter(l=>!new D(l.quantity).isZero());p.quantity=quantityAfter(new D(p.quantity),q,true).toFixed();
  }
  if(eir){
    if([...state.pendingTrades.values()].some(t=>t.instrumentId===i.id&&t.settlementDate<date))throw new Error('Effective-interest book has an unconfirmed due settlement');
    if(e.type==='SELL'&&!eir.recognitionDates.includes(date))throw new Error('Sale outside effective-interest recognition calendar');
    if(assigned){
      if(e.type==='BUY'&&(date!==eir.assignmentDate||p.eirAssignment)||e.type==='SELL'&&!p.eirAssignment||e.type==='COUPON')throw new Error('Trade or payment outside assigned coupon lifecycle');
      if(e.type!=='BUY')checkAssignment(i,p,date,true);
    }else requireEirRecognition(i,p,date,e.type!=='BOND_AMORTIZE');
  }
  if(i.assetClass==='bond'||frn)assertBondCouponHistory(i,p,date,false);
  if(e.type==='BUY'||e.type==='SELL') {
    if((e.transferId!==undefined||e.counterpartyAccountId!==undefined||e.registeredAccountId!==undefined)&&!linkedProfile)throw new Error('Unexpected transfer fields');
    if(linked&&!linked.fixEventId)throw new Error('Complete linked register and fixing before another trade');
    if(pooled&&(e.disposalMethod!==undefined||e.lotSelections!==undefined))throw new Error('Pooled-average is a book policy');
    validDate(e.settlementDate??''); if(e.settlementDate!<date)throw new Error('Settlement date before trade date');
    const q=positive(e.quantity,'quantity'),price=positive(e.price,'price',true),fee=confirmed(e.fee??'0','fee');
    if(frn){requireFrnBusinessDate(i,date);requireFrnBusinessDate(i,e.settlementDate!)}
    if(i.assetClass==='bond'||frn)assertBondTradeEntitlement(i,p,date,e.settlementDate!);
    if(i.assetClass==='discount-debt') {
      if(date<i.issueDate!||date>=i.maturityDate!||e.settlementDate!>=i.maturityDate!)throw new Error('Discount trade outside lifecycle');
      if(e.type==='BUY'&&(price.isZero()||price.gt(100)))throw new Error('Discount purchase requires price in (0,100]');
      if((pooled||e.type==='SELL')&&p.lots.some(l=>(l.lastAccretionDate??l.acquiredDate)!==date))throw new Error('Accrete discount debt to trade date');
    }
    const principal=localInvoice(positiveModuleValue(module.tradePrincipal(i,q.toFixed(),price.toFixed())));
    const accrued=frn?localInvoice(new D(treasuryAccrued(i,q.toFixed(),e.settlementDate!,'invoice'))):assigned?localInvoice(assignmentAccrued(i,p,q.toFixed(),e.settlementDate!,module)):annotated?localInvoice(signedCoupon(terms!,q.toFixed(),e.settlementDate!)):
      localInvoice(positiveModuleValue(module.accruedInterest(i,q.toFixed(),e.settlementDate!)));
    if(eir&&e.settlementDate!==date)throw new Error('Effective-interest acquisition and settlement require the same date');
    if(eir&&!datedEir(i))checkEirCashflows(i,q);
    if(nominal&&!confirmed(e.confirmedCleanAmount,'confirmed clean cash').eq(principal))throw new Error('Principal differs from confirmed clean cash');
    if(annotated||eir||frn||nominal){
      const cashDue=principal.add(accrued).add(e.type==='BUY'?fee:fee.neg());
      if(!decimal(e.confirmedAccruedAmount??'','confirmed signed accrued').eq(accrued)||
          !confirmed(e.confirmedInvoiceAmount,'confirmed invoice').eq(cashDue))throw new Error('Trade invoice does not match dated signed accrued and principal');
    }
    if(i.assetClass==='discount-debt'&&e.type==='BUY'&&(principal.isZero()||principal.gt(q.mul(i.faceValue!))))throw new Error('Discount purchase must round to positive principal at or below face');
    if(e.transferId!==undefined||e.registeredAccountId!==undefined||e.counterpartyAccountId!==undefined)
      {
        p.bondTransfer=openBondTransfer(state,p,e,i,principal,accrued,fee,rate);
        verifyTransferBooks(states,state.portfolioId,i.id,terms!.exDate,p.bondTransfer);
      }
    add('fees',base(fee));entry('fees',base(fee),undefined,fee);
    if(e.type==='BUY') {
      if(eir){
        const c=createEirCohort(i,e,q,principal,accrued,module,instruments);
        if(assigned&&currency!=='USD'){c.acquisitionFx=rate.toFixed();c.baseCleanCarrying=base(principal).toFixed()}
        p.eirCohorts=[...(p.eirCohorts??[]),c];
      }
      addLot(q,principal,accrued,fee);rebase('POOLED_AVERAGE_PURCHASE');
      obligation('BUY',principal.add(accrued).add(fee),base(principal).add(base(accrued)).add(base(fee)));
    } else {
      if(q.gt(p.quantity))throw new Error('Insufficient holdings');
      dispose(q,principal,accrued,fee);
      obligation('SELL',principal.add(accrued).sub(fee),base(principal).add(base(accrued)).sub(base(fee)));
    }
  } else if(e.type==='BOND_AMORTIZE'){
    if(!eir)throw new Error('Amortization requires an effective-interest election');
    const targets=recognizeEir(i,p,e,module,pooled);
    for(const [k,l] of p.lots.entries()){
      const delta=targets[k].sub(l.cost);changeBasis(l,targets[k].toFixed(),targets[k].toFixed(),'BOND_AMORTIZATION');
      recognize(l,delta,delta);post('amortization_income',delta.neg(),l.id);
      if(retain)incomes.push({id:JSON.stringify([e.id,l.id]),eventId:e.id,portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,effectiveDate:date,type:'BOND_AMORTIZATION',
        quantity:l.quantity,grossAmount:'0',localGrossAmount:'0',recoveredAccrued:'0',localRecoveredAccrued:'0',earnedIncome:delta.toFixed(),localEarnedIncome:delta.toFixed(),...tags});
    }
  } else if(e.type==='DIVIDEND'||e.type==='COUPON') {
    open();
    if(!(frn&&e.type==='COUPON')&&i.assetClass!==(e.type==='DIVIDEND'?'equity':'bond'))throw new Error('Income incompatible with instrument');
    const coupon=e.type==='COUPON', gross=confirmed(e.amount,'gross income',coupon);
    if(coupon){
      if(!frn&&new D(i.couponRate!).isZero()||!bondPaymentDates(i).includes(date)||p.paidCouponDates?.includes(date)||!p.lots.some(l=>l.acquiredDate<date))throw new Error('Coupon requires a scheduled prior-close entitlement');
      if(!gross.eq(localInvoice(new D(bondCouponAmount(i,p.quantity,date)))))throw new Error('Coupon amount must match scheduled cash payment');
      (p.paidCouponDates??=[]).push(date);
    }
    const weights=p.lots.map(l=>new D(l.quantity)), localGross=allocateMoney(gross,weights),usdGross=allocateMoney(base(gross),weights);
    for(const [k,l] of p.lots.entries()) {
      const recovered=new D(coupon?l.accruedCost!:0),localRecovered=new D(coupon?l.localAccruedCost!:0);
      const localEarned=localGross[k].sub(localRecovered),earned=localRecovered.isZero()?usdGross[k]:base(localEarned),fx=usdGross[k].sub(earned).sub(recovered);
      recognize(l,earned,localEarned);realize(fx,zero(),fx);add('purchasedAccrued',recovered.neg());
      entry(terms||assigned?'signed_accrual_carrying':'purchased_accrued_interest',recovered.neg(),l.id,localRecovered,true);entry('income',earned.neg(),l.id,localEarned,true);post('realized_accrual_fx',fx.neg(),l.id,audit?zero():undefined,audit?currency:undefined);
      if(retain)incomes.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:date,type:e.type,
        quantity:l.quantity,grossAmount:usdGross[k].toFixed(),earnedIncome:earned.toFixed(),recoveredAccrued:recovered.toFixed(),...tags,
        localGrossAmount:localGross[k].toFixed(),localRecoveredAccrued:localRecovered.toFixed(),localEarnedIncome:localEarned.toFixed(),accruedFxRealized:fx.toFixed()});
      if(coupon){l.accruedCost='0';l.localAccruedCost='0';if(terms||eir){l.signedAccrualCarry='0';l.localSignedAccrualCarry='0';}}
    }
    cash.move(currency,gross,base(gross),true);
  } else if(e.type==='BOND_REDEEM'||e.type==='EQUITY_CASH_TENDER') {
    open();const bond=e.type==='BOND_REDEEM';
    if(!(frn&&bond)&&i.assetClass!==(bond?'bond':'equity'))throw new Error('Invalid cash disposal instrument');
    if(bond&&(date!==bondRedemptionDate(i)||((frn||!new D(i.couponRate!).isZero())&&!p.paidCouponDates?.includes(date)&&!(terms?.paymentDate===date&&p.couponState?.rollEventId)&&!p.eirAssignment?.rollEventId)))throw new Error('Redemption requires final coupon and maturity');
    if(p.lots.some(l=>!new D(l.localAccruedCost!).isZero()))throw new Error('Cash disposal requires accrued interest recovery');
    const q=new D(p.quantity), proceeds=localInvoice(q.mul(positive(bond?i.faceValue??'100':e.cashPerShare,'disposal rate')));
    dispose(q,proceeds,zero(),zero(),bond?'MATURITY':'CASH_TENDER');cash.move(currency,proceeds,base(proceeds),true);
  } else if(e.type==='DISCOUNT_ACCRETION'||e.type==='DISCOUNT_MATURITY') {
    open();
    const maturity=e.type==='DISCOUNT_MATURITY';
    if(i.assetClass!=='discount-debt'||date>i.maturityDate!||(maturity&&date!==i.maturityDate))throw new Error('Invalid discount lifecycle date');
    for(const lot of p.lots) {
      const carrying=discountCarrying({...lot,cost:lot.localCost!,originalCost:lot.localOriginalCost},i,date,pooled);
      const localEarned=carrying.sub(lot.localCost!),earned=base(localEarned);
      if(localEarned.lt(0))throw new Error('Discount debt cannot accrete a premium');
      changeBasis(lot,new D(lot.cost).add(earned).toFixed(),carrying.toFixed(),'DISCOUNT_ACCRETION');
      recognize(lot,earned,localEarned);entry('discount_income',earned.neg(),lot.id,localEarned,true);
      lot.lastAccretionDate=date;
      if(retain)incomes.push({id:JSON.stringify([e.id,lot.id,'DISCOUNT_ACCRETION']),portfolioId:e.portfolioId,instrumentId:i.id,lotId:lot.id,eventId:e.id,
        effectiveDate:date,type:'DISCOUNT_ACCRETION',quantity:lot.quantity,grossAmount:earned.toFixed(),recoveredAccrued:'0',earnedIncome:earned.toFixed(),...tags,
        localGrossAmount:localEarned.toFixed(),localRecoveredAccrued:'0',localEarnedIncome:localEarned.toFixed(),accruedFxRealized:'0'});
    }
    if(maturity){
      const q=new D(p.quantity),face=localInvoice(q.mul(i.faceValue!));
      dispose(q,face,zero(),zero(),'MATURITY');cash.move(currency,face,base(face),true);
    }else rebase('DISCOUNT_ACCRETION');
  } else if(e.type==='FUND_DISTRIBUTION'||e.type==='FUND_DISTRIBUTION_PAYMENT') {
    if(i.assetClass!=='fund')throw new Error('Distribution requires a fund');
    declarations=new Map(state.distributions);
    if(e.type==='FUND_DISTRIBUTION'){
      open();validDate(e.payDate??'');if(e.payDate!<date)throw new Error('Payment precedes declaration');
      const rates=[positive(e.ordinaryPerShare,'ordinary rate',true),positive(e.capitalGainPerShare,'capital gain rate',true),positive(e.returnOfCapitalPerShare,'return of capital rate',true)];
      if(rates.every(r=>r.isZero()))throw new Error('Distribution requires a positive rate');
      const kinds=['FUND_ORDINARY','FUND_CAPITAL_GAIN','FUND_RETURN_OF_CAPITAL'] as const;
      const weights=p.lots.map(l=>new D(l.quantity));
      let localGross=zero(),usdGross=zero();
      for(const [k,r] of rates.entries()){
        const total=localInvoice(r.mul(p.quantity));
        if(total.isZero())continue;
        const localPortions=allocateMoney(total,weights),portions=allocateMoney(base(total),weights);
        localGross=localGross.add(total);usdGross=usdGross.add(base(total));
        // A pooled book recovers the same proportion of its entire historic
        // USD basis even if local and USD rounded residuals lie on different lots.
        const pooledLocal=p.lots.reduce((sum,l)=>sum.add(l.localCost!),zero());
        const poolRoc=pooled&&k===2;
        const targetLocal=poolRoc?D.max(0,pooledLocal.sub(total)):zero();
        const targetUsd=poolRoc&&pooledLocal.gt(0)?p.lots.reduce((sum,l)=>sum.add(l.cost),zero()).mul(targetLocal).div(pooledLocal).toDecimalPlaces(18):zero();
        const localTargets=poolRoc?rebasePool(p.lots.map(l=>({...l,cost:l.localCost!})),targetLocal):undefined;
        const usdTargets=poolRoc?rebasePool(p.lots,targetUsd):undefined;
        const localExcess=poolRoc?allocateMoney(D.max(0,total.sub(pooledLocal)),weights):undefined;
        for(const [index,l] of p.lots.entries()){
          const loc=localPortions[index],usd=portions[index];
          let earned=usd,localEarned=loc,realizedFx=zero(),localGain:Money|undefined,usdGain:Money|undefined;
          if(k===2){
            const localCost=new D(l.localCost!),usdCost=new D(l.cost);
            const remaining=localTargets?new D(localTargets[index].newCost):D.max(0,localCost.sub(loc));
            const remainingUsd=usdTargets?new D(usdTargets[index].newCost):localCost.isZero()?zero():usdCost.mul(remaining).div(localCost).toDecimalPlaces(18);
            localGain=localExcess?.[index]??loc.sub(localCost.sub(remaining));usdGain=usd.sub(usdCost.sub(remainingUsd));
            realizedFx=usdGain.sub(base(localGain));
            changeBasis(l,remainingUsd.toFixed(),remaining.toFixed(),'FUND_RETURN_OF_CAPITAL');
            realize(usdGain,localGain,realizedFx);entry('realized_pnl',usdGain.neg(),l.id,localGain,true);earned=zero();localEarned=zero();
          }else{recognize(l,earned,localEarned);entry(k===0?'ordinary_distribution_income':'capital_gain_distribution_income',earned.neg(),l.id,localEarned,true);}
          if(retain)incomes.push({id:JSON.stringify([e.id,l.id,kinds[k]]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:date,type:kinds[k],
            quantity:l.quantity,grossAmount:usd.toFixed(),recoveredAccrued:'0',earnedIncome:earned.toFixed(),...tags,
            localGrossAmount:loc.toFixed(),localRecoveredAccrued:'0',localEarnedIncome:localEarned.toFixed(),accruedFxRealized:'0',
            ...(usdGain?{excessGain:usdGain.sub(realizedFx).toFixed(),localExcessGain:localGain!.toFixed(),securityFxRealized:realizedFx.toFixed()}:{})});
        }
      }
      declarations.set(e.id,{instrumentId:i.id,payDate:e.payDate!,amount:checked(usdGross,'distribution'),currency,localAmount:checked(localGross,'local distribution')});
      add('receivable',usdGross);entry('distribution_receivable',usdGross,undefined,localGross);
    }else{
      const declaration=declarations.get(e.declarationId??''), paid=confirmed(e.confirmedGrossAmount,'confirmed gross');
      if(!declaration||declaration.instrumentId!==i.id||declaration.currency!==currency||declaration.payDate!==date||!paid.eq(declaration.localAmount!))throw new Error('Payment does not match outstanding declaration');
      const election=e.election;
      if(!election||Object.keys(election).some(key=>!(election.kind==='CASH'?['kind']:['kind','price','sharesIssued']).includes(key)))throw new Error('Invalid payment election');
      let reinvest=zero();
      if(election.kind==='REINVEST'){
        const q=positive(election.sharesIssued,'shares issued');
        reinvest=localInvoice(q.mul(positive(election.price,'reinvestment price')));
        if(reinvest.gt(paid)||reinvest.isZero())throw new Error('Invalid distribution reinvestment');
        addLot(q,reinvest,zero(),zero());rebase('POOLED_AVERAGE_PURCHASE');
      }else if(election.kind!=='CASH')throw new Error('Unknown payment election');
      const residual=paid.sub(reinvest),settled=base(residual).add(base(reinvest)),historic=new D(declaration.amount);
      cash.move(currency,residual,base(residual),true);add('receivable',historic.neg());entry('distribution_receivable',historic.neg(),undefined,paid,true);
      const fx=settled.sub(historic);gain=gain.add(fx);post('realized_settlement_fx',fx.neg(),undefined,audit?zero():undefined,audit?currency:undefined);declarations.delete(e.declarationId!);
    }
  } else {
    throw new Error('Unsupported foreign security lifecycle '+e.type);
  }
  if(terms||assigned)assertLedgerAmount(signedAdjustment,'signed accrual adjustment');
  const commitCash=cash.commitPlan(gain);
  return ()=>{
    commitCash();Object.assign(state,book);if(terms||assigned)state.signedAccrualAdjustment=signedAdjustment.toFixed();if(currency!=='USD')state.foreignSecurities=true;state.positions.set(i.id,p);
    if(p.bondTransfer)state.hasBondTransfers=true;
    if(eir)state.hasEirCohorts=true;
    if(pending)state.pendingTrades.set(e.id,pending);
    if(declarations)state.distributions=declarations;
    if(retain){if(carryRecords.length)state.couponCarryRecords=[...(state.couponCarryRecords??[]),...carryRecords];for(const r of disposals)state.disposals!.push(Object.freeze(r));for(const r of incomes)state.lotIncome!.push(Object.freeze(r));
      for(const r of adjustments)state.basisAdjustments!.push(Object.freeze(r));}
  };
}
function positiveModuleValue(value:string) {
  const amount=new D(value);
  if(!amount.isFinite()||amount.lt(0))throw new Error('Invalid security trade calculation');
  return amount;
}
