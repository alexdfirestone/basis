import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareScenarioOutcomes } from './scenario-compare.js';
import { generateScenario } from './scenario-oracle.js';
import type { ScenarioCorpus, ScenarioInput, ScenarioMethod, ScenarioOutcome, ScenarioScope } from './scenario-contract.js';

const scopes: ScenarioScope[] = ['equity', 'bond', 'mixed'];
const methods: ScenarioMethod[] = ['FIFO', 'LIFO', 'HIFO', 'LOFO', 'SPECIFIC', 'POOLED_AVERAGE'];
const currentAdapter = fileURLToPath(new URL('./scenario-adapter.js', import.meta.url));
const worker = fileURLToPath(new URL('./scenario-worker.js', import.meta.url));
const caseLimit = 4 * 1024 ** 2;
const workerOutputLimit = 8 * 1024 ** 2;
const diskLimit = 256 * 1024 ** 2;
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const json = (value: unknown) => JSON.stringify(value);

export interface ScenarioLoopOptions {
  rounds: number; cases: number; seed: number; maxCases: number; budgetMs: number; timeoutMs: number;
  output: string; replay?: string; adapter?: string; reviewed: boolean;
}
function validate(o: ScenarioLoopOptions) {
  for (const [key, min, max] of [['rounds',0,20],['cases',1,32],['seed',0,0xffffffff],['maxCases',1,4096],
    ['budgetMs',1000,7200000],['timeoutMs',100,300000]] as const) {
    if (!Number.isSafeInteger(o[key]) || o[key] < min || o[key] > max) throw new Error('Invalid '+key);
  }
  if (!o.rounds && !o.replay) throw new Error('Zero fresh rounds require --replay');
  if (o.rounds * o.cases * scopes.length * methods.length > o.maxCases) throw new Error('Fresh plan exceeds max-cases');
  if (!o.output?.trim()) throw new Error('Missing output directory');
  if (o.adapter && (!o.reviewed || !isAbsolute(o.adapter) || !['.js','.mjs'].includes(extname(o.adapter))))
    throw new Error('External adapter requires an absolute compiled JS path and --reviewed');
  if (!o.adapter && o.reviewed) throw new Error('--reviewed requires --adapter');
}
export function parseScenarioOptions(args: string[]): ScenarioLoopOptions {
  const values = new Map<string,string>();
  const allowed = ['--rounds','--cases','--seed','--max-cases','--budget-ms','--timeout-ms','--output','--replay','--adapter','--reviewed'];
  for (let i=0; i<args.length; i++) {
    const key = args[i];
    if (!allowed.includes(key) || values.has(key)) throw new Error('Invalid option '+key);
    if (key === '--reviewed') values.set(key,'true');
    else {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error('Missing value for '+key);
      values.set(key,value);
    }
  }
  const num = (key: string, fallback: number) => {
    if (!values.has(key)) return fallback;
    if (!/^\d+$/.test(values.get(key)!)) throw new Error('Invalid '+key);
    return Number(values.get(key));
  };
  const options = {rounds:num('--rounds',1), cases:num('--cases',1), seed:num('--seed',randomInt(0x100000000)), maxCases:num('--max-cases',360),
    budgetMs:num('--budget-ms',600000), timeoutMs:num('--timeout-ms',30000),
    output:resolve(values.get('--output') ?? join('artifacts/scenario-validation', new Date().toISOString().replace(/[:.]/g,'-'))),
    replay:values.get('--replay'), adapter:values.get('--adapter'), reviewed:values.has('--reviewed')};
  validate(options);
  return options;
}

