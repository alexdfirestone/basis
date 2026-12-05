import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingEngine } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import type { ShortSelector } from '../src/core/financing-types.js';
import { consolidate } from '../src/reports/reports.js';
import { reportBundle } from '../src/reports/bundle.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { eventSchema } from '../src/api/schemas.js';

const equity:Instrument={id:'E',assetClass:'equity',name:'Equity',currency:'USD'};
function base(id:string,type:AccountingEvent['type'],day:number):AccountingEvent {
  const date='2025-03-'+String(day).padStart(2,'0');
  return {id,type,effectiveDate:date,recordedAt:date+'T00:00:00Z',portfolioId:'P'};
}
const fund={...base('fund','DEPOSIT',1),amount:'1000'};
function borrowed(id:string,units:string,day=2):AccountingEvent {
  const e=base(id,'BORROW_OPEN',day);
  return {...e,instrumentId:'E',contractId:'C',quantity:units,settlementDate:e.effectiveDate,allocationId:id,counterpartyId:'L',fundingProfile:'PREFUNDED_ONLY'};
}
function trade(id:string,type:'SHORT_OPEN'|'SHORT_COVER',qty:string,price:string,fee:string,day:number,allocationId='bor'):AccountingEvent {
  const e=base(id,type,day);
  return {...e,instrumentId:'E',contractId:'C',quantity:qty,price,fee,currency:'USD',fxRate:'1',settlementDate:e.effectiveDate,
    confirmedInvoiceAmount:new D(qty).mul(price).toFixed(),confirmedAccruedAmount:'0',
    ...(type==='SHORT_OPEN'?{openingCashPolicy:'GROSS_RECEIPT_THEN_FEE_V1',borrowAllocations:[{allocationId,quantity:qty}]}:{selectorProfile:'FIFO'})};
}
function returned(id:string,units:string,day:number):AccountingEvent {
  const e=base(id,'BORROW_RETURN',day);
  return {...e,instrumentId:'E',contractId:'C',quantity:units,settlementDate:e.effectiveDate,borrowAllocations:[{allocationId:'bor',quantity:units}]};
}
const book=[fund,borrowed('bor','100'),trade('A','SHORT_OPEN','100','10','5',2),trade('cover','SHORT_COVER','40','8','2',4),returned('ret','40',4)];
function report(engine:AccountingEngine,mark:string) {
  return reportBundle(engine.states.values(),engine.instruments,engine.modules,{E:mark},'2025-03-05');
}
test('B01 actual fee provenance, signed holdings, partial custody return and frozen date NAV',()=>{
  const engine=new AccountingEngine([equity]);for(const e of book){assert.ok(eventSchema.safeParse(e).success);engine.apply(e)}
  const r=report(engine,'9'),a=r.accounting[0],f=a.financing!;
  assert.deepEqual([a.cash,a.costBasis,a.marketValue,a.realizedPnl,a.unrealizedPnl,a.fees,a.nav],['1673','-600','-540','80','60','7','1133']);
  assert.deepEqual([f.covers[0].allocatedOpeningFeesLocal,f.covers[0].coverFeesLocal,f.shortLots[0].remainingOpeningFeeProvenanceUsd],['2','2','3']);
  assert.deepEqual([f.custody[0].deliveredShort,f.custody[0].borrowedCustody,f.custody[0].returned],['60','0','40']);
  assert.equal(r.holdings[0].quantity,'-60');assert.equal(r.lotReconciliation[0].reconciled,true);
  f.shortLots[0].allocations[0].remainingQuantity='oops';assert.equal(report(engine,'9').accounting[0].financing!.shortLots[0].allocations[0].remainingQuantity,'60');
  engine.apply(trade('final','SHORT_COVER','60','9','3',5));engine.apply(returned('ret2','60',5));
  const final=report(engine,'9').accounting[0];assert.deepEqual([final.nav,final.realizedPnl,final.fees,final.financing!.shortLots[0].remainingQuantity],['1130','140','10','0']);
});
test('B02 independent frozen selector outcomes and short cohort lineage',()=>{
  const opening=[fund,borrowed('bor','150'),trade('A','SHORT_OPEN','100','10','0',2),trade('B','SHORT_OPEN','50','12','0',2)];
  const cases:[ShortSelector,string,string,string][]=[['FIFO','90','10','50'],['LIFO','190','60','0'],['OPENING_PROCEEDS_DESC','190','60','0'],
    ['OPENING_PROCEEDS_ASC','90','10','50'],['SIGNED_ACCOUNTING_BASIS_DESC','90','10','50'],['SIGNED_ACCOUNTING_BASIS_ASC','190','60','0'],
    ['POOLED_AVERAGE','150','40','20'],['SPECIFIC','170','50','10']];
  for(const [selectorProfile,gain,a,b] of cases){
    const close={...trade('cover','SHORT_COVER','90','9','0',3),selectorProfile,...(selectorProfile==='SPECIFIC'?{lotSelections:[{lotId:'A',quantity:'50'},{lotId:'B',quantity:'40'}]}:{})};
    const engine=new AccountingEngine([equity]);engine.replay([...opening,close]);const r=report(engine,'9').accounting[0];
    assert.deepEqual([r.nav,r.realizedPnl,...r.financing!.shortLots.map(l=>l.remainingQuantity)],['1250',gain,a,b]);
  }
});
test('B04 separate short security, cash FX and cost-basis realization',()=>{
  const instrument={...equity,currency:'EUR'};
  const events=[{...fund,amount:'1000',currency:'EUR',fxRate:'1.25'},borrowed('bor','100'),
    {...trade('A','SHORT_OPEN','100','10','0',2),currency:'EUR',fxRate:'1.25'},
    {...trade('c','SHORT_COVER','100','9','0',3),currency:'EUR',fxRate:'1.5'}];
  const engine=new AccountingEngine([instrument]);engine.replay(events);
  const r=reportBundle(engine.states.values(),engine.instruments,engine.modules,{'FX:EUR':'1.5'},'2025-03-03').accounting[0];
  const c=r.financing!.covers[0];
  assert.deepEqual([r.nav,r.realizedPnl,r.unrealizedPnl,c.securityTradingPnlUsd,c.securityFxPnlUsd,c.cashFxPnlUsd],['1650','125','275','150','-250','225']);
});
test('invalid allocation, specific lot, funding and invoice leave all ledger state unchanged; partially applied batch rolls back',()=>{
  const engine=new AccountingEngine([equity]);engine.replay(book.slice(0,3));
  const before=structuredClone(engine.states);
  const cover=trade('bad','SHORT_COVER','100','10','0',4);
  for(const e of [{...cover,contractId:'unknown'}, {...cover,fee:'0.001'}, {...cover,confirmedInvoiceAmount:'999'},
    {...cover,price:'100',confirmedInvoiceAmount:'10000'}, {...cover,selectorProfile:'SPECIFIC' as const,lotSelections:[{lotId:'fake',quantity:'100'}]}, returned('tooSoon','1',4)]){
    assert.throws(()=>engine.apply(e));assert.deepEqual(engine.states,before);
  }
  assert.throws(()=>engine.prepareBatch([book[3],returned('early','41',4)]));assert.deepEqual(engine.states,before);
  const h=ledgerHistory([equity],book,{flowTiming:'end-of-day',checkpoints:[{date:'2025-03-01',prices:{}},{date:'2025-03-04',prices:{E:'9'}}]});
  assert.equal(h.periods[0].pnl,'133');assert.equal(h.periods[0].periodReturn,'0.133');
});

