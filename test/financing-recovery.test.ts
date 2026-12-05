import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import type { AccountingEvent } from '../src/core/types.js';

test('external writes after a warm cash-only projection preserve cutoff claims, revisions, and cash funding after reopen',()=>{
  const dir=mkdtempSync(join(tmpdir(),'financing-reopen-'));
  const path=join(dir,'ledger.sqlite'),one=new EventStore(path);
  let two=new EventStore(path);
  const service=new AccountingService(one);
  const day=(n:number)=>'2025-07-'+String(n).padStart(2,'0');
  function event(id:string,type:AccountingEvent['type'],n:number,fields:Partial<AccountingEvent>={}):AccountingEvent {
    return {id,type,portfolioId:'P',effectiveDate:day(n),recordedAt:day(n)+'T12:00:00Z',...fields};
  }
  const prices={E:'9'};
  const view=(s:AccountingService,knownAt?:string)=>s.reportJson('bundle',{asOf:day(7),prices,knownAt,includeJournals:true,includeFinancing:true});
  const history=(s:AccountingService,knownAt?:string)=>s.ledgerHistoryJson({flowTiming:'end-of-day',knownAt,
    checkpoints:[1,2,3,4,5,6,7].map(n=>({date:day(n),prices}))});
  const full=(s:AccountingService,knownAt?:string)=>JSON.parse(view(s,knownAt)).accounting[0];
  try{
    one.appendInstruments([{id:'E',assetClass:'equity',name:'Equity',currency:'USD'}]);
    service.appendEvents([event('fund','DEPOSIT',1,{amount:'1000'})]);
    const ordinary={asOf:day(7),prices,includeJournals:false};
    assert.equal(JSON.parse(service.reportJson('accounting',ordinary)).total.nav,'1000');
    const coldHistory=history(service);assert.equal(history(service),coldHistory);
    let other=new AccountingService(two);
    const settlement={contractId:'C',instrumentId:'E',currency:'USD',fxRate:'1'};
    const borrow=event('bor','BORROW_OPEN',2,{contractId:'C',instrumentId:'E',allocationId:'custody',counterpartyId:'L',fundingProfile:'PREFUNDED_ONLY',quantity:'10',settlementDate:day(2)});
    const open=event('open','SHORT_OPEN',2,{...settlement,quantity:'10',price:'10',fee:'0',settlementDate:day(2),confirmedInvoiceAmount:'100',confirmedAccruedAmount:'0',
      openingCashPolicy:'GROSS_RECEIPT_THEN_FEE_V1',borrowAllocations:[{allocationId:'custody',quantity:'10'}]});
    const claim=event('reg','MANUFACTURED_DISTRIBUTION_REGISTER',3,{...settlement,obligationId:'div',sourceCorporateEventId:'co',cutoff:day(3),payDate:day(5),registeredQuantity:'10',cashPerShare:'0.5',confirmedGrossAmount:'5'});
    other.appendEvents([borrow,open,claim]);
    const after=full(service);assert.deepEqual([after.nav,after.payable,after.financing.shortCleanLiability],['1005','5','90']);
    assert.equal(JSON.parse(service.reportJson('accounting',ordinary)).total.nav,'1005');
    assert.notEqual(history(service),coldHistory);
    service.appendEvents([event('cover','SHORT_COVER',4,{...settlement,quantity:'10',price:'9',fee:'0',settlementDate:day(4),confirmedInvoiceAmount:'90',confirmedAccruedAmount:'0',selectorProfile:'FIFO'}),
      event('ret','BORROW_RETURN',4,{contractId:'C',instrumentId:'E',settlementDate:day(4),borrowAllocations:[{allocationId:'custody',quantity:'10'}],quantity:'10'})]);
    const closed=full(other);assert.deepEqual([closed.payable,closed.financing.shortCleanLiability,closed.financing.obligations[0].remainingLocal],['5','0','5']);
    two.close();two=new EventStore(path);other=new AccountingService(two);
    assert.equal(view(other),view(service));
    const pay=event('pay','FINANCING_PAYMENT',5,{...settlement,obligationId:'div',amount:'2'});
    other.appendEvents([pay]);
    const cutoff=day(5)+'T23:59:59Z',past=view(service,cutoff),pastHistory=history(service,cutoff);
    const preRevision=full(service);assert.deepEqual([preRevision.cash,preRevision.payable,preRevision.income],['1008','3','-5']);
    const updated={...claim,id:'reg2',supersedes:'reg',recordedAt:day(6)+'T12:00:00Z',cashPerShare:'0.7',confirmedGrossAmount:'7'};
    other.appendEvents([updated]);
    const revised=full(service);assert.deepEqual([revised.cash,revised.payable,revised.income,revised.nav],['1008','5','-7','1003']);
    assert.equal(view(service,cutoff),past);assert.equal(history(service,cutoff),pastHistory);
    const before=view(service);const beforeHistory=history(service);const events=one.events();
    assert.throws(()=>other.appendEvents([{...pay,id:'bad',amount:'6',effectiveDate:day(7),recordedAt:day(7)+'T12:00:00Z'}]));
    assert.deepEqual(one.events(),events);assert.equal(view(service),before);assert.equal(history(service),beforeHistory);
    two.close();two=new EventStore(path);other=new AccountingService(two);
    assert.equal(view(other),before);assert.equal(history(other),beforeHistory);assert.equal(view(other,cutoff),past);
    other.appendEvents([{...pay,id:'rest',amount:'5',effectiveDate:day(7),recordedAt:day(7)+'T12:00:00Z'}]);
    const final=full(service);assert.deepEqual([final.cash,final.payable,final.financing.obligations[0].status,final.nav],['1003','0','SETTLED','1003']);
  }finally{one.close();two.close();rmSync(dir,{recursive:true,force:true});}
});
test('separate connections competing for the same delivered units recheck availability under the writer lock',()=>{
  const dir=mkdtempSync(join(tmpdir(),'financing-competition-')),path=join(dir,'ledger.sqlite');
  const first=new EventStore(path),second=new EventStore(path),date='2025-06-02';
  try{
    first.appendInstruments([{id:'E',assetClass:'equity',name:'Equity',currency:'USD'}]);
    const s=new AccountingService(first),t=new AccountingService(second);
    const origin={portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z'};
    s.appendEvents([{...origin,id:'fund',type:'DEPOSIT',amount:'100'}, {...origin,id:'borrow',type:'BORROW_OPEN',instrumentId:'E',contractId:'C',counterpartyId:'L',
      allocationId:'pool',quantity:'10',fundingProfile:'PREFUNDED_ONLY',settlementDate:date}]);
    const wire={asOf:date,prices:{E:'10'},includeFinancing:true,includeJournals:true};
    assert.equal(s.reportJson('bundle',wire),t.reportJson('bundle',wire));
    const firstOpen:AccountingEvent={...origin,type:'SHORT_OPEN',id:'first',instrumentId:'E',contractId:'C',quantity:'7',price:'10',fee:'0',currency:'USD',fxRate:'1',
      confirmedInvoiceAmount:'70',confirmedAccruedAmount:'0',settlementDate:date,openingCashPolicy:'NET_PROCEEDS_WITHHELD_FEE_V1',borrowAllocations:[{allocationId:'pool',quantity:'7'}]};
    s.appendEvents([firstOpen]);const afterFirst=s.reportJson('bundle',wire),expectedEvents=first.events(),token=second.revisionToken();
    assert.throws(()=>t.appendEvents([{...firstOpen,id:'second'}]));assert.equal(second.revisionToken(),token);assert.deepEqual(second.events(),expectedEvents);
    assert.equal(t.reportJson('bundle',wire),afterFirst);
    t.appendEvents([{...firstOpen,id:'second',quantity:'3',confirmedInvoiceAmount:'30',borrowAllocations:[{allocationId:'pool',quantity:'3'}]}]);
    const last=JSON.parse(s.reportJson('bundle',wire)).accounting[0].financing;
    assert.deepEqual(last.shortLots.map((l:{lotId:string;remainingQuantity:string})=>[l.lotId,l.remainingQuantity]),[['first','7'],['second','3']]);
    assert.deepEqual([last.custody[0].borrowedCustody,last.custody[0].deliveredShort],['0','10']);
  }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true});}
});