function revision(adapter: string) {
  const files: Record<string,string> = {};
  const visit = (directory: string, prefix: string) => {
    for (const e of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const name = prefix+'/'+e.name, path = join(directory,e.name);
      if (e.isDirectory()) visit(path,name);
      else if (e.isFile() && /\.(ts|js)$/.test(e.name)) files[name] = hash(readFileSync(path));
    }
  };
  visit(resolve('src'),'src');
  visit(dirname(dirname(worker)),'compiled');
  for (const name of ['package.json','package-lock.json','tsconfig.json']) files[name] = hash(readFileSync(name));
  return {digest:hash(json(files)),files,adapterEntryHash:hash(readFileSync(adapter)),
    externalDependencies:'External adapter dependencies are outside the entry-file fingerprint.'};
}
function replayFiles(replay: string | undefined, limit: number) {
  if (!replay) return [];
  const path = resolve(replay);
  if (statSync(path).isFile()) return [path];
  const directory = existsSync(join(path,'corpus')) ? join(path,'corpus') : path;
  const files = readdirSync(directory,{withFileTypes:true}).filter(e => e.isFile() && e.name.endsWith('.json'))
    .map(e=>join(directory,e.name)).sort();
  if (!files.length || files.length > limit) throw new Error('Empty or oversized replay corpus');
  return files;
}
function readReplay(path: string): ScenarioCorpus {
  if (statSync(path).size > caseLimit) throw new Error('Oversized replay corpus file');
  const record = JSON.parse(readFileSync(path,'utf8'));
  if (record.version !== 1 || !Number.isSafeInteger(record.oracleVersion) || !record.input || !record.expected ||
    record.inputHash !== hash(json(record.input)) || record.expectedHash !== hash(json(record.expected)))
    throw new Error('Invalid replay version or evidence hash: '+path);
  return record;
}
function inputOnly(input: ScenarioInput): ScenarioInput {
  const {version,id,seed,scope,method,instruments,events,checkpoints,features} = input;
  if (Object.keys(input).length !== 9 || version !== 1 || typeof id !== 'string' || !id || !Number.isSafeInteger(seed) ||
    !scopes.includes(scope) || !methods.includes(method) || !Array.isArray(instruments) || !instruments.length ||
    !Array.isArray(events) || !events.length || !Array.isArray(checkpoints) || !checkpoints.length ||
    !Array.isArray(features) || features.length > 64 || !features.every(f=>typeof f === 'string' && f.length <= 96)) throw new Error('Malformed scenario input');
  return {version,id,seed,scope,method,instruments,events,checkpoints,features};
}

class WorkerFailure extends Error {
  constructor(message: string, readonly diagnostics: {stdoutBase64: string; stderrBase64: string; bytesSeen: number; truncated: boolean}) {
    super(message);
  }
}
interface Execution {adapter: string; outcome: ScenarioOutcome; elapsedMs: number; peakRssKiB: number}
async function evaluate(input: ScenarioInput, adapter: string, timeoutMs: number): Promise<Execution> {
  const workdir = mkdtempSync(join(tmpdir(),'scenario-adapter-'));
  try {
    return await new Promise<Execution>((accept,reject) => {
      const child = spawn(process.execPath,['--max-old-space-size=384',worker,adapter,currentAdapter],{
        cwd:workdir,env:{TZ:'UTC', LANG:'C.UTF-8', NODE_ENV:'test'},stdio:['pipe','pipe','pipe'],detached:process.platform !== 'win32'});
      let total = 0, failure = '';
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      const terminate = () => {
        if (child.pid && process.platform !== 'win32') {
          try {process.kill(-child.pid,'SIGKILL');} catch {}
        } else child.kill('SIGKILL');
      };
      const stop = (reason: string) => { if (!failure) failure=reason; terminate(); };
      const timer = setTimeout(()=>stop('Scenario worker timeout'),timeoutMs);
      for (const [stream,buffer] of [[child.stdout,stdout],[child.stderr,stderr]] as const) stream.on('data',(chunk: Buffer)=>{
        const room = Math.max(0, workerOutputLimit-total);
        if (room) buffer.push(chunk.subarray(0,room));
        total += chunk.length;
        if (total > workerOutputLimit) stop('Scenario worker output limit exceeded');
      });
      child.on('error',err=>stop(err.message));
      child.stdin.on('error',()=>{}); // Early adapter import failures are reported by close.
      child.on('close',code=>{
        clearTimeout(timer);
        terminate();
        const fail = (message: string) => reject(new WorkerFailure(message,{
          stdoutBase64:Buffer.concat(stdout).toString('base64'), stderrBase64:Buffer.concat(stderr).toString('base64'),
          bytesSeen:total, truncated:total>workerOutputLimit}));
        if (failure || code !== 0) return fail(failure || 'Adapter exited '+code+': '+Buffer.concat(stderr).toString().slice(-8192));
        try {
          const result = JSON.parse(Buffer.concat(stdout).toString()) as Execution;
          if (typeof result?.adapter !== 'string' || !result.adapter.trim() || !Number.isFinite(result.elapsedMs) || result.elapsedMs < 0 ||
            !Number.isSafeInteger(result.peakRssKiB) || result.peakRssKiB <= 0 || !result.outcome) throw new Error('Malformed adapter response');
          accept(result);
        } catch (error) { fail(String(error)); }
      });
      child.stdin.end(json(input));
    });
  } finally { rmSync(workdir,{recursive:true,force:true}); }
}

