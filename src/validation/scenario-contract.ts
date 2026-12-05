import type { AccountingEvent, Instrument } from '../core/types.js';

/** JSON-only black-box contract. A replacement engine need not expose our state,
 * classes, lot containers, or report implementation. Never send expected values
 * to the implementation adapter. */
export type ScenarioMethod = 'FIFO' | 'LIFO' | 'HIFO' | 'LOFO' | 'SPECIFIC' | 'POOLED_AVERAGE';
export type ScenarioScope = 'equity' | 'bond' | 'mixed';
export type OutcomeRow = Record<string, string | number | null>;
export interface ScenarioCheckpoint {
  id: string;
  eventCount: number;
  asOf: string;
  prices: Record<string, string>;
  /** External capital flow since the preceding checkpoint, occurring at period end. */
  externalFlows: Record<string, string>;
}
export interface ScenarioInput {
  version: 1;
  id: string;
  seed: number;
  scope: ScenarioScope;
  method: ScenarioMethod;
  instruments: Instrument[];
  events: AccountingEvent[];
  checkpoints: ScenarioCheckpoint[];
  features: string[];
}
export interface CheckpointOutcome {
  id: string;
  accounting: OutcomeRow[];
  holdings: OutcomeRow[];
  lots: OutcomeRow[];
  disposals: OutcomeRow[];
  income: OutcomeRow[];
  basis: OutcomeRow[];
  journalAccounts: OutcomeRow[];
}
export interface ScenarioOutcome {
  checkpoints: CheckpointOutcome[];
  /** Return reports derived from the actual checkpoint NAVs and external flows. */
  performance: { portfolioId: string; twr: string }[];
}
export interface ScenarioCorpus {
  version: 1;
  oracleVersion: number;
  input: ScenarioInput;
  expected: ScenarioOutcome;
}
export interface ScenarioAdapter {
  name: string;
  evaluate(input: ScenarioInput): ScenarioOutcome | Promise<ScenarioOutcome>;
}
