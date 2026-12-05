import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,Instrument,ReportRow} from '../src/core/types.js';
import {holdingsReport} from '../src/reports/holdings.js';
import {accountingReport,consolidate,timeWeightedReturn,moneyWeightedReturn,brinsonFachler,bondAnalytics} from '../src/reports/reports.js';
import {openTaxLotReport,disposalTaxLotReport,incomeTaxLotReport,basisAdjustmentReport,reconcileTaxLots} from '../src/reports/tax-lots.js';
const eq:Instrument={id:'E',name:'Equity oracle',assetClass:'equity',currency:'USD'};
const bond:Instrument={id:'B',name:'Bond oracle',assetClass:'bond',currency:'USD',faceValue:'1000',couponRate:'0.06',couponFrequency:2,issueDate:'2024-01-01',maturityDate:'2030-01-01',dayCount:'30/360'};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:`${date}T12:00:00Z`,...fields}}
function reports(e:AccountingEngine,prices:Record<string,string>,date:string){return accountingReport(e.states.values(),e.instruments,e.modules,prices,date)}
function close(actual:number,expected:number,tolerance=1e-10){assert.ok(Number.isFinite(actual)&&Math.abs(actual-expected)<=tolerance,`${actual} differs from ${expected} by more than ${tolerance}`)}

test('oracle: mixed funded books reconcile hand-calculated settlement, income and NAV',()=>{
 const e=new AccountingEngine([eq,bond]);e.replay([
 event('p-fund','DEPOSIT','2025-03-31',{amount:'10000'}),event('q-fund','DEPOSIT','2025-03-31',{portfolioId:'Q',amount:'5000'}),
 event('eq-buy','BUY','2025-03-31',{instrumentId:'E',quantity:'10',price:'100',fee:'2',settlementDate:'2025-04-01'}),
 event('bond-buy','BUY','2025-03-31',{portfolioId:'Q',instrumentId:'B',quantity:'2',price:'98',fee:'3',settlementDate:'2025-04-01'}),
 event('eq-settle','SETTLE','2025-04-01',{tradeId:'eq-buy'}),event('bond-settle','SETTLE','2025-04-01',{portfolioId:'Q',tradeId:'bond-buy'}),
 event('div','DIVIDEND','2025-04-02',{instrumentId:'E',amount:'10'}),
 event('sale','SELL','2025-04-02',{instrumentId:'E',quantity:'4',price:'120',fee:'1',settlementDate:'2025-04-03'}),event('sale-settle','SETTLE','2025-04-03',{tradeId:'sale'}),
 event('coupon','COUPON','2025-07-01',{portfolioId:'Q',instrumentId:'B',amount:'60'})]);
 const rows=reports(e,{E:'110',B:'101'},'2025-07-01'),p=rows.find(r=>r.portfolioId==='P')!,q=rows.find(r=>r.portfolioId==='Q')!;
 assert.deepEqual({cash:p.cash,cost:p.costBasis,market:p.marketValue,realized:p.realizedPnl,income:p.income,fees:p.fees,nav:p.nav},{cash:'9487',cost:'600',market:'660',realized:'80',income:'10',fees:'3',nav:'10147'});
 assert.deepEqual({cash:q.cash,cost:q.costBasis,market:q.marketValue,income:q.income,fees:q.fees,accrued:q.accruedIncome,nav:q.nav},{cash:'3067',cost:'1960',market:'2020',income:'30',fees:'3',accrued:'0',nav:'5087'});
 assert.equal(consolidate(rows).nav,'15234');assert.equal(consolidate(rows).cash,'12554');
 const lots=openTaxLotReport(e.states.values(),e.instruments,e.modules,{E:'110',B:'101'},'2025-07-01');assert.equal(lots.length,2);assert.ok(reconcileTaxLots(lots,rows).every(r=>r.reconciled));
 const disposed=disposalTaxLotReport(e.states.values());assert.equal(disposed.length,1);assert.equal(disposed[0].cost,'400');assert.equal(disposed[0].proceeds,'480');assert.equal(disposed[0].fees,'1');
 const income=incomeTaxLotReport(e.states.values());assert.deepEqual(income.map(r=>[r.type,r.grossAmount,r.recoveredAccrued,r.earnedIncome]),[['DIVIDEND','10','0','10'],['COUPON','60','30','30']]);assert.deepEqual(basisAdjustmentReport(e.states.values()),[]);
});

