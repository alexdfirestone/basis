import {D,assertLedgerAmount,positive} from './money.js';
import {allocateMoney,type LotAllocation} from './lots.js';
import {discountedLeg,moveEirCohort} from './bond-eir.js';
import {bondCouponAmount} from '../instruments/bond.js';
import {securityEventRate} from './coupon-events.js';
import {currencyBook} from './term-contracts.js';
import type {AccountingEvent,BasisAdjustment,EirClaim,EirCohort,Instrument,InstrumentModule,Lot,LotIncome,PortfolioState,Position,ReportRow} from './types.js';
type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string)=>void;
const money=(v:Money)=>{assertLedgerAmount(v,'discounted coupon amount');return v.toFixed()};
// Round a pooled schedule in acquisition order. Each posting is the change in
// the rounded cumulative boundary, including for signed amortization.
function recognitionRounder(pooled:boolean){
 if(!pooled)return (amount:Money)=>amount.toDecimalPlaces(18);
 let cumulative=new D(0),booked=new D(0);
 return (amount:Money)=>{
  cumulative=cumulative.add(amount);
  const boundary=cumulative.toDecimalPlaces(18),posting=boundary.sub(booked);
  booked=boundary;
  return posting;
 };
}
export const assignedProfile=(i:Instrument)=>i.effectiveInterest?.profile==='DISCOUNTED_COUPON_ASSIGNMENT_USD_V1'||i.effectiveInterest?.profile==='DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1';
export function assignmentAccrued(i:Instrument,p:Position,qty:string,date:string,module:InstrumentModule){
 const gross=new D(module.accruedInterest(i,qty,date));
 return p.eirAssignment&&date<i.maturityDate!?gross.sub(bondCouponAmount(i,qty,i.maturityDate!)):gross;
}
export function checkAssignment(i:Instrument,p:Position,date:string,inclusive:boolean){
 const terms=i.effectiveInterest!,a=p.eirAssignment;
 if(!p.eirCohorts?.length)return;
 if(!a){if(date>terms.assignmentDate!||inclusive&&date===terms.assignmentDate!)throw new Error('Missing discounted coupon assignment');return}
 if(terms.recognitionDates.some(d=>d>a.lastRecognition&&(d<date||inclusive&&d===date)))throw new Error('Missing discounted claim recognition');
 if((date>i.maturityDate!||inclusive&&date===i.maturityDate)&&new D(p.quantity).gt(0)&&!a.rollEventId)throw new Error('Missing assigned security carry roll');
}
export function planAssignedCoupon(state:PortfolioState,e:AccountingEvent,i:Instrument,module:InstrumentModule,instruments:Map<string,Instrument>,post:Post,retain:boolean,pooled:boolean){
 const old=state.positions.get(i.id),t=i.effectiveInterest!;
 if(!assignedProfile(i)||!old?.eirCohorts?.length)throw new Error('Discounted claim requires a cum acquisition');
 const p:Position={...old,lots:old.lots.map(l=>({...l})),eirCohorts:old.eirCohorts.map(c=>({...c})),
   ...(old.eirAssignment?{eirAssignment:{...old.eirAssignment,claims:old.eirAssignment.claims.map(c=>({...c}))}}:{})};
 const date=e.effectiveDate,maturity=i.maturityDate!,fx=securityEventRate(i.currency,e);
 const base=(local:Money,rate=fx)=>local.mul(rate).toDecimalPlaces(18);
 if(t.recognitionFx&&e.type!=='BOND_EIR_CLAIM_PAYMENT'&&!fx.eq(t.recognitionFx[date]??0))throw new Error('Incorrect canonical GBP recognition FX');
 const cash=currencyBook(state,instruments,post);
 let gain=new D(0),income=new D(state.income),receivable=new D(state.receivable),purchased=new D(state.purchasedAccrued??0),adjustment=new D(state.signedAccrualAdjustment??0);
 const rows:LotIncome[]=[],basisRows:BasisAdjustment[]=[];
 checkAssignment(i,p,date,false);
 function recognize(id:string,qty:string,local:Money,value:Money,type:LotIncome['type'],account:string){
  income=income.add(value);p.income=money(new D(p.income).add(value));p.localIncome=money(new D(p.localIncome??0).add(local));
  const l=p.lots.find(l=>l.id===id);if(l){l.income=money(new D(l.income??0).add(value));l.localIncome=money(new D(l.localIncome??0).add(local))}
  post(account,value.neg(),id);
  if(retain)rows.push({id:JSON.stringify([e.id,id,type]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:id,eventId:e.id,effectiveDate:date,type,quantity:qty,
   currency:i.currency,baseCurrency:'USD',fxRate:fx.toFixed(),grossAmount:'0',localGrossAmount:'0',recoveredAccrued:'0',localRecoveredAccrued:'0',earnedIncome:value.toFixed(),localEarnedIncome:local.toFixed()});
 }
 function clean(l:Lot,next:Money,nextBase:Money,reason:BasisAdjustment['reason']){
  const prev=l.cost,localPrev=l.localCost!,diff=nextBase.sub(prev);l.cost=money(nextBase);l.localCost=money(next);l.adjustedBasis=true;
  post('investments',diff,l.id);
  if(retain)basisRows.push({id:JSON.stringify([e.id,l.id,reason]),eventId:e.id,portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,effectiveDate:date,quantity:l.quantity,
   oldCost:prev,newCost:l.cost,adjustment:diff.toFixed(),reason,currency:i.currency,localOldCost:localPrev,localNewCost:l.localCost,localAdjustment:next.sub(localPrev).toFixed()});
  return diff;
 }
 function allocateClean(reason:BasisAdjustment['reason'],amortize:boolean){
  if(!p.lots.length)return;
  const byId=new Map(p.eirCohorts!.map(c=>[c.acquisitionId,new D(c.cleanCarrying)]));
  const amounts=pooled?allocateMoney([...byId.values()].reduce((a,b)=>a.add(b),new D(0)),p.lots.map(l=>new D(l.quantity))):p.lots.map(l=>byId.get(l.id)!);
  const baseById=new Map(p.eirCohorts!.map(c=>[c.acquisitionId,new D(c.baseCleanCarrying!)]));
  const book=pooled?allocateMoney([...baseById.values()].reduce((a,b)=>a.add(b),new D(0)),p.lots.map(l=>new D(l.quantity))):p.lots.map(l=>baseById.get(l.id)!);
  for(const [k,l] of p.lots.entries()){const local=amounts[k].sub(l.localCost!),change=clean(l,amounts[k],book[k],reason);if(amortize)recognize(l.id,l.quantity,local,change,'BOND_AMORTIZATION','amortization_income')}
 }
 if(e.type==='BOND_EIR_DETACH'){
  if(date!==t.assignmentDate||p.eirAssignment||[...state.pendingTrades.values()].some(x=>x.instrumentId===i.id))throw new Error('Assignment requires completed cum settlement');
  const claims:EirClaim[]=[];
  p.eirCohorts=p.eirCohorts!.map(c=>{
   const face=new D(bondCouponAmount(i,c.quantity,maturity)),pv=discountedLeg(c,face,date,maturity),contra=pv.sub(face);
   const historical=new D(c.acquisitionFx??1),grossBase=base(face,historical),netBase=base(pv,historical),contraBase=netBase.sub(grossBase);
   claims.push({currency:i.currency,acquisitionFx:historical.toFixed(),acquisitionId:c.acquisitionId,originalQuantity:c.quantity,nominal:money(face),originalContra:money(contra),originalNet:money(pv),remainingNet:money(pv),
    annualYield:c.effectiveAnnualYield,nominalBase:money(grossBase),originalContraBase:money(contraBase),originalNetBase:money(netBase),remainingBase:money(netBase)});
   receivable=receivable.add(netBase);post('issuer_coupon_receivable',grossBase,c.acquisitionId);post('coupon_claim_discount_contra',contraBase,c.acquisitionId);
   const changed=moveEirCohort(c,e,'ASSIGN',new D(c.quantity),new D(c.cleanCarrying).sub(contra));
   return withHistoricalBase(changed,c,new D(c.baseCleanCarrying??c.cleanCarrying).sub(contraBase),historical);
  });
  allocateClean('EIR_CLAIM_ALLOCATION',false);
  const grossBase=claims.reduce((sum,c)=>sum.add(c.nominalBase),new D(0));
  const faceBasis=pooled?allocateMoney(grossBase,p.lots.map(l=>new D(l.quantity))):p.lots.map(l=>new D(claims.find(c=>c.acquisitionId===l.id)!.nominalBase));
  for(const [k,l] of p.lots.entries()){
   const face=new D(bondCouponAmount(i,l.quantity,maturity));
   l.signedAccrualCarry=money(new D(l.signedAccrualCarry!).sub(faceBasis[k]));l.localSignedAccrualCarry=money(new D(l.localSignedAccrualCarry!).sub(face));adjustment=adjustment.sub(faceBasis[k]);post('signed_accrual_carrying',faceBasis[k].neg(),l.id);
  }
  p.eirAssignment={eventId:e.id,date,lastRecognition:date,claims};
 }else{
  const a=p.eirAssignment;if(!a)throw new Error('No discounted coupon assignment');
  if(e.type==='BOND_AMORTIZE'){
   if(date<=a.lastRecognition||!t.recognitionDates.includes(date))throw new Error('Invalid discounted recognition date');
   const bookTarget=recognitionRounder(pooled),bookBaseChange=recognitionRounder(pooled);
   p.eirCohorts=p.eirCohorts!.map(c=>{
    if(new D(c.quantity).isZero())return c;
    const q=new D(c.quantity),principal=discountedLeg(c,q.mul(i.faceValue??'100'),date,maturity,pooled);
    const target=bookTarget(principal.sub(assignmentAccrued(i,p,'1',date,module).mul(q)));
    const changed=moveEirCohort(c,e,'AMORTIZE',q,target);
    const nextBase=new D(c.baseCleanCarrying!).add(bookBaseChange(target.sub(c.cleanCarrying).mul(fx)));
    return {...withHistoricalBase(changed,c,nextBase,fx),lastRecognition:date};
   });
   allocateClean('BOND_AMORTIZATION',true);
   for(const [k,c] of a.claims.entries()){
    const next=discountedLeg(p.eirCohorts![k],new D(c.nominal),date,maturity),delta=next.sub(c.remainingNet);
    const deltaBase=base(delta);c.remainingNet=money(next);c.remainingBase=money(new D(c.remainingBase).add(deltaBase));receivable=receivable.add(deltaBase);
    post('coupon_claim_discount_contra',deltaBase,c.acquisitionId);recognize(c.acquisitionId,c.originalQuantity,delta,deltaBase,'EIR_CLAIM_ACCRETION','claim_accretion_income');
   }
   a.lastRecognition=date;
  }else if(e.type==='BOND_EIR_ROLL'){
   if(date!==maturity||a.lastRecognition!==date||a.rollEventId||!p.lots.length)throw new Error('Invalid assigned security roll');
   for(const l of p.lots){
    const carry=new D(l.signedAccrualCarry!),orig=new D(l.accruedCost!);
    adjustment=adjustment.add(orig).sub(carry);purchased=purchased.sub(orig);post('signed_accrual_carrying',carry.neg(),l.id);
    const local=new D(l.localSignedAccrualCarry!).neg(),earned=base(local),recovery=carry.neg().sub(earned);
    gain=gain.add(recovery);p.realizedPnl=money(new D(p.realizedPnl).add(recovery));p.securityFxRealized=money(new D(p.securityFxRealized??0).add(recovery));
    post('realized_accrual_fx',recovery.neg(),l.id);recognize(l.id,l.quantity,local,earned,'EIR_SECURITY_ROLL','income');l.signedAccrualCarry=l.localSignedAccrualCarry=l.accruedCost=l.localAccruedCost='0';
   }
   a.rollEventId=e.id;
  }else if(e.type==='BOND_EIR_CLAIM_PAYMENT'){
   if(date<maturity||a.lastRecognition!==maturity||a.paymentEventId)throw new Error('Invalid discounted claim receipt');
   const face=a.claims.reduce((n,c)=>n.add(c.nominal),new D(0));if(!positive(e.amount,'confirmed claim cash').eq(face))throw new Error('Wrong discounted claim cash');
   cash.move(i.currency,face,base(face),true);
   const proceeds=allocateMoney(base(face),a.claims.map(c=>new D(c.nominal)));
   for(const [k,c] of a.claims.entries()){
    const carrying=new D(c.remainingBase),realized=proceeds[k].sub(carrying);receivable=receivable.sub(carrying);gain=gain.add(realized);
    const grossBase=new D(c.nominalBase),contraBase=carrying.sub(grossBase);
    post('issuer_coupon_receivable',grossBase.neg(),c.acquisitionId);post('coupon_claim_discount_contra',contraBase.neg(),c.acquisitionId);post('realized_coupon_claim_fx',realized.neg(),c.acquisitionId);
    c.paymentFx=fx.toFixed();c.claimRealizedFx=money(realized);c.remainingBase=c.remainingNet='0';
   }
   a.paymentEventId=e.id;
  }else throw new Error('Unknown assigned coupon event');
 }
 const changes={receivable:money(receivable),income:money(income),purchasedAccrued:money(purchased),signedAccrualAdjustment:money(adjustment)};
 const commit=cash.commitPlan(gain);return ()=>{commit();Object.assign(state,changes);state.positions.set(i.id,p);state.hasAssignedEir=true;
  if(retain){state.lotIncome!.push(...rows);state.basisAdjustments!.push(...basisRows)}};
}
export function discountedClaims(state:PortfolioState,prices:Record<string,string>){
 const rows:NonNullable<ReportRow['discountedCouponClaims']>=[];let gain=new D(0);
 for(const p of state.positions.values()){
  const a=p.eirAssignment;if(!a)continue;
  const paid=!!a.paymentEventId,mark=paid?new D(0):positive(prices['CLAIM:'+p.instrumentId],'discounted claim market mark',true);
  const total=mark.mul(a.claims.reduce((sum,c)=>sum.add(c.originalQuantity),new D(0))).toDecimalPlaces(18);
  const allocated=allocateMoney(total,a.claims.map(c=>new D(c.originalQuantity)));
  const currency=a.claims[0].currency,fx=paid||currency==='USD'?new D(1):positive(prices['FX:'+currency],'discounted claim FX mark');
  const translated=allocateMoney(total.mul(fx).toDecimalPlaces(18),a.claims.map(c=>new D(c.originalQuantity)));
  for(const [k,c] of a.claims.entries()){
   const market=allocated[k],bookMarket=translated[k],priceGain=market.sub(c.remainingNet),priceBase=priceGain.mul(fx).toDecimalPlaces(18),unrealized=bookMarket.sub(c.remainingBase);gain=gain.add(unrealized);
   rows.push({...c,instrumentId:p.instrumentId,detachmentId:a.eventId,paid,status:paid?'PAID':'OPEN',currentContra:paid?'0':new D(c.remainingNet).sub(c.nominal).toFixed(),localMarket:market.toFixed(),baseMarket:bookMarket.toFixed(),localPriceGain:priceGain.toFixed(),priceGainBase:priceBase.toFixed(),claimFxUnrealized:unrealized.sub(priceBase).toFixed(),unrealized:unrealized.toFixed()});
  }
 }
 return {rows,gain};
}

function withHistoricalBase(changed:EirCohort,prior:EirCohort,next:Money,fx:Money):EirCohort{
 const tail=changed.movements.at(-1)!;
 return {...changed,baseCleanCarrying:money(next),movements:[...changed.movements.slice(0,-1),{...tail,previousBaseCarrying:prior.baseCleanCarrying??prior.cleanCarrying,nextBaseCarrying:money(next),recognitionFx:fx.toFixed()}]};
}
export function releaseAssignedBase(prior:EirCohort[],next:EirCohort[],allocations:LotAllocation[],pooled:boolean){
 const open=prior.filter(c=>new D(c.quantity).gt(0)),nextById=new Map(next.map(c=>[c.acquisitionId,c]));
 const sold=new Map(allocations.map(a=>[a.lot.id,a.cost]));
 const total=open.reduce((sum,c)=>sum.add(c.baseCleanCarrying!),new D(0)).sub(allocations.reduce((sum,a)=>sum.add(a.cost),new D(0)));
 const weights=open.map(c=>new D(c.baseCleanCarrying!).mul(nextById.get(c.acquisitionId)!.quantity).div(c.quantity));
 const basis=pooled?(total.isZero()?open.map(()=>new D(0)):allocateMoney(total,weights)):open.map(c=>new D(c.baseCleanCarrying!).sub(sold.get(c.acquisitionId)??0));
 for(const [k,c] of open.entries()){
  const updated=nextById.get(c.acquisitionId)!;
  if(updated===c)continue;
  const tail=updated.movements.at(-1)!;
  updated.baseCleanCarrying=money(basis[k]);updated.movements=[...updated.movements.slice(0,-1),{...tail,previousBaseCarrying:c.baseCleanCarrying,nextBaseCarrying:updated.baseCleanCarrying}];
 }
}
