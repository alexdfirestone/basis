import type { Decimal } from 'decimal.js';
import { ownedReservations } from './financing-custody.js';
import { D, positive } from './money.js';
import type { FinancingCollateral,FinancingState } from './financing-types.js';
import type { AccountingEvent,Instrument,PortfolioState } from './types.js';
import { isSecurityRegisterLocked } from './security-actions.js';

export type SecurityCollateralEvent='SECURITY_COLLATERAL_POST'|'SECURITY_COLLATERAL_RECEIVE'|'SECURITY_COLLATERAL_RETURN'|'SECURITY_COLLATERAL_REFUND';
const fields:Record<SecurityCollateralEvent,string[]>={
  SECURITY_COLLATERAL_POST:['collateralInstrumentId','lotId','haircut'],SECURITY_COLLATERAL_RECEIVE:['collateralInstrumentId','haircut'],
  SECURITY_COLLATERAL_RETURN:[],SECURITY_COLLATERAL_REFUND:[],
};
const envelope=['type','id','effectiveDate','recordedAt','supersedes','portfolioId','instrumentId','contractId','allocationId','settlementDate','quantity'];
export const isSecurityCollateralEvent=(type:string):type is SecurityCollateralEvent=>Object.hasOwn(fields,type);

export function deliverSecurityCollateral(ledger:FinancingState,state:PortfolioState,instruments:Map<string,Instrument>,eventId:string,effectiveDate:string,
    contractId:string,allocationId:string,security:string,units:Decimal,haircut:string,posting:boolean,lotId?:string) {
  if(ledger.collateral.some(c=>c.contractId===contractId&&c.allocationId===allocationId))throw new Error('Duplicate collateral allocation');
  const asset=instruments.get(security);
  if(asset?.assetClass!=='equity'||asset.currency!=='USD')throw new Error('USD equity collateral required');
  if(posting){
    const lot=state.positions.get(security)?.lots.find(l=>l.id===lotId);
    if(!lot||state.pendingTrades.has(lot.id)||state.encumbered?.has(security)||isSecurityRegisterLocked(state,security,effectiveDate))throw new Error('Identified owned settled collateral lot outside a locked register required');
    const {loaned,pledged}=ownedReservations(ledger,security,lot.id);
    if(units.gt(new D(lot.quantity).sub(loaned).sub(pledged)))throw new Error('Collateral exceeds available settled lot');
  }else if(lotId!==undefined)throw new Error('Received securities are memorandum collateral only');
  ledger.collateral.push({portfolioId:state.portfolioId,contractId,allocationId,direction:posting?'POSTED':'RECEIVED',assetKind:'SECURITY',instrumentIdOrCurrency:security,
    ownedLotIdOrNull:lotId??null,quantityOrLocalCash:units.toFixed(),originalLocal:units.toFixed(),originalUsdCashBasis:'0',remainingUsdBasis:'0',refundObligationIdOrNull:null,
    haircutProfile:'PERCENT_OF_SUPPLIED_MARK',haircutOrMarginRatio:haircut,restricted:true,sourceCallId:eventId,status:'ACTIVE',settlementIds:[eventId],realizedFx:'0'});
}
export function releaseCollateralUnits(row:FinancingCollateral,units:Decimal,eventId:string) {
  if(units.gt(row.quantityOrLocalCash))throw new Error('Refund exceeds collateral allocation');
  const remaining=new D(row.quantityOrLocalCash).sub(units);
  row.quantityOrLocalCash=remaining.toFixed();row.status=remaining.isZero()?'RETURNED':'PARTIAL';row.settlementIds.push(eventId);
}
export function planSecurityCollateral(state:PortfolioState,e:AccountingEvent,type:SecurityCollateralEvent,instruments:Map<string,Instrument>) {
  if(Object.keys(e).some(k=>!envelope.includes(k)&&!fields[type].includes(k))||!e.contractId||!e.allocationId||e.settlementDate!==e.effectiveDate)
    throw new Error('Named same-day security collateral allocation required');
  const ledger=state.financing&&structuredClone(state.financing),{contractId,allocationId}=e;
  const c=ledger?.contracts.find(c=>c.contractId===contractId&&c.instrumentId===e.instrumentId);
  const posting=type==='SECURITY_COLLATERAL_POST'||type==='SECURITY_COLLATERAL_RETURN';
  if(!ledger||c?.kind!==(posting?'BORROW':'LEND')||c.currency!=='USD'||instruments.get(c.instrumentId)!.assetClass!=='equity')
    throw new Error('USD equity lending or borrowing contract with correct collateral direction required');
  const units=positive(e.quantity,'security collateral units');
  if(type==='SECURITY_COLLATERAL_POST'||type==='SECURITY_COLLATERAL_RECEIVE'){
    const haircut=positive(e.haircut,'security collateral haircut',true);
    if(haircut.gte(1)||!e.collateralInstrumentId||e.collateralInstrumentId===c.instrumentId)throw new Error('Distinct collateral equity and haircut below one required');
    deliverSecurityCollateral(ledger,state,instruments,e.id,e.effectiveDate,contractId,allocationId,e.collateralInstrumentId,units,haircut.toFixed(),posting,e.lotId);
  }else{
    const row=ledger.collateral.find(c=>c.contractId===contractId&&c.allocationId===allocationId&&c.assetKind==='SECURITY');
    if(!row)throw new Error('Unknown security collateral allocation');
    releaseCollateralUnits(row,units,e.id);
  }
  return ()=>{state.financing=ledger};
}
