export interface ExchangeLeg {date:string;payCurrency:string;payAmount:string;receiveCurrency:string;receiveAmount:string}
export interface NdfTerms {profile:'USD_SETTLED_NDF_V1';referenceCurrency:string;settlementCurrency:'USD';referenceNotional:string;
  quoteOrientation:'USD_PER_REFERENCE'|'REFERENCE_PER_USD';strikeRate:string;fixingDate:string;paymentDate:string}
export interface FxSwapTerms {profile:'FX_SWAP_DELIVERABLE_V1';near:ExchangeLeg;far:ExchangeLeg}
export interface OisPeriod {start:string;end:string;paymentDate:string}
export interface OisTerms {profile:'USD_SOFR_OIS_V1';notional:string;fixedRate:string;swapSide:'PAY_FIXED'|'RECEIVE_FIXED';
  periods:readonly OisPeriod[];businessDates:readonly string[];observationConvention:'LOOKBACK_NO_SHIFT'|'OBSERVATION_SHIFT'|'LOCKOUT';
  lookbackBusinessDays:number;lockoutBusinessDays:number;fixedDayCount:'ACT/360';settlementPolicy:'GROSS_PREFUNDED'|'NET_SAME_CONTRACT'}
export interface TrsTerms {profile:'USD_EQUITY_TRS_V1';referenceSecurityId:string;referenceUnits:string;startingPrice:string;financingNotional:string;fixedRate:string;
  fixedDayCount:'ACT/360';settlementPolicy:OisTerms['settlementPolicy'];periods:readonly OisPeriod[]}
export interface TrsDistribution {eventId:string;sourceCorporateEventId:string;exDate:string;cashPerShare:string;signedUsd:string;periodEnd:string}
export interface TrsReset {eventId:string;periodStart:string;periodEnd:string;groupId:string;openingReferencePrice:string;closingReferencePrice:string;
  sourceId:string;distributionIds:string[];legs:OtcLeg[];priceReturnAnalytic:string;financingAnalytic:string;distributionAnalytic:string;roundingIncome:string}
export interface XccyTerms {profile:'USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1';foreignCurrency:string;usdNotional:string;initialForeignNotional:string;usdFixedRate:string;foreignFixedRate:string;
  fixedDayCount:'ACT/360';periods:readonly OisPeriod[];principalResetDates:readonly string[];settlementPolicy:'GROSS_PER_CURRENCY_PREFUNDED'}
export interface XccyTransfer {eventId:string;date:string;phase:'INITIAL'|'RESET'|'FINAL';previousForeignNotional:string;newForeignNotional:string;signedUsdCash:string;signedForeignCash:string;
  fxRate:string;sourceId:string;signedBaseCashValue:string;previousCarryingUsd:string;endingCarryingUsd:string;releasedCashBasisUsd:string;cashRealizedFx:string;derivativeRealized:string}
export interface XccyCoupon {eventId:string;periodStart:string;periodEnd:string;groupId:string;foreignNotional:string;usdLocal:string;foreignLocal:string;recognizedUsd:string;fxRate:string;sourceId:string}
export interface XccyPayment {eventId:string;date:string;groupId:string;signedUsdCash:string;signedForeignCash:string;spot:string;sourceId:string;feeUsd:string;claimFxRealized:string;cashRealizedFx:string;releasedCashBasisUsd:string;claimIds:string[]}
export interface XccyState {foreignNotional:string;carryingUsd:string;claimFxRealized:string;transfers:XccyTransfer[];coupons:XccyCoupon[];payments:XccyPayment[]}
export interface CdsTerms {profile:'USD_CDS_V1';referenceEntityId:string;creditEventType:'BANKRUPTCY'|'FAILURE_TO_PAY';notional:string;premiumRate:string;periods:readonly OisPeriod[];
  fixedDayCount:'ACT/360';protectionPaymentDate:string;settlementMode:'FIXED_RECOVERY_CASH'|'AUCTION_CASH'|'PHYSICAL_BOND';fixedRecovery?:string;deliverableInstrumentId?:string}
export interface CdsCredit {status:'ACTIVE'|'AUCTION_PENDING'|'PHYSICAL_PENDING'|'CASH_FIXED'|'EXPIRED'|'PHYSICALLY_SETTLED';premiumResets:{eventId:string;start:string;end:string;amount:string;claimId:string}[];
  triggerId?:string;triggerDate?:string;triggerSource?:string;auctionId?:string;auctionSource?:string;recoveryFraction?:string;lossAmount?:string;
  physical?:{instrumentId:string;quantity:string;triggerPrice:string;triggerValue:string;sourceId:string;cashClaimId:string;securityClaimId:string;deliveryId?:string;deliveryPrice?:string;deliveryValue?:string;
    buyerLotId?:string;receivedLotId?:string;disposalPnl?:string;derivativeReclassification?:string;deliverySource?:string}}
export interface CapletPeriod extends OisPeriod {fixingDate:string;premiumPerUnit:string}
export interface CapTerms {profile:'USD_RATE_CAP_FLOOR_V1';optionStyle:'CAP'|'FLOOR';notional:string;strikeRate:string;fixedDayCount:'ACT/360';caplets:readonly CapletPeriod[]}
export interface SwaptionTerms {profile:'USD_EUROPEAN_SWAPTION_V1';optionStyle:'PAYER'|'RECEIVER';notional:string;strikeRate:string;premiumPerUnit:string;
  expiryDate:string;paymentDate:string;settlementMode:'CASH_CONFIRMED'|'PHYSICAL_OIS';underlyingSwapInstrumentId?:string}
