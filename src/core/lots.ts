import type { DisposalMethod, Lot, LotSelection, Position } from './types.js';
import { D, positive } from './money.js';

export const disposalMethods: readonly DisposalMethod[] = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC'];
export function validateDisposalMethod(method: string): asserts method is DisposalMethod {
  if (!disposalMethods.includes(method as DisposalMethod)) throw new Error(`Unsupported disposal method ${method}; pooled average cost requires a separate accounting policy`);
}
export interface LotAllocation {
  lot: Lot; quantity: InstanceType<typeof D>; cost: InstanceType<typeof D>;
  accruedCost: InstanceType<typeof D>; acquisitionFees: InstanceType<typeof D>;
}
interface RankedLot {
  lot: Lot; index: number; basisCost: InstanceType<typeof D>; basisQuantity: InstanceType<typeof D>;
  quantityKey: string; sameQuantityCost?: InstanceType<typeof D>;
}
/** One ephemeral index per selection: no stale cache when a public lot changes. */
function rankLots(position: Position, method: 'HIFO' | 'LOFO', feeInclusive:boolean) {
  const ranked: RankedLot[] = [];
  const parsedQuantities = new Map<string, InstanceType<typeof D>>();
  let maxCostDigits = 0, maxQuantityDigits = 0, commonQuantity: string | undefined, sameQuantities = true;
  for (let index = 0; index < position.lots.length; index++) {
    const lot = position.lots[index];
    if (!new D(lot.quantity).gt(0)) continue;
    const quantityKey = lot.adjustedBasis || feeInclusive ? lot.quantity : lot.originalQuantity ?? lot.quantity;
    const basisCost = feeInclusive ? new D(lot.cost).add(lot.remainingAcquisitionFees ?? 0) : new D(lot.adjustedBasis ? lot.cost : lot.originalCost ?? lot.cost);
    let basisQuantity = parsedQuantities.get(quantityKey);
    if (!basisQuantity) { basisQuantity = new D(quantityKey); parsedQuantities.set(quantityKey, basisQuantity); }
    ranked.push({ lot, index, basisCost, basisQuantity, quantityKey });
    maxCostDigits = Math.max(maxCostDigits, basisCost.sd()); maxQuantityDigits = Math.max(maxQuantityDigits, basisQuantity.sd());
    if (commonQuantity === undefined) commonQuantity = quantityKey; else if (quantityKey !== commonQuantity) sameQuantities = false;
  }
  const exactProducts = maxCostDigits + maxQuantityDigits <= D.precision;
  const compare = (a: RankedLot, b: RankedLot) => {
    // Equal denominators reuse a rounded multiplication; otherwise preserve baseline cross-products.
    const comparison = a.quantityKey === b.quantityKey ? (exactProducts && a.basisQuantity.isPositive() && !a.basisQuantity.isZero() ? a.basisCost.cmp(b.basisCost)
      : (a.sameQuantityCost ??= a.basisCost.mul(a.basisQuantity)).cmp(b.sameQuantityCost ??= b.basisCost.mul(b.basisQuantity)))
      : a.basisCost.mul(b.basisQuantity).cmp(b.basisCost.mul(a.basisQuantity));
    return (method === 'HIFO' ? -comparison : comparison) || a.index - b.index;
  };
  // With mixed denominators, rounded cross-products can produce nontransitive ties.
  // Preserve the baseline sort order in that rare case instead of changing the sort algorithm.
  return { ranked, compare, heapSafe: sameQuantities || exactProducts };
}
/** Pure planning: validates the entire instruction before the engine mutates any lot. */
export function planDisposal(position: Position, quantity: InstanceType<typeof D>, method: DisposalMethod, selections: LotSelection[] | undefined, head = 0, reserved?:ReadonlyMap<string,InstanceType<typeof D>>, feeInclusive=false): LotAllocation[] {
  validateDisposalMethod(method);
  if (method !== 'SPECIFIC' && selections !== undefined) throw new Error('lotSelections requires the SPECIFIC disposal method');
  const requested: { lot: Lot; quantity?: InstanceType<typeof D> }[] = [];
  let ranking: ReturnType<typeof rankLots> | undefined;
  if (method === 'SPECIFIC') {
    if (!Array.isArray(selections) || selections.length === 0) throw new Error('SPECIFIC disposal requires lotSelections');
    const byId = new Map(position.lots.map(lot => [lot.id, lot]));
    const ids = new Set<string>();
    let total = new D(0);
    for (const selection of selections) {
      if (!selection || typeof selection.lotId !== 'string') throw new Error('Invalid lot selection');
      if (ids.has(selection.lotId)) throw new Error('Duplicate lot selection');
      ids.add(selection.lotId);
      const lot = byId.get(selection.lotId), take = positive(selection.quantity, 'lot selection quantity');
      if (!lot || new D(lot.quantity).lte(0)) throw new Error(`Unknown or closed lot ${selection.lotId}`);
      if (take.gt(reserved?.has(lot.id)?new D(lot.quantity).sub(reserved.get(lot.id)!):lot.quantity)) throw new Error(`Lot selection exceeds available quantity ${selection.lotId}`);
      total = total.add(take); requested.push({ lot, quantity: take });
    }
    if (!total.eq(quantity)) throw new Error('Selected lot quantities must equal sale quantity');
  } else if (method === 'HIFO' || method === 'LOFO') {
    ranking = rankLots(position, method, feeInclusive);
  }
  const result: LotAllocation[] = [];
  let remaining = quantity;
  const takeLot = (lot: Lot, explicit?: InstanceType<typeof D>) => {
    if (remaining.isZero() || new D(lot.quantity).isZero()) return;
    const locked=reserved?.get(lot.id),available=locked?new D(lot.quantity).sub(locked):lot.quantity;
    if(locked&&new D(available).isZero())return;
    const take = explicit ?? D.min(remaining, available), full = take.eq(lot.quantity);
    const fraction = (value: string) => full ? new D(value) : new D(value).mul(take).div(lot.quantity).toDecimalPlaces(18);
    result.push({ lot, quantity: take, cost: fraction(lot.cost), accruedCost: fraction(lot.accruedCost ?? '0'), acquisitionFees: fraction(lot.remainingAcquisitionFees ?? '0') });
    remaining = remaining.sub(take);
  };
  if (method === 'FIFO') {
    for (let index = head; index < position.lots.length && remaining.gt(0); index++) takeLot(position.lots[index]);
  } else if (method === 'LIFO') {
    for (let index = position.lots.length - 1; index >= head && remaining.gt(0); index--) takeLot(position.lots[index]);
  } else if (ranking) {
    const { ranked, compare, heapSafe } = ranking;
    if (!heapSafe || ranked.length < 64 || quantity.lte(0) || quantity.gte(new D(position.quantity).div(4))) {
      ranked.sort(compare);
      for (const row of ranked) { takeLot(row.lot); if (remaining.isZero()) break; }
    } else {
      // Floyd heap construction is O(L); only the selected K lots are extracted.
      let size = ranked.length;
      const siftDown = (start: number) => {
        const value = ranked[start];
        let index = start;
        for (let child = index * 2 + 1; child < size; child = index * 2 + 1) {
          if (child + 1 < size && compare(ranked[child + 1], ranked[child]) < 0) child++;
          if (compare(value, ranked[child]) <= 0) break;
          ranked[index] = ranked[child]; index = child;
        }
        ranked[index] = value;
      };
      for (let index = (size >>> 1) - 1; index >= 0; index--) siftDown(index);
      while (size > 0 && remaining.gt(0)) {
        takeLot(ranked[0].lot);
        size--;
        if (size > 0) { ranked[0] = ranked[size]; siftDown(0); }
      }
    }
  } else for (const request of requested) { takeLot(request.lot, request.quantity); if (remaining.isZero()) break; }
  if (!remaining.isZero()) throw new Error('Lot quantity invariant violated');
  return result;
}
/** Cumulative allocation rounds boundaries, so rows conserve the total and never go negative. */
export function allocateMoney(total: InstanceType<typeof D>, quantities: InstanceType<typeof D>[]): InstanceType<typeof D>[] {
  if (quantities.length === 1) {
    if (quantities[0].lte(0)) throw new Error('Positive allocation quantity required');
    return [total.sub(0)];
  }
  const quantity = quantities.reduce((sum, value) => sum.add(value), new D(0));
  if (quantity.lte(0)) throw new Error('Positive allocation quantity required');
  let cumulative = new D(0), allocated = new D(0);
  return quantities.map((value, index) => {
    cumulative = cumulative.add(value);
    const boundary = index === quantities.length - 1 ? total : total.mul(cumulative).div(quantity).toDecimalPlaces(18);
    const portion = boundary.sub(allocated); allocated = boundary; return portion;
  });
}
