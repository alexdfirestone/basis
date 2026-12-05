import type {ConversionTerms} from './conversion-types.js';
import {freezeConversionTerms} from './bond-conversion.js';
import type {CallTerms,PutTerms} from './bond-option-types.js';
import {freezeBondOptions} from './bond-options.js';
import {D,decimal,positive,assertLedgerAmount,validDate} from './money.js';
import {allocateMoney} from './lots.js';
import {bondPaymentDates} from '../instruments/bond.js';
import type {AccountingEvent,Instrument,LotDisposal,PortfolioState,Position} from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,signed:Money,lotId?:string)=>void;
export interface NominalDebtTerms {
  profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1'|'USD_CONFIRMED_PRORATA_CALL_NOMINAL_COST_V1'|'USD_CONFIRMED_HOLDER_PUT_NOMINAL_COST_V1'|'USD_PHYSICAL_CONVERSION_CONFIRMED_FAIR_VALUE_V1';
  conversionTerms?:ConversionTerms;callTerms?:CallTerms;putTerms?:PutTerms;
  cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1';
  sourceId:string;
  denomination:{minimumOriginalPrincipal:string;originalPrincipalIncrement:string};
  aggregation:'SINGLE_REGISTERED_ACCOUNT_V1';
  principalSchedulePolicy:'CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1';
  installments:readonly {date:string;recordDate:string;paymentDate:string;remainingPrincipalPerUnit:string}[];
}
export interface PrincipalMovement {
  eventId:string;date:string;recordDate:string;paymentDate:string;recordedAt:string;sourceRef:string;openingFace:string;closingFace:string;
  entitledUnits:string;principalCash:string;releasedBasis:string;realizedGain:string;
  lots:{lotId:string;units:string;retiredPrincipal:string;releasedBasis:string;cash:string;gain:string;releasedAcquisitionFees:string}[];
}
export interface NominalDebtPosition {currentFace:string;movements:PrincipalMovement[]}
const money=(x:string|number=0)=>new D(x);
const cent=(x:Money)=>x.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
function ledger(x:Money){assertLedgerAmount(x);return x.toFixed()}
export function freezeNominalTerms(i:Instrument):NominalDebtTerms {
  const t=i.nominalDebtTerms!;
  if(t.cashPolicy!=='MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'||!t.sourceId?.trim()||t.aggregation!=='SINGLE_REGISTERED_ACCOUNT_V1'||t.principalSchedulePolicy!=='CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1'||
    Object.keys(t).some(k=>!['profile','cashPolicy','sourceId','installments','callTerms','putTerms','conversionTerms','denomination','aggregation','principalSchedulePolicy'].includes(k))||i.tipsTerms||i.securityCashPolicy||i.listedTerms||i.assetClass!=='bond'||i.currency!=='USD'||
    i.treasuryFrn||i.effectiveInterest||i.couponEntitlement||i.accretionMethod||i.schedule&&!(t.profile==='USD_PHYSICAL_CONVERSION_CONFIRMED_FAIR_VALUE_V1'&&i.dayCount==='30/360'&&i.schedule.stub==='SHORT_FIRST'&&Object.keys(i.schedule).every(k=>k==='stub'))||'tipsTerms' in i||
    !Array.isArray(t.installments)||!t.installments.length||t.installments.length>1200)throw new Error('Unsupported scheduled principal terms');
  if(!t.denomination||Object.keys(t.denomination).some(k=>!['minimumOriginalPrincipal','originalPrincipalIncrement'].includes(k)))throw new Error('Invalid source denomination');
  const minimum=positive(t.denomination.minimumOriginalPrincipal,'minimum original principal'),increment=positive(t.denomination.originalPrincipalIncrement,'principal increment');
  if(!minimum.mod(increment).isZero())throw new Error('Minimum principal must use the denomination increment');
  let face=positive(i.faceValue,'original principal'),previous=i.issueDate!;
  positive(i.couponRate,'coupon rate');
  const couponDates=new Set(bondPaymentDates(i));
  const rows=t.installments.map(row=>{
    if(!row||Object.keys(row).some(k=>!['date','recordDate','paymentDate','remainingPrincipalPerUnit'].includes(k)))throw new Error('Invalid principal schedule fields');
    validDate(row.date);validDate(row.recordDate);validDate(row.paymentDate);
    if(row.paymentDate!==row.date||Date.parse(row.date)-Date.parse(row.recordDate)!==86400000)throw new Error('Principal requires confirmed prior-calendar-close register and same-day unadjusted payment');
    const next=positive(row.remainingPrincipalPerUnit,'remaining principal',true);
    if(row.date<=previous||!couponDates.has(row.date)||next.gte(face))throw new Error('Principal schedule must decrease on coupon dates');
    previous=row.date;face=next;return Object.freeze({...row});
  });
  if(previous!==i.maturityDate||!face.isZero())throw new Error('Principal schedule must end with full repayment at maturity');
  return Object.freeze({...t,...(t.profile==='USD_PHYSICAL_CONVERSION_CONFIRMED_FAIR_VALUE_V1'?freezeConversionTerms(i):freezeBondOptions(i)),denomination:Object.freeze({...t.denomination}),installments:Object.freeze(rows)});
}

