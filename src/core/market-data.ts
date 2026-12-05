import { decimal, validDate } from './money.js';
import type { Instrument } from './types.js';

export type QuoteConvention = 'USD_CLEAN_PV_PER_LONG_UNIT' | 'USD_ACCRUED_PER_BOND_UNIT' | 'CME_SETTLEMENT_POINTS' | 'PER_100_CURRENT_FACE' | 'ACCRUED_PER_100_CURRENT_FACE' | 'PER_UNIT' | 'PER_100_FACE' | 'TOTAL_USD_PV' | 'USD_PER_UNIT';
/** An observed price, not a forecast. Corrections retain the same observation time and economic units. */
export interface MarketObservation {
  id:string; key:string; kind:'PRICE'|'FX'|'BOND_ACCRUED'; currency:string; convention:QuoteConvention;
  value:string; observedAt:string; recordedAt:string; source:string; supersedes?:string; evidenceHash?:string;
}
export type MarketSources=string|Record<string,string>;
export interface MarketDataRequest {asOf:string; knownAt?:string; source:MarketSources; keys:readonly string[]; maxAgeDays:number}
export interface ResolvedMarketData {
  asOf:string; knownAt?:string; source:MarketSources; prices:Record<string,string>;
  observations:(MarketObservation & {ageDays:number})[];
}
const observationFields=new Set(['id','key','kind','currency','convention','value','observedAt','recordedAt','source','supersedes','evidenceHash']);
const requestFields=new Set(['asOf','knownAt','source','keys','maxAgeDays']);
function object(value:unknown,allowed:ReadonlySet<string>):Record<string,unknown> {
  if(!value || typeof value!=='object' || Array.isArray(value) || ![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw new Error('Expected a plain market-data object');
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Reflect.ownKeys(value).some(k=>typeof k!=='string'||!allowed.has(k)))throw new Error('Unsupported market-data field');
  for(const descriptor of Object.values(descriptors))if(!('value' in descriptor))throw new Error('Market-data accessors are unsupported');
  return value as Record<string,unknown>;
}
function text(value:unknown,label:string,max=512):string {
  if(typeof value!=='string'||!value.trim()||value.length>max||Buffer.from(value,'utf8').toString('utf8')!==value)throw new Error(`Invalid ${label}`);
  return value;
}
export function marketTimestamp(value:unknown,label='timestamp'):string {
  const raw=text(value,label,40);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(raw))throw new Error(`Invalid UTC ${label}`);
  validDate(raw.slice(0,10));
  const parsed=new Date(raw);
  if(!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,19)!==raw.slice(0,19))throw new Error(`Invalid ${label}`);
  return parsed.toISOString();
}
export function normalizeMarketObservation(value:unknown):MarketObservation {
  const item=object(value,observationFields);
  const id=text(item.id,'observation ID'),key=text(item.key,'quote key'),source=text(item.source,'quote source');
  const currency=text(item.currency,'quote currency',3);
  if(!/^[A-Z]{3}$/.test(currency))throw new Error('Invalid quote currency');
  const kind=item.kind,convention=item.convention;
  if(kind!=='PRICE'&&kind!=='FX'&&kind!=='BOND_ACCRUED')throw new Error('Invalid quote kind');
  if(!['USD_CLEAN_PV_PER_LONG_UNIT','USD_ACCRUED_PER_BOND_UNIT','CME_SETTLEMENT_POINTS','PER_100_CURRENT_FACE','ACCRUED_PER_100_CURRENT_FACE','PER_UNIT','PER_100_FACE','TOTAL_USD_PV','USD_PER_UNIT'].includes(String(convention)))throw new Error('Invalid quote convention');
  const amount=decimal(text(item.value,'quote value',80),'quote value');
  if(kind==='BOND_ACCRUED'&&(convention!=='USD_ACCRUED_PER_BOND_UNIT'||!key.startsWith('ACCRUED:')||key.length===8||currency!=='USD'||amount.lt(0)))
    throw new Error('Bond accrued quote requires a named USD bond and nonnegative accrued per bond unit');
  if(kind!=='BOND_ACCRUED'&&convention==='USD_ACCRUED_PER_BOND_UNIT')throw new Error('Bond accrued convention requires BOND_ACCRUED observations');
  if(kind==='FX'&&(!/^FX:[A-Z]{3}$/.test(key)||key==='FX:USD'||currency!=='USD'||convention!=='USD_PER_UNIT'||!amount.gt(0)))throw new Error('FX observations must be positive USD per non-USD currency unit');
  if(kind==='PRICE'&&(key.startsWith('FX:')||convention==='USD_PER_UNIT'))throw new Error('Invalid security quote key or convention');
  if(kind==='PRICE'&&convention!=='USD_CLEAN_PV_PER_LONG_UNIT'&&convention!=='TOTAL_USD_PV'&&convention!=='CME_SETTLEMENT_POINTS'&&amount.lt(0))throw new Error('Negative price is unsupported for this quote convention');
  const observedAt=marketTimestamp(item.observedAt,'observation time'),recordedAt=marketTimestamp(item.recordedAt,'knowledge time');
  if(recordedAt<observedAt)throw new Error('Knowledge time precedes observation time');
  const result:MarketObservation={id,key,source,currency,kind,convention:convention as QuoteConvention,value:amount.toFixed(),observedAt,recordedAt};
  if(item.supersedes!==undefined){result.supersedes=text(item.supersedes,'superseded observation');if(result.supersedes===id)throw new Error('Self-correcting market observation');}
  if(item.evidenceHash!==undefined){if(typeof item.evidenceHash!=='string'||!/^[a-f0-9]{64}$/.test(item.evidenceHash))throw new Error('Invalid source evidence hash');result.evidenceHash=item.evidenceHash;}
  return result;
}
export function validateQuoteInstrument(item:MarketObservation,instrument?:Instrument):void {
  if(item.kind==='FX')return;
  if(item.kind==='BOND_ACCRUED'){
    if(instrument?.assetClass!=='bond'||instrument.currency!=='USD'||item.key!=='ACCRUED:'+instrument.id)
      throw new Error('Bond accrued observation requires a registered USD bond');
    return;
  }
  if(instrument?.structuredTerms||instrument?.absTerms){
    const expected=item.key===instrument.id?'PER_100_CURRENT_FACE':item.key===(instrument.structuredTerms??instrument.absTerms!).accruedQuoteKey?'ACCRUED_PER_100_CURRENT_FACE':undefined;
    if(!expected||item.convention!==expected||item.currency!==instrument.currency)throw new Error('Structured quote key, units or currency mismatch');
    return;
  }
  if(!instrument||instrument.id!==item.key)throw new Error(`Unknown quote instrument ${item.key}`);
  const convention:QuoteConvention|undefined=instrument.otcTerms?'USD_CLEAN_PV_PER_LONG_UNIT':instrument.assetClass==='future'&&instrument.listedTerms?.profile==='CME_NORMAL_USD_V1'?'CME_SETTLEMENT_POINTS':['bond','discount-debt','floating-rate-note','loan','structured-note'].includes(instrument.assetClass)?'PER_100_FACE':
    ['fx-forward','swap'].includes(instrument.assetClass)?'TOTAL_USD_PV':
    ['equity','fund','future','listed-option'].includes(instrument.assetClass)?'PER_UNIT':undefined;
  if(!convention)throw new Error(`No supplied-price convention for ${instrument.assetClass}`);
  if(item.convention!==convention||item.currency!==instrument.currency)throw new Error('Quote units or currency do not match instrument');
}
export function validateQuoteCorrection(item:MarketObservation,previous?:MarketObservation):void {
  if(!item.supersedes)return;
  if(!previous||previous.id!==item.supersedes)throw new Error('Unknown superseded market observation');
  for(const key of ['key','source','kind','currency','convention','observedAt'] as const)if(item[key]!==previous[key])throw new Error('Market correction changes observation identity or units');
  if(item.recordedAt<=previous.recordedAt)throw new Error('Market correction requires later knowledge time');
}
export function normalizeMarketDataRequest(value:unknown):MarketDataRequest {
  const input=object(value,requestFields);
  const asOf=text(input.asOf,'market valuation date',10);validDate(asOf);
  if(!Array.isArray(input.keys)||!input.keys.length||input.keys.length>10000)throw new Error('Market selection requires 1–10000 quote keys');
  const keys=input.keys.map(k=>text(k,'quote key'));
  if(new Set(keys).size!==keys.length)throw new Error('Duplicate market quote key');
  let source:MarketSources;
  if(typeof input.source==='string')source=text(input.source,'quote source');
  else {
    const sourceMap=object(input.source,new Set(keys));
    source=Object.create(null) as Record<string,string>;
    for(const key of keys)source[key]=text(Object.hasOwn(sourceMap,key)?sourceMap[key]:undefined,'source for '+key);
  }
  if(!Number.isSafeInteger(input.maxAgeDays)||Number(input.maxAgeDays)<0||Number(input.maxAgeDays)>36600)throw new Error('Explicit nonnegative market-data age limit required');
  return {asOf,source,keys,maxAgeDays:Number(input.maxAgeDays),...(input.knownAt===undefined?{}:{knownAt:marketTimestamp(input.knownAt,'knowledge cutoff')})};
}
/** Rows must already be visible terminal revisions. No source blending or silent stale-price fallback. */
export function resolveMarketRows(rows:readonly MarketObservation[],request:MarketDataRequest):ResolvedMarketData {
  const selected=new Map<string,MarketObservation>(),wanted=new Set(request.keys),cutoff=request.asOf+'T23:59:59.999Z';
  for(const row of rows){
    if(row.source!==marketSourceFor(request,row.key)||!wanted.has(row.key)||row.observedAt>cutoff||(request.knownAt!==undefined&&row.recordedAt>request.knownAt))throw new Error('Market query returned an out-of-scope observation');
    const previous=selected.get(row.key);
    if(!previous||row.observedAt>previous.observedAt)selected.set(row.key,row);
    else if(row.observedAt===previous.observedAt&&row.id!==previous.id)throw new Error('Ambiguous active market observations');
  }
  const prices:Record<string,string>=Object.create(null),observations:ResolvedMarketData['observations']=[];
  for(const key of request.keys){
    const row=selected.get(key);if(!row)throw new Error(`Missing market observation ${key}`);
    const ageDays=(Date.parse(request.asOf)-Date.parse(row.observedAt.slice(0,10)))/86400000;
    if(ageDays>request.maxAgeDays)throw new Error(`Stale market observation ${key}: ${ageDays} days`);
    prices[key]=row.value;observations.push({...row,ageDays});
  }
  return {asOf:request.asOf,...(request.knownAt===undefined?{}:{knownAt:request.knownAt}),source:request.source,prices,observations};
}
export function marketSourceFor(request:MarketDataRequest,key:string):string {return typeof request.source==='string'?request.source:request.source[key]!;}
