import assert from 'node:assert/strict';
import test from 'node:test';
import { eventSchema } from '../src/api/schemas.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import { reportBundle } from '../src/reports/bundle.js';

const day='2025-07-08',equity:Instrument={id:'S',assetClass:'equity',currency:'USD',name:'Loaned security'};
const other:Instrument={...equity,id:'C',name:'Posted equity'};
function event(id:string,type:AccountingEvent['type'],details:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,effectiveDate:day,recordedAt:day+'T12:00:00Z',portfolioId:'P',...details};
}
const borrow=event('borrow','BORROW_OPEN',{instrumentId:'S',contractId:'borrow',allocationId:'units',counterpartyId:'bank',quantity:'5',
  fundingProfile:'PREFUNDED_ONLY',settlementDate:day});
const lend=event('lend','LEND_OPEN',{instrumentId:'S',contractId:'lend',allocationId:'loan',counterpartyId:'bank',quantity:'5',lotId:'s-buy',
  fundingProfile:'PREFUNDED_ONLY',settlementDate:day});
const posted=event('post','SECURITY_COLLATERAL_POST',{instrumentId:'S',collateralInstrumentId:'C',contractId:'borrow',lotId:'c-buy',
  allocationId:'security',quantity:'8',settlementDate:day,haircut:'0.2'});
const received=event('receive','SECURITY_COLLATERAL_RECEIVE',{instrumentId:'S',collateralInstrumentId:'C',contractId:'lend',
  allocationId:'security',quantity:'8',settlementDate:day,haircut:'0.1'});
const unpost=event('unpost','SECURITY_COLLATERAL_RETURN',{instrumentId:'S',contractId:'borrow',allocationId:'security',quantity:'3',settlementDate:day});
const refund=event('refund','SECURITY_COLLATERAL_REFUND',{instrumentId:'S',contractId:'lend',allocationId:'security',quantity:'8',settlementDate:day});
const purchase=(id:string,security:string,quantity:string)=>event(id,'BUY',{instrumentId:security,quantity,price:'10',settlementDate:day});
const settle=(id:string)=>event(id+'-settle','SETTLE',{tradeId:id});
function report(engine:AccountingEngine) {
  return reportBundle(engine.states.values(),engine.instruments,engine.modules,{S:'10',C:'12'},day,{includeFinancing:true});
}
test('posted securities retain economic ownership; released units can be sold and the remainder stays pledged',()=>{
  const engine=new AccountingEngine([equity,other],{financingAudit:true});
  engine.replay([event('fund','DEPOSIT',{amount:'100'}),purchase('c-buy','C','10'),settle('c-buy'),borrow]);
  assert.ok(eventSchema.safeParse(posted).success&&eventSchema.safeParse(unpost).success);
  engine.apply(posted);
  let b=report(engine),f=b.accounting[0].financing!;assert.deepEqual([b.accounting[0].nav,f.ownedLots![0].pledgedQuantity,f.ownedLots![0].availableSettledQuantity,f.collateral[0].currentUsdValue],['120','8','2','96']);
  assert.equal(f.valuationBridge!.find(r=>r.component==='LENDING_COLLATERAL_MEMORANDUM')?.cumulativePnl,'0');
  const sale=event('sell','SELL',{instrumentId:'C',quantity:'5',price:'12',settlementDate:day});
  assert.throws(()=>engine.apply(sale),/pledged/);
  engine.apply(unpost);engine.apply(sale);engine.apply(settle('sell'));
  b=report(engine);f=b.accounting[0].financing!;assert.deepEqual([b.accounting[0].nav,b.accounting[0].realizedPnl,f.collateral[0].status,f.ownedLots![0].availableSettledQuantity],['120','10','PARTIAL','0']);
  engine.apply({...unpost,id:'rest',quantity:'5'});f=report(engine).accounting[0].financing!;
  assert.deepEqual([f.collateral[0].status,f.collateral[0].currentUsdValue,f.ownedLots![0].availableSettledQuantity],['RETURNED','0','5']);
});
test('restricted lender memorandum never gives ownership, sale rights or an eligible collateral lot',()=>{
  const engine=new AccountingEngine([equity,other],{financingAudit:true});
  engine.replay([event('fund','DEPOSIT',{amount:'100'}),purchase('s-buy','S','10'),settle('s-buy'),lend,borrow,received]);
  assert.ok(eventSchema.safeParse(received).success&&eventSchema.safeParse(refund).success);
  const b=report(engine),f=b.accounting[0].financing!;
  assert.deepEqual([b.accounting[0].nav,b.accounting[0].marketValue,f.ownedLots!.length,f.collateral[0].currentUsdValue,f.collateral[0].ownedLotIdOrNull],['100','100',1,'96',null]);
  assert.throws(()=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{S:'10'},day,{includeFinancing:true}),/supplied collateral mark/);
  const before=structuredClone(engine.states);
  const invalid:AccountingEvent[]=[{...posted,lotId:'security'}, {...received,id:'duplicate'}, {...posted,contractId:'lend'}, {...received,id:'foreign',contractId:'borrow'},
    {...received,id:'wrong',lotId:'s-buy'}, {...received,id:'wrong-terms',haircut:'1'}, {...received,id:'missingCollateral',collateralInstrumentId:undefined}, {...received,id:'same',collateralInstrumentId:'S'},
    {...received,id:'unknownAsset',allocationId:'another',collateralInstrumentId:'unknown'}, {...received,id:'wrong-date',settlementDate:'2025-07-09'},
    {...received,id:'missingID',contractId:undefined}, {...unpost,allocationId:undefined}, {...refund,id:'wrongallocation',allocationId:'missing'},
    {...refund,id:'tooMany',quantity:'9'}, event('sell','SELL',{instrumentId:'C',quantity:'1',price:'10',settlementDate:day})];
  for(const row of invalid){assert.throws(()=>engine.apply(row));assert.deepEqual(engine.states,before);}
  engine.apply(refund);assert.equal(report(engine).accounting[0].financing!.collateral[0].status,'RETURNED');
  const empty=new AccountingEngine([equity,other]);assert.throws(()=>empty.apply(received),/correct collateral direction/);
  const foreign=new AccountingEngine([{...equity,currency:'EUR'},other]);foreign.apply(borrow);assert.throws(()=>foreign.apply(posted),/USD equity/);
});
