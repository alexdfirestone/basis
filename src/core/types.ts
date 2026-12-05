import type { AbsTerms,AbsStatement } from '../instruments/abs-class.js';
import type { AgencyTerms } from '../instruments/structured.js';
import type { StructuredEventType, StructuredState, StructuredReport } from './structured-remittance.js';
import type { ExchangeCash, ExchangeLeg, ExchangeLineage } from './loan-exchange.js';
import type { CreditEventType, CreditTerms, CreditState, RightItem } from './loan-workout.js';
import type { LoanTerms } from '../instruments/loan.js';
import type { LoanEventType, LoanFacility, LoanExposure } from './loan-facility.js';
import type {BondConversion} from './conversion-types.js';
import type {BondOptionsState} from './bond-option-types.js';
import type {NominalDebtTerms,NominalDebtPosition} from './nominal-debt.js';
import type {NoteTerms,NoteHolderFix,NoteCashClaim} from './memory-note-types.js';
import type {PrivateShareTerms,PrivateShareClaim} from './private-share-types.js';
import type {TreasuryFrnTerms} from '../instruments/treasury-frn.js';
import type { BorrowSelection, FinancingEventType, FinancingReport, FinancingState, RepoSettlementProfile, ShortOpeningCashPolicy, ShortSelector } from './financing-types.js';
import type {ListedInstruction,ListedTerms} from './listed-schema.js';
import type {ListedMetadata} from './listed-native.js';
import type {reportListedBook} from '../reports/listed-book.js';
import type { OtcEventType,OtcLot,OtcTerms,ValuedOtcLot } from './otc-types.js';
import type {TipsTerms,TipsState,TipsLotData} from './tips-types.js';
import type { CouponEntitlementTerms } from './coupon-entitlement.js';
import type { BondScheduleOptions } from './calendar.js';
import type { DayCountConvention } from './day-count.js';
import type { ActionTerms, CashClaim, RightTerms, SecurityRegister } from './action-terms.js';
import type {FundState,PrivateFundTerms,PrivateFundInstruction} from './private-fund-types.js';
export type TermAssetClass = 'fx-forward' | 'floating-rate-note' | 'listed-option' | 'repo' | 'swap';
export type AssetClass = 'structured-note' | 'abs-class' | 'agency-mbs' | 'loan' | TermAssetClass | 'private-fund' | 'otc-rate-option' | 'equity' | 'bond' | 'fund' | 'discount-debt' | 'future';
export interface EirTerms {cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1';cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1';profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1'|'EFFECTIVE_ANNUAL_ACT365F_SEMIANNUAL_ICMA_USD_V1'|'DISCOUNTED_COUPON_ASSIGNMENT_USD_V1'|'DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1';recognitionFx?:Readonly<Record<string,string>>;assignmentDate?:string;recognitionDates:readonly string[]}
export interface EirClaim {
  acquisitionId:string;originalQuantity:string;nominal:string;originalContra:string;originalNet:string;remainingNet:string;
  currency:string;acquisitionFx:string;paymentFx?:string;claimRealizedFx?:string;annualYield:string;nominalBase:string;originalContraBase:string;originalNetBase:string;remainingBase:string;
}
export interface EirCohort {
  acquisitionId:string;settlementDate:string;originalQuantity:string;quantity:string;originalClean:string;originalAccrued:string;
  acquisitionFx?:string;baseCleanCarrying?:string;dirtyInvoice:string;effectiveAnnualYield:string;pvResidual:string;cleanCarrying:string;lastRecognition:string;
  flows:readonly {date:string;couponPerUnit:string;principalPerUnit:string;originalCouponAmount?:string;originalPrincipalAmount?:string}[];
  movements:readonly {eventId:string;date:string;type:'AMORTIZE'|'DISPOSE'|'ASSIGN';previousQuantity:string;nextQuantity:string;previousCarrying:string;nextCarrying:string;previousBaseCarrying?:string;nextBaseCarrying?:string;recognitionFx?:string}[];
}
export interface Instrument {
  structuredTerms?:AgencyTerms;absTerms?:AbsTerms;
  loanTerms?:LoanTerms; creditTerms?:CreditTerms;
  tipsTerms?:TipsTerms;
  nominalDebtTerms?:NominalDebtTerms;
  noteTerms?:NoteTerms;privateShareTerms?:PrivateShareTerms;
  effectiveInterest?:EirTerms;
  treasuryFrn?:TreasuryFrnTerms;
  listedTerms?:ListedTerms;
  securityCashPolicy?:'SECURITY_CASH_MINOR_V1'; rightsTerms?:RightTerms;
  privateFundTerms?:PrivateFundTerms;
  otcTerms?:OtcTerms;
  couponEntitlement?:CouponEntitlementTerms;
  id: string; assetClass: AssetClass; currency: string; name: string;
  accretionMethod?: 'STRAIGHT_LINE' | 'EFFECTIVE_INTEREST'; multiplier?: string; expiryDate?: string;
  payCurrency?: string; payAmount?: string; receiveCurrency?: string; receiveAmount?: string;
  paymentDates?: readonly string[]; spread?: string; strike?: string; optionType?: 'CALL' | 'PUT';
  repoProfile?:'SECURED_REPO_ACT_360_V1'; repoSide?: 'BORROW' | 'LEND'; principal?: string; collateralInstrumentId?: string; collateralQuantity?: string;
  notional?: string; fixedRate?: string; swapSide?: 'PAY_FIXED' | 'RECEIVE_FIXED';
  couponRate?: string; faceValue?: string; couponFrequency?: number;
  issueDate?: string; maturityDate?: string; dayCount?: DayCountConvention; schedule?: BondScheduleOptions;
}
export type TermEventType = 'FX_SPOT' | 'FORWARD_OPEN' | 'FORWARD_DELIVER' | 'FRN_SUBSCRIBE' | 'FRN_FIX' | 'FRN_COUPON' | 'FRN_REDEEM' |
  'OPTION_OPEN' | 'OPTION_EXPIRE' | 'REPO_OPEN' | 'REPO_CLOSE' | 'SWAP_OPEN' | 'SWAP_FIX' | 'SWAP_PAY' | 'SWAP_SETTLE';
export type EventType = 'OPENING_CUSTODY' | 'EQUITY_DIVIDEND_EX' | 'EQUITY_DIVIDEND_PAYMENT' | StructuredEventType | 'LOAN_EXCHANGE' | CreditEventType | LoanEventType | 'BOND_CONVERT_PHYSICAL'|'BOND_CONVERSION_DELIVERY'|'BOND_CALL_NOTICE'|'BOND_PUT_NOTICE'|'BOND_PUT_WITHDRAW'|'BOND_PUT_REGISTER'|'BOND_REGISTERED_COUPON_DUE'|'BOND_OPTION_EXERCISE'|'BOND_OPTION_CASH_PAYMENT'|'BOND_PRINCIPAL_PAYMENT' | 'TIPS_INDEX' | FinancingEventType | 'PRIVATE_FUND' | 'SECURITY_ACTION' | OtcEventType | 'NOTE_HOLDER_FIX'|'NOTE_CASH_PAYMENT'|'PRIVATE_SHARE_DISTRIBUTION_FIX'|'PRIVATE_SHARE_DISTRIBUTION_PAY'|TermEventType | 'BOND_EIR_DETACH'|'BOND_EIR_ROLL'|'BOND_EIR_CLAIM_PAYMENT'|'BOND_AMORTIZE'| 'BOND_DELIVERY'|'BOND_DUE_BILL_FIX'|'BOND_DUE_BILL_PAYMENT'| 'LISTED_BOOK_EVENT_V1' | 'BOND_REGISTER'|'BOND_DETACH'|'BOND_COUPON_ROLL'|'BOND_ISSUER_PAYMENT'| 'DEPOSIT' | 'WITHDRAWAL' | 'BUY' | 'SELL' | 'SETTLE' | 'DIVIDEND' | 'COUPON' | 'BOND_REDEEM' | 'EQUITY_CASH_TENDER' | 'FUND_DISTRIBUTION' | 'FUND_DISTRIBUTION_PAYMENT' | 'DISCOUNT_ACCRETION' | 'DISCOUNT_MATURITY' | 'EQUITY_SPLIT' | 'EQUITY_MERGER' | 'EQUITY_SPINOFF' | 'FUTURES_OPEN' | 'FUTURES_MARK' | 'FUTURES_CLOSE' | 'FUTURES_MARGIN';
export type DisposalMethod = 'FIFO' | 'LIFO' | 'HIFO' | 'LOFO' | 'SPECIFIC';
export interface LotSelection { lotId: string; quantity: string }
export interface AccountingEvent {
  openingCustody?:import('./opening-custody.js').OpeningCustody;
  trustStatement?:AbsStatement;settlementAccrued?:string;periodId?:string;statementId?:string;evidenceHash?:string;publishedAt?:string;determinationDate?:string;
  openingFactor?:string;endingFactor?:string;startFactorMonth?:string;endFactorMonth?:string;scheduledPrincipal?:string;prepaidPrincipal?:string;declaredInterest?:string;
  effectId?:string;confirmedPrincipal?:string;
  confirmedTotalFairValue?:string;cashAllocations?:ExchangeCash[];exchangeLegs?:ExchangeLeg[];residualElection?:'KEEP_RIGHTS'|'RELEASE_RIGHTS';
  undrawnElection?:'CANCEL_UNDRAWN'|'KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING';cureScope?:'DEFAULT_ONLY'|'ACCRUAL_ONLY'|'BOTH';
  rightElection?:'RETAIN_RIGHT'|'RELEASE_RIGHT';rightsExpiryDate?:string;rightItems?:RightItem[];lotReductions?:{lotId:string;amount:string}[];
  earnedFee?:string;discountFee?:string;confirmedCash?:string;confirmedInterest?:string;confirmedCommitmentFee?:string;cashInterest?:string;commitmentFee?:string;
  privateFundInstruction?:PrivateFundInstruction;
  listedInstruction?:ListedInstruction;
  openingPrincipalPerUnit?:string;closingPrincipalPerUnit?:string;
  sourceRetrievedAt?:string;factorDate?:string;referenceCpi?:string;indexRatio?:string;sourceRef?:string;
  noticeId?:string;claimId?:string;registerId?:string;acceptedAt?:string;exerciseDate?:string;electedLots?:LotSelection[];
  certificateId?:string;shareClaimId?:string;cashClaimId?:string;fairValueSourceRef?:string;fractionalVwapSourceRef?:string;eligibilitySourceRef?:string;rateSourceRef?:string;settlementElectionSourceRef?:string;rateAsOfDate?:string;rateRecordedAt?:string;confirmedConversionRate?:string;exerciseShareFairValue?:string;fractionalVwap?:string;confirmedWholeShares?:string;confirmedCashInLieu?:string;
  recordDate?:string;
  observationEventId?:string;holderFixEventId?:string;component?:'COUPON'|'PRINCIPAL';confirmedCouponCash?:string;confirmedPrincipalCash?:string;
  id: string; portfolioId: string; type: EventType; effectiveDate: string; recordedAt: string;
  cashAnnuity?:string;exerciseSwapFairValue?:string;creditEventType?:'BANKRUPTCY'|'FAILURE_TO_PAY';auctionPrice?:string;bondLotId?:string;usdAmount?:string;foreignAmount?:string;newForeignNotional?:string;referencePrice?:string;otcLotId?:string;closeValue?:string;paymentDate?:string;fixingRate?:string;fixingSourceId?:string;phase?:'NEAR'|'FAR'|'INITIAL'|'FINAL';observationDate?:string;grossPayAmount?:string;grossReceiveAmount?:string;
  transferId?:string; registeredAccountId?:string; counterpartyAccountId?:string; registerEventId?:string;
  counterpartyRegisterEventId?:string; counterpartyRegisteredQuantity?:string; fixEventId?:string; dueDate?:string; confirmedCleanAmount?:string;
  haircut?:string;collateralInstrumentId?:string;settlementProfile?:RepoSettlementProfile;newCollateralInstrumentId?:string;newCollateralQuantity?:string;targetAllocationId?:string;newPrincipal?:string;callId?:string;collateralMark?:string;
  lotId?:string; entitlementProfile?:'SAME_DAY_SCHEDULED_COUPON_RESET_V1';openingCashPolicy?:ShortOpeningCashPolicy;obligationId?:string; sourceCorporateEventId?:string; cutoff?:string; periodStart?:string; periodEnd?:string;
  contractId?:string; counterpartyId?:string; allocationId?:string; fundingProfile?:'PREFUNDED_ONLY'; borrowAllocations?:BorrowSelection[]; selectorProfile?:ShortSelector;
  action?:ActionTerms;
  registeredQuantity?:string; confirmedAccruedAmount?:string; confirmedInvoiceAmount?:string;
  instrumentId?: string; quantity?: string; price?: string; amount?: string; fee?: string;
  settlementDate?: string; tradeId?: string; supersedes?: string;
  ordinaryPerShare?: string; capitalGainPerShare?: string; returnOfCapitalPerShare?: string; payDate?: string;
  currency?: string; fxRate?: string; fxRates?: Record<string,string>;
  payCurrency?: string; payAmount?: string; receiveCurrency?: string; receiveAmount?: string;
  benchmarkRate?: string; underlyingPrice?: string;
  declarationId?: string; confirmedGrossAmount?: string;
  election?: {kind:'CASH'} | {kind:'REINVEST';price:string;sharesIssued:string;issuanceSourceRef?:string};
  cashPerShare?: string; ratio?: string; targetInstrumentId?: string; basisFraction?: string;
  side?: 'LONG' | 'SHORT'; direction?: 'POST' | 'RELEASE';
  disposalMethod?: DisposalMethod; lotSelections?: LotSelection[];
}
export interface Lot {
  openingSourceRef?:string;
  exchangeLineage?:ExchangeLineage;
  openingEventId?:string; listedKind?:'future'|'option'|'pending'; listedOrigin?:string[];
  inheritedBasisFx?:string; remainingInheritedBasisFx?:string; basisSourceCurrency?:string; predecessorLocalBasis?:string;
  predecessorSpotRate?:string; predecessorBasisAtSpot?:string;
  acquisitionId?:string; sourceAcquiredDate?:string; sourceCurrency?:string; sourceAcquisitionFxRate?:string; basisConversionFxRate?:string;
  tipsLot?:TipsLotData;
  purchasePrincipalPerUnit?:string;
  signedAccrualCarry?:string; localSignedAccrualCarry?:string;
  currency?:string; acquisitionFxRate?:string; localCost?:string; localOriginalCost?:string;
  localAccruedCost?:string; localOriginalAccruedCost?:string; localAcquisitionFees?:string;
  localRemainingAcquisitionFees?:string; localIncome?:string;
  id: string; quantity: string; cost: string; acquiredDate: string; accruedCost?: string;
  adjustedBasis?: boolean; lastAccretionDate?: string; sourceLotId?: string; actionId?: string;
  readonly originalQuantity?: string; readonly originalCost?: string; readonly originalAccruedCost?: string;
  readonly acquisitionFees?: string; remainingAcquisitionFees?: string; income?: string;
}
export interface LotDisposal {
  openingSourceRef?:string;
  exchangeLineage?:ExchangeLineage;
  creditAction?:'CHARGE_OFF';
  listedOrigin?:string[]; listedTargets?:string[]; derivativeLotId?:string;
  inheritedBasisFxRealized?:string; basisSourceCurrency?:string; predecessorLocalBasis?:string; predecessorSpotRate?:string; predecessorBasisAtSpot?:string;
  acquisitionId?:string; sourceAcquiredDate?:string; sourceCurrency?:string; sourceAcquisitionFxRate?:string; basisConversionFxRate?:string; actionKind?:ActionTerms['kind'];
  theoreticalPrincipalProceeds?:string;principalCashRounding?:string;
  interestRecognitionId?:string;certificateId?:string;shareClaimId?:string;cashClaimId?:string;noticeId?:string;claimId?:string;affectedUnits?:string;retiredPrincipal?:string;sourceRef?:string;
  removedSignedAccrualCarry?:string; localRemovedSignedAccrualCarry?:string;
  currency?:string; baseCurrency?:'USD'; fxRate?:string; acquisitionFxRate?:string;
  localOriginalCost?:string; localOriginalAccruedCost?:string; localOriginalAcquisitionFees?:string;
  localCost?:string; localProceeds?:string; localAccruedCost?:string; localAccruedProceeds?:string;
  localRealizedPnl?:string; localFees?:string; localAcquisitionFees?:string; localEarnedInterest?:string;
  accruedFxRealized?:string; securityFxRealized?:string;
  sourceLotId?: string; actionId?: string;
  id: string; portfolioId: string; instrumentId: string; lotId: string; buyEventId: string; saleEventId: string;
  acquiredDate: string; disposedDate: string; method: DisposalMethod | 'LOAN_EXCHANGE' | 'PHYSICAL_CONVERSION' | 'ISSUER_CALL' | 'HOLDER_PUT' | 'SCHEDULED_PRINCIPAL' | 'NOTE_AUTOCALL' | 'POOLED_AVERAGE' | 'MATURITY' | 'CASH_TENDER' | 'CDS_DELIVERY' | 'FUTURES_CLOSE' | 'OPTION_EXPIRE' | 'LISTED_SETTLEMENT' | 'MERGER' | 'CASH_IN_LIEU'; quantity: string;
  originalQuantity: string; originalCost: string; originalAccruedCost: string; originalAcquisitionFees: string;
  cost: string; proceeds: string; accruedCost: string; accruedProceeds: string;
  realizedPnl: string; fees: string; earnedInterest: string; acquisitionFees: string;
}
export interface BasisAdjustment {
  currency?:string; localOldCost?:string; localNewCost?:string; localAdjustment?:string;
  id: string; eventId: string; portfolioId: string; instrumentId: string; lotId: string;
  effectiveDate: string; quantity: string; oldCost: string; newCost: string; adjustment: string;
  reason: 'STRUCTURED_PRINCIPAL'|'LOAN_IMPAIRMENT'|'TIPS_INDEX'|'TIPS_MATURITY_FLOOR'|'PRIVATE_RETURN_OF_CAPITAL'|'POOLED_AVERAGE_PURCHASE' | 'POOLED_AVERAGE_DISPOSAL' | 'FUND_RETURN_OF_CAPITAL' | 'DISCOUNT_ACCRETION' | 'BOND_AMORTIZATION'|'EIR_CLAIM_ALLOCATION' | 'CORPORATE_ACTION';
}
export interface LotIncome {
  paymentEventId?:string; withholdingTreatment?:'RECOVERABLE_TAX'|'EXPENSE'; localWithheld?:string; baseWithheld?:string; localNetCash?:string; baseNetCash?:string;
  withholdingExpense?:string; incomeClaimFxRealized?:string; taxRecoveryEventId?:string; taxRecoveryFxRealized?:string;
  theoreticalGross?:string;cashRounding?:string;
  interestRecognitionId?:string;
  grossEntitlementAllocated?:string; localGrossEntitlementAllocated?:string;
  releasedSignedAccrualCarry?:string; localReleasedSignedAccrualCarry?:string;
  currency?:string; baseCurrency?:'USD'; fxRate?:string; localGrossAmount?:string;
  localRecoveredAccrued?:string; localEarnedIncome?:string; accruedFxRealized?:string; localExcessGain?:string; securityFxRealized?:string;
  id: string; portfolioId: string; instrumentId: string; lotId: string; eventId: string;
  effectiveDate: string; type:'STRUCTURED_INTEREST'|'LOAN_INTEREST_REVERSAL'|'LOAN_INTEREST_RECOVERY'| 'LOAN_INTEREST'|'LOAN_EARNED_FEE'|'BOND_DISPOSAL_INTEREST' | 'TIPS_INDEX'|'TIPS_MATURITY_FLOOR'|'NOTE_CONTINGENT_COUPON'|'PRIVATE_RETURN_OF_CAPITAL'|'DIVIDEND' | 'DELIVERED_BOND_INTEREST' | 'COUPON' | 'COUPON_ROLL' | 'COUPON_ROUNDING' | 'FUND_ORDINARY' | 'FUND_CAPITAL_GAIN' | 'FUND_RETURN_OF_CAPITAL' | 'DISCOUNT_ACCRETION' | 'REPO_INTEREST' | 'SWAP_INTEREST'|'BOND_AMORTIZATION'|'EIR_CLAIM_ACCRETION'|'EIR_SECURITY_ROLL'; quantity: string; excessGain?: string;
  grossAmount: string; recoveredAccrued: string; earnedIncome: string;
}
export interface FuturePosition { contracts:string; settlementPrice:string; openedPrice:string; openedDate:string; openingId:string; variation:string }
export interface TermPosition {
  openingId: string; openedDate: string; closed: boolean; couponIndex: number; benchmarkRate?: string;
}
export interface ForeignCashBalance { quantity: string; basis: string }
export interface CouponClaim {
  claimId:string; portfolioId:string; instrumentId:string; sourceLotId:string; acquisitionId:string; acquiredDate:string;
  registerEventId:string; detachEventId:string; periodEnd:string; paymentDate:string; quantity:string; currency:string; baseCurrency:'USD';
  localFace:string; originalBaseCarrying:string; remainingLocalCarrying:string; remainingBaseCarrying:string;
  detachFxRate:string; acquisitionFxRate:string; status:'OPEN'|'PAID'|'NO_CASH_DUE'; paymentEventId?:string; paidDate?:string; paymentFxRate?:string;
  contractualCoupon:string; baseContractualCoupon:string; localRoundingIncome:string; baseRoundingIncome:string;
  basePayment?:string; claimFxRealized?:string;
}
export interface CouponCarryRecord {
  id:string; portfolioId:string; instrumentId:string; lotId:string; eventId:string; date:string; reason:'DETACH'|'ROLL'|'POOLED_AVERAGE_PURCHASE'|'POOLED_AVERAGE_DISPOSAL'; currency:string; quantity:string;
  previousPurchasedAccrued?:string; nextPurchasedAccrued?:string; localPreviousPurchasedAccrued?:string; localNextPurchasedAccrued?:string;
  previousSignedAccrualCarry:string; nextSignedAccrualCarry:string; localPreviousSignedAccrualCarry:string; localNextSignedAccrualCarry:string;
}
export interface BondTransfer {
  tradeId:string; transferId:string; registeredAccountId:string; counterpartyAccountId:string; side:'BUY'|'SELL';
  quantity:string; clean:string; accrued:string; fee:string; tradeFx:string; tradeDate:string; settlementDate:string; delivered:string;
  deliveries:readonly {eventId:string;date:string;quantity:string;clean:string;accrued:string;fee:string;cash:string;bookReleased:string;fx:string}[];
  registerEventId?:string; registeredQuantity?:string; fixEventId?:string; dueDate?:string; counterpartyRegisterEventId?:string;
  counterpartyRegisteredQuantity?:string; fixFx?:string; issuerFace?:string; dueFace?:string; issuerBook?:string; dueBook?:string;
  issuerStatus?:'OPEN'|'PAID'|'NO_CASH_DUE'; dueStatus?:'OPEN'|'PAID'|'NO_CASH_DUE'; issuerPaymentId?:string; duePaymentId?:string;
  issuerPaymentDate?:string; duePaymentDate?:string; issuerPaymentFx?:string; duePaymentFx?:string; issuerRealizedFx?:string; dueRealizedFx?:string;
}
export interface Position {
  structured?:StructuredState;
  loanFacility?:LoanFacility; loanCredit?:CreditState;
  privateFund?:FundState;
  otcLots?:OtcLot[];
  tips?:TipsState;
  nominalDebt?:NominalDebtPosition;bondOptions?:BondOptionsState;bondConversions?:BondConversion[];
  noteThrough?:number;noteFixes?:NoteHolderFix[];noteClaims?:NoteCashClaim[];
  lastPrivateTradeDate?:string;privateClaims?:PrivateShareClaim[];
  bondTransfer?:BondTransfer;
  eirCohorts?:EirCohort[];
  eirAssignment?:{eventId:string;date:string;lastRecognition:string;rollEventId?:string;paymentEventId?:string;claims:EirClaim[]};
  listedBondAccrued?:boolean;
  withholdingExpense?:string;
  couponState?:{registerEventId?:string;registeredQuantity?:string;detachEventId?:string;rollEventId?:string;paymentEventId?:string};
  localRealizedPnl?:string; securityFxRealized?:string; localIncome?:string;
  /** Lifetime acquisition IDs in the corporate successor namespace; retained after disposal. */
  corporateLotIds?: ReadonlySet<string>;
  term?: TermPosition; future?:FuturePosition; collateral?:string; instrumentId: string; quantity: string; lots: Lot[]; realizedPnl: string; income: string; paidCouponDates?: string[] }
export interface JournalEntry { contractId?:string; obligationId?:string; currency?:string; localDebit?:string; localCredit?:string; eventId: string; portfolioId: string; effectiveDate: string; account: string; debit: string; credit: string; instrumentId?: string; lotId?: string }
export interface PortfolioState {
  openingDate?:string; openingEquity?:string; openingSourceRef?:string;
  hasBondConversions?:boolean;
  valuationKnownAt?:string;
  hasBondTransfers?:boolean;
  hasEirCohorts?:boolean;hasAssignedEir?:boolean;
  financing?:FinancingState;financingAudit?:boolean;
  listedMetadata?:ListedMetadata; listedReport?:ReturnType<typeof reportListedBook>;
  securityRegisters?:Map<string,SecurityRegister>; cashClaims?:Map<string,CashClaim>; withholdingExpense?:string;
  basicReservations?:Map<string,readonly LotSelection[]>; rightsOwners?:Map<string,readonly Lot[]>; rightsIssued?:ReadonlySet<string>; oversubRequests?:ReadonlySet<string>; rightsExercised?:ReadonlySet<string>;
  couponClaims?:Map<string,CouponClaim>; couponCarryRecords?:CouponCarryRecord[]; signedAccrualAdjustment?:string;
  foreignSecurities?:boolean;
  portfolioId: string; cash: string; receivable: string; payable: string;
  contributedCapital: string; realizedPnl: string; income: string; fees: string;
  foreignCash?: Map<string, ForeignCashBalance>;
  encumbered?: Map<string,string>;
  collateral?:string; distributions?:Map<string,{instrumentId:string;payDate:string;amount:string;currency?:string;localAmount?:string}>;
  purchasedAccrued?: string;
  disposals?: Readonly<LotDisposal>[];
  lotIncome?: Readonly<LotIncome>[];
  basisAdjustments?: Readonly<BasisAdjustment>[];
  positions: Map<string, Position>; journals: JournalEntry[];
  pendingTrades: Map<string, { amount: string; instrumentId?:string; currency?:string; localAmount?:string; side: 'BUY' | 'SELL'; settlementDate: string; unsettledEquities?: readonly {instrumentId:string;quantity:string}[] }>;
}
export interface InstrumentModule {
  assetClass: AssetClass;
  validate(instrument: Instrument): void;
  tradePrincipal(instrument: Instrument, quantity: string, price: string): string;
  /** Admitted equity/fixed-rate bond accrual is linear in quantity. Lot reports
   * value individual quantities before rounding and reconcile the final residue.
   * A nonlinear product requires an explicit allocation contract extension. */
  accruedInterest(instrument: Instrument, quantity: string, date: string): string;
  marketValue(instrument: Instrument, quantity: string, price: string, date: string): string;
}
export interface ReportRow {
  structuredSecurities?:StructuredReport[];
  loanFacilities?:LoanExposure[];
  privateFunds?:(FundState & {instrumentId:string;portfolioId:string;valuationPolicy:'SUPPLIED_POST_NOTICE_LP_NAV_V1'|'NEW_UNFUNDED_PRIMARY_INTEREST';returns:ReturnType<typeof import('../reports/private-fund.js').fundReturns>;statementAgeDays:number})[];
  otcLots?:ValuedOtcLot[];
  pendingShareMarketValue?:string;pendingShareCostBasis?:string;pendingShareUnrealized?:string;
  bondTransfers?:(BondTransfer & {instrumentId:string;currency:string;pendingQuantity:string;issuerMarket:string;dueMarket:string;unrealizedFx:string})[];
  transferFxUnrealized?:string;
  discountedCouponClaims?:(EirClaim & {instrumentId:string;detachmentId:string;paid:boolean;status:'OPEN'|'PAID';currentContra:string;localMarket:string;baseMarket:string;localPriceGain:string;priceGainBase:string;claimFxUnrealized:string;unrealized:string})[];
  discountedClaimUnrealized?:string;
  financing?:FinancingReport; financingFxUnrealized?:string;
  cashClaims?:(CashClaim & {marketAmount:string;unrealizedFx:string})[]; withholdingExpense?:string;
  couponClaims?:(CouponClaim & {marketValue:string;unrealizedFx:string;valuationPolicy:'NOMINAL_FACE_AT_SPOT'})[];
  couponClaimFaceValue?:string; couponClaimBookValue?:string; couponClaimFxUnrealized?:string;
  baseCurrency?:'USD';
  unsettledFxUnrealized?:string;
  pendingCurrencyBalances?:{tradeId:string;currency:string;side:'BUY'|'SELL'|'DISTRIBUTION';localAmount:string;bookAmount:string;marketAmount:string;unrealizedPnl:string}[];
  baseCash?: string; foreignCashValue?: string; foreignCashBasis?: string; foreignCashUnrealized?: string;
  nonLotMarketValue?: string; nonLotCostBasis?: string; nonLotAccruedIncome?: string;
  currencyCash?: {currency:string;quantity:string;costBasis:string;marketValue:string;unrealizedPnl:string}[];
  collateral?: string; futuresVariation?: string; listedFuturesVariation?:string;
  portfolioId: string; cash: string; receivable: string; payable: string;
  marketValue: string; accruedIncome: string; costBasis: string; unrealizedPnl: string;
  realizedPnl: string; income: string; fees: string; nav: string;
}
export interface Dataset { instruments: Instrument[]; events: AccountingEvent[]; prices: Record<string, string>; asOf: string }
