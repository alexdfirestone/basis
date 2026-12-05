import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';

const start='2027-01-15',ex='2027-07-06',detach='2027-07-07',end='2027-07-15';
const bond:Instrument={id:'B',name:'Linked gross pass-through',assetClass:'bond',currency:'GBP',faceValue:'100',couponRate:'0.0362',
  couponFrequency:2,issueDate:start,maturityDate:'2028-01-15',dayCount:'ACT/ACT ICMA',
  couponEntitlement:{profile:'SETTLED_REGISTER_GROSS_PASS_THROUGH_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',periodStart:start,periodEnd:end,
    exDate:ex,detachDate:detach,paymentDate:end,couponPerUnit:'1.81'}};
function fixture(side:'BUY'|'SELL',fx='1.25',instrument=bond,tradeAccrued='1.72',invoice='101.72'){
 const buyer=side==='BUY',own=buyer?'buyer-nominee':'seller-nominee',other=buyer?'seller-nominee':'buyer-nominee';
 const e=new AccountingEngine([instrument,{id:'E',assetClass:'equity',name:'Other holding',currency:'USD'}]);
 const openingEvents:AccountingEvent[]=[];
 const apply=(v:AccountingEvent)=>{openingEvents.push(v);e.apply(v)};
 const event=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent=>({
   id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields});
 const sec=(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={})=>event(id,type,date,{instrumentId:'B',...fields});
 apply(event('capital','DEPOSIT',start,{currency:instrument.currency,fxRate:fx,amount:buyer?invoice:'100'}));
 if(!buyer){
  apply(sec('opening','BUY',start,{quantity:'1',price:'100',fxRate:fx,settlementDate:start,confirmedInvoiceAmount:'100',confirmedAccruedAmount:'0'}));
  apply(event('opening-cash','SETTLE',start,{tradeId:'opening',fxRate:fx}));
 }
 apply(sec('linked',side,ex,{settlementDate:ex,quantity:'1',price:'100',fxRate:fx,confirmedInvoiceAmount:invoice,confirmedAccruedAmount:tradeAccrued,
   transferId:'T',registeredAccountId:own,counterpartyAccountId:other}));
 const delivery=(id:string,date:string,quantity:string,clean:string,accrued:string,cash:string)=>sec(id,'BOND_DELIVERY',date,{
   transferId:'T',tradeId:'linked',quantity,confirmedCleanAmount:clean,confirmedAccruedAmount:accrued,confirmedInvoiceAmount:cash,fxRate:fx});
 const first=delivery('dvp1',ex,'0.4','40','0.69','40.69'),last=delivery('dvp2','2027-07-08','0.6','60','1.03','61.03');
 const register=sec('reg-'+own,'BOND_REGISTER',ex,{registeredAccountId:own,registeredQuantity:buyer?'0.4':'0.6'});
 const fix=sec('fix','BOND_DUE_BILL_FIX',detach,{transferId:'T',registerEventId:register.id,counterpartyRegisterEventId:'reg-'+other,
   counterpartyRegisteredQuantity:buyer?'0.6':'0.4',dueDate:end,confirmedGrossAmount:'1.09',fxRate:'1.4'});
 const roll=sec('roll','BOND_COUPON_ROLL',end,{fxRate:'1.5'});
 const receipt=sec('receipt','BOND_ISSUER_PAYMENT',end,{amount:buyer?'0.72':'1.09',fxRate:'1.6'});
 const remit=sec('remit','BOND_DUE_BILL_PAYMENT','2027-07-16',{amount:'1.09',fxRate:'1.7',fixEventId:'fix',transferId:'T'});
 const view=(day:string,rate:string)=>reportBundle(e.states.values(),e.instruments,e.modules,{B:'100','FX:GBP':rate},day);
 return{e,openingEvents,view,first,last,register,fix,roll,receipt,remit};
}
for(const side of ['BUY','SELL'] as const)test(side+' book retains actual DVP and account-specific entitlements',()=>{
 const {e,view,first,last,register,fix,roll,receipt,remit}=fixture(side),buy=side==='BUY';
 e.apply(first);e.apply(register);
 const firstReport=view(ex,'1.25');assert.equal(firstReport.accounting[0].bondTransfers![0].pendingQuantity,'0.6');
 assert.equal(firstReport.accounting[0].pendingCurrencyBalances![0].bookAmount,'76.2875');
 e.apply(fix);const fixed=view(detach,'1.4'),tr=fixed.accounting[0].bondTransfers![0];
 assert.equal(tr.issuerFace,buy?'0.72':'1.09');assert.equal(tr.dueFace,'1.09');assert.equal(tr.dueBook,'1.526');
 assert.equal(fixed.openTaxLots.length,buy?1:0);assert.equal(fixed.lotReconciliation[0].reconciled,true);
 e.apply(last);if(buy)e.apply(roll);
 if(!buy)assert.throws(()=>e.apply({...remit,effectiveDate:end}),/eligible open/);
 e.apply(receipt);e.apply(remit);
 const final=view(remit.effectiveDate,'1.7');
 const done=final.accounting[0].bondTransfers![0];
 assert.equal(done.issuerStatus,'PAID');assert.equal(done.dueStatus,'PAID');assert.equal(done.pendingQuantity,'0');
 assert.equal(done.deliveries[1].bookReleased,'76.2875');
 assert.equal(done.dueRealizedFx,buy?'0.327':'-0.327');
 if(!buy){
  assert.equal(done.issuerRealizedFx,'0.218');
  assert.equal(final.accounting[0].foreignCashUnrealized,'45.396544694095905068');
  assert.equal(final.accounting[0].realizedPnl,'0.377455305904094932');
  assert.equal(final.accounting[0].nav,'172.924');
 }
 assert.equal(final.lotReconciliation[0].reconciled,true);
});
test('late actual delivery never posts automatically and a mismatched confirmation rolls back',()=>{
 const {e,first,register,fix,view}=fixture('SELL');
 e.apply(first);e.apply(register);
 const before=structuredClone(e.states.get('P'));
 assert.throws(()=>e.apply({...fix,confirmedGrossAmount:'1.08'}),/passthrough/);
 assert.deepEqual(e.states.get('P'),before);
 e.apply(fix);const later=view('2027-07-20','1.4');
 assert.equal(later.accounting[0].bondTransfers![0].pendingQuantity,'0.6');
 assert.equal(later.accounting[0].bondTransfers![0].dueStatus,'OPEN');
});
test('issuer rounds independently for each register account without a top-up',()=>{
 const penny:Instrument={...bond,couponRate:'0.0002',couponEntitlement:{...bond.couponEntitlement!,couponPerUnit:'0.01'}};
 for(const delivered of ['0.5','1']){
  const {e,first,register,fix,view}=fixture('BUY','1',penny,'0.01','100.01');
  const split=delivered==='0.5',face=split?'0':'0.01';
  e.apply({...first,quantity:delivered,confirmedCleanAmount:split?'50':'100',confirmedAccruedAmount:split?'0':'0.01',confirmedInvoiceAmount:split?'50':'100.01'});
  e.apply({...register,registeredQuantity:delivered});
  e.apply({...fix,counterpartyRegisteredQuantity:split?'0.5':'0',confirmedGrossAmount:'0',fxRate:'1'});
  const v=view(detach,'1'),r=v.bondTransfers![0];
  assert.equal(r.issuerFace,face);assert.equal(r.dueFace,'0');
  assert.equal(r.dueStatus,'NO_CASH_DUE');assert.equal(r.issuerStatus,split?'NO_CASH_DUE':'OPEN');
  assert.equal(v.accounting[0].income,split?'-0.01':'0');
 }
});
test('same-date delivery after register cannot rewrite cutoff; original settlement cannot consume linked trade',()=>{
 const {e,first,register}=fixture('BUY');e.apply(first);e.apply(register);
 const before=structuredClone(e.states.get('P'));
 assert.throws(()=>e.apply({...first,id:'late'}),/after cutoff register/);
 assert.throws(()=>e.apply({id:'old',portfolioId:'P',type:'SETTLE',tradeId:'linked',effectiveDate:ex,recordedAt:ex+'T14:00:00Z',fxRate:'1.25'}),/requires confirmed DVP/);
 assert.deepEqual(e.states.get('P'),before);
});

