import { nativeAbsMarketValue } from '../instruments/abs-class.js';
import { structuredValue } from '../core/structured-principal.js';
import { structuredReport, type StructuredReport } from '../core/structured-remittance.js';
import { positive } from '../core/money.js';
import { plainCustodyInstrument } from '../core/opening-custody.js';
import { loanExposure, type LoanExposure } from '../core/loan-facility.js';
import {fundReturns} from './private-fund.js';
import {checkNotePosition} from '../core/note-holder.js';
import {profileMark} from '../core/profile-valuations.js';
import {assignedProfile,assignmentAccrued,checkAssignment,discountedClaims} from '../core/discounted-coupon.js';
import {requireTipsDay,tipsValue} from '../core/tips.js';
import {pendingShareValuation} from '../core/bond-conversion.js';
import {assertNoExpiredNotice} from '../core/bond-options.js';
import {nominalBondAt} from '../core/nominal-debt.js';
import { requireEirRecognition } from '../core/bond-eir.js';
import { consolidateFinancingDetails,financingDetail } from './financing-detail.js';
import { valueFinancing } from './financing.js';
import {hasOpenListedLot,listedLotMark} from '../core/listed-native.js';
import { valueOtcLot } from './otc.js';
import type { ValuedOtcLot } from '../core/otc-types.js';
import { Decimal } from 'decimal.js';
import { D as Money, validDate } from '../core/money.js';
import { bondPaymentDates, bondRedemptionDate, firstCouponAfter } from '../instruments/bond.js';
import { bondTransferValuation } from '../core/coupon-transfer.js';
import { checkCouponPhase, inCouponPeriod, signedCoupon } from '../core/coupon-entitlement.js';
import { markRate, pendingCurrencyValuation, couponClaimValuation } from '../core/security-currency.js';
import { foreignCashValuation, isTermAsset, termValuation } from '../core/term-contracts.js';
import type { Instrument, InstrumentModule, PortfolioState, Position, ReportRow } from '../core/types.js';
const parsedAmounts = new Map<string, Decimal>();
function D(x: Decimal.Value): Decimal {
  if (typeof x !== 'string' || x.length > 64) return new Money(x);
  const existing = parsedAmounts.get(x);
  if (existing) return existing;
  const value = new Money(x);
  if (parsedAmounts.size === 512) parsedAmounts.delete(parsedAmounts.keys().next().value!);
  parsedAmounts.set(x, value);
  return value;
}
const decimalPowers = Array.from({length: 19}, (_, i) => 10n ** BigInt(i));

// Group exact coefficients by their original scale. A cost has at most 22
// integer digits, and no portfolio can contain more than 2^64 array entries
// across its positions. The exact combined sum fits well within 160 digits.
// The first operand outside the fast domain restores ordered Decimal additions.
function accumulateCost(buckets: bigint[], cost: string): boolean {
  if (typeof cost !== 'string' || cost.length > 42 || !/^-?\d{1,22}(?:\.\d{1,18})?$/.test(cost)) return false;
  const point = cost.indexOf('.');
  const scale = point < 0 ? 0 : cost.length - point - 1;
  const digits = point < 0 ? cost : cost.slice(0, point) + cost.slice(point + 1);
  buckets[scale] += BigInt(digits);
  return true;
}
function costSubtotal(buckets: bigint[]): Decimal {
  let sum = 0n;
  for (let scale = 0; scale <= 18; scale++) sum += buckets[scale] * decimalPowers[18 - scale];
  return D(sum.toString() + 'e-18');
}

import {fundedInterestValue,fundCommitment} from '../core/private-fund.js';
export interface PositionValuation { instrument: Instrument; market: string; accrued: string; cost?:string; fxRate?:string; localMarket?:string; localAccrued?:string }

