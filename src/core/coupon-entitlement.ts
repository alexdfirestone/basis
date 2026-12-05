import { D, positive, validDate } from './money.js';
import { bondCouponAmount, bondPaymentDates, couponSchedule, regularActualCoupon } from '../instruments/bond.js';
import type { Instrument, PortfolioState, Position } from './types.js';

export interface CouponEntitlementTerms {
  cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1';
  profile:'UK_GILT_SETTLED_NOMINAL'|'SETTLED_CUM_THROUGH_EX_DATE_NOMINAL'|'SETTLED_REGISTER_GROSS_PASS_THROUGH_V1';
  periodStart:string; periodEnd:string; exDate:string; detachDate:string; paymentDate:string; couponPerUnit:string;
}
export function validateEntitlement(i:Instrument) {
  const t=i.couponEntitlement;
  if(t===undefined)return;
  if(!t||i.assetClass!=='bond'||!['UK_GILT_SETTLED_NOMINAL','SETTLED_CUM_THROUGH_EX_DATE_NOMINAL','SETTLED_REGISTER_GROSS_PASS_THROUGH_V1'].includes(t.profile)||
     t.profile==='UK_GILT_SETTLED_NOMINAL'&&i.currency!=='GBP')throw new Error('Unsupported clean-cost coupon profile');
  if(t.cashPolicy!=='MINOR_UNIT_COMPONENTS_HALF_EVEN_V1')throw new Error('Unsupported or missing coupon cash policy');
  for(const key of Object.keys(t))if(!['cashPolicy','profile','periodStart','periodEnd','exDate','detachDate','paymentDate','couponPerUnit'].includes(key))throw new Error('Unsupported entitlement term '+key);
  for(const d of [t.periodStart,t.periodEnd,t.exDate,t.detachDate,t.paymentDate])validDate(d);
  if(t.profile==='UK_GILT_SETTLED_NOMINAL'&&t.periodEnd===i.maturityDate)
    throw new Error('UK gilt final coupon requires principal entitlement support');
  if(t.periodEnd===i.maturityDate)throw new Error('Generic coupon profile supports interim periods only');
  const dates=couponSchedule(i),index=dates.indexOf(t.periodStart);
  if(!regularActualCoupon(i,t.periodStart)||index<0||dates[index+1]!==t.periodEnd||bondPaymentDates(i)[index]!==t.paymentDate||
     t.exDate<t.periodStart||t.detachDate>=t.periodEnd||Date.parse(t.detachDate)-Date.parse(t.exDate)!==86400000||
     t.paymentDate<t.periodEnd)throw new Error('Coupon profile requires a complete matching period and explicit ex-date close');
  const amount=positive(t.couponPerUnit,'coupon per unit');
  if(!amount.eq(bondCouponAmount(i,'1',t.paymentDate)))throw new Error('Coupon per unit does not match bond schedule');
}
export function inCouponPeriod(t:CouponEntitlementTerms,date:string){return t.periodStart<=date&&date<t.periodEnd;}
export function grossCoupon(t:CouponEntitlementTerms,quantity:string,date:string){
  return new D(quantity).mul(t.couponPerUnit).mul(Date.parse(date)-Date.parse(t.periodStart)).div(Date.parse(t.periodEnd)-Date.parse(t.periodStart));
}
export function signedCoupon(t:CouponEntitlementTerms,quantity:string,date:string){
  const gross=grossCoupon(t,quantity,date);
  return date<=t.exDate?gross:gross.sub(new D(quantity).mul(t.couponPerUnit));
}
/** Ex-only buyers require no empty prior register; a prior cum holding cannot
 * trade away the evidence that it was entitled before registering/detaching. */
export function checkCouponPhase(i:Instrument,p:Position,date:string,inclusive:boolean) {
  const t=i.couponEntitlement;
  if(!t)return;
  const state=p.couponState;
  if((date>t.exDate||inclusive&&date===t.exDate)&&!state?.registerEventId&&(p.bondTransfer||p.lots.some(l=>l.acquiredDate<=t.exDate&&new D(l.quantity).gt(0))))
    throw new Error('Missing coupon registration for '+i.id);
  if((date>t.detachDate||inclusive&&date===t.detachDate)&&state?.registerEventId&&!state.detachEventId)
    throw new Error('Missing coupon detachment for '+i.id);
  if((date>t.periodEnd||inclusive&&date===t.periodEnd)&&!state?.rollEventId&&p.lots.some(l=>l.acquiredDate<t.periodEnd&&new D(l.quantity).gt(0)))
    throw new Error('Missing coupon roll for '+i.id);
}
export function pendingEntitlementTrade(state:PortfolioState,instrumentId:string){
  return [...state.pendingTrades.values()].some(trade=>trade.instrumentId===instrumentId);
}
