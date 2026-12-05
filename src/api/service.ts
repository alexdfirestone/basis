import {fundReturns} from '../reports/private-fund.js';
import {fundedInterestValue,fundCommitment} from '../core/private-fund.js';
import {hasOpenListedLot,listedLotMark} from '../core/listed-native.js';
import {D} from '../core/money.js';
import {selectEvents} from '../core/engine.js';
import { otcHoldingResponse } from '../reports/position-reports.js';
import {tipsDetails} from '../reports/tips.js';
import {nominalDebtRows} from '../reports/nominal-debt.js';
import type {NoteObservation} from '../core/memory-note-types.js';
import {structuredNoteRows} from '../reports/structured-notes.js';
import {pricesWithEvidence,type ValuationEvidence} from '../core/profile-valuations.js';
import {privateShareRows} from '../reports/private-shares.js';
import {ledgerHistory} from '../reports/ledger-history.js';
import { AccountingEngine, ReplayRequiredError } from '../core/engine.js';
import { nativeHistoricalModulesEligible, retainedCurrencyProfile } from '../core/module-eligibility.js';
import type { AccountingEvent, Instrument } from '../core/types.js';
import { accountingReport, consolidate } from '../reports/reports.js';
import { reportBundle,eirRows } from '../reports/bundle.js';
import { holdingsReport } from '../reports/holdings.js';
import { withholdingReport, openTaxLotReport, disposalTaxLotReport, incomeTaxLotReport, basisAdjustmentReport, reconcileTaxLots } from '../reports/tax-lots.js';
import type { LedgerHistoryInput } from '../reports/ledger-history.js';
import { IncrementalLedgerHistory, type IncrementalHistoryOptions } from '../reports/incremental-history.js';
import { contractPositionReport } from '../reports/position-reports.js';
import { canonicalJson, EventStore, type BookPolicy } from './store.js';
import { appendToScope, isolatedScope, singleCashCorrection, type CorrectionScope } from './correction-scope.js';

