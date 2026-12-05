import type { AccountingEvent, Instrument } from '../core/types.js';

export type ReferenceMethod = 'FIFO'|'LIFO'|'HIFO'|'LOFO'|'SPECIFIC'|'POOLED_AVERAGE';
export type ReferenceRow = Record<string,string>;
export interface ReferenceCheckpoint {
  date:string;
  prices:Record<string,string>;
  expected:{accounting:ReferenceRow[];holdings?:ReferenceRow[];lots?:ReferenceRow[];income?:ReferenceRow[];disposals?:ReferenceRow[]};
  /** Monetary display tolerance applies only to printed external statement values. */
  moneyTolerance?:string;
}
/** Portable input and expected outcomes are separate. Adapters receive input only. */
export interface ReferenceInput {
  id:string;
  instruments:Instrument[];
  events:AccountingEvent[];
  method:ReferenceMethod;
  checkpoints:{date:string;prices:Record<string,string>}[];
  knownAt?:string;
  history:boolean;
}
export interface ReferenceCase {
  version:1;
  id:string;
  seed:number;
  family:string;
  evidence:'independent-exact-synthetic'|'public-statement-reconstruction'|'issuer-example';
  provenance:string[];
  scope:string[];
  input:ReferenceInput;
  checkpoints:ReferenceCheckpoint[];
  expectedTwr?:string;
  twrTolerance?:string;
  baselineCompatible:boolean;
}
export interface ReferenceOutcome {
  checkpoints:{date:string;accounting:ReferenceRow[];holdings:ReferenceRow[];lots:ReferenceRow[];income:ReferenceRow[];disposals:ReferenceRow[]}[];
  timeWeightedReturn?:string;
  integrity?:{checks:number;rejectedWrites:number;reopened:boolean};
}
export interface ReferenceDifference {path:string;expected:unknown;actual:unknown;reason:string}
export interface ReferenceEvaluation {caseId:string;passed:boolean;checks:number;differences:ReferenceDifference[];error?:string;outputHash?:string}
