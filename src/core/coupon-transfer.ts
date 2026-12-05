import {D, assertLedgerAmount, decimal, positive, validDate} from './money.js';
import {invoice,markRate} from './security-currency.js';
import {securityEventRate} from './coupon-events.js';
import {checkCouponPhase} from './coupon-entitlement.js';
import {currencyBook} from './term-contracts.js';
import type {AccountingEvent,BondTransfer,CouponCarryRecord,Instrument,LotIncome,PortfolioState,Position,ReportRow} from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string)=>void;
const money=(value:Money)=>{assertLedgerAmount(value,'bond transfer balance');return value.toFixed()};
function identifier(value:string|undefined){if(!value?.trim()||value!==value.trim())throw new Error('Missing transfer/account evidence');return value}
function match(value:string|undefined,expected:Money,label:string){
  if(!decimal(value??'',label).eq(expected))throw new Error('Incorrect '+label);
}

export function openBondTransfer(state:PortfolioState,p:Position,e:AccountingEvent,i:Instrument,clean:Money,accrued:Money,fee:Money,fx:Money):BondTransfer{
  const t=i.couponEntitlement!,q=positive(e.quantity,'quantity'),buy=e.type==='BUY';
  validDate(e.settlementDate??'');
  const own=identifier(e.registeredAccountId),counterparty=identifier(e.counterpartyAccountId);
  if(t.profile!=='SETTLED_REGISTER_GROSS_PASS_THROUGH_V1'||own===counterparty||p.bondTransfer||p.couponState?.registerEventId||
     e.effectiveDate<t.periodStart||e.settlementDate!>t.exDate||[...state.pendingTrades.values()].some(t=>t.instrumentId===i.id)||
     !new D(p.quantity).eq(buy?0:q))throw new Error('Linked cum trade requires one isolated settled account and matching opening position');
  return {tradeId:e.id,transferId:identifier(e.transferId),registeredAccountId:own,counterpartyAccountId:counterparty,side:buy?'BUY':'SELL',
    quantity:q.toFixed(),clean:money(clean),accrued:money(accrued),fee:money(fee),tradeFx:fx.toFixed(),tradeDate:e.effectiveDate,settlementDate:e.settlementDate!,
    delivered:'0',deliveries:[]};
}

