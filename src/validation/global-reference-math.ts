/** Independent rational arithmetic, no production arithmetic import. */
export interface Fraction {n:bigint;d:bigint}
const abs=(n:bigint)=>n<0n?-n:n;
function gcd(a:bigint,b:bigint):bigint {while(b){const r=a%b;a=b;b=r}return abs(a)}
export function fraction(n:bigint|number,d:bigint|number=1):Fraction {let a=BigInt(n),b=BigInt(d);if(!b)throw Error('Zero reference denominator');if(b<0n){a=-a;b=-b}const g=gcd(a,b);return {n:a/g,d:b/g}}
export function exact(value:string|number):Fraction {const input=String(value);if(!/^-?\d+(?:\.\d+)?$/.test(input))throw Error('Expected finite reference decimal: '+input);const neg=input[0]==='-',parts=input.replace(/^-/,'').split('.'),digits=parts[1]??'';return fraction(BigInt(parts[0]+digits)*(neg?-1n:1n),10n**BigInt(digits.length))}
export const plus=(a:Fraction,b:Fraction)=>fraction(a.n*b.d+b.n*a.d,a.d*b.d);
export const minus=(a:Fraction,b:Fraction)=>fraction(a.n*b.d-b.n*a.d,a.d*b.d);
export const times=(a:Fraction,b:Fraction)=>fraction(a.n*b.n,a.d*b.d);
export const over=(a:Fraction,b:Fraction)=>fraction(a.n*b.d,a.d*b.n);
export const negate=(a:Fraction)=>fraction(-a.n,a.d);
export const equal=(a:Fraction,b:Fraction)=>a.n*b.d===b.n*a.d;
export const less=(a:Fraction,b:Fraction)=>a.n*b.d<b.n*a.d;
export const total=(xs:Iterable<Fraction>)=>{let out=fraction(0);for(const x of xs)out=plus(out,x);return out};
export function fixed(value:Fraction,places=18):string {const magnitude=abs(value.n)*10n**BigInt(places);let q=magnitude/value.d;const rem=magnitude%value.d;if(rem*2n>value.d||(rem*2n===value.d&&q%2n===1n))q++;if(!q)return '0';const digits=q.toString().padStart(places+1,'0'),integer=places?digits.slice(0,-places):digits,decimal=places?digits.slice(-places).replace(/0+$/,''):'';return (value.n<0n?'-':'')+integer+(decimal?'.'+decimal:'')}
export const rounded=(value:Fraction,places=18)=>exact(fixed(value,places));
export const within=(a:string,b:string,places:number)=>{const delta=minus(exact(a),exact(b));return abs(delta.n)*10n**BigInt(places)<=delta.d};
