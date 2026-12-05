import { readFileSync } from 'node:fs';
import type { AccountingEvent, Instrument } from '../core/types.js';
import type { ReferenceCase, ReferenceCheckpoint, ReferenceMethod, ReferenceRow } from './reference-contract.js';

/** Independent exact arithmetic. No engine, Decimal, lot-selection, valuation or
 * report implementation is imported by this financial expectation generator. */
export interface Rational {n:bigint;d:bigint}
const abs=(v:bigint)=>v<0n?-v:v;
const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):abs(a);
export function rat(n:bigint|number,d:bigint|number=1):Rational {let a=BigInt(n),b=BigInt(d);if(!b)throw Error('Zero denominator');if(b<0n){a=-a;b=-b}const g=gcd(a,b);return {n:a/g,d:b/g}}
export function decimal(value:string):Rational {if(!/^-?\d+(?:\.\d+)?$/.test(value))throw Error('Non-decimal reference value '+value);const sign=value[0]==='-'?-1n:1n;const [a,b='']=value.replace(/^-/,'').split('.');return rat(sign*BigInt(a+b),10n**BigInt(b.length))}
export const add=(a:Rational,b:Rational)=>rat(a.n*b.d+b.n*a.d,a.d*b.d);
export const sub=(a:Rational,b:Rational)=>rat(a.n*b.d-b.n*a.d,a.d*b.d);
export const mul=(a:Rational,b:Rational)=>rat(a.n*b.n,a.d*b.d);
export const div=(a:Rational,b:Rational)=>rat(a.n*b.d,a.d*b.n);
export function text(value:Rational,places=18):string {const negative=value.n<0n,n=abs(value.n)*10n**BigInt(places);let q=n/value.d;const rem=n%value.d;if(rem*2n>value.d||(rem*2n===value.d&&q%2n))q++;const digits=q.toString().padStart(places+1,'0');const frac=places?digits.slice(-places).replace(/0+$/,''):'';return (negative&&q?'-':'')+(places?digits.slice(0,-places):digits)+(frac?'.'+frac:'')}
const money=(cents:bigint|number)=>text(rat(cents,100));
const sum=(values:Rational[])=>values.reduce(add,rat(0));
const date=(offset:number)=>new Date(Date.UTC(2025,0,1+offset)).toISOString().slice(0,10);
const event=(id:string,portfolioId:string,type:AccountingEvent['type'],day:number,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId,type,effectiveDate:date(day),recordedAt:'2025-03-01T00:00:00Z',...terms});
const equity=(id:string):Instrument=>({id,name:id,assetClass:'equity',currency:'USD'});
export const referenceMethods:readonly ReferenceMethod[]=['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'];
function makeCase(id:string,seed:number,family:string,method:ReferenceMethod,instruments:Instrument[],events:AccountingEvent[],checkpoints:ReferenceCheckpoint[],baselineCompatible=true):ReferenceCase {
  let wealth=rat(1);
  for(let i=1;i<checkpoints.length;i++) {
    const previous=checkpoints[i-1].expected.accounting,current=checkpoints[i].expected.accounting;
    const start=sum(previous.map(r=>decimal(r.nav))),end=sum(current.map(r=>decimal(r.nav)));
    const flow=sub(sum(current.map(r=>decimal(r.contributedCapital))),sum(previous.map(r=>decimal(r.contributedCapital))));
    wealth=mul(wealth,div(sub(end,flow),start));
  }
  return {version:1,id,seed,family,evidence:'independent-exact-synthetic',provenance:['Independent integer/rational financial equations; generated expectations never invoke production accounting.'],
    scope:['Synthetic transactions and marks, not externally observed trades.','Daily checkpoints, exact finite monetary outcomes and rational end-of-day-flow TWR.','Complete remaining lot identity/quantity/basis checks for this declared finite family.'],
    input:{id,instruments,events,method,checkpoints:checkpoints.map(({date,prices})=>({date,prices})),history:true},checkpoints,expectedTwr:text(sub(wealth,rat(1)),48),baselineCompatible};
}

