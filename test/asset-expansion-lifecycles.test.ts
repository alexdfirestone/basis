import test from 'node:test';
import {getExpansionFixtures} from '../src/validation/expansion-fixtures.js';
import {evaluateExpansionFixture} from '../src/validation/expansion-checks.js';
for(const fixture of getExpansionFixtures())test('independent lifecycle witness: '+fixture.id,()=>{evaluateExpansionFixture(fixture)});
