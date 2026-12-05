import { absChecks } from './abs-checks.js';
import { agencyChecks } from './agency-checks.js';
import { loanChecks } from './loan-checks.js';
import {privateFundChecks} from './private-fund-checks.js';
import {runNoteModuleChecks} from './memory-note-checks.js';
import type { AssetClass, InstrumentModule } from '../core/types.js';
import { defaultModules } from '../instruments/index.js';
import { runAssetChecks, type AssetCheckOptions } from './checks.js';
import { runExpansionModuleChecks } from './expansion-module-checks.js';
import { runTermModuleChecks } from './term-module-checks.js';

export interface AssetValidationProfile {
  assetClass: AssetClass;
  version: number;
  moduleFile: string;
  coverageHelpers?: string[];
  unitFile: string;
  scope: string[];
  unsupported: string[];
  check: (module: InstrumentModule, options: AssetCheckOptions) => ReturnType<typeof runAssetChecks>;
}
/** Explicit admission registry: adding a production module never grants validation. */
export const assetValidationProfiles: readonly AssetValidationProfile[] = [
  {assetClass:'abs-class',version:1,moduleFile:'instruments/abs-class.js',coverageHelpers:['core/structured-principal.js','core/structured-trades.js','core/structured-remittance.js'],unitFile:'asset-abs-class.test.js',
    scope:['USD declared cash-paying ABS classes; exact class balances, rounded displayed factors, registered original-face holders and confirmed cash and interest at effect/payment',
      'Canonical same trust statement across class and portfolios, supplied clean and ex-claim accrued marks, expensed fees and six settlement-boundary transfer selectors'],
    unsupported:['Default prediction, price or prepayment modelling, arbitrary waterfall rules, noncash impairments, floating-rate modelling or positive accrued transfers'],check:absChecks},
  {assetClass:'agency-mbs',version:1,moduleFile:'instruments/structured.js',coverageHelpers:['core/structured-trades.js','core/structured-remittance.js'],unitFile:'asset-agency-mbs.test.js',
    scope:['USD confirmed agency pass-throughs, dated supplied factors, 45/55/75-day month pairs and declared scheduled/prepaid principal plus fixed monthly coupon',
      'Original-face ownership, current-principal clean and ex-claim accrued marks, confirmed receivables/payment and six settled zero-accrual transfer policies'],
    unsupported:['Pricing, prepayment prediction, positive accrued transfers, unspecified settlement entitlement or unnamed securitization waterfalls'],check:agencyChecks},
  {assetClass:'loan',version:3,moduleFile:'instruments/loan.js',coverageHelpers:['core/loan-facility.js','core/loan-principal.js','core/loan-workout.js','core/loan-exchange.js'],unitFile:'asset-loan-facility.test.js',
    scope:['Fungible performing USD revolving and delayed-draw term facilities, explicit funded and undrawn policies, ACT/360 and ACT/365F',
      'Supplied clean marks, fixed and explicitly reset interest, commitment and upfront fee elections, PIK and six principal repayment methods','Explicit default/cure and nonaccrual, reversal, confirmed direct basis write-down, charge-off, retained legal rights and subsequent collections','Confirmed full legal extinguishment into cash, native USD equity and fixed delayed-draw replacement debt'],
    unsupported:['Secondary trading, EIR, statutory tax, credit allowances, other restructuring elections, loss prediction and structured-credit waterfalls'],check:loanChecks},
  {assetClass:'private-fund',version:1,moduleFile:'instruments/private-fund.js',unitFile:'private-fund.test.js',coverageHelpers:['core/private-fund.js','core/private-fund-types.js','core/private-fund-distribution.js','core/private-fund-transfer.js','core/private-fund-order.js','core/private-fund-roots.js','reports/private-fund.js'],
    scope:['Registered USD LP primary commitment, confirmed inside-fund investment and expensed calls, prefunded gross settlement and holder-scoped post-notice NAV, distributions and linked refunds, gross offset, bounded recall rights, legal expiry, gross secondary transfers, confirmed cancellation, primary multiples and certified ACT/365F investor returns'],
    unsupported:['FX and unit trading, investment pricing, forecast notices and waterfall calculations'],check:privateFundChecks},
  {assetClass:'structured-note',version:1,moduleFile:'instruments/memory-note.js',coverageHelpers:['core/profile-trade-cash.js','core/note-observations.js','core/note-holder.js','reports/structured-notes.js'],unitFile:'memory-note.test.js',scope:['USD, cash-settled three-asset worst-of memory autocalls with explicit eligible source observations and settled note units','Separate coupon and principal claims, whole-account half-even confirmations, cumulative physical lot basis and supplied ex-claim values'],unsupported:['Barclays best-performer escape, adjusted corporate terms, physical delivery, forward pricing and inferred observation publication'],check:runNoteModuleChecks},
  { assetClass: 'equity', version: 8, coverageHelpers:['core/profile-trade-cash.js','core/private-shares.js','core/profile-valuations.js','reports/private-shares.js','core/financing-types.js','core/financing.js','core/financing-custody.js','core/financing-cash.js','reports/financing.js','reports/financing-detail.js','core/financing-security-collateral.js','core/action-terms.js','core/action-book.js','core/action-reorganization.js','core/security-actions.js'], moduleFile: 'instruments/equity.js', unitFile: 'asset-equity.test.js',
    scope: ['Confirmed USD legal private shares, dated per-share values, record-close dividends and return of capital with explicit confirmed cash or delivered shares', 'Prefunded named equity borrow, short sale, cover, lending and segregated collateral', 'USD/EUR/GBP/CHF/CAD/AUD/JPY cash equities in a USD base book', 'Fractional acquisition lots; all six disposal policies and explicit local/USD basis', 'Supplied cash dividends, trade-date positions, explicit settlement and foreign cash/obligation FX','USD stock-only splits, mergers and spin-offs with explicit ratios and basis allocation','Explicit whole-position cash-only tender with lot-level proceeds, basis and realized gain','SECURITY_CASH_MINOR_V1 confirmed settled register, account-level CIL, cross-currency splits, spinoffs and mixed mergers under two explicit holder policies, confirmed whole or partial tender, detached gross income and tax recovery, and primary subscription rights'],
    unsupported: ['Unfunded short sales and unprofiled margin agreements', 'Deriving election outcomes, due bills or intervening trades at a locked register, secondary rights trades, tax filing or deriving statutory boot'],
    check: (module, options) => runAssetChecks('equity', module, options) },
  { assetClass: 'bond', version: 11, coverageHelpers: ['core/bond-conversion.js','core/bond-options.js','core/nominal-debt.js','reports/nominal-debt.js','core/dated-eir.js','core/tips.js','core/tips-ledger.js','reports/tips.js','core/financing-types.js','core/financing.js','core/financing-custody.js','core/financing-cash.js','reports/financing.js','reports/financing-detail.js','core/financing-bond.js','core/coupon-entitlement.js','core/coupon-events.js','core/discounted-coupon-pool.js','core/security-currency.js','core/coupon-transfer.js','core/bond-eir.js','core/discounted-coupon.js'], moduleFile: 'instruments/bond.js', unitFile: 'asset-bond.test.js',
    scope: ['Confirmed physical conversion with explicit price evidence, pending share rights, fractional cash, and native delivered shares','Confirmed pro-rata issuer calls and specific holder put elections, with separate exercise and cash settlement','Confirmed registered USD nominal-cost amortizing principal, pro rata across entitled units, with aggregate principal cash rounding','Dated semiannual USD EIR using ACT/ACT ICMA coupons and original ACT/365F annual yields under explicit unadjusted schedules','USD TIPS with observed daily index ratios, indexed coupon and maturity floors','Named regular ICMA short bond with same-day coupon reset', 'USD/EUR/GBP/CHF/CAD/AUD/JPY fixed-rate bonds; local clean quotes per 100 face and USD book', 'Regular annual/semiannual/quarterly/monthly and explicit first/last short/long stub schedules', 'ACT/365(F), ACT/360, ACT/ACT ISDA/ICMA, US and European 30/360; purchased accrual and six disposal policies','Explicit bounded holiday calendars with separately retained accrual/payment dates and deferred coupon receivables','Legacy contractual maturity redemption after required final coupon with complete local/base lot disposals','Legacy coupon-date ex-coupon trades after prior-close entitlement payment, or with no prior-close holdings', 'Explicit UK_GILT_SETTLED_NOMINAL and SETTLED_CUM_THROUGH_EX_DATE_NOMINAL interim-only regular ICMA period: timely full settlement, settled registration, detachment, carry roll and confirmed issuer receipt', 'Nominal coupon claims survive partial/full source-lot disposal; immutable purchased accrual, signed current carry, aggregate cash rounding, local/USD income and FX, all six disposal methods','One linked cum transfer per registered account, simultaneous partial or late DVP, gross issuer/account passthrough and separate counterparty settlement FX','Clean-only pooled basis; FIFO purchased-accrual, fee and nominal signed-carry lineage; physical lots distinct from virtual original-yield cohorts','Ordinary USD regular 365-day annual positive-cashflow bonds, explicit effective-interest recognition dates and original-yield cohorts under all six disposal methods', 'Explicit synthetic USD/GBP final coupon assignment with discounted retained claims, separate security/claim original-yield carrying and historical FX; claims survive partial or full security disposal'],
    unsupported: ['Early-adjusted coupon/principal payments needing unearned-income offsets', 'Legacy settlement spanning unpaid future coupon entitlement or deferred-payment gap', 'Final periods/principal entitlement and multiple annotated periods; partial settlement and due bills outside the explicit single-transfer gross-passthrough profile', 'Effective interest outside the declared USD annual and dated ordinary and USD/GBP synthetic assignment profiles; negative clean scheduled carrying, secondary trading of detached claims and ex-only acquisitions', 'Floating rates, default/impairment, withholding and statutory tax treatment', 'Automatically maintained global holiday calendars'],
    check: (module, options) => runAssetChecks('bond', module, options) },
  ...(['fund','discount-debt','future'] as const).map(assetClass=>({assetClass,version:assetClass==='fund'?3:2,...(assetClass==='future'?{coverageHelpers:['core/listed-futures.js','core/listed-schema.js','core/listed-position.js','core/listed-native.js','core/listed-book.js','reports/listed-book.js']}:{}),moduleFile:'instruments/expansion.js',unitFile:'asset-expansion-modules.test.js',
    scope:assetClass==='fund'?['Long-only USD/EUR/GBP/CHF/CAD/AUD/JPY shares in a USD book, prior-close entitlement, local/base issuer-classified cash/reinvested distributions and pooled basis','SECURITY_CASH_MINOR_V1 subscription escrow and confirmed NAV units, immediate cash redemption, primary rights, declared gross income and explicitly classified withholding']:
      assetClass==='discount-debt'?['USD/EUR/GBP/CHF/CAD/AUD/JPY discount debt in a USD book, explicit local straight-line/effective-interest accretion and FX at recognition, maturity, clean quotes per 100 face']:
        ['Legacy USD cash settlement and prefunded CME normal USD identified lots, partial closes, daily variation, rolls and covered Treasury delivery'],
    unsupported:assetClass==='fund'?['Deriving withholding or tax classifications, partial/failed NAV issuance, due bills, secondary rights trading, shorts']:
      assetClass==='discount-debt'?['Default/impairment, calls, taxes, premium amortization']:
        ['Special notional values, daily value adjustments, cross-margining and delivery outside the named Treasury profile'],
    check:(module:InstrumentModule,options:AssetCheckOptions)=>runExpansionModuleChecks(assetClass,module,options)})),
  {assetClass:'otc-rate-option',version:1,moduleFile:'instruments/otc-rate-option.js',unitFile:'otc-rate-options.test.js',
    coverageHelpers:['core/otc-types.js','core/otc-terms.js','core/otc-ledger.js','core/otc-rate-options.js','reports/otc.js'],
    scope:['USD cap and floor series with allocated premiums and individually confirmed fixings','European swaption with confirmed cash PV annuity or delivery of an identified matching SOFR OIS'],
    unsupported:['Optional early exercise, inferred exercise, computed annuities or volatility model pricing'],
    check:(module,options)=>runTermModuleChecks('otc-rate-option',module,options)},
  ...(['fx-forward','floating-rate-note','listed-option','repo','swap'] as const).map(assetClass=>({assetClass,version:assetClass==='floating-rate-note'?2:assetClass==='repo'?3:assetClass==='listed-option'?2:1,...(assetClass==='repo'?{coverageHelpers:['core/financing-types.js','core/financing.js','core/financing-custody.js','core/financing-security-collateral.js','core/financing-repo.js','reports/financing.js','reports/financing-detail.js']}:{}),...(assetClass==='listed-option'?{coverageHelpers:['core/listed-options.js','core/listed-schema.js','core/listed-position.js','core/listed-native.js','core/listed-book.js','reports/listed-book.js']}:{}),moduleFile:'instruments/term-contracts.js',unitFile:'asset-term-modules.test.js',
    ...(assetClass==='floating-rate-note'?{coverageHelpers:['instruments/treasury-frn.js']}:{}),
    ...(assetClass==='fx-forward'?{coverageHelpers:['core/otc-types.js','core/otc-terms.js','core/otc-ledger.js','reports/otc.js']}:assetClass==='swap'?{coverageHelpers:['core/otc-types.js','core/otc-terms.js','core/otc-ledger.js','core/otc-accrual.js','core/otc-trs.js','core/otc-xccy.js','core/otc-credit.js','reports/otc.js']}:{}),
    scope:assetClass==='fx-forward'?['Explicit USD-settled NDF and gross deliverable FX swap','USD-base, zero-upfront deliverable forward, explicit signed clean marks and two-currency delivery']:
      assetClass==='floating-rate-note'?['Legacy USD par-issue subscription with explicit ACT/365 coupon schedule and fixings', 'USD Treasury secondary purchases and sales, supplied converted 13-week bill index rates, daily ACT/360 accrual, zero floor and original-issue/payment lockouts', 'Regular business-day quarter boundaries, confirmed aggregate minor-unit coupon and settlement cash, purchased accrued and fee lineage, all six disposal methods including clean-only pooled basis', 'Explicit immutable auction completeness and holiday calendars, maturity principal and zero coupon quarters']:
      assetClass==='listed-option'?['Legacy European cash options plus supplied premium marks, named long/short lots, American/European settlement, covered physical delivery and adjusted claims']:
      assetClass==='repo'?['Legacy fixed-rate repo and named prefunded USD ACT/360 secured repo, margin calls and substitutions']:
      ['USD SOFR OIS, USD equity TRS, two-currency fixed/fixed XCCY and cash or physically settled USD CDS under named synthetic contracts','USD fixed-notional fixed/floating swap, explicit ACT/365 periods/fixings, signed clean marks and net cash settlement'],
    unsupported:assetClass==='fx-forward'?['Foreign settlement for NDFs, upfront premium for deliverable forwards, cross-contract netting']:
      assetClass==='floating-rate-note'?['Secondary trading outside the named Treasury profile; discount/premium amortization, compound overnight coupons and defaults', 'Exceptional weekly auction calendars, adjusted or delayed coupon payment boundaries, and bitemporal revisions of instrument index observations', 'Automatic market-data normalization from auction high discount rates or inferred future rates']:
      assetClass==='listed-option'?['Futures-style premium, uncovered physical delivery, automatic exercise inference and unsupplied pricing']:
      assetClass==='repo'?['Collateral reuse, unprofiled early termination, cross-contract funding and default liquidation']:
      ['Curve pricing, collateral discounting, early termination of SOFR OIS, multi-currency CDS'],
    check:(module:InstrumentModule,options:AssetCheckOptions)=>runTermModuleChecks(assetClass,module,options)})),
];

export function verifyValidationRegistry(modules = defaultModules, profiles = assetValidationProfiles): void {
  const moduleIds = new Set(modules.map(module => module.assetClass)), profileIds = new Set(profiles.map(profile => profile.assetClass));
  if (moduleIds.size !== modules.length || profileIds.size !== profiles.length) throw new Error('Duplicate asset module or validation profile');
  if (!modules.length || moduleIds.size !== profileIds.size || [...moduleIds].some(id => !profileIds.has(id))) throw new Error('Every production asset module requires its own validation profile and oracle');
  for (const profile of profiles) {
    if (!profile.scope.length || !profile.unsupported.length || typeof profile.check !== 'function' || !profile.moduleFile || !profile.unitFile || !Number.isSafeInteger(profile.version) || profile.version < 1) throw new Error('Incomplete validation profile');
    if (profile.coverageHelpers !== undefined && (!Array.isArray(profile.coverageHelpers) ||
      new Set(profile.coverageHelpers).size !== profile.coverageHelpers.length ||
      profile.coverageHelpers.some(file => typeof file !== 'string' || file === profile.moduleFile ||
        !/^(?:core|reports|instruments)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.js$/.test(file)))) {
      throw new Error('Invalid financial helper coverage ownership');
    }
  }
}
