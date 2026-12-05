import {checkOwnedDisposal} from './financing-custody.js';
import type { Decimal } from 'decimal.js';
import {isDeepStrictEqual} from 'node:util';
import {D,decimal,assertLedgerAmount} from './money.js';
import {openListedBook,stepListedBook} from './listed-book.js';
import {listedTerms,listedInstruction} from './listed-schema.js';
import type {ListedLot,ListedState,ListedClaim,ListedClose} from './listed-position.js';
import type {FuturesLotV1} from './listed-futures.js';
import {futuresVariation} from './listed-futures.js';
import {reportListedBook} from '../reports/listed-book.js';
import type {AccountingEvent,Instrument,Lot,LotDisposal,PortfolioState,Position} from './types.js';

export function hasOpenListedLot(position:Position):boolean {
  return position.lots.some(lot=>lot.listedKind!==undefined&&!new D(lot.quantity).isZero());
}
export interface ListedMetadata {
  used:Set<string>; futures:Map<string,FuturesLotV1>;claims:Map<string,ListedClaim>;owners:Map<string,string>;
  adjusted:Map<string,NonNullable<ListedState['adjusted']>>; marks:Map<string,string>;
  margin:Map<string,string>;closeHistory:ListedClose[]; realized:{variation:string;option:string;security:string};
}
function freezeTree<T>(value:T):T{
  if(value&&typeof value==='object'){for(const child of Object.values(value))freezeTree(child);Object.freeze(value);}
  return value;
}
export function freezeListedTerms(i:Instrument){
  const t=listedTerms.parse(i.listedTerms);
  if(t.profile==='CME_NORMAL_USD_V1'){
    if(i.assetClass!=='future'||!decimal(t.priceFactor).eq(i.multiplier!)||t.contractMonths&&!t.contractMonths.includes(i.id))
      throw new Error('Futures terms disagree with contract identity or multiplier');
  }else if(i.assetClass!=='listed-option'||i.optionType!==t.optionType||i.expiryDate!==t.expiry||
    !decimal(t.strike).eq(i.strike!)||!decimal(t.multiplier).eq(i.multiplier!))throw new Error('Option profile terms disagree with contract');
  return freezeTree(t);
}
function blank():ListedMetadata{
  return {used:new Set(),futures:new Map(),claims:new Map(),owners:new Map(),adjusted:new Map(),marks:new Map(),margin:new Map(),closeHistory:[],realized:{variation:'0',option:'0',security:'0'}};
}
/** Report marks of economically distinct lots separately, including a pending deliverable after expiry. */
export function listedLotMark(state:PortfolioState,position:Position,lot:Lot,instrument:Instrument,prices:Record<string,string>,asOf:string){
  if(lot.listedKind==='pending'){
    const claim=state.listedMetadata?.claims.get(lot.id);
    if(!claim||claim.value===null)throw new Error('Unavailable valuation for outstanding listed claim '+lot.id);
    return new D(claim.value);
  }
  const mark=Object.hasOwn(prices,instrument.id)?prices[instrument.id]:undefined;
  if(mark===undefined)throw new Error('Missing supplied listed price for '+position.instrumentId);
  if(asOf>instrument.expiryDate!)throw new Error('Expired listed contract requires observed settlement '+instrument.id);
  const price=decimal(mark,'listed mark');
  if(lot.listedKind==='future'){
    const history=state.listedMetadata?.futures.get(lot.id);
    if(!history)throw new Error('Missing settlement history for '+lot.id);
    return futuresVariation(history,price,decimal(instrument.multiplier!));
  }
  if(lot.listedKind!=='option'||price.lt(0))throw new Error('Invalid listed option mark or position');
  return decimal(lot.quantity).mul(price).mul(instrument.multiplier!);
}

