import { plainCustodyInstrument } from './opening-custody.js';
import {D,assertLedgerAmount,positive,validDate} from './money.js';
import {bondRedemptionDate} from '../instruments/bond.js';
import {discountCarrying} from './discount-carry.js';
import {allocateMoney} from './lots.js';
import {rebasePool} from './pooling.js';
import type {AccountingEvent,Instrument,PortfolioState,Position,Lot,BasisAdjustment,LotIncome,LotDisposal} from './types.js';

type Money=InstanceType<typeof D>;
type Post=(account:string,amount:Money,lotId?:string)=>void;
const zero=()=>new D(0);
const rounded=(n:Money)=>n.toDecimalPlaces(18);
function checked(n:Money,label:string):string {assertLedgerAmount(n,label);return n.toFixed()}
function wholeLot(id:string,date:string,quantity:Money,cost:Money):Lot {
  return {id,acquiredDate:date,quantity:checked(quantity,'lot quantity'),cost:checked(cost,'lot cost'),
    originalQuantity:quantity.toFixed(),originalCost:cost.toFixed(),originalAccruedCost:'0',accruedCost:'0',
    acquisitionFees:'0',remainingAcquisitionFees:'0',income:'0'};
}
// Component totals are rounded once. Largest remainders receive the residual
// 10^-18 units, with stable acquisition order breaking ties.
function entitlement(rate:Money,lots:Lot[]):Money[] {
  const rows=lots.map((lot,index)=>{
    const exact=rate.mul(lot.quantity),base=exact.toDecimalPlaces(18,D.ROUND_DOWN);
    return {index,exact,base,remainder:exact.sub(base)};
  });
  const total=rounded(rows.reduce((s,r)=>s.add(r.exact),zero()));
  const residual=total.sub(rows.reduce((s,r)=>s.add(r.base),zero())).mul('1e18').toNumber();
  const order=[...rows].sort((a,b)=>b.remainder.cmp(a.remainder)||a.index-b.index);
  for(let i=0;i<residual;i++)order[i].base=order[i].base.add('1e-18');
  return rows.map(r=>r.base);
}
const lifecycleTypes=new Set(['EQUITY_DIVIDEND_EX','EQUITY_DIVIDEND_PAYMENT','BOND_REDEEM','EQUITY_CASH_TENDER','FUND_DISTRIBUTION','FUND_DISTRIBUTION_PAYMENT','DISCOUNT_ACCRETION','DISCOUNT_MATURITY','EQUITY_SPLIT','EQUITY_MERGER','EQUITY_SPINOFF','FUTURES_OPEN','FUTURES_MARK','FUTURES_CLOSE','FUTURES_MARGIN']);
export function isLifecycleEvent(e:AccountingEvent):boolean{return lifecycleTypes.has(e.type)}
const eventFields:Record<string,readonly string[]>={
  EQUITY_DIVIDEND_EX:['ordinaryPerShare','payDate'],
  EQUITY_DIVIDEND_PAYMENT:['declarationId'],
  FUND_DISTRIBUTION:['ordinaryPerShare','capitalGainPerShare','returnOfCapitalPerShare','payDate'],
  FUND_DISTRIBUTION_PAYMENT:['declarationId','confirmedGrossAmount','election'],
  DISCOUNT_ACCRETION:[],DISCOUNT_MATURITY:[],BOND_REDEEM:[],EQUITY_CASH_TENDER:['cashPerShare'],
  EQUITY_SPLIT:['ratio'],EQUITY_MERGER:['ratio','targetInstrumentId'],EQUITY_SPINOFF:['ratio','targetInstrumentId','basisFraction'],
  FUTURES_OPEN:['quantity','price','side'],FUTURES_MARK:['price'],FUTURES_CLOSE:['price'],FUTURES_MARGIN:['amount','direction'],
};
function validateFields(event:AccountingEvent):void {
  const allowed=new Set(['id','portfolioId','type','effectiveDate','recordedAt','instrumentId','supersedes',...eventFields[event.type]]);
  for(const [key,value] of Object.entries(event))if(value!==undefined&&!allowed.has(key))throw new Error(`Unsupported ${key} for ${event.type}`);
  if(event.type==='FUND_DISTRIBUTION_PAYMENT'&&event.election){
    const keys=event.election.kind==='CASH'?['kind']:['kind','price','sharesIssued'];
    if(Object.keys(event.election).some(key=>!keys.includes(key)))throw new Error('Unsupported payment election field');
  }
}
export function planLifecycle(state:PortfolioState,e:AccountingEvent,instruments:Map<string,Instrument>,pooled:(id:string)=>boolean,post:Post,retain:boolean):()=>void {
  validateFields(e);
  const instrument=instruments.get(e.instrumentId??'');
  if(!instrument)throw new Error('Unknown instrument');
  const edits=new Map<string,Position>();
  const edit=(id:string):Position=>{
    const old=state.positions.get(id);
    const p=old?{...old,lots:old.lots.map(l=>({...l})),...(old.future?{future:{...old.future}}:{})}:
      {instrumentId:id,quantity:'0',lots:[],income:'0',realizedPnl:'0'};
    edits.set(id,p);return p;
  };
  const position=edit(instrument.id);
  const book={cash:state.cash,income:state.income,realizedPnl:state.realizedPnl,receivable:state.receivable,collateral:state.collateral??'0'};
  const add=(field:keyof typeof book,n:Money)=>{book[field]=checked(new D(book[field]).add(n),field)};
  const incomes:LotIncome[]=[],adjustments:BasisAdjustment[]=[],disposals:LotDisposal[]=[];
  let declarations:PortfolioState['distributions'];
  const open=position.lots.filter(l=>new D(l.quantity).gt(0));
  const requireOpen=()=>{if(!open.length)throw new Error('Lifecycle requires an open position')};
  const creditIncome=(lot:Lot,type:LotIncome['type'],gross:Money,earned:Money,excess?:Money)=>{
    lot.income=checked(new D(lot.income??0).add(earned),'lot income');
    position.income=checked(new D(position.income).add(earned),'position income');add('income',earned);
    if(retain)incomes.push({id:JSON.stringify([e.id,lot.id,type]),portfolioId:e.portfolioId,instrumentId:instrument.id,
      lotId:lot.id,eventId:e.id,effectiveDate:e.effectiveDate,type,quantity:lot.quantity,grossAmount:gross.toFixed(),
      recoveredAccrued:'0',earnedIncome:earned.toFixed(),...(excess?{excessGain:excess.toFixed()}:{})});
  };
  const setCost=(lot:Lot,cost:Money,reason:BasisAdjustment['reason'],id=instrument.id)=>{
    const oldCost=lot.cost,delta=cost.sub(oldCost);if(delta.isZero())return;
    if(cost.lt(0))throw new Error('Negative carrying basis');
    lot.cost=checked(cost,'lot basis');lot.adjustedBasis=true;
    if(retain)adjustments.push({id:JSON.stringify([e.id,id,lot.id,reason,adjustments.length]),eventId:e.id,portfolioId:e.portfolioId,
      instrumentId:id,lotId:lot.id,effectiveDate:e.effectiveDate,quantity:lot.quantity,oldCost,newCost:lot.cost,adjustment:delta.toFixed(),reason});
    post('investments',delta,lot.id);
  };
  const rebase=(p:Position,reason:BasisAdjustment['reason'])=>{
    if(pooled(p.instrumentId))for(const r of rebasePool(p.lots))setCost(r.lot,new D(r.newCost),reason,p.instrumentId);
  };
  function realize(n:Money){add('realizedPnl',n);position.realizedPnl=checked(new D(position.realizedPnl).add(n),'position realized gain')}
  if(e.type==='EQUITY_DIVIDEND_EX'||e.type==='EQUITY_DIVIDEND_PAYMENT'){
    if(instrument.assetClass!=='equity'||!plainCustodyInstrument(instrument)||state.financing||state.hasBondConversions)
      throw Error('Dividend declarations require a plain USD equity book');
    declarations=new Map(state.distributions);
    if(e.type==='EQUITY_DIVIDEND_EX'){
      requireOpen();validDate(e.payDate??'');
      if(e.payDate!<e.effectiveDate)throw Error('Dividend payment precedes ex date');
      const amounts=entitlement(positive(e.ordinaryPerShare,'dividend rate'),open);
      const gross=amounts.reduce((sum,amount)=>sum.add(amount),zero());
      for(const [i,lot] of open.entries()){
        creditIncome(lot,'DIVIDEND',amounts[i],amounts[i]);
        post('income',amounts[i].neg(),lot.id);
      }
      add('receivable',gross);post('dividend_receivable',gross);
      declarations.set(e.id,{instrumentId:instrument.id,payDate:e.payDate!,amount:checked(gross,'dividend')});
    }else{
      const claim=declarations.get(e.declarationId??'');
      if(!claim||claim.instrumentId!==instrument.id||claim.payDate!==e.effectiveDate)throw Error('Dividend payment does not match outstanding declaration');
      const amount=new D(claim.amount);
      add('cash',amount);add('receivable',amount.neg());post('cash',amount);post('dividend_receivable',amount.neg());
      declarations.delete(e.declarationId!);
    }
  }else if(e.type==='FUND_DISTRIBUTION'||e.type==='FUND_DISTRIBUTION_PAYMENT'){
    if(instrument.assetClass!=='fund')throw new Error('Distribution requires a fund');
    declarations=new Map(state.distributions);
    if(e.type==='FUND_DISTRIBUTION'){
      requireOpen();validDate(e.payDate??'');if(e.payDate!<e.effectiveDate)throw new Error('Payment precedes declaration');
      const ordinary=positive(e.ordinaryPerShare,'ordinary rate',true),gain=positive(e.capitalGainPerShare,'capital gain rate',true),roc=positive(e.returnOfCapitalPerShare,'return of capital rate',true);
      if(ordinary.add(gain).add(roc).isZero())throw new Error('Distribution requires a positive rate');
      const amounts=[ordinary,gain,roc].map(r=>entitlement(r,open));
      const reductions=pooled(instrument.id)?new Map(rebasePool(open,D.max(0,open.reduce((s,l)=>s.add(l.cost),zero()).sub(amounts[2].reduce((s,a)=>s.add(a),zero())))).map(r=>[r.lot.id,new D(r.newCost)])):undefined;
      const pooledExcess=reductions ? allocateMoney(D.max(0,amounts[2].reduce((s,a)=>s.add(a),zero()).sub(open.reduce((s,l)=>s.add(l.cost),zero()))),open.map(l=>new D(l.quantity))) : undefined;
      let gross=zero();
      for(const [i,lot] of open.entries()){
        const [a,b,c]=amounts.map(row=>row[i]);
        gross=gross.add(a).add(b).add(c);
        const next=reductions?.get(lot.id)??D.max(0,new D(lot.cost).sub(c));
        const excess=pooledExcess?.[i]??c.sub(new D(lot.cost).sub(next));
        if(!a.isZero()){creditIncome(lot,'FUND_ORDINARY',a,a);post('ordinary_distribution_income',a.neg(),lot.id)}
        if(!b.isZero()){creditIncome(lot,'FUND_CAPITAL_GAIN',b,b);post('capital_gain_distribution_income',b.neg(),lot.id)}
        if(!c.isZero()||!excess.isZero()){creditIncome(lot,'FUND_RETURN_OF_CAPITAL',c,zero(),excess);realize(excess);post('realized_pnl',excess.neg(),lot.id)}
        setCost(lot,next,'FUND_RETURN_OF_CAPITAL');
      }
      add('receivable',gross);post('distribution_receivable',gross);
      declarations.set(e.id,{instrumentId:instrument.id,payDate:e.payDate!,amount:checked(gross,'distribution')});
    }else{
      const declaration=declarations.get(e.declarationId??'');
      const paid=positive(e.confirmedGrossAmount,'confirmed gross',true);
      if(!declaration||declaration.instrumentId!==instrument.id||declaration.payDate!==e.effectiveDate||!paid.eq(declaration.amount))throw new Error('Payment does not match outstanding declaration');
      let cash=paid;
      if(e.election?.kind==='REINVEST'){
        const shares=positive(e.election.sharesIssued,'shares issued'),cost=rounded(shares.mul(positive(e.election.price,'reinvestment price')));
        cash=paid.sub(cost);if(cash.lt(0))throw new Error('Reinvestment exceeds confirmed gross');
        position.lots.push(wholeLot(e.id,e.effectiveDate,shares,cost));
        position.quantity=checked(new D(position.quantity).add(shares),'fund quantity');post('investments',cost,e.id);rebase(position,'POOLED_AVERAGE_PURCHASE');
      }else if(e.election?.kind!=='CASH')throw new Error('Unknown payment election');
      add('cash',cash);add('receivable',paid.neg());post('cash',cash);post('distribution_receivable',paid.neg());
      declarations.delete(e.declarationId!);
    }
  }else if(e.type==='BOND_REDEEM'||e.type==='EQUITY_CASH_TENDER'){
    const redemption = e.type === 'BOND_REDEEM';
    if (instrument.assetClass !== (redemption ? 'bond' : 'equity')) throw new Error('Invalid cash disposal instrument');
    requireOpen();
    if (redemption) {
      if (e.effectiveDate !== bondRedemptionDate(instrument)) throw new Error('Bond redemption requires the contractual maturity payment date');
      if (!new D(instrument.couponRate!).isZero() && !position.paidCouponDates?.includes(e.effectiveDate))
        throw new Error('Record the final coupon before principal redemption');
    }
    const rate = redemption ? positive(instrument.faceValue ?? '100', 'face value') : positive(e.cashPerShare, 'cash per share');
    const payments = entitlement(rate, open);
    let proceeds = zero(), gain = zero();
    for (const [index, lot] of open.entries()) {
      if (!new D(lot.accruedCost ?? 0).isZero()) throw new Error('Cash disposal requires recovery of outstanding purchased accrued interest');
      const payment = payments[index], lotGain = payment.sub(lot.cost);
      proceeds = proceeds.add(payment);
      gain = gain.add(lotGain);
      post('investments', new D(lot.cost).neg(), lot.id);
      post('realized_pnl', lotGain.neg(), lot.id);
      if (retain) disposals.push({
        id: JSON.stringify([e.id, lot.id]), portfolioId: e.portfolioId, instrumentId: instrument.id,
        lotId: lot.id, ...(lot.openingSourceRef?{openingSourceRef:lot.openingSourceRef}:{}), buyEventId: lot.openingEventId??lot.id, ...(lot.listedOrigin?{listedOrigin:[...lot.listedOrigin]}:{}), saleEventId: e.id, acquiredDate: lot.acquiredDate, disposedDate: e.effectiveDate,
        method: redemption ? 'MATURITY' : 'CASH_TENDER', quantity: lot.quantity, cost: lot.cost,
        ...(lot.exchangeLineage?{exchangeLineage:{...lot.exchangeLineage}}:{}),
        ...(lot.sourceLotId === undefined ? {} : {sourceLotId:lot.sourceLotId, actionId:lot.actionId}),
        originalQuantity: lot.originalQuantity ?? lot.quantity, originalCost: lot.originalCost ?? lot.cost,
        originalAccruedCost: lot.originalAccruedCost ?? '0', originalAcquisitionFees: lot.acquisitionFees ?? '0',
        proceeds: payment.toFixed(), accruedCost: '0', accruedProceeds: '0', realizedPnl: lotGain.toFixed(),
        fees: '0', earnedInterest: '0', acquisitionFees: lot.remainingAcquisitionFees ?? '0',
      });
    }
    realize(gain);
    add('cash', proceeds);
    post('cash', proceeds);
    position.quantity = '0';
    position.lots = [];
  }else if(e.type==='DISCOUNT_ACCRETION'||e.type==='DISCOUNT_MATURITY'){
    if(instrument.assetClass!=='discount-debt')throw new Error('Accretion requires discount debt');
    requireOpen();const maturity=instrument.maturityDate!,redeem=e.type==='DISCOUNT_MATURITY';
    if(e.effectiveDate>maturity||(redeem&&e.effectiveDate!==maturity))throw new Error('Invalid discount lifecycle date');
    for(const lot of open){
      const face=rounded(new D(lot.quantity).mul(instrument.faceValue!));
      const old=new D(lot.cost);
      const carrying=discountCarrying(lot,instrument,e.effectiveDate,pooled(instrument.id));
      const earned=carrying.sub(old);if(earned.lt(0))throw new Error('Discount debt cannot accrete a premium');
      setCost(lot,carrying,'DISCOUNT_ACCRETION');creditIncome(lot,'DISCOUNT_ACCRETION',earned,earned);post('discount_income',earned.neg(),lot.id);
      lot.lastAccretionDate=e.effectiveDate;
      if(redeem){
        if(retain)disposals.push({id:JSON.stringify([e.id,lot.id]),portfolioId:e.portfolioId,instrumentId:instrument.id,lotId:lot.id,buyEventId:lot.openingEventId??lot.id,...(lot.listedOrigin?{listedOrigin:[...lot.listedOrigin]}:{}),saleEventId:e.id,acquiredDate:lot.acquiredDate,disposedDate:e.effectiveDate,method:'MATURITY',quantity:lot.quantity,originalQuantity:lot.originalQuantity!,originalCost:lot.originalCost!,originalAccruedCost:'0',originalAcquisitionFees:lot.acquisitionFees??'0',cost:lot.cost,proceeds:face.toFixed(),accruedCost:'0',accruedProceeds:'0',realizedPnl:'0',fees:'0',earnedInterest:'0',acquisitionFees:lot.remainingAcquisitionFees??'0'});
        add('cash',face);post('cash',face,lot.id);post('investments',face.neg(),lot.id);
      }
    }
    if(redeem){position.lots=[];position.quantity='0'}else rebase(position,'DISCOUNT_ACCRETION');
  }else if(e.type==='EQUITY_SPLIT'||e.type==='EQUITY_MERGER'||e.type==='EQUITY_SPINOFF'){
    if(instrument.assetClass!=='equity')throw new Error('Corporate action requires equity');
    requireOpen();const ratio=positive(e.ratio,'share ratio');
    if(e.type==='EQUITY_SPLIT'){
      let total=zero();for(const lot of open){const qty=new D(lot.quantity).mul(ratio);lot.quantity=checked(qty,'split quantity');lot.adjustedBasis=true;total=total.add(qty)}
      position.quantity=checked(total,'position quantity');
    }else{
      const target=instruments.get(e.targetInstrumentId??'');
      if(!target||target.id===instrument.id||target.assetClass!=='equity')throw new Error('Invalid corporate action target');
      const dest=edit(target.id),merger=e.type==='EQUITY_MERGER';
      const fraction=merger?new D(1):positive(e.basisFraction,'basis fraction',true);
      if(fraction.gt(1))throw new Error('Basis allocation exceeds one');
      const reserved = new Set(dest.corporateLotIds);
      for(const lot of open){
        const qty=new D(lot.quantity).mul(ratio),cost=rounded(new D(lot.cost).mul(fraction));
        const fees=rounded(new D(lot.remainingAcquisitionFees??0).mul(fraction));
        const child={...wholeLot(JSON.stringify([e.id,lot.id]),lot.acquiredDate,qty,cost),acquisitionFees:fees.toFixed(),remainingAcquisitionFees:fees.toFixed()};
        if(reserved.has(child.id))throw new Error('Corporate action lot ID collision');
        reserved.add(child.id);
        child.sourceLotId=lot.id;child.actionId=e.id;
        if(lot.exchangeLineage)child.exchangeLineage={...lot.exchangeLineage};
        lot.remainingAcquisitionFees=new D(lot.remainingAcquisitionFees??0).sub(fees).toFixed();
        setCost(lot,new D(lot.cost).sub(cost),'CORPORATE_ACTION');post('investments',cost,child.id);
        dest.lots.push(child);dest.quantity=checked(new D(dest.quantity).add(qty),'target quantity');
      }
      dest.corporateLotIds = reserved;
      if(merger){position.lots=[];position.quantity='0'}
      dest.lots.sort((a,b)=>a.acquiredDate.localeCompare(b.acquiredDate));
      rebase(dest,'CORPORATE_ACTION');rebase(position,'CORPORATE_ACTION');
    }
  }else{
    if(instrument.assetClass!=='future')throw new Error('Futures event requires a futures instrument');
    const expiry=instrument.expiryDate!;
    if(e.type==='FUTURES_MARGIN'){
      const amount=positive(e.amount,'margin amount');if(e.direction!=='POST'&&e.direction!=='RELEASE')throw new Error('Unknown margin direction');
      const delta=e.direction==='POST'?amount:amount.neg();
      position.collateral=checked(new D(position.collateral??0).add(delta),'instrument collateral');
      if(new D(position.collateral).lt(0))throw new Error('Insufficient margin collateral');
      add('collateral',delta);add('cash',delta.neg());post('margin_collateral',delta);post('cash',delta.neg());
    }else{
      const price=positive(e.price,'futures price',true);
      if(e.effectiveDate>expiry || (e.type==='FUTURES_OPEN'&&e.effectiveDate===expiry))throw new Error('Futures event outside contract lifecycle');
      if(e.type==='FUTURES_OPEN'){
        const qty=positive(e.quantity,'contracts');
        if(!qty.isInteger()||position.future||!['LONG','SHORT'].includes(e.side??''))throw new Error('Invalid futures opening');
        position.quantity=(e.side==='SHORT'?qty.neg():qty).toFixed();
        position.future={contracts:position.quantity,settlementPrice:price.toFixed(),openedPrice:price.toFixed(),openedDate:e.effectiveDate,openingId:e.id,variation:'0'};
      }else{
        const f=position.future;if(!f)throw new Error('No open futures contract');
        const vm=rounded(new D(f.contracts).mul(instrument.multiplier!).mul(price.sub(f.settlementPrice)));
        add('cash',vm);realize(vm);post('cash',vm,f.openingId);post('realized_pnl',vm.neg(),f.openingId);
        f.variation=checked(new D(f.variation).add(vm),'cumulative variation');f.settlementPrice=price.toFixed();
        if(e.type==='FUTURES_CLOSE'){
          if(retain)disposals.push({id:JSON.stringify([e.id,f.openingId]),portfolioId:e.portfolioId,instrumentId:instrument.id,lotId:f.openingId,buyEventId:f.openingId,saleEventId:e.id,acquiredDate:f.openedDate,disposedDate:e.effectiveDate,method:'FUTURES_CLOSE',quantity:f.contracts,originalQuantity:f.contracts,originalCost:'0',originalAccruedCost:'0',originalAcquisitionFees:'0',cost:'0',proceeds:f.variation,accruedCost:'0',accruedProceeds:'0',realizedPnl:f.variation,fees:'0',earnedInterest:'0',acquisitionFees:'0'});
          delete position.future;position.quantity='0';
        }
      }
    }
  }
  if(new D(book.cash).lt(0))throw new Error('Insufficient cash');
  return ()=>{
    state.cash=book.cash;state.receivable=book.receivable;state.income=book.income;state.realizedPnl=book.realizedPnl;
    if(state.collateral!==undefined||e.type==='FUTURES_MARGIN')state.collateral=book.collateral;
    if(declarations)state.distributions=declarations;
    for(const [id,p] of edits)state.positions.set(id,p);
    if(retain){for(const r of incomes)state.lotIncome!.push(Object.freeze(r));for(const r of adjustments)state.basisAdjustments!.push(Object.freeze(r));for(const r of disposals)state.disposals!.push(Object.freeze(r))}
  };
}
