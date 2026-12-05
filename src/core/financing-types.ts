import type { financingDetail } from '../reports/financing-detail.js';
export const shortSelectors = ['FIFO','LIFO','OPENING_PROCEEDS_DESC','OPENING_PROCEEDS_ASC',
  'SIGNED_ACCOUNTING_BASIS_DESC','SIGNED_ACCOUNTING_BASIS_ASC','SPECIFIC','POOLED_AVERAGE'] as const;
export type ShortSelector = typeof shortSelectors[number];
export const financingEvents = ['BORROW_OPEN','BORROW_RETURN','SHORT_OPEN','SHORT_COVER','CASH_COLLATERAL_POST','CASH_COLLATERAL_RETURN','SECURITY_COLLATERAL_POST','SECURITY_COLLATERAL_RETURN','SECURITY_COLLATERAL_RECEIVE','SECURITY_COLLATERAL_REFUND','MANUFACTURED_DISTRIBUTION_REGISTER','BORROW_FEE_ACCRUAL','FINANCING_PAYMENT','LEND_OPEN','LEND_RECALL','LEND_RETURN','LENDING_FEE_ACCRUAL','COLLATERAL_REBATE_ACCRUAL','LENDER_DISTRIBUTION_REGISTER','CASH_COLLATERAL_RECEIVE','CASH_COLLATERAL_REFUND','REPO_FINANCE_OPEN','REPO_SUBSTITUTE','REPO_PRINCIPAL_AMEND','REPO_MARGIN_CALL','REPO_MARGIN_TRANSFER','REPO_MARGIN_RELEASE','REPO_TERMINATE'] as const;
export type FinancingEventType = typeof financingEvents[number];
export interface BorrowSelection { allocationId:string; quantity:string }
export interface BorrowContract {
  kind:'BORROW'|'LEND'|'REPO_BORROW'|'REPO_LEND';
  portfolioId:string; contractId:string; instrumentId:string; counterpartyId:string;
  entitlementProfile?:'SAME_DAY_SCHEDULED_COUPON_RESET_V1';fundingProfile:'PREFUNDED_ONLY'; currency:string; startDate:string;
}
export interface Custody {
  portfolioId:string; contractId:string; instrumentId:string; allocationId:string; ownedLotIdOrNull:string|null;
  ownedRetained:string; ownedLoaned:string; ownedPledged:string; borrowedCustody:string; deliveredShort:string;
  pendingReceive:string; pendingDeliver:string; reserved:string; returned:string; availableSettled:string;
  originalQuantity:string;deliveryDate:string;
}
export const shortOpeningCashPolicies=['GROSS_RECEIPT_THEN_FEE_V1','NET_PROCEEDS_WITHHELD_FEE_V1'] as const;
export type ShortOpeningCashPolicy=typeof shortOpeningCashPolicies[number];
export interface ShortLot {
  openingCashPolicy:ShortOpeningCashPolicy;
  portfolioId:string; instrumentId:string; contractId:string; side:'SHORT'; lotId:string; openEventId:string;
  tradeDate:string; settlementDate:string; originalQuantity:string; remainingQuantity:string;
  originalLocalCleanProceeds:string; remainingLocalCleanProceeds:string; originalUsdCleanProceeds:string;
  remainingUsdCleanProceeds:string; originalLocalAccruedProceeds:string; remainingOriginalLocalAccruedProceeds:string;
  originalUsdAccruedProceeds:string; remainingOriginalUsdAccruedProceeds:string;
  currentSignedAccruedCarryLocal:string; currentSignedAccruedCarryUsd:string; openingFx:string;
  originalOpeningFeesLocal:string; originalOpeningFeesUsd:string; allocatedOpeningFeesLocal:string; allocatedOpeningFeesUsd:string;
  remainingOpeningFeeProvenanceLocal:string; remainingOpeningFeeProvenanceUsd:string; borrowAllocationIds:string[];
  allocations:{allocationId:string;originalQuantity:string;remainingQuantity:string}[]; currency:string;
}
export interface CoverRecord {
  portfolioId:string; instrumentId:string; contractId:string; coverEventId:string; openEventId:string; lotId:string;
  selector:ShortSelector; quantity:string; consumedLocalCleanProceeds:string; consumedUsdCleanProceeds:string;
  consumedLocalAccruedProceeds:string; consumedUsdAccruedProceeds:string; coverLocalCleanCash:string; coverUsdCleanCash:string;
  coverLocalAccruedCash:string; coverUsdAccruedCash:string; allocatedOpeningFeesLocal:string; allocatedOpeningFeesUsd:string;
  coverFeesLocal:string; coverFeesUsd:string; localCleanPnl:string; securityTradingPnlUsd:string; securityFxPnlUsd:string;
  interestPnlLocal:string; interestPnlUsd:string; cashFxPnlUsd:string; effectiveDate:string; currency:string; coverFx:string;
}
export interface CouponRelease {portfolioId:string;eventId:string;contractId:string;lotId:string;obligationId:string;releasedLocal:string;releasedUsd:string;earnedLocal:string;earnedUsd:string}
export interface FinancingState { couponReleases?:CouponRelease[];repos?:SecuredRepo[];obligations:FinancingObligation[];income:FinancingIncome[];collateral:FinancingCollateral[]; contracts:BorrowContract[]; custody:Custody[]; shortLots:ShortLot[]; covers:CoverRecord[] }
export interface ValuedShortLot extends ShortLot {
  currentLocalAccruedLiability:string;currentUsdAccruedLiability:string;currentLocalCleanLiability:string; currentUsdCleanLiability:string; securityTradingUnrealizedUsd:string; securityFxUnrealizedUsd:string;
}
export interface FinancingValuation extends Omit<FinancingState,'shortLots'|'obligations'|'collateral'> {
  obligations:(FinancingObligation & {currentUsdValue:string;unrealizedFx:string})[];
  collateral:(FinancingCollateral & {currentUsdValue:string;unrealizedFx:string})[];
  repoAssets:string;repoLiabilities:string;repoInterestReceivables:string;repoInterestPayables:string;repoValues:RepoValuation[];
  obligationReceivables:string;obligationPayables:string;collateralReceivables:string;collateralRefundLiabilities:string;financingFxUnrealized:string;
  shortLots:ValuedShortLot[]; shortCleanLiability:string; shortAccruedLiability:string;
}
export function isFinancingEvent(type:string):type is FinancingEventType {
  return (financingEvents as readonly string[]).includes(type);
}

