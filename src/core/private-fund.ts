import {transferFundInterest} from './private-fund-transfer.js';
import {recognizeDistribution,originSettled,settleFundLines} from './private-fund-distribution.js';
import {D,positive} from './money.js';
import {privateFundInstruction,type FundState,type PrivateFundInstruction} from './private-fund-types.js';
import type {AccountingEvent,Instrument,PortfolioState,Position} from './types.js';

export function fundCoverage(fund:FundState,ids:readonly string[]):boolean{
  const notices=new Set([...fund.lines,...fund.distributionLines].map(line=>line.revisionId));
  for(const t of fund.transfers)notices.add(t.eventId);
  if(fund.liquidation)notices.add(fund.liquidation.eventId);
  return ids.length===notices.size && new Set(ids).size===ids.length && ids.every(id=>notices.has(id));
}

export function fundedInterestValue(fund:FundState){
  if(fund.mark&&fundCoverage(fund,fund.mark.coveredNoticeRevisionIds))return {amount:fund.mark.amount,date:fund.mark.date,source:fund.mark.eventId,policy:'SUPPLIED_POST_NOTICE_LP_NAV_V1' as const};
  if(fund.openingState==='NEW_UNFUNDED_PRIMARY_INTEREST'&&!fund.mark&&!fund.lines.length&&!fund.distributionLines.length&&!fund.transfers.length&&!fund.liquidation)return {amount:'0',date:fund.registeredDate,source:fund.registrationId,policy:fund.openingState};
  return null;
}

