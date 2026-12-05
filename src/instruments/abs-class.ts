import { D,positive,validDate } from '../core/money.js';
import { agencyModule,sameFields,structuredMoney,type StructuredPeriod } from './structured.js';
import type {Instrument,InstrumentModule} from '../core/types.js';
export type AbsPeriod=Omit<StructuredPeriod,'startFactorMonth'|'endFactorMonth'>;
export interface AbsTerms {
  profile:'DECLARED_USD_ABS_CLASS_V1';trustId:string;classId:string;originalIssueFace:string;openingClassBalance:string;openingDate:string;
  displayedFactorScale:number;accruedQuoteKey:string;periods:readonly AbsPeriod[];
}
export const absBuckets=['SERVICING','TRUSTEE','CLASS_INTEREST','PRIORITY_PRINCIPAL','RESERVE','CLASS_PRINCIPAL','ADDITIONAL_SERVICING','ADDITIONAL_TRUSTEE','RESIDUAL'] as const;
export interface AbsDisposition {ordinal:number;bucket:(typeof absBuckets)[number];amount:string}
export interface AbsClassLine {classId:string;originalClassFace:string;openingClassBalance:string;closingClassBalance:string;classPrincipal:string;classInterest:string;displayedFactor:string;displayedFactorScale:number}
export interface AbsStatement {trustId:string;totalAvailableFunds:string;dispositions:AbsDisposition[];classes:AbsClassLine[]}
function scale(v:number){if(!Number.isInteger(v)||v<0||v>12)throw new Error('Invalid published class factor scale');return v;}
function identity(value:string){if(typeof value!=='string'||!value.trim())throw new Error('Missing trust or note class identity');return value;}
export function validateAbs(i:Instrument){
  sameFields(i,['id','assetClass','currency','name','absTerms']);const t=i.absTerms;
  if(!t||i.assetClass!=='abs-class'||i.currency!=='USD'||!i.id?.trim()||typeof i.name!=='string')throw new Error('Invalid USD declared ABS class');
  sameFields(t,['profile','trustId','classId','originalIssueFace','openingClassBalance','openingDate','displayedFactorScale','accruedQuoteKey','periods']);
  identity(t.trustId);identity(t.classId);scale(t.displayedFactorScale);validDate(t.openingDate);
  const original=structuredMoney(t.originalIssueFace,'original class face'),opening=structuredMoney(t.openingClassBalance,'opening class balance');
  if(t.profile!=='DECLARED_USD_ABS_CLASS_V1'||opening.gt(original)||!t.accruedQuoteKey?.trim()||t.accruedQuoteKey===i.id||t.accruedQuoteKey.startsWith('FX:')||
    !Array.isArray(t.periods)||!t.periods.length)throw new Error('Invalid ABS class convention, quote key or schedule');
  let prior=t.openingDate,lastMonth=-1;const ids=new Set<string>();
  for(const p of t.periods){sameFields(p,['periodId','recordDate','effectDate','dueDate']);identity(p.periodId);validDate(p.recordDate);validDate(p.effectDate);validDate(p.dueDate);
    const month=Number(p.dueDate.slice(0,4))*12+Number(p.dueDate.slice(5,7));
    if(ids.has(p.periodId)||p.recordDate<prior||p.effectDate<p.recordDate||p.dueDate<p.effectDate||lastMonth!==-1&&month!==lastMonth+1)throw new Error('Invalid or skipped ABS remittance period');
    prior=p.effectDate;lastMonth=month;ids.add(p.periodId);
  }
}
export function immutableAbsTerms(t:AbsTerms):AbsTerms{return Object.freeze({...t,periods:Object.freeze(t.periods.map(p=>Object.freeze({...p})))});}
export function normalizeAbsStatement(raw:AbsStatement|undefined,t:AbsTerms,oldBalance:string) {
  if(!raw||raw.trustId!==t.trustId||!Array.isArray(raw.dispositions)||raw.dispositions.length!==absBuckets.length||!Array.isArray(raw.classes)||!raw.classes.length)throw new Error('Incomplete declared ABS trust statement');
  sameFields(raw,['trustId','totalAvailableFunds','dispositions','classes']);
  const total=structuredMoney(raw.totalAvailableFunds,'trust available cash',true),ids=new Set<string>();let paid=new D(0),interest=new D(0),principal=new D(0);
  const dispositions=raw.dispositions.map((v,k)=>{
    sameFields(v,['ordinal','bucket','amount']);if(v.ordinal!==k+1||v.bucket!==absBuckets[k])throw new Error('Undeclared or misordered trust cash disposition');
    const amount=structuredMoney(v.amount,'issuer cash disposition',true);paid=paid.add(amount);return {ordinal:v.ordinal,bucket:v.bucket,amount:amount.toFixed()};
  });
  if(!paid.eq(total))throw new Error('Trust available funds do not equal declared distributions');
  const classes=raw.classes.map(v=>{
    sameFields(v,['classId','originalClassFace','openingClassBalance','closingClassBalance','classPrincipal','classInterest','displayedFactor','displayedFactorScale']);
    const name=identity(v.classId);if(ids.has(name))throw new Error('Repeated named ABS class');ids.add(name);
    const original=structuredMoney(v.originalClassFace,'original ABS class principal'),begin=structuredMoney(v.openingClassBalance,'opening issuer principal',true),end=structuredMoney(v.closingClassBalance,'closing issuer principal',true);
    const pr=structuredMoney(v.classPrincipal,'class principal',true),ii=structuredMoney(v.classInterest,'class interest',true),display=positive(v.displayedFactor,'published displayed factor',true),n=scale(v.displayedFactorScale);
    if(begin.gt(original)||end.gt(begin)||!begin.sub(end).eq(pr)||!end.div(original).toDP(n).eq(display))throw new Error('Declared class balance/principal/factor mismatch');
    principal=principal.add(pr);interest=interest.add(ii);
    return {classId:name,originalClassFace:original.toFixed(),openingClassBalance:begin.toFixed(),closingClassBalance:end.toFixed(),classPrincipal:pr.toFixed(),classInterest:ii.toFixed(),displayedFactor:display.toFixed(),displayedFactorScale:n};
  }).sort((a,b)=>Buffer.compare(Buffer.from(a.classId),Buffer.from(b.classId)));
  if(!interest.eq(dispositions[2].amount)||!principal.eq(new D(dispositions[3].amount).add(dispositions[5].amount)))throw new Error('Trust class principal or interest does not reconcile to cash disposition');
  const held=classes.find(c=>c.classId===t.classId);
  if(!held||!new D(held.originalClassFace).eq(t.originalIssueFace)||!new D(held.openingClassBalance).eq(oldBalance)||held.displayedFactorScale!==t.displayedFactorScale)
    throw new Error('Held class or opening balance fails registered terms');
  return {statement:{trustId:t.trustId,totalAvailableFunds:total.toFixed(),dispositions,classes},held};
}
export const absModule:InstrumentModule={assetClass:'abs-class',validate:validateAbs,tradePrincipal:agencyModule.tradePrincipal,accruedInterest:agencyModule.accruedInterest,marketValue:agencyModule.marketValue};
export const nativeAbsMarketValue=absModule.marketValue;
interface StatementVintage {
  trustStatement:AbsStatement;statementId:string;evidenceHash:string;publishedAt?:string;determinationDate?:string;recordDate:string;effectDate:string;dueDate:string;
}
export function reconcileAbsVintages(a:StatementVintage,b:StatementVintage,samePeriodId:boolean) {
  if(a.trustStatement.trustId!==b.trustStatement.trustId)return;
  const month=(d:string)=>Number(d.slice(0,4))*12+Number(d.slice(5,7)),distance=month(b.dueDate)-month(a.dueDate);
  if(distance===0||samePeriodId){
    if(a.recordDate!==b.recordDate||a.effectDate!==b.effectDate||a.dueDate!==b.dueDate||a.statementId!==b.statementId||a.evidenceHash!==b.evidenceHash||
      a.publishedAt!==b.publishedAt||a.determinationDate!==b.determinationDate||JSON.stringify(a.trustStatement)!==JSON.stringify(b.trustStatement))
      throw new Error('Conflicting common ABS trust statement across held classes or portfolios');
  }else if(Math.abs(distance)===1){
    const prior=distance>0?a.trustStatement:b.trustStatement,next=distance>0?b.trustStatement:a.trustStatement;
    if(prior.classes.length!==next.classes.length||prior.classes.some((row,k)=>row.classId!==next.classes[k].classId||
      row.originalClassFace!==next.classes[k].originalClassFace||row.closingClassBalance!==next.classes[k].openingClassBalance))
      throw new Error('Consecutive issuer statements disagree on class list, original issue face or carried class principal');
  }
}