export async function runScenarioLoop(options: ScenarioLoopOptions) {
  validate(options);
  const start = performance.now(), adapter = options.adapter ?? currentAdapter;
  mkdirSync(dirname(options.output),{recursive:true});
  mkdirSync(options.output);
  const corpusDir = join(options.output,'corpus'), failuresDir = join(options.output,'counterexamples');
  mkdirSync(corpusDir); mkdirSync(failuresDir);
  const reportPath = join(options.output,'scenario-report.json');
  const records: {inputHash:string; expectedHash:string; source:string; scope:ScenarioScope; method:ScenarioMethod; seed:number; passed:boolean;
    checks:number; actualHash?:string; features:string[]; checkpoints:number; rows:Record<string,number>; adapter?:string; elapsedMs?:number; peakRssKiB?:number; counterexample?:string}[] = [];
  const errors: string[] = [];
  let sources: ReturnType<typeof revision> | undefined, usedBytes=0, repeats=0, completed=false;
  const report = () => {
    const strictPass = completed && errors.length === 0 && records.length > 0 && records.every(r=>r.passed);
    const cells: Record<string,number> = Object.create(null);
    const featureCounts: Record<string,number> = Object.create(null), reportRows: Record<string,number> = Object.create(null);
    for (const r of records) {
      const cell = r.scope+'/'+r.method;
      cells[cell]=(cells[cell]??0)+1;
      for (const feature of new Set(r.features)) featureCounts[feature]=(featureCounts[feature]??0)+1;
      for (const [k,n] of Object.entries(r.rows)) reportRows[k]=(reportRows[k]??0)+n;
    }
    return {version:1, strictPass, options, sources, node:process.version, elapsedMs:performance.now()-start,
      passed:records.filter(r=>r.passed).length, failed:records.filter(r=>!r.passed).length, evaluated:records.length,
      fresh:records.filter(r=>r.source==='fresh').length, replayed:records.filter(r=>r.source==='replay').length,
      workerRepeats:records.filter(r=>r.source==='repeat').length,
      checks:records.reduce((a,r)=>a+r.checks,0), deterministicRegenerations:repeats, cells, featureCounts, reportRows, records, errors,
      timingEligible:strictPass, timingScope:'Adapter evaluate call including reports. Peak RSS covers the whole worker process.',
      interpretation:'Evidence covers the recorded scenarios, revision, adapter entry and tested configuration only.'};
  };
  const save = () => {
    const body = json(report())+'\n';
    if (Buffer.byteLength(body) > 32 * 1024 ** 2) throw new Error('Scenario report output budget exhausted');
    writeFileSync(reportPath+'.tmp',body);
    renameSync(reportPath+'.tmp',reportPath);
  };
  const persist = (path: string, body: string) => {
    const bytes = Buffer.byteLength(body);
    if (usedBytes + bytes > diskLimit - 32 * 1024 ** 2) throw new Error('Scenario evidence output budget exhausted');
    writeFileSync(path,body,{flag:'wx'}); usedBytes+=bytes;
  };
  const remainingBudget = () => {
    const remaining = Math.floor(options.budgetMs - (performance.now()-start));
    if (remaining < 1) throw new Error('Scenario total time budget exhausted');
    return remaining;
  };
  const run = async (corpus: ScenarioCorpus, source:string, priorOutcome?: ScenarioOutcome) => {
    const input = inputOnly(corpus.input);
    const expected = corpus.expected;
    if (corpus.version !== 1 || !Number.isSafeInteger(corpus.oracleVersion) || !Array.isArray(expected?.checkpoints) ||
      expected.checkpoints.length !== input.checkpoints.length || !Array.isArray(expected.performance) || !expected.performance.length ||
      !input.checkpoints.every((cp,i) => {
        const value = expected.checkpoints[i];
        return value?.id === cp.id && ['accounting','holdings','lots','disposals','income','basis','journalAccounts']
          .every(key=>Array.isArray(value[key as keyof typeof value])) && value.accounting.length > 0;
      })) throw new Error('Malformed oracle checkpoints or returns');
    if (!compareScenarioOutcomes(corpus.expected,corpus.expected).passed) throw new Error('Oracle returned malformed expected outcome');
    const inputHash=hash(json(corpus.input)), expectedHash=hash(json(corpus.expected));
    const evidence={version:corpus.version,oracleVersion:corpus.oracleVersion,input:corpus.input,expected:corpus.expected,inputHash,expectedHash};
    const body=json(evidence), casePath=join(corpusDir,inputHash+'.json');
    if (Buffer.byteLength(body)>caseLimit) throw new Error('Scenario exceeds case size limit');
    if (usedBytes + 2 * caseLimit + 3 * workerOutputLimit > diskLimit - 32 * 1024 ** 2) throw new Error('Scenario evidence output budget exhausted');
    if (!existsSync(casePath)) persist(casePath,body);
    else if (readFileSync(casePath,'utf8')!==body) throw new Error('Conflicting oracle evidence for identical input');
    const rows: Record<string,number> = {performance:corpus.expected.performance.length};
    for (const cp of corpus.expected.checkpoints) for (const [key,items] of Object.entries(cp))
      if (Array.isArray(items)) rows[key]=(rows[key]??0)+items.length;
    const record: typeof records[number] = {inputHash,expectedHash,source,scope:input.scope,method:input.method,seed:input.seed,passed:false,
      checks:0,features:input.features,checkpoints:input.checkpoints.length,rows};
    let actual: ScenarioOutcome | undefined, failure:unknown, diagnostics:WorkerFailure['diagnostics'] | undefined;
    try {
      const result=await evaluate(input,adapter,Math.min(options.timeoutMs,remainingBudget()));
      actual=result.outcome;
      record.actualHash=hash(json(actual));
      const compared=compareScenarioOutcomes(corpus.expected,actual);
      record.checks=compared.checks;
      record.adapter=result.adapter;
      record.passed=compared.passed && compared.checks>0 && compared.failures.length===0;
      if (source==='repeat' && (!priorOutcome || record.actualHash!==hash(json(priorOutcome)))) {
        record.passed=false;
        failure='Adapter returned a different output hash on the repeated input';
      }
      if (record.passed) {record.elapsedMs=result.elapsedMs;record.peakRssKiB=result.peakRssKiB;}
      else failure??=compared.failures.map(mismatch => mismatch.path.slice(0,2048));
    } catch (err) {
      failure=String(err);
      if (err instanceof WorkerFailure) diagnostics=err.diagnostics;
    }
    if (!record.passed) {
      record.counterexample=join('counterexamples',records.length+'-'+inputHash+'.json');
      persist(join(options.output,record.counterexample),json({...evidence,actual:actual??null,failure,diagnostics,priorOutcome}));
    }
    records.push(record);
    if (records.length===1 || records.length%18===0 || !record.passed) save();
    return actual;
  };
  try {
    sources=revision(adapter);
    save();
    const freshCount=options.rounds*options.cases*scopes.length*methods.length;
    const replay=replayFiles(options.replay,options.maxCases-freshCount);
    if (replay.length+freshCount>options.maxCases) throw new Error('Replay and fresh plan exceeds max-cases');
    for (const path of replay) await run(readReplay(path),'replay');
    for (let round=0;round<options.rounds;round++) {
      for (let n=0;n<options.cases;n++) {
        const seed=(options.seed+Math.imul(round*options.cases+n,0x9e3779b9))>>>0;
        process.stderr.write('Scenario round '+(round+1)+'/'+options.rounds+', seed '+seed+', 18 asset/policy combinations\n');
        for (const scope of scopes) for (const method of methods) {
          remainingBudget();
          const corpus=generateScenario(seed,scope,method);
          const repeat = n===0 && scope==='equity' && method==='FIFO';
          if (repeat) {
            if (hash(json(generateScenario(seed,scope,method)))!==hash(json(corpus))) throw new Error('Seed regeneration mismatch');
            repeats++;
          }
          const firstOutcome=await run(corpus,'fresh');
          if (repeat) await run(corpus,'repeat',firstOutcome);
        }
      }
      const checkpoint=revision(adapter);
      if (sources.digest!==checkpoint.digest || sources.adapterEntryHash!==checkpoint.adapterEntryHash) throw new Error('Source or adapter changed during run');
      save();
    }
    const end=revision(adapter);
    if (sources.digest!==end.digest || sources.adapterEntryHash!==end.adapterEntryHash) throw new Error('Source or adapter changed during run');
    if (performance.now()-start > options.budgetMs) throw new Error('Scenario total time budget exhausted');
    completed=true;
  } catch (err) {errors.push(String(err));}
  save();
  return report();
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const options=parseScenarioOptions(process.argv.slice(2));
    const result=await runScenarioLoop(options);
    console.log(JSON.stringify({strictPass:result.strictPass,passed:result.passed,failed:result.failed,errors:result.errors,output:options.output}));
    if (!result.strictPass) process.exitCode=1;
  } catch (err) {console.error(String(err));process.exitCode=1;}
}
