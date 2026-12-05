import {D,decimal,positive,validDate} from '../core/money.js';
import type {Instrument} from '../core/types.js';

export interface TreasuryFrnTerms {
 profile:'TREASURY_13_WEEK_DAILY_ACT360_V1';cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1';
 completeThrough:string; holidays:readonly string[];
 auctions:readonly {auctionDate:string;indexPercent:string}[];
}
const shift=(date:string,n:number)=>new Date(Date.parse(date)+86400000*n).toISOString().slice(0,10);
export function freezeFrn(t:TreasuryFrnTerms):TreasuryFrnTerms{
 return Object.freeze({...t,holidays:Object.freeze([...t.holidays]),auctions:Object.freeze(t.auctions.map(a=>Object.freeze({...a})))});
}
function business(date:string,holidays:ReadonlySet<string>){
 const day=new Date(date).getUTCDay();return day!==0&&day!==6&&!holidays.has(date);
}
export function requireFrnBusinessDate(i:Instrument,date:string){
 if(!business(date,new Set(i.treasuryFrn!.holidays)))throw new Error('Treasury settlement and trade must be business dates');
}
function rates(i:Instrument){
 const t=i.treasuryFrn!,holidays=new Set(t.holidays),deferrals=new Map<string,string>();
 for(const cutoff of [i.issueDate!,...i.paymentDates!]){
  let d=cutoff;
  for(let count=0;count<2;){d=shift(d,-1);if(business(d,holidays)){count++;deferrals.set(d,shift(cutoff,1))}}
 }
 const spread=decimal(i.spread!,'annual spread').mul(100);
 return t.auctions.map(a=>({start:deferrals.get(a.auctionDate)??shift(a.auctionDate,1),
  daily:D.max(0,decimal(a.indexPercent,'index percentage').add(spread)).div(360).toDecimalPlaces(9,D.ROUND_HALF_UP)}));
}
export function validateTreasuryFrn(i:Instrument){
 const t=i.treasuryFrn!;
 if(Object.keys(t).some(k=>!['profile','cashPolicy','completeThrough','holidays','auctions'].includes(k)))throw new Error('Unexpected Treasury FRN term');
 if(t.profile!=='TREASURY_13_WEEK_DAILY_ACT360_V1'||t.cashPolicy!=='MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'||!Array.isArray(t.holidays)||!Array.isArray(t.auctions)||!t.auctions.length)throw new Error('Invalid Treasury FRN terms');
 validDate(t.completeThrough);if(t.completeThrough<i.issueDate!||t.completeThrough>i.maturityDate!)throw new Error('Invalid auction coverage date');
 const holidays=new Set(t.holidays);for(const d of holidays)validDate(d);
 let previous=i.issueDate!;requireFrnBusinessDate(i,previous);
 for(const pay of i.paymentDates!){
  const days=(Date.parse(pay)-Date.parse(previous))/86400000;
  if(days<89||days>92||!business(pay,holidays))throw new Error('Only regular Treasury quarters with business-day payment boundaries are supported');
  previous=pay;
 }
 let last='';for(const a of t.auctions){
  if(Object.keys(a).some(k=>k!=='auctionDate'&&k!=='indexPercent'))throw new Error('Unexpected Treasury auction field');
  validDate(a.auctionDate);const pct=decimal(a.indexPercent,'index percentage');
  if(pct.decimalPlaces()>9||a.auctionDate<=last||a.auctionDate>t.completeThrough||!business(a.auctionDate,holidays))throw new Error('Invalid Treasury bill auction observation');
  last=a.auctionDate;
 }
 // This profile admits regular weekly auctions on Monday or the first ensuing
 // Treasury business day. Exceptional auction calendars require a new profile.
 let week=shift(t.auctions[0].auctionDate,-((new Date(t.auctions[0].auctionDate).getUTCDay()+6)%7));
 let k=0;
 while(week<=t.completeThrough){
  let actual=week;while(!business(actual,holidays))actual=shift(actual,1);
  if(actual<=t.completeThrough&&t.auctions[k++]?.auctionDate!==actual)throw new Error('Missing or unexpected weekly auction');
  week=shift(week,7);
 }
 if(k!==t.auctions.length)throw new Error('Unexpected weekly auction');
 if(rates(i)[0].start>i.issueDate!)throw new Error('Missing index effective at Treasury issue');
}
export function treasuryAccrued(i:Instrument,q:string,date:string,mode:'mark'|'invoice'|'coupon'){
 validDate(date);const units=positive(q,'quantity',true);
 if(date>i.treasuryFrn!.completeThrough)throw new Error('Incomplete Treasury auction observations');
 if(date<i.issueDate!)throw new Error('Accrual before Treasury issue');
 let start=i.issueDate!;
 for(const payment of i.paymentDates!){if(payment>date||(mode==='coupon'&&payment===date))break;start=payment}
 const schedule=rates(i);let sum=new D(0);
 for(let k=0;k<schedule.length;k++){
  const from=schedule[k].start>start?schedule[k].start:start;
  const next=schedule[k+1]?.start??date,to=next<date?next:date;
  if(from<to)sum=sum.add(schedule[k].daily.mul((Date.parse(to)-Date.parse(from))/86400000));
 }
 if(mode!=='mark')sum=sum.toDecimalPlaces(6,D.ROUND_HALF_UP);
 return sum.mul(i.faceValue!).mul(units).div(100).toFixed();
}
