import type {InstrumentModule} from '../core/types.js';
import {privateFundTerms} from '../core/private-fund-types.js';

export const privateFundModule:InstrumentModule={
  assetClass:'private-fund',
  validate(instrument){
    if(typeof instrument.id!=='string'||!instrument.id.length||instrument.assetClass!=='private-fund'||instrument.currency!=='USD'||Object.keys(instrument).some(k=>!['id','name','currency','assetClass','privateFundTerms'].includes(k)))throw Error('Invalid registered USD LP instrument');
    privateFundTerms.parse(instrument.privateFundTerms);
  },
  tradePrincipal(){throw Error('Registered LP interest requires a confirmed notice');},
  accruedInterest(){throw Error('Registered LP interest has no per-unit accrual');},
  marketValue(){throw Error('Registered LP interest requires a holder-specific supplied NAV statement');}
};
