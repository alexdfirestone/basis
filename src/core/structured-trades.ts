import { structuredValue } from './structured-principal.js';
import { D, assertLedgerAmount, positive } from './money.js';
import { planDisposal, allocateMoney } from './lots.js';
import { rebasePool, pooledSaleCost } from './pooling.js';
import { structuredMoney } from '../instruments/structured.js';
import type { AccountingEvent, BasisAdjustment, DisposalMethod, Instrument, LotDisposal, PortfolioState, Position } from './types.js';

type N=InstanceType<typeof D>;
export type StructuredPost=(account:string,amount:N,lotId?:string)=>void;
export function checkedAmount(n:N,label:string){assertLedgerAmount(n,label);return n.toFixed();}
export function allocateCents(total:N,weights:N[]):N[] {
  const sum=weights.reduce((s,q)=>s.add(q),new D(0));let cumulative=new D(0),paid=new D(0);
  return weights.map(q=>{
    cumulative=cumulative.add(q);const boundary=total.mul(cumulative).div(sum).toDP(2),amount=boundary.sub(paid);paid=boundary;return amount;
  });
}
/** Record pool cost changes after a settled acquisition or the attribution of a native average-cost sale. */
export function structuredBasisRow(e:AccountingEvent,p:Position,lotId:string,quantity:string,oldCost:string,newCost:string,reason:BasisAdjustment['reason']):BasisAdjustment {
  return {id:JSON.stringify([e.id,p.instrumentId,lotId,'basis']),eventId:e.id,portfolioId:e.portfolioId,instrumentId:p.instrumentId,lotId,effectiveDate:e.effectiveDate,
    quantity,oldCost,newCost,adjustment:new D(newCost).sub(oldCost).toFixed(),reason};
}
export function planStructuredTrade(s:PortfolioState,p:Position,e:AccountingEvent,i:Instrument,pooled:boolean,method:DisposalMethod,post:StructuredPost,retain:boolean) {
  const t=i.structuredTerms??i.absTerms!,book=p.structured!,date=e.effectiveDate,buy=e.type==='STRUCTURED_BUY';
  const q=positive(e.quantity,'original face'),quote=positive(e.price,'settled clean price',true),fee=structuredMoney(e.fee??'0','trade fee',true);
  if(!positive(e.settlementAccrued,'settled ex-claim accrued',true).isZero())throw new Error('Positive accrued transfer requires separate entitlement contract');
  const boundary=t.openingDate===date||book.periods.some(r=>r.receipt?.date===date);
  if(!boundary||!new D(book.absBalance??book.factor).gt(0)||t.periods.some(period=>period.recordDate<=date&&!book.periods.some(r=>r.periodId===period.periodId&&r.receipt)))
    throw new Error('Trade outside zero-accrual settled boundary or within an entitlement gap');
  const gross=structuredValue(i,p,q.toFixed(),quote.toFixed()).toDP(2);
  const cashFlow=buy?gross.add(fee).neg():gross.sub(fee);
  if(!buy&&cashFlow.lt(0)||!structuredMoney(e.confirmedCash,'settled net cash',true).eq(cashFlow.abs()))throw new Error('Invalid net structured settlement');
  const cash=new D(s.cash).add(cashFlow);if(cash.lt(0))throw new Error('Insufficient cash for structured settlement');
  const newCash=checkedAmount(cash,'cash'),newFees=checkedAmount(new D(s.fees).add(fee),'fees');
  const basis:BasisAdjustment[]=[],disposals:LotDisposal[]=[];
  let gain=new D(0);
  if(buy) {
    const quantity=new D(p.quantity).add(q);if(quantity.gt(t.originalIssueFace))throw new Error('Holding exceeds full issue face');
    p.quantity=checkedAmount(quantity,'original face');
    p.lots.push({id:e.id,acquiredDate:date,quantity:q.toFixed(),originalQuantity:q.toFixed(),cost:gross.toFixed(),originalCost:gross.toFixed(),
      acquisitionFees:fee.toFixed(),remainingAcquisitionFees:fee.toFixed(),income:'0'});
    post('investments',gross,e.id);
    if(pooled)for(const r of rebasePool(p.lots)){
      if(r.oldCost!==r.newCost){const b=structuredBasisRow(e,p,r.lot.id,r.lot.quantity,r.oldCost,r.newCost,'POOLED_AVERAGE_PURCHASE');basis.push(b);post('investments',new D(b.adjustment),r.lot.id);}
      r.lot.cost=r.newCost;r.lot.adjustedBasis=true;
    }
  }else{
    if(pooled&&(e.lotSelections!==undefined||e.disposalMethod!==undefined))throw new Error('Pooled sale cannot elect an individual lot selector');
    const parts=planDisposal(p,q,pooled?'FIFO':e.disposalMethod??method,e.lotSelections),weights=parts.map(r=>r.quantity);
    const proceeds=allocateCents(gross,weights),fees=allocateCents(fee,weights);
    const total=p.lots.reduce((a,l)=>a.add(l.cost),new D(0)),before=pooled?p.lots.map(l=>({...l})):undefined;
    const poolCost=pooled?new D(pooledSaleCost(p.lots,q.toFixed())):undefined,costs=poolCost?allocateMoney(poolCost,weights):parts.map(r=>r.cost);
    const retired=new Map<string,N>();
    for(const [k,r] of parts.entries()){
      const l=r.lot,cost=costs[k],pnl=proceeds[k].sub(cost);gain=gain.add(pnl);retired.set(l.id,cost);
      if(retain)disposals.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,buyEventId:l.id,saleEventId:e.id,acquiredDate:l.acquiredDate,
        disposedDate:date,method:pooled?'POOLED_AVERAGE':e.disposalMethod??method,quantity:r.quantity.toFixed(),originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:'0',
        originalAcquisitionFees:l.acquisitionFees!,cost:cost.toFixed(),proceeds:proceeds[k].toFixed(),accruedCost:'0',accruedProceeds:'0',realizedPnl:pnl.toFixed(),
        fees:fees[k].toFixed(),earnedInterest:'0',acquisitionFees:r.acquisitionFees.toFixed()});
      l.quantity=new D(l.quantity).sub(r.quantity).toFixed();l.cost=new D(l.cost).sub(r.cost).toFixed();l.remainingAcquisitionFees=new D(l.remainingAcquisitionFees!).sub(r.acquisitionFees).toFixed();
      post('investments',cost.neg(),l.id);post('realized_pnl',pnl.neg(),l.id);
    }
    if(before&&poolCost){
      const after=new Map<string,string>();
      for(const r of rebasePool(p.lots,total.sub(poolCost))){r.lot.cost=r.newCost;r.lot.adjustedBasis=true;after.set(r.lot.id,r.newCost);}
      for(const old of before){
        const adjusted=new D(after.get(old.id)??0).add(retired.get(old.id)??0);
        if(adjusted.eq(old.cost))continue;
        const b=structuredBasisRow(e,p,old.id,old.quantity,old.cost,adjusted.toFixed(),'POOLED_AVERAGE_DISPOSAL');basis.push(b);post('investments',new D(b.adjustment),old.id);
      }
    }
    p.quantity=new D(p.quantity).sub(q).toFixed();p.lots=p.lots.filter(l=>new D(l.quantity).gt(0));
  }
  post('cash',cashFlow);post('fees',fee);
  const realized=checkedAmount(new D(s.realizedPnl).add(gain),'realized P&L');p.realizedPnl=checkedAmount(new D(p.realizedPnl).add(gain),'position realized P&L');
  return ()=>{s.positions.set(i.id,p);s.cash=newCash;s.fees=newFees;s.realizedPnl=realized;if(retain){for(const b of basis)s.basisAdjustments!.push(b);for(const d of disposals)s.disposals!.push(d);}};
}
