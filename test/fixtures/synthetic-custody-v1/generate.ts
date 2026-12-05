// Run with Node 24. Built-in modules only.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const root = fileURLToPath(new URL('.', import.meta.url));
const out = resolve(process.argv[2] ?? join(root,'data'));
mkdirSync(out,{recursive:true});
const hashes: Record<string,string> = {};
function save(name:string, data:string) {
  writeFileSync(join(out,name),data);
  hashes[name] = createHash('sha256').update(data).digest('hex');
}
type Row = Record<string,string|number>;
function csv(name:string, rows:Row[]) {
  const cols = Object.keys(rows[0]);
  const cell = (v:string|number) => '"'+String(v).replaceAll('"','""')+'"';
  save(name,[cols.map(cell).join(','),...rows.map(r=>cols.map(c=>cell(r[c])).join(','))].join('\n')+'\n');
}
const methods = ['FIFO','LIFO','HIFO','SPECIFIC'];
const seed = [
  ['EQ','A','2023-01-09',30,240000],['EQ','B','2023-08-10',40,480000],
  ['EQ','C','2024-06-14',50,500000],['FUND','F','2023-01-09',100,200000],
  ['BOND','D','2024-09-30',10000,1000000],
] as const;
const instruments = [
  {id:'EQ',asset:'equity',currency:'USD',quantity_unit:'share',price_per_quantity:1},
  {id:'FUND',asset:'fund',currency:'USD',quantity_unit:'share',price_per_quantity:1},
  {id:'BOND',asset:'fixed_coupon_bond',currency:'USD',quantity_unit:'USD face',price_per_quantity:100,
   annual_coupon_bps:600,previous_coupon:'2024-09-30',next_coupon:'2025-03-31',frequency:2}
];
const activity = [
  {date:'2025-01-10',type:'sell',asset:'EQ',qty:45,price:11000,fee:450,settle:'2025-01-14',specific:[['C',25],['A',20]]},
  {date:'2025-01-15',type:'flow',amount:500000},
  {date:'2025-01-22',type:'dividend_ex',asset:'EQ',cents_per_share:100},
  {date:'2025-02-03',type:'split',asset:'EQ',factor:2},
  {date:'2025-02-05',type:'dividend_pay',asset:'EQ'},
  {date:'2025-02-10',type:'buy',asset:'EQ',qty:20,price:5500,fee:200,settle:'2025-02-12',lot:'N'},
  {date:'2025-02-18',type:'fund_ex',asset:'FUND',cents_per_share:20},
  {date:'2025-02-25',type:'fund_pay',asset:'FUND'},
  {date:'2025-02-25',type:'buy',asset:'FUND',qty:1,price:2000,fee:0,settle:'2025-02-25',lot:'R'},
  {date:'2025-03-05',type:'flow',amount:-100000},
  {date:'2025-03-10',type:'sell',asset:'EQ',qty:25,price:5800,fee:250,settle:'2025-03-12',specific:[['N',15],['C',10]]},
  {date:'2025-03-31',type:'coupon_pay',asset:'BOND',amount:30000}
] as const;
function round(a:bigint,b:bigint):bigint {
  if(a<0n) return -round(-a,b);
  return (2n*a+b)/(2n*b);
}
function gcd(a:bigint,b:bigint):bigint {while(b!==0n) [a,b]=[b,a%b];return a;}
function rate(a:bigint,b:bigint) {
  const x=round((a-b)*10n**12n,b), s=x<0n?-x:x;
  return (x<0n?'-':'')+(s/10n**12n)+'.'+String(s%10n**12n).padStart(12,'0');
}
const day=(n:number)=>new Date(Date.UTC(2024,11,31+n)).toISOString().slice(0,10);
const prices=Array.from({length:91},(_,n)=>{
  const d=BigInt(n);
  return {date:day(n),EQ:String(n<34?10500n+8n*d:5250n+4n*d),
    FUND:'2000',BOND:String(10000n+2n*d)};
});
const opening={date:day(0),currency:'USD',cash_cents:2000000,bond_accrued_cents:15165,
 dividend_accrued_cents:0,trade_receivable_cents:0,trade_payable_cents:0,
 lots:seed.map(([asset,lot,acquired,quantity,original_basis_cents])=>({asset,lot,acquired,quantity,original_basis_cents}))};
