import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AccountingEvent, Instrument, LotSelection } from '../core/types.js';
import { loadSeed } from './seed.js';
import { seededRandom } from './generator.js';
import { resolveWorkload, WORKLOAD_PROFILES, type WorkloadConfig } from './workload-profiles.js';
export * from './workload-profiles.js';

export interface BuiltWorkload {
  config: WorkloadConfig; instruments: Instrument[]; prices: Record<string,string>;
  asOf: string; events: Iterable<AccountingEvent>; notes: string[]; seedPath: string; openingTrades: number;
}
const DAY = 86400000, Q = 10000, M = 10n ** 18n;
const iso = (time: number) => new Date(time).toISOString().slice(0,10);
const stamp = (date: string) => `${date}T00:00:00.000Z`;
const pad = (n: number) => String(n).padStart(2,'0');
function nextWeekday(date: string): string { let time = Date.parse(date); do { time += DAY; } while ([0,6].includes(new Date(time).getUTCDay())); return iso(time); }
function quantity(units: number): string { const whole = Math.floor(units/Q), part = String(units%Q).padStart(4,'0').replace(/0+$/,''); return `${whole}${part ? `.${part}` : ''}`; }
function money(units: bigint): string { const sign = units < 0n ? '-' : '', absolute = units < 0n ? -units : units; const fraction = String(absolute%M).padStart(18,'0').replace(/0+$/,''); return `${sign}${absolute/M}${fraction ? `.${fraction}` : ''}`; }
function halfEven(numerator: bigint, denominator: bigint): bigint { const whole = numerator/denominator, residual = numerator%denominator; return whole + (residual*2n > denominator || residual*2n === denominator && whole%2n !== 0n ? 1n : 0n); }
function locateSeed(relative: string): string {
  if (existsSync(relative)) return relative;
  for (const prefix of ['../../','../../../']) { const path = fileURLToPath(new URL(prefix+relative, import.meta.url)); if (existsSync(path)) return path; }
  throw new Error(`Missing workload seed ${relative}`);
}
interface ShadowLot { id: string; units: number }
interface ShadowPosition { units: number; lots?: ShadowLot[]; head?: number }
interface Pending { event: AccountingEvent; delta: bigint }

/** Deterministic synthetic books shaped by public holdings, not reconstructed firm trade histories.
 * No accounting engine or instrument valuation module is used to choose events or sale quantities.
 */
