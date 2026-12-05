import type {HolidayCalendar} from './calendar.js';
import type {LotSelection} from './types.js';
export interface ConversionTerms {
  underlyingInstrumentId:string;principalDenominator:string;certificateAggregation:'SINGLE_SURRENDERED_CERTIFICATE_V1';
  interestPolicy:'DEEMED_SATISFIED_WITHIN_CONSIDERATION_V1';exerciseFrom:string;exerciseThrough:string;
  recordPeriods:readonly {recordDate:string;couponDate:string}[];settlementBusinessDays:2;settlementCalendar:HolidayCalendar;
}
export interface BondConversion {
  certificateId:string;eventId:string;sourceRef:string;fairValueSourceRef:string;fractionalVwapSourceRef:string;eligibilitySourceRef:string;rateSourceRef:string;settlementElectionSourceRef:string;
  conversionDate:string;recordedAt:string;rateAsOfDate:string;rateRecordedAt:string;paymentDate:string;targetInstrumentId:string;
  confirmedConversionRate:string;sourceUnits:string;surrenderedPrincipal:string;sourceLots:LotSelection[];entitledShares:string;
  wholeShares:string;fractionalShares:string;exerciseShareFairValue:string;fractionalVwap:string;sharesBasis:string;cashInLieu:string;
  includedInterest:string;cleanProceeds:string;fee:string;shareClaimId:string;cashClaimId:string;status:'PENDING'|'DELIVERED';
  deliveryEventId?:string;deliveredLotId?:string;deliverySourceRef?:string;
}