export function equityReference(seed:number,method:ReferenceMethod,tender=false,correction=false,knownBeforeCorrection=false):ReferenceCase {
  const q=2+seed%7,sale=q+1,remain=q-1,scale=1+Math.floor(seed/7)%5;
  const p1=BigInt((1000+seed%31*2)*scale),p2=p1+BigInt((200+seed%11*2)*scale),sell=p2+100n*BigInt(scale);
  const correctedP1=p1+20n*BigInt(scale),actualP1=correction&&!knownBeforeCorrection?correctedP1:p1;
  const fee1=BigInt(1+seed%5),fee2=BigInt(2+seed%3),sellFee=3n;
  const capital=1000000n*BigInt(scale),flow=10000n*BigInt(scale),dividend=BigInt(q*2*7),P='EQUITY',id='E';
  const events:AccountingEvent[]=[event('funding',P,'DEPOSIT',0,{amount:money(capital)}),
    event('A',P,'BUY',0,{instrumentId:id,quantity:String(q),price:money(p1),fee:money(fee1),settlementDate:date(1)}),
    event('A-settle',P,'SETTLE',1,{tradeId:'A'}),
    event('B',P,'BUY',1,{instrumentId:id,quantity:String(q),price:money(p2),fee:money(fee2),settlementDate:date(2)}),
    event('B-settle',P,'SETTLE',2,{tradeId:'B'}),event('income',P,'DIVIDEND',2,{instrumentId:id,amount:money(dividend)}),
    event('sale',P,'SELL',3,{instrumentId:id,quantity:String(sale),price:money(sell),fee:money(sellFee),settlementDate:date(4),
      ...(method==='POOLED_AVERAGE'?{}:{disposalMethod:method}),...(method==='SPECIFIC'?{lotSelections:[{lotId:'B',quantity:String(q)},{lotId:'A',quantity:'1'}]}:{})}),
    event('sale-settle',P,'SETTLE',4,{tradeId:'sale'}),event('split',P,'EQUITY_SPLIT',4,{instrumentId:id,ratio:'2'}),
    event('new-capital',P,'DEPOSIT',5,{amount:money(flow)})];
  if(tender)events.push(event('tender',P,'EQUITY_CASH_TENDER' as AccountingEvent['type'],6,{instrumentId:id,...{cashPerShare:money((p2+200n*BigInt(scale))/2n)}} as Partial<AccountingEvent>));
  if(correction)events.push({...events[1],id:'A-correction',supersedes:'A',price:money(correctedP1),recordedAt:'2025-03-02T00:00:00Z'});
  const first=(method==='LIFO'||method==='HIFO'||method==='SPECIFIC')?'B':'A';
  const unitA=method==='POOLED_AVERAGE'?(actualP1+p2)/2n:actualP1,unitB=method==='POOLED_AVERAGE'?(actualP1+p2)/2n:p2;
  const soldCost=first==='A'?BigInt(q)*unitA+unitB:BigInt(q)*unitB+unitA;
  const remainingId=first==='A'?'B':'A',remainingUnit=remainingId==='A'?unitA:unitB;
  const snapshots:ReferenceCheckpoint[]=[];
  for(let day=0;day<9;day++) {
    const boughtB=day>=1,sold=day>=3,split=day>=4,closed=tender&&day>=6;
    const qty=closed?0:sold?remain*(split?2:1):q*(boughtB?2:1);
    const mark=split?(p2+BigInt((day-3)*2*scale))/2n:p1+BigInt(day*50*scale);
    const invoiceA=BigInt(q)*actualP1+fee1,invoiceB=BigInt(q)*p2+fee2,saleCash=BigInt(sale)*sell-sellFee;
    const tenderCash=BigInt(remain)*(p2+200n*BigInt(scale));
    let cash=capital-(day>=1?invoiceA:0n)-(day>=2?invoiceB:0n)+(day>=2?dividend:0n)+(day>=4?saleCash:0n)+(day>=5?flow:0n)+(closed?tenderCash:0n);
    const cost=closed?0n:sold?BigInt(remain)*remainingUnit:BigInt(q)*actualP1+(boughtB?BigInt(q)*p2:0n),mv=BigInt(qty)*mark;
    const realized=(sold?BigInt(sale)*sell-soldCost:0n)+(closed?tenderCash-BigInt(remain)*remainingUnit:0n);
    const payable=day===0?invoiceA:day===1?invoiceB:0n,receivable=day===3?saleCash:0n;
    const fees=fee1+(boughtB?fee2:0n)+(sold?sellFee:0n);
    const lots:ReferenceRow[]=closed?[]:sold?[{portfolioId:P,instrumentId:id,lotId:remainingId,quantity:String(qty),cost:money(cost),accruedCost:'0'}]:[
      {portfolioId:P,instrumentId:id,lotId:'A',quantity:String(q),cost:money(BigInt(q)*(boughtB?unitA:actualP1)),accruedCost:'0'},
      ...(boughtB?[{portfolioId:P,instrumentId:id,lotId:'B',quantity:String(q),cost:money(BigInt(q)*unitB),accruedCost:'0'}]:[])];
    snapshots.push({date:date(day),prices:{E:money(mark)},expected:{accounting:[{portfolioId:P,cash:money(cash),receivable:money(receivable),payable:money(payable),marketValue:money(mv),costBasis:money(cost),accruedIncome:'0',realizedPnl:money(realized),unrealizedPnl:money(mv-cost),income:money(day>=2?dividend:0n),fees:money(fees),nav:money(cash+receivable-payable+mv),contributedCapital:money(capital+(day>=5?flow:0n))}],holdings:qty?[{portfolioId:P,instrumentId:id,quantity:String(qty)}]:[],lots}});
  }
  const firstSaleFee=text(rat(sellFee*BigInt(q),BigInt((q+1)*100))),secondSaleFee=text(sub(rat(sellFee,100),decimal(firstSaleFee)));
  const originalUnit=(lot:string)=>lot==='A'?actualP1:p2,originalFee=(lot:string)=>lot==='A'?fee1:fee2;
  const firstLot=first,secondLot=remainingId,secondAcquisitionFee=text(rat(originalFee(secondLot),BigInt(q*100)));
  const disposal=(lot:string,quantity:number,unitCost:bigint,proceeds:bigint,saleEventId:string,day:number,fees:string,acquisitionFees:string,methodName:string):ReferenceRow=>({portfolioId:P,instrumentId:id,lotId:lot,saleEventId,quantity:String(quantity),cost:money(BigInt(saleEventId==='tender'?remain:quantity)*unitCost),proceeds:money(proceeds),accruedCost:'0',accruedProceeds:'0',realizedPnl:money(proceeds-BigInt(saleEventId==='tender'?remain:quantity)*unitCost),fees,acquisitionFees,earnedInterest:'0',method:methodName,acquiredDate:date(lot==='A'?0:1),disposedDate:date(day),originalQuantity:String(q),originalCost:money(BigInt(q)*originalUnit(lot)),originalAccruedCost:'0',originalAcquisitionFees:money(originalFee(lot))});
  for(let day=0;day<snapshots.length;day++){
    snapshots[day].expected.income=day<2?[]:['A','B'].map(lot=>({portfolioId:P,instrumentId:id,lotId:lot,eventId:'income',type:'DIVIDEND',quantity:String(q),grossAmount:money(BigInt(q*7)),recoveredAccrued:'0',earnedIncome:money(BigInt(q*7))}));
    snapshots[day].expected.disposals=day<3?[]:[disposal(firstLot,q,firstLot==='A'?unitA:unitB,BigInt(q)*sell,'sale',3,firstSaleFee,money(originalFee(firstLot)),method),disposal(secondLot,1,remainingUnit,sell,'sale',3,secondSaleFee,secondAcquisitionFee,method)];
    if(tender&&day>=6)snapshots[day].expected.disposals!.push(disposal(secondLot,remain*2,remainingUnit,BigInt(remain)*(p2+200n*BigInt(scale)),'tender',6,'0',text(sub(rat(originalFee(secondLot),100),decimal(secondAcquisitionFee))),'CASH_TENDER'));
  }
  const c=makeCase(`equity-${method}-${seed}${tender?'-tender':''}${correction?'-corrected':''}${knownBeforeCorrection?'-known-before':''}`,seed,'equity-lots',method,[equity(id)],events,snapshots,!tender);
  // A correction replaces the acquisition identity; earlier knowledge retains it.
  if(correction&&!knownBeforeCorrection)for(const checkpoint of c.checkpoints)for(const section of ['lots','income','disposals'] as const)for(const lot of checkpoint.expected[section]??[])if(lot.lotId==='A')lot.lotId='A-correction';
  if(knownBeforeCorrection)c.input.knownAt='2025-03-01T00:00:00Z';
  return c;
}

