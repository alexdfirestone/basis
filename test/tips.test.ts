import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import {eventSchema} from '../src/api/schemas.js';
import type {Instrument,AccountingEvent} from '../src/core/types.js';
const start='2024-01-15',buyDate='2024-04-15',next='2024-04-16',mat='2024-07-15';
const t:Instrument={id:'T',name:'USD indexed Treasury',assetClass:'bond',currency:'USD',couponFrequency:2,couponRate:'0.04',faceValue:'1000',dayCount:'ACT/ACT ICMA',issueDate:start,maturityDate:mat,
  tipsTerms:{profile:'USD_TIPS_INDEXED_PRINCIPAL_ABSOLUTE_DISCOUNT_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',datedDate:start,originalIssueDate:start,datedReferenceCpi:'100'}};
function event(type:AccountingEvent['type'],id:string,date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{return {type,id,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields}}
function observation(date:string,cpi='98',ratio='0.98',fields:Partial<AccountingEvent>={}){
 return event('TIPS_INDEX','idx-'+date,date,{instrumentId:'T',factorDate:date,referenceCpi:cpi,indexRatio:ratio,sourceRef:'test-data',...fields});
}
const fund=event('DEPOSIT','fund',buyDate,{amount:'1000'}),buy=event('BUY','A',buyDate,{instrumentId:'T',quantity:'1',price:'98',fee:'0',confirmedCleanAmount:'960.4',confirmedAccruedAmount:'9.8',confirmedInvoiceAmount:'970.2'});
function bundle(e:AccountingEngine,d:string,price='100'){return reportBundle(e.states.values(),e.instruments,e.modules,{T:price},d);}
function dates(from:string,to:string){const result:string[]=[];for(let day=Date.parse(from);day<=Date.parse(to);day+=86400000)result.push(new Date(day).toISOString().slice(0,10));return result;}
test('published-ratio confirmations retain nominal units, absolute clean discount and the maturity-only floor',()=>{
 const e=new AccountingEngine([t]);e.replay([fund,buy,observation(buyDate)]);assert.equal(bundle(e,buyDate).accounting[0].nav,'1019.6');
 const base=structuredClone(e.states);assert.throws(()=>bundle(e,next),/Missing Treasury/);assert.deepEqual(e.states,base);
 for(const date of dates(next,mat))e.apply(observation(date,date===mat?'96':'102',date===mat?'0.96':'1.02'));
 const coupon=event('COUPON','coupon',mat,{instrumentId:'T',amount:'19.2'}),redemption=event('BOND_REDEEM','redeem',mat,{instrumentId:'T',amount:'1000'});
 assert.throws(()=>e.apply(redemption),/Final indexed coupon/);e.apply(coupon);assert.throws(()=>e.apply({...coupon,id:'duplicate'}));e.apply(redemption);
 const b=bundle(e,mat);assert.deepEqual([b.accounting[0].cash,b.accounting[0].realizedPnl,b.accounting[0].income,b.accounting[0].nav,b.disposalTaxLots[0].cost],['1049','19.6','29.4','1049','980.4']);
 assert.throws(()=>e.apply({...redemption,id:'double-redeem'}),/already redeemed/);assert.equal(b.tipsDetails![0].nominalQuantity,'0');assert.equal(b.tipsDetails![0].observations.length,92);
});
test('observation and cash errors roll back with source knowledge, daily coverage and scoped factor consistency',()=>{
 const e=new AccountingEngine([t]);e.replay([fund,observation(buyDate),buy]);const before=structuredClone(e.states);
 for(const bad of [observation(next,'98','1'),observation(next,'98','0.98',{sourceRef:''}),observation('2024-04-17'),observation(next,'98','0.98',{factorDate:buyDate}),
  observation(next,'98','0.98',{sourceRetrievedAt:'2024-04-16T12:00:00.000001Z'}),observation(next,'98','0.98',{sourceRetrievedAt:'bogus'}),
  {...buy,id:'wrong',confirmedCleanAmount:'960.39'}, {...buy,id:'wrong',settlementDate:next},{...buy,id:'wrong',fee:'0.001'}, {...buy,id:'wrong',confirmedInvoiceAmount:'1'}])assert.throws(()=>e.apply(bad));
 assert.deepEqual(e.states,before);
 e.apply(observation(next,'98','0.98',{sourceRetrievedAt:'2024-04-16T11:59:59Z'}));
 assert.throws(()=>e.apply(observation(next,'99','0.99',{id:'peer',portfolioId:'B'})),/Contradictory/);
 e.apply(observation(next,'98.0','0.98000',{id:'peer',portfolioId:'B',sourceRef:'other valid reference'}));
 assert.throws(()=>e.apply(observation(next,'98','0.98',{id:'again'})),/Duplicate/);
 const parsed=eventSchema.parse(buy);assert.equal(parsed.type,'BUY');
 assert.throws(()=>eventSchema.parse({...buy,confirmedCleanAmount:undefined}));
});
test('six policies consume adjusted indexed clean basis and preserve FIFO bought accrued and fees in the pooled book',()=>{
 const d='2024-01-16';
 const purchase=(id:string,price:string,clean:string)=>event('BUY',id,start,{instrumentId:'T',quantity:'1',price,fee:'0.01',confirmedCleanAmount:clean,confirmedAccruedAmount:'0',confirmedInvoiceAmount:(Number(clean)+0.01).toString()});
 const a=purchase('a','98','980'),b=purchase('b','102','1020');
 for(const m of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC','POOLED_AVERAGE'] as const){
  const e=new AccountingEngine([t],m==='POOLED_AVERAGE'?{pooledAverageCostBooks:{P:['T']}}:{});
  e.replay([event('DEPOSIT','f',start,{amount:'10000'}),observation(start,'100','1'),a,b,observation(d,'101','1.01')]);
  e.apply(event('SELL','sale',d,{instrumentId:'T',quantity:'1',price:'100',fee:'0.01',confirmedCleanAmount:'1010',confirmedAccruedAmount:'0.11',confirmedInvoiceAmount:'1010.1',
   ...(m==='POOLED_AVERAGE'?{}:{disposalMethod:m}),...(m==='SPECIFIC'?{lotSelections:[{lotId:'b',quantity:'1'}]}:{})}));
  const r=bundle(e,d),sale=r.disposalTaxLots[0];
  assert.deepEqual([sale.cost,sale.acquisitionFees,sale.earnedInterest,sale.realizedPnl],m==='POOLED_AVERAGE'?['1010','0.01','0.11','0']:m==='FIFO'||m==='LOFO'?['990','0.01','0.11','20']:['1030','0.01','0.11','-20']);
  assert.equal(r.openTaxLots[0].remainingQuantity,'1');assert.equal(r.lotReconciliation[0].reconciled,true);
 }
});
test('invalid nominal and indexed terms, negative basis and unfunded trades leave the book unchanged',()=>{
 for(const bad of [{...t,dayCount:'ACT/360' as const},{...t,tipsTerms:{...t.tipsTerms!,originalIssueDate:buyDate}},{...t,tipsTerms:{...t.tipsTerms!,datedDate:'2024-01-16'}},
  {...t,couponRate:'0'},{...t,schedule:{}},{...t,tipsTerms:{...t.tipsTerms!,datedReferenceCpi:'0'}}])assert.throws(()=>new AccountingEngine([bad]));
 const e=new AccountingEngine([t]);e.apply(observation(buyDate));assert.throws(()=>e.apply(buy),/Insufficient/);e.apply(fund);
 e.apply({...buy,price:'1',confirmedCleanAmount:'9.8',confirmedInvoiceAmount:'19.6'});
 const first=structuredClone(e.states);assert.throws(()=>e.apply(observation(next,'75','0.75')),/Negative indexed/);assert.deepEqual(e.states,first);
 assert.throws(()=>e.apply(event('SETTLE','late',buyDate,{tradeId:'A'})));assert.throws(()=>e.apply(event('DIVIDEND','wrong',buyDate,{instrumentId:'T',amount:'1'})));
 assert.throws(()=>e.apply(event('COUPON','wrong',buyDate,{instrumentId:'T',amount:'1'})));
 const t0={...t};delete t0.tipsTerms;const nominal=new AccountingEngine([t0]);assert.throws(()=>nominal.apply(event('BOND_REDEEM','wrong',mat,{instrumentId:'T',amount:'1'})));
});
test('two-portfolio index and dependent invoices correct together and retain old knowledge views',async()=>{
 const {EventStore}=await import('../src/api/store.js'),{AccountingService}=await import('../src/api/service.js');
 const store=new EventStore(':memory:');try{
  store.appendInstruments([t]);const api=new AccountingService(store),initial=observation(buyDate);
  api.appendEvents([fund,initial,buy,{...initial,portfolioId:'B',id:'peer'}]);
  const q={asOf:buyDate,prices:{T:'100'},includeJournals:true},before=api.reportJson('bundle',q),audit=store.verifyIntegrity(),rev=store.revisionToken();
  const knowledge=buyDate+'T13:00:00Z';
  const ix={...initial,id:'correct-index',supersedes:initial.id,recordedAt:knowledge,referenceCpi:'99',indexRatio:'0.99'};
  const peer={...ix,id:'correct-peer',portfolioId:'B',supersedes:'peer'};
  const trade={...buy,id:'correct-buy',supersedes:buy.id,recordedAt:knowledge,confirmedCleanAmount:'970.2',confirmedAccruedAmount:'9.9',confirmedInvoiceAmount:'980.1'};
  for(const patch of [[ix],[ix,peer],[ix,trade],[{...ix,effectiveDate:next,factorDate:next}]]){
   assert.throws(()=>api.appendEvents([event('DEPOSIT','noise',buyDate,{amount:'1'}),...patch]));assert.deepEqual(store.verifyIntegrity(),audit);assert.equal(store.revisionToken(),rev);assert.equal(api.reportJson('bundle',q),before);
  }
  api.appendEvents([peer,trade,ix]);
  const old=JSON.parse(api.reportJson('bundle',{...q,knownAt:buy.recordedAt})),current=JSON.parse(api.reportJson('bundle',q));
  assert.deepEqual([old.accounting[0].cash,current.accounting[0].cash],['29.8','19.9']);
  assert.equal(current.tipsDetails.length,2);assert.equal(new AccountingService(store).reportJson('bundle',q),api.reportJson('bundle',q));
 }finally{store.close()}
});
test('pooled sub-cent residuals conserve the book when a sale partially consumes a physical lot',()=>{
 const small={...t,faceValue:'1'},e=new AccountingEngine([small],{pooledAverageCostBooks:{P:['T']}});
 const trade=(type:'BUY'|'SELL',id:string,quantity:string,price:string,cash:string,fee='0',invoice=cash)=>event(type,id,start,{instrumentId:'T',quantity,price,fee,confirmedCleanAmount:cash,confirmedAccruedAmount:'0',confirmedInvoiceAmount:invoice});
 e.replay([event('DEPOSIT','seed',start,{amount:'1'}),observation(start,'100','1'),trade('BUY','a','1','1','0.01'),trade('BUY','b','1','0','0'),trade('BUY','c','1','0','0')]);
 const sold=trade('SELL','part','0.2','0','0');assert.throws(()=>e.apply({...sold,disposalMethod:'FIFO'}));
 e.apply(sold);const b=bundle(e,start);assert.ok(b.basisAdjustments.some(r=>r.reason==='POOLED_AVERAGE_DISPOSAL'&&r.adjustment!=='0'));
 assert.equal(b.disposalTaxLots[0].cost,'0.000666666666666667');assert.equal(b.accounting[0].costBasis,'0.009333333333333333');
 assert.throws(()=>e.apply(trade('SELL','over','3','0','0')));
 assert.throws(()=>e.apply(trade('SELL','expensive','2.8','0','0','2','-2')),/Insufficient settled/);
 e.apply(trade('SELL','all','2.8','0','0'));assert.equal(bundle(e,start).accounting[0].costBasis,'0');
});
test('ordinary coupons and Treasury reports retain separate positions and registered calendar semantics',()=>{
 const ord:Instrument={id:'E',name:'Stock',assetClass:'equity',currency:'USD'};
 const e=new AccountingEngine([ord,t]);e.replay([fund,event('BUY','stock',buyDate,{instrumentId:'E',quantity:'1',price:'1',settlementDate:buyDate}),event('SETTLE','settled',buyDate,{tradeId:'stock'})]);
 assert.equal(reportBundle(e.states.values(),e.instruments,e.modules,{E:'1'},buyDate).tipsDetails,undefined);
 e.apply(observation(buyDate));const b=reportBundle(e.states.values(),e.instruments,e.modules,{E:'1'},buyDate);assert.equal(b.tipsDetails!.length,1);
 const seller=event('SELL','sale',buyDate,{instrumentId:'T',quantity:'1',price:'98',confirmedCleanAmount:'960.4',confirmedAccruedAmount:'9.8',confirmedInvoiceAmount:'970.2'});
 e.apply(buy);e.apply(seller);assert.equal(e.states.get('P')!.disposals![0].method,'FIFO');
 const endMonth={...t,issueDate:'2024-02-29',maturityDate:'2024-08-31',tipsTerms:{...t.tipsTerms!,datedDate:'2024-02-29',originalIssueDate:'2024-02-29'}};
 assert.doesNotThrow(()=>new AccountingEngine([endMonth]));
});
