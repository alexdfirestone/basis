import { planOpeningCustody } from './opening-custody.js';
import { planStructured, rejectMisplacedStructuredFields, structuredEvent } from './structured-remittance.js';
import { immutableAbsTerms } from '../instruments/abs-class.js';
import { immutableStructuredTerms, validateStructuredCatalog } from '../instruments/structured.js';
import { planLoanExchange, mapExchangeReferences, exchangeLotId, rejectMisplacedExchangeFields } from './loan-exchange.js';
import { isWorkoutEvent, planWorkout, mapWorkoutReferences, rejectMisplacedWorkoutFields } from './loan-workout.js';
import { isLoanEvent, planLoanEvent, rejectMisplacedLoanFields } from './loan-facility.js';
import {planPhysicalConversion} from './bond-conversion.js';
import {isBondOptionEvent,planBondOption} from './bond-options.js';
import {orderPrivateFundEvents} from './private-fund-order.js';
import {planPrivateFund} from './private-fund.js';
import {checkProfileTradeCash,requireTradeCents} from './profile-trade-cash.js';
import {bindNoteObservations} from './note-observations.js';
import {noteTrade,planNoteHolder} from './note-holder.js';
import {freezeNoteTerms} from '../instruments/memory-note.js';
import type {NoteObservation} from './memory-note-types.js';
import {freezePrivateShares,guardPrivateTrade,planPrivateDistribution} from './private-shares.js';
import {freezeFrn} from '../instruments/treasury-frn.js';
import { checkOwnedDisposal } from './financing-custody.js';
import { planFinancing } from './financing.js';
import { isFinancingEvent } from './financing-types.js';
import {planNativeListed,freezeListedTerms} from './listed-native.js';
import { immutableOtcTerms } from './otc-terms.js';
import { isOtcEvent } from './otc-types.js';
import { planOtcEvent } from './otc-ledger.js';
import {validateTips} from './tips.js';
import {planTips} from './tips-ledger.js';
import {freezeNominalTerms,planPrincipalPayment} from './nominal-debt.js';
import { deserialize, serialize } from 'node:v8';
import { isDeepStrictEqual } from 'node:util';
import type { AccountingEvent, AssetClass, BasisAdjustment, DisposalMethod, Instrument, InstrumentModule, JournalEntry, Lot, LotDisposal, LotIncome, PortfolioState, Position } from './types.js';
import { D, positive, validDate, validTimestamp, quantityAfter, assertLedgerAmount } from './money.js';
import { defaultModules } from '../instruments/index.js';
import { assertBondTradeDates, bondCouponAmount, bondPaymentDates, immutableBondSchedule } from '../instruments/bond.js';
import { allocateMoney, planDisposal, validateDisposalMethod } from './lots.js';
import { planCollateralAction, freeSettledEquity, isTermAsset, isTermEvent, planTermEvent } from './term-contracts.js';
import {validateEirTerms} from './bond-eir.js';
import { validateEntitlement } from './coupon-entitlement.js';
import { planForeignSecurity, planForeignSettlement } from './foreign-securities.js';
import { isLifecycleEvent, planLifecycle } from './lifecycles.js';
import { checkActionInstrument } from './action-terms.js';
import { planSecurityAction, checkSecurityEvent } from './security-actions.js';
import { pooledSaleCost, rebasePool } from './pooling.js';

export interface ReplayOptions { asOf?: string; knownAt?: string }
export interface EngineOptions {
  financingAudit?:boolean;
  instrumentFacts?:readonly NoteObservation[];factKnownAt?:string;
  retainJournals?: boolean; modules?: InstrumentModule[]; retainDisposals?: boolean;
  defaultDisposalMethod?: DisposalMethod; portfolioDisposalMethods?: Record<string, DisposalMethod>;
  pooledAverageCostBooks?: Record<string, string[]>;
}
export class ReplayRequiredError extends Error {
  constructor(message: string) { super(message); this.name = 'ReplayRequiredError'; }
}
export interface PreparedBatch { commit(): void }
interface IdentityIndex { get(id: string): string | undefined; set(id: string, identity: string): unknown }
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]));
  return value;
}
const identityFields = ['portfolioId', 'type', 'effectiveDate', 'recordedAt', 'instrumentId', 'quantity', 'price', 'amount', 'fee', 'settlementDate', 'tradeId', 'supersedes', 'disposalMethod'] as const;
const identityFieldSet = new Set<string>(['id', ...identityFields]);
const envelopeFields = ['id','type','portfolioId','effectiveDate','recordedAt','supersedes'];
const tradeFields = [...envelopeFields,'instrumentId','quantity','price','settlementDate','fee'];
const incomeFields = new Set([...envelopeFields,'instrumentId','amount']);
const capitalFields = new Set([...envelopeFields,'amount','currency','fxRate']);
// The JS engine supports opaque caller metadata, including non-wire objects.
// A declared accounting field, however, must never silently lose its economics.
// The HTTP API separately requires each complete wire shape to be strict.
const accountingFields = new Set<keyof AccountingEvent>([
  'certificateId','shareClaimId','cashClaimId','fairValueSourceRef','fractionalVwapSourceRef','eligibilitySourceRef','rateSourceRef','settlementElectionSourceRef','rateRecordedAt','rateAsOfDate','confirmedConversionRate','exerciseShareFairValue','fractionalVwap','confirmedWholeShares','confirmedCashInLieu',
  'noticeId','claimId','registerId','acceptedAt','exerciseDate','electedLots','confirmedCleanAmount','sourceRetrievedAt','factorDate','referenceCpi','indexRatio',
  'sourceRef','openingPrincipalPerUnit','closingPrincipalPerUnit',
  'haircut','collateralInstrumentId','settlementProfile','newCollateralInstrumentId','newCollateralQuantity','targetAllocationId','newPrincipal','callId','collateralMark','lotId','entitlementProfile','openingCashPolicy','obligationId','sourceCorporateEventId','cutoff','periodStart','periodEnd','contractId','counterpartyId','allocationId','fundingProfile','borrowAllocations','selectorProfile',
  'cashAnnuity','exerciseSwapFairValue','creditEventType','auctionPrice','bondLotId','usdAmount','foreignAmount','newForeignNotional','sourceCorporateEventId','referencePrice','otcLotId','closeValue','paymentDate','fixingRate','fixingSourceId','phase','observationDate','periodEnd','obligationId','grossPayAmount','grossReceiveAmount',
  'privateFundInstruction','instrumentId','quantity','price','amount','fee','settlementDate','tradeId','disposalMethod','lotSelections','action','registeredQuantity','confirmedInvoiceAmount','confirmedAccruedAmount',
  'ordinaryPerShare','capitalGainPerShare','returnOfCapitalPerShare','payDate','declarationId','confirmedGrossAmount',
  'election','cashPerShare','ratio','targetInstrumentId','basisFraction','side','direction','currency','fxRate',
  'fxRates','payCurrency','payAmount','receiveCurrency','receiveAmount','benchmarkRate','underlyingPrice',
]);
const legacyFields = {
  DEPOSIT:capitalFields, WITHDRAWAL:capitalFields,
  BUY:new Set(tradeFields),
  SELL:new Set([...tradeFields,'disposalMethod','lotSelections']),
  SETTLE:new Set([...envelopeFields,'tradeId']),
  DIVIDEND:incomeFields,
  COUPON:incomeFields,
};
function validateLegacyFields(event:AccountingEvent,allowed:ReadonlySet<string>):void {
  for(const key of Object.keys(event))if(!allowed.has(key) && accountingFields.has(key as keyof AccountingEvent) && event[key as keyof AccountingEvent]!=null)
    throw new Error(`Unsupported ${key} for ${event.type}`);
}
/** Exact compact identity for ordinary wire events; unusual payloads keep recursive canonical JSON.
 * The map key already contains the event ID. No probabilistic hash replaces equality.
 */
