import test from 'node:test';
import assert from 'node:assert/strict';
import {Decimal} from 'decimal.js';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,DisposalMethod,Instrument,PortfolioState} from '../src/core/types.js';
import {holdingsReport} from '../src/reports/holdings.js';
import {accountingReport,consolidate} from '../src/reports/reports.js';
import {openTaxLotReport,disposalTaxLotReport,incomeTaxLotReport,basisAdjustmentReport,reconcileTaxLots} from '../src/reports/tax-lots.js';
const Exact=Decimal.clone({precision:80,rounding:Decimal.ROUND_HALF_EVEN});
const instruments:Instrument[]=[{id:'E1',name:'First equity',assetClass:'equity',currency:'USD'},{id:'E2',name:'Second equity',assetClass:'equity',currency:'USD'},{id:'B',name:'Fixed bond',assetClass:'bond',currency:'USD',faceValue:'100',couponRate:'0.06',couponFrequency:2,issueDate:'2024-07-01',maturityDate:'2030-07-01',dayCount:'30/360'}];
const methods=['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const;
const prices={E1:'17',E2:'29',B:'101'};
function rng(seed:number){let x=seed>>>0;return ()=>{x=(Math.imul(x,1664525)+1013904223)>>>0;return x/4294967296}}
function fixture(seed:number){
 const random=rng(seed),events:AccountingEvent[]=[],holdings=new Map<string,number>(),cash=new Map<string,InstanceType<typeof Exact>>(),buys=new Map<string,InstanceType<typeof Exact>>();
 const add=(id:string,portfolioId:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={})=>events.push({id,portfolioId,type,effectiveDate:date,recordedAt:`${date}T00:00:00Z`,...fields});
 for(let p=0;p<3;p++){add(`fund-${p}`,`P${p}`,'DEPOSIT','2025-10-01',{amount:'100000'});cash.set(`P${p}`,new Exact(100000));buys.set(`P${p}`,new Exact(0))}
 const settlements:AccountingEvent[]=[];
 for(let t=0;t<120;t++){
  const portfolioId=`P${t%3}`,instrument=instruments[t<9?Math.floor(t/3):Math.floor(random()*instruments.length)],key=`${portfolioId}:${instrument.id}`,held=holdings.get(key)??0;
  const sell=t>=9&&held>0&&random()<.48,quantity=sell?Math.min(held,1+Math.floor(random()*10)):1+Math.floor(random()*12),price=instrument.assetClass==='bond'?90+Math.floor(random()*20):5+Math.floor(random()*35),id=`trade-${t}`;
  const principal=new Exact(quantity).mul(price),accrued=instrument.assetClass==='bond'?new Exact(quantity).mul(6).mul(92).div(360).toDecimalPlaces(18):new Exact(0);
  const amount=sell?principal.add(accrued).sub('.01'):principal.add(accrued).add('.01').neg();cash.set(portfolioId,cash.get(portfolioId)!.add(amount));if(!sell)buys.set(portfolioId,buys.get(portfolioId)!.add(principal));
  holdings.set(key,held+(sell?-quantity:quantity));add(id,portfolioId,sell?'SELL':'BUY','2025-10-02',{instrumentId:instrument.id,quantity:String(quantity),price:String(price),fee:'0.01',settlementDate:'2025-10-03'});
  settlements.push({id:`settle-${t}`,portfolioId,type:'SETTLE',tradeId:id,effectiveDate:'2025-10-03',recordedAt:'2025-10-03T00:00:00Z'});
 }
 events.push(...settlements);
 for(let p=0;p<3;p++)for(const id of ['E1','E2']){const quantity=holdings.get(`P${p}:${id}`)??0;if(quantity){const amount=new Exact(quantity).mul('.25');add(`income-${p}-${id}`,`P${p}`,'DIVIDEND','2025-10-04',{instrumentId:id,amount:amount.toFixed()});cash.set(`P${p}`,cash.get(`P${p}`)!.add(amount))}}
 return {events,holdings,cash,buys};
}
// Closed-form rational report values can differ in the last digits of the
// module's 40-significant-digit year fraction. Permit <1e-30 only here,
// twelve orders below the 1e-18 ledger quantum. Cash, basis and journals stay exact.
function reportOracle(actual:string,expected:string){assert.ok(new Exact(actual).sub(expected).abs().lt('1e-30'),`${actual} differs from independent report oracle ${expected}`)}
const sum=(values:string[])=>values.reduce((total,value)=>total.add(value),new Exact(0));
function snapshot(states:Map<string,PortfolioState>){return JSON.stringify([...states],(_key,value:unknown)=>value instanceof Map?[...value]:value)}

for(const seed of [1,42,913,65537])test(`property: six book policies preserve independently computed economics for seed ${seed}`,()=>{
 const data=fixture(seed);let commonNav:string|undefined;
 for(const method of methods){
  const e=new AccountingEngine(instruments,{defaultDisposalMethod:method==='POOLED_AVERAGE'?'FIFO':method,...(method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P0:['E1','E2','B'],P1:['E1','E2','B'],P2:['E1','E2','B']}}:{})});
  const executed:AccountingEvent[]=[];
  for(const original of data.events){
   let ev=original;
   if(method==='SPECIFIC'&&ev.type==='SELL'){
    const lots=e.states.get(ev.portfolioId)!.positions.get(ev.instrumentId!)!.lots.filter(l=>new Exact(l.quantity).gt(0));
    // Explicit odd/even lot order exercises identification without reimplementing a cost policy.
    const selected=[...lots.filter((_,i)=>i%2===1),...lots.filter((_,i)=>i%2===0)];let remaining=Number(ev.quantity);const selections=[];
    for(const lot of selected){if(!remaining)break;const quantity=Math.min(remaining,Number(lot.quantity));selections.push({lotId:lot.id,quantity:String(quantity)});remaining-=quantity}assert.equal(remaining,0);ev={...ev,disposalMethod:'SPECIFIC',lotSelections:selections};
   }
   e.apply(ev);executed.push(ev);
  }
  const rows=accountingReport(e.states.values(),e.instruments,e.modules,prices,'2025-10-04');
  const holdings=holdingsReport(e.states.values(),e.instruments,e.modules,prices,'2025-10-04');
  for(const row of rows){
   const s=e.states.get(row.portfolioId)!;let market=new Exact(0),accrued=new Exact(0);
   for(const instrument of instruments){const quantity=data.holdings.get(`${row.portfolioId}:${instrument.id}`)??0;assert.equal(s.positions.get(instrument.id)?.quantity??'0',String(quantity));market=market.add(new Exact(quantity).mul(prices[instrument.id as keyof typeof prices]));if(instrument.id==='B')accrued=accrued.add(new Exact(quantity).mul('1.55'))}
   const heldRows=holdings.filter(holding=>holding.portfolioId===row.portfolioId);
   assert.equal(sum(heldRows.map(holding=>holding.cleanCostBasis)).toFixed(),row.costBasis);
   assert.equal(sum(heldRows.map(holding=>holding.cleanMarketValue)).toFixed(),row.marketValue);
   reportOracle(sum(heldRows.map(holding=>holding.accruedInterest)).toFixed(),row.accruedIncome);
   reportOracle(sum(heldRows.map(holding=>holding.dirtyMarketValue)).add(row.cash).add(row.receivable).sub(row.payable).toFixed(),row.nav);
   for(const holding of heldRows){assert.equal(holding.portfolioNav,row.nav);assert.equal(holding.quantity,String(data.holdings.get(`${row.portfolioId}:${holding.instrumentId}`)));assert.notEqual(holding.navWeight,null);reportOracle(new Exact(holding.navWeight!).mul(row.nav).toFixed(),holding.dirtyMarketValue)}
   assert.equal(row.cash,data.cash.get(row.portfolioId)!.toFixed(),`${method} independently invoiced cash`);assert.equal(row.marketValue,market.toFixed());reportOracle(row.accruedIncome,accrued.toFixed());reportOracle(row.nav,data.cash.get(row.portfolioId)!.add(market).add(accrued).toFixed());assert.equal(s.pendingTrades.size,0);
   const lots=[...s.positions.values()].flatMap(p=>p.lots);const disposal=disposalTaxLotReport([s]),income=incomeTaxLotReport([s]),basis=basisAdjustmentReport([s]);
   assert.equal(sum(lots.map(l=>l.cost)).add(sum(disposal.map(r=>r.cost))).toFixed(),data.buys.get(row.portfolioId)!.toFixed(),`${method} acquisition cost conserved`);
   assert.equal(sum(disposal.map(r=>r.realizedPnl)).toFixed(),row.realizedPnl);assert.equal(sum(income.map(r=>r.earnedIncome)).add(sum(disposal.map(r=>r.earnedInterest))).toFixed(),row.income);
   assert.equal(sum(basis.map(r=>r.adjustment)).toFixed(),'0');assert.ok([...disposal,...income,...basis].every(Object.isFrozen));
   const journalEvents=new Map<string,InstanceType<typeof Exact>>(),journalLots=new Map<string,InstanceType<typeof Exact>>();
   for(const j of s.journals){const amount=new Exact(j.debit).sub(j.credit);journalEvents.set(j.eventId,(journalEvents.get(j.eventId)??new Exact(0)).add(amount));if(j.account==='investments'&&j.lotId)journalLots.set(j.lotId,(journalLots.get(j.lotId)??new Exact(0)).add(amount))}
   for(const amount of journalEvents.values())assert.equal(amount.toFixed(),'0');for(const [id,amount] of journalLots)assert.equal(amount.toFixed(),lots.find(l=>l.id===id)?.cost??'0',`${method} lot journal ${id}`);
   assert.ok(lots.every(l=>new Exact(l.quantity).gte(0)&&new Exact(l.cost).gte(0)));
  }
  const open=openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2025-10-04');assert.ok(reconcileTaxLots(open,rows).every(r=>r.reconciled));
  const nav=consolidate(rows).nav;if(commonNav===undefined)commonNav=nav;else assert.equal(nav,commonNav,`${method} economic NAV independent of clean basis policy`);
  // Streaming and historical replay must represent the same book, including all provenance.
  const before=snapshot(e.states);e.replay(executed,{asOf:'2025-10-04',knownAt:'2025-10-05T00:00:00Z'});assert.equal(snapshot(e.states),before);
  // Replaying one exact duplicate cannot create cash, lots, income, or history.
  e.replay([...executed,executed[4]],{asOf:'2025-10-04'});assert.equal(snapshot(e.states),before);
 }
});
