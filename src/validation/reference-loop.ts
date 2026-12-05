import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { externalReferences, generatedReferences, issuerBondReference, decimal, sub, div, rat, text } from './reference-books.js';
import { evaluateReferenceInput, referenceHash, type ReferenceMode } from './reference-adapter.js';
import { compareReference } from './reference-compare.js';
import type { ReferenceCase, ReferenceEvaluation, ReferenceOutcome } from './reference-contract.js';

export interface ReferenceValidationOptions {output:string;seed?:number;cases?:number;newLifecycles?:boolean;moduleRoot?:string;baselineRoot?:string;externalPath?:string;serviceEvery?:number;replayCorpus?:string;minimize?:boolean}
const fileHash=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex');
function sourceHashes(root:string,allBytes=false):Record<string,string>{const files:Record<string,string>={};const walk=(directory:string)=>{for(const entry of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const path=join(directory,entry.name);if(entry.isDirectory())walk(path);else if(allBytes||/\.(ts|js|mjs|cjs|json)$/.test(entry.name))files[relative(process.cwd(),path)]=fileHash(path)}};walk(root);return files}
function write(path:string,value:unknown){writeFileSync(path,JSON.stringify(value,null,2)+'\n')}
function failureKey(result:ReferenceEvaluation){return result.error?'error:'+result.error:'difference:'+result.differences[0]?.path}
async function evaluate(reference:ReferenceCase,moduleRoot:string,mode:ReferenceMode):Promise<{result:ReferenceEvaluation;outcome?:ReferenceOutcome}>{
  try{const outcome=await evaluateReferenceInput(reference.input,{moduleRoot,mode});return {result:compareReference(reference,outcome),outcome}}
  catch(error){return {result:{caseId:reference.id,passed:false,checks:0,differences:[],error:error instanceof Error?error.message:String(error)}}}
}
/** Safe minimization removes only independently expected checkpoints. It never
 * drops transactions while retaining their expected financial effects. */
async function minimizeCheckpoints(original:ReferenceCase,moduleRoot:string,mode:ReferenceMode,result:ReferenceEvaluation){
  let current=structuredClone(original),attempts=0;const key=failureKey(result);
  for(let i=current.checkpoints.length-1;i>=0&&attempts<40;i--){if(current.checkpoints.length<=(current.input.history?2:1))break;const candidate=structuredClone(current);candidate.checkpoints.splice(i,1);candidate.input.checkpoints.splice(i,1);
    // Linked returns change if their opening or closing valuation is removed.
    // Preserve those dates and all cash-flow dates while minimizing the witness.
    if(i===0||i===current.checkpoints.length-1||current.input.events.some(e=>(e.type==='DEPOSIT'||e.type==='WITHDRAWAL')&&e.effectiveDate===current.checkpoints[i].date))continue;
    const evaluated=await evaluate(candidate,moduleRoot,mode);attempts++;if(!evaluated.result.passed&&failureKey(evaluated.result)===key)current=candidate;
  }
  return {case:current,attempts,scope:'Checkpoint minimization only; transactions and their independent expected effects remain unchanged.',originalCheckpoints:original.checkpoints.length,minimizedCheckpoints:current.checkpoints.length};
}
async function externalKernel(path:string,moduleRoot:string){
  const archive=JSON.parse(readFileSync(path,'utf8'));const book=archive.books.find((b:any)=>b.id==='ibkr-whole-account-envelope-20101027');
  if(!book)return {status:'not-available',checks:0};
  const field=(id:string)=>book.observations.find((r:any)=>r.id===id).value;
  const input={openingNav:field('opening-nav'),closingNav:field('closing-nav'),externalFlowAtEnd:'0'};
  const expected=text(sub(div(decimal(input.closingNav),decimal(input.openingNav)),rat(1)),48);
  const {timeWeightedReturn}=await import(pathToFileURL(join(resolve(moduleRoot),'reports/reports.js')).href);
  const actual=timeWeightedReturn([input]);const error=sub(decimal(actual),decimal(expected));
  const published=div(decimal(field('daily-twr')),rat(100)),distance=sub(decimal(actual),published),tolerance=decimal('0.00005');
  const within=(distance.n<0n?-distance.n:distance.n)*tolerance.d<=tolerance.n*distance.d;
  return {status:within&&(error.n<0n?-error.n:error.n)*10n**48n<=error.d?'passed':'failed',checks:2,input,actual,independentExpected:expected,publishedPercentage:field('daily-twr'),publishedFractionTolerance:'0.00005',scope:'Standalone return-kernel agreement under an explicit zero-external-flow assumption; full-account replay and independently evidenced zero flow remain unverified.'};
}