export interface FinancingObligation {
  portfolioId:string;contractId:string;obligationId:string;kind:'MANUFACTURED_DISTRIBUTION'|'ISSUER_DISTRIBUTION'|'BORROW_FEE'|'LENDING_FEE'|'COLLATERAL_REBATE';
  instrumentId:string;sourceCorporateEventIdOrNull:string|null;cutoff:string;payDate:string;currency:string;
  eligibleQuantity:string;originalLocal:string;remainingLocal:string;recognitionFx:string;originalUsdBasis:string;remainingUsdBasis:string;
  realizedFx:string;status:'OPEN'|'PARTIAL'|'SETTLED';settlementIds:string[];direction:'PAY'|'RECEIVE';
  settlements:{id:string;effectiveDate:string;local:string;usd:string;paymentFx:string;releasedUsdBasis:string;realizedFx:string}[];eventId:string;periodStart?:string;periodEnd?:string;
}
export interface FinancingIncome {
  portfolioId:string;contractId:string;instrumentId:string;lotIdOrNull:string|null;eventId:string;obligationIdOrNull:string|null;
  economicType:string;effectiveDate:string;currency:string;localGross:string;localRecoveredAccrued:string;localEarnedIncomeOrExpense:string;
  roundingAdjustment:string;recognitionFx:string;usdEarnedIncomeOrExpense:string;settledLocal:string;remainingLocal:string;status:string;
}
export interface FinancingCollateral {
  portfolioId:string;contractId:string;allocationId:string;direction:'POSTED'|'RECEIVED';assetKind:'CASH'|'SECURITY';instrumentIdOrCurrency:string;
  ownedLotIdOrNull:string|null;quantityOrLocalCash:string;originalLocal:string;originalUsdCashBasis:string;remainingUsdBasis:string;
  refundObligationIdOrNull:string|null;haircutProfile:'NONE'|'PERCENT_OF_SUPPLIED_MARK';haircutOrMarginRatio:string;restricted:boolean;
  sourceCallId:string;status:'ACTIVE'|'PARTIAL'|'RETURNED';settlementIds:string[];realizedFx:string;
}

export interface FinancingReport extends FinancingValuation, Partial<ReturnType<typeof financingDetail>> {}

export type RepoSettlementProfile='GROSS_V1'|'SIMULTANEOUS_SAME_CONTRACT_V1';
export interface SecuredRepo {
  portfolioId:string;contractId:string;instrumentId:string;currency:'USD';side:'BORROW'|'LEND';openingId:string;startDate:string;maturityDate:string;
  fixedRate:string;settlementProfile:RepoSettlementProfile;haircut:string;principal:string;interestStart:string;carryInterestNumerator:string;
  activeAllocationId:string;status:'OPEN'|'CLOSED';closedDate?:string;terminationId?:string;settledInterest:string;
  amendments:{eventId:string;date:string;previousPrincipal:string;newPrincipal:string}[];
  calls:{callId:string;eventId:string;date:string;mark:string;original:string;remaining:string;settlementIds:string[]}[];
}
export interface RepoValuation {portfolioId:string;contractId:string;instrumentId:string;side:'BORROW'|'LEND';status:'OPEN'|'CLOSED';
  principal:string;signedInterest:string;exposure:string;collateralMarket:string;haircutValue:string;cashMargin:string;requiredMargin:string;marginDeficiency:string;}
