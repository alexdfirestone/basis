import {isSecurityRegisterLocked} from './security-actions.js';
import { D, assertLedgerAmount, positive } from './money.js';
import { rebasePool } from './pooling.js';
import { initialLoanPosition } from './loan-facility.js';
import { loanMoney } from '../instruments/loan.js';
import type { AccountingEvent, BasisAdjustment, Instrument, LotDisposal, PortfolioState, Position } from './types.js';

export interface ExchangeCash { sourceLotId:string; cashAmount:string }
export interface ExchangeAllocation { sourceLotId:string; quantity:string; fairValue:string }
export interface ExchangeLeg {
  targetInstrumentId:string; kind:'NATIVE_USD_EQUITY'|'NATIVE_REPLACEMENT_TERM_LOAN';
  quantity:string; unitFairPrice:string; fairValue:string; allocations:ExchangeAllocation[];
}
export interface ExchangeLineage { exchangeEventId:string; sourceInstrumentId:string; sourceLotId:string; targetInstrumentId:string }
interface SourceRow {
  sourceLotId:string; surrenderedFace:string; surrenderedBasis:string; cash:string; totalFairValue:string; realizedPnl:string;
  successors:{targetInstrumentId:string;successorLotId:string;quantity:string;fairValue:string}[];
}
export interface LoanExchangeRecord {
  eventId:string; effectiveDate:string; sourceInstrumentId:string; confirmedCash:string; confirmedTotalFairValue:string;
  residualElection:'KEEP_RIGHTS'|'RELEASE_RIGHTS'; sourceLots:SourceRow[]; legs:ExchangeLeg[];
}
type Num=InstanceType<typeof D>;
type Post=(account:string,amount:Num,lotId?:string,instrumentId?:string,localAmount?:Num)=>void;
const wire=['id','type','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes','confirmedCash','confirmedTotalFairValue','cashAllocations','exchangeLegs','residualElection'];
const legKeys=['targetInstrumentId','kind','quantity','unitFairPrice','fairValue','allocations'];
function keys(object:object,allowed:string[]) {
  if(!object || typeof object!=='object' || Object.keys(object).some(k=>!allowed.includes(k)))throw new Error('Unsupported exchange wire field');
}
function checked(n:Num,label:string) {assertLedgerAmount(n,label);return n.toFixed();}
export function exchangeLotId(action:string,source:string,lot:string,target:string) {
  return JSON.stringify(['LOAN_EXCHANGE',action,source,lot,target]);
}
export function mapExchangeReferences(e:AccountingEvent,latestLot:(id:string)=>string) {
  return {...e,...(e.cashAllocations?{cashAllocations:e.cashAllocations.map(r=>({...r,sourceLotId:latestLot(r.sourceLotId)}))}:{}),
    ...(e.exchangeLegs?{exchangeLegs:e.exchangeLegs.map(l=>({...l,allocations:l.allocations.map(r=>({...r,sourceLotId:latestLot(r.sourceLotId)}))}))}:{})};
}
export function rejectMisplacedExchangeFields(e:AccountingEvent) {
  if(['confirmedTotalFairValue','cashAllocations','exchangeLegs','residualElection'].some(k=>Object.hasOwn(e,k)))throw new Error('Exchange fields require LOAN_EXCHANGE');
}
export function planLoanExchange(state:PortfolioState,e:AccountingEvent,source:Instrument,instruments:ReadonlyMap<string,Instrument>,
  pooled:ReadonlySet<string>|undefined,post:Post,retain:boolean) {
  keys(e,wire);
  const original=state.positions.get(source.id);
  if(source.assetClass!=='loan'||!original?.loanCredit||!original.loanFacility||original.loanFacility.closed||
    !(original.loanCredit.defaulted||original.loanCredit.nonaccrual)||!new D(original.quantity).gt(0))throw new Error('Exchange requires an outstanding workout loan');
  const prior=structuredClone(original),f=prior.loanFacility!,w=prior.loanCredit!;
  const through=e.effectiveDate>source.maturityDate!?source.maturityDate!:e.effectiveDate;
  if(e.effectiveDate<source.issueDate!||through<f.lastAccrualDate||(!w.nonaccrual && through!==f.lastAccrualDate)||
    !new D(f.interestDue).isZero()||!new D(f.feeDue).isZero())throw new Error('Resolve earnings and booked claims before full exchange');
  if(!Array.isArray(e.cashAllocations)||!Array.isArray(e.exchangeLegs)||e.residualElection!=='KEEP_RIGHTS'&&e.residualElection!=='RELEASE_RIGHTS')
    throw new Error('Incomplete exchange consideration or legal rights election');
  const cash=loanMoney(e.confirmedCash,'exchange cash',true),fair=loanMoney(e.confirmedTotalFairValue,'total fair consideration');
  const oldLots=prior.lots.filter(l=>new D(l.quantity).gt(0));
  const rows:SourceRow[]=oldLots.map(l=>({sourceLotId:l.id,surrenderedFace:l.quantity,surrenderedBasis:l.cost,cash:'0',totalFairValue:'0',realizedPnl:'0',successors:[]}));
  const index=new Map(rows.map((r,k)=>[r.sourceLotId,k]));
  // Source identifiers are accounting identities; row order is a transport detail.
  function orderedRows<T extends {sourceLotId:string}>(input:T[],allowed:string[]){
    const seen=new Set<string>();
    return input.map(row=>{
      keys(row,allowed);const n=index.get(row.sourceLotId);
      if(n===undefined||seen.has(row.sourceLotId))throw new Error('Exchange requires unique open source lot IDs');
      seen.add(row.sourceLotId);return {row,n};
    }).sort((a,b)=>a.n-b.n);
  }
  let totalCash=new D(0);
  for(const {row:r,n} of orderedRows(e.cashAllocations,['sourceLotId','cashAmount'])){
    const amount=loanMoney(r.cashAmount,'source cash');rows[n].cash=amount.toFixed();totalCash=totalCash.add(amount);
  }
  if(!cash.eq(totalCash))throw new Error('Exchange cash allocations do not reconcile');
  const targets=new Map<string,Position>(),basisRows:BasisAdjustment[]=[];
  let totalValue=cash;
  const canonicalLegs:ExchangeLeg[]=[];
  for(const leg of e.exchangeLegs){
    keys(leg,legKeys);
    const i=instruments.get(leg.targetInstrumentId);
    if(!i||i.id===source.id||targets.has(i.id)||i.currency!=='USD')throw new Error('Invalid or repeated exchange target');
    const debt=leg.kind==='NATIVE_REPLACEMENT_TERM_LOAN';
    const quantity=debt?loanMoney(leg.quantity,'issued debt face'):positive(leg.quantity,'issued shares');
    const quoted=positive(leg.unitFairPrice,'fair quote'),legValue=loanMoney(leg.fairValue,'leg fair value');
    if(!Array.isArray(leg.allocations)||!leg.allocations.length||!quantity.mul(quoted).div(debt?100:1).toDP(2).eq(legValue))
      throw new Error('Leg fair value does not reconcile to declared units and price');
    const existing=state.positions.get(i.id);
    let target:Position;
    if(debt){
      if(existing||i.assetClass!=='loan'||i.loanTerms?.facilityKind!=='DELAYED_DRAW_TERM'||i.loanTerms.rateKind!=='FIXED'||
        i.issueDate!==e.effectiveDate||!quantity.eq(i.loanTerms.committedAmount))throw new Error('Invalid replacement term loan or occupied target');
      target=initialLoanPosition(i,e);target.loanFacility!.noncashExchangedPrincipal=quantity.toFixed();
    }else{
      if(i.assetClass!=='equity'||i.rightsTerms||leg.kind!=='NATIVE_USD_EQUITY')throw new Error('Exchange equity requires USD native shares');
      if(i.securityCashPolicy&&isSecurityRegisterLocked(state,i.id,e.effectiveDate))throw new Error('Workout delivery blocked by a locked successor register');
      target=existing?structuredClone(existing):{instrumentId:i.id,quantity:'0',realizedPnl:'0',income:'0',lots:[]};
    }
    const localEquity=i.securityCashPolicy==='SECURITY_CASH_MINOR_V1';
    const reserved=new Set(target.corporateLotIds);
    let cumulativeQty=new D(0),cumulativeValue=new D(0);
    const sourceRows=orderedRows(leg.allocations,['sourceLotId','quantity','fairValue']);
    canonicalLegs.push({...leg,allocations:sourceRows.map(r=>({...r.row}))});
    for(const {row:a,n} of sourceRows){
      const q=debt?loanMoney(a.quantity,'allocated debt face'):positive(a.quantity,'allocated shares');
      const value=loanMoney(a.fairValue,'allocated fair basis',true);
      cumulativeQty=cumulativeQty.add(q);
      const boundary=legValue.mul(cumulativeQty).div(quantity).toDP(2);
      if(cumulativeQty.gt(quantity)||!boundary.sub(cumulativeValue).eq(value))throw new Error('Leg allocation fails cumulative cent boundary');
      cumulativeValue=boundary;
      const id=exchangeLotId(e.id,source.id,a.sourceLotId,i.id);
      if(reserved.has(id)||target.lots.some(l=>l.id===id))throw new Error('Generated exchange lot ID collision');
      reserved.add(id);
      const lineage={exchangeEventId:e.id,sourceInstrumentId:source.id,sourceLotId:a.sourceLotId,targetInstrumentId:i.id};
      target.lots.push({id,quantity:q.toFixed(),originalQuantity:q.toFixed(),cost:value.toFixed(),originalCost:value.toFixed(),acquiredDate:e.effectiveDate,
        income:'0',actionId:e.id,sourceLotId:a.sourceLotId,exchangeLineage:lineage,
        ...(localEquity?{currency:'USD',acquisitionFxRate:'1',accruedCost:'0',originalAccruedCost:'0',acquisitionFees:'0',remainingAcquisitionFees:'0',
          localCost:value.toFixed(),localOriginalCost:value.toFixed(),localAccruedCost:'0',localOriginalAccruedCost:'0',localAcquisitionFees:'0',
          localRemainingAcquisitionFees:'0',localIncome:'0',acquisitionId:id,sourceAcquiredDate:e.effectiveDate,sourceCurrency:'USD',sourceAcquisitionFxRate:'1'}:{})});
      rows[n].successors.push({targetInstrumentId:i.id,successorLotId:id,quantity:q.toFixed(),fairValue:value.toFixed()});
      post('investments',value,id,i.id,localEquity?value:undefined);
    }
    if(!cumulativeQty.eq(quantity)||!cumulativeValue.eq(legValue))throw new Error('Exchange leg totals do not reconcile');
    target.corporateLotIds=reserved;
    target.quantity=checked(new D(target.quantity).add(quantity),'native target quantity');
    const totalBasis=target.lots.reduce((n,l)=>n.add(l.cost),new D(0));checked(totalBasis,'native target basis');
    if(pooled?.has(i.id)){
      const localBasis=localEquity?new Map(rebasePool(target.lots.map(l=>({...l,cost:l.localCost!}))).map(r=>[r.lot.id,r.newCost])):undefined;
      for(const r of rebasePool(target.lots)){
        const delta=new D(r.newCost).sub(r.oldCost);
        const localNew=localBasis?.get(r.lot.id),localDelta=localNew===undefined?undefined:new D(localNew).sub(r.lot.localCost!);
        if(!delta.isZero()||localDelta&&!localDelta.isZero()){
          post('investments',delta,r.lot.id,i.id,localDelta);
          basisRows.push({id:JSON.stringify([e.id,i.id,r.lot.id,'basis']),portfolioId:e.portfolioId,instrumentId:i.id,eventId:e.id,
            effectiveDate:e.effectiveDate,lotId:r.lot.id,quantity:r.lot.quantity,oldCost:r.oldCost,newCost:r.newCost,adjustment:delta.toFixed(),reason:'POOLED_AVERAGE_PURCHASE',
            ...(localDelta?{currency:'USD',localOldCost:r.lot.localCost!,localNewCost:localNew!,localAdjustment:localDelta.toFixed()}:{})});
        }
        if(localNew!==undefined)r.lot.localCost=localNew;
        r.lot.cost=r.newCost;r.lot.adjustedBasis=true;
      }
    }
    targets.set(i.id,target);totalValue=totalValue.add(legValue);
  }
  if(!fair.eq(totalValue))throw new Error('Total exchange fair consideration mismatch');
  let gain=new D(0);
  const disposals:LotDisposal[]=[];
  for(const [n,r] of rows.entries()){
    const l=oldLots[n],value=r.successors.reduce((s,c)=>s.add(c.fairValue),new D(r.cash));
    if(!value.gt(0))throw new Error('Every surrendered lot requires positive consideration');
    const pnl=value.sub(l.cost);
    r.totalFairValue=value.toFixed();r.realizedPnl=pnl.toFixed();gain=gain.add(pnl);
    post('investments',new D(l.cost).neg(),l.id);post('realized_pnl',pnl.neg(),l.id);post('cash',new D(r.cash),l.id);
    if(retain)disposals.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:source.id,lotId:l.id,buyEventId:l.id,saleEventId:e.id,
      acquiredDate:l.acquiredDate,disposedDate:e.effectiveDate,method:'LOAN_EXCHANGE',quantity:l.quantity,originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,
      originalAccruedCost:'0',originalAcquisitionFees:'0',cost:l.cost,proceeds:value.toFixed(),accruedCost:'0',accruedProceeds:'0',realizedPnl:pnl.toFixed(),fees:'0',
      earnedInterest:'0',acquisitionFees:'0',...(l.exchangeLineage?{exchangeLineage:{...l.exchangeLineage}}:{})});
  }
  if(e.residualElection==='RELEASE_RIGHTS')for(const right of w.rights){
    right.released=new D(right.released).add(right.remaining).toFixed();right.remaining='0';
  }
  f.lastAccrualDate=through;f.closed=true;
  f.exchange={eventId:e.id,effectiveDate:e.effectiveDate,sourceInstrumentId:source.id,confirmedCash:cash.toFixed(),confirmedTotalFairValue:fair.toFixed(),
    residualElection:e.residualElection,sourceLots:rows,legs:canonicalLegs};
  prior.quantity='0';prior.lots=[];
  prior.realizedPnl=checked(new D(prior.realizedPnl).add(gain),'source realized P&L');
  const newCash=checked(new D(state.cash).add(cash),'portfolio cash'),realized=checked(new D(state.realizedPnl).add(gain),'portfolio realized P&L');
  return ()=>{
    state.positions.set(source.id,prior);
    for(const [id,p] of targets)state.positions.set(id,p);
    state.cash=newCash;state.realizedPnl=realized;
    for(const d of disposals)state.disposals!.push(d);
    if(retain)for(const b of basisRows)state.basisAdjustments!.push(b);
  };
}
