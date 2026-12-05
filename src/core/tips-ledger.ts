import {D,positive,assertLedgerAmount} from './money.js';
import {allocateMoney,planDisposal} from './lots.js';
import {rebasePool,pooledSaleCost} from './pooling.js';
import {assertBondCouponHistory,couponSchedule} from '../instruments/bond.js';
import {requireNextTipsDay,requireTipsDay,tipsCash,tipsConfirmed,tipsFactor,tipsLedger,tipsValue} from './tips.js';
import type {AccountingEvent,BasisAdjustment,DisposalMethod,Instrument,Lot,LotDisposal,LotIncome,PortfolioState,Position} from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string)=>void;
const d=(x:string|number=0)=>new D(x);
const common=['id','portfolioId','effectiveDate','recordedAt','type','instrumentId','supersedes'];
const trade=['quantity','price','fee','settlementDate','confirmedCleanAmount','confirmedAccruedAmount','confirmedInvoiceAmount'];
const fields:Record<string,string[]>={TIPS_INDEX:['factorDate','referenceCpi','indexRatio','sourceRef','sourceRetrievedAt'],BUY:trade,SELL:[...trade,'disposalMethod','lotSelections'],COUPON:['amount'],BOND_REDEEM:['amount']};
export function planTips(s:PortfolioState,i:Instrument,e:AccountingEvent,books:Iterable<PortfolioState>,defaultMethod:DisposalMethod,pooled:boolean,post:Post,retain:boolean){
  const allowed=fields[e.type];
  if(!allowed||Object.keys(e).some(k=>!common.includes(k)&&!allowed.includes(k)))throw new Error('Unsupported indexed Treasury event or cash terms');
  const prior=s.positions.get(i.id);
  const p:Position=prior?{...prior,lots:prior.lots.map(l=>({...l,tipsLot:{...l.tipsLot!}})),tips:{...prior.tips!,factors:[...prior.tips!.factors]}}:
    {instrumentId:i.id,lots:[],quantity:'0',income:'0',realizedPnl:'0',tips:{factors:[]}};
  const t=p.tips!,date=e.effectiveDate,quantity=d(p.quantity);
  const sales:LotDisposal[]=[],adjustments:BasisAdjustment[]=[],incomes:LotIncome[]=[];
  let cash=d(s.cash),earned=d(0),realized=d(0),fees=d(0),purchased=d(s.purchasedAccrued);
  const base=(l:Lot)=>({portfolioId:s.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:date,quantity:l.quantity});
  function adjust(l:Lot,change:Money,reason:BasisAdjustment['reason']){
    const old=d(l.cost),v=tipsLedger(old.add(change));if(v.lt(0))throw new Error('Negative indexed clean carrying basis');
    l.cost=v.toFixed();l.adjustedBasis=true;post('investments',change,l.id);
    adjustments.push({...base(l),id:JSON.stringify([e.id,l.id,reason]),reason,oldCost:old.toFixed(),newCost:l.cost,adjustment:change.toFixed()});
  }
  function recognition(l:Lot,type:LotIncome['type'],actual:Money,recovery:Money,theory=actual){
    const gain=actual.sub(recovery);earned=earned.add(gain);l.income=tipsLedger(d(l.income).add(gain)).toFixed();
    incomes.push({...base(l),id:JSON.stringify([e.id,l.id,type]),type,grossAmount:actual.toFixed(),recoveredAccrued:recovery.toFixed(),earnedIncome:gain.toFixed(),theoreticalGross:theory.toFixed(),cashRounding:actual.sub(theory).toFixed()});
  }
  function principalChange(total:Money,kind:'TIPS_INDEX'|'TIPS_MATURITY_FLOOR'){
    const parts=allocateMoney(tipsLedger(total),p.lots.map(l=>d(l.quantity)));
    for(const [n,l] of p.lots.entries()){
      const a=parts[n],isIndex=kind==='TIPS_INDEX',key=isIndex?'indexIncome':'floorIncome';adjust(l,a,kind);
      l.tipsLot![key]=tipsLedger(d(l.tipsLot![key]).add(a)).toFixed();recognition(l,kind,a,d());
      post(isIndex?'inflation_income':'floor_income',a.neg(),l.id);
    }
  }
  function pool(reason:BasisAdjustment['reason'],target?:Money){
    if(!pooled)return;
    for(const r of rebasePool(p.lots,target)){
      const move=d(r.newCost).sub(r.oldCost);if(!move.isZero())adjust(r.lot,move,reason);
    }
  }
  if(e.type==='TIPS_INDEX'){
    requireNextTipsDay(p,date);assertBondCouponHistory(i,p,date);const f=tipsFactor(i,e,books),previous=t.lastFactor;
    if(previous&&quantity.gt(0))principalChange(quantity.mul(i.faceValue!).mul(d(f.indexRatio).sub(previous.indexRatio)),'TIPS_INDEX');
    t.factors.push(f);t.lastFactor=f;
  }else{
    const ratio=d(requireTipsDay(p,date).indexRatio);
    if(t.redemptionId)throw new Error('Indexed Treasury already redeemed');
    const redemption=e.type==='BOND_REDEEM',coupon=e.type==='COUPON';
    if(coupon||redemption){
      if(!quantity.gt(0)||!couponSchedule(i).slice(1).includes(date))throw new Error('Coupon or redemption outside held Treasury schedule');
      assertBondCouponHistory(i,p,date,false);
    }else{
      if(date<i.issueDate!||date>=i.maturityDate!||e.settlementDate!==undefined&&e.settlementDate!==date)throw new Error('Indexed Treasury requires immediate settlement in its trade window');
      assertBondCouponHistory(i,p,date,true);
    }
    if(coupon){
      if(p.paidCouponDates?.includes(date)||p.lots.some(l=>l.acquiredDate===date))throw new Error('Duplicate coupon or missing prior-close Treasury holdings');
      const raw=tipsLedger(quantity.mul(i.faceValue!).mul(ratio).mul(i.couponRate!).div(2)),actual=tipsCash(raw);
      tipsConfirmed(e.amount,actual,'coupon cash');cash=cash.add(actual);post('cash',actual);
      const weights=p.lots.map(l=>d(l.quantity)),gross=allocateMoney(raw,weights),received=allocateMoney(actual,weights);
      for(const [n,l] of p.lots.entries()){
        const recovery=d(l.accruedCost),theory=gross[n],amount=received[n];recognition(l,'COUPON',amount,recovery,theory);
        post('coupon_rounding',theory.sub(amount),l.id);post('purchased_accrued',recovery.neg(),l.id);post('coupon_income',recovery.sub(theory),l.id);
        purchased=purchased.sub(recovery);l.accruedCost='0';
      }
      p.paidCouponDates=[...(p.paidCouponDates??[]),date];
    }else{
      const q=redemption?quantity:positive(e.quantity,'transaction quantity');
      const fee=positive(e.fee??'0','fee',true);if(!fee.eq(tipsCash(fee)))throw new Error('Fee must be in USD cents');
      const v=tipsValue(i,q,ratio,date,redemption?d(100):positive(e.price,'real clean price',true));
      let clean=tipsCash(v.market),ai=tipsCash(v.accrued),principal=tipsLedger(v.principal);
      if(redemption){
        if(date!==i.maturityDate||!p.paidCouponDates?.includes(date))throw new Error('Final indexed coupon must precede maturity redemption');
        const face=q.mul(i.faceValue!),floor=tipsLedger(face.mul(D.max(0,d(1).sub(ratio))));principal=tipsLedger(face.mul(D.max(ratio,1)));clean=tipsCash(principal);ai=d();
        tipsConfirmed(e.amount,clean,'redemption principal cash');principalChange(floor,'TIPS_MATURITY_FLOOR');t.redemptionId=e.id;
      }else{
        tipsConfirmed(e.confirmedCleanAmount,clean,'indexed clean cash');tipsConfirmed(e.confirmedAccruedAmount,ai,'indexed accrued cash');
        tipsConfirmed(e.confirmedInvoiceAmount,clean.add(ai).add(e.type==='BUY'?fee:fee.neg()),'indexed invoice');
      }
      if(e.type==='BUY'){
        const invoice=clean.add(ai).add(fee);if(cash.lt(invoice))throw new Error('Insufficient cash for immediate Treasury purchase');
        cash=cash.sub(invoice);fees=fee;purchased=purchased.add(ai);
        p.quantity=tipsLedger(quantity.add(q)).toFixed();p.lots.push({id:e.id,quantity:q.toFixed(),originalQuantity:q.toFixed(),acquiredDate:date,cost:clean.toFixed(),originalCost:clean.toFixed(),
          accruedCost:ai.toFixed(),originalAccruedCost:ai.toFixed(),acquisitionFees:fee.toFixed(),remainingAcquisitionFees:fee.toFixed(),income:'0',adjustedBasis:true,tipsLot:{purchaseRatio:ratio.toFixed(),indexIncome:'0',floorIncome:'0'}});
        post('investments',clean,e.id);post('purchased_accrued',ai,e.id);post('fees',fee);post('cash',invoice.neg());pool('POOLED_AVERAGE_PURCHASE');
      }else{
        if(q.gt(quantity)||pooled&&(e.disposalMethod||e.lotSelections))throw new Error('Invalid Treasury sale quantity or pooled lot override');
        const method=redemption?'FIFO':pooled?'FIFO':(e.disposalMethod??defaultMethod);
        const a=planDisposal(p,q,method,e.lotSelections),w=a.map(v=>v.quantity);
        const amounts=allocateMoney(clean,w),rec=allocateMoney(ai,w),saleFees=allocateMoney(fee,w),theory=redemption?allocateMoney(principal,w):amounts;
        const poolCost=pooled?d(pooledSaleCost(p.lots,q.toFixed())):undefined;
        const target=poolCost?p.lots.reduce((s,l)=>s.add(l.cost),d()).sub(poolCost):undefined;
        const costs=poolCost?allocateMoney(poolCost,w):a.map(v=>v.cost);
        if(target!==undefined){
          const sold=new Map(a.map((v,n)=>[v.lot.id,{quantity:v.quantity,cost:costs[n]}]));
          const remaining=p.lots.map(l=>d(l.quantity).sub(sold.get(l.id)?.quantity??0));
          const weights=remaining.filter(q=>q.gt(0)),residual=weights.length?allocateMoney(target,weights):[];let next=0;
          for(const [n,l] of p.lots.entries()){
            const after=remaining[n].isZero()?d():residual[next++],before=after.add(sold.get(l.id)?.cost??0),change=before.sub(l.cost);
            if(!change.isZero())adjust(l,change,'POOLED_AVERAGE_DISPOSAL');
          }
        }
        if(redemption)post('realized',principal.sub(clean));
        for(const [n,v] of a.entries()){
          const l=v.lot,cost=costs[n],gain=amounts[n].sub(cost),interest=rec[n].sub(v.accruedCost);
          sales.push({...base(l),id:JSON.stringify([e.id,l.id]),buyEventId:l.id,saleEventId:e.id,acquiredDate:l.acquiredDate,disposedDate:date,method:redemption?'MATURITY':pooled?'POOLED_AVERAGE':method,
            quantity:v.quantity.toFixed(),originalQuantity:l.originalQuantity!,originalCost:l.originalCost!,originalAccruedCost:l.originalAccruedCost!,originalAcquisitionFees:l.acquisitionFees!,
            cost:cost.toFixed(),proceeds:amounts[n].toFixed(),accruedCost:v.accruedCost.toFixed(),accruedProceeds:rec[n].toFixed(),realizedPnl:gain.toFixed(),fees:saleFees[n].toFixed(),acquisitionFees:v.acquisitionFees.toFixed(),earnedInterest:interest.toFixed(),
            theoreticalPrincipalProceeds:theory[n].toFixed(),principalCashRounding:amounts[n].sub(theory[n]).toFixed()});
          realized=realized.add(gain);earned=earned.add(interest);purchased=purchased.sub(v.accruedCost);
          post('investments',cost.neg(),l.id);post('purchased_accrued',v.accruedCost.neg(),l.id);post('realized',cost.sub(theory[n]),l.id);post('coupon_income',interest.neg(),l.id);
          l.quantity=d(l.quantity).sub(v.quantity).toFixed();l.cost=d(l.cost).sub(cost).toFixed();l.accruedCost=d(l.accruedCost).sub(v.accruedCost).toFixed();l.remainingAcquisitionFees=d(l.remainingAcquisitionFees).sub(v.acquisitionFees).toFixed();
        }
        p.lots=p.lots.filter(l=>d(l.quantity).gt(0));p.quantity=quantity.sub(q).toFixed();
        const receipt=clean.add(ai).sub(fee);cash=cash.add(receipt);fees=fee;post('cash',receipt);post('fees',fee);
      }
    }
  }
  if(cash.lt(0))throw new Error('Insufficient settled USD cash');
  const balances={cash:cash.toFixed(),income:d(s.income).add(earned).toFixed(),realizedPnl:d(s.realizedPnl).add(realized).toFixed(),fees:d(s.fees).add(fees).toFixed(),purchasedAccrued:purchased.toFixed()};
  for(const v of Object.values(balances))assertLedgerAmount(d(v));
  p.income=tipsLedger(d(p.income).add(earned)).toFixed();p.realizedPnl=tipsLedger(d(p.realizedPnl).add(realized)).toFixed();
  return ()=>{s.positions.set(i.id,p);Object.assign(s,balances);if(retain){s.lotIncome!.push(...incomes);s.disposals!.push(...sales);s.basisAdjustments!.push(...adjustments);}};
}
