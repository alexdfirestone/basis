import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve} from 'node:path';
import {cpus,release,totalmem} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {checkGlobalHistory,checkGlobalLots,generateGlobalWorkload,globalCorrection,globalWorkloadHash,type GlobalWorkload,type GlobalWorkloadConfig} from './global-workload.js';
import type {EventStore} from '../api/store.js';
import type {AccountingService,ReportCacheOptions} from '../api/service.js';

interface Implementation {id:string;role:'canonical'|'candidate';moduleRoot:string;sourceRoots:string[];admissionPath:string;serviceOptions?:ReportCacheOptions}
interface GlobalAdmission {status:string;moduleRoot:string;archivedAt:string;admittedAt:string;files:Record<string,string>;evidencePaths:string[];evidenceHashes:Record<string,string>;runtimeBindings:Record<string,string>}
interface Cell {id:string;workload:GlobalWorkloadConfig;heapMb:number;cpuCount:number}
export interface GlobalBenchmarkPlan {
  version:1;phase:'smoke'|'discovery'|'confirmation'|'resources';purpose:string;repeats:number;orderSeed:number;timeoutMs:number;
  corpusRoot:string;implementations:Implementation[];cells:Cell[];evidencePaths:string[];nominationPath?:string;
}
interface Job {id:string;cell:Cell;implementation:Implementation;repeat:number;cpus:number[];corpusPath:string;corpusSha256:string;corpusLogicalSha256:string}
interface Metric {phase:string;status:'passed'|'failed';wallMs:number;cpuMs:number;processPeakRssMb:number;rssMb:number;heapUsedMb:number;databaseBytes:number;outputSha256?:string;outputBytes?:number;historyStats?:unknown;validationStats?:unknown}
interface WorkerResult {status:'passed'|'failed';stage:string;metrics:Metric[];error?:string;inputSha256?:string;inputUnchanged?:boolean;workload?:GlobalWorkload['metadata'];checks?:unknown;cacheStats?:unknown;audit?:unknown;outputHashes?:Record<string,string>}
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const digest=(value:unknown)=>sha(JSON.stringify(value));
const json=(path:string,value:unknown)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n');
const read=<T>(path:string):T=>JSON.parse(readFileSync(path,'utf8')) as T;
const safePath=(file:string)=>{const within=relative(process.cwd(),resolve(file));assert.ok(within!==''&&within!=='..'&&!within.startsWith('../')&&!within.startsWith('/'),'Path must be within the project: '+file);return within};
function affinity():number[] {const match=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);assert.ok(match);return match[1].split(',').flatMap(part=>{const [lo,hi]=part.split('-').map(Number);return Array.from({length:(hi??lo)-lo+1},(_,i)=>lo+i)})}
function maybeRead(path:string):string|null {try{return readFileSync(path,'utf8').trim()}catch{return null}}
function validatePlan(plan:GlobalBenchmarkPlan) {
  assert.equal(plan.version,1);assert.ok(['smoke','discovery','confirmation','resources'].includes(plan.phase));assert.ok(plan.purpose);
  assert.ok(Number.isSafeInteger(plan.repeats)&&plan.repeats>=(plan.phase==='confirmation'||plan.phase==='resources'?7:1)&&plan.repeats<=31);
  assert.ok(Number.isSafeInteger(plan.orderSeed));assert.ok(plan.timeoutMs>=1000&&plan.timeoutMs<=1800000);
  assert.ok(plan.cells.length>=1&&plan.cells.length<=30&&plan.implementations.length>=1&&plan.implementations.length<=6);
  assert.equal(plan.implementations.filter(item=>item.role==='canonical').length,1,'Exactly one immutable new-feature canonical implementation is required');
  for(const items of [plan.cells,plan.implementations]){assert.equal(new Set(items.map(item=>item.id)).size,items.length);for(const item of items)assert.match(item.id,/^[a-zA-Z0-9_-]{1,100}$/)}
  for(const cell of plan.cells){assert.ok(Number.isSafeInteger(cell.heapMb)&&cell.heapMb>=256&&cell.heapMb<=4096);assert.ok(Number.isSafeInteger(cell.cpuCount)&&cell.cpuCount>=1&&cell.cpuCount<=affinity().length)}
  if(plan.phase==='confirmation'||plan.phase==='resources')assert.ok(plan.nominationPath,'Held-out phases require a recorded nomination');
}

