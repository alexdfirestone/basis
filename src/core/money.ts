import { Decimal } from 'decimal.js';

// A private constructor prevents consumers from altering the accounting precision.
// Three bounded decimal inputs can require 144 significant digits before an
// invoice is rounded once to 18 places (quantity × face value × price/rate).
export const D = Decimal.clone({ precision: 160, rounding: Decimal.ROUND_HALF_EVEN });
// Decimal exports its mutable methods and configuration. A retained write
// validator is only valid under the dispatch and settings of its source
// replay. Read descriptors so eligibility probes never call custom getters.
export function captureDecimalEnvironment(...targets:object[]):()=>boolean {
  const snapshots=targets.map(target=>({
    target,prototype:Object.getPrototypeOf(target),
    descriptors:Reflect.ownKeys(target).map(key=>[key,Object.getOwnPropertyDescriptor(target,key)!] as const),
  }));
  return ()=>{
    for(const {target,prototype,descriptors} of snapshots){
      if(Object.getPrototypeOf(target)!==prototype||Reflect.ownKeys(target).length!==descriptors.length)return false;
      for(const [key,original] of descriptors){
        const current=Object.getOwnPropertyDescriptor(target,key);
        if(!current||current.value!==original.value||current.get!==original.get||current.set!==original.set||
          current.enumerable!==original.enumerable||current.writable!==original.writable||current.configurable!==original.configurable)return false;
      }
    }
    return true;
  };
}
export const nativeDecimalEnvironment=captureDecimalEnvironment(D,D.prototype);
const validatedNumbers = new Map<string, Decimal>();
const validatedDates = new Set<string>();
const validationCacheLimit = 4096;
export function decimal(value: string, label = 'amount'): Decimal {
  const cached = validatedNumbers.get(value);
  // Decimal instances expose mutable internals; callers always receive their own copy.
  if (cached) return new D(cached);
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error(`Invalid ${label}`);
  const result = new D(value);
  if (!result.isFinite() || result.abs().gte('1e30') || result.decimalPlaces() > 18) throw new Error(`Out of range ${label}`);
  if (validatedNumbers.size >= validationCacheLimit) validatedNumbers.clear();
  validatedNumbers.set(value, new D(result));
  return result;
}
export function positive(value: string | undefined, label: string, zero = false): Decimal {
  const number = decimal(value ?? '', label);
  if (zero ? number.lt(0) : number.lte(0)) throw new Error(`${label} must be ${zero ? 'nonnegative' : 'positive'}`);
  return number;
}

/** Bounded ledger amounts retain 18 fractional places; reports may be wider. */
export function assertLedgerAmount(value: Decimal, label = 'ledger amount'): void {
  if (!value.isFinite() || value.e >= 30 || value.decimalPlaces() > 18) throw new Error(`Out of range ${label}`);
}
// Validated input/held quantities have at most 48 significant digits. Their
// sum/difference is exact at precision 160, but the resulting holding must stay
// inside the same domain accepted by instrument valuation and lot arithmetic.
export function quantityAfter(current: Decimal, change: Decimal, subtract = false): Decimal {
  const next = subtract ? current.sub(change) : current.add(change);
  if (next.isNegative() && !next.isZero() || next.e >= 30) throw new Error('Position quantity exceeds supported range');
  return next;
}
export function validDate(value: string): void {
  if (validatedDates.has(value)) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new Error(`Invalid date: ${value}`);
  if (validatedDates.size >= validationCacheLimit) validatedDates.clear();
  validatedDates.add(value);
}

const validatedTimestamps = new Set<string>();
export function validTimestamp(value: string): void {
  if (validatedTimestamps.has(value)) return;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)) || Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) throw new Error('recordedAt must be a UTC ISO timestamp');
  validDate(value.slice(0, 10));
  if (validatedTimestamps.size >= 4096) validatedTimestamps.clear();
  validatedTimestamps.add(value);
}