test('explicit opening cash policies distinguish withheld fees and independently spent foreign fees',()=>{
  const instrument={...equity,currency:'EUR'};
  const prefix=[{...fund,amount:'100',currency:'EUR',fxRate:'1'},borrowed('bor','10')];
  const open={...trade('A','SHORT_OPEN','10','10','10',2),currency:'EUR',fxRate:'2'};
  for(const [openingCashPolicy,basis,realized,unrealized] of [
    ['NET_PROCEEDS_WITHHELD_FEE_V1','280','0','100'],['GROSS_RECEIPT_THEN_FEE_V1','285','5','95']] as const){
    const e=new AccountingEngine([instrument]);e.replay([...prefix,{...open,openingCashPolicy}]);
    const r=reportBundle(e.states.values(),e.instruments,e.modules,{E:'10','FX:EUR':'2'},'2025-03-02').accounting[0];
    assert.deepEqual([r.foreignCashBasis,r.realizedPnl,r.unrealizedPnl,r.nav,r.financing!.shortLots[0].openingCashPolicy],[basis,realized,unrealized,'180',openingCashPolicy]);
  }
  const engine=new AccountingEngine([instrument]);engine.replay(prefix);
  assert.throws(()=>engine.apply({...open,openingCashPolicy:undefined}),/opening cash policy/);
});
test('B03 manufactured cash entitlement survives closed borrow, partial and final settlement',()=>{
  const register:AccountingEvent={...base('dist','MANUFACTURED_DISTRIBUTION_REGISTER',3),contractId:'C',instrumentId:'E',
    obligationId:'div',sourceCorporateEventId:'corpdiv',cutoff:'2025-03-03',payDate:'2025-03-05',currency:'USD',fxRate:'1',
    registeredQuantity:'100',cashPerShare:'0.50',confirmedGrossAmount:'50'};
  const engine=new AccountingEngine([equity],{financingAudit:true});
  engine.replay([fund,borrowed('bor','100'),trade('A','SHORT_OPEN','100','10','0',2),register]);
  assert.equal(report(engine,'9.5').accounting[0].nav,'1000');
  engine.apply(trade('cover','SHORT_COVER','100','9','0',4));engine.apply(returned('all','100',4));
  const r=report(engine,'9').accounting[0];
  assert.deepEqual([r.cash,r.payable,r.nav,r.realizedPnl,r.income,r.financing!.obligations[0].remainingLocal],['1100','50','1050','100','-50','50']);
  const payment:AccountingEvent={...base('pay1','FINANCING_PAYMENT',5),contractId:'C',instrumentId:'E',obligationId:'div',amount:'20',currency:'USD',fxRate:'1'};
  engine.apply(payment);assert.equal(report(engine,'9').accounting[0].financing!.obligations[0].status,'PARTIAL');
  assert.throws(()=>engine.apply({...payment,id:'over',amount:'31'}));
  engine.apply({...payment,id:'pay2',amount:'30'});const out=report(engine,'9').accounting[0];
  assert.deepEqual([out.cash,out.nav,out.payable,out.financing!.obligations[0].settlementIds],['1050','1050','0',['pay1','pay2']]);
});
test('B05 foreign refundable collateral preserves cash pool historical cost on return',()=>{
  const engine=new AccountingEngine([{...equity,currency:'EUR'}],{financingAudit:true});
  const margin:AccountingEvent={...base('post','CASH_COLLATERAL_POST',3),allocationId:'margin',contractId:'C',instrumentId:'E',currency:'EUR',fxRate:'1.25',amount:'400',settlementDate:'2025-03-03'};
  engine.replay([{...fund,currency:'EUR',fxRate:'1.25'},borrowed('bor','1'),margin]);
  const snapshot=()=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{'FX:EUR':'1.5'},'2025-03-05',{includeFinancing:true}).accounting[0];
  const v=snapshot();assert.deepEqual([v.cash,v.receivable,v.foreignCashUnrealized,v.financingFxUnrealized,v.nav],['900','600','150','100','1500']);
  engine.apply({...margin,...base('release','CASH_COLLATERAL_RETURN',4),settlementDate:'2025-03-04',fxRate:'1.5'});
  const r=snapshot();assert.deepEqual([r.cash,r.foreignCashBasis,r.realizedPnl,r.unrealizedPnl,r.financing!.collateral[0].status],['1500','1350','100','150','RETURNED']);
});
test('B08 unsold physical borrow has matching manufactured and issuer cash claims, standalone borrow fee',()=>{
  const engine=new AccountingEngine([equity]);engine.replay([fund,borrowed('bor','10')]);
  const reg:AccountingEvent={...base('d','MANUFACTURED_DISTRIBUTION_REGISTER',3),contractId:'C',instrumentId:'E',obligationId:'div',sourceCorporateEventId:'co',
    cutoff:'2025-03-03',payDate:'2025-03-04',currency:'USD',fxRate:'1',registeredQuantity:'10',cashPerShare:'1',confirmedGrossAmount:'10'};
  engine.apply(reg);assert.throws(()=>engine.apply({...reg,id:'duplicate'}));
  const registered=report(engine,'10').accounting[0];assert.deepEqual([registered.receivable,registered.payable,registered.nav,registered.income],['10','10','1000','0']);
  assert.deepEqual(registered.financing!.income.map(i=>i.usdEarnedIncomeOrExpense),['0','0']);
  const payment:AccountingEvent={...base('p1','FINANCING_PAYMENT',4),contractId:'C',instrumentId:'E',obligationId:JSON.stringify(['div','ISSUER']),amount:'10',currency:'USD',fxRate:'1'};
  engine.apply(payment);engine.apply({...payment,obligationId:'div',id:'p2'});engine.apply(returned('all','10',4));
  const fee:AccountingEvent={...base('accrue','BORROW_FEE_ACCRUAL',5),contractId:'C',instrumentId:'E',obligationId:'charge',periodStart:'2025-03-02',periodEnd:'2025-03-05',payDate:'2025-03-05',currency:'USD',fxRate:'1',amount:'1'};
  engine.apply(fee);assert.throws(()=>engine.apply({...fee,id:'duplicate fee',obligationId:'charge2'}));
  engine.apply({...payment,...base('p3','FINANCING_PAYMENT',5),obligationId:'charge',amount:'1'});
  assert.equal(report(engine,'10').accounting[0].nav,'999');
});
test('B06 fixed bond short separates clean basis, original accrued proceeds and released coupon carry',()=>{
  const bond:Instrument={id:'E',name:'Quarterly fixed',assetClass:'bond',currency:'USD',issueDate:'2025-01-01',maturityDate:'2026-01-01',
    faceValue:'100',couponRate:'0.2',couponFrequency:4,dayCount:'ACT/ACT ICMA'};
  const at=(e:AccountingEvent,date:string):AccountingEvent=>({...e,effectiveDate:date,recordedAt:date+'T12:00:00Z',...(e.settlementDate?{settlementDate:date}:{})});
  const engine=new AccountingEngine([bond],{financingAudit:true});
  const report=(asOf:string)=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{E:'97'},asOf,{includeFinancing:true}).accounting[0];
  engine.replay([at(fund,'2025-02-01'),at({...borrowed('bor','10'),entitlementProfile:'SAME_DAY_SCHEDULED_COUPON_RESET_V1'},'2025-02-06'),
    at({...trade('A','SHORT_OPEN','10','98','0',2),confirmedAccruedAmount:'20',confirmedInvoiceAmount:'1000'},'2025-02-06'),
    at({...trade('first','SHORT_COVER','4','97','0',3),confirmedAccruedAmount:'12',confirmedInvoiceAmount:'400'},'2025-02-24'),at(returned('r1','4',3),'2025-02-24')]);
  const partial=report('2025-02-24');
  assert.deepEqual([partial.cash,partial.realizedPnl,partial.unrealizedPnl,partial.income,partial.nav,partial.financing!.shortAccruedLiability],['1600','4','6','-4','1000','18']);
  const final=at(trade('close','SHORT_COVER','6','97','0',4),'2025-04-01');
  assert.throws(()=>engine.apply(final),/coupon reset/);
  const register=at({...base('coupon','MANUFACTURED_DISTRIBUTION_REGISTER',3),contractId:'C',instrumentId:'E',obligationId:'coupon',
    sourceCorporateEventId:'issuer',cutoff:'2025-04-01',payDate:'2025-04-02',currency:'USD',fxRate:'1',registeredQuantity:'6',cashPerShare:'5',confirmedGrossAmount:'30'},'2025-04-01');
  engine.apply(register);const reset=report('2025-04-01');assert.deepEqual([reset.income,reset.nav,reset.payable,reset.financing!.shortLots[0].currentSignedAccruedCarryUsd],['-22','988','30','0']);
  const holding=reportBundle(engine.states.values(),engine.instruments,engine.modules,{E:'97'},'2025-04-01').holdings[0];
  assert.deepEqual([holding.recognizedIncome,holding.localRecognizedIncome],['-22','-22']);
  engine.apply(final);engine.apply(at(returned('r2','6',4),'2025-04-01'));
  const closed=report('2025-04-01');assert.deepEqual([closed.financing!.covers[1].consumedLocalAccruedProceeds,closed.income,closed.nav],['12','-22','988']);
  engine.apply(at({...base('p','FINANCING_PAYMENT',4),contractId:'C',instrumentId:'E',obligationId:'coupon',amount:'30',currency:'USD',fxRate:'1'},'2025-04-02'));
  assert.equal(report('2025-04-02').cash,'988');
});
test('B07 owned lots remain invested during physical loan, restricted refundable cash cannot fund a withdrawal',()=>{
  const engine=new AccountingEngine([equity],{financingAudit:true});const e=(id:string,type:AccountingEvent['type'],day:number,fields:Partial<AccountingEvent>):AccountingEvent=>({...base(id,type,day),...fields});
  const L={contractId:'C',instrumentId:'E'},ccy={...L,currency:'USD',fxRate:'1'};
  engine.replay([fund,e('buy','BUY',2,{instrumentId:'E',quantity:'100',price:'10',settlementDate:'2025-03-02'}),e('settle','SETTLE',2,{tradeId:'buy'}),
    e('lend','LEND_OPEN',3,{...L,lotId:'buy',counterpartyId:'B',quantity:'40',allocationId:'loan',fundingProfile:'PREFUNDED_ONLY',settlementDate:'2025-03-03'}),
    e('margin','CASH_COLLATERAL_RECEIVE',3,{...ccy,allocationId:'margin',amount:'450',settlementDate:'2025-03-03'})]);
  assert.throws(()=>engine.apply(e('spend','WITHDRAWAL',3,{amount:'1'})),/Insufficient cash/);
  assert.throws(()=>engine.apply(e('sell','SELL',3,{instrumentId:'E',quantity:'61',price:'10',settlementDate:'2025-03-03'})),/loaned/);
  const report=()=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{E:'9'},'2025-03-07',{includeFinancing:true}).accounting[0];
  const before=report();assert.deepEqual([before.cash,before.payable,before.financing!.ownedLots![0].availableSettledQuantity,before.financing!.cash![0].restrictedLocal],['450','450','60','450']);
  engine.apply(e('d','LENDER_DISTRIBUTION_REGISTER',4,{...ccy,obligationId:'div',sourceCorporateEventId:'issuer',cutoff:'2025-03-04',payDate:'2025-03-05',registeredQuantity:'100',cashPerShare:'1',confirmedGrossAmount:'100'}));
  const due=report();assert.deepEqual([due.cash,due.receivable,due.income,due.nav],['450','100','100','1000']);
  for(const [id,amt] of [['div','40'],[JSON.stringify(['div','ISSUER']),'60']])engine.apply(e('p'+id,'FINANCING_PAYMENT',5,{...ccy,obligationId:id,amount:amt}));
  for(const [kind,id,amount] of [['LENDING_FEE_ACCRUAL','fee','5'],['COLLATERAL_REBATE_ACCRUAL','rebate','2']] as const){
    engine.apply(e(id,kind,5,{...ccy,obligationId:id,amount,periodStart:'2025-03-03',periodEnd:'2025-03-05',payDate:'2025-03-05'}));
    engine.apply(e('p'+id,'FINANCING_PAYMENT',5,{...ccy,obligationId:id,amount}));
  }
  assert.deepEqual([report().cash,report().financing!.cash![0].availableUnrestrictedLocal],['553','103']);
  engine.apply(e('recall','LEND_RECALL',6,{...L,allocationId:'loan',quantity:'40',settlementDate:'2025-03-06'}));assert.equal(report().financing!.custody[0].pendingReceive,'40');
  engine.apply(e('return','LEND_RETURN',7,{...L,allocationId:'loan',quantity:'40',settlementDate:'2025-03-07'}));
  engine.apply(e('refund','CASH_COLLATERAL_REFUND',7,{...ccy,allocationId:'margin',amount:'450',settlementDate:'2025-03-07'}));
  assert.deepEqual([report().cash,report().nav,report().financing!.ownedLots![0].availableSettledQuantity],['103','1003','100']);
});
test('core rejects malformed financing terms and instructions with unchanged state',()=>{
  const wrongCurrency={...equity,id:'E2',currency:'EUR'};
  const fixed:Instrument={id:'D',name:'debt',assetClass:'bond',currency:'USD',couponRate:'0.05',faceValue:'100',couponFrequency:2,issueDate:'2025-01-01',maturityDate:'2028-01-01',dayCount:'ACT/365'};
  const engine=new AccountingEngine([equity,wrongCurrency,fixed]);engine.replay(book.slice(0,3));
  const borrow=borrowed('second','1'),open=trade('bad','SHORT_OPEN','1','10','0',2),cover=trade('bad','SHORT_COVER','1','10','0',2);
  const specific={...cover,selectorProfile:'SPECIFIC' as const};
  const cases:[AccountingEvent,RegExp][]=[
    [{...borrow,contractId:''},/contractId/],[{...borrow,instrumentId:undefined},/security/],[{...borrow,allocationId:undefined},/allocationId/],
    [{...borrow,amount:'0'},/Unsupported amount/],[{...borrow,settlementDate:'2025-03-03'},/same-day/],
    [{...borrow,instrumentId:'D'},/unadjusted regular/],[{...borrow,instrumentId:'E2'},/Wrong instrument/],
    [{...borrow,entitlementProfile:'SAME_DAY_SCHEDULED_COUPON_RESET_V1'},/entitlement profile/],
    [{...borrow,fundingProfile:undefined},/funding/],[{...borrow,counterpartyId:'other'},/counterparties/],[{...borrow,allocationId:'bor'},/Duplicate delivered/],
    [{...open,borrowAllocations:[]},/Explicit delivered/],[{...open,borrowAllocations:[{allocationId:'bor',quantity:'1',extra:'1'} as never]},/Invalid borrow/],
    [{...open,borrowAllocations:[{allocationId:'bor',quantity:'0.5'},{allocationId:'bor',quantity:'0.5'}]},/Duplicate borrow/],
    [{...open,borrowAllocations:[{allocationId:'bor',quantity:'0.5'}]},/match event quantity/],
    [{...open,currency:'EUR'},/Invoice currency/],[{...open,fxRate:'2'},/USD transaction FX/],
    [{...open,fee:'11',openingCashPolicy:'NET_PROCEEDS_WITHHELD_FEE_V1'},/Withheld short fee/],
    [{...cover,selectorProfile:'HIFO' as never},/Explicit short selector/],[{...specific,lotSelections:undefined},/exact short lot/],
    [{...specific,lotSelections:[]},/Missing short/],[{...specific,lotSelections:[{lotId:'A',quantity:'1',junk:'1'} as never]},/Invalid short selection/],
    [{...specific,lotSelections:[{lotId:'A',quantity:'101'}]},/Overcover/],[{...specific,lotSelections:[{lotId:'A',quantity:'0.5'}]},/equal cover quantity/],
    [{...cover,quantity:'101',confirmedInvoiceAmount:'1010'},/exceeds open shorts/],
  ];
  const before=structuredClone(engine.states);
  for(const [event,reason] of cases){assert.throws(()=>engine.apply(event),reason);assert.deepEqual(engine.states,before)}
});
test('contract custody releases proportional units in stable delivery date and ID order despite shuffled allocation instructions',()=>{
  const engine=new AccountingEngine([equity]);engine.replay([fund,borrowed('z','2'),borrowed('b','2'),borrowed('a','2',3),
    {...trade('A','SHORT_OPEN','6','8','0',3),borrowAllocations:[{allocationId:'a',quantity:'2'},{allocationId:'z',quantity:'2'},{allocationId:'b',quantity:'2'}]},
    trade('c','SHORT_COVER','1','9','0',4)]);
  const rows=report(engine,'9').accounting[0].financing!.custody;
  assert.deepEqual(rows.map(c=>[c.allocationId,c.borrowedCustody]),[['z','0.333333333333333334'],['b','0.333333333333333333'],['a','0.333333333333333333']]);
});
test('cash and claim guards reject precision, profile, timing, overpayments and duplicate claims without mutating ledger',()=>{
  const en=new AccountingEngine([equity]);en.replay(book.slice(0,2));
  const cc={instrumentId:'E',contractId:'C',currency:'USD',fxRate:'1'};
  const margin={...base('m','CASH_COLLATERAL_POST',3),...cc,amount:'10',allocationId:'coll',settlementDate:'2025-03-03'};
  en.apply(margin);
  const fee={...base('fee','BORROW_FEE_ACCRUAL',3),...cc,obligationId:'fee',periodStart:'2025-03-02',periodEnd:'2025-03-03',payDate:'2025-03-03',amount:'1'};
  const reg={...base('d','MANUFACTURED_DISTRIBUTION_REGISTER',3),...cc,obligationId:'div',sourceCorporateEventId:'corp',cutoff:'2025-03-03',payDate:'2025-03-03',registeredQuantity:'100',cashPerShare:'1',confirmedGrossAmount:'100'};
  for(const [event,reason] of [
    [{...margin,id:'a',contractId:''},/identifier/],[{...margin,id:'a',quantity:'0'},/Unsupported/],[{...margin,id:'a',contractId:'wrong'},/Unknown financing/],
    [{...margin,id:'a',type:'CASH_COLLATERAL_RECEIVE'},/role/],[{...margin,id:'a',currency:'GBP'},/currency or FX/],
    [{...margin,id:'a',amount:'0.001'},/minor unit/],[{...margin,id:'a',settlementDate:'2025-03-04'},/same-day/],
    [{...margin,id:'a'},/Duplicate cash/],[{...margin,id:'a',type:'CASH_COLLATERAL_RETURN',amount:'11'},/exceeds posted/],
    [{...fee,payDate:undefined},/Invalid date/],[{...fee,payDate:'2025-03-02'},/precedes/],[{...fee,periodStart:undefined},/Invalid date/],
    [{...fee,periodEnd:undefined},/Invalid date/],[{...reg,registeredQuantity:'1'},/quantity or amount/],
  ] as [AccountingEvent,RegExp][]){const before=structuredClone(en.states);assert.throws(()=>en.apply(event),reason);assert.deepEqual(en.states,before)}
  en.apply({...margin,id:'partial',type:'CASH_COLLATERAL_RETURN',amount:'4'});
  assert.equal(report(en,'10').accounting[0].financing!.collateral[0].status,'PARTIAL');
  en.apply(fee);assert.throws(()=>en.apply({...reg,obligationId:'fee'}),/Duplicate financing obligation/);
  en.apply(reg);assert.throws(()=>en.apply(returned('late','1',3)),/closing entitlement/);
});
test('lender must deliver unpledged owned settled units, and recalls reserve without creating funding',()=>{
  const en=new AccountingEngine([equity]);en.replay([fund,{...base('buy','BUY',2),instrumentId:'E',quantity:'100',price:'10',settlementDate:'2025-03-03'}]);
  const l={...base('lend','LEND_OPEN',3),instrumentId:'E',contractId:'L',allocationId:'loan',counterpartyId:'cp',lotId:'buy',quantity:'30',settlementDate:'2025-03-03',fundingProfile:'PREFUNDED_ONLY' as const};
  assert.throws(()=>en.apply(l),/settled/);en.apply({...base('settle','SETTLE',3),tradeId:'buy'});
  assert.throws(()=>en.apply({...l,quantity:'101'}),/free units/);
  assert.throws(()=>en.apply({...l,instrumentId:undefined}),/same-day equity/);assert.throws(()=>en.apply({...l,lotId:'unknown'}),/settled/);
  en.apply(l);const recall={...base('rec','LEND_RECALL',3),instrumentId:'E',contractId:'L',quantity:'25',allocationId:'loan',settlementDate:'2025-03-03'};
  en.apply(recall);assert.throws(()=>en.apply({...recall,id:'dup'}),/unrecalled/);assert.throws(()=>en.apply({...recall,id:'bad',quantity:'31'}),/exceeds outstanding/);
  assert.throws(()=>en.apply({...l,id:'other'}),/duplicate allocation/);
  assert.throws(()=>en.apply({...l,id:'other',allocationId:'other',counterpartyId:'other'}),/contract/);
  en.apply({...l,id:'second',allocationId:'second',quantity:'1'});
  en.apply({...borrowed('borrow','1',3),contractId:'other'});
  assert.throws(()=>en.apply({...l,id:'conflict',contractId:'other'}),/Wrong lending contract/);
  const cc={contractId:'L',instrumentId:'E',currency:'USD',fxRate:'1'};
  const reg={...base('d','LENDER_DISTRIBUTION_REGISTER',4),...cc,obligationId:'d',sourceCorporateEventId:'issuer',cutoff:'2025-03-04',payDate:'2025-03-05',registeredQuantity:'100',cashPerShare:'1',confirmedGrossAmount:'100'};
  assert.throws(()=>en.apply({...reg,registeredQuantity:'99'}),/lender distribution/);
  en.apply({...l,...base('third','LEND_OPEN',3),allocationId:'third',contractId:'L2',quantity:'1'});assert.throws(()=>en.apply(reg),/Multiple lenders/);
  en.apply({...recall,...base('return','LEND_RETURN',3),contractId:'L2',allocationId:'third',quantity:'1'});
  en.apply({...base('buy2','BUY',4),instrumentId:'E',quantity:'1',price:'0',settlementDate:'2025-03-04'});assert.throws(()=>en.apply(reg),/Unsettled owned/);
  en.apply({...base('settle2','SETTLE',4),tradeId:'buy2'});en.apply({...reg,confirmedGrossAmount:'101',registeredQuantity:'101'});
  assert.throws(()=>en.apply({...recall,...base('late','LEND_RETURN',4),settlementDate:'2025-03-04'}),/after distribution cutoff/);
  assert.throws(()=>en.apply({...reg,id:'otherreg',contractId:'L2',obligationId:'other'}),/Duplicate issuer allocation/);
  assert.throws(()=>en.apply({...base('corp','EQUITY_SPLIT',5),instrumentId:'E',ratio:'2'}),/corporate action/);
});
test('bond reset is scheduled, cannot repeat across corporate IDs, and overdue borrowed bonds require delivery',()=>{
  const bond:Instrument={...equity,assetClass:'bond',couponRate:'0.20',couponFrequency:4,faceValue:'100',dayCount:'ACT/ACT ICMA',issueDate:'2025-01-01',maturityDate:'2026-01-01'};
  const en=new AccountingEngine([bond]);
  en.replay([fund,{...borrowed('bor','10'),entitlementProfile:'SAME_DAY_SCHEDULED_COUPON_RESET_V1'}]);
  const reg:AccountingEvent={...base('coupon','MANUFACTURED_DISTRIBUTION_REGISTER',4),contractId:'C',instrumentId:'E',obligationId:'coupon',sourceCorporateEventId:'issuer',
    cutoff:'2025-03-04',payDate:'2025-04-02',currency:'USD',fxRate:'1',registeredQuantity:'10',cashPerShare:'5',confirmedGrossAmount:'50'};
  assert.throws(()=>en.apply(reg),/scheduled coupon/);
  const reset={...reg,effectiveDate:'2025-04-01',recordedAt:'2025-04-01T00:00:00Z',cutoff:'2025-04-01'};en.apply(reset);
  assert.throws(()=>en.apply({...reset,id:'duplicate',obligationId:'other',sourceCorporateEventId:'other'}),/scheduled coupon/);
  assert.throws(()=>reportBundle(en.states.values(),en.instruments,en.modules,{E:'97'},'2026-01-01'),/before maturity/);
});
test('supplied marks and module valuations independently validate both clean and accrual',()=>{
  const en=new AccountingEngine([equity]);en.replay(book.slice(0,3));const mods=new Map(en.modules);
  assert.throws(()=>reportBundle(en.states.values(),en.instruments,mods,{},'2025-03-05'),/short mark/);
  mods.set('equity',{...mods.get('equity')!,marketValue:()=>'-1'});
  assert.throws(()=>reportBundle(en.states.values(),en.instruments,mods,{E:'9'},'2025-03-05'),/Invalid short security mark/);
  assert.throws(()=>reportBundle(en.states.values(),en.instruments,en.modules,{E:'9'},'2025-03-05',{includeFinancing:true}),/requires financingAudit/);
  const bond:Instrument={...equity,assetClass:'bond',couponRate:'0.2',couponFrequency:4,faceValue:'100',dayCount:'ACT/ACT ICMA',issueDate:'2025-01-01',maturityDate:'2026-01-01'};
  const b=new AccountingEngine([bond]);const date='2025-02-06';
  b.replay([{...borrowed('bor','10'),effectiveDate:date,settlementDate:date,entitlementProfile:'SAME_DAY_SCHEDULED_COUPON_RESET_V1'},
    {...trade('A','SHORT_OPEN','10','98','0',2),effectiveDate:date,settlementDate:date,confirmedInvoiceAmount:'1000',confirmedAccruedAmount:'20'}]);
  const bm=new Map(b.modules);bm.set('bond',{...bm.get('bond')!,accruedInterest:()=>'-2'});
  assert.throws(()=>reportBundle(b.states.values(),b.instruments,bm,{E:'98'},date),/Invalid short accrued mark/);
});
test('financing audit records foreign pooled cash, settled basis and pending trades separately',()=>{
  const eur={...equity,id:'EUR',currency:'EUR'};
  const fundSecurity:Instrument={...equity,id:'F',assetClass:'fund'};
  const en=new AccountingEngine([equity,eur,fundSecurity],{financingAudit:true});
  en.replay([fund,{...base('fx','FX_SPOT',2),payCurrency:'USD',receiveCurrency:'EUR',payAmount:'400',receiveAmount:'400',fxRates:{EUR:'1'}},
    {...base('buy','BUY',3),instrumentId:'EUR',quantity:'10',price:'10',fxRate:'1',settlementDate:'2025-03-04'},
    {...base('buyusd','BUY',3),instrumentId:'E',quantity:'10',price:'10',settlementDate:'2025-03-04'},
    {...base('fundBuy','BUY',3),instrumentId:'F',quantity:'10',price:'1',settlementDate:'2025-03-04'}]);
  const prices={E:'10',EUR:'11','FX:EUR':'1.1',F:'1'};
  const report=()=>reportBundle(en.states.values(),en.instruments,en.modules,prices,'2025-03-06',{includeFinancing:true}).accounting[0].financing!;
  let f=report();assert.equal(f.pending!.length,3);
  for(const id of ['buy','buyusd','fundBuy'])en.apply({...base('s'+id,'SETTLE',4),tradeId:id,...(id==='buy'?{fxRate:'1.1'}:{})});
  en.apply({...base('sell','SELL',5),instrumentId:'EUR',quantity:'2',price:'11',fxRate:'1.1',settlementDate:'2025-03-06'});
  en.apply({...base('sellUsd','SELL',5),instrumentId:'E',quantity:'1',price:'11',settlementDate:'2025-03-06'});
  f=report();const cash=f.cash!.find(c=>c.currency==='EUR')!;
  assert.equal(cash.pendingReceivableLocal,'22');assert.equal(f.ownedLots!.find(l=>l.lotId==='buy')!.remainingLocalBasis,'80');
  const ownedBasis=f.reconciliation!.originalAndRemainingBasis.find(l=>l.lotId==='buy')!;assert.ok('usdBasisResidual' in ownedBasis);assert.equal(ownedBasis.usdBasisResidual,'0');
  assert.equal(f.valuationBridge!.find(r=>r.component==='OWNED_LOCAL_PRICE'&&r.positionOrObligationId==='buy')!.sourceEventIds.length,2);
  en.apply({...borrowed('bor','100',6),instrumentId:'EUR'});
  en.apply({...trade('A','SHORT_OPEN','100','10','2',6),instrumentId:'EUR',currency:'EUR',fxRate:'1.2'});
  en.apply({...trade('c1','SHORT_COVER','3','8','1',6),instrumentId:'EUR',currency:'EUR',fxRate:'1.3'});
  en.apply({...trade('c2','SHORT_COVER','4','8','1',6),instrumentId:'EUR',currency:'EUR',fxRate:'1.4'});
  f=report();assert.notEqual(f.cash!.find(c=>c.currency==='EUR')!.realizedFx,'0');
});
test('financing register reconciles accounting basis transfers on a partially sold pooled owned holding',()=>{
  const en=new AccountingEngine([equity],{financingAudit:true,pooledAverageCostBooks:{P:['E']}});
  en.replay([fund,{...base('a','BUY',2),instrumentId:'E',quantity:'2',price:'10',settlementDate:'2025-03-02'},{...base('sa','SETTLE',2),tradeId:'a'},
    {...base('b','BUY',3),instrumentId:'E',quantity:'2',price:'20',settlementDate:'2025-03-03'},{...base('sb','SETTLE',3),tradeId:'b'},
    {...borrowed('bor','1',4)},
    {...base('s','SELL',4),instrumentId:'E',quantity:'1',price:'20',settlementDate:'2025-03-04'}]);
  const r=reportBundle(en.states.values(),en.instruments,en.modules,{E:'20'},'2025-03-04',{includeFinancing:true}).accounting[0];
  const residuals=r.financing!.reconciliation!.originalAndRemainingBasis;
  assert.ok(residuals.every(v=>'usdBasisResidual' in v && v.usdBasisResidual==='0'));
  assert.equal(residuals.length,2);
});
test('register supports historical lot records predating original-basis and disposal fields',()=>{
  const engine=new AccountingEngine([equity],{financingAudit:true});engine.replay([fund,{...base('a','BUY',2),instrumentId:'E',quantity:'1',price:'3',settlementDate:'2025-03-02'},
    {...base('settle','SETTLE',2),tradeId:'a'}]);
  // PortfolioState exposes optional legacy fields on the report API. Represent a pre-extension open lot.
  const old=structuredClone(engine.states.get('P')!);const lot=old.positions.get('E')!.lots[0];
  const {originalCost:_,originalQuantity:__,...legacy}=lot;old.positions.get('E')!.lots[0]=legacy;delete old.purchasedAccrued;delete old.disposals;delete old.basisAdjustments;
  const r=reportBundle([old],engine.instruments,engine.modules,{E:'4'},'2025-03-02',{includeFinancing:true}).accounting[0];
  assert.equal(r.financing!.ownedLots![0].originalUsdBasis,'3');assert.equal(r.nav,'1001');
});
test('zero and negative NAV remain valued while ordinary percentage returns reject nonpositive openings',()=>{
  const funding={...fund,amount:'100'};
  const events=[funding,borrowed('bor','100'),trade('A','SHORT_OPEN','100','10','0',2)];
  const en=new AccountingEngine([equity]);en.replay(events);
  const zero=report(en,'11'),negative=report(en,'12');
  assert.deepEqual([zero.accounting[0].nav,negative.accounting[0].nav,negative.holdings[0].navWeight],['0','-100',null]);
  const h=ledgerHistory([equity],events,{flowTiming:'end-of-day',checkpoints:[{date:'2025-03-01',prices:{}},{date:'2025-03-02',prices:{E:'11'}}]});assert.equal(h.periods[0].periodReturn,'-1');
  for(const p of ['11','12'])assert.throws(()=>ledgerHistory([equity],events,{flowTiming:'end-of-day',checkpoints:[{date:'2025-03-02',prices:{E:p}},{date:'2025-03-03',prices:{E:'10'}}]}),/Positive opening NAV/);
});
test('consolidated registers sum cash and NAV while retaining identical contract and allocation IDs in separate books',()=>{
  const branches=['P','Q'].flatMap(p=>book.slice(0,3).map(e=>({...e,portfolioId:p,id:p+e.id})));
  const en=new AccountingEngine([equity],{financingAudit:true});en.replay(branches);
  const bundle=reportBundle(en.states.values(),en.instruments,en.modules,{E:'8'},'2025-03-03',{includeFinancing:true});
  const total=bundle.consolidation[0],f=total.financing!;
  assert.deepEqual([total.nav,f.accounting![0].nav,f.accounting![0].externalCapital,f.cash![0].settledLocal,f.custody.length],['2390','2390','2000','3990',2]);
  assert.deepEqual(f.custody.map(c=>[c.portfolioId,c.contractId,c.allocationId]),[['P','C','bor'],['Q','C','bor']]);
  assert.deepEqual(f.reconciliation!.shortQuantityConservation.map(r=>(r as {portfolioId?:string}).portfolioId),['P','Q']);
  f.shortLots[0].remainingQuantity='-1';assert.equal(bundle.accounting[0].financing!.shortLots[0].remainingQuantity,'100');
});
test('received foreign collateral has restricted cash FX and an equal refund liability through full return',()=>{
  const eur={...equity,currency:'EUR'};const en=new AccountingEngine([eur],{financingAudit:true});
  en.replay([{...fund,amount:'100',currency:'EUR',fxRate:'1'}, {...base('own','BUY',2),instrumentId:'E',quantity:'10',price:'10',fxRate:'1',settlementDate:'2025-03-02'},
    {...base('s','SETTLE',2),tradeId:'own',fxRate:'1'}, {...base('loan','LEND_OPEN',3),instrumentId:'E',contractId:'C',counterpartyId:'cp',allocationId:'L',lotId:'own',
      quantity:'10',fundingProfile:'PREFUNDED_ONLY',settlementDate:'2025-03-03'}]);
  en.apply({...base('div','LENDER_DISTRIBUTION_REGISTER',3),instrumentId:'E',contractId:'C',currency:'EUR',fxRate:'2',obligationId:'D',sourceCorporateEventId:'i',
    registeredQuantity:'10',cashPerShare:'1',confirmedGrossAmount:'10',cutoff:'2025-03-03',payDate:'2025-03-03'});
  const h=reportBundle(en.states.values(),en.instruments,en.modules,{E:'10','FX:EUR':'2'},'2025-03-03').holdings[0];
  assert.deepEqual([h.recognizedIncome,h.localRecognizedIncome],['20','10']);
  const cc:AccountingEvent={...base('m','CASH_COLLATERAL_RECEIVE',3),instrumentId:'E',contractId:'C',allocationId:'cash',currency:'EUR',fxRate:'1',amount:'50',settlementDate:'2025-03-03'};
  en.apply(cc);
  const view=()=>reportBundle(en.states.values(),en.instruments,en.modules,{E:'10','FX:EUR':'2'},'2025-03-06',{includeFinancing:true}).accounting[0];
  let r=view();assert.deepEqual([r.cash,r.foreignCashValue,r.foreignCashUnrealized,r.financingFxUnrealized,r.nav],['100','100','50','-50','220']);
  en.apply({...cc,...base('refund','CASH_COLLATERAL_REFUND',4),fxRate:'2',settlementDate:'2025-03-04'});
  r=view();assert.deepEqual([r.cash,r.payable,r.realizedPnl,r.financing!.cash!.find(c=>c.currency==='EUR')!.realizedFx,r.financing!.collateral[0].realizedFx,r.nav],['0','0','0','50','-50','220']);
});
test('financing audit keeps ordinary foreign coupon, roll, settlement and rounding journals balanced in each currency',()=>{
  const start='2027-01-15',ex='2027-07-06',detach='2027-07-07',end='2027-07-15';
  const gilt:Instrument={id:'G',name:'GBP bond',assetClass:'bond',currency:'GBP',issueDate:start,maturityDate:'2028-01-15',faceValue:'100',
    couponRate:'0.0002',couponFrequency:2,dayCount:'ACT/ACT ICMA',couponEntitlement:{cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',profile:'UK_GILT_SETTLED_NOMINAL',
      periodStart:start,periodEnd:end,exDate:ex,detachDate:detach,paymentDate:end,couponPerUnit:'0.01'}};
  const en=new AccountingEngine([gilt],{financingAudit:true});
  function row(id:string,type:AccountingEvent['type'],effectiveDate:string,fields:Partial<AccountingEvent>):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate,recordedAt:effectiveDate+'T12:00:00Z',...fields}}
  en.replay([row('f','DEPOSIT',start,{currency:'GBP',fxRate:'1.25',amount:'1000'}),row('buy','BUY',start,{instrumentId:'G',quantity:'1.5',price:'100',fxRate:'1.25',settlementDate:start,confirmedAccruedAmount:'0',confirmedInvoiceAmount:'150'}),
    row('s','SETTLE',start,{tradeId:'buy',fxRate:'1.25'}),row('r','BOND_REGISTER',ex,{instrumentId:'G',registeredQuantity:'1.5'}),
    row('d','BOND_DETACH',detach,{instrumentId:'G',fxRate:'1.4'}),row('roll','BOND_COUPON_ROLL',end,{instrumentId:'G',fxRate:'1.5'}),
    row('p','BOND_ISSUER_PAYMENT',end,{instrumentId:'G',fxRate:'1.5',amount:'0.02'})]);
  const v=reportBundle(en.states.values(),en.instruments,en.modules,{G:'100','FX:GBP':'1.5'},end,{includeFinancing:true}).accounting[0];
  assert.equal(v.nav,'1500.03');assert.ok(v.financing!.reconciliation!.journalBalance.every(row=>row.usdResidual==='0'&&row.localResidual==='0'));
  assert.ok(v.financing!.transactionJournals!.every(j=>j.currency==='GBP'));
});
test('matched long and short retain gross liabilities and disposed basis alongside unpaid claims',()=>{
  const engine=new AccountingEngine([equity],{financingAudit:true,retainDisposals:false,retainJournals:false});
  const buy={...base('long','BUY',2),instrumentId:'E',quantity:'100',price:'10',settlementDate:'2025-03-02'};
  engine.replay([fund,buy,{...base('ls','SETTLE',2),tradeId:'long'},borrowed('bor','100'),trade('A','SHORT_OPEN','100','10','0',2)]);
  const snapshot=()=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{E:'9'},'2025-03-05',{includeFinancing:true});
  const matched=snapshot();assert.deepEqual(matched.holdings.map(h=>h.quantity),['100','-100']);
  assert.deepEqual([matched.accounting[0].marketValue,matched.accounting[0].financing!.accounting![0].ownedCleanMarketValue,
    matched.accounting[0].financing!.shortCleanLiability],['0','900','900']);
  engine.apply({...base('reg','MANUFACTURED_DISTRIBUTION_REGISTER',3),contractId:'C',instrumentId:'E',obligationId:'div',sourceCorporateEventId:'co',
    cutoff:'2025-03-03',payDate:'2025-03-06',currency:'USD',fxRate:'1',registeredQuantity:'100',cashPerShare:'1',confirmedGrossAmount:'100'});
  engine.apply({...buy,...base('sale','SELL',4),price:'9',settlementDate:'2025-03-04'});engine.apply({...base('ss','SETTLE',4),tradeId:'sale'});
  const sold=snapshot();assert.equal(sold.disposalTaxLots[0].realizedPnl,'-100');
  const f=sold.accounting[0].financing!;assert.deepEqual([f.ownedLots!.length,f.shortCleanLiability,f.obligationPayables],[0,'900','100']);
  const basis=f.reconciliation!.originalAndRemainingBasis.find(r=>r.lotId==='long');
  assert.ok(basis&&'disposedUsdBasis' in basis);assert.deepEqual([basis.originalUsdBasis,basis.disposedUsdBasis,basis.remainingUsdBasis,basis.usdBasisResidual],['1000','1000','0','0']);
  assert.deepEqual(f.valuationBridge!.find(v=>v.component==='OWNED_LOCAL_PRICE')?.sourceEventIds,['long','sale']);
  assert.equal(f.valuationBridge!.find(v=>v.component==='OWNED_LOCAL_PRICE')?.realizedReclassification,'-100');
  assert.ok(f.transactionJournals!.some(j=>j.eventId==='sale'&&j.account==='realized_pnl'&&j.lotIdOrNull==='long'));
  engine.apply(trade('close','SHORT_COVER','100','9','0',5));engine.apply(returned('ret','100',5));
  const closed=snapshot().accounting[0];assert.deepEqual([closed.marketValue,closed.financing!.obligationPayables,closed.nav],['0','100','900']);
});

