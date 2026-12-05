import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AccountingEvent, Instrument } from '../core/types.js';
import type { GlobalReferenceCase, GlobalReferenceInput, GlobalReferenceRows } from './global-reference-contract.js';
import { exact, fraction, fixed, minus, times, over, total, negate } from './global-reference-math.js';

/** This module consumes frozen source observations and independent rational
 * arithmetic only. Engine adapters receive input; printed expectations remain
 * on this side of that boundary. No actual daily custodian book is asserted. */
export const globalExternalArchiveSha256 = '7fec6468d6cc6404935fa248198769214bf9a486ddade6ed2048fd8541a08fae';
const archivePath = 'data/global-reference/normalized/global-reference.json';
const portfolioId = 'GLOBAL';
const reportDate = '2017-09-18';
interface Observation {id:string;sourceId:string;classification:string;field:string;value:string;sourceLocator:string;evidenceKind:string}
interface BrokerRow {id:string;sourceId:string;sourceLocator:string;rowType:string;symbol?:string;currency?:string;openDateTime?:string;values:Record<string,string>;observations:Record<string,string>}
interface Archive {version:number;observations:Observation[];brokerRows:BrokerRow[];sources:{id:string;file?:string;sha256?:string;status?:string}[];borrowedInputs:{file:string;sha256:string}[]}
function loadArchive(path:string):Archive {
  const bytes=readFileSync(path);
  if(createHash('sha256').update(bytes).digest('hex')!==globalExternalArchiveSha256)throw Error('Frozen global external archive hash mismatch');
  const archive=JSON.parse(bytes.toString('utf8')) as Archive;
  if(archive.version!==1||!Array.isArray(archive.observations)||!Array.isArray(archive.brokerRows))throw Error('Invalid global external archive');
  for(const item of [...archive.sources,...archive.borrowedInputs]){
    if(!item.file||!item.sha256)continue;
    if(createHash('sha256').update(readFileSync(resolve(item.file))).digest('hex')!==item.sha256)throw Error('Global external source hash mismatch: '+item.file);
  }
  return archive;
}
function observation(archive:Archive,id:string):Observation {
  const matches=archive.observations.filter(row=>row.id===id);
  if(matches.length!==1||matches[0].classification!=='externally-reported'||typeof matches[0].value!=='string')throw Error('Missing unique source observation '+id);
  exact(matches[0].value);
  return matches[0];
}
function brokerRow(archive:Archive,id:string):BrokerRow {
  const row=archive.brokerRows.find(row=>row.id===id);
  if(!row)throw Error('Missing broker row '+id);
  for(const [field,oid]of Object.entries(row.observations)){
    const o=observation(archive,oid);
    if(o.value!==row.values[field]||o.sourceId!==row.sourceId||o.field!==field)throw Error('Inconsistent normalized broker binding '+oid);
  }
  return row;
}
const empty=():GlobalReferenceRows=>({accounting:[],holdings:[],lots:[],income:[],disposals:[],currencies:[],pending:[]});
function event(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>):AccountingEvent {
  return {id,portfolioId,type,effectiveDate:date,recordedAt:'2026-12-02T00:00:00Z',...terms};
}
function opening(instrument:Instrument,quantity:string,price:string,amount:string,date:string,id='opening'):AccountingEvent[] {
  const foreign=instrument.currency==='USD'?{}:{currency:instrument.currency,fxRate:'1'};
  return [event('reconstructed-funding','DEPOSIT',date,{amount,...foreign}),event(id,'BUY',date,{instrumentId:instrument.id,quantity,price,fee:'0',settlementDate:date,...(instrument.currency==='USD'?{}:{fxRate:'1'})}),event('reconstructed-settlement-'+id,'SETTLE',date,{tradeId:id,...(instrument.currency==='USD'?{}:{fxRate:'1'})})];
}
const sourceProvenance=(archive:Archive,ids:string[])=>[archivePath+' SHA256 '+globalExternalArchiveSha256,...ids.map(id=>{const o=observation(archive,id);return `${id}: ${o.sourceId}; ${o.sourceLocator}; printed ${o.field}=${o.value}`})];
function baseCase(id:string,input:GlobalReferenceInput,expected:GlobalReferenceRows,provenance:string[],scope:string[],exclusions:string[],evidence:GlobalReferenceCase['evidence']='public-statement-reconstruction'):GlobalReferenceCase {
  return {version:1,id,profile:input.profile,seed:0,evidence,literal:true,provenance,scope,exclusions,input,checkpoints:[{date:input.checkpoints[0].date,expected}]};
}
const statementExclusions=[
  'Broker-published illustrative statement, not authenticated investor or custodian records.',
  'Funding, event/lot identifiers, settlement events, unspecified fees and acquisition FX are reconstructed; no historical daily NAV or return is claimed.',
  'Only explicitly bound printed fields are external comparisons. Additional expected bookkeeping fields are independent derivations under the disclosed reconstruction.',
];
const statementProfile='global-external-statement-v1' as const;
const couponProfile='global-published-coupon-v1' as const;

