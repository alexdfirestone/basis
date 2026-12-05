import {profileMark} from '../core/profile-valuations.js';
import type {Instrument,PortfolioState} from '../core/types.js';
export function privateShareRows(states:PortfolioState[],instruments:Map<string,Instrument>,prices:Record<string,string>,date:string){
 const rows=[];
 for(const s of states)for(const p of s.positions.values()){
   const i=instruments.get(p.instrumentId)!,terms=i.privateShareTerms;
   if(!terms)continue;
   rows.push({portfolioId:s.portfolioId,instrumentId:i.id,...terms,legalShares:p.quantity,
     valuation:p.quantity==='0'?null:profileMark(i,terms.valuationSource,prices,date,s.valuationKnownAt),
     claims:structuredClone(p.privateClaims??[])});
 }
 return rows.length?{privateShares:rows}:{};
}