test('contradictory account evidence, wrong obligation, early cash and duplicate payment are atomic',()=>{
 const {e,first,register,fix,last,roll,receipt,remit}=fixture('BUY');
 const reject=(v:AccountingEvent,pattern:RegExp)=>{const before=structuredClone(e.states.get('P'));assert.throws(()=>e.apply(v),pattern);assert.deepEqual(e.states.get('P'),before)};
 for(const invalid of [
  {...first,transferId:'other'},{...first,tradeId:'wrong'},{...first,quantity:'2'},{...first,confirmedCleanAmount:undefined},
  {...first,confirmedCleanAmount:'39.99'},{...first,confirmedAccruedAmount:'0.68'},{...first,confirmedInvoiceAmount:'40.7'}
 ])reject(invalid,/identity|trade|Delivery|DVP/);
 e.apply(first);
 reject({...register,registeredAccountId:'seller-nominee'},/register/);
 reject({...register,registeredQuantity:'0.5'},/register quantity/);
 e.apply(register);
 for(const invalid of [{...fix,registerEventId:'no'},{...fix,counterpartyRegisterEventId:undefined},{...fix,counterpartyRegisterEventId:register.id},
  {...fix,counterpartyRegisteredQuantity:'0.5'},{...fix,dueDate:undefined},{...fix,dueDate:detach}]){
  reject(invalid,/register|evidence|date|precedes/i);
 }
 reject({...last,effectiveDate:detach},/detachment/);e.apply(fix);
 e.apply({...last,effectiveDate:detach});reject({...last,id:'repeat'},/exceeds/);
 reject({...receipt,effectiveDate:'2027-07-14'},/eligible/);
 e.apply(roll);reject({...receipt,amount:'0.73'},/gross cash/);e.apply(receipt);
 reject({...receipt,id:'duplicate'},/eligible/);reject({...remit,fixEventId:'else'},/eligible/);reject({...remit,amount:'1.1'},/gross cash/);
 e.apply(remit);reject({...remit,id:'duplicate2'},/eligible/);
});
test('opening requires distinct accounts, one transfer and previously settled holdings',()=>{
 const {openingEvents,first}=fixture('SELL'),trade=openingEvents.at(-1)!;
 for(const invalid of [{...trade,registeredAccountId:undefined},{...trade,registeredAccountId:trade.counterpartyAccountId}]){
  const e=new AccountingEngine([bond]);e.replay(openingEvents.slice(0,-1));assert.throws(()=>e.apply(invalid),/evidence|isolated/);
 }
 const pending=new AccountingEngine([bond]);pending.replay(openingEvents.slice(0,2));assert.throws(()=>pending.apply(trade),/isolated/);
 const none=new AccountingEngine([bond]);none.apply(openingEvents[0]);assert.throws(()=>none.apply(first),/Unknown linked/);
});
test('damaged pending balance and missing economic lot reject before journal commit',()=>{
 const {e,first,last,register,fix}=fixture('BUY');e.apply(first);e.apply(register);
 const state=e.states.get('P')!,p=state.positions.get('B')!,lot=p.lots[0];p.lots=[];
 assert.throws(()=>e.apply(fix),/lot no longer intact/);p.lots=[lot];
 delete state.signedAccrualAdjustment;delete lot.income;delete lot.localIncome;
 e.apply(fix);state.pendingTrades.get('linked')!.amount='76.29';
 const old=structuredClone(state);assert.throws(()=>e.apply(last),/residual/);assert.deepEqual(state,old);
});
test('component-rounding fee can make one DVP negative even when the whole sale is nonnegative',()=>{
 const {openingEvents,first}=fixture('SELL');const e=new AccountingEngine([bond]);e.replay(openingEvents.slice(0,-1));
 e.apply({...openingEvents.at(-1)!,price:'0.01',fee:'1.73',confirmedInvoiceAmount:'0'});
 // Half of GBP0.01 clean rounds to zero, .86 accrued, .865 fee rounds to .86.
 // At .51 the fee is .88, accrued .88 and clean .01. The final residual would be negative.
 const before=structuredClone(e.states.get('P'));
 assert.throws(()=>e.apply({...first,quantity:'0.51',confirmedCleanAmount:'0.01',confirmedAccruedAmount:'0.88',confirmedInvoiceAmount:'0.01'}),/exceeds remaining cash/);
 assert.deepEqual(e.states.get('P'),before);
 assert.throws(()=>e.apply({...first,quantity:'0.49',confirmedCleanAmount:'0',confirmedAccruedAmount:'0.84',confirmedInvoiceAmount:'-0.01'}),/Negative DVP/);
});
test('JPY integer DVP allocates actual yen and leaves ledger fractions on acquired carry',()=>{
 const jpy={...bond,currency:'JPY' as const}, {e,first,register,fix,last}=fixture('BUY','0.01',jpy,'2','102');
 e.apply({...first,confirmedAccruedAmount:'1',confirmedInvoiceAmount:'41'});e.apply(register);
 e.apply({...fix,fxRate:'0.012',confirmedGrossAmount:'1'});e.apply({...last,confirmedAccruedAmount:'1',confirmedInvoiceAmount:'61'});
 const result=reportBundle(e.states.values(),e.instruments,e.modules,{B:'100','FX:JPY':'0.012'},last.effectiveDate);
 assert.equal(result.bondTransfers![0].issuerFace,'1');assert.equal(result.bondTransfers![0].dueFace,'1');
 assert.equal(result.accounting[0].income,'0.00228');assert.equal(result.openTaxLots[0].localCurrentSignedAccrualCarry,'0.19');
});