function canonical(event: AccountingEvent): string {
  for (const key of Object.keys(event)) {
    const value = (event as unknown as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (!identityFieldSet.has(key) || typeof value !== 'string') return `O${JSON.stringify(stableValue(event))}`;
  }
  if (!['id', 'portfolioId', 'type', 'effectiveDate', 'recordedAt'].every(key => Object.hasOwn(event, key))) return `O${JSON.stringify(stableValue(event))}`;
  return `T${JSON.stringify(identityFields.map(key => Object.hasOwn(event, key) ? event[key] : undefined))}`;
}
function priorClose(type:AccountingEvent['type']) { return type==='FUND_DISTRIBUTION'||type==='EQUITY_DIVIDEND_EX'; }
export function selectEvents(events: AccountingEvent[], options: ReplayOptions = {}): AccountingEvent[] {
  if (options.asOf) validDate(options.asOf);
  if (options.knownAt) validTimestamp(options.knownAt);
  const all = new Map<string, AccountingEvent>();
  let requiresFullOrdering = false;
  let requiresPrivateFundOrdering = false;
  for (const event of events) {
    validTimestamp(event.recordedAt); validDate(event.effectiveDate);
    const prior = all.get(event.id);
    if (prior && canonical(prior) !== canonical(event)) throw new Error(`Conflicting duplicate event ${event.id}`);
    all.set(event.id, event);
    if (event.supersedes || event.type==='TIPS_INDEX') requiresFullOrdering = true;
    if(event.type==='PRIVATE_FUND')requiresPrivateFundOrdering=true;
  }
  if (!requiresFullOrdering && !requiresPrivateFundOrdering) {
    // Map insertion order is the original ID sequence, including identical
    // duplicates. ECMAScript stable sort preserves that order within a phase.
    const selected: AccountingEvent[] = [];
    const known = options.knownAt ? Date.parse(options.knownAt) : undefined;
    let previousDate = '';
    let ordinarySeen = false;
    let ordered = true, simpleSelections = true;
    for (const event of all.values()) {
      if ((known !== undefined && Date.parse(event.recordedAt) > known) ||
          (options.asOf && event.effectiveDate > options.asOf)) continue;
      const declaration = priorClose(event.type);
      if (event.effectiveDate < previousDate ||
          (event.effectiveDate === previousDate && ordinarySeen && declaration)) ordered = false;
      previousDate = event.effectiveDate;
      ordinarySeen = !declaration;
      // A callback can mutate the caller's event data during the subsequent
      // replay. Preserve the original detached rows and nested-wire copies.
      const copy = event.type==='OPENING_CUSTODY'||event.type==='LISTED_BOOK_EVENT_V1'?structuredClone(event):event.type==='LOAN_EXCHANGE'?mapExchangeReferences(event,id=>id):event.rightItems||event.lotReductions?mapWorkoutReferences(event,id=>id):{...event};
      if (event.borrowAllocations) copy.borrowAllocations = structuredClone(event.borrowAllocations);
      if(event.action)copy.action=structuredClone(event.action);
      if(event.trustStatement)copy.trustStatement=structuredClone(event.trustStatement);
      if (event.fxRates) copy.fxRates = {...event.fxRates};
      if (event.election) copy.election = {...event.election};
      if (event.tradeId) copy.tradeId = event.tradeId;
      if (event.declarationId) copy.declarationId = event.declarationId;
      if (event.lotSelections) {
        // Malformed lot IDs must retain the canonical resolver's errors and
        // validation order, including when the portfolio is excluded.
        if (!Array.isArray(event.lotSelections) || event.lotSelections.some(lot => !lot || typeof lot.lotId !== 'string')) {
          simpleSelections = false;
          break;
        }
        copy.lotSelections = event.lotSelections.map(selection => ({...selection}));
      }
      if (event.electedLots) copy.electedLots = event.electedLots.map(selection => ({...selection}));
      selected.push(copy);
    }
    if (simpleSelections) {
      if (!ordered) selected.sort((a,b) => a.effectiveDate.localeCompare(b.effectiveDate) ||
        Number(priorClose(b.type)) - Number(priorClose(a.type)));
      return selected;
    }
  }
  const visible = [...all.values()].filter(e => !options.knownAt || Date.parse(e.recordedAt) <= Date.parse(options.knownAt));
  const replacedBy = new Map<string, string>();
  for (const event of visible) if (event.supersedes) {
    const previous = all.get(event.supersedes);
    if (!previous || previous.portfolioId !== event.portfolioId || previous.type !== event.type || previous.action?.kind!==event.action?.kind) throw new Error('Correction must reference an event of the same portfolio and type');
    if(event.type==='PRIVATE_FUND'&&(event.instrumentId!==previous.instrumentId||event.effectiveDate!==previous.effectiveDate||
      event.privateFundInstruction?.kind!==previous.privateFundInstruction?.kind||
      (event.privateFundInstruction&&'noticeId' in event.privateFundInstruction&&previous.privateFundInstruction&&'noticeId' in previous.privateFundInstruction&&event.privateFundInstruction.noticeId!==previous.privateFundInstruction.noticeId)||
      (event.privateFundInstruction&&'transferId' in event.privateFundInstruction&&previous.privateFundInstruction&&'transferId' in previous.privateFundInstruction&&event.privateFundInstruction.transferId!==previous.privateFundInstruction.transferId)||
      (event.privateFundInstruction?.kind==='RECALL_AMEND'&&previous.privateFundInstruction?.kind==='RECALL_AMEND'&&event.privateFundInstruction.rightId!==previous.privateFundInstruction.rightId)||
      Date.parse(event.recordedAt)<=Date.parse(previous.recordedAt)))throw Error('Private fund correction requires later evidence of the same dated holder action');
    if(event.type==='LISTED_BOOK_EVENT_V1'&&(event.instrumentId!==previous.instrumentId||event.effectiveDate!==previous.effectiveDate||
      event.listedInstruction?.op!=='settleFuture'||previous.listedInstruction?.op!=='settleFuture'||
      event.listedInstruction.instrument!==previous.listedInstruction.instrument||Date.parse(event.recordedAt)<=Date.parse(previous.recordedAt)))
      throw new Error('Listed correction requires later evidence of the same dated futures settlement');
    if(event.type==='TIPS_INDEX'&&(event.instrumentId!==previous.instrumentId||event.factorDate!==previous.factorDate||event.effectiveDate!==previous.effectiveDate))throw new Error('Indexed Treasury revision must keep its original security and factor date');
    if (Date.parse(previous.recordedAt) > Date.parse(event.recordedAt)) throw new Error('Correction predates its original');
    if (replacedBy.has(previous.id)) throw new Error('Branching corrections are ambiguous; supersede the latest revision');
    replacedBy.set(previous.id, event.id);
  }
  const latest = (id: string) => {
    const seen = new Set<string>();
    while (replacedBy.has(id)) {
      if (seen.has(id)) throw new Error('Correction cycle');
      seen.add(id); id = replacedBy.get(id)!;
    }
    return id;
  };
  // Imported lot IDs belong to the statement, not the event-ID namespace.
  // A correction to an unrelated event sharing its string must not rename a lot.
  const custodyLotOwners=new Map<string,Set<string>>();
  for(const event of visible)if(event.type==='OPENING_CUSTODY'&&!replacedBy.has(event.id)){
    for(const row of event.openingCustody?.lots??[]){
      const key=JSON.stringify([event.portfolioId,row.instrumentId]);
      const owners=custodyLotOwners.get(key)??new Set<string>();
      owners.add(row.lotId);custodyLotOwners.set(key,owners);
    }
  }
  // Corporate-action successor lots encode the action and predecessor lot.
  const latestLot = (id:string, portfolio:string, instrument:string|undefined, saleDate:string, depth=0):string => {
    if(custodyLotOwners.size && custodyLotOwners.get(JSON.stringify([portfolio,instrument]))?.has(id))return id;
    const revised=latest(id);
    if(!id.startsWith('[') || depth>=64 || !replacedBy.size)return revised;
    // A real BUY can use a JSON-shaped ID. Its correction is authoritative only
    // in its own book; another portfolio may have a generated lot with that ID.
    const trade=all.get(revised);
    if((trade?.type==='BUY'||trade?.type==='STRUCTURED_BUY'||trade?.type==='LOAN_DRAW'||trade?.type==='LOAN_CAPITALIZE' || trade?.action?.kind==='FUND_CONFIRM') && trade.portfolioId===portfolio && trade.instrumentId===instrument &&
       trade.effectiveDate<=saleDate && (!options.knownAt || Date.parse(trade.recordedAt)<=Date.parse(options.knownAt)))return revised;
    let parts:unknown;
    try {parts=JSON.parse(id)} catch {return revised}
    if(Array.isArray(parts)&&parts.length===5&&parts[0]==='LOAN_EXCHANGE'&&parts.every(s=>typeof s==='string')){
      const exchange=all.get(latest(parts[1]));
      if(exchange?.type==='LOAN_EXCHANGE'&&exchange.portfolioId===portfolio&&exchange.instrumentId===parts[2]&&parts[4]===instrument&&
        exchange.exchangeLegs?.some(leg=>leg.targetInstrumentId===instrument))
        return exchangeLotId(exchange.id,parts[2],latestLot(parts[3],portfolio,parts[2],saleDate,depth+1),parts[4]);
      return revised;
    }
    if(!Array.isArray(parts)||parts.length!==2||typeof parts[0]!=='string'||typeof parts[1]!=='string')return revised;
    // Revised terms determine both the successor's book and its predecessor's
    // book. A corrected merger can redirect shares to a new target.
    const actionId=latest(parts[0]);
    if(parts[1]==='DELIVERED_BOND'&&all.get(actionId)?.type==='CDS_PHYSICAL_SETTLE'&&all.get(actionId)?.portfolioId===portfolio)return JSON.stringify([actionId,parts[1]]);
    const action=all.get(actionId);
    if((action?.type!=='SECURITY_ACTION' && action?.type!=='EQUITY_SPINOFF' && action?.type!=='EQUITY_MERGER') || action.portfolioId!==portfolio || (action.action?.kind==='SPLIT'?action.instrumentId:action.targetInstrumentId)!==instrument)return revised;
    return JSON.stringify([actionId,latestLot(parts[1],portfolio,action.instrumentId,saleDate,depth+1)]);
  };
  // External register evidence retains its supplied identifier. If the same
  // evidence is an actual register in the local counterparty book, its
  // supersessions share the register's logical identity at this knownAt.
  function counterpartyRegister(e:AccountingEvent,id:string):string {
    const register=all.get(id);
    return register?.type==='BOND_REGISTER'&&register.instrumentId===e.instrumentId&&register.portfolioId!==e.portfolioId?latest(id):id;
  }
  const revisedAction=(e:AccountingEvent)=>{
    const a=structuredClone(e.action!);
    if(a.kind==='MIXED_MERGER'&&'recognizedGainByLot' in a.book)
      for(const row of a.book.recognizedGainByLot)row.lotId=latestLot(row.lotId,e.portfolioId,e.instrumentId,e.effectiveDate);
    return a;
  };
  function latestOtcLot(id:string,portfolio:string,instrument?:string){
    const revised=latest(id),direct=all.get(revised);
    if(direct?.type==='OTC_OPEN'&&direct.portfolioId===portfolio&&direct.instrumentId===instrument||!id.startsWith('['))return revised;
    let parts:unknown;try{parts=JSON.parse(id)}catch{return revised;}
    if(!Array.isArray(parts)||parts.length!==2||typeof parts[0]!=='string'||parts[1]!=='UNDERLYING_SWAP')return revised;
    const exercise=all.get(latest(parts[0]));
    return exercise?.type==='SWAPTION_EXERCISE'&&exercise.portfolioId===portfolio?JSON.stringify([exercise.id,parts[1]]):revised;
  }
  function revisedOtcGroup(id:string,e:AccountingEvent) {
    const parts:unknown=JSON.parse(id);
    if(!Array.isArray(parts)||parts.length!==3||!parts.every(x=>typeof x==='string'))throw new Error('Invalid OTC obligation identity');
    return JSON.stringify([latestOtcLot(parts[0],e.portfolioId,e.instrumentId),latest(parts[1]),parts[2]]);
  }
  for (const id of replacedBy.keys()) latest(id);
  // Revisions keep their original event's sequence within an economic date.
  const sequence = new Map<string, number>();
  let ordinal = 0;
  for (const event of all.values()) { const id = latest(event.id); if (!sequence.has(id)) sequence.set(id, ordinal); ordinal++; }
  const ordered=visible.filter(e => !replacedBy.has(e.id) && (!options.asOf || e.effectiveDate <= options.asOf))
    .map(e => ({ ...(e.type==='OPENING_CUSTODY'||e.type==='LISTED_BOOK_EVENT_V1'||e.type==='PRIVATE_FUND'?structuredClone(e):e.type==='LOAN_EXCHANGE'?mapExchangeReferences(e,id=>latestLot(id,e.portfolioId,e.instrumentId,e.effectiveDate)):e.rightItems||e.lotReductions?mapWorkoutReferences(e,latest,id=>latestLot(id,e.portfolioId,e.instrumentId,e.effectiveDate)):e), ...(e.lotId ? {lotId:latestLot(e.lotId,e.portfolioId,e.type==='SECURITY_COLLATERAL_POST'?e.collateralInstrumentId:e.type==='REPO_SUBSTITUTE'?e.newCollateralInstrumentId:e.instrumentId,e.effectiveDate)} : {}), ...(e.borrowAllocations ? {borrowAllocations:structuredClone(e.borrowAllocations)} : {}), ...(e.action?{action:revisedAction(e)}:{}), ...(e.bondLotId?{bondLotId:latestLot(e.bondLotId,e.portfolioId,undefined,e.effectiveDate)}:{}), ...(e.otcLotId?{otcLotId:latestOtcLot(e.otcLotId,e.portfolioId,e.instrumentId)}:{}), ...((e.type==='OTC_PAYMENT'||e.type==='XCCY_PAYMENT')&&e.obligationId?{obligationId:revisedOtcGroup(e.obligationId,e)}:{}), ...(e.election ? {election:{...e.election}} : {}), ...(e.fxRates ? { fxRates: {...e.fxRates} } : {}), ...(e.trustStatement?{trustStatement:structuredClone(e.trustStatement)}:{}),...(structuredEvent(e)&&e.noticeId?{noticeId:latest(e.noticeId)}:{}),...(structuredEvent(e)&&e.registerId?{registerId:latest(e.registerId)}:{}),...(structuredEvent(e)&&e.effectId?{effectId:latest(e.effectId)}:{}),...(e.holderFixEventId?{holderFixEventId:latest(e.holderFixEventId)}:{}), ...(e.tradeId ? { tradeId: latest(e.tradeId) } : {}), ...(e.declarationId ? {declarationId:latest(e.declarationId)} : {}), ...(e.registerEventId ? {registerEventId:latest(e.registerEventId)} : {}), ...(e.fixEventId ? {fixEventId:latest(e.fixEventId)} : {}), ...(e.counterpartyRegisterEventId ? {counterpartyRegisterEventId:counterpartyRegister(e,e.counterpartyRegisterEventId)} : {}), ...(e.electedLots ? {electedLots:e.electedLots.map(selection=>({...selection,lotId:latestLot(selection.lotId,e.portfolioId,e.instrumentId,e.effectiveDate)}))} : {}), ...(e.lotSelections ? { lotSelections: e.lotSelections.map(selection => ({ ...selection, lotId: latestLot(selection.lotId,e.portfolioId,e.instrumentId,e.effectiveDate) })) } : {}) }))
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || Number(priorClose(b.type))-Number(priorClose(a.type)) || Number(b.type==='TIPS_INDEX')-Number(a.type==='TIPS_INDEX') || sequence.get(a.id)! - sequence.get(b.id)!);
  if(requiresPrivateFundOrdering)orderPrivateFundEvents(ordered);
  return ordered;
}
function emptyState(portfolioId: string): PortfolioState {
  return { portfolioId, cash: '0', receivable: '0', payable: '0', contributedCapital: '0', realizedPnl: '0', income: '0', fees: '0', purchasedAccrued: '0', positions: new Map(), journals: [], disposals: [], lotIncome: [], basisAdjustments: [], pendingTrades: new Map() };
}
function emptyPosition(instrumentId: string): Position { return { instrumentId, quantity: '0', lots: [], realizedPnl: '0', income: '0' }; }