/** Prepare all corpus bytes and oracle outcomes before any measured worker.
 * This command does not import any implementation or measure performance. */
export function freezeGlobalCorpora(plan:GlobalBenchmarkPlan,output:string) {
  validatePlan(plan);mkdirSync(dirname(resolve(output)),{recursive:true});mkdirSync(output);
  const entries=plan.cells.map(cell=>{const workload=generateGlobalWorkload(cell.workload),file=cell.id+'.json';json(join(output,file),workload);return{id:cell.id,configSha256:digest(cell.workload),file,sha256:sha(readFileSync(join(output,file))),logicalSha256:globalWorkloadHash(workload),metadata:workload.metadata}});
  const manifest={version:1,createdAt:new Date().toISOString(),purpose:'Immutable synthetic input and independent expected outcomes, frozen without importing an implementation or timing it.',generatorSource:'src/research/global-workload.ts',generatorSourceSha256:sha(readFileSync('src/research/global-workload.ts')),entries};
  json(join(output,'manifest.json'),manifest);return manifest;
}
function fingerprint(plan:GlobalBenchmarkPlan) {
  const files:Record<string,string>={};
  function visit(path:string) {
    const within=safePath(path),stat=lstatSync(path);assert.ok(!stat.isSymbolicLink(),'Source root may not be a symlink: '+path);
    if(stat.isDirectory()){for(const entry of readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){if(entry.name==='.bin')continue;assert.ok(!entry.isSymbolicLink(),'Unexpected source symlink: '+join(path,entry.name));visit(join(path,entry.name))}}
    else if(stat.isFile())files[within]=sha(readFileSync(path));else throw new Error('Unsupported snapshot file '+path);
  }
  // All actual dependency bytes are bound; package-lock alone is insufficient.
  for(const path of ['src','test','dist/src','node_modules','package.json','package-lock.json','tsconfig.json','scripts/global-analysis.py',...plan.evidencePaths,...(plan.nominationPath?[plan.nominationPath]:[]),plan.corpusRoot,...plan.implementations.flatMap(implementation=>{const admission=read<GlobalAdmission>(implementation.admissionPath);return[...implementation.sourceRoots,implementation.moduleRoot,implementation.admissionPath,...Object.keys(admission.files),...admissionEvidence(admission)]})])visit(resolve(path));
  files['runtime:'+process.execPath]=sha(readFileSync(process.execPath));
  const sorted=Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)));return{digest:digest(sorted),files:sorted};
}
function databaseBytes(path:string):number {return[path,path+'-wal',path+'-shm'].reduce((sum,file)=>sum+(existsSync(file)?statSync(file).size:0),0)}
function admissionEvidence(admission:GlobalAdmission):string[] {
  assert.ok(Array.isArray(admission.evidencePaths)&&admission.evidencePaths.length>0&&admission.evidencePaths.every(file=>typeof file==='string'),'Admission requires evidencePaths');
  assert.equal(new Set(admission.evidencePaths).size,admission.evidencePaths.length,'Duplicate admission evidence path');
  assert.ok(admission.evidenceHashes&&typeof admission.evidenceHashes==='object'&&!Array.isArray(admission.evidenceHashes),'Admission requires evidenceHashes');
  assert.deepEqual(Object.keys(admission.evidenceHashes).sort(),[...admission.evidencePaths].sort(),'Admission evidence hashes must exactly cover evidencePaths');
  for(const file of admission.evidencePaths){assert.equal(file,safePath(file),'Admission evidence path must be normalized project-relative');assert.match(admission.evidenceHashes[file],/^[0-9a-f]{64}$/,'Invalid admission evidence SHA-256');assert.ok(lstatSync(file).isFile(),'Admission evidence must be a regular file');assert.equal(sha(readFileSync(file)),admission.evidenceHashes[file],'Admission evidence drift: '+file)}
  return admission.evidencePaths;
}
function admissionRuntime(admission:GlobalAdmission) {
  const bindings=admission.runtimeBindings,runtime='runtime:'+process.execPath;
  assert.ok(bindings&&typeof bindings==='object'&&!Array.isArray(bindings),'Admission requires runtimeBindings');
  assert.ok(Object.hasOwn(bindings,runtime)&&Object.keys(bindings).some(file=>file.startsWith('node_modules/')),'Admission must bind current Node and installed dependencies');
  for(const [file,expected]of Object.entries(bindings)){
    assert.match(expected,/^[0-9a-f]{64}$/,'Invalid admission runtime/dependency SHA-256');
    const source=file===runtime?process.execPath:file;
    if(file!==runtime){assert.ok(file.startsWith('node_modules/'),'Unexpected admission runtime/dependency path: '+file);assert.equal(file,safePath(file),'Admission dependency must be normalized project-relative')}
    assert.ok(lstatSync(source).isFile(),'Admission runtime/dependency must be a regular file');
    assert.equal(sha(readFileSync(source)),expected,'Admission runtime/dependency drift: '+file);
  }
}
function validateAdmission(implementation:Implementation) {
  const admission=read<GlobalAdmission>(implementation.admissionPath);
  assert.equal(admission.status,'passed','Implementation is not admitted');assert.equal(resolve(admission.moduleRoot),resolve(implementation.moduleRoot),'Admission is bound to a different implementation');
  for(const key of ['archivedAt','admittedAt'] as const)assert.ok(typeof admission[key]==='string'&&/Z$/.test(admission[key])&&Number.isFinite(Date.parse(admission[key])),'Admission requires UTC '+key);
  assert.ok(admission.files&&Object.keys(admission.files).length,'Admission must bind implementation file hashes');
  admissionEvidence(admission);
  admissionRuntime(admission);
  for(const [file,expected]of Object.entries(admission.files)){safePath(file);assert.equal(sha(readFileSync(file)),expected,'Admission source drift: '+file)}
  function covered(path:string){const stat=lstatSync(path);assert.ok(!stat.isSymbolicLink(),'Admission symlink unsupported');if(stat.isDirectory())for(const entry of readdirSync(path))covered(join(path,entry));else if(/\.(ts|js|mjs|cjs|json)$/.test(path))assert.equal(admission.files[safePath(path)],sha(readFileSync(path)),'Admission omits source/build file: '+path)}
  for(const path of new Set([...implementation.sourceRoots,implementation.moduleRoot]))covered(resolve(path));
}

