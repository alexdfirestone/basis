import { structuredPrincipal } from '../core/structured-principal.js';
import { loanLotAccrual } from '../core/loan-facility.js';
import {listedLotMark} from '../core/listed-native.js';
import { grossCoupon, inCouponPeriod } from '../core/coupon-entitlement.js';
import { prepareLotAccrual } from './bond-lot-accrual.js';
import { Decimal } from 'decimal.js';
import { nativeEquityAccruedInterest } from '../instruments/equity.js';
import { nativeBondAccruedInterest } from '../instruments/bond.js';
import { D, validDate } from '../core/money.js';
import { plainCustodyInstrument } from '../core/opening-custody.js';
import type { Instrument, InstrumentModule, Lot, PortfolioState, Position } from '../core/types.js';
import { AllocationDecimal } from './allocation-decimal.js';
import { accountingReport, consolidate, type PositionValuation } from './reports.js';

export interface HoldingRow {
  quantityConvention?:'ORIGINAL_SECURITY_FACE';originalFace?:string;currentPrincipal?:string;
  side?:'LONG'|'SHORT'|'REPO_BORROW'|'REPO_LEND';contractId?:string;
  listedLots?:{lotId:string;kind:NonNullable<Lot['listedKind']>;quantity:string;costBasis:string;marketValue:string}[];
  withholdingExpense?:string;
  openingId?:string;
  portfolioId:string;instrumentId:string;assetClass:Instrument['assetClass'];currency:string;
  quantity?:string;ownershipBasis?:'NONUNITIZED_REGISTERED_LP_INTEREST';openLots:number;cleanCostBasis:string;cleanMarketValue:string;accruedInterest:string;
  dirtyMarketValue:string;unrealizedPnl:string;realizedPnl:string;recognizedIncome:string;
  portfolioNav:string;navWeight:string|null;
  baseCurrency?:'USD'; fxRate?:string; localCleanCostBasis?:string; localCleanMarketValue?:string; localAccruedInterest?:string;
  localRealizedPnl?:string; localRecognizedIncome?:string; localUnrealizedPnl?:string; securityFxUnrealized?:string; securityFxRealized?:string;
  currentSignedAccrualCarry?:string;localCurrentSignedAccrualCarry?:string;grossNominalAccrued?:string;localGrossNominalAccrued?:string;
  encumberedQuantity?:string;availableQuantity?:string;
  collateralInstrumentId?:string;collateralQuantity?:string;collateralRole?:'PLEDGED'|'RECEIVED';
}

/** Economic contract lots are distinct from funded security tax-basis lots. */
export interface ContractPositionRow {
  portfolioId:string;instrumentId:string;assetClass:Instrument['assetClass'];openingId:string;openedDate:string;asOf:string;
  status:'OPEN'|'CLOSED';quantity:string;openingQuantity:string;carryingCost:string;marketValue:string;accruedIncome:string;
  realizedPnl:string;recognizedIncome:string;collateral:string;openingPrice:string|null;settlementPrice:string|null;
  cumulativeVariation:string|null;closedDate:string|null;
}