test('separately valued books consolidate unpaid accrual when only one catalogue has bonds',()=>{
  const bond:Instrument={...equity,id:'B',assetClass:'bond',issueDate:'2025-01-01',maturityDate:'2026-01-01',faceValue:'100',couponRate:'0.2',
    couponFrequency:4,dayCount:'ACT/ACT ICMA'};
  const records=[new AccountingEngine([equity],{financingAudit:true}),new AccountingEngine([bond],{financingAudit:true})].map((engine,i)=>{
    engine.apply({...fund,portfolioId:String(i)});return reportBundle(engine.states.values(),engine.instruments,engine.modules,{},'2025-03-05',{includeFinancing:true}).accounting[0];
  });
  const r=consolidate(records);assert.deepEqual([r.nav,r.financing!.reconciliation!.navCapitalPlusPnl.unpaidAccruedIncome,r.financing!.cash![0].settledLocal],['2000','0','2000']);
});
test('one corporate event registers separate owned and borrowed entitlements in either order',()=>{
  const position:AccountingEvent={...base('buy','BUY',2),instrumentId:'E',quantity:'100',price:'10',settlementDate:'2025-03-02'};
  const loan:AccountingEvent={...base('loan','LEND_OPEN',2),instrumentId:'E',lotId:'buy',contractId:'L',allocationId:'loan',quantity:'40',fundingProfile:'PREFUNDED_ONLY',counterpartyId:'B',settlementDate:'2025-03-02'};
  const reg:AccountingEvent={...base('br','MANUFACTURED_DISTRIBUTION_REGISTER',3),instrumentId:'E',contractId:'C',sourceCorporateEventId:'same',obligationId:'div',cutoff:'2025-03-03',payDate:'2025-03-05',
    currency:'USD',fxRate:'1',registeredQuantity:'100',cashPerShare:'1',confirmedGrossAmount:'100'};
  const lending:AccountingEvent={...reg,id:'lr',type:'LENDER_DISTRIBUTION_REGISTER',contractId:'L'};
  for(const orders of [[reg,lending],[lending,reg]]){
    const en=new AccountingEngine([equity],{financingAudit:true});en.replay([fund,position,{...base('s','SETTLE',2),tradeId:'buy'},loan,borrowed('bor','100'),trade('open','SHORT_OPEN','100','10','0',2),...orders]);
    const r=report(en,'9').accounting[0];assert.deepEqual([r.income,r.nav,r.financing!.obligationReceivables,r.financing!.obligationPayables],['0','1000','100','100']);
    assert.equal(r.financing!.obligations.length,3);
    const holdings=report(en,'9').holdings;assert.deepEqual(holdings.map(h=>h.recognizedIncome),['100','-100']);
  }
});
