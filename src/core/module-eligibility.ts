import { nativeDecimalEnvironment } from './money.js';
import { supportedSecurityCurrency } from './security-currency.js';
import type { Instrument } from './types.js';
import { defaultModules, originalModuleDescriptors, originalRegistryDispatch, originalRegistryModules } from '../instruments/index.js';

/** Conservative eligibility check for retaining private mixed-asset state.
 * It only reads property descriptors, never consumer-defined module getters.
 * A false result requires canonical replay; it does not reject customization.
 */
export function nativeHistoricalModulesEligible():boolean {
  if(!nativeDecimalEnvironment())return false;
  const {registryPrototype,registryIterator,iteratorPrototype,iteratorNext}=originalRegistryDispatch;
  if(Object.getPrototypeOf(defaultModules)!==registryPrototype || Object.hasOwn(defaultModules,Symbol.iterator) ||
    Object.getOwnPropertyDescriptor(registryPrototype,Symbol.iterator)?.value!==registryIterator ||
    Object.getOwnPropertyDescriptor(iteratorPrototype,'next')?.value!==iteratorNext ||
    defaultModules.length!==originalRegistryModules.length)return false;
  for(let index=0;index<originalModuleDescriptors.length;index++) {
    const original=originalModuleDescriptors[index]!;
    if(Object.getOwnPropertyDescriptor(defaultModules,String(index))?.value!==original.module ||
      Object.getPrototypeOf(original.module)!==original.prototype)return false;
    const descriptors=Object.getOwnPropertyDescriptors(original.module);
    const keys=Reflect.ownKeys(original.descriptors);
    if(Reflect.ownKeys(descriptors).length!==keys.length)return false;
    for(const key of keys) {
      const expected=Reflect.get(original.descriptors,key) as PropertyDescriptor;
      const actual=Reflect.get(descriptors,key) as PropertyDescriptor|undefined;
      if(!actual || actual.value!==expected.value || actual.get!==expected.get || actual.set!==expected.set ||
        actual.enumerable!==expected.enumerable || actual.configurable!==expected.configurable || actual.writable!==expected.writable)return false;
    }
  }
  return true;
}

/** Existing USD profiles and the admitted foreign cash-security lifecycles keep
 * their economic state inside a single portfolio. Future foreign contract
 * profiles require their own checkpoint and partition admission. */
export function retainedCurrencyProfile(instrument:Instrument|null|undefined):boolean {
  if(instrument?.privateFundTerms||instrument?.absTerms||instrument?.structuredTerms||instrument?.assetClass==='loan'||instrument?.nominalDebtTerms||instrument?.noteTerms||instrument?.privateShareTerms||instrument?.couponEntitlement||instrument?.effectiveInterest||instrument?.tipsTerms||instrument?.treasuryFrn||instrument?.listedTerms||instrument?.securityCashPolicy)return false;
  if (instrument?.currency==='USD') return true;
  return !!instrument && supportedSecurityCurrency(instrument.currency) &&
    ['equity','bond','fund','discount-debt'].includes(instrument.assetClass);
}
