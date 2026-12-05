import test from 'node:test';
import {getTermFixtures} from '../src/validation/term-fixtures.js';
import {evaluateExpansionFixture} from '../src/validation/expansion-checks.js';
for(const fixture of getTermFixtures())test('independent term witness: '+fixture.id,()=>{evaluateExpansionFixture(fixture)});