const json=(x:unknown)=>JSON.stringify(x,null,2)+'\n';
save('instruments.json',json(instruments)); save('opening.json',json(opening));
save('activity.json',json(activity));csv('prices.csv',prices);
const daily:Row[]=[], lots:Row[]=[], holdings:Row[]=[], disposals:Row[]=[];
for(const method of methods) {
  const book=opening.lots.map(x=>({asset:String(x.asset),id:String(x.lot),acquired:String(x.acquired),qty:BigInt(x.quantity),basis:BigInt(x.original_basis_cents)}));
  let cash=2000000n, div=0n, fundDiv=0n, fundPaid=0n, dividendsPaid=0n,couponsPaid=0n,realized=0n,fees=0n;
  let previous=4475165n, prevIncome=0n, num=1n,den=1n;
  const pending=new Map<string,bigint>();
  for(let n=1;n<=90;n++) {
    const p=prices[n], date=p.date, key={date,method};
    cash+=pending.get(date)??0n; pending.delete(date);
    let flow=0n, paid=0n;
    for(const e of activity) {
      if(e.date!==date) continue;
      switch(e.type) {
        case 'flow':flow=BigInt(e.amount);cash+=flow;break;
        case 'dividend_ex':div=book.filter(l=>l.asset==='EQ').reduce((s,l)=>s+l.qty,0n)*BigInt(e.cents_per_share);break;
        case 'dividend_pay':cash+=div;paid+=div;dividendsPaid+=div;div=0n;break;
        case 'fund_ex':fundDiv=book.filter(l=>l.asset==='FUND').reduce((s,l)=>s+l.qty,0n)*BigInt(e.cents_per_share);break;
        case 'fund_pay':cash+=fundDiv;paid+=fundDiv;fundPaid+=fundDiv;fundDiv=0n;break;
        case 'coupon_pay':paid+=BigInt(e.amount);couponsPaid+=BigInt(e.amount);cash+=BigInt(e.amount);break;
        case 'split':for(const l of book.filter(l=>l.asset===e.asset)) l.qty*=BigInt(e.factor);break;
        case 'buy': {
          const cost=BigInt(e.qty)*BigInt(e.price)+BigInt(e.fee);
          if(e.settle===date) cash-=cost;
          else pending.set(e.settle,(pending.get(e.settle)??0n)-cost);
          fees+=BigInt(e.fee);
          book.push({asset:e.asset,id:e.lot,acquired:date,qty:BigInt(e.qty),basis:cost});break;
        }
        case 'sell': {
          const proceeds=BigInt(e.qty)*BigInt(e.price)-BigInt(e.fee);
          fees+=BigInt(e.fee);pending.set(e.settle,(pending.get(e.settle)??0n)+proceeds);
          const candidates=book.filter(l=>l.asset===e.asset && l.qty>0n);
          candidates.sort((a,b)=>{
            const diff=b.basis*a.qty-a.basis*b.qty;
            if(method==='HIFO' && diff!==0n) return diff>0n?1:-1;
            return (method==='LIFO'?-1:1)*a.acquired.localeCompare(b.acquired);
          });
          const plan: [string,bigint][]=[];
          let left=BigInt(e.qty);
          if(method==='SPECIFIC') for(const [id,q] of e.specific) plan.push([id,BigInt(q)]);
          else for(const l of candidates) {
            if(!left) break;
            const q=l.qty<left?l.qty:left;plan.push([l.id,q]);left-=q;
          }
          let total=0n;
          for(const [id,q] of plan) {
            const l=candidates.find(l=>l.id===id);
            if(!l||q>l.qty) throw Error('Invalid lot election');
            const basis=round(l.basis*q,l.qty), net=proceeds*q/BigInt(e.qty);
            if(net*BigInt(e.qty)!==proceeds*q) throw Error('Fixture requires divisible net proceeds');
            l.qty-=q;l.basis-=basis;total+=q;realized+=net-basis;
            disposals.push({...key,lot:id,quantity:String(q),net_proceeds_cents:String(net),basis_cents:String(basis),realized_cents:String(net-basis)});
          }
          if(total!==BigInt(e.qty)) throw Error('Unfilled disposal');
          break;
        }
      }
    }
    let mv=0n,basis=0n,receivable=0n,payable=0n;
    for(const v of pending.values()) {if(v>0n)receivable+=v;else payable-=v;}
    for(const i of instruments) {
      let q=0n,b=0n;
      for(const l of book.filter(l=>l.asset===i.id && l.qty>0n)) {
        q+=l.qty;b+=l.basis;
        lots.push({...key,asset:i.id,lot:l.id,acquired:l.acquired,quantity:String(l.qty),remaining_basis_cents:String(l.basis)});
      }
      const market=round(q*BigInt(p[i.id as 'EQ'|'FUND'|'BOND']),BigInt(i.price_per_quantity));
      mv+=market;basis+=b;
      holdings.push({...key,asset:i.id,quantity:String(q),clean_value_cents:String(market),basis_cents:String(b)});
    }
    const accrued=n===90?0n:round(30000n*BigInt(92+n),182n);
    const booked=cash+receivable-payable, clean=booked+mv, nav=clean+div+fundDiv+accrued;
    const income=dividendsPaid+fundPaid+couponsPaid+div+fundDiv+accrued-15165n;
    const start=previous+flow;
    num*=nav;den*=start;const g=gcd(num,den);num/=g;den/=g;
    daily.push({...key,settled_cash_cents:String(cash),trade_receivable_cents:String(receivable),trade_payable_cents:String(payable),trade_date_cash_cents:String(booked),external_flow_cents:String(flow),dividend_receivable_cents:String(div),fund_distribution_receivable_cents:String(fundDiv),fund_distributions_paid_to_date_cents:String(fundPaid),bond_accrued_cents:String(accrued),income_paid_today_cents:String(paid),dividends_paid_to_date_cents:String(dividendsPaid),coupons_paid_to_date_cents:String(couponsPaid),income_earned_today_cents:String(income-prevIncome),income_earned_to_date_cents:String(income),clean_position_value_cents:String(mv),remaining_basis_cents:String(basis),fees_to_date_cents:String(fees),realized_to_date_cents:String(realized),unrealized_cents:String(mv-basis),nav_ex_accrual_cents:String(clean),nav_including_accrual_cents:String(nav),daily_twr:rate(nav,start),linked_twr:rate(num,den)});
    previous=nav;prevIncome=income;
  }
}
csv('daily.csv',daily);csv('holdings.csv',holdings);csv('lots.csv',lots);csv('disposals.csv',disposals);
save('expected.json',JSON.stringify({daily,holdings,lots,disposals})+'\n');
const sourceHash=createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
save('manifest.json',json({version:'book-v01',provenance:'Synthetic inputs and independently generated synthetic expectations. No external custodian evidence.',methods,days:90,daily_rows:daily.length,holdings_rows:holdings.length,lot_rows:lots.length,disposal_rows:disposals.length,generator_sha256:sourceHash,limitations:['USD only','Long-only integer quantities','Single fixed-rate bond held at par original basis','Scripted settlement dates and calendar-day marks','No withholding or tax liability computation','No independent external valuation or production comparison'],sha256:{...hashes}}));