export function bondReference(seed:number,redemption=false):ReferenceCase {
  const P='BOND',q1=2+seed%3,q2=3+seed%4,total=q1+q2,capital=1000000n,fee=1n;
  const instrument:Instrument={id:'B',name:'Independent monthly coupon witness',assetClass:'bond',currency:'USD',faceValue:'365',couponRate:'0.12',couponFrequency:12,issueDate:date(0),maturityDate:redemption?date(31):'2026-01-01',dayCount:'ACT/365'};
  const events:AccountingEvent[]=[event('funding',P,'DEPOSIT',0,{amount:money(capital)}),event('A',P,'BUY',0,{instrumentId:'B',quantity:String(q1),price:'98',fee:'0.01',settlementDate:date(1)}),event('A-settle',P,'SETTLE',1,{tradeId:'A'}),event('B',P,'BUY',15,{instrumentId:'B',quantity:String(q2),price:'102',fee:'0.01',settlementDate:date(16)}),event('B-settle',P,'SETTLE',16,{tradeId:'B'})];
  if(redemption){events.push(event('coupon',P,'COUPON',31,{instrumentId:'B',amount:money(BigInt(total*365))}));events.push(event('redeem',P,'BOND_REDEEM' as AccountingEvent['type'],31,{instrumentId:'B'}))}
  const snapshots:ReferenceCheckpoint[]=[];
  for(let day=0;day<=(redemption?31:30);day++){
    const second=day>=15,closed=redemption&&day===31,qty=closed?0:q1+(second?q2:0),cost=closed?0n:BigInt(q1*35770+(second?q2*37230:0));
    const a=BigInt(q1*(35770+12))+fee,b=BigInt(q2*(37230+192))+fee,coupon=closed?BigInt(total*365):0n,principal=closed?BigInt(total*36500):0n;
    const cash=capital-(day>=1?a:0n)-(day>=16?b:0n)+coupon+principal,payable=day===0?a:day===15?b:0n;
    const accrual=closed?0n:BigInt(qty*day*12),mv=BigInt(qty*36865),income=closed?BigInt(q1*353+q2*173):0n,realized=closed?BigInt(q1*730-q2*730):0n;
    snapshots.push({date:date(day),prices:{B:'101'},expected:{accounting:[{portfolioId:P,cash:money(cash),receivable:'0',payable:money(payable),marketValue:money(mv),costBasis:money(cost),accruedIncome:money(accrual),realizedPnl:money(realized),unrealizedPnl:money(mv-cost),income:money(income),fees:money(fee*BigInt(second?2:1)),nav:money(cash-payable+mv+accrual),contributedCapital:money(capital)}],holdings:qty?[{portfolioId:P,instrumentId:'B',quantity:String(qty)}]:[],lots:closed?[]:[{portfolioId:P,instrumentId:'B',lotId:'A',quantity:String(q1),cost:money(BigInt(q1*35770)),accruedCost:money(BigInt(q1*12))},...(second?[{portfolioId:P,instrumentId:'B',lotId:'B',quantity:String(q2),cost:money(BigInt(q2*37230)),accruedCost:money(BigInt(q2*192))}]:[])]}});
  }
  for(const [day,checkpoint] of snapshots.entries()){
    checkpoint.expected.income=redemption&&day===31?[{portfolioId:P,instrumentId:'B',lotId:'A',eventId:'coupon',type:'COUPON',quantity:String(q1),grossAmount:money(BigInt(q1*365)),recoveredAccrued:money(BigInt(q1*12)),earnedIncome:money(BigInt(q1*353))},{portfolioId:P,instrumentId:'B',lotId:'B',eventId:'coupon',type:'COUPON',quantity:String(q2),grossAmount:money(BigInt(q2*365)),recoveredAccrued:money(BigInt(q2*192)),earnedIncome:money(BigInt(q2*173))}]:[];
    checkpoint.expected.disposals=redemption&&day===31?[[q1,'A',35770,12,0],[q2,'B',37230,192,15]].map(([q,lot,unit,purchased,acquired])=>({portfolioId:P,instrumentId:'B',lotId:String(lot),saleEventId:'redeem',method:'MATURITY',quantity:String(q),cost:money(BigInt(Number(q)*Number(unit))),proceeds:money(BigInt(Number(q)*36500)),accruedCost:'0',accruedProceeds:'0',realizedPnl:money(BigInt(Number(q)*(36500-Number(unit)))),fees:'0',earnedInterest:'0',acquisitionFees:'0.01',acquiredDate:date(Number(acquired)),disposedDate:date(31),originalQuantity:String(q),originalCost:money(BigInt(Number(q)*Number(unit))),originalAccruedCost:money(BigInt(Number(q)*Number(purchased))),originalAcquisitionFees:'0.01'})):[];
  }
  const c=makeCase(`bond-${seed}${redemption?'-redemption':''}`,seed,'coupon-bond','FIFO',[instrument],events,snapshots,!redemption);c.scope.push('Purchased accrual is invoiced through settlement date; reporting accrual is through valuation date.');return c;
}

