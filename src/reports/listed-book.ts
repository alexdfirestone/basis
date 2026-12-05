import {D,decimal} from '../core/money.js';
import {futuresAttribution,futuresVariation} from '../core/listed-futures.js';
import type {ListedPosting} from '../core/listed-position.js';

/** Exact fractions preserve nonterminating returns without a decimal approximation. */
function reduce(n:bigint,d:bigint):string {
  if(!d)throw new Error('Zero return denominator');
  if(d<0n){n=-n;d=-d;}
  let a=n<0n?-n:n,b=d;
  while(b){[a,b]=[b,a%b];}
  return d===a?String(n/a):String(n/a)+'/'+String(d/a);
}
function parts(s:string):[bigint,bigint]{
  if(s.includes('/')){const [n,d]=s.split('/');return [BigInt(n),BigInt(d)];}
  const places=s.split('.')[1]?.length??0;return [BigInt(s.replace('.','')),10n**BigInt(places)];
}
function grossReturn(net:string,prior:string):string{
  const [n,d]=parts(net),[p,q]=parts(prior);
  return reduce(n*q,p*d);
}
function chain(first:string,second:string):string {
  const [a,b]=parts(first),[c,d]=parts(second);return reduce(a*c,b*d);
}
function net(gross:string):string{const [a,b]=parts(gross);return reduce(a-b,b);}
export interface ListedEndpoint {nav:string|null;linkedGross:string|null}
export function reportListedBook(tx:ListedPosting,previous?:ListedEndpoint) {
  const s=tx.state,t=s.terms,positions=new Map<string,{quantity:string;basis:string;marketValue:string|null}>();
  let total=new D(0),basis=new D(0),complete=true;
  const lots=[...s.lots.values()].map(l=>{
    const mark=s.marks.get(l.instrument),history=s.futures.get(l.id);
    let value:string|null;
    if(l.kind==='pending')value=s.claims.get(l.id)!.value;
    else{
      if(mark===undefined)throw new Error('Missing supplied market observation for '+l.instrument);
      const quantity=decimal(l.quantity);
      if(l.kind==='future'&&t.profile==='CME_NORMAL_USD_V1')value=futuresVariation(history!,decimal(mark),decimal(t.priceFactor)).toFixed();
      else if(l.kind==='option'&&t.profile==='PREMIUM_PAID_USD_V1')value=quantity.mul(mark).mul(t.multiplier).toFixed();
      else value=quantity.mul(mark).div(l.kind==='bond'?100:1).toFixed();
    }
    if(value===null)complete=false;else total=total.plus(value);
    basis=basis.plus(l.basis);
    const row=positions.get(l.instrument)??{quantity:'0',basis:'0',marketValue:'0'};
    row.quantity=new D(row.quantity).plus(l.quantity).toFixed();row.basis=new D(row.basis).plus(l.basis).toFixed();
    row.marketValue=row.marketValue===null||value===null?null:new D(row.marketValue).plus(value).toFixed();positions.set(l.instrument,row);
    return {id:l.id,opened:l.opened,instrument:l.instrument,kind:l.kind,quantity:l.quantity,basis:l.basis,lineage:l.lineage,
      marketValue:value,...(history?{lastSettlementOrEntry:history.anchor}:{})};
  });
  const cash=tx.balance('cash'),restricted=tx.balance('restrictedCash'),accrued=tx.balance('purchasedAccrued');
  const nav=complete?cash.plus(restricted).plus(accrued).plus(total).toFixed():null;
  const flow=tx.journal.filter(r=>r.account==='contributedCapital').reduce((v,r)=>v.plus(r.credit).minus(r.debit),new D(0));
  const gross=previous?.nav&&previous.nav!=='0'&&nav!==null?grossReturn(new D(nav).minus(flow).toFixed(),previous.nav):null;
  const linkedGross=previous?(gross!==null&&previous.linkedGross!==null?chain(previous.linkedGross,gross):null):(nav===null?null:'1');
  const variation=tx.balance('variationPnl').neg(),option=tx.balance('optionPnl').neg(),security=tx.balance('securityPnl').neg();
  const claims=Object.fromEntries([...s.claims].map(([id,c])=>[id,{status:c.status,shares:c.shares,fixedStrikeCash:c.fixedStrikeCash,determinedCash:c.determinedCash,source:c.source}]));
  const estimateSources=Object.fromEntries([...s.claims].filter(([,c])=>c.estimateSource&&c.status==='AWAITING_DETERMINATION').map(([id,c])=>[id,c.estimateSource!]));
  return {after:tx.id,date:tx.date,cash:cash.toFixed(),restrictedCash:restricted.toFixed(),purchasedAccrued:accrued.toFixed(),externalFlow:flow.toFixed(),
    netContributed:tx.balance('contributedCapital').neg().toFixed(),fees:tx.balance('feeExpense').toFixed(),ordinaryIncome:tx.balance('income').neg().toFixed(),
    realized:{variation:variation.toFixed(),option:option.toFixed(),security:security.toFixed(),total:variation.plus(option).plus(security).toFixed()},
    marketValue:complete?total.toFixed():null,unrealized:complete?total.minus(basis).toFixed():null,nav,valuationStatus:complete?'COMPLETE':'MISSING_CLAIM_MARK',
    dailyReturn:gross===null?null:net(gross),linkedReturn:linkedGross===null?null:net(linkedGross),linkedGross,lots,positions:Object.fromEntries(positions),
    closedLots:s.closed,claims,estimateSources,journal:tx.journal,...(t.profile==='CME_NORMAL_USD_V1'?{variationByLot:Object.fromEntries([...s.futures].map(([id,l])=>{
      const a=futuresAttribution(l,decimal(t.priceFactor));return [id,{eventCash:tx.eventVariation.get(id)??'0',cumulativeCash:l.cumulativeVariation,
        attributedToRemainingContracts:a.remaining,attributedToClosedContracts:a.closed}];
    }))}:{})};
}
