/** Stateful independent sequence oracle. This file imports types only: no
 * accounting engine, production money, valuation or lot-planning helper is
 * available while generating the frozen expected financial outcomes. */
import assert from 'node:assert/strict';
import type { AccountingEvent, DisposalMethod, Instrument } from '../core/types.js';
import type { GlobalAttack, GlobalExpected, GlobalHistoryExpected, GlobalQuery } from './global-adversarial-loop.js';

const S = 10n ** 18n;
type Currency = 'USD' | 'EUR' | 'JPY';
type Method = DisposalMethod | 'POOLED_AVERAGE';
type Fields = Record<string, string | number | boolean | null>;
const methods: readonly Method[] = ['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'];
function units(value: string): bigint {
  assert.match(value, /^-?\d+(?:\.\d{1,18})?$/);
  const [a,b=''] = value.replace(/^-/,'').split('.');
  return (value.startsWith('-') ? -1n : 1n) * (BigInt(a) * S + BigInt(b.padEnd(18,'0')));
}
function text(value: bigint, places = 18): string {
  const sign=value<0n?'-':'', n=value<0n?-value:value, scale=10n**BigInt(places);
  const rest=(n%scale).toString().padStart(places,'0').replace(/0+$/,'');
  return sign+(n/scale)+(rest?'.'+rest:'');
}
function round(n: bigint, d: bigint): bigint {
  assert.ok(d>0n); const sign=n<0n?-1n:1n, v=n<0n?-n:n, q=v/d, r=v%d;
  return sign*(q+(2n*r>d || 2n*r===d && q%2n===1n ? 1n : 0n));
}
const converted=(amount:bigint, rate:bigint)=>round(amount*rate,S);
const fraction=(amount:bigint, take:bigint, available:bigint)=>take===available?amount:round(amount*take,available);
const sum=(xs:bigint[])=>xs.reduce((a,b)=>a+b,0n);
function allocate(total:bigint, quantities:bigint[]):bigint[] {
  const all=sum(quantities); assert.ok(all>0n);
  let cumulative=0n, allocated=0n;
  return quantities.map(q=>{assert.ok(q>0n);cumulative+=q;const next=round(total*cumulative,all), amount=next-allocated;allocated=next;return amount;});
}
function invoice(amount:bigint,currency:Currency):bigint {
  const quantum=currency==='JPY'?S:currency==='EUR'?S/100n:1n;
  return round(amount,quantum)*quantum;
}
const day=(index:number)=>new Date(Date.UTC(2025,0,2+index)).toISOString().slice(0,10);
const event=(id:string,type:AccountingEvent['type'],index:number,fields:Partial<AccountingEvent>):AccountingEvent=>
  ({id,type,portfolioId:'P',effectiveDate:day(index),recordedAt:day(index)+'T12:00:00Z',...fields});
interface Lot {
  id:string; acquiredDate:string; q:bigint; originalQ:bigint; cost:bigint; localCost:bigint; originalCost:bigint; originalLocalCost:bigint;
  fees:bigint; localFees:bigint; originalFees:bigint; originalLocalFees:bigint; income:bigint; localIncome:bigint; fx:bigint;
}
interface Book { id:string; currency:Currency; method:Method; lots:Lot[]; realized:bigint; localRealized:bigint; securityFx:bigint; income:bigint; localIncome:bigint }
interface Pending { id:string; currency:Currency; instrumentId:string; side:'BUY'|'SELL'; local:bigint; base:bigint; settlementDate:string }
interface Snapshot { date:string; nav:bigint; capital:bigint; realized:bigint; unrealized:bigint; income:bigint; fees:bigint }