// Only the cursor owns detached rows returned by selectEvents. A private token
// also keeps ordinary JavaScript callers from enabling this path with a flag.
const selectedHistoryToken = Symbol('selected history');
let applySelectedHistoryEvent: (engine: AccountingEngine, event: AccountingEvent) => void;

// The query-private engine never builds a duplicate index. A checkpoint only
// belongs to the selector that validated its complete source log.
interface HistoricalState {
  physicalEventIdentities?:Map<string,string>;
  states: Map<string,PortfolioState>;
  heads:number[];
  lastDate:string;
  lastOrdinaryDate:string;
  revision:number;
}
let saveHistoryState:(engine:AccountingEngine)=>Buffer;
let loadHistoryState:(engine:AccountingEngine,buffer:Buffer)=>void;

export class AccountingEngine {
  static {
    const apply = AccountingEngine.prototype.applyInternal;
    applySelectedHistoryEvent = (engine, event) => apply.call(engine, event, false, selectedHistoryToken);
    saveHistoryState=engine=>{
      const heads:number[]=[];
      for(const state of engine.states.values()) for(const position of state.positions.values()) heads.push(engine.lotHeads.get(position)??0);
      return serialize({...(engine.physicalDeliveries?{physicalEventIdentities:engine.seen as Map<string,string>}:{}),states:engine.states,heads,lastDate:engine.lastDate,lastOrdinaryDate:engine.lastOrdinaryDate,revision:engine.revision} satisfies HistoricalState);
    };
    loadHistoryState=(engine,buffer)=>{
      const saved=deserialize(buffer) as HistoricalState;
      engine.states=saved.states;
      if(saved.physicalEventIdentities)engine.seen=saved.physicalEventIdentities;
      let index=0;
      for(const state of saved.states.values()) for(const position of state.positions.values()) engine.lotHeads.set(position,saved.heads[index++]);
      engine.lastDate=saved.lastDate;
      engine.lastOrdinaryDate=saved.lastOrdinaryDate;
      engine.revision=saved.revision;
    };
  }
  states = new Map<string, PortfolioState>();
  readonly instruments = new Map<string, Instrument>();
  readonly modules = new Map<AssetClass, InstrumentModule>();
  private seen: IdentityIndex = new Map<string, string>();
  private revision = 0;
  private lastDate = '';
  private lastOrdinaryDate = '';
  private lotHeads = new WeakMap<Position, number>();
  private schedules = new Map<string, readonly string[]>();
  private tracksSettledEquity = false;
  private hasForeignSecurities = false;
  private physicalDeliveries=false;
  private pooledBooks = new Map<string, Set<string>>();
  constructor(instruments: Instrument[], readonly options: EngineOptions = {}) {
    const copiedOptions: EngineOptions = { ...options,...(options.instrumentFacts?{instrumentFacts:Object.freeze(options.instrumentFacts.map(f=>Object.freeze({...f,levels:Object.freeze({...f.levels})})))}:{}),
      ...(options.financingAudit ? {retainJournals:true, retainDisposals:true} : {}),
      ...(options.modules ? { modules: [...options.modules] } : {}),
      ...(options.portfolioDisposalMethods ? { portfolioDisposalMethods: { ...options.portfolioDisposalMethods } } : {}),
      ...(options.pooledAverageCostBooks ? { pooledAverageCostBooks: Object.fromEntries(Object.entries(options.pooledAverageCostBooks).map(([id, instrumentIds]) => {
        if (!Array.isArray(instrumentIds)) throw new Error('Invalid pooled-average book policy');
        return [id, [...instrumentIds]];
      })) } : {}),
    };
    if (copiedOptions.modules) Object.freeze(copiedOptions.modules);
    if (copiedOptions.portfolioDisposalMethods) Object.freeze(copiedOptions.portfolioDisposalMethods);
    if (copiedOptions.pooledAverageCostBooks) { for (const ids of Object.values(copiedOptions.pooledAverageCostBooks)) Object.freeze(ids); Object.freeze(copiedOptions.pooledAverageCostBooks); }
    this.options = Object.freeze(copiedOptions);
    validateDisposalMethod(options.defaultDisposalMethod ?? 'FIFO');
    for (const method of Object.values(options.portfolioDisposalMethods ?? {})) validateDisposalMethod(method);
    for (const module of options.modules ?? defaultModules) {
      if (this.modules.has(module.assetClass)) throw new Error(`Duplicate module ${module.assetClass}`);
      this.modules.set(module.assetClass, module);
    }
    const assignmentMarkKeys=new Set(instruments.filter(i=>i.effectiveInterest?.assignmentDate!==undefined).map(i=>'CLAIM:'+i.id));
    for (const instrument of instruments) {
      if(assignmentMarkKeys.has(instrument.id))throw new Error('Instrument ID conflicts with a discounted claim mark');
      if(typeof instrument.id==='string' && instrument.id.startsWith('FX:'))throw new Error('Instrument IDs beginning FX: are reserved for currency marks');
      if (this.instruments.has(instrument.id)) throw new Error(`Duplicate instrument ${instrument.id}`);
      const module = this.modules.get(instrument.assetClass);
      if (!module) throw new Error(`Unsupported asset class ${instrument.assetClass}`);
      if(instrument.treasuryFrn!==undefined&&instrument.assetClass!=='floating-rate-note')throw new Error('Treasury FRN terms require a floating-rate note');
      if(instrument.privateFundTerms&&instrument.assetClass!=='private-fund')throw Error('LP terms require private-fund class');
      if(instrument.otcTerms&&!['fx-forward','swap','otc-rate-option'].includes(instrument.assetClass))throw new Error('Invalid OTC instrument class');
      module.validate(instrument);
      if(instrument.absTerms&&instrument.assetClass!=='abs-class')throw new Error('ABS terms require the declared class instrument');
      if(instrument.structuredTerms&&instrument.assetClass!=='agency-mbs')throw new Error('Structured terms require structured instrument');
      if(instrument.assetClass!=='loan' && (instrument.loanTerms!==undefined||instrument.creditTerms!==undefined))throw new Error('Loan terms require a loan instrument');
      const t=instrument.otcTerms;
      if((t?.profile==='USD_CDS_V1'&&t.settlementMode==='PHYSICAL_BOND')||(t?.profile==='USD_EUROPEAN_SWAPTION_V1'&&t.settlementMode==='PHYSICAL_OIS'))this.physicalDeliveries=true;
      if(instrument.tipsTerms)validateTips(instrument);
      validateEntitlement(instrument);validateEirTerms(instrument);
      if(instrument.currency!=='USD'||instrument.couponEntitlement||instrument.effectiveInterest||instrument.nominalDebtTerms||instrument.tipsTerms||instrument.treasuryFrn||instrument.securityCashPolicy)this.hasForeignSecurities=true;
      if(instrument.noteTerms&&[...this.instruments.values()].some(other=>other.noteTerms?.issuerId===instrument.noteTerms!.issuerId&&other.noteTerms.securityId===instrument.noteTerms!.securityId))throw new Error('Duplicate issuer and note security identity');
      const copy = { ...instrument,...(instrument.noteTerms?{noteTerms:freezeNoteTerms(instrument)}:{}),...(instrument.privateShareTerms?{privateShareTerms:freezePrivateShares(instrument,this.instruments.values())}:{}), ...(instrument.privateFundTerms?{privateFundTerms:Object.freeze({...instrument.privateFundTerms})}:{}), ...(instrument.absTerms?{absTerms:immutableAbsTerms(instrument.absTerms)}:{}), ...(instrument.structuredTerms?{structuredTerms:immutableStructuredTerms(instrument.structuredTerms)}:{}), ...(instrument.creditTerms?{creditTerms:Object.freeze({...instrument.creditTerms})}:{}), ...(instrument.loanTerms?{loanTerms:Object.freeze({...instrument.loanTerms})}:{}),...(instrument.nominalDebtTerms?{nominalDebtTerms:freezeNominalTerms(instrument)}:{}),...(instrument.tipsTerms?{tipsTerms:Object.freeze({...instrument.tipsTerms})}:{}), ...(instrument.treasuryFrn?{treasuryFrn:freezeFrn(instrument.treasuryFrn)}:{}), ...(instrument.effectiveInterest?{effectiveInterest:Object.freeze({...instrument.effectiveInterest,...(instrument.effectiveInterest.recognitionFx?{recognitionFx:Object.freeze({...instrument.effectiveInterest.recognitionFx})}:{}),recognitionDates:Object.freeze([...instrument.effectiveInterest.recognitionDates])})}:{}), ...(instrument.listedTerms?{listedTerms:freezeListedTerms(instrument)}:{}), ...(instrument.rightsTerms?{rightsTerms:Object.freeze({...instrument.rightsTerms})}:{}), ...(instrument.otcTerms?{otcTerms:immutableOtcTerms(instrument.otcTerms)}:{}), ...(instrument.couponEntitlement?{couponEntitlement:Object.freeze({...instrument.couponEntitlement})}:{}), ...(instrument.schedule === undefined ? {} : {schedule: immutableBondSchedule(instrument.schedule)}), ...(instrument.paymentDates ? {paymentDates: Object.freeze([...instrument.paymentDates])} : {}) };
      this.instruments.set(instrument.id, instrument.privateFundTerms || instrument.otcTerms || instrument.assetClass==='loan' || instrument.absTerms || instrument.structuredTerms || isTermAsset(instrument.assetClass) || instrument.securityCashPolicy ? Object.freeze(copy) : copy);
      if (instrument.assetClass === 'repo' && instrument.repoSide === 'BORROW') this.tracksSettledEquity = true;
      if (instrument.assetClass === 'bond') this.schedules.set(instrument.id, new D(instrument.couponRate!).isZero() ? [] : bondPaymentDates(copy));
    }
    validateStructuredCatalog(this.instruments.values());
    for(const i of this.instruments.values())checkActionInstrument(i,this.instruments);
    if(this.options.instrumentFacts)bindNoteObservations(this.instruments,this.options.instrumentFacts,this.options.factKnownAt);
    for (const [portfolioId, instrumentIds] of Object.entries(options.pooledAverageCostBooks ?? {})) {
      if (!portfolioId || !Array.isArray(instrumentIds) || new Set(instrumentIds).size !== instrumentIds.length) throw new Error('Invalid pooled-average book policy');
      for (const id of instrumentIds) if (!this.instruments.has(id)) throw new Error(`Unknown pooled-average instrument ${id}`);
      for (const id of instrumentIds) if (this.instruments.get(id)?.privateFundTerms || this.instruments.get(id)?.otcTerms || this.instruments.get(id)?.assetClass==='future' || isTermAsset(this.instruments.get(id)!.assetClass)&&!this.instruments.get(id)!.treasuryFrn) throw new Error('Contracts do not support pooled average cost');
      this.pooledBooks.set(portfolioId, new Set(instrumentIds));
    }
  }
  replay(events: AccountingEvent[], options: ReplayOptions = {}): Map<string, PortfolioState> {
    const next = new AccountingEngine([...this.instruments.values()], {...this.options,factKnownAt:options.knownAt??this.options.factKnownAt});
    for (const event of selectEvents(events, options)) next.applyInternal(event, true);
    if(options.knownAt&&[...next.instruments.values()].some(i=>i.privateShareTerms||i.noteTerms))for(const s of next.states.values())s.valuationKnownAt=options.knownAt;
    for(const [id,i] of next.instruments)if(i.noteTerms)this.instruments.set(id,i);
    this.states = next.states; this.seen = next.seen; this.lastDate = next.lastDate; this.lastOrdinaryDate=next.lastOrdinaryDate; this.lotHeads = next.lotHeads;
    this.revision++;
    return this.states;
  }
  /** Validate an append batch without changing this engine. The owner commits durable storage
   * first, then calls commit synchronously. Discarding a preparation needs no rollback.
   * Corrections/backdated events require full replay and raise ReplayRequiredError.
   */
  prepareBatch(events: AccountingEvent[]): PreparedBatch {
    const baseRevision = this.revision;
    const identities = new Map<string, string>();
    const baseIdentity = this.seen;
    const overlay: IdentityIndex = { get: id => identities.get(id) ?? baseIdentity.get(id), set: (id, identity) => identities.set(id, identity) };
    const touched = new Map<string, Set<string>>();
    for (const event of events) {
      let instruments = touched.get(event.portfolioId);
      if (!instruments) touched.set(event.portfolioId, instruments = new Set());
      if (event.instrumentId) instruments.add(event.instrumentId);
      if (event.targetInstrumentId) instruments.add(event.targetInstrumentId);
      if(event.type==='LOAN_EXCHANGE')for(const leg of event.exchangeLegs??[])instruments.add(leg.targetInstrumentId);
    }
    // Immutable instrument definitions, schedules, options and modules are shared. No constructor
    // work or history-sized fingerprint copy is needed for an append.
    const staged = Object.create(AccountingEngine.prototype) as AccountingEngine;
    Object.assign(staged, {
      options: this.options, instruments: this.instruments, modules: this.modules,
      schedules: this.schedules, physicalDeliveries:this.physicalDeliveries, hasForeignSecurities:this.hasForeignSecurities, tracksSettledEquity: this.tracksSettledEquity, pooledBooks: this.pooledBooks, seen: overlay,
      lastDate: this.lastDate, lastOrdinaryDate:this.lastOrdinaryDate, revision: baseRevision, states: new Map(this.states), lotHeads: new WeakMap<Position, number>(),
    });
    for (const [portfolioId, instrumentIds] of touched) {
      const original = this.states.get(portfolioId);
      if (!original) continue;
      const clone: PortfolioState = { ...original, ...(original.financing ? {financing:structuredClone(original.financing)} : {}), positions: new Map(original.positions), pendingTrades: new Map(original.pendingTrades),
        ...(original.securityRegisters?{securityRegisters:structuredClone(original.securityRegisters),cashClaims:structuredClone(original.cashClaims),
          basicReservations:structuredClone(original.basicReservations),rightsOwners:structuredClone(original.rightsOwners),rightsIssued:structuredClone(original.rightsIssued),rightsExercised:structuredClone(original.rightsExercised),oversubRequests:structuredClone(original.oversubRequests)}:{}),
        journals: [...original.journals], disposals: original.disposals ? [...original.disposals] : undefined,
        lotIncome: original.lotIncome ? [...original.lotIncome] : undefined, basisAdjustments: original.basisAdjustments ? [...original.basisAdjustments] : undefined,
      };
      for (const id of instrumentIds) {
        const position = original.positions.get(id);
        if (!position) continue;
        const copy: Position = { ...position, ...(position.privateFund?{privateFund:structuredClone(position.privateFund)}:{}), ...(position.otcLots?{otcLots:structuredClone(position.otcLots)}:{}), lots: position.lots.map(lot => ({ ...lot })), ...(position.paidCouponDates ? { paidCouponDates: [...position.paidCouponDates] } : {}) };
        clone.positions.set(id, copy); staged.lotHeads.set(copy, this.lotHeads.get(position) ?? 0);
      }
      staged.states.set(portfolioId, clone);
    }
    for (const event of events) staged.apply(event);
    let committed = false;
    return { commit: () => {
      if (committed) throw new Error('Prepared batch has already been committed');
      if (this.revision !== baseRevision) throw new Error('Prepared batch is stale; validate against the current engine');
      for (const portfolioId of touched.keys()) {
        const state = staged.states.get(portfolioId);
        if (!state) continue;
        this.states.set(portfolioId, state);
        for (const position of state.positions.values()) if (staged.lotHeads.has(position)) this.lotHeads.set(position, staged.lotHeads.get(position)!);
      }
      for (const [id, identity] of identities) this.seen.set(id, identity);
      this.lastDate = staged.lastDate; this.lastOrdinaryDate=staged.lastOrdinaryDate; this.revision = staged.revision;
      committed = true;
    } };
  }
  apply(event: AccountingEvent): void { this.applyInternal(event, false); }
  private applyInternal(event: AccountingEvent, replay: boolean, origin?: typeof selectedHistoryToken): void {
    if (!event.id || !event.portfolioId) throw new Error('Event and portfolio IDs are required');
    let fingerprint: string | undefined;
    if (origin === selectedHistoryToken && !this.physicalDeliveries) {
      // selectEvents checked duplicates across the full input. Unusual nested
      // payloads still undergo canonicalization to preserve serialization errors.
      if (Object.values(event).some(value => value != null && typeof value !== 'string')) canonical(event);
    } else {
      fingerprint = canonical(event);
      const old = this.seen.get(event.id);
      if (old !== undefined) { if (old !== fingerprint) throw new Error(`Conflicting duplicate event ${event.id}`); return; }
    }
    if (event.supersedes && !replay) throw new ReplayRequiredError('Corrections require historical replay');
    if (event.type !== 'SELL' && event.type !== 'STRUCTURED_SELL' && event.type !== 'LOAN_REPAY' && event.type !== 'LOAN_CHARGE_OFF' && event.type !== 'SHORT_COVER' && event.type!=='SECURITY_ACTION' && (event.disposalMethod !== undefined || event.lotSelections !== undefined)) throw new Error('Disposal instructions are only valid on SELL events');
    validDate(event.effectiveDate); validTimestamp(event.recordedAt);
    // Canonical history begins each date with all declarations. Consecutive
    // declarations preserve prior-close ownership; ordinary same-day events
    // may change it and still require canonical replay for a late declaration.
    if (!replay && priorClose(event.type) && event.effectiveDate===this.lastOrdinaryDate) throw new ReplayRequiredError('Same-day entitlement requires replay');
    if (event.effectiveDate < this.lastDate) throw new ReplayRequiredError('Out-of-order event; use replay');
    if(event.openingCustody!==undefined && event.type!=='OPENING_CUSTODY')throw Error('Unexpected opening custody statement');
    const state = this.states.get(event.portfolioId) ?? emptyState(event.portfolioId);
    if(state.openingDate && event.type!=='OPENING_CUSTODY' && event.effectiveDate<=state.openingDate)
      throw Error('Activity must follow the opening custody statement close');
    if(state.financing && event.instrumentId && ['EQUITY_SPLIT','EQUITY_MERGER','EQUITY_SPINOFF','EQUITY_CASH_TENDER','DIVIDEND'].includes(event.type)){
      const affected=state.financing.custody.some(c=>c.instrumentId===event.instrumentId && (new D(c.ownedLoaned).gt(0)||new D(c.ownedPledged).gt(0)||
        (event.type!=='DIVIDEND' && new D(c.originalQuantity).gt(c.returned))));
      const pledged=state.financing.collateral.some(c=>c.assetKind==='SECURITY'&&c.instrumentIdOrCurrency===event.instrumentId&&new D(c.quantityOrLocalCash).gt(0));
      if(affected||(pledged&&event.type!=='DIVIDEND'))throw new Error('Financing-aware corporate action registration required');
    }
    const journal: JournalEntry[] = [];
    let balance = new D(0);
    // Positive value is a debit; negative value is a credit.
    const post = (account: string, signed: InstanceType<typeof D>, lotId?: string,local?:InstanceType<typeof D>,currency?:string,obligationId?:string|null, journalInstrumentId=event.instrumentId) => {
      if (signed.isZero() && (!local || local.isZero())) return;
      assertLedgerAmount(signed, 'journal posting');
      balance = balance.add(signed);
      if (this.options.retainJournals !== false) {
        const pooledCash=!isOtcEvent(event.type)&&currency!==undefined && (account==='cash'||account.startsWith('cash:')||account==='cash_fx_realized');
        const claimId=obligationId===undefined?event.obligationId:obligationId;
        journal.push({eventId:event.id,portfolioId:event.portfolioId,effectiveDate:event.effectiveDate,account,
          debit:signed.gt(0)?signed.toFixed():'0',credit:signed.lt(0)?signed.neg().toFixed():'0',
          ...(!pooledCash&&journalInstrumentId?{instrumentId:journalInstrumentId}:{}),...(lotId?{lotId}:{}),
          ...(local&&currency?{...(!pooledCash&&event.contractId?{contractId:event.contractId}:{}),...(!pooledCash&&claimId?{obligationId:claimId}:{}),
            currency,localDebit:local.gt(0)?local.toFixed():'0',localCredit:local.lt(0)?local.neg().toFixed():'0'}:{})});
      }
    };
    const changes: Partial<PortfolioState> = {};
    let commit = () => {};
    const foreign = this.hasForeignSecurities && event.instrumentId ? this.instruments.get(event.instrumentId) : undefined;
    const registered=event.instrumentId?this.instruments.get(event.instrumentId):undefined;
    const holderEvent=event.type==='NOTE_HOLDER_FIX'||event.type==='NOTE_CASH_PAYMENT';
    const through=registered?.noteTerms&&!holderEvent?noteTrade(registered,state.positions.get(registered.id),event):undefined;
    const privateDistribution=event.type==='PRIVATE_SHARE_DISTRIBUTION_FIX'||event.type==='PRIVATE_SHARE_DISTRIBUTION_PAY';
    if(event.targetInstrumentId&&(this.instruments.get(event.targetInstrumentId)?.privateShareTerms||this.instruments.get(event.targetInstrumentId)?.noteTerms))throw new Error('Unconfirmed delivery into a private legal share class');
    const pending=event.type==='SETTLE'?state.pendingTrades.get(event.tradeId??''):undefined;
    if(pending?.instrumentId&&(this.instruments.get(pending.instrumentId)?.privateShareTerms||this.instruments.get(pending.instrumentId)?.noteTerms)&&pending.settlementDate!==event.effectiveDate)throw new Error('Late private share trade settlement');
    if(registered?.privateShareTerms&&!privateDistribution)guardPrivateTrade(registered,state.positions.get(registered.id),event);
    if(event.type==='BOND_REDEEM'&&event.amount!==undefined&&!foreign?.tipsTerms)throw new Error('Confirmed redemption cash requires indexed Treasury terms');
    if(event.type==='REPO_OPEN'&&foreign?.collateralInstrumentId&&this.instruments.get(foreign.collateralInstrumentId)?.securityCashPolicy)
      throw Error('Security cash profile does not support repo collateral');
    if (!isFinancingEvent(event.type)&&(foreign?.securityCashPolicy || event.type==='SECURITY_ACTION' || event.action!==undefined ||
        event.targetInstrumentId&&this.instruments.get(event.targetInstrumentId)?.securityCashPolicy))
      checkSecurityEvent(state,event,foreign,this.instruments);
    if(state.hasBondConversions&&['DIVIDEND','EQUITY_SPLIT','EQUITY_MERGER','EQUITY_SPINOFF','EQUITY_CASH_TENDER'].includes(event.type)&&
        [...state.positions.values()].some(p=>p.bondConversions?.some(r=>r.targetInstrumentId===event.instrumentId&&r.status==='PENDING'&&new D(r.wholeShares).gt(0))))throw new Error('Pending convertible share delivery requires adjusted entitlement before a target corporate action');
    const loan = event.instrumentId ? this.instruments.get(event.instrumentId) : undefined;
    const workout=isWorkoutEvent(event);
    const exchange=event.type==='LOAN_EXCHANGE';
    const structured=structuredEvent(event);
    if(!structured)rejectMisplacedStructuredFields(event);
    if(!exchange&&!structured){
      rejectMisplacedExchangeFields(event);
      if(!workout){rejectMisplacedWorkoutFields(event);if(!isLoanEvent(event))rejectMisplacedLoanFields(event);}
    }
    if(event.type==='OPENING_CUSTODY'){
      if(this.states.has(event.portfolioId))throw Error('Opening custody must be the first portfolio event');
      commit=planOpeningCustody(state,event,this.instruments,id=>this.pooledBooks.get(event.portfolioId)?.has(id)??false,
        (account,amount,lot,id)=>post(account,amount,lot,undefined,undefined,undefined,id));
    }else if(structured||loan?.structuredTerms||loan?.absTerms){
      if(!loan)throw new Error('Unknown structured instrument');
      const policies=this.options.portfolioDisposalMethods,method=policies&&Object.hasOwn(policies,event.portfolioId)?policies[event.portfolioId]:this.options.defaultDisposalMethod;
      commit=planStructured(state,event,loan,this.pooledBooks.get(event.portfolioId)?.has(loan.id)??false,method??'FIFO',post,this.options.retainDisposals!==false,this.states.values());
    }else if(exchange){
      if(!loan)throw new Error('Unknown exchange source instrument');
      commit=planLoanExchange(state,event,loan,this.instruments,this.pooledBooks.get(event.portfolioId),(account,value,lot,postingInstrument,local)=>post(account,value,lot,local,local?'USD':undefined,undefined,postingInstrument),this.options.retainDisposals!==false);
    }else if (loan?.assetClass==='loan' || isLoanEvent(event) || workout) {
      if(!loan)throw new Error('Unknown loan instrument');
      const policies=this.options.portfolioDisposalMethods;
      const method=policies&&Object.hasOwn(policies,event.portfolioId)?policies[event.portfolioId]:this.options.defaultDisposalMethod;
      commit=(workout?planWorkout:planLoanEvent)(state,event,loan,this.pooledBooks.get(event.portfolioId)?.has(loan.id)??false,method??'FIFO',post,this.options.retainDisposals!==false);
    } else if(event.type==='BOND_CONVERT_PHYSICAL'||event.type==='BOND_CONVERSION_DELIVERY'){
      if(!foreign?.nominalDebtTerms)throw new Error('Physical convertible bond required');
      commit=planPhysicalConversion(state,foreign,event,this.instruments,this.pooledBooks.get(event.portfolioId)?.has(event.targetInstrumentId??'')??false,(account,value,lot,postingInstrument)=>post(account,value,lot,undefined,undefined,undefined,postingInstrument),this.options.retainDisposals!==false);
    }else if(isBondOptionEvent(event.type)){
      if(!foreign?.nominalDebtTerms)throw new Error('Bond option terms required');
      commit=planBondOption(state,foreign,event,post,this.options.retainDisposals!==false);
    }else if(event.type==='BOND_PRINCIPAL_PAYMENT'){
      if(!foreign?.nominalDebtTerms)throw new Error('Scheduled principal terms required');
      commit=planPrincipalPayment(state,foreign,event,post,this.options.retainDisposals!==false);
    } else if(foreign?.tipsTerms){
      const policies=this.options.portfolioDisposalMethods;
      const method=policies&&Object.hasOwn(policies,event.portfolioId)?policies[event.portfolioId]:this.options.defaultDisposalMethod;
      commit=planTips(state,foreign,event,this.states.values(),method??'FIFO',this.pooledBooks.get(event.portfolioId)?.has(foreign.id)??false,post,this.options.retainDisposals!==false);
    } else if(event.type==='PRIVATE_FUND')commit=planPrivateFund(state,event,this.instruments.get(event.instrumentId??''),post);
    else if(event.instrumentId&&this.instruments.get(event.instrumentId)?.privateFundTerms)throw Error('Use registered LP notice lifecycle');
    else if(event.type==='LISTED_BOOK_EVENT_V1'){

      for(const key of Object.keys(event))if(!envelopeFields.includes(key)&&key!=='instrumentId'&&key!=='listedInstruction')throw new Error('Unexpected listed event field '+key);
      commit=planNativeListed(state,event,this.instruments,post,id=>this.pooledBooks.get(event.portfolioId)?.has(id)??false,this.options.retainDisposals!==false);
    } else if(event.instrumentId&&this.instruments.get(event.instrumentId)?.listedTerms){
      throw new Error('Use listed terms and explicit lifecycle instruction for '+event.instrumentId);
    }
    else if (isFinancingEvent(event.type)) {
      commit = planFinancing(state,event,event.type,this.instruments,this.modules,post);
    } else if(event.type==='SECURITY_ACTION'){
      const policy=this.options.portfolioDisposalMethods;
      commit=planSecurityAction(state,event,foreign!,this.instruments,this.modules,id=>this.pooledBooks.get(event.portfolioId)?.has(id)??false,
        policy&&Object.hasOwn(policy,event.portfolioId)?policy[event.portfolioId]:this.options.defaultDisposalMethod??'FIFO',(account,value,lot,instrument)=>post(account,value,lot,undefined,undefined,undefined,instrument),this.options.retainDisposals!==false,this.states);
    } else if(event.instrumentId&&this.instruments.get(event.instrumentId)?.otcTerms&&!isOtcEvent(event.type))throw new Error('Use the declared OTC contract lifecycle');
    else if(isOtcEvent(event.type))commit=planOtcEvent(state,event,event.type,this.instruments,
      (account,value,lot,claim,currency,local,postingInstrument)=>post(account,value,lot,local,currency,claim??null,postingInstrument),this.options.retainDisposals!==false,this.pooledBooks.get(event.portfolioId),id=>this.seen.get(id)!==undefined);
    else if(holderEvent){if(!registered?.noteTerms)throw new Error('Registered contingent note required');commit=planNoteHolder(state,registered,event,post,this.options.retainDisposals!==false)}else if(privateDistribution){
      if(!registered?.privateShareTerms)throw new Error('Private registered equity required');
      commit=planPrivateDistribution(state,registered,event,this.pooledBooks.get(state.portfolioId)?.has(registered.id)??false,post,this.options.retainDisposals!==false);
    }else if (foreign && (foreign.nominalDebtTerms||foreign.currency!=='USD'||foreign.couponEntitlement||foreign.effectiveInterest||foreign.treasuryFrn||foreign.securityCashPolicy)) {
      const policies=this.options.portfolioDisposalMethods;
      const policy=policies&&Object.hasOwn(policies,event.portfolioId)?policies[event.portfolioId]:this.options.defaultDisposalMethod;
      commit=planForeignSecurity(state,event,foreign,this.modules.get(foreign.assetClass)!,this.instruments,
        this.pooledBooks.get(event.portfolioId)?.has(foreign.id)??false,policy??'FIFO',post,this.options.retainDisposals!==false,this.states,this.options.financingAudit);
    } else if (event.type==='SETTLE'&&state.pendingTrades.get(event.tradeId??'')?.instrumentId&&
        (this.instruments.get(state.pendingTrades.get(event.tradeId!)!.instrumentId!)?.couponEntitlement||this.instruments.get(state.pendingTrades.get(event.tradeId!)!.instrumentId!)?.effectiveInterest||this.instruments.get(state.pendingTrades.get(event.tradeId!)!.instrumentId!)?.treasuryFrn)) {
      const pending=state.pendingTrades.get(event.tradeId!)!;
      if(state.positions.get(pending.instrumentId!)?.bondTransfer?.tradeId===event.tradeId)throw new Error('Linked trade requires confirmed DVP delivery');
      if(pending.settlementDate!==event.effectiveDate)throw new Error('Settled-only coupon profile requires timely complete delivery');
      commit=planForeignSettlement(state,event,this.instruments,post,this.options.financingAudit);
    } else if (event.type==='SETTLE'&&this.instruments.get(state.pendingTrades.get(event.tradeId??'')?.instrumentId??'')?.securityCashPolicy) {
      commit=planForeignSettlement(state,event,this.instruments,post);
    } else if (event.type==='SETTLE'&&state.foreignSecurities&&state.pendingTrades.get(event.tradeId??'')?.currency) {
      commit=planForeignSettlement(state,event,this.instruments,post,this.options.financingAudit);
    } else if (event.targetInstrumentId && this.instruments.get(event.targetInstrumentId)?.currency && this.instruments.get(event.targetInstrumentId)!.currency!=='USD') {
      throw new Error('Cross-currency corporate action is unsupported');
    } else if (isTermEvent(event)) {
      commit = planTermEvent(state, event, this.instruments, this.modules, post, this.options.retainDisposals !== false,this.options.financingAudit);
    } else if (isLifecycleEvent(event)) {
      const lifecycle = planLifecycle(state,event,this.instruments,id=>this.pooledBooks.get(event.portfolioId)?.has(id)??false,post,this.options.retainDisposals!==false);
      if (this.tracksSettledEquity && (event.type === 'EQUITY_CASH_TENDER' || event.type === 'EQUITY_SPLIT' || event.type === 'EQUITY_MERGER' || event.type === 'EQUITY_SPINOFF')) {
        const collateral = planCollateralAction(state, event);
        commit = () => { lifecycle(); collateral(); };
      } else commit = lifecycle;
    } else if (event.type === 'DEPOSIT' || event.type === 'WITHDRAWAL') {
      validateLegacyFields(event,legacyFields[event.type]);
      const amount = positive(event.amount, 'amount').mul(event.type === 'DEPOSIT' ? 1 : -1);
      const cash = new D(state.cash).add(amount);
      if (cash.lt(0)) throw new Error('Insufficient cash');
      changes.cash = cash.toFixed(); changes.contributedCapital = new D(state.contributedCapital).add(amount).toFixed();
      post('cash', amount); post('capital', amount.neg());
    } else if (event.type === 'SETTLE') {
      validateLegacyFields(event,legacyFields.SETTLE);
      const pending = state.pendingTrades.get(event.tradeId ?? '');
      if (!pending) throw new Error('Unknown or already settled trade');
      if (event.effectiveDate < pending.settlementDate) throw new Error('Settlement precedes contractual settlement date');
      const amount = new D(pending.amount), buy = pending.side === 'BUY';
      const settledInstrument = pending.instrumentId && this.instruments.get(pending.instrumentId);
      if (settledInstrument && (settledInstrument.privateShareTerms || settledInstrument.noteTerms)) requireTradeCents(amount,'Settlement invoice');
      const cash = new D(state.cash).add(buy ? amount.neg() : amount);
      if (cash.lt(0)) throw new Error('Insufficient cash to settle');
      changes.cash = cash.toFixed();
      if (buy) changes.payable = new D(state.payable).sub(amount).toFixed();
      else changes.receivable = new D(state.receivable).sub(amount).toFixed();
      post('cash', buy ? amount.neg() : amount); post(buy ? 'trade_payable' : 'trade_receivable', buy ? amount : amount.neg());
      commit = () => { state.pendingTrades.delete(event.tradeId!); };
    } else if (event.type === 'BUY' || event.type === 'SELL' || event.type === 'DIVIDEND' || event.type === 'COUPON') {
      validateLegacyFields(event,legacyFields[event.type]);
      const instrument = this.instruments.get(event.instrumentId ?? '');
      if (!instrument) throw new Error('Unknown instrument');
      if(isTermAsset(instrument.assetClass))throw new Error('Use the instrument-specific term lifecycle');
      if(instrument.assetClass==='future')throw new Error('Use futures lifecycle events');
      if((instrument.assetClass==='fund'||instrument.assetClass==='discount-debt') && (event.type==='DIVIDEND'||event.type==='COUPON'))throw new Error('Use the instrument-specific income lifecycle');
      const module = this.modules.get(instrument.assetClass)!;
      const position = state.positions.get(instrument.id) ?? emptyPosition(instrument.id);
      const pooled = this.pooledBooks.get(event.portfolioId)?.has(instrument.id) ?? false;
      if (pooled && (event.disposalMethod !== undefined || event.lotSelections !== undefined)) throw new Error('Pooled-average is a book policy; per-sale disposal instructions are not permitted');
      const basisRecord = (lot: Lot, oldCost: string, newCost: string, reason: BasisAdjustment['reason']): Readonly<BasisAdjustment> => Object.freeze({
        id: JSON.stringify([event.id, lot.id, 'basis']), eventId: event.id, portfolioId: event.portfolioId, instrumentId: instrument.id,
        lotId: lot.id, effectiveDate: event.effectiveDate, quantity: lot.quantity, oldCost, newCost, adjustment: new D(newCost).sub(oldCost).toFixed(), reason,
      });
      if (instrument.assetClass === 'bond' && new D(position.quantity).gt(0)) {
        const acquired = position.lots[this.lotHeads.get(position) ?? 0].acquiredDate;
        const earliest = state.openingDate && acquired < state.openingDate ? state.openingDate : acquired;
        const missing = this.schedules.get(instrument.id)!.find(d => d > earliest && d < event.effectiveDate && !position.paidCouponDates?.includes(d));
        if (missing) throw new Error(`Missing coupon payment ${missing}; ingest it before subsequent instrument events`);
      }
      if (event.type === 'DIVIDEND' || event.type === 'COUPON') {
        if ((event.type === 'COUPON') !== (instrument.assetClass === 'bond')) throw new Error('Income event incompatible with instrument');
        if (new D(position.quantity).lte(0)) throw new Error('Income requires an open position');
        const amount = positive(event.amount, 'amount', event.type === 'COUPON');
        const purchased = event.type === 'COUPON' ? position.lots.reduce((sum, lot) => sum.add(lot.accruedCost ?? '0'), new D(0)) : new D(0);
        if (event.type === 'COUPON') {
          if (position.paidCouponDates?.includes(event.effectiveDate)) throw new Error('Coupon already paid for this portfolio, instrument and date');
          if (!this.schedules.get(instrument.id)!.includes(event.effectiveDate)) throw new Error('Coupon must occur on a scheduled payment date');
          if (!position.lots.some(lot => lot.acquiredDate < event.effectiveDate && new D(lot.quantity).gt(0)))
            throw new Error('Coupon requires a prior-close entitlement');
          const expected = new D(bondCouponAmount(instrument, position.quantity, event.effectiveDate)).toDecimalPlaces(18);
          if (!amount.eq(expected)) throw new Error(`Coupon amount must equal scheduled payment ${expected}`);
        }
        const income = amount.sub(purchased), positionIncome = new D(position.income).add(income).toFixed();
        assertLedgerAmount(new D(positionIncome), 'position income');
        changes.cash = new D(state.cash).add(amount).toFixed(); changes.income = new D(state.income).add(income).toFixed();
        changes.purchasedAccrued = new D(state.purchasedAccrued ?? '0').sub(purchased).toFixed();
        const incomeLots = position.lots.filter(lot => new D(lot.quantity).gt(0));
        const allocatedGross = allocateMoney(amount, incomeLots.map(lot => new D(lot.quantity)));
        const records: Readonly<LotIncome>[] = incomeLots.map((lot, index) => {
          const recovered = event.type === 'COUPON' ? new D(lot.accruedCost ?? '0') : new D(0);
          return Object.freeze({ id: JSON.stringify([event.id, lot.id]), portfolioId: event.portfolioId, instrumentId: instrument.id, lotId: lot.id, eventId: event.id, effectiveDate: event.effectiveDate, type: event.type as 'DIVIDEND' | 'COUPON', quantity: lot.quantity, grossAmount: allocatedGross[index].toFixed(), recoveredAccrued: recovered.toFixed(), earnedIncome: allocatedGross[index].sub(recovered).toFixed() });
        });
        const nextLotIncome = records.map((record, index) => {
          const income = new D(incomeLots[index].income ?? '0').add(record.earnedIncome);
          assertLedgerAmount(income, 'lot income');
          return income.toFixed();
        });
        post('cash', amount);
        for (const record of records) { post('purchased_accrued_interest', new D(record.recoveredAccrued).neg(), record.lotId); post('income', new D(record.earnedIncome).neg(), record.lotId); }
        commit = () => {
          position.income = positionIncome;
          for (let index = 0; index < incomeLots.length; index++) { incomeLots[index].income = nextLotIncome[index]; if (event.type === 'COUPON') incomeLots[index].accruedCost = '0'; }
          if (event.type === 'COUPON') (position.paidCouponDates ??= []).push(event.effectiveDate);
          if (this.options.retainDisposals !== false) for (const record of records) state.lotIncome!.push(record);
          state.positions.set(instrument.id, position);
        };
      } else {
        const quantity = positive(event.quantity, 'quantity'); positive(event.price, 'price', true);
        const fee = positive(event.fee ?? '0', 'fee', true);
        validDate(event.settlementDate ?? '');
        if (event.settlementDate! < event.effectiveDate) throw new Error('Settlement date before trade date');
        if (instrument.assetClass === 'bond') assertBondTradeDates(instrument, event.effectiveDate, event.settlementDate!);
        if (instrument.assetClass === 'bond') {
          const blocked = this.schedules.get(instrument.id)!.some(date => {
            if (date < event.effectiveDate || date > event.settlementDate!) return false;
            if (date > event.effectiveDate) return true;
            // On a payment date, prior-close owners must receive the coupon
            // before trading. A newly opened holding trades ex coupon.
            return !position.paidCouponDates?.includes(date) &&
              position.lots.some(lot => lot.acquiredDate < date && new D(lot.quantity).gt(0));
          });
          if (blocked) throw new Error('Bond trade crosses an unpaid coupon entitlement boundary');
        }
        if(instrument.assetClass==='discount-debt'){
          if(event.effectiveDate<instrument.issueDate! || event.effectiveDate>=instrument.maturityDate! || event.settlementDate!>=instrument.maturityDate!)throw new Error('Discount trade outside lifecycle');
          if(event.type==='BUY' && (new D(event.price!).lte(0)||new D(event.price!).gt(100)))throw new Error('Discount purchase requires price in (0,100]');
          if((event.type==='SELL'||pooled) && position.lots.some(l=>new D(l.quantity).gt(0)&&(l.lastAccretionDate??l.acquiredDate)!==event.effectiveDate))throw new Error('Accrete discount debt to the trade date before disposal or a pooled purchase');
        }
        const heldQuantity = new D(position.quantity);
        if (event.type === 'SELL' && quantity.gt(heldQuantity)) throw new Error('Insufficient holdings');
        if (event.type === 'SELL' && state.encumbered?.has(instrument.id) && quantity.gt(freeSettledEquity(state, instrument.id)))
          throw new Error('Sale exceeds settled, unencumbered collateral');
        const nextQuantity = quantityAfter(heldQuantity, quantity, event.type === 'SELL').toFixed();
        const exactPrincipal = new D(module.tradePrincipal(instrument, quantity.toFixed(), event.price!));
        const principal = exactPrincipal.toDecimalPlaces(18);
        // Accrued interest is invoiced through contractual settlement date.
        if(instrument.assetClass==='discount-debt' && event.type==='BUY' && principal.isZero())throw new Error('Discount purchase rounds to zero');
        const exactAccrued = new D(module.accruedInterest(instrument, quantity.toFixed(), event.settlementDate!));
        if (instrument.privateShareTerms || instrument.noteTerms) checkProfileTradeCash(event.type,exactPrincipal,exactAccrued,fee);
        const accrued = exactAccrued.toDecimalPlaces(18);
        if (!principal.isFinite() || principal.lt(0) || !accrued.isFinite() || accrued.lt(0)) throw new Error('Instrument returned invalid trade values');
        changes.fees = new D(state.fees).add(fee).toFixed(); post('fees', fee);
        if (event.type === 'BUY') {
          // Successor lots share the external string namespace with trade IDs.
          // Only an equity acquisition with the generated prefix can collide.
          const registerId = instrument.assetClass === 'equity' && event.id.startsWith('["');
          if ((registerId||state.openingDate||instrument.assetClass==='bond') && position.corporateLotIds?.has(event.id)) throw new Error('Corporate action lot ID collision');
          const payable = principal.add(accrued).add(fee);
          changes.payable = new D(state.payable).add(payable).toFixed(); changes.purchasedAccrued = new D(state.purchasedAccrued ?? '0').add(accrued).toFixed();
          post('investments', principal, event.id); post('purchased_accrued_interest', accrued, event.id); post('trade_payable', payable.neg());
          const newLot: Lot = { id: event.id, quantity: quantity.toFixed(), cost: principal.toFixed(), accruedCost: accrued.toFixed(), acquiredDate: event.effectiveDate, originalQuantity: quantity.toFixed(), originalCost: principal.toFixed(), originalAccruedCost: accrued.toFixed(), acquisitionFees: fee.toFixed(), remainingAcquisitionFees: fee.toFixed(), income: '0' };
          const rebased = pooled ? rebasePool([...position.lots, newLot]) : [];
          if (pooled) {
            let poolCost = new D(0);
            for (const row of rebased) {
              const cost = new D(row.newCost); assertLedgerAmount(cost, 'pooled lot cost');
              poolCost = poolCost.add(cost);
            }
            assertLedgerAmount(poolCost, 'pooled cost basis');
          }
          const basisRecords = rebased.filter(row => row.oldCost !== row.newCost).map(row => basisRecord(row.lot, row.oldCost, row.newCost, 'POOLED_AVERAGE_PURCHASE'));
          for (const record of basisRecords) post('investments', new D(record.adjustment), record.lotId);
          commit = () => {
            for (const row of rebased) row.lot.cost = row.newCost;
            if (registerId) position.corporateLotIds = new Set(position.corporateLotIds).add(event.id);
            position.quantity = nextQuantity; position.lots.push(newLot);
            if (this.options.retainDisposals !== false) for (const record of basisRecords) state.basisAdjustments!.push(record);
            state.positions.set(instrument.id, position); state.pendingTrades.set(event.id, { ...(instrument.privateShareTerms||instrument.noteTerms?{instrumentId:instrument.id}:{}),amount: payable.toFixed(), side: 'BUY', settlementDate: event.settlementDate!, ...(this.tracksSettledEquity && instrument.assetClass === 'equity' ? {unsettledEquities: [{instrumentId: instrument.id, quantity: quantity.toFixed()}]} : {}) });
          };
        } else {
          const receivable = principal.add(accrued).sub(fee);
          if (receivable.lt(0)) throw new Error('Sale fees exceed proceeds');
          const portfolioPolicy = this.options.portfolioDisposalMethods;
          const portfolioMethod = portfolioPolicy && Object.hasOwn(portfolioPolicy, event.portfolioId) ? portfolioPolicy[event.portfolioId] : undefined;
          const method = pooled ? 'FIFO' : event.disposalMethod ?? portfolioMethod ?? this.options.defaultDisposalMethod ?? 'FIFO';
          const head = this.lotHeads.get(position) ?? 0;
          const allocations = planDisposal(position, quantity, method, event.lotSelections, head, undefined, !!state.openingDate);
          checkOwnedDisposal(state,instrument.id,allocations);
          if (pooled) {
            const averageCosts = allocateMoney(new D(pooledSaleCost(position.lots, quantity.toFixed())), allocations.map(row => row.quantity));
            for (let index = 0; index < allocations.length; index++) allocations[index].cost = averageCosts[index];
          }
          const cost = allocations.reduce((sum, allocation) => sum.add(allocation.cost), new D(0));
          const purchased = allocations.reduce((sum, allocation) => sum.add(allocation.accruedCost), new D(0));
          const quantities = allocations.map(allocation => allocation.quantity);
          const proceeds = allocateMoney(principal, quantities), accruedProceeds = allocateMoney(accrued, quantities), allocatedFees = allocateMoney(fee, quantities);
          const records: Readonly<LotDisposal>[] = allocations.map((allocation, index) => Object.freeze({
            id: JSON.stringify([event.id, allocation.lot.id]), portfolioId: event.portfolioId, instrumentId: instrument.id,
            lotId: allocation.lot.id, ...(allocation.lot.openingSourceRef?{openingSourceRef:allocation.lot.openingSourceRef}:{}), buyEventId: allocation.lot.openingEventId??allocation.lot.id, ...(allocation.lot.listedOrigin?{listedOrigin:[...allocation.lot.listedOrigin]}:{}), saleEventId: event.id,
            acquiredDate: allocation.lot.acquiredDate, disposedDate: event.effectiveDate, method: pooled ? 'POOLED_AVERAGE' : method,
            ...(allocation.lot.exchangeLineage?{exchangeLineage:{...allocation.lot.exchangeLineage}}:{}),
            originalQuantity: allocation.lot.originalQuantity ?? allocation.lot.quantity,
            originalCost: allocation.lot.originalCost ?? allocation.lot.cost,
            originalAccruedCost: allocation.lot.originalAccruedCost ?? allocation.lot.accruedCost ?? '0',
            originalAcquisitionFees: allocation.lot.acquisitionFees ?? '0',
            quantity: allocation.quantity.toFixed(), cost: allocation.cost.toFixed(), proceeds: proceeds[index].toFixed(),
            accruedCost: allocation.accruedCost.toFixed(), accruedProceeds: accruedProceeds[index].toFixed(),
            realizedPnl: proceeds[index].sub(allocation.cost).toFixed(), fees: allocatedFees[index].toFixed(),
            earnedInterest: accruedProceeds[index].sub(allocation.accruedCost).toFixed(), acquisitionFees: allocation.acquisitionFees.toFixed(),
          }));
          const updates = allocations.map((allocation, index) => {
            const income = new D(allocation.lot.income ?? '0').add(records[index].earnedInterest);
            assertLedgerAmount(income, 'lot income');
            return {
              quantity: quantityAfter(new D(allocation.lot.quantity), allocation.quantity, true).toFixed(),
              cost: new D(allocation.lot.cost).sub(allocation.cost).toFixed(),
              accruedCost: new D(allocation.lot.accruedCost ?? '0').sub(allocation.accruedCost).toFixed(),
              remainingAcquisitionFees: new D(allocation.lot.remainingAcquisitionFees ?? '0').sub(allocation.acquisitionFees).toFixed(),
              income: income.toFixed(),
            };
          });
          const remainingPoolCosts = new Map<string, string>();
          const basisRecords: Readonly<BasisAdjustment>[] = [];
          if (pooled) {
            const allocatedById = new Map(allocations.map(allocation => [allocation.lot.id, allocation]));
            const remainingLots = position.lots.map(lot => ({ ...lot, quantity: quantityAfter(new D(lot.quantity), allocatedById.get(lot.id)?.quantity ?? new D(0), true).toFixed(), cost: '0' }));
            const poolCost = position.lots.reduce((sum, lot) => sum.add(lot.cost), new D(0));
            assertLedgerAmount(poolCost, 'pooled cost basis');
            const remainingCost = poolCost.sub(cost); assertLedgerAmount(remainingCost, 'pooled cost basis');
            for (const row of rebasePool(remainingLots, remainingCost)) {
              assertLedgerAmount(new D(row.newCost), 'pooled lot cost');
              remainingPoolCosts.set(row.lot.id, row.newCost);
            }
            for (const lot of position.lots) {
              const beforeDisposalCost = new D(remainingPoolCosts.get(lot.id) ?? '0').add(allocatedById.get(lot.id)?.cost ?? 0).toFixed();
              if (new D(lot.cost).eq(beforeDisposalCost)) continue;
              const record = basisRecord(lot, lot.cost, beforeDisposalCost, 'POOLED_AVERAGE_DISPOSAL');
              basisRecords.push(record); post('investments', new D(record.adjustment), record.lotId);
            }
          }
          const realized = principal.sub(cost), earned = accrued.sub(purchased);
          const positionRealized = new D(position.realizedPnl).add(realized).toFixed(), positionIncome = new D(position.income).add(earned).toFixed();
          assertLedgerAmount(new D(positionRealized), 'position realized P&L'); assertLedgerAmount(new D(positionIncome), 'position income');
          changes.realizedPnl = new D(state.realizedPnl).add(realized).toFixed(); changes.income = new D(state.income).add(earned).toFixed();
          changes.receivable = new D(state.receivable).add(receivable).toFixed(); changes.purchasedAccrued = new D(state.purchasedAccrued ?? '0').sub(purchased).toFixed();
          post('trade_receivable', receivable);
          for (const record of records) {
            post('investments', new D(record.cost).neg(), record.lotId);
            post('realized_pnl', new D(record.realizedPnl).neg(), record.lotId);
            post('purchased_accrued_interest', new D(record.accruedCost).neg(), record.lotId);
            post('income', new D(record.earnedInterest).neg(), record.lotId);
          }
          commit = () => {
            position.quantity = nextQuantity; position.realizedPnl = positionRealized; position.income = positionIncome;
            for (let index = 0; index < allocations.length; index++) Object.assign(allocations[index].lot, updates[index]);
            if (pooled) for (const lot of position.lots) lot.cost = remainingPoolCosts.get(lot.id) ?? '0';
            // Trim both ends so FIFO and LIFO remain amortized linear when methods alternate.
            while (position.lots.length > head && new D(position.lots.at(-1)!.quantity).isZero()) position.lots.pop();
            let nextHead = Math.min(head, position.lots.length);
            while (nextHead < position.lots.length && new D(position.lots[nextHead].quantity).isZero()) nextHead++;
            if (nextHead >= 1024 && nextHead * 2 >= position.lots.length || nextHead === position.lots.length || position.lots.length < 16) { position.lots.splice(0, nextHead); nextHead = 0; }
            this.lotHeads.set(position, nextHead);
            if (this.options.retainDisposals !== false) { for (const record of records) state.disposals!.push(record); for (const record of basisRecords) state.basisAdjustments!.push(record); }
            state.pendingTrades.set(event.id, { ...(instrument.privateShareTerms||instrument.noteTerms?{instrumentId:instrument.id}:{}),amount: receivable.toFixed(), side: 'SELL', settlementDate: event.settlementDate! });
          };
        }
      }
    } else throw new Error(`Unsupported event type ${String(event.type)}`);
    if (!balance.isZero()) throw new Error(`Journal is not balanced: ${balance}`);
    // A bounded event must not push an accumulated ledger outside the domain.
    // Check every derived financial scalar before the mutation boundary too.
    for (const [field, value] of Object.entries(changes)) assertLedgerAmount(new D(value as string), field);
    // All validations and arithmetic happen before the mutation boundary.
    commit(); Object.assign(state, changes);
    if (this.options.financingAudit) state.financingAudit=true;
    if(through!==undefined)state.positions.get(registered!.id)!.noteThrough=through;
    if(registered?.privateShareTerms&&(event.type==='BUY'||event.type==='SELL'))state.positions.get(registered.id)!.lastPrivateTradeDate=event.effectiveDate;
    if (this.options.retainJournals !== false) for (const entry of journal) state.journals.push(entry);
    this.states.set(event.portfolioId, state);
    if (fingerprint !== undefined) this.seen.set(event.id, fingerprint);
    this.lastDate = event.effectiveDate;
    if(!priorClose(event.type))this.lastOrdinaryDate=event.effectiveDate;
    this.revision++;
  }
}