export function planPrivateFund(state:PortfolioState,event:AccountingEvent,instrument:Instrument|undefined,
  post:(account:string,signed:InstanceType<typeof D>,line?:string)=>void):()=>void{
  if(instrument?.assetClass!=='private-fund')throw Error('Private fund event requires a registered USD LP instrument');
  if(Object.keys(event).some(k=>!['id','type','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes','privateFundInstruction'].includes(k)))throw Error('Unexpected private fund event field');
  const ins=privateFundInstruction.parse(event.privateFundInstruction);
  const prior=state.positions.get(instrument.id);
  const pos:Position=prior?{...prior}:{instrumentId:instrument.id,quantity:'0',lots:[],income:'0',realizedPnl:'0'};
  let cash=new D(state.cash), fees=new D(state.fees), payable=new D(state.payable),receivable=new D(state.receivable),income=new D(state.income),gain=new D(state.realizedPnl);
  let fund:FundState;
  if(ins.kind==='REGISTER'){
    if(prior)throw Error('LP interest already registered for this holder');
    if(ins.openingState&&!ins.completePrimaryHistory)throw Error('Unfunded primary inception requires confirmed complete history');
    const commitment=positive(ins.commitment,'commitment',true).toFixed();
    fund={...(ins.openingState?{openingState:ins.openingState}:{}),registrationId:event.id,registrationEvidence:ins.evidenceId,registeredDate:event.effectiveDate,completePrimaryHistory:ins.completePrimaryHistory,
      legalFraction:'1',originalCommitment:commitment,baseUncalled:commitment,lines:[],transfers:[],distributionLines:[],recallRights:[],distributions:'0',paidIn:'0',settlements:[]};
  }else{
    if(!prior?.privateFund)throw Error('Register this LP interest before processing notices');
    fund=structuredClone(prior.privateFund);
    function offset(value:NonNullable<Extract<PrivateFundInstruction,{kind:'CALL_NOTICE'}>['matchingSetoff']>){
      const total=settleFundLines(fund,'PAY',value.callAllocations,value.amount,event.id,event.effectiveDate,value.evidenceId,'SETOFF',post);
      settleFundLines(fund,'RECEIVE',value.distributionAllocations,value.amount,event.id,event.effectiveDate,value.evidenceId,'SETOFF',post);
      payable=payable.minus(total);receivable=receivable.minus(total);
    }
    if(new D(fund.legalFraction).isZero()&&['CALL_NOTICE','DISTRIBUTION_NOTICE','RECALL_AMEND'].includes(ins.kind))throw Error('Cancelled ownership cannot acquire new capital obligations or rights');
    if(ins.kind==='CALL_NOTICE'){
      if(ins.capitalCreditDate!==event.effectiveDate||ins.enforceableDate!==event.effectiveDate)throw Error('Call requires confirmed credit and enforceability on its effective date');
      if([...fund.lines,...fund.distributionLines].some(l=>l.noticeId===ins.noticeId))throw Error('Duplicate LP notice');
      const ids=new Set<string>(),origins=new Set<string>();let total=new D(0),base=new D(fund.baseUncalled);
      for(const line of ins.lines){
        if(ids.has(line.lineId)||line.location!=='INSIDE_FUND'&&line.classification!=='EXPENSE')throw Error('Duplicate or unsupported call component');
        ids.add(line.lineId);
        const amount=positive(line.amount,'call amount'), use=positive(line.baseCommitmentUse,'commitment use',true);
        let recalled=new D(0);const rightIds=new Set<string>();
        for(const item of line.recallUses){
          const right=fund.recallRights.find(r=>r.rightId===item.rightId),draw=positive(item.amount,'recall use');
          if(!right||rightIds.has(item.rightId)||event.effectiveDate<right.exercisableFrom||event.effectiveDate>right.lastEligibleDate||draw.gt(right.available))throw Error('Recall outside eligible amount or window');
          rightIds.add(item.rightId);origins.add(right.noticeId);right.available=new D(right.available).minus(draw).toFixed();right.consumed=new D(right.consumed).plus(draw).toFixed();recalled=recalled.plus(draw);
        }
        if(use.plus(recalled).gt(amount)||use.gt(base))throw Error('Call exceeds available commitment');
        base=base.minus(use);total=total.plus(amount);const isCost=line.classification==='INVESTMENT';
        if(!isCost)fees=fees.plus(amount);
        const identity=JSON.stringify([ins.noticeId,line.lineId]);
        post(isCost?'investments':'fees',amount,identity);post('capital_call_payable',amount.neg(),identity);
        fund.lines.push({noticeId:ins.noticeId,lineId:line.lineId,revisionId:event.id,date:event.effectiveDate,classification:line.classification,
          location:line.location,refunded:'0',restored:'0',originalAmount:amount.toFixed(),remainingCost:isCost?amount.toFixed():'0',unpaid:amount.toFixed(),commitmentUse:use.toFixed(),evidenceId:ins.evidenceId});
      }
      if(!total.eq(ins.grossAmount))throw Error('Call components do not equal gross amount');
      fund.baseUncalled=base.toFixed();payable=payable.plus(total);
      if(ins.matchingSetoff){
        if(!origins.size||ins.matchingSetoff.callAllocations.some(a=>a.noticeId!==ins.noticeId)||ins.matchingSetoff.distributionAllocations.some(a=>!origins.has(a.noticeId)))throw Error('Recall setoff must match this call and originating distribution');
        for(const allocation of ins.matchingSetoff.callAllocations){
          const source=ins.lines.find(line=>line.lineId===allocation.lineId);
          const eligible=(source?.recallUses??[]).reduce((n,use)=>n.plus(use.amount),new D(0));
          if(new D(allocation.amount).gt(eligible))throw Error('Matching setoff exceeds identified recall call component');
        }
        for(const origin of origins){
          const rightIds=new Set(fund.recallRights.filter(r=>r.noticeId===origin).map(r=>r.rightId));
          const draw=ins.lines.flatMap(l=>l.recallUses).filter(u=>rightIds.has(u.rightId)).reduce((n,u)=>n.plus(u.amount),new D(0));
          const parts=ins.matchingSetoff.distributionAllocations.filter(a=>a.noticeId===origin);
          if(parts.some(a=>fund.distributionLines.find(l=>l.noticeId===origin&&l.lineId===a.lineId)?.classification.startsWith('EXCESS'))||
             parts.reduce((n,a)=>n.plus(a.amount),new D(0)).gt(draw))throw Error('Matching setoff exceeds ordinary originating distribution draw');
        }
        offset(ins.matchingSetoff);
      }
      for(const origin of origins)if(fund.recallRights.filter(r=>r.noticeId===origin).reduce((n,r)=>n.plus(r.consumed),new D(0)).gt(originSettled(fund,origin)))throw Error('Recall requires settled or legally offset originating distribution');
    }else if(ins.kind==='DISTRIBUTION_NOTICE'){
      const result=recognizeDistribution(fund,ins,event.id,event.effectiveDate,post);
      receivable=receivable.plus(result.gross);gain=gain.plus(result.gain);income=income.plus(result.income);fees=fees.minus(result.feeCredit);
      pos.income=new D(pos.income).plus(result.income).toFixed();pos.realizedPnl=new D(pos.realizedPnl).plus(result.gain).toFixed();
    }else if(ins.kind==='SETTLE'){
      const total=settleFundLines(fund,ins.cashDirection,ins.allocations,ins.wireAmount,event.id,event.effectiveDate,ins.evidenceId,'WIRE',post);
      if(ins.cashDirection==='PAY'){
        if(total.gt(cash))throw Error('Call settlement requires prefunded cash');
        post('cash',total.neg());cash=cash.minus(total);payable=payable.minus(total);
      }else{post('cash',total);cash=cash.plus(total);receivable=receivable.minus(total);}
    }else if(ins.kind==='SETOFF')offset(ins);
    else if(ins.kind==='RECALL_AMEND'){
      const r=fund.recallRights.find(right=>right.rightId===ins.rightId),waive=new D(ins.waiveAmount);
      if(!r||event.effectiveDate>r.lastEligibleDate||ins.lastEligibleDate<event.effectiveDate||ins.lastEligibleDate<r.exercisableFrom||waive.gt(r.available))throw Error('Invalid amendment to unused recall right');
      r.waived=new D(r.waived).plus(waive).toFixed();r.available=new D(r.available).minus(waive).toFixed();r.lastEligibleDate=ins.lastEligibleDate;r.amendments.push(event.id);
    }else if(ins.kind==='SECONDARY_SALE'||ins.kind==='LIQUIDATE'){
      const result=transferFundInterest(fund,ins,event.effectiveDate,event.id,post);
      if(result){gain=gain.plus(result.gain);fees=fees.plus(result.fee);receivable=receivable.plus(result.gross);payable=payable.plus(result.fee);pos.realizedPnl=new D(pos.realizedPnl).plus(result.gain).toFixed();}
    }else if(ins.kind==='SECONDARY_SETTLE'){
      const transfer=fund.transfers.find(t=>t.transferId===ins.transferId),gross=new D(ins.grossConsideration),fee=new D(ins.exitFee),net=gross.minus(fee);
      if(!transfer||transfer.settledBy||transfer.settlementDate!==event.effectiveDate||!gross.eq(transfer.grossConsideration)||!fee.eq(transfer.exitFee)||!net.eq(ins.netWire)||cash.plus(net).lt(0))throw Error('Invalid or underfunded secondary settlement');
      post('cash',net);post('secondary_receivable',gross.neg(),ins.transferId);post('secondary_fee_payable',fee,ins.transferId);
      cash=cash.plus(net);receivable=receivable.minus(gross);payable=payable.minus(fee);transfer.settledBy=event.id;transfer.settlementEvidence=ins.evidenceId;
    }else{
      if(new D(fund.legalFraction).isZero()&&!new D(ins.amount).isZero())throw Error('Cancelled legal interest requires zero residual statement');
      if(!fundCoverage(fund,ins.coveredNoticeRevisionIds))throw Error('Incompatible private fund NAV notice coverage');
      fund.mark={eventId:event.id,date:event.effectiveDate,amount:positive(ins.amount,'LP NAV',true).toFixed(),evidenceId:ins.evidenceId,coveredNoticeRevisionIds:ins.coveredNoticeRevisionIds};
    }
  }
  pos.privateFund=fund;
  return ()=>{state.positions.set(instrument.id,pos);state.cash=cash.toFixed();state.fees=fees.toFixed();state.payable=payable.toFixed();state.receivable=receivable.toFixed();state.income=income.toFixed();state.realizedPnl=gain.toFixed();};
}

export function fundCommitment(fund:FundState,asOf:string){
  let recall=new D(0),expired=new D(0);
  const rights=fund.recallRights.map(r=>{
    const past=asOf>r.lastEligibleDate;
    if(past)expired=expired.plus(r.available);else recall=recall.plus(r.available);
    return {...structuredClone(r),available:past?'0':r.available,expiredUnused:past?r.available:'0'};
  });
  const economicallyClosed=new D(fund.legalFraction).isZero()&&!!fund.mark&&new D(fund.mark.amount).isZero()&&fundCoverage(fund,fund.mark.coveredNoticeRevisionIds)&&fund.lines.every(l=>new D(l.remainingCost).isZero());
  const operationallyClosed=economicallyClosed&&fund.lines.every(l=>new D(l.unpaid).isZero())&&fund.distributionLines.every(l=>new D(l.unpaid).isZero())&&fund.transfers.every(t=>t.settledBy)&&new D(fund.baseUncalled).isZero()&&recall.isZero();
  return {economicallyClosed,operationallyClosed,recallRights:rights,availableRecall:recall.toFixed(),expiredRecall:expired.toFixed(),unfunded:recall.plus(fund.baseUncalled).toFixed()};
}
