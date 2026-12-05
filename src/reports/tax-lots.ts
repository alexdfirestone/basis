import { Decimal } from 'decimal.js';
import type { CashClaim } from '../core/action-terms.js';
import { D } from '../core/money.js';
import type { BasisAdjustment, LotDisposal, LotIncome, PortfolioState, ReportRow } from '../core/types.js';
import type { OpenTaxLotRow } from './position-reports.js';
export { openTaxLotReport, type OpenTaxLotRow } from './position-reports.js';
import { AllocationDecimal } from './allocation-decimal.js';

// Append directly to the result so a large history needs no intermediate row arrays.
function detachedHistory<T extends object>(
  states: Iterable<PortfolioState>, read: (state: PortfolioState) => Readonly<T>[] | undefined,
): Readonly<T>[] {
  const rows: Readonly<T>[] = [];
  for (const state of [...states]) {
    read(state)?.forEach(record => rows.push(Object.freeze({ ...record, ...('listedOrigin' in record && Array.isArray(record.listedOrigin)?{listedOrigin:[...record.listedOrigin]}:{}),
      ...('listedTargets' in record && Array.isArray(record.listedTargets)?{listedTargets:[...record.listedTargets]}:{}) })));
  }
  return rows;
}

/** Detached, frozen snapshots prevent a report consumer from mutating accounting history. */
export function disposalTaxLotReport(states: Iterable<PortfolioState>): Readonly<LotDisposal>[] {
  const rows:Readonly<LotDisposal>[]=[];
  for(const state of states)for(const row of state.disposals??[]){
    const copy={...row};
    if(row.exchangeLineage)copy.exchangeLineage=Object.freeze({...row.exchangeLineage});
    rows.push(Object.freeze(copy));
  }
  return rows;
}

/** Each tax component is linked to the original entitlement lot, including after disposal. */
function withholdingDetail(state:PortfolioState,c:CashClaim){
  const recovery=state.cashClaims!.get(JSON.stringify([c.closeEventId,c.id]));
  return {paymentEventId:c.closeEventId,withholdingTreatment:c.withholdingTreatment,localWithheld:c.localWithheld,baseWithheld:c.baseWithheld,
    localNetCash:c.localNetCash,baseNetCash:c.baseNetCash,withholdingExpense:c.withholdingTreatment==='EXPENSE'?c.baseWithheld:'0',incomeClaimFxRealized:c.claimFxRealized,
    ...(recovery?.closeEventId?{taxRecoveryEventId:recovery.closeEventId,taxRecoveryFxRealized:recovery.claimFxRealized}:{})};
}
export function withholdingReport(states:Iterable<PortfolioState>){
  const rows=[];
  for(const state of states)for(const c of state.cashClaims?.values()??[])if(c.kind==='GROSS_INCOME'&&c.withholdingTreatment)
    rows.push({portfolioId:state.portfolioId,instrumentId:c.instrumentId,lotId:c.sourceLotId,declarationId:c.parentClaimId,acquisitionId:c.acquisitionId,
      currency:c.currency,grossIncome:c.bookAmount,localGrossIncome:c.localAmount,...withholdingDetail(state,c)});
  return rows;
}
/** Per-lot dividend/coupon allocations, including recovered purchased bond interest. */
export function incomeTaxLotReport(states: Iterable<PortfolioState>): Readonly<LotIncome>[] {
  return detachedHistory(states,state=>state.cashClaims?state.lotIncome?.map(row=>{
    const c=state.cashClaims!.get(row.id);
    return c?.withholdingTreatment?{...row,...withholdingDetail(state,c)}:row;
  }):state.lotIncome);
}