export function fundReference(seed:number):ReferenceCase {
  const factor=1+seed%9,P='FUND',q1=2*factor,q2=3*factor,qty=q1+q2,capital=100000n*BigInt(factor),cost0=2600n*BigInt(factor),remaining=1800n*BigInt(factor),gross=1750n*BigInt(factor),income=750n*BigInt(factor),gain=200n*BigInt(factor);
  const events=[event('funding',P,'DEPOSIT',0,{amount:money(capital)}),event('A',P,'BUY',0,{instrumentId:'F',quantity:String(q1),price:'1',settlementDate:date(0)}),event('A-settle',P,'SETTLE',0,{tradeId:'A'}),event('B',P,'BUY',0,{instrumentId:'F',quantity:String(q2),price:'8',settlementDate:date(0)}),event('B-settle',P,'SETTLE',0,{tradeId:'B'}),event('declaration',P,'FUND_DISTRIBUTION',2,{instrumentId:'F',ordinaryPerShare:'1',capitalGainPerShare:'0.5',returnOfCapitalPerShare:'2',payDate:date(4)}),event('payment',P,'FUND_DISTRIBUTION_PAYMENT',4,{instrumentId:'F',declarationId:'declaration',confirmedGrossAmount:money(gross),election:{kind:'CASH'}})];
  const checkpoints:ReferenceCheckpoint[]=[];
  for(let day=0;day<7;day++){const declared=day>=2,paid=day>=4,cash=capital-cost0+(paid?gross:0n),cost=declared?remaining:cost0,mv=BigInt(qty*500),rec=declared&&!paid?gross:0n;
    checkpoints.push({date:date(day),prices:{F:'5'},expected:{accounting:[{portfolioId:P,cash:money(cash),receivable:money(rec),payable:'0',marketValue:money(mv),costBasis:money(cost),accruedIncome:'0',realizedPnl:money(declared?gain:0n),unrealizedPnl:money(mv-cost),income:money(declared?income:0n),fees:'0',nav:money(cash+rec+mv),contributedCapital:money(capital)}],holdings:[{portfolioId:P,instrumentId:'F',quantity:String(qty)}],lots:[{portfolioId:P,instrumentId:'F',lotId:'A',quantity:String(q1),cost:declared?'0':money(BigInt(q1*100)),accruedCost:'0'},{portfolioId:P,instrumentId:'F',lotId:'B',quantity:String(q2),cost:money(BigInt(q2*(declared?600:800))),accruedCost:'0'}]}})}
  for(const [day,checkpoint] of checkpoints.entries()){
    checkpoint.expected.disposals=[];checkpoint.expected.income=day<2?[]:[['A',q1],['B',q2]].flatMap<ReferenceRow>(([lot,quantity]):ReferenceRow[]=>{const q=Number(quantity);return [{portfolioId:P,instrumentId:'F',lotId:String(lot),eventId:'declaration',type:'FUND_ORDINARY',quantity:String(q),grossAmount:money(BigInt(q*100)),recoveredAccrued:'0',earnedIncome:money(BigInt(q*100))},{portfolioId:P,instrumentId:'F',lotId:String(lot),eventId:'declaration',type:'FUND_CAPITAL_GAIN',quantity:String(q),grossAmount:money(BigInt(q*50)),recoveredAccrued:'0',earnedIncome:money(BigInt(q*50))},{portfolioId:P,instrumentId:'F',lotId:String(lot),eventId:'declaration',type:'FUND_RETURN_OF_CAPITAL',quantity:String(q),grossAmount:money(BigInt(q*200)),recoveredAccrued:'0',earnedIncome:'0',excessGain:lot==='A'?money(BigInt(q*100)):'0'}]});
  }
  return makeCase(`fund-${seed}`,seed,'fund-return-of-capital','FIFO',[{id:'F',name:'Fund reference',assetClass:'fund',currency:'USD'}],events,checkpoints);
}

