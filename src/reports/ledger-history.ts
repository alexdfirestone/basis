import {pricesWithEvidence,type ValuationEvidence} from '../core/profile-valuations.js';
import { createHistoricalCursor, type EngineOptions } from '../core/engine.js';
import { D, validDate } from '../core/money.js';
import type { AccountingEvent, Instrument, ReportRow } from '../core/types.js';
import { accountingReport, consolidate, moneyWeightedReturn } from './reports.js';

export interface LedgerHistoryInput {
  checkpoints: { valuationEvidence?:ValuationEvidence;date:string; prices:Record<string,string> }[];
  flowTiming:'beginning-of-day'|'end-of-day';
  portfolioIds?:string[];
  knownAt?:string;
  /** Explicit annualized root bracket; ambiguous/no-root cases fail only when requested. */
  xirrBracket?:[number,number];
}
const economicKeys=['realized','unrealized','recognizedIncome','netAccruedIncome','fees'] as const;
type EconomicKey=typeof economicKeys[number];
type Components=Record<EconomicKey|'rounding',string>;
export interface HistorySnapshot {
  withholdingExpense?:string; date:string; nav:string; contributedCapital:string; portfolios:ReportRow[]; cumulativePnl:Components;
}
const zero=():Components=>({realized:'0',unrealized:'0',recognizedIncome:'0',netAccruedIncome:'0',fees:'0',rounding:'0'});
const sum=(values:Iterable<string>)=>{let result=new D(0);for(const value of values)result=result.plus(value);return result;};
const difference=(a:string,b:string)=>new D(a).minus(b);
const keys=[...economicKeys,'rounding'] as const;

// Report returns at 48 fractional places. Assign the last few units of presentation
// rounding to a named component, so serialized contributions sum to the serialized total.
function roundedReturnComponents(values:Components,total:InstanceType<typeof D>):Components {
  const result=zero();
  for(const key of keys)result[key]=new D(values[key]).toDecimalPlaces(48).toFixed();
  const delta=total.toDecimalPlaces(48).minus(sum(Object.values(result)));
  if(delta.abs().gt('1e-46'))throw new Error('Return contribution reconciliation failed');
  result.rounding=new D(result.rounding).plus(delta).toFixed();
  return result;
}

/** USD close-to-close TWR. Opening-date flows are already in the opening valuation.
 * Each subsequent external flow requires a closing checkpoint. The declared
 * convention orders flows before or after the selected economic events on that
 * date. Other checkpoints are optional marks. */
export function ledgerHistory(instruments:Instrument[],events:AccountingEvent[],input:LedgerHistoryInput,options:EngineOptions={}) {
  const {selected,horizon,visitOrder}=validateHistory(input);
  const cursor=createHistoricalCursor(instruments,events,horizon,options,visitOrder);
  const snapshots=input.checkpoints.map(mark=>{
    cursor.advanceThrough(mark.date);
    return valueHistoryMark(cursor,mark.valuationEvidence?{...mark,prices:pricesWithEvidence(mark.prices,mark.valuationEvidence,mark.date,input.knownAt)}:mark,selected);
  });
  return linkHistory(input,snapshots);
}

export function validateHistory(input:LedgerHistoryInput) {
  if(Object.hasOwn(input,'instrumentIds'))throw new Error('History requires complete portfolio scope');
  if(input.flowTiming!=='end-of-day'&&input.flowTiming!=='beginning-of-day')throw new Error('Explicit beginning-of-day or end-of-day external flow timing is required');
  if(!Array.isArray(input.checkpoints)||input.checkpoints.length<2)throw new Error('At least two closing checkpoints required');
  const dates=new Set<string>();
  let prior='';
  for(const mark of input.checkpoints) {
    validDate(mark.date);
    if(mark.date<=prior)throw new Error('Closing checkpoint dates must increase');
    if(!mark.prices || typeof mark.prices!=='object' || Array.isArray(mark.prices))throw new Error('Closing prices required');
    dates.add(mark.date);prior=mark.date;
  }
  const first=input.checkpoints[0].date;
  const selected=input.portfolioIds===undefined?undefined:new Set(input.portfolioIds);
  let flowDate='',economicDate='';
  const visitOrder=(date:string,portfolioId:string,type:AccountingEvent['type'])=>{
    if(date<=first || (selected && !selected.has(portfolioId)))return;
    if(type==='DEPOSIT'||type==='WITHDRAWAL') {
      if(!dates.has(date))throw new Error('External flow requires a closing checkpoint on '+date);
      if(input.flowTiming==='beginning-of-day') {
        const previousDay=new Date(Date.parse(date)-86400000).toISOString().slice(0,10);
        if(!dates.has(previousDay))throw new Error('Beginning-of-day external flow requires the previous-calendar-day closing checkpoint on '+previousDay);
      }
      if(input.flowTiming==='beginning-of-day'&&economicDate===date)
        throw new Error('Beginning-of-day external flow follows an economic event on '+date);
      flowDate=date;
    } else {
      if(input.flowTiming==='end-of-day'&&flowDate===date)throw new Error('End-of-day external flow precedes an economic event on '+flowDate);
      // Prior-close share entitlements are fixed before ordinary events by the
      // canonical replay order. They do not move today's cash or share balance
      // and must not make an otherwise first-of-day cash flow appear late.
      if(type!=='FUND_DISTRIBUTION'&&type!=='EQUITY_DIVIDEND_EX')economicDate=date;
    }
  };
  return {selected,horizon:{asOf:prior,knownAt:input.knownAt},visitOrder};
}

