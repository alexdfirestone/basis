import { D } from './money.js';
import { allocateMoney, planDisposal } from './lots.js';
import { pooledSaleCost, rebasePool } from './pooling.js';
import { loanMoney } from '../instruments/loan.js';
import type { AccountingEvent, BasisAdjustment, DisposalMethod, LotDisposal, Position } from './types.js';

export type LoanPost=(account:string,signed:InstanceType<typeof D>,lotId?:string)=>void;

/** Plans a par repayment or zero-consideration charge-off on a caller-owned staged position. */
export function removeLoanPrincipal(p:Position,e:AccountingEvent,pooled:boolean,method:DisposalMethod,post:LoanPost) {
  const q=loanMoney(e.quantity,'principal removed'),chargeOff=e.type==='LOAN_CHARGE_OFF';
  if(q.gt(p.quantity)||pooled&&(e.disposalMethod!==undefined||e.lotSelections!==undefined))throw new Error('Invalid loan principal selection');
  for(const s of e.lotSelections??[])loanMoney(s.quantity,'selected principal');
  const parts=planDisposal(p,q,method,e.lotSelections);
  const before=pooled?p.lots.map(l=>({...l})):undefined;
  const total=pooled?p.lots.reduce((s,l)=>s.add(l.cost),new D(0)):undefined;
  const removed=pooled?new D(pooledSaleCost(p.lots,q.toFixed())):undefined;
  const chargedCosts=removed?allocateMoney(removed,parts.map(x=>x.quantity)):parts.map(x=>x.cost);
  let gain=new D(0);
  const rows:LotDisposal[]=[],basis:BasisAdjustment[]=[],charged=new Map<string,InstanceType<typeof D>>();
  for(let n=0;n<parts.length;n++){
    const {lot,quantity,cost}=parts[n],bookCost=chargedCosts[n],proceeds=chargeOff?new D(0):quantity,pnl=proceeds.sub(bookCost);
    gain=gain.add(pnl);
    lot.quantity=new D(lot.quantity).sub(quantity).toFixed();lot.cost=new D(lot.cost).sub(cost).toFixed();
    post('investments',bookCost.neg(),lot.id);post(chargeOff?'loan_credit_loss':'realized_pnl',pnl.neg(),lot.id);
    if(pooled)charged.set(lot.id,bookCost);
    rows.push({id:JSON.stringify([e.id,lot.id]),portfolioId:e.portfolioId,instrumentId:p.instrumentId,lotId:lot.id,buyEventId:lot.id,saleEventId:e.id,
      acquiredDate:lot.acquiredDate,disposedDate:e.effectiveDate,method:pooled?'POOLED_AVERAGE':method,quantity:quantity.toFixed(),originalQuantity:lot.originalQuantity!,
      originalCost:lot.originalCost!,...(lot.exchangeLineage?{exchangeLineage:{...lot.exchangeLineage}}:{}),originalAccruedCost:'0',originalAcquisitionFees:'0',cost:bookCost.toFixed(),proceeds:proceeds.toFixed(),accruedCost:'0',
      accruedProceeds:'0',realizedPnl:pnl.toFixed(),fees:'0',earnedInterest:'0',acquisitionFees:'0',...(chargeOff?{creditAction:'CHARGE_OFF' as const}:{})});
  }
  p.quantity=new D(p.quantity).sub(q).toFixed();
  if(before&&total&&removed){
    const remaining=new Map<string,string>();
    for(const row of rebasePool(p.lots,total.sub(removed))){row.lot.cost=row.newCost;remaining.set(row.lot.id,row.newCost);}
    for(const old of before){
      const newCost=new D(remaining.get(old.id)??0).add(charged.get(old.id)??0),adjustment=newCost.sub(old.cost);
      if(adjustment.isZero())continue;
      post('investments',adjustment,old.id);
      basis.push({id:JSON.stringify([e.id,old.id]),eventId:e.id,portfolioId:e.portfolioId,instrumentId:p.instrumentId,lotId:old.id,effectiveDate:e.effectiveDate,
        quantity:old.quantity,oldCost:old.cost,newCost:newCost.toFixed(),adjustment:adjustment.toFixed(),reason:'POOLED_AVERAGE_DISPOSAL'});
    }
  }
  return {rows,basis,gain};
}
