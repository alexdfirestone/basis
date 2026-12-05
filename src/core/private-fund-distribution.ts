import {D,decimal,positive} from './money.js';
import type {FundState,PrivateFundInstruction} from './private-fund-types.js';
type Amount=InstanceType<typeof D>;
export type FundPosting=(account:string,value:Amount,line?:string)=>void;
type Distribution=Extract<PrivateFundInstruction,{kind:'DISTRIBUTION_NOTICE'}>;
export function originSettled(fund:FundState,noticeId:string):Amount{
  return fund.distributionLines.filter(l=>l.noticeId===noticeId&&!l.classification.startsWith('EXCESS'))
    .reduce((n,l)=>n.plus(l.originalAmount).minus(l.unpaid),new D(0));
}
export function recognizeDistribution(fund:FundState,ins:Distribution,eventId:string,date:string,post:FundPosting){
  if([...fund.lines,...fund.distributionLines].some(l=>l.noticeId===ins.noticeId))throw Error('Duplicate LP notice');
  let gross=new D(0),ordinary=new D(0),restored=new D(0),gain=new D(0),income=new D(0),feeCredit=new D(0);
  const ids=new Set<string>();
  for(const line of ins.lines){
    const tag=JSON.stringify([ins.noticeId,line.lineId]),amount=decimal(line.amount);
    if(ids.has(line.lineId)||amount.isZero()||line.location==='OUTSIDE_FUND'&&line.classification!=='INCOME')throw Error('Duplicate or unsupported distribution line');
    ids.add(line.lineId);gross=gross.plus(amount);
    if(line.classification==='CAPITAL_RETURN'){
      let release=new D(0);const used=new Set<string>();
      for(const alloc of line.basisAllocations){
        const key=JSON.stringify([alloc.noticeId,alloc.lineId]),value=positive(alloc.amount,'capital basis release');
        const source=fund.lines.find(l=>l.noticeId===alloc.noticeId&&l.lineId===alloc.lineId);
        if(used.has(key)||!source||source.classification!=='INVESTMENT'||value.gt(source.remainingCost))throw Error('Invalid capital return basis allocation');
        used.add(key);source.remainingCost=new D(source.remainingCost).minus(value).toFixed();release=release.plus(value);post('investments',value.neg(),key);
      }
      if(!release.eq(amount))throw Error('Capital return allocations must equal capital component');
    }else if(line.classification==='EXCESS_INVESTMENT'||line.classification==='EXCESS_FEE'){
      const source=fund.lines.find(l=>l.noticeId===line.originalNoticeId&&l.lineId===line.originalLineId);
      const isCapital=line.classification==='EXCESS_INVESTMENT',restore=decimal(line.baseCommitmentRestore);
      if(!source||source.location!==line.location||source.classification!==(isCapital?'INVESTMENT':'EXPENSE')||amount.gt(new D(source.originalAmount).minus(source.refunded).minus(source.unpaid))||
        isCapital&&amount.gt(source.remainingCost)||restore.gt(amount)||restore.gt(new D(source.commitmentUse).minus(source.restored)))throw Error('Invalid linked excess contribution return or restoration');
      source.refunded=new D(source.refunded).plus(amount).toFixed();source.restored=new D(source.restored).plus(restore).toFixed();
      restored=restored.plus(restore);
      if(isCapital)source.remainingCost=new D(source.remainingCost).minus(amount).toFixed();else feeCredit=feeCredit.plus(amount);
      post(isCapital?'investments':'fees',amount.neg(),JSON.stringify([source.noticeId,source.lineId]));
    }else if(line.classification==='REALIZED_GAIN'){gain=gain.plus(amount);post('realized_pnl',amount.neg(),tag);}
    else{income=income.plus(amount);post('income',amount.neg(),tag);}
    if(!line.classification.startsWith('EXCESS'))ordinary=ordinary.plus(amount);
    post('fund_distribution_receivable',amount,tag);
    fund.distributionLines.push({noticeId:ins.noticeId,lineId:line.lineId,revisionId:eventId,date,classification:line.classification,location:line.location,
      originalAmount:amount.toFixed(),unpaid:amount.toFixed(),evidenceId:ins.evidenceId,source:structuredClone(line)});
  }
  if(!gross.eq(ins.grossAmount))throw Error('Distribution components do not equal gross notice');
  let face=new D(0);
  for(const right of ins.recallRights){
    const amount=positive(right.face,'recall right');
    if(fund.recallRights.some(r=>r.rightId===right.rightId)||right.exercisableFrom<date||right.lastEligibleDate<right.exercisableFrom)throw Error('Invalid recall right identity or exercise window');
    face=face.plus(amount);
    fund.recallRights.push({...right,noticeId:ins.noticeId,available:amount.toFixed(),consumed:'0',waived:'0',eventId,amendments:[]});
  }
  if(face.gt(ordinary)&&ins.recallRights.length)throw Error('Recall face exceeds ordinary gross distribution');
  fund.baseUncalled=new D(fund.baseUncalled).plus(restored).toFixed();
  return {gross,gain,income,feeCredit};
}
export function settleFundLines(fund:FundState,side:'PAY'|'RECEIVE',allocations:{noticeId:string;lineId:string;amount:string}[],
  expected:string,eventId:string,date:string,evidenceId:string,method:'WIRE'|'SETOFF',post:FundPosting){
  const ids=new Set<string>();let total=new D(0);
  for(const a of allocations){
    const key=JSON.stringify([a.noticeId,a.lineId]),amount=decimal(a.amount);
    const collection=side==='PAY'?fund.lines:fund.distributionLines;
    const line=collection.find(l=>l.noticeId===a.noticeId&&l.lineId===a.lineId);
    if(ids.has(key)||!line||amount.isZero()||amount.isNegative()!==new D(line.unpaid).isNegative()||amount.abs().gt(new D(line.unpaid).abs()))throw Error('Invalid gross settlement allocation');
    if(side==='RECEIVE'&&fund.distributionLines.some(l=>l.noticeId===a.noticeId&&new D(l.originalAmount).lt(0))&&
      !fund.distributionLines.filter(l=>l.noticeId===a.noticeId&&!new D(l.unpaid).isZero()).every(l=>allocations.some(entry=>entry.noticeId===l.noticeId&&entry.lineId===l.lineId&&new D(entry.amount).eq(l.unpaid))))throw Error('Signed notice requires complete gross settlement');
    ids.add(key);total=total.plus(amount);
    const flow=side==='PAY'?'CALL':line.classification.startsWith('EXCESS')?'EXCESS':'DISTRIBUTION';
    line.unpaid=new D(line.unpaid).minus(amount).toFixed();
    if(line.location==='INSIDE_FUND'){
      if(flow==='CALL')fund.paidIn=new D(fund.paidIn).plus(amount).toFixed();
      else if(flow==='EXCESS')fund.paidIn=new D(fund.paidIn).minus(amount).toFixed();
      else fund.distributions=new D(fund.distributions).plus(amount).toFixed();
    }
    fund.settlements.push({eventId,date,noticeId:a.noticeId,lineId:a.lineId,amount:amount.toFixed(),evidenceId,flow,method,location:line.location});
    post(side==='PAY'?'capital_call_payable':'fund_distribution_receivable',side==='PAY'?amount:amount.neg(),key);
  }
  if(!total.eq(expected))throw Error('Gross allocations must equal confirmed settlement');
  return total;
}
