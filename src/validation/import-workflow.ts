/** Public-API qualification against a frozen, independently calculated synthetic book.
 * This adapter reads only raw inputs to build imports. Expected observations are
 * loaded separately and never become ledger events or balancing amounts.
 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {EventStore} from '../api/store.js';
import {makeServer} from '../api/server.js';

type JsonRow=Record<string,any>;
interface Source {sha256:string;page:number;row:string}
interface Sourced {source:Source;value:JsonRow}
export interface FixturePacket {adapterVersion:string;instruments:Sourced[];openingEvents:Sourced[];events:Sourced[]}
interface FixtureInput {
  packet:FixturePacket; methods:string[]; checkpoints:{date:string;prices:Record<string,string>}[];
  eventTypes:Map<string,string>; inputHashes:Record<string,string>; fixturePath:string;
}
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const json=(path:string)=>JSON.parse(readFileSync(path,'utf8'));
const eventId=(method:string,id:string)=>`${method}/${id}`;
const lotId=(method:string,id:string)=>eventId(method,`lot/${id}`);
function decimalCents(value:number|string|bigint):string {
  if(typeof value==='number')assert(Number.isSafeInteger(value),'Unsafe source integer');
  const n=BigInt(value),absolute=n<0n?-n:n;
  return `${n<0n?'-':''}${absolute/100n}.${String(absolute%100n).padStart(2,'0')}`;
}
function basisPointRate(value:number):string {
  assert(Number.isSafeInteger(value)&&value>=0,'Invalid synthetic coupon basis points');
  const n=BigInt(value);return `${n/10000n}.${String(n%10000n).padStart(4,'0')}`;
}
/** Exact presentation normalization, never a tolerance that hides sub-cent values. */
function cents(value:unknown):bigint {
  assert.equal(typeof value,'string','Report amount must be a decimal string');
  const match=/^(-?)(\d+)(?:\.(\d+))?$/.exec(value as string);
  assert(match,`Invalid report decimal ${value}`);
  const fraction=match[3]??'';
  assert(!/[1-9]/.test(fraction.slice(2)),`Report amount is not cent-exact: ${value}`);
  const n=BigInt(match[2])*100n+BigInt(fraction.slice(0,2).padEnd(2,'0'));
  return match[1]?-n:n;
}
function roundReturn(value:string):string {
  const match=/^(-?)(\d+)(?:\.(\d+))?$/.exec(value);assert(match,`Invalid return ${value}`);
  const fraction=(match[3]??'').padEnd(13,'0');
  let scaled=BigInt(match[2])*10n**12n+BigInt(fraction.slice(0,12));
  if(fraction[12]>='5')scaled++;
  return `${match[1]&&scaled!==0n?'-':''}${scaled/10n**12n}.${String(scaled%10n**12n).padStart(12,'0')}`;
}
function fixtureQuantity(value:string,asset:string):string {
  assert(/^\d+$/.test(value),'This fixture has whole security units');
  return (BigInt(value)*(asset==='BOND'?100n:1n)).toString();
}
function csvRows(path:string):JsonRow[] {
  const lines=readFileSync(path,'utf8').trimEnd().split(/\r?\n/);
  const cells=(line:string)=>line.split(',').map(value=>{assert(/^"[^"]*"$/.test(value),'Fixture CSV requires simple quoted cells');return value.slice(1,-1)});
  const columns=cells(lines.shift()!);
  return lines.map(line=>{const values=cells(line);assert.equal(values.length,columns.length);return Object.fromEntries(columns.map((key,i)=>[key,values[i]]))});
}

/** No expected output file is read by this function. */
export function createSyntheticImport(fixturePath=resolve('test/fixtures/synthetic-custody-v1/data')):FixtureInput {
  const inputNames=['instruments.json','opening.json','activity.json','prices.csv'];
  const inputHashes=Object.fromEntries(inputNames.map(name=>[name,hash(readFileSync(join(fixturePath,name)))]));
  const rawInstruments:JsonRow[]=json(join(fixturePath,'instruments.json'));
  const opening:JsonRow=json(join(fixturePath,'opening.json'));
  const activity:JsonRow[]=json(join(fixturePath,'activity.json'));
  const methods=['FIFO','LIFO','HIFO','SPECIFIC'];
  const source=(name:string,row:string):Source=>({sha256:inputHashes[name],page:1,row});
  const eventTypes=new Map<string,string>();
  const packet:FixturePacket={adapterVersion:'synthetic-custody-v1/1',instruments:[],openingEvents:[],events:[]};
  for(const [i,instrument] of rawInstruments.entries()) {
    assert.equal(instrument.currency,'USD');
    assert.equal(instrument.price_per_quantity,instrument.asset==='fixed_coupon_bond'?100:1);
    let value:JsonRow={id:instrument.id,name:`Synthetic ${instrument.id}`,currency:instrument.currency,assetClass:instrument.asset};
    if(instrument.asset==='fixed_coupon_bond'){
      // The raw fixture names a coupon interval, not a maturity. This version
      // explicitly chooses one more semiannual period beyond the tested close.
      assert.equal(instrument.previous_coupon,'2024-09-30');assert.equal(instrument.next_coupon,'2025-03-31');assert.equal(instrument.frequency,2);
      value={...value,assetClass:'bond',faceValue:'100',couponRate:basisPointRate(instrument.annual_coupon_bps),couponFrequency:instrument.frequency,
        issueDate:instrument.previous_coupon,maturityDate:'2025-09-30',dayCount:'ACT/ACT ICMA',schedule:{endOfMonth:true}};
    }
    packet.instruments.push({source:source('instruments.json',String(i+1)),value});
  }
  for(const method of methods) {
    const openingValue={id:eventId(method,'opening'),portfolioId:method,type:'OPENING_CUSTODY',effectiveDate:opening.date,recordedAt:`${opening.date}T00:00:00Z`,
      openingCustody:{currency:opening.currency,cash:decimalCents(opening.cash_cents),sourceRef:'synthetic-custody-v1/opening',
        lots:opening.lots.map((lot:JsonRow)=>({instrumentId:lot.asset,lotId:lotId(method,lot.lot),acquiredDate:lot.acquired,
          originalQuantity:String(lot.asset==='BOND'?lot.quantity/100:lot.quantity),quantity:String(lot.asset==='BOND'?lot.quantity/100:lot.quantity),
          originalCost:decimalCents(lot.original_basis_cents),cost:decimalCents(lot.original_basis_cents),
          ...(lot.asset==='BOND'?{originalAccruedCost:'0',accruedCost:decimalCents(opening.bond_accrued_cents)}:{}),sourceRef:`synthetic-custody-v1/opening/${lot.lot}`}))}};
    packet.openingEvents.push({source:source('opening.json',method),value:openingValue});
    let equityDeclaration='',fundDeclaration='',fundEntitlement=0n;
    const sourceQuantities=new Map<string,bigint>();
    for(const lot of opening.lots)sourceQuantities.set(lot.asset,(sourceQuantities.get(lot.asset)??0n)+BigInt(lot.quantity));
    for(const [i,row] of activity.entries()) {
      const id=row.type==='buy'?lotId(method,row.lot):eventId(method,`activity/${i+1}`);
      const base={id,portfolioId:method,effectiveDate:row.date,recordedAt:`${row.date}T00:00:00Z`};
      let value:JsonRow;
      switch(row.type) {
        case 'sell':value={...base,type:'SELL',instrumentId:row.asset,quantity:String(row.qty),price:decimalCents(row.price),fee:decimalCents(row.fee),
          settlementDate:row.settle,disposalMethod:method,...(method==='SPECIFIC'?{lotSelections:row.specific.map(([lot,q]:[string,number])=>({lotId:lotId(method,lot),quantity:String(q)}))}:{})};break;
        case 'buy':value={...base,type:'BUY',instrumentId:row.asset,quantity:String(row.qty),price:decimalCents(row.price),fee:decimalCents(row.fee),settlementDate:row.settle};break;
        case 'flow':value={...base,type:row.amount>0?'DEPOSIT':'WITHDRAWAL',amount:decimalCents(Math.abs(row.amount))};break;
        case 'split':value={...base,type:'EQUITY_SPLIT',instrumentId:row.asset,ratio:String(row.factor)};break;
        case 'dividend_ex':equityDeclaration=id;value={...base,type:'EQUITY_DIVIDEND_EX',instrumentId:row.asset,ordinaryPerShare:decimalCents(row.cents_per_share),
          payDate:activity.find(item=>item.type==='dividend_pay'&&item.asset===row.asset)!.date};break;
        case 'dividend_pay':value={...base,type:'EQUITY_DIVIDEND_PAYMENT',instrumentId:row.asset,declarationId:equityDeclaration};break;
        case 'fund_ex':fundDeclaration=id;fundEntitlement=(sourceQuantities.get(row.asset)??0n)*BigInt(row.cents_per_share);value={...base,type:'FUND_DISTRIBUTION',instrumentId:row.asset,ordinaryPerShare:decimalCents(row.cents_per_share),capitalGainPerShare:'0',returnOfCapitalPerShare:'0',
          payDate:activity.find(item=>item.type==='fund_pay'&&item.asset===row.asset)!.date};break;
        case 'fund_pay':value={...base,type:'FUND_DISTRIBUTION_PAYMENT',instrumentId:row.asset,declarationId:fundDeclaration,confirmedGrossAmount:decimalCents(fundEntitlement),election:{kind:'CASH'}};break;
        case 'coupon_pay':value={...base,type:'COUPON',instrumentId:row.asset,amount:decimalCents(row.amount)};break;
        default:throw Error(`Unsupported source activity ${row.type}`);
      }
      packet.events.push({source:source('activity.json',`${method}/${i+1}`),value});eventTypes.set(id,value.type);
      if(row.type==='buy'||row.type==='sell')sourceQuantities.set(row.asset,(sourceQuantities.get(row.asset)??0n)+BigInt(row.qty)*(row.type==='buy'?1n:-1n));
      if(row.type==='split')sourceQuantities.set(row.asset,(sourceQuantities.get(row.asset)??0n)*BigInt(row.factor));
      if(row.type==='buy'||row.type==='sell') {
        const settle={id:`${id}/settlement`,portfolioId:method,type:'SETTLE',tradeId:id,effectiveDate:row.settle,recordedAt:`${row.settle}T00:00:00Z`};
        packet.events.push({source:source('activity.json',`${method}/${i+1}/settlement`),value:settle});eventTypes.set(settle.id,settle.type);
      }
    }
  }
  packet.events.sort((a,b)=>a.value.effectiveDate.localeCompare(b.value.effectiveDate));
  const checkpoints=csvRows(join(fixturePath,'prices.csv')).map(row=>({date:row.date,prices:{EQ:decimalCents(row.EQ),FUND:decimalCents(row.FUND),BOND:decimalCents(row.BOND)}}));
  return {packet,methods,checkpoints,eventTypes,inputHashes,fixturePath};
}

export interface QualificationOptions {fixturePath?:string;output?:string}
export async function qualifyImportWorkflow(options:QualificationOptions={}) {
  const startedAt=new Date().toISOString(),start=performance.now();
  const fixture=createSyntheticImport(options.fixturePath);
  const manifest=json(join(fixture.fixturePath,'manifest.json'));
  for(const [name,expected] of Object.entries(manifest.sha256))assert.equal(hash(readFileSync(join(fixture.fixturePath,name))),expected,`Frozen fixture hash ${name}`);
  const expected:{daily:JsonRow[];holdings:JsonRow[];lots:JsonRow[];disposals:JsonRow[]}=json(join(fixture.fixturePath,'expected.json'));
  const temp=mkdtempSync(join(tmpdir(),'portfolio-import-qualification-')),database=join(temp,'book.sqlite');
  let store:EventStore,server:ReturnType<typeof makeServer>,base='';
  const open=async()=>{store=new EventStore(database);server=makeServer(store);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${(server.address() as {port:number}).port}`};
  const close=async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));store.close()};
  const post=async(path:string,body:unknown)=>{const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,body:await response.json() as JsonRow}};
  const ok=(response:{status:number;body:JsonRow},label:string)=>{assert.equal(response.status,200,`${label}: ${JSON.stringify(response.body)}`);return response.body};
  const equal=(actual:unknown,want:unknown,label:string)=>{assert.equal(actual,want,label);comparisons++};
  let comparisons=0,opened=false;
  const controls:string[]=[];
  const normalizedRuns:Record<string,string>={};
  let baselineFinalReport:JsonRow|undefined;
  try {
    await open();opened=true;
    const validation=ok(await post('/v1/imports/validate',{packet:fixture.packet}),'validate');
    assert.equal(validation.valid,true,JSON.stringify(validation.errors));
    assert.equal(store!.events().length,0);assert.equal(store!.instruments().length,0);controls.push('validation has no ledger writes');
    const invalid=structuredClone(fixture.packet);
    invalid.events.push({source:invalid.events[0].source,value:{id:'invalid/withdraw',portfolioId:'FIFO',type:'WITHDRAWAL',amount:'999999999',effectiveDate:'2025-04-01',recordedAt:'2025-04-01T00:00:00Z'}});
    const invalidValidation=ok(await post('/v1/imports/validate',{packet:invalid}),'invalid validate');assert.equal(invalidValidation.valid,false);
    const invalidCommit=await post('/v1/imports/commit',{packet:invalid,packetDigest:invalidValidation.packetDigest,expectedHead:validation.auditHead,idempotencyKey:'invalid'});
    assert.equal(invalidCommit.status,400,JSON.stringify(invalidCommit.body));assert.equal(store!.events().length,0);assert.equal(store!.instruments().length,0);controls.push('invalid economic batch rolls back every instrument/event');
    const request={packet:fixture.packet,packetDigest:validation.packetDigest,expectedHead:validation.auditHead,idempotencyKey:'synthetic-book-v1'};
    const committed=await post('/v1/imports/commit',request);assert([200,201].includes(committed.status),JSON.stringify(committed.body));const receipt=committed.body;
    const retry=await post('/v1/imports/commit',request);assert([200,201].includes(retry.status));assert.deepEqual(retry.body,receipt);controls.push('identical import retry returns original receipt');
    const tampered=structuredClone(request);tampered.packet.events[0].source.sha256='0'.repeat(64);
    assert.equal((await post('/v1/imports/commit',tampered)).status,409);controls.push('changed source reference rejected against bound packet digest');
    assert.equal((await post('/v1/imports/commit',{...request,idempotencyKey:'stale-new-submission'})).status,409);controls.push('stale new submission rejected');

    const reportInput=(date:string,extra:JsonRow={})=>({asOf:date,prices:fixture.checkpoints.find(mark=>mark.date===date)!.prices,includeJournals:true,...extra});
    const normalized=async(label:string)=>{
      const all:JsonRow[]=[];let previousIncome=new Map(fixture.methods.map(method=>[method,0n]));
      for(const checkpoint of fixture.checkpoints.slice(1)) {
        const envelope=ok(await post('/v1/reports/bundle',{...reportInput(checkpoint.date),expectedHead:receipt.auditHead}),`${label} bundle ${checkpoint.date}`);
        equal(envelope.auditHead,receipt.auditHead,'pinned report audit head');
        const bundle=envelope.report;
        if(label==='before-reopen'&&checkpoint.date===fixture.checkpoints.at(-1)!.date)baselineFinalReport=bundle;
        const dayExpected=expected.daily.filter(row=>row.date===checkpoint.date);
        equal(bundle.accounting.length,fixture.methods.length,'portfolio row count');
        for(const wanted of dayExpected) {
          const method=wanted.method,report=bundle.accounting.find((row:JsonRow)=>row.portfolioId===method);assert(report,`Missing ${method}`);
          const journals:JsonRow[]=bundle.journals.filter((row:JsonRow)=>row.portfolioId===method);
          const balance=(account:string)=>journals.filter(row=>row.account===account).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n);
          const paid=(type:string,today=false)=>journals.filter(row=>row.account==='cash'&&fixture.eventTypes.get(row.eventId)===type&&(!today||row.effectiveDate===checkpoint.date)).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n);
          const openLots:JsonRow[]=bundle.openTaxLots.filter((row:JsonRow)=>row.portfolioId===method);
          const remainingFees=openLots.reduce((sum,row)=>sum+cents(row.remainingAcquisitionFees??'0'),0n);
          const remainingPurchased=openLots.reduce((sum,row)=>sum+cents(row.remainingPurchasedAccrued??'0'),0n);
          const disposed:JsonRow[]=bundle.disposalTaxLots.filter((row:JsonRow)=>row.portfolioId===method);
          const netRealized=disposed.reduce((sum,row)=>sum+cents(row.proceeds)-cents(row.fees)-cents(row.cost)-cents(row.acquisitionFees),0n);
          const div=balance('dividend_receivable'),fund=balance('distribution_receivable'),tradeReceivable=balance('trade_receivable'),tradePayable=-balance('trade_payable');
          equal(balance('cash').toString(),cents(report.cash).toString(),`${method} journal cash control`);
          equal((tradeReceivable+div+fund).toString(),cents(report.receivable).toString(),`${method} receivable classification control`);
          const income=cents(report.income)+cents(report.accruedIncome)-remainingPurchased;
          const actual:JsonRow={date:checkpoint.date,method,settled_cash_cents:cents(report.cash).toString(),trade_receivable_cents:tradeReceivable.toString(),trade_payable_cents:tradePayable.toString(),
            trade_date_cash_cents:(cents(report.cash)+tradeReceivable-tradePayable).toString(),external_flow_cents:'0',
            dividend_receivable_cents:div.toString(),fund_distribution_receivable_cents:fund.toString(),fund_distributions_paid_to_date_cents:paid('FUND_DISTRIBUTION_PAYMENT').toString(),
            bond_accrued_cents:cents(report.accruedIncome).toString(),income_paid_today_cents:(paid('EQUITY_DIVIDEND_PAYMENT',true)+paid('FUND_DISTRIBUTION_PAYMENT',true)+paid('COUPON',true)).toString(),
            dividends_paid_to_date_cents:paid('EQUITY_DIVIDEND_PAYMENT').toString(),coupons_paid_to_date_cents:paid('COUPON').toString(),
            income_earned_today_cents:(income-previousIncome.get(method)!).toString(),income_earned_to_date_cents:income.toString(),clean_position_value_cents:cents(report.marketValue).toString(),
            remaining_basis_cents:(cents(report.costBasis)+remainingFees).toString(),fees_to_date_cents:cents(report.fees).toString(),realized_to_date_cents:netRealized.toString(),
            unrealized_cents:(cents(report.unrealizedPnl)-remainingFees).toString(),nav_ex_accrual_cents:(cents(report.nav)-cents(report.accruedIncome)-div-fund).toString(),nav_including_accrual_cents:cents(report.nav).toString()};
          actual.external_flow_cents=journals.filter(row=>row.account==='cash'&&row.effectiveDate===checkpoint.date&&['DEPOSIT','WITHDRAWAL'].includes(fixture.eventTypes.get(row.eventId)??'')).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n).toString();
          previousIncome.set(method,income);
          for(const [key,value] of Object.entries(wanted))if(!['daily_twr','linked_twr'].includes(key))equal(actual[key],value,`${label} ${method} ${checkpoint.date} ${key}`);
          const wantedHoldings=expected.holdings.filter(row=>row.date===checkpoint.date&&row.method===method);
          const held:JsonRow[]=bundle.holdings.filter((row:JsonRow)=>row.portfolioId===method);equal(held.length,wantedHoldings.length,'holding row count');
          for(const h of wantedHoldings) {
            const actualHolding=held.find(row=>row.instrumentId===h.asset);assert(actualHolding);
            const fee=openLots.filter(row=>row.instrumentId===h.asset).reduce((sum,row)=>sum+cents(row.remainingAcquisitionFees??'0'),0n);
            equal(fixtureQuantity(actualHolding.quantity,h.asset),h.quantity,`${method} ${checkpoint.date} ${h.asset} quantity`);
            equal(cents(actualHolding.cleanMarketValue).toString(),h.clean_value_cents,'holding value');
            equal((cents(actualHolding.cleanCostBasis)+fee).toString(),h.basis_cents,'holding fee-inclusive basis');
          }
          const wantedLots=expected.lots.filter(row=>row.date===checkpoint.date&&row.method===method);equal(openLots.length,wantedLots.length,'open lot count');
          for(const l of wantedLots) {
            const actualLot=openLots.find(row=>row.lotId===lotId(method,l.lot)&&row.instrumentId===l.asset);assert(actualLot,`${method} ${checkpoint.date} missing ${l.lot}`);
            equal(actualLot.acquiredDate,l.acquired,'lot acquired date');
            equal(fixtureQuantity(actualLot.remainingQuantity,l.asset),l.quantity,'lot quantity');
            equal((cents(actualLot.remainingCleanCostBasis)+cents(actualLot.remainingAcquisitionFees??'0')).toString(),l.remaining_basis_cents,'lot fee-inclusive basis');
          }
          if(checkpoint.date===fixture.checkpoints.at(-1)!.date) {
            const wantedDisposals=expected.disposals.filter(row=>row.method===method);equal(disposed.length,wantedDisposals.length,'disposal allocation count');
            for(const d of wantedDisposals) {
              const actualDisposal=disposed.find(row=>row.lotId===lotId(method,d.lot)&&row.disposedDate===d.date);assert(actualDisposal);
              equal(actualDisposal.quantity,d.quantity,'disposed quantity');
              equal((cents(actualDisposal.proceeds)-cents(actualDisposal.fees)).toString(),d.net_proceeds_cents,'net disposal proceeds');
              equal((cents(actualDisposal.cost)+cents(actualDisposal.acquisitionFees)).toString(),d.basis_cents,'disposed fee-inclusive basis');
              equal((cents(actualDisposal.proceeds)-cents(actualDisposal.fees)-cents(actualDisposal.cost)-cents(actualDisposal.acquisitionFees)).toString(),d.realized_cents,'net disposal gain');
            }
          }
          assert(bundle.lotReconciliation.find((row:JsonRow)=>row.portfolioId===method)?.reconciled,`${method} engine lot reconciliation`);
          all.push(actual);
        }
      }
      for(const method of fixture.methods) {
        const history=ok(await post('/v1/reports/ledger-history',{expectedHead:receipt.auditHead,checkpoints:fixture.checkpoints,portfolioIds:[method],flowTiming:'beginning-of-day'}),`${label} history ${method}`).report;
        equal(history.periods.length,90,'history period count');equal(history.snapshots.length,91,'history snapshot count');
        for(const period of history.periods) {
          const wanted=expected.daily.find(row=>row.method===method&&row.date===period.to)!;
          equal(cents(period.closingNav).toString(),wanted.nav_including_accrual_cents,'history NAV');
          equal(cents(period.externalFlowAtStart).toString(),wanted.external_flow_cents,'history beginning flow');
          equal(roundReturn(period.periodReturn),wanted.daily_twr,'daily TWR');equal(roundReturn(period.linkedTwr),wanted.linked_twr,'daily linked TWR');
          const actual=all.find(row=>row.method===method&&row.date===period.to)!;actual.daily_twr=roundReturn(period.periodReturn);actual.linked_twr=roundReturn(period.linkedTwr);
        }
        equal(roundReturn(history.timeWeightedReturn),expected.daily.find(row=>row.method===method&&row.date==='2025-03-31')!.linked_twr,'final linked TWR');
      }
      normalizedRuns[label]=hash(JSON.stringify(all));
    };
    await normalized('before-reopen');
    const observations=expected.daily.filter(row=>row.date==='2025-03-31').flatMap(row=>[
      {path:['accounting',{where:{portfolioId:row.method}},'cash'],expected:decimalCents(row.settled_cash_cents),tolerance:'0',source:{sha256:manifest.sha256['expected.json'],page:1,row:`${row.method}/2025-03-31/cash`}},
      {path:['accounting',{where:{portfolioId:row.method}},'nav'],expected:decimalCents(row.nav_including_accrual_cents),tolerance:'0',source:{sha256:manifest.sha256['expected.json'],page:1,row:`${row.method}/2025-03-31/nav`}}
    ]);
    const reconRequest={expectedHead:receipt.auditHead,report:{kind:'bundle',input:reportInput('2025-03-31')},observations};
    const reconciliation=ok(await post('/v1/reconciliations',reconRequest),'reconciliation');assert.equal(reconciliation.passed,true);assert.equal(reconciliation.coverage,'submitted-fields');assert.equal(reconciliation.comparisons.length,8);
    const wrongObservation=structuredClone(reconRequest);wrongObservation.observations[0].expected='29666.01';
    assert.equal(ok(await post('/v1/reconciliations',wrongObservation),'penny discrepancy').passed,false);controls.push('reconciliation detects one-cent difference');
    await close();opened=false;await open();opened=true;await normalized('after-reopen');
    assert.equal(normalizedRuns['before-reopen'],normalizedRuns['after-reopen']);controls.push('all normalized daily reports reproduce after SQLite reopen');
    const priorDeposit=fixture.packet.events.find(row=>row.value.portfolioId==='FIFO'&&row.value.type==='DEPOSIT')!.value;
    const correction={...priorDeposit,id:'FIFO/deposit-correction',supersedes:priorDeposit.id,amount:'5010',recordedAt:'2025-04-01T00:00:00Z'};
    assert.equal((await post('/events',[correction])).status,201);controls.push('backdated correction accepted through normal event API');
    const current=ok(await post('/reports/bundle',reportInput('2025-03-31')),'corrected report');
    equal(cents(current.accounting.find((row:JsonRow)=>row.portfolioId==='FIFO').cash).toString(),'2967600','corrected closing cash');
    const known=ok(await post('/reports/bundle',reportInput('2025-03-31',{knownAt:'2025-03-31T23:59:59Z'})),'known-at report');
    equal(cents(known.accounting.find((row:JsonRow)=>row.portfolioId==='FIFO').cash).toString(),'2966600','pre-correction known-at cash');
    const {knownAt:knownCutoff,...knownEconomics}=known;
    const {knownAt:baselineCutoff,...baselineEconomics}=baselineFinalReport!;
    assert.deepEqual(knownEconomics,baselineEconomics);controls.push('known-at query restores the complete original closing report and journals');
    assert.equal((await post('/v1/reconciliations',reconRequest)).status,409);controls.push('stale pinned reconciliation rejected after correction');
    const laterRetry=await post('/v1/imports/commit',request);assert([200,201].includes(laterRetry.status));assert.deepEqual(laterRetry.body,receipt);controls.push('original import retry remains stable after later writes');
    const result={status:'passed',startedAt,finishedAt:new Date().toISOString(),scope:'Real HTTP API and SQLite engine replay against independent synthetic observations; not external custodian reconciliation',
      fixture:'synthetic-custody-v1',inputHashes:fixture.inputHashes,expectedSha256:manifest.sha256['expected.json'],adapterVersion:fixture.packet.adapterVersion,
      coverage:{days:90,portfolios:4,dailyRowsPerRun:expected.daily.length,holdingRowsPerRun:expected.holdings.length,lotRowsPerRun:expected.lots.length,disposalRowsPerRun:expected.disposals.length,runs:2,comparisons},
      normalization:['Integer source cents to decimal dollars','Bond face quantity divided by $100 face per engine unit','Fee-inclusive basis and net realized P&L derived from explicit report fee fields','Cash receipts and receivable components read from engine journals','Returns rounded half away from zero to 12 places'],
      syntheticTermAssumptions:['Bond maturity horizon 2025-09-30 is chosen after the fixture period solely to materialize its explicitly checked semiannual schedule; no maturity outcome is tested',
        'Fund receipt confirmation is calculated from raw ex-date share quantity and distribution rate under the scripted full-payment scenario; the following reinvestment remains a separate trade'],
      controls,normalizedRuns,importReceipt:receipt,elapsedMs:performance.now()-start,resourceUsage:process.resourceUsage()};
    if(options.output){mkdirSync(dirname(resolve(options.output)),{recursive:true});writeFileSync(options.output,JSON.stringify(result,null,2)+'\n')}
    return result;
  } finally {if(opened)await close();rmSync(temp,{recursive:true,force:true})}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const outputIndex=process.argv.indexOf('--output'),fixtureIndex=process.argv.indexOf('--fixture');
  const result=await qualifyImportWorkflow({...(outputIndex>=0?{output:process.argv[outputIndex+1]}:{}),...(fixtureIndex>=0?{fixturePath:resolve(process.argv[fixtureIndex+1])}:{})});
  console.log(JSON.stringify({status:result.status,coverage:result.coverage,controls:result.controls,elapsedMs:result.elapsedMs},null,2));
}
