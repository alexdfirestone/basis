import type {LotSelection} from './types.js';
export interface CallTerms {recordPeriods:readonly {recordDate:string;couponDate:string}[];windows:readonly {startDate:string;endDate:string;pricePer100:string}[];minimumNoticeDays:number;maximumNoticeDays:number}
export interface PutTerms {recordDate:string;exerciseDate:string;noticeFrom:string;acceptanceCutoffAt:string;withdrawalCutoffAt:string;pricePer100:string}
export interface BondOptionNotice {
  noticeId:string;eventId:string;sourceRef:string;acceptedAt?:string;type:'ISSUER_CALL'|'HOLDER_PUT';status:'OPEN'|'WITHDRAWN'|'EXERCISED';
  date:string;recordedAt:string;exerciseDate:string;paymentDate?:string;pricePer100:string;originalQuantity:string;quantity:string;
  originalSelections:LotSelection[];selections:LotSelection[];changes:{eventId:string;date:string;sourceRef:string;kind:'WITHDRAW'|'EXERCISE';quantity:string}[];
}
export interface BondCouponRegister {
  registerId:string;eventId:string;sourceRef:string;recordDate:string;registeredQuantity:string;
  lots:{lotId:string;quantity:string;purchasedAccrued:string}[];claimId?:string;dueEventId?:string;
}
export interface BondOptionClaim {
  claimId:string;issueEventId:string;sourceRef:string;type:'REGISTERED_COUPON'|'CALL_CONSIDERATION'|'PUT_CONSIDERATION';
  date:string;paymentDate:string;noticeId?:string;registerId?:string;principal:string;interest:string;amount:string;outstanding:string;
  status:'OPEN'|'PAID';paymentEventId?:string;paymentSourceRef?:string;
}
export interface BondOptionsState {notices:BondOptionNotice[];register?:BondCouponRegister;claims:BondOptionClaim[]}
