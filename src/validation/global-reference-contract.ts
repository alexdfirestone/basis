import type { AccountingEvent, Instrument } from '../core/types.js';

/** Deliberately finite global accounting reference protocol. Extensions require
 * a separately named profile, independent equations and declared exclusions. */
export type GlobalReferenceRow = Record<string,string>;
export const globalReferenceSections = ['accounting','holdings','lots','income','disposals','currencies','pending','basisAdjustments','journalEffects'] as const;
export type GlobalReferenceSection = typeof globalReferenceSections[number];
export type GlobalReferenceRows = Record<Exclude<GlobalReferenceSection,'basisAdjustments'|'journalEffects'>,GlobalReferenceRow[]> & Partial<Record<'basisAdjustments'|'journalEffects',GlobalReferenceRow[]>>;
export interface GlobalReferenceInput {
  id:string; profile:'global-cash-security-v1'|'global-deferred-coupon-v1'|'global-fund-discount-v1'|'global-external-statement-v1'|'global-published-coupon-v1'; instruments:Instrument[]; events:AccountingEvent[];
  checkpoints:{date:string;prices:Record<string,string>}[]; knownAt?:string;
  method:'FIFO'|'LIFO'|'HIFO'|'LOFO'|'SPECIFIC'|'POOLED_AVERAGE'; history:boolean;
}
export interface GlobalReferenceHistory {
  snapshots:GlobalReferenceRow[]; periods:GlobalReferenceRow[]; timeWeightedReturn:string; linkedContributions?:GlobalReferenceRow;
}
export interface GlobalReferenceCase {
  version:1; outcomeVersion?:2; id:string; profile:GlobalReferenceInput['profile']; seed:number;
  evidence:'independent-exact-synthetic'|'source-terms-derived-synthetic'|'public-statement-reconstruction'|'issuer-example'; provenance:string[];
  scope:string[]; exclusions:string[]; literal:boolean; input:GlobalReferenceInput;
  checkpoints:({date:string;expected:GlobalReferenceRows;fieldTolerances?:Partial<Record<GlobalReferenceSection,Record<string,string>>>})[]; history?:GlobalReferenceHistory;
}
export interface GlobalReferenceOutcome {
  checkpoints:({date:string}&GlobalReferenceRows)[]; history?:GlobalReferenceHistory;
  integrity?:{checks:number;rejectedWrites:number;reopened:boolean};
}
export interface GlobalReferenceDifference {path:string;expected:unknown;actual:unknown;reason:string}
export interface GlobalReferenceEvaluation {caseId:string;passed:boolean;checks:number;differences:GlobalReferenceDifference[];error?:string;outputHash?:string}