export function planBondTransferEvent(state:PortfolioState,e:AccountingEvent,i:Instrument,instruments:Map<string,Instrument>,post:Post,retain:boolean,states:Map<string,PortfolioState>){
  const old=state.positions.get(i.id),previous=old?.bondTransfer,t=i.couponEntitlement;
  if(!old||!previous||t?.profile!=='SETTLED_REGISTER_GROSS_PASS_THROUGH_V1')throw new Error('Unknown linked bond transfer');
  const tr={...previous},p:Position={...old,bondTransfer:tr,couponState:{...old.couponState},lots:old.lots.map(l=>({...l}))};
  const phase=p.couponState!,q=new D(tr.quantity),delivered=new D(tr.delivered),buy=tr.side==='BUY';
  const round=(n:Money)=>invoice(n,i.currency,t.cashPolicy);
  const fx=e.type==='BOND_REGISTER'?new D(1):securityEventRate(i.currency,e),base=(n:Money)=>n.mul(fx).toDecimalPlaces(18);
  const cash=currencyBook(state,instruments,post);
  let receivable=new D(state.receivable),payable=new D(state.payable),gain=new D(0),income=new D(state.income),adjustment=new D(state.signedAccrualAdjustment??0);
  let pendingCommit=()=>{},incomeRow:LotIncome|undefined,carryRecord:CouponCarryRecord|undefined;
  checkCouponPhase(i,p,e.effectiveDate,false);
  if(e.type!=='BOND_REGISTER'&&e.type!=='BOND_ISSUER_PAYMENT'&&e.transferId!==tr.transferId)throw new Error('Wrong transfer identity');
  if(e.type==='BOND_DELIVERY'){
    if(e.tradeId!==tr.tradeId||e.effectiveDate<tr.settlementDate||e.effectiveDate<=t.exDate&&tr.registerEventId)throw new Error('Invalid DVP date or trade after cutoff register');
    if(e.effectiveDate===t.detachDate||e.effectiveDate===t.periodEnd)checkCouponPhase(i,p,e.effectiveDate,true);
    const pending=state.pendingTrades.get(tr.tradeId),part=positive(e.quantity,'delivered quantity'),next=delivered.add(part);
    if(!pending||next.gt(q))throw new Error('Delivery exceeds open trade');
    const allocation=(amount:string,at:Money)=>round(new D(amount).mul(at).div(q));
    const fraction=(amount:string)=>allocation(amount,next).sub(allocation(amount,delivered));
    const clean=fraction(tr.clean),accrued=fraction(tr.accrued),fee=fraction(tr.fee),cashAmount=clean.add(accrued).add(buy?fee:fee.neg());
    match(e.confirmedCleanAmount,clean,'DVP clean');match(e.confirmedAccruedAmount,accrued,'DVP accrued');match(e.confirmedInvoiceAmount,cashAmount,'DVP cash');
    if(cashAmount.lt(0))throw new Error('Negative DVP amount');
    const bookAt=(at:Money)=>[tr.clean,tr.accrued,tr.fee].map(v=>allocation(v,at).mul(tr.tradeFx).toDecimalPlaces(18));
    const boundary=(at:Money)=>{const [c,a,f]=bookAt(at);return c.add(a).add(buy?f:f.neg())};
    const released=boundary(next).sub(boundary(delivered)),spot=base(cashAmount);
    const remaining=money(new D(pending.amount).sub(released)),localRemaining=money(new D(pending.localAmount!).sub(cashAmount));
    if(released.lt(0)||new D(remaining).lt(0)||new D(localRemaining).lt(0))throw new Error('DVP exceeds remaining cash obligation');
    if(next.eq(q)&&(remaining!=='0'||localRemaining!=='0'))throw new Error('DVP leaves residual obligation');
    gain=buy?released.sub(spot):spot.sub(released);
    cash.move(i.currency,cashAmount,spot,!buy);
    if(buy)payable=payable.sub(released);else receivable=receivable.sub(released);
    post(buy?'trade_payable':'trade_receivable',buy?released:released.neg());post('realized_settlement_fx',gain.neg());
    tr.delivered=next.toFixed();tr.deliveries=[...tr.deliveries,{eventId:e.id,date:e.effectiveDate,quantity:part.toFixed(),clean:clean.toFixed(),
      accrued:accrued.toFixed(),fee:fee.toFixed(),cash:cashAmount.toFixed(),bookReleased:released.toFixed(),fx:fx.toFixed()}];
    pendingCommit=()=>{if(next.eq(q))state.pendingTrades.delete(tr.tradeId);else state.pendingTrades.set(tr.tradeId,{...pending,amount:remaining,localAmount:localRemaining})};
  }else if(e.type==='BOND_REGISTER'){
    const registered=buy?delivered:q.sub(delivered);
    if(e.registeredAccountId!==tr.registeredAccountId||e.effectiveDate!==t.exDate||tr.registerEventId||e.fxRate!==undefined)throw new Error('Invalid linked register');
    match(e.registeredQuantity,registered,'account register quantity');
    tr.registerEventId=phase.registerEventId=e.id;tr.registeredQuantity=phase.registeredQuantity=registered.toFixed();
  }else if(e.type==='BOND_DUE_BILL_FIX'){
    if(!tr.registerEventId||e.registerEventId!==tr.registerEventId||e.effectiveDate!==t.detachDate||tr.fixEventId)throw new Error('Invalid register reference or fixing date');
    const other=identifier(e.counterpartyRegisterEventId);if(other===tr.registerEventId)throw new Error('Counterparty register evidence must be distinct');
    validDate(e.dueDate??'');if(e.dueDate!<t.paymentDate)throw new Error('Due bill precedes scheduled issuer payment');
    const own=new D(tr.registeredQuantity!),opposite=q.sub(own);match(e.counterpartyRegisteredQuantity,opposite,'counterparty register quantity');
    const issuer=round(own.mul(t.couponPerUnit)),due=round((buy?opposite:own).mul(t.couponPerUnit));
    match(e.confirmedGrossAmount,due,'registered passthrough amount');
    const issuerBook=base(issuer),dueBook=base(due);
    Object.assign(tr,{fixEventId:e.id,fixFx:fx.toFixed(),counterpartyRegisterEventId:other,counterpartyRegisteredQuantity:opposite.toFixed(),
      dueDate:e.dueDate,issuerFace:issuer.toFixed(),dueFace:due.toFixed(),issuerBook:money(issuerBook),dueBook:money(dueBook),
      issuerStatus:issuer.isZero()?'NO_CASH_DUE':'OPEN',dueStatus:due.isZero()?'NO_CASH_DUE':'OPEN'});
    phase.detachEventId=e.id;receivable=receivable.add(issuerBook);
    post('issuer_coupon_receivable',issuerBook);
    if(buy){
      receivable=receivable.add(dueBook);post('due_bill_receivable',dueBook);
      const l=p.lots.find(l=>l.id===tr.tradeId);
      if(!l||!new D(l.quantity).eq(q))throw new Error('Linked buyer economic lot no longer intact');
      const theoretical=q.mul(t.couponPerUnit).toDecimalPlaces(18),carrying=base(theoretical);
      const rounding=issuer.add(due).sub(theoretical),roundingBase=issuerBook.add(dueBook).sub(carrying);
      const prior=l.signedAccrualCarry!,priorLocal=l.localSignedAccrualCarry!;
      l.signedAccrualCarry=money(new D(prior).sub(carrying));l.localSignedAccrualCarry=money(new D(priorLocal).sub(theoretical));
      adjustment=adjustment.sub(carrying);post('signed_accrual_carrying',carrying.neg(),l.id);
      p.localIncome=money(new D(p.localIncome??0).add(rounding));p.income=money(new D(p.income).add(roundingBase));
      l.income=money(new D(l.income??0).add(roundingBase));l.localIncome=money(new D(l.localIncome??0).add(rounding));
      income=income.add(roundingBase);post('issuer_coupon_rounding_income',roundingBase.neg(),l.id);
      if(retain){
        carryRecord={id:JSON.stringify([e.id,l.id]),portfolioId:state.portfolioId,instrumentId:i.id,lotId:l.id,eventId:e.id,date:e.effectiveDate,
          reason:'DETACH',quantity:l.quantity,currency:i.currency,previousSignedAccrualCarry:prior,nextSignedAccrualCarry:l.signedAccrualCarry,
          localPreviousSignedAccrualCarry:priorLocal,localNextSignedAccrualCarry:l.localSignedAccrualCarry};
        if(!rounding.isZero()||!roundingBase.isZero())incomeRow={id:JSON.stringify([e.id,l.id,'COUPON_ROUNDING']),portfolioId:state.portfolioId,
          instrumentId:i.id,lotId:l.id,eventId:e.id,effectiveDate:e.effectiveDate,type:'COUPON_ROUNDING',quantity:l.quantity,currency:i.currency,baseCurrency:'USD',
          fxRate:fx.toFixed(),grossAmount:'0',localGrossAmount:'0',recoveredAccrued:'0',localRecoveredAccrued:'0',earnedIncome:roundingBase.toFixed(),localEarnedIncome:rounding.toFixed(),accruedFxRealized:'0'};
      }
    }else {
      payable=payable.add(dueBook);post('due_bill_payable',dueBook.neg());
    }
  }else{
    checkCouponPhase(i,p,e.effectiveDate,true);
    const issuer=e.type==='BOND_ISSUER_PAYMENT';
    if(!tr.fixEventId||(issuer?tr.issuerStatus:tr.dueStatus)!=='OPEN'||e.effectiveDate<(issuer?t.paymentDate:tr.dueDate!)||
      !issuer&&(e.fixEventId!==tr.fixEventId||!buy&&tr.issuerStatus!=='PAID'))throw new Error('Linked cash requires an eligible open obligation and source evidence');
    const face=new D(issuer?tr.issuerFace!:tr.dueFace!),book=new D(issuer?tr.issuerBook!:tr.dueBook!);match(e.amount,face,'confirmed gross cash');
    const spot=base(face),receipt=issuer||buy;cash.move(i.currency,face,spot,receipt);
    gain=receipt?spot.sub(book):book.sub(spot);
    if(receipt)receivable=receivable.sub(book);else payable=payable.sub(book);
    post(issuer?'issuer_coupon_receivable':buy?'due_bill_receivable':'due_bill_payable',receipt?book.neg():book);
    post(issuer?'realized_coupon_claim_fx':'realized_due_bill_fx',gain.neg());
    if(issuer){tr.issuerStatus='PAID';tr.issuerPaymentId=e.id;tr.issuerPaymentDate=e.effectiveDate;tr.issuerPaymentFx=fx.toFixed();tr.issuerRealizedFx=gain.toFixed();phase.paymentEventId=e.id}
    else{tr.dueStatus='PAID';tr.duePaymentId=e.id;tr.duePaymentDate=e.effectiveDate;tr.duePaymentFx=fx.toFixed();tr.dueRealizedFx=gain.toFixed()}
  }
  const changes={receivable:money(receivable),payable:money(payable),income:money(income),signedAccrualAdjustment:money(adjustment)};
  verifyTransferBooks(states,state.portfolioId,i.id,t.exDate,tr);
  const commitCash=cash.commitPlan(gain);
  return ()=>{commitCash();Object.assign(state,changes);state.positions.set(i.id,p);pendingCommit();
    if(carryRecord)state.couponCarryRecords=[...(state.couponCarryRecords??[]),carryRecord];if(incomeRow)state.lotIncome!.push(Object.freeze(incomeRow))};
}

