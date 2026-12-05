import assert from 'node:assert/strict';
import test from 'node:test';
import {EventStore} from '../src/api/store.js';
import {AccountingService} from '../src/api/service.js';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import type {PrivateFundInstruction} from '../src/core/private-fund-types.js';
import {accountingReport} from '../src/reports/reports.js';
import {privateFundModule} from '../src/instruments/private-fund.js';
import {validateQuoteInstrument} from '../src/core/market-data.js';
const instrument:Instrument={assetClass:'private-fund',currency:'USD',name:'Registered LP',id:'LP',privateFundTerms:{profile:'REGISTERED_LP_INTEREST_USD_NOTICE_COMPONENTS_V1',recognition:'CONFIRMED_CAPITAL_CREDIT_AT_NOTICE_V1',valuation:'SUPPLIED_POST_NOTICE_LP_NAV_V1'}};
const date='2025-01-13', recordedAt=date+'T12:00:00Z';
function event(id:string,privateFundInstruction:PrivateFundInstruction,portfolioId='P'):AccountingEvent{
 return {id,type:'PRIVATE_FUND',portfolioId,instrumentId:'LP',effectiveDate:date,recordedAt,privateFundInstruction};
}
const deposit:AccountingEvent={id:'deposit',type:'DEPOSIT',portfolioId:'P',effectiveDate:date,recordedAt,amount:'1000'};
const register=event('register',{kind:'REGISTER',commitment:'1000',completePrimaryHistory:true,evidenceId:'agreement'});
const line={lineId:'invest',amount:'400',classification:'INVESTMENT' as const,baseCommitmentUse:'400',location:'INSIDE_FUND' as const,recallUses:[]};
const call:Extract<PrivateFundInstruction,{kind:'CALL_NOTICE'}>={kind:'CALL_NOTICE',noticeId:'C',grossAmount:'420',capitalCreditDate:date,enforceableDate:date,evidenceId:'notice',lines:[line,{...line,lineId:'fee',amount:'20',baseCommitmentUse:'0',classification:'EXPENSE'}]};
const notice=event('notice',call);
function mark(id:string,amount:string,ids:string[],p='P'){return event(id,{kind:'NAV_STATEMENT',amount,currency:'USD',evidenceId:id,coveredNoticeRevisionIds:ids},p);}
const settle:Extract<PrivateFundInstruction,{kind:'SETTLE'}>={kind:'SETTLE',cashDirection:'PAY',wireAmount:'420',evidenceId:'bank-wire',allocations:[{noticeId:'C',lineId:'invest',amount:'400'},{noticeId:'C',lineId:'fee',amount:'20'}]};

test('registered LP contributions are nonunitized, gross and scoped to the holder and covered revision',()=>{
 const store=new EventStore(':memory:');try{
  store.appendInstruments([instrument]);const s=new AccountingService(store);
  s.appendEvents([notice,register,deposit]);
  const report=(kind:'bundle'|'holdings'|'tax-lots',knownAt?:string)=>JSON.parse(s.reportJson(kind,{asOf:date,knownAt,prices:{},includeJournals:true}));
  assert.throws(()=>report('bundle'),/Unavailable private fund valuation/);
  const diag=s.privateFundReport({asOf:date,portfolioId:'P'});assert.deepEqual([diag.cash,diag.payable,diag.interests[0].baseUncalled,diag.interests[0].valuationAvailable],['1000','420','600',false]);
  s.appendEvents([mark('nav1','400',['notice'])]);const first=report('bundle');
  assert.deepEqual([first.accounting[0].nav,first.accounting[0].costBasis,first.accounting[0].fees,first.privateFunds[0].paidIn],['980','400','20','0']);
  assert.equal(first.holdings[0].quantity,undefined);assert.equal(first.openTaxLots.length,0);assert.equal(first.lotReconciliation[0].reconciled,true);
  assert.deepEqual(first.journals.filter((r:{eventId:string})=>['nav1','register'].includes(r.eventId)),[]);
  s.appendEvents([event('settlement',settle)]);assert.equal(report('bundle').accounting[0].cash,'580');
  const later='2025-01-14T12:00:00Z';
  const newNotice={...notice,id:'notice2',supersedes:'notice',recordedAt:later};
  assert.throws(()=>s.appendEvents([newNotice]),/coverage/);
  s.appendEvents([newNotice,{...mark('nav2','450',['notice2']),supersedes:'nav1',recordedAt:later}]);
  assert.equal(report('bundle').accounting[0].nav,'1030');assert.equal(report('bundle',recordedAt).accounting[0].nav,'980');
  assert.equal(report('tax-lots').privateFunds[0].paidIn,'420');
  s.appendEvents([event('regQ',register.privateFundInstruction!,'Q'),mark('navQ','50',[],'Q')]);
  const all=report('bundle');assert.deepEqual(all.accounting.map((r:{nav:string})=>r.nav),['1030','50']);
  assert.equal(report('holdings').holdings.length,2);assert.throws(()=>s.reportJson('bundle',{asOf:date,prices:{LP:'10'},includeJournals:false}),/per-unit/);
 }finally{store.close();}
});

test('call and settlement rejection preserve source layers, portfolio cash and journals',()=>{
 const e=new AccountingEngine([instrument]);e.replay([register,deposit,notice]);const state=()=>structuredClone(e.states.get('P'));
 const before=state();const bad=[event('dup',call),event('forecast',{...call,noticeId:'f',capitalCreditDate:'2025-01-14'}),event('sum',{...call,noticeId:'x',grossAmount:'0'}),
  event('too-much',{...call,noticeId:'x',lines:[{...line,baseCommitmentUse:'401'}]}),event('outside',{...call,noticeId:'x',lines:[{...line,location:'OUTSIDE_FUND'}]}),
  event('subcent',{...call,noticeId:'x',grossAmount:'0.005'}),event('double',{...settle,allocations:[settle.allocations[0],settle.allocations[0]]}),
  event('unrelated',{...settle,allocations:[{noticeId:'C',lineId:'unrelated',amount:'1'}]}),event('wrong',{...settle,wireAmount:'10'}),
  event('receive',{...settle,cashDirection:'RECEIVE'}),mark('miss','400',[]),mark('dup-mark','400',['notice','notice'])];
 for(const item of bad){assert.throws(()=>e.apply(item));assert.deepEqual(state(),before);}
 assert.throws(()=>e.apply({...deposit,id:'buy',type:'BUY',instrumentId:'LP',price:'5',quantity:'1'}));
 assert.throws(()=>validateQuoteInstrument({id:'q',source:'s',key:'LP',currency:'USD',kind:'PRICE',value:'1',convention:'PER_UNIT',observedAt:recordedAt,recordedAt},instrument));
 for(const callback of ['marketValue','tradePrincipal','accruedInterest'] as const)assert.throws(()=>privateFundModule[callback](instrument,'1','1',date));
 e.apply(mark('valid','0',['notice']));assert.equal(accountingReport(e.states.values(),e.instruments,e.modules,{},date)[0].nav,'580');
});

