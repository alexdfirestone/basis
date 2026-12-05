import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/api/server.js';
import { EventStore } from '../src/api/store.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';

const start='2025-01-01',mid='2025-03-15',first='2025-05-27',end='2025-10-20';
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields};
}
async function open(path=':memory:') {
  const store=new EventStore(path),server=makeServer(store);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  async function post(path:string,body:unknown,status=200):Promise<any> {
    const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;
  }
  return {store,post,async close(){await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()},
    async bundle(asOf:string,prices:Record<string,string>={},extra:Record<string,unknown>={}) {
      const input={asOf,prices,includeJournals:true,...extra};
      const bundle=await post('/reports/bundle',input);
      const accounting=await post('/reports/accounting',input),holdings=await post('/reports/holdings',input),lots=await post('/reports/tax-lots',input);
      assert.deepEqual(bundle.accounting,accounting.portfolios);
      assert.deepEqual(bundle.holdings,holdings.holdings);assert.deepEqual(bundle.openTaxLots,lots.openLots);
      assert.deepEqual(bundle.lotReconciliation,lots.reconciliation);
      assert.ok(bundle.lotReconciliation.every((r:any)=>r.reconciled));return bundle;
    }};
}

test('HTTP foreign cash and spot FX retain basis and drive historical returns from ledger flows',async()=>{
  const app=await open();
  try{
    await app.post('/events',[
      event('eur-a','DEPOSIT',start,{currency:'EUR',amount:'100',fxRate:'1.2'}),
      event('eur-b','DEPOSIT','2025-01-02',{currency:'EUR',amount:'50',fxRate:'1.5'}),
    ],201);
    let row=(await app.bundle('2025-01-02',{'FX:EUR':'1.4'})).accounting[0];
    assert.equal(row.nav,'210');assert.equal(row.foreignCashBasis,'195');assert.equal(row.unrealizedPnl,'15');
    await app.post('/events',[event('exchange','FX_SPOT','2025-01-03',{
      payCurrency:'EUR',payAmount:'60',receiveCurrency:'USD',receiveAmount:'84',fxRates:{EUR:'1.4'},
    })],201);
    row=(await app.bundle('2025-01-03',{'FX:EUR':'1.4'})).accounting[0];
    assert.equal(row.nav,'210');assert.equal(row.baseCash,'84');assert.equal(row.foreignCashBasis,'117');
    assert.equal(row.realizedPnl,'6');assert.equal(row.unrealizedPnl,'9');
    await app.post('/events',[event('withdraw','WITHDRAWAL','2025-01-04',{currency:'EUR',amount:'30',fxRate:'1.5'})],201);
    row=(await app.bundle('2025-01-04',{'FX:EUR':'1.5'})).accounting[0];
    assert.equal(row.nav,'174');assert.equal(row.realizedPnl,'12');assert.equal(row.unrealizedPnl,'12');
    assert.deepEqual(row.currencyCash,[{currency:'EUR',quantity:'60',costBasis:'78',marketValue:'90',unrealizedPnl:'12'}]);
    const ledger=await app.post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[
      {date:'2025-01-02',prices:{'FX:EUR':'1.4'}},{date:'2025-01-03',prices:{'FX:EUR':'1.4'}},{date:'2025-01-04',prices:{'FX:EUR':'1.5'}},
    ]});
    assert.deepEqual(ledger.periods.map((p:any)=>p.externalFlowAtEnd),['0','-45']);
    assert.deepEqual(ledger.periods.map((p:any)=>p.pnl),['0','9']);
    assert.equal(ledger.snapshots[2].contributedCapital,'150');
    await app.post('/reports/accounting',{asOf:'2025-01-04',prices:{}},400);
    const revision=app.store.revisionToken();
    await app.post('/events',[event('bad-cross','FX_SPOT','2025-01-05',{
      payCurrency:'EUR',payAmount:'12',receiveCurrency:'GBP',receiveAmount:'11',fxRates:{EUR:'1.5',GBP:'1.8'},
    })],400);assert.equal(app.store.revisionToken(),revision);
    await app.post('/events',[event('cross','FX_SPOT','2025-01-05',{
      payCurrency:'EUR',payAmount:'12',receiveCurrency:'GBP',receiveAmount:'10',fxRates:{EUR:'1.5',GBP:'1.8'},
    })],201);
    row=(await app.bundle('2025-01-05',{'FX:EUR':'1.5','FX:GBP':'1.8'})).accounting[0];
    assert.equal(row.nav,'174');assert.equal(row.realizedPnl,'14.4');assert.equal(row.unrealizedPnl,'9.6');
  }finally{await app.close()}
});