class Oracle {
  readonly books:Map<string,Book>; readonly positionOrder:string[]=[];
  readonly cash = new Map<Currency,{quantity:bigint;basis:bigint}>([['USD',{quantity:0n,basis:0n}],['EUR',{quantity:0n,basis:0n}],['JPY',{quantity:0n,basis:0n}]]);
  readonly pending=new Map<string,Pending>(); readonly disposals:Fields[]=[]; readonly incomes:Fields[]=[];
  fees=0n; realized=0n; income=0n; capital=0n;
  constructor(definitions:{id:string;currency:Currency;method:Method}[]) {
    this.books=new Map(definitions.map(b=>[b.id,{...b,lots:[],realized:0n,localRealized:0n,securityFx:0n,income:0n,localIncome:0n}]));
  }
  quantity(id:string):bigint {return sum(this.books.get(id)!.lots.map(l=>l.q));}
  private rate(e:AccountingEvent,currency:Currency):bigint {return currency==='USD'?S:units(e.fxRate!);}
  private receive(currency:Currency,amount:bigint,basis:bigint):void {const cash=this.cash.get(currency)!;cash.quantity+=amount;cash.basis+=basis;}
  private rebase(book:Book):void {
    const qs=book.lots.map(l=>l.q), base=allocate(sum(book.lots.map(l=>l.cost)),qs), local=allocate(sum(book.lots.map(l=>l.localCost)),qs);
    book.lots.forEach((l,i)=>{l.cost=base[i];l.localCost=local[i];});
  }
  apply(e:AccountingEvent):void {
    if(e.type==='DEPOSIT') {
      const currency=(e.currency??'USD') as Currency, amount=units(e.amount!), base=converted(amount,this.rate(e,currency));
      this.receive(currency,amount,base);this.capital+=base;return;
    }
    if(e.type==='SETTLE') {
      const p=this.pending.get(e.tradeId!)!;assert.ok(p,'oracle settlement references pending trade');assert.ok(e.effectiveDate>=p.settlementDate);
      const spot=converted(p.local,this.rate(e,p.currency)), cash=this.cash.get(p.currency)!;
      if(p.side==='BUY') {
        assert.ok(cash.quantity>=p.local,'oracle cash reserve funds settlement');
        const consumed=fraction(cash.basis,p.local,cash.quantity);
        cash.quantity-=p.local;cash.basis-=consumed;
        this.realized+=(spot-consumed)+(p.base-spot);
      } else {this.receive(p.currency,p.local,spot);this.realized+=spot-p.base;}
      this.pending.delete(p.id);return;
    }
    const book=this.books.get(e.instrumentId!)!;assert.ok(book);
    const rate=this.rate(e,book.currency);
    if(e.type==='DIVIDEND') {
      const amount=units(e.amount!), base=converted(amount,rate), qs=book.lots.map(l=>l.q);
      const locals=allocate(amount,qs), bases=allocate(base,qs);
      book.lots.forEach((lot,k)=>{
        lot.income+=bases[k];lot.localIncome+=locals[k];
        this.incomes.push({portfolioId:'P',instrumentId:book.id,eventId:e.id,lotId:lot.id,type:'DIVIDEND',effectiveDate:e.effectiveDate,
          quantity:lot.q.toString(),grossAmount:text(bases[k]),recoveredAccrued:'0',earnedIncome:text(bases[k]),
          ...(book.currency==='USD'?{}:{currency:book.currency,baseCurrency:'USD',fxRate:text(rate),localGrossAmount:text(locals[k]),localRecoveredAccrued:'0',localEarnedIncome:text(locals[k]),accruedFxRealized:'0'})});
      });
      this.receive(book.currency,amount,base);this.income+=base;book.income+=base;book.localIncome+=amount;return;
    }
    assert.ok(e.type==='BUY'||e.type==='SELL');
    const q=BigInt(e.quantity!), principal=invoice(q*units(e.price!),book.currency), fee=units(e.fee??'0');
    const base=converted(principal,rate), baseFee=converted(fee,rate);
    this.fees+=baseFee;
    if(!this.positionOrder.includes(book.id))this.positionOrder.push(book.id);
    if(e.type==='BUY') {
      book.lots.push({id:e.id,acquiredDate:e.effectiveDate,q,originalQ:q,cost:base,localCost:principal,originalCost:base,originalLocalCost:principal,
        fees:baseFee,localFees:fee,originalFees:baseFee,originalLocalFees:fee,income:0n,localIncome:0n,fx:rate});
      if(book.method==='POOLED_AVERAGE')this.rebase(book);
    } else {
      assert.ok(q>0n && q<=this.quantity(book.id));
      let ranked=book.lots.slice();
      if(book.method==='LIFO')ranked.reverse();
      if(book.method==='HIFO'||book.method==='LOFO')ranked.sort((a,b)=>{
        const delta=a.originalCost*b.originalQ-b.originalCost*a.originalQ;
        return delta===0n?0:(delta>0n?1:-1)*(book.method==='HIFO'?-1:1);
      });
      const selected:{lot:Lot;q:bigint}[]=[];
      if(book.method==='SPECIFIC')for(const s of e.lotSelections!){const lot=book.lots.find(l=>l.id===s.lotId)!;assert.ok(lot);selected.push({lot,q:BigInt(s.quantity)});}
      else {let left=q;for(const lot of ranked){const take=left<lot.q?left:lot.q;if(take>0n)selected.push({lot,q:take});left-=take;if(left===0n)break;}assert.equal(left,0n);}
      assert.equal(sum(selected.map(s=>s.q)),q);
      const weights=selected.map(s=>s.q), poolBase=sum(book.lots.map(l=>l.cost)), poolLocal=sum(book.lots.map(l=>l.localCost)), poolQ=this.quantity(book.id);
      const soldBase=book.method==='POOLED_AVERAGE'?fraction(poolBase,q,poolQ):0n, soldLocal=book.method==='POOLED_AVERAGE'?fraction(poolLocal,q,poolQ):0n;
      const costs=book.method==='POOLED_AVERAGE'?allocate(soldBase,weights):selected.map(s=>fraction(s.lot.cost,s.q,s.lot.q));
      const localCosts=book.method==='POOLED_AVERAGE'?allocate(soldLocal,weights):selected.map(s=>fraction(s.lot.localCost,s.q,s.lot.q));
      const proceeds=allocate(base,weights), localProceeds=allocate(principal,weights), fees=allocate(baseFee,weights), localFees=allocate(fee,weights);
      selected.forEach(({lot,q:take},k)=>{
        assert.ok(take<=lot.q);const acqFee=fraction(lot.fees,take,lot.q), localAcqFee=fraction(lot.localFees,take,lot.q);
        const gain=proceeds[k]-costs[k], localGain=localProceeds[k]-localCosts[k], fxGain=gain-converted(localGain,rate);
        this.realized+=gain;book.realized+=gain;book.localRealized+=localGain;book.securityFx+=fxGain;
        this.disposals.push({portfolioId:'P',instrumentId:book.id,lotId:lot.id,buyEventId:lot.id,saleEventId:e.id,acquiredDate:lot.acquiredDate,disposedDate:e.effectiveDate,
          method:book.method,quantity:take.toString(),originalQuantity:lot.originalQ.toString(),originalCost:text(lot.originalCost),originalAccruedCost:'0',originalAcquisitionFees:text(lot.originalFees),
          cost:text(costs[k]),proceeds:text(proceeds[k]),accruedCost:'0',accruedProceeds:'0',realizedPnl:text(gain),fees:text(fees[k]),earnedInterest:'0',acquisitionFees:text(acqFee),
          ...(book.currency==='USD'?{}:{currency:book.currency,baseCurrency:'USD',fxRate:text(rate),acquisitionFxRate:text(lot.fx),localOriginalCost:text(lot.originalLocalCost),localOriginalAccruedCost:'0',localOriginalAcquisitionFees:text(lot.originalLocalFees),
            localCost:text(localCosts[k]),localProceeds:text(localProceeds[k]),localAccruedCost:'0',localAccruedProceeds:'0',localRealizedPnl:text(localGain),localFees:text(localFees[k]),localEarnedInterest:'0',localAcquisitionFees:text(localAcqFee),securityFxRealized:text(fxGain),accruedFxRealized:'0'})});
        lot.q-=take;lot.fees-=acqFee;lot.localFees-=localAcqFee;
        if(book.method!=='POOLED_AVERAGE'){lot.cost-=costs[k];lot.localCost-=localCosts[k];}
      });
      book.lots=book.lots.filter(l=>l.q>0n);
      if(book.method==='POOLED_AVERAGE'&&book.lots.length){const qs=book.lots.map(l=>l.q), bases=allocate(poolBase-soldBase,qs), locals=allocate(poolLocal-soldLocal,qs);book.lots.forEach((l,k)=>{l.cost=bases[k];l.localCost=locals[k];});}
    }
    this.pending.set(e.id,{id:e.id,currency:book.currency,instrumentId:book.id,side:e.type,local:principal+(e.type==='BUY'?fee:-fee),base:base+(e.type==='BUY'?baseFee:-baseFee),settlementDate:e.settlementDate!});
  }
  mark(date:string,prices:Record<string,string>):{expected:GlobalExpected;snapshot:Snapshot} {
    let cash=this.cash.get('USD')!.quantity, cashUnrealized=0n, receivable=0n, payable=0n, pendingFx=0n, market=0n, basis=0n;
    const currencyCash:Fields[]=[], pendingCurrencyBalances:Fields[]=[], holdings:Fields[]=[], openTaxLots:Fields[]=[];
    for(const currency of ['EUR','JPY'] as const){const c=this.cash.get(currency)!,value=converted(c.quantity,units(prices['FX:'+currency]));cash+=value;cashUnrealized+=value-c.basis;
      if(c.quantity!==0n)currencyCash.push({currency,quantity:text(c.quantity),costBasis:text(c.basis),marketValue:text(value),unrealizedPnl:text(value-c.basis)});}
    for(const p of this.pending.values()){
      const value=p.currency==='USD'?p.base:converted(p.local,units(prices['FX:'+p.currency]));
      const change=p.side==='BUY'?p.base-value:value-p.base;
      if(p.side==='BUY')payable+=value;else receivable+=value;pendingFx+=change;
      if(p.currency!=='USD')pendingCurrencyBalances.push({tradeId:p.id,currency:p.currency,side:p.side,localAmount:text(p.local),bookAmount:text(p.base),marketAmount:text(value),unrealizedPnl:text(change)});
    }
    for(const id of this.positionOrder){const b=this.books.get(id)!, q=this.quantity(id);if(q===0n)continue;
      const price=units(prices[id]), rate=b.currency==='USD'?S:units(prices['FX:'+b.currency]), localMarket=q*price, value=converted(localMarket,rate), cost=sum(b.lots.map(l=>l.cost)), localCost=sum(b.lots.map(l=>l.localCost));
      assert.equal(localMarket*rate%S,0n,'bounded quote grid has exact ledger-scale market values');
      market+=value;basis+=cost;
      holdings.push({portfolioId:'P',instrumentId:id,currency:b.currency,quantity:q.toString(),openLots:b.lots.length,cleanCostBasis:text(cost),cleanMarketValue:text(value),accruedInterest:'0',dirtyMarketValue:text(value),unrealizedPnl:text(value-cost),realizedPnl:text(b.realized),recognizedIncome:text(b.income),
        ...(b.currency==='USD'?{}:{baseCurrency:'USD',fxRate:text(rate),localCleanCostBasis:text(localCost),localCleanMarketValue:text(localMarket),localAccruedInterest:'0',localRealizedPnl:text(b.localRealized),localRecognizedIncome:text(b.localIncome),localUnrealizedPnl:text(localMarket-localCost),securityFxUnrealized:text(localCost*rate-cost*S,36),securityFxRealized:text(b.securityFx)})});
      for(const l of b.lots){const lm=l.q*price, mv=converted(lm,rate);openTaxLots.push({portfolioId:'P',instrumentId:id,currency:b.currency,lotId:l.id,buyEventId:l.id,acquiredDate:l.acquiredDate,
        originalQuantity:l.originalQ.toString(),originalCleanCostBasis:text(l.originalCost),originalPurchasedAccrued:'0',acquisitionFees:text(l.originalFees),remainingAcquisitionFees:text(l.fees),remainingQuantity:l.q.toString(),remainingCleanCostBasis:text(l.cost),remainingPurchasedAccrued:'0',cleanMarketValue:text(mv),accruedMarketValue:'0',dirtyMarketValue:text(mv),unrealizedCleanPnl:text(mv-l.cost),recognizedIncome:text(l.income),
        ...(b.currency==='USD'?{}:{baseCurrency:'USD',acquisitionFxRate:text(l.fx),localOriginalCleanCostBasis:text(l.originalLocalCost),localRemainingCleanCostBasis:text(l.localCost),localOriginalPurchasedAccrued:'0',localRemainingPurchasedAccrued:'0',localAcquisitionFees:text(l.originalLocalFees),localRemainingAcquisitionFees:text(l.localFees),localRecognizedIncome:text(l.localIncome),localCleanMarketValue:text(lm),localAccruedMarketValue:'0',localUnrealizedCleanPnl:text(lm-l.localCost)})});}
    }
    const nav=cash+receivable-payable+market, unrealized=market-basis+cashUnrealized+pendingFx;
    assert.equal(nav-this.capital-this.realized-this.income+this.fees-unrealized,0n,'independent oracle NAV/P&L identity');
    return {expected:{accounting:{cash:text(cash),baseCash:text(this.cash.get('USD')!.quantity),receivable:text(receivable),payable:text(payable),marketValue:text(market),accruedIncome:'0',costBasis:text(basis),realizedPnl:text(this.realized),unrealizedPnl:text(unrealized),income:text(this.income),fees:text(this.fees),nav:text(nav),
      ...(this.positionOrder.some(id=>this.books.get(id)!.currency!=='USD')?{unsettledFxUnrealized:text(pendingFx)}:{})},
      holdings,openTaxLots,disposalTaxLots:structuredClone(this.disposals),incomeTaxLots:structuredClone(this.incomes),currencyCash,pendingCurrencyBalances},
      snapshot:{date,nav,capital:this.capital,realized:this.realized,unrealized,income:this.income,fees:this.fees}};
  }
}

