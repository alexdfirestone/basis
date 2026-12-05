import {D,decimal,validDate} from './money.js';
import {applyListedFuture} from './listed-futures.js';
import {applyListedOption} from './listed-options.js';
import {ListedPosting,newListedState,type ListedState} from './listed-position.js';
import {listedInstruction,listedTerms,type ListedTerms} from './listed-schema.js';

export function openListedBook(terms:ListedTerms){return newListedState(listedTerms.parse(terms));}

/** Plan on a detached state so a failed subsequent delivery/roll leg cannot commit. */
export function stepListedBook(previous:ListedState,id:string,date:string,input:unknown):ListedPosting{
  validDate(date);
  const e=listedInstruction.parse(input),s=structuredClone(previous);
  const tx=new ListedPosting(s,id,date);
  switch(e.op){
    case 'contribute':case 'markAndContribute':
      tx.post('cash',decimal(e.amount));tx.post('contributedCapital',decimal(e.amount).neg());
      if(e.op==='markAndContribute')s.marks.set(e.instrument,e.price);
      break;
    case 'buySecurity':{
      const qty=decimal(e.units),basis=qty.mul(e.price);
      tx.add(e.lot,e.instrument,'security',qty,basis);tx.post('cash',basis.neg());tx.post('securityBasis',basis);s.marks.set(e.instrument,e.price);break;
    }
    case 'payEquityDividend':{
      const qty=[...s.lots.values()].filter(l=>l.instrument===e.instrument&&l.kind==='security').reduce((n,l)=>n.plus(l.quantity),new D(0));
      if(!qty.eq(e.quantity))throw new Error('Dividend quantity does not match named holdings');
      const cash=qty.mul(e.dividendPerUnit);tx.post('cash',cash);tx.post('income',cash.neg());break;
    }
    case 'observation':break;
    default:if(s.terms.profile==='CME_NORMAL_USD_V1')applyListedFuture(tx,s.terms,e);else applyListedOption(tx,s.terms,e);
  }
  tx.verify();return tx;
}
