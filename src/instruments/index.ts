import { absModule } from './abs-class.js';
import { agencyModule } from './structured.js';
import { loanModule } from './loan.js';
import {privateFundModule} from './private-fund.js';
import { rateOptionModule } from './otc-rate-option.js';
import {memoryNoteModule} from './memory-note.js';
import { termModules } from './term-contracts.js';
import { equityModule } from './equity.js';
import { bondModule } from './bond.js';
import { fundModule, discountDebtModule, futuresModule } from './expansion.js';
export { equityModule, bondModule };
export const defaultModules = [equityModule, bondModule, fundModule, discountDebtModule, futuresModule, memoryNoteModule,...termModules,rateOptionModule,loanModule,agencyModule,absModule,privateFundModule];
export const originalRegistryModules = Object.freeze(defaultModules.map(module=>Object.freeze({module,assetClass:module.assetClass})));

// Checkpoint reuse is safe only under the original complete module registry.
// Capture descriptors here, before consumers can customize exported modules.
// In particular, later eligibility checks must not invoke consumer getters.
function immutableDescriptors(module:object){
  const descriptors=Object.getOwnPropertyDescriptors(module);
  for(const key of Reflect.ownKeys(descriptors))Object.freeze(Reflect.get(descriptors,key));
  return Object.freeze(descriptors);
}
export const originalModuleDescriptors = Object.freeze(defaultModules.map(module=>Object.freeze({
  module,
  prototype:Object.getPrototypeOf(module),
  descriptors:immutableDescriptors(module),
})));

// Capture registry dispatch at public module initialization, before consumers can
// customize it. Array entries() obtains the iterator prototype independently.
const registryPrototype = Object.getPrototypeOf(defaultModules);
const iteratorPrototype = Object.getPrototypeOf([].entries());
export const originalRegistryDispatch = Object.freeze({
  registryPrototype,
  registryIterator: Object.getOwnPropertyDescriptor(registryPrototype, Symbol.iterator)!.value,
  iteratorPrototype,
  iteratorNext: Object.getOwnPropertyDescriptor(iteratorPrototype, 'next')!.value,
});
