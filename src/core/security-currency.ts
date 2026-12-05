import { allocateMoney } from './lots.js';
import { D, assertLedgerAmount, positive } from './money.js';
import type { PortfolioState, ReportRow } from './types.js';

export const securityCurrencyDigits = Object.freeze({USD:18, EUR:2, GBP:2, CAD:2, AUD:2, CHF:2, JPY:0});
export function supportedSecurityCurrency(code: unknown): code is keyof typeof securityCurrencyDigits {
  return typeof code === 'string' && Object.hasOwn(securityCurrencyDigits, code);
}
export function invoice(value: InstanceType<typeof D>, currency: string, cashPolicy?: 'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1') {
  if (!supportedSecurityCurrency(currency)) throw new Error('Unsupported security currency ' + currency);
  const amount = cashPolicy === 'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1'
    ? value.toDecimalPlaces(currency === 'USD' ? 2 : securityCurrencyDigits[currency], D.ROUND_HALF_EVEN)
    : value.toDecimalPlaces(securityCurrencyDigits[currency]);
  assertLedgerAmount(amount, 'local invoice');
  return amount;
}
export function markRate(currency: string, prices: Record<string,string>) {
  const key = 'FX:' + currency;
  return positive(Object.hasOwn(prices,key) ? prices[key] : undefined, key);
}
export function pendingCurrencyValuation(state: PortfolioState, prices: Record<string,string>) {
  const rows: NonNullable<ReportRow['pendingCurrencyBalances']> = [];
  let receivable = new D(state.receivable), payable = new D(state.payable), unrealized = new D(0);
  function value(tradeId: string, currency: string, side: 'SELL'|'BUY'|'DISTRIBUTION', localAmount: string, bookAmount: string) {
    const units = new D(localAmount);
    const market = units.isZero() ? units : units.mul(currency==='USD'?1:markRate(currency, prices)).toDecimalPlaces(18);
    const change = market.sub(bookAmount), gain = side === 'BUY' ? change.neg() : change;
    if (side === 'BUY') payable = payable.add(change);
    else receivable = receivable.add(change);
    unrealized = unrealized.add(gain);
    rows.push({tradeId,currency,side,localAmount,bookAmount,marketAmount:market.toFixed(),unrealizedPnl:gain.toFixed()});
  }
  for (const [id,pending] of state.pendingTrades) if (pending.currency) {
    value(id,pending.currency,pending.side,pending.localAmount!,pending.amount);
  }
  for (const [id,distribution] of state.distributions ?? []) if (distribution.currency) {
    value(id,distribution.currency,'DISTRIBUTION',distribution.localAmount!,distribution.amount);
  }
  const claims:NonNullable<ReportRow['cashClaims']>=[];
  const groups=new Map<string,typeof claims>();
  for(const c of state.cashClaims?.values()??[]){
    const row={...c,marketAmount:'0',unrealizedFx:'0'};claims.push(row);
    if(c.closeEventId)continue;
    const key=JSON.stringify([c.kind,c.parentClaimId??c.id,c.currency]);
    const group=groups.get(key)??[];group.push(row);groups.set(key,group);
  }
  for(const group of groups.values()){
    const weights=group.map(c=>new D(c.localAmount)),total=weights.reduce((sum,w)=>sum.add(w),new D(0));
    const currency=group[0].currency,market=currency==='USD'||total.isZero()?total:total.mul(markRate(currency,prices)).toDecimalPlaces(18);
    const amounts=total.isZero()?weights:allocateMoney(market,weights);
    for(const [k,c] of group.entries()){
      const gain=amounts[k].sub(c.bookAmount);
      c.marketAmount=amounts[k].toFixed();c.unrealizedFx=gain.toFixed();
      receivable=receivable.add(gain);unrealized=unrealized.add(gain);
    }
  }
  return {...(state.cashClaims?{claims}:{}),receivable:receivable.toFixed(),payable:payable.toFixed(),unrealized:unrealized.toFixed(),rows};
}

/** Nominal claim face translated at closing FX. Round the common issuer
 * obligation once, then allocate by the same entitlement units as payment. */
export function couponClaimValuation(state:PortfolioState,prices:Record<string,string>){
  const rows:NonNullable<ReportRow['couponClaims']>=[];
  const groups=new Map<string,NonNullable<ReportRow['couponClaims']>>();
  let market=new D(0),cost=new D(0);
  for(const c of state.couponClaims?.values()??[]){
    const row={...c,marketValue:'0',unrealizedFx:'0',valuationPolicy:'NOMINAL_FACE_AT_SPOT' as const};
    rows.push(row);
    if(c.status==='OPEN'){
      const group=groups.get(c.detachEventId)??[];group.push(row);groups.set(c.detachEventId,group);
    }
  }
  for(const group of groups.values()){
    const local=group.reduce((sum,c)=>sum.add(c.remainingLocalCarrying),new D(0)),currency=group[0].currency;
    const amount=currency==='USD'||local.isZero()?local:local.mul(markRate(currency,prices)).toDecimalPlaces(18);
    const portions=allocateMoney(amount,group.map(c=>new D(c.quantity)));
    for(const [k,row] of group.entries()){
      row.marketValue=portions[k].toFixed();row.unrealizedFx=portions[k].sub(row.remainingBaseCarrying).toFixed();
      cost=cost.add(row.remainingBaseCarrying);
    }
    market=market.add(amount);
  }
  return {rows,market:market.toFixed(),cost:cost.toFixed(),gain:market.sub(cost).toFixed()};
}
