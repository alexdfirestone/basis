import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { advanceLoop } from '../src/research/loop.js';
import { paretoArchive,boltzmannProbabilities,type Candidate } from '../src/research/selection.js';

test('CPU and report costs remain Pareto objectives and missing CPU cannot erase measured alternatives',()=>{
  const measured=(id:string,runtimeMs:number,cpuMs:number,reportMs:number):Candidate=>({id,path:id,correct:true,metrics:{runtimeMs,cpuMs,reportMs,peakRssMb:10}});
  const fast=measured('fast',1,100,1),efficient=measured('efficient',2,2,2),dominated=measured('dominated',3,3,3);
  assert.deepEqual(paretoArchive([fast,efficient,dominated]).map(c=>c.id),['fast','efficient']);
  assert.deepEqual(boltzmannProbabilities([fast,efficient],0),[0,1]);
  const unknown:Candidate={id:'unknown',path:'unknown',correct:true,metrics:{runtimeMs:0.1,reportMs:0.1,peakRssMb:1}};
  assert.equal(paretoArchive([efficient,unknown]).length,2);
  assert.equal(paretoArchive([measured('invalid',1,NaN,1)]).length,0);
});

test('Astra requests retain their asset class and a resumed loop rejects cross-class mixing',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'research-asset-cell-'));
  const options={directory,assetClass:'fund',initialArchive:[{id:'reference',path:'--reference',correct:true,metrics:{runtimeMs:1,peakRssMb:10}}],maxIterations:2,maxRuntimeMs:600000,
    experiment:{projectRoot:process.cwd(),graderPath:resolve('dist/src/research/grade.js'),args:['fund'],protectedPaths:[]}};
  try{
    const state=await advanceLoop(options);
    assert.equal(state.status,'awaiting-model');assert.equal(state.pending?.assetClass,'fund');
    assert.match(state.pending!.instructions,/registered fund module/);
    await assert.rejects(advanceLoop({...options,assetClass:'repo'}),/asset class cannot change/);
  }finally{rmSync(directory,{recursive:true,force:true})}
});