export function accountingReport(
  states: Iterable<PortfolioState>, instruments: Map<string, Instrument>, modules: Map<string, InstrumentModule>,
  prices: Record<string, string>, asOf: string,
  capture?: (position: Position, value: PositionValuation) => void,includeFinancing=false,
): ReportRow[] {
  validDate(asOf);
  const checkedPrices = new Set<string>();
  const positiveQuantities = new Map<string, boolean>();
  function positiveLot(quantity: string) {
    let result = positiveQuantities.get(quantity);
    if (result === undefined) {
      result = D(quantity).gt(0);
      if (positiveQuantities.size >= 512) positiveQuantities.clear();
      positiveQuantities.set(quantity, result);
    }
    return result;
  }
  return Array.from(states, state => {
    let marketValue = D(0), accruedIncome = D(0);
    let privateFunds:ReportRow['privateFunds'];
    let otcLots:ValuedOtcLot[]|undefined,otcAssetFx:Decimal|undefined,otcLiabilityFx:Decimal|undefined;
    let futuresVariation:Decimal|undefined,listedFuturesVariation:Decimal|undefined;
    const facilities:LoanExposure[]=[],structuredSecurities:StructuredReport[]=[];
    let nonLotMarket:Decimal|undefined,nonLotCost:Decimal|undefined,nonLotAccrued:Decimal|undefined;
    const basisByScale = Array<bigint>(19).fill(0n);
    let wideBasis: Decimal | undefined;
    for(const register of state.securityRegisters?.values()??[])if(!register.deliveredBy&&register.deliveryDate<=asOf)
      throw Error('Security register requires scheduled delivery before close');
    for(const [id,event] of state.pendingTrades)if(event.instrumentId&&event.settlementDate<=asOf&&(instruments.get(event.instrumentId)?.noteTerms||instruments.get(event.instrumentId)?.privateShareTerms||instruments.get(event.instrumentId)?.couponEntitlement||instruments.get(event.instrumentId)?.effectiveInterest||instruments.get(event.instrumentId)?.treasuryFrn)&&(!state.hasBondTransfers||state.positions.get(event.instrumentId)?.bondTransfer?.tradeId!==id))throw new Error('Missing confirmed settlement at close in settled-only coupon profile');
    for (const position of state.positions.values()) {
      if(position.eirCohorts){const i=instruments.get(position.instrumentId)!;if(assignedProfile(i))checkAssignment(i,position,asOf,true);else requireEirRecognition(i,position,asOf,true)}
      if(position.couponState||state.signedAccrualAdjustment!==undefined){
        const definition=instruments.get(position.instrumentId);
        if(definition?.couponEntitlement)checkCouponPhase(definition,position,asOf,true);
      }
      let facility:LoanExposure|undefined;
      if(position.loanFacility) {
        facility=loanExposure(state.portfolioId,instruments.get(position.instrumentId)!,position,asOf);
        facilities.push(facility);
        accruedIncome=accruedIncome.add(facility.unpostedCommitmentFee);
        nonLotAccrued=(nonLotAccrued??D(0)).add(facility.unpostedCommitmentFee);
      }
      const structured=position.structured?structuredReport(instruments.get(position.instrumentId)!,position,asOf):undefined;
      if(structured)structuredSecurities.push(structured);
      if(position.bondOptions)assertNoExpiredNotice(position,asOf,true);
      if(position.privateFund){
        const fund=position.privateFund,mark=fundedInterestValue(fund),id=position.instrumentId;
        if(Object.hasOwn(prices,id))throw Error('LP interest requires scoped NAV, not a per-unit price');
        if(!mark)throw Error('Unavailable private fund valuation: '+id);
        const cost=fund.lines.reduce((n,l)=>n.plus(l.remainingCost),D(0));
        marketValue=marketValue.plus(mark.amount);wideBasis=(wideBasis??costSubtotal(basisByScale)).plus(cost);
        nonLotMarket=(nonLotMarket??D(0)).plus(mark.amount);nonLotCost=(nonLotCost??D(0)).plus(cost);nonLotAccrued??=D(0);
        (privateFunds??=[]).push({...structuredClone(fund),...fundCommitment(fund,asOf),returns:fundReturns(fund,asOf),valuationPolicy:mark.policy,instrumentId:id,portfolioId:state.portfolioId,statementAgeDays:(Date.parse(asOf)-Date.parse(mark.date))/86400000});
        capture?.(position,{instrument:instruments.get(id)!,market:mark.amount,accrued:'0',cost:cost.toFixed()});
        continue;
      }
      if(position.otcLots){
        const terms=instruments.get(position.instrumentId)!.otcTerms!;
        for(const lot of position.otcLots){
          const valued=valueOtcLot(lot,terms,prices,asOf);(otcLots??=[]).push(valued);
          marketValue=marketValue.add(valued.cleanFairValueUsd);accruedIncome=accruedIncome.add(valued.accruedIncomeUsd);
          nonLotMarket=(nonLotMarket??D(0)).add(valued.cleanFairValueUsd);nonLotCost=(nonLotCost??D(0)).add(valued.cleanCarryingUsd);
          if(valued.xccy||valued.option||valued.credit||valued.acquiredBasisUsd!==undefined){
            if(wideBasis===undefined)wideBasis=costSubtotal(basisByScale);
            wideBasis=wideBasis.add(valued.cleanCarryingUsd);
            otcAssetFx=(otcAssetFx??D(0)).add(valued.claimAssetAdjustmentUsd);otcLiabilityFx=(otcLiabilityFx??D(0)).add(valued.claimLiabilityAdjustmentUsd);
          }
          nonLotAccrued=(nonLotAccrued??D(0)).add(valued.accruedIncomeUsd);
        }
        continue;
      }
      if (D(position.quantity).isZero() && (!state.listedMetadata || !hasOpenListedLot(position))) continue;
      let instrument = instruments.get(position.instrumentId);
      if(instrument?.nominalDebtTerms)instrument=nominalBondAt(instrument,position,asOf,true);

      if (!instrument) throw new Error(`Unknown instrument ${position.instrumentId}`);
      if(instrument.listedTerms){
        let market=D(0),cost=D(0);
        for(const lot of position.lots){
          market=market.plus(listedLotMark(state,position,lot,instrument,prices,asOf));cost=cost.plus(lot.cost);
        }
        marketValue=marketValue.plus(market);wideBasis=(wideBasis??costSubtotal(basisByScale)).plus(cost);
        if(instrument.assetClass==='future'){
          futuresVariation=(futuresVariation??D(0)).plus(market);listedFuturesVariation=(listedFuturesVariation??D(0)).plus(market);
        }
        if(capture)capture(position,{instrument,market:market.toFixed(),accrued:'0',cost:cost.toFixed()});
        continue;
      }
      if(instrument.rightsTerms&&asOf>=instrument.rightsTerms.expiryDate)throw Error('Record exercise or expiry before valuing expired rights');
      if(instrument.noteTerms){checkNotePosition(instrument,position,asOf);profileMark(instrument,instrument.noteTerms.valuationSource,prices,asOf,state.valuationKnownAt)}
      if(instrument.privateShareTerms)profileMark(instrument,instrument.privateShareTerms.valuationSource,prices,asOf,state.valuationKnownAt);
      if(!instrument.treasuryFrn&&isTermAsset(instrument.assetClass)) {
        const value=termValuation(instrument,position,prices,asOf,modules.get(instrument.assetClass));
        const market=D(value.market),accrued=D(value.accrued),cost=D(value.cost);
        if(!market.isFinite()||!accrued.isFinite()||!cost.isFinite())throw new Error('Invalid term contract valuation '+instrument.id);
        marketValue=marketValue.plus(market);accruedIncome=accruedIncome.plus(accrued);
        if(['fx-forward','repo','swap'].includes(instrument.assetClass)) {
          nonLotMarket=(nonLotMarket??D(0)).plus(market);
          nonLotCost=(nonLotCost??D(0)).plus(cost);
          nonLotAccrued=(nonLotAccrued??D(0)).plus(accrued);
        }
        if(wideBasis!==undefined)wideBasis=wideBasis.plus(cost);
        else if(!accumulateCost(basisByScale,value.cost))wideBasis=costSubtotal(basisByScale).plus(cost);
        if(capture)capture(position,{instrument,...value});
        continue;
      }
      if (instrument.assetClass === 'discount-debt' && asOf >= instrument.maturityDate!) {
        throw new Error(`Matured discount debt ${instrument.id} requires redemption accounting`);
      }
      if (instrument.assetClass === 'discount-debt' && position.lots.some(lot =>
        D(lot.quantity).gt(0) && (lot.lastAccretionDate ?? lot.acquiredDate) !== asOf)) {
        throw new Error(`Discount debt ${instrument.id} requires accretion through ${asOf}`);
      }
      if (instrument.assetClass === 'bond'||instrument.treasuryFrn) {
        if (asOf >= bondRedemptionDate(instrument)) throw new Error(`Matured bond ${instrument.id} requires redemption accounting`);
        const acquired = position.lots.reduce((first, lot) => positiveLot(lot.quantity) && lot.acquiredDate < first ? lot.acquiredDate : first, asOf);
        // The imported opening close already accounts for earlier payments.
        const paymentCutoff=state.openingDate&&state.openingDate>acquired?state.openingDate:acquired;
        if (instrument.treasuryFrn||!D(instrument.couponRate!).isZero()) {
          const dates = bondPaymentDates(instrument);
          for (let i = firstCouponAfter(dates, paymentCutoff); i < dates.length && dates[i] <= asOf; i++) {
            if (!position.paidCouponDates?.includes(dates[i]) && !(instrument.couponEntitlement?.paymentDate===dates[i]&&position.couponState?.rollEventId)) throw new Error(`Missing coupon ${instrument.id} on ${dates[i]}; record payment before reporting`);
          }
        }
      }
      const module = modules.get(instrument.assetClass), price = prices[instrument.id];
      if (!module || price === undefined) throw new Error(`Missing or invalid price/module for ${instrument.id}`);
      if (!checkedPrices.has(price)) {
        const parsed = D(price);
        if (!parsed.isFinite() || parsed.isNegative()) throw new Error(`Missing or invalid price/module for ${instrument.id}`);
        checkedPrices.add(price);
      }
      const indexed=position.tips?tipsValue(instrument,D(position.quantity),D(requireTipsDay(position,asOf).indexRatio),asOf,D(price)):undefined;
      let market:string;
      if(instrument.assetClass==='future') {
        if(!position.future || !D(position.future.contracts).eq(position.quantity))throw new Error('Invalid futures position '+instrument.id);
        if(asOf>instrument.expiryDate!)throw new Error('Expired future requires closing settlement '+instrument.id);
        const variation=D(price).sub(position.future.settlementPrice).mul(position.quantity).mul(instrument.multiplier!).toDecimalPlaces(18);
        futuresVariation=(futuresVariation??D(0)).plus(variation);
        market=variation.toFixed();
      } else {
        market=indexed?indexed.market.toFixed():instrument.absTerms&&module.marketValue===nativeAbsMarketValue?structuredValue(instrument,position,position.quantity,positive(price,'clean quote',true).toFixed()).toDP(26).toFixed():module.marketValue(instrument, structured?.currentPrincipal??position.quantity, price, asOf);
      }
      const localMarket=market;
      const fx=instrument.currency==='USD'?(instrument.nominalDebtTerms||instrument.couponEntitlement||instrument.effectiveInterest||instrument.treasuryFrn||instrument.securityCashPolicy?D(1):undefined):markRate(instrument.currency,prices);
      if(fx)market=D(market).mul(fx).toFixed();
      const cleanValue = D(market);
      if (!cleanValue.isFinite() || (instrument.assetClass!=='future' && cleanValue.lt(0))) throw new Error(`Invalid instrument values for ${instrument.id}`);
      marketValue = marketValue.plus(cleanValue);
      if(position.listedBondAccrued&&instruments.has('ACCRUED:'+instrument.id))throw new Error('Bond accrued lookup conflicts with registered instrument ACCRUED:'+instrument.id);
      if(position.listedBondAccrued&&!Object.hasOwn(prices,'ACCRUED:'+instrument.id))throw new Error('Missing supplied bond accrued per unit '+instrument.id);
      const accruedKey=(instrument.structuredTerms??instrument.absTerms)?.accruedQuoteKey;
      const accruedMark=structured?positive(Object.hasOwn(prices,accruedKey!)?prices[accruedKey!]:undefined,'ex-claim accrued mark',true).toFixed():undefined;
      let localAccrued=structured?(instrument.absTerms?structuredValue(instrument,position,position.quantity,accruedMark!).toDP(26).toFixed():D(structured.currentPrincipal).mul(accruedMark!).div(100).toFixed()):facility?facility.unpostedInterest:indexed?indexed.accrued.toFixed():position.eirAssignment?assignmentAccrued(instrument,position,position.quantity,asOf,module).toFixed():position.listedBondAccrued?D(prices['ACCRUED:'+instrument.id]).mul(position.quantity).toFixed():instrument.assetClass==='future'?'0':instrument.couponEntitlement&&inCouponPeriod(instrument.couponEntitlement,asOf)?
        signedCoupon(instrument.couponEntitlement,position.quantity,asOf).toFixed():module.accruedInterest(instrument, position.quantity, asOf);
      const term=instrument.couponEntitlement;
      // The ordinary deferred-payment bond mark still includes the old coupon
      // between period end and the adjusted due date. Its claim is now separate.
      if(term&&asOf>=term.periodEnd&&asOf<term.paymentDate)
        localAccrued=D(localAccrued).sub(D(position.quantity).mul(term.couponPerUnit)).toFixed();
      // OPENING_CUSTODY admits the explicit USD minor-unit custody convention;
      // existing books retain their original full-precision valuation behavior.
      if(state.openingDate&&plainCustodyInstrument(instrument))
        localAccrued=D(localAccrued).toDecimalPlaces(2,Decimal.ROUND_HALF_UP).toFixed();
      const accrued=fx?D(localAccrued).mul(fx).toFixed():localAccrued;
      const accruedValue = D(accrued);
      if (!accruedValue.isFinite() || !instrument.couponEntitlement&&!position.eirAssignment&&accruedValue.lt(0)) throw new Error(`Invalid instrument values for ${instrument.id}`);
      accruedIncome = accruedIncome.plus(accruedValue);
      if (capture) capture(position, { instrument, market, accrued, ...(fx?{fxRate:fx.toFixed(),localMarket,localAccrued}:{}) });
      for (const lot of position.lots) {
        if (wideBasis === undefined) {
          if (accumulateCost(basisByScale, lot.cost)) continue;
          wideBasis = costSubtotal(basisByScale);
        }
        wideBasis = wideBasis.plus(D(lot.cost));
      }
    }
    let costBasis = wideBasis ?? costSubtotal(basisByScale);
    const financing=state.financing||includeFinancing?valueFinancing(state.financing??{contracts:[],custody:[],covers:[],shortLots:[],obligations:[],collateral:[],income:[]},instruments,modules,prices,asOf):undefined;
    if(financing){
      const cost=financing.shortLots.reduce((sum,lot)=>sum.sub(lot.remainingUsdCleanProceeds),D(0));
      costBasis=costBasis.plus(cost); marketValue=marketValue.minus(financing.shortCleanLiability);
      nonLotCost=(nonLotCost??D(0)).plus(cost);
      nonLotMarket=(nonLotMarket??D(0)).minus(financing.shortCleanLiability);
      accruedIncome=accruedIncome.sub(financing.shortAccruedLiability);
      nonLotAccrued=(nonLotAccrued??D(0)).sub(financing.shortAccruedLiability);
    }
    let foreign=state.foreignCash===undefined?undefined:foreignCashValuation(state,prices);
    let restrictedUsd=D(0);
    if(financing){
      const restricted=financing.collateral.filter(c=>c.direction==='RECEIVED'&&c.assetKind==='CASH');
      for(const c of restricted){
        if(c.instrumentIdOrCurrency==='USD'){restrictedUsd=restrictedUsd.add(c.currentUsdValue);continue}
        if(D(c.quantityOrLocalCash).isZero())continue;
        foreign??={market:'0',cost:'0',unrealized:'0',rows:[]};
        let row=foreign.rows.find(r=>r.currency===c.instrumentIdOrCurrency);
        if(!row){row={currency:c.instrumentIdOrCurrency,quantity:'0',costBasis:'0',marketValue:'0',unrealizedPnl:'0'};foreign.rows.push(row)}
        row.quantity=D(row.quantity).add(c.quantityOrLocalCash).toFixed();row.costBasis=D(row.costBasis).add(c.remainingUsdBasis).toFixed();
        row.marketValue=D(row.marketValue).add(c.currentUsdValue).toFixed();row.unrealizedPnl=D(row.unrealizedPnl).sub(c.unrealizedFx).toFixed();
        foreign.market=D(foreign.market).add(c.currentUsdValue).toFixed();foreign.cost=D(foreign.cost).add(c.remainingUsdBasis).toFixed();
        foreign.unrealized=D(foreign.unrealized).sub(c.unrealizedFx).toFixed();
      }
    }
    let cash=foreign?D(state.cash).plus(foreign.market).toFixed():state.cash;
    const pending=state.foreignSecurities||state.cashClaims?pendingCurrencyValuation(state,prices):undefined;
    const claims=state.couponClaims?couponClaimValuation(state,prices):undefined;
    const transfer=state.hasBondTransfers?bondTransferValuation(state,instruments,prices):undefined;
    const rights=state.hasBondConversions?pendingShareValuation(state,prices):undefined;
    const discounted=state.hasAssignedEir?discountedClaims(state,prices):undefined;
    const bookedReceivable=pending?.receivable??state.receivable;
    let receivable=claims||transfer||rights||discounted||otcAssetFx?D(bookedReceivable).add(claims?.gain??0).add(transfer?.receivable??0).add(rights?.gain??0).add(discounted?.gain??0).add(otcAssetFx??0).toFixed():bookedReceivable;
    const bookedPayable=pending?.payable??state.payable;let payable=transfer||otcLiabilityFx?D(bookedPayable).add(transfer?.payable??0).add(otcLiabilityFx??0).toFixed():bookedPayable;
    if(financing){
      cash=D(cash).add(restrictedUsd).toFixed();
      receivable=D(receivable).add(financing.obligationReceivables).add(financing.collateralReceivables).add(financing.repoAssets).add(financing.repoInterestReceivables).toFixed();
      payable=D(payable).add(financing.obligationPayables).add(financing.collateralRefundLiabilities).add(financing.repoLiabilities).add(financing.repoInterestPayables).toFixed();
    }
    const nav=D(cash).plus(receivable).minus(payable).plus(marketValue).plus(accruedIncome);
    const report:ReportRow={...(privateFunds?{privateFunds}:{}),...(structuredSecurities.length?{structuredSecurities}:{}),...(facilities.length?{loanFacilities:facilities}:{}),...(financing ? {financing,financingFxUnrealized:financing.financingFxUnrealized} : {}), ...(listedFuturesVariation===undefined?{}:{listedFuturesVariation:listedFuturesVariation.toFixed()}),...(otcLots?{otcLots}:{}),...(state.collateral===undefined?{}:{collateral:state.collateral}),...(futuresVariation===undefined?{}:{futuresVariation:futuresVariation.toFixed()}),
      ...(nonLotMarket===undefined?{}:{nonLotMarketValue:nonLotMarket.toFixed(),nonLotCostBasis:nonLotCost!.toFixed()}),
      ...(nonLotAccrued===undefined?{}:{nonLotAccruedIncome:nonLotAccrued.toFixed()}),
      ...(foreign===undefined?{}:{baseCash:D(state.cash).add(restrictedUsd).toFixed(),foreignCashValue:foreign.market,foreignCashBasis:foreign.cost,foreignCashUnrealized:foreign.unrealized,currencyCash:foreign.rows}),
      ...(rights?{pendingShareMarketValue:rights.market,pendingShareCostBasis:rights.basis,pendingShareUnrealized:rights.gain}:{}),
      ...(transfer?{bondTransfers:transfer.rows,transferFxUnrealized:transfer.gain.toFixed()}:{}),
      ...(discounted?{discountedCouponClaims:discounted.rows,discountedClaimUnrealized:discounted.gain.toFixed()}:{}),
      ...(state.cashClaims?{cashClaims:pending!.claims}:{}),...(state.withholdingExpense!==undefined?{withholdingExpense:state.withholdingExpense}:{}),
      ...(claims?{couponClaims:claims.rows,couponClaimFaceValue:claims.market,couponClaimBookValue:claims.cost,couponClaimFxUnrealized:claims.gain}:{}),
      ...(pending?{baseCurrency:'USD' as const,unsettledFxUnrealized:pending.unrealized,pendingCurrencyBalances:pending.rows}:{}),
      portfolioId:state.portfolioId,cash,receivable,payable,marketValue:marketValue.toFixed(),accruedIncome:accruedIncome.toFixed(),costBasis:costBasis.toFixed(),unrealizedPnl:marketValue.minus(costBasis).plus(foreign?.unrealized??0).plus(pending?.unrealized??0).plus(claims?.gain??0).plus(transfer?.gain??0).plus(rights?.gain??0).plus(discounted?.gain??0).plus(financing?.financingFxUnrealized??0).plus(otcAssetFx??0).minus(otcLiabilityFx??0).toFixed(),realizedPnl:state.realizedPnl,income:state.income,fees:state.fees,nav:(state.collateral===undefined?nav:nav.plus(state.collateral)).toFixed()};
    if(includeFinancing&&financing)Object.assign(financing,financingDetail(state,report,financing,prices,asOf,instruments,modules));
    return report;
  });
}
export function consolidate(rows: ReportRow[]): ReportRow {
  const result={portfolioId:'CONSOLIDATED'} as ReportRow;
  const fields=['cash','receivable','payable','marketValue','accruedIncome','costBasis','unrealizedPnl','realizedPnl','income','fees','nav'] as const;
  for (const field of fields) {
    const total = rows.reduce((value, row) => value.plus(row[field]), D(0));
    if (!total.isFinite()) throw new Error(`Nonfinite consolidated ${field}`);
    result[field] = total.toFixed();
  }
  for(const field of ['pendingShareMarketValue','pendingShareCostBasis','pendingShareUnrealized','discountedClaimUnrealized','transferFxUnrealized','financingFxUnrealized','withholdingExpense','couponClaimFaceValue','couponClaimBookValue','couponClaimFxUnrealized','unsettledFxUnrealized','collateral','futuresVariation','listedFuturesVariation','foreignCashValue','foreignCashBasis','foreignCashUnrealized','nonLotMarketValue','nonLotCostBasis','nonLotAccruedIncome'] as const) {
    if(rows.some(row=>row[field]!==undefined))result[field]=rows.reduce((sum,row)=>sum.plus(row[field]??0),D(0)).toFixed();
  }
  if(rows.some(row=>row.loanFacilities))result.loanFacilities=rows.flatMap(row=>row.loanFacilities??[]);
  if(rows.some(row=>row.baseCurrency!==undefined))result.baseCurrency='USD';
  if(rows.some(row=>row.baseCash!==undefined))result.baseCash=rows.reduce((sum,row)=>sum.plus(row.baseCash??row.cash),D(0)).toFixed();
  if(rows.some(row=>row.currencyCash!==undefined)) {
    const balances=new Map<string,NonNullable<ReportRow['currencyCash']>[number]>();
    for(const row of rows)for(const cash of row.currencyCash??[]) {
      const old=balances.get(cash.currency);
      if(!old)balances.set(cash.currency,{...cash});
      else for(const key of ['quantity','costBasis','marketValue','unrealizedPnl'] as const)old[key]=D(old[key]).plus(cash[key]).toFixed();
    }
    result.currencyCash=[...balances.values()];
  }
  const financed=rows.flatMap(row=>row.financing?[row.financing]:[]);
  if(financed.length)result.financing={
    ...(financed.some(f=>f.couponReleases)?{couponReleases:structuredClone(financed.flatMap(f=>f.couponReleases??[]))}:{}),
    repoValues:structuredClone(financed.flatMap(f=>f.repoValues)),repos:structuredClone(financed.flatMap(f=>f.repos??[])),
    repoAssets:financed.reduce((s,f)=>s.add(f.repoAssets),D(0)).toFixed(),repoLiabilities:financed.reduce((s,f)=>s.add(f.repoLiabilities),D(0)).toFixed(),
    repoInterestReceivables:financed.reduce((s,f)=>s.add(f.repoInterestReceivables),D(0)).toFixed(),repoInterestPayables:financed.reduce((s,f)=>s.add(f.repoInterestPayables),D(0)).toFixed(),
    obligations:structuredClone(financed.flatMap(f=>f.obligations)),income:structuredClone(financed.flatMap(f=>f.income)),
    collateral:structuredClone(financed.flatMap(f=>f.collateral)),
    obligationReceivables:financed.reduce((s,f)=>s.add(f.obligationReceivables),D(0)).toFixed(),
    obligationPayables:financed.reduce((s,f)=>s.add(f.obligationPayables),D(0)).toFixed(),
    collateralReceivables:financed.reduce((s,f)=>s.add(f.collateralReceivables),D(0)).toFixed(),
    collateralRefundLiabilities:financed.reduce((s,f)=>s.add(f.collateralRefundLiabilities),D(0)).toFixed(),
    financingFxUnrealized:financed.reduce((s,f)=>s.add(f.financingFxUnrealized),D(0)).toFixed(),
    contracts:structuredClone(financed.flatMap(f=>f.contracts)),custody:structuredClone(financed.flatMap(f=>f.custody)),
    shortLots:structuredClone(financed.flatMap(f=>f.shortLots)),covers:structuredClone(financed.flatMap(f=>f.covers)),
    shortCleanLiability:financed.reduce((n,f)=>n.add(f.shortCleanLiability),D(0)).toFixed(),
    shortAccruedLiability:financed.reduce((n,f)=>n.add(f.shortAccruedLiability),D(0)).toFixed(),
  };
  if(result.financing&&financed.length===rows.length&&financed.every(f=>f.accounting!==undefined)){
    const details=financed as (typeof financed[number]&ReturnType<typeof financingDetail>)[];
    Object.assign(result.financing,consolidateFinancingDetails(details));
  }
  if(rows.some(r=>r.privateFunds))result.privateFunds=structuredClone(rows.flatMap(r=>r.privateFunds??[]));
  if(rows.some(r=>r.otcLots))result.otcLots=structuredClone(rows.flatMap(r=>r.otcLots??[]));
  return result;
}
export interface ReturnPeriod { openingNav:string; closingNav:string; externalFlowAtEnd:string }
/** Exact valuations immediately around external cash flows are required. Flow timing is explicitly period-end. */
export function timeWeightedReturn(periods: ReturnPeriod[]): string {
  if(!periods.length) throw new Error('At least one return period required');
  let growth=D(1);
  for(const p of periods) {
    const opening=D(p.openingNav), closing=D(p.closingNav), flow=D(p.externalFlowAtEnd);
    if(!opening.isFinite() || !closing.isFinite() || !flow.isFinite() || opening.lte(0)) throw new Error('Finite NAVs and positive opening NAV required');
    growth=growth.mul(closing.minus(flow).div(opening));
  }
  return growth.minus(1).toFixed();
}
export interface CashFlow { date:string; amount:number }
const FlowDecimal = Money.clone({ precision: 700 });
const flowDays = new Map<string, number>();
function parsedFlowDay(date: string): number {
  const hit = flowDays.get(date);
  if (hit !== undefined) return hit;
  validDate(date);
  const day = Date.parse(date);
  if (flowDays.size >= 512) flowDays.clear();
  flowDays.set(date, day);
  return day;
}
// Keep a single bounded date grid. Amounts are always read afresh, and callers
// can change either the date or amount on any flow between computations.
let lastFlowGrid: { dates: string[]; years: number[] } | undefined;
function orderedYears(flows: CashFlow[]): number[] | undefined {
  const last = lastFlowGrid;
  if (last && last.dates.length === flows.length && flows.every((flow, i) => flow.date === last.dates[i])) return last.years;
  const years: number[] = [];
  let first = 0, previous = -Infinity;
  for (let i = 0; i < flows.length; i++) {
    const day = parsedFlowDay(flows[i].date);
    if (day <= previous) return undefined;
    if (i === 0) first = day;
    years.push((day-first)/86400000/365);
    previous = day;
  }
  if (flows.length <= 128) lastFlowGrid = { dates: flows.map(f => f.date), years };
  return years;
}

