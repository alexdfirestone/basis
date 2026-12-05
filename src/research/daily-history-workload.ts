import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {AccountingEvent, DisposalMethod, Instrument, PortfolioState} from '../core/types.js';
import type {EngineOptions} from '../core/engine.js';
import type {LedgerHistoryInput, ledgerHistory} from '../reports/ledger-history.js';

/** Expected outcomes below use integer cents and rational arithmetic only.
 * Runtime imports deliberately exclude production accounting/valuation/selection. */
export interface DailyMarketData {
  calendar:string[];
  equities:{symbol:string;assetClass:'equity'|'fund';prices:{date:string;close:string}[];dividends?:{date:string;amount:string}[]}[];
  fx:{date:string;usdPerEur:string}[];
}
export interface DailyHistoryConfig {
  seed:number;portfolios?:number;days?:number;securities?:number;lots?:number;turnover?:number;startIndex?:number;
  marketData?:DailyMarketData;cashBufferBps?:number;
}
type Amounts=Record<string,string>;
interface ExpectedMark {date:string;nav:string;contributedCapital:string;cumulativePnl:Amounts;portfolios:Record<string,Amounts>}
interface ExpectedLot {id:string;quantity:string;cost:string;acquiredDate:string}
interface ExpectedPosition {quantity:string;lots:ExpectedLot[]}
interface ExpectedBook {cash:string;receivable:string;payable:string;contributedCapital:string;realizedPnl:string;income:string;fees:string;foreignQuantity:string;foreignBasis:string;positions:Record<string,ExpectedPosition>;pendingTrades:Record<string,{amount:string;side:'BUY'|'SELL';settlementDate:string}>;distributions:Record<string,{amount:string;instrumentId:string;payDate:string}>}
export interface DailyExpected {
  snapshots:ExpectedMark[];timeWeightedReturn:string;periodReturns:string[];linkedContributions:Amounts;
  books:Record<string,ExpectedBook>;
}
export interface DailyHistoryStage {id:string;events:AccountingEvent[];input:LedgerHistoryInput;expected:DailyExpected;description:string}
export interface DailyHistoryWorkload {instruments:Instrument[];stages:DailyHistoryStage[];options:EngineOptions;metadata:Record<string,unknown>}
interface Lot {id:string;quantity:bigint;cost:bigint;acquiredDate:string}
interface Book {cash:bigint;receivable:bigint;payable:bigint;capital:bigint;realized:bigint;income:bigint;fees:bigint;foreignQuantity:bigint;foreignBasis:bigint;positions:Map<string,Lot[]>;pending:Map<string,{amount:bigint;side:'BUY'|'SELL';settlementDate:string}>;distributions:Map<string,{amount:bigint;instrumentId:string;payDate:string}>}
const economicKeys=['realized','unrealized','recognizedIncome','netAccruedIncome','fees','rounding'] as const;
function integerDecimal(value:string,places:number):bigint {
  assert.match(value,/^-?\d+(\.\d+)?$/);const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');
  let n=BigInt(whole+fraction.padEnd(places,'0').slice(0,places));const rest=fraction.slice(places);
  if(rest&&(rest[0]>'5'||rest[0]==='5'&&(/[1-9]/.test(rest.slice(1))||n%2n!==0n)))n++;
  return negative?-n:n;
}
function decimal(n:bigint,places=2):string {const sign=n<0n?'-':'',s=(n<0n?-n:n).toString().padStart(places+1,'0'),f=s.slice(-places).replace(/0+$/,'');return sign+s.slice(0,-places)+(f?'.'+f:'')}
const cents=(s:string)=>integerDecimal(s,2);
const gcd=(a:bigint,b:bigint):bigint=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){[a,b]=[b,a%b]}return a||1n};
type R={n:bigint;d:bigint};
const rational=(n:bigint,d=1n):R=>{assert.notEqual(d,0n);if(d<0n){n=-n;d=-d}const g=gcd(n,d);return{n:n/g,d:d/g}};
const add=(a:R,b:R)=>rational(a.n*b.d+b.n*a.d,a.d*b.d);
const mul=(a:R,b:R)=>rational(a.n*b.n,a.d*b.d);
function rounded(a:R):bigint {const sign=a.n<0n?-1n:1n,n=(a.n<0n?-a.n:a.n)*10n**48n;let q=n/a.d;const rem=n%a.d;if(rem*2n>a.d||rem*2n===a.d&&q%2n!==0n)q++;return q*sign}
function returns(marks:ExpectedMark[]) {
  let wealth=rational(1n);const linked=Object.fromEntries(economicKeys.map(k=>[k,rational(0n)])) as Record<typeof economicKeys[number],R>;
  const periodReturns:string[]=[];
  for(let i=1;i<marks.length;i++){
    const a=marks[i-1],b=marks[i],base=cents(a.nav),flow=cents(b.contributedCapital)-cents(a.contributedCapital),pnl=cents(b.nav)-base-flow;assert.ok(base>0n);
    const rate=rational(pnl,base);periodReturns.push(decimal(rounded(rate),48));let reconciled=0n;
    for(const k of economicKeys){const change=cents(b.cumulativePnl[k])-cents(a.cumulativePnl[k]);reconciled+=change;linked[k]=add(linked[k],mul(wealth,rational(change,base)))}
    assert.equal(reconciled,pnl,'Independent daily P&L must reconcile');wealth=mul(wealth,add(rational(1n),rate));
  }
  const twr=add(wealth,rational(-1n)),units=Object.fromEntries(economicKeys.map(k=>[k,rounded(linked[k])])) as Record<typeof economicKeys[number],bigint>;
  units.rounding+=rounded(twr)-Object.values(units).reduce((a,b)=>a+b,0n);
  return{timeWeightedReturn:decimal(rounded(twr),48),periodReturns,linkedContributions:Object.fromEntries(economicKeys.map(k=>[k,decimal(units[k],48)]))};
}
const emptyBook=():Book=>({cash:0n,receivable:0n,payable:0n,capital:0n,realized:0n,income:0n,fees:0n,foreignQuantity:0n,foreignBasis:0n,positions:new Map(),pending:new Map(),distributions:new Map()});
function selectLots(lots:Lot[],method:DisposalMethod):Lot[] {
  const live=lots.filter(l=>l.quantity>0n);
  if(method==='LIFO')return live.reverse();
  if(method==='HIFO'||method==='LOFO')return live.sort((a,b)=>{const delta=a.cost*b.quantity-b.cost*a.quantity;return delta===0n?0:(delta<0n?-1:1)*(method==='HIFO'?-1:1)});
  return live;
}
function apply(book:Book,event:AccountingEvent) {
  const security=event.instrumentId??'',lots=book.positions.get(security)??[];
  if(event.type==='DEPOSIT'||event.type==='WITHDRAWAL'){const amount=cents(event.amount!)*(event.type==='DEPOSIT'?1n:-1n);book.cash+=amount;book.capital+=amount;return}
  if(event.type==='FX_SPOT'){assert.equal(event.payCurrency,'USD');assert.equal(event.receiveCurrency,'EUR');book.cash-=cents(event.payAmount!);book.foreignBasis+=cents(event.payAmount!);book.foreignQuantity+=BigInt(event.receiveAmount!);return}
  if(event.type==='BUY'||event.type==='SELL'){
    const quantity=BigInt(event.quantity!),principal=quantity*cents(event.price!),fee=cents(event.fee??'0');book.fees+=fee;
    if(event.type==='BUY'){lots.push({id:event.id,quantity,cost:principal,acquiredDate:event.effectiveDate});book.payable+=principal+fee;book.pending.set(event.id,{amount:principal+fee,side:'BUY',settlementDate:event.settlementDate!})}
    else {
      let remaining=quantity,cost=0n;const chosen=event.disposalMethod==='SPECIFIC'?event.lotSelections!.map(s=>{const lot=lots.find(l=>l.id===s.lotId);assert.ok(lot);return lot}):selectLots(lots,event.disposalMethod??'FIFO');
      for(const lot of chosen){if(!remaining)break;const q=remaining<lot.quantity?remaining:lot.quantity;assert.equal(lot.cost*q%lot.quantity,0n,'Daily witness deliberately keeps exact-cent partial basis');const basis=lot.cost*q/lot.quantity;lot.cost-=basis;lot.quantity-=q;cost+=basis;remaining-=q}
      assert.equal(remaining,0n);book.realized+=principal-cost;book.receivable+=principal-fee;book.pending.set(event.id,{amount:principal-fee,side:'SELL',settlementDate:event.settlementDate!});
    }
    book.positions.set(security,lots);return;
  }
  if(event.type==='SETTLE'){const pending=book.pending.get(event.tradeId!);assert.ok(pending);if(pending.side==='BUY'){book.payable-=pending.amount;book.cash-=pending.amount}else{book.receivable-=pending.amount;book.cash+=pending.amount}book.pending.delete(event.tradeId!);return}
  if(event.type==='DIVIDEND'){book.cash+=cents(event.amount!);book.income+=cents(event.amount!);return}
  if(event.type==='FUND_DISTRIBUTION'){
    const quantity=lots.reduce((n,l)=>n+l.quantity,0n),ordinary=cents(event.ordinaryPerShare??'0'),gain=cents(event.capitalGainPerShare??'0'),roc=cents(event.returnOfCapitalPerShare??'0');
    const amount=quantity*(ordinary+gain+roc);book.receivable+=amount;book.income+=quantity*(ordinary+gain);
    for(const lot of lots){assert.ok(lot.cost>=lot.quantity*roc);lot.cost-=lot.quantity*roc}
    book.distributions.set(event.id,{amount,instrumentId:security,payDate:event.payDate!});return;
  }
  if(event.type==='FUND_DISTRIBUTION_PAYMENT'){const d=book.distributions.get(event.declarationId!);assert.ok(d);assert.equal(d.amount,cents(event.confirmedGrossAmount!));book.receivable-=d.amount;book.cash+=d.amount;book.distributions.delete(event.declarationId!);return}
  if(event.type==='EQUITY_SPLIT'){const factor=BigInt(event.ratio!);for(const lot of lots)lot.quantity*=factor;return}
  throw new Error('Unsupported independent daily event '+event.type);
}
function expected(instruments:Instrument[],logicalEvents:AccountingEvent[],input:LedgerHistoryInput):DailyExpected {
  const books=new Map<string,Book>(),ordered=logicalEvents.map((event,index)=>({event,index})).filter(({event})=>!input.knownAt||Date.parse(event.recordedAt)<=Date.parse(input.knownAt)).sort((a,b)=>a.event.effectiveDate.localeCompare(b.event.effectiveDate)||a.index-b.index);
  const selected=input.portfolioIds===undefined?undefined:new Set(input.portfolioIds);let cursor=0;
  const snapshots:ExpectedMark[]=[];
  for(const mark of input.checkpoints){
    while(cursor<ordered.length&&ordered[cursor].event.effectiveDate<=mark.date){const event=ordered[cursor++].event;let book=books.get(event.portfolioId);if(!book){book=emptyBook();books.set(event.portfolioId,book)}apply(book,event)}
    const portfolios:Record<string,Amounts>={};let nav=0n,capital=0n;const cumulative=Object.fromEntries(economicKeys.map(k=>[k,0n])) as Record<typeof economicKeys[number],bigint>;
    for(const [portfolioId,b]of books){if(selected&&!selected.has(portfolioId))continue;let market=0n,cost=0n;
      for(const [id,lots]of b.positions){const quantity=lots.reduce((n,l)=>n+l.quantity,0n);cost+=lots.reduce((n,l)=>n+l.cost,0n);if(quantity)market+=quantity*cents(mark.prices[id])}
      const fx=integerDecimal(mark.prices['FX:EUR'],4);assert.equal(b.foreignQuantity*fx%100n,0n);const foreign=b.foreignQuantity*fx/100n,cash=b.cash+foreign,unrealized=market-cost+foreign-b.foreignBasis,value=cash+b.receivable-b.payable+market;
      portfolios[portfolioId]={baseCash:decimal(b.cash),foreignCashValue:decimal(foreign),foreignCashBasis:decimal(b.foreignBasis),foreignCashUnrealized:decimal(foreign-b.foreignBasis),cash:decimal(cash),receivable:decimal(b.receivable),payable:decimal(b.payable),marketValue:decimal(market),costBasis:decimal(cost),accruedIncome:'0',unrealizedPnl:decimal(unrealized),realizedPnl:decimal(b.realized),income:decimal(b.income),fees:decimal(b.fees),nav:decimal(value)};
      nav+=value;capital+=b.capital;cumulative.realized+=b.realized;cumulative.unrealized+=unrealized;cumulative.recognizedIncome+=b.income;cumulative.fees-=b.fees;
    }
    snapshots.push({date:mark.date,nav:decimal(nav),contributedCapital:decimal(capital),cumulativePnl:Object.fromEntries(economicKeys.map(k=>[k,decimal(cumulative[k])])),portfolios});
  }
  const finalBooks:Record<string,ExpectedBook>={};
  for(const [id,b]of books)finalBooks[id]={cash:decimal(b.cash),receivable:decimal(b.receivable),payable:decimal(b.payable),contributedCapital:decimal(b.capital),realizedPnl:decimal(b.realized),income:decimal(b.income),fees:decimal(b.fees),foreignQuantity:b.foreignQuantity.toString(),foreignBasis:decimal(b.foreignBasis),positions:Object.fromEntries([...b.positions].map(([id,lots])=>[id,{quantity:lots.reduce((n,l)=>n+l.quantity,0n).toString(),lots:lots.filter(l=>l.quantity>0n).map(l=>({id:l.id,quantity:l.quantity.toString(),cost:decimal(l.cost),acquiredDate:l.acquiredDate}))}])),pendingTrades:Object.fromEntries([...b.pending].map(([id,p])=>[id,{...p,amount:decimal(p.amount)}])),distributions:Object.fromEntries([...b.distributions].map(([id,d])=>[id,{...d,amount:decimal(d.amount)}]))};
  return{snapshots,...returns(snapshots),books:finalBooks};
}
function weekdays(start:string,count:number):string[]{const result:string[]=[];let day=Date.parse(start);while(result.length<count){const date=new Date(day);if(date.getUTCDay()!==0&&date.getUTCDay()!==6)result.push(date.toISOString().slice(0,10));day+=86400000}return result}
function latest<T extends {date:string}>(rows:T[],date:string):T|undefined{let value:T|undefined;for(const row of rows){if(row.date>date)break;value=row}return value}
export function generateDailyHistoryWorkload(config:DailyHistoryConfig):DailyHistoryWorkload {
  const portfolios=config.portfolios??4,days=config.days??60,securities=config.securities??8,lots=config.lots??4,turnover=config.turnover??1,startIndex=config.startIndex??0,cashBufferBps=config.cashBufferBps??2500;
  for(const [name,value,min,max]of [['seed',config.seed,0,2**31-1],['portfolios',portfolios,1,10000],['days',days,5,500],['securities',securities,2,1024],['lots',lots,2,64],['turnover',turnover,0,10000],['startIndex',startIndex,0,490],['cashBufferBps',cashBufferBps,0,10000]] as const)if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error('Invalid daily '+name);
  const data=config.marketData,calendar=(data?.calendar??weekdays('2024-01-02',days+startIndex+2)).slice(startIndex,startIndex+days+1);if(calendar.length<days+1)throw new Error('Insufficient daily source calendar');
  if(data&&(!data.equities.length||!data.fx.length))throw new Error('Daily market sources are empty');
  const instruments:Instrument[]=Array.from({length:securities},(_,j)=>({id:'S'+j,assetClass:data?.equities[j%data.equities.length].assetClass??(j%4===3?'fund':'equity'),currency:'USD',name:data?data.equities[j%data.equities.length].symbol+' research sleeve '+j:'Synthetic daily '+j}));
  instruments.push({id:'B',assetClass:'bond',currency:'USD',name:'Synthetic zero-coupon 2035 bond',faceValue:'100',couponRate:'0',couponFrequency:1,issueDate:'2020-01-01',maturityDate:'2035-01-01',dayCount:'ACT/365'});
  const marks=calendar.map((date,index)=>{const prices:Record<string,string>={B:decimal(9800n+BigInt((index+config.seed)%9)*10n)};for(let j=0;j<securities;j++){const source=data?.equities[j%data.equities.length],row=source?latest(source.prices,date):undefined;if(data&&!row)throw new Error('Missing public daily price');prices['S'+j]=decimal(row?cents(row.close):10000n+BigInt((index*(j+3)+config.seed*7)%71)*10n+BigInt(j)*150n)}const fx=data?latest(data.fx,date):undefined;if(data&&!fx)throw new Error('Missing prior official FX');prices['FX:EUR']=decimal(fx?integerDecimal(fx.usdPerEur,4):11000n+BigInt((index+config.seed)%11)*10n,4);return{date,prices}});
  const events:AccountingEvent[]=[],planning=new Map<string,Book>(),settlements=new Map<string,AccountingEvent[]>(),payments=new Map<string,AccountingEvent[]>();
  const emit=(event:AccountingEvent)=>{events.push(event);let b=planning.get(event.portfolioId);if(!b){b=emptyBook();planning.set(event.portfolioId,b)}apply(b,event)};
  const event=(id:string,type:AccountingEvent['type'],portfolioId:string,date:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,type,portfolioId,effectiveDate:date,recordedAt:date+'T16:00:00Z',...terms});
  function trade(id:string,type:'BUY'|'SELL',portfolioId:string,j:string,qty:string,price:string,index:number,terms:Partial<AccountingEvent>={}){const date=calendar[index],settlement=calendar[Math.min(index+1,days)];emit(event(id,type,portfolioId,date,{instrumentId:j,quantity:qty,price,fee:'0.01',settlementDate:settlement,...terms}));const queue=settlements.get(settlement)??[];queue.push(event(id+'~settle','SETTLE',portfolioId,settlement,{tradeId:id}));settlements.set(settlement,queue)}
  for(let d=0;d<days;d++){
    const date=calendar[d];for(const e of settlements.get(date)??[])emit(e);for(const e of payments.get(date)??[])emit(e);
    for(let p=0;p<portfolios;p++){
      const pid='P'+p,method=(['FIFO','LIFO','HIFO','LOFO','SPECIFIC'] as const)[p%5];
      // Synthetic fund income/ROC on staggered 21-trading-day cycles, paid 3
      // trading days later. These are not the downloaded source distributions.
      if(d>0&&(d+p)%21===5&&d+3<days)for(let j=0;j<securities;j++)if(instruments[j].assetClass==='fund'){
        const id=`${pid}~d${d}~S${j}~distribution`;emit(event(id,'FUND_DISTRIBUTION',pid,date,{instrumentId:'S'+j,ordinaryPerShare:'0.03',capitalGainPerShare:'0.01',returnOfCapitalPerShare:'0.01',payDate:calendar[d+3]}));const dist=planning.get(pid)!.distributions.get(id)!,queue=payments.get(calendar[d+3])??[];queue.push(event(id+'~pay','FUND_DISTRIBUTION_PAYMENT',pid,calendar[d+3],{instrumentId:'S'+j,declarationId:id,confirmedGrossAmount:decimal(dist.amount),election:{kind:'CASH'}}));payments.set(calendar[d+3],queue);
      }
      if(d===0){const fx=integerDecimal(marks[0].prices['FX:EUR'],4);let funding=99000n+fx+BigInt(securities*(lots+p%3)+1);for(let j=0;j<securities;j++)for(let l=0;l<lots+p%3;l++)funding+=10n*(cents(marks[0].prices['S'+j])+BigInt(l)*2n);const buffer=(funding*BigInt(cashBufferBps)+9999n)/10000n;emit(event(pid+'~capital','DEPOSIT',pid,date,{amount:decimal(funding+buffer)}));emit(event(pid+'~fx','FX_SPOT',pid,date,{payCurrency:'USD',payAmount:decimal(fx),receiveCurrency:'EUR',receiveAmount:'100',fxRates:{EUR:marks[0].prices['FX:EUR']}}));
        for(let j=0;j<securities;j++)for(let l=0;l<lots+p%3;l++)trade(`${pid}~S${j}~open${l}`,'BUY',pid,'S'+j,'10',decimal(cents(marks[0].prices['S'+j])+BigInt(l)*2n),d);
        trade(pid+'~bond','BUY',pid,'B','10','99',d);
      }else{
        for(let t=0;t<turnover;t++){
          const j=(d*3+p*5+t+config.seed)%securities,id='S'+j,book=planning.get(pid)!;const elected=selectLots(book.positions.get(id)!,method==='SPECIFIC'?'LIFO':method)[0];assert.ok(elected);const quantity=elected.quantity<5n?elected.quantity:5n;
          trade(`${pid}~d${d}~t${t}~sell`,'SELL',pid,id,quantity.toString(),decimal(cents(marks[d].prices[id])+BigInt((p+t+d)%3)),d,{disposalMethod:method,...(method==='SPECIFIC'?{lotSelections:[{lotId:elected.id,quantity:quantity.toString()}]}:{})});
          trade(`${pid}~d${d}~t${t}~buy`,'BUY',pid,id,quantity.toString(),decimal(cents(marks[d].prices[id])-BigInt((p+t+d)%2)),d);
        }
      }
      if(d>0&&(d+p)%17===0){const equity=instruments.find(x=>x.assetClass==='equity');if(equity)emit(event(`${pid}~d${d}~dividend`,'DIVIDEND',pid,date,{instrumentId:equity.id,amount:'1.25'}))}
    }
    // All external flows occur after all portfolios' economic events that day.
    if(d>0&&d%20===0)for(let p=0;p<portfolios;p++)emit(event(`P${p}~d${d}~flow`,p%2?'WITHDRAWAL':'DEPOSIT','P'+p,date,{amount:'10'}));
  }
  const allInput:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:marks.slice(0,days)},initialInput={...allInput,checkpoints:marks.slice(0,days-1)},initialEvents=events.filter(e=>e.effectiveDate<calendar[days-1]);
  const stages:DailyHistoryStage[]=[];
  const stage=(id:string,source:AccountingEvent[],input:LedgerHistoryInput,logical:AccountingEvent[],description:string)=>{const s={id,events:source,input,expected:expected(instruments,logical,input),description};stages.push(s);return s};
  const initial=stage('cold',initialEvents,initialInput,initialEvents,'Full daily history ending one trading day before the final day');stages.push({...initial,id:'identical',description:'Exact repeated request and source'});
  stage('append-day',events,allInput,events,'Append the final trading day, including T+1 settlements and new trades');
  const repriced={...allInput,checkpoints:allInput.checkpoints.map((m,i)=>i===days-1?{...m,prices:{...m.prices,S0:decimal(cents(m.prices.S0)+10n),'FX:EUR':decimal(integerDecimal(m.prices['FX:EUR'],4)+10n,4)}}:m)};
  stage('revised-prices',events,repriced,events,'Revise final equity close by USD 0.10 and FX mark by USD/EUR 0.0010');
  const observed=calendar[days]+'T20:00:00Z';
  const recent=events.findLast(e=>e.type==='SELL')??events.findLast(e=>e.type==='BUY')!;
  const old=events.find(e=>e.type==='BUY'&&e.instrumentId==='S0')!;
  let currentEvents=events,currentLogical=events;const correctionIds=new Map<string,string>();
  function correction(id:string,target:AccountingEvent){const replacement={...target,id:target.id+'~'+id,supersedes:target.id,price:decimal(cents(target.price!)+25n),recordedAt:observed};const source=[...currentEvents,replacement];correctionIds.set(target.id,replacement.id);
    // Oracle explicitly substitutes this single nominated economic row and
    // its known references. It does not invoke the production revision graph.
    const logical=currentLogical.map(e=>e.id===target.id?{...target,id:replacement.id,price:replacement.price}:{...e,...(e.tradeId===target.id?{tradeId:replacement.id}:{}),...(e.lotSelections?{lotSelections:e.lotSelections.map(s=>({...s,lotId:s.lotId===target.id?replacement.id:s.lotId}))}:{})});currentEvents=source;currentLogical=logical;return stage(id,source,repriced,logical,'Correct nominated trade price by USD 0.25; independent expected economics replace the original row')}
  correction('recent-correction',recent);correction('old-correction',old);
  const middleIndex=Math.floor(days/2),middle=calendar[middleIndex%20===0?middleIndex+1:middleIndex],eq=instruments.find(i=>i.assetClass==='equity')!;
  const backdated=event('backdated-dividend','DIVIDEND','P0',middle,{instrumentId:eq.id,amount:'2.75',recordedAt:observed});
  currentEvents=[...currentEvents,backdated];currentLogical=[...currentLogical,backdated];
  stage('backdated-dividend',currentEvents,repriced,currentLogical,'Late-recorded historical income changes subsequent cash and linked returns');
  stage('known-at',currentEvents,{...repriced,knownAt:calendar[days-1]+'T23:59:59Z'},events,'Historical knowledge cutoff excludes all late corrections and income; latest price revision remains explicit');
  stage('selected-portfolios',currentEvents,{...repriced,portfolioIds:[...Array(portfolios).keys()].filter(i=>i%2===0).reverse().map(i=>'P'+i)},currentLogical,'Select every other portfolio with reversed requested identity order');
  const finalEvents=[...(settlements.get(calendar[days])??[]),...(payments.get(calendar[days])??[])],extendedEvents=[...currentEvents,...finalEvents],extendedLogical=[...currentLogical,...finalEvents.map(e=>({...e,...(e.tradeId&&correctionIds.has(e.tradeId)?{tradeId:correctionIds.get(e.tradeId)!}:{})}))];
  const extendedMarks=[...repriced.checkpoints,marks[days]];
  stage('extended-horizon',extendedEvents,{...repriced,checkpoints:extendedMarks},extendedLogical,'One additional market day with outstanding final-day settlements');
  const splitInstrument=instruments.find(i=>i.assetClass==='equity')!,splitDate=calendar[days],split=event('terminal-split','EQUITY_SPLIT','P0',splitDate,{instrumentId:splitInstrument.id,ratio:'2'});
  const splitEvents=[...extendedEvents,split],splitLogical=[...extendedLogical,split];
  const splitInput:LedgerHistoryInput={...repriced,portfolioIds:['P0'],checkpoints:extendedMarks.map((m,i)=>i===days?{...m,prices:{...m.prices,[splitInstrument.id]:decimal(cents(m.prices[splitInstrument.id])/2n)}}:m)};
  stage('terminal-split',splitEvents,splitInput,splitLogical,'Append a synthetic 2:1 split in P0 after final settlements; affected mark halved and truncated to cents, with no subsequent disposal');
  const opening=initial.expected.snapshots[0],openingMarket=Object.values(opening.portfolios).reduce((n,row)=>n+cents(row.marketValue),0n),openingNetCash=Object.values(opening.portfolios).reduce((n,row)=>n+cents(row.cash)+cents(row.receivable)-cents(row.payable),0n);
  return{instruments,stages,options:{},metadata:{version:1,seed:config.seed,portfolios,cashBufferBps,openingNav:opening.nav,openingSecurityMarketValue:decimal(openingMarket),openingNetCashAfterSettlements:decimal(openingNetCash),openingSecurityWeight:decimal(rounded(rational(openingMarket,cents(opening.nav))),48),openingNetCashWeight:decimal(rounded(rational(openingNetCash,cents(opening.nav))),48),securities:instruments.length,publicSecurityPaths:data?.equities.length??0,days,initialEquityLots:lots,turnover,events:events.length,initialEvents:initialEvents.length,extendedEvents:extendedEvents.length,checkpoints:days,startDate:calendar[0],endDate:calendar[days-1],sourceSha256:data?createHash('sha256').update(JSON.stringify(data)).digest('hex'):null,sourceSymbols:data?.equities.map(x=>x.symbol)??[],stageIds:stages.map(s=>s.id),stageSourceMode:'append-only source progression; identical/repricing/knowledge/selection queries retain source; no correction rollback',oracle:'Independent BigInt integer-cent ledger equations plus exact rational daily return linkage; no production runtime imports.',scope:['Actual shared public trading calendar when supplied; synthetic weekday calendar otherwise.','Eight distinct public security paths; securities beyond eight are synthetic aliases reusing those paths.','Opening capital funds actual synthetic purchases/fees/FX plus configured liquidity buffer (default25% of funding).',
      'Synthetic trade dates, prices relative to public close, fees, T+1 settlements, deposits, withdrawals, income and return-of-capital distributions.','Source dividend observations are retained reference data and are NOT silently booked.','Fixed-rate bond is a synthetic zero-coupon witness; historical rates are not used as its valuation.','Official noon USD/EUR marks carried from latest prior observation and rounded to four decimals; no separate stale-price threshold.','Synthetic terminal split uses an explicit cent-truncated half mark; source history contains no split.',
      'Daily workload covers equity/fund/bond and FX cash; other declared modules remain covered by mixed lifecycle oracle and adversarial tests.','No reconstructed real-firm trading book or custodian reconciliation.']}};
}
export function validateDailyHistoryResult(workload:DailyHistoryWorkload,stage:DailyHistoryStage,result:ReturnType<typeof ledgerHistory>):{status:'passed';checks:number}{
  void workload;let checks=0;const eq=(a:unknown,b:unknown,label:string)=>{assert.deepEqual(a,b,label);checks++};const expected=stage.expected;
  eq(result.snapshots.length,expected.snapshots.length,'daily snapshot count');eq(result.periods.length,expected.periodReturns.length,'daily periods');eq(result.timeWeightedReturn,expected.timeWeightedReturn,'independent daily TWR');eq(result.linkedContributions,expected.linkedContributions,'independent daily attribution');
  for(let i=0;i<expected.snapshots.length;i++){const actual=result.snapshots[i],target=expected.snapshots[i];eq(actual.date,target.date,'date');eq(actual.nav,target.nav,'NAV');eq(actual.contributedCapital,target.contributedCapital,'capital');eq(actual.cumulativePnl,target.cumulativePnl,'P&L components');eq(actual.portfolios.map(p=>p.portfolioId).sort(),Object.keys(target.portfolios).sort(),'complete portfolio identities');
    for(const portfolio of actual.portfolios)for(const [key,value]of Object.entries(target.portfolios[portfolio.portfolioId]))eq((portfolio as unknown as Amounts)[key],value,`${target.date}/${portfolio.portfolioId}/${key}`);
    if(i){const period=result.periods[i-1],previous=expected.snapshots[i-1];eq(period.periodReturn,expected.periodReturns[i-1],'daily return');eq(period.externalFlowAtEnd,decimal(cents(target.contributedCapital)-cents(previous.contributedCapital)),'daily externalflow');eq(period.pnl,decimal(cents(target.nav)-cents(previous.nav)-cents(target.contributedCapital)+cents(previous.contributedCapital)),'daily pnl');for(const key of economicKeys)eq(period.pnlComponents[key],decimal(cents(target.cumulativePnl[key])-cents(previous.cumulativePnl[key])),'daily component '+key)}
  }return{status:'passed',checks};
}
export function validateDailyHistoryPositions(workload:DailyHistoryWorkload,stage:DailyHistoryStage,states:Map<string,PortfolioState>):{status:'passed';checks:number}{
  void workload;let checks=0;const eq=(a:unknown,b:unknown,label:string)=>{assert.deepEqual(a,b,label);checks++};eq([...states.keys()].sort(),Object.keys(stage.expected.books).sort(),'complete final books');
  for(const [id,book]of Object.entries(stage.expected.books)){const actual=states.get(id)!;for(const key of ['cash','receivable','payable','contributedCapital','realizedPnl','income','fees'] as const)eq(actual[key],book[key],id+'/'+key);
    eq(actual.foreignCash?.get('EUR'),{quantity:book.foreignQuantity,basis:book.foreignBasis},'EUR cash basis');eq(Object.fromEntries(actual.pendingTrades),book.pendingTrades,'complete pending settlements');eq(Object.fromEntries(actual.distributions??[]),book.distributions,'complete unpaid distributions');eq([...actual.positions.keys()].sort(),Object.keys(book.positions).sort(),'complete positions');
    for(const [instrumentId,position]of Object.entries(book.positions)){const got=actual.positions.get(instrumentId)!;eq(got.quantity,position.quantity,'position quantity');eq(got.lots.filter(l=>l.quantity!=='0').map(l=>({id:l.id,quantity:l.quantity,cost:l.cost,acquiredDate:l.acquiredDate})),position.lots,'complete active lot identities/basis')}
  }return{status:'passed',checks};
}
