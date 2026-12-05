import { D } from './money.js';
import type {Instrument,Position} from './types.js';
/** One rational evaluation, with the supplied quote in the numerator before any nonterminating division. */
export function structuredValue(i:Instrument,p:Position,originalFace:string,per100:string) {
  const face=new D(originalFace),s=p.structured!;
  return i.absTerms?face.mul(s.absBalance!).mul(per100).div(new D(i.absTerms.originalIssueFace).mul(100)):
    face.mul(s.factor).mul(per100).div(100);
}
export function structuredPrincipal(i:Instrument,p:Position,originalFace:string){
  const value=structuredValue(i,p,originalFace,'100');return i.absTerms?value.toDP(26):value;
}
