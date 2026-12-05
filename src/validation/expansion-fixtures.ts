import type { AccountingEvent, Instrument } from '../core/types.js';
import type { EngineOptions } from '../core/engine.js';

/** Literal financial witnesses authored independently of the production engine.
 * No production arithmetic, valuation or report function creates expectations. */
export interface ExpansionFixture {
  id:string; instruments:Instrument[]; events:AccountingEvent[]; asOf:string; prices:Record<string,string>;
  options?:EngineOptions;
  expected: { accounting:Record<string,string>; lots:{instrumentId:string;lotId:string;quantity:string;cost:string}[]; holdings:Record<string,string>; disposals?:number };
}
const event=(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:'P',type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...terms});
const trade=(id:string,instrumentId:string,quantity:string,price:string,date='2025-01-01'):AccountingEvent[]=>[
  event(id,'BUY',date,{instrumentId,quantity,price,settlementDate:date}),event(id+'-settle','SETTLE',date,{tradeId:id}),
];
const fund:Instrument={id:'F',assetClass:'fund',name:'Fund fixture',currency:'USD'};
const fundBase=[event('deposit','DEPOSIT','2025-01-01',{amount:'100'}),...trade('A','F','2','1'),...trade('B','F','3','8'),
  event('declaration','FUND_DISTRIBUTION','2025-01-03',{instrumentId:'F',ordinaryPerShare:'1',capitalGainPerShare:'0.5',returnOfCapitalPerShare:'2',payDate:'2025-01-05'})];
const payment=(reinvest=false)=>event('payment','FUND_DISTRIBUTION_PAYMENT','2025-01-05',{instrumentId:'F',declarationId:'declaration',confirmedGrossAmount:'17.5',election:reinvest?{kind:'REINVEST',price:'5',sharesIssued:'3.49'}:{kind:'CASH'}});
const common={receivable:'0',payable:'0',accruedIncome:'0',fees:'0'};
const debt:Instrument={id:'D',assetClass:'discount-debt',name:'Discount fixture',currency:'USD',faceValue:'100',issueDate:'2025-01-01',maturityDate:'2025-01-11',accretionMethod:'STRAIGHT_LINE'};
const debtBase=[event('deposit','DEPOSIT','2025-01-01',{amount:'1000'}),...trade('D1','D','2','90')];
const equity=(id:string):Instrument=>({id,assetClass:'equity',name:id,currency:'USD'});
const corporate=[event('deposit','DEPOSIT','2025-01-01',{amount:'1000'}),...trade('A','E','2','10'),...trade('B','E','3','20'),
  event('split','EQUITY_SPLIT','2025-01-02',{instrumentId:'E',ratio:'2'}),
  event('spinoff','EQUITY_SPINOFF','2025-01-03',{instrumentId:'E',targetInstrumentId:'S',ratio:'0.5',basisFraction:'0.25'}),
  event('merger','EQUITY_MERGER','2025-01-04',{instrumentId:'E',targetInstrumentId:'M',ratio:'0.5'})];
const future:Instrument={id:'X',assetClass:'future',name:'Cash settled',currency:'USD',multiplier:'10',expiryDate:'2025-02-01'};
const futures=(side:'LONG'|'SHORT'):AccountingEvent[]=>[event('deposit','DEPOSIT','2025-01-01',{amount:'1000'}),event('opening','FUTURES_OPEN','2025-01-01',{instrumentId:'X',quantity:'2',price:'100',side}),event('margin','FUTURES_MARGIN','2025-01-02',{instrumentId:'X',amount:'100',direction:'POST'}),event('mark','FUTURES_MARK','2025-01-03',{instrumentId:'X',price:'103'})];