import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';

test('HTTP batch rollback, whole ex sale, historical corrections and reopened mixed-book reports',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'linked-coupon-')),db=join(dir,'test.sqlite');
 async function open(){
  const store=new EventStore(db),server=makeServer(store);
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port;
  return {post:async(path:string,data:unknown,status=200)=>{
   const res=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
   const body=await res.json();assert.equal(res.status,status,JSON.stringify(body));return body;
  },close:async()=>{await new Promise<void>(r=>server.close(()=>r()));store.close()}};
 }
 let app=await open();
 try{
  const {openingEvents,first,last,register,fix,receipt,remit}=fixture('BUY');
  const equity:Instrument={id:'E',name:'Cross-asset control',currency:'USD',assetClass:'equity'};
  await app.post('/instruments',[bond,equity],201);
  const q=(id:string,portfolioId:string,type:AccountingEvent['type'],fields:Partial<AccountingEvent>)=>({id,portfolioId,type,effectiveDate:start,recordedAt:start+'T10:00:00Z',...fields});
  const mix=[q('extra','P','DEPOSIT',{amount:'5'}),q('eq','P','BUY',{instrumentId:'E',settlementDate:start,quantity:'1',price:'5'}),
    q('eq-cash','P','SETTLE',{tradeId:'eq'}),q('other','Q','DEPOSIT',{amount:'7'})];
  await app.post('/events',[...mix,...openingEvents,first,register],201);
  const prices={B:'100',E:'5','FX:GBP':'1.4'},query={asOf:ex,prices,includeJournals:true};
  const before=await app.post('/reports/bundle',query);
  await app.post('/events',[fix,{...last,confirmedInvoiceAmount:'61.02'}],400);
  assert.deepEqual(await app.post('/reports/bundle',query),before);
  await app.post('/events',[fix,last],201);
  const atFix=await app.post('/reports/bundle',{...query,asOf:detach});
  assert.equal(atFix.bondTransfers[0].dueFace,'1.09');assert.equal(atFix.openTaxLots.find((r:{instrumentId:string})=>r.instrumentId==='B').localCurrentSignedAccrualCarry,'-0.09');
  const sell=q('all-out','P','SELL',{instrumentId:'B',effectiveDate:last.effectiveDate,recordedAt:last.recordedAt,settlementDate:last.effectiveDate,
    price:'100',quantity:'1',confirmedAccruedAmount:'-0.07',confirmedInvoiceAmount:'99.93',fxRate:'1.4'});
  const settle=q('all-out-cash','P','SETTLE',{effectiveDate:last.effectiveDate,recordedAt:last.recordedAt,tradeId:sell.id,fxRate:'1.4'});
  await app.post('/events',[sell,settle,receipt,remit],201);
  const finalQuery={...query,asOf:remit.effectiveDate,prices:{...prices,'FX:GBP':'1.7'}};
  const initial=await app.post('/reports/bundle',finalQuery);
  assert.deepEqual(initial.holdings.map((r:{instrumentId:string})=>r.instrumentId),['E']);
  assert.equal(initial.disposalTaxLots[0].localEarnedInterest,'0.02');assert.equal(initial.accounting.find((r:{portfolioId:string})=>r.portfolioId==='P').income,'0.028');
  assert.equal(initial.bondTransfers[0].dueStatus,'PAID');assert.equal(initial.bondTransfers[0].issuerFace,'0.72');
  const correctionDate='2027-08-01T12:00:00Z';
  const reg2={...register,id:'reg2',supersedes:register.id,recordedAt:correctionDate},fix2={...fix,id:'fix2',supersedes:fix.id,recordedAt:correctionDate,dueDate:'2027-07-16'};
  await app.post('/events',[reg2,fix2],201);
  const current=await app.post('/reports/bundle',finalQuery);
  assert.equal(current.bondTransfers[0].registerEventId,'reg2');assert.equal(current.bondTransfers[0].fixEventId,'fix2');
  const oldQuery={...finalQuery,knownAt:'2027-07-31T23:59:59Z'};
  const historical=await app.post('/reports/bundle',oldQuery);
  assert.deepEqual({...historical,knownAt:null},initial);
  const historyInput={flowTiming:'end-of-day',checkpoints:[{date:start,prices},{date:ex,prices},{date:detach,prices},{date:remit.effectiveDate,prices:finalQuery.prices}]};
  const history=await app.post('/reports/ledger-history',historyInput);
  assert.equal(history.snapshots.length,4);assert.equal(history.periods.at(-1).pnlComponents.rounding,'0');
  const total=current.accounting.reduce((s:number,r:{nav:string})=>s+Number(r.nav),0);
  assert.equal(Number(history.snapshots.at(-1).nav),total);
  await app.close();app=await open();
  assert.deepEqual(await app.post('/reports/bundle',oldQuery),historical);
  assert.deepEqual(await app.post('/reports/bundle',finalQuery),current);
  assert.deepEqual(await app.post('/reports/ledger-history',historyInput),history);
 }finally{await app.close();rmSync(dir,{recursive:true,force:true})}
});