export interface OptionRealization {eventId:string;date:string;kind:'CAPLET'|'CASH_EXERCISE'|'PHYSICAL_EXERCISE'|'LAPSE';signedConsiderationUsd:string;releasedPremiumBasisUsd:string;realizedUsd:string;
  observedRate?:string;sourceId?:string;annuity?:string;claimId?:string;createdSwapLotId?:string;createdSwapInstrumentId?:string;accrualStart?:string;accrualEnd?:string;paymentDate?:string}
export interface RateOptionState {originalPremiumBasisUsd:string;remainingPremiumBasisUsd:string;realizations:OptionRealization[]}
export type OtcTerms=NdfTerms|FxSwapTerms|OisTerms|TrsTerms|XccyTerms|CdsTerms|CapTerms|SwaptionTerms;
export const otcEvents=['OTC_OPEN','OTC_TERMINATE','NDF_FIX','FX_SWAP_EXCHANGE','OIS_RATE','OIS_RESET','TRS_DISTRIBUTION','TRS_RESET','XCCY_EXCHANGE','XCCY_NOTIONAL_RESET','XCCY_COUPON_RESET','XCCY_PAYMENT','CDS_PREMIUM_RESET','CDS_TRIGGER','CDS_AUCTION','CDS_PHYSICAL_SETTLE','CAPLET_FIX','SWAPTION_EXERCISE','SWAPTION_LAPSE','OTC_PAYMENT'] as const;
export type OtcEventType=typeof otcEvents[number];
export const isOtcEvent=(type:string):type is OtcEventType=>(otcEvents as readonly string[]).includes(type);
export interface OtcFixing {eventId:string;effectiveDate:string;recordedAt:string;observationDate:string;rate:string;sourceId:string}
export interface OtcLeg {id:string;role:'FIXED'|'FLOATING'|'NDF'|'EARLY_TERMINATION'|'PRICE_RETURN'|'DISTRIBUTION'|'FINANCING'|'XCCY_USD_INTEREST'|'XCCY_FOREIGN_INTEREST'|'CREDIT_PREMIUM'|'CREDIT_LOSS'|'PHYSICAL_PAR'|'PHYSICAL_SECURITY'|'CAPLET'|'SWAPTION';signedUsd:string}
export interface OtcClaim {id:string;groupId:string;openingId:string;originEventId:string;effectiveDate:string;paymentDate:string;
  kind:OtcLeg['role']|'NET';currency:string;deliveryInstrumentId?:string;deliveryQuantity?:string;localSigned?:string;remainingLocalSigned?:string;recognitionFx?:string;paymentFx?:string;claimFxRealized?:string;currentSignedUsd?:string;unrealizedFx?:string;signedUsd:string;remainingSignedUsd:string;status:'OPEN'|'PAID'|'NO_CASH_DUE';paymentId?:string;paidDate?:string}
export interface OtcSettlement {eventId:string;effectiveDate:string;groupId:string;policy:'SINGLE'|'GROSS_PREFUNDED'|'NET_SAME_CONTRACT';grossPayUsd:string;grossReceiveUsd:string;cashDeltaUsd:string;feeUsd:string;claimIds:string[]}
export interface OtcReset {eventId:string;periodEnd:string;groupId:string;legs:OtcLeg[];fixedAnalytic:string;floatingAnalytic:string;roundingIncome:string;fixingIds:string[]}
export interface OtcExchange {eventId:string;effectiveDate:string;phase:'NEAR'|'FAR';payCurrency:string;receiveCurrency:string;payAmount:string;receiveAmount:string;
  payRate:string;receiveRate:string;payValueUsd:string;receiveValueUsd:string;releasedCashBasisUsd:string;cashRealizedFx:string;derivativeRealized:string}
export interface OtcLot {portfolioId:string;instrumentId:string;openingId:string;openedDate:string;profile:OtcTerms['profile'];side:'LONG'|'SHORT';originalQuantity:string;remainingQuantity:string;
  option?:RateOptionState;acquiredBasisUsd?:string;originalAcquiredBasisUsd?:string;sourceOptionLotId?:string;sourceExerciseId?:string;credit?:CdsCredit;xccy?:XccyState;trsDistributions?:TrsDistribution[];trsResets?:TrsReset[];openingFeeUsd:string;cleanRealized:string;income:string;closedDate?:string;fixings:OtcFixing[];claims:OtcClaim[];resets:OtcReset[];settlements:OtcSettlement[];exchanges:OtcExchange[];
  closures:{eventId:string;date:string;quantity:string;kind:'NDF'|'EARLY_TERMINATION';signedUsd:string;closeValue?:string;obligationId:string}[]}
export interface OtcInterval {start:string;end:string;observationDate:string;observationEnd:string;fixingId:string;rate:string;accrualDays:number;observationDays:number;elapsedDays:number}
export interface ValuedOtcLot extends OtcLot {cleanCarryingUsd:string;claimFxUnrealizedUsd:string;physicalDeliveryUnrealizedUsd?:string;accruedCreditPremiumUsd?:string;claimAssetAdjustmentUsd:string;claimLiabilityAdjustmentUsd:string;accruedForeignLocal?:string;accruedUsdLeg?:string;accruedReferenceDistributionUsd?:string;accruedFinancingUsd?:string;accrualIntervals:OtcInterval[];asOf:string;cleanFairValueUsd:string;accruedFixedUsd:string;accruedFloatingUsd:string;accruedIncomeUsd:string;dirtyValueUsd:string;outstandingPayUsd:string;outstandingReceiveUsd:string}