interface ExternalObservation {id:string;field:string;value:string;date?:string;symbol?:string;lotId?:string;sourceLocator:string}
interface ExternalBook {id:string;sourceId:string;periodStart:string;periodEnd:string;asOf?:string;observations:ExternalObservation[];transactions?:Record<string,string>[];lots?:Record<string,string>[];action?:Record<string,string>;scope:string[];missingFields:string[]}
export function fidelityReference(path='data/reference-books/external-expectations.json'):ReferenceCase {
  const archive=JSON.parse(readFileSync(path,'utf8')) as {books:ExternalBook[]};
  const book=archive.books.find(b=>b.id==='fidelity-ira-201104');if(!book)throw Error('Fidelity IRA reference absent');
  const lookup=(field:string,date:string,symbol?:string)=>{const row=book.observations.find(r=>r.field===field&&r.date===date&&r.symbol===symbol);if(!row)throw Error('Missing source field '+[field,date,symbol].join('/'));return row.value};
  const symbols=[...new Set(book.observations.filter(r=>r.field==='quantity').map(r=>r.symbol!))];
  const P=book.id,start=book.periodStart,end=book.periodEnd;
  const instruments=symbols.map(equity),events:AccountingEvent[]=[];let openingCost=rat(0);
  for(const symbol of symbols){const q=lookup('quantity',end,symbol),cost=lookup('costBasis',end,symbol),price=text(div(decimal(cost),decimal(q)),18);openingCost=add(openingCost,decimal(text(mul(decimal(q),decimal(price)),18)));events.push({id:'synthetic-opening-'+symbol,portfolioId:P,type:'BUY',effectiveDate:start,recordedAt:'2011-05-01T00:00:00Z',instrumentId:symbol,quantity:q,price,settlementDate:start},{id:'synthetic-opening-settlement-'+symbol,portfolioId:P,type:'SETTLE',effectiveDate:start,recordedAt:'2011-05-01T00:00:00Z',tradeId:'synthetic-opening-'+symbol});}
  const cashStart=lookup('cashEquivalentBalance',start);events.unshift({id:'synthetic-opening-capital',portfolioId:P,type:'DEPOSIT',effectiveDate:start,recordedAt:'2011-05-01T00:00:00Z',amount:text(add(openingCost,decimal(cashStart)),18)});
  for(const r of book.transactions??[])events.push({id:'reported-income-'+r.id,portfolioId:P,type:'DIVIDEND',effectiveDate:r.date,recordedAt:'2011-05-01T00:00:00Z',instrumentId:r.symbol,amount:r.amount});
  const days=[...new Set(book.observations.filter(r=>r.field==='cashEquivalentBalance').map(r=>r.date!))].sort();
  const checkpoints:ReferenceCheckpoint[]=days.map(day=>{const endpoint=day===start||day===end;const prices=Object.fromEntries(symbols.map(s=>[s,day===end?lookup('price',day,s):text(div(decimal(lookup('marketValue',start,s)),decimal(lookup('quantity',end,s))),18)]));return {date:day,prices,moneyTolerance:'0.005',expected:{accounting:[{portfolioId:P,cash:lookup('cashEquivalentBalance',day),...(endpoint?{nav:lookup('nav',day)}:{}),...(day===end?{income:lookup('income',end),costBasis:text(sum(symbols.map(s=>decimal(lookup('costBasis',end,s))))) }:{} )}],...(endpoint?{holdings:symbols.map(s=>({portfolioId:P,instrumentId:s,quantity:lookup('quantity',end,s),marketValue:lookup('marketValue',day,s),...(day===end?{costBasis:lookup('costBasis',end,s)}:{})}))}:{})}}});
  const expectedTwr=text(sub(div(decimal(lookup('nav',end)),decimal(lookup('nav',start))),rat(1)),48);
  return {version:1,id:book.id,seed:0,family:'public-broker-statement',evidence:'public-statement-reconstruction',provenance:[path,book.sourceId,'Official broker-published illustrative sample; source expected fields predate this implementation.'],scope:['Opening lots/capital are synthetic reconstruction from printed aggregate basis, not observed tax lots, acquisitions or funding.','Printed endpoint cash/NAV/market values and closing quantities/basis are checked at stated precision. Opening quantity is assumed unchanged from closing holdings given the listed activity, not separately observed.','Closing marks are independently printed prices; opening marks are reconstructed marketValue/quantity and test arithmetic consistency, not independent price discovery.','Intermediate checkpoints validate printed cash only; carried opening security marks are not externally observed daily values.','FDRXX cash sweep is represented as cash; the supported ETF share sleeve uses equity trade/dividend mechanics rather than asserting externally observed ex-date fund entitlements.','Statement NAV-derived interval return is independently calculated, not an externally printed TWR.','No complete externally observed daily marks or lot identities are available; those dimensions remain unverified externally.'],input:{id:book.id,instruments,events,method:'FIFO',checkpoints:checkpoints.map(({date,prices})=>({date,prices})),history:true},checkpoints,expectedTwr,twrTolerance:'0.000000000000000001',baselineCompatible:true};
}

