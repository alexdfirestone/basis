import type { Decimal } from 'decimal.js';
import { D, assertLedgerAmount, decimal } from './money.js';

/** CME normal USD variation; each extended per-contract price rounds before subtraction. */
export function futuresMoney(price: Decimal, factor: Decimal): Decimal {
  if (!factor.isPositive() || factor.isZero()) throw new Error('Expected positive futures multiplier');
  return price.mul(factor).toDecimalPlaces(2,D.ROUND_HALF_UP);
}

export function contractCount(value: string, signed = false): Decimal {
  const q=decimal(value,'contract quantity');
  if (!q.isInteger() || q.isZero() || (!signed && q.lt(0))) throw new Error('Expected whole contract quantity');
  return q;
}

export interface FuturesLotV1 {
  id:string; instrument:string; opened:string; lineage:string[]; quantity:string;
  anchor:string; entry:string; cumulativeVariation:string;
}

export function futuresVariation(lot:FuturesLotV1, mark:Decimal, factor:Decimal, signedQuantity=decimal(lot.quantity)):Decimal {
  const amount=futuresMoney(mark,factor).minus(futuresMoney(decimal(lot.anchor),factor)).mul(signedQuantity);
  assertLedgerAmount(amount,'variation');
  return amount;
}

export function futuresAttribution(lot:FuturesLotV1,factor:Decimal) {
  const remaining=futuresMoney(decimal(lot.anchor),factor).minus(futuresMoney(decimal(lot.entry),factor)).mul(lot.quantity);
  return {remaining:remaining.toFixed(),closed:decimal(lot.cumulativeVariation).minus(remaining).toFixed()};
}

export interface TreasuryDeliveryTerms {
  conversionFactor:string; face:string; couponRate:string; frequency:number;
  accruedDays:number; periodDays:number; accruedPer1000Places:number;
}

export function treasuryInvoice(terms:TreasuryDeliveryTerms,intentionPrice:Decimal,factor:Decimal) {
  const {frequency,accruedDays,periodDays,accruedPer1000Places}=terms;
  if(!Number.isSafeInteger(frequency)||frequency<=0||!Number.isSafeInteger(periodDays)||periodDays<=0||
      !Number.isSafeInteger(accruedDays)||accruedDays<0||accruedDays>periodDays||accruedPer1000Places!==5)
    throw new Error('Invalid Treasury delivery accrual period');
  const face=decimal(terms.face),conversion=decimal(terms.conversionFactor),rate=decimal(terms.couponRate);
  if(face.lte(0)||conversion.lte(0)||rate.lt(0)||intentionPrice.lt(0)||factor.lte(0))
    throw new Error('Invalid Treasury delivery terms');
  const clean=intentionPrice.mul(factor).mul(conversion).toDecimalPlaces(2,D.ROUND_HALF_UP);
  const accruedPer1000=rate.mul(1000).mul(accruedDays).div(frequency*periodDays).toDecimalPlaces(accruedPer1000Places,D.ROUND_HALF_UP);
  const accrued=accruedPer1000.mul(face).div(1000).toDecimalPlaces(2,D.ROUND_HALF_UP);
  assertLedgerAmount(clean);assertLedgerAmount(accrued);
  return {clean,accrued};
}

import type {ListedInstruction,ListedTerms} from './listed-schema.js';
import type {ListedPosting} from './listed-position.js';

