import {mkdirSync,writeFileSync} from 'node:fs';
import {generateDataset} from './data/generator.js';
import {AccountingEngine} from './core/engine.js';
import {EventStore} from './api/store.js';
import {accountingReport,consolidate} from './reports/reports.js';
import {openTaxLotReport,disposalTaxLotReport,reconcileTaxLots} from './reports/tax-lots.js';
const data=generateDataset({transactions:2000,portfolios:10,instruments:100,seed:42});
const engine=new AccountingEngine(data.instruments);engine.replay(data.events);
mkdirSync('artifacts',{recursive:true});const store=new EventStore(process.env.PORTFOLIO_DB??'artifacts/portfolio.sqlite');
try{store.appendInstruments(data.instruments);store.appendEvents(data.events);}finally{store.close()}
const rows=accountingReport(engine.states.values(),engine.instruments,engine.modules,data.prices,data.asOf);
const lots=openTaxLotReport(engine.states.values(),engine.instruments,engine.modules,data.prices,data.asOf);
writeFileSync('artifacts/demo-report.json',JSON.stringify({asOf:data.asOf,total:consolidate(rows),portfolios:rows,openLots:lots,disposals:disposalTaxLotReport(engine.states.values()),reconciliation:reconcileTaxLots(lots,rows)},null,2));
writeFileSync('artifacts/demo-report-request.json',JSON.stringify({asOf:data.asOf,prices:data.prices},null,2));
console.log(JSON.stringify({portfolios:rows.length,openLots:lots.length,events:data.events.length,report:'artifacts/demo-report.json',request:'artifacts/demo-report-request.json'}));
