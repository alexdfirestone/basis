import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {AccountingEvent, Instrument} from '../core/types.js';
import type {LedgerHistoryInput} from '../reports/ledger-history.js';

/** Synthetic, independently calculated control books. This file must not import
 * production arithmetic, instrument modules, replay, valuation, or lot selection. */
export interface GlobalWorkloadConfig {seed:number;portfolios:number;instrumentsPerPortfolio:number;lotsPerInstrument:number;periods:number;sharedInstruments?:boolean}
type Amounts=Record<string,string>;
interface ExpectedSnapshot {date:string;nav:string;contributedCapital:string;portfolios:(Amounts&{portfolioId:string})[];cumulativePnl:Amounts}
interface ExpectedLot {portfolioId:string;instrumentId:string;lotId:string;remainingQuantity:string;remainingCleanCostBasis:string;localRemainingCleanCostBasis:string}
interface ExpectedPeriod {from:string;to:string;openingNav:string;closingNav:string;externalFlowAtEnd:string;pnl:string;periodReturn:string;pnlComponents:Amounts;returnContributions:Amounts}
export interface GlobalWorkload {
  version:1;config:GlobalWorkloadConfig;instruments:Instrument[];events:AccountingEvent[];input:LedgerHistoryInput;
  expected:{snapshots:ExpectedSnapshot[];periods:ExpectedPeriod[];timeWeightedReturn:string;linkedContributions:Amounts;finalLots:ExpectedLot[]};
  metadata:{seed:number;portfolios:number;instruments:number;events:number;openingLots:number;finalLots:number;checkpoints:number;currencies:string[];oracle:string;scope:string[]};
}
const currencies=['EUR','GBP','JPY'] as const;
const fxBase={EUR:10000n,GBP:20000n,JPY:100n};
const denomination=(currency:typeof currencies[number])=>currency==='JPY'?100n:1n;
const text=(n:bigint,places=2)=>{const negative=n<0n,digits=(negative?-n:n).toString().padStart(places+1,'0'),fraction=digits.slice(-places).replace(/0+$/,'');return(negative?'-':'')+digits.slice(0,-places)+(fraction?'.'+fraction:'')};
const cents=(value:string)=>{assert.match(value,/^-?\d+(?:\.\d{1,2})?$/);const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');return(negative?-1n:1n)*BigInt(whole+fraction.padEnd(2,'0'))};
const base=(local:bigint,fx:bigint)=>{assert.equal(local*fx%10000n,0n,'Fixture must have exact USD cents');return local*fx/10000n};
function fraction48(numerator:bigint,denominator:bigint):string {
  assert.ok(denominator>0n);const negative=numerator<0n,n=(negative?-numerator:numerator)*10n**48n;
  let q=n/denominator;const r=n%denominator;if(r*2n>denominator||r*2n===denominator&&q%2n!==0n)q++;
  return text(negative?-q:q,48);
}
const units48=(value:string)=>{const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');return(negative?-1n:1n)*BigInt(whole+fraction.padEnd(48,'0'))};
const economicKeys=['realized','unrealized','recognizedIncome','netAccruedIncome','fees','rounding'] as const;
function contributions(values:Amounts,denominator:bigint,total:string):Amounts {
  const result=Object.fromEntries(economicKeys.map(key=>[key,fraction48(cents(values[key]),denominator)]));
  result.rounding=text(units48(result.rounding)+units48(total)-Object.values(result).reduce((sum,value)=>sum+units48(value),0n),48);return result;
}
function dates(count:number):string[] {const result:string[]=[];let day=Date.parse('2024-01-02');while(result.length<count){const date=new Date(day);if(date.getUTCDay()!==0&&date.getUTCDay()!==6)result.push(date.toISOString().slice(0,10));day+=86400000}return result}
function markRate(currency:typeof currencies[number],seed:number,period:number):bigint {return fxBase[currency]+BigInt((seed+period*3)%9-4)*(currency==='JPY'?1n:100n)}
function price(currency:typeof currencies[number],seed:number,instrument:number,period:number):bigint {return BigInt(100+(seed+instrument*7+period*3)%21)*100n*denomination(currency)}
interface Lot {id:string;localCost:bigint}
interface Position {id:string;currency:typeof currencies[number];bond:boolean;index:number;lots:Lot[];realized:bigint;income:bigint}
interface Book {id:string;cash:Map<typeof currencies[number],bigint>;capital:bigint;positions:Position[]}

export function generateGlobalWorkload(config:GlobalWorkloadConfig):GlobalWorkload {
  for(const [name,value]of Object.entries(config))if(name!=='sharedInstruments')assert.ok(Number.isSafeInteger(value)&&value>=0,`Invalid ${name}`);
  assert.ok(config.portfolios>=1&&config.portfolios<=512&&config.instrumentsPerPortfolio>=1&&config.instrumentsPerPortfolio<=1024);
  assert.ok(config.lotsPerInstrument>=1&&config.lotsPerInstrument<=256&&config.periods>=2&&config.periods<=1000);
  assert.ok(config.portfolios*config.instrumentsPerPortfolio*(config.periods+config.lotsPerInstrument)<=2_000_000,'Fixture budget exceeded');
  const checkpoints=dates(config.periods+1),events:AccountingEvent[]=[],instruments:Instrument[]=[],books:Book[]=[],snapshots:ExpectedSnapshot[]=[],input:LedgerHistoryInput={flowTiming:'end-of-day',checkpoints:[]};
  const instrumentIds=new Set<string>();
  const emit=(book:Book,id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={})=>{events.push({id:`${book.id}:${id}`,portfolioId:book.id,type,effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields});return `${book.id}:${id}`};
  const trade=(book:Book,position:Position,id:string,type:'BUY'|'SELL',localPrice:bigint,date:string)=>{
    const tradeId=emit(book,id,type,date,{instrumentId:position.id,quantity:'10',price:text(localPrice),fxRate:text(fxBase[position.currency],4),settlementDate:date,...(type==='SELL'?{disposalMethod:'FIFO' as const}:{})});
    emit(book,id+'-settle','SETTLE',date,{tradeId,fxRate:text(fxBase[position.currency],4)});
    book.cash.set(position.currency,book.cash.get(position.currency)!+(type==='BUY'?-1n:1n)*localPrice*10n);return tradeId;
  };
  for(let p=0;p<config.portfolios;p++) {
    const book:Book={id:`P${p}`,cash:new Map(),capital:0n,positions:[]};books.push(book);
    for(const currency of currencies) {
      // The independently declared reserve exceeds all purchases and the
      // worst possible cumulative loss across the requested turnover horizon.
      const reserve=BigInt(config.instrumentsPerPortfolio)*BigInt(config.lotsPerInstrument*2000+config.periods*300+10000)*100n*denomination(currency);
      book.cash.set(currency,reserve);book.capital+=base(reserve,fxBase[currency]);
      emit(book,'opening-'+currency,'DEPOSIT',checkpoints[0],{amount:text(reserve),currency,fxRate:text(fxBase[currency],4)});
    }
    for(let i=0;i<config.instrumentsPerPortfolio;i++) {
      const currency=currencies[i%currencies.length],id=(config.sharedInstruments?'shared':book.id)+`:I${i}`,bond=i%2===1;
      if(!instrumentIds.has(id)){instrumentIds.add(id);instruments.push({id,name:`Synthetic ${currency} ${bond?'zero-coupon bond':'equity'} ${i}`,assetClass:bond?'bond':'equity',currency:currency as Instrument['currency'],...(bond?{faceValue:'100',couponRate:'0',couponFrequency:1,issueDate:'2020-01-02',maturityDate:'2035-01-02',dayCount:'ACT/365' as const}:{})})}
      const position:Position={id,currency,bond,index:i,lots:[],realized:0n,income:0n};book.positions.push(position);
      for(let l=0;l<config.lotsPerInstrument;l++){const localPrice=price(currency,config.seed+l,i,0),id=trade(book,position,`I${i}:open-${l}`,'BUY',localPrice,checkpoints[0]);position.lots.push({id,localCost:localPrice*10n})}
    }
  }
  function snapshot(period:number) {
    const date=checkpoints[period],prices:Record<string,string>=Object.fromEntries(currencies.map(currency=>['FX:'+currency,text(markRate(currency,config.seed,period),4)]));
    const rows:ExpectedSnapshot['portfolios']=[];let totalNav=0n,totalCapital=0n,totalRealized=0n,totalIncome=0n,totalUnrealized=0n;
    for(const book of books) {
      let cash=0n,cashBasis=0n,cost=0n,market=0n,realized=0n,income=0n;
      for(const [currency,amount]of book.cash){assert.ok(amount>0n);cash+=base(amount,markRate(currency,config.seed,period));cashBasis+=base(amount,fxBase[currency])}
      for(const position of book.positions){const localPrice=price(position.currency,config.seed,position.index,period);prices[position.id]=text(localPrice);market+=base(localPrice*10n*BigInt(position.lots.length),markRate(position.currency,config.seed,period));cost+=position.lots.reduce((n,lot)=>n+base(lot.localCost,fxBase[position.currency]),0n);realized+=position.realized;income+=position.income}
      const terminal=period===config.periods&&book.id==='P0'?10000n:0n,nav=cash+market+terminal,unrealized=market-cost+cash-cashBasis;
      rows.push({portfolioId:book.id,cash:text(cash+terminal),baseCash:text(terminal),foreignCashValue:text(cash),foreignCashBasis:text(cashBasis),foreignCashUnrealized:text(cash-cashBasis),receivable:'0',payable:'0',marketValue:text(market),accruedIncome:'0',costBasis:text(cost),unrealizedPnl:text(unrealized),realizedPnl:text(realized),income:text(income),fees:'0',nav:text(nav)});
      totalNav+=nav;totalCapital+=book.capital+terminal;totalRealized+=realized;totalIncome+=income;totalUnrealized+=unrealized;
    }
    snapshots.push({date,nav:text(totalNav),contributedCapital:text(totalCapital),portfolios:rows,cumulativePnl:{realized:text(totalRealized),unrealized:text(totalUnrealized),recognizedIncome:text(totalIncome),netAccruedIncome:'0',fees:'0',rounding:'0'}});input.checkpoints.push({date,prices});
  }
  snapshot(0);
  for(let period=1;period<=config.periods;period++) {
    for(const book of books)for(const position of book.positions) {
      const localPrice=price(position.currency,config.seed,position.index,period),old=position.lots.shift()!;
      trade(book,position,`I${position.index}:sale-${period}`,'SELL',localPrice,checkpoints[period]);position.realized+=base(localPrice*10n-old.localCost,fxBase[position.currency]);
      const id=trade(book,position,`I${position.index}:buy-${period}`,'BUY',localPrice,checkpoints[period]);position.lots.push({id,localCost:localPrice*10n});
      if(!position.bond&&period%3===0) {
        const amount=BigInt(position.lots.length)*10n*100n*denomination(position.currency);
        emit(book,`I${position.index}:dividend-${period}`,'DIVIDEND',checkpoints[period],{instrumentId:position.id,amount:text(amount),fxRate:text(fxBase[position.currency],4)});
        book.cash.set(position.currency,book.cash.get(position.currency)!+amount);position.income+=base(amount,fxBase[position.currency]);
      }
    }
    if(period===config.periods)emit(books[0],'terminal-flow','DEPOSIT',checkpoints[period],{amount:'100'});
    snapshot(period);
  }
  const opening=cents(snapshots[0].nav),periods=snapshots.slice(1).map((close,index)=>{
    const open=snapshots[index],flow=cents(close.contributedCapital)-cents(open.contributedCapital),pnl=cents(close.nav)-cents(open.nav)-flow;
    const components=Object.fromEntries(economicKeys.map(key=>[key,text(cents(close.cumulativePnl[key])-cents(open.cumulativePnl[key]))])),periodReturn=fraction48(pnl,cents(open.nav));
    assert.equal(Object.values(components).reduce((sum,value)=>sum+cents(value),0n),pnl,'Independent P&L equation');
    return{from:open.date,to:close.date,openingNav:open.nav,closingNav:close.nav,externalFlowAtEnd:text(flow),pnl:text(pnl),periodReturn,pnlComponents:components,returnContributions:contributions(components,cents(open.nav),periodReturn)};
  });
  const last=snapshots.at(-1)!,first=snapshots[0],twr=fraction48(cents(last.nav)-cents(first.nav)-10000n,opening),deltas=Object.fromEntries(economicKeys.map(key=>[key,text(cents(last.cumulativePnl[key])-cents(first.cumulativePnl[key]))]));
  const finalLots=books.flatMap(book=>book.positions.flatMap(position=>position.lots.map(lot=>({portfolioId:book.id,instrumentId:position.id,lotId:lot.id,remainingQuantity:'10',remainingCleanCostBasis:text(base(lot.localCost,fxBase[position.currency])),localRemainingCleanCostBasis:text(lot.localCost)}))));
  return{version:1,config:{...config},instruments,events,input,expected:{snapshots,periods,timeWeightedReturn:twr,linkedContributions:contributions(deltas,opening,twr),finalLots},metadata:{seed:config.seed,portfolios:config.portfolios,instruments:instruments.length,events:events.length,openingLots:config.portfolios*config.instrumentsPerPortfolio*config.lotsPerInstrument,finalLots:finalLots.length,checkpoints:checkpoints.length,currencies:[...currencies],oracle:'Independent BigInt exact-cent equations and half-even rational returns; no production numeric, valuation, replay, or lot-selection imports.',scope:['Entirely synthetic securities, trades, marks and FX; not observed custodian books.','EUR/GBP/JPY equities and zero-coupon fixed-rate bonds; ten-unit full FIFO lot turnover; same-day explicit settlements.','Transaction FX is constant within a currency; closing FX varies independently. No fees, fractional local cash, nonzero accrued interest, or calendar holiday claims.','Opening foreign cash reserve is explicit; only later external flow is terminal USD100.','Independent expected cash, NAV, basis, cumulative economic P&L, period returns, linked attribution, and every final lot identity/quantity/local+USD cost. Complete serialized parity covers other output fields.']}};
}

export function globalWorkloadHash(workload:GlobalWorkload):string {return createHash('sha256').update(JSON.stringify(workload)).digest('hex')}
export function globalCorrection(workload:GlobalWorkload):{event:AccountingEvent;expected:GlobalWorkload} {
  const target=workload.events.find(event=>event.id==='P0:terminal-flow')!;assert.ok(target);
  const event:AccountingEvent={...target,id:target.id+'-correction',supersedes:target.id,amount:'125',recordedAt:new Date(Date.parse(target.recordedAt)+86400000).toISOString()};
  const expected=structuredClone(workload);expected.events.push(event);expected.metadata.events++;
  const last=expected.expected.snapshots.at(-1)!,portfolio=last.portfolios.find(row=>row.portfolioId==='P0')!;
  for(const key of ['nav','contributedCapital'] as const)last[key]=text(cents(last[key])+2500n);
  for(const key of ['nav','cash','baseCash'])portfolio[key]=text(cents(portfolio[key])+2500n);
  const period=expected.expected.periods.at(-1)!;for(const key of ['closingNav','externalFlowAtEnd'] as const)period[key]=text(cents(period[key])+2500n);
  return{event,expected};
}
export function checkGlobalHistory(workload:GlobalWorkload,result:unknown):{status:'passed';assertions:number} {
  const actual=result as {snapshots:ExpectedSnapshot[];periods:Record<string,unknown>[];timeWeightedReturn:string;linkedContributions:Amounts};let assertions=0;
  const eq=(a:unknown,b:unknown,label:string)=>{assert.deepEqual(a,b,label);assertions++};
  eq(actual.snapshots.length,workload.expected.snapshots.length,'checkpoint count');eq(actual.periods.length,workload.expected.periods.length,'period count');
  eq(actual.timeWeightedReturn,workload.expected.timeWeightedReturn,'independent TWR');eq(actual.linkedContributions,workload.expected.linkedContributions,'independent linked attribution');
  for(const [i,expected]of workload.expected.snapshots.entries()) {
    const row=actual.snapshots[i];for(const key of ['date','nav','contributedCapital','cumulativePnl'] as const)eq(row[key],expected[key],`${expected.date}/${key}`);
    eq(row.portfolios.map(p=>p.portfolioId).sort(),expected.portfolios.map(p=>p.portfolioId).sort(),'complete portfolio IDs');
    for(const book of expected.portfolios){const found=row.portfolios.find(p=>p.portfolioId===book.portfolioId)!;for(const [key,value]of Object.entries(book))eq(found[key],value,`${expected.date}/${book.portfolioId}/${key}`)}
    if(i)for(const [key,value]of Object.entries(workload.expected.periods[i-1]))eq(actual.periods[i-1][key],value,`${expected.date}/${key}`);
  }
  return{status:'passed',assertions};
}
export function checkGlobalLots(workload:GlobalWorkload,rows:unknown):{status:'passed';assertions:number} {
  assert.ok(Array.isArray(rows));assert.equal(rows.length,workload.expected.finalLots.length,'complete final lot count');
  const keyed=new Map(rows.map(row=>[JSON.stringify([row.portfolioId,row.instrumentId,row.lotId]),row]));assert.equal(keyed.size,rows.length,'unique final lot identities');let assertions=2;
  for(const expected of workload.expected.finalLots){const actual=keyed.get(JSON.stringify([expected.portfolioId,expected.instrumentId,expected.lotId]));assert.ok(actual,'missing '+expected.lotId);assertions++;for(const [key,value]of Object.entries(expected)){assert.equal(actual[key],value,`${expected.lotId}/${key}`);assertions++}}
  return{status:'passed',assertions};
}
