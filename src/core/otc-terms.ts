import { invoice,supportedSecurityCurrency } from './security-currency.js';
import { z } from 'zod';
import { decimal,positive,validDate } from './money.js';
import type { Instrument } from './types.js';
import type { OtcTerms } from './otc-types.js';
const text=z.string().min(1),cur=z.string().regex(/^[A-Z]{3}$/);
const leg=z.object({date:text,payCurrency:cur,payAmount:text,receiveCurrency:cur,receiveAmount:text}).strict();
const period=z.object({start:text,end:text,paymentDate:text}).strict();
export const otcTermsSchema=z.discriminatedUnion('profile',[
  z.object({profile:z.literal('USD_SETTLED_NDF_V1'),referenceCurrency:cur,settlementCurrency:z.literal('USD'),referenceNotional:text,
    quoteOrientation:z.enum(['USD_PER_REFERENCE','REFERENCE_PER_USD']),strikeRate:text,fixingDate:text,paymentDate:text}).strict(),
  z.object({profile:z.literal('FX_SWAP_DELIVERABLE_V1'),near:leg,far:leg}).strict(),
  z.object({profile:z.literal('USD_RATE_CAP_FLOOR_V1'),optionStyle:z.enum(['CAP','FLOOR']),notional:text,strikeRate:text,fixedDayCount:z.literal('ACT/360'),
    caplets:z.array(period.extend({fixingDate:text,premiumPerUnit:text}).strict()).min(1)}).strict(),
  z.object({profile:z.literal('USD_EUROPEAN_SWAPTION_V1'),optionStyle:z.enum(['PAYER','RECEIVER']),notional:text,strikeRate:text,premiumPerUnit:text,expiryDate:text,paymentDate:text,
    settlementMode:z.enum(['CASH_CONFIRMED','PHYSICAL_OIS']),underlyingSwapInstrumentId:text.optional()}).strict(),
  z.object({profile:z.literal('USD_CDS_V1'),referenceEntityId:text,creditEventType:z.enum(['BANKRUPTCY','FAILURE_TO_PAY']),notional:text,premiumRate:text,periods:z.array(period).min(1),fixedDayCount:z.literal('ACT/360'),protectionPaymentDate:text,settlementMode:z.enum(['FIXED_RECOVERY_CASH','AUCTION_CASH','PHYSICAL_BOND']),fixedRecovery:text.optional(),deliverableInstrumentId:text.optional()}).strict(),
  z.object({profile:z.literal('USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1'),foreignCurrency:cur,usdNotional:text,initialForeignNotional:text,usdFixedRate:text,foreignFixedRate:text,fixedDayCount:z.literal('ACT/360'),periods:z.array(period).min(1),principalResetDates:z.array(text),settlementPolicy:z.literal('GROSS_PER_CURRENCY_PREFUNDED')}).strict(),
  z.object({profile:z.literal('USD_EQUITY_TRS_V1'),referenceSecurityId:text,referenceUnits:text,startingPrice:text,financingNotional:text,fixedRate:text,periods:z.array(period).min(1),fixedDayCount:z.literal('ACT/360'),settlementPolicy:z.enum(['GROSS_PREFUNDED','NET_SAME_CONTRACT'])}).strict(),
  z.object({profile:z.literal('USD_SOFR_OIS_V1'),notional:text,fixedRate:text,swapSide:z.enum(['PAY_FIXED','RECEIVE_FIXED']),
    periods:z.array(period).min(1),businessDates:z.array(text).min(2),observationConvention:z.enum(['LOOKBACK_NO_SHIFT','OBSERVATION_SHIFT','LOCKOUT']),
    lookbackBusinessDays:z.number().int().nonnegative(),lockoutBusinessDays:z.number().int().nonnegative(),fixedDayCount:z.literal('ACT/360'),
    settlementPolicy:z.enum(['GROSS_PREFUNDED','NET_SAME_CONTRACT'])}).strict(),
]);
const allowed=new Set(['id','name','currency','issueDate','maturityDate','assetClass','otcTerms']);
export function validateOtcInstrument(i:Instrument) {
  if(!i.id||!i.name||Object.keys(i).some(k=>!allowed.has(k))||i.currency!=='USD')throw new Error('OTC terms require explicit USD functional currency and contract profile');
  const t=otcTermsSchema.parse(i.otcTerms);
  const start=i.issueDate!,end=i.maturityDate!;validDate(start);validDate(end);
  const expectedClass=t.profile==='USD_EUROPEAN_SWAPTION_V1'||t.profile==='USD_RATE_CAP_FLOOR_V1'?'otc-rate-option':
    t.profile==='USD_SETTLED_NDF_V1'||t.profile==='FX_SWAP_DELIVERABLE_V1'?'fx-forward':'swap';
  if(start>=end||i.assetClass!==expectedClass)throw new Error('Invalid OTC class or contract window');
  if(t.profile==='USD_SETTLED_NDF_V1'){
    validDate(t.fixingDate);validDate(t.paymentDate);positive(t.referenceNotional,'reference notional');positive(t.strikeRate,'strike');
    if(t.referenceCurrency==='USD'||t.fixingDate<start||t.fixingDate>t.paymentDate||t.paymentDate!==end)throw new Error('Invalid NDF fixing, maturity or reference currency');
  }else if(t.profile==='FX_SWAP_DELIVERABLE_V1'){
    for(const l of [t.near,t.far]){validDate(l.date);positive(l.payAmount,'contract pay amount');positive(l.receiveAmount,'contract receipt');}
    if(t.near.date<start||t.near.date>=t.far.date||t.far.date!==end||t.near.payCurrency===t.near.receiveCurrency||
      t.near.payCurrency!==t.far.receiveCurrency||t.near.receiveCurrency!==t.far.payCurrency)throw new Error('Invalid deliverable FX swap exchange terms');
  }else if(t.profile==='USD_RATE_CAP_FLOOR_V1'||t.profile==='USD_EUROPEAN_SWAPTION_V1'){
    positive(t.notional,'option notional');decimal(t.strikeRate,'option strike');
    if(t.profile==='USD_EUROPEAN_SWAPTION_V1'){
      validDate(t.expiryDate);validDate(t.paymentDate);
      positive(t.premiumPerUnit,'option premium',true);
      if(t.expiryDate<start||t.paymentDate<t.expiryDate||end!==t.paymentDate||(t.settlementMode==='PHYSICAL_OIS')!==Boolean(t.underlyingSwapInstrumentId))
        throw new Error('Invalid swaption expiry, underlying or settlement dates');
    }else{
      let priorFix='',priorEnd='';
      for(const c of t.caplets){
        for(const date of [c.start,c.end,c.fixingDate,c.paymentDate])validDate(date);
        positive(c.premiumPerUnit,'caplet premium',true);
        if(c.fixingDate<start||c.fixingDate<=priorFix||c.fixingDate>c.start||c.start>=c.end||c.end>c.paymentDate||c.paymentDate>end||priorEnd&&c.start!==priorEnd)
          throw new Error('Invalid caplet accrual, fixing or payment schedule');
        priorFix=c.fixingDate;priorEnd=c.end;
      }
      if(t.caplets.at(-1)!.paymentDate!==end)throw new Error('Last caplet payment must match maturity');
    }
  }else if(t.profile==='USD_CDS_V1'){
    positive(t.notional,'CDS notional');positive(t.premiumRate,'CDS premium',true);
    validDate(t.protectionPaymentDate);let next=start;
    for(const p of t.periods){validDate(p.start);validDate(p.end);validDate(p.paymentDate);
      if(p.start!==next||p.end<=next||p.paymentDate<p.end||p.paymentDate>end)throw new Error('Invalid CDS premium schedule');next=p.end;}
    if(t.protectionPaymentDate!==end||next>end||(t.settlementMode==='PHYSICAL_BOND')!==Boolean(t.deliverableInstrumentId)||
       (t.settlementMode==='FIXED_RECOVERY_CASH')!==(t.fixedRecovery!==undefined)||t.fixedRecovery!==undefined&&positive(t.fixedRecovery,'fixed recovery',true).gt(1))throw new Error('Invalid CDS settlement agreement');
  }else if(t.profile==='USD_EQUITY_TRS_V1'||t.profile==='USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1'){
    if(t.profile==='USD_EQUITY_TRS_V1'){
      positive(t.referenceUnits,'reference units');positive(t.financingNotional,'financing notional');positive(t.startingPrice,'starting reference price',true);decimal(t.fixedRate,'financing rate');
    }else{
      if(t.foreignCurrency==='USD'||!supportedSecurityCurrency(t.foreignCurrency))throw new Error('Unsupported XCCY foreign currency');
      const u=positive(t.usdNotional,'USD notional'),f=positive(t.initialForeignNotional,'foreign notional');
      if(!invoice(u,'USD','MINOR_UNIT_COMPONENTS_HALF_EVEN_V1').eq(u)||!invoice(f,t.foreignCurrency).eq(f))throw new Error('XCCY contractual principal exceeds cash precision');
      decimal(t.usdFixedRate,'USD coupon rate');decimal(t.foreignFixedRate,'foreign coupon rate');
      if(t.principalResetDates.some((date,i)=>date===start||!t.periods.some(p=>p.start===date)||i>0&&date<=t.principalResetDates[i-1]))
        throw new Error('XCCY resets require unique ordered noninitial accrual boundaries');
    }
    let next=start;
    for(const p of t.periods){
      validDate(p.start);validDate(p.end);validDate(p.paymentDate);
      if(p.start!==next||p.end<=p.start||p.paymentDate<p.end||p.paymentDate>end)throw new Error('Invalid TRS period or XCCY schedule/payment');
      next=p.end;
    }
    if(t.periods.at(-1)!.paymentDate!==end)throw new Error('Last TRS or XCCY payment must match maturity');
  }else{
    positive(t.notional,'swap notional');decimal(t.fixedRate,'fixed rate');
    t.businessDates.forEach(validDate);
    if(t.businessDates.some((v,i)=>i>0&&v<=t.businessDates[i-1]))throw new Error('Distinct ordered business dates required');
    if((t.observationConvention==='LOCKOUT')!==(t.lockoutBusinessDays>0)||t.observationConvention==='LOCKOUT'&&t.lookbackBusinessDays!==0||
      t.observationConvention==='OBSERVATION_SHIFT'&&!t.lookbackBusinessDays)throw new Error('Conflicting observation convention');
    let previous=start;
    for(const p of t.periods){
      validDate(p.start);validDate(p.end);validDate(p.paymentDate);
      const a=t.businessDates.indexOf(p.start),b=t.businessDates.indexOf(p.end);
      if(p.start!==previous||a<t.lookbackBusinessDays||b<=a||t.lockoutBusinessDays>=b-a||p.paymentDate<p.end||p.paymentDate>end)throw new Error('Invalid accrual period, observation schedule or payment date');
      previous=p.end;
    }
    if(t.periods.at(-1)!.paymentDate!==end)throw new Error('Last payment must match maturity');
  }
}
export function immutableOtcTerms(terms:OtcTerms):OtcTerms {
  function freeze<T>(obj:T):T {
    if(obj&&typeof obj==='object') {for(const v of Object.values(obj))freeze(v);Object.freeze(obj);}
    return obj;
  }
  return freeze(structuredClone(terms));
}
