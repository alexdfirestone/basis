import {D,positive,assertLedgerAmount} from './money.js';
import {allocateMoney} from './lots.js';
import {noteId,noteKeys,noteUnits} from '../instruments/memory-note.js';
import {effectiveResults} from './note-observations.js';
import type {Instrument,AccountingEvent,PortfolioState,Position,LotDisposal,LotIncome} from './types.js';
import type {NoteCashClaim,NoteHolderFix} from './memory-note-types.js';
type Money=InstanceType<typeof D>;
const n=(v:string|number=0)=>new D(v);
function checked(v:Money){assertLedgerAmount(v);return v.toFixed()}
const cents=(v:Money)=>v.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
export function checkNotePosition(i:Instrument,p:Position,date:string){
 const rows=effectiveResults(i,date);
 if(p.quantity!=='0'&&p.noteThrough!==rows.length)throw new Error('Missing prior-close holder confirmation at an observation');
 return rows;
}
export function noteTrade(i:Instrument,p:Position|undefined,e:AccountingEvent){
 if(e.type!=='BUY'&&e.type!=='SELL')throw new Error('Use the contractual note fixing and payment lifecycle');
 const t=i.noteTerms!,date=e.effectiveDate;
 if(date<t.issueDate||e.settlementDate!==date||t.periods.some(p=>p.fixDate===date))throw new Error('Note trade requires same-day settlement outside an observation');
 noteUnits(e.quantity);for(const row of e.lotSelections??[])noteUnits(row.quantity);
 const rows=p?checkNotePosition(i,p,date):effectiveResults(i,date);
 if(rows.at(-1)?.terminal)throw new Error('Security retired at an earlier fixing');
 return rows.length;
}
export function planNoteHolder(s:PortfolioState,i:Instrument,e:AccountingEvent,post:(account:string,amount:Money,lotId?:string)=>void,retain:boolean){
 const origin=s.positions.get(i.id);if(!origin)throw new Error('Missing holder note position');
 const isFix=e.type==='NOTE_HOLDER_FIX',common=['id','type','instrumentId','portfolioId','effectiveDate','recordedAt','supersedes','sourceRef'];
 noteKeys(e,common.concat(isFix?['observationEventId','registeredQuantity','confirmedCouponCash','confirmedPrincipalCash']:['holderFixEventId','component','confirmedGrossAmount']));
 const source=noteId(e.sourceRef),date=e.effectiveDate,p:Position={...origin,lots:origin.lots.map(x=>({...x})),noteFixes:structuredClone(origin.noteFixes??[]),noteClaims:structuredClone(origin.noteClaims??[])};
 let cash=n(s.cash),receivable=n(s.receivable),income=n(s.income),realized=n(s.realizedPnl);
 const dispositions:LotDisposal[]=[],incomes:LotIncome[]=[];
 if(isFix){
  const rows=effectiveResults(i,date),r=rows.at(-1);
  if(!r||r.effectiveDate!==date||!r.revisions.includes(noteId(e.observationEventId))||p.noteThrough!==r.index-1||!noteUnits(e.registeredQuantity).eq(p.quantity)||Date.parse(e.recordedAt)<Date.parse(r.revisionRecordedAt[e.observationEventId!]))throw new Error('Missing original holder entitlement, eligible observation or holder knowledge');
  if(Array.from(s.pendingTrades.values()).some(x=>x.instrumentId===i.id))throw new Error('Unsettled note cannot cross holder fixing');
  const quantity=n(p.quantity),coupon=cents(quantity.mul(r.couponPerUnit)),principal=cents(quantity.mul(r.principalNumerator).div(r.principalDenominator));
  if(!positive(e.confirmedCouponCash,'confirmed coupon',true).eq(coupon)||!positive(e.confirmedPrincipalCash,'confirmed principal',true).eq(principal))throw new Error('Holder cash differs from confirmed aggregate payoff');
  const lots=p.lots.filter(x=>n(x.quantity).gt(0)),q=lots.map(x=>n(x.quantity)),coupons=allocateMoney(coupon,q),cashParts=allocateMoney(principal,q);
  const allocations:NoteHolderFix['allocations']=[];
  for(const [k,lot] of lots.entries()){
   const cost=r.terminal?n(lot.cost):n(),gain=cashParts[k].sub(cost);
   allocations.push({lotId:lot.id,units:lot.quantity,coupon:checked(coupons[k]),principal:checked(cashParts[k]),releasedBasis:checked(cost),realized:checked(gain)});
   if(!coupons[k].isZero()){
    incomes.push({id:JSON.stringify([e.id,lot.id,'coupon']),portfolioId:s.portfolioId,instrumentId:i.id,lotId:lot.id,eventId:e.id,effectiveDate:date,type:'NOTE_CONTINGENT_COUPON',quantity:lot.quantity,grossAmount:checked(coupons[k]),recoveredAccrued:'0',earnedIncome:checked(coupons[k])});
    lot.income=checked(n(lot.income!).add(coupons[k]));post('note_coupon_income',coupons[k].neg(),lot.id);
   }
   if(r.terminal){
    dispositions.push({id:JSON.stringify([e.id,lot.id]),portfolioId:s.portfolioId,instrumentId:i.id,lotId:lot.id,buyEventId:lot.id,saleEventId:e.id,acquiredDate:lot.acquiredDate,disposedDate:date,method:r.terminal==='CALL'?'NOTE_AUTOCALL':'MATURITY',quantity:lot.quantity,originalQuantity:lot.originalQuantity!,originalCost:lot.originalCost!,originalAccruedCost:'0',originalAcquisitionFees:lot.acquisitionFees!,cost:checked(cost),proceeds:checked(cashParts[k]),accruedCost:'0',accruedProceeds:'0',realizedPnl:checked(gain),fees:'0',earnedInterest:'0',acquisitionFees:lot.remainingAcquisitionFees!});
    post('investments',cost.neg(),lot.id);post('realized_pnl',gain.neg(),lot.id);p.realizedPnl=checked(n(p.realizedPnl).add(gain));realized=realized.add(gain);
   }
  }
  for(const [component,value] of [['COUPON',coupon],['PRINCIPAL',principal]] as const)if(!value.isZero()){
   const claim:NoteCashClaim={id:JSON.stringify([e.id,component]),fixEventId:e.id,observationEventId:r.id,component,amount:checked(value),outstanding:checked(value),dueDate:r.payDate};
   p.noteClaims!.push(claim);post(component==='COUPON'?'note_coupon_receivable':'note_principal_receivable',value);
  }
  p.noteFixes!.push({eventId:e.id,observationEventId:r.id,referencedObservationEventId:e.observationEventId!,sourceRef:source,fixDate:date,index:r.index,registeredQuantity:p.quantity,couponCash:checked(coupon),principalCash:checked(principal),allocations});
  p.noteThrough=r.index;if(r.terminal){p.quantity='0';p.lots=[]}
  income=income.add(coupon);p.income=checked(n(p.income).add(coupon));receivable=receivable.add(coupon).add(principal);
 }else{
  const c=p.noteClaims!.find(x=>x.fixEventId===e.holderFixEventId&&x.component===e.component);
  if(!c||c.paymentEventId||date<c.dueDate||!positive(e.confirmedGrossAmount,'confirmed cash settlement').eq(c.outstanding))throw new Error('No matching payable note claim or amount');
  const value=n(c.outstanding);cash=cash.add(value);receivable=receivable.sub(value);post('cash',value);post(c.component==='COUPON'?'note_coupon_receivable':'note_principal_receivable',value.neg());
  c.outstanding='0';c.paymentEventId=e.id;c.paymentDate=date;c.paymentSourceRef=source;
 }
 const money={cash:checked(cash),receivable:checked(receivable),income:checked(income),realizedPnl:checked(realized)};
 return ()=>{Object.assign(s,money);s.positions.set(i.id,p);if(retain){s.disposals!.push(...dispositions);s.lotIncome!.push(...incomes)}};
}
