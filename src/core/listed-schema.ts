import { z } from 'zod';
import {decimal,validDate} from './money.js';

const number=z.string().refine(v=>{try {decimal(v);return true;} catch{return false;}},{abort:true});
const id=z.string().min(1).max(512);
const date=z.string().refine(v=>{try {validDate(v);return true;}catch{return false;}},{abort:true});
const pos=number.refine(v=>decimal(v).gt(0));
const nonnegative=number.refine(v=>decimal(v).gte(0));
const fee=nonnegative.optional();
const base={currency:z.literal('USD'),feePolicy:z.literal('EXPENSE'),selection:z.literal('LOT_ID'),cashPolicy:z.literal('PREFUNDED_USD_V1')};
const treasury=z.object({conversionFactor:pos,face:pos,couponRate:nonnegative,frequency:z.number().int().positive(),
  periodDays:z.number().int().positive(),accruedDays:z.number().int().nonnegative(),accruedPer1000Places:z.literal(5),
  bond:id,quoteConvention:z.literal('clean-per-100-face'),finalSettlement:number}).strict();
const leg=z.union([z.object({instrument:id,units:pos,basisWeight:pos.optional()}).strict(),
  z.object({currency:z.literal('USD'),fixedCash:nonnegative,cashInLieu:nonnegative}).strict()]);
export const listedTerms=z.discriminatedUnion('profile',[
  z.object({...base,profile:z.literal('CME_NORMAL_USD_V1'),priceFactor:pos,contractMonths:z.array(id).optional(),treasury:treasury.optional()}).strict(),
  z.object({...base,profile:z.literal('PREMIUM_PAID_USD_V1'),optionType:z.enum(['CALL','PUT']),
    exerciseStyle:z.enum(['AMERICAN','EUROPEAN']),delivery:z.enum(['CASH','PHYSICAL','ADJUSTED_PHYSICAL','DELAYED_ADJUSTED']),
    strike:pos,multiplier:pos,expiry:date,basisPolicy:z.literal('PREMIUM_TRANSFER_TO_DELIVERABLE'),
    deliverable:z.array(leg).optional(),initialShares:pos.optional(),oldSymbol:id.optional(),adjustedSymbol:id.optional()}).strict()
]);
export type ListedTerms=z.infer<typeof listedTerms>;
const lot=id,contracts=pos,signedContracts=number,price=number,instrument=id;
const target={lot,contracts,fee};
const physical={...target,underlyingLot:id,suppliedSpot:nonnegative,suppliedOptionMark:nonnegative};
const pending={...target,claim:id,suppliedBasketValue:nonnegative.nullable(),estimateSource:id.optional()};
function action<T extends string,S extends z.ZodRawShape>(op:T,fields:S){return z.object({op:z.literal(op),...fields}).strict();}
export const listedInstruction=z.discriminatedUnion('op',[
  action('contribute',{amount:pos}),action('markAndContribute',{amount:pos,instrument,price:nonnegative}),
  action('payEquityDividend',{instrument,quantity:pos,dividendPerUnit:nonnegative}),
  action('buySecurity',{instrument,lot,price:nonnegative,units:pos}),action('observation',{reason:id.optional(),suppliedSpot:nonnegative.optional()}),
  action('margin',{instrument,amount:number}),action('openFuture',{instrument,lot,signedContracts,price,closingMark:number.optional(),fee}),
  action('closeFuture',{instrument,lot,contracts,price,closingMark:number.optional(),fee}),action('settleFuture',{instrument,price}),
  action('cashTerminateFuture',{instrument,lot,price,fee}),action('rollFuture',{old:id,new:id,closeLots:z.array(id).nonempty(),closePrice:price,lot,openPrice:price,signedContracts,closeFee:fee,openFee:fee}),
  action('deliverTreasury',{futureLot:id,bondLot:id,intentionSettlementPrice:nonnegative,cleanBondMark:nonnegative,fee}),
  action('buyBond',{lot,face:pos,cleanPrice:nonnegative,accrued:nonnegative}),action('sellDeliveredBond',{lot,face:pos,cleanPrice:nonnegative,accrued:nonnegative,fee}),
  action('openOption',{instrument,lot,signedContracts,premium:nonnegative,fee}),action('closeOption',{...target,premium:nonnegative}),
  action('exerciseCash',{...target,underlyingFixing:nonnegative}),action('assignCash',{...target,underlyingFixing:nonnegative}),
  action('exercisePhysical',physical),action('assignPhysical',physical),action('exerciseBasket',{...target,receiveLots:z.array(id).min(1),securityMarks:z.record(id,nonnegative)}),
  action('exercisePending',pending),action('assignPending',pending),action('lapse',{...target,observed:z.literal(true),underlyingFixing:nonnegative.optional()}),
  action('adjustDeliverable',{instrument,source:id,shares:pos,strikeMultiplier:pos,status:z.literal('DELAYED'),symbolChangeDate:date,symbol:id,suppliedOptionMark:nonnegative}),
  action('determineCash',{claim:id,source:id,cashPerContract:nonnegative}),action('payClaim',{claim:id,fee})
]);
export type ListedInstruction=z.infer<typeof listedInstruction>;
