import {D,decimal,positive,validDate,validTimestamp,assertLedgerAmount} from './money.js';
import {createHolidayCalendar,adjustBusinessDay} from './calendar.js';
import {bondModule,assertBondCouponHistory} from '../instruments/bond.js';
import {disposeBondSlices,exactDenomination,freezeCouponRecords} from './bond-options.js';
import {rebasePool} from './pooling.js';
import type {ConversionTerms,BondConversion} from './conversion-types.js';
import type {AccountingEvent,Instrument,PortfolioState,Position,BasisAdjustment,Lot} from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string,instrumentId?:string)=>void;
const d=(x:string|number=0)=>new D(x);
const cents=(v:Money)=>v.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
const checked=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
function id(v:string|undefined){if(typeof v!=='string'||!v.trim())throw new Error('Missing conversion identifier or confirmation');return v}
function confirm(v:string|undefined,amount:Money,field:string){if(!decimal(v!,field).eq(amount))throw new Error('Incorrect confirmed '+field)}
const common=['id','type','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes','sourceRef','certificateId','shareClaimId','cashClaimId','targetInstrumentId','confirmedWholeShares','confirmedCashInLieu'];
const exercise=['fairValueSourceRef','fractionalVwapSourceRef','eligibilitySourceRef','rateSourceRef','settlementElectionSourceRef','rateRecordedAt','rateAsOfDate','paymentDate','quantity','electedLots','confirmedConversionRate','exerciseShareFairValue','fractionalVwap','confirmedAccruedAmount','fee'];
export function freezeConversionTerms(i:Instrument){
 const t=i.nominalDebtTerms!,c=t.conversionTerms;
 if(!c||t.callTerms||t.putTerms||t.installments.length!==1||c.certificateAggregation!=='SINGLE_SURRENDERED_CERTIFICATE_V1'||c.interestPolicy!=='DEEMED_SATISFIED_WITHIN_CONSIDERATION_V1'||
   c.settlementBusinessDays!==2||id(c.underlyingInstrumentId)===i.id||Object.keys(c).some(k=>!['underlyingInstrumentId','principalDenominator','certificateAggregation','interestPolicy','exerciseFrom','exerciseThrough','recordPeriods','settlementBusinessDays','settlementCalendar'].includes(k)))throw new Error('Unsupported physical conversion agreement');
 positive(c.principalDenominator,'conversion rate denominator');validDate(c.exerciseFrom);validDate(c.exerciseThrough);
 if(c.exerciseFrom<i.issueDate!||c.exerciseThrough<c.exerciseFrom||c.exerciseThrough>=i.maturityDate!)throw new Error('Invalid conversion window');
 return {conversionTerms:Object.freeze({...c,settlementCalendar:createHolidayCalendar(c.settlementCalendar),recordPeriods:freezeCouponRecords(i,c.recordPeriods)})};
}
function deliveryDate(date:string,c:ConversionTerms){
 if(adjustBusinessDay(date,'FOLLOWING',c.settlementCalendar)!==date)throw new Error('Conversion requires an eligible business day');
 for(let n=0;n<c.settlementBusinessDays;n++){
   const next=new Date(Date.parse(date)+86400000).toISOString().slice(0,10);date=adjustBusinessDay(next,'FOLLOWING',c.settlementCalendar);
 }
 return date;
}
export function planPhysicalConversion(s:PortfolioState,i:Instrument,e:AccountingEvent,instruments:Map<string,Instrument>,targetPooled:boolean,post:Post,retain:boolean){
 const c=i.nominalDebtTerms?.conversionTerms,open=e.type==='BOND_CONVERT_PHYSICAL',origin=s.positions.get(i.id),date=e.effectiveDate;
 if(!c||!origin?.nominalDebt||Object.keys(e).some(k=>!common.includes(k)&&!(open&&exercise.includes(k))))throw new Error('Missing convertible holder position or invalid exercise/delivery fields');
 const cert=id(e.certificateId),shareId=id(e.shareClaimId),cashId=id(e.cashClaimId),source=id(e.sourceRef);
 const target=instruments.get(c.underlyingInstrumentId);
 if(!target||target.assetClass!=='equity'||target.currency!=='USD'||target.id!==e.targetInstrumentId||shareId===cashId)throw new Error('Confirmed native USD equity and distinct claim IDs required');
 const p:Position={...origin,lots:origin.lots.map(l=>({...l})),bondConversions:structuredClone(origin.bondConversions??[])},records=p.bondConversions!;
 if(open){
   if(records.some(r=>r.certificateId===cert||[r.shareClaimId,r.cashClaimId].some(k=>k===shareId||k===cashId)))throw new Error('Duplicate surrendered certificate or delivery claim');
   if(date<c.exerciseFrom||date>c.exerciseThrough||c.recordPeriods.some(r=>date>=r.recordDate&&date<=r.couponDate)||deliveryDate(date,c)!==e.paymentDate)throw new Error('Unconfirmed exercise window, record-date exception or delivery date');
   validTimestamp(e.rateRecordedAt!);if(e.rateAsOfDate!==date||Date.parse(e.rateRecordedAt!)>Date.parse(e.recordedAt))throw new Error('Ineligible dated conversion factor confirmation');
   assertBondCouponHistory(i,p,date,true);
   const q=positive(e.quantity,'surrendered units');exactDenomination(i,q,d(p.quantity));
   const rate=positive(e.confirmedConversionRate,'confirmed conversion rate'),fair=positive(e.exerciseShareFairValue,'supplied whole-share fair value',true),vwap=positive(e.fractionalVwap,'supplied fraction VWAP',true);
   const principal=q.mul(i.faceValue!),shares=principal.mul(rate).div(c.principalDenominator),whole=shares.floor(),fraction=shares.sub(whole),cil=cents(fraction.mul(vwap)),shareBasis=whole.mul(fair);
   if(!shares.toDecimalPlaces(18).mul(c.principalDenominator).eq(principal.mul(rate)))throw new Error('Inexact certificate share entitlement beyond 18 decimal places');
   const accrued=cents(d(bondModule.accruedInterest(i,q.toFixed(),date))),principalProceeds=cil.add(shareBasis).sub(accrued),fee=positive(e.fee??'0','conversion fee',true);
   if(!fee.eq(cents(fee))||fee.gt(s.cash)||principalProceeds.lt(0))throw new Error('Unfunded conversion fee or negative clean consideration');
   confirm(e.confirmedWholeShares,whole,'delivered whole shares');confirm(e.confirmedCashInLieu,cil,'aggregate cash in lieu');confirm(e.confirmedAccruedAmount,accrued,'included coupon');
   const r=disposeBondSlices(s,p,i,e,e.electedLots!,'PHYSICAL_CONVERSION',principalProceeds,accrued,post);
   const record:BondConversion={certificateId:cert,eventId:e.id,sourceRef:source,fairValueSourceRef:id(e.fairValueSourceRef),fractionalVwapSourceRef:id(e.fractionalVwapSourceRef),eligibilitySourceRef:id(e.eligibilitySourceRef),rateSourceRef:id(e.rateSourceRef),settlementElectionSourceRef:id(e.settlementElectionSourceRef),
     conversionDate:date,recordedAt:e.recordedAt,rateAsOfDate:date,rateRecordedAt:e.rateRecordedAt!,paymentDate:e.paymentDate!,targetInstrumentId:target.id,confirmedConversionRate:rate.toFixed(),sourceUnits:q.toFixed(),
     surrenderedPrincipal:checked(principal),sourceLots:r.sales.map(l=>({lotId:l.lotId,quantity:l.quantity})),entitledShares:shares.toFixed(),wholeShares:whole.toFixed(),fractionalShares:fraction.toFixed(),exerciseShareFairValue:fair.toFixed(),fractionalVwap:vwap.toFixed(),sharesBasis:checked(shareBasis),cashInLieu:checked(cil),
     includedInterest:checked(accrued),cleanProceeds:checked(principalProceeds),fee:fee.toFixed(),shareClaimId:shareId,cashClaimId:cashId,status:'PENDING'};
   records.push(record);post('share_delivery_receivable',shareBasis);post('fractional_cash_receivable',cil);post('fees',fee);post('cash',fee.neg());
   const next={hasBondConversions:true,cash:checked(d(s.cash).sub(fee)),fees:checked(d(s.fees).add(fee)),receivable:checked(d(s.receivable).add(shareBasis).add(cil)),realizedPnl:checked(d(s.realizedPnl).add(r.realized)),
     income:checked(d(s.income).add(r.earned)),purchasedAccrued:checked(d(s.purchasedAccrued).sub(r.recovered))};
   return ()=>{Object.assign(s,next);s.positions.set(i.id,p);if(retain){s.disposals!.push(...r.sales);s.lotIncome!.push(...r.income)}};
 }
 const r=records.find(row=>row.certificateId===cert);
 if(!r||r.status!=='PENDING'||r.shareClaimId!==shareId||r.cashClaimId!==cashId||date!==r.paymentDate)throw new Error('Invalid or duplicate physical delivery');
 const whole=d(r.wholeShares),basis=d(r.sharesBasis),cash=d(r.cashInLieu);
 confirm(e.confirmedWholeShares,whole,'delivery quantity');confirm(e.confirmedCashInLieu,cash,'delivery cash');
 const original=s.positions.get(target.id);
 const equity:Position=original?{...original,lots:original.lots.map(l=>({...l}))}:{instrumentId:target.id,quantity:'0',income:'0',realizedPnl:'0',lots:[]};
 const adjustments:BasisAdjustment[]=[];
 if(whole.gt(0)){
   if(equity.corporateLotIds?.has(e.id))throw new Error('Physical delivery lot identity collision');
   const lot:Lot={id:e.id,actionId:r.eventId,acquiredDate:date,quantity:whole.toFixed(),originalQuantity:whole.toFixed(),cost:basis.toFixed(),originalCost:basis.toFixed(),
     accruedCost:'0',originalAccruedCost:'0',acquisitionFees:'0',remainingAcquisitionFees:'0',income:'0'};
   equity.lots.push(lot);equity.quantity=checked(d(equity.quantity).add(whole));
   if(e.id.startsWith('["'))equity.corporateLotIds=new Set(equity.corporateLotIds).add(e.id);
   post('investments',basis,e.id,target.id);r.deliveredLotId=e.id;
   if(targetPooled)for(const row of rebasePool(equity.lots)){
     const change=d(row.newCost).sub(row.oldCost);if(change.isZero())continue;
     adjustments.push({id:JSON.stringify([e.id,row.lot.id,'delivery-pool']),portfolioId:s.portfolioId,instrumentId:target.id,eventId:e.id,lotId:row.lot.id,effectiveDate:date,quantity:row.lot.quantity,
       oldCost:row.oldCost,newCost:row.newCost,adjustment:change.toFixed(),reason:'POOLED_AVERAGE_PURCHASE'});
     row.lot.cost=checked(d(row.newCost));post('investments',change,row.lot.id,target.id);
   }
 }
 post('share_delivery_receivable',basis.neg());post('cash',cash);post('fractional_cash_receivable',cash.neg());
 r.status='DELIVERED';r.deliveryEventId=e.id;r.deliverySourceRef=source;
 const settled=checked(d(s.cash).add(cash)),remaining=checked(d(s.receivable).sub(basis).sub(cash));
 return ()=>{s.cash=settled;s.receivable=remaining;s.positions.set(i.id,p);if(whole.gt(0))s.positions.set(target.id,equity);if(retain)s.basisAdjustments!.push(...adjustments)};
}