export function applyListedFuture(tx:ListedPosting,terms:Extract<ListedTerms,{profile:'CME_NORMAL_USD_V1'}>,e:ListedInstruction) {
  const factor=decimal(terms.priceFactor),s=tx.state;
  const open=(id:string,instrument:string,quantity:string,price:string,lineage:string[]=[])=>{
    if(terms.contractMonths&&!terms.contractMonths.includes(instrument))throw new Error('Unknown contract month');
    const qty=contractCount(quantity,true);
    if([...s.lots.values()].some(l=>l.instrument===instrument && l.kind==='future' && decimal(l.quantity).cmp(0)!==qty.cmp(0)))
      throw new Error('Reverse a futures position by explicit close and open');
    tx.add(id,instrument,'future',qty,new D(0),lineage);
    s.futures.set(id,{id,instrument,quantity:qty.toFixed(),anchor:price,entry:price,cumulativeVariation:'0',opened:tx.date,lineage});
    s.marks.set(instrument,price);
  };
  const variation=(id:string,instrument:string,price:string,reason?:string,contracts?:string)=>{
    const lot=tx.lot(id,'future'),history=s.futures.get(id)!;
    if(lot.instrument!==instrument)throw new Error('Selected futures contract mismatch');
    const signed=contracts? contractCount(contracts).mul(decimal(lot.quantity).cmp(0)) : decimal(lot.quantity);
    const cash=futuresVariation(history,decimal(price),factor,signed);
    tx.post('cash',cash);tx.post('variationPnl',cash.neg());
    tx.eventVariation.set(id,cash.toFixed());
    history.cumulativeVariation=decimal(history.cumulativeVariation).plus(cash).toFixed();
    if(reason){tx.close(lot,signed,new D(0),cash,reason);history.quantity=lot.quantity;}
    else history.anchor=price;
    s.marks.set(instrument,price);
  };
  switch(e.op){
    case 'margin':tx.post('cash',decimal(e.amount).neg());tx.post('restrictedCash',decimal(e.amount));break;
    case 'openFuture':open(e.lot,e.instrument,e.signedContracts,e.price);s.marks.set(e.instrument,e.closingMark??e.price);tx.fee(e.fee);break;
    case 'settleFuture':{
      const lots=[...s.lots.values()].filter(l=>l.kind==='future'&&l.instrument===e.instrument);
      if(!lots.length)throw new Error('No open lots for futures settlement');
      for(const l of lots)variation(l.id,e.instrument,e.price);
      break;
    }
    case 'closeFuture':variation(e.lot,e.instrument,e.price,'FUTURES_CLOSE',e.contracts);s.marks.set(e.instrument,e.closingMark??e.price);tx.fee(e.fee);break;
    case 'cashTerminateFuture':variation(e.lot,e.instrument,e.price,'CASH_TERMINATION');tx.fee(e.fee);break;
    case 'rollFuture':
      if(e.old===e.new)throw new Error('Distinct roll contract months required');
      for(const lot of e.closeLots)variation(lot,e.old,e.closePrice,'ROLL_CLOSE');
      tx.fee(e.closeFee);open(e.lot,e.new,e.signedContracts,e.openPrice,[...e.closeLots]);tx.fee(e.openFee);break;
    case 'buyBond':case 'sellDeliveredBond':case 'deliverTreasury':{
      const t=terms.treasury;
      if(!t)throw new Error('Treasury delivery terms required');
      if(e.op==='buyBond'){
        const qty=decimal(e.face),clean=qty.mul(e.cleanPrice).div(100),accrued=decimal(e.accrued);
        tx.add(e.lot,t.bond,'bond',qty,clean);tx.lot(e.lot,'bond').purchasedAccrued=accrued.toFixed();
        tx.post('cash',clean.plus(accrued).neg());tx.post('securityBasis',clean);tx.post('purchasedAccrued',accrued);
        s.marks.set(t.bond,e.cleanPrice);break;
      }
      if(e.op==='sellDeliveredBond'){
        const l=tx.lot(e.lot,'bond'),qty=decimal(e.face),clean=qty.mul(e.cleanPrice).div(100);
        if(!qty.eq(l.quantity))throw new Error('Named full delivered bond sale required');
        const accrued=decimal(e.accrued),carried=decimal(l.purchasedAccrued??'0'),basis=decimal(l.basis);
        tx.post('cash',clean.plus(accrued));tx.post('securityBasis',basis.neg());tx.post('purchasedAccrued',carried.neg());
        tx.post('income',accrued.minus(carried).neg());
        tx.post('securityPnl',tx.close(l,qty,basis,clean,'SALE_CLEAN',{origin:l.lineage[0]}).neg());tx.fee(e.fee);
        s.marks.set(t.bond,e.cleanPrice);break;
      }
      const l=tx.lot(e.futureLot,'future'),q=decimal(l.quantity);
      if(!q.abs().eq(1))throw new Error('Single-contract Treasury delivery required');
      const {clean,accrued}=treasuryInvoice(t,decimal(e.intentionSettlementPrice),factor);
      variation(l.id,l.instrument,e.intentionSettlementPrice,'PHYSICAL_FUTURE');
      tx.post('cash',clean.plus(accrued).mul(q.neg()));tx.post('purchasedAccrued',accrued.mul(q));
      if(q.gt(0)){
        tx.add(e.bondLot,t.bond,'bond',decimal(t.face),clean,[l.id]);
        tx.lot(e.bondLot,'bond').purchasedAccrued=accrued.toFixed();tx.post('securityBasis',clean);
      }else{
        const bond=tx.lot(e.bondLot,'bond'),basis=decimal(bond.basis);
        if(!decimal(bond.quantity).eq(t.face)||!accrued.eq(bond.purchasedAccrued??'0'))throw new Error('Covered named face and accrued required');
        tx.post('securityBasis',basis.neg());
        tx.post('securityPnl',tx.close(bond,decimal(t.face),basis,clean,'COVERED_TREASURY_DELIVERY',{derivativeLot:l.id}).neg());
      }
      s.marks.set(t.bond,e.cleanBondMark);tx.fee(e.fee);break;
    }
    default:throw new Error('Unsupported normal futures instruction '+e.op);
  }
}
