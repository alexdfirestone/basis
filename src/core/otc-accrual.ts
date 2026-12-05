import { D } from './money.js';
import type { NdfTerms,OisTerms,OisPeriod,OtcLot } from './otc-types.js';

type Ratio={n:bigint;d:bigint};
function rational(n:bigint,d:bigint):Ratio {
  let a=n<0n?-n:n,b=d;
  while(b){const r=a%b;a=b;b=r;}
  return {n:n/a,d:d/a};
}
function fromDecimal(value:string):Ratio {
  const [whole,frac='']=value.split('.');
  return rational(BigInt(whole+frac),10n**BigInt(frac.length));
}
const one={n:1n,d:1n};
const add=(a:Ratio,b:Ratio)=>rational(a.n*b.d+a.d*b.n,a.d*b.d);
const mul=(a:Ratio,b:Ratio)=>rational(a.n*b.n,a.d*b.d);
const sub=(a:Ratio,b:Ratio)=>add(a,{n:-b.n,d:b.d});
function rounded(a:Ratio,places:number) {
  const scale=10n**BigInt(places),abs=a.n<0n?-a.n:a.n,scaled=abs*scale;
  let q=scaled/a.d;
  const r=scaled%a.d;
  if(2n*r>a.d||2n*r===a.d&&q%2n===1n)q++;
  const digits=q.toString().padStart(places+1,'0');
  return new D((a.n<0n?'-':'')+digits.slice(0,-places)+'.'+digits.slice(-places)).toFixed();
}
const days=(a:string,b:string)=>(Date.parse(b)-Date.parse(a))/86400000;
export function ndfCash(terms:NdfTerms,quantity:string,fixingRate:string,side:'LONG'|'SHORT') {
  const price=(v:string)=>{const r=fromDecimal(v);return terms.quoteOrientation==='USD_PER_REFERENCE'?r:rational(r.d,r.n)};
  const change=sub(price(fixingRate),price(terms.strikeRate));
  const signed=mul(fromDecimal(side==='LONG'?quantity:'-'+quantity),fromDecimal(terms.referenceNotional));
  return rounded(mul(signed,change),2);
}
function observation(t:OisTerms,index:number,end:number) {
  const k=t.observationConvention==='LOCKOUT'?Math.min(index,end-t.lockoutBusinessDays-1):index-t.lookbackBusinessDays;
  const source=t.businessDates[k],sourceEnd=t.businessDates[k+1],calendarDays=days(t.businessDates[index],t.businessDates[index+1]);
  return {source,sourceEnd,calendarDays,obsDays:t.observationConvention==='OBSERVATION_SHIFT'?days(source,sourceEnd):calendarDays};
}
export function checkOvernightRate(t:OisTerms,date:string,rate:string) {
  for(const p of t.periods){
    const start=t.businessDates.indexOf(p.start),end=t.businessDates.indexOf(p.end);
    for(let i=start;i<end;i++){
      const obs=observation(t,i,end);
      if(obs.source===date&&new D(rate).mul(obs.obsDays).lte(-360))throw new Error('Nonpositive overnight compounding factor');
    }
  }
}
export function overnightAccrual(t:OisTerms,lot:OtcLot,p:OisPeriod,asOf:string) {
  const stop=asOf<p.end?asOf:p.end,idx=t.businessDates.indexOf(p.start),end=t.businessDates.indexOf(p.end);
  const sign=(lot.side==='LONG')===(t.swapSide==='PAY_FIXED')?1n:-1n;
  const size=mul(fromDecimal(t.notional),fromDecimal(lot.remainingQuantity));
  const elapsed=Math.max(0,days(p.start,stop));
  const fixed=mul(mul(size,fromDecimal(t.fixedRate)),rational(-sign*BigInt(elapsed),360n));
  let compounded=one;
  const fixingIds=new Set<string>();
  const intervals:{start:string;end:string;observationDate:string;observationEnd:string;fixingId:string;rate:string;accrualDays:number;observationDays:number;elapsedDays:number}[]=[];
  for(let i=idx;i<end&&t.businessDates[i]<stop;i++){
    const a=t.businessDates[i],b=t.businessDates[i+1];
    const {source,sourceEnd,calendarDays,obsDays}=observation(t,i,end);
    const fixing=lot.fixings.find(f=>f.observationDate===source);
    if(!fixing)throw new Error('Missing known overnight rate for '+source);
    const elapsedDays=days(a,stop<b?stop:b);
    const factor=add(one,mul(fromDecimal(fixing.rate),rational(BigInt(obsDays*elapsedDays),360n*BigInt(calendarDays))));
    compounded=mul(compounded,factor);
    fixingIds.add(fixing.eventId);
    intervals.push({start:a,end:b,observationDate:source,observationEnd:sourceEnd,fixingId:fixing.eventId,rate:fixing.rate,accrualDays:calendarDays,observationDays:obsDays,elapsedDays});
  }
  const floating=mul(mul(size,sub(compounded,one)),{n:sign,d:1n});
  return {fixed:rounded(fixed,18),floating:rounded(floating,18),fixedCash:rounded(fixed,2),floatingCash:rounded(floating,2),fixingIds:[...fixingIds],intervals};
}
