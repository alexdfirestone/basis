import test from 'node:test';
import assert from 'node:assert/strict';
import {Decimal} from 'decimal.js';
import {moneyWeightedReturn} from '../src/reports/reports.js';
const Wide=Decimal.clone({precision:80,rounding:Decimal.ROUND_HALF_EVEN});
function relative(actual:number,expected:number,tolerance=2e-12){assert.ok(Number.isFinite(actual)&&Math.abs(actual/expected-1)<=tolerance,`${actual} differs from analytic ${expected}`)}
const date=(years:number)=>new Date(Date.parse('2025-01-01')+years*365*86400000).toISOString().slice(0,10);

test('XIRR stress: distinct and split same-date streams have the same analytic annual rate',()=>{
 const unique=[{date:date(0),amount:-100},{date:date(1),amount:-50},{date:date(2),amount:176}];
 const split=[{date:date(0),amount:-25},{date:date(0),amount:-75},{date:date(1),amount:-20},{date:date(1),amount:-30},{date:date(2),amount:100},{date:date(2),amount:76}];
 for(const flows of [unique,split,[...split].reverse()])relative(moneyWeightedReturn(flows),.1);
});

test('XIRR stress: same-day 1e308 plus one minus 1e308 retains the unit residual in every order',()=>{
 const permutations=[[1e308,1,-1e308],[1e308,-1e308,1],[1,1e308,-1e308],[1,-1e308,1e308],[-1e308,1e308,1],[-1e308,1,1e308]];
 for(const amounts of permutations){const flows=amounts.map(amount=>({date:date(0),amount}));flows.push({date:date(1),amount:-1.25});relative(moneyWeightedReturn(flows),.25)}
});

test('XIRR stress: zero-net dates do not change the effective time origin or root',()=>{
 const flows=[{date:'2020-01-01',amount:1e308},{date:'2020-01-01',amount:-1e308},{date:date(0),amount:-100},{date:date(1),amount:110}];relative(moneyWeightedReturn(flows),.1);
 assert.throws(()=>moneyWeightedReturn([{date:date(0),amount:1e308},{date:date(0),amount:1},{date:date(0),amount:-1e308},{date:date(1),amount:2}]));
});

test('XIRR stress: sign-changing polynomial streams keep the selected bracket and reject a nonbracket',()=>{
 // -5*x^2+21*x-4 = -5*(x-0.2)*(x-4), where x=1+r.
 const flows=[{date:date(0),amount:-5},{date:date(1),amount:21},{date:date(2),amount:-4}];
 const negative=moneyWeightedReturn(flows,-.9,-.5),positive=moneyWeightedReturn(flows,.5,5);
 assert.ok(negative>=-.9&&negative<=-.5);assert.ok(positive>=.5&&positive<=5);relative(negative,-.8);relative(positive,3);
 assert.throws(()=>moneyWeightedReturn(flows,-.9,5),'two enclosed roots do not constitute an endpoint sign-change bracket');
});

test('XIRR stress: multi-sign roots remain bracketed after huge-scale duplicate-date cancellation',()=>{
 const flows=[{date:date(0),amount:1e308},{date:date(0),amount:-5},{date:date(0),amount:-1e308},{date:date(1),amount:21},{date:date(2),amount:-4}];
 relative(moneyWeightedReturn(flows,-.9,-.5),-.8);relative(moneyWeightedReturn(flows,.5,5),3);
});

test('XIRR stress: roots near minus one retain the representable growth factor',()=>{
 for(const growth of [1e-6,1e-9,1e-12]){
  const expected=growth-1,actual=moneyWeightedReturn([{date:date(0),amount:-1},{date:date(1),amount:growth}],-1+1e-14,-.5);
  // The rate is almost -1; a coarse absolute rate tolerance can mask orders of magnitude in growth.
  assert.ok(Math.abs(actual-expected)<=2*Number.EPSILON,`${actual} differs from ${expected}; gross return ${1+actual} vs ${1+expected}`);
 }
});

test('XIRR stress: large analytic roots remain finite and inside their supplied intervals',()=>{
 for(const growth of [1e12,1e100,1e300]){
  const lower=0,upper=growth*1.1,actual=moneyWeightedReturn([{date:date(0),amount:-1},{date:date(1),amount:growth}],lower,upper);
  assert.ok(actual>=lower&&actual<=upper);relative(actual,growth-1);
 }
 const actual=moneyWeightedReturn([{date:date(0),amount:-1e-308},{date:date(1),amount:1}],0,1.7e308);relative(actual,1e308);
});

test('XIRR stress: a 600-order cash ratio over four years has a closed-form root',()=>{
 const expected=new Wide('1e600').pow(new Wide(1).div(4)).sub(1).toNumber();
 const actual=moneyWeightedReturn([{date:date(0),amount:-1e-300},{date:date(4),amount:1e300}],0,2e150);relative(actual,expected);
});

test('XIRR stress: scaled no-root intervals reject even when ordinary NPV products would underflow',()=>{
 for(const scale of [1e-300,1,1e300])assert.throws(()=>moneyWeightedReturn([{date:date(0),amount:-scale},{date:date(1),amount:2*scale}],2,3));
});

test('XIRR stress: normalization may not manufacture an endpoint root from a positive residual',()=>{
 // With x=1+r>0, NPV=M*(1-1/x)^2+1/x is strictly positive.
 // The middle coefficient must retain its +1 after same-day netting.
 const flows=[{date:date(0),amount:1e300},{date:date(1),amount:-2e300},{date:date(1),amount:1},{date:date(2),amount:1e300}];
 assert.throws(()=>moneyWeightedReturn(flows,0,1));
 // Without the unit residual, x=1 is an actual double root at the endpoint.
 assert.equal(moneyWeightedReturn([flows[0],flows[1],flows[3]],0,1),0);
});

test('XIRR stress: same-day netting preserves subnormal residuals and cash-flow sign reversal',()=>{
 for(const residual of [1,1e-100,1e-308,Number.MIN_VALUE]){
  const flows=[{date:date(0),amount:1e308},{date:date(0),amount:residual},{date:date(0),amount:-1e308},{date:date(1),amount:-2*residual}];
  relative(moneyWeightedReturn(flows),1);
  relative(moneyWeightedReturn(flows.map(flow=>({...flow,amount:-flow.amount}))),1);
 }
});

test('XIRR stress: changing a broad finite bracket cannot change a conventional stream root',()=>{
 const flows=[{date:date(0),amount:-100},{date:date(1),amount:110}];
 for(const upper of [1,1e12,1e100,1e300])relative(moneyWeightedReturn(flows,-.9,upper),.1);
});
