export interface PrivateShareTerms {
  profile:'USD_REGISTERED_PRIVATE_LEGAL_SHARES_V1';
  issuerId:string; legalClassId:string; classKind:'COMMON'|'PREFERRED';
  valuationSource:string; shareIncrement:string; sourceRef:string;
}
export interface PrivateShareClaim {
  claimId:string; fixEventId:string; sourceRef:string; recordDate:string; payDate:string;
  registeredQuantity:string; ordinary:string; returnOfCapital:string; gross:string; outstanding:string;
  status:'FIXED'|'PAID'|'NO_CASH_DUE'; paymentEventId?:string; paymentSourceRef?:string; paymentDate?:string;
  deliveredLotId?:string; deliveredShares?:string; subscriptionPrice?:string; issuanceSourceRef?:string;
  allocations:{lotId:string;units:string;ordinary:string;returnOfCapital:string;releasedBasis:string;excessGain:string}[];
}