function foreignSecurityExpected(instrument:Instrument,quantity:string,basis:string,market:string,fx:string):GlobalReferenceRows {
  const expected=empty(),baseMarket=fixed(times(exact(market),exact(fx))),baseGain=fixed(minus(exact(baseMarket),exact(basis)));
  expected.accounting=[{portfolioId,cash:'0',receivable:'0',payable:'0',marketValue:baseMarket,costBasis:basis,unrealizedPnl:baseGain,realizedPnl:'0',fees:'0',income:'0',nav:baseMarket}];
  expected.holdings=[{portfolioId,instrumentId:instrument.id,currency:instrument.currency,baseCurrency:'USD',quantity,localCleanCostBasis:basis,localCleanMarketValue:market,localUnrealizedPnl:fixed(minus(exact(market),exact(basis))),cleanMarketValue:baseMarket,cleanCostBasis:basis,fxRate:fx}];
  return expected;
}
function stockSummary(archive:Archive):GlobalReferenceCase {
  const source=brokerRow(archive,'ibkr-20170918-row-276'),v=source.values,fx=observation(archive,'ibkr-20170918-row-767-fxRate').value;
  const instrument:Instrument={id:'ENGIp',assetClass:'equity',currency:'EUR',name:'IBKR printed EUR stock summary; reconstructed opening'};
  const id='global-external-ibkr-eur-stock-summary',expected=foreignSecurityExpected(instrument,v.quantity,v.costBasis,v.marketValue,fx);
  expected.holdings[0].localUnrealizedPnl=v.unrealizedPnl;
  expected.lots=[{portfolioId,instrumentId:instrument.id,lotId:'opening',currency:'EUR',remainingQuantity:v.quantity,localOriginalCleanCostBasis:v.costBasis,localRemainingCleanCostBasis:v.costBasis}];
  const input:GlobalReferenceInput={id,profile:statementProfile,instruments:[instrument],events:opening(instrument,v.quantity,v.costPrice,v.costBasis,reportDate),checkpoints:[{date:reportDate,prices:{ENGIp:v.closePrice,'FX:EUR':fx}}],method:'FIFO',history:false};
  return baseCase(id,input,expected,sourceProvenance(archive,[...Object.values(source.observations),'ibkr-20170918-row-767-fxRate']),['Compare printed EUR summary quantity, clean basis, market value and unrealized P/L.','One summary opening is reconstructed on the statement date using the printed cost price; historical acquisition FX is explicitly synthetic 1 USD/EUR.'],[...statementExclusions,'The summary opening is not one of the source historical lots; use the separate opening-lot case for those.']);
}
function stockLots(archive:Archive):GlobalReferenceCase {
  const summary=brokerRow(archive,'ibkr-20170918-row-276'),lots=archive.brokerRows.filter(row=>row.symbol==='ENGIp'&&row.rowType==='opening-lot').map(row=>brokerRow(archive,row.id));
  if(lots.length!==9)throw Error('Frozen ENGIp opening-lot count changed');
  const quantity=fixed(total(lots.map(row=>exact(row.values.quantity)))),basis=fixed(total(lots.map(row=>exact(row.values.costBasis)))),fx=observation(archive,'ibkr-20170918-row-767-fxRate').value;
  const instrument:Instrument={id:'ENGIp',assetClass:'equity',currency:'EUR',name:'IBKR printed EUR opening lots; reconstructed settlement'};
  const events:AccountingEvent[]=[event('reconstructed-funding','DEPOSIT','2015-08-07',{amount:basis,currency:'EUR',fxRate:'1'})];
  const expected=foreignSecurityExpected(instrument,quantity,basis,summary.values.marketValue,fx);
  for(const lot of lots){
    const date=lot.openDateTime!.slice(0,10),id='reconstructed-'+lot.id,v=lot.values;
    events.push(event(id,'BUY',date,{instrumentId:instrument.id,quantity:v.quantity,price:v.costPrice,fee:'0',fxRate:'1',settlementDate:date}),event(id+'-settle','SETTLE',date,{tradeId:id,fxRate:'1'}));
    expected.lots.push({portfolioId,instrumentId:instrument.id,lotId:id,currency:'EUR',remainingQuantity:v.quantity,originalQuantity:v.quantity,localOriginalCleanCostBasis:v.costBasis,localRemainingCleanCostBasis:v.costBasis,acquiredDate:date});
  }
  const id='global-external-ibkr-eur-opening-lots',input:GlobalReferenceInput={id,profile:statementProfile,instruments:[instrument],events,checkpoints:[{date:reportDate,prices:{ENGIp:summary.values.closePrice,'FX:EUR':fx}}],method:'FIFO',history:false};
  return baseCase(id,input,expected,sourceProvenance(archive,lots.flatMap(row=>Object.values(row.observations))),['Compare all nine printed EUR opening-lot quantities, opening dates and monetary bases.','Aggregate market value is independently derived from the printed total quantity and closing quote. Source historical timestamps are reduced to UTC-independent calendar dates without claiming intraday ordering.'],[...statementExclusions,'Printed lot bases sum EUR72209.02 but the source summary prints EUR72209.01. This separate lot reconstruction preserves the cent discrepancy and does not pretend to reconcile it.','Per-lot displayed values and gains can have half-cent display differences; this case binds quantities and local bases exactly, not unpublished base-currency lot gains.']);
}
function bondClean(archive:Archive):GlobalReferenceCase {
  const source=brokerRow(archive,'ibkr-20170918-row-437'),v=source.values,fx=observation(archive,'ibkr-20170918-row-767-fxRate').value,date=source.openDateTime!.slice(0,10);
  const instrument:Instrument={id:'EUR-BOND-CLEAN-PROXY',assetClass:'bond',currency:'EUR',name:'Clean-only proxy for IBKR GOTVER printed principal and price',faceValue:'1',couponRate:'0',couponFrequency:2,dayCount:'ACT/365F',issueDate:date,maturityDate:'2018-11-14'};
  const id='global-external-ibkr-eur-bond-clean',expected=foreignSecurityExpected(instrument,v.quantity,v.costBasis,v.marketValue,fx);
  expected.holdings[0].localUnrealizedPnl=v.unrealizedPnl;
  expected.lots=[{portfolioId,instrumentId:instrument.id,lotId:'opening',currency:'EUR',remainingQuantity:v.quantity,localOriginalCleanCostBasis:v.costBasis,localRemainingCleanCostBasis:v.costBasis,acquiredDate:date}];
  const input:GlobalReferenceInput={id,profile:statementProfile,instruments:[instrument],events:opening(instrument,v.quantity,v.costPrice,v.costBasis,date),checkpoints:[{date:reportDate,prices:{[instrument.id]:v.closePrice,'FX:EUR':fx}}],method:'FIFO',history:false};
  return baseCase(id,input,expected,sourceProvenance(archive,Object.values(source.observations)),['Compare printed EUR bond original principal, clean cost basis, percent-of-par quote, clean market value and local clean P/L.','Quantity is expressed as one-EUR par units (faceValue=1), preserving source principal without inventing a legal denomination.'],[...statementExclusions,'This is a clean-only zero-coupon proxy. Its issue/maturity/coupon descriptors are reconstruction controls, not the legal GOTVER bond terms.','Published accrued interest EUR5342.47 is deliberately excluded: statement labels do not establish coupon schedules, daycount, calls or ex-dividend rules. No dirty-value, coupon, maturity or yield validation is claimed.']);
}
function cashLot(archive:Archive):GlobalReferenceCase {
  const source=brokerRow(archive,'ibkr-20170918-row-509'),v=source.values,basis=fixed(negate(exact(v.signedCostBasisBase))),id='global-external-ibkr-eur-fx-cash-lot',expected=empty();
  expected.accounting=[{portfolioId,cash:v.marketValueBase,foreignCashValue:v.marketValueBase,foreignCashBasis:basis,foreignCashUnrealized:v.unrealizedPnlBase,nav:v.marketValueBase,unrealizedPnl:v.unrealizedPnlBase}];
  expected.currencies=[{portfolioId,currency:'EUR',quantity:v.quantity,costBasis:basis,marketValue:v.marketValueBase,unrealizedPnl:v.unrealizedPnlBase}];
  const input:GlobalReferenceInput={id,profile:statementProfile,instruments:[],events:[event('reconstructed-cash-opening','DEPOSIT',source.openDateTime!,{currency:'EUR',amount:v.quantity,fxRate:v.costFxRate})],checkpoints:[{date:reportDate,prices:{'FX:EUR':v.closingFxRate}}],method:'FIFO',history:false};
  const result=baseCase(id,input,expected,sourceProvenance(archive,Object.values(source.observations)),['Revalue one printed EUR cash opening lot from its historical USD/EUR cost fixing to its printed closing fixing.','Source signed USD basis is negated explicitly for the engine positive cost-basis convention. Printed money is compared within half one USD cent; quantity and FX remain exact.'],[...statementExclusions,'The source labels this cash lot BOND COUPON PAYMENT. A synthetic opening deposit reconstructs the cash position; it does not establish the generating bond, external contribution, or coupon history.']);
  result.checkpoints[0].fieldTolerances={accounting:{cash:'0.005',foreignCashValue:'0.005',foreignCashBasis:'0.005',foreignCashUnrealized:'0.005',nav:'0.005',unrealizedPnl:'0.005'},currencies:{costBasis:'0.005',marketValue:'0.005',unrealizedPnl:'0.005'}};
  return result;
}
function dmoAccrual(archive:Archive):GlobalReferenceCase {
  const source=observation(archive,'dmo-1998-regular-ai-accrued'),instrument:Instrument={id:'DMO-REGULAR',assetClass:'bond',currency:'GBP',name:'DMO published 1998 regular accrued-interest example',faceValue:'100',couponRate:'0.06',couponFrequency:2,issueDate:'1998-08-10',maturityDate:'1999-02-10',dayCount:'ACT/ACT ICMA',schedule:{stub:'NONE'}},id='global-external-dmo-gbp-icma-accrued',expected=empty();
  expected.accounting=[{portfolioId,cash:'0',payable:'0',receivable:'0',marketValue:'100'}];
  expected.holdings=[{portfolioId,instrumentId:instrument.id,currency:'GBP',quantity:'1',localCleanCostBasis:'100',localCleanMarketValue:'100',localAccruedInterest:source.value}];
  expected.lots=[{portfolioId,instrumentId:instrument.id,lotId:'opening',currency:'GBP',remainingQuantity:'1',localRemainingCleanCostBasis:'100',localRemainingPurchasedAccrued:'0'}];
  const input:GlobalReferenceInput={id,profile:couponProfile,instruments:[instrument],events:opening(instrument,'1','100','100','1998-08-10'),checkpoints:[{date:'1998-11-01',prices:{[instrument.id]:'100','FX:GBP':'1'}}],method:'FIFO',history:false};
  const result=baseCase(id,input,expected,sourceProvenance(archive,[source.id]),['Published DMO regular-period accrued interest: GBP100 face times6% times83/(2*184), displayed as GBP1.353261.','One synthetic par opening at the preceding coupon boundary makes purchased accrued zero; synthetic USD/GBP1 permits the engine USD reporting boundary without changing the local comparison.'],['No actual gilt trade, funding, daily account book or observed clean price is claimed.','No ex-dividend comparison: DMO negative ex-dividend accrued interest requires an entitlement adjustment outside this daycount witness.'], 'issuer-example');
  result.checkpoints[0].fieldTolerances={holdings:{localAccruedInterest:'0.0000005'}};
  return result;
}
function treasuryCoupon(archive:Archive,kind:'regular'|'short'|'long'):GlobalReferenceCase {
  const prefix='treasury-coupon-example-'+kind,principal=observation(archive,prefix+'-principal'),rate=observation(archive,prefix+'-couponRate'),payment=observation(archive,prefix+'-couponCash');
  const dates={regular:{issue:'2025-01-01',payment:'2025-07-01',maturity:'2026-01-01'},short:{issue:'1990-07-02',payment:'1990-12-31',maturity:'1991-12-31'},long:{issue:'1990-12-03',payment:'1991-08-15',maturity:'1992-08-15'}}[kind];
  const ratio=kind==='regular'?fraction(1,2):kind==='short'?fraction(182,368):fraction(258,368);
  const contractual=fixed(times(times(exact(principal.value),exact(rate.value)),ratio));
  const instrument:Instrument={id:'TREASURY-'+kind.toUpperCase(),assetClass:'bond',currency:'USD',name:'US Treasury published '+kind+' coupon calculation',faceValue:principal.value,couponRate:rate.value,couponFrequency:2,issueDate:dates.issue,maturityDate:dates.maturity,dayCount:'ACT/ACT ICMA',schedule:{stub:kind==='regular'?'NONE':kind==='short'?'SHORT_FIRST':'LONG_FIRST',...(kind==='short'?{endOfMonth:true}:{})}};
  const id='global-external-treasury-'+kind+'-icma-coupon',expected=empty(),events=opening(instrument,'1','100',principal.value,dates.issue);
  events.push(event('coupon','COUPON',dates.payment,{instrumentId:instrument.id,amount:contractual}));
  expected.accounting=[{portfolioId,income:payment.value,cash:payment.value,marketValue:principal.value,costBasis:principal.value,fees:'0',payable:'0',receivable:'0'}];
  expected.holdings=[{portfolioId,instrumentId:instrument.id,currency:'USD',quantity:'1',cleanCostBasis:principal.value,cleanMarketValue:principal.value,recognizedIncome:payment.value}];
  expected.lots=[{portfolioId,instrumentId:instrument.id,lotId:'opening',currency:'USD',remainingQuantity:'1',remainingCleanCostBasis:principal.value,remainingPurchasedAccrued:'0',recognizedIncome:payment.value}];
  expected.income=[{portfolioId,instrumentId:instrument.id,lotId:'opening',eventId:'coupon',type:'COUPON',quantity:'1',grossAmount:payment.value,recoveredAccrued:'0',earnedIncome:payment.value}];
  const input:GlobalReferenceInput={id,profile:couponProfile,instruments:[instrument],events,checkpoints:[{date:dates.payment,prices:{[instrument.id]:'100'}}],method:'FIFO',history:false};
  const result=baseCase(id,input,expected,sourceProvenance(archive,[principal.id,rate.id,payment.id]),['Published Treasury '+kind+' coupon cash is compared at its printed cent precision against independent ICMA rational input and engine schedule validation.','Independent fraction '+ratio.n+'/'+ratio.d+' gives contractual unrounded gross '+contractual+'; funding, par acquisition, IDs, remaining maturity and one report checkpoint are explicit reconstruction choices.'],['Government hypothetical calculation, not an investor coupon receipt or custodian book.','Treasury prescribes daily interest per USD1000 rounded to9 decimals before final cents. The engine contractual ICMA path has no such daily rounding stage and accepts18-decimal USD coupon amounts. This witness confirms only printed-cent agreement, not exact Treasury payment convention support.',...(kind==='regular'?['The regular example has no dates; its 2025/2026 coupon dates are synthetic.']:[])], 'issuer-example');
  if(kind!=='regular')result.checkpoints[0].fieldTolerances={accounting:{income:'0.005',cash:'0.005'},holdings:{recognizedIncome:'0.005'},lots:{recognizedIncome:'0.005'},income:{grossAmount:'0.005',earnedIncome:'0.005'}};
  return result;
}