test('HTTP deliverable forwards accept signed marks and settle both currency legs exactly once',async()=>{
  const app=await open();
  try{
    const forward:Instrument={id:'F',name:'USD/EUR forward',assetClass:'fx-forward',currency:'USD',issueDate:start,maturityDate:mid,
      payCurrency:'USD',payAmount:'120',receiveCurrency:'EUR',receiveAmount:'100'};
    await app.post('/instruments',[forward],201);
    await app.post('/events',[event('capital','DEPOSIT',start,{amount:'1000'}),event('open','FORWARD_OPEN',start,{instrumentId:'F'})],201);
    const negative=await app.bundle('2025-03-01',{F:'-7'});
    assert.equal(negative.accounting[0].nav,'993');assert.equal(negative.holdings[0].cleanMarketValue,'-7');
    assert.equal((await app.bundle('2025-03-02',{F:'4'})).accounting[0].nav,'1004');
    await app.post('/reports/bundle',{asOf:'2025-03-01',prices:{}},400);
    await app.post('/events',[event('delivery','FORWARD_DELIVER',mid,{instrumentId:'F',fxRates:{EUR:'1.3'}})],201);
    const delivered=await app.bundle(mid,{'FX:EUR':'1.3'}),row=delivered.accounting[0];
    assert.equal(row.baseCash,'880');assert.equal(row.nav,'1010');assert.equal(row.realizedPnl,'10');assert.equal(row.marketValue,'0');
    const later=(await app.bundle('2025-03-16',{'FX:EUR':'1.25',F:'-999999'})).accounting[0];
    assert.equal(later.nav,'1005');assert.equal(later.unrealizedPnl,'-5');
    const revision=app.store.revisionToken();
    await app.post('/events',[event('redelivery','FORWARD_DELIVER',mid,{instrumentId:'F',fxRates:{EUR:'1.3'}})],400);
    await app.post('/events',[event('partial','FORWARD_DELIVER',mid,{instrumentId:'F',quantity:'0.5',fxRates:{EUR:'1.3'}})],400);
    assert.equal(app.store.revisionToken(),revision);
  }finally{await app.close()}
});

test('HTTP floating notes expose clean marks, fixed-period accrual and final coupon redemption',async()=>{
  const app=await open();
  try{
    const instrument:Instrument={id:'N',name:'Floating note',assetClass:'floating-rate-note',currency:'USD',issueDate:start,maturityDate:end,
      paymentDates:[first,end],faceValue:'100',spread:'0.01'};
    await app.post('/instruments',[instrument],201);
    await app.post('/events',[
      event('capital','DEPOSIT',start,{amount:'2000'}),event('subscribe','FRN_SUBSCRIBE',start,{instrumentId:'N',quantity:'10'}),
      event('fix1','FRN_FIX',start,{instrumentId:'N',benchmarkRate:'0.04'}),
    ],201);
    const interim=await app.bundle(mid,{N:'98'}),row=interim.accounting[0];
    assert.equal(row.cash,'1000');assert.equal(row.marketValue,'980');assert.equal(row.accruedIncome,'10');assert.equal(row.nav,'1990');
    assert.equal(interim.openTaxLots[0].remainingCleanCostBasis,'1000');assert.equal(interim.openTaxLots[0].accruedMarketValue,'10');
    await app.post('/reports/bundle',{asOf:first,prices:{N:'100'}},400);
    await app.post('/events',[
      event('coupon1','FRN_COUPON',first,{instrumentId:'N',amount:'20'}),
      event('fix2','FRN_FIX',first,{instrumentId:'N',benchmarkRate:'0.06'}),
      event('coupon2','FRN_COUPON',end,{instrumentId:'N',amount:'28'}),event('redeem','FRN_REDEEM',end,{instrumentId:'N'}),
    ],201);
    const close=await app.bundle(end);
    assert.equal(close.accounting[0].nav,'2048');assert.equal(close.accounting[0].income,'48');
    assert.equal(close.openTaxLots.length,0);assert.equal(close.disposalTaxLots[0].proceeds,'1000');
    assert.deepEqual(close.incomeTaxLots.map((r:any)=>r.earnedIncome),['20','28']);
    const ledger=await app.post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[
      {date:start,prices:{N:'100'}},{date:mid,prices:{N:'98'}},{date:first,prices:{N:'100'}},{date:end,prices:{}},
    ]});
    assert.equal(ledger.timeWeightedReturn,'0.024');
    await app.post('/events',[event('secondary','BUY',end,{instrumentId:'N',quantity:'1',price:'100',settlementDate:end})],400);
  }finally{await app.close()}
});

