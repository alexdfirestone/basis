import type { Lot } from './types.js';
import { D, positive } from './money.js';

export interface PoolBasisChange { lot: Lot; oldCost: string; newCost: string }
const scale = 10n ** 18n;
// This lexical subset proves the existing monetary bounds directly: value < 10^30,
// at most 18 fractional places, and nonnegative. Scaling is exact BigInt arithmetic.
const canonicalAmount = /^(?:0|[1-9]\d{0,29})(?:\.\d{1,18})?$/;

function units(value: string, label: string): bigint {
  if (typeof value === 'string' && canonicalAmount.test(value)) {
    const point = value.indexOf('.');
    return point < 0 ? BigInt(value) * scale
      : BigInt(value.slice(0, point)) * scale + BigInt(value.slice(point + 1).padEnd(18, '0'));
  }
  // Keep established validation/errors for negative zero, leading zeros, longer
  // trailing-zero spellings, invalid types and out-of-range inputs.
  const normalized = positive(value, label, true).toFixed();
  const [whole, fraction = ''] = normalized.split('.');
  return BigInt(whole) * scale + BigInt(fraction.padEnd(18, '0'));
}
function amount(value: bigint): string {
  const whole = value / scale, fraction = (value % scale).toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole}${fraction ? `.${fraction}` : ''}`;
}
/** Integer rational rounding avoids Decimal precision loss before the 18-place boundary. */
function halfEven(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator, remainder = numerator % denominator;
  const doubled = remainder * 2n;
  return quotient + (doubled > denominator || (doubled === denominator && quotient % 2n !== 0n) ? 1n : 0n);
}
function inspect(lots: Lot[]) {
  const ids = new Set<string>();
  const open: { lot: Lot; quantity: bigint; cost: bigint }[] = [];
  let quantity = 0n, cost = 0n;
  for (const lot of lots) {
    if (!lot.id || ids.has(lot.id)) throw new Error('Pool requires unique nonempty lot IDs');
    ids.add(lot.id);
    const lotQuantity = units(lot.quantity, 'pool lot quantity'), lotCost = units(lot.cost, 'pool lot cost');
    if (lotQuantity === 0n) {
      if (lotCost !== 0n) throw new Error('Closed pool lot retains cost');
      continue;
    }
    open.push({ lot, quantity: lotQuantity, cost: lotCost }); quantity += lotQuantity; cost += lotCost;
  }
  return { open, quantity, cost };
}

/**
 * Plans proportional clean-basis allocation without changing lots or original acquisition data.
 * Cumulative rounded boundaries guarantee an exact total and nonnegative allocations.
 * Quantities and cost use integer arithmetic at 18 decimal places, including intermediate ratios.
 */
export function rebasePool(lots: Lot[], totalCost?: InstanceType<typeof D>): PoolBasisChange[] {
  const pool = inspect(lots);
  const target = totalCost === undefined ? pool.cost : units(totalCost.toFixed(), 'pool total cost');
  if (pool.quantity === 0n) {
    if (target !== 0n) throw new Error('Cannot assign nonzero cost to an empty pool');
    return [];
  }
  let cumulativeQuantity = 0n, allocated = 0n;
  return pool.open.map(({ lot, quantity }, index) => {
    cumulativeQuantity += quantity;
    const boundary = index === pool.open.length - 1 ? target : halfEven(target * cumulativeQuantity, pool.quantity);
    const cost = boundary - allocated; allocated = boundary;
    return { lot, oldCost: lot.cost, newCost: amount(cost) };
  });
}

/** Sale cost is calculated once for the whole pool; complete liquidation takes the exact residual. */
export function pooledSaleCost(lots: Lot[], quantity: string): string {
  const pool = inspect(lots), requested = units(quantity, 'pooled sale quantity');
  if (requested <= 0n) throw new Error('Pooled sale quantity must be positive');
  if (requested > pool.quantity) throw new Error('Pooled sale exceeds available quantity');
  return amount(requested === pool.quantity ? pool.cost : halfEven(pool.cost * requested, pool.quantity));
}
