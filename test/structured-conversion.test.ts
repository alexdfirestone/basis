import {test} from 'node:test';
import {reconcileTaxLots} from '../src/reports/tax-lots.js';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import type {Instrument,AccountingEvent} from '../src/core/types.js';
const equity:Instrument={id:'E',assetClass:'equity',currency:'USD',name:'Delivery share'};
const coupons=Array.from({length:16},(_,n)=>(2024+Math.floor((n+1)/2))+(n%2?'-06-15':'-12-15'));
const i:Instrument={id:'M',name:'Original MSTR 2.25% 2032 physical example',assetClass:'bond',currency:'USD',faceValue:'1000',couponRate:'0.0225',couponFrequency:2,dayCount:'30/360',issueDate:'2024-06-17',maturityDate:'2032-06-15',schedule:{stub:'SHORT_FIRST'},
 nominalDebtTerms:{profile:'USD_PHYSICAL_CONVERSION_CONFIRMED_FAIR_VALUE_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',sourceId:'MSTR-2024-SEC',aggregation:'SINGLE_REGISTERED_ACCOUNT_V1',principalSchedulePolicy:'CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1',denomination:{minimumOriginalPrincipal:'1000',originalPrincipalIncrement:'1000'},installments:[{date:'2032-06-15',recordDate:'2032-06-14',paymentDate:'2032-06-15',remainingPrincipalPerUnit:'0'}],
 conversionTerms:{underlyingInstrumentId:'E',principalDenominator:'1000',certificateAggregation:'SINGLE_SURRENDERED_CERTIFICATE_V1',interestPolicy:'DEEMED_SATISFIED_WITHIN_CONSIDERATION_V1',exerciseFrom:'2024-06-17',exerciseThrough:'2032-06-14',
  recordPeriods:coupons.map(couponDate=>({couponDate,recordDate:couponDate.slice(0,8)+'01'})),settlementBusinessDays:2,settlementCalendar:{id:'DECLARED-RESEARCH-BUSINESS-DATES',validFrom:'2024-06-17',validThrough:'2032-06-15',weekendDays:[0,6],holidays:[]}}}};
