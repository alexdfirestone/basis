import { D, assertLedgerAmount, positive } from './money.js';
import { invoice } from './security-currency.js';
import { planForeignSecurity, planForeignSettlement } from './foreign-securities.js';
import { currencyBook } from './term-contracts.js';
import { rebasePool } from './pooling.js';
import type { AccountingEvent, AssetClass, BasisAdjustment, DisposalMethod, Instrument, InstrumentModule, Lot, LotDisposal, LotSelection, PortfolioState, Position } from './types.js';
import type { ActionTerms, CashClaim } from './action-terms.js';
import { ancestry } from './action-terms.js';

export type Money=InstanceType<typeof D>;
export type Post=(account:string,amount:Money,lotId?:string,instrumentId?:string)=>void;
export const n=(v:string|number|Money=0)=>new D(v);
export function checked(v:Money){assertLedgerAmount(v);return v.toFixed();}
export const round=(v:Money)=>v.toDecimalPlaces(18);
export const localInvoice=(v:Money,i:Instrument)=>invoice(v,i.currency,'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1');
export function confirmed(v:string,i:Instrument,zero=false){
  const a=positive(v,'confirmed cash',zero);
  if(!a.eq(localInvoice(a,i)))throw Error('Confirmed cash exceeds minor units');
  return a;
}
export function whole(v:string,zero=false){
  const q=positive(v,'whole units',zero);
  if(!q.isInteger())throw Error('Whole units required');return q;
}
export function spot(i:Instrument,rate?:string){
  if(i.currency!=='USD')return positive(rate,'dated FX');
  if(rate!==undefined&&!positive(rate,'USD FX').eq(1))throw Error('USD FX must equal one');
  return n(1);
}
export class ActionBook {
  readonly s:PortfolioState;
  constructor(readonly original:PortfolioState,readonly e:AccountingEvent,readonly instruments:Map<string,Instrument>,
    readonly modules:Map<AssetClass,InstrumentModule>,readonly pooled:(id:string)=>boolean,
    readonly method:DisposalMethod,readonly post:Post,readonly retain:boolean,readonly states:Map<string,PortfolioState>){
    this.s={...original,positions:new Map(original.positions),pendingTrades:new Map(original.pendingTrades),
      cashClaims:new Map(original.cashClaims),securityRegisters:new Map(original.securityRegisters),
      disposals:[],lotIncome:[],basisAdjustments:[]};
    for(const id of new Set([e.instrumentId,e.targetInstrumentId])){
      if(!id)continue;
      const p=original.positions.get(id);
      this.s.positions.set(id,p?{...p,lots:p.lots.map(l=>({...l}))}:{instrumentId:id,quantity:'0',lots:[],income:'0',realizedPnl:'0'});
    }
  }
  pos(i:Instrument){return this.s.positions.get(i.id)!;}
  postLot(i:Instrument,account:string,v:Money,id?:string){this.post(account,v,id,i.id);}
  add(field:'fees'|'withholdingExpense'|'income'|'receivable'|'realizedPnl',v:Money){this.s[field]=checked(n(this.s[field]).add(v));}
  cash(i:Instrument,local:Money,rate:Money,incoming:boolean){
    const cash=currencyBook(this.s,this.instruments,(a,v,l)=>this.post(a,v,l,i.id));
    cash.move(i.currency,local,round(local.mul(rate)),incoming);cash.commitPlan()();
  }
  claim(c:CashClaim){
    if(this.s.cashClaims!.has(c.id))throw Error('Duplicate claim ID');
    this.s.cashClaims!.set(c.id,c);this.add('receivable',n(c.bookAmount));this.post('receivable:'+c.kind,n(c.bookAmount),c.sourceLotId,c.instrumentId);
  }
  close(c:CashClaim){
    this.s.cashClaims!.set(c.id,{...c,closeEventId:this.e.id});
    this.add('receivable',n(c.bookAmount).neg());this.post('receivable:'+c.kind,n(c.bookAmount).neg(),c.sourceLotId,c.instrumentId);
  }
  gain(i:Instrument,usd:Money,local:Money,rate:Money,id?:string){
    const p=this.pos(i);this.add('realizedPnl',usd);
    p.realizedPnl=checked(n(p.realizedPnl).add(usd));p.localRealizedPnl=checked(n(p.localRealizedPnl).add(local));
    p.securityFxRealized=checked(n(p.securityFxRealized).add(usd.sub(round(local.mul(rate)))));
    this.postLot(i,'realized_pnl',usd.neg(),id);
  }
  lot(i:Instrument,id:string,quantity:Money,usdCost:Money,localCost:Money,rate:Money,
      acquiredDate:string,from?:Lot,usdFee=n(),localFee=n()){
    if(quantity.lte(0)||usdCost.lt(0)||localCost.lt(0))throw Error('Invalid deliverable successor lot');
    const p=this.pos(i);
    if(p.corporateLotIds?.has(id))throw Error('Security acquisition ID collision');
    p.corporateLotIds=new Set(p.corporateLotIds).add(id);
    const lot:Lot={id,quantity:checked(quantity),cost:checked(usdCost),originalQuantity:checked(quantity),originalCost:checked(usdCost),
      acquiredDate,actionId:this.e.id,...(from?ancestry(from):{}),accruedCost:'0',originalAccruedCost:'0',income:'0',
      acquisitionFees:checked(usdFee),remainingAcquisitionFees:checked(usdFee),currency:i.currency,localCost:checked(localCost),
      localOriginalCost:checked(localCost),localAccruedCost:'0',localOriginalAccruedCost:'0',localIncome:'0',localAcquisitionFees:checked(localFee),
      localRemainingAcquisitionFees:checked(localFee),acquisitionFxRate:rate.toFixed()};
    p.lots.push(lot);p.quantity=checked(n(p.quantity).add(quantity));this.postLot(i,'investments',usdCost,id);return lot;
  }
  basis(i:Instrument,l:Lot,usd:Money,local:Money,reason:BasisAdjustment['reason']){
    if(usd.lt(0)||local.lt(0))throw Error('Negative basis');
    const delta=usd.sub(l.cost),ld=local.sub(l.localCost!);
    if(!delta.isZero()||!ld.isZero()){
      if(this.retain)this.s.basisAdjustments!.push(Object.freeze({id:JSON.stringify([this.e.id,i.id,l.id,reason]),eventId:this.e.id,
        portfolioId:this.e.portfolioId,instrumentId:i.id,lotId:l.id,effectiveDate:this.e.effectiveDate,quantity:l.quantity,
        oldCost:l.cost,newCost:checked(usd),adjustment:checked(delta),currency:i.currency,localOldCost:l.localCost!,
        localNewCost:checked(local),localAdjustment:checked(ld),reason}));
      this.postLot(i,'investments',delta,l.id);
    }
    l.cost=checked(usd);l.localCost=checked(local);l.adjustedBasis=true;
  }
  rebase(i:Instrument){
    const p=this.pos(i);p.lots.sort((a,b)=>a.acquiredDate.localeCompare(b.acquiredDate));
    if(!this.pooled(i.id)||!p.lots.length)return;
    const local=rebasePool(p.lots.map(l=>({...l,cost:l.localCost!})));
    for(const [k,r] of rebasePool(p.lots).entries())this.basis(i,r.lot,n(r.newCost),n(local[k].newCost),'POOLED_AVERAGE_PURCHASE');
  }
  sale(i:Instrument,q:Money,price:Money,fee?:string,forcedFifo=false,reserved?:LotSelection[]){
    const {id,portfolioId,effectiveDate,recordedAt,fxRate,disposalMethod,lotSelections}=this.e;
    const trade:AccountingEvent={id,portfolioId,effectiveDate,recordedAt,type:'SELL',instrumentId:i.id,quantity:q.toFixed(),price:price.toFixed(),
      settlementDate:effectiveDate,fxRate,fee,...(reserved?{disposalMethod:'SPECIFIC',lotSelections:reserved}:forcedFifo?{}:{disposalMethod,lotSelections})};
    const post=(a:string,v:Money,l?:string)=>this.post(a,v,l,i.id);
    const start=this.s.disposals!.length;
    planForeignSecurity(this.s,trade,i,this.modules.get(i.assetClass)!,this.instruments,this.pooled(i.id),forcedFifo?'FIFO':this.method,post,this.retain,this.states)();
    planForeignSettlement(this.s,{id,portfolioId,effectiveDate,recordedAt,type:'SETTLE',tradeId:id,fxRate},this.instruments,post)();
    for(let k=start;k<this.s.disposals!.length;k++)this.s.disposals![k]=Object.freeze({...this.s.disposals![k],actionKind:this.e.action!.kind});
  }
  disposal(i:Instrument,l:Lot,q:Money,cost:Money,localCost:Money,proceeds:Money,localProceeds:Money,
    rate:Money,method:'MERGER'|'CASH_IN_LIEU',fee:Money,localFee:Money,releasedInheritedFx?:Money){
    const pnl=proceeds.sub(cost),localPnl=localProceeds.sub(localCost);
    this.gain(i,pnl,localPnl,rate,l.id);
    if(!this.retain)return;
    const r:LotDisposal={id:JSON.stringify([this.e.id,i.id,l.id,method]),portfolioId:this.e.portfolioId,instrumentId:i.id,lotId:l.id,
      buyEventId:l.id,saleEventId:this.e.id,method,actionKind:this.e.action!.kind,acquiredDate:l.acquiredDate,disposedDate:this.e.effectiveDate,
      ...(l.exchangeLineage?{exchangeLineage:{...l.exchangeLineage}}:{}),...(l.actionId?{sourceLotId:l.sourceLotId,acquisitionId:l.acquisitionId,sourceAcquiredDate:l.sourceAcquiredDate,sourceCurrency:l.sourceCurrency,sourceAcquisitionFxRate:l.sourceAcquisitionFxRate,basisConversionFxRate:l.basisConversionFxRate,actionId:l.actionId}:{}),
      ...(releasedInheritedFx?{inheritedBasisFxRealized:checked(releasedInheritedFx),basisSourceCurrency:l.basisSourceCurrency,predecessorLocalBasis:l.predecessorLocalBasis,
        predecessorSpotRate:l.predecessorSpotRate,predecessorBasisAtSpot:l.predecessorBasisAtSpot}:{}),
      quantity:checked(q),originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:'0',originalAcquisitionFees:l.acquisitionFees!,
      cost:checked(cost),proceeds:checked(proceeds),accruedCost:'0',accruedProceeds:'0',realizedPnl:checked(pnl),fees:'0',earnedInterest:'0',
      acquisitionFees:checked(fee),currency:i.currency,baseCurrency:'USD',fxRate:rate.toFixed(),acquisitionFxRate:l.acquisitionFxRate,
      localOriginalCost:l.localOriginalCost,localOriginalAccruedCost:'0',localOriginalAcquisitionFees:l.localAcquisitionFees,
      localCost:checked(localCost),localProceeds:checked(localProceeds),localRealizedPnl:checked(localPnl),localAccruedCost:'0',localAccruedProceeds:'0',
      localEarnedInterest:'0',localFees:'0',localAcquisitionFees:checked(localFee),securityFxRealized:checked(pnl.sub(round(localPnl.mul(rate)))),accruedFxRealized:'0'};
    this.s.disposals!.push(Object.freeze(r));
  }
  commit(){
    const {disposals,lotIncome,basisAdjustments,...updates}=this.s,o=this.original;
    return ()=>{Object.assign(o,updates);for(const r of disposals!)o.disposals!.push(r);for(const r of lotIncome!)o.lotIncome!.push(r);
      for(const r of basisAdjustments!)o.basisAdjustments!.push(r);};
  }
}
export type Reorganization=Extract<ActionTerms,{kind:'SPLIT'|'SPINOFF'|'MIXED_MERGER'}>;
