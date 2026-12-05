import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultModules} from '../src/instruments/index.js';
import {gradeExpansionModule,expansionResearchClasses} from '../src/research/expansion-grade.js';
import {validCandidate,boltzmannProbabilities} from '../src/research/selection.js';

for(const assetClass of expansionResearchClasses){
  test(`research admission: ${assetClass} controls pass financial and complete bundle gates`,()=>{
    const module=defaultModules.find(module=>module.assetClass===assetClass)!;
    const grade=gradeExpansionModule(module),details=grade.details as Record<string,unknown>;
    assert.equal(grade.correct,true,JSON.stringify(details));assert.equal(details.performanceEligible,true);
    assert.ok(grade.metrics.runtimeMs>0&&grade.metrics.reportMs!>0&&grade.metrics.peakRssMb>0);
    assert.equal(details.candidateBundleHash,details.expectedBundleHash);
    assert.equal(details.candidateCorpusOutputHash,details.referenceCorpusOutputHash);
    assert.ok(Number(details.fixturesEvaluated)>0&&Number(details.cpuMs)>=0);
    assert.equal(details.portfolios,64);
  });
  test(`research admission: ${assetClass} financial validation failure receives no selection weight`,()=>{
    const module=defaultModules.find(module=>module.assetClass===assetClass)!;
    const grade=gradeExpansionModule({...module,validate(){}}),details=grade.details as Record<string,unknown>;
    assert.equal(grade.correct,false);assert.equal(details.performanceEligible,false);
    const bad={...grade,id:'bad',path:'candidate'};
    assert.equal(validCandidate(bad),false);
    assert.deepEqual(boltzmannProbabilities([bad,{id:'control',path:'reference',correct:true,metrics:{runtimeMs:100,peakRssMb:100}}],0.5),[0,1]);
  });
}
test('research gate rejects a contextual valuation fault that passes callback fixtures',()=>{
  const fund=defaultModules.find(module=>module.assetClass==='fund')!;
  const grade=gradeExpansionModule({...fund,marketValue(instrument,quantity,price,date){return instrument.id==='F'?'0':fund.marketValue(instrument,quantity,price,date)}});
  assert.equal(grade.correct,false);
  assert.equal((grade.details as Record<string,unknown>).stage,'independent-outcome-fixtures');
  assert.equal((grade.details as Record<string,unknown>).performanceEligible,false);
});
