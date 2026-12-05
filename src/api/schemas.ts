import { shortOpeningCashPolicies,shortSelectors } from '../core/financing-types.js';
import {privateFundTerms,privateFundInstruction} from '../core/private-fund-types.js';
import {listedInstruction,listedTerms} from '../core/listed-schema.js';
import { actionTerms, rightTerms, securityCashPolicy } from '../core/action-terms.js';
import { otcTermsSchema } from '../core/otc-terms.js';
import { z } from 'zod';
import { businessDayConventions, stubConventions } from '../core/calendar.js';
import { dayCountConventions } from '../core/day-count.js';

export const decimal = z.string().regex(/^-?\d+(\.\d+)?$/);
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
const id = z.string().min(1);
const currency = z.string().regex(/^[A-Z]{3}$/);
const securityCurrency = z.enum(['USD','EUR','GBP','CAD','AUD','CHF','JPY']);
const schedule = z.object({
  stub: z.enum(stubConventions).optional(), endOfMonth: z.boolean().optional(),
  businessDayConvention: z.enum(businessDayConventions).optional(),
  calendar: z.object({ id, validFrom: date, validThrough: date, weekendDays: z.array(z.number().int().min(0).max(6)), holidays: z.array(date) }).strict().optional(),
}).strict();
const instrumentBase = { id, currency: z.literal('USD'), name: z.string() };