test('HTTP options keep premium tax lots and realize call, put and worthless expiry outcomes',async()=>{
  const app=await open();
  try{
    await app.post('/instruments',[
      {id:'CALL',name:'Call',assetClass:'listed-option',currency:'USD',optionType:'CALL',strike:'50',multiplier:'100',expiryDate:mid},
      {id:'PUT',name:'Put',assetClass:'listed-option',currency:'USD',optionType:'PUT',strike:'50',multiplier:'100',expiryDate:mid},
    ],201);
    const portfolios=[['call','CALL','57','2600','600'],['put','PUT','47','1800','-200'],['worthless','CALL','47','1200','-800']];
    await app.post('/events',portfolios.flatMap(([portfolioId,instrumentId])=>[
      event(portfolioId+'-capital','DEPOSIT',start,{portfolioId,amount:'2000'}),
      event(portfolioId+'-open','OPTION_OPEN',start,{portfolioId,instrumentId,quantity:'2',price:'4'}),
    ]),201);
    const quote=await app.bundle('2025-02-01',{CALL:'5.5',PUT:'5.5'});
    assert.ok(quote.accounting.every((r:any)=>r.nav==='2300'));assert.ok(quote.openTaxLots.every((r:any)=>r.remainingCleanCostBasis==='800'));
    await app.post('/events',portfolios.map(([portfolioId,instrumentId,underlyingPrice])=>event(portfolioId+'-expiry','OPTION_EXPIRE',mid,{portfolioId,instrumentId,underlyingPrice})),201);
    const close=await app.bundle(mid);
    for(const [portfolioId,,,nav,realized] of portfolios){const row=close.accounting.find((r:any)=>r.portfolioId===portfolioId);assert.equal(row.nav,nav);assert.equal(row.realizedPnl,realized)}
    assert.equal(close.openTaxLots.length,0);assert.equal(close.disposalTaxLots.length,3);
    const revision=app.store.revisionToken();
    await app.post('/events',[event('double','OPTION_EXPIRE',mid,{portfolioId:'call',instrumentId:'CALL',underlyingPrice:'57'})],400);
    await app.post('/events',[event('physical','OPTION_OPEN',start,{portfolioId:'new',instrumentId:'CALL',quantity:'1.5',price:'4'})],400);
    assert.equal(app.store.revisionToken(),revision);
  }finally{await app.close()}
});

test('HTTP repo books separate financing, collateral and signed accrual without doubling NAV',async()=>{
  const app=await open();
  try{
    await app.post('/instruments',[
      {id:'E',name:'Collateral',assetClass:'equity',currency:'USD'},
      ...(['BORROW','LEND'] as const).map(repoSide=>({id:repoSide,name:repoSide,assetClass:'repo' as const,currency:'USD' as const,
        issueDate:start,maturityDate:first,repoSide,principal:'1000',fixedRate:'0.05',collateralInstrumentId:'E',collateralQuantity:'10'})),
    ],201);
    await app.post('/events',[
      event('borrow-capital','DEPOSIT',start,{portfolioId:'B',amount:'1200'}),
      event('collateral','BUY',start,{portfolioId:'B',instrumentId:'E',quantity:'12',price:'100',settlementDate:start}),
      event('settle-collateral','SETTLE',start,{portfolioId:'B',tradeId:'collateral'}),
      event('borrow','REPO_OPEN',start,{portfolioId:'B',instrumentId:'BORROW'}),
      event('lend-capital','DEPOSIT',start,{portfolioId:'L',amount:'1200'}),event('lend','REPO_OPEN',start,{portfolioId:'L',instrumentId:'LEND'}),
    ],201);
    const quote=await app.bundle(mid,{E:'100'}),borrower=quote.accounting.find((r:any)=>r.portfolioId==='B'),lender=quote.accounting.find((r:any)=>r.portfolioId==='L');
    assert.equal(borrower.nav,'1190');assert.equal(borrower.accruedIncome,'-10');assert.equal(lender.nav,'1210');assert.equal(lender.accruedIncome,'10');
    assert.equal(quote.openTaxLots.length,1);assert.equal(quote.openTaxLots[0].remainingQuantity,'12');
    const revision=app.store.revisionToken();
    await app.post('/events',[event('oversell','SELL',mid,{portfolioId:'B',instrumentId:'E',quantity:'3',price:'100',settlementDate:mid})],400);
    await app.post('/events',[event('pledged-split','EQUITY_SPLIT',mid,{portfolioId:'B',instrumentId:'E',ratio:'2'})],400);
    await app.post('/events',[event('unfunded','REPO_CLOSE',first,{portfolioId:'B',instrumentId:'BORROW',amount:'1020'})],400);
    assert.equal(app.store.revisionToken(),revision);
    await app.post('/events',[
      event('interest-funding','DEPOSIT',first,{portfolioId:'B',amount:'20'}),
      event('borrow-close','REPO_CLOSE',first,{portfolioId:'B',instrumentId:'BORROW',amount:'1020'}),
      event('lend-close','REPO_CLOSE',first,{portfolioId:'L',instrumentId:'LEND',amount:'1020'}),
    ],201);
    const close=await app.bundle(first,{E:'100'});
    assert.equal(close.accounting.find((r:any)=>r.portfolioId==='B').nav,'1200');
    assert.equal(close.accounting.find((r:any)=>r.portfolioId==='L').nav,'1220');
    assert.deepEqual(close.incomeTaxLots.map((r:any)=>r.earnedIncome),['-20','20']);
    await app.post('/events',[event('free-split','EQUITY_SPLIT','2025-05-28',{portfolioId:'B',instrumentId:'E',ratio:'2'})],201);
    assert.equal((await app.bundle('2025-05-28',{E:'50'})).holdings[0].quantity,'24');
  }finally{await app.close()}
});

