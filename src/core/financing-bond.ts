import { bondPaymentDates } from '../instruments/bond.js';
import { D } from './money.js';
import type { FinancingState } from './financing-types.js';
import type { Instrument } from './types.js';

/** Prior-close physical borrowers must register each scheduled reset before any later
 * economic event can change entitlements or a closing valuation can omit it. */
export function checkShortBondReset(ledger:FinancingState,instrument:Instrument,contractId:string,asOf:string,atClose=true) {
  if(instrument.assetClass!=='bond')return;
  const active=ledger.custody.filter(c=>c.contractId===contractId && new D(c.originalQuantity).gt(c.returned));
  if(!active.length)return;
  if(asOf>=instrument.maturityDate!)throw new Error('Borrowed bond must be returned before maturity');
  const first=active.reduce((date,c)=>c.deliveryDate<date?c.deliveryDate:date,asOf);
  const missing=bondPaymentDates(instrument).find(date=>date>first && (atClose?date<=asOf:date<asOf) &&
    !ledger.obligations.some(o=>o.contractId===contractId && o.kind==='MANUFACTURED_DISTRIBUTION' && o.cutoff===date));
  if(missing)throw new Error('Missing scheduled short bond coupon reset '+missing);
}
