import {reconcileAbsVintages,normalizeAbsStatement,type AbsStatement,type AbsClassLine} from '../instruments/abs-class.js';
import { structuredPrincipal } from './structured-principal.js';
import {isBondOptionEvent} from './bond-options.js';
import { D, positive, validDate } from './money.js';
import { marketTimestamp } from './market-data.js';
import { factor, sameFields, structuredMoney } from '../instruments/structured.js';
import { rebasePool } from './pooling.js';
import { allocateCents, checkedAmount, planStructuredTrade, structuredBasisRow, type StructuredPost } from './structured-trades.js';
import type { AccountingEvent, BasisAdjustment, DisposalMethod, Instrument, LotIncome, PortfolioState, Position } from './types.js';

interface SourceMetadata {statementId:string;evidenceHash:string;publishedAt?:string;determinationDate?:string}
interface AgencyFacts extends SourceMetadata {openingFactor:string;endingFactor:string;startFactorMonth:string;endFactorMonth:string;scheduledPrincipal:string;prepaidPrincipal:string;declaredInterest:string}
interface AbsFacts extends SourceMetadata {trustStatement:AbsStatement;heldClass:AbsClassLine;displayImpliedClassBalance:string;displayBalanceDifference:string;recordDate:string;effectDate:string;dueDate:string}
type SourceFacts=AgencyFacts|AbsFacts;
interface Notice {eventId:string;recordedAt:string;facts:SourceFacts}
interface RecordSnapshot {eventId:string;recordedAt:string;quantity:string;lots:{lotId:string;quantity:string}[]}
interface RemittanceLot {lotId:string;originalFace:string;beginningPrincipal:string;endingPrincipal:string;scheduled?:string;prepaid?:string;declaredClassPrincipal?:string;interest:string;
  priorBasis:string;endingBasis:string;basisReleased:string;realized:string;remainingAcquisitionFees:string}