/** A new purchaser uses the effective schedule even when this holder owned no bonds on prior payment dates. */
export function nominalBondAt(i:Instrument,p:Position|undefined,date:string,afterPayment:boolean):Instrument {
  let face=i.faceValue!;
  for(const row of i.nominalDebtTerms!.installments){
    if(row.date>date||!afterPayment&&row.date===date)break;
    face=row.remainingPrincipalPerUnit;
  }
  if(p&&money(p.quantity).gt(0)&&!money(p.nominalDebt!.currentFace).eq(face))throw new Error('Missing holder principal payment before valuation or trading');
  return {...i,faceValue:face};
}

export function requireNominalTradeSize(i:Instrument,e:AccountingEvent,held:string){
  const terms=i.nominalDebtTerms!,face=positive(i.faceValue,'original face'),q=positive(e.quantity,'trade units');
  const min=money(terms.denomination.minimumOriginalPrincipal),step=money(terms.denomination.originalPrincipalIncrement);
  const amounts=[q.mul(face)];
  if(e.type==='SELL'&&q.lt(held))amounts.push(money(held).sub(q).mul(face));
  if(amounts.some(value=>value.lt(min)||!value.sub(min).mod(step).isZero()))throw new Error('Trade or remaining original principal violates contractual denomination');
}