// A separate strict shape per product prevents unsupported economics from
// silently becoming decorative fields in an otherwise accepted instrument.
const legacyInstrumentSchema = z.discriminatedUnion('assetClass', [
  z.object({...instrumentBase,assetClass:z.literal('structured-note'),noteTerms:z.object({
    profile:z.literal('WORST_OF_MEMORY_AUTOCALL_CASH_V1'),issuerId:id,securityId:id,sourceRef:id,valuationSource:id,scheduleSourceRef:id,originalFace:decimal,issueDate:date,maturityDate:date,couponPerNote:decimal,firstCallableIndex:z.number().int(),
    underliers:z.array(z.object({id,initial:decimal,callLevel:decimal,couponBarrier:decimal,trigger:decimal}).strict()).length(3),periods:z.array(z.object({index:z.number().int(),fixDate:date,payDate:date}).strict()).min(1).max(1000),
    callComparison:z.literal('ALL_STRICTLY_ABOVE_CALL'),couponComparison:z.literal('ALL_AT_OR_ABOVE_COUPON'),principalPolicy:z.literal('ANY_BELOW_TRIGGER_THEN_WORST_RELATIVE_RETURN'),memoryPolicy:z.literal('CONDITIONAL_UNTIL_FIX'),holderPolicy:z.literal('CONFIRMED_PRIOR_CLOSE_NO_FIX_DAY_TRANSFER_V1'),cashPolicy:z.literal('HALF_EVEN_ACCOUNT_COMPONENT_CENTS_V1')}).strict()}).strict(),
  z.object({...instrumentBase,assetClass:z.literal('abs-class'),absTerms:z.object({profile:z.literal('DECLARED_USD_ABS_CLASS_V1'),trustId:id,classId:id,originalIssueFace:decimal,
    openingClassBalance:decimal,openingDate:date,accruedQuoteKey:id,displayedFactorScale:z.number().int().min(0).max(12),
    periods:z.array(z.object({periodId:id,recordDate:date,effectDate:date,dueDate:date}).strict()).min(1)}).strict()}).strict(),
  z.object({...instrumentBase,assetClass:z.literal('agency-mbs'),structuredTerms:z.object({profile:z.literal('AGENCY_MONTHLY_FACTOR_V1'),originalIssueFace:decimal,
    openingFactor:decimal,openingDate:date,accruedQuoteKey:id,annualCoupon:decimal,lag:z.enum(['45_DAY','55_DAY','75_DAY']),
    periods:z.array(z.object({periodId:id,recordDate:date,effectDate:date,dueDate:date,startFactorMonth:id,endFactorMonth:id}).strict()).min(1)}).strict()}).strict(),
  z.object({...instrumentBase,assetClass:z.literal('loan'),issueDate:date,maturityDate:date,
    creditTerms:z.object({profile:z.literal('CONFIRMED_USD_LENDER_WORKOUT_V1'),impairmentPolicy:z.literal('DIRECT_CLEAN_BASIS_WRITE_DOWN'),
      retainedRightsValuation:z.literal('ZERO_UNTIL_CONFIRMED_RECOVERY')}).strict().optional(),loanTerms:z.object({
    facilityKind:z.enum(['REVOLVER','DELAYED_DRAW_TERM']),committedAmount:decimal,dayCount:z.enum(['ACT/360','ACT/365F']),
    rateKind:z.enum(['FIXED','EXPLICIT_RESET']),fixedRate:decimal.optional(),spread:decimal.optional(),commitmentFeeRate:decimal,
    upfrontFeePolicy:z.literal('EXPLICIT_EARNED_AND_BASIS_DISCOUNT'),undrawnValuation:z.literal('ZERO_UNDRAWN'),
    recognition:z.literal('EXPLICIT_PERIOD_ACCRUAL'),pikAvailability:z.literal('USES_REVOLVER_LIMIT')
  }).strict()}).strict(),
  z.object({...instrumentBase,assetClass:z.literal('private-fund'),privateFundTerms}).strict(),
  z.object({ ...instrumentBase, currency:securityCurrency, assetClass: z.literal('equity'),privateShareTerms:z.object({profile:z.literal('USD_REGISTERED_PRIVATE_LEGAL_SHARES_V1'),issuerId:id,legalClassId:id,classKind:z.enum(['COMMON','PREFERRED']),shareIncrement:decimal,valuationSource:id,sourceRef:id}).strict().optional(), securityCashPolicy:securityCashPolicy.optional(), rightsTerms:rightTerms.optional() }).strict(),
  z.object({ ...instrumentBase, currency:securityCurrency, assetClass: z.literal('bond'), nominalDebtTerms:z.object({profile:z.enum(['USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1','USD_CONFIRMED_PRORATA_CALL_NOMINAL_COST_V1','USD_CONFIRMED_HOLDER_PUT_NOMINAL_COST_V1','USD_PHYSICAL_CONVERSION_CONFIRMED_FAIR_VALUE_V1']),conversionTerms:z.object({underlyingInstrumentId:id,principalDenominator:decimal,certificateAggregation:z.literal('SINGLE_SURRENDERED_CERTIFICATE_V1'),interestPolicy:z.literal('DEEMED_SATISFIED_WITHIN_CONSIDERATION_V1'),exerciseFrom:date,exerciseThrough:date,recordPeriods:z.array(z.object({recordDate:date,couponDate:date}).strict()),settlementBusinessDays:z.literal(2),settlementCalendar:z.object({id,validFrom:date,validThrough:date,weekendDays:z.array(z.number().int().min(0).max(6)),holidays:z.array(date)}).strict()}).strict().optional(),callTerms:z.object({minimumNoticeDays:z.number().int(),maximumNoticeDays:z.number().int(),windows:z.array(z.object({startDate:date,endDate:date,pricePer100:decimal}).strict()),recordPeriods:z.array(z.object({recordDate:date,couponDate:date}).strict())}).strict().optional(),putTerms:z.object({recordDate:date,exerciseDate:date,noticeFrom:date,acceptanceCutoffAt:z.iso.datetime(),withdrawalCutoffAt:z.iso.datetime(),pricePer100:decimal}).strict().optional(),cashPolicy:z.literal('MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'),sourceId:id,aggregation:z.literal('SINGLE_REGISTERED_ACCOUNT_V1'),principalSchedulePolicy:z.literal('CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1'),denomination:z.object({minimumOriginalPrincipal:decimal,originalPrincipalIncrement:decimal}).strict(),installments:z.array(z.object({date,recordDate:date,paymentDate:date,remainingPrincipalPerUnit:decimal}).strict()).min(1).max(1200)}).strict().optional(), tipsTerms:z.object({profile:z.literal('USD_TIPS_INDEXED_PRINCIPAL_ABSOLUTE_DISCOUNT_V1'),cashPolicy:z.literal('MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'),datedDate:date,originalIssueDate:date,datedReferenceCpi:decimal}).strict().optional(),effectiveInterest:z.object({cohortQuantityPolicy:z.literal('HIGH_PRECISION_PROPORTIONAL_COHORTS_V1'),cashPolicy:z.literal('MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'),profile:z.enum(['EFFECTIVE_ANNUAL_ACT365F_USD_V1','EFFECTIVE_ANNUAL_ACT365F_SEMIANNUAL_ICMA_USD_V1','DISCOUNTED_COUPON_ASSIGNMENT_USD_V1','DISCOUNTED_COUPON_ASSIGNMENT_GBP_V1']),recognitionFx:z.record(date,decimal).optional(),assignmentDate:date.optional(),recognitionDates:z.array(date).min(1)}).strict().optional(),couponEntitlement:z.object({
    cashPolicy:z.literal('MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'),profile:z.enum(['UK_GILT_SETTLED_NOMINAL','SETTLED_CUM_THROUGH_EX_DATE_NOMINAL','SETTLED_REGISTER_GROSS_PASS_THROUGH_V1']),periodStart:date,periodEnd:date,exDate:date,detachDate:date,paymentDate:date,couponPerUnit:decimal
  }).strict().optional(), couponRate: decimal.optional(),
    faceValue: decimal.optional(), couponFrequency: z.number().int().optional(), issueDate: date.optional(),
    maturityDate: date.optional(), dayCount: z.enum(dayCountConventions).optional(), schedule: schedule.optional() }).strict(),
  z.object({ ...instrumentBase, currency:securityCurrency, assetClass: z.literal('fund'),securityCashPolicy:securityCashPolicy.optional() }).strict(),
  z.object({ ...instrumentBase, currency:securityCurrency, assetClass: z.literal('discount-debt'), faceValue: decimal,
    issueDate: date, maturityDate: date, accretionMethod: z.enum(['STRAIGHT_LINE', 'EFFECTIVE_INTEREST']).optional() }).strict(),
  z.object({ ...instrumentBase, assetClass: z.literal('future'), listedTerms:listedTerms.optional(), multiplier: decimal, expiryDate: date }).strict(),
  z.object({ ...instrumentBase, assetClass: z.literal('fx-forward'), issueDate:date,maturityDate:date,
    payCurrency:currency,payAmount:decimal,receiveCurrency:currency,receiveAmount:decimal }).strict(),
  z.object({ ...instrumentBase, assetClass:z.literal('floating-rate-note'),treasuryFrn:z.object({profile:z.literal('TREASURY_13_WEEK_DAILY_ACT360_V1'),cashPolicy:z.literal('MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'),completeThrough:date, holidays:z.array(date),auctions:z.array(z.object({auctionDate:date,indexPercent:decimal}).strict()).min(1)}).strict().optional(),issueDate:date,maturityDate:date,
    paymentDates:z.array(date).min(1),faceValue:decimal,spread:decimal }).strict(),
  z.object({ ...instrumentBase,assetClass:z.literal('listed-option'),listedTerms:listedTerms.optional(),expiryDate:date,
    optionType:z.enum(['CALL','PUT']),strike:decimal,multiplier:decimal }).strict(),
  z.object({ ...instrumentBase,assetClass:z.literal('repo'),repoProfile:z.literal('SECURED_REPO_ACT_360_V1').optional(),issueDate:date,maturityDate:date,
    repoSide:z.enum(['BORROW','LEND']),principal:decimal,fixedRate:decimal,collateralInstrumentId:id,collateralQuantity:decimal }).strict(),
  z.object({ ...instrumentBase,assetClass:z.literal('swap'),issueDate:date,maturityDate:date,paymentDates:z.array(date).min(1),
    notional:decimal,fixedRate:decimal,swapSide:z.enum(['PAY_FIXED','RECEIVE_FIXED']) }).strict(),
]);

