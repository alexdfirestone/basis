import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { Instrument,AccountingEvent } from '../src/core/types.js';
import type { NdfTerms,OisTerms,FxSwapTerms } from '../src/core/otc-types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { D } from '../src/core/money.js';
import { eventSchema,instrumentSchema } from '../src/api/schemas.js';
const start='2025-10-09',fix='2025-10-16',end='2025-10-17',pay='2025-10-20';
function ev(id:string,type:AccountingEvent['type'],effectiveDate:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,effectiveDate,portfolioId:'P',recordedAt:effectiveDate+'T12:00:00Z',...fields};
}
const fund=ev('fund','DEPOSIT',start,{amount:'1000'});
const open=ev('L','OTC_OPEN',start,{instrumentId:'X',quantity:'1',side:'LONG'});
const ph={instrumentId:'X',otcLotId:'L'};
const ndf:NdfTerms={profile:'USD_SETTLED_NDF_V1',referenceCurrency:'EUR',settlementCurrency:'USD',referenceNotional:'1000',strikeRate:'1.25',
  quoteOrientation:'USD_PER_REFERENCE',fixingDate:fix,paymentDate:end};
const fxswap:FxSwapTerms={profile:'FX_SWAP_DELIVERABLE_V1',near:{date:start,payCurrency:'USD',payAmount:'125',receiveCurrency:'EUR',receiveAmount:'100'},
  far:{date:end,payCurrency:'EUR',payAmount:'100',receiveCurrency:'USD',receiveAmount:'130'}};