export function planPrincipalPayment(s:PortfolioState,i:Instrument,e:AccountingEvent,post:Post,retain:boolean) {
  const t=i.nominalDebtTerms!,p=s.positions.get(i.id),row=t.installments.find(r=>r.date===e.effectiveDate);
  if(Object.keys(e).some(k=>!['id','portfolioId','type','effectiveDate','recordedAt','supersedes','instrumentId','sourceRef','amount','registeredQuantity','openingPrincipalPerUnit','closingPrincipalPerUnit'].includes(k))||
    !row||!p?.nominalDebt||!money(p.quantity).gt(0)||!e.sourceRef?.trim()||!p.paidCouponDates?.includes(e.effectiveDate))throw new Error('Principal payment requires scheduled date, holder confirmation and completed coupon');
  const before=money(nominalBondAt(i,p,e.effectiveDate,false).faceValue!),after=money(row.remainingPrincipalPerUnit),delta=before.sub(after),units=money(p.quantity);
  if(!decimal(e.openingPrincipalPerUnit!,'opening principal').eq(before)||!decimal(e.closingPrincipalPerUnit!,'closing principal').eq(after)||
    !decimal(e.registeredQuantity!,'entitled units').eq(units))throw new Error('Principal confirmation differs from outstanding face or units');
  const received=cent(delta.mul(units));
  if(!decimal(e.amount!,'principal cash').eq(received))throw new Error('Principal cash differs from aggregate confirmed repayment');
  const lots=p.lots.map(l=>({...l})).sort((a,b)=>a.acquiredDate.localeCompare(b.acquiredDate)||Buffer.compare(Buffer.from(a.id),Buffer.from(b.id)));
  const payments=allocateMoney(received,lots.map(l=>money(l.quantity)));
  let released=money(),gain=money(),priorCost=money(),priorFee=money(),totalFee=money();
  const dispositions:LotDisposal[]=[],movements:PrincipalMovement['lots']=[];
  lots.forEach((l,n)=>{
    const cost=money(l.cost),fee=money(l.remainingAcquisitionFees!),q=money(l.quantity);
    priorCost=priorCost.add(cost);priorFee=priorFee.add(fee);
    const cumulativeCost=priorCost.mul(delta).div(before).toDecimalPlaces(18,D.ROUND_HALF_EVEN);
    const cumulativeFee=priorFee.mul(delta).div(before).toDecimalPlaces(18,D.ROUND_HALF_EVEN);
    const costPart=cumulativeCost.sub(released),feePart=cumulativeFee.sub(totalFee);released=cumulativeCost;totalFee=cumulativeFee;
    const localGain=payments[n].sub(costPart),principal=delta.mul(q);
    l.cost=l.localCost=ledger(cost.sub(costPart));l.remainingAcquisitionFees=l.localRemainingAcquisitionFees=ledger(fee.sub(feePart));l.adjustedBasis=true;
    gain=gain.add(localGain);post('investments',costPart.neg(),l.id);post('realized_pnl',localGain.neg(),l.id);
    movements.push({lotId:l.id,units:l.quantity,retiredPrincipal:principal.toFixed(),releasedBasis:costPart.toFixed(),cash:payments[n].toFixed(),gain:localGain.toFixed(),releasedAcquisitionFees:feePart.toFixed()});
    dispositions.push({id:JSON.stringify([e.id,l.id]),portfolioId:s.portfolioId,instrumentId:i.id,lotId:l.id,buyEventId:l.id,saleEventId:e.id,acquiredDate:l.acquiredDate,disposedDate:e.effectiveDate,
      method:after.isZero()?'MATURITY':'SCHEDULED_PRINCIPAL',quantity:after.isZero()?l.quantity:'0',affectedUnits:l.quantity,retiredPrincipal:principal.toFixed(),sourceRef:e.sourceRef,
      originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:l.originalAccruedCost!,originalAcquisitionFees:l.acquisitionFees!,
      cost:costPart.toFixed(),proceeds:payments[n].toFixed(),accruedCost:'0',accruedProceeds:'0',realizedPnl:localGain.toFixed(),fees:'0',earnedInterest:'0',acquisitionFees:feePart.toFixed()});
  });
  post('cash',received);
  const event:PrincipalMovement={eventId:e.id,date:e.effectiveDate,recordDate:row.recordDate,paymentDate:row.paymentDate,recordedAt:e.recordedAt,sourceRef:e.sourceRef!,openingFace:before.toFixed(),closingFace:after.toFixed(),
    entitledUnits:units.toFixed(),principalCash:received.toFixed(),releasedBasis:released.toFixed(),realizedGain:gain.toFixed(),lots:movements};
  const state:NominalDebtPosition={currentFace:after.toFixed(),movements:[...p.nominalDebt.movements,event]};
  const cash=ledger(money(s.cash).add(received)),realized=ledger(money(s.realizedPnl).add(gain)),positionRealized=ledger(money(p.realizedPnl).add(gain));
  const byId=new Map(lots.map(l=>[l.id,l]));
  return ()=>{s.cash=cash;s.realizedPnl=realized;s.positions.set(i.id,{...p,nominalDebt:state,lots:after.isZero()?[]:p.lots.map(l=>byId.get(l.id)!),quantity:after.isZero()?'0':p.quantity,realizedPnl:positionRealized,localRealizedPnl:positionRealized});if(retain)s.disposals!.push(...dispositions)};
}