function gcd(a:bigint,b:bigint):bigint {while(b){const r=a%b;a=b;b=r;}return a<0n?-a:a;}
function historyExpected(points:Snapshot[]):GlobalHistoryExpected {
  let n=1n,d=1n;
  const components=(s:Snapshot)=>({realized:text(s.realized),unrealized:text(s.unrealized),recognizedIncome:text(s.income),netAccruedIncome:'0',fees:text(-s.fees),rounding:'0'});
  const periods=points.slice(1).map((close,i)=>{const open=points[i],flow=close.capital-open.capital,pnl=close.nav-open.nav-flow;
    assert.ok(open.nav>0n,'independent TWR opening NAV is positive');
    n*=close.nav-flow;d*=open.nav;const g=gcd(n,d);n/=g;d/=g;
    return {from:open.date,to:close.date,openingNav:text(open.nav),closingNav:text(close.nav),externalFlowAtEnd:text(flow),pnl:text(pnl),periodReturn:text(round(pnl*10n**48n,open.nav),48),
      pnlComponents:{realized:text(close.realized-open.realized),unrealized:text(close.unrealized-open.unrealized),recognizedIncome:text(close.income-open.income),netAccruedIncome:'0',fees:text(open.fees-close.fees),rounding:'0'}};
  });
  return {snapshots:points.map(s=>({date:s.date,nav:text(s.nav),contributedCapital:text(s.capital),cumulativePnl:components(s)})),periods,timeWeightedReturn:text(round((n-d)*10n**48n,d),48)};
}