export function bondTransferValuation(state:PortfolioState,instruments:Map<string,Instrument>,prices:Record<string,string>){
  const rows:NonNullable<ReportRow['bondTransfers']>=[];let receivable=new D(0),payable=new D(0);
  for(const p of state.positions.values()){
    const tr=p.bondTransfer;if(!tr)continue;
    const currency=instruments.get(p.instrumentId)!.currency,issuer=tr.issuerStatus==='OPEN',due=tr.dueStatus==='OPEN';
    const fx=currency==='USD'||!issuer&&!due?new D(1):markRate(currency,prices);
    const issuerMarket=issuer?new D(tr.issuerFace!).mul(fx).toDecimalPlaces(18):new D(0);
    const dueMarket=due?new D(tr.dueFace!).mul(fx).toDecimalPlaces(18):new D(0);
    const issuerChange=issuerMarket.sub(issuer?tr.issuerBook!:0),dueChange=dueMarket.sub(due?tr.dueBook!:0);
    receivable=receivable.add(issuerChange);if(tr.side==='BUY')receivable=receivable.add(dueChange);else payable=payable.add(dueChange);
    rows.push({...tr,deliveries:tr.deliveries.map(d=>({...d})),currency,instrumentId:p.instrumentId,pendingQuantity:new D(tr.quantity).sub(tr.delivered).toFixed(),
      issuerMarket:issuerMarket.toFixed(),dueMarket:dueMarket.toFixed(),unrealizedFx:issuerChange.add(tr.side==='BUY'?dueChange:dueChange.neg()).toFixed()});
  }
  return {rows,receivable,payable,gain:receivable.sub(payable)};
}