export const expansionFixtures:readonly ExpansionFixture[]=[
  {id:'fund-entitlement',instruments:[fund],events:fundBase,asOf:'2025-01-03',prices:{F:'5'},expected:{accounting:{...common,cash:'74',receivable:'17.5',marketValue:'25',costBasis:'18',unrealizedPnl:'7',realizedPnl:'2',income:'7.5',nav:'116.5'},lots:[{instrumentId:'F',lotId:'A',quantity:'2',cost:'0'},{instrumentId:'F',lotId:'B',quantity:'3',cost:'18'}],holdings:{F:'5'}}},
  {id:'fund-cash-payment',instruments:[fund],events:[...fundBase,payment()],asOf:'2025-01-05',prices:{F:'5'},expected:{accounting:{...common,cash:'91.5',marketValue:'25',costBasis:'18',unrealizedPnl:'7',realizedPnl:'2',income:'7.5',nav:'116.5'},lots:[{instrumentId:'F',lotId:'A',quantity:'2',cost:'0'},{instrumentId:'F',lotId:'B',quantity:'3',cost:'18'}],holdings:{F:'5'}}},
  {id:'fund-reinvestment-residual',instruments:[fund],events:[...fundBase,payment(true)],asOf:'2025-01-05',prices:{F:'5'},expected:{accounting:{...common,cash:'74.05',marketValue:'42.45',costBasis:'35.45',unrealizedPnl:'7',realizedPnl:'2',income:'7.5',nav:'116.5'},lots:[{instrumentId:'F',lotId:'A',quantity:'2',cost:'0'},{instrumentId:'F',lotId:'B',quantity:'3',cost:'18'},{instrumentId:'F',lotId:'payment',quantity:'3.49',cost:'17.45'}],holdings:{F:'8.49'}}},
  {id:'fund-pooled-entitlement',instruments:[fund],events:fundBase,options:{pooledAverageCostBooks:{P:['F']}},asOf:'2025-01-03',prices:{F:'5'},expected:{accounting:{...common,cash:'74',receivable:'17.5',marketValue:'25',costBasis:'16',unrealizedPnl:'9',realizedPnl:'0',income:'7.5',nav:'116.5'},lots:[{instrumentId:'F',lotId:'A',quantity:'2',cost:'6.4'},{instrumentId:'F',lotId:'B',quantity:'3',cost:'9.6'}],holdings:{F:'5'}}},
  {id:'discount-halfway',instruments:[debt],events:[...debtBase,event('accrete','DISCOUNT_ACCRETION','2025-01-06',{instrumentId:'D'})],asOf:'2025-01-06',prices:{D:'97'},expected:{accounting:{...common,cash:'820',marketValue:'194',costBasis:'190',unrealizedPnl:'4',realizedPnl:'0',income:'10',nav:'1014'},lots:[{instrumentId:'D',lotId:'D1',quantity:'2',cost:'190'}],holdings:{D:'2'}}},
  {id:'discount-maturity',instruments:[debt],events:[...debtBase,event('accrete','DISCOUNT_ACCRETION','2025-01-06',{instrumentId:'D'}),event('redeem','DISCOUNT_MATURITY','2025-01-11',{instrumentId:'D'})],asOf:'2025-01-11',prices:{},expected:{accounting:{...common,cash:'1020',marketValue:'0',costBasis:'0',unrealizedPnl:'0',realizedPnl:'0',income:'20',nav:'1020'},lots:[],holdings:{},disposals:1}},
  {id:'discount-effective-interest',instruments:[{...debt,accretionMethod:'EFFECTIVE_INTEREST'}],events:[event('deposit','DEPOSIT','2025-01-01',{amount:'1000'}),...trade('D1','D','1','81'),event('accrete','DISCOUNT_ACCRETION','2025-01-06',{instrumentId:'D'})],asOf:'2025-01-06',prices:{D:'92'},expected:{accounting:{...common,cash:'919',marketValue:'92',costBasis:'90',unrealizedPnl:'2',realizedPnl:'0',income:'9',nav:'1011'},lots:[{instrumentId:'D',lotId:'D1',quantity:'1',cost:'90'}],holdings:{D:'1'}}},
  {id:'split-spinoff-merger',instruments:[equity('E'),equity('S'),equity('M')],events:corporate,asOf:'2025-01-04',prices:{S:'5',M:'20'},expected:{accounting:{...common,cash:'920',marketValue:'125',costBasis:'80',unrealizedPnl:'45',realizedPnl:'0',income:'0',nav:'1045'},lots:[{instrumentId:'S',lotId:'["spinoff","A"]',quantity:'2',cost:'5'},{instrumentId:'S',lotId:'["spinoff","B"]',quantity:'3',cost:'15'},{instrumentId:'M',lotId:'["merger","A"]',quantity:'2',cost:'15'},{instrumentId:'M',lotId:'["merger","B"]',quantity:'3',cost:'45'}],holdings:{S:'5',M:'5'}}},
  {id:'future-long-mark',instruments:[future],events:futures('LONG'),asOf:'2025-01-03',prices:{X:'105'},expected:{accounting:{...common,cash:'960',collateral:'100',marketValue:'40',costBasis:'0',unrealizedPnl:'40',realizedPnl:'60',income:'0',nav:'1100'},lots:[],holdings:{X:'2'}}},
  {id:'future-short-mark',instruments:[future],events:futures('SHORT'),asOf:'2025-01-03',prices:{X:'99'},expected:{accounting:{...common,cash:'840',collateral:'100',marketValue:'80',costBasis:'0',unrealizedPnl:'80',realizedPnl:'-60',income:'0',nav:'1020'},lots:[],holdings:{X:'-2'}}},
  {id:'future-close-release',instruments:[future],events:[...futures('LONG'),event('close','FUTURES_CLOSE','2025-01-04',{instrumentId:'X',price:'105'}),event('release','FUTURES_MARGIN','2025-01-05',{instrumentId:'X',direction:'RELEASE',amount:'100'})],asOf:'2025-01-05',prices:{},expected:{accounting:{...common,cash:'1100',collateral:'0',marketValue:'0',costBasis:'0',unrealizedPnl:'0',realizedPnl:'100',income:'0',nav:'1100'},lots:[],holdings:{},disposals:1}},
];

export function getExpansionFixtures():ExpansionFixture[]{return structuredClone([...expansionFixtures])}
