import type {AccountingEvent,Instrument} from '../core/types.js';
import type {ExpansionFixture} from './expansion-fixtures.js';
// Independently calculated witnesses from docs/asset-proposals/next-batch.md.
// This module imports no implementation or arithmetic code.
const e=(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>={}):AccountingEvent=>({id,portfolioId:'P',type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...terms});
const deposit=(amount:string)=>e('deposit','DEPOSIT','2025-01-01',{amount});
const instrument=(id:string,assetClass:Instrument['assetClass'],terms:Partial<Instrument>={}):Instrument=>({id,name:id,assetClass,currency:'USD',...terms});
const base={receivable:'0',payable:'0',marketValue:'0',costBasis:'0',accruedIncome:'0',unrealizedPnl:'0',realizedPnl:'0',income:'0',fees:'0'};
const expected=(amounts:Record<string,string>,holdings:Record<string,string>={},lots:ExpansionFixture['expected']['lots']=[]):ExpansionFixture['expected']=>({accounting:{...base,...amounts},holdings,lots});
const foreign=[e('eur1','DEPOSIT','2025-01-01',{currency:'EUR',fxRate:'1.2',amount:'100'}),e('eur2','DEPOSIT','2025-01-02',{currency:'EUR',fxRate:'1.5',amount:'50'})];
const spot=e('spot','FX_SPOT','2025-01-03',{payCurrency:'EUR',payAmount:'60',receiveCurrency:'USD',receiveAmount:'84',fxRates:{EUR:'1.4'}});
const withdrawal=e('withdraw','WITHDRAWAL','2025-01-04',{currency:'EUR',fxRate:'1.5',amount:'30'});
const cross=e('cross','FX_SPOT','2025-01-05',{payCurrency:'EUR',payAmount:'12',receiveCurrency:'GBP',receiveAmount:'10',fxRates:{EUR:'1.5',GBP:'1.8'}});
const forward=instrument('F','fx-forward',{issueDate:'2025-01-01',maturityDate:'2025-03-15',payCurrency:'USD',payAmount:'120',receiveCurrency:'EUR',receiveAmount:'100'});
const forwardOpen=[deposit('1000'),e('open','FORWARD_OPEN','2025-01-01',{instrumentId:'F'})];
const frn=instrument('N','floating-rate-note',{issueDate:'2025-01-01',maturityDate:'2025-10-20',paymentDates:['2025-05-27','2025-10-20'],faceValue:'100',spread:'0.01'});
const frnOpen=[deposit('2000'),e('subscribe','FRN_SUBSCRIBE','2025-01-01',{instrumentId:'N',quantity:'10'}),e('fix1','FRN_FIX','2025-01-01',{instrumentId:'N',benchmarkRate:'0.04'})];
const frnFinal=[...frnOpen,e('coupon1','FRN_COUPON','2025-05-27',{instrumentId:'N',amount:'20'}),e('fix2','FRN_FIX','2025-05-27',{instrumentId:'N',benchmarkRate:'0.06'}),e('coupon2','FRN_COUPON','2025-10-20',{instrumentId:'N',amount:'28'}),e('redeem','FRN_REDEEM','2025-10-20',{instrumentId:'N'})];
const option=(optionType:'CALL'|'PUT')=>instrument('O','listed-option',{expiryDate:'2025-03-15',optionType,strike:'50',multiplier:'100'});
const optionOpen=[deposit('2000'),e('open','OPTION_OPEN','2025-01-01',{instrumentId:'O',quantity:'2',price:'4'})];
const equity=instrument('E','equity');
const repo=(repoSide:'BORROW'|'LEND')=>instrument('R','repo',{issueDate:'2025-01-01',maturityDate:'2025-05-27',repoSide,principal:'1000',fixedRate:'0.05',collateralInstrumentId:'E',collateralQuantity:'10'});
const borrower=[deposit('1200'),e('buy','BUY','2025-01-01',{instrumentId:'E',quantity:'12',price:'100',settlementDate:'2025-01-01'}),e('settle','SETTLE','2025-01-01',{tradeId:'buy'}),e('open','REPO_OPEN','2025-01-01',{instrumentId:'R'})];
const lender=[deposit('1200'),e('open','REPO_OPEN','2025-01-01',{instrumentId:'R'})];
const swap=instrument('S','swap',{issueDate:'2025-01-01',maturityDate:'2025-10-20',paymentDates:['2025-05-27','2025-10-20'],notional:'1000000',fixedRate:'0.05',swapSide:'PAY_FIXED'});
const swapOpen=[deposit('1000'),e('open','SWAP_OPEN','2025-01-01',{instrumentId:'S'}),e('fix1','SWAP_FIX','2025-01-01',{instrumentId:'S',benchmarkRate:'0.06'})];
const swapFinal=[...swapOpen,e('pay1','SWAP_PAY','2025-05-27',{instrumentId:'S',amount:'4000'}),e('fix2','SWAP_FIX','2025-05-27',{instrumentId:'S',benchmarkRate:'0.03'}),e('fund','DEPOSIT','2025-10-19',{amount:'3000'}),e('pay2','SWAP_PAY','2025-10-20',{instrumentId:'S',amount:'-8000'}),e('close','SWAP_SETTLE','2025-10-20',{instrumentId:'S'})];

