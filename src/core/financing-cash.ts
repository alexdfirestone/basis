import type { SecurityCollateralEvent } from './financing-security-collateral.js';
import { allocateMoney } from './lots.js';
import type { SecuredRepoEvent } from './financing-repo.js';
import type { LendingEvent } from './financing-custody.js';
import { bondCouponAmount,bondPaymentDates } from '../instruments/bond.js';
import { checkShortBondReset } from './financing-bond.js';
import type { Decimal } from 'decimal.js';
import { D, assertLedgerAmount, positive, validDate } from './money.js';
import { invoice } from './security-currency.js';
import { currencyBook } from './term-contracts.js';
import type { AccountingEvent, Instrument, PortfolioState } from './types.js';
import type { FinancePost } from './financing.js';
import type { FinancingEventType, FinancingState, FinancingObligation } from './financing-types.js';

export type FinanceCashEvent = Exclude<FinancingEventType,'BORROW_OPEN'|'BORROW_RETURN'|'SHORT_OPEN'|'SHORT_COVER'|LendingEvent|SecuredRepoEvent|SecurityCollateralEvent>;
const envelope=['id','portfolioId','type','effectiveDate','recordedAt','supersedes','contractId','instrumentId','currency','fxRate'];
const margin=[...envelope,'amount','allocationId','settlementDate'];
const register=new Set([...envelope,'obligationId','sourceCorporateEventId','cutoff','payDate','registeredQuantity','cashPerShare','confirmedGrossAmount']);
const period=new Set([...envelope,'obligationId','periodStart','periodEnd','payDate','amount']);
const allowed:Record<FinanceCashEvent,Set<string>>={
  CASH_COLLATERAL_POST:new Set(margin),CASH_COLLATERAL_RETURN:new Set(margin),
  MANUFACTURED_DISTRIBUTION_REGISTER:register,LENDER_DISTRIBUTION_REGISTER:register,
  BORROW_FEE_ACCRUAL:period,LENDING_FEE_ACCRUAL:period,COLLATERAL_REBATE_ACCRUAL:period,
  CASH_COLLATERAL_RECEIVE:new Set(margin),CASH_COLLATERAL_REFUND:new Set(margin),
  FINANCING_PAYMENT:new Set([...envelope,'obligationId','amount']),
};
export function isFinancingCashEvent(type:FinancingEventType):type is FinanceCashEvent {return Object.hasOwn(allowed,type)}
function id(v:unknown):string {if(typeof v!=='string'||!v.length)throw new Error('Explicit financing identifier required');return v}
const dec=(v:string)=>new D(v);
const zero=()=>new D(0);
function checked(v:Decimal){assertLedgerAmount(v);return v.toFixed()}
function consume(basis:string,units:Decimal,remaining:string){
  return units.eq(remaining)?dec(basis):dec(basis).mul(units).div(remaining).toDecimalPlaces(18);
}
export function planFinancingCash(state:PortfolioState,e:AccountingEvent,type:FinanceCashEvent,instruments:Map<string,Instrument>,post:FinancePost){
  for(const key of Object.keys(e))if(!allowed[type].has(key))throw new Error('Unsupported '+type+' field '+key);
  const contractId=id(e.contractId),instrumentId=id(e.instrumentId),portfolioId=state.portfolioId;
  const ledger=state.financing && structuredClone(state.financing);
  const c=ledger?.contracts.find(c=>c.contractId===contractId&&c.instrumentId===instrumentId);
  if(!c||!ledger||c.kind.startsWith('REPO_'))throw new Error('Unknown financing contract and instrument');
  const lender=c.kind==='LEND';
  if(type!=='FINANCING_PAYMENT' && (['LENDER_DISTRIBUTION_REGISTER','LENDING_FEE_ACCRUAL','COLLATERAL_REBATE_ACCRUAL',
    'CASH_COLLATERAL_RECEIVE','CASH_COLLATERAL_REFUND'].includes(type)!==lender))throw new Error('Event incompatible with financing contract role');
  const instrument=instruments.get(instrumentId)!;
  checkShortBondReset(ledger,instrument,contractId,e.effectiveDate,type!=='MANUFACTURED_DISTRIBUTION_REGISTER');
  const currency=id(e.currency),fx=positive(e.fxRate,'financing FX');
  if(currency!==c.currency||currency==='USD'&&!fx.eq(1))throw new Error('Financing cash currency or FX inconsistent');
  const cashInvoice=(v:Decimal)=>invoice(v,currency,'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1');
  const usd=(v:Decimal)=>v.mul(fx).toDecimalPlaces(18);
  const amount=()=>{const v=positive(e.amount,'financing cash');if(!cashInvoice(v).eq(v))throw new Error('Financing cash exceeds minor unit precision');return v};
  const signed=(account:string,base:Decimal,local:Decimal,claim?:string)=>post(account,base,undefined,local,currency,claim);
  let cashLocal=zero();
  const book=currencyBook(state,instruments,(account,base)=>{
    if(account==='realized_pnl')signed('cash_fx_realized',base,zero());
    else signed(account,base,cashLocal);
  });
  let carry=new D(state.signedAccrualAdjustment??0),gains=zero(),income=dec(state.income),fees=dec(state.fees);
  function move(units:Decimal,receive:boolean){
    cashLocal=receive?units:units.neg();
    book.move(currency,units,usd(units),receive);
  }
  const identity={portfolioId,contractId,instrumentId};
  function create(obligationId:string,kind:FinancingObligation['kind'],local:Decimal,quantity:string,direction:'PAY'|'RECEIVE',earnedLocal=local,earnedBase=usd(earnedLocal),recoveredLocal=zero()){
    if(ledger!.obligations.some(o=>o.contractId===contractId&&o.obligationId===obligationId))throw new Error('Duplicate financing obligation');
    const base=usd(local),cost=direction==='PAY',sign=cost?-1:1;
    const o:FinancingObligation={...identity,obligationId,kind,eventId:e.id,currency,sourceCorporateEventIdOrNull:e.sourceCorporateEventId??null,
      cutoff:e.cutoff??e.effectiveDate,payDate:e.payDate!,eligibleQuantity:quantity,originalLocal:local.toFixed(),remainingLocal:local.toFixed(),
      originalUsdBasis:checked(base),remainingUsdBasis:base.toFixed(),recognitionFx:fx.toFixed(),realizedFx:'0',status:'OPEN',settlementIds:[],settlements:[],direction,
      ...(e.periodStart?{periodStart:e.periodStart,periodEnd:e.periodEnd}: {})};
    ledger!.obligations.push(o);
    ledger!.income.push({...identity,lotIdOrNull:null,eventId:e.id,obligationIdOrNull:obligationId,economicType:kind,effectiveDate:e.effectiveDate,
      currency,localGross:local.toFixed(),localRecoveredAccrued:recoveredLocal.toFixed(),localEarnedIncomeOrExpense:earnedLocal.mul(sign).toFixed(),roundingAdjustment:'0',
      recognitionFx:fx.toFixed(),usdEarnedIncomeOrExpense:earnedBase.mul(sign).toFixed(),settledLocal:'0',remainingLocal:local.toFixed(),status:'OPEN'});
    const account=kind.toLowerCase();
    signed(account+(cost?'_payable':'_receivable'),base.mul(sign),local.mul(sign),obligationId);
    signed(account+(cost?'_expense':'_income'),earnedBase.mul(-sign),earnedLocal.mul(-sign),obligationId);
    if(kind==='BORROW_FEE'||kind==='COLLATERAL_REBATE')fees=fees.add(earnedBase);else income=income.add(earnedBase.mul(sign));
  }
  if(type==='FINANCING_PAYMENT'){
    const ob=ledger.obligations.find(o=>o.contractId===contractId&&o.obligationId===id(e.obligationId));
    const units=amount();
    if(!ob||units.gt(ob.remainingLocal)||e.effectiveDate<ob.payDate)throw new Error('Payment exceeds due obligation or precedes due date');
    const receive=ob.direction==='RECEIVE',used=consume(ob.remainingUsdBasis,units,ob.remainingLocal);
    move(units,receive);
    const gain=usd(units).sub(used).mul(receive?1:-1);
    gains=gains.add(gain);
    signed(ob.kind.toLowerCase()+(receive?'_receivable':'_payable'),used.mul(receive?-1:1),units.mul(receive?-1:1));
    signed('obligation_fx_realized',gain.neg(),zero());
    ob.remainingLocal=dec(ob.remainingLocal).sub(units).toFixed();ob.remainingUsdBasis=dec(ob.remainingUsdBasis).sub(used).toFixed();
    ob.realizedFx=checked(dec(ob.realizedFx).add(gain));ob.settlementIds.push(e.id);
    ob.settlements.push({id:e.id,effectiveDate:e.effectiveDate,local:units.toFixed(),usd:usd(units).toFixed(),paymentFx:fx.toFixed(),
      releasedUsdBasis:used.toFixed(),realizedFx:gain.toFixed()});
    ob.status=dec(ob.remainingLocal).isZero()?'SETTLED':'PARTIAL';
    const row=ledger.income.find(r=>r.contractId===contractId&&r.obligationIdOrNull===ob.obligationId)!;
    row.settledLocal=dec(ob.originalLocal).sub(ob.remainingLocal).toFixed();row.remainingLocal=ob.remainingLocal;row.status=ob.status;
  }else if(type==='CASH_COLLATERAL_POST'||type==='CASH_COLLATERAL_RETURN'||type==='CASH_COLLATERAL_RECEIVE'||type==='CASH_COLLATERAL_REFUND'){
    if(e.effectiveDate!==e.settlementDate)throw new Error('Cash collateral requires same-day settled delivery');
    const allocationId=id(e.allocationId),units=amount(),base=usd(units);
    const row=ledger.collateral.find(r=>r.contractId===contractId&&r.allocationId===allocationId);
    if(type==='CASH_COLLATERAL_POST'||type==='CASH_COLLATERAL_RECEIVE'){
      if(row)throw new Error('Duplicate cash collateral allocation');
      if(lender)signed('restricted_cash',base,units);else move(units,false);
      ledger.collateral.push({portfolioId,contractId,allocationId,direction:lender?'RECEIVED':'POSTED',assetKind:'CASH',instrumentIdOrCurrency:currency,
        ownedLotIdOrNull:null,quantityOrLocalCash:units.toFixed(),originalLocal:units.toFixed(),originalUsdCashBasis:checked(base),
        remainingUsdBasis:base.toFixed(),refundObligationIdOrNull:JSON.stringify([contractId,allocationId,'REFUND']),
        haircutProfile:'NONE',haircutOrMarginRatio:'0',restricted:true,sourceCallId:e.id,status:'ACTIVE',settlementIds:[e.id],realizedFx:'0'});
      if(lender)signed('cash_collateral_refund',base.neg(),units.neg());else signed('posted_cash_collateral',base,units);
    }else{
      if(!row||units.gt(row.quantityOrLocalCash))throw new Error('Return exceeds posted cash collateral');
      const used=consume(row.remainingUsdBasis,units,row.quantityOrLocalCash),gain=base.sub(used);
      if(lender){
        signed('restricted_cash',used.neg(),units.neg());signed('cash_collateral_refund',used,units);
        signed('restricted_cash_fx_realized',gain.neg(),zero());signed('collateral_fx_realized',gain,zero());
      }else{
        move(units,true);gains=gains.add(gain);
        signed('posted_cash_collateral',used.neg(),units.neg());signed('collateral_fx_realized',gain.neg(),zero());
      }
      row.quantityOrLocalCash=dec(row.quantityOrLocalCash).sub(units).toFixed();row.remainingUsdBasis=dec(row.remainingUsdBasis).sub(used).toFixed();
      row.status=dec(row.quantityOrLocalCash).isZero()?'RETURNED':'PARTIAL';row.settlementIds.push(e.id);row.realizedFx=checked(dec(row.realizedFx).add(lender?gain.neg():gain));
    }
  }else{
    validDate(e.payDate??'');if(e.payDate!<e.effectiveDate)throw new Error('Financing obligation pay date precedes recognition');
    const rows=ledger.custody.filter(r=>r.contractId===contractId);
    if(type==='BORROW_FEE_ACCRUAL'||type==='LENDING_FEE_ACCRUAL'||type==='COLLATERAL_REBATE_ACCRUAL'){
      const kind=type==='BORROW_FEE_ACCRUAL'?'BORROW_FEE':type==='LENDING_FEE_ACCRUAL'?'LENDING_FEE':'COLLATERAL_REBATE';
      validDate(e.periodStart??'');validDate(e.periodEnd??'');
      if(e.periodStart!<c.startDate||e.periodEnd!==e.effectiveDate||e.periodStart!>=e.periodEnd||
        ledger.obligations.some(o=>o.contractId===contractId&&o.kind===kind&&o.periodStart!<e.periodEnd!&&o.periodEnd!>e.periodStart!))throw new Error('Invalid or overlapping financing fee period');
      create(id(e.obligationId),kind,amount(),'0',kind==='LENDING_FEE'?'RECEIVE':'PAY');
    }else{
      id(e.sourceCorporateEventId);
      const bond=instrument.assetClass==='bond';
      if(bond && (!bondPaymentDates(instrument).includes(e.effectiveDate) ||
        !positive(e.cashPerShare,'coupon per unit').eq(bondCouponAmount(instrument,'1',e.effectiveDate)) ||
        ledger.obligations.some(o=>o.contractId===contractId&&o.kind==='MANUFACTURED_DISTRIBUTION'&&o.cutoff===e.effectiveDate)))
        throw new Error('Invalid short bond scheduled coupon reset');
      if(e.cutoff!==e.effectiveDate||ledger.obligations.some(o=>o.contractId===contractId&&o.sourceCorporateEventIdOrNull===e.sourceCorporateEventId))throw new Error('Duplicate or mistimed distribution registration');
      if(lender){
        if(ledger.obligations.some(o=>o.instrumentId===instrumentId&&o.kind==='MANUFACTURED_DISTRIBUTION'&&o.direction==='RECEIVE'&&o.sourceCorporateEventIdOrNull===e.sourceCorporateEventId))throw new Error('Duplicate issuer allocation');
        const borrowed=ledger.custody.filter(r=>r.instrumentId===instrumentId&&dec(r.ownedLoaned).gt(0));
        if(borrowed.some(r=>r.contractId!==contractId))throw new Error('Multiple lenders require a contract-specific allocation schedule');
        const position=state.positions.get(instrumentId);
        if(position?.lots.some(l=>state.pendingTrades.has(l.id)))throw new Error('Unsettled owned lot at lender distribution cutoff');
        const owned=dec(position!.quantity),loaned=borrowed.reduce((n,c)=>n.add(c.ownedLoaned),zero());
        const rate=positive(e.cashPerShare,'lending distribution'),gross=cashInvoice(owned.mul(rate));
        if(!positive(e.registeredQuantity,'registered quantity').eq(owned)||!positive(e.confirmedGrossAmount,'confirmed distribution').eq(gross)||loaned.lte(0))throw new Error('Invalid lender distribution register');
        const obligationId=id(e.obligationId),manufactured=cashInvoice(loaned.mul(rate));
        create(obligationId,'MANUFACTURED_DISTRIBUTION',manufactured,loaned.toFixed(),'RECEIVE');
        if(owned.gt(loaned))create(JSON.stringify([obligationId,'ISSUER']),'ISSUER_DISTRIBUTION',gross.sub(manufactured),owned.sub(loaned).toFixed(),'RECEIVE');
      }else{
      const eligible=bond?rows.filter(r=>r.deliveryDate<e.effectiveDate):rows;
      const quantity=eligible.reduce((n,r)=>n.add(r.borrowedCustody).add(r.deliveredShort),zero());
      const unsold=eligible.reduce((n,r)=>n.add(r.borrowedCustody),zero());
      const rate=positive(e.cashPerShare,'distribution per unit'),gross=cashInvoice(quantity.mul(rate));
      if(!positive(e.registeredQuantity,'registered quantity').eq(quantity)||!positive(e.confirmedGrossAmount,'gross distribution').eq(gross))throw new Error('Distribution quantity or amount incorrect');
      const obligationId=id(e.obligationId);
      const issuer=cashInvoice(unsold.mul(rate));
      let recovered=zero(),recoveredUsd=zero();
      if(bond){
        const lots=ledger.shortLots.filter(l=>l.contractId===contractId&&l.tradeDate<e.effectiveDate&&new D(l.remainingQuantity).gt(0));
        const weights=lots.map(l=>dec(l.remainingQuantity));
        const localGross=lots.length?allocateMoney(gross.sub(issuer),weights):[];
        const usdGross=lots.length?allocateMoney(usd(gross).sub(usd(issuer)),weights):[];
        for(const [index,lot] of lots.entries()){
          const released=dec(lot.currentSignedAccruedCarryUsd).neg(),local=dec(lot.currentSignedAccruedCarryLocal).neg();
          post('short_accrued_interest',released,lot.lotId,local,currency,null);
          recovered=recovered.add(local);recoveredUsd=recoveredUsd.add(released);carry=carry.add(released);
          (ledger.couponReleases??=[]).push({portfolioId,eventId:e.id,contractId,lotId:lot.lotId,obligationId,releasedLocal:local.toFixed(),releasedUsd:released.toFixed(),earnedLocal:local.sub(localGross[index]).toFixed(),earnedUsd:released.sub(usdGross[index]).toFixed()});
          lot.currentSignedAccruedCarryUsd='0';lot.currentSignedAccruedCarryLocal='0';
        }
      }
      create(obligationId,'MANUFACTURED_DISTRIBUTION',gross,quantity.toFixed(),'PAY',gross.sub(issuer).sub(recovered),
        usd(gross).sub(usd(issuer)).sub(recoveredUsd),recovered);
      if(issuer.gt(0))create(JSON.stringify([obligationId,'ISSUER']),'ISSUER_DISTRIBUTION',issuer,unsold.toFixed(),'RECEIVE',zero());
      }
    }
  }
  const cash=book.commitPlan(gains),nextFees=checked(fees),nextIncome=checked(income),nextCarry=checked(carry);
  let creditOwnedIncome=()=>{};
  if(type==='LENDER_DISTRIBUTION_REGISTER'){
    const owner=state.positions.get(instrumentId)!;
    const recognized=ledger.income.filter(row=>row.eventId===e.id);
    const base=checked(recognized.reduce((n,r)=>n.add(r.usdEarnedIncomeOrExpense),dec(owner.income)));
    const local=checked(recognized.reduce((n,r)=>n.add(r.localEarnedIncomeOrExpense),dec(owner.localIncome??'0')));
    creditOwnedIncome=()=>{owner.income=base;if(currency!=='USD')owner.localIncome=local};
  }
  return ()=>{cash();creditOwnedIncome();state.fees=nextFees;state.income=nextIncome;if(instrument.assetClass==='bond')state.signedAccrualAdjustment=nextCarry;state.financing=ledger};
}