test('oracle: economic date and knowledge date independently reproduce corrected books',()=>{
 const history=[event('fund','DEPOSIT','2025-01-01',{amount:'1000'}),event('buy','BUY','2025-01-02',{instrumentId:'E',quantity:'2',price:'10',settlementDate:'2025-01-03'}),event('settle','SETTLE','2025-01-03',{tradeId:'buy'}),event('sale','SELL','2025-01-03',{instrumentId:'E',quantity:'1',price:'20',settlementDate:'2025-01-04'}),event('sale-settle','SETTLE','2025-01-04',{tradeId:'sale'}),event('fixed','BUY','2025-01-02',{instrumentId:'E',quantity:'2',price:'15',settlementDate:'2025-01-03',recordedAt:'2025-01-05T12:00:00Z',supersedes:'buy'})];
 const e=new AccountingEngine([eq]);
 for(const [knownAt,payable,nav,gain,lotId] of [['2025-01-04T23:59:59Z','20','1020','10','buy'],['2025-01-06T00:00:00Z','30','1010','5','fixed']]){
  e.replay(history,{asOf:'2025-01-02',knownAt});const before=reports(e,{E:'20'},'2025-01-02')[0];assert.equal(before.cash,'1000');assert.equal(before.payable,payable);assert.equal(before.nav,nav);assert.equal(before.realizedPnl,'0');
  e.replay(history,{asOf:'2025-01-04',knownAt});const after=reports(e,{E:'20'},'2025-01-04')[0];assert.equal(after.nav,nav);assert.equal(after.realizedPnl,gain);assert.equal(after.payable,'0');assert.equal(after.receivable,'0');assert.equal(disposalTaxLotReport(e.states.values())[0].buyEventId,lotId);
 }
});

test('oracle: report calls see changed quotes, new events and replacement terms without stale caches',()=>{
 const e=new AccountingEngine([eq,bond]);e.replay([event('buy','BUY','2025-03-31',{instrumentId:'E',quantity:'2',price:'100',settlementDate:'2025-04-01'}),event('b','BUY','2025-03-31',{instrumentId:'B',quantity:'1',price:'100',settlementDate:'2025-04-01'})]);
 const prices={E:'100',B:'100'},first=reports(e,prices,'2025-04-01')[0];assert.equal(first.marketValue,'1200');assert.equal(first.accruedIncome,'15');
 prices.E='125';assert.equal(reports(e,prices,'2025-04-01')[0].marketValue,'1250');assert.equal(first.marketValue,'1200');
 // Same ID and object identity, changed terms: a cache must use all term dependencies.
 e.instruments.get('B')!.couponRate='0.03';assert.equal(reports(e,prices,'2025-04-01')[0].accruedIncome,'7.5');
 e.apply(event('more','BUY','2025-04-02',{instrumentId:'E',quantity:'3',price:'120',settlementDate:'2025-04-03'}));assert.equal(reports(e,prices,'2025-04-02')[0].marketValue,'1625');
 const lots=openTaxLotReport(e.states.values(),e.instruments,e.modules,prices,'2025-04-03');lots[0].remainingCleanCostBasis='999';assert.notEqual(e.states.get('P')!.positions.get('E')!.lots[0].cost,'999');
});

test('oracle: TWR compounds economic gains and removes contributions and withdrawals',()=>{
 assert.equal(timeWeightedReturn([{openingNav:'100',closingNav:'160',externalFlowAtEnd:'50'},{openingNav:'160',closingNav:'88',externalFlowAtEnd:'-40'}]),'-0.12');
 assert.equal(timeWeightedReturn([{openingNav:'100',closingNav:'0',externalFlowAtEnd:'0'}]),'-1');
 for(const bad of ['NaN','Infinity','-Infinity'])assert.throws(()=>timeWeightedReturn([{openingNav:'100',closingNav:bad,externalFlowAtEnd:'0'}]));
 assert.throws(()=>timeWeightedReturn([]));assert.throws(()=>timeWeightedReturn([{openingNav:'0',closingNav:'100',externalFlowAtEnd:'100'}]));
});

test('oracle: XIRR is cash-flow-scale and order invariant with an analytically known rate',()=>{
 for(const scale of [1,1e-12,1e12,1e-180]){
  const flows=[{date:'2025-01-01',amount:-100*scale},{date:'2026-01-01',amount:-50*scale},{date:'2027-01-01',amount:176*scale}];
  close(moneyWeightedReturn(flows),.1,1e-8);close(moneyWeightedReturn([...flows].reverse()),.1,1e-8);
 }
 close(moneyWeightedReturn([{date:'2025-01-01',amount:-100},{date:'2026-01-01',amount:100}],0,1),0,1e-8);
});

