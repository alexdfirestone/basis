import {freezeNoteTerms} from '../instruments/memory-note.js';
import {freezePrivateShares} from '../core/private-shares.js';
import {privateFundModule} from '../instruments/private-fund.js';
import type {NoteObservation} from '../core/memory-note-types.js';
import { DatabaseSync, backup as sqliteBackup, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import type { AccountingEvent, Instrument } from '../core/types.js';
import { validateStructuredCatalog } from '../instruments/structured.js';
import { normalizeMarketObservation, normalizeMarketDataRequest, validateQuoteInstrument, validateQuoteCorrection, resolveMarketRows, marketSourceFor, type MarketObservation, type ResolvedMarketData } from '../core/market-data.js';

export interface BookPolicy { portfolioId:string; instrumentId:string; method:'POOLED_AVERAGE' }
type Entity = 'import-packet' | 'instrument-fact' | 'instrument' | 'event' | 'book-policy' | 'market-observation';
const policyId = (portfolioId:string,instrumentId:string) => JSON.stringify([portfolioId,instrumentId]);
interface AuditEntry { sequence:number; entity:Entity; entityId:string; payloadHash:string; previousHash:string; entryHash:string; recordedAt:string }
const genesis = '0'.repeat(64);
const hash = (text:string) => createHash('sha256').update(text).digest('hex');
function sqliteText(value:string,label:string):void {
  if(typeof value!=='string'||Buffer.from(value,'utf8').toString('utf8')!==value)throw new Error(`Invalid UTF-8 ${label}`);
}
/** Deterministic JSON preserving nested specific-lot selectors. Object property order is irrelevant; array order is retained. */
export function canonicalJson(value:unknown):string {
  function normalize(item:unknown):unknown {
    if(item===null || typeof item==='string' || typeof item==='boolean') return item;
    if(typeof item==='number') { if(!Number.isFinite(item)) throw new Error('Nonfinite JSON value'); return item; }
    if(Array.isArray(item)) return item.map(x=>x===undefined?null:normalize(x));
    if(typeof item==='object') return Object.fromEntries(Object.entries(item as Record<string,unknown>).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,normalize(v)]));
    throw new Error('Unsupported JSON value');
  }
  return JSON.stringify(normalize(value));
}
function auditHash(entry:Omit<AuditEntry,'entryHash'>):string {
  // Version 2's canonical field order. JSON.stringify still escapes all IDs
  // and timestamps exactly as canonicalJson does for plain scalar values.
  const {entity,entityId,payloadHash,previousHash,recordedAt,sequence}=entry;
  return hash(JSON.stringify({entity,entityId,payloadHash,previousHash,recordedAt,sequence}));
}

