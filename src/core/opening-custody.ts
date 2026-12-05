import { D, assertLedgerAmount, positive, quantityAfter, validDate } from './money.js';
import type { AccountingEvent, Instrument, PortfolioState, Position } from './types.js';

export interface OpeningCustodyLot {
  instrumentId:string; lotId:string; acquiredDate:string; originalQuantity:string; quantity:string;
  originalCost:string; cost:string;
  /** Opening accrued carrying amount recovered when the coupon is paid. */
  accruedCost?:string;
  /** Interest paid at historical acquisition. Required for a bond opening. */
  originalAccruedCost?:string;
  sourceRef:string;
}
export interface OpeningCustody {
  currency:'USD'; cash:string; sourceRef:string; lots:OpeningCustodyLot[];
}

function fields(value:object, allowed:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(key=>!allowed.includes(key)))
    throw Error('Unexpected opening custody fields');
}
function reference(value:string) {
  if(typeof value!=='string'||!value.trim())throw Error('Missing opening custody reference');
}
export function plainCustodyInstrument(instrument:Instrument|undefined):instrument is Instrument {
  if (!instrument || instrument.currency!=='USD' || !['equity','fund','bond'].includes(instrument.assetClass)) return false;
  const allowed=['id','name','currency','assetClass'];
  if(instrument.assetClass==='bond')allowed.push('faceValue','couponRate','couponFrequency','issueDate','maturityDate','dayCount','schedule');
  return Object.entries(instrument).every(([key,value])=>value===undefined||allowed.includes(key));
}

export function planOpeningCustody(state:PortfolioState,event:AccountingEvent,instruments:Map<string,Instrument>,
  pooled:(id:string)=>boolean,post:(account:string,amount:InstanceType<typeof D>,lotId?:string,instrumentId?:string)=>void) {
  const opening=event.openingCustody;
  if(!opening||opening.currency!=='USD'||!Array.isArray(opening.lots))throw Error('Invalid USD opening custody statement');
  fields(event,['id','type','portfolioId','effectiveDate','recordedAt','supersedes','openingCustody']);
  fields(opening,['currency','cash','sourceRef','lots']);
  reference(opening.sourceRef);
  const cash=positive(opening.cash,'opening cash',true);
  let equity=cash, accrued=new D(0);
  const positions=new Map<string,Position>();
  const lotIds=new Set<string>();
  post('cash',cash);
  for(const row of opening.lots){
    fields(row,['instrumentId','lotId','acquiredDate','originalQuantity','quantity','originalCost','cost','accruedCost','originalAccruedCost','sourceRef']);
    reference(row.lotId);reference(row.sourceRef);validDate(row.acquiredDate);
    const instrument=instruments.get(row.instrumentId);
    if(!plainCustodyInstrument(instrument)||pooled(row.instrumentId))throw Error('Unsupported opening custody instrument or book');
    if(row.acquiredDate>event.effectiveDate||lotIds.has(row.lotId))throw Error('Invalid opening acquisition date or duplicate lot');
    lotIds.add(row.lotId);
    const original=positive(row.originalQuantity,'original quantity'), quantity=positive(row.quantity,'remaining quantity');
    const cost=positive(row.cost,'remaining basis',true), originalCost=positive(row.originalCost,'original basis',true);
    const carry=positive(row.accruedCost??'0','opening accrued interest',true);
    if(instrument.assetClass==='bond'&&(row.originalAccruedCost===undefined||row.accruedCost===undefined))
      throw Error('Bond opening requires original acquisition interest and opening accrued carrying amount');
    const originalAccrued=positive(row.originalAccruedCost??'0','original acquisition accrued interest',true);
    if(quantity.gt(original)||((!carry.isZero()||!originalAccrued.isZero())&&instrument.assetClass!=='bond'))throw Error('Unsupported opening quantity or accrued interest');
    if(instrument.assetClass==='bond'&&(row.acquiredDate<instrument.issueDate!||event.effectiveDate>=instrument.maturityDate!))throw Error('Opening bond outside contractual term');
    const position:Position=positions.get(instrument.id)??{instrumentId:instrument.id,quantity:'0',income:'0',realizedPnl:'0',lots:[]};
    position.quantity=quantityAfter(new D(position.quantity),quantity).toFixed();
    position.lots.push({id:row.lotId,openingEventId:event.id,openingSourceRef:row.sourceRef,acquiredDate:row.acquiredDate,
      quantity:quantity.toFixed(),originalQuantity:original.toFixed(),originalCost:originalCost.toFixed(),cost:cost.toFixed(),
      adjustedBasis:true,accruedCost:carry.toFixed(),originalAccruedCost:originalAccrued.toFixed(),income:'0'});
    positions.set(instrument.id,position);
    equity=equity.add(cost).add(carry);accrued=accrued.add(carry);
    post('investments',cost,row.lotId,instrument.id);
    post('purchased_accrued_interest',carry,row.lotId,instrument.id);
  }
  assertLedgerAmount(equity,'opening equity');
  post('opening_equity',equity.neg());
  for(const position of positions.values()){
    position.lots.sort((a,b)=>a.acquiredDate.localeCompare(b.acquiredDate));
    position.corporateLotIds=new Set(position.lots.map(lot=>lot.id));
  }
  return ()=>{
    state.positions=positions;state.cash=cash.toFixed();state.purchasedAccrued=accrued.toFixed();
    state.openingDate=event.effectiveDate;state.openingEquity=equity.toFixed();state.openingSourceRef=opening.sourceRef;
  };
}