import {openBondTransfer} from '../src/core/coupon-transfer.js';
import {D} from '../src/core/money.js';
test('transfer planner cannot open a linked transfer on an already registered position',()=>{
 const {e,openingEvents}=fixture('BUY'),state=e.states.get('P')!,position=state.positions.get('B')!;
 const closed={...position,quantity:'0',bondTransfer:undefined,couponState:{registerEventId:'existing'}};
 assert.throws(()=>openBondTransfer(state,closed,openingEvents.at(-1)!,bond,new D(100),new D('1.72'),new D(0),new D(1)),/isolated/);
});
test('three DVP installments assign the exact cumulative rounding remainder',()=>{
 const {e,first,register,view}=fixture('BUY');
 const amounts=[['.333','33.30','.57','33.87'],['.333','33.30','.58','33.88'],['.334','33.40','.57','33.97']];
 for(const [k,[q,clean,a,cash]] of amounts.entries())
  e.apply({...first,id:'dvp'+k,quantity:'0'+q,confirmedCleanAmount:clean,confirmedAccruedAmount:'0'+a,confirmedInvoiceAmount:cash});
 e.apply({...register,registeredQuantity:'1'});
 const v=view(ex,'1.25').bondTransfers![0];
 assert.deepEqual(v.deliveries.map(d=>d.accrued),['0.57','0.58','0.57']);
 assert.deepEqual(v.deliveries.map(d=>d.bookReleased),['42.3375','42.35','42.4625']);
 assert.equal(v.pendingQuantity,'0');assert.equal(e.states.get('P')!.payable,'0');
});