export async function runGlobalWorker(job:Job,output:string):Promise<WorkerResult> {
  mkdirSync(output,{recursive:true});const database=join(output,'portfolio.sqlite'),result:WorkerResult={status:'failed',stage:'input',metrics:[]};assert.ok(!existsSync(database),'Fresh SQLite database required');
  let store:EventStore|undefined,service:AccountingService|undefined;
  const stage=(name:string)=>{result.stage=name;json(join(output,'progress.json'),{...result,updatedAt:new Date().toISOString()})};
  function measure<T>(phase:string,run:()=>T):T {
    stage(phase);const begin=performance.now(),cpu=process.cpuUsage();let passed=false;
    try{const value=run();passed=true;return value}finally{const used=process.cpuUsage(cpu),memory=process.memoryUsage();result.metrics.push({phase,status:passed?'passed':'failed',wallMs:performance.now()-begin,cpuMs:(used.user+used.system)/1000,processPeakRssMb:process.resourceUsage().maxRSS/1024,rssMb:memory.rss/1024**2,heapUsedMb:memory.heapUsed/1024**2,databaseBytes:databaseBytes(database)})}
  }
  try {
    const bytes=readFileSync(job.corpusPath);assert.equal(sha(bytes),job.corpusSha256,'Frozen corpus changed');const workload:GlobalWorkload=JSON.parse(bytes.toString());result.inputSha256=globalWorkloadHash(workload);assert.equal(result.inputSha256,job.corpusLogicalSha256);result.workload=workload.metadata;
    const corrected=globalCorrection(workload),checks:Record<string,unknown>={},outputs:Record<string,string>={};
    stage('implementation-import');const root=resolve(job.implementation.moduleRoot);
    const {EventStore:Store}=await import(pathToFileURL(join(root,'api/store.js')).href) as typeof import('../api/store.js');
    const {AccountingService:Service}=await import(pathToFileURL(join(root,'api/service.js')).href) as typeof import('../api/service.js');
    const {AccountingEngine:Engine}=await import(pathToFileURL(join(root,'core/engine.js')).href) as typeof import('../core/engine.js');
    const {ledgerHistory}=await import(pathToFileURL(join(root,'reports/ledger-history.js')).href) as typeof import('../reports/ledger-history.js');
    const options:ReportCacheOptions={maxEntries:4,maxBytes:128*1024**2,maxProjectionEvents:0,...job.implementation.serviceOptions};
    const open=()=>{store=new Store(database);service=new Service(store,options)},close=()=>{store?.close();store=undefined;service=undefined};
    function outputHash(phase:string,serialized:string) {const metric=result.metrics.at(-1)!;metric.outputBytes=Buffer.byteLength(serialized);metric.outputSha256=sha(serialized);outputs[phase]=serialized;writeFileSync(join(output,phase+'.report.json'),serialized+'\n');return JSON.parse(serialized)}
    function query(phase:string,input=workload.input,expected=workload) {
      const serialized=measure(phase,()=>service!.ledgerHistoryJson(input)),metric=result.metrics.at(-1)!;
      if(phase!=='response-cache-hit')metric.historyStats=service!.historyStats();metric.validationStats=service!.validationStats();
      const parsed=outputHash(phase,serialized);stage(phase+'-independent-accuracy');checks[phase]=checkGlobalHistory(expected,parsed);return parsed;
    }
    measure('validated-durable-ingestion',()=>{open();new Engine(workload.instruments);store!.appendInstruments(workload.instruments);service!.appendEvents(workload.events);close()});
    measure('reopen-with-integrity-check',open);
    query('uncached-service-report');const before=service!.cacheStats();query('response-cache-hit');assert.equal(service!.cacheStats().hits,before.hits+1,'Identical request must hit serialized-response cache');
    measure('cold-validated-correction-append',()=>service!.appendEvents([corrected.event]));query('corrected-service-report',workload.input,corrected.expected);
    const last=workload.input.checkpoints.at(-1)!;
    const bundleText=measure('final-bundle',()=>service!.reportJson('bundle',{asOf:last.date,prices:last.prices,includeJournals:false}));const bundle=outputHash('final-bundle',bundleText);stage('independent-final-lots');checks.finalLots=checkGlobalLots(workload,bundle.openTaxLots);assert.ok(bundle.lotReconciliation.every((row:{reconciled:boolean})=>row.reconciled),'All portfolios must reconcile');
    measure('restart-with-integrity-check',()=>{close();open()});query('corrected-restart-report',workload.input,corrected.expected);assert.equal(outputs['corrected-restart-report'],outputs['corrected-service-report'],'Restart changed complete output');
    result.cacheStats=service!.cacheStats();result.audit=measure('final-integrity-check',()=>store!.verifyIntegrity());
    assert.equal(store!.events().length,workload.events.length+1);assert.deepEqual(store!.events().find(event=>event.id===corrected.event.id),corrected.event);
    measure('final-close',close);
    // Full replay runs after the service sequence so it cannot warm service
    // stages. Its separately recorded cost is excluded from service workflow.
    const canonical=measure('canonical-full-replay',()=>JSON.stringify(ledgerHistory(workload.instruments,workload.events,workload.input)));
    checks.canonical=checkGlobalHistory(workload,outputHash('canonical-full-replay',canonical));assert.equal(canonical,outputs['uncached-service-report'],'Service/canonical complete output mismatch');
    const canonicalCorrected=measure('canonical-corrected-full-replay',()=>JSON.stringify(ledgerHistory(workload.instruments,corrected.expected.events,workload.input)));
    checks.canonicalCorrected=checkGlobalHistory(corrected.expected,outputHash('canonical-corrected-full-replay',canonicalCorrected));assert.equal(canonicalCorrected,outputs['corrected-service-report'],'Corrected service/canonical complete output mismatch');
    stage('archive-complete-outputs');for(const [name,serialized]of Object.entries(outputs))writeFileSync(join(output,name+'.report.json'),serialized+'\n');
    result.outputHashes=Object.fromEntries(Object.entries(outputs).map(([name,serialized])=>[name,sha(serialized)]));result.checks=checks;result.inputUnchanged=globalWorkloadHash(workload)===result.inputSha256;assert.ok(result.inputUnchanged,'Implementation mutated input or expected corpus');result.status='passed';stage('complete');
  }catch(error){result.error=error instanceof Error?error.stack:String(error)}finally{try{store?.close()}catch{}}
  json(join(output,'progress.json'),result);return result;
}