async function runReferenceValidationUnchecked(options:ReferenceValidationOptions){
  const output=resolve(options.output);if(existsSync(output))throw Error('Refusing to overwrite reference evidence '+output);mkdirSync(output,{recursive:true});mkdirSync(join(output,'outcomes'));mkdirSync(join(output,'counterexamples'));
  const seed=options.seed??739391,count=options.cases??30,moduleRoot=resolve(options.moduleRoot??'dist/src'),externalPath=options.externalPath??'data/reference-books/external-expectations.json',every=options.serviceEvery??6;
  const startedAt=new Date().toISOString(),sources=sourceHashes(moduleRoot),oracleFiles=['src/validation/reference-contract.ts','src/validation/reference-books.ts','src/validation/reference-adapter.ts','src/validation/reference-compare.ts','src/validation/reference-loop.ts'].filter(existsSync);
  const oracleHashes=Object.fromEntries(oracleFiles.map(path=>[path,fileHash(path)]));
  const driverRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const bind=()=>({implementation:sourceHashes(moduleRoot),driver:sourceHashes(driverRoot),baseline:options.baselineRoot?sourceHashes(resolve(options.baselineRoot)):null,dependencies:Object.fromEntries(['node_modules/decimal.js','node_modules/zod'].filter(existsSync).map(path=>[path,sourceHashes(resolve(path),true)])),packages:Object.fromEntries(['package.json','package-lock.json',join(moduleRoot,'../../package.json'),...(options.baselineRoot?[join(options.baselineRoot,'../../package.json')]:[])].filter(existsSync).map(path=>[path,fileHash(path)])),external:sourceHashes(dirname(resolve(externalPath)),true)});
  const bindings=bind(),externalArchiveBefore=JSON.parse(readFileSync(externalPath,'utf8'));
  for(const source of externalArchiveBefore.sources??[])if(fileHash(source.file)!==source.sha256)throw Error('External raw source digest mismatch: '+source.file);
  const corpus:ReferenceCase[]=options.replayCorpus?JSON.parse(readFileSync(options.replayCorpus,'utf8')).cases:[...externalReferences(externalPath),...(options.newLifecycles!==false?[issuerBondReference(externalPath)]:[]),...generatedReferences(seed,count,options.newLifecycles!==false)];
  const ids=new Set(corpus.map(c=>c.id));if(ids.size!==corpus.length)throw Error('Duplicate reference case IDs');
  const frozen={version:1,createdAt:startedAt,seed,generatorInputs:{count,newLifecycles:options.newLifecycles!==false},oracleHashes,externalArchiveSha256:fileHash(externalPath),cases:corpus};
  write(join(output,'corpus.json'),frozen);write(join(output,'sources-before.json'),bindings);
  const corpusHash=fileHash(join(output,'corpus.json')),inputHash=referenceHash(corpus.map(c=>c.input)),expectedHash=referenceHash(corpus.map(c=>({checkpoints:c.checkpoints,twr:c.expectedTwr,twrTolerance:c.twrTolerance,evidence:c.evidence,provenance:c.provenance,scope:c.scope}))),fullCaseHash=referenceHash(corpus);
  const runs:any[]=[],counterexamples:any[]=[];let checks=0;
  for(let index=0;index<corpus.length;index++){
    const reference=corpus[index],caseHash=referenceHash(reference),modes:ReferenceMode[]=['core'];
    if(index%every===0||reference.evidence!=='independent-exact-synthetic'||reference.family==='mixed-daily')modes.push('service','reopened');
    for(const mode of modes){const {result,outcome}=await evaluate(reference,moduleRoot,mode);checks+=result.checks+(outcome?.integrity?.checks??0);const record={...result,mode,caseHash,inputHash:referenceHash(reference.input),expectedHash:referenceHash(reference.checkpoints),integrity:outcome?.integrity};runs.push(record);
      if(outcome)write(join(output,'outcomes',`${reference.id}-${mode}.json`),outcome);
      if(referenceHash(reference)!==caseHash)throw Error('Reference expectation/input mutated by evaluation');
      if(!result.passed){const reproduction={version:1,detectedAt:new Date().toISOString(),moduleRoot,sources,mode,case:reference,result};write(join(output,'counterexamples',`${reference.id}-${mode}.json`),reproduction);let minimized;
        if(options.minimize!==false){minimized=await minimizeCheckpoints(reference,moduleRoot,mode,result);write(join(output,'counterexamples',`${reference.id}-${mode}-minimized.json`),minimized)}counterexamples.push({id:reference.id,mode,path:`counterexamples/${reference.id}-${mode}.json`,failure:failureKey(result),minimizedCheckpoints:minimized?.minimizedCheckpoints});
      }
    }
    if(options.baselineRoot&&reference.baselineCompatible){const control=await evaluate(reference,resolve(options.baselineRoot),'core');const candidate=runs.find(r=>r.caseId===reference.id&&r.mode==='core');runs.push({...control.result,mode:'baseline-core',caseHash,comparison:control.result.passed&&candidate?.passed?'both-pass-independent-expectations':'baseline-or-candidate-fails-independent-expectations',exactNormalizedOutputParity:control.result.outputHash===candidate?.outputHash});if(control.outcome)write(join(output,'outcomes',`${reference.id}-baseline-core.json`),control.outcome);}
    write(join(output,'progress.json'),{completedCases:index+1,totalCases:corpus.length,runs:runs.length,failures:counterexamples.length});
  }
  let kernel:Awaited<ReturnType<typeof externalKernel>>|{status:string;checks:number;error:string};try{kernel=await externalKernel(externalPath,moduleRoot)}catch(error){kernel={status:'failed',checks:0,error:error instanceof Error?error.message:String(error)}}
  const after=bind(),sourceUnchanged=JSON.stringify(after)===JSON.stringify(bindings)&&oracleFiles.every(path=>fileHash(path)===oracleHashes[path]);
  write(join(output,'sources-after.json'),after);
  const externalArchive=JSON.parse(readFileSync(externalPath,'utf8'));
  const externalCoverage=corpus.filter(c=>c.evidence!=='independent-exact-synthetic').map(c=>({caseId:c.id,evidence:c.evidence,scope:c.scope,checkpoints:c.checkpoints.map(s=>({date:s.date,fields:Object.fromEntries(Object.entries(s.expected).map(([kind,rows])=>[kind,[...new Set((rows as Record<string,string>[]).flatMap(row=>Object.keys(row)))]])),monetaryPrintTolerance:s.moneyTolerance??'0'}))}));
  const skippedSourceBooks=externalArchive.books.filter((b:any)=>!corpus.some(c=>c.id===b.id)).map((b:any)=>({id:b.id,scope:b.scope,missingFields:b.missingFields,sourceIssues:b.sourceIssues??[],reason:b.id==='ibkr-whole-account-envelope-20101027'?'Standalone kernel only; unsupported whole-account replay.':'No eligible complete engine reconstruction for this source group; terms/examples or missing/contradictory source data remain explicit.'}));
  const report={version:1,status:counterexamples.length===0&&sourceUnchanged&&kernel.status!=='failed'?'passed':'failed',startedAt,finishedAt:new Date().toISOString(),node:process.version,options:{...options,moduleRoot,seed,cases:count,serviceEvery:every},sourceUnchanged,sourceDigest:referenceHash(bindings),oracleHashes,corpusSha256:corpusHash,inputHash,expectedHash,fullCaseHash,outputHash:referenceHash(runs.map(r=>({caseId:r.caseId,mode:r.mode,outputHash:r.outputHash,error:r.error}))),counts:{cases:corpus.length,runs:runs.filter(r=>r.mode!=='baseline-core').length,checks:checks+kernel.checks,failedCases:new Set(counterexamples.map(c=>c.id)).size,failedRuns:counterexamples.length,externalCases:externalCoverage.length,syntheticCases:corpus.filter(c=>c.evidence==='independent-exact-synthetic').length},runs,counterexamples,externalCoverage,skippedSourceBooks,externalReturnKernel:kernel,interpretation:'A bounded source-frozen reference reconciliation and seeded adversarial family. Passed cases do not prove exhaustive correctness, complete external daily-book coverage, statutory tax treatment or production readiness. Every failure is retained; baseline failures do not override independent candidate financial expectations. External-case check counts include structural and derived checks and must not be labeled a count of externally observed facts; only fields explicitly mapped to printed source observations carry that evidence.'};
  write(join(output,'reference-validation.json'),report);return report;
}

