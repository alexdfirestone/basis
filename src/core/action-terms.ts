import { z } from 'zod';
import { positive, validDate } from './money.js';
import type { Instrument, Lot } from './types.js';

const amount=z.string().regex(/^-?\d+(\.\d+)?$/);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const securityCashPolicy=z.literal('SECURITY_CASH_MINOR_V1');
export const rightTerms=z.object({parentInstrumentId:z.string().min(1),expiryDate:date,rightsPerShare:amount,
  transferability:z.enum(['NONTRANSFERABLE','TRANSFERABLE_ISSUANCE_ONLY'])}).strict();
const shareTerms={ratio:amount,cilPrice:amount,targetFxRate:amount.optional()};
export const actionTerms=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('REGISTER'),registeredQuantity:amount,exDate:date,deliveryDate:date}).strict(),
  z.object({kind:z.literal('SPLIT'),...shareTerms}).strict(),
  z.object({kind:z.literal('SPINOFF'),...shareTerms,allocation:z.discriminatedUnion('policy',[
    z.object({policy:z.literal('SUPPLIED_BASIS_FRACTION'),fraction:amount}).strict(),
    z.object({policy:z.literal('RELATIVE_FMV'),parentPrice:amount,childPrice:amount}).strict()])}).strict(),
  z.object({kind:z.literal('MIXED_MERGER'),...shareTerms,cashPerShare:amount,successorPrice:amount,
    book:z.union([
      z.object({policy:z.literal('FULL_REALIZATION_WITH_FV_SUCCESSOR')}).strict(),
      z.object({policy:z.literal('CARRYOVER_WITH_EXPLICIT_BOOT'),recognizedGainPerShare:amount}).strict(),
      z.object({policy:z.literal('CARRYOVER_WITH_EXPLICIT_BOOT'),recognizedGainByLot:z.array(z.object({lotId:z.string().min(1),amount}).strict()).min(1)}).strict()])}).strict(),
  z.object({kind:z.literal('FULL_TENDER'),price:amount,fee:amount.optional()}).strict(),
  z.object({kind:z.literal('BASIC_REQUEST'),shares:amount,deposit:amount}).strict(),
  z.object({kind:z.literal('BASIC_CONFIRM'),price:amount}).strict(),
  z.object({kind:z.literal('PARTIAL_TENDER'),quantity:amount,price:amount,fee:amount.optional()}).strict(),
  z.object({kind:z.literal('RIGHTS_ISSUE'),rightsPerUnit:amount,rounding:z.enum(['FLOOR_UNITS','UP_TO_EXERCISE_MULTIPLE'])}).strict(),
  z.object({kind:z.literal('RIGHTS_EXERCISE'),shares:amount,price:amount}).strict(),
  z.object({kind:z.literal('RIGHTS_EXPIRE')}).strict(),
  z.object({kind:z.literal('OVERSUB_REQUEST'),requestedShares:amount,deposit:amount}).strict(),
  z.object({kind:z.literal('OVERSUB_CONFIRM'),shares:amount,price:amount}).strict(),
  z.object({kind:z.literal('INCOME_DECLARE'),grossPerShare:amount,payDate:date}).strict(),
  z.object({kind:z.literal('INCOME_PAY'),grossAmount:amount,withheld:amount,treatment:z.enum(['RECOVERABLE_TAX','EXPENSE'])}).strict(),
  z.object({kind:z.literal('TAX_RECOVERY'),amount}).strict(),
  z.object({kind:z.literal('FUND_DEPOSIT'),amount}).strict(),
  z.object({kind:z.literal('FUND_CONFIRM'),units:amount,nav:amount}).strict(),
  z.object({kind:z.literal('FUND_REDEEM'),quantity:amount,price:amount,fee:amount.optional()}).strict(),
]);
export type ActionTerms=z.infer<typeof actionTerms>;
export type RightTerms=z.infer<typeof rightTerms>;
export interface SecurityRegister {id:string; instrumentId:string; recordDate:string; exDate:string; deliveryDate:string; deliveredBy?:string}
export interface CashClaim {
  id:string; kind:'GROSS_INCOME'|'RECOVERABLE_TAX'|'FUND_DEPOSIT'|'OVERSUB_REQUEST'|'BASIC_REQUEST'; instrumentId:string;
  currency:string; localAmount:string; bookAmount:string; effectiveDate:string; payDate?:string; parentClaimId?:string;
  sourceAcquiredDate?:string; sourceLotId?:string; acquisitionId?:string; acquiredDate?:string; quantity?:string; closeEventId?:string;
  settledBaseAmount?:string; claimFxRealized?:string; settledDate?:string; localNetCash?:string; baseNetCash?:string;
  withholdingTreatment?:'RECOVERABLE_TAX'|'EXPENSE'; localWithheld?:string; baseWithheld?:string;
}
export function checkActionInstrument(i:Instrument, catalogue:Map<string,Instrument>) {
  if(i.securityCashPolicy===undefined&&i.rightsTerms===undefined)return;
  securityCashPolicy.parse(i.securityCashPolicy);
  if(!['equity','fund'].includes(i.assetClass))throw Error('Security cash profile requires equity or fund');
  if(i.rightsTerms!==undefined){
    const t=rightTerms.parse(i.rightsTerms),parent=catalogue.get(t.parentInstrumentId);
    validDate(t.expiryDate);
    if(i.assetClass!=='equity'||!parent?.securityCashPolicy||i.id===parent.id||parent.rightsTerms||parent.currency!==i.currency||
      !positive(t.rightsPerShare,'rights per share').isInteger())throw Error('Invalid rights instrument terms');
  }
}
export function ancestry(lot:Lot){
  return {...(lot.exchangeLineage?{exchangeLineage:{...lot.exchangeLineage}}:{}),sourceLotId:lot.id,acquisitionId:lot.acquisitionId??lot.id,sourceAcquiredDate:lot.sourceAcquiredDate??lot.acquiredDate,
    sourceCurrency:lot.sourceCurrency??lot.currency,sourceAcquisitionFxRate:lot.sourceAcquisitionFxRate??lot.acquisitionFxRate};
}
