import {D,positive,decimal,validDate,assertLedgerAmount} from './money.js';
import {allocateMoney} from './lots.js';
import {rebasePool} from './pooling.js';
import type {AccountingEvent,Instrument,PortfolioState,Position,BasisAdjustment,LotIncome} from './types.js';
import type {PrivateShareClaim} from './private-share-types.js';
type Money=InstanceType<typeof D>;
const n=(v:string|number=0)=>new D(v);
const l=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
const cents=(v:Money)=>v.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
function id(v:string|undefined){if(typeof v!=='string'||!v.trim())throw new Error('Missing registered private share reference');return v}
function keys(v:object,allowed:string[]){if(Object.keys(v).some(k=>!allowed.includes(k)))throw new Error('Unsupported private share field')}
export function freezePrivateShares(i:Instrument,others:Iterable<Instrument>){
 keys(i,['id','name','currency','assetClass','privateShareTerms']);
 const t=i.privateShareTerms!;
 keys(t,['profile','issuerId','legalClassId','classKind','valuationSource','shareIncrement','sourceRef']);
 if(i.assetClass!=='equity'||i.currency!=='USD'||t.profile!=='USD_REGISTERED_PRIVATE_LEGAL_SHARES_V1'||!['COMMON','PREFERRED'].includes(t.classKind))throw new Error('Unsupported legal equity profile');
 id(t.issuerId);id(t.legalClassId);id(t.valuationSource);id(t.sourceRef);positive(t.shareIncrement,'registered share increment');
 for(const other of others){const x=other.privateShareTerms;if(x?.issuerId===t.issuerId&&x.legalClassId===t.legalClassId)throw new Error('Duplicate registered private share class')}
 return Object.freeze({...t});
}
function grid(i:Instrument,q:string|undefined){
 const units=positive(q,'actual legal share quantity');if(!units.mod(i.privateShareTerms!.shareIncrement).isZero())throw new Error('Actual legal shares exceed class increment');return units;
}
export function guardPrivateTrade(i:Instrument,p:Position|undefined,e:AccountingEvent){
 if(e.type!=='BUY'&&e.type!=='SELL')throw new Error('Use confirmed private share events');
 if(e.effectiveDate!==e.settlementDate||p?.privateClaims?.some(c=>c.recordDate===e.effectiveDate))throw new Error('Private share trade requires immediate settlement outside record day');
 grid(i,e.quantity);
 for(const part of e.lotSelections??[])grid(i,part.quantity);
}
export function planPrivateDistribution(s:PortfolioState,i:Instrument,e:AccountingEvent,pooled:boolean,post:(account:string,amount:Money,lotId?:string)=>void,retain:boolean){
 const original=s.positions.get(i.id),fix=e.type==='PRIVATE_SHARE_DISTRIBUTION_FIX';
 if(!original)throw new Error('No registered share position');
 const common=['type','id','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes','claimId','sourceRef','confirmedGrossAmount'];
 keys(e,common.concat(fix?['recordDate','payDate','registeredQuantity','ordinaryPerShare','returnOfCapitalPerShare']:['election']));
 const claimId=id(e.claimId),source=id(e.sourceRef),confirmed=positive(e.confirmedGrossAmount,'confirmed distribution',true);
 const p:Position={...original,lots:original.lots.map(v=>({...v})),privateClaims:structuredClone(original.privateClaims??[])},claims=p.privateClaims!;
 let cash=n(s.cash),receivable=n(s.receivable),income=n(s.income),realized=n(s.realizedPnl);
 const adjustments:BasisAdjustment[]=[],incomes:LotIncome[]=[];
 function costChange(lot:Position['lots'][number],cost:Money,reason:BasisAdjustment['reason']){
   const prior=n(lot.cost),delta=cost.sub(prior);if(delta.isZero())return;
   adjustments.push({id:JSON.stringify([e.id,lot.id,reason]),portfolioId:s.portfolioId,instrumentId:i.id,eventId:e.id,lotId:lot.id,effectiveDate:e.effectiveDate,quantity:lot.quantity,oldCost:lot.cost,newCost:l(cost),adjustment:l(delta),reason});
   lot.cost=l(cost);lot.adjustedBasis=true;post('investments',delta,lot.id);
 }
 if(fix){
   if(e.recordDate!==e.effectiveDate||p.lastPrivateTradeDate===e.effectiveDate||Array.from(s.pendingTrades.values()).some(x=>x.instrumentId===i.id)||claims.some(x=>x.claimId===claimId))throw new Error('Invalid or duplicate close-of-record fixing');
   validDate(e.payDate!);if(e.payDate!<e.effectiveDate||!grid(i,e.registeredQuantity).eq(p.quantity))throw new Error('Registered holder quantity or due date mismatch');
   const units=n(p.quantity),divRate=positive(e.ordinaryPerShare,'ordinary rate',true),rocRate=positive(e.returnOfCapitalPerShare,'return of capital rate',true);
   if(divRate.add(rocRate).isZero())throw new Error('Positive confirmed distribution rate required');
   const ordinary=cents(units.mul(divRate)),roc=cents(units.mul(rocRate)),gross=ordinary.add(roc);
   if(!confirmed.eq(gross))throw new Error('Incorrect confirmed registered cash');
   const lots=p.lots.filter(x=>n(x.quantity).gt(0)),weights=lots.map(x=>n(x.quantity));
   const ord=allocateMoney(ordinary,weights),returns=allocateMoney(roc,weights),sumCost=lots.reduce((v,x)=>v.add(x.cost),n());
   const pool=pooled?new Map(rebasePool(lots,D.max(0,sumCost.sub(roc))).map(x=>[x.lot.id,n(x.newCost)])):undefined;
   const excessPool=pooled?allocateMoney(D.max(0,roc.sub(sumCost)),weights):undefined;
   const allocations:PrivateShareClaim['allocations']=[];
   for(const [k,lot] of lots.entries()){
     const old=n(lot.cost),basis=pool?.get(lot.id)??D.max(0,old.sub(returns[k])),released=old.sub(basis),excess=excessPool?.[k]??returns[k].sub(released);
     costChange(lot,basis,'PRIVATE_RETURN_OF_CAPITAL');income=income.add(ord[k]);realized=realized.add(excess);
     p.income=l(n(p.income).add(ord[k]));p.realizedPnl=l(n(p.realizedPnl).add(excess));lot.income=l(n(lot.income!).add(ord[k]));
     post('private_dividend_income',ord[k].neg(),lot.id);post('realized_pnl',excess.neg(),lot.id);
     const base={portfolioId:s.portfolioId,instrumentId:i.id,eventId:e.id,lotId:lot.id,effectiveDate:e.effectiveDate,quantity:lot.quantity,recoveredAccrued:'0'};
     if(!ord[k].isZero())incomes.push({...base,id:JSON.stringify([e.id,lot.id,'DIVIDEND']),type:'DIVIDEND',grossAmount:l(ord[k]),earnedIncome:l(ord[k])});
     if(!returns[k].isZero())incomes.push({...base,id:JSON.stringify([e.id,lot.id,'ROC']),type:'PRIVATE_RETURN_OF_CAPITAL',grossAmount:l(returns[k]),earnedIncome:'0',excessGain:l(excess)});
     allocations.push({lotId:lot.id,units:lot.quantity,ordinary:l(ord[k]),returnOfCapital:l(returns[k]),releasedBasis:l(released),excessGain:l(excess)});
   }
   receivable=receivable.add(gross);post('private_distribution_receivable',gross);
   claims.push({claimId,fixEventId:e.id,sourceRef:source,recordDate:e.effectiveDate,payDate:e.payDate!,registeredQuantity:p.quantity,ordinary:l(ordinary),returnOfCapital:l(roc),gross:l(gross),outstanding:l(gross),status:gross.isZero()?'NO_CASH_DUE':'FIXED',allocations});
 }else{
   const claim=claims.find(c=>c.claimId===claimId);
   if(!claim||claim.status!=='FIXED'||e.effectiveDate<claim.payDate||!confirmed.eq(claim.outstanding))throw new Error('Invalid private distribution payment');
   const election=e.election;
   if(election?.kind==='CASH'){keys(election,['kind']);cash=cash.add(confirmed);post('cash',confirmed)}
   else if(election?.kind==='REINVEST'){
     keys(election,['kind','sharesIssued','price','issuanceSourceRef']);const reference=id(election.issuanceSourceRef),shares=grid(i,election.sharesIssued),price=positive(election.price,'subscription price');
     if(!shares.mul(price).eq(confirmed)||claims.some(c=>c.recordDate===e.effectiveDate))throw new Error('Confirmed delivered shares and cost or record boundary mismatch');
     const lot={id:e.id,actionId:claim.fixEventId,acquiredDate:e.effectiveDate,quantity:l(shares),originalQuantity:l(shares),cost:l(confirmed),originalCost:l(confirmed),accruedCost:'0',originalAccruedCost:'0',acquisitionFees:'0',remainingAcquisitionFees:'0',income:'0'};
     p.lots.push(lot);p.quantity=l(n(p.quantity).add(shares));p.lastPrivateTradeDate=e.effectiveDate;post('investments',confirmed,e.id);
     if(e.id.startsWith('["'))p.corporateLotIds=new Set(p.corporateLotIds).add(e.id);
     if(pooled)for(const v of rebasePool(p.lots))costChange(v.lot,n(v.newCost),'POOLED_AVERAGE_PURCHASE');
     Object.assign(claim,{deliveredLotId:e.id,deliveredShares:l(shares),subscriptionPrice:l(price),issuanceSourceRef:reference});
   }else throw new Error('Explicit cash or delivered private share election required');
   receivable=receivable.sub(confirmed);post('private_distribution_receivable',confirmed.neg());
   Object.assign(claim,{status:'PAID',outstanding:'0',paymentEventId:e.id,paymentSourceRef:source,paymentDate:e.effectiveDate});
 }
 const amounts={cash:l(cash),receivable:l(receivable),income:l(income),realizedPnl:l(realized)};
 return ()=>{Object.assign(s,amounts);s.positions.set(i.id,p);if(retain){s.basisAdjustments!.push(...adjustments);s.lotIncome!.push(...incomes)}};
}
