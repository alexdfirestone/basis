import {datedEir,datedFlows,datedPV} from './dated-eir.js';
import {D,assertLedgerAmount,captureDecimalEnvironment,nativeDecimalEnvironment,positive,validDate} from './money.js';
import {bondCouponAmount,bondPaymentDates} from '../instruments/bond.js';
import {allocateMoney,type LotAllocation} from './lots.js';
import type {AccountingEvent,EirCohort,Instrument,InstrumentModule,Position} from './types.js';

type Money=InstanceType<typeof D>;
const N=D.clone({precision:80,rounding:D.ROUND_HALF_EVEN});
const days=(a:string,b:string)=>(Date.parse(b)-Date.parse(a))/86400000;
const money=(v:Money)=>{assertLedgerAmount(v,'effective-interest carrying');return v.toFixed()};
export function validateEirTerms(i:Instrument){
  const t=i.effectiveInterest;if(t===undefined)return;
  const dated=datedEir(i);
  const foreign=t?.profile==='DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1',assigned=foreign||t?.profile==='DISCOUNTED_COUPON_ASSIGNMENT_USD_V1';
  if(!t||t.cohortQuantityPolicy!=='HIGH_PRECISION_PROPORTIONAL_COHORTS_V1'||!assigned&&!dated&&t.profile!=='EFFECTIVE_ANNUAL_ACT365F_USD_V1'||t.cashPolicy!=='MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'||Object.keys(t).some(k=>!['profile','cashPolicy','recognitionDates','cohortQuantityPolicy'].includes(k)&&!(assigned&&k==='assignmentDate')&&!(foreign&&k==='recognitionFx'))||
    i.assetClass!=='bond'||i.currency!==(foreign?'GBP':'USD')||i.couponEntitlement||(dated?(!i.schedule||i.schedule.calendar||(i.schedule.businessDayConvention??'UNADJUSTED')!=='UNADJUSTED'||i.dayCount!=='ACT/ACT ICMA'||i.couponFrequency!==2):(i.schedule||i.dayCount!=='ACT/365F'||i.couponFrequency!==1))||
    !new D(i.couponRate!).gt(0)||!Array.isArray(t.recognitionDates))throw new Error('Unsupported effective-interest terms');
  const dates=bondPaymentDates(i);let last=i.issueDate!;
  if(dated&&dates.length>80)throw new Error('Dated EIR cashflow limit exceeded');
  for(const date of dates){if(!dated&&days(last,date)!==365)throw new Error('Effective-interest profile requires regular 365-day annual payments');last=date}
  if(foreign){
    if(!t.recognitionFx||Object.keys(t.recognitionFx).length!==t.recognitionDates.length)throw new Error('Complete GBP recognition FX schedule required');
    for(const date of t.recognitionDates)positive(t.recognitionFx[date],'canonical recognition FX');
  }
  if(assigned){
    validDate(t.assignmentDate??'');
    if(dates.length!==1||t.assignmentDate!<=i.issueDate!||t.assignmentDate!>=i.maturityDate!||
      t.recognitionDates.some(d=>d<t.assignmentDate!)||!t.recognitionDates.includes(t.assignmentDate!))throw new Error('Unsupported final coupon assignment calendar');
  }
  last=i.issueDate!;
  for(const date of t.recognitionDates){validDate(date);if(date<=last||date>i.maturityDate!)throw new Error('Invalid recognition calendar');last=date}
  if(dates.some(d=>!t.recognitionDates.includes(d)))throw new Error('Missing scheduled coupon recognition');
}
function presentValue(flows:EirCohort['flows'],date:string,factor:Money){
  const future=flows.filter(f=>f.date>date);
  if(!future.length)return new N(0);
  // The annual, fixed 365-day grid needs just one fractional power per valuation.
  let value=new N(0);
  for(let k=future.length-1;k>=0;k--)value=value.mul(factor).add(future[k].couponPerUnit).add(future[k].principalPerUnit);
  return value.mul(factor.pow(new N(days(date,future[0].date)).div(365)));
}
// decimal.js clones share D.prototype but retain independent static methods and settings.
const nativeYieldConstructor=captureDecimalEnvironment(N);
const originalDateParse=Date.parse;
type YieldScalars=Pick<EirCohort,'effectiveAnnualYield'|'pvResidual'>;
const yieldsByCatalogue=new WeakMap<ReadonlyMap<string,Instrument>,Map<string,YieldScalars>>();
function solveOriginalYield(flows:EirCohort['flows'],date:string,q:Money,dirty:Money,dated:boolean){
  const pv=(factor:Money)=>dated?datedPV(flows,date,factor):presentValue(flows,date,factor).mul(q);
  let factor=new N(1),residual=pv(factor).sub(dirty);
  if(!residual.isZero()){
    // With only positive cashflows the nearest payment time bounds the root.
    // Bisect the log discount factor to handle both negative and large yields.
    const logBound=new N(dirty).div(pv(factor)).ln().mul(365).div(days(date,flows[0].date));
    let lo=N.min(0,logBound),hi=N.max(0,logBound);
    for(let k=0;k<384;k++){
      const mid=lo.add(hi).div(2);factor=mid.exp();residual=pv(factor).sub(dirty);
      if(residual.abs().lt('1e-45'))break;
      if(residual.gt(0))hi=mid;else lo=mid;
    }
  }
  const y=new N(1).div(factor).sub(1),retained=y.toSignificantDigits(68);
  if(retained.lte(-1))throw new Error('Yield outside representable precision');
  residual=pv(new N(1).div(retained.add(1))).sub(dirty);
  if(residual.abs().gt('1e-24'))throw new Error('Yield does not reproduce acquisition invoice');
  return {retained,residual};
}
export function createEirCohort(i:Instrument,e:AccountingEvent,q:Money,clean:Money,accrued:Money,module:InstrumentModule,catalogue?:ReadonlyMap<string,Instrument>):EirCohort{
  const date=e.settlementDate!,dirty=clean.add(accrued);
  if(!dirty.gt(0))throw new Error('Effective-interest acquisition requires positive dirty invoice');
  const dated=datedEir(i);
  const flows=dated?datedFlows(i,q.toFixed(),date):bondPaymentDates(i).filter(d=>d>date).map(d=>({date:d,couponPerUnit:bondCouponAmount(i,'1',d),principalPerUnit:d===i.maturityDate?i.faceValue??'100':'0'}));
  let key:string|undefined;
  let memo:Map<string,YieldScalars>|undefined;
  if(catalogue&&!dated&&flows.length<=8&&Date.parse===originalDateParse&&nativeDecimalEnvironment()&&nativeYieldConstructor()){
    // Scale affects the absolute convergence threshold. Keep every ordered cashflow and both invoice inputs.
    const encoded=JSON.stringify([date,q.toFixed(),dirty.toFixed(),flows.map(f=>[f.date,f.couponPerUnit,f.principalPerUnit])]);
    if(encoded.length<=4096){
      key=encoded;
      memo=yieldsByCatalogue.get(catalogue);
      if(!memo){memo=new Map();yieldsByCatalogue.set(catalogue,memo)}
    }
  }
  const cached=key===undefined?undefined:memo!.get(key);
  const solved=cached?undefined:solveOriginalYield(flows,date,q,dirty,dated);
  const cohort:EirCohort={acquisitionId:e.id,settlementDate:date,originalQuantity:q.toFixed(),quantity:q.toFixed(),originalClean:clean.toFixed(),originalAccrued:accrued.toFixed(),
    dirtyInvoice:dirty.toFixed(),effectiveAnnualYield:cached?.effectiveAnnualYield??solved!.retained.toFixed(),pvResidual:cached?.pvResidual??solved!.residual.toFixed(),cleanCarrying:clean.toFixed(),lastRecognition:date,flows,movements:[]};
  for(const recognition of i.effectiveInterest!.recognitionDates)if(recognition>date&&i.effectiveInterest!.profile==='EFFECTIVE_ANNUAL_ACT365F_USD_V1')cleanTarget(cohort,i,recognition,module);
  if(!cached&&key!==undefined&&nativeDecimalEnvironment()&&nativeYieldConstructor()&&Date.parse===originalDateParse){
    if(memo!.size>=32)memo!.clear();
    memo!.set(key,{effectiveAnnualYield:cohort.effectiveAnnualYield,pvResidual:cohort.pvResidual});
  }
  return cohort;
}
function cleanTarget(c:EirCohort,i:Instrument,date:string,module:InstrumentModule,unrounded=false):Money{
  const factor=new N(1).div(new N(c.effectiveAnnualYield).add(1));
  const principal=c.flows.find(f=>f.date===date)?.principalPerUnit??'0';
  const dirty=datedEir(i)?datedPV(c.flows,date,factor).div(c.originalQuantity).add(principal).mul(c.quantity):presentValue(c.flows,date,factor).add(principal).mul(c.quantity);
  const target=new D(dirty.toFixed()).sub(new D(module.accruedInterest(i,'1',date)).mul(c.quantity));
  if(target.lt(0))throw new Error('Negative scheduled clean carrying outside supported profile');
  const booked=target.toDecimalPlaces(18);
  assertLedgerAmount(booked,'effective-interest clean target');
  return unrounded?target:booked;
}
export function requireEirRecognition(i:Instrument,p:Position,date:string,inclusive:boolean){
  const due=i.effectiveInterest!.recognitionDates;
  if(p.eirCohorts?.some(c=>new D(c.quantity).gt(0)&&due.some(d=>d>c.lastRecognition&&(d<date||inclusive&&d===date))))
    throw new Error('Missing required effective-interest recognition');
}
export function recognizeEir(i:Instrument,p:Position,e:AccountingEvent,module:InstrumentModule,pooled:boolean){
  const date=e.effectiveDate;
  if(!i.effectiveInterest?.recognitionDates.includes(date)||!p.eirCohorts?.some(c=>new D(c.quantity).gt(0)&&c.lastRecognition<date))
    throw new Error('Invalid or duplicate effective-interest recognition');
  let cumulative=new D(0),booked=new D(0);
  p.eirCohorts=p.eirCohorts.map(c=>{
    const q=new D(c.quantity);if(q.isZero()||c.lastRecognition===date)return c;
    const target=cleanTarget(c,i,date,module,pooled);
    cumulative=cumulative.add(target);
    const next=cumulative.toDecimalPlaces(18),cost=next.sub(booked);booked=next;
    return {...moveEirCohort(c,e,'AMORTIZE',q,cost),lastRecognition:date};
  });
  const byId=new Map(p.eirCohorts.map(c=>[c.acquisitionId,new D(c.cleanCarrying)]));
  const total=[...byId.values()].reduce((sum,v)=>sum.add(v),new D(0));
  return pooled?allocateMoney(total,p.lots.map(l=>new D(l.quantity))):p.lots.map(l=>byId.get(l.id)!);
}
export function moveEirCohort(c:EirCohort,e:AccountingEvent,type:'DISPOSE'|'AMORTIZE'|'ASSIGN',quantity:Money,carrying:Money):EirCohort{
  const nextQuantity=quantity.e < -36 ? quantity.toExponential() : quantity.toFixed(),nextCarrying=money(carrying);
  return {...c,quantity:nextQuantity,cleanCarrying:nextCarrying,movements:[...c.movements,{eventId:e.id,date:e.effectiveDate,type,
    previousQuantity:c.quantity,nextQuantity,previousCarrying:c.cleanCarrying,nextCarrying}]};
}
const Weight=D.clone({precision:160,rounding:D.ROUND_HALF_EVEN});
function pooledRetained(open:EirCohort[],sold:Money,physical:Money){
  const left=new Weight(physical).sub(sold);
  const weights=open.map(c=>new Weight(c.quantity));
  let pivot=0;
  for(let k=1;k<weights.length;k++)if(weights[k].gt(weights[pivot]))pivot=k;
  const next=weights.map(w=>w.mul(left).div(physical));
  const others=next.reduce((sum,v,k)=>k===pivot?sum:sum.add(v),new Weight(0));
  next[pivot]=left.sub(others);
  return next;
}
export function releaseEir(p:Position,e:AccountingEvent,allocations:LotAllocation[],pooled:boolean){
  const all=p.eirCohorts!,open=all.filter(c=>new D(c.quantity).gt(0));
  const sold=allocations.reduce((n,a)=>n.add(a.quantity),new D(0));
  if(!pooled){
    const selected=new Map(allocations.map(a=>[a.lot.id,a]));
    p.eirCohorts=all.map(c=>{const a=selected.get(c.acquisitionId);return a?moveEirCohort(c,e,'DISPOSE',new D(c.quantity).sub(a.quantity),new D(c.cleanCarrying).sub(a.cost)):c});return;
  }
  const physical=p.lots.reduce((sum,l)=>sum.add(l.quantity),new D(0));
  const retained=pooledRetained(open,sold,physical);
  const weights=retained.map((qty,k)=>qty.mul(open[k].cleanCarrying).div(open[k].quantity));
  const total=all.reduce((n,c)=>n.add(c.cleanCarrying),new D(0)).sub(allocations.reduce((n,a)=>n.add(a.cost),new D(0)));
  const costs=total.isZero()?retained.map(()=>new D(0)):allocateMoney(total,weights);
  const changes=new Map(open.map((c,k)=>[c.acquisitionId,moveEirCohort(c,e,'DISPOSE',retained[k],costs[k])]));
  p.eirCohorts=all.map(c=>changes.get(c.acquisitionId)??c);
}
export function checkEirCashflows(i:Instrument,q:Money){
  const coupon=q.mul(positive(i.faceValue??'100','face')).mul(i.couponRate!);
  if(coupon.decimalPlaces()>2||q.mul(i.faceValue??'100').decimalPlaces()>2)throw new Error('Effective-interest contractual cashflows must be cent-representable');
}

export function discountedLeg(c:EirCohort,amount:Money,date:string,maturity:string,unrounded=false){
  const growth=new N(c.effectiveAnnualYield).add(1).pow(new N(days(date,maturity)).div(365));
  if(unrounded)return amount.div(growth);
  return new D(new N(amount).div(growth).toFixed()).toDecimalPlaces(18);
}
