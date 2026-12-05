import { absMutations } from './abs-checks.js';
import { agencyMutations } from './agency-checks.js';
import { loanMutations } from './loan-checks.js';
import type { InstrumentModule } from '../core/types.js';
import { D } from '../core/money.js';
import { AssetCheckFailure, type AssetCheckOptions } from './checks.js';
import type { AssetValidationProfile } from './registry.js';
import { termSemanticMutations } from './term-module-checks.js';
import { noteSemanticMutations } from './memory-note-checks.js';

export interface SemanticMutation { id: string; target: keyof InstrumentModule; description: string; module: InstrumentModule }
export function semanticMutations(base: InstrumentModule): SemanticMutation[] {
  if(base.assetClass==='structured-note')return noteSemanticMutations(base);
  if(base.assetClass==='abs-class')return absMutations(base);
  if(base.assetClass==='agency-mbs')return agencyMutations(base);
  if(base.assetClass==='loan')return loanMutations(base);
  if(['fx-forward','floating-rate-note','listed-option','repo','swap','otc-rate-option','private-fund'].includes(base.assetClass))return termSemanticMutations(base);
  if (base.assetClass === 'future') return [
    { id:'accept-foreign-currency',target:'validate',description:'Wrong currency is silently admitted',module:{...base,validate(i){if(i.currency!=='USD')return;base.validate(i)}} },
    { id:'future-purchase-principal',target:'tradePrincipal',description:'Futures incorrectly accept cash-security purchases',module:{...base,tradePrincipal(){return '1'}} },
    { id:'future-without-settlement',target:'marketValue',description:'Futures value without settlement state',module:{...base,marketValue(){return '1'}} },
    { id:'phantom-future-accrual',target:'accruedInterest',description:'Futures accrue coupon income',module:{...base,accruedInterest(){return '1'}} },
  ];
  const common: SemanticMutation[] = [
    { id: 'accept-foreign-currency', target: 'validate', description: 'Wrong currency is silently admitted', module: { ...base, validate(i) { if (i.currency !== 'USD') return; base.validate(i); } } },
    { id: 'zero-principal', target: 'tradePrincipal', description: 'Trades have no clean principal', module: { ...base, tradePrincipal() { return '0'; } } },
    { id: 'wrong-price-scale', target: 'tradePrincipal', description: 'Principal is overstated by one percent', module: { ...base, tradePrincipal(i, q, p) { return new D(base.tradePrincipal(i, q, p)).mul('1.01').toFixed(); } } },
    { id: 'zero-market-value', target: 'marketValue', description: 'Holdings are valued at zero', module: { ...base, marketValue() { return '0'; } } },
    { id: 'drop-fractional-quantity', target: 'tradePrincipal', description: 'Fractional units are truncated', module: { ...base, tradePrincipal(i, q, p) { return base.tradePrincipal(i, new D(q).floor().toFixed(), p); } } },
  ];
  if (base.assetClass==='fund'||base.assetClass==='discount-debt') return [...common,
    {id:'phantom-lifecycle-accrual',target:'accruedInterest',description:'Already recognized lifecycle income is counted twice',module:{...base,accruedInterest(){return '1'}}},
  ];
  return base.assetClass === 'equity' ? [...common,
    { id: 'phantom-equity-accrual', target: 'accruedInterest', description: 'Equities incorrectly accrue interest', module: { ...base, accruedInterest() { return '1'; } } },
  ] : [...common,
    { id: 'missing-bond-accrual', target: 'accruedInterest', description: 'Purchased/earned accrual disappears', module: { ...base, accruedInterest() { return '0'; } } },
    { id: 'wrong-day-count', target: 'accruedInterest', description: 'ACT/365 is replaced by US 30/360', module: { ...base, accruedInterest(i, q, date) { return base.accruedInterest({ ...i, dayCount: '30/360' }, q, date); } } },
    { id: 'ignore-face-denomination', target: 'tradePrincipal', description: 'Every bond is treated as 100 face', module: { ...base, tradePrincipal(i, q, p) { return base.tradePrincipal({ ...i, faceValue: '100' }, q, p); } } },
  ];
}

export function runMutationCampaign(profile: AssetValidationProfile, base: InstrumentModule, options: AssetCheckOptions) {
  // A broken reference cannot get credit for rejecting mutations.
  const control = profile.check(base, options);
  const outcomes = semanticMutations(base).map(mutation => {
    try {
      profile.check(mutation.module, options);
      return { id: mutation.id, target: mutation.target, description: mutation.description, status: 'survived' as const };
    } catch (error) {
      if (error instanceof AssetCheckFailure) return { id: mutation.id, target: mutation.target, description: mutation.description,
        status: 'killed' as const, assertion: error.message, reproduction: error.reproduction };
      return { id: mutation.id, target: mutation.target, description: mutation.description, status: 'error' as const,
        error: error instanceof Error ? error.stack : String(error) };
    }
  });
  return { control, outcomes, passed: outcomes.every(outcome => outcome.status === 'killed'),
    killed: outcomes.filter(outcome => outcome.status === 'killed').length, total: outcomes.length,
    scope: 'Reviewed semantic fault injections in each module method; not an exhaustive source-mutation score.' };
}