export function ibkrLotsReference(path='data/reference-books/external-expectations.json'):ReferenceCase {
  const archive=JSON.parse(readFileSync(path,'utf8')) as {books:ExternalBook[]},book=archive.books.find(b=>b.id==='ibkr-long-lots-20101027');if(!book?.lots)throw Error('IBKR lot rows absent');
  const P=book.id,end=book.asOf!,symbols=[...new Set(book.lots.map(r=>r.symbol))],lookup=(field:string,symbol:string)=>{const row=book.observations.find(r=>r.field===field&&r.symbol===symbol&&!r.lotId);if(!row)throw Error('Missing IBKR summary field');return row.value};
  const rows=[...book.lots].sort((a,b)=>a.acquiredAt.localeCompare(b.acquiredAt)||a.id.localeCompare(b.id));
  const events:AccountingEvent[]=[{id:'synthetic-sleeve-funding',portfolioId:P,type:'DEPOSIT',effectiveDate:rows[0].acquiredAt.slice(0,10),recordedAt:'2010-11-01T00:00:00Z',amount:'10000'}];
  for(const row of rows){const day=row.acquiredAt.slice(0,10);events.push({id:row.id,portfolioId:P,type:'BUY',instrumentId:row.symbol,quantity:row.quantity,price:row.unitCost,effectiveDate:day,settlementDate:day,recordedAt:'2010-11-01T00:00:00Z'},{id:row.id+'-synthetic-settlement',portfolioId:P,type:'SETTLE',tradeId:row.id,effectiveDate:day,recordedAt:'2010-11-01T00:00:00Z'})}
  const prices=Object.fromEntries(symbols.map(symbol=>[symbol,lookup('price',symbol)]));
  const checkpoints:ReferenceCheckpoint[]=[{date:end,prices,moneyTolerance:'0.005',expected:{accounting:[{portfolioId:P}],holdings:symbols.map(symbol=>({portfolioId:P,instrumentId:symbol,quantity:lookup('quantity',symbol),costBasis:lookup('costBasis',symbol),marketValue:lookup('marketValue',symbol),unrealizedPnl:lookup('unrealizedPnl',symbol)})),lots:rows.map(r=>({portfolioId:P,instrumentId:r.symbol,lotId:r.id,quantity:r.quantity,cost:r.costBasis,marketValue:r.marketValue,unrealizedPnl:r.unrealizedPnl,acquiredDate:r.acquiredAt.slice(0,10)}))}}];
  return {version:1,id:book.id,seed:0,family:'public-acquisition-lot-rows',evidence:'public-statement-reconstruction',provenance:[path,book.sourceId],scope:['Only seven printed long-stock acquisition rows are modeled; the whole broker account has unsupported shorts/foreign balances.','Source supplies acquisition timestamps, quantities, per-unit cost and rounded monetary values; local lot IDs identify printed rows, not broker-issued unique IDs.','Per-unit costs seed replay; each independently printed lot and aggregate monetary value has its own 0.005 USD display tolerance. Summing rounded displayed lot costs need not equal displayed aggregate cost.','Funding and same-day settlement are synthetic reconstruction; source cash, settlement timing, income, NAV and returns are not claimed verified.'],input:{id:book.id,instruments:symbols.map(equity),events,method:'FIFO',checkpoints:checkpoints.map(({date,prices})=>({date,prices})),history:false},checkpoints,baselineCompatible:true};
}

