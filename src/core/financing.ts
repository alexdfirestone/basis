import { isSecurityCollateralEvent,planSecurityCollateral,type SecurityCollateralEvent } from './financing-security-collateral.js';
import { isSecuredRepoEvent,planSecuredRepo,type SecuredRepoEvent } from './financing-repo.js';
import { isLendingEvent,planLending,type LendingEvent } from './financing-custody.js';
import { assertBondTradeDates } from '../instruments/bond.js';
import { checkShortBondReset } from './financing-bond.js';
import { isFinancingCashEvent, planFinancingCash, type FinanceCashEvent } from './financing-cash.js';
import type { Decimal } from 'decimal.js';
import { D, assertLedgerAmount, positive } from './money.js';
import { allocateMoney } from './lots.js';
import { invoice } from './security-currency.js';
import { currencyBook } from './term-contracts.js';
import { shortOpeningCashPolicies,shortSelectors, type BorrowSelection, type CoverRecord, type FinancingEventType, type FinancingState, type ShortLot, type ShortSelector } from './financing-types.js';
import type { AccountingEvent, Instrument, InstrumentModule, PortfolioState } from './types.js';

const envelope = ['type','id','portfolioId','effectiveDate','recordedAt','supersedes','contractId','instrumentId','quantity','settlementDate'];
const trade = ['price','currency','fxRate','fee','confirmedInvoiceAmount','confirmedAccruedAmount'];
const permitted:Record<Exclude<FinancingEventType,FinanceCashEvent|LendingEvent|SecuredRepoEvent|SecurityCollateralEvent>,Set<string>> = {
  BORROW_OPEN:new Set([...envelope,'allocationId','counterpartyId','fundingProfile','entitlementProfile']),
  BORROW_RETURN:new Set([...envelope,'borrowAllocations']),
  SHORT_OPEN:new Set([...envelope,...trade,'openingCashPolicy','borrowAllocations']),
  SHORT_COVER:new Set([...envelope,...trade,'selectorProfile','lotSelections']),
};
export type FinancePost = (account:string,usd:Decimal,lotId?:string,local?:Decimal,currency?:string,obligationId?:string|null)=>void;
const number = (v:string)=>new D(v);
const sum = (a:Decimal[])=>a.reduce((s,v)=>s.add(v),new D(0));
const checked = (v:Decimal)=>{assertLedgerAmount(v);return v.toFixed()};
function identifier(id:unknown,label:string):string {
  if(typeof id!=='string'||!id.length)throw new Error('Missing '+label);
  return id;
}
function checkEvent(event:AccountingEvent,type:Exclude<FinancingEventType,FinanceCashEvent|LendingEvent|SecuredRepoEvent|SecurityCollateralEvent>) {
  for(const key of Object.keys(event))if(!permitted[type].has(key))throw new Error('Unsupported '+key+' for '+type);
  if(event.settlementDate!==event.effectiveDate)throw new Error('Only same-day delivered financing settlement is admitted');
}
function allocationSelections(rows:BorrowSelection[]|undefined,quantity:Decimal) {
  if(!Array.isArray(rows)||!rows.length)throw new Error('Explicit delivered borrow allocations required');
  const seen=new Set<string>();
  const selected=rows.map(row=>{
    if(!row || Object.keys(row).some(key=>key!=='allocationId'&&key!=='quantity'))throw new Error('Invalid borrow allocation');
    const id=identifier(row.allocationId,'allocationId');
    if(seen.has(id))throw new Error('Duplicate borrow allocation');
    seen.add(id);
    return {id,units:positive(row.quantity,'allocated quantity')};
  });
  if(!sum(selected.map(r=>r.units)).eq(quantity))throw new Error('Borrow allocations must match event quantity');
  return selected;
}
function compareKeys(a:string,b:string):number {
  if(a===b)return 0;
  return a<b?-1:1;
}
function selectLots(lots:ShortLot[],quantity:Decimal,method:ShortSelector,selections:AccountingEvent['lotSelections']) {
  if(!shortSelectors.includes(method))throw new Error('Explicit short selector profile required');
  if((method==='SPECIFIC')!==(selections!==undefined))throw new Error('SPECIFIC requires exact short lot selections');
  if(method==='SPECIFIC'){
    if(!Array.isArray(selections)||!selections.length)throw new Error('Missing short lot selections');
    const seen=new Set<string>();
    const picks=selections.map(row=>{
      if(!row||Object.keys(row).some(k=>k!=='lotId'&&k!=='quantity'))throw new Error('Invalid short selection');
      const lot=lots.find(l=>l.lotId===row.lotId);
      if(!lot||seen.has(lot.lotId))throw new Error('Unknown, duplicate or closed short lot');
      seen.add(lot.lotId);
      const units=positive(row.quantity,'selected quantity');
      if(units.gt(lot.remainingQuantity))throw new Error('Overcover of selected short lot');
      return {lot,units};
    });
    if(!sum(picks.map(p=>p.units)).eq(quantity))throw new Error('Short selections must equal cover quantity');
    return picks;
  }
  const available=sum(lots.map(l=>number(l.remainingQuantity)));
  if(quantity.gt(available))throw new Error('Cover exceeds open shorts in this contract');
  const desc=method==='OPENING_PROCEEDS_DESC'||method==='SIGNED_ACCOUNTING_BASIS_ASC';
  const ranked=desc||method==='OPENING_PROCEEDS_ASC'||method==='SIGNED_ACCOUNTING_BASIS_DESC';
  lots.sort((a,b)=>{
    if(ranked){
      const cmp=number(a.originalUsdCleanProceeds).mul(b.originalQuantity).cmp(number(b.originalUsdCleanProceeds).mul(a.originalQuantity));
      if(cmp)return desc?-cmp:cmp;
    }
    const chronological=compareKeys(a.tradeDate,b.tradeDate)||compareKeys(a.lotId,b.lotId);
    return method==='LIFO'?-chronological:chronological;
  });
  const pooled=method==='POOLED_AVERAGE'?allocateMoney(quantity,lots.map(l=>number(l.remainingQuantity))):undefined;
  let left=quantity;
  return lots.map((lot,i)=>{
    const units=pooled?.[i]??D.min(left,lot.remainingQuantity);
    left=left.sub(units);
    return {lot,units};
  }).filter(p=>p.units.gt(0));
}
function reserve(ledger:FinancingState,event:AccountingEvent,quantity:Decimal,opening:boolean) {
  return allocationSelections(event.borrowAllocations,quantity).map(({id,units})=>{
    const row=ledger.custody.find(r=>r.contractId===event.contractId && r.allocationId===id);
    if(!row||units.gt(row.availableSettled))throw new Error('Insufficient settled borrow in allocation '+id);
    row.borrowedCustody=row.availableSettled=number(row.availableSettled).sub(units).toFixed();
    if(opening)row.deliveredShort=checked(number(row.deliveredShort).add(units));
    else row.returned=checked(number(row.returned).add(units));
    return {allocationId:id,originalQuantity:units.toFixed(),remainingQuantity:units.toFixed()};
  });
}
function release(ledger:FinancingState,lot:ShortLot,units:Decimal) {
  const allocationDate=(id:string)=>ledger.custody.find(r=>r.contractId===lot.contractId&&r.allocationId===id)!.deliveryDate;
  const parts=lot.allocations.filter(a=>number(a.remainingQuantity).gt(0)).sort((a,b)=>{
    const da=allocationDate(a.allocationId),db=allocationDate(b.allocationId);
    return compareKeys(da,db)||compareKeys(a.allocationId,b.allocationId);
  });
  const returned=allocateMoney(units,parts.map(a=>number(a.remainingQuantity)));
  parts.forEach((part,i)=>{
    const row=ledger.custody.find(r=>r.contractId===lot.contractId && r.allocationId===part.allocationId)!;
    part.remainingQuantity=number(part.remainingQuantity).sub(returned[i]).toFixed();
    row.deliveredShort=number(row.deliveredShort).sub(returned[i]).toFixed();
    row.borrowedCustody=row.availableSettled=checked(number(row.availableSettled).add(returned[i]));
  });
}
export function planFinancing(state:PortfolioState,event:AccountingEvent,type:FinancingEventType,instruments:Map<string,Instrument>,
  modules:Map<string,InstrumentModule>,post:FinancePost) {
  if(isSecuredRepoEvent(type))return planSecuredRepo(state,event,type,instruments,post);
  if(isSecurityCollateralEvent(type))return planSecurityCollateral(state,event,type,instruments);
  if(isLendingEvent(type))return planLending(state,event,instruments.get(event.instrumentId??''));
  if(isFinancingCashEvent(type))return planFinancingCash(state,event,type,instruments,post);
  checkEvent(event,type);
  const contractId=identifier(event.contractId,'contractId');
  const instrument=instruments.get(event.instrumentId??'');
  if(!instrument||!(instrument.assetClass==='equity'||instrument.assetClass==='bond'))throw new Error('Unsupported covered short security');
  const bond=instrument.assetClass==='bond';
  if(bond){
    if(instrument.tipsTerms||instrument.nominalDebtTerms||instrument.effectiveInterest||instrument.couponEntitlement||instrument.schedule||instrument.dayCount!=='ACT/ACT ICMA'||new D(instrument.couponRate!).lte(0))
      throw new Error('Only unadjusted regular fixed-rate ICMA coupon-reset borrowing is supported');
    assertBondTradeDates(instrument,event.effectiveDate,event.settlementDate!);
  }
  const ledger:FinancingState=state.financing?structuredClone(state.financing):{contracts:[],custody:[],shortLots:[],covers:[],obligations:[],collateral:[],income:[]};
  const quantity=positive(event.quantity,'quantity'), q=quantity.toFixed();
  const {id:instrumentId,currency}=instrument;
  const {portfolioId}=state;
  const contract=ledger.contracts.find(c=>c.contractId===contractId);
  if(contract&&(contract.kind!=='BORROW'||contract.instrumentId!==instrumentId))throw new Error('Wrong instrument for financing contract');
  const identity={portfolioId,contractId,instrumentId};
  checkShortBondReset(ledger,instrument,contractId,event.effectiveDate);
  if(!bond && ledger.obligations.some(o=>o.contractId===contractId&&o.sourceCorporateEventIdOrNull!==null&&o.cutoff===event.effectiveDate))
    throw new Error('Custody event follows closing entitlement cutoff');
  if(type==='BORROW_OPEN'){
    const allocationId=identifier(event.allocationId,'allocationId'),counterpartyId=identifier(event.counterpartyId,'counterpartyId');
    if(bond?event.entitlementProfile!=='SAME_DAY_SCHEDULED_COUPON_RESET_V1':event.entitlementProfile!==undefined)throw new Error('Invalid borrow entitlement profile');
    if(event.fundingProfile!=='PREFUNDED_ONLY')throw new Error('Unsupported borrow funding profile');
    if(contract&&contract.counterpartyId!==counterpartyId)throw new Error('Conflicting borrow counterparties');
    if(ledger.custody.some(r=>r.contractId===contractId&&r.allocationId===allocationId))throw new Error('Duplicate delivered allocation');
    if(!contract)ledger.contracts.push({...identity,kind:'BORROW',...(bond?{entitlementProfile:event.entitlementProfile}:{}),counterpartyId,currency,fundingProfile:'PREFUNDED_ONLY',startDate:event.effectiveDate});
    ledger.custody.push({...identity,allocationId,originalQuantity:q,deliveryDate:event.effectiveDate,ownedLotIdOrNull:null,ownedRetained:'0',ownedLoaned:'0',
      ownedPledged:'0',borrowedCustody:q,deliveredShort:'0',pendingReceive:'0',pendingDeliver:'0',reserved:'0',returned:'0',availableSettled:q});
    return ()=>{state.financing=ledger};
  }
  if(!contract)throw new Error('Unknown financing contract');
  if(type==='BORROW_RETURN'){
    reserve(ledger,event,quantity,false);
    return ()=>{state.financing=ledger};
  }
  if(event.currency!==currency)throw new Error('Invoice currency differs from security currency');
  const fx=positive(event.fxRate,'transaction FX');
  if(currency==='USD'&&!fx.eq(1))throw new Error('USD transaction FX must equal one');
  const fee=positive(event.fee,'fee',true),price=positive(event.price,'clean price',true);
  const cashInvoice=(v:Decimal)=>invoice(v,currency,'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1');
  const clean=cashInvoice(number(modules.get(instrument.assetClass)!.tradePrincipal(instrument,q,price.toFixed())));
  const accrued=bond?cashInvoice(number(modules.get('bond')!.accruedInterest(instrument,q,event.settlementDate!))):new D(0);
  const gross=clean.add(accrued);
  if(!cashInvoice(fee).eq(fee)||!positive(event.confirmedInvoiceAmount,'confirmed gross invoice',true).eq(gross)
     ||!positive(event.confirmedAccruedAmount,'confirmed accrued',true).eq(accrued))throw new Error('Invalid short cash invoice or fee');
  const usd=(v:Decimal)=>v.mul(fx).toDecimalPlaces(18);
  const baseAccrued=usd(accrued),baseClean=usd(clean),baseGross=baseClean.add(baseAccrued),baseFee=usd(fee),open=type==='SHORT_OPEN';
  if(open&&!shortOpeningCashPolicies.includes(event.openingCashPolicy!))throw new Error('Explicit opening cash policy required');
  const withheld=open&&event.openingCashPolicy==='NET_PROCEEDS_WITHHELD_FEE_V1';
  if(withheld&&fee.gt(gross))throw new Error('Withheld short fee exceeds gross proceeds');
  const signed=(account:string,base:Decimal,local:Decimal,id?:string)=>post(account,base,id,local,currency);
  const book=currencyBook(state,instruments,()=>{});
  // Execute gross settlement and fee as two movements on the same temporary currency book.
  // Each currency disposal therefore consumes its actual historical basis, including a fee
  // paid from the newly received opening proceeds.
  const receiptLocal=withheld?gross.sub(fee):gross;
  const receiptUsd=withheld?baseGross.sub(baseFee):baseGross;
  const principalMove=book.move(currency,receiptLocal,receiptUsd,open);
  const feeMove=withheld?undefined:book.move(currency,fee,baseFee,false);
  const cashAccount=currency==='USD'?'cash':'cash:'+currency;
  const nextFees=checked(number(state.fees).add(baseFee));
  function feePosting(lotId?:string){
    signed('fees',baseFee,fee,lotId);
    if(feeMove){signed(cashAccount,feeMove.bookAmount.neg(),fee.neg());signed('cash_fx_realized',feeMove.gain.neg(),new D(0))}
  }
  let realized=new D(0),interest=new D(0),carry=new D(state.signedAccrualAdjustment??0);
  if(open){
    const allocations=reserve(ledger,event,quantity,true);
    ledger.shortLots.push({...identity,openingCashPolicy:event.openingCashPolicy!,side:'SHORT',lotId:event.id,openEventId:event.id,currency,tradeDate:event.effectiveDate,
      settlementDate:event.settlementDate!,originalQuantity:q,remainingQuantity:q,originalLocalCleanProceeds:clean.toFixed(),
      remainingLocalCleanProceeds:clean.toFixed(),originalUsdCleanProceeds:checked(baseClean),remainingUsdCleanProceeds:baseClean.toFixed(),
      originalLocalAccruedProceeds:accrued.toFixed(),remainingOriginalLocalAccruedProceeds:accrued.toFixed(),originalUsdAccruedProceeds:baseAccrued.toFixed(),remainingOriginalUsdAccruedProceeds:baseAccrued.toFixed(),
      currentSignedAccruedCarryLocal:accrued.neg().toFixed(),currentSignedAccruedCarryUsd:baseAccrued.neg().toFixed(),openingFx:fx.toFixed(),originalOpeningFeesLocal:fee.toFixed(),
      remainingOpeningFeeProvenanceLocal:fee.toFixed(),originalOpeningFeesUsd:checked(baseFee),remainingOpeningFeeProvenanceUsd:baseFee.toFixed(),
      allocatedOpeningFeesLocal:'0',allocatedOpeningFeesUsd:'0',allocations,borrowAllocationIds:allocations.map(a=>a.allocationId).sort()});
    signed(cashAccount,receiptUsd,receiptLocal);
    signed('short_security',baseClean.neg(),clean.neg(),event.id);
    signed('short_accrued_interest',baseAccrued.neg(),accrued.neg(),event.id);
    carry=carry.sub(baseAccrued);
    feePosting(event.id);
  }else{
    const candidates=ledger.shortLots.filter(l=>l.contractId===contractId&&number(l.remainingQuantity).gt(0));
    const selector=event.selectorProfile!;
    const picks=selectLots(candidates,quantity,selector,event.lotSelections);
    const weights=picks.map(p=>p.units);
    feePosting();
    const [locals,bases,accruals,baseAccruals,fees,baseFees,principalBasis,feeFx]=[clean,baseClean,accrued,baseAccrued,fee,baseFee,principalMove.bookAmount,feeMove!.gain].map(v=>allocateMoney(v,weights));
    picks.forEach(({lot,units},i)=>{
      const old=number(lot.remainingQuantity);
      const take=(field:'remainingLocalCleanProceeds'|'remainingUsdCleanProceeds'|'remainingOpeningFeeProvenanceLocal'|'remainingOpeningFeeProvenanceUsd'|'remainingOriginalLocalAccruedProceeds'|'remainingOriginalUsdAccruedProceeds'|'currentSignedAccruedCarryLocal'|'currentSignedAccruedCarryUsd')=>{
        const remaining=number(lot[field]);
        const used=units.eq(old)?remaining:remaining.mul(units).div(old).toDecimalPlaces(18);
        lot[field]=remaining.sub(used).toFixed();
        return used;
      };
      const local=take('remainingLocalCleanProceeds'),base=take('remainingUsdCleanProceeds');
      const origAI=take('remainingOriginalLocalAccruedProceeds'),origBaseAI=take('remainingOriginalUsdAccruedProceeds');
      const usedAI=take('currentSignedAccruedCarryLocal').neg(),usedBaseAI=take('currentSignedAccruedCarryUsd').neg();
      const localInterest=usedAI.sub(accruals[i]),baseInterest=usedBaseAI.sub(baseAccruals[i]);
      interest=interest.add(baseInterest);carry=carry.add(usedBaseAI);
      const openingFee=take('remainingOpeningFeeProvenanceLocal'),openingBaseFee=take('remainingOpeningFeeProvenanceUsd');
      lot.allocatedOpeningFeesLocal=checked(number(lot.allocatedOpeningFeesLocal).add(openingFee));
      lot.allocatedOpeningFeesUsd=checked(number(lot.allocatedOpeningFeesUsd).add(openingBaseFee));
      release(ledger,lot,units);lot.remainingQuantity=old.sub(units).toFixed();
      const gain=base.sub(bases[i]),localGain=local.sub(locals[i]),tradingGain=usd(localGain),fxGain=gain.sub(tradingGain);
      realized=realized.add(gain);
      const cover:CoverRecord={...identity,coverEventId:event.id,openEventId:lot.openEventId,lotId:lot.lotId,selector,quantity:units.toFixed(),
        consumedLocalCleanProceeds:local.toFixed(),consumedUsdCleanProceeds:base.toFixed(),consumedLocalAccruedProceeds:origAI.toFixed(),
        consumedUsdAccruedProceeds:origBaseAI.toFixed(),coverLocalCleanCash:locals[i].toFixed(),coverUsdCleanCash:bases[i].toFixed(),coverLocalAccruedCash:accruals[i].toFixed(),
        coverUsdAccruedCash:baseAccruals[i].toFixed(),allocatedOpeningFeesLocal:openingFee.toFixed(),allocatedOpeningFeesUsd:openingBaseFee.toFixed(),
        coverFeesLocal:fees[i].toFixed(),coverFeesUsd:baseFees[i].toFixed(),localCleanPnl:localGain.toFixed(),
        securityTradingPnlUsd:checked(tradingGain),securityFxPnlUsd:checked(fxGain),interestPnlLocal:localInterest.toFixed(),interestPnlUsd:baseInterest.toFixed(),
        cashFxPnlUsd:checked(bases[i].add(baseAccruals[i]).sub(principalBasis[i]).add(feeFx[i])),effectiveDate:event.effectiveDate,currency,coverFx:fx.toFixed()};
      ledger.covers.push(cover);
      if(bond && (!accruals[i].isZero()||!usedAI.isZero()||!baseInterest.isZero())){
        ledger.income.push({...identity,lotIdOrNull:lot.lotId,eventId:event.id,obligationIdOrNull:null,economicType:'SHORT_COVER_INTEREST',
          effectiveDate:event.effectiveDate,currency,localGross:accruals[i].toFixed(),localRecoveredAccrued:usedAI.toFixed(),
          localEarnedIncomeOrExpense:localInterest.toFixed(),roundingAdjustment:'0',recognitionFx:fx.toFixed(),usdEarnedIncomeOrExpense:baseInterest.toFixed(),
          settledLocal:accruals[i].toFixed(),remainingLocal:'0',status:'SETTLED'});
      }
      signed('short_security',base,local,lot.lotId);
      signed(cashAccount,principalBasis[i].neg(),locals[i].add(accruals[i]).neg());
      signed('short_accrued_interest',usedBaseAI,usedAI,lot.lotId);
      signed('short_interest_income',baseInterest.neg(),localInterest.neg(),lot.lotId);
      signed('short_clean_realized',tradingGain.neg(),localGain.neg(),lot.lotId);
      signed('security_fx_realized',fxGain.neg(),new D(0),lot.lotId);
      signed('cash_fx_realized',principalBasis[i].sub(bases[i]).sub(baseAccruals[i]),new D(0));
    });
  }
  const cashCommit=book.commitPlan(realized),nextIncome=checked(new D(state.income).add(interest)),nextCarry=checked(carry);
  return ()=>{cashCommit();state.fees=nextFees;state.income=nextIncome;if(bond)state.signedAccrualAdjustment=nextCarry;state.financing=ledger};
}