export function valueHistoryMark(cursor:ReturnType<typeof createHistoricalCursor>,mark:LedgerHistoryInput['checkpoints'][number],selected?:Set<string>):HistorySnapshot {
    const states=[...cursor.states.values()].filter(state=>!selected||selected.has(state.portfolioId));
    const portfolios=accountingReport(states,cursor.instruments,cursor.modules,mark.prices,mark.date);
    return assembleHistoryMark(mark.date,portfolios,states);
}

export function assembleHistoryMark(date:string,portfolios:ReportRow[],states:{contributedCapital:string;purchasedAccrued?:string;signedAccrualAdjustment?:string}[]):HistorySnapshot {
    const total=consolidate(portfolios);
    const purchased=sum(states.map(state=>new D(state.purchasedAccrued??0).add(state.signedAccrualAdjustment??0).toFixed()));
    return {date,nav:total.nav,portfolios,...(total.withholdingExpense!==undefined?{withholdingExpense:total.withholdingExpense}:{}),contributedCapital:sum(states.map(state=>state.contributedCapital)).toFixed(),
      cumulativePnl:{realized:total.realizedPnl,unrealized:total.unrealizedPnl,recognizedIncome:total.income,
        netAccruedIncome:new D(total.accruedIncome).minus(purchased).add(total.financing?.repoInterestReceivables??0).sub(total.financing?.repoInterestPayables??0).toFixed(),fees:new D(total.fees).neg().toFixed(),rounding:'0'}};
}

