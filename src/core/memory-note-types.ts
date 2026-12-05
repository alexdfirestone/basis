export interface NoteTerms {
 profile:'WORST_OF_MEMORY_AUTOCALL_CASH_V1'; issuerId:string;securityId:string;sourceRef:string;valuationSource:string;scheduleSourceRef:string;
 originalFace:string;issueDate:string;maturityDate:string;couponPerNote:string;firstCallableIndex:number;
 underliers:readonly {id:string;initial:string;callLevel:string;couponBarrier:string;trigger:string}[];
 periods:readonly {index:number;fixDate:string;payDate:string}[];
 callComparison:'ALL_STRICTLY_ABOVE_CALL';couponComparison:'ALL_AT_OR_ABOVE_COUPON';principalPolicy:'ANY_BELOW_TRIGGER_THEN_WORST_RELATIVE_RETURN';
 memoryPolicy:'CONDITIONAL_UNTIL_FIX';holderPolicy:'CONFIRMED_PRIOR_CLOSE_NO_FIX_DAY_TRANSFER_V1';cashPolicy:'HALF_EVEN_ACCOUNT_COMPONENT_CENTS_V1';
}
export interface NoteObservation {
 id:string;type:'NOTE_OBSERVATION';instrumentId:string;effectiveDate:string;recordedAt:string;supersedes?:string;
 index:number;levels:Readonly<Record<string,string>>;sourceRef:string;observedCloseAt:string;evidenceAvailableAt:string;
}
export interface NoteResult extends NoteObservation {
 revisions:readonly string[];revisionRecordedAt:Readonly<Record<string,string>>;memoryBefore:number;memoryAfter:number;couponEligible:boolean;callEligible:boolean;terminal:'CALL'|'MATURITY'|null;
 worstUnderlierId:string;couponPerUnit:string;principalNumerator:string;principalDenominator:string;payDate:string;
}
export interface NoteHolderFix {
 eventId:string;observationEventId:string;referencedObservationEventId:string;sourceRef:string;fixDate:string;index:number;registeredQuantity:string;couponCash:string;principalCash:string;
 allocations:{lotId:string;units:string;coupon:string;principal:string;releasedBasis:string;realized:string}[];
}
export interface NoteCashClaim {
 id:string;fixEventId:string;observationEventId:string;component:'COUPON'|'PRINCIPAL';amount:string;outstanding:string;dueDate:string;paymentEventId?:string;paymentDate?:string;paymentSourceRef?:string;
}
