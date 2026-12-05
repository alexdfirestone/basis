import {noteResults} from '../core/note-observations.js';
import {profileMark} from '../core/profile-valuations.js';
import type {Instrument,PortfolioState} from '../core/types.js';
export function structuredNoteRows(states:PortfolioState[],instruments:Map<string,Instrument>,prices:Record<string,string>,date:string){
 const observations=[],holders=[];
 for(const i of instruments.values())if(i.noteTerms){
   observations.push({instrumentId:i.id,issuerId:i.noteTerms.issuerId,securityId:i.noteTerms.securityId,observations:structuredClone(noteResults(i).filter(r=>r.effectiveDate<=date))});
   for(const s of states){const p=s.positions.get(i.id);if(!p)continue;
    holders.push({instrumentId:i.id,portfolioId:s.portfolioId,originalNoteUnits:p.quantity,processedThroughIndex:p.noteThrough,
      valuation:p.quantity==='0'?null:profileMark(i,i.noteTerms.valuationSource,prices,date,s.valuationKnownAt),fixes:structuredClone(p.noteFixes??[]),claims:structuredClone(p.noteClaims??[])})}
 }
 return observations.length?{structuredNoteObservations:observations,structuredNotes:holders}:{};
}
