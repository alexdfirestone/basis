import { D,assertLedgerAmount,positive } from './money.js';
import { deliverSecurityCollateral,releaseCollateralUnits } from './financing-security-collateral.js';
import type { AccountingEvent,Instrument,PortfolioState } from './types.js';
import type { FinancePost } from './financing.js';
import type { FinancingCollateral,FinancingState,SecuredRepo,RepoValuation } from './financing-types.js';
type Money=InstanceType<typeof D>;
export type SecuredRepoEvent='REPO_FINANCE_OPEN'|'REPO_SUBSTITUTE'|'REPO_PRINCIPAL_AMEND'|'REPO_MARGIN_CALL'|'REPO_MARGIN_TRANSFER'|'REPO_MARGIN_RELEASE'|'REPO_TERMINATE';
const env=['id','portfolioId','type','effectiveDate','recordedAt','supersedes','instrumentId','contractId'];
const fields:Record<SecuredRepoEvent,string[]>={
  REPO_FINANCE_OPEN:['counterpartyId','allocationId','lotId','haircut','fundingProfile','settlementProfile','settlementDate'],
  REPO_SUBSTITUTE:['allocationId','targetAllocationId','newCollateralInstrumentId','newCollateralQuantity','lotId'],
  REPO_PRINCIPAL_AMEND:['newPrincipal'],REPO_MARGIN_CALL:['callId','collateralMark','amount'],
  REPO_MARGIN_TRANSFER:['callId','allocationId','amount'],REPO_MARGIN_RELEASE:['allocationId','amount'],
  REPO_TERMINATE:['amount','settlementDate','settlementProfile'],
};
export const isSecuredRepoEvent=(type:string):type is SecuredRepoEvent=>Object.hasOwn(fields,type);
const d=(v:string|number=0)=>new D(v);
const checked=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
function id(v:unknown):string {if(typeof v!=='string'||!v.length)throw new Error('Named repo identifier required');return v}
function interestNumerator(repo:SecuredRepo,date:string) {
  const elapsed=(Date.parse(date)-Date.parse(repo.interestStart))/86400000;
  if(!Number.isInteger(elapsed)||elapsed<0||date>repo.maturityDate)throw new Error('Repo outside accrual interval');
  return d(repo.carryInterestNumerator).add(d(repo.principal).mul(repo.fixedRate).mul(elapsed));
}
export function repoInterest(repo:SecuredRepo,date:string) {return interestNumerator(repo,date).div(360).toDecimalPlaces(18)}
export function repoValue(ledger:FinancingState,repo:SecuredRepo,date:string,price?:string):RepoValuation{
  const {portfolioId,instrumentId,contractId,side,status}=repo;
  const active=status==='OPEN';
  const collateral=ledger.collateral.find(c=>c.contractId===contractId&&c.allocationId===repo.activeAllocationId)!;
  const market=active?d(collateral.quantityOrLocalCash).mul(positive(price,'supplied repo collateral mark',true)):d();
  const adjusted=market.mul(d(1).sub(repo.haircut)),interest=active?repoInterest(repo,date):d();
  const exposure=d(repo.principal).add(interest);
  const required=D.max(0,exposure.sub(adjusted)).toDecimalPlaces(18);
  const cash=ledger.collateral.filter(c=>c.contractId===contractId&&c.assetKind==='CASH').reduce((s,c)=>s.add(c.quantityOrLocalCash),d());
  return {portfolioId,contractId,instrumentId,side,status,principal:repo.principal,signedInterest:interest.toFixed(),exposure:exposure.toFixed(),
    collateralMarket:market.toFixed(),haircutValue:adjusted.toFixed(),cashMargin:cash.toFixed(),requiredMargin:required.toFixed(),marginDeficiency:D.max(0,required.sub(cash)).toFixed()};
}
export function planSecuredRepo(state:PortfolioState,e:AccountingEvent,type:SecuredRepoEvent,instruments:Map<string,Instrument>,post:FinancePost){
  if(Object.keys(e).some(k=>!env.includes(k)&&!fields[type].includes(k)))throw new Error('Unsupported secured repo event field');
  const instrument=instruments.get(id(e.instrumentId));
  if(instrument?.assetClass!=='repo'||instrument.repoProfile!=='SECURED_REPO_ACT_360_V1'||instrument.currency!=='USD')throw new Error('Named USD secured repo terms required');
  const contractId=id(e.contractId),{portfolioId}=state,instrumentId=instrument.id;
  const ledger:FinancingState=state.financing?structuredClone(state.financing):{contracts:[],custody:[],shortLots:[],covers:[],obligations:[],collateral:[],income:[]};
  const repos=ledger.repos??=[],borrow=instrument.repoSide==='BORROW';
  const sign=borrow?1:-1;
  let cash=d(state.cash),income=d(state.income);
  function signed(account:string,v:Money){post(account,v,undefined,v,'USD')}
  function move(v:Money){cash=cash.add(v);if(cash.lt(0))throw new Error('Insufficient unrestricted USD repo cash');signed('cash',v)}
  function collateral(allocationId:string,security:string,units:Money,haircut:string){
    deliverSecurityCollateral(ledger,state,instruments,e.id,e.effectiveDate,contractId,allocationId,security,units,haircut,borrow,e.lotId);
  }
  function release(c:FinancingCollateral,units:Money){
    releaseCollateralUnits(c,units,e.id);
    if(c.assetKind==='CASH'){
      c.remainingUsdBasis=c.quantityOrLocalCash;
      if(borrow)signed('posted_cash_margin',units.neg());
      else{signed('restricted_cash',units.neg());signed('margin_refund',units)}
    }
  }
  if(type==='REPO_FINANCE_OPEN'){
    if(ledger.contracts.some(c=>c.contractId===contractId)||e.effectiveDate!==instrument.issueDate||e.settlementDate!==e.effectiveDate||
      e.fundingProfile!=='PREFUNDED_ONLY'||!['GROSS_V1','SIMULTANEOUS_SAME_CONTRACT_V1'].includes(e.settlementProfile??''))throw new Error('Invalid repo opening terms');
    const haircut=positive(e.haircut,'contract valuation haircut',true);
    if(haircut.gte(1))throw new Error('Repo haircut must be below one');
    const allocation=id(e.allocationId);
    collateral(allocation,instrument.collateralInstrumentId!,positive(instrument.collateralQuantity,'collateral quantity'),haircut.toFixed());
    ledger.contracts.push({portfolioId,contractId,instrumentId,counterpartyId:id(e.counterpartyId),kind:borrow?'REPO_BORROW':'REPO_LEND',currency:'USD',startDate:e.effectiveDate,fundingProfile:e.fundingProfile});
    repos.push({portfolioId,contractId,instrumentId,currency:'USD',side:instrument.repoSide!,openingId:e.id,startDate:e.effectiveDate,maturityDate:instrument.maturityDate!,
      fixedRate:instrument.fixedRate!,settlementProfile:e.settlementProfile!,haircut:haircut.toFixed(),principal:instrument.principal!,interestStart:e.effectiveDate,
      carryInterestNumerator:'0',activeAllocationId:allocation,status:'OPEN',settledInterest:'0',amendments:[],calls:[]});
    const principal=d(instrument.principal!).mul(sign);
    move(principal);signed('repo_principal',principal.neg());
  }else{
    const repo=repos.find(r=>r.contractId===contractId&&r.instrumentId===instrumentId);
    if(!repo||repo.status!=='OPEN'||e.effectiveDate>repo.maturityDate)throw new Error('Repo already closed, overdue or unknown');
    const current=ledger.collateral.find(c=>c.contractId===contractId&&c.allocationId===repo.activeAllocationId)!;
    if(type==='REPO_SUBSTITUTE'){
      if(e.allocationId!==current.allocationId)throw new Error('Substitution must release active named allocation');
      release(current,d(current.quantityOrLocalCash));
      const target=id(e.targetAllocationId);
      collateral(target,id(e.newCollateralInstrumentId),positive(e.newCollateralQuantity,'substitute units'),repo.haircut);
      repo.activeAllocationId=target;
    }else if(type==='REPO_PRINCIPAL_AMEND'){
      const next=positive(e.newPrincipal,'new principal'),change=next.sub(repo.principal);
      if(change.isZero())throw new Error('Repo amendment requires a principal change');
      const numerator=interestNumerator(repo,e.effectiveDate);
      repo.amendments.push({eventId:e.id,date:e.effectiveDate,previousPrincipal:repo.principal,newPrincipal:next.toFixed()});
      repo.carryInterestNumerator=numerator.toFixed();repo.interestStart=e.effectiveDate;repo.principal=next.toFixed();
      move(change.mul(sign));signed('repo_principal',change.mul(-sign));
    }else if(type==='REPO_MARGIN_CALL'){
      const callId=id(e.callId),mark=positive(e.collateralMark,'supplied collateral mark',true),amount=positive(e.amount,'cash margin call');
      if(repo.calls.some(c=>c.callId===callId||d(c.remaining).gt(0)))throw new Error('Outstanding or duplicate repo margin call');
      const v=repoValue(ledger,repo,e.effectiveDate,mark.toFixed());
      if(!amount.eq(v.marginDeficiency))throw new Error('Call must match contractual haircut and dated exposure');
      repo.calls.push({callId,eventId:e.id,date:e.effectiveDate,mark:mark.toFixed(),original:amount.toFixed(),remaining:amount.toFixed(),settlementIds:[]});
    }else if(type==='REPO_MARGIN_TRANSFER'){
      const call=repo.calls.find(c=>c.callId===id(e.callId)),amount=positive(e.amount,'cash margin');
      const allocationId=id(e.allocationId);
      if(!call||amount.gt(call.remaining)||ledger.collateral.some(c=>c.contractId===contractId&&c.allocationId===allocationId))throw new Error('Unapproved margin transfer');
      if(borrow){move(amount.neg());signed('posted_cash_margin',amount)}
      else{signed('restricted_cash',amount);signed('margin_refund',amount.neg())}
      call.remaining=d(call.remaining).sub(amount).toFixed();call.settlementIds.push(e.id);
      ledger.collateral.push({portfolioId,contractId,allocationId,direction:borrow?'POSTED':'RECEIVED',assetKind:'CASH',instrumentIdOrCurrency:'USD',ownedLotIdOrNull:null,
        quantityOrLocalCash:amount.toFixed(),originalLocal:amount.toFixed(),originalUsdCashBasis:amount.toFixed(),remainingUsdBasis:amount.toFixed(),
        refundObligationIdOrNull:JSON.stringify([contractId,allocationId,'REFUND']),haircutProfile:'NONE',haircutOrMarginRatio:'0',restricted:true,
        sourceCallId:call.callId,status:'ACTIVE',settlementIds:[e.id],realizedFx:'0'});
    }else if(type==='REPO_MARGIN_RELEASE'){
      const row=ledger.collateral.find(c=>c.contractId===contractId&&c.assetKind==='CASH'&&c.allocationId===id(e.allocationId));
      const amount=positive(e.amount,'cash margin release');
      if(!row)throw new Error('Unknown cash margin allocation');
      release(row,amount);if(borrow)move(amount);
    }else{
      const interest=repoInterest(repo,e.effectiveDate),principal=d(repo.principal),due=principal.add(interest);
      if(due.lt(0)||!positive(e.amount,'agreed repo settlement',true).eq(due)||e.settlementDate!==e.effectiveDate||e.settlementProfile!==repo.settlementProfile)throw new Error('Incorrect agreed repo termination cash or profile');
      const margin=ledger.collateral.filter(c=>c.contractId===contractId&&c.assetKind==='CASH'&&d(c.quantityOrLocalCash).gt(0));
      if(borrow && repo.settlementProfile==='GROSS_V1' && cash.lt(principal.add(D.max(0,interest))))throw new Error('Insufficient unrestricted USD for gross repo termination');
      const refundable=margin.reduce((s,c)=>s.add(c.quantityOrLocalCash),d());
      if(borrow&&repo.settlementProfile==='SIMULTANEOUS_SAME_CONTRACT_V1')move(refundable.sub(due));
      else{move(due.mul(-sign));if(borrow)move(refundable)}
      signed('repo_principal',principal.mul(sign));signed('repo_interest',interest.mul(sign));income=income.sub(interest.mul(sign));
      for(const c of margin)release(c,d(c.quantityOrLocalCash));release(current,d(current.quantityOrLocalCash));
      repo.principal='0';repo.status='CLOSED';repo.closedDate=e.effectiveDate;repo.terminationId=e.id;repo.settledInterest=checked(interest);
      if(!interest.isZero()){
        const absolute=interest.abs().toFixed(),earned=interest.mul(-sign).toFixed();
        ledger.income.push({portfolioId,contractId,instrumentId,lotIdOrNull:null,eventId:e.id,obligationIdOrNull:null,economicType:'REPO_INTEREST',
          effectiveDate:e.effectiveDate,currency:'USD',localGross:absolute,localRecoveredAccrued:'0',localEarnedIncomeOrExpense:earned,
          roundingAdjustment:'0',recognitionFx:'1',usdEarnedIncomeOrExpense:earned,settledLocal:absolute,remainingLocal:'0',status:'SETTLED'});
      }
    }
  }
  const nextCash=checked(cash),nextIncome=checked(income);
  return ()=>{state.financing=ledger;state.cash=nextCash;state.income=nextIncome};
}