export const termFixtures:readonly ExpansionFixture[]=[
  {id:'fx-funding',instruments:[],events:foreign,asOf:'2025-01-02',prices:{'FX:EUR':'1.4'},expected:expected({cash:'210',baseCash:'0',foreignCashValue:'210',foreignCashBasis:'195',unrealizedPnl:'15',nav:'210'})},
  {id:'fx-spot',instruments:[],events:[...foreign,spot],asOf:'2025-01-03',prices:{'FX:EUR':'1.4'},expected:expected({cash:'210',baseCash:'84',foreignCashValue:'126',foreignCashBasis:'117',realizedPnl:'6',unrealizedPnl:'9',nav:'210'})},
  {id:'fx-withdrawal',instruments:[],events:[...foreign,spot,withdrawal],asOf:'2025-01-04',prices:{'FX:EUR':'1.5'},expected:expected({cash:'174',baseCash:'84',foreignCashValue:'90',foreignCashBasis:'78',realizedPnl:'12',unrealizedPnl:'12',nav:'174'})},
  {id:'fx-cross',instruments:[],events:[...foreign,spot,withdrawal,cross],asOf:'2025-01-05',prices:{'FX:EUR':'1.5','FX:GBP':'1.8'},expected:expected({cash:'174',baseCash:'84',foreignCashValue:'90',foreignCashBasis:'80.4',realizedPnl:'14.4',unrealizedPnl:'9.6',nav:'174'})},
  {id:'forward-negative-mark',instruments:[forward],events:forwardOpen,asOf:'2025-02-01',prices:{F:'-7'},expected:expected({cash:'1000',marketValue:'-7',unrealizedPnl:'-7',nav:'993'},{F:'1'})},
  {id:'forward-delivery',instruments:[forward],events:[...forwardOpen,e('deliver','FORWARD_DELIVER','2025-03-15',{instrumentId:'F',fxRates:{EUR:'1.3'}})],asOf:'2025-03-16',prices:{'FX:EUR':'1.25',F:'999999'},expected:expected({cash:'1005',baseCash:'880',foreignCashValue:'125',foreignCashBasis:'130',unrealizedPnl:'-5',realizedPnl:'10',nav:'1005'})},
  {id:'frn-accrual',instruments:[frn],events:frnOpen,asOf:'2025-03-15',prices:{N:'98'},expected:expected({cash:'1000',marketValue:'980',costBasis:'1000',accruedIncome:'10',unrealizedPnl:'-20',nav:'1990'},{N:'10'},[{instrumentId:'N',lotId:'subscribe',quantity:'10',cost:'1000'}])},
  {id:'frn-redemption',instruments:[frn],events:frnFinal,asOf:'2025-10-20',prices:{},expected:{...expected({cash:'2048',income:'48',nav:'2048'}),disposals:1}},
  {id:'option-mark',instruments:[option('CALL')],events:optionOpen,asOf:'2025-02-01',prices:{O:'5.5'},expected:expected({cash:'1200',marketValue:'1100',costBasis:'800',unrealizedPnl:'300',nav:'2300'},{O:'2'},[{instrumentId:'O',lotId:'open',quantity:'2',cost:'800'}])},
  ...([{kind:'CALL',print:'57',gain:'600',cash:'2600'},{kind:'CALL',print:'47',gain:'-800',cash:'1200'},{kind:'PUT',print:'47',gain:'-200',cash:'1800'}] as const).map(x=>({id:'option-expiry-'+x.kind+'-'+x.print,instruments:[option(x.kind)],events:[...optionOpen,e('expire','OPTION_EXPIRE','2025-03-15',{instrumentId:'O',underlyingPrice:x.print})],asOf:'2025-03-15',prices:{},expected:{...expected({cash:x.cash,realizedPnl:x.gain,nav:x.cash}),disposals:1}})),
  {id:'repo-borrow-accrual',instruments:[equity,repo('BORROW')],events:borrower,asOf:'2025-03-15',prices:{E:'100'},expected:expected({cash:'1000',marketValue:'200',costBasis:'200',accruedIncome:'-10',nav:'1190'},{E:'12',R:'1'},[{instrumentId:'E',lotId:'buy',quantity:'12',cost:'1200'}])},
  {id:'repo-borrow-close',instruments:[equity,repo('BORROW')],events:[...borrower,e('fund','DEPOSIT','2025-05-26',{amount:'20'}),e('close','REPO_CLOSE','2025-05-27',{instrumentId:'R',amount:'1020'})],asOf:'2025-05-27',prices:{E:'100'},expected:expected({cash:'0',marketValue:'1200',costBasis:'1200',income:'-20',nav:'1200'},{E:'12'},[{instrumentId:'E',lotId:'buy',quantity:'12',cost:'1200'}])},
  {id:'repo-lend-accrual',instruments:[equity,repo('LEND')],events:lender,asOf:'2025-03-15',prices:{},expected:expected({cash:'200',marketValue:'1000',costBasis:'1000',accruedIncome:'10',nav:'1210'},{R:'1'})},
  {id:'repo-lend-close',instruments:[equity,repo('LEND')],events:[...lender,e('close','REPO_CLOSE','2025-05-27',{instrumentId:'R',amount:'1020'})],asOf:'2025-05-27',prices:{},expected:expected({cash:'1220',income:'20',nav:'1220'})},
  {id:'swap-clean-mark-and-accrual',instruments:[swap],events:swapOpen,asOf:'2025-03-15',prices:{S:'-500'},expected:expected({cash:'1000',marketValue:'-500',accruedIncome:'2000',unrealizedPnl:'-500',nav:'2500'},{S:'1'})},
  {id:'swap-final-settlement',instruments:[swap],events:swapFinal,asOf:'2025-10-20',prices:{},expected:expected({cash:'0',income:'-4000',nav:'0'})},
];
export function getTermFixtures():ExpansionFixture[]{return structuredClone([...termFixtures])}
