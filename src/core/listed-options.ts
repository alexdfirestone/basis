import type { Decimal } from 'decimal.js';
import { D, assertLedgerAmount } from './money.js';

export type ListedOptionSide='CALL'|'PUT';
export function premiumCash(contracts:Decimal,price:Decimal,multiplier:Decimal):Decimal {
  if(price.lt(0)||multiplier.lte(0)) throw new Error('Invalid option premium or multiplier');
  const cash=contracts.mul(price).mul(multiplier).toDecimalPlaces(2,D.ROUND_HALF_UP);
  assertLedgerAmount(cash);
  return cash;
}

export function selectedPremium(basis:Decimal,open:Decimal,close:Decimal):Decimal {
  if(!close.isInteger()||close.lte(0)||close.gt(open.abs())) throw new Error('Invalid selected contract count');
  return close.eq(open.abs()) ? basis : basis.mul(close).div(open.abs()).toDecimalPlaces(18,D.ROUND_HALF_EVEN);
}

export function cashIntrinsic(type:ListedOptionSide,fixing:Decimal,strike:Decimal,multiplier:Decimal,signedContracts:Decimal):Decimal {
  const spread=type==='CALL' ? fixing.minus(strike) : strike.minus(fixing);
  return premiumCash(signedContracts,D.max(spread,0),multiplier);
}

/** Positive deliverable direction means receipt, negative means covered disposition. */
export function physicalTransfer(type:ListedOptionSide,signedContracts:Decimal,strike:Decimal,multiplier:Decimal,carrying:Decimal) {
  const direction=(type==='CALL'?1:-1)*signedContracts.cmp(0);
  const strikeMagnitude=signedContracts.abs().mul(strike).mul(multiplier);
  const strikeCash=strikeMagnitude.mul(-direction);
  const securityConsideration=strikeMagnitude.plus(carrying.mul(direction));
  assertLedgerAmount(securityConsideration);assertLedgerAmount(strikeCash);
  return {direction,strikeCash,securityConsideration};
}

export function allocateBasket(basis:Decimal,weights:Decimal[]):Decimal[] {
  if(!weights.length||weights.some(w=>w.lte(0))) throw new Error('Expected positive basket weights');
  const total=weights.reduce((a,b)=>a.plus(b),new D(0));
  let remaining=basis;
  return weights.map((weight,i)=>{
    if(i===weights.length-1) return remaining;
    const amount=basis.mul(weight).div(total).toDecimalPlaces(18,D.ROUND_HALF_EVEN);
    remaining=remaining.minus(amount);
    return amount;
  });
}

import { decimal } from './money.js';
import { contractCount } from './listed-futures.js';
import type { ListedInstruction,ListedTerms } from './listed-schema.js';
import type { ListedPosting } from './listed-position.js';