export const instrumentSchema=z.union([legacyInstrumentSchema,z.object({...instrumentBase,assetClass:z.enum(['fx-forward','swap','otc-rate-option']),issueDate:date,maturityDate:date,otcTerms:otcTermsSchema}).strict()]);

const envelope = { id, portfolioId: id, effectiveDate: date, recordedAt: z.iso.datetime(), supersedes: id.optional() };
const instrumentEvent = { ...envelope, instrumentId: id };
const trade = {...instrumentEvent,confirmedCleanAmount:decimal.optional(),transferId:id.optional(),registeredAccountId:id.optional(),counterpartyAccountId:id.optional(), quantity: decimal, price: decimal, fxRate:decimal.optional(), confirmedAccruedAmount:decimal.optional(), confirmedInvoiceAmount:decimal.optional(), settlementDate: date.optional(), fee: decimal.optional()};
const immediateOrSettled=(v:{settlementDate?:string;confirmedCleanAmount?:string;confirmedAccruedAmount?:string;confirmedInvoiceAmount?:string})=>v.settlementDate!==undefined||
  v.confirmedCleanAmount!==undefined&&v.confirmedAccruedAmount!==undefined&&v.confirmedInvoiceAmount!==undefined;
const election = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CASH') }).strict(),
  z.object({ kind: z.literal('REINVEST'), price: decimal, sharesIssued: decimal }).strict(),
]);

