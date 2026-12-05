import { readFileSync } from 'node:fs';
import { defaultModules } from '../instruments/index.js';
import { assetValidationProfiles, verifyValidationRegistry } from './registry.js';
import { AssetCheckFailure } from './checks.js';
import { runMutationCampaign } from './mutations.js';

verifyValidationRegistry();
const options = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { assetClass: string; seed: number; cases: number; kind: 'checks' | 'mutations' };
const profile = assetValidationProfiles.find(item => item.assetClass === options.assetClass);
const module = defaultModules.find(item => item.assetClass === options.assetClass);
if (!profile || !module || !['checks', 'mutations'].includes(options.kind)) throw new Error('Unknown asset or validation operation');
try {
  const start = performance.now();
  const result = options.kind === 'checks' ? profile.check(module, options) : runMutationCampaign(profile, module, options);
  console.log(JSON.stringify({ status: 'passed' in result && !result.passed ? 'failed' : 'passed', result, elapsedMs: performance.now() - start }));
  if ('passed' in result && !result.passed) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ status: error instanceof AssetCheckFailure ? 'failed' : 'error',
    error: error instanceof Error ? error.stack : String(error), ...(error instanceof AssetCheckFailure ? { reproduction: error.reproduction } : {}) }));
  process.exitCode = 1;
}