export interface AccountingReportInput { valuationEvidence?:ValuationEvidence;asOf:string; knownAt?:string; prices:Record<string,string>; portfolioIds?:string[]; instrumentIds?:string[]; includeJournals:boolean;includeFinancing?:boolean }
export type AccountingReportKind='accounting'|'tax-lots'|'holdings'|'bundle';
export interface ReportCacheOptions {
  maxEntries?:number;
  maxBytes?:number;
  /** Inclusive count of source event rows eligible for report-projection retention. Zero disables it. */
  maxProjectionEvents?:number;
  /** Keep journal-bearing engines for subsequent requests. Default true. */
  retainJournalProjection?:boolean;
  /** Historical state checkpoint interval in requested closing marks. */
  historyCheckpointStride?:number;
  /** Keep the most recent states or distribute checkpoints across the horizon. */
  historyCheckpointRetention?:IncrementalHistoryOptions['checkpointRetention'];
  /** Retain the latest requested scope, or preserve a main view across one-off excursions. */
  historyScopeRetention?:IncrementalHistoryOptions['scopeRetention'];
  /** Allow an all-portfolio valuation to serve a narrower portfolio request. */
  historyBookValuationReuse?:boolean;
  /** Historical projection bounds are independent of serialized response caching.
   * Setting any bound to zero disables retained historical accounting state. */
  maxHistoryCheckpoints?:number;
  maxHistoryEvents?:number;
  maxHistoryBytes?:number;
}
function pooledBooks(policies:BookPolicy[]):Record<string,string[]> {
  const result:Record<string,string[]>=Object.create(null);
  for(const policy of policies)(result[policy.portfolioId]??=[]).push(policy.instrumentId);
  return result;
}
function nativeCatalogue(instruments:Instrument[]):boolean {
  return instruments.every(instrument=>instrument.currency==='USD' && !instrument.noteTerms && !instrument.privateShareTerms && !instrument.couponEntitlement && !instrument.effectiveInterest && !instrument.nominalDebtTerms && !instrument.tipsTerms && !instrument.securityCashPolicy && (instrument.assetClass==='equity'||instrument.assetClass==='bond'));
}
function nativeEvent(event:AccountingEvent):boolean {
  return event.currency===undefined && event.fxRate===undefined &&
    ['DEPOSIT','WITHDRAWAL','BUY','SELL','SETTLE','DIVIDEND','COUPON'].includes(event.type);
}
interface ReportProjection {
  engine: AccountingEngine;
  revision: string;
  asOf: string;
  knownAt?: string;
  corrected: boolean;
  sequence: number;
  sourceEvents: number;
  pending: boolean;
}
interface PreparedValidation {
  engine?:AccountingEngine;
  revision:string;
  corrected:boolean;
  native:boolean;
  commit:()=>void;
  incremental:boolean;
  scope?:CorrectionScope;
  scopedRows?:number;
}
const maxCatchupRows = 512;
export class AccountingService {
  private readonly cache=new Map<string,{json:string;bytes:number}>();
  private cacheBytes=0;
  private couponProfile=false;
  private revision='';
  private hits=0;
  private misses=0;
  private projection?:ReportProjection;
  private validationHasCorrections=false;
  private validationNative=false;
  private validationEngine?:AccountingEngine;
  private validationRevision='';
  #cashScope?:{revision:string;scope:CorrectionScope};
  #scopedBatches=0;
  #scopedRows=0;
  private incrementalBatches=0;
  private validationRebuilds=0;
  private replayFallbacks=0;
  private readonly maxEntries:number;
  private readonly maxBytes:number;
  private readonly maxProjectionEvents:number;
  private readonly retainJournalProjection:boolean;
  private readonly historyProjection:IncrementalLedgerHistory;
  constructor(readonly store:EventStore,options:ReportCacheOptions={}) {
    this.maxEntries=options.maxEntries??32;this.maxBytes=options.maxBytes??16*1024*1024;
    this.retainJournalProjection=options.retainJournalProjection??true;
    if(typeof this.retainJournalProjection!=='boolean')throw new Error('Invalid journal projection policy');
    this.maxProjectionEvents=options.maxProjectionEvents??65536;
    if(!Number.isSafeInteger(this.maxProjectionEvents)||this.maxProjectionEvents<0)throw new Error('Invalid projection event limit');
    if(!Number.isSafeInteger(this.maxEntries)||this.maxEntries<0||!Number.isSafeInteger(this.maxBytes)||this.maxBytes<0)throw new Error('Invalid report cache limits');
    this.historyProjection=new IncrementalLedgerHistory({checkpointStride:options.historyCheckpointStride??16,
      checkpointRetention:options.historyCheckpointRetention??'coverage',scopeRetention:options.historyScopeRetention??'sticky',
      bookValuationReuse:options.historyBookValuationReuse??true,
      maxCheckpoints:options.maxHistoryCheckpoints??16,maxEvents:options.maxHistoryEvents??250000,maxBytes:options.maxHistoryBytes??96*1024*1024});
  }
  appendLedgerBatch(facts:NoteObservation[],events:AccountingEvent[]):void{
    this.store.appendFactBatch(facts,events,(priorFacts,history,instruments,policies)=>{
      const allFacts=[...priorFacts,...facts],allEvents=[...history,...events];
      const options={instrumentFacts:allFacts,pooledAverageCostBooks:pooledBooks(policies),retainJournals:false,retainDisposals:false};
      const project=(knownAt?:string)=>{const engine=new AccountingEngine(instruments,{...options,factKnownAt:knownAt});engine.replay(allEvents,{knownAt})};
      project();
      const changes=[...facts,...events];
      if(changes.length){
        const first=Math.min(...changes.map(row=>Date.parse(row.recordedAt)));
        const boundaries=new Set([...allFacts,...allEvents].map(row=>Date.parse(row.recordedAt)).filter(time=>time>=first));
        for(const time of [...boundaries].sort((a,b)=>a-b))project(new Date(time).toISOString());
      }
    });
  }
  appendEvents(items:AccountingEvent[]):void {
    if(this.store.hasInstrumentFacts()||items.some(e=>e.type==='NOTE_HOLDER_FIX'||e.type==='NOTE_CASH_PAYMENT'))return this.appendLedgerBatch([],items);
    const result=this.store.prepareAndAppendEvents<PreparedValidation>(items,revision=>{
      // A cold correction still validates the existing book before validating
      // its replacement. Reuse its immutable SQL materialization under the same
      // writer lock, instead of reading/parsing the entire source a second time.
      // Customized modules can mutate arguments, so they retain fresh reads.
      const reuseSource=nativeHistoricalModulesEligible() && this.store.permitsValidationReuse();
      const cash=reuseSource?singleCashCorrection(items):undefined;
      let source:undefined|{instruments:Instrument[];history:AccountingEvent[];policies:Record<string,string[]>};
      let engine=reuseSource?this.validationEngine:undefined;
      let corrected=this.validationHasCorrections;
      let native=this.validationNative;
      const retained=this.#cashScope?.revision===revision?this.#cashScope.scope:undefined;
      const matches=(scope:CorrectionScope)=>cash && cash.portfolioId===scope.portfolioId &&
        !scope.foreignIds.has(cash.id) && !scope.foreignIds.has(cash.supersedes!);
      const validateScope=(scope:CorrectionScope):PreparedValidation=>{
        const validator=new AccountingEngine(source?.instruments??this.store.instruments(),{retainJournals:false,retainDisposals:false,
          pooledAverageCostBooks:source?.policies??pooledBooks(this.store.bookPolicies())});
        const rows=[...scope.rows,cash!];
        validator.replay(rows);
        return {revision,corrected:true,native:false,commit:()=>{},incremental:false,
          scope:appendToScope(scope,cash!),scopedRows:rows.length};
      };
      if(cash && retained && matches(retained))return validateScope(retained);
      if(!engine||revision!==this.validationRevision){
        const instruments=this.store.instruments();
        const policies=pooledBooks(this.store.bookPolicies());
        engine=new AccountingEngine(instruments,{retainJournals:false,retainDisposals:false,pooledAverageCostBooks:policies});
        const history=this.store.events();
        engine.replay(history);
        if(reuseSource)source={instruments,history,policies};
        corrected=history.some(event=>Boolean(event.supersedes));
        native=nativeCatalogue(instruments)&&history.every(nativeEvent);
        this.validationRebuilds++;
        if(cash && instruments.every(retainedCurrencyProfile)){
          const scope=isolatedScope(history,cash.portfolioId);
          if(scope && matches(scope))return validateScope(scope);
        }
      }
      native=native&&items.every(nativeEvent);
      // Newly admitted lifecycles use their canonical ordering and complete
      // source validation until separately admitted for staged/cached updates.
      if(reuseSource&&native&&!corrected)try {const prepared=engine.prepareBatch(items);return {engine,revision,corrected,native,commit:()=>prepared.commit(),incremental:true}}
      catch(error){if(!(error instanceof ReplayRequiredError))throw error}
      // Backdated events and corrections require the canonical full-history ordering/revision resolver.
      const replacement=new AccountingEngine(source?.instruments??this.store.instruments(),{retainJournals:false,retainDisposals:false,pooledAverageCostBooks:source?.policies??pooledBooks(this.store.bookPolicies())});
      const history=source?.history??this.store.events();
      replacement.replay([...history,...items]);
      this.replayFallbacks++;
      // A warm full-book validator can encounter its first cash correction
      // here. It has just validated the whole replacement in native code.
      const scope=cash&&!source&&[...replacement.instruments.values()].every(retainedCurrencyProfile)?isolatedScope(history,cash.portfolioId):undefined;
      return {engine:reuseSource?replacement:undefined,revision,corrected:corrected||items.some(event=>Boolean(event.supersedes)),
        native,commit:()=>{},incremental:false,scope:scope&&matches(scope)?appendToScope(scope,cash!):undefined};
    });
    // The synchronous service owns this engine exclusively; no mutation can intervene between SQL commit and this commit.
    result.prepared.commit();
    this.#cashScope=result.prepared.scope?{revision:result.revision,scope:result.prepared.scope}:undefined;
    if(result.prepared.scopedRows!==undefined){
      this.#scopedBatches++;
      this.#scopedRows+=result.prepared.scopedRows;
      this.replayFallbacks++;
    }
    this.validationEngine=result.prepared.engine;
    this.validationRevision=result.revision;
    this.validationHasCorrections=result.prepared.corrected;
    this.validationNative=result.prepared.native;
    const cached=this.projection;
    if(cached && cached.revision!==result.revision) {
      if(cached.revision===result.prepared.revision && !cached.corrected && !result.prepared.corrected) {
        cached.revision=result.revision;
        cached.pending=true;
      } else this.projection=undefined;
    }
    if(result.prepared.incremental)this.incrementalBatches++;
  }
  private reportEngine(kind:AccountingReportKind,input:AccountingReportInput,revision:string,cacheable:boolean):AccountingEngine {
    const retainDisposals=kind==='tax-lots'||kind==='bundle';
    const eligible=!input.includeFinancing&&this.maxEntries>0 && this.maxBytes>0 && this.maxProjectionEvents>0 && cacheable;
    const cached=this.projection;
    // Render a one-off journal response without upgrading or advancing a lean projection.
    // A retained source cursor may still have committed writes awaiting the next lean read.
    const transientJournals=eligible && input.includeJournals && !this.retainJournalProjection;
    const sameCutoff=!transientJournals && eligible && cached?.revision===revision && cached.asOf===input.asOf && cached.knownAt===input.knownAt;
    if(sameCutoff && (!input.includeJournals || cached.engine.options.retainJournals) &&
        (!retainDisposals || cached.engine.options.retainDisposals)) {
      if(!cached.pending)return cached.engine;
      // Read canonical SQL rows: duplicate retries have no row and cannot change this projection.
      const rows=this.store.eventPage(cached.sequence,maxCatchupRows+1);
      const sequence=rows.at(-1)?.sequence??cached.sequence;
      if(![...cached.engine.instruments.values()].some(i=>i.privateFundTerms)&&rows.length<=maxCatchupRows && cached.sourceEvents+rows.length<=this.maxProjectionEvents && rows.every(row=>!row.event.supersedes&&nativeEvent(row.event))) {
        const visible=rows.map(row=>row.event).filter(event=>
          (!input.asOf||event.effectiveDate<=input.asOf) &&
          (!input.knownAt||Date.parse(event.recordedAt)<=Date.parse(input.knownAt)));
        // No reference escapes the service. A failed partial application discards this projection;
        // full replay below supplies the canonical ordering and error.
        this.projection=undefined;
        try {
          for(const event of visible)cached.engine.apply(event);
          cached.sequence=sequence;
          cached.sourceEvents+=rows.length;
          cached.pending=false;
          this.projection=cached;
          return cached.engine;
        } catch {}
      }
    }
    if(!transientJournals || cached?.revision!==revision)this.projection=undefined;
    // A richer projection can serve less detailed requests at this cutoff.
    // When upgrading, keep the capabilities the preceding projection already had.
    const instruments=this.store.instruments();
    this.couponProfile=instruments.some(i=>i.noteTerms!==undefined||i.privateShareTerms!==undefined||i.couponEntitlement!==undefined||i.effectiveInterest!==undefined||i.treasuryFrn!==undefined||i.listedTerms!==undefined||i.nominalDebtTerms!==undefined||i.tipsTerms!==undefined||i.privateFundTerms!==undefined||i.securityCashPolicy!==undefined);
    const engine=new AccountingEngine(instruments,{
      financingAudit:input.includeFinancing,retainJournals:input.includeFinancing || input.includeJournals || Boolean(sameCutoff && cached.engine.options.retainJournals),
      retainDisposals:input.includeFinancing || retainDisposals || Boolean(sameCutoff && cached.engine.options.retainDisposals),
      ...(instruments.some(i=>i.noteTerms)?{instrumentFacts:this.store.instrumentFacts(),factKnownAt:input.knownAt}:{}),
      pooledAverageCostBooks:pooledBooks(this.store.bookPolicies()),
    });
    const history=this.store.events();
    engine.replay(history,{asOf:input.asOf,knownAt:input.knownAt});
    if(eligible && !transientJournals && history.length<=this.maxProjectionEvents && nativeCatalogue(instruments) && history.every(nativeEvent)) {
      const sequence=this.store.lastEventSequence();
      this.projection={engine,revision,asOf:input.asOf,knownAt:input.knownAt,corrected:history.some(event=>Boolean(event.supersedes)),
        sequence,sourceEvents:history.length,pending:false};
    }
    return engine;
  }
  private selectedPrices(prices:Record<string,string>,evidence:ValuationEvidence|undefined,asOf:string,knownAt?:string){
    if(!evidence)return prices;
    const {selected,maxAgeDays}=evidence;
    const actual=this.store.resolveMarketData({source:selected.source,keys:selected.observations.map(o=>o.key),asOf,maxAgeDays,...(knownAt?{knownAt}:{})});
    if(canonicalJson(actual)!==canonicalJson(selected))throw new Error('Selected valuation evidence differs from the stored revision');
    return pricesWithEvidence(prices,evidence,asOf,knownAt);
  }
  reportJson(kind:AccountingReportKind,input:AccountingReportInput):string {
    const cacheable=nativeHistoricalModulesEligible();
    return this.queryJson(kind,input,revision=>{
      const engine=this.reportEngine(kind,input,revision,cacheable);
      const instrumentFilter=input.instrumentIds===undefined?undefined:new Set(input.instrumentIds);
      if(instrumentFilter&&(!['holdings','tax-lots'].includes(kind)||[...instrumentFilter].some(id=>!engine.instruments.has(id))))throw new Error('Instrument scope requires registered instruments on holdings or tax-lots');
      const filterByInstrument=<T extends {instrumentId:string}>(rows:T[])=>instrumentFilter?rows.filter(r=>instrumentFilter.has(r.instrumentId)):rows;
      const scope=instrumentFilter?{instrumentIds:[...instrumentFilter],valuationScope:'SELECTED_PORTFOLIOS' as const}:{};
      const selected=input.portfolioIds?new Set(input.portfolioIds):undefined;
      const states=Array.from(engine.states.values()).filter(s=>!selected||selected.has(s.portfolioId));
      const prices=this.selectedPrices(input.prices,input.valuationEvidence,input.asOf,input.knownAt);
      const tips=(kind==='holdings'||kind==='tax-lots')?tipsDetails(states,engine.instruments).tipsDetails:undefined;
      const nominal=(kind==='holdings'||kind==='tax-lots')?nominalDebtRows(states,engine.instruments,input.prices):{};
      const scopedNominal={
        ...(nominal.nominalDebt?{nominalDebt:filterByInstrument(nominal.nominalDebt)}:{}),
        ...(nominal.bondOptions?{bondOptions:filterByInstrument(nominal.bondOptions)}:{}),
        ...(nominal.bondConversions?{bondConversions:filterByInstrument(nominal.bondConversions)}:{})
      };
      const scopedTips=tips?{tipsDetails:filterByInstrument(tips)}:{};
      const privateShares=privateShareRows(states,engine.instruments,prices,input.asOf).privateShares;
      const noteRows=kind==='bundle'?{}:structuredNoteRows(states,engine.instruments,prices,input.asOf);
      const scopedNotes=noteRows.structuredNoteObservations?{structuredNoteObservations:filterByInstrument(noteRows.structuredNoteObservations),structuredNotes:filterByInstrument(noteRows.structuredNotes!)}:{};
      const scopedPrivateShares=privateShares?{privateShares:filterByInstrument(privateShares)}:{};
      let result:unknown;
      if (kind === 'bundle') {
        result = {
          asOf: input.asOf, knownAt: input.knownAt ?? null,
          ...reportBundle(states, engine.instruments, engine.modules, prices, input.asOf, {includeFinancing:input.includeFinancing}),
          ...(input.includeJournals ? { journals: states.flatMap(state => state.journals) } : {}),
        };
      } else if(kind==='holdings'){
        const output=states.some(s=>[...s.positions.values()].some(p=>p.otcLots))?otcHoldingResponse(states,engine.instruments,engine.modules,prices,input.asOf):
          {holdings:holdingsReport(states,engine.instruments,engine.modules,prices,input.asOf)};
        result={...scopedNotes,...scopedPrivateShares,asOf:input.asOf,knownAt:input.knownAt??null,...scopedNominal,...scopedTips,...scope,holdings:filterByInstrument(output.holdings),
          ...(states.some(s=>s.cashClaims)?{withholding:filterByInstrument(withholdingReport(states))}:{}),
          ...('otcLots' in output?{otcLots:filterByInstrument(output.otcLots!)}:{})};
      }else{
      const rows=accountingReport(states,engine.instruments,engine.modules,prices,input.asOf,undefined,input.includeFinancing);
      if(kind==='tax-lots'){
        const lots=openTaxLotReport(states,engine.instruments,engine.modules,prices,input.asOf);
        const contracts=contractPositionReport(states,engine.instruments,engine.modules,prices,input.asOf);
        const cohorts=eirRows(states).effectiveInterestCohorts;
        result={...scopedNotes,...scopedPrivateShares,asOf:input.asOf,...(cohorts?{effectiveInterestCohorts:filterByInstrument(cohorts)}:{}),...scopedNominal,...scopedTips,...(states.some(s=>s.hasAssignedEir)?{discountedCouponClaims:filterByInstrument(rows.flatMap(r=>(r.discountedCouponClaims??[]).map(c=>({...c,portfolioId:r.portfolioId}))))}:{}),...(rows.some(r=>r.financing)?{financing:rows.flatMap(r=>r.financing?[r.financing]:[])}:{}),...scope,...(rows.some(r=>r.privateFunds)?{privateFunds:filterByInstrument(rows.flatMap(r=>r.privateFunds??[]))}:{}),...(rows.some(r=>r.otcLots)?{otcLots:filterByInstrument(rows.flatMap(r=>r.otcLots??[]))}:{}),
          openLots:filterByInstrument(lots),...(states.some(s=>s.hasBondTransfers)?{bondTransfers:filterByInstrument(rows.flatMap(r=>(r.bondTransfers??[]).map(t=>({...t,portfolioId:r.portfolioId}))))}:{}),
          disposals:filterByInstrument(disposalTaxLotReport(states)),income:filterByInstrument(incomeTaxLotReport(states)),
          basisAdjustments:filterByInstrument(basisAdjustmentReport(states)),reconciliation:reconcileTaxLots(lots,rows),
          ...(rows.some(r=>r.cashClaims)?{cashClaims:filterByInstrument(rows.flatMap(r=>r.cashClaims??[]))}:{}),...(states.some(s=>s.signedAccrualAdjustment!==undefined)?{couponClaims:filterByInstrument(rows.flatMap(r=>r.couponClaims??[])),
            couponAccrualAdjustments:filterByInstrument(states.flatMap(s=>(s.couponCarryRecords??[]).map(r=>({...r}))))}:{}),
          ...(contracts.length?{contractPositions:filterByInstrument(contracts)}:{})};
      }else{
        const positions=states.map(state=>({
          portfolioId:state.portfolioId,
          positions:[...state.positions.values()].map(({corporateLotIds:_,...position})=>({
            ...position,lots:position.lots.filter(lot=>lot.listedKind?Number(lot.quantity)!==0:Number(lot.quantity)>0),
          })),
        }));
        result={...scopedNotes,...scopedPrivateShares,asOf:input.asOf,knownAt:input.knownAt??null,portfolios:rows,total:consolidate(rows),positions,...(states.some(s=>s.hasBondConversions)?{bondConversions:nominalDebtRows(states,engine.instruments,prices).bondConversions}:{}),
          ...(input.includeJournals?{journals:states.flatMap(s=>s.journals)}:{})};
      }
      }
      return result;
    },cacheable);
  }
  privateFundReport(input:{portfolioId:string;asOf:string;knownAt?:string}){
    return this.store.readSnapshot(()=>{
      const engine=new AccountingEngine(this.store.instruments(),{pooledAverageCostBooks:pooledBooks(this.store.bookPolicies())});
      const state=engine.replay(this.store.events(),input).get(input.portfolioId);
      if(!state)throw Error('Unknown portfolio at private fund report horizon');
      const interests=[...state.positions.values()].flatMap(p=>p.privateFund?[{instrumentId:p.instrumentId,...structuredClone(p.privateFund),...fundCommitment(p.privateFund,input.asOf),returns:fundReturns(p.privateFund,input.asOf),
        valuation:fundedInterestValue(p.privateFund),valuationAvailable:!!fundedInterestValue(p.privateFund)}]:[]);
      return {portfolioId:state.portfolioId,asOf:input.asOf,knownAt:input.knownAt??null,cash:state.cash,receivable:state.receivable,payable:state.payable,interests};
    });
  }
  listedBookReport(input:{portfolioId:string;asOf:string;knownAt?:string;prices?:Record<string,string>}){
    return this.store.readSnapshot(()=>{
      const engine=new AccountingEngine(this.store.instruments(),{pooledAverageCostBooks:pooledBooks(this.store.bookPolicies())});
      const history=this.store.events(),horizon={asOf:input.asOf,knownAt:input.knownAt};
      const selected=selectEvents(history,horizon).filter(e=>e.portfolioId===input.portfolioId);
      const state=engine.replay(history,horizon).get(input.portfolioId);
      if(!state?.listedMetadata)throw new Error('No visible listed-book report for portfolio');
      const envelope={portfolioId:input.portfolioId,asOf:input.asOf,knownAt:input.knownAt??null};
      const optionIds=new Set(selected.map(e=>e.instrumentId).filter(id=>engine.instruments.get(id!)?.assetClass==='listed-option'));
      const families=new Set(selected.map(e=>JSON.stringify(engine.instruments.get(e.instrumentId!)?.listedTerms)));
      if(state.listedReport&&selected.every(e=>e.type==='LISTED_BOOK_EVENT_V1')&&families.size===1&&optionIds.size<=1&&!input.prices)
        return {...envelope,checkpoint:state.listedReport};
      const evidence=new Map<string,{eventId:string;effectiveDate:string;recordedAt:string}[]>();
      for(const e of selected){
        const instruction=e.listedInstruction;
        if(!instruction||!('claim' in instruction))continue;
        const rows=evidence.get(instruction.claim)??[];
        rows.push({eventId:e.id,effectiveDate:e.effectiveDate,recordedAt:e.recordedAt});
        evidence.set(instruction.claim,rows);
      }
      const claims=Object.fromEntries([...state.listedMetadata.claims].map(([id,c])=>[id,{...c,evidence:evidence.get(id),instrumentId:state.listedMetadata!.owners.get(id)}]));
      const missingClaim=Object.values(claims).some(c=>c.value===null);
      const positions=Object.fromEntries([...state.positions].filter(([,p])=>!new D(p.quantity).isZero()||hasOpenListedLot(p)).map(([id,p])=>{
        const basis=p.lots.reduce((n,l)=>n.plus(l.cost),new D(0)).toFixed();
        let marketValue:string|null=null;
        const unvalued=p.lots.some(l=>l.listedKind==='pending'&&claims[l.id]?.value===null);
        if(input.prices&&!unvalued){
          const scoped={...state,financing:undefined,positions:new Map([[id,p]])};
          const [row]=accountingReport([scoped],engine.instruments,engine.modules,input.prices,input.asOf);
          marketValue=row.marketValue;
        }
        const lots=p.lots.filter(l=>!new D(l.quantity).isZero()).map(l=>{
          if(!l.listedKind)return l;
          const amount=l.listedKind==='pending'?claims[l.id]?.value??null:
            input.prices&&Object.hasOwn(input.prices,id)?listedLotMark(state,p,l,engine.instruments.get(id)!,input.prices,input.asOf).toFixed():null;
          return {...l,marketValue:amount};
        });
        return [id,{quantity:p.quantity,basis,marketValue,lots}];
      }));
      const totals=!missingClaim&&input.prices?accountingReport([state],engine.instruments,engine.modules,input.prices,input.asOf)[0]:undefined;
      return {...envelope,checkpoint:{cash:state.cash,restrictedCash:state.collateral??'0',purchasedAccrued:state.purchasedAccrued??'0',
        netContributed:state.contributedCapital,fees:state.fees,ordinaryIncome:state.income,realized:{total:state.realizedPnl},
        variationByLot:undefined,positions,claims,nav:totals?.nav??null,marketValue:totals?.marketValue??null,
        valuationStatus:missingClaim?'MISSING_CLAIM_MARK':totals?'COMPLETE':'MISSING_MARKET_INPUTS'}};
    });
  }
  ledgerHistoryJson(input:LedgerHistoryInput):string {
    // A changed callback/Decimal environment is not part of a database revision.
    // Bypass response reuse too: the canonical current behavior must be observed.
    const cacheable=nativeHistoricalModulesEligible();
    return this.queryJson('ledger-history',input,()=>{
      const instruments=this.store.instruments();
      this.couponProfile=instruments.some(i=>i.noteTerms!==undefined||i.privateShareTerms!==undefined||i.couponEntitlement!==undefined||i.effectiveInterest!==undefined||i.treasuryFrn!==undefined||i.listedTerms!==undefined||i.nominalDebtTerms!==undefined||i.tipsTerms!==undefined||i.privateFundTerms!==undefined||i.securityCashPolicy!==undefined);
      if(instruments.some(i=>i.privateShareTerms||i.noteTerms)){
        const checkpoints=input.checkpoints.map(mark=>({...mark,prices:this.selectedPrices(mark.prices,mark.valuationEvidence,mark.date,input.knownAt)}));
        return ledgerHistory(instruments,this.store.events(),{...input,checkpoints},{instrumentFacts:this.store.instrumentFacts(),factKnownAt:input.knownAt,pooledAverageCostBooks:pooledBooks(this.store.bookPolicies())});
      }
      return this.historyProjection.project(instruments,this.store.events(),input,{pooledAverageCostBooks:pooledBooks(this.store.bookPolicies())});
    },cacheable);
  }
  private queryJson(kind:string,input:unknown,render:(revision:string)=>unknown,cacheable=true):string {
    return this.store.readSnapshot(()=>{
      const revision=this.store.revisionToken();
      if(revision!==this.revision){this.cache.clear();this.cacheBytes=0;this.couponProfile=false;this.revision=revision}
      // Full canonical key avoids hash-collision semantics; every wire input
      // (including checkpoints and portfolio order) participates in the key.
      const key=canonicalJson({kind,input});
      const cached=this.cache.get(key);
      if(cacheable&&!this.couponProfile&&cached){this.cache.delete(key);this.cache.set(key,cached);this.hits++;return cached.json}
      this.misses++;
      const json=JSON.stringify(render(revision)),bytes=Buffer.byteLength(json)+Buffer.byteLength(key);
      if(cacheable&&!this.couponProfile&&this.maxEntries>0 && bytes<=this.maxBytes){
        while(this.cache.size && (this.cache.size>=this.maxEntries || this.cacheBytes+bytes>this.maxBytes)){
          const oldest=this.cache.keys().next().value!;this.cacheBytes-=this.cache.get(oldest)!.bytes;this.cache.delete(oldest);
        }
        this.cache.set(key,{json,bytes});this.cacheBytes+=bytes;
      }
      return json;
    });
  }
  validationStats():{incrementalBatches:number;rebuilds:number;replayFallbacks:number}{return {incrementalBatches:this.incrementalBatches,rebuilds:this.validationRebuilds,replayFallbacks:this.replayFallbacks}}
  /** Committed cash revisions validated by replaying a closed portfolio. */
  correctionStats(){return {scopedBatches:this.#scopedBatches,scopedRows:this.#scopedRows};}
  /** Last computed history query; a serialized response-cache hit does not run a projection. */
  historyStats(){return this.historyProjection.stats;}
  cacheStats():{hits:number;misses:number;entries:number;bytes:number}{return {hits:this.hits,misses:this.misses,entries:this.cache.size,bytes:this.cacheBytes}}
}
