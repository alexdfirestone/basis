import {D,assertLedgerAmount,decimal,positive,validDate,validTimestamp} from './money.js';
import {allocateMoney,planDisposal} from './lots.js';
import {assertBondCouponHistory,bondCouponAmount,bondModule,bondPaymentDates} from '../instruments/bond.js';
import type {AccountingEvent,Instrument,LotSelection,PortfolioState,Position,LotIncome,LotDisposal} from './types.js';
import type {BondOptionClaim,BondOptionNotice,BondOptionsState} from './bond-option-types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string)=>void;
const d=(x:string|number=0)=>new D(x);
const cents=(x:Money)=>x.toDecimalPlaces(2,D.ROUND_HALF_EVEN);
const checked=(x:Money)=>{assertLedgerAmount(x);return x.toFixed()};
const day=86400000;
const common=['id','type','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes','sourceRef'];
const fields:Record<string,string[]>={
  BOND_CALL_NOTICE:['noticeId','exerciseDate','paymentDate','registeredQuantity','quantity','price'],
  BOND_PUT_NOTICE:['noticeId','acceptedAt','quantity','electedLots'],
  BOND_PUT_WITHDRAW:['noticeId','acceptedAt','quantity','electedLots'],
  BOND_PUT_REGISTER:['registerId','registeredQuantity'],
  BOND_REGISTERED_COUPON_DUE:['registerId','claimId','amount','paymentDate'],
  BOND_OPTION_EXERCISE:['noticeId','claimId','quantity','confirmedCleanAmount','confirmedAccruedAmount','paymentDate'],
  BOND_OPTION_CASH_PAYMENT:['claimId','amount'],
};
export function isBondOptionEvent(type:AccountingEvent['type']){return Object.hasOwn(fields,type)}
function requireId(x:string|undefined){if(typeof x!=='string'||!x.trim())throw new Error('Missing bond option identifier');return x}
function amount(x:string|undefined,expected:Money,name:string){if(!decimal(x!,name).eq(expected))throw new Error('Incorrect '+name)}
function knownKeys(obj:object,keys:string[]){if(Object.keys(obj).some(k=>!keys.includes(k)))throw new Error('Unsupported bond option agreement field')}
export function freezeCouponRecords(i:Instrument,records:readonly {recordDate:string;couponDate:string}[]){
 const dates=bondPaymentDates(i);
 if(!Array.isArray(records)||dates.length!==records.length)throw new Error('Supply each source coupon record period');
 return Object.freeze(records.map((r,k)=>{knownKeys(r,['recordDate','couponDate']);validDate(r.recordDate);if(r.couponDate!==dates[k]||r.recordDate>=r.couponDate||r.recordDate<(dates[k-1]??i.issueDate!))throw new Error('Invalid bond record date');return Object.freeze({...r})}));
}
export function freezeBondOptions(i:Instrument) {
 const t=i.nominalDebtTerms!,c=t.callTerms,p=t.putTerms;
 if(t.conversionTerms)throw new Error('Unexpected conversion agreement');
 if(t.profile==='USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1'){if(c||p)throw new Error('Unexpected option agreement');return {}}
 if(t.installments.length!==1)throw new Error('Callable and puttable profiles require bullet principal');
 if(t.profile==='USD_CONFIRMED_PRORATA_CALL_NOMINAL_COST_V1'&&c&&!p){
   knownKeys(c,['windows','recordPeriods','minimumNoticeDays','maximumNoticeDays']);
   if(!Array.isArray(c.windows)||!c.windows.length||!Number.isSafeInteger(c.minimumNoticeDays)||!Number.isSafeInteger(c.maximumNoticeDays)||c.minimumNoticeDays<0||c.maximumNoticeDays<c.minimumNoticeDays)throw new Error('Invalid call notice window');
   const periods=freezeCouponRecords(i,c.recordPeriods);
   let prior=i.issueDate!;
   const rows=c.windows.map(w=>{knownKeys(w,['startDate','endDate','pricePer100']);validDate(w.startDate);validDate(w.endDate);positive(w.pricePer100,'redemption price');
     if(w.startDate<=prior||w.endDate<w.startDate||w.endDate>=i.maturityDate!)throw new Error('Invalid or overlapping redemption windows');prior=w.endDate;return Object.freeze({...w})});
   return {callTerms:Object.freeze({...c,recordPeriods:Object.freeze(periods),windows:Object.freeze(rows)})};
 }
 if(t.profile==='USD_CONFIRMED_HOLDER_PUT_NOMINAL_COST_V1'&&p&&!c){
   knownKeys(p,['recordDate','exerciseDate','noticeFrom','acceptanceCutoffAt','withdrawalCutoffAt','pricePer100']);
   for(const date of [p.recordDate,p.exerciseDate,p.noticeFrom])validDate(date);
   for(const ts of [p.acceptanceCutoffAt,p.withdrawalCutoffAt])validTimestamp(ts);
   positive(p.pricePer100,'put price');
   if(p.recordDate<i.issueDate!||p.recordDate>=p.exerciseDate||p.exerciseDate>=i.maturityDate!||!bondPaymentDates(i).includes(p.exerciseDate)||
      p.noticeFrom<i.issueDate!||p.noticeFrom>p.acceptanceCutoffAt.slice(0,10)||p.acceptanceCutoffAt.slice(0,10)>p.exerciseDate||
      Date.parse(p.withdrawalCutoffAt)<Date.parse(p.acceptanceCutoffAt)||p.withdrawalCutoffAt.slice(0,10)>p.exerciseDate)throw new Error('Invalid put, record or notice dates');
   return {putTerms:Object.freeze({...p})};
 }
 throw new Error('Unsupported principal option profile');
}
export function guardBondOptionTrading(i:Instrument,p:Position|undefined,e:AccountingEvent){
 const terms=i.nominalDebtTerms!.putTerms,date=e.effectiveDate;
 if((e.type==='BUY'||e.type==='SELL')&&(i.nominalDebtTerms!.callTerms??i.nominalDebtTerms!.conversionTerms)?.recordPeriods.some(r=>date>r.recordDate&&date<r.couponDate))throw new Error('Trade crosses a source call coupon record gap');
 if(terms&&e.type==='COUPON'&&date===terms.exerciseDate)throw new Error('Use registered coupon due for this put period');
 if(terms&&(e.type==='BUY'||e.type==='SELL')&&date>=terms.recordDate&&date<=terms.exerciseDate&&
    (date>terms.recordDate||p?.bondOptions?.register)&&!p?.bondOptions?.register?.claimId)
    throw new Error('Custody cannot move across the registered coupon gap');
 if(e.type==='SELL'&&p?.bondOptions){const reserved=[...reservedQuantities(p.bondOptions).values()].reduce((a,v)=>a.add(v),d());if(reserved.gt(0))exactDenomination(i,reserved,d(p.quantity).sub(positive(e.quantity,'sale units')))}
 assertNoExpiredNotice(p,date,false);
}
export function assertNoExpiredNotice(p:Position|undefined,date:string,inclusive:boolean){
 if(p?.bondOptions?.notices.some(n=>n.status==='OPEN'&&(n.exerciseDate<date||inclusive&&n.exerciseDate===date)))throw new Error('Pending mandatory bond option exercise');
}
export function reservedQuantities(book:BondOptionsState){
 const reserved=new Map<string,Money>();
 for(const n of book.notices)if(n.status==='OPEN')for(const r of n.selections)reserved.set(r.lotId,(reserved.get(r.lotId)??d()).add(r.quantity));
 return reserved;
}
export function exactDenomination(i:Instrument,q:Money,held:Money){
 const terms=i.nominalDebtTerms!.denomination,face=d(i.faceValue!),minimum=d(terms.minimumOriginalPrincipal),increment=d(terms.originalPrincipalIncrement);
 for(const units of [q,held.sub(q)]){const principal=units.mul(face);if(principal.lt(0)||!principal.isZero()&&(principal.lt(minimum)||!principal.sub(minimum).mod(increment).isZero()))throw new Error('Option disposition or remaining principal violates denomination')}
}
function ensureAvailable(p:Position,book:BondOptionsState,list:LotSelection[],q:Money){
 const reserved=reservedQuantities(book),slices=planDisposal(p,q,'SPECIFIC',list);
 if(slices.some(s=>s.quantity.add(reserved.get(s.lot.id)??0).gt(s.lot.quantity)))throw new Error('Overlapping or unavailable elected lots');
 return slices.map(s=>({lotId:s.lot.id,quantity:s.quantity.toFixed()}));
}
function acceptance(e:AccountingEvent,from:string,cutoff:string){
 validTimestamp(e.acceptedAt!);
 if(e.acceptedAt!.slice(0,10)!==e.effectiveDate||e.effectiveDate<from||Date.parse(e.acceptedAt!)>Date.parse(cutoff)||Date.parse(e.acceptedAt!)>Date.parse(e.recordedAt))throw new Error('Option acceptance outside confirmed knowledge or notice window');
}
function entitlement(i:Instrument,p:Position,e:AccountingEvent,book:BondOptionsState){
 const t=i.nominalDebtTerms!.putTerms!;
 if(!t||e.effectiveDate!==t.recordDate||book.register||!d(p.quantity).gt(0))throw new Error('Invalid or duplicate prior-close holder register');
 amount(e.registeredQuantity,d(p.quantity),'registered put quantity');
 book.register={registerId:requireId(e.registerId),eventId:e.id,sourceRef:e.sourceRef!,recordDate:e.effectiveDate,registeredQuantity:p.quantity,
   lots:p.lots.map(l=>({lotId:l.id,quantity:l.quantity,purchasedAccrued:l.accruedCost!}))};
}
function makeNotice(i:Instrument,p:Position,e:AccountingEvent,book:BondOptionsState):BondOptionNotice {
 const terms=i.nominalDebtTerms!,q=positive(e.quantity,'elected units'),held=d(p.quantity);exactDenomination(i,q,held);
 const id=requireId(e.noticeId);if(book.notices.some(n=>n.noticeId===id))throw new Error('Duplicate option notice');
 let date:string,price:string,slices:LotSelection[];
 if(e.type==='BOND_CALL_NOTICE'){
   const call=terms.callTerms;if(!call)throw new Error('Registered bond does not permit this call');
   validDate(e.exerciseDate!);validDate(e.paymentDate!);
   const days=(Date.parse(e.exerciseDate!)-Date.parse(e.effectiveDate))/day,w=call.windows.find(w=>w.startDate<=e.exerciseDate!&&e.exerciseDate!<=w.endDate);
   if(!w||call.recordPeriods.some(r=>e.exerciseDate!>r.recordDate&&e.exerciseDate!<=r.couponDate)||days<call.minimumNoticeDays||days>call.maximumNoticeDays||e.paymentDate!<e.exerciseDate!)throw new Error('Call outside registered price or notice window');
   amount(e.price,d(w.pricePer100),'call price');amount(e.registeredQuantity,held,'registered call units');
   const lots=[...p.lots].sort((a,b)=>a.acquiredDate.localeCompare(b.acquiredDate)||Buffer.compare(Buffer.from(a.id),Buffer.from(b.id)));
   const allocations=allocateMoney(q,lots.map(l=>d(l.quantity)));
   slices=ensureAvailable(p,book,lots.map((l,k)=>({lotId:l.id,quantity:allocations[k].toFixed()})).filter(r=>d(r.quantity).gt(0)),q);
   date=e.exerciseDate!;price=w.pricePer100;
 }else{
   const put=terms.putTerms;if(!put)throw new Error('Registered bond does not permit holder put');
   acceptance(e,put.noticeFrom,put.acceptanceCutoffAt);slices=ensureAvailable(p,book,e.electedLots!,q);date=put.exerciseDate;price=put.pricePer100;
 }
 const prior=[...reservedQuantities(book).values()].reduce((a,v)=>a.add(v),d());exactDenomination(i,q.add(prior),held);
 return {noticeId:id,eventId:e.id,...(e.acceptedAt?{acceptedAt:e.acceptedAt}:{}),sourceRef:e.sourceRef!,type:e.type==='BOND_CALL_NOTICE'?'ISSUER_CALL':'HOLDER_PUT',status:'OPEN',date:e.effectiveDate,recordedAt:e.recordedAt,
   exerciseDate:date,...(e.paymentDate?{paymentDate:e.paymentDate}:{}),pricePer100:price,originalQuantity:q.toFixed(),quantity:q.toFixed(),originalSelections:slices.map(s=>({...s})),selections:slices,changes:[]};
}
function withdraw(i:Instrument,p:Position,e:AccountingEvent,n:BondOptionNotice,book:BondOptionsState){
 const put=i.nominalDebtTerms!.putTerms,q=positive(e.quantity,'withdrawn quantity');
 if(!put||n.type!=='HOLDER_PUT'||n.status!=='OPEN')throw new Error('No open holder election to withdraw');
 acceptance(e,n.date,put.withdrawalCutoffAt);if(Date.parse(e.acceptedAt!)<Date.parse(n.acceptedAt!))throw new Error('Withdrawal precedes holder election');
 const reductions=planDisposal(p,q,'SPECIFIC',e.electedLots),map=new Map(n.selections.map(s=>[s.lotId,d(s.quantity)]));
 for(const r of reductions){const old=map.get(r.lot.id);if(!old||r.quantity.gt(old))throw new Error('Withdrawal exceeds elected lot');map.set(r.lot.id,old.sub(r.quantity))}
 const left=d(n.quantity).sub(q);exactDenomination(i,left,d(p.quantity));
 const allReserved=[...reservedQuantities(book).values()].reduce((a,v)=>a.add(v),d());
 exactDenomination(i,allReserved.sub(q),d(p.quantity));
 n.selections=[...map].filter(([,x])=>x.gt(0)).map(([lotId,x])=>({lotId,quantity:x.toFixed()}));n.quantity=left.toFixed();if(left.isZero())n.status='WITHDRAWN';
 n.changes.push({eventId:e.id,date:e.effectiveDate,sourceRef:e.sourceRef!,kind:'WITHDRAW',quantity:q.toFixed()});
}

