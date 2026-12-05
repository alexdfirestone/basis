import {tipsDetails} from './tips.js';
import {nominalDebtRows} from './nominal-debt.js';
import {structuredNoteRows} from './structured-notes.js';
import {privateShareRows} from './private-shares.js';
import type { Instrument, InstrumentModule, PortfolioState } from '../core/types.js';
import { accountingAndPositionReports } from './position-reports.js';
import { withholdingReport, basisAdjustmentReport, disposalTaxLotReport, incomeTaxLotReport, reconcileTaxLots } from './tax-lots.js';

/** Accounting, position, lot reconciliation and detached history reports at the same valuation date. */
export function reportBundle(
  states: Iterable<PortfolioState>, instruments: Map<string, Instrument>, modules: Map<string, InstrumentModule>,
  prices: Record<string, string>, asOf: string, options:{includeFinancing?:boolean}={},
) {
  const portfolios = [...states];
  const rows = accountingAndPositionReports(portfolios, instruments, modules, prices, asOf, options.includeFinancing);
  return {
    ...rows,
    ...(rows.accounting.some(r=>r.privateFunds)?{privateFunds:rows.accounting.flatMap(r=>r.privateFunds??[])}:{}),
    ...(rows.accounting.some(r=>r.otcLots)?{otcLots:rows.accounting.flatMap(r=>r.otcLots??[])}:{}),
    ...structuredNoteRows(portfolios,instruments,prices,asOf),
    ...privateShareRows(portfolios,instruments,prices,asOf),
    ...(portfolios.some(p=>p.hasBondTransfers)?{bondTransfers:rows.accounting.flatMap(r=>(r.bondTransfers??[]).map(t=>({...t,portfolioId:r.portfolioId})))}:{}),
    ...(portfolios.some(p=>p.hasAssignedEir)?{discountedCouponClaims:rows.accounting.flatMap(r=>(r.discountedCouponClaims??[]).map(c=>({...c,portfolioId:r.portfolioId})))}:{}),
    ...eirRows(portfolios),...nominalDebtRows(portfolios,instruments,prices),...tipsDetails(portfolios,instruments),
    ...(rows.accounting.some(r=>r.financing)?{financing:rows.accounting.flatMap(r=>r.financing?[r.financing]:[])}:{}),
    ...(rows.accounting.some(r=>r.cashClaims)?{cashClaims:rows.accounting.flatMap(r=>r.cashClaims??[]),withholding:withholdingReport(portfolios)}:{}),
    ...(portfolios.some(p=>p.signedAccrualAdjustment!==undefined)?{couponClaims:rows.accounting.flatMap(r=>r.couponClaims??[]),couponAccrualAdjustments:portfolios.flatMap(p=>(p.couponCarryRecords??[]).map(r=>({...r})))}:{}),
    lotReconciliation: reconcileTaxLots(rows.openTaxLots, rows.accounting),
    disposalTaxLots: disposalTaxLotReport(portfolios),
    incomeTaxLots: incomeTaxLotReport(portfolios),
    basisAdjustments: basisAdjustmentReport(portfolios),
  };
}

export function eirRows(states:PortfolioState[]){
  if(!states.some(s=>s.hasEirCohorts))return {};
  const effectiveInterestCohorts=states.flatMap(s=>[...s.positions.values()].flatMap(p=>(p.eirCohorts??[]).map(c=>({...c,virtualCohortQuantity:c.quantity,
    flows:c.flows.map(f=>({...f})),movements:c.movements.map(m=>({...m})),portfolioId:s.portfolioId,instrumentId:p.instrumentId}))));
  return effectiveInterestCohorts.length?{effectiveInterestCohorts}:{};
}
