import type { LoanExchangeRecord } from './loan-exchange.js';
import { D, assertLedgerAmount, decimal } from './money.js';
import { removeLoanPrincipal } from './loan-principal.js';
import { creditExposure, newCreditState, type CreditExposure } from './loan-workout.js';
import { rebasePool } from './pooling.js';
import { loanMoney } from '../instruments/loan.js';
import type { AccountingEvent, BasisAdjustment, DisposalMethod, Instrument, Lot, LotDisposal, LotIncome, PortfolioState, Position } from './types.js';

const fields = {
  LOAN_OPEN:[], LOAN_CLOSE:[], LOAN_RESET:['benchmarkRate'],
  LOAN_DRAW:['quantity','earnedFee','discountFee','confirmedCash'],
  LOAN_ACCRUE:['confirmedInterest','confirmedCommitmentFee'],
  LOAN_REPAY:['quantity','confirmedCash','disposalMethod','lotSelections'],
  LOAN_COLLECT:['cashInterest','commitmentFee','confirmedCash'],
  LOAN_CAPITALIZE:['amount'],
} satisfies Record<string,string[]>;
export type LoanEventType=keyof typeof fields;
const common=['id','type','portfolioId','effectiveDate','recordedAt','instrumentId','supersedes'];
const loanOnly=['earnedFee','discountFee','confirmedCash','confirmedInterest','confirmedCommitmentFee','cashInterest','commitmentFee'];
export function isLoanEvent(e:AccountingEvent):boolean {return Object.hasOwn(fields,e.type);}
export function rejectMisplacedLoanFields(e:AccountingEvent) {
  if(loanOnly.some(key=>Object.hasOwn(e,key)))throw new Error('Loan field requires loan event');
}

interface Claim {lotId:string;accrualEventId:string;original:string;remaining:string}
interface ClaimUse {eventId:string;type:'LOAN_COLLECT'|'LOAN_CAPITALIZE';lotId:string;accrualEventId:string;amount:string}
export interface LoanFacility {
  exchange?:LoanExchangeRecord;noncashExchangedPrincipal?:string;
  openedId:string;lastAccrualDate:string;closed:boolean;rate?:string;resetDate?:string;
  drawnToDate:string;interestNumerator:string;feeNumerator:string;
  recognizedInterest:string;recognizedFee:string;interestDue:string;feeDue:string;
  claims:Claim[];claimUses:ClaimUse[];
}
export interface LoanExposure {
  exchange?:LoanExchangeRecord;noncashExchangedPrincipal?:string;
  credit?:CreditExposure;
  portfolioId:string;instrumentId:string;facilityKind:string;closed:boolean;
  fundedPrincipal:string;availableCommitment:string;cashDrawsToDate:string;
  earnedInterestReceivable:string;commitmentFeeReceivable:string;
  unpostedInterest:string;unpostedCommitmentFee:string;recognizedInterest:string;recognizedCommitmentFees:string;
  claims:Claim[];claimUses:ClaimUse[];
}
type Num=InstanceType<typeof D>;
type Post=(account:string,signed:Num,lotId?:string)=>void;