/** Append-only source of truth. Corrections are new rows linked through supersedes. */
export class EventStore {
  readonly db:DatabaseSync;
  readonly path:string;
  private auditTransaction?:{sequence:number;headHash:string;insert:StatementSync};
  constructor(path:string){
    this.path=path;
    this.db=new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      this.migrate();
      this.verifyIntegrity();
    } catch(error) {this.db.close();throw error}
  }
  private migrate(){
    const version=Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if(version>6)throw new Error(`Unsupported store schema version ${version}`);
    this.transaction(()=>{
      this.db.exec(`CREATE TABLE IF NOT EXISTS instruments(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,portfolio_id TEXT NOT NULL,effective_date TEXT NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS events_asof ON events(effective_date,recorded_at);
        CREATE INDEX IF NOT EXISTS events_portfolio ON events(portfolio_id,effective_date);
        CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL,description TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));`);
      if(version<1)this.db.prepare('INSERT OR IGNORE INTO schema_migrations VALUES (1,?,?)').run(new Date().toISOString(),'Immutable instrument and event source tables');
      if(version<2){
        // A legacy migration establishes a new audit baseline; it cannot prove pre-migration history.
        for(const row of this.db.prepare('SELECT id,payload FROM instruments ORDER BY rowid').all())this.appendAudit('instrument',String(row.id),String(row.payload));
        for(const row of this.db.prepare('SELECT id,payload FROM events ORDER BY rowid').all())this.appendAudit('event',String(row.id),String(row.payload));
        this.db.prepare('INSERT OR IGNORE INTO schema_migrations VALUES (2,?,?)').run(new Date().toISOString(),'SHA-256 audit chain baseline; legacy rows attested at migration time');
      }
      if(version<3){
        // SQLite cannot widen a CHECK constraint in place. Preserve every previous chain entry byte-for-byte.
        this.db.exec(`ALTER TABLE audit_log RENAME TO audit_log_v2;
          CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event','book-policy')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
          INSERT INTO audit_log SELECT * FROM audit_log_v2;
          DROP TABLE audit_log_v2;
          CREATE TABLE book_policies(id TEXT PRIMARY KEY,portfolio_id TEXT NOT NULL,instrument_id TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(portfolio_id,instrument_id),FOREIGN KEY(instrument_id) REFERENCES instruments(id));`);
        this.db.prepare('INSERT OR IGNORE INTO schema_migrations VALUES (3,?,?)').run(new Date().toISOString(),'Immutable pooled-average book policy elected before trading');
      }
      if(version<4){
        this.db.exec(`ALTER TABLE audit_log RENAME TO audit_log_v3;
          CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event','book-policy','market-observation')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
          INSERT INTO audit_log SELECT * FROM audit_log_v3;
          DROP TABLE audit_log_v3;
          CREATE TABLE market_observations(id TEXT PRIMARY KEY,quote_key TEXT NOT NULL,source TEXT NOT NULL,observed_at TEXT NOT NULL,recorded_at TEXT NOT NULL,supersedes TEXT UNIQUE,payload TEXT NOT NULL,FOREIGN KEY(supersedes) REFERENCES market_observations(id));
          CREATE INDEX market_lookup ON market_observations(source,quote_key,observed_at DESC,recorded_at);
          CREATE UNIQUE INDEX market_original_identity ON market_observations(source,quote_key,observed_at) WHERE supersedes IS NULL;`);
        this.db.prepare('INSERT OR IGNORE INTO schema_migrations VALUES (4,?,?)').run(new Date().toISOString(),'Immutable dated market observations and correction provenance');
      }
      if(version<4)this.db.exec('PRAGMA user_version=4');
    });
  }
  instruments():Instrument[]{return this.db.prepare('SELECT payload FROM instruments ORDER BY id').all().map(r=>JSON.parse(String(r.payload)))}
  events():AccountingEvent[]{return this.db.prepare('SELECT payload FROM events ORDER BY rowid').all().map(r=>JSON.parse(String(r.payload)))}
  bookPolicies():BookPolicy[]{return this.db.prepare('SELECT payload FROM book_policies ORDER BY portfolio_id,instrument_id').all().map(row=>JSON.parse(String(row.payload)))}
  marketObservations():MarketObservation[]{return this.db.prepare('SELECT payload FROM market_observations ORDER BY rowid').all().map(row=>JSON.parse(String(row.payload)))}
  appendMarketObservations(input:readonly unknown[]):void {
    if(!Array.isArray(input)||!input.length||input.length>20000)throw new Error('Expected 1–20000 market observations');
    // Copy and normalize before the transaction; caller mutation cannot alter accepted rows.
    const items=input.map(normalizeMarketObservation);
    const get=this.db.prepare('SELECT payload FROM market_observations WHERE id=?');
    const registered=this.db.prepare('SELECT payload FROM instruments WHERE id=?');
    const accrued=this.db.prepare("SELECT payload FROM instruments WHERE coalesce(json_extract(payload,'$.structuredTerms.accruedQuoteKey'),json_extract(payload,'$.absTerms.accruedQuoteKey'))=?");
    const put=this.db.prepare('INSERT INTO market_observations VALUES (?,?,?,?,?,?,?)');
    this.transaction(()=>{
      for(const item of items){
        const payload=canonicalJson(item),existing=get.get(item.id);
        if(existing){if(String(existing.payload)!==payload)throw new Error(`Market observation collision ${item.id}`);continue;}
        if(item.kind==='BOND_ACCRUED'&&(registered.get(item.key)||accrued.get(item.key)))throw new Error('Bond accrued key conflicts with a registered instrument or structured quote key');
        const definition=item.kind==='FX'?undefined:item.kind==='BOND_ACCRUED'?registered.get(item.key.slice(8)):registered.get(item.key)??accrued.get(item.key);
        validateQuoteInstrument(item,definition?JSON.parse(String(definition.payload)):undefined);
        const previous=item.supersedes?get.get(item.supersedes):undefined;
        validateQuoteCorrection(item,previous?JSON.parse(String(previous.payload)):undefined);
        put.run(item.id,item.key,item.source,item.observedAt,item.recordedAt,item.supersedes??null,payload);
        this.appendAudit('market-observation',item.id,payload);
      }
    });
  }
  resolveMarketData(input:unknown):ResolvedMarketData {
    const request=normalizeMarketDataRequest(input);
    return this.readSnapshot(()=>{
      const rows:MarketObservation[]=[];
      const knownAt=request.knownAt??'9999-12-31T23:59:59.999Z';
      // A correction chain has one original, a single successor per row, and
      // strictly increasing knowledge times within one source/key/observation.
      // Its latest visible revision is therefore the row with greatest recorded_at.
      const close = request.asOf + 'T23:59:59.999Z';
      const observedThrough = knownAt < close ? knownAt : close;
      const selections = Array.from(request.keys,key => {
        // Direct JavaScript callers can supply a sparse array, which SQLite rejected at binding.
        if (key === undefined) throw new TypeError('Provided value cannot be bound to SQLite parameter 2.');
        return [key, marketSourceFor(request,key)];
      });
      const latest = this.db.prepare(`SELECT (
        SELECT q.payload FROM market_observations q
        WHERE q.source=json_extract(selection.value,'$[1]') AND q.quote_key=json_extract(selection.value,'$[0]')
          AND q.observed_at=(
            SELECT v.observed_at FROM market_observations v
            WHERE v.source=json_extract(selection.value,'$[1]') AND v.quote_key=json_extract(selection.value,'$[0]')
              AND v.observed_at<=? AND v.recorded_at<=?
            ORDER BY v.observed_at DESC LIMIT 1
          ) AND q.recorded_at<=?
        ORDER BY q.recorded_at DESC LIMIT 1
      ) AS payload FROM json_each(?) AS selection`);
      for (const row of latest.iterate(observedThrough,knownAt,knownAt,JSON.stringify(selections))) {
        if (row.payload !== null) rows.push(JSON.parse(String(row.payload)));
      }
      return resolveMarketRows(rows,request);
    });
  }
  appendBookPolicies(items:BookPolicy[]){
    const get=this.db.prepare('SELECT payload FROM book_policies WHERE id=?');
    const trading=this.db.prepare("SELECT 1 FROM events WHERE portfolio_id=? AND (json_extract(payload,'$.instrumentId')=? OR json_extract(payload,'$.targetInstrumentId')=? OR EXISTS (SELECT 1 FROM json_each(events.payload,'$.exchangeLegs') leg WHERE json_extract(leg.value,'$.targetInstrumentId')=?)) LIMIT 1");
    const registered=this.db.prepare('SELECT payload FROM instruments WHERE id=?');
    const put=this.db.prepare('INSERT INTO book_policies VALUES (?,?,?,?)');
    this.transaction(()=>{for(const item of items){
      if(!item || typeof item.portfolioId!=='string'||!item.portfolioId||typeof item.instrumentId!=='string'||!item.instrumentId||item.method!=='POOLED_AVERAGE')throw new Error('Invalid book policy');
      sqliteText(item.portfolioId,'portfolio ID');sqliteText(item.instrumentId,'instrument ID');
      const id=policyId(item.portfolioId,item.instrumentId),payload=canonicalJson(item),existing=get.get(id);
      if(existing){if(canonicalJson(JSON.parse(String(existing.payload)))!==payload)throw new Error(`Book policy collision ${id}`);continue;}
      const definition=registered.get(item.instrumentId);
      if(!definition)throw new Error(`Unknown policy instrument ${item.instrumentId}`);
      const instrument=JSON.parse(String(definition.payload)) as Instrument;
      if(!['equity','bond','fund','discount-debt','structured-note','loan','agency-mbs','abs-class'].includes(instrument.assetClass))throw new Error(`Pooled-average policy is unsupported for ${instrument.assetClass}`);
      if(trading.get(item.portfolioId,item.instrumentId,item.instrumentId,item.instrumentId))throw new Error('Book policy must be elected before any trading or lifecycle history');
      put.run(id,item.portfolioId,item.instrumentId,payload);this.appendAudit('book-policy',id,payload);
    }});
  }
  lastEventSequence():number {return Number(this.db.prepare('SELECT MAX(rowid) AS last FROM events').get()!.last??0)}
  /** Cursor is the SQLite source-row sequence, not an economic-date cursor. */
  eventPage(afterSequence=0,limit=1000):{sequence:number;event:AccountingEvent}[]{
    if(!Number.isSafeInteger(afterSequence)||afterSequence<0||!Number.isSafeInteger(limit)||limit<1||limit>20000)throw new Error('Invalid event page cursor/limit');
    return this.db.prepare('SELECT rowid AS sequence,payload FROM events WHERE rowid>? ORDER BY rowid LIMIT ?').all(afterSequence,limit).map(row=>({sequence:Number(row.sequence),event:JSON.parse(String(row.payload))}));
  }
  appendInstruments(items:Instrument[]){
    const get=this.db.prepare('SELECT payload FROM instruments WHERE id=?'),put=this.db.prepare('INSERT INTO instruments VALUES (?,?)');
    this.transaction(()=>{const catalog=new Map(this.instruments().map(i=>[i.id,i]));for(const item of items)if(!catalog.has(item.id))catalog.set(item.id,item);validateStructuredCatalog(catalog.values());for(const item of items){
      if(item.assetClass==='private-fund'||item.privateFundTerms)privateFundModule.validate(item);
      if(item.assetClass==='structured-note'||item.noteTerms){
        const t=freezeNoteTerms(item);
        const conflicting=this.db.prepare("SELECT 1 FROM instruments WHERE id<>? AND json_extract(payload,'$.noteTerms.issuerId')=? AND json_extract(payload,'$.noteTerms.securityId')=? LIMIT 1").get(item.id,t.issuerId,t.securityId);
        if(conflicting)throw new Error('Duplicate issuer and note security identity');
      }
      if(item.privateShareTerms){
        const t=freezePrivateShares(item,[]);
        const conflicting=this.db.prepare("SELECT 1 FROM instruments WHERE id<>? AND json_extract(payload,'$.privateShareTerms.issuerId')=? AND json_extract(payload,'$.privateShareTerms.legalClassId')=? LIMIT 1").get(item.id,t.issuerId,t.legalClassId);
        if(conflicting)throw new Error('Duplicate registered private share class');
      }
      sqliteText(item.id,'instrument ID');const payload=canonicalJson(item),existing=get.get(item.id);if(existing){if(canonicalJson(JSON.parse(String(existing.payload)))!==payload)throw new Error(`Instrument collision ${item.id}`);}else{
        if(item.id.startsWith('ACCRUED:')&&this.db.prepare("SELECT 1 FROM market_observations WHERE quote_key=? AND json_extract(payload,'$.kind')='BOND_ACCRUED' LIMIT 1").get(item.id))
          throw new Error('Instrument ID conflicts with an existing bond accrued observation');
        put.run(item.id,payload);this.appendAudit('instrument',item.id,payload)}}});
  }
  hasFactSchema():boolean{return Number(this.db.prepare('PRAGMA user_version').get()!.user_version)>=5}
  hasInstrumentFacts():boolean{return this.hasFactSchema()&&Boolean(this.db.prepare('SELECT 1 FROM instrument_facts LIMIT 1').get())}
  private ensureFactTable():void {
    this.db.exec(`CREATE TABLE instrument_facts(id TEXT PRIMARY KEY,instrument_id TEXT NOT NULL REFERENCES instruments(id),payload TEXT NOT NULL);
      CREATE INDEX instrument_fact_security ON instrument_facts(instrument_id);`);
    this.db.prepare('INSERT INTO schema_migrations VALUES (5,?,?)').run(new Date().toISOString(),'Typed instrument facts independent of holder accounts');
  }
  ensureImportSchema():void {
    if(!this.importing)throw new Error('Import schema requires an import transaction');
    const version=Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if(version===6)return;
    if(version===4)this.ensureFactTable();
    this.db.exec(`ALTER TABLE audit_log RENAME TO audit_log_before_import;
      CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event','book-policy','market-observation','instrument-fact','import-packet')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
      INSERT INTO audit_log SELECT * FROM audit_log_before_import;
      DROP TABLE audit_log_before_import;
      CREATE TABLE import_receipts(id TEXT PRIMARY KEY,packet TEXT NOT NULL,receipt TEXT NOT NULL,marker TEXT NOT NULL);
      PRAGMA user_version=6;`);
    this.db.prepare('INSERT INTO schema_migrations VALUES (6,?,?)').run(new Date().toISOString(),'Import packet provenance and receipts bound to the ledger audit chain');
  }
  recordImport(packet:unknown,metadata:{idempotencyKey:string;packetDigest:string;previousHead:string;counts:Record<string,number>}){
    if(!this.importing)throw new Error('Import receipt requires an import transaction');
    const marker=canonicalJson(metadata);
    this.appendAudit('import-packet',metadata.idempotencyKey,marker);
    const receipt={...metadata,auditHead:this.auditHead()};
    this.db.prepare('INSERT INTO import_receipts(id,packet,receipt,marker) VALUES (?,?,?,?)')
      .run(metadata.idempotencyKey,canonicalJson(packet),canonicalJson(receipt),marker);
    return receipt;
  }
  instrumentFacts():NoteObservation[]{
    return this.hasFactSchema()?this.db.prepare('SELECT payload FROM instrument_facts ORDER BY rowid').all().map(r=>JSON.parse(String(r.payload))):[];
  }
  appendFactBatch(facts:NoteObservation[],events:AccountingEvent[],validate:(facts:NoteObservation[],events:AccountingEvent[],instruments:Instrument[],policies:BookPolicy[])=>void){
    this.transaction(()=>{
      validate(this.instrumentFacts(),this.events(),this.instruments(),this.bookPolicies());
      if(facts.length){
        if(!this.hasFactSchema()){
          this.db.exec(`ALTER TABLE audit_log RENAME TO audit_log_v4;
            CREATE TABLE audit_log(sequence INTEGER PRIMARY KEY,entity TEXT NOT NULL CHECK(entity IN ('instrument','event','book-policy','market-observation','instrument-fact')),entity_id TEXT NOT NULL,payload_hash TEXT NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL,recorded_at TEXT NOT NULL,UNIQUE(entity,entity_id));
            INSERT INTO audit_log SELECT * FROM audit_log_v4; DROP TABLE audit_log_v4; PRAGMA user_version=5;`);
          this.ensureFactTable();
        }
        const get=this.db.prepare('SELECT payload FROM instrument_facts WHERE id=?'),insert=this.db.prepare('INSERT INTO instrument_facts VALUES (?,?,?)');
        for(const f of facts){sqliteText(f.id,'instrument fact ID');const payload=canonicalJson(f),prior=get.get(f.id);
          if(prior){if(String(prior.payload)!==payload)throw new Error('Fact identity collision')}
          else{insert.run(f.id,f.instrumentId,payload);this.appendAudit('instrument-fact',f.id,payload)}
        }
      }
      this.insertEvents(events);
    });
  }
  appendEvents(items:AccountingEvent[]){this.transaction(()=>this.insertEvents(items))}
  /** Validation and persistence share one writer lock, so another writer cannot invalidate the checked history. */
  validateAndAppendEvents(items:AccountingEvent[],validate:(history:AccountingEvent[],instruments:Instrument[],policies:BookPolicy[])=>void){
    this.transaction(()=>{validate(this.events(),this.instruments(),this.bookPolicies());this.insertEvents(items)});
  }
  /** Stage a private projection under the writer lock; publish its state only after this method commits successfully. */
  prepareAndAppendEvents<T>(items:AccountingEvent[],prepare:(revision:string)=>T):{prepared:T;revision:string}{
    return this.transaction(()=>{
      const prepared=prepare(this.revisionToken());
      this.insertEvents(items);
      // Capture inside the lock: a later external commit must never be assigned to the prepared projection.
      return {prepared,revision:this.revisionToken()};
    });
  }
  private insertEvents(items:AccountingEvent[]){
    const get=this.db.prepare('SELECT payload FROM events WHERE id=?'),put=this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)');
    for(const item of items){sqliteText(item.id,'event ID');sqliteText(item.portfolioId,'portfolio ID');sqliteText(item.effectiveDate,'effective date');sqliteText(item.recordedAt,'recorded time');const payload=canonicalJson(item),existing=get.get(item.id);if(existing){if(canonicalJson(JSON.parse(String(existing.payload)))!==payload)throw new Error(`Event collision ${item.id}`);}else{put.run(item.id,item.portfolioId,item.effectiveDate,item.recordedAt,payload);this.appendAudit('event',item.id,payload)}}
  }
  /** Triggers can change unrelated source rows while committing a validated
   * append. Their effects require a fresh materialization on the next write. */
  permitsValidationReuse():boolean {
    return !this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='trigger' UNION ALL SELECT 1 FROM temp.sqlite_schema WHERE type='trigger' LIMIT 1").get();
  }
  /** A connection-local invalidation token: durable head plus SQLite external/local change counters. */
  revisionToken():string {
    const tail=this.db.prepare('SELECT sequence,entry_hash FROM audit_log ORDER BY sequence DESC LIMIT 1').get();
    const external=this.db.prepare('PRAGMA data_version').get()!.data_version;
    const local=this.db.prepare('SELECT total_changes() AS n').get()!.n;
    // A same-connection table rename or TEMP shadow need not change any row.
    const schema=this.db.prepare('PRAGMA main.schema_version').get()!.schema_version;
    const tempSchema=this.db.prepare('PRAGMA temp.schema_version').get()!.schema_version;
    return `${tail?.sequence??0}:${tail?.entry_hash??genesis}:${external}:${local}:${schema}:${tempSchema}`;
  }
  /** All source reads in the callback observe one SQLite snapshot. Callback must remain synchronous and read-only. */
  readSnapshot<T>(read:()=>T):T {
    if(this.db.isTransaction)return read();
    this.db.exec('BEGIN');
    try {const result=read();this.db.exec('COMMIT');return result}catch(error){this.db.exec('ROLLBACK');throw error}
  }
  private appendAudit(entity:Entity,entityId:string,payload:string){
    let cursor=this.auditTransaction;
    if(!cursor){
      const tail=this.db.prepare('SELECT sequence,entry_hash FROM audit_log ORDER BY sequence DESC LIMIT 1').get();
      cursor={sequence:tail?Number(tail.sequence):0,headHash:tail?String(tail.entry_hash):genesis,insert:this.db.prepare('INSERT INTO audit_log VALUES (?,?,?,?,?,?,?)')};
      this.auditTransaction=cursor;
    }
    const entry={sequence:cursor.sequence+1,entity,entityId,payloadHash:hash(payload),previousHash:cursor.headHash,recordedAt:new Date().toISOString()},entryHash=auditHash(entry);
    cursor.insert.run(entry.sequence,entity,entityId,entry.payloadHash,entry.previousHash,entryHash,entry.recordedAt);
    cursor.sequence=entry.sequence;cursor.headHash=entryHash;
  }
  /** Checks source/index consistency and the entire chain. Anchor returned head externally for rollback evidence. */
  verifyIntegrity():{schemaVersion:number;entries:number;headHash:string}{
    // Existing callers can verify inside a read snapshot or writer lock.
    if(this.db.isTransaction)return this.verifySnapshot();
    return this.readSnapshot(()=>this.verifySnapshot());
  }
  private verifySnapshot():{schemaVersion:number;entries:number;headHash:string}{
    const integrity=this.db.prepare('PRAGMA integrity_check').get();
    if(!integrity || Object.values(integrity)[0]!=='ok')throw new Error('SQLite integrity check failed');
    let previousHash=genesis,sequence=0;
    const schemaVersion=Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    const imports=schemaVersion>=6,facts=schemaVersion>=5;
    const joined=this.db.prepare(`SELECT a.*,
      coalesce(e.id,i.id,p.id,q.id${facts?',f.id':''}${imports?',r.id':''}) AS source_id,coalesce(e.payload,i.payload,p.payload,q.payload${facts?',f.payload':''}${imports?',r.marker':''}) AS payload,
      coalesce(e.portfolio_id,p.portfolio_id) AS portfolio_id,e.effective_date,
      e.recorded_at AS event_recorded_at,p.instrument_id,${facts?'f.instrument_id':'NULL'} AS fact_instrument_id,q.quote_key,q.source AS quote_source,q.observed_at AS quote_observed_at,q.recorded_at AS quote_recorded_at,q.supersedes AS quote_supersedes
      FROM audit_log AS a
      LEFT JOIN events AS e ON a.entity='event' AND e.id=a.entity_id
      LEFT JOIN instruments AS i ON a.entity='instrument' AND i.id=a.entity_id
      LEFT JOIN book_policies AS p ON a.entity='book-policy' AND p.id=a.entity_id
      LEFT JOIN market_observations AS q ON a.entity='market-observation' AND q.id=a.entity_id
      ${facts?"LEFT JOIN instrument_facts AS f ON a.entity='instrument-fact' AND f.id=a.entity_id":''}
      ${imports?"LEFT JOIN import_receipts AS r ON a.entity='import-packet' AND r.id=a.entity_id":''}
      ORDER BY a.sequence`);
    for(const row of joined.iterate()){
      const entry={sequence:Number(row.sequence),entity:row.entity as Entity,entityId:String(row.entity_id),payloadHash:String(row.payload_hash),previousHash:String(row.previous_hash),recordedAt:String(row.recorded_at)};
      if(entry.sequence!==++sequence||entry.previousHash!==previousHash||auditHash(entry)!==row.entry_hash)throw new Error(`Audit chain mismatch at ${sequence}`);
      if(row.source_id===null||hash(String(row.payload))!==entry.payloadHash)throw new Error(`Audit source mismatch at ${sequence}`);
      const payload=JSON.parse(String(row.payload));
      const indexMatches=entry.entity==='import-packet'?payload.idempotencyKey===row.source_id:entry.entity==='instrument-fact'?payload.id===row.source_id&&payload.instrumentId===row.fact_instrument_id&&!Object.hasOwn(payload,'portfolioId'):entry.entity==='market-observation'
        ? payload.id===row.source_id && payload.key===row.quote_key && payload.source===row.quote_source &&
          payload.observedAt===row.quote_observed_at && payload.recordedAt===row.quote_recorded_at && (payload.supersedes??null)===row.quote_supersedes
        : entry.entity==='book-policy'
        ? policyId(payload.portfolioId,payload.instrumentId)===row.source_id && payload.portfolioId===row.portfolio_id &&
          payload.instrumentId===row.instrument_id && payload.method==='POOLED_AVERAGE'
        : payload.id===row.source_id && (entry.entity!=='event' || (payload.portfolioId===row.portfolio_id &&
          payload.effectiveDate===row.effective_date && payload.recordedAt===row.event_recorded_at));
      if(!indexMatches)throw new Error(`Source index mismatch at ${sequence}`);
      previousHash=String(row.entry_hash);
    }
    const total=Number(this.db.prepare('SELECT (SELECT COUNT(*) FROM instruments)+(SELECT COUNT(*) FROM events)+(SELECT COUNT(*) FROM book_policies)+(SELECT COUNT(*) FROM market_observations)'+(facts?'+(SELECT COUNT(*) FROM instrument_facts)':'')+(imports?'+(SELECT COUNT(*) FROM import_receipts)':'')+' AS n').get()!.n);
    if(total!==sequence)throw new Error('Unaudited source rows detected');
    if(imports)this.verifyImportReceipts();
    return {schemaVersion,entries:sequence,headHash:previousHash};
  }
  private verifyImportReceipts():void {
    const anchor=this.db.prepare('SELECT entry_hash FROM audit_log WHERE sequence=?');
    const instruments=this.db.prepare('SELECT payload FROM instruments WHERE id=?');
    const events=this.db.prepare('SELECT payload FROM events WHERE id=?');
    const anchored=(head:string)=>{
      if(typeof head!=='string'||!/^\d+:[a-f0-9]{64}$/.test(head))return false;
      const [sequence,entryHash]=head.split(':');
      return sequence==='0'?entryHash===genesis:anchor.get(sequence)?.entry_hash===entryHash;
    };
    for(const row of this.db.prepare(`SELECT r.*,a.sequence,a.entry_hash FROM import_receipts AS r
      JOIN audit_log AS a ON a.entity='import-packet' AND a.entity_id=r.id`).iterate()){
      const packet=JSON.parse(String(row.packet)),receipt=JSON.parse(String(row.receipt));
      const {auditHead,...metadata}=receipt;
      if(canonicalJson(metadata)!==row.marker||auditHead!==`${row.sequence}:${row.entry_hash}`||
        receipt.idempotencyKey!==row.id||receipt.packetDigest!==hash(canonicalJson(packet))||
        !anchored(receipt.previousHead)||!anchored(receipt.auditHead)||
        BigInt(receipt.previousHead.split(':')[0])>=BigInt(receipt.auditHead.split(':')[0]))
        throw new Error('Import receipt or ledger anchor mismatch');
      for(const section of ['instruments','openingEvents','events']){
        if(!Array.isArray(packet[section])||packet[section].length!==receipt.counts?.[section])
          throw new Error('Import packet count mismatch');
        const query=section==='instruments'?instruments:events;
        for(const {value} of packet[section]){
          const stored=query.get(value.id);
          if(!stored||canonicalJson(JSON.parse(String(stored.payload)))!==canonicalJson(value))
            throw new Error('Import packet source mismatch');
        }
      }
    }
  }
  /** Consistent SQLite online snapshot. Existing destinations are refused to avoid destructive overwrite. */
  async backup(destination:string):Promise<{pages:number;headHash:string}>{
    if(destination===':memory:'||resolve(destination)===resolve(this.path)||existsSync(destination))throw new Error('Backup destination must be a new file');
    this.verifyIntegrity();
    const pages=await sqliteBackup(this.db,destination);
    const snapshot=new EventStore(destination);
    try{return {pages,headHash:snapshot.verifyIntegrity().headHash}}finally{snapshot.close()}
  }
  /** Durable ledger identity shared by every connection and preserved by backup. */
  auditHead():string {
    const tail=this.db.prepare('SELECT sequence,entry_hash FROM audit_log ORDER BY sequence DESC LIMIT 1').get();
    return `${tail?.sequence??0}:${tail?.entry_hash??genesis}`;
  }
  private importing=false;
  /** Compose existing source writers under the same lock. Inner errors escape and roll back the outer transaction. */
  importTransaction<T>(fn:()=>T):T {
    return this.transaction(()=>{this.importing=true;try{return fn()}finally{this.importing=false}});
  }
  private transaction<T>(fn:()=>T):T{if(this.importing)return fn();this.db.exec('BEGIN IMMEDIATE');this.auditTransaction=undefined;try{const result=fn();this.db.exec('COMMIT');return result}catch(e){this.db.exec('ROLLBACK');throw e}finally{this.auditTransaction=undefined}}
  close(){this.db.close()}
}
