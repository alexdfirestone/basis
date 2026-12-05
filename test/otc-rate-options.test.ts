import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { Instrument,AccountingEvent } from '../src/core/types.js';
import type { CapTerms,SwaptionTerms,OisTerms } from '../src/core/otc-types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { D } from '../src/core/money.js';
const issue='2025-01-01',ex='2025-04-01',next='2025-06-30',m='2025-09-28';
const caplet:CapTerms={profile:'USD_RATE_CAP_FLOOR_V1',optionStyle:'CAP',notional:'1000000',strikeRate:'0.02',fixedDayCount:'ACT/360',
  caplets:[{fixingDate:ex,start:ex,end:next,paymentDate:next,premiumPerUnit:'600'},{fixingDate:next,start:next,end:m,paymentDate:m,premiumPerUnit:'400'}]};
const swaption:SwaptionTerms={profile:'USD_EUROPEAN_SWAPTION_V1',optionStyle:'PAYER',strikeRate:'0.03',notional:'1000000',premiumPerUnit:'250',
  expiryDate:ex,paymentDate:next,settlementMode:'CASH_CONFIRMED'};
function opt(t:CapTerms|SwaptionTerms):Instrument{return {id:'O',assetClass:'otc-rate-option',name:'Interest-rate option',currency:'USD',issueDate:issue,maturityDate:t.profile==='USD_RATE_CAP_FLOOR_V1'?t.caplets.at(-1)!.paymentDate:t.paymentDate,otcTerms:t};}
function ev(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,effectiveDate:date,recordedAt:date+'T12:00:00Z',portfolioId:'P',...fields}}
const o=ev('open','OTC_OPEN',issue,{instrumentId:'O',side:'LONG',quantity:'1'}),fund=ev('cash','DEPOSIT',issue,{amount:'10000'}),p={instrumentId:'O',otcLotId:'open'};
function report(e:AccountingEngine,asOf:string,prices:Record<string,string>){return reportBundle(e.states.values(),e.instruments,e.modules,prices,asOf);}
function pay(group:string,source:string,end:string,amount:string){return ev('pay'+source,'OTC_PAYMENT',end,{...p,obligationId:JSON.stringify(['open',source,group]),amount});}
test('series cap/floor recognize an allocated premium at each expiry and keep fixed caplets separate',()=>{
  for(const side of ['LONG','SHORT'] as const){
    const en=new AccountingEngine([opt(caplet)]);en.replay([fund,{...o,side}]);let b=report(en,issue,{O:'1000'});
    assert.equal(b.accounting[0].nav,'10000');assert.equal(b.accounting[0].costBasis,side==='LONG'?'1000':'-1000');
    const fix=ev('c1','CAPLET_FIX',ex,{...p,benchmarkRate:'0.03',fixingSourceId:'set1'});en.apply(fix);
    b=report(en,ex,{O:'400'});assert.equal(b.accounting[0].realizedPnl,side==='LONG'?'1900':'-1900');
    assert.equal(b.otcLots![0].cleanCarryingUsd,side==='LONG'?'400':'-400');
    en.apply({...fix,id:'c2',effectiveDate:next,recordedAt:next+'T12:00:00Z',benchmarkRate:'-0.01'});en.apply(pay('CAPLET','c1',next,'2500'));
    b=report(en,m,{});assert.deepEqual([b.holdings.length,b.otcLots![0].claims[1].status,b.accounting[0].cash,b.accounting[0].realizedPnl],[0,'NO_CASH_DUE',side==='LONG'?'11500':'8500',side==='LONG'?'1500':'-1500']);
  }
  const floor={...caplet,optionStyle:'FLOOR' as const,strikeRate:'-0.01',caplets:[caplet.caplets[0]]},en=new AccountingEngine([opt(floor)]);
  en.replay([fund,o,ev('f','CAPLET_FIX',ex,{...p,benchmarkRate:'-0.03',fixingSourceId:'neg'})]);assert.equal(report(en,ex,{}).accounting[0].receivable,'5000');
});
test('cash-settled European swaption receives confirmed annuity cash; explicit lapse releases premium without an exercise assumption',()=>{
  for(const [style,observed] of [['PAYER','0.034'],['RECEIVER','0.026']] as const){
    const en=new AccountingEngine([opt({...swaption,optionStyle:style})]);en.replay([fund,o,ev('ex','SWAPTION_EXERCISE',ex,{...p,benchmarkRate:observed,cashAnnuity:'2.5',fixingSourceId:'settlement-agent'})]);
    const b=report(en,ex,{});assert.deepEqual([b.accounting[0].receivable,b.accounting[0].realizedPnl,b.otcLots![0].option!.originalPremiumBasisUsd],['10000','9750','250']);
  }
  const en=new AccountingEngine([opt(swaption)]);en.replay([fund,o,ev('lapse','SWAPTION_LAPSE',ex,p)]);assert.equal(report(en,ex,{}).accounting[0].realizedPnl,'-250');
});
test('physical swaption creates the native underlying with agreed basis, signed direction, lineage and later OIS journals',()=>{
  const u:OisTerms={profile:'USD_SOFR_OIS_V1',notional:'1000',fixedRate:'0.03',swapSide:'PAY_FIXED',periods:[{start:ex,end:'2025-04-02',paymentDate:'2025-04-02'}],
    businessDates:[ex,'2025-04-02'],observationConvention:'LOOKBACK_NO_SHIFT',lookbackBusinessDays:0,lockoutBusinessDays:0,fixedDayCount:'ACT/360',settlementPolicy:'NET_SAME_CONTRACT'};
  const under:Instrument={id:'U',name:'OIS',assetClass:'swap',currency:'USD',issueDate:ex,maturityDate:'2025-04-02',otcTerms:u};
  const t:SwaptionTerms={...swaption,notional:'1000',premiumPerUnit:'10',paymentDate:ex,settlementMode:'PHYSICAL_OIS',underlyingSwapInstrumentId:'U'};
  for(const side of ['LONG','SHORT'] as const){
    const en=new AccountingEngine([opt(t),under]);const x=ev('exercise','SWAPTION_EXERCISE',ex,{...p,benchmarkRate:'0.04',exerciseSwapFairValue:'25',fixingSourceId:'valuation-agent'});
    en.replay([{...fund,amount:'1000'},{...o,side},x]);const b=report(en,ex,{U:'25'}),lot=b.otcLots!.find(l=>l.instrumentId==='U')!;
    assert.deepEqual([lot.openingId,lot.sourceOptionLotId,lot.sourceExerciseId,lot.side], [JSON.stringify(['exercise','UNDERLYING_SWAP']),'open','exercise',side]);
    assert.deepEqual([b.accounting[0].cash,b.accounting[0].costBasis,b.accounting[0].realizedPnl,b.accounting[0].nav],side==='LONG'?['990','25','15','1015']:['1010','-25','-15','985']);
    const s={instrumentId:'U',otcLotId:lot.openingId};
    en.apply(ev('rate','OIS_RATE',ex,{...s,observationDate:ex,benchmarkRate:'0.03',fixingSourceId:'SOFR'}));
    en.apply(ev('reset','OIS_RESET','2025-04-02',{...s,periodEnd:'2025-04-02'}));
    const r=report(en,'2025-04-02',{}).accounting[0];assert.deepEqual([r.costBasis,r.realizedPnl,r.income,r.nav],side==='LONG'?['0','-10','0','990']:['0','10','0','1010']);
    assert.equal(en.states.get('P')!.journals.find(j=>j.eventId==='exercise'&&j.account==='otc_acquired_swap_basis')!.instrumentId,'U');
  }
});
test('rate option module enforces declared inputs and reports supplied signed marks through its registered validation entry point',async()=>{
  const {assetValidationProfiles,verifyValidationRegistry}=await import('../src/validation/registry.js');
  const {rateOptionModule}=await import('../src/instruments/otc-rate-option.js');
  const {termSemanticMutations}=await import('../src/validation/term-module-checks.js');
  verifyValidationRegistry();
  const profile=assetValidationProfiles.find(row=>row.assetClass==='otc-rate-option')!;
  assert.ok(profile.check(rateOptionModule,{seed:7101,cases:8}).checks>24);
  for(const mutant of termSemanticMutations(rateOptionModule))assert.throws(()=>profile.check(mutant.module,{seed:7101,cases:8}));
  assert.throws(()=>rateOptionModule.accruedInterest(opt(swaption),'1','invalid'));
  for(const c of [{...swaption,paymentDate:issue},{...swaption,underlyingSwapInstrumentId:'U'},{...caplet,caplets:[{...caplet.caplets[0],fixingDate:next}]},
     {...caplet,caplets:[caplet.caplets[0],{...caplet.caplets[1],start:ex}]}])assert.throws(()=>new AccountingEngine([opt(c)]));
  assert.throws(()=>new AccountingEngine([{...opt(caplet),maturityDate:'2025-09-29'}]));
});
test('wrong option family, skipped fixings, missing notices and incompatible exercise inputs leave the original lot intact',()=>{
  const a=new AccountingEngine([opt(caplet)]);a.replay([fund,o]);const before=structuredClone(a.states);
  assert.throws(()=>report(a,m,{O:'1'}),/caplet fixing/);
  for(const bad of [ev('c','CAPLET_FIX',next,{...p,fixingSourceId:'s',benchmarkRate:'0'}),ev('x','SWAPTION_LAPSE',ex,p),ev('c','CDS_TRIGGER',ex,{...p,fixingSourceId:'s',creditEventType:'BANKRUPTCY'})])assert.throws(()=>a.apply(bad));
  assert.deepEqual(a.states,before);
  const en=new AccountingEngine([opt(swaption)]);en.replay([fund,o]);assert.throws(()=>report(en,m,{O:'1'}),/decision/);
  const exercise=ev('ex','SWAPTION_EXERCISE',ex,{...p,benchmarkRate:'0.04',fixingSourceId:'s',cashAnnuity:'2'});
  for(const bad of [{...exercise,benchmarkRate:'0.02'},{...exercise,fixingSourceId:undefined},{...exercise,exerciseSwapFairValue:'5'},
     ev('c','CAPLET_FIX',ex,{...p,benchmarkRate:'0.03',fixingSourceId:'s'})])assert.throws(()=>en.apply(bad));
  const missing=new AccountingEngine([opt({...swaption,settlementMode:'PHYSICAL_OIS',underlyingSwapInstrumentId:'U'})]);missing.apply(fund);assert.throws(()=>missing.apply(o),/matching registered/);
});
test('receiver physical exercise keeps pre-existing swaps and rejects conflicting exercise instructions or generated identities',()=>{
  const u:OisTerms={profile:'USD_SOFR_OIS_V1',notional:'1000',fixedRate:'0.03',swapSide:'RECEIVE_FIXED',periods:[{start:ex,end:next,paymentDate:next}],
    businessDates:[ex,next],observationConvention:'LOOKBACK_NO_SHIFT',lookbackBusinessDays:0,lockoutBusinessDays:0,fixedDayCount:'ACT/360',settlementPolicy:'NET_SAME_CONTRACT'};
  const under:Instrument={id:'U',name:'OIS',assetClass:'swap',currency:'USD',issueDate:ex,maturityDate:next,otcTerms:u};
  const terms:SwaptionTerms={...swaption,optionStyle:'RECEIVER',notional:'1000',premiumPerUnit:'10',paymentDate:ex,settlementMode:'PHYSICAL_OIS',underlyingSwapInstrumentId:'U'};
  const en=new AccountingEngine([opt(terms),under]),x=ev('exercise','SWAPTION_EXERCISE',ex,{...p,benchmarkRate:'0.02',exerciseSwapFairValue:'20',fixingSourceId:'agent'}),collision=ev(JSON.stringify(['exercise','UNDERLYING_SWAP']),'DEPOSIT',issue,{amount:'1'});
  const existing=ev('plain','OTC_OPEN',ex,{instrumentId:'U',side:'SHORT',quantity:'1'});
  en.replay([fund,collision,o,existing]);assert.throws(()=>en.apply(x),/collides/);assert.throws(()=>en.apply({...x,id:'alternate',cashAnnuity:'1'}),/annuity/);
  en.apply({...x,id:'alternate'});const bundle=report(en,ex,{U:'20'});
  assert.deepEqual(bundle.otcLots!.filter(r=>r.instrumentId==='U').map(r=>[r.side,r.remainingQuantity]),[['SHORT','1'],['LONG','1']]);
  assert.equal(bundle.accounting[0].marketValue,'0');
});
