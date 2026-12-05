import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import type { ScenarioAdapter, ScenarioInput } from './scenario-contract.js';

// This process sees a single scenario input through stdin. Adapter code is reviewed
// local code. Process isolation and resource ceilings do not sandbox arbitrary code.
async function main() {
  const adapterPath = process.argv[2];
  const imported = await import(pathToFileURL(adapterPath).href);
  const adapter: ScenarioAdapter = adapterPath === process.argv[3] ? imported.currentScenarioAdapter : imported.default;
  if (typeof adapter?.name !== 'string' || !adapter.name.trim() || typeof adapter.evaluate !== 'function')
    throw new Error('Invalid scenario adapter export');
  const input = JSON.parse(readFileSync(0, 'utf8')) as ScenarioInput;
  const start = performance.now();
  const outcome = await adapter.evaluate(input);
  const elapsedMs = performance.now() - start;
  process.stdout.write(JSON.stringify({adapter: adapter.name, outcome, elapsedMs, peakRssKiB: process.resourceUsage().maxRSS}));
}
main().catch(error => {
  process.stderr.write(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
