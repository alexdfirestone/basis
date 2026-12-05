import { decimal, sub } from './reference-books.js';
import type { ReferenceCase, ReferenceDifference, ReferenceEvaluation, ReferenceOutcome, ReferenceRow } from './reference-contract.js';
import { referenceHash } from './reference-adapter.js';

const numeric=/^-?\d+(?:\.\d+)?$/;
const identity=(row:ReferenceRow)=>JSON.stringify([row.portfolioId,row.instrumentId,row.lotId,row.eventId,row.saleEventId,row.type]);
const monetaryFields=new Set(['cash','receivable','payable','marketValue','costBasis','cost','accruedCost','accruedIncome','realizedPnl','unrealizedPnl','income','fees','nav','contributedCapital','grossAmount','recoveredAccrued','earnedIncome','proceeds','accruedProceeds','acquisitionFees','earnedInterest','originalCost','originalAccruedCost','originalAcquisitionFees','excessGain']);
function within(actual:string,expected:string,tolerance:string):boolean {const difference=sub(decimal(actual),decimal(expected)),limit=decimal(tolerance);return (difference.n<0n?-difference.n:difference.n)*limit.d<=limit.n*difference.d}
export function compareReference(reference:ReferenceCase,outcome:ReferenceOutcome):ReferenceEvaluation {
  const differences:ReferenceDifference[]=[];let checks=0;
  function check(path:string,expected:unknown,actual:unknown,tolerance='0',numericComparison=false){
    checks++;if(numericComparison&&typeof expected==='string'&&typeof actual==='string'&&numeric.test(expected)&&numeric.test(actual)&&within(actual,expected,tolerance))return;
    if(expected===actual)return;differences.push({path,expected,actual,reason:'outcome-mismatch'});
  }
  check('checkpoint-count',reference.checkpoints.length,outcome.checkpoints.length);
  for(let i=0;i<reference.checkpoints.length;i++){
    const expected=reference.checkpoints[i],actual=outcome.checkpoints[i];if(!actual)continue;check(`checkpoint[${i}].date`,expected.date,actual.date);
    if(reference.evidence==='independent-exact-synthetic'&&expected.moneyTolerance!==undefined&&expected.moneyTolerance!=='0')throw Error('Synthetic ledger expectations cannot use printed-statement tolerance');
    for(const section of ['accounting','holdings','lots','income','disposals'] as const){const wanted=expected.expected[section];if(wanted===undefined)continue;const got=actual[section];check(`${expected.date}.${section}.length`,wanted.length,got.length);const indexed=new Map(got.map(row=>[identity(row),row]));
      check(`${expected.date}.${section}.uniqueActualRows`,got.length,indexed.size);check(`${expected.date}.${section}.uniqueExpectedRows`,wanted.length,new Set(wanted.map(identity)).size);
      for(const row of wanted){const found=indexed.get(identity(row));check(`${expected.date}.${section}.${identity(row)}.present`,true,Boolean(found));if(!found)continue;for(const [field,value] of Object.entries(row)){const isMoney=monetaryFields.has(field),tolerance=isMoney?expected.moneyTolerance??'0':'0';check(`${expected.date}.${section}.${identity(row)}.${field}`,value,found[field],tolerance,isMoney||field==='quantity'||field==='originalQuantity')}}
    }
  }
  if(reference.expectedTwr!==undefined)check('timeWeightedReturn',reference.expectedTwr,outcome.timeWeightedReturn,reference.twrTolerance??'0',true);
  return {caseId:reference.id,passed:differences.length===0,checks,differences,outputHash:referenceHash(outcome)};
}