export function linkHistory(input:LedgerHistoryInput,snapshots:HistorySnapshot[]) {
  let wealth=new D(1);
  const linked=zero();
  const financing=snapshots.some(s=>s.portfolios.some(p=>p.financing));
  type Residual={date:string;residual:string};
  type FinancePeriod={date:string;portfolioId:string;openingNav:string;closingNav:string;externalFlowAtEnd:string;
    externalFlowAtStart?:string;returnCapitalBase?:string;pnl:string;
    completePnlComponents:Components;periodReturnOrNull:string;returnStatus:string;completeReturnContributionsOrNull:Components;
    linkedTwrOrNull:string;linkedStatus:string;completeLinkedContributionsOrNull:Components};
  const financingHistory:FinancePeriod[]=[],periodPnl:(Residual & {componentsResidual:string})[]=[],
    componentContributions:Residual[]=[],linkedReturns:Residual[]=[];

  const periods=snapshots.slice(1).map((close,index)=>{
    const open=snapshots[index],opening=new D(open.nav);
    if(!opening.gt(0))throw new Error('Positive opening NAV required at '+open.date);
    const flow=difference(close.contributedCapital,open.contributedCapital);
    const beginning=input.flowTiming==='beginning-of-day';
    const base=beginning?opening.plus(flow):opening;
    if(!base.gt(0))throw new Error('Positive capital after beginning-of-day external flows required at '+close.date);
    const flowFields={externalFlowAtEnd:beginning?'0':flow.toFixed(),
      ...(beginning?{externalFlowAtStart:flow.toFixed(),returnCapitalBase:base.toFixed()}:{})};
    const pnl=difference(close.nav,open.nav).minus(flow),rate=pnl.div(base);
    const monetary=zero(),contributions=zero();
    for(const key of economicKeys)monetary[key]=difference(close.cumulativePnl[key],open.cumulativePnl[key]).toFixed();
    const residual=pnl.minus(sum(Object.values(monetary)));
    // Decimal valuation of coupon accrual can repeat; an unexplained amount of
    // even one ledger unit (1e-18 USD) must never be hidden as roundoff.
    if(residual.abs().gte('1e-24'))throw new Error('Ledger profit reconciliation failed on '+close.date+': '+residual.toFixed());
    monetary.rounding=residual.toFixed();
    for(const key of keys) {
      const contribution=new D(monetary[key]).div(base);
      contributions[key]=contribution.toFixed();
      linked[key]=new D(linked[key]).plus(wealth.mul(contribution)).toFixed();
    }
    wealth=wealth.mul(rate.plus(1));
    if(financing){
      const periodReturn=rate.toDecimalPlaces(48).toFixed(),linkedReturn=wealth.sub(1).toDecimalPlaces(48).toFixed();
      const periodComponents=roundedReturnComponents(contributions,rate),linkedComponents=roundedReturnComponents(linked,wealth.sub(1));
      const requested=input.portfolioIds;
      const portfolioId=requested?.length===1?requested[0]:close.portfolios.length===1?close.portfolios[0].portfolioId:'CONSOLIDATED';
      financingHistory.push({date:close.date,portfolioId,openingNav:open.nav,closingNav:close.nav,...flowFields,
        pnl:pnl.toFixed(),completePnlComponents:monetary,periodReturnOrNull:periodReturn,returnStatus:'DEFINED_POSITIVE_OPENING_NAV',
        completeReturnContributionsOrNull:periodComponents,linkedTwrOrNull:linkedReturn,linkedStatus:'DEFINED_CHAIN',
        completeLinkedContributionsOrNull:linkedComponents});
      periodPnl.push({date:close.date,residual:new D(close.nav).sub(open.nav).sub(flow).sub(pnl).toFixed(),
        componentsResidual:pnl.sub(sum(Object.values(monetary))).toFixed()});
      componentContributions.push({date:close.date,residual:new D(periodReturn).sub(sum(Object.values(periodComponents))).toFixed()});
      linkedReturns.push({date:close.date,residual:new D(linkedReturn).sub(sum(Object.values(linkedComponents))).toFixed()});
    }
    return {from:open.date,to:close.date,openingNav:open.nav,closingNav:close.nav,...flowFields,
      ...(beginning?{linkedTwr:wealth.minus(1).toDecimalPlaces(48).toFixed()}:{}),
      ...(close.withholdingExpense!==undefined?{withholdingExpense:difference(close.withholdingExpense,open.withholdingExpense??'0').toFixed()}:{}),
      pnl:pnl.toFixed(),pnlComponents:monetary,periodReturn:rate.toDecimalPlaces(48).toFixed(),returnContributions:roundedReturnComponents(contributions,rate)};
  });
  const twr=wealth.minus(1);
  let moneyWeighted:undefined|{annualizedReturn:number;bracket:[number,number];dayCount:'ACT/365';flows:{date:string;amount:string}[]};
  if(input.xirrBracket!==undefined) {
    if(!Array.isArray(input.xirrBracket)||input.xirrBracket.length!==2||
      !input.xirrBracket.every(Number.isFinite)||input.xirrBracket[0]<=-1||input.xirrBracket[1]<=input.xirrBracket[0])throw new Error('Invalid money-weighted return bracket');
    const dated=new Map<string,InstanceType<typeof D>>([[snapshots[0].date,new D(snapshots[0].nav).neg()]]);
    for(const period of periods)dated.set(period.to,(dated.get(period.to)??new D(0)).minus(period.externalFlowAtEnd).minus(period.externalFlowAtStart??0));
    const last=snapshots.at(-1)!;
    dated.set(last.date,(dated.get(last.date)??new D(0)).plus(last.nav));
    const flows=[...dated].filter(([,amount])=>!amount.isZero()).map(([date,amount])=>({date,amount:amount.toFixed()}));
    const numeric=flows.map(flow=>{
      const amount=Number(flow.amount);
      if(!Number.isFinite(amount)||!new D(String(amount)).eq(flow.amount))throw new Error('Ledger cash flow loses decimal precision in numeric XIRR solver');
      return {date:flow.date,amount};
    });
    moneyWeighted={annualizedReturn:moneyWeightedReturn(numeric,...input.xirrBracket),bracket:[...input.xirrBracket],dayCount:'ACT/365',flows};
  }
  return {flowTiming:input.flowTiming,knownAt:input.knownAt??null,portfolioIds:input.portfolioIds?[...input.portfolioIds]:null,
    ...(financing?{financingHistory,financingReconciliation:{periodPnl,componentContributions,linkedReturns}}:{}),
    attributionMethod:'accounting-pnl',linkingMethod:'opening-wealth-weighted',snapshots,periods,
    timeWeightedReturn:twr.toDecimalPlaces(48).toFixed(),linkedContributions:roundedReturnComponents(linked,twr),
    ...(moneyWeighted===undefined?{}:{moneyWeighted})};
}