function valuedRight(r:BondConversion,prices:Record<string,string>){
 const live=r.status==='PENDING',units=live?d(r.wholeShares):d(),basis=live?d(r.sharesBasis):d();
 let value=d();
 if(units.gt(0)){
   if(!Object.hasOwn(prices,r.targetInstrumentId))throw new Error('Missing pending physical equity mark '+r.targetInstrumentId);
   value=units.mul(positive(prices[r.targetInstrumentId],'share delivery market price',true));
 }
 return {outstandingShares:units.toFixed(),outstandingCash:live?r.cashInLieu:'0',remainingSharesBasis:basis.toFixed(),currentSharesValue:value.toFixed(),unrealizedShareChange:value.sub(basis).toFixed()};
}
export function pendingShareValuation(s:PortfolioState,prices:Record<string,string>){
 let market=d(),basis=d();
 for(const position of s.positions.values())for(const right of position.bondConversions??[]){
   if(right.status!=='PENDING')continue;
   const valued=valuedRight(right,prices);
   market=market.add(valued.currentSharesValue);basis=basis.add(valued.remainingSharesBasis);
 }
 return {market:market.toFixed(),basis:basis.toFixed(),gain:market.sub(basis).toFixed()};
}
export function conversionValues(p:Position,prices:Record<string,string>){
 return p.bondConversions!.map(r=>({...structuredClone(r),...valuedRight(r,prices)}));
}
