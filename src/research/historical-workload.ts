import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {AccountingEvent, DisposalMethod, Instrument, PortfolioState} from '../core/types.js';
import type {EngineOptions} from '../core/engine.js';
import type {LedgerHistoryInput, ledgerHistory} from '../reports/ledger-history.js';

/** Research fixture arithmetic is deliberately independent of production money,
 * valuation, lot-selection and report code: integer cents and rational returns. */
export interface HistoricalMarketData {
  equity:{prices:{date:string;close:string}[]};
  fx:{date:string;usdPerEur:string}[];
}
export interface HistoricalWorkloadConfig {
  seed:number; shape:'portfolios'|'breadth'|'turnover'; targetEvents?:number;
  units?:number; periods?:number; turnover?:number; method?:DisposalMethod; initialEquityLots?:number;
  corrections?:boolean; marketData?:HistoricalMarketData; heterogeneous?:boolean;
}
type Amounts=Record<string,string>;
interface ExpectedCheckpoint {date:string; accounting:Amounts; contributedCapital:string; cumulativePnl:Amounts}
interface ExpectedLot {instrumentId:string;id:string;quantity:string;cost:string}
export interface HistoricalWorkload {
  instruments:Instrument[];events:AccountingEvent[];input:LedgerHistoryInput;options:EngineOptions;
  expected:{checkpoints:ExpectedCheckpoint[];unitCheckpoints:ExpectedCheckpoint[];finalLots:ExpectedLot[];timeWeightedReturn:string;periodReturns:string[];linkedContributions:Amounts;profiles?:{checkpoints:ExpectedCheckpoint[];finalLots:ExpectedLot[]}[];unitProfileIndices?:number[]};
  metadata:{seed:number;shape:HistoricalWorkloadConfig['shape'];units:number;periods:number;turnover:number|'MIXED';method:DisposalMethod|'MIXED';initialEquityLots:number|'MIXED';initialOpenLots:number;maxOpenLots:number;finalOpenLots:number;events:number;portfolios:number;instruments:number;checkpoints:number;corrections:number;startDate:string;endDate:string;publicPrices:boolean;oracle:string;scope:string[];heterogeneous?:true;sleeveProfiles?:{id:string;initialEquityLots:number;turnover:number;method:DisposalMethod;units:number;eventsPerUnit:number;kernelSha256:string}[];unitProfileMapSha256?:string};
}
const addDays=(date:string,n:number)=>new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10);
function money(cents:bigint):string {const sign=cents<0n?'-':'';const s=(cents<0n?-cents:cents).toString().padStart(3,'0');const f=s.slice(-2).replace(/0+$/,'');return sign+s.slice(0,-2)+(f?'.'+f:'')}
function scaled(text:string,places:number):bigint {
  if(!/^-?\d+(\.\d+)?$/.test(text))throw new Error('Plain decimal required by independent fixture');
  const neg=text.startsWith('-'),[whole,fraction='']=(neg?text.slice(1):text).split('.');
  let result=BigInt(whole+fraction.padEnd(places,'0').slice(0,places));
  const extra=fraction.slice(places);if(extra&&(extra[0]>'5'||extra[0]==='5'&&(/[1-9]/.test(extra.slice(1))||result%2n!==0n)))result++;
  return neg?-result:result;
}
const cents=(s:string)=>scaled(s,2);
const gcd=(a:bigint,b:bigint):bigint=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){const n=a%b;a=b;b=n}return a||1n};
type Ratio={n:bigint;d:bigint};
const ratio=(n:bigint,d=1n):Ratio=>{if(!d)throw new Error('zero rational denominator');if(d<0n){n=-n;d=-d}const g=gcd(n,d);return{n:n/g,d:d/g}};
const plus=(a:Ratio,b:Ratio)=>ratio(a.n*b.d+b.n*a.d,a.d*b.d);
const times=(a:Ratio,b:Ratio)=>ratio(a.n*b.n,a.d*b.d);
const scale48=10n**48n;
function returnUnits(a:Ratio):bigint {const sign=a.n<0n?-1n:1n,n=(a.n<0n?-a.n:a.n)*scale48;let q=n/a.d;const r=n%a.d;if(r*2n>a.d||r*2n===a.d&&q%2n!==0n)q++;return q*sign}
function returnText(units:bigint):string {const sign=units<0n?'-':'';const s=(units<0n?-units:units).toString().padStart(49,'0'),f=s.slice(-48).replace(/0+$/,'');return sign+s.slice(0,-48)+(f?'.'+f:'')}
const returnString=(a:Ratio)=>returnText(returnUnits(a));
const economicKeys=['realized','unrealized','recognizedIncome','netAccruedIncome','fees','rounding'] as const;
function latest<T extends {date:string}>(rows:T[],date:string):T|undefined {let chosen:T|undefined;for(const row of rows){if(row.date>date)break;chosen=row}return chosen}
function marketPrices(config:HistoricalWorkloadConfig,date:string,index:number) {
  const equity=latest(config.marketData?.equity.prices??[],date),fx=latest(config.marketData?.fx??[],date);
  if(config.marketData&&(!equity||!fx))throw new Error('Public history has no prior observation for '+date);
  return {equity:equity?cents(equity.close):10000n+BigInt(((index+config.seed)%7)-3)*100n,
    eur:fx?scaled(fx.usdPerEur,4):12000n+BigInt(((index+config.seed)%5)-2)*100n};
}
interface Lot {id:string;qty:bigint;cost:bigint;date:string}
function kernel(config:HistoricalWorkloadConfig,periods:number,turnover:number,method:DisposalMethod) {
  const opening='2022-01-03',first=addDays(opening,1),instruments:Instrument[]=[],events:AccountingEvent[]=[],checkpoints:LedgerHistoryInput['checkpoints']=[],expected:ExpectedCheckpoint[]=[];
  const instrument=(id:string,assetClass:Instrument['assetClass'],fields:Partial<Instrument>={})=>instruments.push({id,assetClass,name:'Historical witness '+id,currency:'USD',...fields});
  instrument('E','equity');instrument('T','equity');instrument('F','fund');
  instrument('B','bond',{faceValue:'100',couponRate:'0',couponFrequency:1,issueDate:'2020-01-01',maturityDate:'2035-01-01',dayCount:'ACT/365'});
  const emit=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={})=>{events.push({id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields});return id};
  function trade(id:string,type:'BUY'|'SELL',security:string,qty:string,price:string,date:string,fields:Partial<AccountingEvent>={}){emit(id,type,date,{instrumentId:security,quantity:qty,price,settlementDate:date,...fields});emit(id+'-settle','SETTLE',date,{tradeId:id})}
  const initial=marketPrices(config,opening,0),capital=10000000n;
  let cash=capital,contributed=capital,realized=0n,income=0n,fundCost=100000n;
  const initialEquityLots=config.initialEquityLots??2;
  // Equally sized five-share lots with symmetric dollar offsets conserve an
  // average initial execution price equal to the independently supplied mark.
  // Legacy two-lot IDs/prices/order remain byte-for-byte unchanged.
  const equityLots:Lot[]=Array.from({length:initialEquityLots},(_,i)=>({id:initialEquityLots===2?(i===0?'E-a':'E-b'):`E-${i.toString().padStart(3,'0')}`,qty:5n,cost:5n*(initial.equity+BigInt(2*i-(initialEquityLots-1))*100n),date:opening}));
  if(equityLots.some(lot=>lot.cost<=0n))throw new Error('Initial equity lot offset produces a nonpositive price');
  emit('capital','DEPOSIT',opening,{amount:money(capital)});
  for(const lot of equityLots)trade(lot.id,'BUY','E','5',money(lot.cost/5n),opening);
  trade('F-open','BUY','F','10','100',opening);trade('B-open','BUY','B','1','100',opening);
  // 100 EUR at four decimal USD/EUR precision has exact cent-valued basis.
  const foreignBasis=initial.eur;emit('fx-core','FX_SPOT',opening,{payCurrency:'USD',payAmount:money(foreignBasis),receiveCurrency:'EUR',receiveAmount:'100',fxRates:{EUR:decimal4(initial.eur)}});
  cash-=BigInt(initialEquityLots)*5n*initial.equity+fundCost+10000n+foreignBasis;
  function snapshot(date:string,index:number,mid:boolean,ids:Record<string,string>={}) {
    const marks=marketPrices(config,date,index),equityQty=equityLots.reduce((n,l)=>n+l.qty,0n),equityCost=equityLots.reduce((n,l)=>n+l.cost,0n),fundMark=10000n+BigInt((index+config.seed)%5-2)*25n,bondMark=10000n+BigInt((index+config.seed)%3-1)*10n;
    const prices:Record<string,string>={E:money(marks.equity),F:money(fundMark),B:money(bondMark),'FX:EUR':decimal4(marks.eur)};
    let market=equityQty*marks.equity+10n*fundMark+bondMark,cost=equityCost+fundCost+10000n,accrued=0n,collateral=0n,receivable=0n;
    if(mid){Object.assign(prices,{[ids.D]:'99',[ids.X]:'102',[ids.O]:'3',[ids.N]:'100',[ids.V]:'5',[ids.S]:'-2'});market+=9900n+1000n+3000n+10000n+500n+100000n-200n;cost+=9900n+2000n+10000n+100000n;accrued=315n;collateral=5000n;receivable=1100n;}
    const cashValue=cash+marks.eur,unrealized=market-cost+marks.eur-foreignBasis,nav=cashValue+receivable+market+accrued+collateral;
    checkpoints.push({date,prices});expected.push({date,contributedCapital:money(contributed),accounting:{cash:money(cashValue),baseCash:money(cash),foreignCashValue:money(marks.eur),foreignCashBasis:money(foreignBasis),receivable:money(receivable),payable:'0',marketValue:money(market),costBasis:money(cost),accruedIncome:money(accrued),unrealizedPnl:money(unrealized),realizedPnl:money(realized),income:money(income),fees:'0',collateral:money(collateral),nav:money(nav)},cumulativePnl:{realized:money(realized),unrealized:money(unrealized),recognizedIncome:money(income),netAccruedIncome:money(accrued),fees:'0',rounding:'0'}});
  }
  snapshot(opening,0,false);
  for(let p=0;p<periods;p++){
    const start=addDays(first,p*31),mid=addDays(start,15),end=addDays(start,30),prefix='c'+p+'-',ids=Object.fromEntries(['D','X','O','N','V','R','S'].map(k=>[k,prefix+k]));
    instrument(ids.D,'discount-debt',{faceValue:'100',issueDate:start,maturityDate:end,accretionMethod:'STRAIGHT_LINE'});
    instrument(ids.X,'future',{multiplier:'10',expiryDate:end});
    instrument(ids.O,'listed-option',{multiplier:'10',expiryDate:end,strike:'50',optionType:'CALL'});
    instrument(ids.N,'floating-rate-note',{faceValue:'100',issueDate:start,maturityDate:end,paymentDates:[end],spread:'0'});
    instrument(ids.V,'fx-forward',{issueDate:start,maturityDate:end,payCurrency:'USD',payAmount:'120',receiveCurrency:'GBP',receiveAmount:'100'});
    instrument(ids.R,'repo',{issueDate:start,maturityDate:end,repoSide:'LEND',principal:'1000',fixedRate:'0.0365',collateralInstrumentId:'E',collateralQuantity:'10'});
    instrument(ids.S,'swap',{issueDate:start,maturityDate:end,paymentDates:[end],notional:'1000',fixedRate:'0.0365',swapSide:'PAY_FIXED'});
    const salePrice=marketPrices(config,start,2*p+1).equity+100n;
    const selected=[...equityLots].sort((a,b)=>method==='LIFO'?b.date.localeCompare(a.date)||b.id.localeCompare(a.id):method==='HIFO'?Number(b.cost*a.qty-a.cost*b.qty):method==='LOFO'?Number(a.cost*b.qty-b.cost*a.qty):a.date.localeCompare(b.date)||a.id.localeCompare(b.id))[0];
    // Every persistent equity lot holds exactly five shares, so a complete lot
    // disposal needs no allocation or implementation-compatible rounding rule.
    const saleId=prefix+'equity-sale',sellTerms:Partial<AccountingEvent>=method==='SPECIFIC'?{disposalMethod:'SPECIFIC',lotSelections:[{lotId:selected.id,quantity:'5'}]}:{disposalMethod:method};
    trade(saleId,'SELL','E','5',money(config.corrections?salePrice+100n:salePrice),start,sellTerms);
    if(config.corrections)emit(saleId+'-corrected','SELL',start,{instrumentId:'E',quantity:'5',price:money(salePrice),settlementDate:start,...sellTerms,supersedes:saleId,recordedAt:addDays(end,2)+'T12:00:00Z'});
    cash+=5n*salePrice;realized+=5n*salePrice-selected.cost;equityLots.splice(equityLots.indexOf(selected),1);
    for(let t=0;t<turnover;t++){
      const buy=10000n+BigInt((p+t+config.seed)%20)*5n,gain=BigInt(1+(p+t+config.seed)%5);
      trade(prefix+'t'+t+'b','BUY','T','5',money(buy),start);trade(prefix+'t'+t+'s','SELL','T','5',money(buy+gain),start,method==='SPECIFIC'?{disposalMethod:'SPECIFIC',lotSelections:[{lotId:prefix+'t'+t+'b',quantity:'5'}]}:{disposalMethod:method});cash+=5n*gain;realized+=5n*gain;
    }
    trade(prefix+'discount','BUY',ids.D,'1','98',start);cash-=9800n;
    emit(prefix+'future','FUTURES_OPEN',start,{instrumentId:ids.X,quantity:'1',price:'100',side:'LONG'});
    emit(prefix+'margin','FUTURES_MARGIN',start,{instrumentId:ids.X,amount:'50',direction:'POST'});cash-=5000n;
    emit(prefix+'option','OPTION_OPEN',start,{instrumentId:ids.O,quantity:'1',price:'2'});cash-=2000n;
    emit(prefix+'frn','FRN_SUBSCRIBE',start,{instrumentId:ids.N,quantity:'1'});emit(prefix+'frnfix','FRN_FIX',start,{instrumentId:ids.N,benchmarkRate:'0.0365'});cash-=10000n;
    emit(prefix+'forward','FORWARD_OPEN',start,{instrumentId:ids.V});emit(prefix+'repo','REPO_OPEN',start,{instrumentId:ids.R});cash-=100000n;
    emit(prefix+'swap','SWAP_OPEN',start,{instrumentId:ids.S});emit(prefix+'swapfix','SWAP_FIX',start,{instrumentId:ids.S,benchmarkRate:'0.073'});
    emit(prefix+'fxbuy','FX_SPOT',start,{payCurrency:'USD',payAmount:'120',receiveCurrency:'GBP',receiveAmount:'100',fxRates:{GBP:'1.2'}});emit(prefix+'fxsell','FX_SPOT',addDays(start,1),{payCurrency:'GBP',payAmount:'100',receiveCurrency:'USD',receiveAmount:'130',fxRates:{GBP:'1.3'}});cash+=1000n;realized+=1000n;
    emit(prefix+'distribution','FUND_DISTRIBUTION',addDays(start,5),{instrumentId:'F',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'0.1',payDate:addDays(start,20)});income+=1000n;fundCost-=100n;
    emit(prefix+'accrete','DISCOUNT_ACCRETION',mid,{instrumentId:ids.D});income+=100n;
    emit(prefix+'vm','FUTURES_MARK',mid,{instrumentId:ids.X,price:'101'});cash+=1000n;realized+=1000n;
    snapshot(mid,2*p+1,true,ids);
    emit(prefix+'paid','FUND_DISTRIBUTION_PAYMENT',addDays(start,20),{instrumentId:'F',declarationId:prefix+'distribution',confirmedGrossAmount:'11',election:{kind:'CASH'}});cash+=1100n;
    emit(prefix+'redeem','DISCOUNT_MATURITY',end,{instrumentId:ids.D});cash+=10000n;income+=100n;
    emit(prefix+'closefuture','FUTURES_CLOSE',end,{instrumentId:ids.X,price:'103'});cash+=2000n;realized+=2000n;
    emit(prefix+'release','FUTURES_MARGIN',end,{instrumentId:ids.X,amount:'50',direction:'RELEASE'});cash+=5000n;
    emit(prefix+'expire','OPTION_EXPIRE',end,{instrumentId:ids.O,underlyingPrice:'54'});cash+=4000n;realized+=2000n;
    emit(prefix+'frncoupon','FRN_COUPON',end,{instrumentId:ids.N,amount:'0.3'});emit(prefix+'frnredeem','FRN_REDEEM',end,{instrumentId:ids.N});cash+=10030n;income+=30n;
    emit(prefix+'deliver','FORWARD_DELIVER',end,{instrumentId:ids.V,fxRates:{GBP:'1.3'}});emit(prefix+'deliveredspot','FX_SPOT',end,{payCurrency:'GBP',payAmount:'100',receiveCurrency:'USD',receiveAmount:'130',fxRates:{GBP:'1.3'}});cash+=1000n;realized+=1000n;
    emit(prefix+'repoclose','REPO_CLOSE',end,{instrumentId:ids.R,amount:'1003'});cash+=100300n;income+=300n;
    emit(prefix+'swappay','SWAP_PAY',end,{instrumentId:ids.S,amount:'3'});emit(prefix+'swapclose','SWAP_SETTLE',end,{instrumentId:ids.S});cash+=300n;income+=300n;
    const buyPrice=marketPrices(config,end,2*p+2).equity-100n,buyId=prefix+'equity-rebuy';trade(buyId,'BUY','E','5',money(buyPrice),end);cash-=5n*buyPrice;equityLots.push({id:buyId,qty:5n,cost:5n*buyPrice,date:end});
    // End-of-day flows alternate funding and withdrawals; every flow date is a checkpoint.
    const flow=p%2===0?10000n:-5000n;emit(prefix+'flow',flow>0?'DEPOSIT':'WITHDRAWAL',end,{amount:money(flow>0?flow:-flow)});cash+=flow;contributed+=flow;
    snapshot(end,2*p+2,false);
  }
  const finalLots:ExpectedLot[]=[...equityLots.map(l=>({instrumentId:'E',id:l.id,quantity:l.qty.toString(),cost:money(l.cost)})),{instrumentId:'F',id:'F-open',quantity:'10',cost:money(fundCost)},{instrumentId:'B',id:'B-open',quantity:'1',cost:'100'}];
  return{instruments,events,checkpoints,expected,finalLots};
}
function decimal4(n:bigint){const s=n.toString().padStart(5,'0'),f=s.slice(-4).replace(/0+$/,'');return s.slice(0,-4)+(f?'.'+f:'')}
function returns(expected:ExpectedCheckpoint[]){let wealth=ratio(1n);const linked=Object.fromEntries(economicKeys.map(k=>[k,ratio(0n)])) as Record<typeof economicKeys[number],Ratio>;const periodReturns:string[]=[];
  for(let i=1;i<expected.length;i++){const open=expected[i-1],close=expected[i],base=cents(open.accounting.nav),flow=cents(close.contributedCapital)-cents(open.contributedCapital),pnl=cents(close.accounting.nav)-base-flow,rate=ratio(pnl,base);periodReturns.push(returnString(rate));let accounted=0n;
    for(const k of economicKeys){const change=cents(close.cumulativePnl[k])-cents(open.cumulativePnl[k]);accounted+=change;linked[k]=plus(linked[k],times(wealth,ratio(change,base)))}assert.equal(accounted,pnl,'independent fixture must reconcile');wealth=times(wealth,plus(ratio(1n),rate));}
  const total=plus(wealth,ratio(-1n)),units=Object.fromEntries(economicKeys.map(k=>[k,returnUnits(linked[k])])) as Record<typeof economicKeys[number],bigint>;
  units.rounding+=returnUnits(total)-Object.values(units).reduce((a,b)=>a+b,0n);
  return{timeWeightedReturn:returnString(total),periodReturns,linkedContributions:Object.fromEntries(economicKeys.map(k=>[k,returnText(units[k])]))};
}
export function generateHistoricalWorkload(config:HistoricalWorkloadConfig):HistoricalWorkload {
  const periods=config.periods??24,method=config.method??'FIFO',initialEquityLots=config.initialEquityLots??2;let turnover=config.turnover??1;
  if(!Number.isSafeInteger(config.seed)||config.seed<0||!['portfolios','breadth','turnover'].includes(config.shape)||!['FIFO','LIFO','HIFO','LOFO','SPECIFIC'].includes(method)||!Number.isSafeInteger(periods)||periods<1||periods>120||!Number.isSafeInteger(turnover)||turnover<0)throw new Error('Invalid historical workload configuration');
  if(!Number.isSafeInteger(initialEquityLots)||initialEquityLots<2||initialEquityLots>32)throw new Error('Initial equity lot count must be an integer from2to32');
  if(config.targetEvents!==undefined&&(!Number.isSafeInteger(config.targetEvents)||config.targetEvents<1||config.targetEvents>20000000))throw new Error('Invalid historical event target');
  if(config.heterogeneous&&config.shape==='turnover')throw new Error('Heterogeneous sleeves require portfolios or breadth shape');
  if(config.shape==='turnover'&&config.targetEvents)turnover=Math.max(turnover,Math.ceil((config.targetEvents/periods-39)/4));
  const profileTerms=config.heterogeneous?[2,8,16,32].map((lots,i)=>({initialEquityLots:lots,turnover:turnover+[0,1,3,7][i],method:(['FIFO','LIFO','HIFO','LOFO'] as const)[i]})):[{initialEquityLots,turnover,method}];
  const kernels=profileTerms.map(profile=>kernel({...config,initialEquityLots:profile.initialEquityLots},periods,profile.turnover,profile.method)),base=kernels[0];
  const averageEvents=kernels.reduce((n,k)=>n+k.events.length,0)/kernels.length;
  const units=config.units??(config.shape==='turnover'?1:Math.max(config.heterogeneous?4:1,Math.ceil((config.targetEvents??averageEvents)/averageEvents)));
  if(!Number.isSafeInteger(units)||units<1||units>100000||config.shape==='turnover'&&units!==1)throw new Error('Invalid historical workload units');
  const unitProfileIndices=Array.from({length:units},(_,u)=>u%kernels.length),counts=kernels.map((_,i)=>unitProfileIndices.filter(index=>index===i).length);
  const sleeveProfiles=config.heterogeneous?profileTerms.map((profile,i)=>({id:'sleeve-'+i,...profile,units:counts[i],eventsPerUnit:kernels[i].events.length,kernelSha256:createHash('sha256').update(JSON.stringify(kernels[i])).digest('hex')})):undefined;
  const allInstruments:Instrument[]=[],events:AccountingEvent[]=units===1?base.events:[],marks=base.checkpoints.map(m=>({date:m.date,prices:{} as Record<string,string>})),expected=base.expected.map((row,j)=>({date:row.date,accounting:Object.fromEntries(Object.keys(row.accounting).map(k=>[k,money(kernels.reduce((sum,profile,i)=>sum+cents(profile.expected[j].accounting[k])*BigInt(counts[i]),0n))])),contributedCapital:money(kernels.reduce((sum,profile,i)=>sum+cents(profile.expected[j].contributedCapital)*BigInt(counts[i]),0n)),cumulativePnl:Object.fromEntries(Object.keys(row.cumulativePnl).map(k=>[k,money(kernels.reduce((sum,profile,i)=>sum+cents(profile.expected[j].cumulativePnl[k])*BigInt(counts[i]),0n))]))}));
  const initialOpenLots=profileTerms.reduce((n,profile,i)=>n+counts[i]*(profile.initialEquityLots+2),0),maxOpenLots=initialOpenLots+2*units;
  const instrumentId=(id:string,u:number)=>config.shape==='breadth'?`u${u}:${id}`:id;
  for(let u=0;u<units;u++){
    const prefix=`u${u}:`,portfolioId=config.shape==='portfolios'?`P${u}`:'P',sleeve=kernels[unitProfileIndices[u]];
    if(u===0||config.shape==='breadth')for(const instrument of sleeve.instruments)allInstruments.push({...instrument,id:instrumentId(instrument.id,u),...(instrument.collateralInstrumentId?{collateralInstrumentId:instrumentId(instrument.collateralInstrumentId,u)}:{})});
    for(const e of sleeve.events){const fields={id:prefix+e.id,portfolioId,...(e.instrumentId?{instrumentId:instrumentId(e.instrumentId,u)}:{}),...(e.tradeId?{tradeId:prefix+e.tradeId}:{}),...(e.declarationId?{declarationId:prefix+e.declarationId}:{}),...(e.supersedes?{supersedes:prefix+e.supersedes}:{}),...(e.lotSelections?{lotSelections:e.lotSelections.map(l=>({...l,lotId:prefix+l.lotId}))}:{})};if(units===1)Object.assign(e,fields);else events.push({...e,...fields})}
    for(let j=0;j<marks.length;j++)for(const [id,price]of Object.entries(sleeve.checkpoints[j].prices))marks[j].prices[id.startsWith('FX:')?id:instrumentId(id,u)]=price;
  }
  // Stable ordering preserves each portfolio's end-of-day flows. Across portfolios
  // ordinary economic events must precede *all* flows for the API's explicit convention.
  events.sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate)||Number(b.type==='FUND_DISTRIBUTION')-Number(a.type==='FUND_DISTRIBUTION')||Number(a.type==='DEPOSIT'||a.type==='WITHDRAWAL')-Number(b.type==='DEPOSIT'||b.type==='WITHDRAWAL'));
  // Opening capital must precede trades, while later flows are end-of-day.
  const opening=marks[0].date;events.sort((a,b)=>a.effectiveDate===opening&&b.effectiveDate===opening?Number(b.type==='DEPOSIT')-Number(a.type==='DEPOSIT'):0);
  const computed=returns(expected);
  return{instruments:allInstruments,events,input:{flowTiming:'end-of-day',checkpoints:marks},options:{defaultDisposalMethod:method},expected:{checkpoints:expected,unitCheckpoints:base.expected,finalLots:base.finalLots,...computed,...(config.heterogeneous?{profiles:kernels.map(k=>({checkpoints:k.expected,finalLots:k.finalLots})),unitProfileIndices}:{})},metadata:{seed:config.seed,shape:config.shape,units,periods,turnover:config.heterogeneous?'MIXED':turnover,method:config.heterogeneous?'MIXED':method,initialEquityLots:config.heterogeneous?'MIXED':initialEquityLots,initialOpenLots,maxOpenLots,finalOpenLots:initialOpenLots,events:events.length,portfolios:config.shape==='portfolios'?units:1,instruments:allInstruments.length,checkpoints:marks.length,corrections:config.corrections?periods*units:0,startDate:opening,endDate:marks.at(-1)!.date,publicPrices:!!config.marketData,oracle:'Independent integer-cent state equations, explicit five-share lot elections, exact rational linked returns; no production arithmetic or report imports.',scope:['31-day controlled lifecycle windows; synthetic trades, contract terms and cash flows','Equity marks: latest prior raw public close rounded half-even to cents when supplied; otherwise synthetic','EUR marks: latest prior public USD/EUR rounded half-even to four decimals when supplied; 100 EUR per sleeve','Rates and derivative marks are controlled synthetic terms, not independent market valuations','Fixed-rate bond witness has zero coupon; FRN, repo and swap interest use ACT/365 exact finite-cent examples','No stale-price limit; latest-prior calendar observation explicitly carried through weekends','No claim of actual firm trading activity or custodial reconciliation'],...(config.heterogeneous?{heterogeneous:true as const,sleeveProfiles,unitProfileMapSha256:createHash('sha256').update(JSON.stringify(unitProfileIndices)).digest('hex')}:{})}};
}
export function validateHistoricalResult(workload:HistoricalWorkload,result:ReturnType<typeof ledgerHistory>):{status:'passed';checks:number}{
  let checks=0;const eq=(a:unknown,b:unknown,label:string)=>{assert.deepEqual(a,b,label);checks++};
  eq(result.snapshots.length,workload.expected.checkpoints.length,'snapshot count');eq(result.periods.length,workload.expected.checkpoints.length-1,'period count');eq(result.timeWeightedReturn,workload.expected.timeWeightedReturn,'independent TWR');eq(result.linkedContributions,workload.expected.linkedContributions,'independent linked attribution');
  for(let i=0;i<result.snapshots.length;i++){
    const actual=result.snapshots[i],expected=workload.expected.checkpoints[i];eq(actual.date,expected.date,'date');eq(actual.nav,expected.accounting.nav,'NAV');eq(actual.contributedCapital,expected.contributedCapital,'capital');eq(actual.cumulativePnl,expected.cumulativePnl,'cumulative components');eq(actual.portfolios.length,workload.metadata.portfolios,'portfolio count');eq(actual.portfolios.map(row=>row.portfolioId).sort(),(workload.metadata.shape==='portfolios'?Array.from({length:workload.metadata.units},(_,u)=>`P${u}`):['P']).sort(),'complete portfolio identities');
    for(const row of actual.portfolios){const per=workload.metadata.shape==='portfolios'?(workload.expected.profiles?workload.expected.profiles[workload.expected.unitProfileIndices![Number(row.portfolioId.slice(1))]].checkpoints[i]:workload.expected.unitCheckpoints[i]).accounting:expected.accounting;for(const [key,value]of Object.entries(per)){if(key==='collateral'&&row.collateral===undefined&&value==='0')continue;eq((row as unknown as Amounts)[key],value,`${actual.date}/${row.portfolioId}/${key}`)}}
    if(i){const period=result.periods[i-1],open=workload.expected.checkpoints[i-1],flow=cents(expected.contributedCapital)-cents(open.contributedCapital);eq(period.externalFlowAtEnd,money(flow),'flow');eq(period.pnl,money(cents(expected.accounting.nav)-cents(open.accounting.nav)-flow),'P&L');eq(period.periodReturn,workload.expected.periodReturns[i-1],'period return');for(const key of economicKeys)eq(period.pnlComponents[key],money(cents(expected.cumulativePnl[key])-cents(open.cumulativePnl[key])),'period '+key)}
  }return{status:'passed',checks};
}
export function validateHistoricalPositions(workload:HistoricalWorkload,states:Map<string,PortfolioState>):{status:'passed';checks:number}{
  let checks=0;const expectedByPortfolio=new Map<string,Map<string,ExpectedLot[]>>();
  for(let u=0;u<workload.metadata.units;u++){
    const portfolioId=workload.metadata.shape==='portfolios'?`P${u}`:'P';let byInstrument=expectedByPortfolio.get(portfolioId);if(!byInstrument){byInstrument=new Map();expectedByPortfolio.set(portfolioId,byInstrument)}
    for(const lot of workload.expected.profiles?workload.expected.profiles[workload.expected.unitProfileIndices![u]].finalLots:workload.expected.finalLots){const instrumentId=workload.metadata.shape==='breadth'?`u${u}:${lot.instrumentId}`:lot.instrumentId;const list=byInstrument.get(instrumentId)??[];list.push({...lot,instrumentId,id:`u${u}:${lot.id}`});byInstrument.set(instrumentId,list)}
  }
  assert.equal(states.size,expectedByPortfolio.size);checks++;
  for(const [portfolioId,expectedPositions]of expectedByPortfolio){const state=states.get(portfolioId);assert.ok(state);checks++;
    assert.equal(state.pendingTrades.size,0,'all settlements completed');checks++;
    for(const [id,position]of state.positions){const expectedLots=expectedPositions.get(id)??[],actual=position.lots.filter(l=>cents(l.quantity)!==0n).map(l=>({instrumentId:id,id:l.id,quantity:l.quantity,cost:l.cost})).sort((a,b)=>a.id.localeCompare(b.id));
      assert.deepEqual(actual,[...expectedLots].sort((a,b)=>a.id.localeCompare(b.id)),'complete remaining lot identity/basis for '+portfolioId+'/'+id);checks++;
      const quantity=expectedLots.reduce((n,l)=>n+BigInt(l.quantity),0n);assert.equal(position.quantity,quantity.toString(),'remaining security/contract quantity');checks++;
      if(position.term){assert.equal(position.term.closed,true,'no unfinished term contract');checks++}assert.equal(position.future,undefined,'no unfinished future');checks++;
      assert.equal(position.collateral??'0','0','released instrument margin');checks++;
    }
    for(const id of expectedPositions.keys()){assert.ok(state.positions.has(id));checks++}
  }
  return{status:'passed',checks};
}