type Allocation = { market: Decimal; accrued: Decimal; cleanText: string; accruedText: string; dirtyText: string };
// Each short, unsigned operand has at most 64 significant digits and a
// bounded exponent. Three such operands multiply exactly at precision 224.
function shortAmount(text: string): boolean {
  return typeof text === 'string' && text.length <= 64 && /^\d+(?:\.\d+)?$/.test(text);
}
const powersOfTen = Array.from({ length: 170 }, (_, exponent) => 10n ** BigInt(exponent));
function fixedQuotient(coefficient: bigint, scale: number, negative: boolean): string {
  if (coefficient === 0n) return '0';
  let digits = coefficient.toString();
  if (scale > 0) {
    digits = digits.padStart(scale + 1, '0');
    const point = digits.length - scale;
    const fractional = digits.slice(point).replace(/0+$/, '');
    digits = digits.slice(0, point) + (fractional ? '.' + fractional : '');
  }
  return negative ? '-' + digits : digits;
}
function unitBasis(cost: string, quantity: string): string {
  // Integers avoid the general Decimal division by deriving the same 160-digit
  // rounded coefficient directly. Non-integer quantities and wider or exotic
  // inputs retain the accounting constructor's full behavior.
  if (D.precision !== 160 || D.rounding !== Decimal.ROUND_HALF_EVEN ||
      !/^[1-9]\d{0,8}$/.test(quantity) || cost.length > 64 || !/^-?\d+(?:\.\d+)?$/.test(cost)) {
    return new D(cost).div(quantity).toFixed();
  }
  const negative = cost[0] === '-', unsigned = negative ? cost.slice(1) : cost;
  const point = unsigned.indexOf('.'), scale = point < 0 ? 0 : unsigned.length - point - 1;
  const digits = point < 0 ? unsigned : unsigned.slice(0, point) + unsigned.slice(point + 1);
  const numerator = BigInt(digits), denominator = BigInt(quantity);
  if (numerator % denominator === 0n) return fixedQuotient(numerator / denominator, scale, negative);

  // Determine floor(log10(numerator/denominator)) with integer comparisons.
  let exponent = numerator.toString().length - quantity.length;
  if (exponent >= 0 ? numerator < denominator * powersOfTen[exponent] : numerator * powersOfTen[-exponent] < denominator) exponent--;
  const shift = D.precision - 1 - exponent;
  const scaled = numerator * powersOfTen[shift];
  let coefficient = scaled / denominator;
  const twiceRemainder = 2n * (scaled % denominator);
  if (twiceRemainder > denominator || (twiceRemainder === denominator && coefficient % 2n !== 0n)) coefficient++;
  return fixedQuotient(coefficient, scale + shift, negative);
}
export interface OpenTaxLotRow {
  openingSourceRef?:string;
  quantityConvention?:'ORIGINAL_SECURITY_FACE';originalFace?:string;currentPrincipal?:string;
  inheritedBasisFx?:string; remainingInheritedBasisFx?:string; basisSourceCurrency?:string; predecessorLocalBasis?:string;
  predecessorSpotRate?:string; predecessorBasisAtSpot?:string;
  actionId?:string; sourceLotId?:string; acquisitionId?:string; sourceAcquiredDate?:string; sourceCurrency?:string; sourceAcquisitionFxRate?:string; basisConversionFxRate?:string;
  portfolioId: string; instrumentId: string; assetClass: Instrument['assetClass']; currency: string;
  baseCurrency?:'USD'; fxRate?:string; acquisitionFxRate?:string; localOriginalCleanCostBasis?:string; localRemainingCleanCostBasis?:string;
  localOriginalPurchasedAccrued?:string; localRemainingPurchasedAccrued?:string; localAcquisitionFees?:string; localRemainingAcquisitionFees?:string;
  localCleanMarketValue?:string; localAccruedMarketValue?:string; localUnrealizedCleanPnl?:string; localRecognizedIncome?:string; localUnreceivedEarnedInterest?:string;
  currentSignedAccrualCarry?:string;localCurrentSignedAccrualCarry?:string;
  exchangeEventId?:string;sourceInstrumentId?:string;targetInstrumentId?:string;exchangeSourceLotId?:string;
  listedKind?:Lot['listedKind']; listedOrigin?:string[]; lotId: string; buyEventId: string; acquiredDate: string; asOf: string;
  originalQuantity: string | null; originalCleanCostBasis: string | null;
  originalPurchasedAccrued: string | null; acquisitionFees: string | null; remainingAcquisitionFees: string | null;
  remainingQuantity: string; remainingCleanCostBasis: string; unitCleanCostBasis: string;
  remainingPurchasedAccrued: string; cleanMarketValue: string; accruedMarketValue: string;
  dirtyMarketValue: string; unrealizedCleanPnl: string; unreceivedEarnedInterest: string;
  recognizedIncome: string; holdingDays: number;
}


// Scope the accounting snapshot to one synchronous report invocation.
function valuePositions(
  portfolios: PortfolioState[], instruments: Map<string, Instrument>,
  modules: Map<string, InstrumentModule>, prices: Record<string, string>, asOf: string,includeFinancing=false,
) {
  const values = new Map<Position, PositionValuation>();
  const summaries = accountingReport(portfolios, instruments, modules, prices, asOf,
    (position, value) => values.set(position, value),includeFinancing);
  return { portfolios, values, summaries, modules, prices, asOf, instruments };
}
type ValuedPositions = ReturnType<typeof valuePositions>;

/** Allocate the custody profile's rounded position interest without assigning
 * an accumulated rounding residual to one tiny final lot. Ties retain lot order. */
function custodyInterestAllocation(lots:Lot[],interest:Decimal,quantity:Decimal):Map<string,Decimal> {
  const cents=interest.mul(100);
  if(!cents.isInteger()||cents.isNegative())throw new Error('Invalid minor-unit custody interest');
  const parts=lots.map((lot,index)=>{
    const exact=cents.mul(lot.quantity).div(quantity),whole=exact.floor();
    return {id:lot.id,index,whole,remainder:exact.sub(whole)};
  });
  const remainder=cents.sub(parts.reduce((s,p)=>s.add(p.whole),new AllocationDecimal(0)));
  if(!remainder.isInteger()||remainder.isNegative()||remainder.gt(parts.length))throw new Error('Custody interest allocation failed');
  const ranked=[...parts].sort((a,b)=>b.remainder.cmp(a.remainder)||a.index-b.index);
  const count=remainder.toNumber();
  for(let i=0;i<count;i++)ranked[i].whole=ranked[i].whole.add(1);
  return new Map(parts.map(part=>[part.id,part.whole.div(100)]));
}