test('HTTP swaps retain signed clean PV and accrue, net-settle, correct and restart consistently',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'portfolio-terms-http-')),path=join(folder,'book.sqlite');let app=await open(path);
  try{
    await app.post('/instruments',[{id:'S',name:'Swap',assetClass:'swap',currency:'USD',issueDate:start,maturityDate:end,paymentDates:[first,end],
      notional:'1000000',fixedRate:'0.05',swapSide:'PAY_FIXED'}],201);
    await app.post('/events',[
      event('capital','DEPOSIT',start,{amount:'1000'}),event('open','SWAP_OPEN',start,{instrumentId:'S'}),event('fix1','SWAP_FIX',start,{instrumentId:'S',benchmarkRate:'0.06'}),
    ],201);
    const interim=await app.bundle(mid,{S:'-500'});
    assert.equal(interim.accounting[0].nav,'2500');assert.equal(interim.accounting[0].marketValue,'-500');assert.equal(interim.accounting[0].accruedIncome,'2000');
    assert.equal(interim.openTaxLots.length,0);
    await app.post('/events',[event('gross-leg','SWAP_PAY',first,{instrumentId:'S',amount:'24000'})],400);
    await app.post('/events',[
      event('pay1','SWAP_PAY',first,{instrumentId:'S',amount:'4000'}),event('fix2','SWAP_FIX',first,{instrumentId:'S',benchmarkRate:'0.03'}),
      event('capital2','DEPOSIT',end,{amount:'3000'}),event('pay2','SWAP_PAY',end,{instrumentId:'S',amount:'-8000'}),event('close','SWAP_SETTLE',end,{instrumentId:'S'}),
    ],201);
    const original=await app.bundle(end);assert.equal(original.accounting[0].nav,'0');assert.equal(original.accounting[0].income,'-4000');
    const revision=app.store.revisionToken();
    const correctedFix=event('fix1-corrected','SWAP_FIX',start,{instrumentId:'S',benchmarkRate:'0.065',supersedes:'fix1',recordedAt:'2025-10-21T00:00:00Z'});
    await app.post('/events',[correctedFix],400);assert.equal(app.store.revisionToken(),revision);
    await app.post('/events',[correctedFix,event('pay1-corrected','SWAP_PAY',first,{instrumentId:'S',amount:'6000',supersedes:'pay1',recordedAt:'2025-10-21T00:00:00Z'})],201);
    const corrected=await app.bundle(end);assert.equal(corrected.accounting[0].nav,'2000');assert.equal(corrected.accounting[0].income,'-2000');
    const known=await app.bundle(end,{}, {knownAt:'2025-10-20T23:59:59Z'});assert.deepEqual({...known,knownAt:null},original);
    await app.close();app=await open(path);assert.deepEqual(await app.bundle(end),corrected);
    assert.deepEqual({...await app.bundle(end,{}, {knownAt:'2025-10-20T23:59:59Z'}),knownAt:null},original);
  }finally{await app.close();rmSync(folder,{recursive:true,force:true})}
});