export async function runReferenceValidation(options:ReferenceValidationOptions){
  if(!options.output||typeof options.output!=='string')throw Error('Reference output directory is required');
  const count=options.cases??30,seed=options.seed??739391,every=options.serviceEvery??6;
  if(!Number.isSafeInteger(count)||count<0||count>1000||!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff||!Number.isSafeInteger(every)||every<1||every>10000)throw Error('Reference options require seed uint32, cases0..1000, serviceEvery1..10000');
  if(existsSync(resolve(options.output)))throw Error('Refusing to overwrite reference evidence '+options.output);
  try{return await runReferenceValidationUnchecked(options)}catch(error){if(existsSync(resolve(options.output))){const fatal={version:1,status:'failed',stage:'fatal',finishedAt:new Date().toISOString(),options,error:error instanceof Error?error.message:String(error)};write(join(resolve(options.output),'fatal-status.json'),fatal);if(!existsSync(join(resolve(options.output),'reference-validation.json')))write(join(resolve(options.output),'reference-validation.json'),fatal)}throw error}
}

export function parseReferenceArguments(argv:string[]):ReferenceValidationOptions {
  const values=new Map<string,string>(),flags=new Set<string>(),valued=new Set(['--output','--seed','--cases','--module-root','--baseline-root','--external-path','--service-every','--replay-corpus']),flagged=new Set(['--legacy-only','--no-minimize']);
  for(let i=0;i<argv.length;i++){const key=argv[i];if(values.has(key)||flags.has(key))throw Error('Duplicate option '+key);if(flagged.has(key)){flags.add(key);continue}if(!valued.has(key))throw Error('Unknown option '+key);const value=argv[++i];if(!value||value.startsWith('--'))throw Error('Missing value for '+key);values.set(key,value)}
  if(!values.has('--output'))throw Error('--output is required');
  const integer=(key:string,defaultValue:number)=>{const value=values.get(key);if(value===undefined)return defaultValue;if(!/^\d+$/.test(value))throw Error('Invalid integer '+key);return Number(value)};
  return {output:values.get('--output')!,seed:integer('--seed',739391),cases:integer('--cases',30),moduleRoot:values.get('--module-root'),baselineRoot:values.get('--baseline-root'),externalPath:values.get('--external-path'),serviceEvery:integer('--service-every',6),replayCorpus:values.get('--replay-corpus'),newLifecycles:!flags.has('--legacy-only'),minimize:!flags.has('--no-minimize')};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const report=await runReferenceValidation(parseReferenceArguments(process.argv.slice(2)));
  console.log(JSON.stringify({status:report.status,...report.counts,sourceUnchanged:report.sourceUnchanged}));if(report.status!=='passed')process.exitCode=1;
}