export const globalExternalCoverage=Object.freeze({
  version:1,archive:archivePath,archiveSha256:globalExternalArchiveSha256,caseCount:8,
  profiles:{[statementProfile]:{scope:['Printed foreign position, local lot basis and FX cash fields under explicit opening reconstructions.'],exclusions:statementExclusions},[couponProfile]:{scope:['Published GBP regular ICMA accrual and Treasury regular/short/long printed coupon values.'],exclusions:['No ex-dividend adjustment or exact Treasury daily-rounded payment policy support claim.']}},
  preservedSourceDifferences:[{sourceId:'ibkr-individual-20170918',field:'ENGIp cost basis',summary:'72209.01',sumOfDisplayedLotBases:'72209.02',handling:'Separate summary and lot reconstructions; no tolerance widening or source rewrite.'}],
  unsupported:[
    {sourceId:'dmo-gilt-conventions-1998',witness:'dmo-1998-exdiv-ai',reason:'Negative ex-dividend accrued interest requires entitlement rules beyond ICMA daycount.'},
    {sourceId:'treasury-cfr356',witness:'short/long coupon exact cash policy',reason:'Daily-per1000 nine-decimal rounding and final USD cents are not the current domestic contractual coupon protocol; cent-display comparisons do not certify that protocol.'},
    {sourceId:'treasury-cfr356',witness:'treasury-act360-projected-frn-20120731',reason:'Published intermediate daily rounding differs from a once-rounded constant-rate ACT/360 coupon; no current-batch equivalence claimed.'},
    {sourceId:'ibkr-individual-20170918',witness:'GOTVER accrued5342.47 and full daily history',reason:'Missing legal coupon/entitlement terms and historical event/settlement/price sequence; only clean-price fields are compared.'},
    {sourceId:'isda-actual-actual-1999',witness:'primary-source ISDA examples',reason:'Official PDF retrieval returned HTTP403; no unverified source values admitted.'},
  ],
});
export function externalGlobalReferences(path=archivePath):GlobalReferenceCase[] {
  const archive=loadArchive(path);
  return [stockSummary(archive),stockLots(archive),bondClean(archive),cashLot(archive),dmoAccrual(archive),treasuryCoupon(archive,'regular'),treasuryCoupon(archive,'short'),treasuryCoupon(archive,'long')];
}
