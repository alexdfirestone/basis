import { D, decimal, assertLedgerAmount } from './money.js';
import type {Decimal} from 'decimal.js';
import type {FuturesLotV1} from './listed-futures.js';
import type {ListedTerms} from './listed-schema.js';

export interface ListedLot {
  id:string;opened:string;kind:'future'|'option'|'security'|'bond'|'pending';instrument:string;
  quantity:string;basis:string;lineage:string[];purchasedAccrued?:string
}
export interface ListedClaim {
  status:'AWAITING_DETERMINATION'|'AWAITING_PAYMENT';shares:string;fixedStrikeCash:string;determinedCash:string|null;
  source:string;value:string|null;direction:number;estimateSource?:string
}
export interface ListedClose {
  lot:string;date:string;event:string;quantity:string;releasedBasis:string;proceeds:string;realized:string;reason:string;
  target?:string;targets?:string[];origin?:string;derivativeLot?:string
}
export interface ListedState {
  terms:ListedTerms;accounts:Map<string,string>;lots:Map<string,ListedLot>;closed:ListedClose[];used:Set<string>;
  futures:Map<string,FuturesLotV1>;marks:Map<string,string>;claims:Map<string,ListedClaim>;
  adjusted?:{instrument:string;shares:string;source:string;symbol:string;symbolChangeDate:string};
}
export function newListedState(terms:ListedTerms):ListedState {
  return {terms,accounts:new Map(),lots:new Map(),closed:[],used:new Set(),futures:new Map(),marks:new Map(),claims:new Map()};
}
export class ListedPosting {
  readonly journal:{account:string;debit:string;credit:string}[]=[];
  readonly eventVariation=new Map<string,string>();
  constructor(readonly state:ListedState,readonly id:string,readonly date:string){}
  balance(account:string){return new D(this.state.accounts.get(account)??0);}
  post(account:string,signed:Decimal){
    if(signed.isZero())return;
    if(account==='cash'&&signed.decimalPlaces()>2)throw new Error('Listed USD cash posting must be exact to cents');
    const next=this.balance(account).plus(signed);
    assertLedgerAmount(signed);assertLedgerAmount(next);this.state.accounts.set(account,next.toFixed());
    this.journal.push({account,debit:D.max(signed,0).toFixed(),credit:D.max(signed.neg(),0).toFixed()});
  }
  fee(amount?:string){
    const x=decimal(amount??'0');
    if(x.lt(0))throw new Error('Negative fee');
    this.post('feeExpense',x);this.post('cash',x.neg());
  }
  add(id:string,instrument:string,kind:ListedLot['kind'],quantity:Decimal,basis:Decimal,lineage:string[]=[]){
    if(this.state.used.has(id)||quantity.isZero()) throw new Error('Duplicate lot or empty opening');
    assertLedgerAmount(quantity);assertLedgerAmount(basis);
    const lot={id,instrument,kind,quantity:quantity.toFixed(),basis:basis.toFixed(),opened:this.date,lineage};
    this.state.lots.set(id,lot);this.state.used.add(id);return lot;
  }
  lot(id:string,kind:ListedLot['kind']){
    const lot=this.state.lots.get(id);
    if(!lot||lot.kind!==kind)throw new Error('Unknown selected '+kind+' lot '+id);
    return lot;
  }
  close(lot:ListedLot,signed:Decimal,basis:Decimal,proceeds:Decimal,reason:string,links:Partial<Pick<ListedClose,'target'|'targets'|'origin'|'derivativeLot'>>={}){
    const quantity=decimal(lot.quantity);
    if(signed.isZero()||quantity.cmp(0)!==signed.cmp(0)||signed.abs().gt(quantity.abs()))throw new Error('Selected lot is insufficient');
    const realized=proceeds.minus(basis);
    this.state.closed.push({event:this.id,date:this.date,lot:lot.id,quantity:signed.toFixed(),releasedBasis:basis.toFixed(),
      proceeds:proceeds.toFixed(),realized:realized.toFixed(),reason,...links});
    lot.quantity=quantity.minus(signed).toFixed();lot.basis=decimal(lot.basis).minus(basis).toFixed();
    if(lot.quantity==='0')this.state.lots.delete(lot.id);
    return realized;
  }
  verify(){
    if(this.balance('cash').lt(0)||this.balance('restrictedCash').lt(0))throw new Error('Insufficient prefunded cash or restricted margin');
    if(!this.journal.reduce((n,r)=>n.plus(r.debit).minus(r.credit),new D(0)).isZero())throw new Error('Unbalanced listed transaction');
  }
}