/** Position-level view of lot-backed holdings. NAV weights exclude cash rows and require positive NAV. */
export function holdingsReport(
  states: Iterable<PortfolioState>, instruments: Map<string, Instrument>, modules: Map<string, InstrumentModule>,
  prices: Record<string, string>, asOf: string,
): HoldingRow[] {
  return holdingRows(valuePositions([...states], instruments, modules, prices, asOf));
}
interface LotInputs { lots: Lot[]; exactQuantity?: string }
function holdingRows({ portfolios, values, summaries, asOf, instruments, prices }: ValuedPositions, inputs?: Map<Position, LotInputs>): HoldingRow[] {
  const rows:HoldingRow[]=[];
  for(let i=0;i<portfolios.length;i++){
    const state=portfolios[i],nav=new D(summaries[i].nav);
    for(const lot of summaries[i].otcLots??[]){
      if(lot.closedDate)continue;
      rows.push({portfolioId:state.portfolioId,instrumentId:lot.instrumentId,assetClass:instruments.get(lot.instrumentId)!.assetClass,currency:'USD',
        openingId:lot.openingId,side:lot.side,quantity:new D(lot.remainingQuantity).mul(lot.side==='LONG'?1:-1).toFixed(),openLots:1,
        cleanCostBasis:lot.cleanCarryingUsd,cleanMarketValue:lot.cleanFairValueUsd,dirtyMarketValue:lot.dirtyValueUsd,accruedInterest:lot.accruedIncomeUsd,
        unrealizedPnl:new D(lot.cleanFairValueUsd).sub(lot.cleanCarryingUsd).toFixed(),realizedPnl:lot.cleanRealized,recognizedIncome:lot.income,portfolioNav:nav.toFixed(),
        navWeight:nav.gt(0)?new D(lot.dirtyValueUsd).div(nav).toFixed():null});
    }
    for(const position of state.positions.values()){
      const value=values.get(position);if(!value)continue;
      let cost=new D(0),quantity=new D(0),openLots=0;
      const positiveLots: Lot[] | undefined = inputs ? [] : undefined;
      let exactQuantity = D.precision >= 128 && AllocationDecimal.precision >= 128;
      for (const lot of position.lots) {
        const units = new D(lot.quantity);
        cost = cost.add(lot.cost);
        quantity = quantity.add(units);
        if (units.gt(0)||lot.listedKind&&!units.isZero()) {
          openLots++;
          positiveLots?.push(lot);
        }
        if (positiveLots && exactQuantity) {
          // Each nonnegative term is below 10^50, with at most 50 fractional places.
          // Even the largest JS array adds fewer than ten integer digits.
          exactQuantity = units.isFinite() && units.gte(0) && units.e < 50 && units.decimalPlaces() <= 50;
        }
      }
      const nonLot=['private-fund','future','fx-forward','repo','swap'].includes(value.instrument.assetClass);
      if(!nonLot && !quantity.eq(position.quantity))throw new Error(`Lot quantity mismatch for ${position.instrumentId}`);
      if(value.cost!==undefined) {
        if(!nonLot&&!cost.eq(value.cost))throw new Error(`Lot cost mismatch for ${position.instrumentId}`);
        cost=new D(value.cost);
      }
      if (inputs && positiveLots) inputs.set(position, { lots: positiveLots, exactQuantity: exactQuantity ? position.quantity : undefined });
      const dirty=new D(value.market).add(value.accrued);
      let encumbered=state.encumbered?.get(position.instrumentId);
      if(state.financing){
        const custody=state.financing.custody.filter(c=>c.instrumentId===position.instrumentId&&c.ownedLotIdOrNull!==null);
        const pledged=state.financing.collateral.filter(c=>c.assetKind==='SECURITY'&&c.direction==='POSTED'&&c.instrumentIdOrCurrency===position.instrumentId);
        if(pledged.length)encumbered=pledged.reduce((n,c)=>n.add(c.quantityOrLocalCash),new D(encumbered??0)).toFixed();
        if(custody.length)encumbered=custody.reduce((n,c)=>n.add(c.ownedPledged).add(c.ownedLoaned),new D(encumbered??0)).toFixed();
      }
      const localBasis=value.fxRate?position.lots.reduce((s,l)=>s.add(l.localCost!),new D(0)):undefined;
      const localGain=localBasis?new D(value.localMarket!).sub(localBasis):undefined;
      const term=value.instrument.couponEntitlement;
      const currentCarry=term||position.eirAssignment?{currentSignedAccrualCarry:position.lots.reduce((n,l)=>n.add(l.signedAccrualCarry??0),new D(0)).toFixed(),
        localCurrentSignedAccrualCarry:position.lots.reduce((n,l)=>n.add(l.localSignedAccrualCarry??0),new D(0)).toFixed()}:undefined;
      const gross=term?(inCouponPeriod(term,asOf)?grossCoupon(term,position.quantity,asOf):new D(value.localAccrued!)):undefined;
      const listedLots=value.instrument.listedTerms?position.lots.filter(l=>l.listedKind&&!new D(l.quantity).isZero()).map(l=>({
        lotId:l.id,kind:l.listedKind!,quantity:l.quantity,costBasis:l.cost,marketValue:listedLotMark(state,position,l,value.instrument,prices,asOf).toFixed()
      })):undefined;
      rows.push({...(position.structured?{quantityConvention:'ORIGINAL_SECURITY_FACE' as const, originalFace:position.quantity,currentPrincipal:structuredPrincipal(value.instrument,position,position.quantity).toFixed()}:{}),...(listedLots?{listedLots}:{}),...currentCarry,...(position.withholdingExpense!==undefined?{withholdingExpense:position.withholdingExpense}:{}),...(gross?{grossNominalAccrued:gross.mul(value.fxRate??1).toFixed(),localGrossNominalAccrued:gross.toFixed()}:{}),...(localGain?{baseCurrency:'USD' as const,fxRate:value.fxRate,localCleanCostBasis:localBasis!.toFixed(),localCleanMarketValue:value.localMarket,
        localAccruedInterest:value.localAccrued,localRealizedPnl:position.localRealizedPnl??'0',localRecognizedIncome:position.localIncome??'0',
        localUnrealizedPnl:localGain.toFixed(),securityFxUnrealized:new D(value.market).sub(cost).sub(localGain.mul(value.fxRate!)).toFixed(),securityFxRealized:position.securityFxRealized??'0'}:{}),
        portfolioId:state.portfolioId,instrumentId:position.instrumentId,assetClass:value.instrument.assetClass,currency:value.instrument.currency,...(position.privateFund?{ownershipBasis:'NONUNITIZED_REGISTERED_LP_INTEREST' as const}:{quantity:position.quantity}),openLots,cleanCostBasis:cost.toFixed(),cleanMarketValue:value.market,accruedInterest:value.accrued,dirtyMarketValue:dirty.toFixed(),unrealizedPnl:new D(value.market).sub(cost).toFixed(),realizedPnl:position.realizedPnl,recognizedIncome:position.income,portfolioNav:nav.toFixed(),navWeight:nav.gt(0)?dirty.div(nav).toFixed():null,
        ...(encumbered===undefined?{}:{encumberedQuantity:encumbered,availableQuantity:new D(position.quantity).sub(encumbered).toFixed()}),
        ...(value.instrument.assetClass==='repo'?{collateralInstrumentId:value.instrument.collateralInstrumentId,collateralQuantity:value.instrument.collateralQuantity,
          collateralRole:value.instrument.repoSide==='BORROW'?'PLEDGED' as const:'RECEIVED' as const}:{})});
    }

    const financing=summaries[i].financing;
    for(const repo of financing?.repoValues??[]){
      if(repo.status!=='OPEN')continue;
      const sign=repo.side==='BORROW'?-1:1,principal=new D(repo.principal).mul(sign),interest=new D(repo.signedInterest).mul(sign);
      const dirty=principal.add(interest);
      rows.push({portfolioId:state.portfolioId,instrumentId:repo.instrumentId,assetClass:'repo',currency:'USD',
        side:repo.side==='BORROW'?'REPO_BORROW':'REPO_LEND',contractId:repo.contractId,quantity:'1',openLots:0,
        cleanCostBasis:principal.toFixed(),cleanMarketValue:principal.toFixed(),accruedInterest:interest.toFixed(),dirtyMarketValue:dirty.toFixed(),
        unrealizedPnl:'0',realizedPnl:'0',recognizedIncome:'0',portfolioNav:nav.toFixed(),navWeight:nav.gt(0)?dirty.div(nav).toFixed():null});
    }
    if(financing)for(const contract of financing.contracts){
      const lots=financing.shortLots.filter(lot=>lot.contractId===contract.contractId && new D(lot.remainingQuantity).gt(0));
      if(!lots.length)continue;
      const add=(field:keyof typeof lots[number])=>lots.reduce((sum,l)=>sum.add(String(l[field])),new D(0));
      const accrued=add('currentUsdAccruedLiability').neg();
      const market=add('currentUsdCleanLiability').neg(),cost=add('remainingUsdCleanProceeds').neg();
      const localMarket=add('currentLocalCleanLiability').neg(),localCost=add('remainingLocalCleanProceeds').neg();
      const covers=financing.covers.filter(c=>c.contractId===contract.contractId);
      const income=financing.income.filter(row=>row.contractId===contract.contractId&&(row.economicType==='SHORT_COVER_INTEREST'||row.economicType==='MANUFACTURED_DISTRIBUTION'));
      const trading=covers.reduce((n,c)=>n.add(c.securityTradingPnlUsd),new D(0));
      const fx=covers.reduce((n,c)=>n.add(c.securityFxPnlUsd),new D(0));
      rows.push({side:'SHORT',contractId:contract.contractId,portfolioId:state.portfolioId,instrumentId:contract.instrumentId,
        assetClass:instruments.get(contract.instrumentId)!.assetClass,currency:contract.currency,baseCurrency:'USD',
        fxRate:contract.currency==='USD'?'1':prices['FX:'+contract.currency],
        quantity:add('remainingQuantity').neg().toFixed(),openLots:lots.length,cleanCostBasis:cost.toFixed(),
        cleanMarketValue:market.toFixed(),accruedInterest:accrued.toFixed(),dirtyMarketValue:market.add(accrued).toFixed(),unrealizedPnl:market.sub(cost).toFixed(),
        realizedPnl:trading.add(fx).toFixed(),recognizedIncome:income.reduce((s,row)=>s.add(row.usdEarnedIncomeOrExpense),new D(0)).toFixed(),portfolioNav:nav.toFixed(),navWeight:nav.gt(0)?market.add(accrued).div(nav).toFixed():null,
        localCleanCostBasis:localCost.toFixed(),localCleanMarketValue:localMarket.toFixed(),localAccruedInterest:add('currentLocalAccruedLiability').neg().toFixed(),
        localRealizedPnl:covers.reduce((n,c)=>n.add(c.localCleanPnl),new D(0)).toFixed(),localRecognizedIncome:income.reduce((s,row)=>s.add(row.localEarnedIncomeOrExpense),new D(0)).toFixed(),
        localUnrealizedPnl:localMarket.sub(localCost).toFixed(),securityFxUnrealized:add('securityFxUnrealizedUsd').toFixed(),securityFxRealized:fx.toFixed()});
    }
  }
  return rows;
}


