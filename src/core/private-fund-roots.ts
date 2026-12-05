import {D,decimal,validDate} from './money.js';

interface Rational {n:bigint;d:bigint}
type Term={day:number;c:bigint};
const abs=(n:bigint)=>n<0n?-n:n;
const sign=(n:bigint)=>n>0n?1:n<0n?-1:0;
const gcd=(a:bigint,b:bigint)=>{while(b!==0n){[a,b]=[b,a%b];}return abs(a);};
function rational(n:bigint,d=1n):Rational{const g=gcd(n,d);return {n:n/g,d:d/g};}
function split(a:Rational,b:Rational,divisor=2n):Rational{
  return rational((divisor-1n)*a.n*b.d+b.n*a.d,divisor*a.d*b.d);
}
function decimalRatio(text:string){
  const [whole,frac='']=text.split('.');
  return rational(BigInt(whole+frac),10n**BigInt(frac.length));
}
const textRatio=({n,d}:Rational)=>n.toString()+'/'+d.toString();
const asDecimal=({n,d}:Rational)=>new D(n.toString()).div(d.toString());
function ceil(n:bigint,d:bigint){return (n+d-1n)/d;}
function primitive(poly:bigint[]):bigint[]{
  while(poly.length&&poly.at(-1)===0n)poly.pop();
  const factor=poly.reduce((g,c)=>gcd(g,c),0n);
  return factor>1n?poly.map(c=>c/factor):poly;
}
// Pseudo-remainders retain their true rational sign through positive scaling.
function sturm(poly:bigint[]):bigint[][]{
  const chain=[primitive([...poly])];
  const derivative=primitive(poly.slice(1).map((c,i)=>c*BigInt(i+1)));
  if(derivative.length)chain.push(derivative);
  while(chain.length>1){
    const b=chain.at(-1)!;let r=[...chain.at(-2)!];
    while(r.length>=b.length){
      const shift=r.length-b.length,bLead=b.at(-1)!,factor=r.at(-1)!*BigInt(sign(bLead));
      r=r.map(c=>c*abs(bLead));
      for(let i=0;i<b.length;i++)r[i+shift]-=factor*b[i];
      r=primitive(r);
    }
    if(!r.length)break;
    chain.push(r.map(c=>-c));
  }
  return chain;
}
function polySign(poly:bigint[],{n,d}:Rational):number{
  let v=poly.at(-1)!,scale=1n;
  for(let i=poly.length-2;i>=0;i--){scale*=d;v=v*n+poly[i]*scale;}
  return sign(v);
}
function variations(signs:number[]):number{
  let previous=0,count=0;
  for(const next of signs)if(next){if(previous&&previous!==next)count++;previous=next;}
  return count;
}
function countRoots(chain:bigint[][],a:Rational,b:Rational):number{
  return variations(chain.map(p=>polySign(p,a)))-variations(chain.map(p=>polySign(p,b)));
}
// Directed fixed-point arithmetic on [0,1] avoids constructing integers whose
// length grows with an irregular cash flow's full day gap.
function boundedPower({n,d}:Rational,exponent:number,unit:bigint):[bigint,bigint]{
  let lo=n*unit/d,hi=ceil(n*unit,d),outLo=unit,outHi=unit;
  for(let k=exponent;k>0;k=Math.floor(k/2)){
    if(k%2){outLo=outLo*lo/unit;outHi=ceil(outHi*hi,unit);}
    lo=lo*lo/unit;hi=ceil(hi*hi,unit);
  }
  return [outLo,outHi];
}
// For one sign change, split the coefficient sequence into lower-degree A
// and higher-degree B, using absolute coefficients. B(u)/A(u) increases by
// at least v/u when u increases to v. An interval for B/A that contains 1
// therefore gives root bounds directly, including in near cancellation.
function locateSingleChange(terms:Term[],x:Rational):{sign:number}|{interval:[Rational,Rational]}{
  const reverse=x.n>x.d,base=reverse?rational(x.d,x.n):x,max=terms.at(-1)!.day;
  const initial=sign(reverse?terms.at(-1)!.c:terms[0].c),unit=1n<<320n;
  let aLow=0n,aHigh=0n,bLow=0n,bHigh=0n;
  for(const {day,c} of terms){
    const [l,h]=boundedPower(base,reverse?max-day:day,unit),weight=abs(c);
    if(sign(c)===initial){aLow+=weight*l;aHigh+=weight*h;}
    else{bLow+=weight*l;bHigh+=weight*h;}
  }
  if(aLow>bHigh)return {sign:initial};
  if(bLow>aHigh)return {sign:-initial};
  // A contains the nonzero constant term. The absolute enclosure error is
  // below one cent: at most 2^32 cash flows, each below 10^32 cents, at most
  // 4,000,000 calendar days, and < 2*days+2 directed rounding quanta each.
  // Hence bLow>0 whenever its interval overlaps A's positive interval.
  const l=rational(base.n*aLow,base.d*bHigh),h=rational(base.n*aHigh,base.d*bLow);
  return {interval:reverse?[rational(h.d,h.n),rational(l.d,l.n)]:[l,h]};
}
// Directed mantissa/exponent bounds preserve relative accuracy even when the
// integer powers in the transformed rate equation span thousands of digits.
interface BinaryBound {v:bigint;e:number}
function multiplyBound(a:BinaryBound,b:BinaryBound,bits:number,up:boolean):BinaryBound{
  const value=a.v*b.v,shift=Math.max(0,value.toString(2).length-bits),scale=1n<<BigInt(shift);
  return {v:up?ceil(value,scale):value/scale,e:a.e+b.e+shift};
}
function powerBound(n:bigint,k:number,bits:number,up:boolean){
  let result:BinaryBound={v:1n,e:0},base:BinaryBound={v:n,e:0};
  for(;k>0;k=Math.floor(k/2)){
    if(k%2)result=multiplyBound(result,base,bits,up);
    base=multiplyBound(base,base,bits,up);
  }
  return result;
}
function compareBound(a:BinaryBound,b:BinaryBound){
  const magnitude=a.v.toString(2).length+a.e-b.v.toString(2).length-b.e;
  if(magnitude)return Math.sign(magnitude);
  const e=Math.min(a.e,b.e);
  return sign((a.v<<BigInt(a.e-e))-(b.v<<BigInt(b.e-e)));
}
// Prove only the direction required for each endpoint. An inconclusive
// outward bound cannot pass verification by equality of rounded midpoints.
function annualEndpoint(q:Rational,y:Rational,g:number,lower:boolean):boolean{
  if(!q.n)return lower;
  const product=(a:bigint,b:bigint,up:boolean)=>multiplyBound(powerBound(a,g,256,up),powerBound(b,365,256,up),256,up);
  const comparison=compareBound(product(q.n,y.n,lower),product(q.d,y.d,!lower));
  return lower?comparison<=0:comparison>=0;
}
export function verifyAnnualFundInterval(g:number,lo:Rational,hi:Rational,gross:string,lowGross:string,highGross:string){
  if(!Number.isSafeInteger(g)||g<=0||lo.n<=0n||lo.d<=0n||hi.n<=0n||hi.d<=0n||lo.n*hi.d>hi.n*lo.d||
    ![gross,lowGross,highGross].every(v=>/^\d+(\.\d+)?$/.test(v)))throw Error('Invalid annual return certificate representation');
  const low=new D(lowGross),high=new D(highGross),mid=new D(gross);
  if(mid.lt(low)||mid.gt(high)||high.minus(low).gt(mid.mul('1e-28').plus('4e-18'))||!annualEndpoint(decimalRatio(lowGross),hi,g,true)||!annualEndpoint(decimalRatio(highGross),lo,g,false))
    return {status:'UNSUPPORTED_CERTIFIED_PRECISION' as const};
  return {status:'UNIQUE_ROOT' as const,annualRate:mid.minus(1).toDP(18).toFixed(),annualRateInterval:[low.minus(1).toFixed(),high.minus(1).toFixed()]};
}
function toCents(value:string){return BigInt(decimal(value).mul(100).toFixed(0));}
export function certifiedFundMwr(flows:readonly {date:string;amount:string}[]){
  const byDay=new Map<number,bigint>();
  for(const flow of flows){
    validDate(flow.date);const value=decimal(flow.amount);if(value.dp()>2)throw Error('Investor cash flows require exact USD cents');
    const day=Date.parse(flow.date)/86400000;byDay.set(day,(byDay.get(day)??0n)+toCents(flow.amount));
  }
  const nonzero=[...byDay].filter(([,c])=>c!==0n).sort(([a],[b])=>a-b);
  if(!nonzero.length)return {status:'INDETERMINATE_ALL_RATES' as const};
  const changes=variations(nonzero.map(([,c])=>sign(c)));
  if(!changes)return {status:'NO_ADMISSIBLE_ROOT' as const,distinctPositiveRoots:0};
  const g=Number(nonzero.reduce((n,[d])=>gcd(n,BigInt(d-nonzero[0][0])),0n));
  const terms=nonzero.map(([d,c])=>({day:(d-nonzero[0][0])/g,c}));
  const degree=terms.at(-1)!.day;
  if(changes>1&&degree>64)return {status:'UNSUPPORTED_CERTIFIED_DOMAIN' as const,degree,signChanges:changes,gcdDays:g};
  const upper=2n+terms.reduce((m,t)=>{const v=ceil(abs(t.c),abs(terms.at(-1)!.c));return m>v?m:v;},0n);
  // Cauchy applied to the reciprocal polynomial gives a strict positive
  // lower bound, including when the first two search probes exceed the root.
  const inverseUpper=2n+terms.reduce((m,t)=>{const v=ceil(abs(t.c),abs(terms[0].c));return m>v?m:v;},0n);
  let lo=rational(1n,inverseUpper),hi=rational(upper),repeated=false;
  const polynomial:bigint[]=[];
  if(changes>1){
    for(let i=0;i<=degree;i++)polynomial.push(0n);
    for(const t of terms)polynomial[t.day]=t.c;
    const chain=sturm(polynomial),count=countRoots(chain,lo,hi);
    if(count!==1)return {status:count?'MULTIPLE_ROOTS' as const:'NO_ADMISSIBLE_ROOT' as const,distinctPositiveRoots:count,degree,gcdDays:g};
    const common=chain.at(-1)!;
    repeated=common.length>1&&countRoots(sturm(common),lo,hi)>0;
    for(let k=0;k<512;k++){
      const m=split(lo,hi);
      if(polySign(polynomial,m)===0){lo=m;hi=m;break;}
      if(countRoots(chain,lo,m))hi=m;else lo=m;
      if(asDecimal(hi).minus(asDecimal(lo)).lt(asDecimal(lo).mul('1e-34')))break;
    }
  }else{
    const initial=sign(terms[0].c);
    for(let k=0;k<512;k++){
      const m=split(lo,hi),located=locateSingleChange(terms,m);
      if('interval' in located){[lo,hi]=located.interval;break;}
      if(located.sign===initial)lo=m;else hi=m;
      if(asDecimal(hi).minus(asDecimal(lo)).lt(asDecimal(lo).mul('1e-34')))break;
    }
  }
  const proof={distinctPositiveRoots:1,degree,gcdDays:g,repeated,method:changes===1?'DESCARTES_SIGN_CHANGE':'STURM',yInterval:[textRatio(lo),textRatio(hi)]};
  const mid=asDecimal(split(lo,hi)),gross=mid.pow(new D(-365).div(g));
  if(!gross.isFinite()||gross.lt('1e-18')||gross.gt('1e18'))return {status:'OUTSIDE_CERTIFIED_RETURN_DOMAIN' as const,...proof};
  const quantum=new D('1e-18'),a=asDecimal(hi).pow(new D(-365).div(g)).minus(quantum).toDP(18,D.ROUND_FLOOR),b=asDecimal(lo).pow(new D(-365).div(g)).plus(quantum).toDP(18,D.ROUND_CEIL);
  const numerical=verifyAnnualFundInterval(g,lo,hi,gross.toFixed(),a.toFixed(),b.toFixed());
  const displayedGross=gross.minus(1).toDP(18).plus(1);
  const displayedY=displayedGross.pow(new D(-g).div(365));
  const residual=terms.reduce((v,t)=>v.plus(displayedY.pow(t.day).mul(t.c.toString())),new D(0)).div(100);
  return {...proof,...numerical,approximateNpvResidualUsd:residual.toSignificantDigits(10).toString()};
}