export function issuerSpinoffReference(path='data/reference-books/external-expectations.json'):ReferenceCase {
  const archive=JSON.parse(readFileSync(path,'utf8')) as {books:ExternalBook[]},book=archive.books.find(b=>b.id==='ibm-kyndryl-spinoff-example');if(!book?.action)throw Error('IBM example absent');
  const lookup=(field:string,symbol:string)=>{const row=book.observations.find(r=>r.field===field&&r.symbol===symbol);if(!row)throw Error('Missing IBM expected field');return row.value};
  const P=book.id,end=book.asOf!,acquired=book.transactions?.[0]?.date??'2018-11-01',q=lookup('quantity','IBM'),opening=lookup('openingCostBasis','IBM');
  const e=(id:string,type:AccountingEvent['type'],day:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:P,type,effectiveDate:day,recordedAt:'2021-12-01T00:00:00Z',...terms});
  const events=[e('synthetic-funding','DEPOSIT',acquired,{amount:'10000'}),e('issuer-example-opening','BUY',acquired,{instrumentId:'IBM',quantity:q,price:text(div(decimal(opening),decimal(q))),settlementDate:acquired}),e('synthetic-settlement','SETTLE',acquired,{tradeId:'issuer-example-opening'}),e('distribution','EQUITY_SPINOFF',book.action.effectiveDate,{instrumentId:'IBM',targetInstrumentId:'KD',ratio:book.action.ratio,basisFraction:book.action.basisFraction})];
  const prices={IBM:lookup('price','IBM'),KD:lookup('price','KD')};const checkpoints:ReferenceCheckpoint[]=[{date:end,prices,moneyTolerance:'0.005',expected:{accounting:[{portfolioId:P}],holdings:['IBM','KD'].map(symbol=>({portfolioId:P,instrumentId:symbol,quantity:lookup('quantity',symbol),costBasis:lookup('costBasis',symbol),marketValue:lookup('marketValue',symbol)})),lots:[{portfolioId:P,instrumentId:'IBM',lotId:'issuer-example-opening',quantity:q,cost:lookup('costBasis','IBM')},{portfolioId:P,instrumentId:'KD',lotId:JSON.stringify(['distribution','issuer-example-opening']),quantity:lookup('quantity','KD'),cost:lookup('costBasis','KD')}]}}];
  return {version:1,id:book.id,seed:0,family:'issuer-corporate-action-example',evidence:'issuer-example',provenance:[path,book.sourceId],scope:['Issuer-published hypothetical stockholder example, not an actual investor history.','Reproduces the explicitly published rounded 4.2% child basis allocation rather than substituting an exact raw-price ratio.','Acquisition quantity, price, date and lot basis are the issuer example; funding/settlement identifiers are adapter reconstruction.','No whole-account cash, NAV, returns or statutory tax certification claimed.'],input:{id:book.id,instruments:[equity('IBM'),equity('KD')],events,method:'FIFO',checkpoints:checkpoints.map(({date,prices})=>({date,prices})),history:false},checkpoints,baselineCompatible:true};
}

export function issuerBondReference(path='data/reference-books/external-expectations.json'):ReferenceCase {
  const archive=JSON.parse(readFileSync(path,'utf8')) as {books:ExternalBook[]};if(!archive.books.some(b=>b.id==='apple-2027-note-terms'))throw Error('Apple source terms absent');
  const P='APPLE-TERMS',id='AAPL-2027',start='2026-08-11',middle='2026-11-09',end='2027-02-09';
  const instrument:Instrument={id,name:'Apple published3.35%2027 note: synthetic par book',assetClass:'bond',currency:'USD',faceValue:'1000',couponRate:'0.0335',couponFrequency:2,issueDate:'2017-02-09',maturityDate:end,dayCount:'30/360'};
  const e=(id:string,type:AccountingEvent['type'],day:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:P,type,effectiveDate:day,recordedAt:'2027-03-01T00:00:00Z',...terms});
  const events=[e('funding','DEPOSIT',start,{amount:'50000'}),e('purchase','BUY',start,{instrumentId:id,quantity:'36',price:'100',settlementDate:start}),e('settlement','SETTLE',start,{tradeId:'purchase'}),e('coupon','COUPON',end,{instrumentId:id,amount:'603'}),e('redemption','BOND_REDEEM' as AccountingEvent['type'],end,{instrumentId:id})];
  const checkpoints:ReferenceCheckpoint[]=[start,middle,end].map(day=>{const closed=day===end,accrual=day===start?'6.7':day===middle?'301.5':'0';return {date:day,prices:{[id]:'100'},expected:{accounting:[{portfolioId:P,cash:closed?'50596.3':'13993.3',receivable:'0',payable:'0',marketValue:closed?'0':'36000',costBasis:closed?'0':'36000',accruedIncome:accrual,realizedPnl:'0',unrealizedPnl:'0',income:closed?'596.3':'0',fees:'0',nav:day===start?'50000':day===middle?'50294.8':'50596.3',contributedCapital:'50000'}],holdings:closed?[]:[{portfolioId:P,instrumentId:id,quantity:'36'}],lots:closed?[]:[{portfolioId:P,instrumentId:id,lotId:'purchase',quantity:'36',cost:'36000',accruedCost:'6.7'}],income:closed?[{portfolioId:P,instrumentId:id,lotId:'purchase',eventId:'coupon',type:'COUPON',quantity:'36',grossAmount:'603',recoveredAccrued:'6.7',earnedIncome:'596.3'}]:[],disposals:closed?[{portfolioId:P,instrumentId:id,lotId:'purchase',saleEventId:'redemption',method:'MATURITY',quantity:'36',cost:'36000',proceeds:'36000',accruedCost:'0',accruedProceeds:'0',realizedPnl:'0',fees:'0',acquisitionFees:'0',earnedInterest:'0',acquiredDate:start,disposedDate:end,originalQuantity:'36',originalCost:'36000',originalAccruedCost:'6.7',originalAcquisitionFees:'0'}]:[]}}});
  const c=makeCase('apple-published-terms-synthetic-book',0,'issuer-terms-derived-bond','FIFO',[instrument],events,checkpoints,false);
  c.provenance=[path,'apple-2027-note-terms','Issuer contract terms are public; this purchase, funding, marks and expected cash receipt are independently derived synthetic witnesses.'];
  c.scope.push('Annual coupon1206USD, semiannual603USD; purchased accrued2/360×1206=6.70; November current accrual90/360×1206=301.50, earned since purchase294.80.','No issuer calls, record-date edge cases, business-day adjustment or externally observed investor receipt is claimed.');return c;
}

