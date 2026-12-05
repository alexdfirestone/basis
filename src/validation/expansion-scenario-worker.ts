import { readFileSync } from 'node:fs';
import { runExpansionScenarioChecks } from './expansion-checks.js';
import type { ExpansionFixture } from './expansion-fixtures.js';
try {
  const fixtures=JSON.parse(readFileSync(process.argv[2],'utf8')) as ExpansionFixture[];
  console.log(JSON.stringify({status:'passed',result:runExpansionScenarioChecks(fixtures)}));
} catch(error) {
  console.log(JSON.stringify({status:'failed',error:error instanceof Error?error.stack:String(error)}));
  process.exitCode=1;
}
