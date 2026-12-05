import { ActionBook, checked, confirmed, localInvoice, n, round, spot, whole, type Money, type Post } from './action-book.js';
import { actionTerms } from './action-terms.js';
import type { ActionTerms, CashClaim } from './action-terms.js';
import { reorganize } from './action-reorganization.js';
import { allocateMoney, planDisposal } from './lots.js';
import { positive, validDate } from './money.js';
import type { AccountingEvent, AssetClass, DisposalMethod, Instrument, InstrumentModule, Lot, PortfolioState } from './types.js';

const registerUsers=new Set(['SPLIT','SPINOFF','MIXED_MERGER','RIGHTS_ISSUE','INCOME_DECLARE']);
const targetKinds=new Set(['SPINOFF','MIXED_MERGER','RIGHTS_ISSUE','RIGHTS_EXERCISE','BASIC_CONFIRM','OVERSUB_CONFIRM']);
const referenceKinds=new Set([...registerUsers,'INCOME_PAY','TAX_RECOVERY','FUND_CONFIRM','BASIC_CONFIRM','OVERSUB_CONFIRM']);
function locked(s:PortfolioState,id:string,date:string){
  return [...s.securityRegisters?.values()??[]].some(r=>r.instrumentId===id&&(!r.deliveredBy||date<r.exDate));
}
export { locked as isSecurityRegisterLocked };
function unsettled(s:PortfolioState,id:string){
  return [...s.pendingTrades.values()].some(t=>t.instrumentId===id);
}
export function checkSecurityEvent(s:PortfolioState,e:AccountingEvent,i:Instrument|undefined,all:Map<string,Instrument>){
  if(e.type!=='SECURITY_ACTION'){
    if(e.action!==undefined||e.targetInstrumentId&&all.get(e.targetInstrumentId)?.securityCashPolicy)throw Error('Explicit security action required');
    if(i?.rightsTerms)throw Error('Secondary rights transactions unsupported for this offer');
    if(i?.securityCashPolicy&&(!['BUY','SELL','DIVIDEND','FUND_DISTRIBUTION','FUND_DISTRIBUTION_PAYMENT'].includes(e.type)||
       locked(s,i.id,e.effectiveDate)))throw Error('Unsupported or locked security action');
    return;
  }
  if(!i?.securityCashPolicy)throw Error('Explicit security cash profile required');
  const t=actionTerms.parse(e.action),k=t.kind;
  const allowed=new Set(['id','portfolioId','type','instrumentId','effectiveDate','recordedAt','action','supersedes']);
  if(k!=='REGISTER')allowed.add('fxRate');
  if(targetKinds.has(k))allowed.add('targetInstrumentId');
  if(referenceKinds.has(k))allowed.add('declarationId');
  if(['PARTIAL_TENDER','FULL_TENDER','FUND_REDEEM','RIGHTS_EXERCISE','BASIC_REQUEST'].includes(k)){allowed.add('disposalMethod');allowed.add('lotSelections');}
  if(Object.entries(e).some(([key,v])=>v!==undefined&&!allowed.has(key)))throw Error('Unexpected security action field');
  if(referenceKinds.has(k)&&!e.declarationId)throw Error('Missing action reference');
  const target=targetKinds.has(k)?all.get(e.targetInstrumentId??''):undefined;
  if(targetKinds.has(k)&&(!target?.securityCashPolicy||target.id===i.id))throw Error('Invalid action target');
  if(target&&(locked(s,target.id,e.effectiveDate)||unsettled(s,target.id)))throw Error('Target has locked or unsettled ownership');
  if([i.id,...target?[target.id]:[]].some(id=>n(s.encumbered?.get(id)).gt(0)))throw Error('Pledged securities unsupported for this profile');
  const involved=new Set([i.id,target?.id]);
  const financing=s.financing;
  if(financing&&(financing.custody.some(c=>involved.has(c.instrumentId)&&
      (n(c.ownedLoaned).gt(0)||n(c.ownedPledged).gt(0)||n(c.borrowedCustody).gt(0)||n(c.deliveredShort).gt(0)))||
      financing.collateral.some(c=>c.assetKind==='SECURITY'&&involved.has(c.instrumentIdOrCurrency)&&n(c.quantityOrLocalCash).gt(0))))
    throw Error('Security action requires unencumbered ownership without financing exposure');
  if(i.rightsTerms&&!['RIGHTS_EXERCISE','RIGHTS_EXPIRE','BASIC_REQUEST','BASIC_CONFIRM','OVERSUB_REQUEST','OVERSUB_CONFIRM'].includes(k))throw Error('Unsupported rights action');
  if(i.rightsTerms&&k!=='BASIC_CONFIRM'&&[...s.cashClaims?.values()??[]].some(c=>c.kind==='BASIC_REQUEST'&&c.instrumentId===i.id&&!c.closeEventId))
    throw Error('Rights reserved for outstanding basic exercise');
  if(!registerUsers.has(k)&&locked(s,i.id,e.effectiveDate))throw Error('Source register locked');
}
function claimById(b:ActionBook,i:Instrument,kind:CashClaim['kind']){
  const c=b.s.cashClaims!.get(b.e.declarationId!);
  if(!c||c.instrumentId!==i.id||c.kind!==kind||c.closeEventId)throw Error('Unmatched open cash claim');
  return c;
}
function openClaims(b:ActionBook,i:Instrument,kind:CashClaim['kind']){
  const rows=[...b.s.cashClaims!.values()].filter(c=>c.kind===kind&&c.instrumentId===i.id&&!c.closeEventId&&c.parentClaimId===b.e.declarationId);
  if(!rows.length)throw Error('Missing open entitlement claims');return rows;
}
function claimFX(b:ActionBook,i:Instrument,c:CashClaim,settled:Money,rate:Money){
  b.close(c);
  const fx=settled.sub(c.bookAmount);
  b.s.cashClaims!.set(c.id,{...b.s.cashClaims!.get(c.id)!,settledBaseAmount:checked(settled),settledDate:b.e.effectiveDate,claimFxRealized:checked(fx)});
  b.gain(i,fx,n(),rate,c.sourceLotId);
}
function declaredIncome(b:ActionBook,i:Instrument,t:Extract<ActionTerms,{kind:'INCOME_DECLARE'}>,rate:Money){
  const p=b.pos(i),lots=p.lots,weights=lots.map(l=>n(l.quantity));
  const gross=localInvoice(n(p.quantity).mul(positive(t.grossPerShare,'gross per share')),i),base=round(gross.mul(rate));
  if(gross.isZero()||!lots.length)throw Error('Zero declared gross');
  validDate(t.payDate);if(t.payDate<b.e.effectiveDate)throw Error('Income payable before declaration');
  b.add('income',base);p.income=checked(n(p.income).add(base));p.localIncome=checked(n(p.localIncome).add(gross));
  const bases=allocateMoney(base,weights),locals=allocateMoney(gross,weights);
  for(const [k,l] of lots.entries()){
    const id=JSON.stringify([b.e.id,l.id]);
    const c:CashClaim={id,kind:'GROSS_INCOME',parentClaimId:b.e.id,instrumentId:i.id,currency:i.currency,sourceLotId:l.id,
      acquisitionId:l.acquisitionId??l.id,sourceAcquiredDate:l.sourceAcquiredDate??l.acquiredDate,acquiredDate:l.acquiredDate,quantity:l.quantity,localAmount:checked(locals[k]),bookAmount:checked(bases[k]),
      effectiveDate:b.e.effectiveDate,payDate:t.payDate};
    b.claim(c);b.postLot(i,'gross_income',bases[k].neg(),l.id);
    l.income=checked(n(l.income).add(bases[k]));l.localIncome=checked(n(l.localIncome).add(locals[k]));
    if(b.retain)b.s.lotIncome!.push(Object.freeze({id,portfolioId:b.e.portfolioId,instrumentId:i.id,lotId:l.id,eventId:b.e.id,
      effectiveDate:b.e.effectiveDate,type:i.assetClass==='fund'?'FUND_ORDINARY':'DIVIDEND',quantity:l.quantity,grossAmount:bases[k].toFixed(),
      recoveredAccrued:'0',earnedIncome:bases[k].toFixed(),currency:i.currency,baseCurrency:'USD',fxRate:rate.toFixed(),
      localGrossAmount:locals[k].toFixed(),localRecoveredAccrued:'0',localEarnedIncome:locals[k].toFixed()}));
  }
}
function settleIncome(b:ActionBook,i:Instrument,t:Extract<ActionTerms,{kind:'INCOME_PAY'|'TAX_RECOVERY'}>,rate:Money){
  const tax=t.kind==='TAX_RECOVERY',rows=openClaims(b,i,tax?'RECOVERABLE_TAX':'GROSS_INCOME');
  const locals=rows.map(c=>n(c.localAmount)),gross=locals.reduce((a,c)=>a.add(c),n());
  const supplied=confirmed(tax?t.amount:t.grossAmount,i,true);
  if(!supplied.eq(gross)||!tax&&rows.some(c=>c.payDate!==b.e.effectiveDate))throw Error('Incorrect payment confirmation');
  const withheld=tax?n():confirmed(t.withheld,i,true);
  if(withheld.gt(gross))throw Error('Withholding exceeds gross income');
  const net=gross.sub(withheld),netBase=round(net.mul(rate)),taxBase=round(withheld.mul(rate));
  b.cash(i,net,rate,true);
  const taxShares=allocateMoney(withheld,locals),taxBook=allocateMoney(taxBase,locals),netBook=allocateMoney(netBase,locals);
  for(const [k,c] of rows.entries()){
    claimFX(b,i,c,netBook[k].add(taxBook[k]),rate);
    if(t.kind==='INCOME_PAY'){
      b.s.cashClaims!.set(c.id,{...b.s.cashClaims!.get(c.id)!,withholdingTreatment:t.treatment,localNetCash:checked(locals[k].sub(taxShares[k])),baseNetCash:checked(netBook[k]),localWithheld:checked(taxShares[k]),baseWithheld:checked(taxBook[k])});
      if(taxShares[k].isZero()&&taxBook[k].isZero())continue;
      if(t.treatment==='RECOVERABLE_TAX'){
        b.claim({...c,id:JSON.stringify([b.e.id,c.id]),kind:'RECOVERABLE_TAX',parentClaimId:b.e.id,
          localAmount:checked(taxShares[k]),bookAmount:checked(taxBook[k]),payDate:undefined,effectiveDate:b.e.effectiveDate});
      }else{const p=b.pos(i);p.withholdingExpense=checked(n(p.withholdingExpense).add(taxBook[k]));b.add('fees',taxBook[k]);b.add('withholdingExpense',taxBook[k]);b.postLot(i,'withholding_expense',taxBook[k],c.sourceLotId);}
    }
  }
}
function allocateIssued(b:ActionBook,target:Instrument,total:Money,price:Money,rate:Money,parents:{lot:Lot;weight:Money}[]){
  const weights=parents.map(p=>p.weight),q=allocateMoney(total,weights);
  const local=allocateMoney(price,q),base=allocateMoney(round(price.mul(rate)),q);
  for(const [k,parent] of parents.entries()){
    if(q[k].isZero())continue;
    b.lot(target,JSON.stringify([b.e.id,parent.lot.id]),q[k],base[k],local[k],rate,b.e.effectiveDate,parent.lot);
  }
  b.rebase(target);
}
function rightsIssue(b:ActionBook,i:Instrument,target:Instrument,t:Extract<ActionTerms,{kind:'RIGHTS_ISSUE'}>,rate:Money){
  const terms=target.rightsTerms,p=b.pos(i);
  if(!terms||terms.parentInstrumentId!==i.id||terms.expiryDate<b.e.effectiveDate||b.s.rightsIssued?.has(target.id)||
    !n(p.quantity).isInteger())throw Error('Invalid rights issuance');
  const entitlement=n(p.quantity).mul(positive(t.rightsPerUnit,'rights per existing share'));
  const total=t.rounding==='FLOOR_UNITS'?entitlement.floor():entitlement.div(terms.rightsPerShare).ceil().mul(terms.rightsPerShare);
  if(total.lte(0))throw Error('No issued rights');
  allocateIssued(b,target,total,n(),rate,p.lots.map(lot=>({lot,weight:n(lot.quantity)})));
  b.s.rightsIssued=new Set(b.s.rightsIssued).add(target.id);
  b.s.rightsOwners=new Map(b.s.rightsOwners).set(target.id,b.pos(target).lots.map(l=>Object.freeze({...l})));
}
function rightsEvent(b:ActionBook,i:Instrument,target:Instrument|undefined,t:Extract<ActionTerms,{kind:'RIGHTS_EXERCISE'|'RIGHTS_EXPIRE'|'BASIC_REQUEST'|'BASIC_CONFIRM'|'OVERSUB_REQUEST'|'OVERSUB_CONFIRM'}>,rate:Money){
  const terms=i.rightsTerms,p=b.pos(i),date=b.e.effectiveDate;
  if(!terms||!b.s.rightsIssued?.has(i.id)||target&&terms.parentInstrumentId!==target.id)throw Error('Action requires matching issued offer');
  const per=n(terms.rightsPerShare);
  if(t.kind==='RIGHTS_EXPIRE'){
    if(date!==terms.expiryDate||n(p.quantity).isZero())throw Error('Expiry requires remaining rights on expiry date');
    b.sale(i,n(p.quantity),n(),undefined,true);return;
  }
  if(t.kind!=='OVERSUB_CONFIRM'&&date>terms.expiryDate)throw Error('Rights expired');
  if(t.kind==='BASIC_REQUEST'){
    const shares=whole(t.shares),quantity=shares.mul(per),deposit=confirmed(t.deposit,i);
    if(b.pooled(i.id)&&(b.e.disposalMethod||b.e.lotSelections))throw Error('Pooled-average is a book policy');
    const selected=planDisposal(p,quantity,b.pooled(i.id)?'FIFO':b.e.disposalMethod??b.method,b.e.lotSelections);
    b.s.basicReservations=new Map(b.s.basicReservations).set(b.e.id,selected.map(a=>Object.freeze({lotId:a.lot.id,quantity:a.quantity.toFixed()})));
    b.cash(i,deposit,rate,false);
    b.claim({id:b.e.id,kind:'BASIC_REQUEST',instrumentId:i.id,currency:i.currency,quantity:checked(shares),effectiveDate:date,
      localAmount:checked(deposit),bookAmount:checked(round(deposit.mul(rate)))});
  }else if(t.kind==='BASIC_CONFIRM'){
    const c=claimById(b,i,'BASIC_REQUEST'),q=n(c.quantity!),take=q.mul(per),used=localInvoice(q.mul(positive(t.price,'confirmed subscription price')),i);
    const reserved=b.s.basicReservations!.get(c.id)!,allocations=planDisposal(p,take,'SPECIFIC',[...reserved]);
    const parents=allocations.map(a=>({lot:{...a.lot},weight:a.quantity})),refund=n(c.localAmount).sub(used);
    if(refund.lt(0)||used.isZero())throw Error('Invalid basic subscription confirmation');
    b.sale(i,take,n(),undefined,false,b.pooled(i.id)?undefined:[...reserved]);
    claimFX(b,i,c,round(used.mul(rate)).add(round(refund.mul(rate))),rate);
    b.cash(i,refund,rate,true);allocateIssued(b,target!,q,used,rate,parents);
    b.s.rightsExercised=new Set(b.s.rightsExercised).add(i.id);
  }else if(t.kind==='RIGHTS_EXERCISE'){
    const units=whole(t.shares),take=units.mul(per),cash=localInvoice(units.mul(positive(t.price,'subscription price')),i);
    if(take.gt(p.quantity)||cash.isZero())throw Error('Invalid exercise');
    const allocations=planDisposal(p,take,b.pooled(i.id)?'FIFO':b.e.disposalMethod??b.method,b.e.lotSelections);
    const parents=allocations.map(a=>({lot:{...a.lot},weight:a.quantity}));
    b.sale(i,take,n());b.cash(i,cash,rate,false);allocateIssued(b,target!,units,cash,rate,parents);
    b.s.rightsExercised=new Set(b.s.rightsExercised).add(i.id);
  }else if(t.kind==='OVERSUB_REQUEST'){
    if(n(p.quantity).gte(per)||!b.s.rightsExercised?.has(i.id)||b.s.oversubRequests?.has(i.id))throw Error('Oversubscription requires completed basic exercise and unique request');
    const amount=confirmed(t.deposit,i);b.cash(i,amount,rate,false);
    b.claim({id:b.e.id,kind:'OVERSUB_REQUEST',instrumentId:i.id,currency:i.currency,quantity:whole(t.requestedShares).toFixed(),
      effectiveDate:date,localAmount:checked(amount),bookAmount:checked(round(amount.mul(rate)))});
    b.s.oversubRequests=new Set(b.s.oversubRequests).add(i.id);
  }else{
    const c=claimById(b,i,'OVERSUB_REQUEST'),units=whole(t.shares,true);
    if(units.gt(c.quantity!))throw Error('Allotment exceeds requested shares');
    const used=localInvoice(units.mul(positive(t.price,'confirmed subscription price')),i),refund=n(c.localAmount).sub(used);
    if(refund.lt(0)||!units.isZero()&&used.isZero())throw Error('Invalid confirmed allotment');
    claimFX(b,i,c,round(used.mul(rate)).add(round(refund.mul(rate))),rate);
    b.cash(i,refund,rate,true);
    if(!units.isZero())allocateIssued(b,target!,units,used,rate,b.s.rightsOwners!.get(i.id)!.map(lot=>({lot,weight:n(lot.quantity)})));
  }
}
export function planSecurityAction(s:PortfolioState,e:AccountingEvent,i:Instrument,instruments:Map<string,Instrument>,modules:Map<AssetClass,InstrumentModule>,
  pooled:(id:string)=>boolean,method:DisposalMethod,post:Post,retain:boolean,states:Map<string,PortfolioState>){
  const t=e.action!,b=new ActionBook(s,e,instruments,modules,pooled,method,post,retain,states);
  const target=e.targetInstrumentId?instruments.get(e.targetInstrumentId):undefined,date=e.effectiveDate,p=b.pos(i);
  if(t.kind==='REGISTER'){
    validDate(t.exDate);validDate(t.deliveryDate);
    if(date>t.exDate||date>t.deliveryDate||!positive(t.registeredQuantity,'registered units').eq(p.quantity)||unsettled(s,i.id))
      throw Error('Register requires confirmed settled ownership at cutoff');
    b.s.securityRegisters!.set(e.id,{id:e.id,instrumentId:i.id,recordDate:date,exDate:t.exDate,deliveryDate:t.deliveryDate});
    return b.commit();
  }
  if(registerUsers.has(t.kind)){
    const r=b.s.securityRegisters!.get(e.declarationId!);
    if(!r||r.instrumentId!==i.id||r.deliveredBy||r.deliveryDate!==date||unsettled(s,i.id))throw Error('Invalid or consumed register');
    b.s.securityRegisters!.set(r.id,{...r,deliveredBy:e.id});
  }
  const rate=spot(i,e.fxRate);
  switch(t.kind){
    case 'SPLIT':case 'SPINOFF':case 'MIXED_MERGER':reorganize(b,t,i,target??i);break;
    case 'RIGHTS_ISSUE':rightsIssue(b,i,target!,t,rate);break;
    case 'RIGHTS_EXERCISE':case 'RIGHTS_EXPIRE':case 'BASIC_REQUEST':case 'BASIC_CONFIRM':case 'OVERSUB_REQUEST':case 'OVERSUB_CONFIRM':rightsEvent(b,i,target,t,rate);break;
    case 'INCOME_DECLARE':declaredIncome(b,i,t,rate);break;
    case 'INCOME_PAY':case 'TAX_RECOVERY':settleIncome(b,i,t,rate);break;
    case 'FUND_DEPOSIT':{
      if(i.assetClass!=='fund')throw Error('Fund subscription requires fund');
      const cash=confirmed(t.amount,i);b.cash(i,cash,rate,false);
      b.claim({id:e.id,kind:'FUND_DEPOSIT',instrumentId:i.id,currency:i.currency,localAmount:checked(cash),bookAmount:checked(round(cash.mul(rate))),effectiveDate:date});break;
    }
    case 'FUND_CONFIRM':{
      const c=claimById(b,i,'FUND_DEPOSIT'),q=positive(t.units,'confirmed fund units'),used=localInvoice(q.mul(positive(t.nav,'confirmed NAV')),i);
      if(used.gt(c.localAmount)||used.isZero())throw Error('Invalid fund issuance confirmation');
      const refund=n(c.localAmount).sub(used),cost=round(used.mul(rate));claimFX(b,i,c,cost.add(round(refund.mul(rate))),rate);
      const lot=b.lot(i,e.id,q,cost,used,rate,date);lot.sourceLotId=c.id;lot.acquisitionId=e.id;lot.sourceAcquiredDate=c.effectiveDate;
      b.cash(i,refund,rate,true);b.rebase(i);break;
    }
    case 'FUND_REDEEM':case 'FULL_TENDER':case 'PARTIAL_TENDER':{
      const q=positive(t.kind==='FULL_TENDER'?p.quantity:t.quantity,'confirmed disposal quantity');
      if(i.assetClass!==(t.kind==='FUND_REDEEM'?'fund':'equity')||t.kind==='PARTIAL_TENDER'&&q.gte(p.quantity))throw Error('Invalid confirmed disposal');
      b.sale(i,q,positive(t.price,'confirmed disposal price'),t.fee);break;
    }
  }
  return b.commit();
}