export const externalReferences=(path='data/reference-books/external-expectations.json')=>[fidelityReference(path),ibkrLotsReference(path),issuerSpinoffReference(path)];

export function mixedReference(seed:number,newLifecycles=true):ReferenceCase {
  const parts=[equityReference(seed,'FIFO',newLifecycles),bondReference(seed,newLifecycles),fundReference(seed)];
  const events:AccountingEvent[]=[];const instruments:Instrument[]=[];const dated=new Set<string>();
  for(const part of parts){const prefix=part.family+':',ids=new Map(part.input.events.map(e=>[e.id,prefix+e.id]));instruments.push(...part.input.instruments);for(const e of part.input.events){const copy=structuredClone(e);copy.id=ids.get(copy.id)!;if(copy.tradeId)copy.tradeId=ids.get(copy.tradeId)!;if(copy.declarationId)copy.declarationId=ids.get(copy.declarationId)!;if(copy.supersedes)copy.supersedes=ids.get(copy.supersedes)!;if(copy.lotSelections)for(const lot of copy.lotSelections)lot.lotId=ids.get(lot.lotId)!;events.push(copy)}for(const checkpoint of part.checkpoints){dated.add(checkpoint.date);for(const section of ['lots','income','disposals'] as const)for(const lot of checkpoint.expected[section]??[]){lot.lotId=ids.get(lot.lotId)!;if(lot.eventId)lot.eventId=ids.get(lot.eventId)!;if(lot.saleEventId)lot.saleEventId=ids.get(lot.saleEventId)!}}}
  events.sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate));
  const checkpoints:ReferenceCheckpoint[]=[...dated].sort().map(day=>{const snapshots=parts.map(p=>p.checkpoints.filter(c=>c.date<=day).at(-1)!);return {date:day,prices:Object.assign({},...snapshots.map(c=>c.prices)),expected:{accounting:snapshots.flatMap(c=>c.expected.accounting),holdings:snapshots.flatMap(c=>c.expected.holdings??[]),lots:snapshots.flatMap(c=>c.expected.lots??[]),income:snapshots.flatMap(c=>c.expected.income??[]),disposals:snapshots.flatMap(c=>c.expected.disposals??[])}}});
  const c=makeCase(`mixed-daily-${seed}${newLifecycles?'-new-lifecycles':''}`,seed,'mixed-daily','FIFO',instruments,events,checkpoints,!newLifecycles);c.scope.push('Three distinct portfolios share each daily query; quotes are held constant after each sleeve\'s last specified mark.');return c;
}

export function generatedReferences(seed:number,count:number,newLifecycles=true):ReferenceCase[]{
  const cases:ReferenceCase[]=[];
  for(let i=0;i<count;i++){const s=(seed+Math.imul(i,104729))>>>0,method=referenceMethods[i%referenceMethods.length];switch(i%5){case 0:cases.push(equityReference(s,method,false,true,false),equityReference(s,method,false,true,true));break;case 1:cases.push(equityReference(s,method,newLifecycles));break;case 2:cases.push(bondReference(s,newLifecycles));break;case 3:cases.push(fundReference(s));break;default:cases.push(equityReference(s,method));}}
  if(count>0)cases.push(mixedReference(seed,newLifecycles));return cases;
}
