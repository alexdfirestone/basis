import { supportedSecurityCurrency } from '../core/security-currency.js';
import type { InstrumentModule } from '../core/types.js';
import { positive, validDate } from '../core/money.js';

export const equityModule: InstrumentModule = {
  assetClass: 'equity',
  validate(instrument) {
    if (typeof instrument.id !== 'string' || !instrument.id.trim() || instrument.assetClass !== 'equity' || !supportedSecurityCurrency(instrument.currency)) throw new Error('Invalid equity instrument');
  },
  tradePrincipal(_instrument, quantity, price) { return positive(quantity, 'quantity', true).mul(positive(price, 'price', true)).toFixed(); },
  accruedInterest(_instrument, quantity, date) {
    positive(quantity, 'quantity', true);
    validDate(date);
    return '0';
  },
  marketValue(instrument, quantity, price, date) {
    validDate(date);
    return this.tradePrincipal(instrument, quantity, price);
  },
};

export const nativeEquityAccruedInterest = equityModule.accruedInterest;

export const originalEquityMethods = Object.freeze({ ...equityModule });
