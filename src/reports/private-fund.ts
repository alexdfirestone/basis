import {D} from '../core/money.js';
import type {FundState} from '../core/private-fund-types.js';
import {fundedInterestValue} from '../core/private-fund.js';
import {certifiedFundMwr} from '../core/private-fund-roots.js';

function ratio(n:string,d:string){
  const a=BigInt(new D(n).mul(100).toFixed(0)),b=BigInt(new D(d).mul(100).toFixed(0));let x=a,y=b;
  while(y){[x,y]=[y,x%y];}
  return {numerator:(a/x).toString(),denominator:(b/x).toString(),decimal:new D(n).div(d).toDP(18).toFixed()};
}
export function fundReturns(fund:FundState,horizon:string){
  const paidIn=fund.paidIn,distributions=fund.distributions,m=fundedInterestValue(fund);
  const residual=m?.amount??null;
  const grossFlows:{eventId:string;date:string;noticeId:string;lineId:string;method:string;location:string;component:string;amount:string}[]=fund.settlements.map(s=>({eventId:s.eventId,date:s.date,noticeId:s.noticeId,lineId:s.lineId,method:s.method,
    location:s.location,component:s.flow,amount:(s.flow==='CALL'?new D(s.amount).neg():new D(s.amount)).toFixed()}));
  for(const t of fund.transfers)if(t.settledBy){
    for(const [component,amount] of [['SECONDARY_PROCEEDS',t.grossConsideration],['SECONDARY_FEE',new D(t.exitFee).neg().toFixed()]]){
      grossFlows.push({eventId:t.settledBy,date:t.settlementDate,noticeId:t.transferId,lineId:t.transferId,method:'WIRE',location:'SECONDARY_TRANSFER',component,amount});
    }
  }
  grossFlows.sort((a,b)=>a.date.localeCompare(b.date));
  const pending=fund.lines.some(l=>!new D(l.unpaid).isZero())||fund.distributionLines.some(l=>!new D(l.unpaid).isZero())||fund.transfers.some(t=>!t.settledBy);
  const outside=fund.lines.some(l=>l.location==='OUTSIDE_FUND')||fund.distributionLines.some(l=>l.location==='OUTSIDE_FUND');
  const missing=!fund.completePrimaryHistory?'INCOMPLETE_INVESTOR_HISTORY':outside?'UNSUPPORTED_OUTSIDE_FUND_FLOWS':residual===null?'UNAVAILABLE_COVERED_NAV':undefined;
  const common=missing??(pending?'UNSETTLED_FLOW_CONVENTION_NOT_ADMITTED':undefined);
  const primaryStatus=fund.transfers.length?'NOT_SUPPORTED_FOR_TRANSFERRED_INTEREST':missing??(!new D(paidIn).gt(0)?'NO_POSITIVE_PAID_IN':common);
  const multiples=primaryStatus?{status:primaryStatus}:{status:'AVAILABLE',DPI:ratio(distributions,paidIn),RVPI:ratio(residual!,paidIn),TVPI:ratio(new D(distributions).plus(residual!).toFixed(),paidIn)};
  const terminal=residual===null?null:{date:horizon,amount:residual,statementDate:m!.date,statementId:m!.source,valuationPolicy:m!.policy,ageDays:(Date.parse(horizon)-Date.parse(m!.date))/86400000};
  const mwr=common?{status:common}:certifiedFundMwr([...grossFlows,terminal!]);
  const outsideFundExpense=fund.lines.filter(l=>l.location==='OUTSIDE_FUND').reduce((sum,l)=>sum.plus(l.originalAmount).minus(l.refunded),new D(0)).toFixed();
  let outflow=new D(0),inflow=new D(0);
  for(const f of grossFlows){
    if(f.component==='CALL'||f.component==='SECONDARY_FEE')outflow=outflow.minus(f.amount);
    else inflow=inflow.plus(f.amount);
  }
  return {paidIn,distributions,insideFundPaidIn:paidIn,insideFundDistributions:distributions,outsideFundExpense,
    grossInvestorOutflow:outflow.toFixed(),grossInvestorInflow:inflow.toFixed(),residual,multiples,mwr,grossFlows,terminal};
}