function available(instrument:Instrument,position:Position) {
  const f=position.loanFacility!,terms=instrument.loanTerms!;
  return f.closed||position.loanCredit?.cancelled ? new D(0) : new D(terms.committedAmount).sub(terms.facilityKind==='REVOLVER'?position.quantity:f.drawnToDate).sub(f.noncashExchangedPrincipal??0);
}
function accrue(instrument:Instrument,position:Position,date:string) {
  const f=position.loanFacility!,t=instrument.loanTerms!,until=date>instrument.maturityDate!?instrument.maturityDate!:date;
  if(date<f.lastAccrualDate)throw new Error('Loan valuation precedes recognized interval');
  const days=f.closed||position.loanCredit?.nonaccrual?0:(Date.parse(until)-Date.parse(f.lastAccrualDate))/86400000;
  if(days>0 && f.rate===undefined && new D(position.quantity).gt(0))throw new Error('Missing dated loan reset');
  const interestNumerator=new D(f.interestNumerator).add(new D(position.quantity).mul(f.rate??0).mul(days));
  const feeNumerator=new D(f.feeNumerator).add(available(instrument,position).mul(t.commitmentFeeRate).mul(days));
  const denominator=t.dayCount==='ACT/360'?360:365;
  const interest=interestNumerator.div(denominator).toDP(2).sub(f.recognizedInterest);
  const fee=feeNumerator.div(denominator).toDP(2).sub(f.recognizedFee);
  if(!f.closed && !position.loanCredit?.defaulted && !position.loanCredit?.nonaccrual && date>instrument.maturityDate! && [position.quantity,f.interestDue,f.feeDue,interest,fee].some(n=>new D(n).gt(0)))
    throw new Error('Matured loan requires settlement or confirmed credit treatment');
  assertLedgerAmount(interest,'loan interest');assertLedgerAmount(fee,'loan commitment fee');
  return {interestNumerator,feeNumerator,interest,fee};
}
export function loanExposure(portfolioId:string,instrument:Instrument,position:Position,date:string):LoanExposure {
  const f=position.loanFacility!,v=accrue(instrument,position,date);
  const legal=date>=instrument.maturityDate!?'0':available(instrument,position).toFixed();
  const credit=position.loanCredit?creditExposure(position.loanCredit,legal,date):undefined;
  return {...(credit?{credit}:{}),portfolioId,instrumentId:instrument.id,facilityKind:instrument.loanTerms!.facilityKind,closed:f.closed,
    ...(f.exchange?{exchange:structuredClone(f.exchange)}:{}),...(f.noncashExchangedPrincipal?{noncashExchangedPrincipal:f.noncashExchangedPrincipal}:{}),
    fundedPrincipal:position.quantity,availableCommitment:credit?.drawableCommitment??legal,cashDrawsToDate:f.drawnToDate,
    earnedInterestReceivable:f.interestDue,commitmentFeeReceivable:f.feeDue,unpostedInterest:v.interest.toFixed(),
    unpostedCommitmentFee:v.fee.toFixed(),recognizedInterest:f.recognizedInterest,recognizedCommitmentFees:f.recognizedFee,
    claims:f.claims.map(c=>({...c})),claimUses:f.claimUses.map(c=>({...c}))};
}
// Round cumulative cent boundaries. Their differences sum to the posted cents.
export function loanLotAccrual(lots:Lot[],total:string):Map<string,string> {
  const open=lots.filter(l=>new D(l.quantity).gt(0)),sum=open.reduce((s,l)=>s.add(l.quantity),new D(0));
  const result=new Map<string,string>();
  let cumulative=new D(0),allocated=new D(0);
  for(const l of open){
    cumulative=cumulative.add(l.quantity);
    const rounded=cumulative.mul(total).div(sum).toDP(2);
    result.set(l.id,rounded.sub(allocated).toFixed());allocated=rounded;
  }
  return result;
}
function consume(f:LoanFacility,amount:Num,event:AccountingEvent) {
  if(amount.gt(f.interestDue))throw new Error('Settlement exceeds recognized loan interest');
  let rest=amount;
  for(const claim of f.claims) {
    if(rest.isZero())break;
    const applied=D.min(rest,claim.remaining);
    if(applied.gt(0)) {
      f.claimUses.push({eventId:event.id,type:event.type as ClaimUse['type'],lotId:claim.lotId,accrualEventId:claim.accrualEventId,amount:applied.toFixed()});
      claim.remaining=new D(claim.remaining).sub(applied).toFixed();rest=rest.sub(applied);
    }
  }
  if(!rest.isZero())throw new Error('Loan claim allocation mismatch');
  f.interestDue=new D(f.interestDue).sub(amount).toFixed();
}
function updated(text:string,delta:Num,label:string) {
  const n=new D(text).add(delta);assertLedgerAmount(n,label);return n.toFixed();
}
function confirm(actual:string|undefined,expected:Num,label:string) {
  if(!loanMoney(actual,label,true).eq(expected))throw new Error('Mismatched '+label);
}

export function initialLoanPosition(i:Instrument,e:AccountingEvent):Position {
  const terms=i.loanTerms!;
  const loanFacility:LoanFacility={openedId:e.id,lastAccrualDate:e.effectiveDate,closed:false,rate:terms.fixedRate,drawnToDate:'0',
    interestNumerator:'0',feeNumerator:'0',recognizedInterest:'0',recognizedFee:'0',interestDue:'0',feeDue:'0',claims:[],claimUses:[]};
  return {instrumentId:i.id,quantity:'0',lots:[],realizedPnl:'0',income:'0',loanFacility,...(i.creditTerms?{loanCredit:newCreditState(terms.committedAmount)}:{})};
}

