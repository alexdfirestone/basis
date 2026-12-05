import {D} from './money.js';
import type {Instrument,Lot} from './types.js';

/** USD economic carrying basis. For specific lots, compute the target from the
 * original acquisition and redemption values. Interim posting dates therefore
 * cannot compound the rounding of previously posted income. A pooled book
 * establishes a new common carrying basis when additional units enter. */
export function discountCarrying(lot:Lot,instrument:Instrument,date:string,pooled:boolean):InstanceType<typeof D> {
  const maturity=instrument.maturityDate!;
  const prior=lot.lastAccretionDate??lot.acquiredDate;
  if(date<prior)throw new Error('Invalid accretion date');
  const balance=new D(lot.cost);
  const face=new D(lot.quantity).mul(instrument.faceValue!).toDecimalPlaces(18);
  if(date===maturity)return face;
  if(date===prior)return balance;
  const start=pooled ? prior : lot.acquiredDate;
  const purchase=pooled ? balance : new D(lot.originalCost!).mul(lot.quantity).div(lot.originalQuantity!);
  const fraction=new D(Date.parse(date)-Date.parse(start)).div(Date.parse(maturity)-Date.parse(start));
  const target=instrument.accretionMethod==='EFFECTIVE_INTEREST'
    ? purchase.mul(face.div(purchase).pow(fraction))
    : purchase.add(face.sub(purchase).mul(fraction));
  // A partial sale can leave one additional ledger unit of basis in the lot.
  return D.max(balance,target.toDecimalPlaces(18));
}