const fund='2024-06-17',exercise='2024-07-17',delivery='2024-07-19';
function ev(id:string,type:AccountingEvent['type'],date:string,x:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',...(type==='DEPOSIT'?{}:{instrumentId:'M'}),effectiveDate:date,recordedAt:'2026-12-02T13:00:00Z',...x}}
const convert=ev('CONVERT','BOND_CONVERT_PHYSICAL',exercise,{certificateId:'ONE-CERT',shareClaimId:'SHARE',cashClaimId:'CIL',sourceRef:'election',fairValueSourceRef:'supplied-mark',fractionalVwapSourceRef:'daily-vwap',eligibilitySourceRef:'confirmed-eligibility',rateSourceRef:'dated-as-issued-rate',settlementElectionSourceRef:'issuer-physical',rateAsOfDate:exercise,rateRecordedAt:'2024-07-17T16:00:00Z',confirmedConversionRate:'0.4894',
 targetInstrumentId:'E',exerciseShareFairValue:'2050',fractionalVwap:'2100',confirmedWholeShares:'1',confirmedCashInLieu:'983.22',confirmedAccruedAmount:'5.62',fee:'2',paymentDate:delivery,quantity:'3',electedLots:[{lotId:'A',quantity:'1'},{lotId:'B',quantity:'2'}]});
const deliver=ev('STOCK','BOND_CONVERSION_DELIVERY',delivery,{certificateId:'ONE-CERT',shareClaimId:'SHARE',cashClaimId:'CIL',sourceRef:'delivery',targetInstrumentId:'E',confirmedWholeShares:'1',confirmedCashInLieu:'983.22'});
function initial(instrument=i,options={},others:Instrument[]=[]){
 const e=new AccountingEngine([instrument,equity,...others],options);e.apply(ev('F','DEPOSIT',fund,{amount:'10000'}));
 for(const [k,q] of [['A',1],['B',2]] as const)e.apply(ev(k,'BUY',fund,{quantity:String(q),price:'98',fee:String(q),settlementDate:fund,confirmedCleanAmount:String(980*q),confirmedAccruedAmount:'0',confirmedInvoiceAmount:String(981*q)}));
 return e;
}
const bundle=(e:AccountingEngine,date:string,prices:Record<string,string>={E:'2050',M:'98'})=>reportBundle(e.states.values(),e.instruments,e.modules,prices,date);
test('MSTR initial certificate combines source lots, settles included accrued once and reprices the whole-share claim through native equity delivery',()=>{
 const e=initial();assert.equal(bundle(e,fund).accounting[0].nav,'9997');e.apply(convert);
 let b=bundle(e,exercise);assert.equal(b.holdings.length,0);assert.equal(b.accounting[0].cash,'7055');assert.equal(b.accounting[0].receivable,'3033.22');assert.equal(b.accounting[0].realizedPnl,'87.6');assert.equal(b.accounting[0].income,'5.62');assert.equal(b.accounting[0].nav,'10088.22');
 let r=b.bondConversions![0];assert.deepEqual([r.entitledShares,r.wholeShares,r.fractionalShares,r.outstandingCash,r.remainingSharesBasis,r.cleanProceeds],['1.4682','1','0.4682','983.22','2050','3027.6']);assert.deepEqual(r.sourceLots,convert.electedLots);
 assert.throws(()=>bundle(e,exercise,{}),/pending physical equity mark/);
 b=bundle(e,'2024-07-18',{E:'2070'});assert.equal(b.accounting[0].nav,'10108.22');assert.equal(b.accounting[0].unrealizedPnl,'20');assert.equal(b.accounting[0].receivable,'3053.22');
 e.apply(deliver);b=bundle(e,delivery,{E:'2070'});r=b.bondConversions![0];
 assert.deepEqual([b.accounting[0].cash,b.accounting[0].receivable,b.accounting[0].marketValue,b.accounting[0].costBasis,b.accounting[0].unrealizedPnl,b.accounting[0].nav],['8038.22','0','2070','2050','20','10108.22']);assert.equal(r.deliveredLotId,'STOCK');
 assert.deepEqual([b.openTaxLots[0].lotId,b.openTaxLots[0].originalCleanCostBasis,b.holdings[0].instrumentId],['STOCK','2050','E']);
 assert.ok(e.states.get('P')!.journals.some(j=>j.eventId==='STOCK'&&j.instrumentId==='E'&&j.account==='investments'&&j.lotId==='STOCK'&&j.debit==='2050'));
 e.apply(ev('div','DIVIDEND','2024-07-22',{instrumentId:'E',amount:'3'}));e.apply(ev('sale','SELL','2024-07-23',{instrumentId:'E',quantity:'1',price:'2075',fee:'1',settlementDate:'2024-07-23'}));e.apply(ev('paid','SETTLE','2024-07-23',{instrumentId:undefined,tradeId:'sale'}));
 b=bundle(e,'2024-07-23',{});assert.equal(b.accounting[0].cash,'10115.22');assert.equal(b.accounting[0].realizedPnl,'112.6');assert.equal(b.accounting[0].income,'8.62');assert.equal(b.holdings.length,0);
});
test('dated confirmation, calendar, source quantity, aggregation, prices, fees and pending shares reject invalid atomic operations',()=>{
 const e=initial();for(const delta of [{shareClaimId:'CIL'},{eligibilitySourceRef:' '},{confirmedWholeShares:'0',confirmedCashInLieu:'3083.22'},{confirmedCashInLieu:'959.81'},{rateAsOfDate:'2024-07-16'},{rateRecordedAt:'2027-01-01T00:00:00Z'},
   {targetInstrumentId:'M'},{paymentDate:'2024-07-18'},{sourceRef:''},{fee:'8000'},{fee:'1.001'},{confirmedAccruedAmount:'5.63'},{electedLots:[{lotId:'missing',quantity:'3'}]},{quantity:'2.5'},{fairValueSourceRef:''}]){
   assert.throws(()=>e.apply({...convert,...delta}));assert.equal(bundle(e,fund).accounting[0].cash,'7057');
 }
 const before=JSON.stringify(e.states.get('P')!.journals);e.apply(convert);assert.notEqual(JSON.stringify(e.states.get('P')!.journals),before);
 assert.throws(()=>e.apply({...convert,id:'second'}),/Duplicate surrendered/);
 assert.throws(()=>e.apply(ev('pending-split','EQUITY_SPLIT','2024-07-18',{instrumentId:'E',ratio:'2'})),/adjusted entitlement/);
 assert.throws(()=>e.apply(ev('pending-sale','SELL','2024-07-18',{instrumentId:'E',quantity:'1',price:'2070',settlementDate:'2024-07-18'})),/holdings/);
 for(const delta of [{certificateId:'unknown'},{shareClaimId:'other'},{effectiveDate:'2024-07-18'},{confirmedCashInLieu:'983.21'},{confirmedWholeShares:'2'}])assert.throws(()=>e.apply({...deliver,...delta}));
 e.apply(deliver);assert.throws(()=>e.apply({...deliver,id:'again'}));
});
test('fractional-only surrender keeps fixed cash without requiring a nonexistent whole-share mark or creating a zero lot',()=>{
 const e=initial(),single={...convert,quantity:'1',electedLots:[{lotId:'A',quantity:'1'}],confirmedWholeShares:'0',confirmedCashInLieu:'1027.74',confirmedAccruedAmount:'1.88',fee:undefined};
 e.apply(single);const b=bundle(e,exercise,{M:'98'});assert.equal(b.bondConversions![0].outstandingCash,'1027.74');assert.equal(b.bondConversions![0].currentSharesValue,'0');
 e.apply({...deliver,confirmedWholeShares:'0',confirmedCashInLieu:'1027.74'});assert.equal(e.states.get('P')!.positions.has('E'),false);
});
test('delivery into an existing pooled equity book retains original source basis and rebases the whole remaining equity position',()=>{
 const e=initial(i,{pooledAverageCostBooks:{P:['E']}});e.apply(ev('existing','BUY',fund,{instrumentId:'E',quantity:'1',price:'1950',settlementDate:fund,fee:'1'}));
 e.apply(ev('existing-paid','SETTLE',fund,{instrumentId:undefined,tradeId:'existing'}));e.apply(convert);e.apply(deliver);
 const b=bundle(e,delivery,{E:'2070'});assert.deepEqual(b.openTaxLots.map(x=>[x.lotId,x.originalCleanCostBasis,x.remainingCleanCostBasis]),[['existing','1950','2000'],['STOCK','2050','2000']]);
 assert.equal(b.basisAdjustments.filter(v=>v.eventId==='STOCK').length,2);
});
test('only explicit short-first 30/360 or regular calendars are supported and confirmed T+2 follows supplied holidays',()=>{
 const t=i.nominalDebtTerms!,c=t.conversionTerms!;
 for(const patch of [{...c,exerciseThrough:i.maturityDate!},{...c,underlyingInstrumentId:'M'},{...c,settlementBusinessDays:1},{...c,recordPeriods:[]}])assert.throws(()=>initial({...i,nominalDebtTerms:{...t,conversionTerms:patch as typeof c}}));
 assert.throws(()=>initial({...i,schedule:{stub:'SHORT_LAST'}}));assert.throws(()=>initial({...i,dayCount:'ACT/ACT ICMA'}));
 const e=initial({...i,nominalDebtTerms:{...t,conversionTerms:{...c,settlementCalendar:{...c.settlementCalendar,holidays:['2024-07-22']}}}});
 const friday={...convert,effectiveDate:'2024-07-19',rateAsOfDate:'2024-07-19',paymentDate:'2024-07-24',confirmedAccruedAmount:'6'};
 assert.throws(()=>e.apply({...friday,paymentDate:'2024-07-23'}));assert.throws(()=>e.apply({...friday,effectiveDate:'2024-07-20'}),/business day/);
 e.apply(friday);e.apply({...deliver,effectiveDate:'2024-07-24'});assert.equal(bundle(e,'2024-07-24').bondConversions![0].status,'DELIVERED');
 const recurring=initial({...i,nominalDebtTerms:{...t,conversionTerms:{...c,principalDenominator:'3'}}});
 assert.throws(()=>recurring.apply({...convert,confirmedConversionRate:'0.01',quantity:'1',electedLots:[{lotId:'A',quantity:'1'}]}),/18 decimal places/);
});
test('one certificate cannot reuse another cash/stock claim, and exercise outside confirmed terms rejects atomically',()=>{
 const e=initial(),single={...convert,quantity:'1',electedLots:[{lotId:'A',quantity:'1'}],confirmedWholeShares:'0',confirmedCashInLieu:'1027.74',confirmedAccruedAmount:'1.88'};
 e.apply(single);assert.throws(()=>e.apply({...single,id:'later',certificateId:'TWO',shareClaimId:'CIL',cashClaimId:'CIL2'}),/Duplicate surrendered/);
 assert.throws(()=>e.apply({...single,id:'extra',certificateId:'THREE',shareClaimId:'SHARE3',cashClaimId:'CIL3',price:'1'}),/invalid exercise/);
 const c=i.nominalDebtTerms!.conversionTerms!,t=i.nominalDebtTerms!;
 assert.throws(()=>new AccountingEngine([{...i,schedule:undefined,issueDate:'2024-06-15',nominalDebtTerms:{...t,profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1'}}]),/conversion agreement/);
 for(const w of [{...c,exerciseFrom:'2024-07-18'},{...c,exerciseThrough:'2024-07-16'}])assert.throws(()=>initial({...i,nominalDebtTerms:{...t,conversionTerms:w}}).apply(convert),/window/);
 assert.throws(()=>initial().apply({...convert,effectiveDate:'2024-12-01'}),/record-date/);
});
test('merger-generated and conversion-delivered equity lots retain unique identities on a previously pooled stock position',()=>{
 const pre={...equity,id:'X'},e=initial(i,{pooledAverageCostBooks:{P:['E']}},[pre]);
 e.apply(ev('X1','BUY',fund,{instrumentId:'X',quantity:'1',price:'2050',settlementDate:fund}));e.apply(ev('XS','SETTLE',fund,{instrumentId:undefined,tradeId:'X1'}));
 e.apply(ev('M1','EQUITY_MERGER','2024-06-18',{instrumentId:'X',targetInstrumentId:'E',ratio:'1'}));e.apply(convert);
 const colliding=JSON.stringify(['M1','X1']);assert.throws(()=>e.apply({...deliver,id:colliding}),/identity collision/);
 const safe=JSON.stringify(['physical','STOCK']);e.apply({...deliver,id:safe});const b=bundle(e,delivery,{E:'2075'});assert.equal(b.openTaxLots.length,2);assert.equal(b.bondConversions![0].deliveredLotId,safe);assert.equal(b.basisAdjustments.filter(a=>a.eventId===safe).length,0);
 assert.ok(e.states.get('P')!.positions.get('E')!.corporateLotIds!.has(safe));
});

test('a revised bond cohort preserves the physical conversion and its delivered native equity basis',()=>{
 const inputs=[ev('F','DEPOSIT',fund,{amount:'10000'}),...['A','B'].map((id,k)=>ev(id,'BUY',fund,{quantity:String(k+1),price:'98',fee:String(k+1),settlementDate:fund,confirmedCleanAmount:String(980*(k+1)),confirmedAccruedAmount:'0',confirmedInvoiceAmount:String(981*(k+1))})),convert,deliver];
 const fix={...inputs[1],id:'A-new',supersedes:'A',price:'99',confirmedCleanAmount:'990',confirmedInvoiceAmount:'991',recordedAt:'2030-01-09T10:00:00Z'};
 for(const [knownAt,lot,real] of [['2027-01-01T00:00:00Z','A','87.6'],['2031-01-01T00:00:00Z','A-new','77.6']]){
   const e=new AccountingEngine([i,equity]);e.replay([...inputs,fix],{knownAt});const b=bundle(e,delivery,{E:'2070'});
   assert.equal(b.bondConversions![0].sourceLots[0].lotId,lot);assert.equal(b.accounting[0].realizedPnl,real);assert.equal(b.openTaxLots[0].originalCleanCostBasis,'2050');
   e.apply(ev('equity-sale','SELL','2024-07-22',{instrumentId:'E',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'STOCK',quantity:'1'}],quantity:'1',price:'2090',fee:'1',settlementDate:'2024-07-23'}));
   e.apply(ev('equity-settlement','SETTLE','2024-07-23',{instrumentId:undefined,tradeId:'equity-sale'}));const sold=bundle(e,'2024-07-23',{});
   assert.equal(sold.accounting[0].cash,lot==='A'?'10127.22':'10117.22');assert.equal(sold.accounting[0].realizedPnl,lot==='A'?'127.6':'117.6');
   assert.equal(sold.disposalTaxLots.find(row=>row.lotId==='STOCK')!.cost,'2050');
 }
});

test('delivery-right market and carrying basis reconcile signed performance before delivery and transfer to the native owned lot at delivery',()=>{
 const e=initial();e.apply(convert);
 for(const [mark,gain,nav] of [['2070','20','10108.22'],['2010','-40','10048.22'],['0','-2050','8038.22']]){
   const b=bundle(e,'2024-07-18',{E:mark}),r=b.accounting[0],t=b.lotReconciliation[0];
   assert.deepEqual([t.lotCount,t.cleanMarketValue,t.cleanCostBasis,t.pendingShareMarketValue,t.pendingShareCostBasis,t.pendingShareUnrealized,t.unrealizedDifference,t.expectedNav,t.reconciled],[0,'0','0',mark,'2050',gain,'0',nav,true]);
   assert.equal(b.consolidation[0].pendingShareUnrealized,gain);
   assert.equal(reconcileTaxLots(b.openTaxLots,[{...r,pendingShareCostBasis:'2040'}])[0].reconciled,false);
 }
 e.apply(deliver);const b=bundle(e,delivery,{E:'2070'}),t=b.lotReconciliation[0];
 assert.deepEqual([t.lotCount,t.cleanMarketValue,t.cleanCostBasis,t.pendingShareMarketValue,t.pendingShareCostBasis,t.pendingShareUnrealized,t.unrealizedCleanPnl,t.reconciled],[1,'2070','2050','0','0','0','20',true]);
});

test('outstanding physical conversion, covered short and signed OTC clean mark share one portfolio and reconcile separately',()=>{
 const short:Instrument={id:'S',name:'Borrowed common stock',assetClass:'equity',currency:'USD'};
 const ndf:Instrument={id:'N',name:'USD-settled EUR NDF',assetClass:'fx-forward',currency:'USD',issueDate:fund,maturityDate:'2024-07-23',
  otcTerms:{profile:'USD_SETTLED_NDF_V1',quoteOrientation:'USD_PER_REFERENCE',referenceCurrency:'EUR',settlementCurrency:'USD',referenceNotional:'1000',strikeRate:'1.25',fixingDate:'2024-07-22',paymentDate:'2024-07-23'}};
 const e=initial(i,{},[short,ndf]);
 e.apply(ev('N-open','OTC_OPEN',fund,{instrumentId:'N',quantity:'3',side:'LONG'}));
 e.apply(ev('borrow-S','BORROW_OPEN',fund,{instrumentId:'S',contractId:'loan',quantity:'4',settlementDate:fund,allocationId:'4-shares',counterpartyId:'lender',fundingProfile:'PREFUNDED_ONLY'}));
 e.apply(ev('short-S','SHORT_OPEN',fund,{instrumentId:'S',contractId:'loan',quantity:'4',settlementDate:fund,price:'10',fee:'0',currency:'USD',fxRate:'1',
  confirmedAccruedAmount:'0',confirmedInvoiceAmount:'40',openingCashPolicy:'GROSS_RECEIPT_THEN_FEE_V1',borrowAllocations:[{allocationId:'4-shares',quantity:'4'}]}));
 e.apply(convert);
 const prices={E:'2070',N:'-7',S:'8'};
 const pending=bundle(e,'2024-07-18',prices),a=pending.accounting[0];
 // 7055 + 40 short proceeds. The share right and fixed cash equal 2070 + 983.22.
 // The valued short and three signed NDF units contribute -32 and -21.
 assert.deepEqual([a.cash,a.receivable,a.marketValue,a.costBasis,a.unrealizedPnl,a.realizedPnl,a.income,a.fees,a.nav],
  ['7095','3053.22','-53','-40','7','87.6','5.62','5','10095.22']);
 assert.equal(pending.bondConversions![0].currentSharesValue,'2070');
 assert.equal(a.financing!.shortLots[0].remainingQuantity,'4');
 assert.equal(pending.otcLots![0].cleanFairValueUsd,'-21');
 assert.equal(pending.lotReconciliation[0].reconciled,true);
 e.apply(deliver);
 const after=bundle(e,delivery,prices),r=after.accounting[0];
 assert.deepEqual([r.cash,r.receivable,r.marketValue,r.costBasis,r.unrealizedPnl,r.nav],['8078.22','0','2017','2010','7','10095.22']);
 assert.equal(after.lotReconciliation[0].reconciled,true);
 assert.equal(after.openTaxLots.find(l=>l.instrumentId==='E')!.lotId,'STOCK');
});
