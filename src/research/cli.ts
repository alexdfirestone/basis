import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { compareCandidate, loadArchive, prepareProposal } from './experiment.js';
import { advanceLoop } from './loop.js';

async function main(): Promise<void> {
  const [command, target, ...flags] = process.argv.slice(2);
  const value = (name: string, fallback: string): string => { const at = flags.indexOf(name); return at >= 0 ? flags[at + 1] ?? fallback : fallback; };
  const projectRoot = process.cwd();
  const asset=flags.includes('--asset')?value('--asset',''):undefined;
  if(asset!==undefined && !asset)throw new Error('--asset requires a registered asset class');
  if (command === 'compare' && target) {
    const manifest = await compareCandidate({ projectRoot, graderPath: resolve(projectRoot, 'dist/src/research/grade.js'),
      candidatePath: resolve(target), candidateId: value('--id', `astra-${asset??'bond'}-candidate`), reviewed: flags.includes('--reviewed'),args:asset?[asset]:[],
      protectedPaths: ['src/core', 'src/instruments', 'src/reports', 'src/validation', 'src/research', 'test', 'dist/src/core', 'dist/src/instruments', 'dist/src/reports', 'dist/src/validation', 'dist/src/research'].map(path => resolve(projectRoot, path)),
      repeats: Number(value('--repeats', '3')), seed: Number(value('--seed', '42')), timeoutMs: Number(value('--timeout-ms', '60000')),
      heapMb: Number(value('--heap-mb', '512')), outputDirectory: resolve(projectRoot, 'artifacts/research'),
      provenance: { model: value('--model', 'unspecified'), assetClass:asset??'legacy-equity-bond', generationMethod: 'imported local candidate; reviewed before execution', dataset: 'see grader details in trials' },
    });
    console.log(JSON.stringify({ manifestId: manifest.id, correct: manifest.candidate.correct, runtimeSpeedup: manifest.runtimeSpeedup, reportSpeedup: manifest.reportSpeedup, baseline: manifest.baseline.metrics, candidate: manifest.candidate.metrics, archive: manifest.archive.map(x => x.id) }, null, 2));
    return;
  }
  if (command === 'prepare-next' && target) {
    const request = prepareProposal(await loadArchive(target), Number(value('--iteration', '1')), Number(value('--seed', '42')),asset);
    const output = resolve(projectRoot, 'artifacts/research'); await mkdir(output, { recursive: true });
    const path = resolve(output, `proposal-${request.iteration}-${Date.now()}.json`);
    await writeFile(path, JSON.stringify(request, null, 2) + '\n', { flag: 'wx' }); console.log(JSON.stringify({ requestPath: path, parent: request.parent.id, temperature: request.temperature })); return;
  }
  if (command === 'loop' && target) {
    const state = await advanceLoop({ directory: resolve(value('--directory', 'artifacts/research/loop')), initialArchive: await loadArchive(target), seed: Number(value('--seed', '42')),assetClass:asset,
      maxIterations: Number(value('--max-iterations', '3')), maxRuntimeMs: Number(value('--max-runtime-ms', '600000')),
      experiment: { projectRoot, graderPath: resolve('dist/src/research/grade.js'), repeats: Number(value('--repeats', '3')), timeoutMs: 30_000, heapMb: 512,args:asset?[asset]:[],
        protectedPaths: ['src/core', 'src/instruments', 'src/reports', 'src/validation', 'src/research', 'test', 'dist/src/core', 'dist/src/instruments', 'dist/src/reports', 'dist/src/validation', 'dist/src/research'].map(path => resolve(projectRoot, path)),
        outputDirectory: resolve('artifacts/research') } });
    console.log(JSON.stringify({ status: state.status, iteration: state.iteration, elapsedMs: state.elapsedMs, selectedParent: state.pending?.parent.id, archive: state.archive.map(x => x.id) }, null, 2)); return;
  }
  throw new Error('Usage: research compare <compiled-candidate.js> --reviewed [--asset fund --repeats 3] | prepare-next <manifest.json> [--iteration 1] | loop <manifest.json> [--asset fund --max-iterations 3 --max-runtime-ms 600000]');
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
