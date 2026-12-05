import { D, assertLedgerAmount, decimal, positive, validDate } from './money.js';
import { rebasePool } from './pooling.js';
import { loanMoney } from '../instruments/loan.js';
import { removeLoanPrincipal, type LoanPost } from './loan-principal.js';
import type { AccountingEvent, BasisAdjustment, DisposalMethod, Instrument, LotDisposal, LotIncome, PortfolioState } from './types.js';

export interface CreditTerms {
  profile:'CONFIRMED_USD_LENDER_WORKOUT_V1';
  impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN';
  retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY';
}
export type RightBucket='PRINCIPAL'|'INTEREST'|'COMMITMENT_FEE';
export interface RightItem {sourceEventId:string;bucket:RightBucket;lotId?:string;accrualEventId?:string;amount:string}
interface Right extends RightItem {remaining:string;expiryDate?:string;recovered:string;released:string}
interface CreditMovement {eventId:string;type:CreditEventType;date:string;amount?:string;rightItems?:RightItem[];election?:string}
export interface CreditState {
  originalCommitment:string;cancelledUndrawn?:string;cancellationEventId?:string;cancellationDate?:string;
  defaulted:boolean;nonaccrual:boolean;cancelled:boolean;reversedInterest:string;reversedFee:string;
  impairments:string;chargedOffFace:string;chargedOffBasis:string;principalRecoveries:string;interestRecoveries:string;feeRecoveries:string;
  rights:Right[];movements:CreditMovement[];
}
export interface CreditExposure extends CreditState {
  legalUndrawnCommitment:string;drawableCommitment:string;retainedPrincipal:string;retainedInterest:string;retainedFee:string;
}
export function newCreditState(originalCommitment:string):CreditState {
  return {originalCommitment,defaulted:false,nonaccrual:false,cancelled:false,reversedInterest:'0',reversedFee:'0',impairments:'0',chargedOffFace:'0',chargedOffBasis:'0',
    principalRecoveries:'0',interestRecoveries:'0',feeRecoveries:'0',rights:[],movements:[]};
}
export function creditExposure(w:CreditState,legal:string,_date:string):CreditExposure {
  const total=(bucket:RightBucket)=>w.rights.reduce((s,r)=>r.bucket===bucket?s.add(r.remaining):s,new D(0)).toFixed();
  return {...structuredClone(w),legalUndrawnCommitment:legal,drawableCommitment:w.defaulted||w.nonaccrual?'0':legal,
    retainedPrincipal:total('PRINCIPAL'),retainedInterest:total('INTEREST'),retainedFee:total('COMMITMENT_FEE')};
}
const fields={
  LOAN_DEFAULT_NOTICE:['undrawnElection'],LOAN_NONACCRUAL:[],LOAN_CURE:['cureScope'],
  LOAN_REVERSE_ACCRUAL:['confirmedInterest','confirmedCommitmentFee','rightElection','rightsExpiryDate'],
  LOAN_IMPAIR:['amount','lotReductions'],
  LOAN_CHARGE_OFF:['quantity','rightElection','rightsExpiryDate','disposalMethod','lotSelections'],
  LOAN_RECOVERY:['confirmedCash','rightItems'],LOAN_RELEASE_RIGHTS:['rightItems']
};
export type CreditEventType=keyof typeof fields;
const envelope=['id','portfolioId','instrumentId','recordedAt','effectiveDate','supersedes','type'];
const uniqueFields=['undrawnElection','cureScope','rightElection','rightsExpiryDate','rightItems','lotReductions'];
export function isWorkoutEvent(e:AccountingEvent):boolean {return Object.hasOwn(fields,e.type);}
export function rejectMisplacedWorkoutFields(e:AccountingEvent) {
  if(uniqueFields.some(k=>Object.hasOwn(e,k)))throw new Error('Credit fields require workout event');
}
function identifier(value:unknown):value is string {return typeof value==='string' && value.trim().length>0;}
function add(value:string,delta:InstanceType<typeof D>) {
  const next=new D(value).add(delta);assertLedgerAmount(next,'loan credit balance');return next.toFixed();
}
function key(r:Pick<Right,'sourceEventId'|'bucket'|'lotId'|'accrualEventId'>){
  return JSON.stringify([r.sourceEventId,r.bucket,r.lotId??null,r.accrualEventId??null]);
}
// Rewrite only the logical identifiers from this claim's instrument and portfolio.
// If a revision moves an event, the owning book no longer has that claim.
export function mapWorkoutReferences(e:AccountingEvent,latest:(id:string)=>string,lot=(id:string)=>latest(id)):AccountingEvent {
  return {...e,...(e.lotReductions?{lotReductions:e.lotReductions.map(r=>({...r,lotId:lot(r.lotId)}))}:{}),
    ...(e.rightItems?{rightItems:e.rightItems.map(r=>({...r,sourceEventId:latest(r.sourceEventId),
      ...(r.lotId?{lotId:lot(r.lotId)}:{}),...(r.accrualEventId?{accrualEventId:latest(r.accrualEventId)}:{})}))}:{})};
}
export function planWorkout(state:PortfolioState,e:AccountingEvent,i:Instrument,pooled:boolean,defaultMethod:DisposalMethod,post:LoanPost,retain:boolean){
  if(i.assetClass!=='loan'||!i.creditTerms||!isWorkoutEvent(e))throw new Error('Workout event requires configured credit profile');
  const old=state.positions.get(i.id);
  if(!old?.loanFacility||old.loanFacility.closed&&!(old.loanFacility.exchange&&['LOAN_RECOVERY','LOAN_RELEASE_RIGHTS'].includes(e.type)))throw new Error('Workout requires open loan facility');
  const type=e.type as CreditEventType,allowed:string[]=[...envelope,...fields[type]];
  if(Object.keys(e).some(k=>!allowed.includes(k)))throw new Error('Unsupported workout event field');
  const p=structuredClone(old),f=p.loanFacility!,w=p.loanCredit!,date=e.effectiveDate;
  if(date<i.issueDate!)throw new Error('Credit event before issue');
  const through=date>i.maturityDate!?i.maturityDate!:date;
  if(w.nonaccrual)f.lastAccrualDate=through;
  if(type!=='LOAN_RECOVERY'&&type!=='LOAN_RELEASE_RIGHTS'&&f.lastAccrualDate!==through)throw new Error('Accrue through workout or maturity date first');
  if(date>i.maturityDate!&&!(w.defaulted||w.nonaccrual||type==='LOAN_DEFAULT_NOTICE'||type==='LOAN_NONACCRUAL'||type==='LOAN_RECOVERY'||type==='LOAN_RELEASE_RIGHTS'))
    throw new Error('Post-maturity credit accounting requires confirmed workout');
  if(type==='LOAN_CHARGE_OFF'||type==='LOAN_REVERSE_ACCRUAL'){
    if(e.rightElection!=='RETAIN_RIGHT'&&e.rightElection!=='RELEASE_RIGHT')throw new Error('Supply legal right election');
    if(e.rightsExpiryDate!==undefined){
      validDate(e.rightsExpiryDate);
      if(e.rightElection!=='RETAIN_RIGHT'||e.rightsExpiryDate<date)throw new Error('Invalid retained-right expiry');
    }
  }
  let cash=state.cash,receivable=state.receivable,income=state.income,realized=state.realizedPnl;
  const incomeRows:LotIncome[]=[],basis:BasisAdjustment[]=[],disposals:LotDisposal[]=[];
  const movement:CreditMovement={eventId:e.id,type,date};
  const deltaIncome=(n:InstanceType<typeof D>)=>{income=add(income,n);p.income=add(p.income,n);};
  const deltaRealized=(n:InstanceType<typeof D>)=>{realized=add(realized,n);p.realizedPnl=add(p.realizedPnl,n);};
  function recordRight(bucket:RightBucket,amount:InstanceType<typeof D>,lotId?:string,accrualEventId?:string){
    if(amount.isZero())return;
    const entry:RightItem={sourceEventId:e.id,bucket,amount:amount.toFixed(),...(lotId?{lotId}:{}),...(accrualEventId?{accrualEventId}:{})};
    const retained=e.rightElection==='RETAIN_RIGHT';
    w.rights.push({...entry,remaining:retained?entry.amount:'0',recovered:'0',released:retained?'0':entry.amount,...(e.rightsExpiryDate?{expiryDate:e.rightsExpiryDate}:{})});
    (movement.rightItems??=[]).push(entry);
  }
  function interestRow(lotId:string,amount:InstanceType<typeof D>,category:'LOAN_INTEREST_REVERSAL'|'LOAN_INTEREST_RECOVERY',sourceAccrual:string){
    const lot=p.lots.find(l=>l.id===lotId);
    if(lot)lot.income=add(lot.income??'0',amount);
    if(retain)incomeRows.push({id:JSON.stringify([e.id,lotId,sourceAccrual,incomeRows.length]),lotId,eventId:e.id,portfolioId:e.portfolioId,
      instrumentId:i.id,effectiveDate:date,quantity:lot?.quantity??'0',type:category,grossAmount:amount.toFixed(),earnedIncome:amount.toFixed(),recoveredAccrued:'0'});
  }
  switch(type){
    case 'LOAN_DEFAULT_NOTICE':
      if(w.defaulted||!['CANCEL_UNDRAWN','KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING'].includes(e.undrawnElection!))throw new Error('Invalid loan default notice');
      if(!w.cancelled && e.undrawnElection==='CANCEL_UNDRAWN'){
        const terms=i.loanTerms!,use=terms.facilityKind==='REVOLVER'?p.quantity:f.drawnToDate;
        w.cancelledUndrawn=date>=i.maturityDate!?'0':new D(terms.committedAmount).sub(use).toFixed();
        w.cancellationEventId=e.id;w.cancellationDate=date;w.cancelled=true;
      }
      w.defaulted=true;movement.election=e.undrawnElection;break;
    case 'LOAN_NONACCRUAL':
      if(w.nonaccrual)throw new Error('Loan already on nonaccrual');
      w.nonaccrual=true;break;
    case 'LOAN_CURE': {
      const restoreDefault=e.cureScope==='DEFAULT_ONLY'||e.cureScope==='BOTH',resume=e.cureScope==='ACCRUAL_ONLY'||e.cureScope==='BOTH';
      if(!(restoreDefault||resume)||restoreDefault&&!w.defaulted||resume&&!w.nonaccrual||date>=i.maturityDate!)throw new Error('Invalid or expired cure');
      if(restoreDefault)w.defaulted=false;
      if(resume)w.nonaccrual=false;
      movement.election=e.cureScope;break;
    }
    case 'LOAN_REVERSE_ACCRUAL':{
      const interest=loanMoney(e.confirmedInterest,'reversed interest',true),fee=loanMoney(e.confirmedCommitmentFee,'reversed fee',true),total=interest.add(fee);
      if(!w.nonaccrual||total.isZero()||interest.gt(f.interestDue)||fee.gt(f.feeDue))throw new Error('Invalid loan accrual reversal');
      let remaining=interest;
      for(const claim of f.claims){
        if(remaining.isZero())break;
        const amount=D.min(remaining,claim.remaining);
        if(amount.isZero())continue;
        claim.remaining=new D(claim.remaining).sub(amount).toFixed();remaining=remaining.sub(amount);
        recordRight('INTEREST',amount,claim.lotId,claim.accrualEventId);interestRow(claim.lotId,amount.neg(),'LOAN_INTEREST_REVERSAL',claim.accrualEventId);
      }
      if(remaining.gt(0))throw new Error('Inconsistent outstanding accrued interest');
      recordRight('COMMITMENT_FEE',fee);
      f.interestDue=add(f.interestDue,interest.neg());f.feeDue=add(f.feeDue,fee.neg());
      w.reversedInterest=add(w.reversedInterest,interest);w.reversedFee=add(w.reversedFee,fee);
      receivable=add(receivable,total.neg());deltaIncome(total.neg());
      post('loan_receivable',total.neg());post('loan_interest_income',interest);post('loan_commitment_fee_income',fee);
      movement.election=e.rightElection;movement.amount=total.toFixed();break;
    }
    case 'LOAN_IMPAIR':{
      const amount=loanMoney(e.amount,'impairment'),priorBasis=p.lots.reduce((s,l)=>s.add(l.cost),new D(0));
      if(amount.gt(priorBasis))throw new Error('Loan impairment exceeds basis');
      const confirmations=new Map<string,InstanceType<typeof D>>();
      if(e.lotReductions!==undefined){
        if(!Array.isArray(e.lotReductions)||e.lotReductions.length===0)throw new Error('Missing impairment allocations');
        for(const row of e.lotReductions){
          if(!row||Object.keys(row).some(k=>!['lotId','amount'].includes(k))||!identifier(row.lotId)||confirmations.has(row.lotId))
            throw new Error('Invalid impairment allocation');
          confirmations.set(row.lotId,pooled?decimal(row.amount,'pooled lot reallocation'):positive(row.amount,'lot impairment'));
        }
      }else if(!pooled)throw new Error('Identified loan requires impairment allocations');
      const target=pooled?new Map(rebasePool(p.lots,priorBasis.sub(amount)).map(change=>[change.lot.id,change.newCost])):undefined;
      let total=new D(0);
      for(const lot of p.lots){
        const oldCost=lot.cost,part=target?new D(oldCost).sub(target.get(lot.id)!):confirmations.get(lot.id)??new D(0);
        if(part.gt(oldCost))throw new Error('Invalid impaired lot basis');
        if(target&&e.lotReductions&&!part.eq(confirmations.get(lot.id)??0))throw new Error('Pooled impairment confirmation mismatch');
        confirmations.delete(lot.id);
        if(part.isZero())continue;
        lot.cost=new D(oldCost).sub(part).toFixed();lot.adjustedBasis=true;total=total.add(part);
        post('investments',part.neg(),lot.id);post('loan_credit_loss',part,lot.id);
        basis.push({id:JSON.stringify([e.id,lot.id]),portfolioId:e.portfolioId,instrumentId:i.id,eventId:e.id,lotId:lot.id,effectiveDate:date,
          quantity:lot.quantity,reason:'LOAN_IMPAIRMENT',oldCost,newCost:lot.cost,adjustment:part.neg().toFixed()});
      }
      if(confirmations.size||!total.eq(amount))throw new Error('Unreconciled impairment allocations');
      deltaRealized(amount.neg());w.impairments=add(w.impairments,amount);movement.amount=amount.toFixed();break;
    }
    case 'LOAN_CHARGE_OFF':{
      if(!w.defaulted&&!w.nonaccrual)throw new Error('Charge-off requires confirmed workout');
      const method=pooled?'FIFO':e.disposalMethod??defaultMethod;
      const output=removeLoanPrincipal(p,e,pooled,method,post);
      p.lots=p.lots.filter(l=>new D(l.quantity).gt(0));
      deltaRealized(output.gain);for(const r of output.rows)disposals.push(r);for(const r of output.basis)basis.push(r);
      for(const row of output.rows)recordRight('PRINCIPAL',new D(row.quantity),row.lotId);
      w.chargedOffBasis=add(w.chargedOffBasis,output.gain.neg());w.chargedOffFace=add(w.chargedOffFace,new D(e.quantity!));
      movement.election=e.rightElection;movement.amount=new D(e.quantity!).toFixed();break;
    }
    case 'LOAN_RECOVERY':case 'LOAN_RELEASE_RIGHTS':{
      if(!Array.isArray(e.rightItems)||!e.rightItems.length)throw new Error('Identify loan workout rights');
      const rights=new Map(w.rights.map(r=>[key(r),r])),seen=new Set<string>(),recover=type==='LOAN_RECOVERY';
      let total=new D(0);
      for(const item of e.rightItems){
        if(!item||Object.keys(item).some(k=>!['sourceEventId','bucket','lotId','accrualEventId','amount'].includes(k))||!identifier(item.sourceEventId))throw new Error('Invalid right item');
        const legalId=item.bucket==='PRINCIPAL'?identifier(item.lotId)&&item.accrualEventId===undefined:
          item.bucket==='INTEREST'?identifier(item.lotId)&&identifier(item.accrualEventId):
          item.bucket==='COMMITMENT_FEE'&&item.lotId===undefined&&item.accrualEventId===undefined;
        if(!legalId)throw new Error('Invalid component identity for loan right');
        const id=key(item),right=rights.get(id),amount=loanMoney(item.amount,'right amount');
        if(seen.has(id)||!right||amount.gt(right.remaining)||recover&&right.expiryDate!==undefined&&date>right.expiryDate)throw new Error('Unavailable, expired or duplicate loan right');
        seen.add(id);total=total.add(amount);right.remaining=add(right.remaining,amount.neg());
        if(!recover){right.released=add(right.released,amount);continue;}
        right.recovered=add(right.recovered,amount);
        if(right.bucket==='PRINCIPAL'){
          w.principalRecoveries=add(w.principalRecoveries,amount);deltaRealized(amount);post('loan_credit_recovery',amount.neg(),right.lotId);
        }else if(right.bucket==='INTEREST'){
          w.interestRecoveries=add(w.interestRecoveries,amount);deltaIncome(amount);post('loan_interest_income',amount.neg(),right.lotId);
          interestRow(right.lotId!,amount,'LOAN_INTEREST_RECOVERY',right.accrualEventId!);
        }else{
          w.feeRecoveries=add(w.feeRecoveries,amount);deltaIncome(amount);post('loan_commitment_fee_income',amount.neg());
        }
      }
      if(recover){if(!loanMoney(e.confirmedCash,'confirmed recovery').eq(total))throw new Error('Recovery cash mismatch');cash=add(cash,total);post('cash',total);}
      movement.amount=total.toFixed();movement.rightItems=e.rightItems.map(r=>({...r}));break;
    }
  }
  w.movements.push(movement);
  return ()=>{
    state.positions.set(i.id,p);Object.assign(state,{cash,income,receivable,realizedPnl:realized});
    if(retain){for(const r of incomeRows)state.lotIncome!.push(r);for(const r of disposals)state.disposals!.push(r);for(const r of basis)state.basisAdjustments!.push(r);}
  };
}
