import { ActionBook, checked, localInvoice, n, round, spot, type Money, type Reorganization } from './action-book.js';
import { D, positive } from './money.js';
import { allocateMoney } from './lots.js';
import type { Instrument } from './types.js';

export function reorganize(b:ActionBook,t:Reorganization,source:Instrument,target:Instrument){
  if(source.assetClass!=='equity'||target.assetClass!=='equity'||source.rightsTerms||target.rightsTerms||
      (t.kind==='SPLIT')!==(source.id===target.id))throw Error('Invalid stock reorganization instruments');
  const p=b.pos(source),old=[...p.lots],oldQuantity=n(p.quantity);
  const rate=spot(source,b.e.fxRate),targetRate=spot(target,t.targetFxRate??(source.currency===target.currency?b.e.fxRate:undefined));
  if(source.currency===target.currency&&!rate.eq(targetRate))throw Error('Inconsistent same-currency FX rates');
  const ratio=positive(t.ratio,'successor stock ratio'),price=positive(t.cilPrice,'cash-in-lieu price',true);
  const grossUnits=old.map(l=>n(checked(n(l.quantity).mul(ratio))));
  const gross=n(checked(oldQuantity.mul(ratio))),fractional=gross.sub(gross.floor());
  // A consumed register confirms a positive source quantity. Each gross unit product is exact.
  const fractionUnits=allocateMoney(fractional,grossUnits);
  // Each cumulative boundary is scaled by a ratio <= 1. Rounding two such boundaries cannot increase their difference beyond the original cohort's integral ledger quanta.
  const fractionCash=localInvoice(fractional.mul(price),target);
  const fractionWeights=fractionUnits.map(q=>q);
  const byFraction=(total:Money)=>fractional.isZero()?old.map(()=>n()):allocateMoney(total,fractionWeights);
  const cilLocal=byFraction(fractionCash),cilUSD=byFraction(round(fractionCash.mul(targetRate)));
  const toTarget=(local:Money)=>round(local.mul(rate).div(targetRate));
  let basisFraction=n(1);
  if(t.kind==='SPINOFF'){
    if(t.allocation.policy==='SUPPLIED_BASIS_FRACTION')basisFraction=positive(t.allocation.fraction,'supplied basis fraction',true);
    else{
      const child=positive(t.allocation.childPrice,'child price').mul(ratio).mul(targetRate);
      basisFraction=child.div(positive(t.allocation.parentPrice,'parent price').mul(rate).add(child));
    }
    if(basisFraction.gt(1))throw Error('Invalid child basis allocation');
  }
  const boot=t.kind==='MIXED_MERGER'?localInvoice(positive(t.cashPerShare,'cash boot').mul(oldQuantity),source):n();
  const weights=old.map(l=>n(l.quantity)),boots=allocateMoney(boot,weights),baseBoots=allocateMoney(round(boot.mul(rate)),weights);
  const priceFV=t.kind==='MIXED_MERGER'?positive(t.successorPrice,'successor fair value'):n();
  const full=t.kind==='MIXED_MERGER'&&t.book.policy==='FULL_REALIZATION_WITH_FV_SUCCESSOR';
  const recognized=t.kind==='MIXED_MERGER'&&'recognizedGainPerShare' in t.book?positive(t.book.recognizedGainPerShare,'explicit boot gain',true):n();
  const lotGains=new Map<string,Money>();
  if(t.kind==='MIXED_MERGER'&&'recognizedGainByLot' in t.book){
    for(const row of t.book.recognizedGainByLot){
      if(lotGains.has(row.lotId))throw Error('Duplicate recognized-gain lot');
      lotGains.set(row.lotId,positive(row.amount,'confirmed local lot gain',true));
    }
    if(lotGains.size!==old.length||old.some(l=>!lotGains.has(l.id)))throw Error('Confirmed gains must cover all predecessor lots');
  }
  if(t.kind!=='SPINOFF'){p.lots=[];p.quantity='0';}
  b.cash(source,boot,rate,true);b.cash(target,fractionCash,targetRate,true);
  for(const [k,l] of old.entries()){
    const qty=grossUnits[k],originalCost=n(l.cost),originalLocal=n(l.localCost!),originalFee=n(l.remainingAcquisitionFees!),oldLocalFee=n(l.localRemainingAcquisitionFees!);
    let usd=round(originalCost.mul(basisFraction)),sourceLocal=round(originalLocal.mul(basisFraction)),local=toTarget(sourceLocal);
    let fee=round(originalFee.mul(basisFraction)),sourceLocalFee=round(oldLocalFee.mul(basisFraction)),localFee=toTarget(sourceLocalFee);
    if(t.kind==='MIXED_MERGER'){
      const fv=round(qty.mul(priceFV)),baseFV=round(fv.mul(targetRate)),sourceFV=round(fv.mul(targetRate).div(rate));
      const localGain=lotGains.get(l.id)??round(recognized.mul(l.quantity)),gain=round(localGain.mul(rate));
      if(!full){
        if(localGain.gt(boots[k])||gain.gt(baseBoots[k])||
           localGain.gt(D.max(0,boots[k].add(sourceFV).sub(originalLocal)))||
           gain.gt(D.max(0,baseBoots[k].add(baseFV).sub(originalCost))))throw Error('Explicit gain exceeds boot or positive economic gain');
        usd=originalCost.sub(baseBoots[k]).add(gain);sourceLocal=originalLocal.sub(boots[k]).add(localGain);local=toTarget(sourceLocal);
      }else{usd=baseFV;local=fv;sourceLocal=sourceFV;fee=n();localFee=n();}
      b.disposal(source,l,weights[k],originalCost,originalLocal,baseBoots[k].add(usd),boots[k].add(sourceLocal),rate,'MERGER',full?originalFee:n(),full?oldLocalFee:n(),full&&l.remainingInheritedBasisFx!==undefined?n(l.remainingInheritedBasisFx):undefined);
    }
    const oldMemo=n(l.remainingInheritedBasisFx),memoPart=round(oldMemo.mul(basisFraction));
    let inherited=full?n():memoPart;
    const canonUSD=!full&&source.currency!=='USD'&&target.currency==='USD';
    const priorAtSpot=round(sourceLocal.mul(rate));
    if(canonUSD){inherited=inherited.add(priorAtSpot.sub(usd));local=usd;localFee=fee;}
    if(t.kind==='SPINOFF'){
      if(l.remainingInheritedBasisFx!==undefined)l.remainingInheritedBasisFx=checked(oldMemo.sub(memoPart));
      b.basis(source,l,originalCost.sub(usd),originalLocal.sub(sourceLocal),'CORPORATE_ACTION');
      l.remainingAcquisitionFees=checked(originalFee.sub(fee));l.localRemainingAcquisitionFees=checked(oldLocalFee.sub(sourceLocalFee));
    }else b.postLot(source,'investments',originalCost.neg(),l.id);
    const dest=b.lot(target,JSON.stringify([b.e.id,l.id]),qty,usd,local,targetRate,full?b.e.effectiveDate:l.acquiredDate,l,fee,localFee);
    // Store the dated translation and the historic cost translation independently.
    dest.basisConversionFxRate=targetRate.toFixed();
    if(!full&&(canonUSD||l.inheritedBasisFx!==undefined)){
      dest.inheritedBasisFx=checked(inherited);dest.remainingInheritedBasisFx=checked(inherited);
      dest.basisSourceCurrency=canonUSD?source.currency:l.basisSourceCurrency;
      dest.predecessorLocalBasis=checked(sourceLocal);dest.predecessorSpotRate=rate.toFixed();dest.predecessorBasisAtSpot=checked(priorAtSpot);
    }
    if(!full&&local.gt(0))dest.acquisitionFxRate=checked(round(usd.div(local)));
    const cut=fractionUnits[k];
    if(!cut.isZero()){
      const part=(v:Money)=>cut.eq(qty)?v:round(v.mul(cut).div(qty));
      const cost=part(usd),localCost=part(local),removedFee=part(fee),removedLocalFee=part(localFee);
      b.disposal(target,dest,cut,cost,localCost,cilUSD[k],cilLocal[k],targetRate,'CASH_IN_LIEU',removedFee,removedLocalFee,
        dest.remainingInheritedBasisFx!==undefined?part(inherited):undefined);
      if(dest.remainingInheritedBasisFx!==undefined)dest.remainingInheritedBasisFx=checked(inherited.sub(part(inherited)));
      b.postLot(target,'investments',cost.neg(),dest.id);
      dest.cost=checked(usd.sub(cost));dest.localCost=checked(local.sub(localCost));dest.quantity=checked(qty.sub(cut));
      dest.remainingAcquisitionFees=checked(fee.sub(removedFee));dest.localRemainingAcquisitionFees=checked(localFee.sub(removedLocalFee));
      const tp=b.pos(target);tp.quantity=checked(n(tp.quantity).sub(cut));
    }
  }
  b.pos(target).lots=b.pos(target).lots.filter(l=>l.quantity!=='0');
  if(source.id!==target.id)b.rebase(source);
  b.rebase(target);
}
