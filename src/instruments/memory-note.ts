import {D,positive,validDate} from '../core/money.js';
import type {Instrument,InstrumentModule} from '../core/types.js';
import type {NoteTerms} from '../core/memory-note-types.js';
const actualDates=['2025-05-21/2025-05-27','2025-08-20/2025-08-25','2025-11-19/2025-11-24','2026-02-19/2026-02-24','2026-05-20/2026-05-26','2026-08-19/2026-08-24','2026-11-19/2026-11-24','2027-02-19/2027-02-24','2027-05-19/2027-05-24','2027-08-19/2027-08-24','2027-11-19/2027-11-24','2028-02-18/2028-02-24'];
export function noteId(v:string|undefined){if(typeof v!=='string'||!v.trim())throw new Error('Missing note security or source identifier');return v}
export function noteKeys(o:object,fields:string[]){if(Object.keys(o).some(k=>!fields.includes(k)))throw new Error('Unsupported memory note field')}
export function noteUnits(x:string|undefined,allowZero=false){const q=positive(x,'original note units',allowZero);if(!q.isInteger())throw new Error('Whole original note units required');return q}
export function freezeNoteTerms(i:Instrument){
 if(i.assetClass!=='structured-note'||i.currency!=='USD'||!i.noteTerms)throw new Error('USD structured note terms required');
 noteId(i.id);noteKeys(i,['id','name','currency','assetClass','noteTerms']);const t=i.noteTerms;
 noteKeys(t,['profile','issuerId','securityId','sourceRef','valuationSource','scheduleSourceRef','originalFace','issueDate','maturityDate','couponPerNote','firstCallableIndex','underliers','periods','callComparison','couponComparison','principalPolicy','memoryPolicy','holderPolicy','cashPolicy']);
 if(t.profile!=='WORST_OF_MEMORY_AUTOCALL_CASH_V1'||t.callComparison!=='ALL_STRICTLY_ABOVE_CALL'||t.couponComparison!=='ALL_AT_OR_ABOVE_COUPON'||t.principalPolicy!=='ANY_BELOW_TRIGGER_THEN_WORST_RELATIVE_RETURN'||t.memoryPolicy!=='CONDITIONAL_UNTIL_FIX'||t.holderPolicy!=='CONFIRMED_PRIOR_CLOSE_NO_FIX_DAY_TRANSFER_V1'||t.cashPolicy!=='HALF_EVEN_ACCOUNT_COMPONENT_CENTS_V1')throw new Error('Unsupported contingent payoff policy');
 for(const v of [t.issuerId,t.securityId,t.sourceRef,t.valuationSource,t.scheduleSourceRef])noteId(v);
 positive(t.originalFace,'original note principal');positive(t.couponPerNote,'coupon per note');validDate(t.issueDate);validDate(t.maturityDate);
 if(!Array.isArray(t.underliers)||t.underliers.length!==3||new Set(t.underliers.map(x=>x.id)).size!==3)throw new Error('Three distinct reference assets required');
 const refs=t.underliers.map(x=>{noteKeys(x,['id','initial','callLevel','couponBarrier','trigger']);noteId(x.id);const initial=positive(x.initial,'initial level'),barrier=positive(x.couponBarrier,'coupon barrier');
  if(!initial.eq(positive(x.callLevel,'call level'))||!barrier.eq(positive(x.trigger,'trigger'))||barrier.gt(initial))throw new Error('Unconfirmed absolute note comparison levels');return Object.freeze({...x})});
 if(!Array.isArray(t.periods)||!t.periods.length||t.periods.length>1000||!Number.isSafeInteger(t.firstCallableIndex)||t.firstCallableIndex<1||t.firstCallableIndex>t.periods.length)throw new Error('Invalid observation or call window');
 let prior=t.issueDate;const periods=t.periods.map((p,k)=>{noteKeys(p,['index','fixDate','payDate']);validDate(p.fixDate);validDate(p.payDate);
  if(p.index!==k+1||p.fixDate<=prior||p.payDate<p.fixDate||p.payDate>t.maturityDate)throw new Error('Invalid confirmed period sequence');prior=p.payDate;return Object.freeze({...p})});
 if(prior!==t.maturityDate)throw new Error('Required contractual final payment date');
 if(t.securityId==='06376D7K4'){
  const levels=Object.fromEntries(refs.map(x=>[x.id,[x.initial,x.trigger].map(v=>new D(v).toFixed()).join('/')]));
  if(t.issuerId!=='BMO'||t.originalFace!=='1000'||!new D(t.couponPerNote).eq('45.375')||t.issueDate!=='2025-02-24'||t.firstCallableIndex!==2||levels.NVDA!=='139.23/83.54'||levels.MSFT!=='414.77/248.86'||levels.GOOG!=='187.13/112.28'||periods.map(p=>p.fixDate+'/'+p.payDate).join(',')!==actualDates.join(','))throw new Error('Instrument contradicts BMO source terms or confirmed calendar');
 }else if(!t.securityId.startsWith('SYNTHETIC-'))throw new Error('Unmapped source security; use separately named source profile');
 return Object.freeze({...t,underliers:Object.freeze(refs),periods:Object.freeze(periods)});
}
export const memoryNoteModule:InstrumentModule={
 assetClass:'structured-note',validate(i){freezeNoteTerms(i)},
 tradePrincipal(i,q,p){return noteUnits(q,true).mul(i.noteTerms!.originalFace).mul(positive(p,'original face clean percent',true)).div(100).toFixed()},
 accruedInterest(_i,q,date){noteUnits(q,true);validDate(date);return '0'},
 marketValue(i,q,p,date){validDate(date);return this.tradePrincipal(i,q,p)}
};