/** Open book-cost lots. Tax-law basis adjustments and tax holding-period classifications are not inferred. */
export function openTaxLotReport(
  states: Iterable<PortfolioState>, instruments: Map<string, Instrument>, modules: Map<string, InstrumentModule>,
  prices: Record<string, string>, asOf: string,
): OpenTaxLotRow[] {
  return openLotRows(valuePositions([...states], instruments, modules, prices, asOf));
}
function openLotRows({ portfolios, values, modules, prices, asOf }: ValuedPositions, inputs?: Map<Position, LotInputs>): OpenTaxLotRow[] {
  const reportDay = Date.parse(asOf);
  const holdingDays = new Map<string, number>();
  const rows: OpenTaxLotRow[] = [];
  const byInstrument = new Map<Instrument, { price: string; zeroInterest: boolean; lots: Map<string, Allocation> }>();
  for (const state of portfolios) for (const position of state.positions.values()) {
    const value = values.get(position);
    if (!value) continue;
    const { instrument } = value;
    if(position.privateFund)continue;
    if(instrument.listedTerms){
      for(const lot of position.lots){
        const market=listedLotMark(state,position,lot,instrument,prices,asOf);
        rows.push({portfolioId:state.portfolioId,instrumentId:instrument.id,assetClass:instrument.assetClass,currency:'USD',listedKind:lot.listedKind,lotId:lot.id,buyEventId:lot.openingEventId??lot.id,
          ...(lot.listedOrigin?{listedOrigin:[...lot.listedOrigin],sourceLotId:lot.sourceLotId}:{}),
          acquiredDate:lot.acquiredDate,asOf,originalQuantity:lot.originalQuantity??null,originalCleanCostBasis:lot.originalCost??null,
          originalPurchasedAccrued:'0',acquisitionFees:'0',remainingAcquisitionFees:'0',remainingQuantity:lot.quantity,remainingCleanCostBasis:lot.cost,
          unitCleanCostBasis:unitBasis(lot.cost,lot.quantity),remainingPurchasedAccrued:'0',cleanMarketValue:market.toFixed(),accruedMarketValue:'0',
          dirtyMarketValue:market.toFixed(),unrealizedCleanPnl:market.minus(lot.cost).toFixed(),unreceivedEarnedInterest:'0',recognizedIncome:'0',
          holdingDays:(reportDay-Date.parse(lot.acquiredDate))/86400000});
      }
      continue;
    }
    if(['future','fx-forward','repo','swap'].includes(instrument.assetClass))continue; // No funded acquisition tax lot.
    const module = modules.get(instrument.assetClass)!;
    const builtIn = module.accruedInterest === nativeBondAccruedInterest || module.accruedInterest === nativeEquityAccruedInterest;
    // A custom valuation may edit another instrument or replace its open lots.
    if (!builtIn) {
      byInstrument.clear();
      inputs?.clear();
    }
    const prepared = inputs?.get(position);
    const lots = prepared?.lots ?? position.lots.filter(lot => new D(lot.quantity).gt(0));
    if (!lots.length) throw new Error(`Open position ${instrument.id} has no lots`);
    const quantity = prepared?.exactQuantity !== undefined ? new AllocationDecimal(prepared.exactQuantity)
      : lots.reduce((sum, lot) => sum.add(lot.quantity), new AllocationDecimal(0));
    if (!quantity.eq(position.quantity)) throw new Error(`Lot quantity mismatch for ${instrument.id}`);
    const market = new AllocationDecimal(value.market);
    const accrued = new AllocationDecimal(value.accrued);
    if (!market.isFinite() || !accrued.isFinite() || market.lt(0) || !instrument.couponEntitlement && !position.eirAssignment && accrued.lt(0)) throw new Error(`Invalid instrument values for ${instrument.id}`);
    let allocatedMarket = new AllocationDecimal(0), allocatedAccrued = new AllocationDecimal(0);
    const zeroInterest = accrued.isZero();
    const custodyInterest=state.openingDate&&plainCustodyInstrument(instrument)&&!zeroInterest
      ?custodyInterestAllocation(lots,accrued,quantity):undefined;
    function allocation(clean: Decimal, interest: Decimal): Allocation {
      const cleanText = clean.toFixed(), accruedText = interest.toFixed();
      return { market: clean, accrued: interest, cleanText, accruedText,
        dirtyText: zeroInterest ? cleanText : clean.add(interest).toFixed() };
    }
    // Custom modules retain their original per-quantity call order. A report
    // can reuse the built-in deterministic coupon calculation on later lots.
    const quote = prices[instrument.id];
    // When the quoted unit price exactly reconstructs this position's market
    // value, multiplying the lot directly is the same exact terminating result.
    // In all other cases preserve the original multiply/divide rounding order.
    const unitPrice = lots.length > 1 && shortAmount(quote) && shortAmount(position.quantity) && quantity.mul(quote).eq(market)
      ? new AllocationDecimal(quote) : undefined;
    let shared = unitPrice && builtIn ? byInstrument.get(instrument) : undefined;
    if (unitPrice && builtIn && (!shared || shared.price !== quote || shared.zeroInterest !== zeroInterest)) {
      shared = { price: quote, zeroInterest, lots: new Map() };
      if (byInstrument.size < 64 || byInstrument.has(instrument)) byInstrument.set(instrument, shared);
    }
    const cache = lots.length >= 4 && !shared && (zeroInterest || builtIn) ? new Map<string, Allocation>() : undefined;
    const loanAccrued=position.loanFacility ? loanLotAccrual(lots,value.accrued) : undefined;
    const lotAccrual = position.listedBondAccrued?(quantity:string)=>new D(quantity).mul(prices['ACCRUED:'+instrument.id]):!position.structured && !loanAccrued && !position.tips && !value.fxRate && !zeroInterest && lots.length > 1 ? prepareLotAccrual(instrument, module, asOf) : undefined;
    let localMarketAllocated=value.fxRate?new AllocationDecimal(0):undefined,localAccruedAllocated=localMarketAllocated;
    let previousQuantity: string | undefined, previousAllocation: Allocation | undefined;
    for (let index = 0; index < lots.length; index++) {
      const lot = lots[index], last = index === lots.length - 1;
      let days = holdingDays.get(lot.acquiredDate);
      if (days === undefined) {
        validDate(lot.acquiredDate);
        if (lot.acquiredDate > asOf) throw new Error(`Invalid open lot ${lot.id} at report date`);
        days = (reportDay - Date.parse(lot.acquiredDate)) / 86400000;
        holdingDays.set(lot.acquiredDate, days);
      }
      let share: Allocation;
      if (custodyInterest) {
        const clean=last?market.sub(allocatedMarket):market.mul(lot.quantity).div(quantity).toDecimalPlaces(18,Decimal.ROUND_DOWN);
        const interest=custodyInterest.get(lot.id)!;
        share=allocation(clean,interest);allocatedMarket=allocatedMarket.add(clean);allocatedAccrued=allocatedAccrued.add(interest);
      } else if (loanAccrued) {
        const clean=last?market.sub(allocatedMarket):market.mul(lot.quantity).div(quantity).toDecimalPlaces(18,Decimal.ROUND_DOWN);
        share=allocation(clean,new AllocationDecimal(loanAccrued.get(lot.id)!));allocatedMarket=allocatedMarket.add(clean);
      } else if (last) {
        const clean = market.sub(allocatedMarket), interest = zeroInterest ? accrued : accrued.sub(allocatedAccrued);
        if (!clean.isFinite() || clean.lt(0) || !interest.isFinite() || !instrument.couponEntitlement && !position.eirAssignment && interest.lt(0)) {
          throw new Error(`Instrument values do not support nonnegative lot allocation for ${instrument.id}`);
        }
        share = allocation(clean, interest);
      } else {
        const exactUnit = unitPrice && shortAmount(lot.quantity);
        const quantities = exactUnit && shared ? shared.lots : cache;
        let hit = previousQuantity === lot.quantity ? previousAllocation : quantities?.get(lot.quantity);
        if (!hit) {
          const proportional = exactUnit ? unitPrice!.mul(lot.quantity) : market.mul(lot.quantity).div(quantity);
          const clean = proportional.toDecimalPlaces(18, Decimal.ROUND_DOWN);
          // Floor the lot's own coupon, since the complete position coupon may
          // be a repeating decimal rounded at accounting precision.
          const interest = zeroInterest ? accrued : lotAccrual?.(lot.quantity) ??
            (value.fxRate||position.structured||position.tips?accrued.mul(lot.quantity).div(quantity):new AllocationDecimal(module.accruedInterest(instrument, lot.quantity, asOf))).toDecimalPlaces(18, Decimal.ROUND_DOWN);
          if (!interest.isFinite() || !instrument.couponEntitlement && !position.eirAssignment && interest.lt(0)) throw new Error(`Invalid lot accrued value for ${instrument.id}`);
          if (!clean.isFinite() || clean.lt(0)) throw new Error(`Instrument values do not support nonnegative lot allocation for ${instrument.id}`);
          hit = allocation(clean, interest);
          if (quantities && quantities.size < 128) quantities.set(lot.quantity, hit);
        }
        previousQuantity = lot.quantity;
        previousAllocation = share = hit;
        allocatedMarket = allocatedMarket.add(share.market);
        if (!zeroInterest) allocatedAccrued = allocatedAccrued.add(share.accrued);
      }
      const purchased = lot.accruedCost ?? '0',signedCarry=lot.signedAccrualCarry??purchased;
      let localFields:Partial<OpenTaxLotRow>|undefined;
      if(value.fxRate){
        const localShare=(total:string,allocated:Decimal)=>last?new AllocationDecimal(total).sub(allocated):new AllocationDecimal(total).mul(lot.quantity).div(quantity).toDecimalPlaces(18,Decimal.ROUND_DOWN);
        const lm=localShare(value.localMarket!,localMarketAllocated!),la=localShare(value.localAccrued!,localAccruedAllocated!);
        localMarketAllocated=localMarketAllocated!.add(lm);localAccruedAllocated=localAccruedAllocated!.add(la);
        localFields={baseCurrency:'USD',fxRate:value.fxRate,acquisitionFxRate:lot.acquisitionFxRate,localOriginalCleanCostBasis:lot.localOriginalCost,
          localRemainingCleanCostBasis:lot.localCost,localOriginalPurchasedAccrued:lot.localOriginalAccruedCost,localRemainingPurchasedAccrued:lot.localAccruedCost,
          localAcquisitionFees:lot.localAcquisitionFees,localRemainingAcquisitionFees:lot.localRemainingAcquisitionFees,localRecognizedIncome:lot.localIncome??'0',
          localCleanMarketValue:lm.toFixed(),localAccruedMarketValue:la.toFixed(),localUnrealizedCleanPnl:lm.sub(lot.localCost!).toFixed(),localUnreceivedEarnedInterest:la.sub(lot.localSignedAccrualCarry??lot.localAccruedCost!).toFixed()};
      }
      rows.push({
        portfolioId: state.portfolioId, instrumentId: instrument.id, assetClass: instrument.assetClass, currency: instrument.currency,
        ...(position.structured?{quantityConvention:'ORIGINAL_SECURITY_FACE' as const,originalFace:lot.quantity,currentPrincipal:structuredPrincipal(instrument,position,lot.quantity).toFixed()}:{}),...lot.exchangeLineage,...(lot.exchangeLineage&&instrument.securityCashPolicy?{exchangeSourceLotId:lot.exchangeLineage.sourceLotId}:{}),lotId: lot.id, buyEventId: lot.openingEventId??lot.id,
        ...(lot.openingSourceRef?{openingSourceRef:lot.openingSourceRef}:{}),
        ...(lot.listedOrigin?{listedOrigin:[...lot.listedOrigin],sourceLotId:lot.sourceLotId}:{}), ...(instrument.securityCashPolicy&&lot.actionId?{actionId:lot.actionId,sourceLotId:lot.sourceLotId,acquisitionId:lot.acquisitionId,sourceAcquiredDate:lot.sourceAcquiredDate,sourceCurrency:lot.sourceCurrency,sourceAcquisitionFxRate:lot.sourceAcquisitionFxRate,basisConversionFxRate:lot.basisConversionFxRate,
          inheritedBasisFx:lot.inheritedBasisFx,remainingInheritedBasisFx:lot.remainingInheritedBasisFx,basisSourceCurrency:lot.basisSourceCurrency,
          predecessorLocalBasis:lot.predecessorLocalBasis,predecessorSpotRate:lot.predecessorSpotRate,predecessorBasisAtSpot:lot.predecessorBasisAtSpot}:{}), acquiredDate: lot.acquiredDate, asOf,
        originalQuantity: lot.originalQuantity ?? null, originalCleanCostBasis: lot.originalCost ?? null,
        originalPurchasedAccrued: lot.originalAccruedCost ?? null, acquisitionFees: lot.acquisitionFees ?? null, remainingAcquisitionFees: lot.remainingAcquisitionFees ?? null,
        remainingQuantity: lot.quantity, remainingCleanCostBasis: lot.cost,
        unitCleanCostBasis: unitBasis(lot.cost, lot.quantity), remainingPurchasedAccrued: purchased,
        cleanMarketValue: share.cleanText, accruedMarketValue: share.accruedText,
        dirtyMarketValue: share.dirtyText, unrealizedCleanPnl: share.market.sub(lot.cost).toFixed(),
        unreceivedEarnedInterest: signedCarry === '0' ? share.accruedText : share.accrued.sub(signedCarry).toFixed(), recognizedIncome: lot.income ?? '0',
        holdingDays: days,...localFields,...(instrument.couponEntitlement||position.eirAssignment?{currentSignedAccrualCarry:signedCarry,localCurrentSignedAccrualCarry:lot.localSignedAccrualCarry}:{}),
      });
    }
  }
  return rows;
}

