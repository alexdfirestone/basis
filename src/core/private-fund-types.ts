import {z} from 'zod';

const id=z.string().min(1).refine(value=>value.trim().length>0);
const cents=z.string().regex(/^\d{1,29}(\.\d{1,2})?$/);
const date=z.iso.date();
export const privateFundTerms=z.object({
  profile:z.literal('REGISTERED_LP_INTEREST_USD_NOTICE_COMPONENTS_V1'),
  recognition:z.literal('CONFIRMED_CAPITAL_CREDIT_AT_NOTICE_V1'),
  valuation:z.literal('SUPPLIED_POST_NOTICE_LP_NAV_V1'),
}).strict();
const allocation=z.object({noticeId:id,lineId:id,amount:cents}).strict();
const signedCents=z.string().regex(/^-?\d{1,29}(\.\d{1,2})?$/);
const distributionAllocation=z.object({noticeId:id,lineId:id,amount:signedCents}).strict();
const loc=z.enum(['INSIDE_FUND','OUTSIDE_FUND']);
const common={lineId:id,location:loc,amount:cents};
const original={originalNoticeId:id,originalLineId:id,baseCommitmentRestore:cents};
const distributionLine=z.discriminatedUnion('classification',[
  z.object({...common,classification:z.literal('CAPITAL_RETURN'),basisAllocations:z.array(allocation).min(1)}).strict(),
  z.object({...common,amount:signedCents,classification:z.literal('REALIZED_GAIN')}).strict(),
  z.object({...common,classification:z.literal('INCOME')}).strict(),
  z.object({...common,...original,classification:z.literal('EXCESS_INVESTMENT')}).strict(),
  z.object({...common,...original,classification:z.literal('EXCESS_FEE')}).strict(),
]);
const offset={confirmed:z.literal(true),evidenceId:id,amount:cents,callAllocations:z.array(allocation).min(1),distributionAllocations:z.array(distributionAllocation).min(1)};
export const privateFundInstruction=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('REGISTER'),openingState:z.literal('NEW_UNFUNDED_PRIMARY_INTEREST').optional(),commitment:cents,completePrimaryHistory:z.boolean(),evidenceId:id}).strict(),
  z.object({kind:z.literal('CALL_NOTICE'),noticeId:id,enforceableDate:date,capitalCreditDate:date,grossAmount:cents,evidenceId:id,
    lines:z.array(z.object({lineId:id,classification:z.enum(['INVESTMENT','EXPENSE']),location:z.enum(['INSIDE_FUND','OUTSIDE_FUND']),amount:cents,baseCommitmentUse:cents,
      recallUses:z.array(z.object({rightId:id,amount:cents}).strict())}).strict()).min(1),matchingSetoff:z.object(offset).strict().optional()}).strict(),
  z.object({kind:z.literal('SETTLE'),cashDirection:z.enum(['PAY','RECEIVE']),wireAmount:cents,evidenceId:id,
    allocations:z.array(distributionAllocation).min(1)}).strict(),
  z.object({kind:z.literal('DISTRIBUTION_NOTICE'),noticeId:id,grossAmount:cents,evidenceId:id,lines:z.array(distributionLine).min(1),
    recallRights:z.array(z.object({rightId:id,face:cents,exercisableFrom:date,lastEligibleDate:date}).strict())}).strict(),
  z.object({kind:z.literal('SETOFF'),...offset}).strict(),
  z.object({kind:z.literal('RECALL_AMEND'),rightId:id,lastEligibleDate:date,waiveAmount:cents,evidenceId:id}).strict(),
  z.object({kind:z.literal('SECONDARY_SALE'),transferId:id,fractionOfRemainingInterest:z.string().regex(/^\d+(\.\d{1,18})?$/),
    grossConsideration:cents,exitFee:cents,settlementDate:date,baseCommitmentAssigned:cents,recallAssignments:z.array(z.object({rightId:id,amount:cents}).strict()),retainedClaims:z.literal('SELLER_EX_DECLARED_CLAIMS_V1'),evidenceId:id}).strict(),
  z.object({kind:z.literal('SECONDARY_SETTLE'),transferId:id,grossConsideration:cents,exitFee:cents,netWire:signedCents,evidenceId:id}).strict(),
  z.object({kind:z.literal('LIQUIDATE'),baseCommitmentRelease:cents,recallReleases:z.array(z.object({rightId:id,amount:cents}).strict()),confirmation:z.literal('LEGAL_CANCELLATION_V1'),evidenceId:id}).strict(),
  z.object({kind:z.literal('NAV_STATEMENT'),amount:cents,currency:z.literal('USD'),evidenceId:id,coveredNoticeRevisionIds:z.array(id)}).strict()
]);
export type PrivateFundTerms=z.infer<typeof privateFundTerms>;
export type PrivateFundInstruction=z.infer<typeof privateFundInstruction>;
export interface FundCallLine {
  noticeId:string;lineId:string;revisionId:string;date:string;classification:'INVESTMENT'|'EXPENSE';
  location:'INSIDE_FUND'|'OUTSIDE_FUND';refunded:string;restored:string;originalAmount:string;remainingCost:string;unpaid:string;commitmentUse:string;evidenceId:string;
}
export interface FundState {
  openingState?:'NEW_UNFUNDED_PRIMARY_INTEREST';registrationId:string;registrationEvidence:string;registeredDate:string;completePrimaryHistory:boolean;
  legalFraction:string;originalCommitment:string;baseUncalled:string;lines:FundCallLine[];
  distributionLines:{noticeId:string;lineId:string;revisionId:string;date:string;classification:z.infer<typeof distributionLine>['classification'];location:'INSIDE_FUND'|'OUTSIDE_FUND';originalAmount:string;unpaid:string;evidenceId:string;source:z.infer<typeof distributionLine>}[];
  recallRights:{rightId:string;noticeId:string;face:string;available:string;consumed:string;waived:string;exercisableFrom:string;lastEligibleDate:string;eventId:string;amendments:string[]}[];
  transfers:{transferId:string;eventId:string;date:string;fractionOfRemainingInterest:string;grossConsideration:string;exitFee:string;settlementDate:string;
    baseCommitmentAssigned:string;recallAssignments:{rightId:string;amount:string}[];releases:{noticeId:string;lineId:string;cost:string}[];
    evidenceId:string;settledBy?:string;settlementEvidence?:string}[];
  liquidation?:{eventId:string;date:string;evidenceId:string;baseCommitmentRelease:string;recallReleases:{rightId:string;amount:string}[]};
  distributions:string;paidIn:string;settlements:{eventId:string;date:string;noticeId:string;lineId:string;amount:string;evidenceId:string;location:FundCallLine['location'];flow:'CALL'|'DISTRIBUTION'|'EXCESS';method:'WIRE'|'SETOFF'}[];
  mark?:{eventId:string;date:string;amount:string;evidenceId:string;coveredNoticeRevisionIds:string[]};
}
