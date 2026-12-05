import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backup} from 'node:sqlite';
import {z} from 'zod';
import {AccountingEngine} from '../core/engine.js';
import {AccountingService} from './service.js';
import {date,decimal,eventSchema,instrumentSchema,ledgerHistorySchema} from './schemas.js';
import {canonicalJson,EventStore} from './store.js';

const name=z.string().min(1);
const sha256=z.string().regex(/^[a-f0-9]{64}$/);
const source=z.object({sha256,page:z.number().int().positive(),row:name}).strict();
const row=<T extends z.ZodType>(value:T)=>z.object({source,value}).strict();
const packetSchema=z.object({
  adapterVersion:name,
  instruments:z.array(row(instrumentSchema)).max(10000),
  openingEvents:z.array(row(eventSchema)).max(20000),
  events:z.array(row(eventSchema)).max(20000),
}).strict().superRefine((packet,ctx)=>{
  if(!packet.instruments.length&&!packet.openingEvents.length&&!packet.events.length)
    ctx.addIssue({code:'custom',message:'Empty import packet'});
  const eventIds=new Set<string>();
  for(const section of ['instruments','openingEvents','events'] as const){
    const ids=section==='instruments'?new Set<string>():eventIds;
    packet[section].forEach(({value},i)=>{
      const path=[section,i,'value'];
      if(ids.has(value.id))ctx.addIssue({code:'custom',path,message:'Duplicate identity in packet'});
      ids.add(value.id);
      if(section!=='instruments'&&(('type' in value&&String(value.type)==='OPENING_CUSTODY')!==(section==='openingEvents')))
        ctx.addIssue({code:'custom',path,message:'Opening custody must appear in openingEvents and activity in events'});
    });
  }
});
type Packet=z.infer<typeof packetSchema>;
const head=z.string().regex(/^\d+:[a-f0-9]{64}$/);
const digest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const counts=(p:Packet)=>({instruments:p.instruments.length,openingEvents:p.openingEvents.length,events:p.events.length});
export class WorkflowConflict extends Error {}

function apply(store:EventStore,packet:Packet){
  const before=store.auditHead();
  const instruments=packet.instruments.map(r=>r.value);
  store.appendInstruments(instruments);
  new AccountingEngine(store.instruments());
  const events=[...packet.openingEvents,...packet.events].map(r=>r.value);
  const exists=store.db.prepare('SELECT 1 FROM events WHERE id=?');
  for(const event of events)if(exists.get(event.id))throw new Error(`Event already imported: ${event.id}`);
  new AccountingService(store).appendEvents(events);
  if(store.auditHead()===before)throw new Error('Packet has no new source records');
}

/** Validate against an online SQLite snapshot. All trial writes target a private temporary database. */
export async function validateImport(store:EventStore,body:unknown){
  const {packet}=z.object({packet:z.json()}).strict().parse(body);
  const parsed=packetSchema.safeParse(packet),packetDigest=digest(packet);
  if(!parsed.success)return {valid:false,packetDigest,auditHead:store.auditHead(),errors:parsed.error.issues.map(({path,message})=>({path,message}))};
  if(digest(parsed.data)!==packetDigest)
    return {valid:false,packetDigest,auditHead:store.auditHead(),errors:[{path:[],message:'Packet contains fields outside the canonical schema'}]};
  const dir=await mkdtemp(join(tmpdir(),'custody-validate-'));
  try{
    const file=join(dir,'trial.sqlite');
    await backup(store.db,file);
    const trial=new EventStore(file);
    try{
      const auditHead=trial.auditHead();
      try{
        trial.importTransaction(()=>apply(trial,parsed.data));
        return {valid:true,packetDigest,auditHead,counts:counts(parsed.data),errors:[]};
      }catch(error){
        const message=error instanceof Error?error.message:String(error);
        const locations=[];
        for(const section of ['instruments','openingEvents','events'] as const){
          for(const [i,r] of parsed.data[section].entries())
            if(message.includes(r.value.id))locations.push({path:[section,i],source:r.source});
        }
        return {valid:false,packetDigest,auditHead,errors:[{message,locations}]};
      }
    }finally{trial.close()}
  }finally{await rm(dir,{recursive:true,force:true})}
}

export function commitImport(store:EventStore,body:unknown){
  const input=z.object({expectedHead:head,packetDigest:sha256,idempotencyKey:name.max(256),packet:z.json()}).strict().parse(body);
  const packetDigest=digest(input.packet);
  if(packetDigest!==input.packetDigest)throw new WorkflowConflict('Packet digest mismatch');
  return store.importTransaction(()=>{
    store.ensureImportSchema();
    const existing=store.db.prepare('SELECT packet,receipt FROM import_receipts WHERE id=?').get(input.idempotencyKey);
    if(existing){
      const receipt=JSON.parse(String(existing.receipt));
      if(receipt.packetDigest!==packetDigest||receipt.previousHead!==input.expectedHead||digest(JSON.parse(String(existing.packet)))!==packetDigest)
        throw new WorkflowConflict('Idempotency key conflicts with original submission');
      return receipt;
    }
    if(store.auditHead()!==input.expectedHead)throw new WorkflowConflict('Stale ledger head');
    const packet=packetSchema.parse(input.packet);
    if(digest(packet)!==packetDigest)throw new Error('Packet contains fields outside the canonical schema');
    apply(store,packet);
    return store.recordImport(input.packet,{idempotencyKey:input.idempotencyKey,packetDigest,previousHead:input.expectedHead,counts:counts(packet)});
  });
}

