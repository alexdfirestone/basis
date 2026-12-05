import {D,decimal,positive} from './money.js';
import type {PrivateFundInstruction,FundState} from './private-fund-types.js';
import type {FundPosting} from './private-fund-distribution.js';
type Instruction=Extract<PrivateFundInstruction,{kind:'SECONDARY_SALE'|'LIQUIDATE'}>;
function retainedLegalFraction(current:string,retained:string):string{
  const decimals=(value:string)=>(value.split('.')[1]??'').length;
  const scale=decimals(current)+decimals(retained);
  const units=BigInt(current.replace('.',''))*BigInt(retained.replace('.',''));
  if(!scale||units===0n)return units.toString();
  const digits=units.toString().padStart(scale+1,'0');
  return (digits.slice(0,-scale)+'.'+digits.slice(-scale)).replace(/0+$/,'').replace(/\.$/,'');
}
export function transferFundInterest(fund:FundState,ins:Instruction,date:string,eventId:string,post:FundPosting){
  if(new D(fund.legalFraction).isZero()||fund.lines.some(l=>!new D(l.unpaid).isZero()))throw Error('LP transfer requires owned interest and settled calls');
  const sale=ins.kind==='SECONDARY_SALE',fraction=sale?positive(ins.fractionOfRemainingInterest,'fraction of remaining registered interest'):new D(1);
  if(fraction.gt(1))throw Error('Cannot transfer more than the remaining registered interest');
  const remaining=retainedLegalFraction(fund.legalFraction,new D(1).minus(fraction).toFixed());
  const base=sale?ins.baseCommitmentAssigned:ins.baseCommitmentRelease;
  if(!new D(fund.baseUncalled).mul(fraction).toDP(2,D.ROUND_HALF_EVEN).eq(base))throw Error('Incorrect proportional assignment of base commitment');
  const active=fund.recallRights.filter(r=>r.lastEligibleDate>=date&&new D(r.available).gt(0));
  const assigned=sale?ins.recallAssignments:ins.recallReleases;
  const rightIds=new Set(assigned.map(r=>r.rightId));
  if(rightIds.size!==assigned.length||active.length!==assigned.length)throw Error('Legal transfer must confirm all surviving recall rights');
  for(const right of active){
    const part=assigned.find(a=>a.rightId===right.rightId);
    if(!part||!new D(right.available).mul(fraction).toDP(2,D.ROUND_HALF_EVEN).eq(part.amount))throw Error('Incorrect proportional recall assignment');
    right.available=new D(right.available).minus(part.amount).toFixed();
  }
  fund.baseUncalled=new D(fund.baseUncalled).minus(base).toFixed();fund.legalFraction=remaining;
  if(!sale){
    if(fund.lines.some(l=>!new D(l.remainingCost).isZero())||fund.transfers.some(t=>!t.settledBy))throw Error('Liquidation requires zero residual cost and settled sale commitments');
    fund.liquidation={eventId,date,evidenceId:ins.evidenceId,baseCommitmentRelease:base,recallReleases:ins.recallReleases};
    return;
  }
  if(ins.settlementDate<date||fund.transfers.some(t=>t.transferId===ins.transferId))throw Error('Invalid settlement date or repeated LP transfer');
  let cumulative=new D(0),released=new D(0);
  const releases=[];
  for(const line of fund.lines.filter(l=>l.classification==='INVESTMENT')){
    const prior=decimal(line.remainingCost);cumulative=cumulative.plus(prior);
    const boundary=cumulative.mul(fraction).toDP(18,D.ROUND_HALF_EVEN),value=boundary.minus(released);
    line.remainingCost=prior.minus(value).toFixed();released=boundary;
    releases.push({noticeId:line.noticeId,lineId:line.lineId,cost:value.toFixed()});
    post('investments',value.neg(),JSON.stringify([line.noticeId,line.lineId]));
  }
  const gross=decimal(ins.grossConsideration),fee=decimal(ins.exitFee),gain=gross.minus(released);
  post('secondary_receivable',gross,ins.transferId);post('secondary_fee_payable',fee.neg(),ins.transferId);post('fees',fee,ins.transferId);post('realized_pnl',gain.neg(),ins.transferId);
  fund.transfers.push({eventId,date,transferId:ins.transferId,fractionOfRemainingInterest:fraction.toFixed(),grossConsideration:gross.toFixed(),exitFee:fee.toFixed(),
    settlementDate:ins.settlementDate,baseCommitmentAssigned:base,recallAssignments:assigned,releases,evidenceId:ins.evidenceId});
  return {gross,fee,gain};
}