/** Release precisely the elected physical cohorts; persist interest and clean consideration separately. */
export function disposeBondSlices(s:PortfolioState,p:Position,i:Instrument,e:AccountingEvent,selected:LotSelection[],
  method:'ISSUER_CALL'|'HOLDER_PUT'|'PHYSICAL_CONVERSION',clean:Money,accrued:Money,post:Post){
 const q=positive(e.quantity,'effective units'),pieces=planDisposal(p,q,'SPECIFIC',selected),weights=pieces.map(v=>v.quantity);
 const proceeds=allocateMoney(clean,weights),interest=allocateMoney(accrued,weights);
 const sales:LotDisposal[]=[],income:LotIncome[]=[];let realized=d(),earned=d(),recovered=d();
 for(const [k,a] of pieces.entries()){
   const l=a.lot,profit=proceeds[k].sub(a.cost),gain=interest[k].sub(a.accruedCost);
   const recognition=!interest[k].isZero()||!a.accruedCost.isZero()?JSON.stringify([e.id,l.id,'interest']):undefined;
   sales.push({...(recognition?{interestRecognitionId:recognition}:{}),id:JSON.stringify([e.id,l.id]),portfolioId:s.portfolioId,instrumentId:i.id,lotId:l.id,buyEventId:l.id,saleEventId:e.id,acquiredDate:l.acquiredDate,disposedDate:e.effectiveDate,
     sourceRef:e.sourceRef,noticeId:e.noticeId,claimId:e.claimId,...(e.certificateId?{certificateId:e.certificateId,shareClaimId:e.shareClaimId,cashClaimId:e.cashClaimId}:{}),method,quantity:a.quantity.toFixed(),affectedUnits:a.quantity.toFixed(),retiredPrincipal:a.quantity.mul(i.faceValue!).toFixed(),
     originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:l.originalAccruedCost!,originalAcquisitionFees:l.acquisitionFees!,
     cost:a.cost.toFixed(),proceeds:proceeds[k].toFixed(),accruedCost:a.accruedCost.toFixed(),accruedProceeds:interest[k].toFixed(),realizedPnl:profit.toFixed(),fees:'0',earnedInterest:gain.toFixed(),acquisitionFees:a.acquisitionFees.toFixed()});
   if(recognition)income.push({interestRecognitionId:recognition,id:recognition,portfolioId:s.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:e.effectiveDate,type:'BOND_DISPOSAL_INTEREST',
     quantity:a.quantity.toFixed(),grossAmount:interest[k].toFixed(),recoveredAccrued:a.accruedCost.toFixed(),earnedIncome:gain.toFixed()});
   post('investments',a.cost.neg(),l.id);post('realized_pnl',profit.neg(),l.id);post('purchased_accrued_interest',a.accruedCost.neg(),l.id);post('income',gain.neg(),l.id);
   l.quantity=checked(d(l.quantity).sub(a.quantity));l.cost=l.localCost=checked(d(l.cost).sub(a.cost));
   l.accruedCost=l.localAccruedCost=checked(d(l.accruedCost).sub(a.accruedCost));l.remainingAcquisitionFees=l.localRemainingAcquisitionFees=checked(d(l.remainingAcquisitionFees!).sub(a.acquisitionFees));
   l.income=l.localIncome=checked(d(l.income).add(gain));realized=realized.add(profit);earned=earned.add(gain);recovered=recovered.add(a.accruedCost);
 }
 p.lots=p.lots.filter(l=>d(l.quantity).gt(0));p.quantity=checked(d(p.quantity).sub(q));p.realizedPnl=p.localRealizedPnl=checked(d(p.realizedPnl).add(realized));p.income=p.localIncome=checked(d(p.income).add(earned));
 return {sales,income,realized,earned,recovered};
}