/** @internal A single historical query owns the selected rows and its fresh
 * ledger. Ordering validation receives scalar metadata before catalog setup. */
export function createHistoricalCursor(
  instruments: Instrument[], events: AccountingEvent[], horizon: ReplayOptions, options: EngineOptions,
  visitOrder: (date: string, portfolioId: string, type: AccountingEvent['type']) => void,
) {
  return openHistory(instruments,events,horizon,options,visitOrder).cursor;
}

function openHistory(instruments:Instrument[],events:AccountingEvent[],horizon:ReplayOptions,options:EngineOptions,
  visitOrder:(date:string,portfolioId:string,type:AccountingEvent['type'])=>void) {
  const selected = selectEvents(events, horizon);
  for (const event of selected) visitOrder(event.effectiveDate, event.portfolioId, event.type==='LISTED_BOOK_EVENT_V1'&&
    (event.listedInstruction?.op==='contribute'||event.listedInstruction?.op==='markAndContribute')?'DEPOSIT':event.type);
  const engine = new AccountingEngine(instruments, {...options, financingAudit:false,factKnownAt:horizon.knownAt??options.factKnownAt, retainJournals: false, retainDisposals: false});
  let index = 0, previousDate = '';
  const cursor={
    get states(){return engine.states;}, instruments: engine.instruments, modules: engine.modules,
    advanceThrough(date: string) {
      validDate(date);
      if (date < previousDate) throw new Error('Historical cursor cannot move backwards');
      previousDate = date;
      while (index < selected.length && selected[index].effectiveDate <= date) {
        const event = selected[index];
        if (event.supersedes) {
          const {supersedes: _, ...terms} = event;
          applySelectedHistoryEvent(engine, terms);
        } else applySelectedHistoryEvent(engine, event);
        index++;
      }
    },
  };
  return {cursor,selected,get index(){return index;},
    capture(){return {buffer:saveHistoryState(engine),index,date:previousDate};},
    restore(point:StoredHistoryPoint){loadHistoryState(engine,point.buffer);index=point.index;previousDate=point.date;},
  };
}