export function planLoanEvent(state:PortfolioState,e:AccountingEvent,i:Instrument,pooled:boolean,defaultMethod:DisposalMethod,post:Post,retain:boolean) {
  if(i.assetClass!=='loan'||!isLoanEvent(e))throw new Error('Loan requires its facility lifecycle');
  const type=e.type as LoanEventType;
  const allowed=[...common,...fields[type]];
  if(Object.keys(e).some(key=>!allowed.includes(key)))throw new Error('Unsupported loan event field');
  const date=e.effectiveDate,terms=i.loanTerms!;
  const prior=state.positions.get(i.id),workout=prior?.loanCredit;
  const pastWorkoutMaturity=date>i.maturityDate! && !!(workout?.defaulted||workout?.nonaccrual||
    type==='LOAN_CLOSE'&&workout?.movements.length);
  if(date<i.issueDate! || date>i.maturityDate! && !(pastWorkoutMaturity&&['LOAN_REPAY','LOAN_COLLECT','LOAN_CLOSE'].includes(type)))throw new Error('Loan event outside lifecycle');
  if(type==='LOAN_OPEN') {
    if(prior||date!==i.issueDate)throw new Error('Invalid loan opening');
    const position=initialLoanPosition(i,e);
    return ()=>{state.positions.set(i.id,position);};
  }
  if(!prior?.loanFacility||prior.loanFacility.closed)throw new Error('Loan facility is not open');
  const p=structuredClone(prior),f=p.loanFacility!;
  const through=date>i.maturityDate!?i.maturityDate!:date;
  if(p.loanCredit?.nonaccrual && through>=f.lastAccrualDate && type!=='LOAN_ACCRUE')f.lastAccrualDate=through;
  if((p.loanCredit?.defaulted||p.loanCredit?.nonaccrual)&&['LOAN_DRAW','LOAN_CAPITALIZE'].includes(type) || p.loanCredit?.nonaccrual && type==='LOAN_RESET')
    throw new Error('Loan workout suspends funding, PIK or rate reset');
  if(type!=='LOAN_ACCRUE' && type!=='LOAN_COLLECT' && through!==f.lastAccrualDate)throw new Error('Accrue loan through event date before changing its balance or rate');
  let cash=state.cash,receivable=state.receivable,income=state.income,realized=state.realizedPnl;
  const incomeRows:LotIncome[]=[],basisRows:BasisAdjustment[]=[],disposals:LotDisposal[]=[];
  function moveCash(delta:Num) {
    cash=updated(cash,delta,'cash');if(new D(cash).lt(0))throw new Error('Insufficient cash for loan funding');
    post('cash',delta);
  }
  function moveReceivable(delta:Num) {
    receivable=updated(receivable,delta,'receivable');post('loan_receivable',delta);
  }
  function earn(delta:Num,account:string) {
    income=updated(income,delta,'income');p.income=updated(p.income,delta,'position income');post(account,delta.neg());
  }
  function lotIncome(lot:Lot,amount:Num,category:LotIncome['type']){
    lot.income=updated(lot.income??'0',amount,'lot income');
    if(retain&&amount.gt(0))incomeRows.push({id:JSON.stringify([e.id,lot.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:lot.id,eventId:e.id,effectiveDate:date,
      type:category,quantity:lot.quantity,grossAmount:amount.toFixed(),recoveredAccrued:'0',earnedIncome:amount.toFixed()});
  }
  function reallocation(lot:Lot,oldCost:string,newCost:string,reason:BasisAdjustment['reason']) {
    const adjustment=new D(newCost).sub(oldCost);
    if(adjustment.isZero())return;
    post('investments',adjustment,lot.id);
    if(retain)basisRows.push({id:JSON.stringify([e.id,lot.id]),eventId:e.id,portfolioId:e.portfolioId,instrumentId:i.id,lotId:lot.id,effectiveDate:date,
      quantity:lot.quantity,oldCost,newCost,adjustment:adjustment.toFixed(),reason});
  }
  function poolPurchase() {
    if(!pooled)return;
    for(const row of rebasePool(p.lots)){
      reallocation(row.lot,row.oldCost,row.newCost,'POOLED_AVERAGE_PURCHASE');
      row.lot.cost=row.newCost;row.lot.adjustedBasis=true;
    }
  }
  function newLot(q:Num,cost:Num) {
    p.quantity=updated(p.quantity,q,'funded principal');
    if(p.corporateLotIds?.has(e.id))throw new Error('Generated exchange lot ID collision');
    if(e.id.startsWith('["'))p.corporateLotIds=new Set(p.corporateLotIds).add(e.id);
    const lot:Lot={id:e.id,acquiredDate:date,quantity:q.toFixed(),cost:cost.toFixed(),originalCost:cost.toFixed(),originalQuantity:q.toFixed(),income:'0'};
    p.lots.push(lot);post('investments',cost,lot.id);poolPurchase();return lot;
  }
  switch(type) {
    case 'LOAN_RESET': {
      if(terms.rateKind!=='EXPLICIT_RESET'||date===i.maturityDate || f.resetDate===date)throw new Error('Invalid loan rate reset');
      const rate=decimal(e.benchmarkRate!,'benchmarkRate').add(terms.spread!);
      assertLedgerAmount(rate,'all-in loan rate');if(rate.lt(0))throw new Error('Negative all-in loan rate');
      f.rate=rate.toFixed();f.resetDate=date;break;
    }
    case 'LOAN_DRAW': {
      const q=loanMoney(e.quantity,'principal'),earned=loanMoney(e.earnedFee,'earnedFee',true),discount=loanMoney(e.discountFee,'discountFee',true);
      const cost=q.sub(discount),net=cost.sub(earned);
      if(date===i.maturityDate||q.gt(available(i,p))||net.lte(0)||f.rate===undefined)throw new Error('Invalid loan advance');
      confirm(e.confirmedCash,net,'funding cash');f.drawnToDate=updated(f.drawnToDate,q,'cash draws');
      moveCash(net.neg());const lot=newLot(q,cost);earn(earned,'loan_earned_fee_income');lotIncome(lot,earned,'LOAN_EARNED_FEE');break;
    }
    case 'LOAN_ACCRUE': {
      if(date<=f.lastAccrualDate)throw new Error('Duplicate loan accrual date');
      const v=accrue(i,p,date);
      confirm(e.confirmedInterest,v.interest,'interest');confirm(e.confirmedCommitmentFee,v.fee,'commitment fee');
      f.interestNumerator=v.interestNumerator.toFixed();f.feeNumerator=v.feeNumerator.toFixed();f.lastAccrualDate=date;
      f.recognizedInterest=updated(f.recognizedInterest,v.interest,'recognized interest');f.recognizedFee=updated(f.recognizedFee,v.fee,'recognized fee');
      f.interestDue=updated(f.interestDue,v.interest,'interest due');f.feeDue=updated(f.feeDue,v.fee,'fee due');
      moveReceivable(v.interest.add(v.fee));earn(v.interest,'loan_interest_income');earn(v.fee,'loan_commitment_fee_income');
      const shares=loanLotAccrual(p.lots,v.interest.toFixed());
      for(const lot of p.lots){
        const amount=shares.get(lot.id);if(!amount||amount==='0')continue;
        lotIncome(lot,new D(amount),'LOAN_INTEREST');f.claims.push({lotId:lot.id,accrualEventId:e.id,original:amount,remaining:amount});
      }
      break;
    }
    case 'LOAN_COLLECT': {
      const interest=loanMoney(e.cashInterest,'cashInterest',true),fee=loanMoney(e.commitmentFee,'commitmentFee',true),cash=interest.add(fee);
      if(cash.lte(0)||fee.gt(f.feeDue))throw new Error('Invalid loan collection');
      confirm(e.confirmedCash,cash,'collection cash');consume(f,interest,e);f.feeDue=new D(f.feeDue).sub(fee).toFixed();
      moveCash(cash);moveReceivable(cash.neg());break;
    }
    case 'LOAN_CAPITALIZE': {
      const amount=loanMoney(e.amount,'PIK amount');
      if(date===i.maturityDate||terms.facilityKind==='REVOLVER'&&amount.gt(available(i,p)))throw new Error('PIK exceeds facility capacity or date');
      consume(f,amount,e);newLot(amount,amount);moveReceivable(amount.neg());break;
    }
    case 'LOAN_REPAY': {
      const q=loanMoney(e.quantity,'repayment');confirm(e.confirmedCash,q,'repayment cash');
      const method=pooled?'FIFO':e.disposalMethod??defaultMethod;
      const removal=removeLoanPrincipal(p,e,pooled,method,post),gain=removal.gain;
      p.lots=p.lots.filter(l=>new D(l.quantity).gt(0));
      if(retain){for(const r of removal.rows)disposals.push(r);for(const r of removal.basis)basisRows.push(r);}
      moveCash(q);realized=updated(realized,gain,'realized P&L');p.realizedPnl=updated(p.realizedPnl,gain,'loan realized P&L');break;
    }
    case 'LOAN_CLOSE':
      if(p.loanCredit?.rights.some(r=>new D(r.remaining).gt(0)))throw new Error('Release or collect retained loan rights before closing');
      if([p.quantity,f.interestDue,f.feeDue].some(v=>!new D(v).isZero()))throw new Error('Loan closure requires settled principal and claims');
      f.closed=true;break;
  }
  return ()=>{
    state.positions.set(i.id,p);Object.assign(state,{cash,receivable,income,realizedPnl:realized});
    for(const row of disposals)state.disposals!.push(row);
    for(const row of incomeRows)state.lotIncome!.push(row);
    for(const row of basisRows)state.basisAdjustments!.push(row);
  };
}