export interface TaxLotReconciliation {
  portfolioId: string; lotCount: number; cleanCostBasis: string; cleanMarketValue: string;
  accruedMarketValue: string; unrealizedCleanPnl: string; expectedNav: string;
  costDifference: string; marketDifference: string; accruedDifference: string; unrealizedDifference: string; navDifference: string;
  pendingShareMarketValue?:string; pendingShareCostBasis?:string; pendingShareUnrealized?:string; pendingShareUnrealizedDifference?:string;
  reconciled: boolean;
}
/** Reconcile lots to the shared accounting report, including its cash/receivable/payable bridge to NAV. */
export function reconcileTaxLots(rows: OpenTaxLotRow[], reports: ReportRow[]): TaxLotReconciliation[] {
  // A single-lot group can pass through its exact values, without constructing
  // three intermediate wider-precision accumulators. Fall back to the original rounding
  // operation for arbitrary inputs. Multi-lot groups still add in input order.
  type Amount = string | Decimal;
  type Totals = { cost: Amount; market: Amount; accrued: Amount; count: number };
  function first(text: string): Amount {
    return text.length <= 100 && /^-?\d+(?:\.\d+)?$/.test(text) ? text : new AllocationDecimal(0).add(text);
  }
  function add(total: Amount, value: string): Amount {
    if (value === '0') return total;
    return (typeof total === 'string' ? new AllocationDecimal(total) : total).add(value);
  }
  const grouped = new Map<string, Map<string, Totals>>();
  for (const row of rows) {
    let portfolio = grouped.get(row.portfolioId);
    if (!portfolio) { portfolio = new Map(); grouped.set(row.portfolioId, portfolio); }
    const position = portfolio.get(row.instrumentId);
    if (!position) {
      portfolio.set(row.instrumentId, { cost: first(row.remainingCleanCostBasis), market: first(row.cleanMarketValue), accrued: first(row.accruedMarketValue), count: 1 });
    } else {
      position.cost = add(position.cost, row.remainingCleanCostBasis);
      position.market = add(position.market, row.cleanMarketValue);
      position.accrued = add(position.accrued, row.accruedMarketValue);
      position.count++;
    }
  }
  const reportIds = new Set(reports.map(report => report.portfolioId));
  for (const id of grouped.keys()) if (!reportIds.has(id)) throw new Error(`Missing portfolio accounting report ${id}`);
  return reports.map(report => {
    let cost = new D(0),market = new D(0),accrued = new D(0),lotCount=0;
    for (const position of grouped.get(report.portfolioId)?.values() ?? []) {
      cost = cost.add(typeof position.cost === 'string' ? position.cost : position.cost.toFixed());
      market = market.add(typeof position.market === 'string' ? position.market : position.market.toFixed());
      accrued = accrued.add(typeof position.accrued === 'string' ? position.accrued : position.accrued.toFixed());
      lotCount += position.count;
    }
    const unrealized=market.sub(cost),variation=new D(report.futuresVariation??0).minus(report.listedFuturesVariation??0);
    const nonLotMarket=new D(report.nonLotMarketValue??0),nonLotCost=new D(report.nonLotCostBasis??0),nonLotAccrued=new D(report.nonLotAccruedIncome??0);
    const expectedNav=new D(report.cash).add(report.receivable).sub(report.payable).add(market).add(accrued).add(variation).add(nonLotMarket).add(nonLotAccrued).add(report.collateral??0);
    // A pending equity delivery is a receivable. Its mark-to-basis change
    // contributes to unrealized P&L while NAV already includes its marked receivable.
    const rights=report.pendingShareMarketValue===undefined?undefined:{
      pendingShareMarketValue:report.pendingShareMarketValue,pendingShareCostBasis:report.pendingShareCostBasis!,
      pendingShareUnrealized:new D(report.pendingShareMarketValue).sub(report.pendingShareCostBasis!).toFixed()};
    const differences={...(rights?{pendingShareUnrealizedDifference:new D(rights.pendingShareUnrealized).sub(report.pendingShareUnrealized!).toFixed()}:{}),costDifference:cost.add(nonLotCost).sub(report.costBasis).toFixed(),marketDifference:market.add(variation).add(nonLotMarket).sub(report.marketValue).toFixed(),accruedDifference:accrued.add(nonLotAccrued).sub(report.accruedIncome).toFixed(),unrealizedDifference:unrealized.add(variation).add(nonLotMarket).sub(nonLotCost).add(report.foreignCashUnrealized??0).add(report.unsettledFxUnrealized??0).add(report.couponClaimFxUnrealized??0).add(report.transferFxUnrealized??0).add(report.discountedClaimUnrealized??0).add(report.financingFxUnrealized??0).add(rights?.pendingShareUnrealized??0).sub(report.unrealizedPnl).toFixed(),navDifference:expectedNav.sub(report.nav).toFixed()};
    return {...rights,portfolioId:report.portfolioId,lotCount,cleanCostBasis:cost.toFixed(),cleanMarketValue:market.toFixed(),accruedMarketValue:accrued.toFixed(),unrealizedCleanPnl:unrealized.toFixed(),expectedNav:expectedNav.toFixed(),...differences,reconciled:Object.values(differences).every(value=>new D(value).isZero())};
  });
}

export function basisAdjustmentReport(states:Iterable<PortfolioState>):Readonly<BasisAdjustment>[] {
  return detachedHistory(states, state => state.basisAdjustments);
}
