import { planRateOption,rateOptionOpening,validateSwaptionDelivery } from './otc-rate-options.js';
import { planCreditEvent,validatePhysicalBond } from './otc-credit.js';
import { planXccy } from './otc-xccy.js';
import { registerTrsDistribution,resetTrs } from './otc-trs.js';
import { D,assertLedgerAmount,decimal,positive,validDate } from './money.js';
import { currencyBook } from './term-contracts.js';
import { checkOvernightRate,ndfCash,overnightAccrual } from './otc-accrual.js';
import type { AccountingEvent,Instrument,PortfolioState,Position } from './types.js';
import type { ExchangeLeg,OtcClaim,OtcEventType,OtcLeg,OtcLot,OtcTerms } from './otc-types.js';

type Money=InstanceType<typeof D>;
export type OtcPost=(account:string,signed:Money,lotId?:string,claimId?:string,currency?:string,local?:Money,postingInstrumentId?:string)=>void;
const d=(x:string|number=0)=>new D(x);
const checked=(v:Money)=>{assertLedgerAmount(v);return v.toFixed()};
const common=['id','type','portfolioId','instrumentId','effectiveDate','recordedAt','supersedes'];
const actionFields:Record<OtcEventType,string[]>={
  OTC_OPEN:['quantity','side','fee'],OTC_TERMINATE:['otcLotId','quantity','closeValue','paymentDate'],
  NDF_FIX:['otcLotId','fixingRate','fixingSourceId'],FX_SWAP_EXCHANGE:['otcLotId','phase','fxRates'],
  OIS_RATE:['otcLotId','observationDate','benchmarkRate','fixingSourceId'],OIS_RESET:['otcLotId','periodEnd'],
  CAPLET_FIX:['otcLotId','benchmarkRate','fixingSourceId'],SWAPTION_EXERCISE:['otcLotId','benchmarkRate','fixingSourceId','cashAnnuity','exerciseSwapFairValue'],SWAPTION_LAPSE:['otcLotId'],
  CDS_TRIGGER:['otcLotId','creditEventType','fixingSourceId','referencePrice'],CDS_AUCTION:['otcLotId','auctionPrice','fixingSourceId'],
  CDS_PHYSICAL_SETTLE:['otcLotId','referencePrice','fixingSourceId','bondLotId'],CDS_PREMIUM_RESET:['otcLotId','periodEnd'],
  XCCY_EXCHANGE:['otcLotId','phase','usdAmount','foreignAmount','fxRate','fixingSourceId'],XCCY_NOTIONAL_RESET:['otcLotId','newForeignNotional','fxRate','fixingSourceId'],
  XCCY_COUPON_RESET:['otcLotId','periodEnd','fxRate','fixingSourceId'],XCCY_PAYMENT:['otcLotId','obligationId','usdAmount','foreignAmount','fxRate','fixingSourceId','fee'],
  TRS_DISTRIBUTION:['otcLotId','cashPerShare','sourceCorporateEventId'],TRS_RESET:['otcLotId','periodEnd','referencePrice','fixingSourceId'],
  OTC_PAYMENT:['otcLotId','obligationId','amount','fee','grossPayAmount','grossReceiveAmount'],
};
const gid=(lot:string,event:string,role:string)=>JSON.stringify([lot,event,role]);
function nonempty(s:string|undefined,field:string):string {if(!s)throw new Error('Missing OTC '+field);return s}
function cashAmount(s:string|undefined,field:string){const v=positive(s,field,true);if(v.decimalPlaces()>2)throw new Error('USD cash amount off minor-unit grid');return v}
function fxValue(code:string,rates:AccountingEvent['fxRates']) {
  if(code==='USD'){if(rates?.USD!==undefined&&!positive(rates.USD,'USD rate').eq(1))throw new Error('USD FX must equal one');return d(1);}
  return positive(rates&&Object.hasOwn(rates,code)?rates[code]:undefined,'USD per '+code);
}
export function planOtcEvent(state:PortfolioState,e:AccountingEvent,type:OtcEventType,instruments:Map<string,Instrument>,post:OtcPost,retain:boolean,pooledInstruments:Set<string>|undefined,hasEventId:(id:string)=>boolean) {
  if(Object.keys(e).some(k=>!common.includes(k)&&!actionFields[type].includes(k)))throw new Error('Unsupported field for '+type);
  const i=instruments.get(nonempty(e.instrumentId,'instrument ID')),terms=i?.otcTerms;
  if(!i||!terms)throw new Error('Explicit OTC instrument terms required');
  const prior=state.positions.get(i.id),position:Position=prior?{...prior,otcLots:structuredClone(prior.otcLots!)}:
    {instrumentId:i.id,quantity:'0',lots:[],realizedPnl:'0',income:'0',otcLots:[]};
  const lots=position.otcLots!,id=type==='OTC_OPEN'?e.id:nonempty(e.otcLotId,'lot ID');
  let lot=lots.find(l=>l.openingId===id);
  let cash=d(state.cash),income=d(state.income),realized=d(state.realizedPnl),receivable=d(state.receivable),payable=d(state.payable),fees=d(state.fees);
  let commitExchange:(()=>void)|undefined;
  const usd=(account:string,value:Money,claimId?:string)=>post(account,value,id,claimId,'USD',value);
  function charge(value:Money){
    cash=cash.sub(value); fees=fees.add(value);usd('cash',value.neg());usd('fees',value);
  }
  function createClaim(l:OtcLot,groupId:string,kind:OtcClaim['kind'],amount:Money,paymentDate:string) {
    const id=kind==='NET'?groupId:gid(l.openingId,e.id,kind);
    const signedUsd=checked(amount);const receive=amount.gte(0);
    if(receive)receivable=receivable.add(amount);else payable=payable.sub(amount);
    usd(receive?'otc_receivable':'otc_payable',amount,id);
    l.claims.push({id,groupId,openingId:l.openingId,kind,originEventId:e.id,effectiveDate:e.effectiveDate,paymentDate,currency:'USD',
      signedUsd,remainingSignedUsd:signedUsd,status:amount.isZero()?'NO_CASH_DUE':'OPEN'});
    return id;
  }
  function registerGroup(l:OtcLot,legs:OtcLeg[],group:string,paymentDate:string,policy:'GROSS_PREFUNDED'|'NET_SAME_CONTRACT') {
    const net=legs.reduce((sum,row)=>sum.add(row.signedUsd),d());
    if(policy==='GROSS_PREFUNDED')for(const leg of legs)createClaim(l,group,leg.role,d(leg.signedUsd),paymentDate);
    else createClaim(l,group,'NET',net,paymentDate);
    return net;
  }
  if(type==='OTC_OPEN'){
    if(terms.profile==='USD_CDS_V1'&&terms.settlementMode==='PHYSICAL_BOND')validatePhysicalBond(terms,instruments);
    if(terms.profile==='USD_EQUITY_TRS_V1'){
      const reference=instruments.get(terms.referenceSecurityId);
      if(reference?.assetClass!=='equity'||reference.currency!=='USD')throw new Error('TRS opening requires a registered USD reference equity');
    }
    if(lot||e.effectiveDate!==i.issueDate||(e.side!=='LONG'&&e.side!=='SHORT'))throw new Error('OTC position requires explicit side on issue date');
    const quantity=positive(e.quantity,'contract quantity').toFixed(),fee=cashAmount(e.fee??'0','opening fee');
    lot={portfolioId:state.portfolioId,instrumentId:i.id,openingId:id,openedDate:e.effectiveDate,profile:terms.profile,side:e.side,originalQuantity:quantity,remainingQuantity:quantity,
      ...(terms.profile==='USD_CDS_V1'?{credit:{status:'ACTIVE' as const,premiumResets:[]}}:{}),...(terms.profile==='USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1'?{xccy:{foreignNotional:terms.initialForeignNotional,carryingUsd:'0',claimFxRealized:'0',transfers:[],coupons:[],payments:[]}}:{}),...(terms.profile==='USD_EQUITY_TRS_V1'?{trsResets:[],trsDistributions:[]}:{}),openingFeeUsd:fee.toFixed(),cleanRealized:'0',income:'0',claims:[],resets:[],settlements:[],exchanges:[],closures:[],fixings:[]};
    if(terms.profile==='USD_RATE_CAP_FLOOR_V1'||terms.profile==='USD_EUROPEAN_SWAPTION_V1'){
      if(terms.profile==='USD_EUROPEAN_SWAPTION_V1'&&terms.settlementMode==='PHYSICAL_OIS')validateSwaptionDelivery(terms,instruments);
      lot.option=rateOptionOpening(terms,lot);const premium=d(lot.option.originalPremiumBasisUsd);
      cash=cash.sub(premium);usd('cash',premium.neg());usd('otc_option_basis',premium);
    }
    charge(fee);lots.push(lot);
  }else{
    if(!lot||lot.closedDate&&type!=='OTC_PAYMENT'&&type!=='XCCY_PAYMENT'&&type!=='CDS_PHYSICAL_SETTLE')throw new Error('Unknown or closed OTC lot');
    const sign=lot.side==='LONG'?1:-1,remaining=d(lot.remainingQuantity);
    if(type==='CAPLET_FIX'||type==='SWAPTION_EXERCISE'||type==='SWAPTION_LAPSE'){
      if(terms.profile!=='USD_RATE_CAP_FLOOR_V1'&&terms.profile!=='USD_EUROPEAN_SWAPTION_V1')throw new Error('OTC rate option profile required');
      commitExchange=planRateOption(state,lot,terms,e,type,instruments,post,hasEventId);
    }else if(type==='CDS_TRIGGER'||type==='CDS_AUCTION'||type==='CDS_PHYSICAL_SETTLE'||type==='CDS_PREMIUM_RESET'){
      if(terms.profile!=='USD_CDS_V1')throw new Error('Named credit swap profile required');
      commitExchange=planCreditEvent(state,lot,terms,e,type,instruments,post,retain,pooledInstruments?.has(terms.deliverableInstrumentId??'')??false,hasEventId);
    }else if(type==='XCCY_EXCHANGE'||type==='XCCY_NOTIONAL_RESET'||type==='XCCY_COUPON_RESET'||type==='XCCY_PAYMENT'){
      if(terms.profile!=='USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1')throw new Error('XCCY profile required');
      commitExchange=planXccy(state,lot,terms,e,type,instruments,post);
    }else if(type==='NDF_FIX'||type==='OTC_TERMINATE'){
      if(terms.profile!=='USD_SETTLED_NDF_V1')throw new Error('NDF profile required');
      const fix=type==='NDF_FIX',kind=fix?'NDF':'EARLY_TERMINATION';
      const quantity=fix?remaining:positive(e.quantity,'termination quantity');
      if(quantity.gt(remaining)||(fix?e.effectiveDate!==terms.fixingDate:e.effectiveDate>=terms.fixingDate))throw new Error('Invalid fixing date or early termination quantity');
      const paymentDate=fix?terms.paymentDate:e.paymentDate!;validDate(paymentDate);
      if(paymentDate<e.effectiveDate)throw new Error('Claim due date precedes recognition');
      let value:Money;
      if(fix){
        const rate=positive(e.fixingRate,'NDF fixing rate').toFixed(),source=nonempty(e.fixingSourceId,'fixing source');
        value=d(ndfCash(terms,quantity.toFixed(),rate,lot.side));
        lot.fixings.push({eventId:e.id,recordedAt:e.recordedAt,effectiveDate:e.effectiveDate,observationDate:terms.fixingDate,rate,sourceId:source});
      }else value=quantity.mul(decimal(e.closeValue!,'agreed clean closeout')).mul(sign).toDecimalPlaces(2);
      const obligationId=createClaim(lot,gid(id,e.id,kind),kind,value,paymentDate);
      usd('otc_derivative_realized',value.neg(),obligationId);realized=realized.add(value);
      lot.cleanRealized=checked(d(lot.cleanRealized).add(value));lot.remainingQuantity=remaining.sub(quantity).toFixed();
      lot.closures.push({eventId:e.id,date:e.effectiveDate,quantity:quantity.toFixed(),kind,signedUsd:value.toFixed(),obligationId,...(fix?{}:{closeValue:e.closeValue})});
    }else if(type==='FX_SWAP_EXCHANGE'){
      if(terms.profile!=='FX_SWAP_DELIVERABLE_V1')throw new Error('Deliverable FX swap profile required');
      const phase=lot.exchanges.length?'FAR':'NEAR',leg:ExchangeLeg=phase==='NEAR'?terms.near:terms.far;
      if(e.phase!==phase||e.effectiveDate!==leg.date)throw new Error('Contractual FX exchange date or phase mismatch');
      const pay=sign===1?leg.payCurrency:leg.receiveCurrency,receive=sign===1?leg.receiveCurrency:leg.payCurrency;
      if(!e.fxRates||Object.keys(e.fxRates).some(k=>k!==pay&&k!==receive))throw new Error('Only exchange currencies may be supplied');
      const payRate=fxValue(pay,e.fxRates),receiveRate=fxValue(receive,e.fxRates),paid=remaining.mul(sign===1?leg.payAmount:leg.receiveAmount),got=remaining.mul(sign===1?leg.receiveAmount:leg.payAmount);
      checked(paid);checked(got);
      const pv=paid.mul(payRate).toDecimalPlaces(18),rv=got.mul(receiveRate).toDecimalPlaces(18);
      let cost=d(),currency=pay,local=paid.neg();
      const book=currencyBook(state,instruments,(account,v)=>{
        if(account==='realized_pnl')post('cash_fx_realized',v,id,undefined,currency,d());
        else{if(currency===pay)cost=v.neg();post(account,v,id,undefined,currency,local);}
      });
      book.move(pay,paid,pv,false);post('otc_exchange_clearing',pv,id,undefined,pay,paid);
      currency=receive;local=got;book.move(receive,got,rv,true);post('otc_exchange_clearing',rv.neg(),id,undefined,receive,got.neg());
      const gain=rv.sub(pv);
      usd('otc_exchange_clearing',gain);usd('otc_derivative_realized',gain.neg());commitExchange=book.commitPlan(gain);
      lot.cleanRealized=checked(d(lot.cleanRealized).add(gain));lot.exchanges.push({eventId:e.id,effectiveDate:e.effectiveDate,phase,payCurrency:pay,receiveCurrency:receive,
        payAmount:paid.toFixed(),receiveAmount:got.toFixed(),payRate:payRate.toFixed(),receiveRate:receiveRate.toFixed(),payValueUsd:pv.toFixed(),receiveValueUsd:rv.toFixed(),
        releasedCashBasisUsd:cost.toFixed(),cashRealizedFx:pv.sub(cost).toFixed(),derivativeRealized:gain.toFixed()});
      if(phase==='FAR')lot.remainingQuantity='0';
    }else if(type==='TRS_DISTRIBUTION'||type==='TRS_RESET'){
      if(terms.profile!=='USD_EQUITY_TRS_V1')throw new Error('Equity TRS profile required');
      if(type==='TRS_DISTRIBUTION')registerTrsDistribution(terms,lot,e);
      else{
        const p=terms.periods[lot.trsResets!.length],reset=resetTrs(terms,lot,e);
        const net=registerGroup(lot,reset.legs,reset.groupId,p.paymentDate,terms.settlementPolicy);
        for(const leg of reset.legs)usd('otc_'+leg.role.toLowerCase(),d(leg.signedUsd).neg(),leg.id);
        const gain=d(reset.legs[0].signedUsd),earned=net.sub(gain);
        lot.cleanRealized=checked(d(lot.cleanRealized).add(gain));realized=realized.add(gain);
        lot.income=checked(d(lot.income).add(earned));income=income.add(earned);
        lot.trsResets!.push(reset);if(lot.trsResets!.length===terms.periods.length)lot.remainingQuantity='0';
      }
    }else if(type==='OIS_RATE'||type==='OIS_RESET'){
      if(terms.profile!=='USD_SOFR_OIS_V1')throw new Error('SOFR OIS profile required');
      const p=terms.periods[lot.resets.length];
      if(type==='OIS_RATE'){
        const obs=e.observationDate!,rate=decimal(e.benchmarkRate!,'overnight annual rate');validDate(obs);
        if(obs>e.effectiveDate||!terms.businessDates.includes(obs)||lot.fixings.some(f=>f.observationDate===obs))throw new Error('Future, unrelated or duplicated overnight observation');
        checkOvernightRate(terms,obs,rate.toFixed());
        lot.fixings.push({eventId:e.id,effectiveDate:e.effectiveDate,recordedAt:e.recordedAt,observationDate:obs,rate:rate.toFixed(),sourceId:nonempty(e.fixingSourceId,'rate source')});
      }else{
        if(!p||p.end!==e.effectiveDate||e.periodEnd!==p.end)throw new Error('Wrong contractual OIS period end');
        const accrual=overnightAccrual(terms,lot,p,p.end),group=gid(id,e.id,'OIS');
        const legs:OtcLeg[]=[{id:gid(id,e.id,'FIXED'),role:'FIXED',signedUsd:accrual.fixedCash},{id:gid(id,e.id,'FLOATING'),role:'FLOATING',signedUsd:accrual.floatingCash}];
        const net=registerGroup(lot,legs,group,p.paymentDate,terms.settlementPolicy);
        for(const leg of legs)usd('otc_'+leg.role.toLowerCase()+'_interest',d(leg.signedUsd).neg(),leg.id);
        lot.resets.push({eventId:e.id,periodEnd:p.end,groupId:group,legs,fixedAnalytic:accrual.fixed,floatingAnalytic:accrual.floating,
          roundingIncome:net.sub(accrual.fixed).sub(accrual.floating).toFixed(),fixingIds:accrual.fixingIds});
        lot.income=checked(d(lot.income).add(net));income=income.add(net);
        if(lot.resets.length===terms.periods.length){
          lot.remainingQuantity='0';
          if(lot.acquiredBasisUsd!==undefined){
            const basis=d(lot.acquiredBasisUsd);lot.acquiredBasisUsd='0';lot.cleanRealized=checked(d(lot.cleanRealized).sub(basis));
            realized=realized.sub(basis);usd('otc_acquired_swap_basis',basis.neg());usd('otc_derivative_realized',basis);
          }
        }
      }
    }else{
      if(terms.profile==='USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1')throw new Error('XCCY requires confirmed gross currency settlement');
      const group=nonempty(e.obligationId,'settlement group'),all=lot.claims.filter(r=>r.groupId===group),claims=all.filter(r=>r.status==='OPEN');
      if(!claims.length||claims.some(r=>r.paymentDate>e.effectiveDate||r.kind==='PHYSICAL_PAR'||r.kind==='PHYSICAL_SECURITY'))throw new Error('Unknown, paid or not-yet-due OTC claim');
      const payment=claims.reduce((v,c)=>v.add(D.max(0,d(c.remainingSignedUsd).neg())),d());
      const receipt=claims.reduce((v,c)=>v.add(D.max(0,d(c.remainingSignedUsd))),d()),net=receipt.sub(payment);
      const fee=cashAmount(e.fee??'0','payment fee'),policy='settlementPolicy' in terms?terms.settlementPolicy:'SINGLE';
      if(!cashAmount(e.amount,'confirmed net magnitude').eq(net.abs()))throw new Error('OTC settlement confirmation mismatch');
      if(policy==='GROSS_PREFUNDED'){
        if(!cashAmount(e.grossPayAmount,'gross payment').eq(payment)||!cashAmount(e.grossReceiveAmount,'gross receipt').eq(receipt)||cash.lt(payment.add(fee)))throw new Error('Gross settlement requires confirmed and prefunded gross legs');
        usd('cash',payment.neg(),group);usd('cash',receipt,group);
      }else{
        if(e.grossPayAmount!==undefined||e.grossReceiveAmount!==undefined)throw new Error('Unexpected gross confirmation');
        usd('cash',net,group);
      }
      cash=cash.add(net);charge(fee);
      for(const c of claims){const v=d(c.remainingSignedUsd),receive=v.gt(0);
        if(receive)receivable=receivable.sub(v);else payable=payable.add(v);
        usd(receive?'otc_receivable':'otc_payable',v.neg(),c.id);
        c.remainingSignedUsd='0';c.status='PAID';c.paymentId=e.id;c.paidDate=e.effectiveDate;
      }
      lot.settlements.push({eventId:e.id,effectiveDate:e.effectiveDate,groupId:group,policy,grossPayUsd:payment.toFixed(),grossReceiveUsd:receipt.toFixed(),
        cashDeltaUsd:net.toFixed(),feeUsd:fee.toFixed(),claimIds:claims.map(c=>c.id)});
    }
    if(!lot.closedDate&&d(lot.remainingQuantity).isZero())lot.closedDate=e.effectiveDate;
  }
  if(cash.lt(0))throw new Error('Insufficient unrestricted USD cash');
  position.quantity=checked(lots.reduce((q,l)=>q.add(d(l.remainingQuantity).mul(l.side==='LONG'?1:-1)),d()));
  position.realizedPnl=checked(lots.reduce((q,l)=>q.add(l.cleanRealized),d()));position.income=checked(lots.reduce((q,l)=>q.add(l.income),d()));
  const balances={cash:checked(cash),realizedPnl:checked(realized),receivable:checked(receivable),payable:checked(payable),income:checked(income),fees:checked(fees)};
  return ()=>{Object.assign(state,balances);commitExchange?.();state.positions.set(i.id,position)};
}