function contractRows({portfolios,values,asOf,instruments,summaries}:ValuedPositions):ContractPositionRow[] {
  const rows:ContractPositionRow[]=[];
  for(const report of summaries)for(const l of report.otcLots??[]){
    const sign=l.side==='LONG'?1:-1;
    rows.push({portfolioId:l.portfolioId,instrumentId:l.instrumentId,assetClass:instruments.get(l.instrumentId)!.assetClass,openingId:l.openingId,openedDate:l.openedDate,
      asOf,status:l.closedDate?'CLOSED':'OPEN',quantity:new D(l.remainingQuantity).mul(sign).toFixed(),openingQuantity:new D(l.originalQuantity).mul(sign).toFixed(),
      carryingCost:l.cleanCarryingUsd,marketValue:l.cleanFairValueUsd,accruedIncome:l.accruedIncomeUsd,realizedPnl:l.cleanRealized,recognizedIncome:l.income,collateral:'0',
      openingPrice:null,settlementPrice:null,cumulativeVariation:null,closedDate:l.closedDate??null});
  }
  for(const state of portfolios) {
    for(const position of state.positions.values()) {
      const future=position.future,term=position.term;
      if(!future&&!term)continue;
      const value=values.get(position);
      const instrument=instruments.get(position.instrumentId)!;
      const disposed=state.disposals?.find(disposal=>disposal.buyEventId===term?.openingId);
      const quantity=future?.contracts??position.quantity;
      rows.push({portfolioId:state.portfolioId,instrumentId:position.instrumentId,assetClass:instrument.assetClass,
        openingId:future?.openingId??term!.openingId,openedDate:future?.openedDate??term!.openedDate,asOf,
        status:term?.closed?'CLOSED':'OPEN',quantity,openingQuantity:future?.contracts??position.lots[0]?.originalQuantity??disposed?.originalQuantity??'1',
        carryingCost:value?.cost??'0',marketValue:value?.market??'0',accruedIncome:value?.accrued??'0',realizedPnl:position.realizedPnl,recognizedIncome:position.income,
        collateral:position.collateral??'0',openingPrice:future?.openedPrice??null,settlementPrice:future?.settlementPrice??null,
        cumulativeVariation:future?.variation??null,closedDate:term?.closed?disposed?.disposedDate??instrument.expiryDate??instrument.maturityDate??null:null});
    }
    for(const disposal of state.disposals??[])if(disposal.method==='FUTURES_CLOSE')rows.push({
      portfolioId:state.portfolioId,instrumentId:disposal.instrumentId,assetClass:'future',openingId:disposal.buyEventId,
      openedDate:disposal.acquiredDate,asOf,status:'CLOSED',quantity:'0',openingQuantity:disposal.originalQuantity,
      carryingCost:'0',marketValue:'0',accruedIncome:'0',realizedPnl:disposal.realizedPnl,recognizedIncome:'0',collateral:'0',
      openingPrice:null,settlementPrice:null,cumulativeVariation:disposal.realizedPnl,closedDate:disposal.disposedDate});
  }
  return rows;
}

export function otcHoldingResponse(...args:Parameters<typeof valuePositions>){
  const snapshot=valuePositions(...args);
  return {holdings:holdingRows(snapshot),otcLots:snapshot.summaries.flatMap(r=>r.otcLots??[])};
}
export function contractPositionReport(...args:Parameters<typeof valuePositions>):ContractPositionRow[] {
  if(!args[0].some(state=>[...state.positions.values()].some(position=>position.term||position.future||position.otcLots)||state.disposals?.some(row=>row.method==='FUTURES_CLOSE')))return [];
  const result=contractRows(valuePositions(...args));
  return result;
}

/** Compute related reports from one valuation while preserving the validation order of the standalone reports. */
export function accountingAndPositionReports(...args: Parameters<typeof valuePositions>) {
  const snapshot = valuePositions(...args);
  const inputs = new Map<Position, LotInputs>();
  const contracts=contractRows(snapshot);
  return {
    accounting: snapshot.summaries,
    consolidation: [consolidate(snapshot.summaries)],
    holdings: holdingRows(snapshot, inputs),
    openTaxLots: openLotRows(snapshot, inputs),
    ...(contracts.length?{contractPositions:contracts}:{}),
  };
}