interface Effect {eventId:string;recordedAt:string;principal:string;interest:string;claim:string;lotAllocations:RemittanceLot[]}
interface Receipt {eventId:string;date:string;recordedAt:string;amount:string}
interface PeriodState {periodId:string;register?:RecordSnapshot;notice?:Notice;effect?:Effect;receipt?:Receipt}
export interface StructuredState {factor:string;absBalance?:string;periods:PeriodState[]}
const wire={
  STRUCTURED_BUY:['quantity','price','settlementAccrued','fee','confirmedCash'],STRUCTURED_SELL:['quantity','price','settlementAccrued','fee','confirmedCash','disposalMethod','lotSelections'],
  STRUCTURED_REGISTER:['periodId','registeredQuantity'],STRUCTURED_NOTICE:['periodId','statementId','evidenceHash','publishedAt','determinationDate','openingFactor','endingFactor','startFactorMonth',
    'endFactorMonth','scheduledPrincipal','prepaidPrincipal','declaredInterest'],STRUCTURED_EFFECT:['periodId','noticeId','registerId','confirmedPrincipal','confirmedInterest'],
  ABS_NOTICE:['periodId','statementId','evidenceHash','publishedAt','determinationDate','trustStatement'],
  STRUCTURED_RECEIPT:['periodId','effectId','confirmedCash']
};
export type StructuredEventType=keyof typeof wire;
export function structuredEvent(e:AccountingEvent){return Object.hasOwn(wire,e.type);}
const only=['trustStatement','settlementAccrued','periodId','statementId','evidenceHash','publishedAt','determinationDate','openingFactor','endingFactor','startFactorMonth','endFactorMonth','scheduledPrincipal','prepaidPrincipal','declaredInterest','noticeId','registerId','confirmedPrincipal','effectId'];
export function rejectMisplacedStructuredFields(e:AccountingEvent){if(only.some(k=>Object.hasOwn(e,k)&&!((k==='registerId'||k==='noticeId')&&isBondOptionEvent(e.type))))throw new Error('Structured fields require a structured lifecycle event');}
export function structuredReport(i:Instrument,p:Position,asOf:string){
  const t=i.structuredTerms??i.absTerms!,s=p.structured!;
  for(const period of t.periods){
    const found=s.periods.find(r=>r.periodId===period.periodId);
    if(asOf>=period.effectDate&&!found?.effect&&(new D(p.quantity).gt(0)||new D(found?.register?.quantity??0).gt(0)))
      throw new Error('Missing structured remittance effect for '+period.periodId);
  }
  const last=s.periods.find(r=>r.periodId===t.periods[t.periods.length-1].periodId);
  const horizon=last?.receipt?.date??t.periods[t.periods.length-1].dueDate;
  if(asOf>horizon&&new D(p.quantity).gt(0))throw new Error('Funded structured position beyond documented schedule horizon');
  return {instrumentId:i.id,quantityConvention:'ORIGINAL_SECURITY_FACE' as const,originalFace:p.quantity,currentPrincipal:structuredPrincipal(i,p,p.quantity).toFixed(),
    ...(i.absTerms?{currentClassBalance:s.absBalance,originalClassFace:i.absTerms.originalIssueFace,trustId:i.absTerms.trustId,classId:i.absTerms.classId,factorRole:'ROUNDED_DISPLAY_ONLY' as const}:{}),
    factor:s.factor,periods:s.periods.map(r=>({...t.periods.find(period=>period.periodId===r.periodId)!,...structuredClone(r)}))};
}
export type StructuredReport=ReturnType<typeof structuredReport>;
type N=InstanceType<typeof D>;
export function planStructured(s:PortfolioState,e:AccountingEvent,i:Instrument,pooled:boolean,method:DisposalMethod,post:StructuredPost,retain:boolean,
  portfolios:Iterable<PortfolioState>){
  if(!['agency-mbs','abs-class'].includes(i.assetClass)||!structuredEvent(e))throw new Error('Structured instrument requires its explicit lifecycle');
  sameFields(e,['id','type','portfolioId','effectiveDate','recordedAt','instrumentId','supersedes',...wire[e.type as StructuredEventType]]);
  const t=i.structuredTerms??i.absTerms!,date=e.effectiveDate;
  if(e.type!=='STRUCTURED_NOTICE'&&e.type!=='ABS_NOTICE'&&e.recordedAt.slice(0,10)<date)throw new Error('Confirmed structured event predates actual economic action');
  if(date<t.openingDate)throw new Error('Event before security opening');
  const previous=s.positions.get(i.id),p:Position=previous?structuredClone(previous):{instrumentId:i.id,quantity:'0',lots:[],income:'0',realizedPnl:'0',structured:{...(t.profile==='DECLARED_USD_ABS_CLASS_V1'?{absBalance:t.openingClassBalance,factor:new D(t.openingClassBalance).div(t.originalIssueFace).toDP(t.displayedFactorScale).toFixed()}:{factor:factor(t.openingFactor).toFixed()}),periods:[]}};
  const book=p.structured!;
  if(e.type==='STRUCTURED_BUY'||e.type==='STRUCTURED_SELL')return planStructuredTrade(s,p,e,i,pooled,method,post,retain);
  const n=t.periods.findIndex(r=>r.periodId===e.periodId),period=t.periods[n];
  if(n<0)throw new Error('Unknown structured remittance period');
  if(n>0&&!book.periods.find(r=>r.periodId===t.periods[n-1].periodId)?.effect)throw new Error('Resolve prior economic effect before later period');
  let row=book.periods.find(r=>r.periodId===period.periodId);
  if(!row){row={periodId:period.periodId};book.periods.push(row);}
  let cash=s.cash,receivable=s.receivable,realized=s.realizedPnl,income=s.income;
  const basis:BasisAdjustment[]=[],interestRows:LotIncome[]=[];
  switch(e.type){
    case 'STRUCTURED_REGISTER':
      if(row.register||date!==period.recordDate||!positive(e.registeredQuantity,'registered original face',true).eq(p.quantity))throw new Error('Invalid structured holder register');
      row.register={eventId:e.id,recordedAt:e.recordedAt,quantity:p.quantity,lots:p.lots.map(l=>({lotId:l.id,quantity:l.quantity}))};break;
    case 'STRUCTURED_NOTICE':case 'ABS_NOTICE':{
      if(row.notice||date!==period.recordDate||!e.statementId?.trim()||typeof e.evidenceHash!=='string'||!/^[a-f0-9]{64}$/.test(e.evidenceHash))
        throw new Error('Invalid or duplicate statement identity or record date');
      const published=e.publishedAt===undefined?undefined:marketTimestamp(e.publishedAt);
      if(published&&Date.parse(published)>Date.parse(e.recordedAt))throw new Error('Ingestion predates source publication');
      if(e.determinationDate!==undefined){validDate(e.determinationDate);if(e.determinationDate>e.recordedAt.slice(0,10))throw new Error('Ingestion predates determination');}
      const meta:SourceMetadata={statementId:e.statementId,evidenceHash:e.evidenceHash,...(published?{publishedAt:published}:{}),...(e.determinationDate?{determinationDate:e.determinationDate}:{})};
      let facts:SourceFacts;
      if(e.type==='ABS_NOTICE'){
        if(!i.absTerms)throw new Error('ABS notice requires a declared class');
        const {statement,held}=normalizeAbsStatement(e.trustStatement,i.absTerms,book.absBalance!);
        const implied=new D(held.originalClassFace).mul(held.displayedFactor);
        facts={...meta,trustStatement:statement,heldClass:held,displayImpliedClassBalance:implied.toFixed(),displayBalanceDifference:implied.sub(held.closingClassBalance).toFixed(),
          recordDate:period.recordDate,effectDate:period.effectDate,dueDate:period.dueDate};
        for(const other of portfolios)for(const position of other.positions.values())for(const prior of position.structured?.periods??[]){
          const observed=prior.notice?.facts;
          if(observed&&'trustStatement' in observed)reconcileAbsVintages(observed,facts,prior.periodId===period.periodId);
        }
      }else{
        if(!i.structuredTerms)throw new Error('Agency notice requires a pass-through');
        const schedule=i.structuredTerms.periods[n];
        if(e.startFactorMonth!==schedule.startFactorMonth||e.endFactorMonth!==schedule.endFactorMonth)throw new Error('Invalid agency factor month');
        const from=factor(e.openingFactor),to=factor(e.endingFactor),issue=new D(t.originalIssueFace);
        const scheduled=structuredMoney(e.scheduledPrincipal,'class scheduled principal',true),prepaid=structuredMoney(e.prepaidPrincipal,'class prepaid principal',true);
        const interest=structuredMoney(e.declaredInterest,'class interest',true);
        if(!from.eq(book.factor)||to.gt(from)||!scheduled.add(prepaid).eq(issue.mul(from.sub(to)).toDP(2))||
          !interest.eq(issue.mul(from).mul(i.structuredTerms.annualCoupon).div(12).toDP(2)))throw new Error('Declared agency principal or coupon fails supplied factor reconciliation');
        facts={...meta,startFactorMonth:schedule.startFactorMonth,endFactorMonth:schedule.endFactorMonth,openingFactor:from.toFixed(),endingFactor:to.toFixed(),scheduledPrincipal:scheduled.toFixed(),prepaidPrincipal:prepaid.toFixed(),declaredInterest:interest.toFixed()};
        for(const other of portfolios){
          const active=other.positions.get(i.id)?.structured?.periods.find(r=>r.periodId===period.periodId)?.notice;
          if(active&&JSON.stringify(active.facts)!==JSON.stringify(facts))throw new Error('Conflicting common agency statement across portfolios');
        }
      }
      row.notice={eventId:e.id,recordedAt:e.recordedAt,facts};break;
    }
    case 'STRUCTURED_EFFECT':{
      const record=row.register,notice=row.notice;
      if(row.effect||date!==period.effectDate||!record||!notice||e.noticeId!==notice.eventId||e.registerId!==record.eventId||
        Date.parse(e.recordedAt)<Math.max(Date.parse(record.recordedAt),Date.parse(notice.recordedAt)))throw new Error('Effect requires both identified visible source and register');
      if(record.quantity!==p.quantity||record.lots.length!==p.lots.length||record.lots.some((l,k)=>l.lotId!==p.lots[k].id||l.quantity!==p.lots[k].quantity))throw new Error('Changed registered holdings');
      const facts=notice.facts,issue=new D(t.originalIssueFace),held=new D(p.quantity);
      const abs='heldClass' in facts?facts.heldClass:undefined,agency='openingFactor' in facts?facts:undefined;
      const old=new D(abs?abs.openingClassBalance:agency!.openingFactor),next=new D(abs?abs.closingClassBalance:agency!.endingFactor);
      const share=(amount:N)=>amount.mul(held).div(issue).toDP(2);
      const scheduled=new D(agency?.scheduledPrincipal??0),total=abs?new D(abs.classPrincipal):scheduled.add(agency!.prepaidPrincipal);
      const principal=share(total),earned=share(new D(abs?abs.classInterest:agency!.declaredInterest));
      if(!structuredMoney(e.confirmedPrincipal,'holder principal',true).eq(principal)||!structuredMoney(e.confirmedInterest,'holder interest',true).eq(earned))throw new Error('Declared holder entitlement mismatch');
      const weights=p.lots.map(l=>new D(l.quantity));
      const first=total.gt(0)?principal.mul(scheduled).div(total).toDP(2):new D(0);
      const scheduleCash=allocateCents(first,weights),prepayCash=allocateCents(principal.sub(first),weights),interestCash=allocateCents(earned,weights);
      const oldBasis=p.lots.reduce((a,l)=>a.add(l.cost),new D(0)),remaining=(v:N)=>old.isZero()?new D(0):v.mul(next).div(old).toDP(18);
      const pool=pooled?new Map(rebasePool(p.lots,remaining(oldBasis)).map(r=>[r.lot.id,r.newCost])):undefined;
      const allocations:RemittanceLot[]=[];let gain=new D(0);
      for(const [k,l] of p.lots.entries()){
        const prior=new D(l.cost),after=pool?new D(pool.get(l.id)!):remaining(prior),released=prior.sub(after),proceeds=scheduleCash[k].add(prepayCash[k]),pnl=proceeds.sub(released);
        allocations.push({lotId:l.id,originalFace:l.quantity,beginningPrincipal:(abs?old.mul(l.quantity).div(issue).toDP(26):old.mul(l.quantity)).toFixed(),
          endingPrincipal:(abs?next.mul(l.quantity).div(issue).toDP(26):next.mul(l.quantity)).toFixed(),
          ...(abs?{declaredClassPrincipal:proceeds.toFixed()}:{scheduled:scheduleCash[k].toFixed(),prepaid:prepayCash[k].toFixed()}),interest:interestCash[k].toFixed(),priorBasis:l.cost,endingBasis:after.toFixed(),basisReleased:released.toFixed(),realized:pnl.toFixed(),remainingAcquisitionFees:l.remainingAcquisitionFees!});
        if(!released.isZero())basis.push(structuredBasisRow(e,p,l.id,l.quantity,l.cost,after.toFixed(),'STRUCTURED_PRINCIPAL'));
        if(retain&&interestCash[k].gt(0))interestRows.push({id:JSON.stringify([e.id,l.id]),portfolioId:e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:date,type:'STRUCTURED_INTEREST',
          quantity:l.quantity,grossAmount:interestCash[k].toFixed(),recoveredAccrued:'0',earnedIncome:interestCash[k].toFixed()});
        post('investments',released.neg(),l.id);post('realized_pnl',pnl.neg(),l.id);post('structured_interest_income',interestCash[k].neg(),l.id);
        l.cost=after.toFixed();l.adjustedBasis=true;l.income=checkedAmount(new D(l.income??0).add(interestCash[k]),'lot income');gain=gain.add(pnl);
      }
      const claim=principal.add(earned);post('structured_receivable',claim);
      receivable=checkedAmount(new D(receivable).add(claim),'receivable');realized=checkedAmount(new D(realized).add(gain),'realized');income=checkedAmount(new D(income).add(earned),'income');
      p.realizedPnl=checkedAmount(new D(p.realizedPnl).add(gain),'position realized');p.income=checkedAmount(new D(p.income).add(earned),'position income');book.factor=abs?abs.displayedFactor:next.toFixed();if(abs)book.absBalance=abs.closingClassBalance;
      if(next.isZero()){p.quantity='0';p.lots=[];}
      row.effect={eventId:e.id,recordedAt:e.recordedAt,principal:principal.toFixed(),interest:earned.toFixed(),claim:claim.toFixed(),lotAllocations:allocations};break;
    }
    case 'STRUCTURED_RECEIPT':{
      const effect=row.effect,received=structuredMoney(e.confirmedCash,'actual remittance',true);
      if(row.receipt||!effect||e.effectId!==effect.eventId||date<period.dueDate||Date.parse(e.recordedAt)<Date.parse(effect.recordedAt)||!received.eq(effect.claim))
        throw new Error('Invalid structured claim settlement');
      post('cash',received);post('structured_receivable',received.neg());cash=checkedAmount(new D(cash).add(received),'cash');
      receivable=checkedAmount(new D(receivable).sub(received),'receivable');row.receipt={eventId:e.id,date,recordedAt:e.recordedAt,amount:received.toFixed()};break;
    }
  }
  return ()=>{s.positions.set(i.id,p);Object.assign(s,{cash,receivable,realizedPnl:realized,income});if(retain){for(const r of basis)s.basisAdjustments!.push(r);for(const r of interestRows)s.lotIncome!.push(r);}};
}