const rightElection=z.enum(['RETAIN_RIGHT','RELEASE_RIGHT']);
const rightItems=z.array(z.discriminatedUnion('bucket',[
  z.object({sourceEventId:id,bucket:z.literal('PRINCIPAL'),lotId:id,amount:decimal}).strict(),
  z.object({sourceEventId:id,bucket:z.literal('INTEREST'),lotId:id,accrualEventId:id,amount:decimal}).strict(),
  z.object({sourceEventId:id,bucket:z.literal('COMMITMENT_FEE'),amount:decimal}).strict(),
])).min(1);
const optionBase={...instrumentEvent,sourceRef:id};
const selections=z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1);
const conversionBase={...optionBase,certificateId:id,shareClaimId:id,cashClaimId:id,targetInstrumentId:id,confirmedWholeShares:decimal,confirmedCashInLieu:decimal};
const borrow = {...instrumentEvent,contractId:id,quantity:decimal,settlementDate:date};
const borrowAllocations = z.array(z.object({allocationId:id,quantity:decimal}).strict()).min(1);
const repoEnvelope={...instrumentEvent,contractId:id};
const repoSettlement=z.enum(['GROSS_V1','SIMULTANEOUS_SAME_CONTRACT_V1']);
const financingCash={...instrumentEvent,contractId:id,currency:securityCurrency,fxRate:decimal};
const shortTrade = {...borrow,price:decimal,fee:decimal,currency:securityCurrency,fxRate:decimal,confirmedInvoiceAmount:decimal,confirmedAccruedAmount:decimal};
const otc={...instrumentEvent,otcLotId:id};
export const eventSchema = z.discriminatedUnion('type', [
  z.object({...envelope,type:z.literal('OPENING_CUSTODY'),openingCustody:z.object({
    currency:z.literal('USD'),cash:decimal,sourceRef:id,lots:z.array(z.object({
      instrumentId:id,lotId:id,acquiredDate:date,originalQuantity:decimal,quantity:decimal,
      originalCost:decimal,cost:decimal,accruedCost:decimal.optional(),originalAccruedCost:decimal.optional(),sourceRef:id,
    }).strict()),
  }).strict()}).strict(),
  z.object({...instrumentEvent,type:z.literal('EQUITY_DIVIDEND_EX'),ordinaryPerShare:decimal,payDate:date}).strict(),
  z.object({...instrumentEvent,type:z.literal('EQUITY_DIVIDEND_PAYMENT'),declarationId:id}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_BUY'),quantity:decimal,price:decimal,settlementAccrued:decimal,confirmedCash:decimal,fee:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_SELL'),quantity:decimal,price:decimal,settlementAccrued:decimal,confirmedCash:decimal,fee:decimal.optional(),
    disposalMethod:z.enum(['FIFO','LIFO','HIFO','LOFO','SPECIFIC']).optional(),lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_REGISTER'),periodId:id,registeredQuantity:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_NOTICE'),periodId:id,statementId:id,evidenceHash:id,publishedAt:z.iso.datetime().optional(),determinationDate:date.optional(),
    openingFactor:decimal,endingFactor:decimal,startFactorMonth:id,endFactorMonth:id,scheduledPrincipal:decimal,prepaidPrincipal:decimal,declaredInterest:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('ABS_NOTICE'),periodId:id,statementId:id,evidenceHash:id,publishedAt:z.iso.datetime().optional(),determinationDate:date.optional(),
    trustStatement:z.object({trustId:id,totalAvailableFunds:decimal,dispositions:z.array(z.object({ordinal:z.number().int(),bucket:z.enum(['SERVICING','TRUSTEE','CLASS_INTEREST','PRIORITY_PRINCIPAL','RESERVE','CLASS_PRINCIPAL','ADDITIONAL_SERVICING','ADDITIONAL_TRUSTEE','RESIDUAL']),amount:decimal}).strict()),
      classes:z.array(z.object({classId:id,originalClassFace:decimal,openingClassBalance:decimal,closingClassBalance:decimal,classPrincipal:decimal,classInterest:decimal,displayedFactor:decimal,displayedFactorScale:z.number().int()}).strict())}).strict()}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_EFFECT'),periodId:id,noticeId:id,registerId:id,confirmedPrincipal:decimal,confirmedInterest:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('STRUCTURED_RECEIPT'),periodId:id,effectId:id,confirmedCash:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_DEFAULT_NOTICE'),undrawnElection:z.enum(['CANCEL_UNDRAWN','KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING'])}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_NONACCRUAL')}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_CURE'),cureScope:z.enum(['DEFAULT_ONLY','ACCRUAL_ONLY','BOTH'])}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_IMPAIR'),amount:decimal,lotReductions:z.array(z.object({lotId:id,amount:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_REVERSE_ACCRUAL'),confirmedInterest:decimal,confirmedCommitmentFee:decimal,rightElection,rightsExpiryDate:date.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_CHARGE_OFF'),quantity:decimal,rightElection,rightsExpiryDate:date.optional(),
    disposalMethod:z.enum(['FIFO','LIFO','HIFO','LOFO','SPECIFIC']).optional(),lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_RECOVERY'),confirmedCash:decimal,rightItems}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_RELEASE_RIGHTS'),rightItems}).strict(),
  z.object({...instrumentEvent,type:z.enum(['LOAN_OPEN','LOAN_CLOSE'])}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_RESET'),benchmarkRate:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_DRAW'),quantity:decimal,earnedFee:decimal,discountFee:decimal,confirmedCash:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_ACCRUE'),confirmedInterest:decimal,confirmedCommitmentFee:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_COLLECT'),cashInterest:decimal,commitmentFee:decimal,confirmedCash:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_EXCHANGE'),confirmedCash:decimal,confirmedTotalFairValue:decimal,
    residualElection:z.enum(['KEEP_RIGHTS','RELEASE_RIGHTS']),cashAllocations:z.array(z.object({sourceLotId:id,cashAmount:decimal}).strict()),
    exchangeLegs:z.array(z.object({targetInstrumentId:id,kind:z.enum(['NATIVE_USD_EQUITY','NATIVE_REPLACEMENT_TERM_LOAN']),quantity:decimal,unitFairPrice:decimal,fairValue:decimal,
      allocations:z.array(z.object({sourceLotId:id,quantity:decimal,fairValue:decimal}).strict()).min(1)}).strict())}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_CAPITALIZE'),amount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('LOAN_REPAY'),quantity:decimal,confirmedCash:decimal,disposalMethod:z.enum(['FIFO','LIFO','HIFO','LOFO','SPECIFIC']).optional(),
    lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('PRIVATE_FUND'),privateFundInstruction}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_FINANCE_OPEN'),counterpartyId:id,allocationId:id,lotId:id.optional(),haircut:decimal,fundingProfile:z.literal('PREFUNDED_ONLY'),settlementProfile:repoSettlement,settlementDate:date}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_SUBSTITUTE'),allocationId:id,targetAllocationId:id,newCollateralInstrumentId:id,newCollateralQuantity:decimal,lotId:id.optional()}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_PRINCIPAL_AMEND'),newPrincipal:decimal}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_MARGIN_CALL'),callId:id,collateralMark:decimal,amount:decimal}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_MARGIN_TRANSFER'),callId:id,allocationId:id,amount:decimal}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_MARGIN_RELEASE'),allocationId:id,amount:decimal}).strict(),
  z.object({...repoEnvelope,type:z.literal('REPO_TERMINATE'),settlementProfile:repoSettlement,settlementDate:date,amount:decimal}).strict(),
  z.object({...financingCash,type:z.enum(['CASH_COLLATERAL_POST','CASH_COLLATERAL_RETURN','CASH_COLLATERAL_RECEIVE','CASH_COLLATERAL_REFUND']),allocationId:id,amount:decimal,settlementDate:date}).strict(),
  z.object({...financingCash,type:z.enum(['MANUFACTURED_DISTRIBUTION_REGISTER','LENDER_DISTRIBUTION_REGISTER']),obligationId:id,sourceCorporateEventId:id,cutoff:date,payDate:date,registeredQuantity:decimal,cashPerShare:decimal,confirmedGrossAmount:decimal}).strict(),
  z.object({...financingCash,type:z.enum(['BORROW_FEE_ACCRUAL','LENDING_FEE_ACCRUAL','COLLATERAL_REBATE_ACCRUAL']),obligationId:id,periodStart:date,periodEnd:date,payDate:date,amount:decimal}).strict(),
  z.object({...financingCash,type:z.literal('FINANCING_PAYMENT'),obligationId:id,amount:decimal}).strict(),
  z.object({...borrow,type:z.literal('SECURITY_COLLATERAL_POST'),collateralInstrumentId:id,lotId:id,allocationId:id,haircut:decimal}).strict(),
  z.object({...borrow,type:z.literal('SECURITY_COLLATERAL_RECEIVE'),collateralInstrumentId:id,allocationId:id,haircut:decimal}).strict(),
  z.object({...borrow,type:z.enum(['SECURITY_COLLATERAL_RETURN','SECURITY_COLLATERAL_REFUND']),allocationId:id}).strict(),
  z.object({...borrow,type:z.literal('LEND_OPEN'),counterpartyId:id,allocationId:id,lotId:id,fundingProfile:z.literal('PREFUNDED_ONLY')}).strict(),
  z.object({...borrow,type:z.enum(['LEND_RECALL','LEND_RETURN']),allocationId:id}).strict(),
  z.object({...borrow,type:z.literal('BORROW_OPEN'),entitlementProfile:z.literal('SAME_DAY_SCHEDULED_COUPON_RESET_V1').optional(),allocationId:id,counterpartyId:id,fundingProfile:z.literal('PREFUNDED_ONLY')}).strict(),
  z.object({...borrow,type:z.literal('BORROW_RETURN'),borrowAllocations}).strict(),
  z.object({...shortTrade,type:z.literal('SHORT_OPEN'),openingCashPolicy:z.enum(shortOpeningCashPolicies),borrowAllocations}).strict(),
  z.object({...shortTrade,type:z.literal('SHORT_COVER'),selectorProfile:z.enum(shortSelectors),lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('OTC_OPEN'),quantity:decimal,side:z.enum(['LONG','SHORT']),fee:decimal.optional()}).strict(),
  z.object({...otc,type:z.literal('OTC_TERMINATE'),quantity:decimal,closeValue:decimal,paymentDate:date}).strict(),
  z.object({...otc,type:z.literal('NDF_FIX'),fixingRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('FX_SWAP_EXCHANGE'),phase:z.enum(['NEAR','FAR']),fxRates:z.record(z.string(),decimal)}).strict(),
  z.object({...otc,type:z.literal('CAPLET_FIX'),benchmarkRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('SWAPTION_EXERCISE'),benchmarkRate:decimal,fixingSourceId:id,cashAnnuity:decimal.optional(),exerciseSwapFairValue:decimal.optional()}).strict(),
  z.object({...otc,type:z.literal('SWAPTION_LAPSE')}).strict(),
  z.object({...otc,type:z.literal('CDS_PREMIUM_RESET'),periodEnd:date}).strict(),
  z.object({...otc,type:z.literal('CDS_TRIGGER'),creditEventType:z.enum(['BANKRUPTCY','FAILURE_TO_PAY']),fixingSourceId:id,referencePrice:decimal.optional()}).strict(),
  z.object({...otc,type:z.literal('CDS_AUCTION'),auctionPrice:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('CDS_PHYSICAL_SETTLE'),referencePrice:decimal,fixingSourceId:id,bondLotId:id.optional()}).strict(),
  z.object({...otc,type:z.literal('XCCY_EXCHANGE'),phase:z.enum(['INITIAL','FINAL']),usdAmount:decimal,foreignAmount:decimal,fxRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('XCCY_NOTIONAL_RESET'),newForeignNotional:decimal,fxRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('XCCY_COUPON_RESET'),periodEnd:date,fxRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('XCCY_PAYMENT'),obligationId:id,usdAmount:decimal,foreignAmount:decimal,fxRate:decimal,fixingSourceId:id,fee:decimal.optional()}).strict(),
  z.object({...otc,type:z.literal('TRS_DISTRIBUTION'),cashPerShare:decimal,sourceCorporateEventId:id}).strict(),
  z.object({...otc,type:z.literal('TRS_RESET'),periodEnd:date,referencePrice:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('OIS_RATE'),observationDate:date,benchmarkRate:decimal,fixingSourceId:id}).strict(),
  z.object({...otc,type:z.literal('OIS_RESET'),periodEnd:date}).strict(),
  z.object({...otc,type:z.literal('OTC_PAYMENT'),obligationId:id,amount:decimal,fee:decimal.optional(),grossPayAmount:decimal.optional(),grossReceiveAmount:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('TIPS_INDEX'),factorDate:date,referenceCpi:decimal,indexRatio:decimal,sourceRef:id,sourceRetrievedAt:z.iso.datetime().optional()}).strict(),
  z.object({...conversionBase,type:z.literal('BOND_CONVERT_PHYSICAL'),fairValueSourceRef:id,fractionalVwapSourceRef:id,eligibilitySourceRef:id,rateSourceRef:id,settlementElectionSourceRef:id,rateRecordedAt:z.iso.datetime(),rateAsOfDate:date,paymentDate:date,quantity:decimal,electedLots:selections,confirmedConversionRate:decimal,exerciseShareFairValue:decimal,fractionalVwap:decimal,confirmedAccruedAmount:decimal,fee:decimal.optional()}).strict(),
  z.object({...conversionBase,type:z.literal('BOND_CONVERSION_DELIVERY')}).strict(),
  z.object({...optionBase,type:z.literal('BOND_CALL_NOTICE'),noticeId:id,exerciseDate:date,paymentDate:date,registeredQuantity:decimal,quantity:decimal,price:decimal}).strict(),
  z.object({...optionBase,type:z.enum(['BOND_PUT_NOTICE','BOND_PUT_WITHDRAW']),noticeId:id,acceptedAt:z.iso.datetime(),quantity:decimal,electedLots:selections}).strict(),
  z.object({...optionBase,type:z.literal('BOND_PUT_REGISTER'),registerId:id,registeredQuantity:decimal}).strict(),
  z.object({...optionBase,type:z.literal('BOND_REGISTERED_COUPON_DUE'),registerId:id,claimId:id,amount:decimal,paymentDate:date}).strict(),
  z.object({...optionBase,type:z.literal('BOND_OPTION_EXERCISE'),noticeId:id,claimId:id,quantity:decimal,confirmedCleanAmount:decimal,confirmedAccruedAmount:decimal,paymentDate:date}).strict(),
  z.object({...optionBase,type:z.literal('BOND_OPTION_CASH_PAYMENT'),claimId:id,amount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_PRINCIPAL_PAYMENT'),sourceRef:id,registeredQuantity:decimal,openingPrincipalPerUnit:decimal,closingPrincipalPerUnit:decimal,amount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_DELIVERY'),transferId:id,tradeId:id,quantity:decimal,confirmedCleanAmount:decimal,confirmedAccruedAmount:decimal,confirmedInvoiceAmount:decimal,fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_DUE_BILL_FIX'),transferId:id,registerEventId:id,counterpartyRegisterEventId:id,counterpartyRegisteredQuantity:decimal,confirmedGrossAmount:decimal,dueDate:date,fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_DUE_BILL_PAYMENT'),transferId:id,fixEventId:id,amount:decimal,fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('LISTED_BOOK_EVENT_V1'),listedInstruction}).strict(),
  z.object({...instrumentEvent,type:z.literal('SECURITY_ACTION'),action:actionTerms,targetInstrumentId:id.optional(),declarationId:id.optional(),
    fxRate:decimal.optional(),disposalMethod:z.enum(['FIFO','LIFO','HIFO','LOFO','SPECIFIC']).optional(),lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_REGISTER'),registeredAccountId:id.optional(),registeredQuantity:decimal}).strict(),
  z.object({...instrumentEvent,type:z.enum(['BOND_DETACH','BOND_COUPON_ROLL','BOND_AMORTIZE','BOND_EIR_DETACH','BOND_EIR_ROLL']),fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.enum(['BOND_ISSUER_PAYMENT','BOND_EIR_CLAIM_PAYMENT']),amount:decimal,fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.literal('NOTE_HOLDER_FIX'),sourceRef:id,observationEventId:id,registeredQuantity:decimal,confirmedCouponCash:decimal,confirmedPrincipalCash:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('NOTE_CASH_PAYMENT'),sourceRef:id,holderFixEventId:id,component:z.enum(['COUPON','PRINCIPAL']),confirmedGrossAmount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('PRIVATE_SHARE_DISTRIBUTION_FIX'),claimId:id,sourceRef:id,recordDate:date,payDate:date,registeredQuantity:decimal,ordinaryPerShare:decimal,returnOfCapitalPerShare:decimal,confirmedGrossAmount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('PRIVATE_SHARE_DISTRIBUTION_PAY'),claimId:id,sourceRef:id,confirmedGrossAmount:decimal,election:z.discriminatedUnion('kind',[z.object({kind:z.literal('CASH')}).strict(),z.object({kind:z.literal('REINVEST'),price:decimal,sharesIssued:decimal,issuanceSourceRef:id}).strict()])}).strict(),
  z.object({...trade,type:z.literal('BUY')}).strict().refine(immediateOrSettled),
  z.object({...trade,type:z.literal('SELL'),disposalMethod:z.enum(['FIFO','LIFO','HIFO','LOFO','SPECIFIC']).optional(),
    lotSelections:z.array(z.object({lotId:id,quantity:decimal}).strict()).min(1).optional()}).strict().refine(immediateOrSettled),
  z.object({...envelope,type:z.literal('SETTLE'),tradeId:id,fxRate:decimal.optional()}).strict(),
  z.object({...instrumentEvent,type:z.enum(['DIVIDEND','COUPON']),amount:decimal,fxRate:decimal.optional()}).strict(),
  z.object({...envelope,type:z.enum(['DEPOSIT','WITHDRAWAL']),amount:decimal,currency:currency.optional(),fxRate:decimal.optional()}).strict(),
  z.object({...envelope,type:z.literal('FX_SPOT'),payCurrency:currency,payAmount:decimal,
    receiveCurrency:currency,receiveAmount:decimal,fxRates:z.record(currency,decimal)}).strict(),
  z.object({...instrumentEvent,type:z.enum(['FORWARD_OPEN','FRN_REDEEM','REPO_OPEN','SWAP_OPEN','SWAP_SETTLE'])}).strict(),
  z.object({...instrumentEvent,type:z.literal('FORWARD_DELIVER'),fxRates:z.record(currency,decimal)}).strict(),
  z.object({...instrumentEvent,type:z.literal('FRN_SUBSCRIBE'),quantity:decimal}).strict(),
  z.object({...instrumentEvent,type:z.enum(['FRN_FIX','SWAP_FIX']),benchmarkRate:decimal}).strict(),
  z.object({...instrumentEvent,type:z.enum(['FRN_COUPON','REPO_CLOSE','SWAP_PAY']),amount:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('OPTION_OPEN'),quantity:decimal,price:decimal}).strict(),
  z.object({...instrumentEvent,type:z.literal('OPTION_EXPIRE'),underlyingPrice:decimal}).strict(),
  z.object({ ...instrumentEvent, type: z.literal('FUND_DISTRIBUTION'), fxRate:decimal.optional(), ordinaryPerShare: decimal,
    capitalGainPerShare: decimal, returnOfCapitalPerShare: decimal, payDate: date }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('FUND_DISTRIBUTION_PAYMENT'), fxRate:decimal.optional(), declarationId: id,
    confirmedGrossAmount: decimal, election }).strict(),
  z.object({...instrumentEvent,type:z.literal('BOND_REDEEM'),fxRate:decimal.optional(),amount:decimal.optional()}).strict(),
  z.object({ ...instrumentEvent, type: z.enum(['DISCOUNT_ACCRETION', 'DISCOUNT_MATURITY']), fxRate:decimal.optional() }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('FUTURES_OPEN'), side: z.enum(['LONG', 'SHORT']),
    quantity: decimal, price: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.enum(['FUTURES_MARK', 'FUTURES_CLOSE']), price: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('FUTURES_MARGIN'), direction: z.enum(['POST', 'RELEASE']), amount: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('EQUITY_CASH_TENDER'), fxRate:decimal.optional(), cashPerShare: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('EQUITY_SPLIT'), ratio: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('EQUITY_MERGER'), targetInstrumentId: id, ratio: decimal }).strict(),
  z.object({ ...instrumentEvent, type: z.literal('EQUITY_SPINOFF'), targetInstrumentId: id,
    ratio: decimal, basisFraction: decimal }).strict(),
]);

export const ledgerHistorySchema = z.object({
  checkpoints: z.array(z.object({ date, prices: z.record(z.string(), decimal) }).strict()).min(2),
  flowTiming: z.enum(['beginning-of-day','end-of-day']),
  portfolioIds: z.array(id).optional(),
  knownAt: z.iso.datetime().optional(),
  xirrBracket: z.tuple([z.number().finite(),z.number().finite()]).optional(),
}).strict();

export const instrumentFactSchema=z.object({id,type:z.literal('NOTE_OBSERVATION'),instrumentId:id,effectiveDate:date,recordedAt:z.iso.datetime(),supersedes:id.optional(),index:z.number().int().positive(),levels:z.record(id,decimal),sourceRef:id,observedCloseAt:z.iso.datetime(),evidenceAvailableAt:z.iso.datetime()}).strict();
