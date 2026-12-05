import type {AccountingEvent,Instrument} from '../core/types.js';
import {getExpansionFixtures,type ExpansionFixture} from './expansion-fixtures.js';
import {getTermFixtures} from './term-fixtures.js';

/** Exact scaling over independent literals. This is metamorphic evidence for
 * bounded authored lifecycles, not automatic discovery of new financial rules. */
export function multiplyFixtureDecimal(value:string,multiplier:number):string {
  if(!Number.isSafeInteger(multiplier)||multiplier<1)throw new Error('Positive integer multiplier required');
  if(!/^-?\d+(?:\.\d+)?$/.test(value))throw new Error('Plain decimal required');
  const negative=value.startsWith('-'),[whole,fraction='']=value.replace(/^-/,'').split('.');
  const coefficient=BigInt(whole+fraction)*BigInt(multiplier);
  if(coefficient===0n)return '0';
  const digits=coefficient.toString().padStart(fraction.length+1,'0');
  const tail=fraction.length?digits.slice(-fraction.length).replace(/0+$/,''):'';
  const integer=fraction.length?digits.slice(0,-fraction.length):digits;
  return (negative?'-':'')+integer+(tail?'.'+tail:'');
}
function shifted(date:string,days:number):string{return new Date(Date.parse(date)+days*86400000).toISOString().slice(0,10)}
export function scaleExpansionFixture(original:ExpansionFixture,multiplier:number,dayOffset:number):ExpansionFixture {
  if(!Number.isSafeInteger(dayOffset)||dayOffset<0||dayOffset>365)throw new Error('Bounded day offset required');
  const f=structuredClone(original),scale=(value:string)=>multiplyFixtureDecimal(value,multiplier);
  const byId=new Map(f.instruments.map(i=>[i.id,i]));
  const singleton=(id:string)=>['fx-forward','repo','swap'].includes(byId.get(id)?.assetClass??'');
  f.id+=`-scale-${multiplier}-days-${dayOffset}`;
  for(const i of f.instruments){
    // Cash-flow deal terms scale; unit denominations, strike, rates and per-unit
    // prices do not. A term contract still represents one whole deal.
    for(const key of ['principal','notional','payAmount','receiveAmount','collateralQuantity'] as const)if(i[key]!==undefined)i[key]=scale(i[key]!);
    for(const key of ['issueDate','maturityDate','expiryDate'] as const)if(i[key])i[key]=shifted(i[key]!,dayOffset);
    if(i.paymentDates)i.paymentDates=i.paymentDates.map(date=>shifted(date,dayOffset));
  }
  for(const event of f.events){
    for(const key of ['quantity','amount','fee','confirmedGrossAmount','payAmount','receiveAmount'] as const)if(event[key]!==undefined)event[key]=scale(event[key]!);
    if(event.election?.kind==='REINVEST')event.election.sharesIssued=scale(event.election.sharesIssued);
    if(event.lotSelections)for(const selection of event.lotSelections)selection.quantity=scale(selection.quantity);
    event.effectiveDate=shifted(event.effectiveDate,dayOffset);
    event.recordedAt=shifted(event.recordedAt.slice(0,10),dayOffset)+event.recordedAt.slice(10);
    if(event.settlementDate)event.settlementDate=shifted(event.settlementDate,dayOffset);
    if(event.payDate)event.payDate=shifted(event.payDate,dayOffset);
  }
  for(const [id,value] of Object.entries(f.prices))if(singleton(id)&&byId.get(id)?.assetClass!=='repo')f.prices[id]=scale(value);
  f.asOf=shifted(f.asOf,dayOffset);
  for(const [field,value] of Object.entries(f.expected.accounting))f.expected.accounting[field]=scale(value);
  for(const lot of f.expected.lots){lot.quantity=scale(lot.quantity);lot.cost=scale(lot.cost)}
  for(const [id,value] of Object.entries(f.expected.holdings))if(!singleton(id))f.expected.holdings[id]=scale(value);
  return f;
}

/** `cases` variants per literal; every family appears in every seeded round. */
export function generateExpansionFixtures(seed:number,cases:number):ExpansionFixture[]{
  if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff||!Number.isSafeInteger(cases)||cases<1||cases>256)throw new Error('Invalid generated corpus bounds');
  let state=seed>>>0;
  const next=()=>state=(Math.imul(state,1664525)+1013904223)>>>0;
  const result:ExpansionFixture[]=[];
  for(const original of [...getExpansionFixtures(),...getTermFixtures()])for(let index=0;index<cases;index++){
    const multiplier=2+next()%997,offset=next()%366;
    const fixture=scaleExpansionFixture(original,multiplier,offset);
    fixture.id=`seed-${seed}-case-${index}-`+fixture.id;result.push(fixture);
  }
  return result;
}