// Canonical book policies can be null-prototype dictionaries. structuredClone
// normalizes those dictionaries and would prevent identical service policies
// from matching on the next request. Inputs here were admitted as plain wire.
export function copyHistoryWire<T>(value:T):T {
  if(value===null||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(copyHistoryWire) as T;
  const copy=Object.fromEntries(Object.entries(value).map(([key,item])=>[key,copyHistoryWire(item)]));
  if(Object.getPrototypeOf(value)===null)Object.setPrototypeOf(copy,null);
  return copy as T;
}

interface StoredHistoryPoint {buffer:Buffer;index:number;date:string}

/** @internal History replay owns its buffers, selections and event-validation
 * path. No public AccountingEngine accepts a checkpoint or unchecked events. */
export class HistoricalReplayCache {
  #previous?:{rows:AccountingEvent[];points:StoredHistoryPoint[];catalog:Instrument[];options:EngineOptions};
  clear(){this.#previous=undefined;}
  begin(instruments:Instrument[],events:AccountingEvent[],horizon:ReplayOptions,options:EngineOptions,
    visitOrder:(date:string,portfolioId:string,type:AccountingEvent['type'])=>void) {
    const run=openHistory(instruments,events,horizon,options,visitOrder);
    const prior=this.#previous;
    const compatible=prior && isDeepStrictEqual(instruments,prior.catalog) && isDeepStrictEqual(options,prior.options);
    let changedDate='',prefix=0;
    if(compatible){
      while(prefix<prior.rows.length && prefix<run.selected.length && isDeepStrictEqual(prior.rows[prefix],run.selected[prefix]))prefix++;
      const left=prior.rows[prefix]?.effectiveDate,right=run.selected[prefix]?.effectiveDate;
      changedDate=left && right ? (left<right?left:right) : (left??right??'');
    }
    const points=compatible?prior.points.filter(point=>!changedDate||point.date<changedDate):[];
    let restoredIndex=0, restoredDate:string|null=null;
    return {cursor:run.cursor, compatible:Boolean(compatible), changedDate,
      restoreThrough(date:string){
        const point=points.findLast(candidate=>candidate.date<=date);
        if(point){run.restore(point);restoredIndex=point.index;restoredDate=point.date;}
      },
      get replayedEvents(){return run.index-restoredIndex;},get restoredDate(){return restoredDate;},
      capture(maxCount:number,maxBytes:number,date:string,coverage=false) {
        if(points.some(point=>point.date===date))return;
        const next=run.capture();
        if(next.buffer.length>maxBytes)return;
        points.push(next);points.sort((a,b)=>a.date.localeCompare(b.date));
        let bytes=points.reduce((total,point)=>total+point.buffer.length,0);
        while(points.length>maxCount||bytes>maxBytes){
          let remove=0;
          if(coverage&&points.length>2){
            // Keep the oldest and newest restore positions. Removing an
            // interior point merges its two neighboring calendar intervals.
            let smallest=Infinity;
            for(let i=1;i+1<points.length;i++){
              const span=Date.parse(points[i+1].date)-Date.parse(points[i-1].date);
              if(span<smallest){smallest=span;remove=i;}
            }
          }
          bytes-=points.splice(remove,1)[0].buffer.length;
        }
      },
      get checkpointCount(){return points.length;},
      get checkpointBytes(){return points.reduce((total,point)=>total+point.buffer.length,0);},
      commit:()=>{
        this.#previous={rows:copyHistoryWire(run.selected),points,catalog:copyHistoryWire(instruments),options:copyHistoryWire(options)};
      },
      sourceBytes(){return serialize([run.selected,instruments,options,points.map(({date,index})=>[date,index])]).length;}
    };
  }
}
