import { ownedReservations } from '../core/financing-custody.js';
import { D } from '../core/money.js';
import { markRate } from '../core/security-currency.js';
import type { FinancingValuation } from '../core/financing-types.js';
import type { JournalEntry, PortfolioState, ReportRow,Instrument,InstrumentModule } from '../core/types.js';

const d=(v:string|number=0)=>new D(v);
const sum=(vs:string[])=>vs.reduce((s,v)=>s.add(v),d());
const balance=(j:JournalEntry)=>d(j.debit).sub(j.credit);
export function financingDetail(state:PortfolioState,report:ReportRow,f:FinancingValuation,prices:Record<string,string>,asOf:string,instruments:Map<string,Instrument>,modules:Map<string,InstrumentModule>) {
  if(!state.financingAudit)throw new Error('Detailed financing register requires financingAudit replay');
  const {portfolioId}=state;
  const currencies=new Set(['USD',...(state.foreignCash?.keys()??[]),...f.collateral.filter(c=>c.assetKind==='CASH').map(c=>c.instrumentIdOrCurrency)]);
  const cashEvents=new Map<string,Set<string>>();
  const realizedCash=new Map<string,InstanceType<typeof D>>();
  const journals=state.journals.map(entry=>{
    const currency=entry.currency??'USD';
    if(entry.account==='cash'||entry.account.startsWith('cash:')||entry.account==='restricted_cash'){
      currencies.add(currency);
      let events=cashEvents.get(currency);if(!events)cashEvents.set(currency,events=new Set());
      events.add(entry.eventId);
    }
    if(entry.account==='cash_fx_realized'||entry.account==='restricted_cash_fx_realized')realizedCash.set(currency,(realizedCash.get(currency)??d()).sub(balance(entry)));
    return {eventId:entry.eventId,portfolioId,effectiveDate:entry.effectiveDate,account:entry.account,debit:entry.debit,credit:entry.credit,
      instrumentIdOrNull:entry.instrumentId??null,lotIdOrNull:entry.lotId??null,contractIdOrNull:entry.contractId??null,obligationIdOrNull:entry.obligationId??null,
      currency,localDebit:entry.localDebit??entry.debit,localCredit:entry.localCredit??entry.credit,usdDebit:entry.debit,usdCredit:entry.credit};
  });
  const pending=[...state.pendingTrades].map(([eventId,t])=>{
    const currency=t.currency??'USD',localCash=t.localAmount??t.amount;
    const market=t.currency?d(localCash).mul(markRate(currency,prices)).toDecimalPlaces(18):d(t.amount);
    return {portfolioId,contractId:null,eventId,settlementId:null,dueDate:t.settlementDate,currency,localCash,
      usdHistoricalBasis:t.amount,currentUsdValue:market.toFixed(),fxPnl:market.sub(t.amount).mul(t.side==='BUY'?-1:1).toFixed(),
      pendingSecurityAllocations:structuredClone(t.unsettledEquities??[]),direction:t.side==='BUY'?'PAY':'RECEIVE',status:'PENDING'};
  });
  const cash=[...currencies].sort().map(currency=>{
    const foreign=state.foreignCash?.get(currency);
    const settledLocal=currency==='USD'?state.cash:foreign?.quantity??'0',basis=currency==='USD'?state.cash:foreign?.basis??'0';
    const mv=currency==='USD'||d(settledLocal).isZero()?d(settledLocal):d(settledLocal).mul(markRate(currency,prices)).toDecimalPlaces(18);
    const localPending=pending.filter(p=>p.currency===currency);
    const restricted=f.collateral.filter(a=>a.assetKind==='CASH'&&a.direction==='RECEIVED'&&a.instrumentIdOrCurrency===currency);
    const restrictedLocal=sum(restricted.map(a=>a.quantityOrLocalCash)),restrictedBasis=sum(restricted.map(a=>a.remainingUsdBasis));
    const restrictedValue=sum(restricted.map(a=>a.currentUsdValue));
    return {portfolioId,currency,settledLocal:d(settledLocal).add(restrictedLocal).toFixed(),restrictedLocal:restrictedLocal.toFixed(),availableUnrestrictedLocal:settledLocal,
      pendingReceivableLocal:sum(localPending.filter(p=>p.direction==='RECEIVE').map(p=>p.localCash)).toFixed(),
      pendingPayableLocal:sum(localPending.filter(p=>p.direction==='PAY').map(p=>p.localCash)).toFixed(),
      usdHistoricalBasis:d(basis).add(restrictedBasis).toFixed(),usdMarketValue:mv.add(restrictedValue).toFixed(),realizedFx:(realizedCash.get(currency)??d()).toFixed(),unrealizedFx:mv.sub(basis).add(restrictedValue).sub(restrictedBasis).toFixed()};
  });
  const ownedLots=[...state.positions.values()].flatMap(position=>position.lots.filter(l=>!l.listedKind&&d(l.quantity).gt(0)).map(l=>{
    const pending=state.pendingTrades.has(l.id)?l.quantity:'0';
    const {loaned,pledged}=ownedReservations(state.financing,position.instrumentId,l.id);
    return {portfolioId,instrumentId:position.instrumentId,lotId:l.id,buyEventId:l.openingEventId??l.id,originalQuantity:l.originalQuantity??l.quantity,
      remainingQuantity:l.quantity,originalLocalBasis:l.localOriginalCost??l.originalCost??l.cost,remainingLocalBasis:l.localCost??l.cost,
      originalUsdBasis:l.originalCost??l.cost,remainingUsdBasis:l.cost,loanedQuantity:loaned.toFixed(),pledgedQuantity:pledged.toFixed(),availableSettledQuantity:d(l.quantity).sub(pending).sub(loaned).sub(pledged).toFixed()};
  }));
  const ownedBasis=[...ownedLots];
  const seen=new Set(ownedLots.map(l=>l.lotId));
  for(const sale of state.disposals??[]){
    if(seen.has(sale.lotId))continue;
    const asset=instruments.get(sale.instrumentId)!.assetClass;
    if(asset!=='equity'&&asset!=='bond')continue;
    seen.add(sale.lotId);
    ownedBasis.push({portfolioId,instrumentId:sale.instrumentId,lotId:sale.lotId,buyEventId:sale.buyEventId,
      originalQuantity:sale.originalQuantity,remainingQuantity:'0',originalLocalBasis:sale.localOriginalCost??sale.originalCost,
      originalUsdBasis:sale.originalCost,remainingLocalBasis:'0',remainingUsdBasis:'0',loanedQuantity:'0',pledgedQuantity:'0',availableSettledQuantity:'0'});
  }
  const accounting={portfolioId,currency:'USD',baseCurrency:'USD',settledCash:report.cash,restrictedCash:f.collateralRefundLiabilities,
    receivables:d(report.receivable).sub(f.collateralReceivables).sub(f.repoAssets).toFixed(),payables:d(report.payable).sub(f.collateralRefundLiabilities).sub(f.repoLiabilities).toFixed(),
    ownedCleanMarketValue:d(report.marketValue).add(f.shortCleanLiability).toFixed(),ownedAccruedMarketValue:d(report.accruedIncome).add(f.shortAccruedLiability).toFixed(),
    shortCleanLiability:f.shortCleanLiability,shortAccruedLiability:f.shortAccruedLiability,collateralReceivables:f.collateralReceivables,
    collateralRefundLiabilities:f.collateralRefundLiabilities,repoAssets:f.repoAssets,repoLiabilities:f.repoLiabilities,costBasis:report.costBasis,realizedPnl:report.realizedPnl,
    unrealizedPnl:report.unrealizedPnl,recognizedIncome:report.income,unpaidAccruedIncome:d(report.accruedIncome).sub(state.purchasedAccrued??0).sub(state.signedAccrualAdjustment??0).add(f.repoInterestReceivables).sub(f.repoInterestPayables).toFixed(),
    expenses:report.fees,externalCapital:state.contributedCapital,nav:report.nav};
  const bridge=(sourceEventIds:string[],positionOrObligationId:string,component:string,historicalUsdBasis:string,currentUsdValue:string,realized:string,unrealized:string,recognitionPolicy:string)=>
    ({portfolioId,asOf,sourceEventIds,positionOrObligationId,component,historicalUsdBasis,currentUsdValue,
      cumulativePnl:d(realized).add(unrealized).toFixed(),realizedReclassification:realized,unrealizedRemaining:unrealized,recognitionPolicy});
  const valuationBridge=cash.map(c=>bridge([...(cashEvents.get(c.currency)??[])],'CASH:'+c.currency,'CASH_FX',c.usdHistoricalBasis,c.usdMarketValue,
    c.realizedFx,c.unrealizedFx,'CASH_AVERAGE_HISTORICAL_USD_BASIS;COMPONENT_PNL_ADDITIVE;CONTEXT_VALUES_NOT_ADDITIVE'));
  for(const lot of ownedBasis){
    const instrument=instruments.get(lot.instrumentId)!;
    if(instrument.assetClass!=='equity'&&instrument.assetClass!=='bond')continue;
    const closed=d(lot.remainingQuantity).isZero();
    const localMarket=closed?d():d(modules.get(instrument.assetClass)!.marketValue(instrument,lot.remainingQuantity,prices[instrument.id],asOf));
    const fx=closed||instrument.currency==='USD'?d(1):markRate(instrument.currency,prices);
    const market=localMarket.mul(fx),localGain=localMarket.sub(lot.remainingLocalBasis).mul(fx);
    const fxGain=market.sub(lot.remainingUsdBasis).sub(localGain);
    const disposals=(state.disposals??[]).filter(x=>x.lotId===lot.lotId&&x.instrumentId===lot.instrumentId);
    const ids=[lot.buyEventId,...disposals.map(x=>x.saleEventId)],policy='OWNED_HISTORICAL_COST;COMPONENT_PNL_ADDITIVE;CONTEXT_VALUES_REPEATED_NOT_ADDITIVE';
    const rFx=disposals.reduce((a,x)=>a.add(x.securityFxRealized??0),d());
    const trading=sum(disposals.map(x=>x.realizedPnl)).sub(rFx);
    valuationBridge.push(bridge(ids,lot.lotId,'OWNED_LOCAL_PRICE',lot.remainingUsdBasis,market.toFixed(),trading.toFixed(),localGain.toFixed(),policy));
    valuationBridge.push(bridge(ids,lot.lotId,'OWNED_SECURITY_FX',lot.remainingUsdBasis,market.toFixed(),rFx.toFixed(),fxGain.toFixed(),policy));
  }
  const nominalPolicy='CONTRACTUAL_NOMINAL_AT_SPOT;COMPONENT_PNL_ADDITIVE;CONTEXT_VALUES_NOT_ADDITIVE';
  for(const o of f.obligations)valuationBridge.push(bridge([o.eventId,...o.settlementIds],o.obligationId,'OBLIGATION_FX',o.remainingUsdBasis,
    o.currentUsdValue,o.realizedFx,o.unrealizedFx,nominalPolicy));
  for(const c of f.collateral.filter(c=>c.assetKind==='CASH'))valuationBridge.push(bridge(c.settlementIds,c.allocationId,'COLLATERAL_FX',c.remainingUsdBasis,
    c.currentUsdValue,c.realizedFx,c.unrealizedFx,nominalPolicy));
  for(const repo of f.repos??[]){
    const value=f.repoValues.find(v=>v.contractId===repo.contractId)!;
    const sources=[repo.openingId,...repo.amendments.map(a=>a.eventId),...(repo.terminationId?[repo.terminationId]:[])];
    const policy='ACT_360_FIXED_RATE_PRINCIPAL_DAYS;PRINCIPAL_AND_INTEREST_SEPARATE';
    valuationBridge.push(bridge(sources,repo.contractId,'REPO_PRINCIPAL',repo.principal,repo.principal,'0','0',policy));
    const side=repo.side==='BORROW'?-1:1;
    valuationBridge.push(bridge(sources,repo.contractId,'REPO_INTEREST','0',d(value.signedInterest).abs().toFixed(),
      d(repo.settledInterest).mul(side).toFixed(),d(value.signedInterest).mul(side).toFixed(),policy));
  }
  for(const c of f.collateral.filter(c=>c.assetKind==='SECURITY')){
    const repo=f.repos?.some(r=>r.contractId===c.contractId);
    valuationBridge.push(bridge(c.settlementIds,c.allocationId,repo?'REPO_COLLATERAL_MEMORANDUM':'LENDING_COLLATERAL_MEMORANDUM','0',c.currentUsdValue,'0','0',
      'SUPPLIED_COLLATERAL_MARK;MEMORANDUM_ONLY;NO_DUPLICATE_NAV'));
  }
  const groups=new Map<string,{eventId:string;currency:string;localResidual:string;usdResidual:string}>();
  for(const j of journals){
    const key=JSON.stringify([j.eventId,j.currency]);
    const group=groups.get(key)??{eventId:j.eventId,currency:j.currency,localResidual:'0',usdResidual:'0'};
    group.localResidual=d(group.localResidual).add(j.localDebit).sub(j.localCredit).toFixed();
    group.usdResidual=d(group.usdResidual).add(j.usdDebit).sub(j.usdCredit).toFixed();groups.set(key,group);
  }
  const shortQuantityConservation=[],originalAndRemainingBasis=[];
  for(const lot of ownedBasis){
    const disposals=(state.disposals??[]).filter(r=>r.lotId===lot.lotId&&r.instrumentId===lot.instrumentId);
    const adjustments=(state.basisAdjustments??[]).filter(r=>r.lotId===lot.lotId&&r.instrumentId===lot.instrumentId);
    const usd=sum(disposals.map(r=>r.cost)),local=sum(disposals.map(r=>r.localCost??r.cost));
    const delta=sum(adjustments.map(r=>r.adjustment)),localDelta=sum(adjustments.map(r=>r.localAdjustment??r.adjustment));
    originalAndRemainingBasis.push({lotId:lot.lotId,originalLocalBasis:lot.originalLocalBasis,remainingLocalBasis:lot.remainingLocalBasis,
      disposedLocalBasis:local.toFixed(),localBasisResidual:d(lot.originalLocalBasis).add(localDelta).sub(local).sub(lot.remainingLocalBasis).toFixed(),
      originalUsdBasis:lot.originalUsdBasis,remainingUsdBasis:lot.remainingUsdBasis,disposedUsdBasis:usd.toFixed(),
      usdBasisResidual:d(lot.originalUsdBasis).add(delta).sub(usd).sub(lot.remainingUsdBasis).toFixed(),
      ...(adjustments.length?{usdAdjustments:delta.toFixed(),localAdjustments:localDelta.toFixed()}: {})});
  }
  for(const l of f.shortLots){
    const covers=f.covers.filter(c=>c.lotId===l.lotId),ids=[l.openEventId,...covers.map(c=>c.coverEventId)];
    const policy='SHORT_GROSS_HISTORICAL_PROCEEDS;COMPONENT_PNL_ADDITIVE;CONTEXT_VALUES_REPEATED_NOT_ADDITIVE';
    for(const [comp,real,unreal] of [
      ['SHORT_LOCAL_PRICE',sum(covers.map(c=>c.securityTradingPnlUsd)).toFixed(),l.securityTradingUnrealizedUsd],
      ['SHORT_SECURITY_FX',sum(covers.map(c=>c.securityFxPnlUsd)).toFixed(),l.securityFxUnrealizedUsd],
    ])valuationBridge.push(bridge(ids,l.lotId,comp,l.remainingUsdCleanProceeds,l.currentUsdCleanLiability,real,unreal,policy));
    if(instruments.get(l.instrumentId)?.assetClass==='bond'){
      const releases=(f.couponReleases??[]).filter(x=>x.lotId===l.lotId);
      const applicable=new Set([l.openEventId,...covers.map(c=>c.coverEventId),...releases.map(x=>x.eventId)]);
      const history=[...new Set(journals.filter(j=>applicable.has(j.eventId)).map(j=>j.eventId))];
      const carrying=d(l.currentSignedAccruedCarryUsd).neg(),mark=d(l.currentUsdAccruedLiability);
      valuationBridge.push(bridge(history,l.lotId,'SHORT_ACCRUED_INTEREST',carrying.toFixed(),mark.toFixed(),sum(covers.map(c=>c.interestPnlUsd)).add(sum(releases.map(x=>x.earnedUsd))).toFixed(),
        carrying.sub(mark).toFixed(),'SHORT_ACCRUED_CARRY;RECLASSIFICATION_IS_RECOGNIZED_INTEREST;UNREALIZED_IS_UNPAID_ACCRUAL;CONTEXT_VALUES_NOT_ADDITIVE'));
    }
    const covered=sum(covers.map(c=>c.quantity));
    shortQuantityConservation.push({lotId:l.lotId,originalQuantity:l.originalQuantity,coveredQuantity:covered.toFixed(),remainingQuantity:l.remainingQuantity,
      residual:d(l.originalQuantity).sub(covered).sub(l.remainingQuantity).toFixed()});
    originalAndRemainingBasis.push({lotId:l.lotId,localProceedsResidual:d(l.originalLocalCleanProceeds).sub(l.remainingLocalCleanProceeds).sub(sum(covers.map(c=>c.consumedLocalCleanProceeds))).toFixed(),
      usdProceedsResidual:d(l.originalUsdCleanProceeds).sub(l.remainingUsdCleanProceeds).sub(sum(covers.map(c=>c.consumedUsdCleanProceeds))).toFixed(),
      localFeeResidual:d(l.originalOpeningFeesLocal).sub(l.remainingOpeningFeeProvenanceLocal).sub(sum(covers.map(c=>c.allocatedOpeningFeesLocal))).toFixed(),
      usdFeeResidual:d(l.originalOpeningFeesUsd).sub(l.remainingOpeningFeeProvenanceUsd).sub(sum(covers.map(c=>c.allocatedOpeningFeesUsd))).toFixed()});
  }
  const assets=d(accounting.settledCash).add(accounting.ownedCleanMarketValue).add(accounting.ownedAccruedMarketValue).add(report.receivable).add(report.collateral??0);
  const liabilities=d(report.payable).add(f.shortCleanLiability).add(f.shortAccruedLiability);
  const reconciliation={
    cashByCurrency:cash.map(c=>({currency:c.currency,availableResidual:d(c.settledLocal).sub(c.restrictedLocal).sub(c.availableUnrestrictedLocal).toFixed(),
      fxResidual:d(c.usdMarketValue).sub(c.usdHistoricalBasis).sub(c.unrealizedFx).toFixed()})),
    ownedCustodyConservation:ownedLots.map(l=>{
      const unsettled=state.pendingTrades.has(l.lotId)?d(l.remainingQuantity):d();
      return {lotId:l.lotId,ownedQuantity:l.remainingQuantity,availableSettledQuantity:l.availableSettledQuantity,
        loanedQuantity:l.loanedQuantity,pledgedQuantity:l.pledgedQuantity,...(unsettled.gt(0)?{pendingReceive:unsettled.toFixed()}:{}),
        residual:d(l.remainingQuantity).sub(l.availableSettledQuantity).sub(l.loanedQuantity).sub(l.pledgedQuantity).sub(unsettled).toFixed()};
    }),
    borrowCustodyConservation:f.custody.filter(c=>c.ownedLotIdOrNull===null).map(c=>({allocationId:c.allocationId,originalDelivered:c.originalQuantity,borrowedCustody:c.borrowedCustody,
      deliveredShort:c.deliveredShort,returned:c.returned,residual:d(c.originalQuantity).sub(c.borrowedCustody).sub(c.deliveredShort).sub(c.returned).toFixed()})),
    shortQuantityConservation,originalAndRemainingBasis,obligationBalances:f.obligations.map(o=>{
      const settled=sum(o.settlements.map(s=>s.local));
      return {obligationId:o.obligationId,originalLocal:o.originalLocal,settledLocal:settled.toFixed(),remainingLocal:o.remainingLocal,
        residual:d(o.originalLocal).sub(settled).sub(o.remainingLocal).toFixed()};
    }),
    journalBalance:[...groups.values()],navBalanceSheet:{nav:report.nav,assets:assets.toFixed(),liabilities:liabilities.toFixed(),residual:d(report.nav).sub(assets).add(liabilities).toFixed()},
    navCapitalPlusPnl:{...([...instruments.values()].some(i=>i.assetClass==='bond'||i.repoProfile)?{unpaidAccruedIncome:accounting.unpaidAccruedIncome}:{}),nav:report.nav,capital:state.contributedCapital,realized:report.realizedPnl,unrealized:report.unrealizedPnl,income:report.income,expenses:report.fees,
      residual:d(report.nav).sub(state.contributedCapital).sub(report.realizedPnl).sub(report.unrealizedPnl).sub(report.income).sub(accounting.unpaidAccruedIncome).add(report.fees).toFixed()},
  };
  return {accounting:[accounting],cash,ownedLots,pending,transactionJournals:journals,valuationBridge,reconciliation};
}