test('oracle: XIRR rejects indeterminate dates, invalid brackets and no-root intervals',()=>{
 assert.throws(()=>moneyWeightedReturn([{date:'2025-01-01',amount:-100},{date:'2025-01-01',amount:100}]));
 assert.throws(()=>moneyWeightedReturn([{date:'2025-02-30',amount:-100},{date:'2026-03-02',amount:110}]));
 for(const [lower,upper] of [[NaN,10],[-.9,Infinity],[-1,10],[1,1]])assert.throws(()=>moneyWeightedReturn([{date:'2025-01-01',amount:-100},{date:'2026-01-01',amount:110}],lower,upper));
 assert.throws(()=>moneyWeightedReturn([{date:'2025-01-01',amount:-1e-180},{date:'2026-01-01',amount:2e-180}],2,3));
});

test('oracle: Brinson components reconcile to independently weighted active return and category splitting',()=>{
 const rows=[{portfolioWeight:.55,benchmarkWeight:.4,portfolioReturn:.12,benchmarkReturn:.09},{portfolioWeight:.3,benchmarkWeight:.35,portfolioReturn:-.04,benchmarkReturn:-.02},{portfolioWeight:.15,benchmarkWeight:.25,portfolioReturn:.025,benchmarkReturn:.01}];
 const expected=.55*.12+.3*(-.04)+.15*.025-(.4*.09+.35*(-.02)+.25*.01),a=brinsonFachler(rows);close(a.activeReturn,expected);
 const split=[{...rows[0],portfolioWeight:.275,benchmarkWeight:.2},{...rows[0],portfolioWeight:.275,benchmarkWeight:.2},...rows.slice(1)],b=brinsonFachler(split);for(const key of ['allocation','selection','interaction','activeReturn'] as const)close(a[key],b[key]);
 assert.throws(()=>brinsonFachler([{portfolioWeight:1e308,benchmarkWeight:1,portfolioReturn:1e308,benchmarkReturn:1}]));
 assert.throws(()=>brinsonFachler([{portfolioWeight:1,benchmarkWeight:1,portfolioReturn:1e308,benchmarkReturn:-1e308}]));
});

test('oracle: bond analytic duration and convexity agree with finite price differences',()=>{
 const flows=[{years:.25,amount:2},{years:.75,amount:2},{years:1.25,amount:2},{years:1.75,amount:102}];
 const pv=(yieldRate:number)=>flows.reduce((sum,flow)=>sum+flow.amount*Math.exp(-flow.years*Math.log1p(yieldRate)),0);
 for(const yieldRate of [-.05,0,.03,.2]){
  const h=1e-5,base=pv(yieldRate),up=pv(yieldRate+h),down=pv(yieldRate-h),a=bondAnalytics(flows,yieldRate);
  close(a.dirtyPrice,base,1e-10);close(a.modifiedDuration,-(up-down)/(2*h*base),1e-7);close(a.convexity,(up-2*base+down)/(h*h*base),2e-5);
 }
 const zero=bondAnalytics([{years:5,amount:100}],.04);close(zero.macaulayDuration,5);close(zero.modifiedDuration,5/1.04);close(zero.convexity,30/1.04**2);
});

test('oracle: bond analytics rejects finite-input overflow instead of returning Infinity or NaN',()=>{
 assert.throws(()=>bondAnalytics([{years:10000,amount:100}],-.5));
 assert.throws(()=>bondAnalytics([{years:1e308,amount:1}],0));
 assert.throws(()=>bondAnalytics([{years:1,amount:0}],.05));
});

test('oracle: accounting aggregation refuses nonfinite or negative module values',()=>{
 const e=new AccountingEngine([eq]);e.apply(event('buy','BUY','2025-01-02',{instrumentId:'E',quantity:'1',price:'1',settlementDate:'2025-01-03'}));
 const base=e.modules.get('equity')!;
 for(const value of ['NaN','Infinity','-1']){e.modules.set('equity',{...base,marketValue:()=>value});assert.throws(()=>reports(e,{E:'1'},'2025-01-03'));assert.throws(()=>holdingsReport(e.states.values(),e.instruments,e.modules,{E:'1'},'2025-01-03'));}e.modules.set('equity',base);
 const row=reports(e,{E:'1'},'2025-01-03')[0];assert.throws(()=>consolidate([{...row,nav:'NaN'}]));
});


test('oracle: holdings NAV weights are unavailable when NAV is zero or negative',()=>{
 const e=new AccountingEngine([eq]);e.apply(event('buy','BUY','2025-01-02',{instrumentId:'E',quantity:'1',price:'100',settlementDate:'2025-01-03'}));
 for(const [price,nav] of [['100','0'],['50','-50']]){const row=holdingsReport(e.states.values(),e.instruments,e.modules,{E:price},'2025-01-03')[0];assert.equal(row.portfolioNav,nav);assert.equal(row.navWeight,null);assert.equal(row.quantity,'1')}
});
