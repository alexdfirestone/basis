import { Decimal } from 'decimal.js';
import { D } from '../core/money.js';

// Report allocation uses a wider accumulator than accounting arithmetic so a final
// residual can preserve the position's complete reported decimal value.
export const AllocationDecimal = Decimal.clone({ precision: D.precision + 64, rounding: Decimal.ROUND_HALF_EVEN });