import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';

test('stored private fund notice, gross cash and supplied value survive HTTP recovery and invalid write rollback',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'registered-lp-'));const path=join(dir,'book.sqlite');
 async function use(run:(post:(route:string,body:unknown)=>Promise<{status:number,body:any}>)=>Promise<void>){
  const store=new EventStore(path),server=makeServer(store,{writeToken:'writer'});
  try{
   await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
   await run(async(route,body)=>{const response=await fetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+route,{method:'POST',headers:{authorization:'Bearer writer','content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};});
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();}
 }
 try{
  await use(async post=>{
   assert.equal((await post('/instruments',[instrument])).status,201);
   assert.equal((await post('/events',[deposit,register,notice])).status,201);
   assert.equal((await post('/reports/private-fund',{asOf:date,portfolioId:'P'})).body.payable,'420');
   assert.equal((await post('/reports/accounting',{asOf:date,prices:{}})).status,400);
   assert.equal((await post('/events',[event('paid',settle),mark('bad','450',[])])).status,400);
   assert.equal((await post('/reports/private-fund',{asOf:date,portfolioId:'P'})).body.cash,'1000');
   assert.equal((await post('/events',[mark('official','450',['notice']),event('paid',settle)])).status,201);
  });
  await use(async post=>{
   const result=await post('/reports/bundle',{asOf:date,prices:{}});
   assert.equal(result.status,200);assert.equal(result.body.accounting[0].nav,'1030');assert.equal(result.body.privateFunds[0].mark.evidenceId,'official');
   assert.equal((await post('/market-data',[{id:'q',key:'LP',currency:'USD',source:'gp',kind:'PRICE',convention:'PER_UNIT',value:'1',observedAt:recordedAt,recordedAt}])).status,400);
  });
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('confirmed publisher-example call uses its explicit zero commitment impact and rejects unfunded payment',()=>{
 const e=new AccountingEngine([instrument]);const example=event('publisher-example',{...call,grossAmount:'20000',lines:[{...line,amount:'20000',baseCommitmentUse:'0'}]});
 assert.throws(()=>e.apply(example),/Register/);e.apply(register);assert.throws(()=>e.apply({...register,id:'duplicate'}),/already registered/);
 e.apply(example);const fund=e.states.get('P')!.positions.get('LP')!.privateFund!;assert.equal(fund.baseUncalled,'1000');assert.equal(fund.lines[0].remainingCost,'20000');
 assert.throws(()=>e.apply(event('wire',{...settle,wireAmount:'20000',allocations:[{noticeId:'C',lineId:'invest',amount:'20000'}]})),/prefunded/);
 assert.throws(()=>e.apply({...example,id:'other',instrumentId:'other'}),/requires/);
 assert.throws(()=>e.apply({...example,id:'opaque',quantity:'20'}),/Unexpected/);
 assert.throws(()=>new AccountingEngine([{...instrument,currency:'GBP'}]),/registered USD/);
 assert.throws(()=>new AccountingEngine([{...instrument,assetClass:'equity'}]),/LP terms/);
});

test('LP distribution, linked negative contribution, recall expiry and gross legal offset share the portfolio cash ledger',()=>{
 const e=new AccountingEngine([instrument]);e.replay([deposit,register,notice,event('payment',settle),mark('opening-statement','450',['notice'])]);
 type Ins=PrivateFundInstruction;
 const apply=(id:string,date:string,instruction:Ins)=>e.apply({...event(id,instruction),effectiveDate:date,recordedAt:date+'T12:00:00Z'});
 const funds=()=>e.states.get('P')!.positions.get('LP')!.privateFund!;
 const owner=()=>e.states.get('P')!;
 const at=(date:string)=>accountingReport(e.states.values(),e.instruments,e.modules,{},date)[0];
 const allocation=(noticeId:string,lineId:string,amount:string)=>({noticeId,lineId,amount});
 const location='INSIDE_FUND' as const, apr='2025-04-30', may='2025-05-05',june='2025-06-30',july='2025-07-01',aug='2025-08-01';
 const receive=(allocations:ReturnType<typeof allocation>[],wireAmount:string):Ins=>({kind:'SETTLE',cashDirection:'RECEIVE',wireAmount,allocations,evidenceId:'payment-confirmation'});
 const dist:Extract<Ins,{kind:'DISTRIBUTION_NOTICE'}>={kind:'DISTRIBUTION_NOTICE',noticeId:'D',grossAmount:'140',evidenceId:'notice',lines:[
  {lineId:'cap',amount:'100',location,classification:'CAPITAL_RETURN',basisAllocations:[allocation('C','invest','100')]},
  {lineId:'gain',amount:'30',location,classification:'REALIZED_GAIN'},{lineId:'income',amount:'10',location,classification:'INCOME'}],
  recallRights:[{rightId:'R',face:'60',exercisableFrom:may,lastEligibleDate:june}]};
 apply('dist',apr,dist);apply('s1',apr,mark('unused','310',['notice','dist']).privateFundInstruction!);
 assert.deepEqual([at(apr).nav,owner().receivable,owner().income,owner().realizedPnl],['1030','140','10','30']);
 const recall=(d:string):Ins=>({...call,noticeId:'RC',grossAmount:'40',enforceableDate:d,capitalCreditDate:d,lines:[{...line,amount:'40',baseCommitmentUse:'0',recallUses:[{rightId:'R',amount:'40'}]}]});
 assert.throws(()=>apply('early',apr,recall(apr)),/window/);assert.throws(()=>apply('unpaid',may,recall(may)),/settled/);
 apply('paid-D',may,receive([allocation('D','cap','100'),allocation('D','gain','30'),allocation('D','income','10')],'140'));
 const refund:Extract<Ins,{kind:'DISTRIBUTION_NOTICE'}>={kind:'DISTRIBUTION_NOTICE',noticeId:'X',grossAmount:'50',evidenceId:'refund',recallRights:[],lines:[
  {lineId:'unused-capital',classification:'EXCESS_INVESTMENT',location,amount:'50',originalNoticeId:'C',originalLineId:'invest',baseCommitmentRestore:'50'}]};
 apply('refund',may,refund);apply('refund-wire',may,receive([allocation('X','unused-capital','50')],'50'));
 assert.deepEqual([owner().cash,funds().paidIn,funds().distributions,funds().baseUncalled],['770','370','140','650']);
 apply('draw',june,recall(june));apply('s2',june,mark('unused','300',['notice','dist','refund','draw']).privateFundInstruction!);
 assert.deepEqual([funds().recallRights[0].available,owner().payable,at(july).privateFunds![0].recallRights[0].available],['20','40','0']);
 apply('pay-draw',july,{kind:'SETTLE',cashDirection:'PAY',wireAmount:'40',allocations:[allocation('RC','invest','40')],evidenceId:'wire'});
 assert.deepEqual([owner().cash,funds().paidIn],['730','410']);
 apply('newcall',aug,{...call,noticeId:'N2',enforceableDate:aug,capitalCreditDate:aug,grossAmount:'105',lines:[{...line,amount:'100',baseCommitmentUse:'100'},{...line,lineId:'fee',amount:'5',baseCommitmentUse:'0',classification:'EXPENSE'}]});
 apply('newdist',aug,{...dist,noticeId:'D2',grossAmount:'25',recallRights:[],lines:[
  {lineId:'cap',amount:'20',location,classification:'CAPITAL_RETURN',basisAllocations:[allocation('C','invest','20')]},
  {lineId:'gain',amount:'4',location,classification:'REALIZED_GAIN'},{lineId:'income',amount:'1',location,classification:'INCOME'}]});
 apply('offset',aug,{kind:'SETOFF',confirmed:true,amount:'25',evidenceId:'contractual-setoff',callAllocations:[allocation('N2','invest','25')],
  distributionAllocations:[allocation('D2','cap','20'),allocation('D2','gain','4'),allocation('D2','income','1')]});
 apply('residual',aug,{kind:'SETTLE',cashDirection:'PAY',wireAmount:'80',evidenceId:'wire',allocations:[allocation('N2','invest','75'),allocation('N2','fee','5')]});
 apply('s3',aug,mark('unused','375',['notice','dist','refund','draw','newcall','newdist']).privateFundInstruction!);
 const returns=at(aug).privateFunds![0].returns;
 assert.deepEqual([returns.multiples.DPI?.numerator,returns.multiples.DPI?.denominator,returns.multiples.RVPI?.numerator,returns.multiples.RVPI?.denominator,returns.multiples.TVPI?.numerator,returns.multiples.TVPI?.denominator],['33','103','75','103','108','103']);
 assert.equal(returns.grossFlows.filter(l=>l.method==='SETOFF').length,4);
 assert.deepEqual([owner().cash,owner().receivable,owner().payable,at(aug).nav,at(aug).costBasis,funds().paidIn,funds().distributions],['650','0','0','1025','370','515','165']);
});

test('unpaid originating distribution may be consumed by matching confirmed setoff and unused fee refunds reverse expense',()=>{
 const e=new AccountingEngine([instrument]);e.replay([deposit,register,notice,event('settled',settle)]);
 const receive=(id:string,n:string,l:string,a:string)=>e.apply(event(id,{kind:'SETTLE',cashDirection:'RECEIVE',wireAmount:a,allocations:[{noticeId:n,lineId:l,amount:a}],evidenceId:'wire'}));
 const distribution:Extract<PrivateFundInstruction,{kind:'DISTRIBUTION_NOTICE'}>={kind:'DISTRIBUTION_NOTICE',noticeId:'D',grossAmount:'60',evidenceId:'claim',recallRights:[{rightId:'r',face:'60',exercisableFrom:date,lastEligibleDate:date}],lines:[
  {classification:'CAPITAL_RETURN',lineId:'d',location:'INSIDE_FUND',amount:'60',basisAllocations:[{noticeId:'C',lineId:'invest',amount:'60'}]}]};
 e.apply(event('dist',distribution));const matched={confirmed:true as const,evidenceId:'matching terms',amount:'40',callAllocations:[{noticeId:'R',lineId:'invest',amount:'40'}],distributionAllocations:[{noticeId:'D',lineId:'d',amount:'40'}]};
 e.apply(event('draw',{...call,noticeId:'R',grossAmount:'40',lines:[{...line,amount:'40',baseCommitmentUse:'0',recallUses:[{rightId:'r',amount:'40'}]}],matchingSetoff:matched}));
 const state=e.states.get('P')!;assert.deepEqual([state.cash,state.payable,state.receivable,state.positions.get('LP')!.privateFund!.paidIn],['580','0','20','460']);
 e.apply(event('waive',{kind:'RECALL_AMEND',rightId:'r',lastEligibleDate:'2025-02-01',waiveAmount:'5',evidenceId:'waiver'}));
 e.apply(event('fee-refund',{...distribution,noticeId:'F',grossAmount:'5',recallRights:[],lines:[{classification:'EXCESS_FEE',lineId:'unused-fee',location:'INSIDE_FUND',amount:'5',originalNoticeId:'C',originalLineId:'fee',baseCommitmentRestore:'0'}]}));
 receive('paid-F','F','unused-fee','5');assert.deepEqual([state.cash,state.fees,state.positions.get('LP')!.privateFund!.paidIn,state.positions.get('LP')!.privateFund!.distributions],['585','15','455','40']);
});

test('secondary releases only the legally transferred fraction of every layer, preserving ex-claim cash after a full sale',()=>{
 const e=new AccountingEngine([instrument]);e.replay([deposit,register,notice,event('funded',settle)]);
 const state=e.states.get('P')!,fund=()=>state.positions.get('LP')!.privateFund!;
 const dist:PrivateFundInstruction={kind:'DISTRIBUTION_NOTICE',noticeId:'waiting',evidenceId:'distribution',grossAmount:'10',recallRights:[],
  lines:[{classification:'INCOME',lineId:'i',location:'INSIDE_FUND',amount:'10'}]};
 e.apply(event('dist',dist));
 const secondary:Extract<PrivateFundInstruction,{kind:'SECONDARY_SALE'}>={kind:'SECONDARY_SALE',transferId:'S',fractionOfRemainingInterest:'0.4',grossConsideration:'170',exitFee:'3',
  settlementDate:date,baseCommitmentAssigned:'240',recallAssignments:[],retainedClaims:'SELLER_EX_DECLARED_CLAIMS_V1',evidenceId:'transfer agreement'};
 assert.throws(()=>e.apply(event('bad',{...secondary,baseCommitmentAssigned:'250'})),/commitment/);
 e.apply(event('sell',secondary));assert.deepEqual([fund().legalFraction,fund().baseUncalled,fund().lines[0].remainingCost,state.receivable,state.payable,state.realizedPnl,state.fees],
   ['0.6','360','240','180','3','10','23']);
 e.apply(event('settled-first',{kind:'SECONDARY_SETTLE',transferId:'S',grossConsideration:'170',exitFee:'3',netWire:'167',evidenceId:'bank'}));
 e.apply(event('sell-all',{...secondary,transferId:'T',fractionOfRemainingInterest:'1',baseCommitmentAssigned:'360',grossConsideration:'240',exitFee:'0'}));
 e.apply(event('settled-final',{kind:'SECONDARY_SETTLE',transferId:'T',grossConsideration:'240',exitFee:'0',netWire:'240',evidenceId:'bank'}));
 assert.throws(()=>e.apply(mark('positive','5',['notice','dist','sell','sell-all'])),/zero residual/);
 e.apply(mark('flat','0',['notice','dist','sell','sell-all']));
 const report=()=>accountingReport(e.states.values(),e.instruments,e.modules,{},date)[0];
 assert.equal(report().privateFunds![0].returns.multiples.status,'NOT_SUPPORTED_FOR_TRANSFERRED_INTEREST');
 assert.equal(report().privateFunds![0].returns.mwr.status,'UNSETTLED_FLOW_CONVENTION_NOT_ADMITTED');
 assert.deepEqual(report().privateFunds![0].returns.grossFlows.filter(row=>row.component.startsWith('SECONDARY_')).map(row=>row.amount),['170','-3','240','0']);
 assert.deepEqual([state.cash,state.receivable,report().nav,fund().legalFraction],['987','10','997','0']);
 e.apply(event('receipt',{kind:'SETTLE',cashDirection:'RECEIVE',wireAmount:'10',allocations:[{noticeId:'waiting',lineId:'i',amount:'10'}],evidenceId:'bank'}));
 assert.deepEqual([state.cash,state.receivable,report().nav],['997','0','997']);
});

test('primary liquidation leaves a signed gain/loss distribution collectible after cancellation',()=>{
 const e=new AccountingEngine([instrument]);e.replay([deposit,register,notice,event('funded',settle)]);
 const distribution:PrivateFundInstruction={kind:'DISTRIBUTION_NOTICE',noticeId:'D',grossAmount:'390',evidenceId:'final notice',recallRights:[],lines:[
  {classification:'CAPITAL_RETURN',location:'INSIDE_FUND',lineId:'cap',amount:'400',basisAllocations:[{noticeId:'C',lineId:'invest',amount:'400'}]},
  {classification:'REALIZED_GAIN',location:'INSIDE_FUND',lineId:'loss',amount:'-10'}]};
 e.apply(event('final-dist',distribution));e.apply(event('cancel',{kind:'LIQUIDATE',confirmation:'LEGAL_CANCELLATION_V1',baseCommitmentRelease:'600',recallReleases:[],evidenceId:'cancel'}));
 e.apply(mark('zero','0',['notice','final-dist','cancel']));
 const state=e.states.get('P')!;assert.deepEqual([state.receivable,state.realizedPnl,state.positions.get('LP')!.privateFund!.legalFraction],['390','-10','0']);
 assert.throws(()=>e.apply(event('partial',{kind:'SETTLE',cashDirection:'RECEIVE',wireAmount:'400',allocations:[{noticeId:'D',lineId:'cap',amount:'400'}],evidenceId:'wire'})),/complete gross/);
 e.apply(event('final',{kind:'SETTLE',cashDirection:'RECEIVE',wireAmount:'390',allocations:[{noticeId:'D',lineId:'cap',amount:'400'},{noticeId:'D',lineId:'loss',amount:'-10'}],evidenceId:'wire'}));
 assert.equal(state.cash,'970');
});

import {certifiedFundMwr} from '../src/core/private-fund-roots.js';
test('certified investor returns disclose simple and repeated roots, ambiguous signs and unsupported high-degree multisign flows',()=>{
 const yearly=(vals:string[])=>vals.map((amount,i)=>({date:new Date(Date.UTC(2025,0,1+i*365)).toISOString().slice(0,10),amount}));
 for(const [values,annualRate] of [[['-100','10','110'],'0.1'],[['-100','80'],'-0.2'],[['-100','200','-100'],'0']] as const){
   const result=certifiedFundMwr(yearly([...values]));assert.equal(result.status,'UNIQUE_ROOT');assert.equal(result.annualRate,annualRate);
   assert.equal(result.repeated,annualRate==='0');
 }
 assert.equal(certifiedFundMwr(yearly(['-100','230','-132'])).distinctPositiveRoots,2);
 assert.equal(certifiedFundMwr(yearly(['-10','10','-10'])).status,'NO_ADMISSIBLE_ROOT');
 assert.equal(certifiedFundMwr(yearly(['-100','-20'])).status,'NO_ADMISSIBLE_ROOT');
 assert.equal(certifiedFundMwr([{date,amount:'20'},{date,amount:'-20'}]).status,'INDETERMINATE_ALL_RATES');
 const irregular=[{date:'2023-01-01',amount:'-100'},{date:'2024-01-02',amount:'5'},{date:'2025-01-01',amount:'110'}];
 assert.equal(certifiedFundMwr(irregular).status,'UNIQUE_ROOT');
 assert.equal(certifiedFundMwr([{...irregular[0]},irregular[1],{...irregular[2],amount:'-110'}]).status,'UNSUPPORTED_CERTIFIED_DOMAIN');
});

test('invalid distributions, recall scope and transfer paths preserve gross state and immutable source layers',()=>{
 const e=new AccountingEngine([instrument]);e.replay([deposit,register,notice,event('wire',settle)]);
 const owner=e.states.get('P')!,right={rightId:'right',face:'10',exercisableFrom:date,lastEligibleDate:date};
 type Dist=Extract<PrivateFundInstruction,{kind:'DISTRIBUTION_NOTICE'}>;
 const cap:Dist['lines'][number]={lineId:'cap',location:'INSIDE_FUND',classification:'CAPITAL_RETURN',amount:'10',basisAllocations:[{noticeId:'C',lineId:'invest',amount:'10'}]};
 const dist:Dist={kind:'DISTRIBUTION_NOTICE',noticeId:'D',grossAmount:'10',evidenceId:'notice',lines:[cap],recallRights:[right]};
 const reject=(ins:PrivateFundInstruction,pattern:RegExp)=>{const before=structuredClone(owner);assert.throws(()=>e.apply(event('rejected',ins)),pattern);assert.deepEqual(owner,before);};
 reject({...dist,noticeId:'C'},/Duplicate/);reject({...dist,lines:[cap,cap]},/Duplicate/);reject({...dist,lines:[{...cap,location:'OUTSIDE_FUND'}]},/unsupported/);
 reject({...dist,lines:[{...cap,basisAllocations:[{noticeId:'C',lineId:'fee',amount:'10'}]}]},/basis/);
 reject({...dist,lines:[{...cap,basisAllocations:[{noticeId:'C',lineId:'invest',amount:'9'}]}]},/allocations/);
 reject({...dist,grossAmount:'9'},/gross/);reject({...dist,recallRights:[{...right,face:'11'}]},/face/);
 reject({...dist,recallRights:[right,right]},/identity/);
 reject({...dist,lines:[{classification:'EXCESS_FEE',location:'INSIDE_FUND',amount:'10',lineId:'r',originalNoticeId:'C',originalLineId:'fee',baseCommitmentRestore:'1'}]},/restoration/);
 e.apply(event('rights',dist));
 reject({kind:'RECALL_AMEND',rightId:'right',lastEligibleDate:date,waiveAmount:'11',evidenceId:'x'},/Invalid/);
 const sale:Extract<PrivateFundInstruction,{kind:'SECONDARY_SALE'}>={kind:'SECONDARY_SALE',transferId:'T',fractionOfRemainingInterest:'0.5',baseCommitmentAssigned:'300',recallAssignments:[{rightId:'right',amount:'5'}],grossConsideration:'25',exitFee:'1',settlementDate:date,retainedClaims:'SELLER_EX_DECLARED_CLAIMS_V1',evidenceId:'transfer'};
 reject({...sale,fractionOfRemainingInterest:'1.01'},/more than/);reject({...sale,recallAssignments:[]},/all surviving/);reject({...sale,recallAssignments:[{rightId:'right',amount:'4'}]},/recall assignment/);
 reject({...sale,settlementDate:'2025-01-01'},/settlement date/);
 reject({kind:'LIQUIDATE',confirmation:'LEGAL_CANCELLATION_V1',baseCommitmentRelease:'600',recallReleases:[{rightId:'right',amount:'10'}],evidenceId:'no'},/residual cost/);
 e.apply(event('partial',sale));assert.equal(owner.positions.get('LP')!.privateFund!.recallRights[0].available,'5');
 reject({kind:'SECONDARY_SETTLE',transferId:'T',grossConsideration:'25',exitFee:'1',netWire:'25',evidenceId:'bad'},/settlement/);
 const badOffset={confirmed:true as const,evidenceId:'bad',amount:'2',callAllocations:[{noticeId:'unknown',lineId:'i',amount:'2'}],distributionAllocations:[{noticeId:'D',lineId:'cap',amount:'2'}]};
 reject({...call,noticeId:'new',grossAmount:'2',lines:[{...line,amount:'2',baseCommitmentUse:'0'}],matchingSetoff:badOffset},/must match/);
});

test('multiple-sign simple unique root and extreme day gaps preserve certified status',()=>{
 const ys=(values:string[],stride:number)=>values.map((amount,i)=>({date:new Date(Date.UTC(2025,0,1+i*stride)).toISOString().slice(0,10),amount}));
 const unique=certifiedFundMwr(ys(['-1','3','-3','2'],365));
 assert.equal(unique.status,'UNIQUE_ROOT');assert.equal(unique.repeated,false);assert.equal(unique.annualRate,'1');
 assert.equal(certifiedFundMwr(ys(['-1','10'],1)).status,'OUTSIDE_CERTIFIED_RETURN_DOMAIN');
 assert.equal(certifiedFundMwr(ys(['-10','1'],1)).status,'OUTSIDE_CERTIFIED_RETURN_DOMAIN');
 assert.throws(()=>certifiedFundMwr(ys(['-10','11.001'],365)),/exact USD cents/);
 const zero=certifiedFundMwr(ys(['-1','1'],365));assert.equal(zero.status,'UNIQUE_ROOT');assert.equal(zero.annualRate,'0');
 const large=certifiedFundMwr(ys(['-1','16'],365));assert.equal(large.status,'UNIQUE_ROOT');assert.equal(large.annualRate,'15');
});

test('private-fund notices remain internal while genuine end-of-day deposits retain their ledger-history order',()=>{
 const store=new EventStore(':memory:');try{
  store.appendInstruments([instrument]);const service=new AccountingService(store),d2='2025-01-14';
  service.appendEvents([deposit,register,notice,mark('covered','400',['notice']),event('wire',settle)]);
  const last={...mark('later','450',['notice']),effectiveDate:d2,recordedAt:d2+'T09:00:00Z'};
  service.appendEvents([last,{...deposit,id:'external',amount:'25',effectiveDate:d2,recordedAt:d2+'T17:00:00Z'}]);
  const r=JSON.parse(service.ledgerHistoryJson({checkpoints:[{date,prices:{}},{date:d2,prices:{}}],flowTiming:'end-of-day'}));
  assert.equal(r.snapshots[0].nav,'980');assert.equal(r.snapshots[1].nav,'1055');assert.equal(r.snapshots[1].contributedCapital,'1025');
  assert.equal(r.periods[0].externalFlowAtEnd,'25');
 }finally{store.close();}
});

test('economic return statuses preserve investor evidence with missing history, outside-fund fees or surviving legal records',()=>{
 const zero=event('zero-reg',{kind:'REGISTER',commitment:'0',completePrimaryHistory:false,evidenceId:'incomplete'});
 const e=new AccountingEngine([instrument]);e.replay([zero,mark('zero','0',[])]);
 const get=()=>accountingReport(e.states.values(),e.instruments,e.modules,{},date)[0].privateFunds![0];
 assert.equal(get().returns.multiples.status,'INCOMPLETE_INVESTOR_HISTORY');assert.equal(get().returns.mwr.status,'INCOMPLETE_INVESTOR_HISTORY');
 e.replay([deposit,register,event('advisory',{...call,noticeId:'outside',grossAmount:'5',lines:[{...line,lineId:'fee',classification:'EXPENSE',location:'OUTSIDE_FUND',amount:'5',baseCommitmentUse:'0'}]}),mark('book','0',['advisory'])]);
 assert.equal(get().returns.multiples.status,'UNSUPPORTED_OUTSIDE_FUND_FLOWS');
 assert.equal(get().returns.mwr.status,'UNSUPPORTED_OUTSIDE_FUND_FLOWS');
 const s=new AccountingEngine([instrument]);s.replay([register,event('zero-cancel',{kind:'LIQUIDATE',confirmation:'LEGAL_CANCELLATION_V1',baseCommitmentRelease:'1000',recallReleases:[],evidenceId:'release'})]);
 assert.throws(()=>s.apply(notice),/Cancelled/);
 assert.throws(()=>s.apply(event('second-close',{kind:'LIQUIDATE',confirmation:'LEGAL_CANCELLATION_V1',baseCommitmentRelease:'0',recallReleases:[],evidenceId:'twice'})),/owned interest/);
});

test('common equity and registered interest contribute to a mixed NAV with separate unit and nonunitized holdings',()=>{
 const e=new AccountingEngine([instrument,{id:'X',name:'listed equity',currency:'USD',assetClass:'equity'}]);
 e.replay([{...deposit,amount:'1500'},register,notice,event('primary-payment',settle),mark('covered','450',['notice']),
  {...deposit,id:'stock-buy',type:'BUY',amount:undefined,instrumentId:'X',quantity:'2',price:'100',settlementDate:date},
  {...deposit,id:'stock-dvp',type:'SETTLE',amount:undefined,tradeId:'stock-buy'}]);
 const r=accountingReport(e.states.values(),e.instruments,e.modules,{X:'110'},date)[0];
 assert.deepEqual([r.cash,r.costBasis,r.marketValue,r.fees,r.nav],['880','600','670','20','1550']);
});

test('directed annual-rate bounds contain irrational, exact dyadic and very small positive gross returns',()=>{
 const cash=(amounts:string[])=>amounts.map((amount,i)=>({date:new Date(Date.UTC(2025,0,1+i*365)).toISOString().slice(0,10),amount}));
 const irrational=certifiedFundMwr(cash(['-3','3','-3','2']));assert.equal(irrational.status,'UNIQUE_ROOT');
 assert.ok(Number(irrational.annualRate)<-0.20&&Number(irrational.annualRate)>-0.24);
 const dyadic=certifiedFundMwr(cash(['-3','4']));assert.equal(dyadic.status,'UNIQUE_ROOT');assert.equal(dyadic.annualRate,'0.333333333333333333');
 const tiny=certifiedFundMwr(cash(['-1000000000000000000','1.50']));assert.equal(tiny.status,'UNIQUE_ROOT');assert.ok(tiny.annualRateInterval[1].startsWith('-0.999999'));
});

test('only explicit complete unfunded inception supports zero opening value, and later zero basis cannot reinstate it',()=>{
 const store=new EventStore(':memory:');try{
  store.appendInstruments([instrument]);const s=new AccountingService(store);
  const reg:Extract<PrivateFundInstruction,{kind:'REGISTER'}>={kind:'REGISTER',openingState:'NEW_UNFUNDED_PRIMARY_INTEREST',completePrimaryHistory:true,commitment:'1000',evidenceId:'confirmed new subscription'};
  assert.throws(()=>s.appendEvents([event('invalid',{...reg,completePrimaryHistory:false})]),/complete history/);
  s.appendEvents([deposit,event('R',reg),event('Q',{kind:'REGISTER',completePrimaryHistory:true,commitment:'1000',evidenceId:'usual'},'Q')]);
  const value=(asOf:string)=>JSON.parse(s.reportJson('bundle',{asOf,prices:{},includeJournals:false,portfolioIds:['P']})).accounting[0];
  assert.equal(value(date).nav,'1000');assert.equal(value(date).privateFunds[0].valuationPolicy,'NEW_UNFUNDED_PRIMARY_INTEREST');
  assert.equal(s.privateFundReport({asOf:date,portfolioId:'Q'}).interests[0].valuationAvailable,false);
  s.appendEvents([mark('override','5',[])]);assert.equal(value(date).nav,'1005');
  const next='2025-01-14';s.appendEvents([{...notice,effectiveDate:next,privateFundInstruction:{...call,grossAmount:'1',enforceableDate:next,capitalCreditDate:next,lines:[{...line,classification:'EXPENSE',amount:'1',baseCommitmentUse:'0'}]}}]);
  assert.throws(()=>value(next),/Unavailable/);
  assert.throws(()=>s.appendEvents([{...event('erase',reg),supersedes:'notice',recordedAt:'2025-02-01T12:00:00Z'}]),/correction/);
  assert.throws(()=>s.appendEvents([{...notice,id:'move',supersedes:'notice',recordedAt:'2025-02-01T12:00:00Z'}]),/correction/);
  assert.throws(()=>value(next),/Unavailable/);
 }finally{store.close();}
});

test('same-day LP receipt funds a recall and its own payment across shuffled source order, correction cutoffs and durable reopen',()=>{
 const root=mkdtempSync(join(tmpdir(),'same-day-lp-')),path=join(root,'book.db');
 const prior='2025-01-14',today='2025-01-15',time=(hour:string)=>today+'T'+hour+':00:00Z';
 const effective=(id:string,ins:PrivateFundInstruction,day:string,at=day+'T12:00:00Z',asset='LP')=>({...event(id,ins),effectiveDate:day,recordedAt:at,instrumentId:asset});
 const d:Extract<PrivateFundInstruction,{kind:'DISTRIBUTION_NOTICE'}>={kind:'DISTRIBUTION_NOTICE',noticeId:'D',evidenceId:'income',grossAmount:'60',lines:[
   {lineId:'cap',classification:'CAPITAL_RETURN',location:'INSIDE_FUND',amount:'60',basisAllocations:[{noticeId:'C',lineId:'invest',amount:'60'}]}],
   recallRights:[{rightId:'r',face:'60',exercisableFrom:today,lastEligibleDate:today}]};
 const origin=effective('origin',d,prior),rec=effective('origin-wire',{kind:'SETTLE',cashDirection:'RECEIVE',wireAmount:'60',allocations:[{noticeId:'D',lineId:'cap',amount:'60'}],evidenceId:'bank'},today,time('12'));
 const draw=effective('redraw',{...call,noticeId:'R',grossAmount:'40',enforceableDate:today,capitalCreditDate:today,lines:[{...line,amount:'40',baseCommitmentUse:'0',recallUses:[{rightId:'r',amount:'40'}]}]},today,time('11'));
 const pay=effective('outgoing',{kind:'SETTLE',cashDirection:'PAY',wireAmount:'40',allocations:[{noticeId:'R',lineId:'invest',amount:'40'}],evidenceId:'bank'},today,time('11'));
 const val=effective('nav',{kind:'NAV_STATEMENT',amount:'380',currency:'USD',evidenceId:'nav',coveredNoticeRevisionIds:['notice','origin','redraw']},today,time('11'));
 const seed=[deposit,register,notice,event('seed-wire',settle),origin];
 for(const ordered of [[rec,draw,pay,val],[pay,val,draw,rec],[val,draw,rec,pay]]){
  const e=new AccountingEngine([instrument]);const s=e.replay([...seed,...ordered]).get('P')!;
  assert.deepEqual([s.cash,s.payable,s.receivable,s.positions.get('LP')!.privateFund!.recallRights[0].available],['600','0','0','20']);
  assert.deepEqual(s.journals.filter(j=>j.effectiveDate===today&&j.account==='cash').map(j=>j.eventId),['origin-wire','outgoing']);
 }
 const other:Instrument={...instrument,id:'OTHER'};const mixed=new AccountingEngine([instrument,other]);
 const parallel=seed.filter(e=>e.type==='PRIVATE_FUND').map(e=>({...e,id:'other-'+e.id,instrumentId:'OTHER'}));
 assert.throws(()=>mixed.replay([{...deposit,amount:'2000'},...seed.slice(1),...parallel,{...rec,id:'foreign-wire',instrumentId:'OTHER'},draw]),/settled/);
 const joint:Extract<PrivateFundInstruction,{kind:'SETOFF'}>={kind:'SETOFF',confirmed:true,evidenceId:'legal setoff',amount:'40',callAllocations:[{noticeId:'R',lineId:'invest',amount:'40'}],distributionAllocations:[{noticeId:'D',lineId:'cap',amount:'40'}]};
 assert.throws(()=>mixed.replay([...seed,draw,effective('circular',joint,today)]),/Cyclic/);
 const corrected=effective('redraw-confirmed',{...draw.privateFundInstruction as Extract<PrivateFundInstruction,{kind:'CALL_NOTICE'}>,matchingSetoff:{
   confirmed:true,evidenceId:'legal setoff',amount:'40',callAllocations:joint.callAllocations,distributionAllocations:joint.distributionAllocations}},today,time('14'));
 const report=(service:AccountingService,knownAt?:string)=>JSON.parse(service.reportJson('bundle',{asOf:today,knownAt,prices:{},includeJournals:true}));
 try{
  let store=new EventStore(path);store.appendInstruments([instrument]);let s=new AccountingService(store);
  s.appendEvents([...seed,pay,val,draw,rec]);
  assert.throws(()=>report(s,time('11')),/settled/);assert.equal(report(s,time('12')).accounting[0].nav,'980');
  const revision=store.revisionToken();
  const bad={...rec,id:'bad-receipt',recordedAt:time('15'),supersedes:rec.id,privateFundInstruction:{...rec.privateFundInstruction as Extract<PrivateFundInstruction,{kind:'SETTLE'}>,wireAmount:'10',allocations:[{noticeId:'D',lineId:'cap',amount:'10'}]}};
  assert.throws(()=>s.appendEvents([bad]),/settled/);assert.equal(store.revisionToken(),revision);store.close();
  store=new EventStore(path);s=new AccountingService(store);try{assert.equal(report(s).accounting[0].cash,'600');assert.throws(()=>report(s,time('11')),/settled/);}finally{store.close();}
  const jointStore=new EventStore(':memory:');try{
   jointStore.appendInstruments([instrument]);const js=new AccountingService(jointStore);
   const fixedNav={...val,id:'joint-nav',recordedAt:time('14'),privateFundInstruction:{...val.privateFundInstruction as Extract<PrivateFundInstruction,{kind:'NAV_STATEMENT'}>,coveredNoticeRevisionIds:['notice','origin',corrected.id]}};
   js.appendEvents([...seed,draw,{...corrected,supersedes:draw.id},fixedNav]);
   assert.throws(()=>report(js,time('11')),/settled/);const at=report(js,time('14')).accounting[0];
   assert.deepEqual([at.cash,at.receivable,at.payable,at.privateFunds[0].paidIn,at.privateFunds[0].distributions],['580','20','0','460','40']);
  }finally{jointStore.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

import {verifyAnnualFundInterval} from '../src/core/private-fund-roots.js';
test('annual projection independently rejects reversed, wide and falsely precise rate certificates',()=>{
 const y={n:10n,d:11n},status=(mid:string,a:string,b:string)=>verifyAnnualFundInterval(365,y,y,mid,a,b).status;
 assert.equal(status('1.1','1.099999999999999999','1.100000000000000001'),'UNIQUE_ROOT');
 assert.equal(status('1.1','1.099999999999999999','1.2'),'UNSUPPORTED_CERTIFIED_PRECISION');
 assert.equal(status('1.1','1.100000000000000001','1.100000000000000002'),'UNSUPPORTED_CERTIFIED_PRECISION');
 assert.equal(status('1.1','1.099999999999999997','1.099999999999999999'),'UNSUPPORTED_CERTIFIED_PRECISION');
 assert.equal(status('1.100000000000000005','1.100000000000000004','1.100000000000000006'),'UNSUPPORTED_CERTIFIED_PRECISION');
 assert.equal(status('1.099999999999999994','1.099999999999999993','1.099999999999999995'),'UNSUPPORTED_CERTIFIED_PRECISION');
 assert.throws(()=>verifyAnnualFundInterval(0,y,y,'1','1','1'),/certificate/);
 assert.throws(()=>verifyAnnualFundInterval(365,y,y,'NaN','1','1'),/certificate/);
 const one={n:1n,d:1n};assert.equal(verifyAnnualFundInterval(365,one,one,'1','1','1').status,'UNIQUE_ROOT');
});

test('same-day explicit graph orders prior fee funding, linked refund, recall amendment, legal sale and final cancellation',()=>{
 const d='2025-01-14',ev=(id:string,ins:PrivateFundInstruction)=>({...event(id,ins),effectiveDate:d,recordedAt:d+'T12:00:00Z'});
 const e=new AccountingEngine([instrument]),alloc=(noticeId:string,lineId:string,amount:string)=>({noticeId,lineId,amount});
 const nt=ev('expense',{...call,noticeId:'C',grossAmount:'5',enforceableDate:d,capitalCreditDate:d,lines:[{...line,lineId:'fee',classification:'EXPENSE',baseCommitmentUse:'0',amount:'5'}]});
 const paid=ev('wire',{kind:'SETTLE',cashDirection:'PAY',wireAmount:'5',evidenceId:'bank',allocations:[alloc('C','fee','5')]});
 const rf=ev('refund',{kind:'DISTRIBUTION_NOTICE',noticeId:'R',grossAmount:'1',evidenceId:'refund',recallRights:[],lines:[{lineId:'refund',amount:'1',classification:'EXCESS_FEE',location:'INSIDE_FUND',baseCommitmentRestore:'0',originalNoticeId:'C',originalLineId:'fee'}]});
 const benefit=ev('benefit',{kind:'DISTRIBUTION_NOTICE',noticeId:'D',grossAmount:'10',evidenceId:'income',lines:[{classification:'INCOME',location:'INSIDE_FUND',lineId:'i',amount:'10'}],recallRights:[{rightId:'right',face:'10',exercisableFrom:d,lastEligibleDate:d}]});
 const amend=ev('amend',{kind:'RECALL_AMEND',evidenceId:'waive',rightId:'right',lastEligibleDate:d,waiveAmount:'1'});
 const sale=ev('sale',{kind:'SECONDARY_SALE',transferId:'T',fractionOfRemainingInterest:'0.5',baseCommitmentAssigned:'500',recallAssignments:[{rightId:'right',amount:'4.50'}],grossConsideration:'15',exitFee:'1',settlementDate:d,retainedClaims:'SELLER_EX_DECLARED_CLAIMS_V1',evidenceId:'trade'});
 const settleSale=ev('settle-sale',{kind:'SECONDARY_SETTLE',transferId:'T',grossConsideration:'15',exitFee:'1',netWire:'14',evidenceId:'dvp'});
 const cancel=ev('cancel',{kind:'LIQUIDATE',confirmation:'LEGAL_CANCELLATION_V1',baseCommitmentRelease:'500',recallReleases:[{rightId:'right',amount:'4.50'}],evidenceId:'legal cancellation'});
 const statement=ev('statement',{kind:'NAV_STATEMENT',currency:'USD',evidenceId:'final',amount:'0',coveredNoticeRevisionIds:['expense','refund','benefit','sale','cancel']});
 const state=e.replay([deposit,register,amend,statement,cancel,settleSale,sale,rf,paid,nt,benefit]).get('P')!;
 assert.deepEqual([state.cash,state.receivable,state.payable,state.fees,state.income,state.realizedPnl],['1009','11','0','5','10','15']);
 assert.equal(state.positions.get('LP')!.privateFund!.legalFraction,'0');
});

test('multiple same-day receipt sources, unknown recall component and linked excess cannot silently fund an unrelated call',()=>{
 const e=new AccountingEngine([instrument]);const base=[deposit,register,notice,event('seed-wire',settle)];
 const d='2025-01-14',ev=(id:string,ins:PrivateFundInstruction)=>({...event(id,ins),effectiveDate:d,recordedAt:d+'T12:00:00Z'});
 const dist=ev('d',{kind:'DISTRIBUTION_NOTICE',noticeId:'D',evidenceId:'distribution',grossAmount:'65',recallRights:[{rightId:'r',face:'60',exercisableFrom:d,lastEligibleDate:d}],lines:[
 {lineId:'ordinary',classification:'INCOME',amount:'60',location:'INSIDE_FUND'},
 {lineId:'excess',classification:'EXCESS_FEE',amount:'5',location:'INSIDE_FUND',originalNoticeId:'C',originalLineId:'fee',baseCommitmentRestore:'0'}]});
 const draw:Extract<PrivateFundInstruction,{kind:'CALL_NOTICE'}>={...call,noticeId:'R',enforceableDate:d,capitalCreditDate:d,grossAmount:'40',lines:[{...line,amount:'40',baseCommitmentUse:'0',recallUses:[{rightId:'r',amount:'40'}]}]};
 const alloc=(noticeId:string,lineId:string,amount:string)=>({noticeId,lineId,amount});
 const receipt=(id:string,n:string)=>ev(id,{kind:'SETTLE',evidenceId:'wire',cashDirection:'RECEIVE',wireAmount:n,allocations:[alloc('D','ordinary',n)]});
 const done=e.replay([...base,dist,ev('redraw',draw),receipt('first','50'),receipt('second','10')]).get('P')!;
 assert.deepEqual([done.payable,done.receivable,done.cash],['40','5','640']);
 const bad=(callLine:string,originLine:string)=>({...draw,matchingSetoff:{confirmed:true as const,evidenceId:'illegal',amount:'5',callAllocations:[alloc('R',callLine,'5')],distributionAllocations:[alloc('D',originLine,'5')]}});
 assert.throws(()=>e.replay([...base,dist,ev('invalid',bad('missing','ordinary'))]),/identified recall call component/);
 assert.throws(()=>e.replay([...base,dist,ev('invalid',bad('invest','excess'))]),/ordinary originating distribution/);
});

test('an exact repeated transformed root can land on a rational Sturm split',()=>{
 const result=certifiedFundMwr([{date:'2025-01-01',amount:'9'},{date:'2026-01-01',amount:'-6'},{date:'2027-01-01',amount:'1'}]);
 assert.equal(result.status,'UNIQUE_ROOT');assert.equal(result.repeated,true);
 assert.deepEqual(result.yInterval,['3/1','3/1']);assert.equal(result.annualRate,'-0.666666666666666667');
});

test('inside paid-in, outside expenses and total investor outflow retain their legal classifications',()=>{
 const store=new EventStore(':memory:');try{
  store.appendInstruments([instrument]);const service=new AccountingService(store);
  const expense={...call.lines[1],amount:'10',location:'OUTSIDE_FUND' as const};
  service.appendEvents([deposit,register,event('qualified',{...call,grossAmount:'110',lines:[{...line,amount:'100',baseCommitmentUse:'100'},expense]}),
   event('wire',{...settle,wireAmount:'110',allocations:[{noticeId:'C',lineId:'invest',amount:'100'},{noticeId:'C',lineId:'fee',amount:'10'}]}),mark('qualifiedNAV','100',['qualified'])]);
  const bundle=JSON.parse(service.reportJson('bundle',{asOf:date,prices:{},includeJournals:true}));
  const interest=bundle.privateFunds[0],r=interest.returns;
  assert.deepEqual([interest.paidIn,r.insideFundPaidIn,r.outsideFundExpense,r.grossInvestorOutflow,r.grossInvestorInflow],['100','100','10','110','0']);
  assert.deepEqual([bundle.accounting[0].cash,bundle.accounting[0].fees,bundle.accounting[0].nav],['890','10','990']);
  assert.deepEqual(r.grossFlows.map((f:{location:string})=>f.location),['INSIDE_FUND','OUTSIDE_FUND']);
  assert.deepEqual([r.multiples.status,r.mwr.status],['UNSUPPORTED_OUTSIDE_FUND_FLOWS','UNSUPPORTED_OUTSIDE_FUND_FLOWS']);
 }finally{store.close();}
});
test('eighty-one irregular contributions and distributions across twenty years have one certified zero return',()=>{
 const start=Date.UTC(1990,0,1);
 const flows=Array.from({length:82},(_,i)=>({date:new Date(start+(90*i+(i%7))*86400000).toISOString().slice(0,10),amount:i<41?'-100':'100'}));
 const result=certifiedFundMwr(flows);
 assert.equal(result.status,'UNIQUE_ROOT');
 assert.equal(result.annualRate,'0');
});