const reportSpec=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('ledger-history'),input:ledgerHistorySchema}).strict(),
  z.object({kind:z.enum(['accounting','tax-lots','holdings','bundle']),input:z.object({
    asOf:date,knownAt:z.iso.datetime().optional(),prices:z.record(name,decimal),
    portfolioIds:z.array(name).optional(),instrumentIds:z.array(name).optional(),
    includeJournals:z.boolean().default(false),includeFinancing:z.boolean().optional(),
  }).strict()}).strict(),
]);
type Spec=z.infer<typeof reportSpec>;
function render(service:AccountingService,report:Spec,expectedHead:string){
  const auditHead=service.store.auditHead();
  if(expectedHead!==auditHead)throw new WorkflowConflict('Stale ledger head');
  const result=JSON.parse(report.kind==='ledger-history'?service.ledgerHistoryJson(report.input):service.reportJson(report.kind,report.input));
  const ledgerImports=service.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='import_receipts'").get()
    ?service.store.db.prepare("SELECT id,json_extract(receipt,'$.packetDigest') AS packetDigest,json_extract(packet,'$.adapterVersion') AS adapterVersion FROM import_receipts ORDER BY rowid").all():[];
  return {auditHead,ledgerImports,inputDigest:digest(report),reportDigest:digest(result),valuationInputs:report.kind==='ledger-history'?report.input.checkpoints:report.input.prices,report:result};
}
export function pinnedReport(service:AccountingService,kind:string,body:unknown){
  const {expectedHead,...input}=z.object({expectedHead:head}).passthrough().parse(body);
  const spec=reportSpec.parse({kind,input});
  return service.store.readSnapshot(()=>render(service,spec,expectedHead));
}

const selector=z.object({where:z.record(name,z.string()).refine(values=>Object.keys(values).length>0)}).strict();
const path=z.array(z.union([name,z.number().int().nonnegative(),selector])).min(1);
function lookup(report:unknown,steps:z.infer<typeof path>):unknown {
  let current=report;
  for(const step of steps){
    if(current===null||typeof current!=='object')return undefined;
    if(typeof step==='object'){
      if(!Array.isArray(current))return undefined;
      const found=current.filter(x=>x&&Object.entries(step.where).every(([k,v])=>Object.hasOwn(x,k)&&x[k]===v));
      if(found.length!==1)return undefined;
      current=found[0];
    }else{
      if(Array.isArray(current)!==(typeof step==='number')||!Object.hasOwn(current,step))return undefined;
      current=(current as Record<string,unknown>)[step];
    }
  }
  return current;
}

// Align integer coefficients before subtraction so comparison never rounds at a working precision.
function difference(actual:string,expected:string,tolerance:string){
  const values=[actual,expected,tolerance];
  const scale=Math.max(...values.map(v=>v.split('.')[1]?.length??0));
  const [a,e,t]=values.map(v=>BigInt(v.replace('.','')+'0'.repeat(scale-(v.split('.')[1]?.length??0))));
  const delta=a-e,absolute=delta<0n?-delta:delta;
  const digits=absolute.toString().padStart(scale+1,'0');
  const amount=(delta<0n?'-':'')+(scale?digits.slice(0,-scale)+'.'+digits.slice(-scale):digits);
  return {difference:amount,passed:absolute<=t};
}

export function reconcile(service:AccountingService,body:unknown){
  const input=z.object({expectedHead:head,report:reportSpec,observations:z.array(z.object({
    path,unit:name.optional(),expected:decimal.max(2048),tolerance:z.string().regex(/^\d+(\.\d+)?$/).max(2048),source,
  }).strict()).min(1).max(50000)}).strict().parse(body);
  return service.store.readSnapshot(()=>{
    const output=render(service,input.report,input.expectedHead);
    const seen=new Set<string>();
    const comparisons=input.observations.map(observation=>{
      const key=canonicalJson(observation.path);
      if(seen.has(key))throw new Error('Duplicate observation path');
      seen.add(key);
      const value=lookup(output.report,observation.path);
      // Numeric analytics use JSON numbers. Expand their shortest round-trip representation for exact base-10 comparison.
      const actual=typeof value==='number'&&Number.isFinite(value)?expandNumber(value):value;
      if(typeof actual!=='string'||!decimal.safeParse(actual).success)
        return {...observation,actual:null,difference:null,passed:false,reason:'Missing or nonnumeric report field'};
      return {...observation,actual,...difference(actual,observation.expected,observation.tolerance)};
    });
    return {...output,coverage:'submitted-fields',observationDigest:digest(input.observations),comparisons,passed:comparisons.every(c=>c.passed)};
  });
}
function expandNumber(value:number):string{
  const [coefficient,exponent]=String(Math.abs(value)).split('e');
  if(exponent===undefined)return String(value);
  const digits=coefficient.replace('.','');
  const position=coefficient.split('.')[0].length+Number(exponent);
  const magnitude=position<=0?'0.'+'0'.repeat(-position)+digits:position>=digits.length?digits+'0'.repeat(position-digits.length):digits.slice(0,position)+'.'+digits.slice(position);
  return (value<0?'-':'')+magnitude;
}