export function consolidateFinancingDetails(reports:ReturnType<typeof financingDetail>[]) {
  const portfolioId='CONSOLIDATED';
  function sumFields<T extends object,K extends keyof T>(rows:T[],keys:readonly K[],target:T):T {
    for(const k of keys)Object.assign(target,{[k]:rows.reduce((s,r)=>s.add(String(r[k])),d()).toFixed()});
    return target;
  }
  const a=reports.flatMap(r=>r.accounting);
  const accounting=[sumFields(a,['settledCash','restrictedCash','receivables','payables','ownedCleanMarketValue','ownedAccruedMarketValue',
    'shortCleanLiability','shortAccruedLiability','collateralReceivables','collateralRefundLiabilities','repoAssets','repoLiabilities','costBasis',
    'realizedPnl','unrealizedPnl','recognizedIncome','unpaidAccruedIncome','expenses','externalCapital','nav'],{...a[0],portfolioId})];
  const byCurrency=new Map<string,typeof reports[number]['cash']>();
  for(const report of reports)for(const c of report.cash){
    let rows=byCurrency.get(c.currency);if(!rows)byCurrency.set(c.currency,rows=[]);rows.push(c);
  }
  const cash=[...byCurrency].sort(([l],[r])=>l.localeCompare(r)).map(([,rows])=>sumFields(rows,['settledLocal','restrictedLocal',
    'availableUnrestrictedLocal','pendingReceivableLocal','pendingPayableLocal','usdHistoricalBasis','usdMarketValue','realizedFx','unrealizedFx'],{...rows[0],portfolioId}));
  const source=reports.map(r=>r.reconciliation);
  const balanceSheet=source.map(r=>r.navBalanceSheet),capital=source.map(r=>r.navCapitalPlusPnl);
  const navBalanceSheet=sumFields(balanceSheet,['nav','assets','liabilities','residual'],{...balanceSheet[0]});
  const navCapitalPlusPnl=sumFields(capital,['nav','capital','realized','unrealized','income','expenses','residual'],{...capital[0]});
  if(capital.some(p=>p.unpaidAccruedIncome!==undefined))navCapitalPlusPnl.unpaidAccruedIncome=sum(capital.map(p=>p.unpaidAccruedIncome??'0')).toFixed();
  type Recon=typeof source[number];
  function tagged<K extends Exclude<keyof Recon,'navBalanceSheet'|'navCapitalPlusPnl'|'cashByCurrency'>>(key:K) {
    return reports.flatMap(r=>r.reconciliation[key].map(row=>({...row,portfolioId:r.accounting[0].portfolioId})));
  }
  return {
    accounting,cash,ownedLots:structuredClone(reports.flatMap(r=>r.ownedLots)),pending:structuredClone(reports.flatMap(r=>r.pending)),
    transactionJournals:structuredClone(reports.flatMap(r=>r.transactionJournals)),valuationBridge:structuredClone(reports.flatMap(r=>r.valuationBridge)),
    reconciliation:{cashByCurrency:cash.map(c=>({currency:c.currency,availableResidual:d(c.settledLocal).sub(c.restrictedLocal).sub(c.availableUnrestrictedLocal).toFixed(),
      fxResidual:d(c.usdMarketValue).sub(c.usdHistoricalBasis).sub(c.unrealizedFx).toFixed()})),
      ownedCustodyConservation:tagged('ownedCustodyConservation'),borrowCustodyConservation:tagged('borrowCustodyConservation'),
      shortQuantityConservation:tagged('shortQuantityConservation'),originalAndRemainingBasis:tagged('originalAndRemainingBasis'),
      obligationBalances:tagged('obligationBalances'),journalBalance:tagged('journalBalance'),navBalanceSheet,navCapitalPlusPnl},
  };
}