export function applyListedOption(tx:ListedPosting,t:Extract<ListedTerms,{profile:'PREMIUM_PAID_USD_V1'}>,e:ListedInstruction){
  const s=tx.state,k=decimal(t.strike),m=decimal(t.multiplier);
  switch(e.op){
    case 'openOption':{
      const q=contractCount(e.signedContracts,true);
      if(tx.date>t.expiry||[...s.lots.values()].some(l=>l.instrument===e.instrument&&l.kind==='option'&&decimal(l.quantity).cmp(0)!==q.cmp(0)))throw new Error('Invalid option direction or date');
      const basis=premiumCash(q,decimal(e.premium),m);
      tx.add(e.lot,e.instrument,'option',q,basis);tx.post('optionBasis',basis);tx.post('cash',basis.neg());tx.fee(e.fee);
      s.marks.set(e.instrument,e.premium);return;
    }
    case 'adjustDeliverable':
      if(t.delivery!=='DELAYED_ADJUSTED'||s.adjusted||!m.eq(e.strikeMultiplier)||e.symbolChangeDate<tx.date||
        ![...s.lots.values()].some(l=>l.kind==='option'&&l.instrument===e.instrument))throw new Error('Invalid adjustment or source contract');
      s.adjusted={source:e.source,instrument:e.instrument,shares:e.shares,symbol:e.symbol,symbolChangeDate:e.symbolChangeDate};
      s.marks.set(e.instrument,e.suppliedOptionMark);return;
    case 'determineCash':case 'payClaim':{
      const claim=s.claims.get(e.claim),lot=tx.lot(e.claim,'pending');
      if(!claim)throw new Error('Unknown claim');
      if(e.op==='determineCash'){
        if(claim.status!=='AWAITING_DETERMINATION')throw new Error('Claim already determined');
        const cash=decimal(e.cashPerContract).mul(decimal(lot.quantity).abs()).mul(claim.direction);
        claim.status='AWAITING_PAYMENT';claim.source=e.source;claim.shares='0';claim.determinedCash=cash.toFixed();
        claim.value=cash.plus(claim.fixedStrikeCash).toFixed();
      }else{
        if(claim.status!=='AWAITING_PAYMENT'||claim.value===null)throw new Error('Determination required');
        const cash=decimal(claim.value),basis=decimal(lot.basis);
        tx.post('cash',cash);tx.post('claimBasis',basis.neg());
        tx.post('optionPnl',tx.close(lot,decimal(lot.quantity),basis,cash,'CLAIM_SETTLEMENT',{origin:lot.lineage[0]}).neg());
        tx.fee(e.fee);s.claims.delete(e.claim);
      }
      return;
    }
  }
  if(!('contracts' in e)||!('lot' in e))throw new Error('Unsupported premium option instruction '+e.op);
  const lot=tx.lot(e.lot,'option'),qty=contractCount(e.contracts),side=decimal(lot.quantity).cmp(0),signed=qty.mul(side);
  const basis=selectedPremium(decimal(lot.basis),decimal(lot.quantity),qty);
  if(tx.date>t.expiry)throw new Error('Expired option');
  const exercise=e.op.startsWith('exercise'),assignment=e.op.startsWith('assign');
  if((exercise&&side<0)||(assignment&&side>0))throw new Error('Wrong holder or writer instruction');
  if((exercise||assignment)&&t.exerciseStyle==='EUROPEAN'&&tx.date!==t.expiry)throw new Error('European expiry-only exercise');
  tx.post('optionBasis',basis.neg());
  switch(e.op){
    case 'exerciseCash':case 'assignCash':case 'lapse':case 'closeOption':{
      let cash=new D(0),reason:string;
      if(e.op==='closeOption'){
        cash=premiumCash(signed,decimal(e.premium),m);reason='TRADE_CLOSE';s.marks.set(lot.instrument,e.premium);
      }else if(e.op==='lapse'){
        if(tx.date!==t.expiry||e.observed!==true)throw new Error('Explicit expiry lapse required');
        reason='OBSERVED_LAPSE';
      }else{
        if(t.delivery!=='CASH')throw new Error('Cash settlement unavailable');
        cash=cashIntrinsic(t.optionType,decimal(e.underlyingFixing),k,m,signed);reason=exercise?'CASH_EXERCISE':'CASH_ASSIGNMENT';
      }
      tx.post('cash',cash);tx.post('optionPnl',tx.close(lot,signed,basis,cash,reason).neg());break;
    }
    case 'exercisePending':case 'assignPending':{
      if(t.delivery!=='DELAYED_ADJUSTED'||s.adjusted?.instrument!==lot.instrument)throw new Error('Adjusted pending deliverable required');
      const {direction,strikeCash}=physicalTransfer(t.optionType,signed,k,m,basis);
      tx.close(lot,signed,basis,basis,'TRANSFER_TO_PENDING',{target:e.claim});
      tx.add(e.claim,'OCC-'+e.claim,'pending',signed,basis,[lot.id]);tx.post('claimBasis',basis);
      s.claims.set(e.claim,{status:'AWAITING_DETERMINATION',shares:qty.mul(s.adjusted.shares).mul(direction).toFixed(),
        fixedStrikeCash:strikeCash.toFixed(),determinedCash:null,source:s.adjusted.source,direction,
        ...(e.suppliedBasketValue!==null?{estimateSource:e.estimateSource??tx.id}:{}),
        value:e.suppliedBasketValue===null?null:qty.mul(e.suppliedBasketValue).mul(direction).plus(strikeCash).toFixed()});break;
    }
    case 'exercisePhysical':case 'assignPhysical':case 'exerciseBasket':{
      if(!t.deliverable?.length)throw new Error('Explicit deliverable required');
      const {direction,strikeCash,securityConsideration}=physicalTransfer(t.optionType,signed,k,m,basis);
      const securities=t.deliverable.filter(l=>'instrument' in l),cashLegs=t.deliverable.filter(l=>'currency' in l);
      tx.post('cash',strikeCash);
      if(e.op==='exerciseBasket'){
        if(t.delivery!=='ADJUSTED_PHYSICAL'||direction!==1||e.receiveLots.length!==securities.length||!securities.length)throw new Error('All named basket receipts required');
        let residual=securityConsideration;
        for(const leg of cashLegs)for(const amount of [leg.fixedCash,leg.cashInLieu]){
          const cash=qty.mul(amount);tx.post('cash',cash);residual=residual.minus(cash);
        }
        if(residual.lt(0))throw new Error('Negative basket security basis');
        const allocations=allocateBasket(residual,securities.map(l=>decimal(l.basisWeight??'')));
        tx.close(lot,signed,basis,basis,'PHYSICAL_PREMIUM_TRANSFER',{targets:[...e.receiveLots]});
        securities.forEach((leg,i)=>{
          if(!Object.hasOwn(e.securityMarks,leg.instrument))throw new Error('Missing basket security mark');
          tx.add(e.receiveLots[i],leg.instrument,'security',qty.mul(leg.units),allocations[i],[lot.id]);
          tx.post('securityBasis',allocations[i]);s.marks.set(leg.instrument,e.securityMarks[leg.instrument]);
        });
      }else{
        if(t.delivery!=='PHYSICAL'||securities.length!==1||cashLegs.length)throw new Error('Simple physical deliverable required');
        const leg=securities[0],units=qty.mul(leg.units);
        tx.close(lot,signed,basis,basis,'PHYSICAL_PREMIUM_TRANSFER',{target:e.underlyingLot});
        if(direction===1){tx.add(e.underlyingLot,leg.instrument,'security',units,securityConsideration,[lot.id]);tx.post('securityBasis',securityConsideration);}
        else{
          const covered=tx.lot(e.underlyingLot,'security');
          if(covered.instrument!==leg.instrument||units.gt(covered.quantity))throw new Error('Insufficient named covered position');
          const released=units.eq(covered.quantity)?decimal(covered.basis):units.mul(covered.basis).div(covered.quantity).toDecimalPlaces(18,D.ROUND_HALF_EVEN);
          tx.post('securityBasis',released.neg());tx.post('securityPnl',tx.close(covered,units,released,securityConsideration,'COVERED_OPTION_DELIVERY',{derivativeLot:lot.id}).neg());
        }
        s.marks.set(leg.instrument,e.suppliedSpot);s.marks.set(lot.instrument,e.suppliedOptionMark);
      }
      break;
    }
    default:throw new Error('Unsupported selected option instruction '+e.op);
  }
  tx.fee(e.fee);
}
