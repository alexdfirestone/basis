import { D,positive } from './money.js';
import type { AccountingEvent, Instrument, PortfolioState } from './types.js';
import type { FinancingState } from './financing-types.js';
import { isSecurityRegisterLocked } from './security-actions.js';

export type LendingEvent='LEND_OPEN'|'LEND_RETURN'|'LEND_RECALL';
export const isLendingEvent=(type:string):type is LendingEvent=>type==='LEND_OPEN'||type==='LEND_RETURN'||type==='LEND_RECALL';
export function ownedReservations(ledger:FinancingState|undefined,instrumentId:string,lotId:string){
  let loaned=new D(0),pledged=new D(0);
  for(const c of ledger?.custody??[])if(c.instrumentId===instrumentId&&c.ownedLotIdOrNull===lotId){
    loaned=loaned.add(c.ownedLoaned);pledged=pledged.add(c.ownedPledged);
  }
  for(const c of ledger?.collateral??[])if(c.assetKind==='SECURITY'&&c.direction==='POSTED'&&c.instrumentIdOrCurrency===instrumentId&&c.ownedLotIdOrNull===lotId)pledged=pledged.add(c.quantityOrLocalCash);
  return {loaned,pledged};
}
export function checkOwnedDisposal(state:PortfolioState,instrumentId:string,allocations:{lot:{id:string;quantity:string};quantity:InstanceType<typeof D>}[]){
  if(!state.financing)return;
  for(const {lot,quantity} of allocations){
    const r=ownedReservations(state.financing,instrumentId,lot.id);
    if(new D(lot.quantity).sub(quantity).lt(r.loaned.add(r.pledged)))throw new Error('Selected owned lot is loaned or pledged');
  }
}
export function planLending(state:PortfolioState,e:AccountingEvent,instrument:Instrument|undefined){
  const keys=new Set(['id','portfolioId','type','effectiveDate','recordedAt','supersedes','instrumentId','contractId','allocationId','quantity','settlementDate',
    ...(e.type==='LEND_OPEN'?['counterpartyId','fundingProfile','lotId']:[])]);
  if(Object.keys(e).some(k=>!keys.has(k))||!e.contractId||!e.allocationId||e.effectiveDate!==e.settlementDate||instrument?.assetClass!=='equity')
    throw new Error('Lending requires a named same-day equity allocation');
  const ledger:FinancingState=state.financing?structuredClone(state.financing):{contracts:[],custody:[],covers:[],shortLots:[],obligations:[],income:[],collateral:[]};
  const {portfolioId}=state,{contractId,allocationId}=e,instrumentId=instrument.id,units=positive(e.quantity,'loan quantity');
  const contract=ledger.contracts.find(c=>c.contractId===contractId);
  const allocation=ledger.custody.find(a=>a.contractId===contractId&&a.allocationId===allocationId);
  if(contract && (contract.kind!=='LEND'||contract.instrumentId!==instrumentId))throw new Error('Wrong lending contract');
  if(ledger.obligations.some(o=>o.instrumentId===instrumentId&&o.sourceCorporateEventIdOrNull&&o.cutoff===e.effectiveDate))throw new Error('Lending movement after distribution cutoff');
  if(e.type==='LEND_OPEN'){
    if(!e.counterpartyId||e.fundingProfile!=='PREFUNDED_ONLY'||(contract&&e.counterpartyId!==contract.counterpartyId)||allocation)throw new Error('Invalid loan contract or duplicate allocation');
    const lot=state.positions.get(instrumentId)?.lots.find(l=>l.id===e.lotId);
    if(!lot||state.pendingTrades.has(lot.id)||state.encumbered?.has(instrumentId)||isSecurityRegisterLocked(state,instrumentId,e.effectiveDate))throw new Error('Lend requires an identified settled unencumbered owned lot outside a locked register');
    const {loaned,pledged}=ownedReservations(ledger,instrumentId,lot.id);
    if(units.gt(new D(lot.quantity).sub(loaned).sub(pledged)))throw new Error('Lending exceeds free units of the named lot');
    if(!contract)ledger.contracts.push({portfolioId,contractId,instrumentId,counterpartyId:e.counterpartyId,kind:'LEND',currency:instrument.currency,startDate:e.effectiveDate,fundingProfile:e.fundingProfile});
    ledger.custody.push({portfolioId,contractId,instrumentId,allocationId,ownedLotIdOrNull:lot.id,originalQuantity:units.toFixed(),deliveryDate:e.effectiveDate,
      ownedRetained:'0',ownedLoaned:units.toFixed(),ownedPledged:'0',borrowedCustody:'0',deliveredShort:'0',pendingReceive:'0',pendingDeliver:'0',
      reserved:'0',returned:'0',availableSettled:'0'});
  }else{
    if(!contract||!allocation||units.gt(allocation.ownedLoaned))throw new Error('Loan movement exceeds outstanding allocation');
    if(e.type==='LEND_RECALL'){
      const recalled=new D(allocation.pendingReceive).add(units);
      if(recalled.gt(allocation.ownedLoaned))throw new Error('Recall exceeds outstanding unrecalled loan');
      allocation.pendingReceive=recalled.toFixed();
    }else{
      allocation.ownedLoaned=new D(allocation.ownedLoaned).sub(units).toFixed();
      allocation.pendingReceive=D.max(0,new D(allocation.pendingReceive).sub(units)).toFixed();
      allocation.returned=new D(allocation.returned).add(units).toFixed();
    }
  }
  return ()=>{state.financing=ledger};
}