// A single change of sign has a unique root. An interior converged Newton root
// already certifies the bracket. Boundary, ill-scaled and difficult cases use
// the fully bracketed solver below, which also handles several sign changes.
function interiorConventionalRoot(flows: CashFlow[], lower: number, upper: number): number | undefined {
  const years = orderedYears(flows);
  if (!years) return undefined;
  let changes = 0, previousSign = 0, largest = 0, smallest = Infinity;
  for (const flow of flows) {
    const amount = flow.amount;
    if (!Number.isFinite(amount)) throw new Error('Invalid cash flows or root bracket');
    if (!amount) return undefined;
    const sign = Math.sign(amount);
    if (previousSign && sign !== previousSign) changes++;
    previousSign = sign;
    largest = Math.max(largest,Math.abs(amount)); smallest = Math.min(smallest,Math.abs(amount));
  }
  if (changes !== 1 || largest > 1e150 || smallest < 1e-150 || largest/smallest > 1e100) return undefined;
  let x = 0;
  for (let k = 0; k < 8; k++) {
    const anchor = x < 0 ? years[years.length - 1] : 0;
    let value = 0, slope = 0;
    for (let i = 0; i < flows.length; i++) {
      const exponent = anchor - years[i];
      const discounted = flows[i].amount * Math.exp(exponent * x);
      value += discounted; slope += exponent * discounted;
    }
    const step = value / slope;
    if (!Number.isFinite(step) || Math.abs(step) > 1) return undefined;
    x -= step;
    if (Math.abs(step) <= 1e-14) {
      const rate = Math.expm1(x), margin = 1e-13 * Math.max(1,Math.abs(rate));
      return rate > lower + margin && rate < upper - margin ? rate : undefined;
    }
  }
  return undefined;
}

