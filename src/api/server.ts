import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {z} from 'zod';
import {AccountingEngine} from '../core/engine.js';
import {timeWeightedReturn,moneyWeightedReturn,brinsonFachler,bondAnalytics} from '../reports/reports.js';
import {commitImport,pinnedReport,reconcile,validateImport,WorkflowConflict} from './import-workflow.js';
import {EventStore} from './store.js';
import {AccountingService, type AccountingReportKind, type ReportCacheOptions} from './service.js';
import {date, decimal, eventSchema, instrumentFactSchema, instrumentSchema, ledgerHistorySchema} from './schemas.js';
const reportRoutes = new Map<string, AccountingReportKind>([
  ['/reports/accounting', 'accounting'], ['/reports/tax-lots', 'tax-lots'],
  ['/reports/holdings', 'holdings'], ['/reports/bundle', 'bundle'],
]);
const marketSelectionSchema=z.object({source:z.union([z.string().min(1),z.record(z.string(),z.string().min(1))]),keys:z.array(z.string().min(1)).min(1).max(10000),maxAgeDays:z.number().int().min(0).max(36600)}).strict();
export interface ApiAccess {readToken?:string;writeToken?:string}
const sameToken=(given:string,expected:string)=>{const a=Buffer.from(given),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b)};
export function makeServer(store:EventStore,access:ApiAccess={},options:ReportCacheOptions={}){const service=new AccountingService(store,options);return createServer(async(req,res)=>{
  const send=(status:number,data:unknown)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data))};
  try{
    const url=new URL(req.url??'/', 'http://localhost');
    if(req.method==='GET'&&url.pathname==='/health')return send(200,{status:'ok',version:'0.1.0',storage:'sqlite',scope:'local research prototype'});
    if(access.readToken||access.writeToken){const token=(req.headers.authorization??'').replace(/^Bearer /,'');const write=req.method==='POST'&&['/instruments','/events','/books','/market-data','/instrument-facts','/ledger-batch','/v1/imports/commit'].includes(url.pathname);const allowed=Boolean(access.writeToken&&sameToken(token,access.writeToken))||(!write&&Boolean(access.readToken&&sameToken(token,access.readToken)));if(!allowed)return send(401,{error:'Valid bearer token with required access is required'});}
    if(req.method==='GET'&&url.pathname==='/instruments')return send(200,store.instruments());
    if(req.method==='GET'&&url.pathname==='/instrument-facts')return send(200,store.instrumentFacts());
    if(req.method==='GET'&&url.pathname==='/books')return send(200,store.bookPolicies());
    if(req.method!=='POST')return send(404,{error:'Unknown route'});
    let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>8_000_000)return send(413,{error:'Request exceeds 8 MB; use smaller batches'})}
    const body=JSON.parse(raw);
    if(url.pathname==='/v1/imports/validate')return send(200,await validateImport(store,body));
    if(url.pathname==='/v1/imports/commit')return send(201,commitImport(store,body));
    if(url.pathname==='/v1/reconciliations')return send(200,reconcile(service,body));
    if(url.pathname.startsWith('/v1/reports/'))return send(200,pinnedReport(service,url.pathname.slice('/v1/reports/'.length),body));
    if(url.pathname==='/market-data'){if(!Array.isArray(body))throw new Error('Expected market-observation array');store.appendMarketObservations(body);return send(201,{accepted:body.length})}
    if(url.pathname==='/market-data/resolve')return send(200,store.resolveMarketData(body));
    if(url.pathname==='/books'){const items=z.array(z.object({portfolioId:z.string().min(1),instrumentId:z.string().min(1),method:z.literal('POOLED_AVERAGE')}).strict()).parse(body);store.appendBookPolicies(items);return send(201,{accepted:items.length})}
    if(url.pathname==='/instruments'){
      const items=z.array(instrumentSchema).max(10000).parse(body);
      if(items.some(i=>'rightsTerms' in i && i.rightsTerms)){
        const submitted=new Set(items.map(i=>i.id));
        new AccountingEngine([...store.instruments().filter(i=>!submitted.has(i.id)),...items]);
      }else new AccountingEngine(items);
      store.appendInstruments(items);return send(201,{accepted:items.length});
    }
    if(url.pathname==='/instrument-facts'){const facts=z.array(instrumentFactSchema).min(1).max(20000).parse(body);service.appendLedgerBatch(facts,[]);return send(201,{accepted:facts.length})}
    if(url.pathname==='/ledger-batch'){const x=z.object({instrumentFacts:z.array(instrumentFactSchema).max(20000),events:z.array(eventSchema).max(20000)}).strict().parse(body);service.appendLedgerBatch(x.instrumentFacts,x.events);return send(201,{instrumentFacts:x.instrumentFacts.length,events:x.events.length})}
    if(url.pathname==='/events'){
      const items=z.array(eventSchema).max(20000).parse(body);
      service.appendEvents(items);return send(201,{accepted:items.length});
    }
    if(url.pathname==='/reports/private-fund'){
      const input=z.object({portfolioId:z.string().min(1),asOf:date,knownAt:z.iso.datetime().optional()}).strict().parse(body);
      return send(200,service.privateFundReport(input));
    }
    if(url.pathname==='/reports/listed-book'){
      const input=z.object({portfolioId:z.string().min(1),asOf:date,knownAt:z.iso.datetime().optional(),prices:z.record(z.string(),decimal).optional()}).strict().parse(body);
      return send(200,service.listedBookReport(input));
    }
    if(url.pathname==='/reports/ledger-history') {
      const json=service.ledgerHistoryJson(ledgerHistorySchema.parse(body));
      res.writeHead(200,{'content-type':'application/json'});res.end(json);return;
    }
    if(url.pathname==='/reports/ledger-history/market-data') {
      const input=z.object({checkpoints:z.array(z.union([z.object({date,marketData:marketSelectionSchema}).strict(),z.object({date,prices:z.object({}).strict()}).strict()])).min(1).max(10000),flowTiming:z.enum(['beginning-of-day','end-of-day']),knownAt:z.iso.datetime().optional(),portfolioIds:z.array(z.string()).optional(),xirrBracket:z.tuple([z.number(),z.number()]).optional()}).strict().parse(body);
      const result=store.readSnapshot(()=>{
        const marketData=input.checkpoints.map(point=>'marketData' in point?store.resolveMarketData({...point.marketData,asOf:point.date,...(input.knownAt===undefined?{}:{knownAt:input.knownAt})}):null);
        const history=ledgerHistorySchema.parse({...input,checkpoints:input.checkpoints.map((point,index)=>({date:point.date,prices:marketData[index]?.prices??{}}))});
        return {report:JSON.parse(service.ledgerHistoryJson({...history,checkpoints:history.checkpoints.map((mark,k)=>{const point=input.checkpoints[k],selected=marketData[k];return selected&&'marketData' in point?{...mark,valuationEvidence:{selected,maxAgeDays:point.marketData.maxAgeDays}}:mark})})),marketData};
      });return send(200,result);
    }
    const reportKind = reportRoutes.get(url.pathname);
    if (reportKind) {
      const input=z.object({asOf:date,knownAt:z.iso.datetime().optional(),prices:z.record(z.string(),decimal).optional(),marketData:marketSelectionSchema.optional(),portfolioIds:z.array(z.string()).optional(),instrumentIds:z.array(z.string().min(1)).optional(),includeJournals:z.boolean().default(false),includeFinancing:z.boolean().optional()}).strict()
        .refine(item=>(item.prices===undefined)!==(item.marketData===undefined),'Supply exactly one of prices or marketData').parse(body);
      if(input.marketData){
        const result=store.readSnapshot(()=>{
          const marketData=store.resolveMarketData({...input.marketData!,asOf:input.asOf,...(input.knownAt===undefined?{}:{knownAt:input.knownAt})});
          const {marketData:selection,...reportInput}=input;
          return {report:JSON.parse(service.reportJson(reportKind,{...reportInput,prices:marketData.prices,valuationEvidence:{selected:marketData,maxAgeDays:selection!.maxAgeDays}})),marketData};
        });return send(200,result);
      }
      const {marketData:selection,...reportInput}=input;
      const json=service.reportJson(reportKind,{...reportInput,prices:input.prices!});res.writeHead(200,{'content-type':'application/json'});res.end(json);return;
    }
    if(url.pathname==='/reports/twr')return send(200,{return:timeWeightedReturn(z.array(z.object({openingNav:decimal,closingNav:decimal,externalFlowAtEnd:decimal})).parse(body))});
    if(url.pathname==='/reports/xirr')return send(200,{return:moneyWeightedReturn(z.array(z.object({date,amount:z.number()})).parse(body))});
    if(url.pathname==='/reports/attribution')return send(200,brinsonFachler(z.array(z.object({portfolioWeight:z.number(),benchmarkWeight:z.number(),portfolioReturn:z.number(),benchmarkReturn:z.number()})).parse(body)));
    if(url.pathname==='/reports/bond-analytics'){const input=z.object({cashflows:z.array(z.object({years:z.number(),amount:z.number()})),yieldRate:z.number()}).parse(body);return send(200,bondAnalytics(input.cashflows,input.yieldRate))}
    send(404,{error:'Unknown route'});
  }catch(e){send(e instanceof WorkflowConflict?409:400,{error:e instanceof Error?e.message:'Request failed'})}
})}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const path=process.env.PORTFOLIO_DB??'artifacts/portfolio.sqlite';mkdirSync(dirname(path),{recursive:true});const store=new EventStore(path);const server=makeServer(store,{readToken:process.env.PORTFOLIO_READ_TOKEN,writeToken:process.env.PORTFOLIO_WRITE_TOKEN});server.listen(Number(process.env.PORT??3000),'127.0.0.1',()=>console.log('Portfolio API listening on http://127.0.0.1:'+String(process.env.PORT??3000)));for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>server.close(()=>{store.close();process.exit(0)}))}