function paired(){
 function build(side:'BUY'|'SELL'){
  const f=fixture(side),portfolioId=side,prefix=side+'-';
  const adapt=(e:AccountingEvent):AccountingEvent=>({...e,portfolioId,id:prefix+e.id,
    ...(e.tradeId?{tradeId:prefix+e.tradeId}:{}),...(e.registerEventId?{registerEventId:prefix+e.registerEventId}:{}),
    ...(e.counterpartyRegisterEventId?{counterpartyRegisterEventId:(side==='BUY'?'SELL':'BUY')+'-'+e.counterpartyRegisterEventId}:{}),
    ...(e.fixEventId?{fixEventId:prefix+e.fixEventId}:{})});
  return {open:f.openingEvents.map(adapt),first:adapt(f.first),last:adapt(f.last),register:adapt(f.register),fix:adapt(f.fix),
    roll:adapt(f.roll),receipt:adapt(f.receipt),remit:adapt(f.remit)};
 }
 return{buyer:build('BUY'),seller:build('SELL'),engine:new AccountingEngine([bond])};
}
test('two known books may arrive in either order and reconcile declared evidence',()=>{
 for(const reversed of [true,false]){
  const {buyer,seller,engine:e}=paired(),all=[...buyer.open,...seller.open].sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate));
  e.replay(all);
  const [a,b]=reversed?[buyer,seller]:[seller,buyer];
  for(const event of [a.first,a.register,b.first,b.register,a.fix,b.fix,a.last,b.last,buyer.roll,a.receipt,b.receipt,a.remit,b.remit])e.apply(event);
  const rows=reportBundle(e.states.values(),e.instruments,e.modules,{B:'100','FX:GBP':'1.7'},a.remit.effectiveDate).bondTransfers!;
  assert.equal(rows.length,2);
  assert.equal(rows.find(r=>r.side==='BUY')!.dueFace,rows.find(r=>r.side==='SELL')!.dueFace);
 }
});
test('known contradictory transfer ownership, terms, cutoff, register, due and DVP reject',()=>{
 const {buyer:b,seller:s}=paired();
 const run=(extra:AccountingEvent[])=>{const e=new AccountingEngine([bond]);e.replay([...b.open,...s.open.slice(0,-1),...extra]);return e};
 for(const bad of [{registeredAccountId:b.open.at(-1)!.registeredAccountId},{counterpartyAccountId:'else'},
  {transferId:'different'},{price:'99',confirmedInvoiceAmount:'100.72'}])
  assert.throws(()=>run([{...s.open.at(-1)!,...bad}]),/Contradictory|isolated/);
 for(const bad of [{registeredAccountId:' buyer-nominee'},{counterpartyAccountId:'seller-nominee '},{transferId:' T'},{settlementDate:undefined}]){
  const e=new AccountingEngine([bond]);assert.throws(()=>e.replay([...b.open.slice(0,-1),{...b.open.at(-1)!,...bad}]),/evidence|date/i);
 }
 const full=(more:AccountingEvent[])=>run([s.open.at(-1)!,b.first,b.register,...more]);
 assert.throws(()=>full([{...s.register,registeredQuantity:'1'}]),/mirrored custody/);
 const left=[s.first,s.register];
 assert.throws(()=>full([...left,{...b.fix,counterpartyRegisterEventId:'else'}]),/known counterparty/);
 assert.throws(()=>full([...left,b.fix,{...s.fix,counterpartyRegisterEventId:'bad'}]),/known counterparty/);
 assert.throws(()=>full([...left,b.fix,{...s.fix,dueDate:'2027-07-16'}]),/mirrored due-bill/);
 assert.throws(()=>full([...left,b.fix,s.fix,b.last,{...s.last,effectiveDate:'2027-07-09'}]),/cumulative mirrored/);
 assert.throws(()=>full([...left,b.fix,s.fix,b.last,s.last,b.roll,b.receipt,s.receipt,b.remit,{...s.remit,effectiveDate:'2027-07-17'}]),/mirrored remittance/);
});
test('separate register accounts can maintain independent routes; paired corrections preserve knowledge dates',()=>{
 const {buyer:b,seller:s,engine:e}=paired(),a=b.open.at(-1)!;
 const standalone=(prefix:string,own:string,other:string)=>({...a,id:prefix+'trade',portfolioId:prefix,transferId:prefix+'route',registeredAccountId:own,counterpartyAccountId:other});
 const otherFund={...b.open[0],id:'otherfund',portfolioId:'R'};
 e.replay([otherFund,...b.open,standalone('R','other-own','other-counterparty')]);
 assert.equal(e.states.size,2);
 const otherTrade=standalone('R','other-own',a.counterpartyAccountId!);
 assert.throws(()=>new AccountingEngine([bond]).replay([otherFund,...b.open,otherTrade]),/ownership/);
 const state=e.states.get('BUY')!,p=state.positions.get('B')!;
 assert.throws(()=>openBondTransfer(state,p,{...a,settlementDate:undefined},bond,new D(100),new D(1),new D(0),new D(1)),/date/i);
 const initial=[...b.open,...s.open,b.first,b.register,s.first,s.register,b.fix,s.fix,b.last,s.last,b.roll,b.receipt,s.receipt,b.remit,s.remit];
 const correctedAt='2027-08-01T12:00:00Z';
 const amendments=[{...b.register,id:'B-reg-new',supersedes:b.register.id,recordedAt:correctedAt},
  {...s.fix,id:'S-fix-new',counterpartyRegisterEventId:b.register.id,supersedes:s.fix.id,recordedAt:correctedAt}];
 const all=[...initial,...amendments];
 const corrected=new AccountingEngine([bond]);corrected.replay(all);
 assert.equal(corrected.states.get('SELL')!.positions.get('B')!.bondTransfer!.counterpartyRegisterEventId,'B-reg-new');
 corrected.replay(all,{knownAt:'2027-07-31T23:59:59Z'});
 assert.equal(corrected.states.get('SELL')!.positions.get('B')!.bondTransfer!.counterpartyRegisterEventId,b.register.id);
});
