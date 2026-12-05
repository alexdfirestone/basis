import { D } from './money.js';
import { allocateMoney, type LotAllocation } from './lots.js';
import type { Lot } from './types.js';

const fields=['signedAccrualCarry','localSignedAccrualCarry'] as const;

type Field=typeof fields[number];
type Amount=InstanceType<typeof D>;
type Carries=Record<Field,Amount>;

/** Pooled balances release the global sold fraction, then distribute the
 * residual over open units. Assigned final coupons retain purchased interest
 * on FIFO acquisitions and pool only the separate signed carrying balances. */
export function planAssignedCouponPool(lots:Lot[],sales:LotAllocation[]=[]){
  const quantities=lots.map(l=>new D(l.quantity));
  const totalQuantity=quantities.reduce((sum,v)=>sum.add(v),new D(0));
  const soldQuantities=sales.map(a=>a.quantity);
  const soldQuantity=soldQuantities.reduce((sum,v)=>sum.add(v),new D(0));
  const soldIndex=new Map(sales.map((a,k)=>[a.lot.id,k]));
  const remaining=lots.flatMap((l,k)=>{
    const sold=soldIndex.get(l.id);
    const quantity=sold===undefined?quantities[k]:quantities[k].sub(soldQuantities[sold]);
    return quantity.isZero()?[]:[{index:k,quantity}];
  });
  const next=lots.map(()=>({} as Carries)),removed=sales.map(()=>({} as Carries));
  for(const field of fields){
    const total=lots.reduce((s,l)=>s.add(l[field]!),new D(0));
    const sold=soldQuantity.eq(totalQuantity)?total:total.mul(soldQuantity).div(totalQuantity).toDecimalPlaces(18);
    const saleParts=sales.length?allocateMoney(sold,soldQuantities):[];
    const residual=remaining.length?allocateMoney(total.sub(sold),remaining.map(r=>r.quantity)):[];
    for(const [k,l] of lots.entries()){
      const s=soldIndex.get(l.id);
      next[k][field]=s===undefined?new D(0):saleParts[s];
      if(s!==undefined)removed[s][field]=saleParts[s];
    }
    for(const [k,r] of remaining.entries())next[r.index][field]=next[r.index][field].add(residual[k]);
  }
  return {next,removed};
}