function accurateNpvSign(flows: CashFlow[], rate: number): number {
  const buckets = new Map<number, Decimal>();
  for (const flow of flows) {
    const day = parsedFlowDay(flow.date);
    buckets.set(day, (buckets.get(day) ?? new FlowDecimal(0)).add(flow.amount));
  }
  return exactDatedSign([...buckets], rate);
}
function exactDatedSign(entries: [number, Decimal][], rate: number): number {
  const growth = new FlowDecimal(rate).add(1);
  let last = -Infinity;
  for (const [day] of entries) last = Math.max(last,day);
  let sum = new FlowDecimal(0);
  for (const [day, supplied] of entries) {
    const amount = new FlowDecimal(supplied);
    const days = (last-day)/86400000;
    const factor = !rate || !days ? 1 : growth.pow(new FlowDecimal(days).div(365));
    sum = sum.add(amount.mul(factor));
  }
  return sum.cmp(0);
}
// At an extreme ratio, normalizing a nonzero cash flow can underflow to zero.
// Discount log magnitudes after subtracting their maximum to preserve the NPV sign.
function wideXirr(entries: [number, Decimal][], lower: number, upper: number): number {
  const sorted = entries.sort(([a], [b]) => a - b);
  const terms = sorted.map(([day, amount]) => ({ years: (day - sorted[0][0]) / 86400000 / 365,
    log: amount.abs().log(10).toNumber() * Math.LN10, sign: amount.isNegative() ? -1 : 1 }));
  function value(logRate: number) {
    let max = -Infinity;
    for (const term of terms) max = Math.max(max, term.log - term.years * logRate);
    return terms.reduce((sum, t) => sum + t.sign * Math.exp(t.log - t.years * logRate - max), 0);
  }
  const sign = (logRate: number, rate: number) => {
    const approximate = value(logRate);
    return Math.abs(approximate) <= 8 * Number.EPSILON * terms.length ? exactDatedSign(entries, rate) : approximate;
  };
  let lo = Math.log1p(lower), hi = Math.log1p(upper), left = sign(lo, lower);
  const right = sign(hi, upper);
  if (left === 0) return lower;
  if (right === 0) return upper;
  if (Math.sign(left) === Math.sign(right)) throw new Error('No finite root bracket; IRR unavailable');
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi)/2, result = sign(mid, Math.expm1(mid));
    if (!result || mid === lo || mid === hi) return Math.expm1(mid);
    if (Math.sign(result) === Math.sign(left)) { lo = mid; left = result; } else hi = mid;
  }
  throw new Error('XIRR failed to converge within the root bracket');
}
/** Bracketed XIRR: returns one root in the supplied interval, not a guarantee of a unique IRR. */
export function moneyWeightedReturn(flows: CashFlow[], lower = -0.9999, upper = 10): number {
  if (flows.length < 2 || !flows.some(f => f.amount < 0) || !flows.some(f => f.amount > 0)) throw new Error('Positive and negative dated cash flows required');
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower <= -1 || upper <= lower) throw new Error('Invalid cash flows or root bracket');
  const interior = interiorConventionalRoot(flows, lower, upper);
  if (interior !== undefined) return interior;
  const dates = new Map<number, number>();
  let repeated = false;
  for (const flow of flows) {
    parsedFlowDay(flow.date);
    if (!Number.isFinite(flow.amount)) throw new Error('Invalid cash flows or root bracket');
    if (!flow.amount) continue;
    const day = parsedFlowDay(flow.date);
    if (dates.has(day)) repeated = true;
    dates.set(day, flow.amount);
  }
  let dated: [number, number][];
  if (repeated) {
    // Finite doubles can span more than 600 decimal places. Preserve a small
    // same-day residual even when two enormous opposing flows cancel around it.
    const net = new Map<number, Decimal>();
    for (const flow of flows) {
      const day = parsedFlowDay(flow.date);
      net.set(day, (net.get(day) ?? new FlowDecimal(0)).add(flow.amount));
    }
    const entries = [...net].filter(([, amount]) => !amount.isZero());
    const scale = entries.reduce((max, [, amount]) => FlowDecimal.max(max, amount.abs()), new FlowDecimal(0));
    dated = entries.map(([day, amount]) => [day, amount.div(scale).toNumber()]);
    if (dated.length > 1 && (upper > 1e40 || dated.some(([, amount]) => Math.abs(amount) < 1e-250))) return wideXirr(entries, lower, upper);
  } else {
    let scale = 0;
    for (const value of dates.values()) scale = Math.max(scale, Math.abs(value));
    dated = [...dates].map(([day, amount]) => [day, amount / scale]);
    if (dated.length > 1 && (upper > 1e40 || dated.some(([, amount]) => Math.abs(amount) < 1e-250))) {
      return wideXirr([...dates].map(([day, amount]) => [day, D(amount)]), lower, upper);
    }
  }
  if (dated.length < 2) throw new Error('XIRR requires nonzero cash flows on different dates');
  dated.sort(([a], [b]) => a - b);
  const terms = dated.map(([day, amount]) => ({ years: (day - dated[0][0]) / 86400000 / 365, amount }));
  const lastYear = terms[terms.length - 1].years;
  const npv = (rate: number) => {
    const logRate = Math.log1p(rate), anchor = rate < 0 ? lastYear : 0;
    return terms.reduce((sum, term) => sum + term.amount * Math.exp((anchor - term.years) * logRate), 0);
  };
  // Verify ambiguous endpoint signs against original, unnormalized dated flows.
  // Opposite amounts can leave a residual smaller than a normalized double ULP.
  const guarded = (rate: number) => {
    const value = npv(rate);
    return Math.abs(value) <= 8 * Number.EPSILON * terms.length ? accurateNpvSign(flows, rate) : value;
  };
  let lo = lower, hi = upper, flo = guarded(lo);
  const fhi = guarded(hi);
  if (flo === 0) return lo;
  if (fhi === 0) return hi;
  if (Math.sign(flo) === Math.sign(fhi)) throw new Error('No finite root bracket; IRR unavailable');
  const changes = terms.reduce((count, term, i) => count + Number(i > 0 && Math.sign(term.amount) !== Math.sign(terms[i-1].amount)), 0);
  for (let i = 0; i < 200; i++) {
    const mid = lo / 2 + hi / 2, value = changes === 1 ? npv(mid) : guarded(mid);
    if (value === 0 || mid === lo || mid === hi || hi - lo <= 2e-14 * (1 + mid)) return mid;
    if (Math.sign(value) === Math.sign(flo)) { lo = mid; flo = value; }
    else hi = mid;
  }
  throw new Error('XIRR failed to converge within the root bracket');
}
export interface AttributionRow { portfolioWeight:number; benchmarkWeight:number; portfolioReturn:number; benchmarkReturn:number }
/** Single-period Brinson-Fachler; weights must cover the complete portfolio and benchmark. */
export function brinsonFachler(rows: AttributionRow[]) {
  for(const r of rows) if(Object.values(r).some(v=>!Number.isFinite(v))) throw new Error('Nonfinite attribution input');
  for(const key of ['portfolioWeight','benchmarkWeight'] as const) if(Math.abs(rows.reduce((s,r)=>s+r[key],0)-1)>1e-9) throw new Error('Attribution weights must sum to one');
  const benchmarkReturn=rows.reduce((s,r)=>s+r.benchmarkWeight*r.benchmarkReturn,0);
  const allocation=rows.reduce((s,r)=>s+(r.portfolioWeight-r.benchmarkWeight)*(r.benchmarkReturn-benchmarkReturn),0);
  const selection=rows.reduce((s,r)=>s+r.benchmarkWeight*(r.portfolioReturn-r.benchmarkReturn),0);
  const interaction=rows.reduce((s,r)=>s+(r.portfolioWeight-r.benchmarkWeight)*(r.portfolioReturn-r.benchmarkReturn),0);
  const activeReturn=allocation+selection+interaction;
  if (![allocation, selection, interaction, activeReturn].every(Number.isFinite)) throw new Error('Nonfinite attribution result');
  return {allocation,selection,interaction,activeReturn};
}
/** Analytics from explicit remaining cash flows; annual effective yield, ACT/365 times supplied by caller. */
export function bondAnalytics(cashflows: {years:number;amount:number}[], yieldRate:number) {
  if(yieldRate<=-1 || !Number.isFinite(yieldRate)||!cashflows.length||cashflows.some(c=>c.years<=0||c.amount<0||!Number.isFinite(c.years)||!Number.isFinite(c.amount))) throw new Error('Invalid bond analytics inputs');
  const pv=cashflows.map(c=>c.amount/(1+yieldRate)**c.years), price=pv.reduce((a,b)=>a+b,0);
  if(price<=0) throw new Error('Positive bond value required');
  const duration=pv.reduce((s,v,i)=>s+v*cashflows[i].years,0)/price;
  const convexity=pv.reduce((s,v,i)=>s+v*cashflows[i].years*(cashflows[i].years+1),0)/price/(1+yieldRate)**2;
  const modifiedDuration=duration/(1+yieldRate);
  if (![price,duration,modifiedDuration,convexity].every(Number.isFinite)) throw new Error('Nonfinite bond analytics result');
  return {dirtyPrice:price,macaulayDuration:duration,modifiedDuration,convexity};
}
