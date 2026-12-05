import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {AccountingEngine} from '../core/engine.js';
import type {AssetClass,InstrumentModule} from '../core/types.js';
import {defaultModules} from '../instruments/index.js';
import {reportBundle} from '../reports/bundle.js';
import {assetValidationProfiles,verifyValidationRegistry} from '../validation/registry.js';
import {AssetCheckFailure} from '../validation/checks.js';
import {getExpansionFixtures,type ExpansionFixture} from '../validation/expansion-fixtures.js';
import {getTermFixtures} from '../validation/term-fixtures.js';
import {generateExpansionFixtures} from '../validation/expansion-generated.js';
import {evaluateExpansionFixture} from '../validation/expansion-checks.js';
import {scaleFixture} from './asset-expansion-benchmark.js';
import type {Grade} from './runner.js';

export const expansionResearchClasses=['fund','discount-debt','future','fx-forward','floating-rate-note','listed-option','repo','swap'] as const;
export const expansionResearchSeeds=[419,99187] as const;
const activeFixture:Record<(typeof expansionResearchClasses)[number],string>={
  fund:'fund-reinvestment-residual','discount-debt':'discount-halfway',future:'future-long-mark',
  'fx-forward':'forward-negative-mark','floating-rate-note':'frn-accrual','listed-option':'option-mark',
  repo:'repo-borrow-accrual',swap:'swap-clean-mark-and-accrual',
};
// Retain native callback identities before the reviewed candidate is invoked.
// This is reproducibility instrumentation, not a hostile-code security boundary.
const referenceModules=defaultModules.map(module=>({...module}));
const hash=(value:unknown)=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const cpuMs=(start:NodeJS.CpuUsage)=>{const delta=process.cpuUsage(start);return (delta.user+delta.system)/1000};
const peakMb=()=>process.resourceUsage().maxRSS/1024;

function loadedSourceFingerprint(){
  const paths=['../core/engine','../core/types','../core/money','../core/lots','../core/pooling','../core/lifecycles','../core/discount-carry','../core/term-contracts',
    '../instruments/index','../instruments/equity','../instruments/bond','../instruments/expansion','../instruments/term-contracts',
    '../reports/reports','../reports/bundle','../reports/position-reports','../reports/holdings','../reports/tax-lots','../reports/allocation-decimal','../reports/bond-lot-accrual',
    '../validation/registry','../validation/checks','../validation/expansion-module-checks','../validation/term-module-checks',
    '../validation/expansion-fixtures','../validation/term-fixtures','../validation/expansion-generated','../validation/expansion-checks',
    './asset-expansion-benchmark','./expansion-grade'];
  const files:Record<string,string>={};
  for(const path of paths){
    const javascript=new URL(path+'.js',import.meta.url),typescript=new URL(path+'.ts',import.meta.url);
    const actual=existsSync(javascript)?javascript:typescript;
    files[path]=hash(readFileSync(actual,'utf8'));
  }
  return {digest:hash(files),files};
}
function modulesWith(candidate:InstrumentModule):InstrumentModule[]{return referenceModules.map(module=>module.assetClass===candidate.assetClass?candidate:{...module})}
function fixtureWithModules(fixture:ExpansionFixture,modules:InstrumentModule[]):ExpansionFixture {
  const input=structuredClone(fixture);
  input.options={...input.options,modules};
  return input;
}
function callbackFingerprint(candidate:InstrumentModule){return hash(Object.fromEntries(['validate','tradePrincipal','accruedInterest','marketValue'].map(key=>[key,Function.prototype.toString.call(candidate[key as keyof InstrumentModule])])))}

/** Cold replay and eight serialized full report bundles on 64 separate portfolios.
 * No reference replay or accounting check has run yet in this invocation. */
function measure(candidate:InstrumentModule,fixture:ExpansionFixture){
  const workload=scaleFixture(fixture,64,'portfolios');
  const inputJSON=JSON.stringify({instruments:workload.instruments,events:workload.events,prices:workload.prices,options:workload.options});
  const modules=modulesWith(candidate),serialized:string[]=[];
  const priorPeak=peakMb(),start=performance.now(),cpuStart=process.cpuUsage();
  const engine=new AccountingEngine(workload.instruments,{...workload.options,modules});
  engine.replay(workload.events,{asOf:fixture.asOf});
  const reportStart=performance.now(),reportCpuStart=process.cpuUsage();
  for(let repeat=0;repeat<8;repeat++)serialized.push(JSON.stringify(reportBundle(engine.states.values(),engine.instruments,engine.modules,workload.prices,fixture.asOf)));
  const reportMs=performance.now()-reportStart,reportCpuMs=cpuMs(reportCpuStart),runtimeMs=performance.now()-start,totalCpuMs=cpuMs(cpuStart),peakRssMb=peakMb();
  return {metrics:{runtimeMs,reportMs,peakRssMb,cpuMs:totalCpuMs},serialized,workload,inputJSON,
    details:{fixtureId:fixture.id,portfolios:64,instruments:workload.instruments.length,events:workload.events.length,reportExecutions:8,
      outputBytes:serialized.map(value=>Buffer.byteLength(value)),workloadInputHash:hash(inputJSON),cpuMs:totalCpuMs,reportCpuMs,preTrialPeakRssMb:priorPeak,
      timingScope:'One cold engine replay plus eight serialized full report bundles; correctness and reference work excluded.',
      ramScope:'Process high-water RSS observed through the candidate trial. A fresh worker is required; earlier work in a reused process is included. This is not an isolated allocation measurement.'}};
}

/** Registered independent financial outcomes are a hard gate before a module
 * can enter the performance archive. Lifecycle code remains fixed in this grader. */