export function planNativeListed(state:PortfolioState,event:AccountingEvent,registry:Map<string,Instrument>,
  post:(account:string,signed:Decimal,lotId?:string)=>void,pooled:(id:string)=>boolean,retain:boolean){
  const owner=event.instrumentId!,instrument=registry.get(owner),t=instrument?.listedTerms;
  if(!t)throw new Error('Registered named listed profile required');
  const e=listedInstruction.parse(event.listedInstruction);
  const meta=structuredClone(state.listedMetadata??blank()),work=openListedBook(t);
  const securityIds=new Set<string>();
  if(t.profile==='CME_NORMAL_USD_V1'&&t.treasury)securityIds.add(t.treasury.bond);
  if(t.profile==='PREMIUM_PAID_USD_V1')for(const leg of t.deliverable??[])if('instrument' in leg)securityIds.add(leg.instrument);
  if(e.op==='buySecurity'||e.op==='payEquityDividend'||e.op==='markAndContribute')securityIds.add(e.instrument);
  if('instrument' in e&&!securityIds.has(e.instrument)&&e.instrument!==owner)throw new Error('Wrong listed contract');
  for(const id of meta.marks.keys())if(registry.get(id)?.assetClass==='equity')securityIds.add(id);
  const contracts=new Set([owner]);
  if(e.op==='rollFuture'){
    if(e.old!==owner||!isDeepStrictEqual(registry.get(e.new)?.listedTerms,t))throw new Error('Incompatible roll contract');
    if(event.effectiveDate>registry.get(e.new)!.expiryDate!)throw new Error('Cannot roll into an expired future');
    contracts.add(e.new);
  }
  for(const id of securityIds){
    const i=registry.get(id);
    if(!i||i.currency!=='USD'||i.couponEntitlement||i.effectiveInterest||!['equity','bond'].includes(i.assetClass)||pooled(id))
      throw new Error('Listed deliverable requires a registered unpooled USD equity or bond');
  }
  if(t.profile==='PREMIUM_PAID_USD_V1'&&t.deliverable?.some(leg=>'instrument' in leg&&registry.get(leg.instrument)?.assetClass!=='equity'))
    throw new Error('Physical premium-option delivery requires registered equity legs');
  if(t.profile==='CME_NORMAL_USD_V1'&&t.treasury&&registry.get(t.treasury.bond)?.assetClass!=='bond')throw new Error('Treasury delivery requires bond');
  if(e.op==='margin'){
    const amount=new D(meta.margin.get(owner)??0).plus(e.amount);
    if(amount.lt(0))throw new Error('Cannot release margin posted to another instrument');
    meta.margin.set(owner,amount.toFixed());
  }
  if(e.op==='openFuture'&&event.effectiveDate>instrument!.expiryDate!)throw new Error('Cannot open expired futures contract');
  work.used=meta.used;work.marks=meta.marks;work.adjusted=meta.adjusted.get(owner);
  for(const [id,f] of meta.futures)if(isDeepStrictEqual(registry.get(f.instrument)?.listedTerms,t))work.futures.set(id,f);
  for(const [id,c] of meta.claims)if(meta.owners.get(id)===owner)work.claims.set(id,c);
  const original=new Map<string,{native:Lot;instrument:string;kind:ListedLot['kind']}>();
  for(const id of new Set([...contracts,...securityIds])){
    const position=state.positions.get(id),def=registry.get(id)!;
    for(const l of position?.lots??[]){
      if(new D(l.quantity).isZero())continue;
      if(original.has(l.id))throw new Error('Ambiguous selected lot ID');
      const kind=l.listedKind??(def.assetClass==='bond'?'bond':'security');
      const quantity=kind==='bond'?new D(l.quantity).mul(def.faceValue!).toFixed():l.quantity;
      work.lots.set(l.id,{kind,id:l.id,instrument:kind==='pending'?'OCC-'+l.id:id,opened:l.acquiredDate,basis:l.cost,quantity,
        lineage:l.listedOrigin??(l.sourceLotId?[l.sourceLotId]:[]),...(kind==='bond'?{purchasedAccrued:l.accruedCost??'0'}:{})});
      work.used.add(l.id);original.set(l.id,{native:l,instrument:id,kind});
    }
  }
  // Ordinary cash and capital are always sourced from the native portfolio, including unrelated prior trades.
  for(const [account,value] of [['cash',state.cash],['restrictedCash',state.collateral??'0'],['purchasedAccrued',state.purchasedAccrued??'0'],
    ['contributedCapital',new D(state.contributedCapital).neg().toFixed()],['feeExpense',state.fees],['income',new D(state.income).neg().toFixed()],
    ['variationPnl',new D(meta.realized.variation).neg().toFixed()],['optionPnl',new D(meta.realized.option).neg().toFixed()],['securityPnl',new D(meta.realized.security).neg().toFixed()]]) work.accounts.set(account,value);
  const tx=stepListedBook(work,event.id,event.effectiveDate,e),out=tx.state;
  // Local event validation reads detached holdings. Only validated changes are committed to shared positions.
  const updated=new Map<string,Position>(),disposals:LotDisposal[]=[];
  const position=(id:string):Position=>{
    if(!updated.has(id)){
      const old=state.positions.get(id);
      updated.set(id,old?{...old,lots:old.lots.filter(l=>!new D(l.quantity).isZero())}:{instrumentId:id,quantity:'0',realizedPnl:'0',income:'0',lots:[]});
    }
    return updated.get(id)!;
  };
  const nativeId=(l:ListedLot)=>l.kind==='pending'?owner:l.instrument;
  for(const id of new Set([...original.keys(),...out.lots.keys()])){
    const old=original.get(id),l=out.lots.get(id),before=work.lots.get(id);
    if(isDeepStrictEqual(before,l))continue;
    const instrumentId=l?nativeId(l):old!.instrument,p=position(instrumentId),def=registry.get(instrumentId)!;
    const units=l?(l.kind==='bond'?new D(l.quantity).div(def.faceValue!):new D(l.quantity)):new D(0);
    assertLedgerAmount(units);
    const oldUnits=new D(old?.native.quantity??0);
    if(old&&(old.kind==='security'||old.kind==='bond')&&units.lt(oldUnits)){
      checkOwnedDisposal(state,instrumentId,[{lot:old.native,quantity:oldUnits.minus(units)}]);
    }
    if(old?.kind==='security'&&units.lt(oldUnits)){
      if(state.pendingTrades.has(id)||state.encumbered?.has(instrumentId))throw new Error('Named delivery requires settled, unencumbered lot');
      if(old.native.adjustedBasis||old.native.localCost!==undefined||new D(old.native.remainingAcquisitionFees??0).gt(0))throw new Error('Unsupported funding basis for covered delivery');
    }
    if(old?.kind==='bond'&&units.lt(oldUnits)){
      if(state.pendingTrades.has(id))throw new Error('Unsettled bond delivery');
      const retained=new D(state.positions.get(instrumentId)!.quantity).minus(oldUnits.minus(units));
      if(retained.lt(state.encumbered?.get(instrumentId)??0))throw new Error('Insufficient unencumbered bond face for delivery');
    }
    const delta=units.minus(oldUnits);
    p.quantity=new D(p.quantity).plus(delta).toFixed();
    const next:Lot|undefined=l?{...(old?.native??{id,openingEventId:event.id,acquiredDate:l.opened,originalQuantity:units.toFixed(),originalCost:l.basis,originalAccruedCost:l.purchasedAccrued??'0',
      acquisitionFees:'0',remainingAcquisitionFees:'0',income:'0'}),quantity:units.toFixed(),cost:l.basis,accruedCost:l.purchasedAccrued??'0',
      ...(l.kind==='pending'||l.kind==='option'||l.kind==='future'?{listedKind:l.kind}:{}),listedOrigin:l.lineage,
      ...(l.lineage[0]?{sourceLotId:l.lineage[0]}:{})}:undefined;
    if(old){
      const index=p.lots.indexOf(old.native);
      if(next)p.lots[index]=next;else p.lots.splice(index,1);
    }else if(next)p.lots.push(next);
  }
  for(const c of out.closed){
    const o=original.get(c.lot)!;
    const p=position(o.instrument),prior=o.native;
    if(o.kind!=='future')p.realizedPnl=new D(p.realizedPnl).plus(c.realized).toFixed();
    if(!retain)continue;
    const q=o.kind==='bond'?new D(c.quantity).div(registry.get(o.instrument)!.faceValue!).toFixed():c.quantity;
    disposals.push({id:JSON.stringify([event.id,c.lot]),portfolioId:state.portfolioId,instrumentId:o.instrument,lotId:c.lot,buyEventId:prior.openingEventId??prior.id,saleEventId:event.id,
      ...(prior.listedOrigin?{listedOrigin:[...prior.listedOrigin]}:{}),...(c.targets?{listedTargets:[...c.targets]}:c.target?{listedTargets:[c.target]}:{}),
      ...(c.derivativeLot?{derivativeLotId:c.derivativeLot}:{}),
      acquiredDate:prior.acquiredDate,disposedDate:event.effectiveDate,method:'LISTED_SETTLEMENT',quantity:q,originalQuantity:prior.originalQuantity??prior.quantity,
      originalCost:prior.originalCost??prior.cost,originalAccruedCost:prior.originalAccruedCost??'0',originalAcquisitionFees:prior.acquisitionFees??'0',
      cost:c.releasedBasis,proceeds:c.proceeds,accruedCost:prior.accruedCost??'0',accruedProceeds:prior.accruedCost??'0',realizedPnl:c.realized,
      fees:'0',earnedInterest:'0',acquisitionFees:'0',...(prior.sourceLotId?{sourceLotId:prior.sourceLotId}:{}),actionId:event.id});
  }
  for(const [id,vm] of tx.eventVariation){const p=position(out.futures.get(id)!.instrument);p.realizedPnl=new D(p.realizedPnl).plus(vm).toFixed();}
  if((e.op==='buyBond'||e.op==='deliverTreasury')&&t.profile==='CME_NORMAL_USD_V1'&&t.treasury){
    const p=position(t.treasury.bond),b=out.lots.get(e.op==='buyBond'?e.lot:e.bondLot);
    p.listedBondAccrued=true;
    if(b)out.marks.set('ACCRUED:'+p.instrumentId,new D(b.purchasedAccrued!).div(b.quantity).mul(registry.get(p.instrumentId)!.faceValue!).toFixed());
  }
  const incomeRecords:NonNullable<PortfolioState['lotIncome']>=[];
  if(e.op==='payEquityDividend'){
    const p=position(e.instrument);p.income=new D(p.income).plus(decimal(e.quantity).mul(e.dividendPerUnit)).toFixed();
    p.lots=p.lots.map(l=>{
      const earned=new D(l.quantity).mul(e.dividendPerUnit);
      if(retain)incomeRecords.push({id:JSON.stringify([event.id,l.id]),portfolioId:state.portfolioId,instrumentId:e.instrument,lotId:l.id,eventId:event.id,
        effectiveDate:event.effectiveDate,type:'DIVIDEND',quantity:l.quantity,grossAmount:earned.toFixed(),recoveredAccrued:'0',earnedIncome:earned.toFixed()});
      return {...l,income:new D(l.income??0).plus(earned).toFixed()};
    });
  }
  if(e.op==='sellDeliveredBond'&&t.profile==='CME_NORMAL_USD_V1'&&t.treasury){
    const prior=original.get(e.lot)!.native,p=position(t.treasury.bond),earned=new D(e.accrued).minus(prior.accruedCost??0);
    p.income=new D(p.income).plus(earned).toFixed();
    if(retain){
      const r=disposals.find(row=>row.lotId===e.lot)!;
      r.accruedProceeds=e.accrued;r.earnedInterest=earned.toFixed();
      incomeRecords.push({id:JSON.stringify([event.id,e.lot]),portfolioId:state.portfolioId,instrumentId:p.instrumentId,lotId:e.lot,eventId:event.id,
        effectiveDate:event.effectiveDate,type:'DELIVERED_BOND_INTEREST',quantity:prior.quantity,grossAmount:e.accrued,
        recoveredAccrued:prior.accruedCost??'0',earnedIncome:earned.toFixed()});
    }
  }
  for(const [id,f] of out.futures)meta.futures.set(id,f);
  for(const [id] of work.claims)if(!out.claims.has(id))meta.claims.delete(id);
  for(const [id,c] of out.claims){meta.claims.set(id,c);meta.owners.set(id,owner);}
  if(out.adjusted)meta.adjusted.set(owner,out.adjusted);
  meta.used=out.used;meta.marks=out.marks;meta.closeHistory.push(...out.closed);
  let gain=new D(0);
  for(const r of tx.journal){
    const signed=new D(r.debit).minus(r.credit);post(r.account,signed);
    if(['optionPnl','variationPnl','securityPnl'].includes(r.account))gain=gain.minus(signed);
  }
  const realized=new D(state.realizedPnl).plus(gain);assertLedgerAmount(realized);
  meta.realized={variation:tx.balance('variationPnl').neg().toFixed(),option:tx.balance('optionPnl').neg().toFixed(),security:tx.balance('securityPnl').neg().toFixed()};
  // Diagnostics describe this selected contract and its deliverables; ordinary NAV uses shared report aggregation.
  for(const [id,f] of meta.futures){
    if(contracts.has(f.instrument)||new D(f.quantity).isZero()||!isDeepStrictEqual(registry.get(f.instrument)?.listedTerms,t))continue;
    out.lots.set(id,{id,kind:'future',instrument:f.instrument,opened:f.opened,quantity:f.quantity,basis:'0',lineage:f.lineage});
  }
  let checkpoint:ReturnType<typeof reportListedBook>|undefined;
  if([...out.lots.values()].every(l=>l.kind==='pending'||out.marks.has(l.instrument))){
    checkpoint=reportListedBook(tx,state.listedReport);checkpoint.closedLots=meta.closeHistory;
  }
  return ()=>{
    for(const [id,p] of updated)state.positions.set(id,p);
    state.listedMetadata=meta;state.listedReport=checkpoint;state.cash=tx.balance('cash').toFixed();state.collateral=tx.balance('restrictedCash').toFixed();
    state.purchasedAccrued=tx.balance('purchasedAccrued').toFixed();state.contributedCapital=tx.balance('contributedCapital').neg().toFixed();
    state.fees=tx.balance('feeExpense').toFixed();state.income=tx.balance('income').neg().toFixed();state.realizedPnl=realized.toFixed();
    if(retain){state.disposals!.push(...disposals);state.lotIncome!.push(...incomeRecords);}
  };
}
