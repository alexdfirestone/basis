import type {Decimal} from 'decimal.js';

/** The registered USD legal-share and cash-note agreements have no broker rounding election. */
export function requireTradeCents(amount:Decimal, component:string):void {
  if (!amount.isFinite() || amount.decimalPlaces() > 2) {
    throw new Error(component + ' must be exactly representable in USD cents');
  }
}

export function checkProfileTradeCash(side:'BUY'|'SELL',principal:Decimal,accrued:Decimal,fee:Decimal):void {
  requireTradeCents(principal,'Clean trade principal');
  requireTradeCents(fee,'Paid trade fee');
  const gross = principal.add(accrued);
  requireTradeCents(side === 'BUY' ? gross.add(fee) : gross.sub(fee),'Settlement invoice');
}