export function gradeExpansionModule(candidate:InstrumentModule):Grade {
  const start=performance.now();let stage='expansion-profile';
  let evidence:Record<string,unknown>={},trial:ReturnType<typeof measure>|undefined;
  try{
    if(!expansionResearchClasses.includes(candidate.assetClass as typeof expansionResearchClasses[number]))throw new Error('Not an expansion research asset class');
    for(const key of ['validate','tradePrincipal','accruedInterest','marketValue'])if(typeof candidate[key as keyof InstrumentModule]!=='function')throw new Error('Missing module callback '+key);
    verifyValidationRegistry();
    const profile=assetValidationProfiles.find(profile=>profile.assetClass===candidate.assetClass);
    if(!profile)throw new Error('Missing independent asset validation profile');
    const source=loadedSourceFingerprint(),callbacks=callbackFingerprint(candidate);
    // Serialize authored literal expectations and all deterministic generated
    // variants before the first candidate callback. The candidate gets inputs
    // via the engine and cannot supply or regenerate expected values.
    const literals=[...getExpansionFixtures(),...getTermFixtures()];
    const relevant=(fixture:ExpansionFixture)=>fixture.instruments.some(instrument=>instrument.assetClass===candidate.assetClass);
    const frozenCorpus=JSON.stringify([...literals,...expansionResearchSeeds.flatMap(seed=>generateExpansionFixtures(seed,1))].filter(relevant));
    const fixtures=JSON.parse(frozenCorpus) as ExpansionFixture[];
    if(!fixtures.length)throw new Error('Missing independent financial corpus');
    const timedFixture=literals.find(fixture=>fixture.id===activeFixture[candidate.assetClass as keyof typeof activeFixture]);
    if(!timedFixture||!relevant(timedFixture))throw new Error('Missing active timed fixture');
    evidence={assetClass:candidate.assetClass,profileVersion:profile.version,scope:profile.scope,unsupported:profile.unsupported,
      source,corpusHash:hash(frozenCorpus),fixtureIds:fixtures.map(fixture=>fixture.id),candidateCallbackHash:callbacks,
      candidateIdentityScope:'Callback source-text fingerprint only; the reviewed runner separately fingerprints the complete candidate file.',
      optimizationScope:'Instrument callbacks only. Shared ledger and lifecycle implementations are fixed.',
      seeds:[...expansionResearchSeeds],generatedCasesPerLiteralPerSeed:1};
    stage='candidate-workload';trial=measure(candidate,timedFixture);
    stage='independent-module-checks';
    const validations=expansionResearchSeeds.map(seed=>profile.check(candidate,{seed,cases:3}));
    evidence.moduleChecks=validations;
    stage='independent-outcome-fixtures';
    let checks=0;const candidateHashes:string[]=[],referenceHashes:string[]=[];
    for(const fixture of fixtures){
      const actual=evaluateExpansionFixture(fixtureWithModules(fixture,modulesWith(candidate)));
      const reference=evaluateExpansionFixture(fixtureWithModules(fixture,referenceModules.map(module=>({...module}))));
      checks+=actual.checks+reference.checks;
      assert.deepStrictEqual(actual.result,reference.result,fixture.id+': complete candidate/reference report bundle');checks++;
      candidateHashes.push(hash(actual.result));referenceHashes.push(hash(reference.result));
    }
    stage='measured-workload-outcome';
    assert.equal(JSON.stringify({instruments:trial.workload.instruments,events:trial.workload.events,prices:trial.workload.prices,options:trial.workload.options}),trial.inputJSON,'Candidate modified protected measured workload inputs');
    const frozenInputs=JSON.parse(trial.inputJSON) as Pick<typeof trial.workload,'instruments'|'events'|'prices'|'options'>;
    const referenceEngine=new AccountingEngine(frozenInputs.instruments,{...frozenInputs.options,modules:referenceModules.map(module=>({...module}))});
    referenceEngine.replay(frozenInputs.events,{asOf:timedFixture.asOf});
    const reference=JSON.stringify(reportBundle(referenceEngine.states.values(),referenceEngine.instruments,referenceEngine.modules,frozenInputs.prices,timedFixture.asOf));
    for(const serialized of trial.serialized){assert.equal(serialized,reference,'Every measured bundle must equal the complete reference bundle');checks++}
    stage='revision-stability';
    assert.equal(loadedSourceFingerprint().digest,source.digest,'Grader/platform/expectation source changed during grading');
    assert.equal(callbackFingerprint(candidate),callbacks,'Candidate callback implementation changed during grading');
    return {correct:true,metrics:trial.metrics,details:{...evidence,...trial.details,checks,fixturesEvaluated:fixtures.length,
      expectedBundleHash:hash(reference),candidateBundleHash:hash(trial.serialized[0]),candidateCorpusOutputHash:hash(candidateHashes),referenceCorpusOutputHash:hash(referenceHashes),
      performanceEligible:true,comparisonScope:'All complete bundles match exact baseline outputs and independently authored financial expectations. Use the fresh paired campaign for Pareto comparisons.'}};
  }catch(error){
    return {correct:false,metrics:trial?.metrics??{runtimeMs:Math.max(performance.now()-start,Number.EPSILON),peakRssMb:peakMb()},
      details:{...evidence,stage,performanceEligible:false,error:error instanceof Error?error.message:String(error),
        metricScope:'Rejected candidate; any recorded timings are ineligible for selection.',
        ...(error instanceof AssetCheckFailure?{failureKind:'independent-financial-assertion',reproduction:error.reproduction}:{failureKind:'contract-or-outcome-failure'})}};
  }
}