export async function runGlobalBenchmark(plan:GlobalBenchmarkPlan,output:string) {
  validatePlan(plan);
  const corpus=read<{generatorSourceSha256:string;entries:{id:string;configSha256:string;file:string;sha256:string;logicalSha256:string}[]}>(join(plan.corpusRoot,'manifest.json'));
  assert.equal(corpus.generatorSourceSha256,sha(readFileSync('src/research/global-workload.ts')),'Generator changed after corpus freeze');
  for(const implementation of plan.implementations)validateAdmission(implementation);
  if(plan.nominationPath){const nomination=read<{status:string;implementationIds:string[];implementationDigests:Record<string,string>}>(plan.nominationPath);assert.equal(nomination.status,'nominated');for(const implementation of plan.implementations){assert.ok(nomination.implementationIds.includes(implementation.id));assert.equal(nomination.implementationDigests[implementation.id],sha(readFileSync(implementation.admissionPath)),'Nomination admission changed')}}
  output=resolve(output);mkdirSync(dirname(output),{recursive:true});mkdirSync(output);const sources=fingerprint(plan),allowed=affinity();let randomState=plan.orderSeed>>>0;
  const shuffled=<T>(items:T[])=>{const result=[...items];for(let i=result.length-1;i>0;i--){randomState=(Math.imul(randomState,1664525)+1013904223)>>>0;const j=randomState%(i+1);[result[i],result[j]]=[result[j],result[i]]}return result};
  const jobs:Job[]=[];for(let repeat=0;repeat<plan.repeats;repeat++)for(const cell of shuffled(plan.cells))for(const implementation of shuffled(plan.implementations)){
    const entry=corpus.entries.find(item=>item.id===cell.id);assert.ok(entry,'Corpus missing cell '+cell.id);assert.equal(entry.configSha256,digest(cell.workload),'Frozen cell differs from plan');const corpusPath=resolve(plan.corpusRoot,entry.file);safePath(corpusPath);assert.equal(sha(readFileSync(corpusPath)),entry.sha256);
    jobs.push({id:`${cell.id}-r${repeat}-${implementation.id}`,cell,implementation,repeat,cpus:allowed.slice(0,cell.cpuCount),corpusPath,corpusSha256:entry.sha256,corpusLogicalSha256:entry.logicalSha256});
  }
  json(join(output,'plan.json'),{plan,planSha256:digest(plan),jobs,createdAt:new Date().toISOString(),sourceDigest:sources.digest});json(join(output,'sources.json'),sources);
  for(const [file,expected]of Object.entries(sources.files)){const target=join(output,'source-snapshot',file);mkdirSync(dirname(target),{recursive:true});copyFileSync(file==='runtime:'+process.execPath?process.execPath:file,target);assert.equal(sha(readFileSync(target)),expected,'Source changed during archive')}
  json(join(output,'environment.json'),{node:process.version,nodeExecutable:process.execPath,nodeExecutableSha256:sha(readFileSync(process.execPath)),kernel:release(),cpuModel:cpus()[0]?.model,allowedCpus:allowed,totalMemoryBytes:totalmem(),cgroupCpuMax:maybeRead('/sys/fs/cgroup/cpu.max'),cgroupMemoryMax:maybeRead('/sys/fs/cgroup/memory.max'),measurementScope:'Sequential fresh process per matched job. CPU affinity is eligibility, not reservation. V8 old-space ceiling is not RSS cap. Stage peak RSS is cumulative since process start; corpus parsing, module loading, prior stages and untimed checks contribute. No disk/OS cache flush, network, or concurrent load experiment.'});
  const records:(WorkerResult&{id:string;repeat:number;cellId:string;implementationId:string;exitStatus:number|null;signal:string|null;processWallMs:number})[]=[];
  for(const job of jobs) {
    const config=join(output,job.id+'.config.json'),folder=join(output,job.id);json(config,job);const command=['-c',job.cpus.join(','),process.execPath,`--max-old-space-size=${job.cell.heapMb}`,resolve('dist/src/research/global-benchmark.js'),'--worker',config,folder];json(join(output,job.id+'.command.json'),{executable:'taskset',args:command,cwd:process.cwd(),env:{TZ:'UTC',LANG:'C.UTF-8'}});
    const start=performance.now(),child=spawnSync('taskset',command,{encoding:'utf8',timeout:plan.timeoutMs,killSignal:'SIGKILL',maxBuffer:16*1024**2,env:{PATH:process.env.PATH,TZ:'UTC',LANG:'C.UTF-8'}}),processWallMs=performance.now()-start;
    writeFileSync(join(output,job.id+'.stdout.log'),child.stdout??'');writeFileSync(join(output,job.id+'.stderr.log'),child.stderr??'');let result:WorkerResult;
    try{result=JSON.parse(child.stdout);assert.ok(Array.isArray(result.metrics)&&typeof result.stage==='string')}catch{try{result=read<WorkerResult>(join(folder,'progress.json'))}catch{result={status:'failed',stage:'worker-process',metrics:[]}}result.status='failed';result.error='Worker produced no valid final result: '+(child.error?.message??result.error??'unknown')}
    if(child.error||child.status!==0){result.status='failed';result.error=child.error?.message??result.error??'Worker exited '+child.status}
    const record={...result,id:job.id,repeat:job.repeat,cellId:job.cell.id,implementationId:job.implementation.id,exitStatus:child.status,signal:child.signal,processWallMs};records.push(record);json(join(output,job.id+'.json'),record);json(join(output,'progress.json'),{planned:jobs.length,finished:records.length,last:job.id,status:record.status});process.stderr.write(`${records.length}/${jobs.length} ${job.id}: ${record.status}\n`);
  }
  const after=fingerprint(plan),sourceUnchanged=after.digest===sources.digest;if(!sourceUnchanged)json(join(output,'sources-after.json'),after);
  const cells=plan.cells.map(cell=>{const rows=records.filter(row=>row.cellId===cell.id),allPassed=rows.length===plan.repeats*plan.implementations.length&&rows.every(row=>row.status==='passed'&&row.inputUnchanged),inputParity=new Set(rows.map(row=>row.inputSha256)).size===1,outputParity=rows.every(row=>row.outputHashes)&&new Set(rows.map(row=>digest(row.outputHashes))).size===1;return{id:cell.id,eligible:sourceUnchanged&&allPassed&&inputParity&&outputParity,allPassed,inputParity,outputParity}});
  const summary={version:1,status:cells.every(cell=>cell.eligible)?'passed':'failed',sourceUnchanged,sourceDigest:sources.digest,planSha256:digest(plan),workers:records.length,passed:records.filter(row=>row.status==='passed').length,cells,finishedAt:new Date().toISOString(),interpretation:'Synthetic global feature comparison only; old USD baseline is not a new-feature oracle. Independent equations and complete canonical replay equivalence are both required. Complete outputs and failures retained. Service workflow excludes separately timed canonical full replays, input parsing/imports, all assertions/hashing, and process startup. Stage RSS is cumulative. Confirmation nomination and exact admission artifact hashes are required before held-out timing.'};json(join(output,'summary.json'),summary);return summary;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if(process.argv[2]==='--worker'){const result=await runGlobalWorker(read<Job>(process.argv[3]),process.argv[4]);console.log(JSON.stringify(result));if(result.status!=='passed')process.exitCode=1}
  else {const args=process.argv.slice(2),freeze=args[0]==='--freeze';if(freeze)args.shift();const flags=new Map<string,string>();for(let i=0;i<args.length;i+=2){assert.ok(['--plan','--output'].includes(args[i])&&args[i+1]&&!flags.has(args[i]),'Use [--freeze] --plan <json> --output <new directory>');flags.set(args[i],args[i+1])}assert.equal(flags.size,2);const plan=read<GlobalBenchmarkPlan>(flags.get('--plan')!);if(freeze){const result=freezeGlobalCorpora(plan,flags.get('--output')!);console.log(JSON.stringify({status:'frozen',cells:result.entries.length}))}else{const result=await runGlobalBenchmark(plan,flags.get('--output')!);console.log(JSON.stringify({status:result.status,workers:result.workers}));if(result.status!=='passed')process.exitCode=1}}
}