export function generateGlobalSequenceAttacks(seed:number,count:number):GlobalAttack[] {
  assert.ok(Number.isInteger(seed)&&seed>=0&&seed<=0xffffffff&&Number.isInteger(count)&&count>0&&count<=10000);
  const result:GlobalAttack[]=[];
  for(let index=0;index<count;index++){
    let rng=((seed^Math.imul(index+1,0x9e3779b9))>>>0)||0x6d2b79f5;
    const rand=(limit:number)=>{rng^=rng<<13;rng^=rng>>>17;rng^=rng<<5;return (rng>>>0)%limit;};
    const shuffle=<T>(xs:T[])=>{for(let i=xs.length-1;i>0;i--){const j=rand(i+1);[xs[i],xs[j]]=[xs[j],xs[i]];}return xs;};
    const definitions=(['USD','EUR','JPY'] as const).map((currency,k)=>({id:currency+'-S',currency,method:methods[(seed%6+index+k*2)%6]}));
    const instruments:Instrument[]=definitions.map(b=>({id:b.id,currency:b.currency,assetClass:'equity',name:b.currency+' generated shares'}));
    const model=new Oracle(definitions), events:AccountingEvent[]=[], marks:{date:string;prices:Record<string,string>}[]=[];
    let serial=0;const append=(e:AccountingEvent)=>{events.push(e);model.apply(e);};
    const transactionRate=(c:Currency)=>c==='USD'?undefined:text(c==='EUR'?BigInt(8+rand(12))*S/10n:BigInt(5+rand(12))*S/1000n);
    const price=(c:Currency)=>c==='JPY'?text(BigInt(100+rand(1800))*S+BigInt(rand(2))*S/2n):text(BigInt(5+rand(95))*S+BigInt(rand(200))*S/200n);
    const lastTradingDay=14+rand(13), flowDay=5+rand(Math.max(1,lastTradingDay-8));
    const marksForDay=()=>Object.fromEntries([...definitions.map(b=>[b.id,price(b.currency)]),['FX:EUR',transactionRate('EUR')!],['FX:JPY',transactionRate('JPY')!]]);
    // These reserves exceed the maximum possible gross buys in the bounded
    // sequence even if every random action buys the largest allowed quantity.
    for(const b of definitions)append(event('capital-'+b.currency,'DEPOSIT',0,{amount:b.currency==='JPY'?'5000000':'500000',...(b.currency==='USD'?{}:{currency:b.currency,fxRate:transactionRate(b.currency)})}));
    marks.push({date:day(0),prices:marksForDay()});
    const settleDue=(today:number)=>{for(const p of shuffle([...model.pending.values()].filter(p=>p.settlementDate<=day(today))))append(event('settle-'+serial++,'SETTLE',today,{tradeId:p.id,...(p.currency==='USD'?{}:{fxRate:transactionRate(p.currency)})}));};
    const trade=(today:number,b:typeof definitions[number],forceBuy=false,liquidate=false)=>{
      const held=model.quantity(b.id), buy=!liquidate&&(forceBuy||held===0n||rand(100)<54);
      const q=buy?BigInt(1+rand(9)):liquidate||rand(5)===0?held:BigInt(1+rand(Number(held)));
      const lag=rand(4), id=(buy?'buy-':'sale-')+serial++, fee=b.currency==='JPY'?String(rand(4)):text(BigInt(rand(8))*S/100n);
      const fields:Partial<AccountingEvent>={instrumentId:b.id,quantity:q.toString(),price:price(b.currency),fee,settlementDate:day(today+lag),...(b.currency==='USD'?{}:{fxRate:transactionRate(b.currency)})};
      if(!buy&&b.method!=='POOLED_AVERAGE')fields.disposalMethod=b.method;
      if(!buy&&b.method==='SPECIFIC'){
        let left=q;const selected:{lotId:string;quantity:string}[]=[];
        for(const lot of shuffle(model.books.get(b.id)!.lots.slice())){const available=left<lot.q?left:lot.q;const take=available===left?left:BigInt(1+rand(Number(available)));selected.push({lotId:lot.id,quantity:take.toString()});left-=take;if(left===0n)break;}
        // The randomized first pass can underselect; complete with available
        // residuals while preserving each explicitly selected ID once.
        if(left>0n)for(const lot of model.books.get(b.id)!.lots){const prior=selected.find(s=>s.lotId===lot.id);const used=BigInt(prior?.quantity??0),available=lot.q-used,take=left<available?left:available;if(take>0n){if(prior)prior.quantity=(used+take).toString();else selected.push({lotId:lot.id,quantity:take.toString()});left-=take;}if(left===0n)break;}
        assert.equal(left,0n);fields.lotSelections=selected;
      }
      append(event(id,buy?'BUY':'SELL',today,fields));
      if(lag===0)append(event('settle-'+serial++,'SETTLE',today,{tradeId:id,...(b.currency==='USD'?{}:{fxRate:transactionRate(b.currency)})}));
    };
    for(let today=1;today<=lastTradingDay+3;today++){
      settleDue(today);
      if(today<=2)for(const b of shuffle(definitions.slice()))trade(today,b,true);
      else if(today<lastTradingDay){for(let k=0,n=rand(4);k<n;k++)trade(today,definitions[rand(3)]);
        if(rand(4)===0){const candidates=definitions.filter(b=>model.quantity(b.id)>0n);if(candidates.length){const b=candidates[rand(candidates.length)],q=model.quantity(b.id),perShare=b.currency==='JPY'?BigInt(1+rand(3))*S:BigInt(1+rand(30))*S/100n;append(event('dividend-'+serial++,'DIVIDEND',today,{instrumentId:b.id,amount:text(q*perShare),...(b.currency==='USD'?{}:{fxRate:transactionRate(b.currency)})}));}}
      }else if(today===lastTradingDay)for(const b of shuffle(definitions.slice()))if(model.quantity(b.id)>0n)trade(today,b,false,true);
      if(today===flowDay)append(event('mid-flow','DEPOSIT',today,{currency:'EUR',amount:String(100+rand(400)),fxRate:transactionRate('EUR')}));
      if(today===flowDay+2&&index%2===0)append(event('usd-flow','DEPOSIT',today,{amount:String(50+rand(200))}));
      marks.push({date:day(today),prices:marksForDay()});
    }
    assert.equal(model.pending.size,0);assert.ok([...model.books.values()].every(b=>b.lots.length===0));
    const flow=events.find(e=>e.id==='mid-flow')!, revision={...flow,id:'mid-flow-revised',supersedes:'mid-flow',fxRate:text(units(flow.fxRate!)+S/10n),recordedAt:day(lastTradingDay+7)+'T12:00:00Z'};
    events.push(revision);
    const queries:GlobalQuery[]=[], histories:NonNullable<GlobalAttack['histories']>=[], oldKnownAt=day(lastTradingDay+5)+'T12:00:00Z';
    for(const corrected of [false,true]){
      const replay=new Oracle(definitions), points:Snapshot[]=[];
      const selected=events.filter(e=>e.id!=='mid-flow-revised').map(e=>corrected&&e.id==='mid-flow'?revision:e);
      let cursor=0;
      for(const mark of marks){while(cursor<selected.length&&selected[cursor].effectiveDate<=mark.date)replay.apply(selected[cursor++]);const {expected,snapshot}=replay.mark(mark.date,mark.prices);points.push(snapshot);queries.push({asOf:mark.date,...(corrected?{}:{knownAt:oldKnownAt}),prices:{...mark.prices},expected});}
      assert.equal(cursor,selected.length);
      histories.push({...(corrected?{}:{knownAt:oldKnownAt}),checkpoints:structuredClone(marks),expected:historyExpected(points)});
    }
    result.push({id:`variable-global-sequence-${seed}-${index}`,family:'variable-global-sequence',seed,instruments,events,queries,histories,
      pooledInstruments:definitions.filter(b=>b.method==='POOLED_AVERAGE').map(b=>b.id),warmupPrices:{...marks[0].prices},
      scope:`Independent variable-length ${lastTradingDay+4}-day USD/EUR/JPY sequence, ${events.length} source events; methods ${definitions.map(b=>b.currency+':'+b.method).join(',')}. Randomized buys/sells, partial lot selection, 0–3 calendar-day explicit settlements, component invoices/fees, dividends, complete liquidation, daily marks and exact rational returns; late midperiod EUR flow FX correction with old-knownAt replay. No exchange-calendar enforcement, shorting, arbitrary corporate actions or external custodian observations.`});
  }
  return result;
}
