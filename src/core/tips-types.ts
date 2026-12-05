export interface TipsTerms {
  profile:'USD_TIPS_INDEXED_PRINCIPAL_ABSOLUTE_DISCOUNT_V1';
  cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1';
  datedDate:string;originalIssueDate:string;datedReferenceCpi:string;
}
export interface TipsFactor {sourceRetrievedAt?:string;eventId:string;factorDate:string;referenceCpi:string;indexRatio:string;sourceRef:string;recordedAt:string}
export interface TipsLotData {purchaseRatio:string;indexIncome:string;floorIncome:string}
export interface TipsState {factors:TipsFactor[];lastFactor?:TipsFactor;redemptionId?:string}
