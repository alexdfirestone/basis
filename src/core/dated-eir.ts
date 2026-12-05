import {D,assertLedgerAmount} from './money.js';
import {dayCountRatio} from './day-count.js';
import {bondPeriods,bondCouponAmount} from '../instruments/bond.js';
import type {Instrument,EirCohort} from './types.js';
export const datedEir=(i:Instrument)=>i.effectiveInterest?.profile==='EFFECTIVE_ANNUAL_ACT365F_SEMIANNUAL_ICMA_USD_V1';
const P=D.clone({precision:96,rounding:D.ROUND_HALF_EVEN});
function unsignedRatio(value:string){
 const [whole,frac='']=value.split('.');
 return {coefficient:BigInt(whole+frac),scale:10n**BigInt(frac.length)};
}
function exactCash(n:bigint,d:bigint){
 if(n*100n%d)throw new Error('Dated EIR contractual cashflows must be exact cents per physical allocation');
 const amount=new D((n*100n/d).toString()).div(100);assertLedgerAmount(amount,'dated contractual cash');
 return amount.toFixed();
}
export function datedFlows(i:Instrument,q:string,date:string):EirCohort['flows']{
 const qty=unsignedRatio(q),face=unsignedRatio(i.faceValue??'100'),rate=unsignedRatio(i.couponRate!);
 const n=qty.coefficient*face.coefficient,d=qty.scale*face.scale,principal=exactCash(n,d);
 return bondPeriods(i).filter(p=>p.paymentDate>date).map(p=>{
  const ratio=dayCountRatio(p.accrualStart,p.accrualEnd,'ACT/ACT ICMA',{frequency:2,referencePeriods:p.referencePeriods});
  const coupon=exactCash(n*rate.coefficient*ratio.numerator,d*rate.scale*ratio.denominator);
  const last=p.paymentDate===i.maturityDate;
  return {date:p.paymentDate,couponPerUnit:bondCouponAmount(i,'1',p.paymentDate),principalPerUnit:last?i.faceValue??'100':'0',
   originalCouponAmount:coupon,originalPrincipalAmount:last?principal:'0'};
 });
}
export function datedPV(flows:EirCohort['flows'],date:string,factor:InstanceType<typeof D>){
 let result=new P(0);
 for(const flow of flows){
  if(flow.date<=date)continue;
  const years=new P((Date.parse(flow.date)-Date.parse(date))/86400000).div(365);
  result=result.add(new P(flow.originalCouponAmount!).add(flow.originalPrincipalAmount!).mul(new P(factor).pow(years)));
 }
 return result;
}