export function buildWorkload(supplied: WorkloadConfig): BuiltWorkload {
  const config = resolveWorkload(supplied.shape, supplied.size, {
    seed: supplied.seed, transactions: supplied.transactions, portfolios: supplied.portfolios,
    instruments: supplied.instruments, holdingsPerPortfolio: supplied.holdingsPerPortfolio, method: supplied.method,
  });
  if (supplied.startDate !== config.startDate || supplied.asOf !== config.asOf) throw new Error('Workload date boundaries must match the selected profile');
  const profile = WORKLOAD_PROFILES[config.shape], seedPath = locateSeed(profile.seedFile), seed = loadSeed(seedPath);
  const bondCount = Math.round(config.instruments * profile.bondFraction), equityCount = config.instruments-bondCount;
  const instruments: Instrument[] = Array.from({length:config.instruments},(_, index) => {
    if (index < equityCount) return { id:`E${index}`,assetClass:'equity',currency:'USD',name:`${seed.holdings[index%seed.holdings.length].name} / synthetic model ${Math.floor(index/seed.holdings.length)}` };
    const b=index-equityCount, month=b%6+1, day=Math.floor(b/6)%2 ? 15 : 1;
    return {id:`B${index}`,assetClass:'bond',currency:'USD',name:`Synthetic ladder bond ${b}`,faceValue:'100',couponRate:(.025+(b%5)*.01).toFixed(3),couponFrequency:2,issueDate:`2019-${pad(month)}-${pad(day)}`,maturityDate:`${2032+b%8}-${pad(month)}-${pad(day)}`,dayCount:b%2?'ACT/365':'30/360'};
  });
  const prices=Object.fromEntries(instruments.map((instrument,index)=>[instrument.id,(instrument.assetClass==='bond'?98+index%6:20+index%480).toFixed(4)]));
  const schedules = instruments.map(instrument => {
    if (instrument.assetClass !== 'bond') return [];
    const month=Number(instrument.issueDate!.slice(5,7)), day=Number(instrument.issueDate!.slice(8,10)); const dates:string[]=[];
    for(let year=2019;year<=2026;year++) for(const m of [month,month+6]) dates.push(`${year}-${pad(m)}-${pad(day)}`);
    return dates;
  });
  const couponInstruments = new Map<string,Set<number>>();
  for(let index=equityCount;index<instruments.length;index++)for(const date of schedules[index])if(date>=config.startDate&&date<=config.asOf){const eligible=couponInstruments.get(date)??new Set<number>();eligible.add(index);couponInstruments.set(date,eligible);}
  const safeToTrade=(index:number,date:string,settlementDate:string)=>!schedules[index].some(coupon=>coupon>=date&&coupon<=settlementDate);
  const allDates:string[]=[];
  for(let time=Date.parse(config.startDate);time<=Date.parse(config.asOf);time+=DAY)allDates.push(iso(time));
  const tradeDates=allDates.filter(date=>![0,6].includes(new Date(date).getUTCDay())&&(config.shape==='quarter-end-burst'||nextWeekday(date)<=config.asOf));
  const tradeDateSet=new Set(tradeDates);
  // Model overlap is controlled separately from portfolio activity. Preserve both asset types in mixed books.
  const books=Array.from({length:config.portfolios},(_,p)=>{
    const target=config.shape==='broad-index'||config.shape==='deep-tax-lots'?config.holdingsPerPortfolio:Math.max(1,Math.floor(config.holdingsPerPortfolio*(.55+.45*((p*37%101)/100))));
    const book:number[]=[];const used=new Set<number>();
    const desiredBonds=equityCount===0?target:bondCount===0?0:Math.max(target>=2?1:0,Math.round(target*profile.bondFraction));
    const addClass=(start:number,count:number,wanted:number)=>{
      const common=Math.ceil(wanted*(config.shape==='sma-many-accounts'?.9:config.shape==='broad-index'?1:.65));
      for(let k=0;k<wanted;k++){
        const modelOffset=config.shape==='broad-index'?(p%Math.ceil(count/wanted))*wanted:0;
        let id=start+(modelOffset+(k<common?k:(p*31+k)))%count;
        while(used.has(id))id=start+(id-start+1)%count;
        used.add(id);book.push(id);
      }
    };
    if(target-desiredBonds)addClass(0,equityCount,target-desiredBonds);
    if(desiredBonds)addClass(equityCount,bondCount,desiredBonds);
    return book;
  });
  const weights=books.map(book=>book.map(index=>index<equityCount?seed.holdings[index%seed.holdings.length].weight:1/Math.max(1,bondCount)));
  const totals=weights.map(weight=>weight.reduce((a,b)=>a+b,0));
  const openingScale=Math.max(1,config.transactions/(config.portfolios*config.holdingsPerPortfolio)*(config.shape==='sma-many-accounts'?.05:config.shape==='deep-tax-lots'?.01:config.shape==='broad-index'||config.shape==='high-turnover'?.1:1));
  const initialUnits=(p:number,local:number)=>{
    const scale=config.shape==='sma-many-accounts'?.15+((p*17)%97)/40:1+(p%7)/4;
    const raw=50*books[p].length*weights[p][local]/totals[p]*scale*openingScale;
    return config.shape==='sma-many-accounts'?Math.max(1,Math.round(raw*Q)):Math.max(1,Math.round(raw))*Q;
  };
  const cashBuffers=books.map((book,p)=>{
    const notional=book.reduce((value,index,local)=>value+BigInt(initialUnits(p,local))*BigInt(Math.round(Number(prices[instruments[index].id])*10000))*M/100000000n,0n);
    return notional/10n+500n*M;
  });
  const initialCapital=books.map((book,p)=>book.reduce((value,index,local)=>value+BigInt(initialUnits(p,local))*BigInt(Math.round(Number(prices[instruments[index].id])*10000))*M/100000000n,0n)+cashBuffers[p]*2n);
  const openingCount=books.reduce((sum,book)=>sum+book.length,0);
  // Opening acquisitions occupy a distinct early window; all remaining volume uses the shape's calendar weights.
  const openingEnd=Math.min(20,Math.max(1,Math.floor(tradeDates.length*.15))), openingDays=tradeDates.slice(0,openingEnd);
  const remaining=config.transactions-openingCount;
  const ongoingDays=tradeDates.slice(openingEnd);
  const dateWeights=ongoingDays.map(date=>{
    const month=Number(date.slice(5,7)),day=Number(date.slice(8,10));
    if(config.shape==='quarter-end-burst')return month===12&&day>=22?120:1;
    if(config.shape==='broad-index')return month%3===0&&day>=25?50:1;
    if(config.shape==='sma-many-accounts')return day>=25?5:1;
    return 1;
  });
  const totalDateWeight=dateWeights.reduce((a,b)=>a+b,0), dayCounts=new Map<string,number>();
  let cumulative=0,assigned=0;
  for(let i=0;i<ongoingDays.length;i++){cumulative+=dateWeights[i];const next=Math.floor(remaining*cumulative/totalDateWeight);dayCounts.set(ongoingDays[i],next-assigned);assigned=next;}
  if(!ongoingDays.length&&remaining)throw new Error('No dates remain for ongoing trading');

  const events:Iterable<AccountingEvent>={*[Symbol.iterator](){
    const rng=seededRandom(config.seed), positions=books.map(()=>new Map<number,ShadowPosition>()),cash=[...initialCapital],pending=new Map<string,Pending[]>(),dailyCounts=new Map(dayCounts);
    let serial=0,openingPortfolio=0,openingLocal=0,openingsDone=0,postTrade=0,roundtrip:{p:number;index:number;units:number}|undefined;
    const base=(id:string,p:number,type:AccountingEvent['type'],date:string):AccountingEvent=>({id,portfolioId:`P${p}`,type,effectiveDate:date,recordedAt:stamp(date)});
    const amountEvent=(id:string,p:number,type:'DEPOSIT'|'WITHDRAWAL',date:string,amount:bigint)=>({...base(id,p,type,date),amount:money(amount)});
    for(let p=0;p<config.portfolios;p++)yield amountEvent(`fund-${p}`,p,'DEPOSIT',config.startDate,initialCapital[p]);
    function invoice(index:number,units:number,priceTicks:number,settlement:string):bigint{
      let value=BigInt(units)*BigInt(priceTicks)*M/100000000n;
      const instrument=instruments[index];
      if(instrument.assetClass==='bond'){
        const previous=schedules[index].filter(date=>date<=settlement).at(-1)!;
        const a=new Date(previous),b=new Date(settlement);
        const days=instrument.dayCount==='ACT/365'?(Date.parse(settlement)-Date.parse(previous))/DAY:360*(b.getUTCFullYear()-a.getUTCFullYear())+30*(b.getUTCMonth()-a.getUTCMonth())+b.getUTCDate()-a.getUTCDate();
        value+=halfEven(BigInt(units)*100n*BigInt(Math.round(Number(instrument.couponRate)*1000000))*BigInt(days)*M,BigInt(Q)*1000000n*BigInt(instrument.dayCount==='ACT/365'?365:360));
      }
      return value;
    }
    function* trade(p:number,index:number,date:string,buy:boolean,units:number):Generator<AccountingEvent>{
      const instrument=instruments[index],settlementDate=nextWeekday(date),id=`trade-${serial++}`;
      if(!safeToTrade(index,date,settlementDate))throw new Error('Generator attempted an unsupported coupon entitlement interval');
      const position=positions[p].get(index)??{units:0,...(config.method==='SPECIFIC'?{lots:[],head:0}:{})};
      if(!buy&&units>position.units)throw new Error('Generator attempted a short sale');
      const phase=(Date.parse(date)-Date.parse(config.startDate))/DAY;
      const priceTicks=Math.max(1,Math.round(Number(prices[instrument.id])*10000*(1+.025*Math.sin(phase/29+index)+.01*(rng()-.5))));
      const fee=config.shape==='sma-many-accounts'?0n:10000000000000000n;
      const principalAndAccrued=invoice(index,units,priceTicks,settlementDate);
      const event:AccountingEvent={...base(id,p,buy?'BUY':'SELL',date),instrumentId:instrument.id,quantity:quantity(units),price:(priceTicks/10000).toFixed(4),fee:money(fee),settlementDate};
      if(config.method==='SPECIFIC'){
        if(buy)position.lots!.push({id,units});
        else{
          let need=units;const selections:LotSelection[]=[];
          for(let i=position.head!;need>0;i++){const lot=position.lots![i],take=Math.min(need,lot.units);if(take){selections.push({lotId:lot.id,quantity:quantity(take)});lot.units-=take;need-=take;}}
          while(position.head!<position.lots!.length&&!position.lots![position.head!].units)position.head!++;
          event.disposalMethod='SPECIFIC';event.lotSelections=selections;
        }
      }
      position.units+=buy?units:-units;positions[p].set(index,position);
      const settlement={event:{...base(`settle-${id}`,p,'SETTLE',settlementDate),tradeId:id},delta:buy?-principalAndAccrued-fee:principalAndAccrued-fee};
      if(settlementDate<=config.asOf){const queue=pending.get(settlementDate)??[];queue.push(settlement);pending.set(settlementDate,queue);}
      yield event;
    }
    const choosePortfolio=()=>rng()<.8?Math.floor(rng()*Math.max(1,Math.ceil(config.portfolios*.2))):Math.floor(rng()*config.portfolios);
    const chooseLocal=(p:number)=>{
      if(config.shape==='broad-index'||config.shape==='sma-many-accounts'||profile.bondFraction===1)return Math.floor(rng()*books[p].length);
      let sample=rng()*totals[p];for(let local=0;local<books[p].length;local++){sample-=weights[p][local];if(sample<=0)return local;}return books[p].length-1;
    };
    function candidate(p:number,date:string,wantSale:boolean):number|undefined{
      const start=chooseLocal(p),book=books[p],settlement=nextWeekday(date);
      for(let offset=0;offset<book.length;offset++){const index=book[(start+offset)%book.length];if(safeToTrade(index,date,settlement)&&(!wantSale||(positions[p].get(index)?.units??0)>0))return index;}
      return undefined;
    }
    for(const date of allDates){
      // Cash-buffer top-ups are explicit subscriptions, never hidden negative-cash exceptions.
      for(const item of pending.get(date)??[]){const p=Number(item.event.portfolioId.slice(1));if(cash[p]+item.delta<0n){const amount=-(cash[p]+item.delta)+cashBuffers[p];cash[p]+=amount;yield amountEvent(`liquidity-${item.event.id}`,p,'DEPOSIT',date,amount);}cash[p]+=item.delta;yield item.event;}
      pending.delete(date);
      const day=Number(date.slice(8,10)),month=Number(date.slice(5,7));
      if(profile.monthlyFlows&&day===20){for(let p=0;p<config.portfolios;p++){const withdraw=(p+month)%3===0,amount=cashBuffers[p]/BigInt(withdraw?6:4);if(withdraw&&cash[p]<amount)continue;cash[p]+=withdraw?-amount:amount;yield amountEvent(`flow-${p}-${date}`,p,withdraw?'WITHDRAWAL':'DEPOSIT',date,amount);}}
      const couponSet=couponInstruments.get(date),dividendDate=profile.quarterlyDividends&&month%3===0&&day===28;
      if(couponSet||dividendDate)for(let p=0;p<config.portfolios;p++)for(const [index,position]of positions[p]){
        if(!position.units)continue;
        const instrument=instruments[index],coupon=couponSet?.has(index)??false,dividend=instrument.assetClass==='equity'&&dividendDate;
        if(!coupon&&!dividend)continue;
        const amount=coupon?halfEven(BigInt(position.units)*100n*BigInt(Math.round(Number(instrument.couponRate)*1000000))*M,BigInt(Q)*1000000n*2n):BigInt(position.units)*BigInt(2+index%7)*M/(BigInt(Q)*100n);
        cash[p]+=amount;
        yield {...base(`${coupon?'coupon':'dividend'}-${p}-${index}-${date}`,p,coupon?'COUPON':'DIVIDEND',date),instrumentId:instrument.id,amount:money(amount)};
      }
      if(!tradeDateSet.has(date))continue;
      const dayIndex=openingDays.indexOf(date);
      const plannedOpenings=dayIndex>=0?Math.floor(openingCount*(dayIndex+1)/openingDays.length):date>openingDays.at(-1)!?openingCount:0;
      while(openingsDone<plannedOpenings){
        const index=books[openingPortfolio][openingLocal];
        if(!safeToTrade(index,date,nextWeekday(date)))break;
        yield*trade(openingPortfolio,index,date,true,initialUnits(openingPortfolio,openingLocal));
        openingsDone++;openingLocal++;if(openingLocal===books[openingPortfolio].length){openingPortfolio++;openingLocal=0;}
      }
      let count=dailyCounts.get(date)??0;
      // A delayed opening book must finish before ongoing selections; carry traffic forward on rare blocked bond days.
      if(openingsDone<openingCount&&count){const next=nextWeekday(date);dailyCounts.set(next,(dailyCounts.get(next)??0)+count);count=0;}
      for(let n=0;n<count;n++){
        if(config.shape==='high-turnover'&&postTrade%2===1&&roundtrip){yield*trade(roundtrip.p,roundtrip.index,date,false,roundtrip.units);postTrade++;continue;}
        let p=choosePortfolio(),sell=config.shape==='high-turnover'?false:rng()<profile.saleProbability;
        let index=candidate(p,date,sell);
        if(index===undefined&&sell){sell=false;index=candidate(p,date,false);}
        if(index===undefined){for(let shift=1;shift<config.portfolios;shift++){const other=(p+shift)%config.portfolios;const found=candidate(other,date,sell);if(found!==undefined){p=other;index=found;break;}}}
        if(index===undefined){const next=nextWeekday(date);if(next>config.asOf)throw new Error('No supported final trade date');dailyCounts.set(next,(dailyCounts.get(next)??0)+(count-n));break;}
        const held=positions[p].get(index)?.units??0;
        let units=config.shape==='deep-tax-lots'?(1+Math.floor(rng()*3))*Q:config.shape==='broad-index'?(1+Math.floor(rng()*5))*Q:config.shape==='sma-many-accounts'?1+Math.floor(rng()*5*Q):(1+Math.floor(rng()*100))*Q;
        if(sell)units=config.shape!=='deep-tax-lots'&&rng()<.04?held:Math.min(held,units);
        yield*trade(p,index,date,!sell,units);
        if(config.shape==='high-turnover')roundtrip={p,index,units};
        postTrade++;
      }
    }
    if(serial!==config.transactions)throw new Error(`Generated ${serial} trades instead of ${config.transactions}`);
    if(pending.size)throw new Error('Unexpected unsettled in-window generator queue');
  }};
  return {config,instruments,prices,asOf:config.asOf,events,seedPath,openingTrades:openingCount,notes:[
    'Synthetic transactions, prices, instrument IDs and portfolio activity; public source weights inform equity model concentration only.',
    'Instrument universes larger than public seeds replicate synthetic model names; this is not a reconstruction or point-in-time backtest.',
    'Dates use a weekday-only settlement calendar, not exchange holidays. Bond contractual coupons are paid on their unadjusted schedule dates; unsupported entitlement intervals receive no trades.',
    'Initial cash covers planned opening books plus a buffer; explicit synthetic subscriptions top up settlement shortfalls. Selected profiles add periodic cash flows.',
    'Opening quantities scale with planned trade count to avoid tiny initial books followed by implausibly large net purchases. Broad-index rebalance quantities are deliberately smaller than opening allocations.',
    'The high-turnover profile pairs ongoing buy/sell quantities; this describes turnover and execution pressure, not an empirical institutional trade rate.',
    config.shape==='quarter-end-burst'?'Late year-end trades remain contractually unsettled at the as-of cutoff.':'All generated trades settle by the report cutoff.',
    'Quantities and pending cash are modeled independently of the accounting engine. SPECIFIC instructions consume shadow acquisitions in FIFO order.',
  ]};
}
