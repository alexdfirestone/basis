import type {Instrument,AccountingEvent} from '../src/core/types.js';
// This adapter imports only the economic input instructions. Expected balances never enter the candidate process.
export function canonical(value:any):any{
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,canonical(v)]));
  if(typeof value==='string')return value.replace(/^(-?)\.(?=\d)/,'$10.');
  return value;
}
export function terms(input:any){
  const t=canonical(input),base={currency:t.currency,cashPolicy:'PREFUNDED_USD_V1',feePolicy:t.feePolicy??'EXPENSE',selection:t.selection??'LOT_ID'};
  if(t.priceFactor){
    if(t.moneyProfile!=='CME_NORMAL')throw new Error('Unsupported money profile');
    const {priceFactor,contractMonths,moneyProfile,currency,selection,feePolicy,...treasury}=t;
    return {...base,profile:'CME_NORMAL_USD_V1',priceFactor,...(contractMonths?{contractMonths}:{}),...(t.bond?{treasury}:{})};
  }
  const {side,...contract}=t;return {...contract,...base,profile:'PREMIUM_PAID_USD_V1'};
}
export function instruction(e:any){const {date,id,knownAt,record,revision,...data}=e;return canonical(data);}

export function nativeBook(book:any):{instruments:Instrument[];events:AccountingEvent[]}{
  const policy=terms(book.terms),future=policy.profile==='CME_NORMAL_USD_V1';
  const contracts=new Set<string>(book.events.filter((e:any)=>['openFuture','openOption'].includes(e.op)).map((e:any)=>e.instrument));
  for(const e of book.events)if(e.op==='rollFuture')contracts.add(e.new);
  const primary=[...contracts][0];
  const instruments:Instrument[]=[...contracts].map(id=>future?{id,name:id,currency:'USD',assetClass:'future',multiplier:policy.priceFactor,expiryDate:'2026-12-31',listedTerms:policy}:
    {id,name:id,currency:'USD',assetClass:'listed-option',multiplier:policy.multiplier,strike:policy.strike,optionType:policy.optionType,expiryDate:policy.expiry,listedTerms:policy});
  const equity=new Set<string>(book.events.filter((e:any)=>['buySecurity','payEquityDividend','markAndContribute'].includes(e.op)).map((e:any)=>e.instrument));
  for(const l of policy.deliverable??[])if(l.instrument)equity.add(l.instrument);
  for(const id of equity)instruments.push({id,name:id,currency:'USD',assetClass:'equity'});
  if(policy.treasury){const id=policy.treasury.bond;instruments.push({id,name:id,currency:'USD',assetClass:'bond',faceValue:'1',dayCount:'ACT/365F',couponRate:'0',couponFrequency:2,issueDate:'2025-01-01',maturityDate:'2027-01-01'});}
  let current=primary;
  const events:AccountingEvent[]=book.events.map((e:any)=>{
    const owner=contracts.has(e.instrument)?e.instrument:e.op==='rollFuture'?e.old:current;
    if(e.op==='rollFuture')current=e.new;
    return {type:'LISTED_BOOK_EVENT_V1',id:e.id,portfolioId:book.id,instrumentId:owner,effectiveDate:e.date,recordedAt:e.knownAt,listedInstruction:instruction(e)};
  });
  return {instruments,events};
}