export function planBondOption(s:PortfolioState,i:Instrument,e:AccountingEvent,post:Post,retain:boolean){
 if(!i.nominalDebtTerms?.callTerms&&!i.nominalDebtTerms?.putTerms)throw new Error('Confirmed call or put agreement required');
 knownKeys(e,[...common,...fields[e.type]]);requireId(e.sourceRef);
 const orig=s.positions.get(i.id);
 if(!orig?.nominalDebt)throw new Error('Missing holder bond position');
 const p:Position={...orig,lots:orig.lots.map(l=>({...l})),paidCouponDates:orig.paidCouponDates?.slice()};
 const book:BondOptionsState=structuredClone(orig.bondOptions??{notices:[],claims:[]});
 p.bondOptions=book;const date=e.effectiveDate;
 assertNoExpiredNotice(p,date,false);assertBondCouponHistory(i,p,date,false);
 let cash=d(s.cash),receivable=d(s.receivable),realized=d(s.realizedPnl),income=d(s.income),purchased=d(s.purchasedAccrued);
 const sales:LotDisposal[]=[],incomes:LotIncome[]=[];
 function newClaim(kind:BondOptionClaim['type'],principal:Money,interest:Money,source:{noticeId?:string;registerId?:string}){
   const id=requireId(e.claimId);if(book.claims.some(c=>c.claimId===id))throw new Error('Duplicate option cash claim');
   validDate(e.paymentDate!);if(e.paymentDate!<date)throw new Error('Claim payment precedes effective date');
   const gross=principal.add(interest);
   book.claims.push({claimId:id,issueEventId:e.id,sourceRef:e.sourceRef!,type:kind,date,paymentDate:e.paymentDate!,...source,principal:principal.toFixed(),interest:interest.toFixed(),amount:gross.toFixed(),outstanding:gross.toFixed(),status:'OPEN'});
   receivable=receivable.add(gross);post(kind==='REGISTERED_COUPON'?'registered_coupon_receivable':'bond_option_receivable',gross);
 }
 if(e.type==='BOND_CALL_NOTICE'||e.type==='BOND_PUT_NOTICE')book.notices.push(makeNotice(i,p,e,book));
 else if(e.type==='BOND_PUT_REGISTER')entitlement(i,p,e,book);
 else if(e.type==='BOND_REGISTERED_COUPON_DUE'){
   const reg=book.register,put=i.nominalDebtTerms!.putTerms;
   if(!put||date!==put.exerciseDate||!reg||reg.registerId!==e.registerId||reg.claimId)throw new Error('Missing or duplicate registered coupon');
   const gross=cents(d(bondCouponAmount(i,reg.registeredQuantity,date)));amount(e.amount,gross,'registered coupon cash');
   const amounts=allocateMoney(gross,reg.lots.map(l=>d(l.quantity)));
   for(const [k,v] of reg.lots.entries()){
     const l=p.lots.find(l=>l.id===v.lotId)!;
     const recovery=d(v.purchasedAccrued),gain=amounts[k].sub(recovery);
     purchased=purchased.sub(recovery);income=income.add(gain);p.income=p.localIncome=checked(d(p.income).add(gain));
     l.income=l.localIncome=checked(d(l.income).add(gain));l.accruedCost=l.localAccruedCost='0';
     incomes.push({id:JSON.stringify([e.id,l.id]),portfolioId:s.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:date,type:'COUPON',
       quantity:v.quantity,grossAmount:amounts[k].toFixed(),recoveredAccrued:recovery.toFixed(),earnedIncome:gain.toFixed()});
     post('purchased_accrued_interest',recovery.neg(),l.id);post('income',gain.neg(),l.id);
   }
   reg.claimId=requireId(e.claimId);reg.dueEventId=e.id;(p.paidCouponDates??=[]).push(date);newClaim('REGISTERED_COUPON',d(),gross,{registerId:reg.registerId});
 }else if(e.type==='BOND_OPTION_CASH_PAYMENT'){
   const claim=book.claims.find(c=>c.claimId===e.claimId);
   if(!claim||claim.status!=='OPEN'||claim.paymentDate!==date)throw new Error('Unpayable option cash claim');
   const value=d(claim.outstanding);amount(e.amount,value,'full option cash settlement');cash=cash.add(value);receivable=receivable.sub(value);
   post('cash',value);post(claim.type==='REGISTERED_COUPON'?'registered_coupon_receivable':'bond_option_receivable',value.neg());
   claim.status='PAID';claim.outstanding='0';claim.paymentEventId=e.id;claim.paymentSourceRef=e.sourceRef;
 }else{
   const n=book.notices.find(n=>n.noticeId===e.noticeId);if(!n)throw new Error('Unknown confirmed option notice');
   if(e.type==='BOND_PUT_WITHDRAW')withdraw(i,p,e,n,book);
   else{
     if(n.status!=='OPEN'||n.exerciseDate!==date||n.paymentDate&&n.paymentDate!==e.paymentDate||n.type==='HOLDER_PUT'&&!book.register?.claimId)throw new Error('Exercise requires effective notice and registered coupon');
     assertBondCouponHistory(i,p,date,true);
     const q=d(n.quantity),principal=cents(q.mul(i.faceValue!).mul(n.pricePer100).div(100)),ai=cents(d(bondModule.accruedInterest(i,n.quantity,date)));
     amount(e.quantity,q,'exercised quantity');amount(e.confirmedCleanAmount,principal,'redemption principal');amount(e.confirmedAccruedAmount,ai,'redemption interest');
     exactDenomination(i,q,d(p.quantity));
     const r=disposeBondSlices(s,p,i,e,n.selections,n.type,principal,ai,post);sales.push(...r.sales);incomes.push(...r.income);realized=realized.add(r.realized);income=income.add(r.earned);purchased=purchased.sub(r.recovered);
     newClaim(n.type==='ISSUER_CALL'?'CALL_CONSIDERATION':'PUT_CONSIDERATION',principal,ai,{noticeId:n.noticeId});
     n.status='EXERCISED';n.changes.push({eventId:e.id,date,sourceRef:e.sourceRef!,kind:'EXERCISE',quantity:n.quantity});
   }
 }
 const next={cash:checked(cash),receivable:checked(receivable),realizedPnl:checked(realized),income:checked(income),purchasedAccrued:checked(purchased)};
 return ()=>{Object.assign(s,next);s.positions.set(i.id,p);if(retain){s.disposals!.push(...sales);s.lotIncome!.push(...incomes)}};
}