function instrument(otcTerms:Instrument['otcTerms']):Instrument {
  return {id:'X',name:'OTC',currency:'USD',assetClass:otcTerms?.profile==='USD_SOFR_OIS_V1'?'swap':'fx-forward',issueDate:start,maturityDate:otcTerms?.profile==='USD_SOFR_OIS_V1'?pay:end,otcTerms};
}
function snapshot(e:AccountingEngine,date:string,prices:Record<string,string>={X:'0'}){return reportBundle(e.states.values(),e.instruments,e.modules,prices,date);}
test('NDF direct and reciprocal quotes, partial termination, signed claims and cash settlement',()=>{
  for(const [quoteOrientation,strikeRate,fixingRate] of [['USD_PER_REFERENCE','1.25','1.5625'],['REFERENCE_PER_USD','0.8','0.64']] as const){
    const i=instrument({...ndf,quoteOrientation,strikeRate});assert.ok(instrumentSchema.safeParse(i).success);
    const en=new AccountingEngine([i]);const close=ev('cut','OTC_TERMINATE','2025-10-10',{...ph,quantity:'0.5',closeValue:'20',paymentDate:pay});
    const observe=ev('fix','NDF_FIX',fix,{...ph,fixingRate,fixingSourceId:'observed'});for(const e of [open,close,observe])assert.ok(eventSchema.safeParse(e).success);
    en.replay([fund,{...open,fee:'1'},close]);let r=snapshot(en,'2025-10-11',{X:'30'}).accounting[0];
    assert.deepEqual([r.cash,r.receivable,r.realizedPnl,r.unrealizedPnl,r.fees,r.nav],['999','10','10','15','1','1024']);
    en.apply(observe);const fixed=snapshot(en,fix,{});r=fixed.accounting[0];
    assert.deepEqual([r.receivable,r.marketValue,r.realizedPnl,r.nav,fixed.holdings.length,fixed.otcLots![0].claims.length],['166.25','0','166.25','1165.25',0,2]);
    en.apply(ev('p','OTC_PAYMENT',end,{...ph,obligationId:JSON.stringify(['L','fix','NDF']),amount:'156.25',fee:'2'}));
    en.apply(ev('q','OTC_PAYMENT',pay,{...ph,obligationId:JSON.stringify(['L','cut','EARLY_TERMINATION']),amount:'10'}));
    r=snapshot(en,pay,{}).accounting[0];assert.deepEqual([r.cash,r.receivable,r.nav,r.fees],['1163.25','0','1163.25','3']);
  }
});
test('offsetting NDF lots remain gross in holdings, claims and funding',()=>{
  const e=new AccountingEngine([instrument(ndf)]);e.replay([fund,open,{...open,id:'S',side:'SHORT'}]);
  let b=snapshot(e,start,{X:'-30'});assert.deepEqual([b.accounting[0].nav,...b.holdings.map(h=>h.cleanMarketValue)],['1000','-30','30']);
  const f=ev('f','NDF_FIX',fix,{...ph,fixingRate:'1.5625',fixingSourceId:'rate'});e.apply(f);e.apply({...f,id:'f2',otcLotId:'S'});
  b=snapshot(e,end,{});assert.deepEqual([b.accounting[0].receivable,b.accounting[0].payable,b.accounting[0].realizedPnl,b.otcLots!.length],['312.5','312.5','0',2]);
  const payee=ev('p','OTC_PAYMENT',end,{...ph,otcLotId:'S',obligationId:JSON.stringify(['S','f2','NDF']),amount:'312.5'});e.apply(payee);
  assert.equal(snapshot(e,end,{}).accounting[0].cash,'687.5');
});
test('deliverable swap transfers each gross currency with its historical cash basis and separated derivative PnL',()=>{
  const e=new AccountingEngine([instrument(fxswap)]);
  e.replay([fund,ev('eu','DEPOSIT',start,{currency:'EUR',fxRate:'1.1',amount:'100'}),open,ev('near','FX_SWAP_EXCHANGE',start,{...ph,phase:'NEAR',fxRates:{EUR:'1.25'}})]);
  const near=snapshot(e,start,{X:'0','FX:EUR':'1.25'}).accounting[0];assert.deepEqual([near.foreignCashBasis,near.nav],['235','1125']);
  e.apply(ev('far','FX_SWAP_EXCHANGE',end,{...ph,phase:'FAR',fxRates:{EUR:'1.4'}}));
  const b=snapshot(e,end,{'FX:EUR':'1.4'}),r=b.accounting[0],v=b.otcLots![0].exchanges[1];
  assert.deepEqual([r.baseCash,r.foreignCashBasis,r.realizedPnl,r.unrealizedPnl,r.nav,v.releasedCashBasisUsd,v.cashRealizedFx,v.derivativeRealized],
    ['1005','117.5','12.5','22.5','1145','117.5','22.5','-10']);
});
const dates=['2025-10-07','2025-10-08',start,'2025-10-10','2025-10-14','2025-10-15',fix,end];
const rates=['0.0414','0.0412','0.0413','0.0415','0.0419','0.0429','0.043'];
function overnight(observationConvention:OisTerms['observationConvention'],settlementPolicy:OisTerms['settlementPolicy']):OisTerms {
  return {profile:'USD_SOFR_OIS_V1',notional:'1000000',fixedRate:'0.041',swapSide:'PAY_FIXED',periods:[{start,end,paymentDate:pay}],
    businessDates:dates,observationConvention,lookbackBusinessDays:observationConvention==='LOCKOUT'?0:2,lockoutBusinessDays:observationConvention==='LOCKOUT'?2:0,
    fixedDayCount:'ACT/360',settlementPolicy};
}
test('SOFR holiday compounding, lookback, shift, and lockout give distinct contractual gross coupons',()=>{
  for(const [convention,floating,net] of [['LOOKBACK_NO_SHIFT','919.46','8.35'],['OBSERVATION_SHIFT','921.96','10.85'],['LOCKOUT','925.29','14.18']] as const){
    for(const policy of ['GROSS_PREFUNDED','NET_SAME_CONTRACT'] as const){
      const t=overnight(convention,policy),e=new AccountingEngine([instrument(t)]);
      e.replay([fund,open,...rates.map((rate,k)=>ev('R'+k,'OIS_RATE',dates[k]<start?start:dates[k],{...ph,observationDate:dates[k],benchmarkRate:rate,fixingSourceId:'archive/'+dates[k]}))]);
      const prior=snapshot(e,end,{X:'0'}).otcLots![0];assert.equal(new D(prior.accruedFloatingUsd).toDecimalPlaces(2).toFixed(),floating);
      const reset=ev('reset','OIS_RESET',end,{...ph,periodEnd:end});e.apply(reset);
      const after=snapshot(e,end,{});assert.deepEqual([after.accounting[0].income,after.accounting[0].accruedIncome,after.otcLots![0].resets[0].legs[0].signedUsd], [net,'0','-911.11']);
      const payment=ev('p','OTC_PAYMENT',pay,{...ph,obligationId:JSON.stringify(['L','reset','OIS']),amount:net,
        ...(policy==='GROSS_PREFUNDED'?{grossPayAmount:'911.11',grossReceiveAmount:floating}:{})});
      e.apply(payment);const done=snapshot(e,pay,{}).accounting[0];assert.deepEqual([done.cash,done.receivable,done.payable], [new D(1000).add(net).toFixed(),'0','0']);
    }
  }
});
test('NDF midpoint rounding, closed claims, cash fees and correction of a fixing after payment',()=>{
  const t={...ndf,referenceNotional:'1',strikeRate:'1'};
  for(const [fixingRate,amount] of [['1.005','0'],['1.015','0.02'],['0.985','-0.02']]){
    const en=new AccountingEngine([instrument(t)]);en.replay([fund,open,ev('f','NDF_FIX',fix,{...ph,fixingRate,fixingSourceId:'synthetic'})]);
    const claim=snapshot(en,end,{}).otcLots![0].claims[0];assert.equal(claim.signedUsd,amount);
    assert.equal(claim.status,amount==='0'?'NO_CASH_DUE':'OPEN');
  }
  const original=ev('fix','NDF_FIX',fix,{...ph,fixingRate:'1.30',fixingSourceId:'old'}),cash=ev('p','OTC_PAYMENT',end,{...ph,obligationId:JSON.stringify(['L','fix','NDF']),amount:'50'});
  const update={...original,id:'fix2',supersedes:'fix',recordedAt:pay+'T12:00:00Z',fixingRate:'1.31',fixingSourceId:'corrected'};
  const change={...cash,id:'p2',supersedes:'p',recordedAt:pay+'T12:00:01Z',amount:'60'};
  const en=new AccountingEngine([instrument(ndf)]),all=[fund,open,original,cash,update,change];en.replay(all,{knownAt:end+'T23:00:00Z'});
  assert.equal(snapshot(en,end,{}).accounting[0].cash,'1050');en.replay(all);
  const b=snapshot(en,pay,{});assert.deepEqual([b.accounting[0].cash,b.otcLots![0].claims[0].id,b.otcLots![0].claims[0].paymentId],['1060',JSON.stringify(['L','fix2','NDF']),'p2']);
});
test('ambiguous, mistimed, underfunded or cross-contract inputs fail before touching balances or claims',()=>{
  const e=new AccountingEngine([instrument(ndf)]);e.replay([fund,open]);
  const f=ev('f','NDF_FIX',fix,{...ph,fixingRate:'1.30',fixingSourceId:'src'});
  const term=ev('cut','OTC_TERMINATE','2025-10-10',{...ph,quantity:'0.5',closeValue:'1',paymentDate:end});
  function reject(en:AccountingEngine,rows:AccountingEvent[]){
    const before=structuredClone(en.states);
    for(const row of rows){assert.throws(()=>en.apply(row));assert.deepEqual(en.states,before);}
  }
  reject(e,[{...f,otcLotId:undefined},{...f,instrumentId:'other'},{...f,otcLotId:'bad'},{...f,amount:'5'},{...f,fixingSourceId:undefined},
    {...f,effectiveDate:end},{...term,quantity:'1.01'},{...term,paymentDate:start},{...open,id:'extra',side:undefined},{...open,id:'extra',fee:'0.001'},
    {...open,id:'extra',fee:'1000.01'},ev('wrong','FX_SWAP_EXCHANGE',start,{...ph,phase:'NEAR',fxRates:{EUR:'1.25'}}),ev('wrong','OIS_RESET',start,{...ph,periodEnd:start})]);
  assert.throws(()=>snapshot(e,pay,{}),/fixing/);assert.throws(()=>snapshot(e,start,{}),/mark/);e.apply(f);
  const p=ev('pay','OTC_PAYMENT',end,{...ph,obligationId:JSON.stringify(['L','f','NDF']),amount:'50'});
  reject(e,[{...p,effectiveDate:fix},{...p,obligationId:'unknown'},{...p,amount:'49.99'},{...p,grossPayAmount:'0'},{...f,id:'late'}]);
  const swap=new AccountingEngine([instrument(fxswap)]);swap.replay([fund,open]);
  const near=ev('n','FX_SWAP_EXCHANGE',start,{...ph,phase:'NEAR',fxRates:{EUR:'1.25'}});
  reject(swap,[{...term,effectiveDate:start},{...near,phase:'FAR'},{...near,fxRates:undefined},{...near,fxRates:{GBP:'1'}},{...near,fxRates:{USD:'2',EUR:'1.25'}},{...near,fxRates:{USD:'1'}}]);
  assert.throws(()=>snapshot(swap,fix,{X:'0'}),/exchange/);swap.apply(near);assert.throws(()=>snapshot(swap,pay,{X:'0','FX:EUR':'1'}),/exchange/);
});
test('negative rates reverse OIS flows, fixing gaps and gross prefunding remain observable on interim marks',()=>{
  const t:OisTerms={...overnight('LOOKBACK_NO_SHIFT','GROSS_PREFUNDED'),fixedRate:'-0.036',lookbackBusinessDays:0,
    businessDates:[start,'2025-10-10',end],periods:[{start,end,paymentDate:pay}]};
  const en=new AccountingEngine([instrument(t)]);en.replay([{...fund,amount:'1'},open]);
  const rate=ev('r','OIS_RATE',start,{...ph,observationDate:start,benchmarkRate:'-0.072',fixingSourceId:'declared'});
  const next=ev('r2','OIS_RATE','2025-10-10',{...ph,observationDate:'2025-10-10',benchmarkRate:'-0.072',fixingSourceId:'declared2'});
  const reset=ev('x','OIS_RESET',end,{...ph,periodEnd:end});
  assert.throws(()=>snapshot(en,'2025-10-10'),/Missing known/);
  for(const invalid of [{...rate,benchmarkRate:'-361'},{...rate,observationDate:end},{...rate,observationDate:'2025-10-08'},{...reset,effectiveDate:start},{...reset,periodEnd:start}]){
    assert.throws(()=>en.apply(invalid));
  }
  en.apply(rate);assert.throws(()=>en.apply({...rate,id:'duplicate'}),/duplicated/);en.apply(next);
  const interim=snapshot(en,'2025-10-12').otcLots![0];assert.deepEqual([interim.accrualIntervals[1].elapsedDays,interim.accrualIntervals[1].accrualDays,interim.accruedFixedUsd],[2,7,'300']);
  assert.throws(()=>snapshot(en,pay),/reset/);en.apply(reset);
  const b=snapshot(en,end,{}),r=b.accounting[0];assert.deepEqual([r.receivable,r.payable],['800','1599.72']);
  const payment=ev('p','OTC_PAYMENT',pay,{...ph,obligationId:JSON.stringify(['L','x','OIS']),amount:'799.72',grossPayAmount:'1599.72',grossReceiveAmount:'800'});
  assert.throws(()=>en.apply(payment),/prefunded/);en.apply(ev('cap','DEPOSIT',pay,{amount:'1599'}));en.apply(payment);
  const mirror=new AccountingEngine([instrument(t)]);mirror.replay([fund,{...open,side:'SHORT'},rate,next,reset]);const opposite=snapshot(mirror,end,{}).accounting[0];
  assert.deepEqual([opposite.receivable,opposite.payable],['1599.72','800']);
});
test('OTC catalogues reject unspecified or inconsistent rate, calendar and settlement terms',()=>{
  const t=overnight('OBSERVATION_SHIFT','GROSS_PREFUNDED');
  const terms=[{...instrument(ndf),currency:'EUR'}, {...instrument(ndf),maturityDate:start},
    instrument({...ndf,referenceCurrency:'USD'}),instrument({...ndf,fixingDate:pay}),instrument({...fxswap,far:{...fxswap.far,payCurrency:'EUR',receiveCurrency:'EUR'}}),
    instrument({...t,businessDates:[...t.businessDates].reverse()}),instrument({...t,lockoutBusinessDays:1}),
    instrument({...t,lookbackBusinessDays:0}),instrument({...t,lookbackBusinessDays:10}),instrument({...t,periods:[{start,end,paymentDate:end}]}),
    {...instrument(ndf),payAmount:'100'}, {...instrument(ndf),assetClass:'equity' as const}];
  for(const i of terms)assert.throws(()=>new AccountingEngine([i]));
});
test('short deliverable exchange reverses both cash legs and leaves transaction gains separate from cash FX',()=>{
  const e=new AccountingEngine([instrument(fxswap)]);
  e.replay([fund,ev('eu','DEPOSIT',start,{currency:'EUR',fxRate:'1.1',amount:'100'}),{...open,side:'SHORT'},ev('n','FX_SWAP_EXCHANGE',start,{...ph,phase:'NEAR',fxRates:{EUR:'1.25',USD:'1'}})]);
  e.apply(ev('f','FX_SWAP_EXCHANGE',end,{...ph,phase:'FAR',fxRates:{EUR:'1.4'}}));
  const lot=snapshot(e,end,{'FX:EUR':'1.4'}).otcLots![0];
  assert.deepEqual(lot.exchanges.map(x=>[x.payCurrency,x.receiveCurrency,x.cashRealizedFx,x.derivativeRealized]),[['EUR','USD','15','0'],['USD','EUR','0','10']]);
});
