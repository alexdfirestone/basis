import {D} from './money.js';
import type {AccountingEvent} from './types.js';
import type {PrivateFundInstruction} from './private-fund-types.js';

interface Node {event:AccountingEvent;wire:PrivateFundInstruction;dependencies:Set<Node>}
interface Source {node:Node;available:InstanceType<typeof D>}
interface Holder {
  rights:Map<string,string>;
  classifications:Map<string,string>;
  settledLessConsumed:Map<string,InstanceType<typeof D>>;
}
const lineKey=(noticeId:string,lineId:string)=>JSON.stringify([noticeId,lineId]);
function add<K>(map:Map<K,InstanceType<typeof D>>,k:K,value:string|InstanceType<typeof D>){
  map.set(k,(map.get(k)??new D(0)).plus(value));
}
function orderDay(events:AccountingEvent[],holder:Holder):AccountingEvent[]{
  const nodes:Node[]=events.map(event=>({event,wire:event.privateFundInstruction!,dependencies:new Set<Node>()}));
  const notices=new Map<string,Node>(),sales=new Map<string,Node>();
  const receipts=new Map<string,Source[]>(),payments=new Map<string,Node[]>();
  const change=new Map<string,InstanceType<typeof D>>();
  const require=(consumer:Node,producer?:Node)=>{if(producer)consumer.dependencies.add(producer);};
  for(const n of nodes){
    const w=n.wire;
    if(w.kind==='CALL_NOTICE'||w.kind==='DISTRIBUTION_NOTICE')notices.set(w.noticeId,n);
    if(w.kind==='SECONDARY_SALE')sales.set(w.transferId,n);
    if(w.kind==='DISTRIBUTION_NOTICE'){
      for(const line of w.lines)holder.classifications.set(lineKey(w.noticeId,line.lineId),line.classification);
      for(const right of w.recallRights)holder.rights.set(right.rightId,w.noticeId);
    }
  }
  function funded(n:Node,parts:{noticeId:string;lineId:string;amount:string}[],ordinary:boolean,matched=false){
    const sums=new Map<string,InstanceType<typeof D>>();
    for(const a of parts){
      require(n,notices.get(a.noticeId)===n?undefined:notices.get(a.noticeId));
      if(ordinary){
        const classification=holder.classifications.get(lineKey(a.noticeId,a.lineId));
        if(classification&&!classification.startsWith('EXCESS'))add(sums,a.noticeId,a.amount);
      }else{
        const list=payments.get(a.noticeId)??[];list.push(n);payments.set(a.noticeId,list);
      }
    }
    for(const [id,value] of sums){
      add(change,id,value);
      if(!matched){const list=receipts.get(id)??[];list.push({node:n,available:value});receipts.set(id,list);}
    }
  }
  for(const n of nodes){
    const w=n.wire;
    if(w.kind==='SETTLE')funded(n,w.allocations,w.cashDirection==='RECEIVE');
    if(w.kind==='SETOFF'){funded(n,w.callAllocations,false);funded(n,w.distributionAllocations,true);}
    if(w.kind==='CALL_NOTICE'&&w.matchingSetoff){
      funded(n,w.matchingSetoff.callAllocations,false,true);funded(n,w.matchingSetoff.distributionAllocations,true,true);
    }
  }
  const prior=new Map(holder.settledLessConsumed);
  for(const n of nodes){
    const w=n.wire;
    if(w.kind==='CALL_NOTICE'){
      const draws=new Map<string,InstanceType<typeof D>>();
      for(const line of w.lines)for(const draw of line.recallUses){
        const origin=holder.rights.get(draw.rightId);
        if(origin){add(draws,origin,draw.amount);add(change,origin,new D(draw.amount).neg());require(n,notices.get(origin));}
      }
      for(const [origin,draw] of draws){
        const matched=(w.matchingSetoff?.distributionAllocations??[]).filter(a=>a.noticeId===origin).reduce((sum,a)=>sum.plus(a.amount),new D(0));
        const need=draw.minus(matched),old=prior.get(origin)??new D(0),used=D.min(old,need);
        let missing=need.minus(used);prior.set(origin,old.minus(used));
        for(const source of receipts.get(origin)??[]){
          if(!missing.gt(0))break;
          const take=D.min(source.available,missing);
          if(take.gt(0)){require(n,source.node);missing=missing.minus(take);source.available=source.available.minus(take);}
        }
        // Any shortfall remains an explicit financial validation error in the
        // canonical ledger. The ordering pass creates no settlement or funding.
      }
    }else if(w.kind==='DISTRIBUTION_NOTICE'){
      for(const line of w.lines){
        if(line.classification==='CAPITAL_RETURN')for(const a of line.basisAllocations)require(n,notices.get(a.noticeId));
        if('originalNoticeId' in line){
          require(n,notices.get(line.originalNoticeId));for(const p of payments.get(line.originalNoticeId)??[])require(n,p);
        }
      }
    }else if(w.kind==='SECONDARY_SETTLE')require(n,sales.get(w.transferId));
    else if(w.kind==='RECALL_AMEND'){const origin=holder.rights.get(w.rightId);if(origin)require(n,notices.get(origin));}
    else if(w.kind==='SECONDARY_SALE'||w.kind==='LIQUIDATE'){
      for(const notice of notices.values())require(n,notice);
      for(const list of payments.values())for(const payment of list)require(n,payment);
      if(w.kind==='LIQUIDATE')for(const t of nodes)if(t.wire.kind==='SECONDARY_SETTLE')require(n,t);
    }
  }
  for(const [id,value] of change)add(holder.settledLessConsumed,id,value);
  const done=new Set<Node>(),active=new Set<Node>(),result:AccountingEvent[]=[];
  const priority=(n:Node)=>n.wire.kind==='REGISTER'?-1:n.wire.kind==='NAV_STATEMENT'?1:0;
  for(const n of [...nodes].sort((a,b)=>priority(a)-priority(b))){
    const stack:[Node,boolean][]=[[n,false]];
    while(stack.length){
      const [next,closing]=stack.pop()!;
      if(done.has(next))continue;
      if(closing){active.delete(next);done.add(next);result.push(next.event);continue;}
      if(active.has(next))throw Error('Cyclic same-day private fund notice and settlement dependencies');
      active.add(next);stack.push([next,true]);
      for(const dep of [...next.dependencies].reverse())stack.push([dep,false]);
    }
  }
  return result;
}

/** Input is already sorted by canonical date and original revision sequence. */
export function orderPrivateFundEvents(ordered:AccountingEvent[]):void{
  const groups=new Map<string,{owner:string;slots:number[]}>(),holders=new Map<string,Holder>();
  for(const [index,e] of ordered.entries())if(e.type==='PRIVATE_FUND'){
    const owner=JSON.stringify([e.portfolioId,e.instrumentId]),k=JSON.stringify([owner,e.effectiveDate]);
    const group=groups.get(k)??{owner,slots:[]};group.slots.push(index);groups.set(k,group);
  }
  for(const {owner,slots} of groups.values()){
    const holder=holders.get(owner)??{rights:new Map(),classifications:new Map(),settledLessConsumed:new Map()};holders.set(owner,holder);
    const rows=orderDay(slots.map(i=>ordered[i]),holder);
    slots.forEach((slot,i)=>{ordered[slot]=rows[i];});
  }
}
