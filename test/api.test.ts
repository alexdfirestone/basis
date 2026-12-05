import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('persistent API validates atomic batches and reproduces historical reports',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-')),path=join(dir,'test.sqlite');let store=new EventStore(path);const server=makeServer(store);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address() as {port:number};const base=`http://127.0.0.1:${address.port}`;
 const post=async(route:string,body:unknown)=>{const r=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json() as any}};
 try {
 assert.equal((await post('/instruments',[{id:'A',name:'A',assetClass:'equity',currency:'USD'}])).status,201);
 assert.equal((await post('/instruments',[{id:'A',name:'A',assetClass:'equity',currency:'USD'}])).status,201);
 const deposit={id:'d',portfolioId:'p',type:'DEPOSIT',amount:'1000',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z'};
 assert.equal((await post('/events',[deposit])).status,201);
 assert.equal((await post('/events',[deposit])).status,201);
 assert.equal((await post('/events',[{...deposit,id:'d2'},{...deposit,id:'bad',type:'WITHDRAWAL',amount:'100000'}])).status,400);
 assert.equal(store.events().length,1);
 assert.equal((await post('/events',[{id:'b',portfolioId:'p',type:'BUY',instrumentId:'A',quantity:'2',price:'100',effectiveDate:'2025-01-02',settlementDate:'2025-01-03',recordedAt:'2025-01-02T00:00:00Z'}])).status,201);
 const r=await post('/reports/accounting',{asOf:'2025-01-02',prices:{A:'110'},includeJournals:true});assert.equal(r.status,200);assert.equal(r.data.total.nav,'1020');assert.equal(r.data.total.payable,'200');assert.ok(r.data.journals.length>0);
 assert.equal((await post('/reports/accounting',{asOf:'2025-01-02',prices:{}})).status,400);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();store=new EventStore(path);assert.equal(store.events().length,2);store.close();rmSync(dir,{recursive:true,force:true})}
});
test('optional read/write tokens separate report access from mutations',async()=>{
 const store=new EventStore(':memory:'),server=makeServer(store,{readToken:'test-read',writeToken:'test-write'});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 try{
 assert.equal((await fetch(base+'/instruments')).status,401);
 assert.equal((await fetch(base+'/instruments',{headers:{authorization:'Bearer test-read'}})).status,200);
 assert.equal((await fetch(base+'/events',{method:'POST',headers:{authorization:'Bearer test-read'},body:'[]'})).status,401);
 assert.equal((await fetch(base+'/events',{method:'POST',headers:{authorization:'Bearer test-write'},body:'[]'})).status,201);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()}
});
test('API persists pooled election and explicit specific-lot selections',async()=>{
 const store=new EventStore(':memory:'),server=makeServer(store);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const post=async(path:string,body:unknown)=>{const r=await fetch(base+path,{method:'POST',body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any}};
 try{
 assert.equal((await post('/instruments',[{id:'E',assetClass:'equity',currency:'USD',name:'Equity'}])).status,201);
 assert.equal((await post('/books',[{portfolioId:'pool',instrumentId:'E',method:'POOLED_AVERAGE'}])).status,201);
 for(const portfolioId of ['pool','specific']){
 const common={portfolioId,effectiveDate:'2025-03-01',recordedAt:'2025-03-01T00:00:00Z'};
 const events=[{...common,id:portfolioId+'-fund',type:'DEPOSIT',amount:'1000'},...['10','20'].map((price,i)=>({...common,id:portfolioId+'-'+i,type:'BUY',instrumentId:'E',quantity:'10',price,settlementDate:'2025-03-02'})),{...common,id:portfolioId+'-sale',type:'SELL',instrumentId:'E',quantity:'5',price:'30',settlementDate:'2025-03-02',...(portfolioId==='specific'?{disposalMethod:'SPECIFIC',lotSelections:[{lotId:'specific-1',quantity:'5'}]}:{})}];
 const result=await post('/events',events);assert.equal(result.status,201,JSON.stringify(result.body));
 }
 const result=await post('/reports/tax-lots',{asOf:'2025-03-01',prices:{E:'30'}});assert.equal(result.status,200,JSON.stringify(result.body));
 assert.equal(result.body.disposals.find((d:any)=>d.portfolioId==='pool').realizedPnl,'75');
 assert.equal(result.body.disposals.find((d:any)=>d.portfolioId==='specific').realizedPnl,'50');
 assert.ok(result.body.reconciliation.every((r:any)=>r.reconciled));
 assert.equal((await post('/books',[{portfolioId:'specific',instrumentId:'E',method:'POOLED_AVERAGE'}])).status,400);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close()}
});
