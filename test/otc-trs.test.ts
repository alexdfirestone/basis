import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import type { TrsTerms } from '../src/core/otc-types.js';
import { AccountingEngine } from '../src/core/engine.js';
import { reportBundle } from '../src/reports/bundle.js';
import { D } from '../src/core/money.js';
const dates=['2025-11-01','2025-11-11','2025-11-21'];
const stock:Instrument={id:'S',name:'Reference stock',assetClass:'equity',currency:'USD'};
const t:TrsTerms={profile:'USD_EQUITY_TRS_V1',referenceSecurityId:'S',referenceUnits:'20',startingPrice:'50',financingNotional:'1000',fixedRate:'0.036',
  fixedDayCount:'ACT/360',periods:dates.slice(1).map((end,k)=>({start:dates[k],end,paymentDate:end})),settlementPolicy:'NET_SAME_CONTRACT'};
function def(terms:TrsTerms):Instrument{return {id:'T',name:'TRS',currency:'USD',assetClass:'swap',issueDate:dates[0],maturityDate:dates[2],otcTerms:terms}}
function ev(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields};
}
const open=ev('o','OTC_OPEN',dates[0],{instrumentId:'T',quantity:'1',side:'LONG'});
const f={instrumentId:'T',otcLotId:'o'};
const dist=ev('d','TRS_DISTRIBUTION','2025-11-06',{...f,cashPerShare:'0.5',sourceCorporateEventId:'corp'});
const r=ev('r','TRS_RESET',dates[1],{...f,periodEnd:dates[1],referencePrice:'48',fixingSourceId:'supplied-1'});
const r2=ev('r2','TRS_RESET',dates[2],{...f,periodEnd:dates[2],referencePrice:'55',fixingSourceId:'supplied-2'});
function view(e:AccountingEngine,asOf:string,mark='0'){return reportBundle(e.states.values(),e.instruments,e.modules,{T:mark},asOf)}
test('two-period total-return swap keeps reference stock unowned, resets price basis and separates distributions and financing',()=>{
  for(const policy of ['GROSS_PREFUNDED','NET_SAME_CONTRACT'] as const) for(const side of ['LONG','SHORT'] as const){
    const e=new AccountingEngine([stock,def({...t,settlementPolicy:policy})]),s=side==='LONG'?1:-1,signed=(n:string)=>new D(n).mul(s).toFixed();
    e.replay([ev('capital','DEPOSIT',dates[0],{amount:'1000'}),{...open,side},dist]);
    const middle=view(e,dist.effectiveDate,'-20');assert.equal(middle.accounting[0].nav,side==='LONG'?'989.5':'1010.5');
    assert.deepEqual([middle.openTaxLots.length,middle.holdings.length,middle.otcLots![0].accruedReferenceDistributionUsd,middle.otcLots![0].accruedFinancingUsd],[0,1,signed('10'),signed('-0.5')]);
    e.apply(r);const first=view(e,dates[1]).accounting[0];assert.deepEqual([first.realizedPnl,first.income],[signed('-40'),signed('9')]);
    const payment=(i:number,source:string,net:string,paid:string,got:string)=>ev('p'+i,'OTC_PAYMENT',dates[i],{...f,obligationId:JSON.stringify(['o',source,'TRS']),amount:net,
      ...(policy==='GROSS_PREFUNDED'?{grossPayAmount:s===1?paid:got,grossReceiveAmount:s===1?got:paid}:{})});
    e.apply(payment(1,'r','31','41','10'));e.apply(r2);
    const close=view(e,dates[2]),lot=close.otcLots![0];assert.deepEqual(lot.trsResets!.map(x=>[x.openingReferencePrice,x.closingReferencePrice,x.distributionIds]),[['50','48',['d']],['48','55',[]]]);
    assert.deepEqual([close.holdings.length,lot.cleanRealized,lot.income],[0,signed('100'),signed('8')]);
    e.apply(payment(2,'r2','139','1','140'));assert.equal(view(e,dates[2]).accounting[0].cash,s===1?'1108':'892');
  }
});
test('TRS selected reference, actual ex-date, period identity, price source and collateral-free funding are enforced',()=>{
  const i=def(t);assert.throws(()=>new AccountingEngine([i]).apply(open),/registered USD/);
  const rate={...t,periods:[{start:dates[0],end:dates[1],paymentDate:dates[1]}]};assert.throws(()=>new AccountingEngine([def(rate)]),/Last TRS/);
  assert.throws(()=>new AccountingEngine([def({...t,periods:[{start:dates[1],end:dates[2],paymentDate:dates[2]}]})]),/Invalid TRS period/);
  const en=new AccountingEngine([stock,i]);en.apply(open);en.apply(dist);const before=structuredClone(en.states);
  for(const bad of [{...dist,id:'duplicate'},{...dist,id:'source',sourceCorporateEventId:undefined},{...dist,id:'outside',effectiveDate:dates[1],sourceCorporateEventId:'next'},
    {...r,fixingSourceId:undefined},{...r,periodEnd:dates[2]},{...r,referencePrice:'-1'}]){assert.throws(()=>en.apply(bad));assert.deepEqual(en.states,before);}
  assert.throws(()=>view(en,dates[2]),/Missing TRS/);
});