/** A register account belongs to one linked route per security and cutoff.
 * A side with externally evidenced ownership need not have a local counterparty.
 * Compare cash-exclusive clean and accrued components: broker fees and the
 * local book's USD conversion need not match the counterparty's. */
export function verifyTransferBooks(states:Map<string,PortfolioState>,portfolioId:string,instrumentId:string,cutoff:string,tr:BondTransfer){
  for(const [otherId,state] of states){
    if(!state.hasBondTransfers)continue;
    for(const position of state.positions.values()){
      const other=position.bondTransfer;
      if(!other||otherId===portfolioId&&position.instrumentId===instrumentId)continue;
      const sameInstrument=position.instrumentId===instrumentId;
      const referenced=Boolean(tr.counterpartyRegisterEventId&&tr.counterpartyRegisterEventId===other.registerEventId||
        other.counterpartyRegisterEventId&&other.counterpartyRegisterEventId===tr.registerEventId);
      const overlap=tr.registeredAccountId===other.registeredAccountId||tr.registeredAccountId===other.counterpartyAccountId||
        tr.counterpartyAccountId===other.registeredAccountId||tr.counterpartyAccountId===other.counterpartyAccountId;
      if(!referenced&&tr.transferId!==other.transferId&&(!sameInstrument||!overlap))continue;
      if(!sameInstrument||tr.transferId!==other.transferId||tr.side===other.side||tr.registeredAccountId!==other.counterpartyAccountId||
        tr.counterpartyAccountId!==other.registeredAccountId)throw new Error('Contradictory register-account ownership or linked transfer');
      if(tr.quantity!==other.quantity||tr.tradeDate!==other.tradeDate||tr.settlementDate!==other.settlementDate||
        tr.clean!==other.clean||tr.accrued!==other.accrued)throw new Error('Contradictory mirrored trade terms');
      if(tr.registerEventId&&other.registerEventId&&!new D(tr.registeredQuantity!).add(other.registeredQuantity!).eq(tr.quantity))
        throw new Error('Contradictory mirrored custody at cutoff');
      if(tr.counterpartyRegisterEventId&&other.registerEventId&&tr.counterpartyRegisterEventId!==other.registerEventId||
        other.counterpartyRegisterEventId&&tr.registerEventId&&other.counterpartyRegisterEventId!==tr.registerEventId)
        throw new Error('Contradictory known counterparty register reference');
      if(tr.fixEventId&&other.fixEventId&&(tr.dueFace!==other.dueFace||tr.dueDate!==other.dueDate))
        throw new Error('Contradictory mirrored due-bill terms');
      if(tr.duePaymentDate&&other.duePaymentDate&&tr.duePaymentDate!==other.duePaymentDate)
        throw new Error('Contradictory mirrored remittance date');
      const complete=tr.delivered===tr.quantity&&other.delivered===other.quantity;
      if(complete||tr.registerEventId&&other.registerEventId){
        const signature=(row:BondTransfer)=>{
          const days=new Map<string,Money[]>();
          for(const d of row.deliveries){
            if(!complete&&d.date>cutoff)continue;
            const a=days.get(d.date)??[new D(0),new D(0),new D(0)];
            days.set(d.date,[a[0].add(d.quantity),a[1].add(d.clean),a[2].add(d.accrued)]);
          }
          return JSON.stringify([...days].sort(([a],[b])=>a.localeCompare(b)).map(([day,amounts])=>[day,...amounts.map(a=>a.toFixed())]));
        };
        if(signature(tr)!==signature(other))throw new Error('Contradictory cumulative mirrored DVP evidence');
      }
    }
  }
}
