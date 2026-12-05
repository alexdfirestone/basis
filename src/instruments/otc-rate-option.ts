import type { InstrumentModule } from '../core/types.js';
import { decimal,validDate } from '../core/money.js';
import { validateOtcInstrument } from '../core/otc-terms.js';

export const rateOptionModule:InstrumentModule={
  assetClass:'otc-rate-option',
  validate:validateOtcInstrument,
  tradePrincipal(){throw new Error('Use the rate option opening premium and explicit settlement events');},
  accruedInterest(_instrument,_quantity,date){validDate(date);return '0';},
  marketValue(_instrument,quantity,price,date){validDate(date);return decimal(quantity,'signed option quantity').mul(decimal(price,'clean supplied option value')).toFixed();},
};
