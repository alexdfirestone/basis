import {normalizeMarketDataRequest,normalizeMarketObservation,resolveMarketRows,validateQuoteInstrument,type ResolvedMarketData} from './market-data.js';
import type {Instrument} from './types.js';
export interface ValuationEvidence {selected:ResolvedMarketData;maxAgeDays:number}
const evidenceKey=Symbol('dated-supplied-valuation');
type MarkedPrices=Record<string,string>&{[evidenceKey]?:ValuationEvidence};
export function pricesWithEvidence(prices:Record<string,string>,e:ValuationEvidence,asOf:string,knownAt?:string):Record<string,string>{
 const m=e.selected;
 if(asOf!==m.asOf||(knownAt?Date.parse(knownAt):null)!==(m.knownAt?Date.parse(m.knownAt):null))throw new Error('Valuation date or knowledge cutoff mismatch');
 const req=normalizeMarketDataRequest({asOf,...(knownAt?{knownAt}:{}),keys:Object.keys(m.prices),source:m.source,maxAgeDays:e.maxAgeDays});
 const rows=m.observations.map(({ageDays,...row})=>normalizeMarketObservation(row));
 const resolved=resolveMarketRows(rows,req);
 if(m.observations.length!==resolved.observations.length||Object.keys(prices).length!==Object.keys(m.prices).length)throw new Error('Ambiguous or incomplete selected price evidence');
 for(const row of resolved.observations){
   const supplied=m.observations.find(o=>o.key===row.key)!;
   if(row.id!==supplied.id||row.ageDays!==supplied.ageDays||row.value!==prices[row.key]||row.value!==m.prices[row.key])throw new Error('Price differs from selected valuation evidence');
 }
 const marked:MarkedPrices=Object.assign(Object.create(null),prices);
 Object.defineProperty(marked,evidenceKey,{value:{selected:resolved,maxAgeDays:e.maxAgeDays}});
 return Object.freeze(marked);
}
export function profileMark(i:Instrument,source:string,prices:Record<string,string>,asOf:string,knownAt?:string){
 const e=(prices as MarkedPrices)[evidenceKey],row=e?.selected.observations.find(x=>x.key===i.id);
 if(!e||!row||row.kind!=='PRICE'||row.source!==source||e.selected.asOf!==asOf||row.value!==prices[i.id]||knownAt&&Date.parse(knownAt)!==Date.parse(e.selected.knownAt??''))throw new Error('Missing eligible dated supplied market value for '+i.id);
 validateQuoteInstrument(row,i);
 return {...row,asOf:e.selected.asOf,knownAt:e.selected.knownAt??null,maxAgeDays:e.maxAgeDays};
}
