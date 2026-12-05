#!/usr/bin/env python3
"""Normalize frozen public examples; no portfolio-engine imports or invented history.

PDF observations below are reviewed transcriptions with page locators. HTML lots
are parsed directly. Source files are hash-checked before output is regenerated.
"""
from pathlib import Path
from html.parser import HTMLParser
from html import unescape
from decimal import Decimal
import hashlib
import json
import re

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


def observation(id, field, value, locator, **extra):
    return dict(id=id, field=field, value=value, sourceLocator=locator,
                classification='externally-reported', **extra)


def pdfobs(id, field, value, page, **extra):
    return observation(id, field, value, f'PDF page {page} (1-based)', **extra)


class TableRows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows, self.row, self.cell = [], None, None

    def handle_starttag(self, tag, attrs):
        if tag == 'tr': self.row = []
        elif tag in ['td', 'th'] and self.row is not None: self.cell = []

    def handle_endtag(self, tag):
        if tag in ['td', 'th'] and self.cell is not None:
            self.row.append(' '.join(''.join(self.cell).split()))
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None

    def handle_data(self, text):
        if self.cell is not None: self.cell.append(text)


def simple_text(file):
    return re.sub(r'\s+', ' ', unescape(re.sub('<[^>]*>', ' ', file.read_text(errors='replace'))))


sources = json.loads((HERE / 'downloads.json').read_text())
for source in sources:
    assert hashlib.sha256((ROOT / source['file']).read_bytes()).hexdigest() == source['sha256'], source['id']

books = []
rows = []
for symbol, quantity, basis, start, end, price in [
    ('FTR', '153', '1135.39', '1257.66', '1265.31', '8.270'),
    ('TBF', '100', '4107.59', '4432.00', '4323.00', '43.230'),
    ('SPY', '80', '9476.75', '10607.20', '10914.40', '136.430'),
    ('JNK', '138', '5581.60', '5590.38', '5644.20', '40.900')]:
    assert Decimal(quantity) * Decimal(price) == Decimal(end)
    for field, value, date in [('quantity', quantity, '2011-04-30'), ('costBasis', basis, '2011-04-30'),
                               ('marketValue', start, '2011-04-01'), ('marketValue', end, '2011-04-30'),
                               ('price', price, '2011-04-30')]:
        rows.append(pdfobs(f'{symbol}-{field}-{date}', field, value, 5, symbol=symbol,
                           date=date, unit='shares' if field == 'quantity' else 'USD'))
for id, field, value, date, page in [
    ('opening-nav', 'nav', '22260.54', '2011-04-01', 5),
    ('closing-nav', 'nav', '22599.42', '2011-04-30', 5),
    ('opening-cash', 'cashEquivalentBalance', '373.30', '2011-04-01', 6),
    ('cash-0411', 'cashEquivalentBalance', '408.24', '2011-04-11', 6),
    ('cash-0429', 'cashEquivalentBalance', '452.51', '2011-04-29', 6),
    ('closing-cash', 'cashEquivalentBalance', '452.51', '2011-04-30', 6),
    ('income-period', 'income', '79.21', '2011-04-30', 5),
    ('value-change', 'changeInInvestmentValue', '338.88', '2011-04-30', 5)]:
    rows.append(pdfobs(id, field, value, page, date=date, unit='USD'))
books.append(dict(
    id='fidelity-ira-201104', label='Broker-published sample traditional IRA, April 2011',
    sourceId='fidelity-legacy', periodStart='2011-04-01', periodEnd='2011-04-30', currency='USD',
    observations=rows,
    transactions=[dict(id='ira-jnk-dividend', type='cash-distribution', date='2011-04-11', symbol='JNK',
                       amount='34.94', unit='USD', sourceLocator='PDF page 6, Investment Activity / Daily Additions', classification='externally-reported'),
                  dict(id='ira-spy-dividend', type='cash-distribution', date='2011-04-29', symbol='SPY',
                       amount='44.27', unit='USD', sourceLocator='PDF page 6, Investment Activity / Daily Additions', classification='externally-reported')],
    scope=['Source-published aggregate holding quantities, printed basis, monthly NAV endpoints, income and cash-sweep balances.',
           'FDRXX is a cash-sweep investment fund; treating its value as engine cash is an explicit adapter abstraction.',
           'ETFs appear under stocks in the source; adapter classification must be disclosed.',
           'Official sample statement, not evidence of actual institutional trading activity.'],
    missingFields=['Individual acquisition lots/identifiers/dates', 'Pre-period acquisition transactions and fees',
                   'Daily security prices and NAV', 'Ex-date distribution entitlements', 'Published investment returns']))

rows = []
for symbol, quantity, basis, start, end, price in [
    ('T','9',None,'275.49','280.08','31.120'), ('ALU','9',None,'52.29','58.86','6.540'),
    ('CMCSA','28',None,'692.16','733.88','26.210'), ('LSI','2',None,'13.60','14.66','7.330'),
    ('NCR','4',None,'75.36','79.24','19.810'), ('SE','800','18441.29','21744.00','23232.00','29.040'),
    ('TDC','4',None,'202.80','223.68','55.920'), ('YUM','60',None,'3082.80','3218.40','53.640'),
    ('PBT','575','11177.67','12546.50','12650.00','22.000')]:
    page = 3 if symbol == 'PBT' else 2
    assert Decimal(quantity) * Decimal(price) == Decimal(end)
    values = [('quantity',quantity,'2011-04-30'),('price',price,'2011-04-30'),
              ('marketValue',start,'2011-04-01'),('marketValue',end,'2011-04-30')]
    if basis is not None: values.append(('costBasis',basis,'2011-04-30'))
    for field, value, date in values:
        rows.append(pdfobs(f'{symbol}-{field}-{date}',field,value,page,symbol=symbol,date=date,
                           unit='shares' if field=='quantity' else 'USD'))
for date, balance, page in [('2011-04-01','1165.83',3),('2011-04-01','1168.85',4),
                           ('2011-04-08','1171.81',4),('2011-04-14','1249.64',4),
                           ('2011-04-15','1252.45',5),('2011-04-25','1256.20',5),
                           ('2011-04-27','1259.35',5),('2011-04-29','1260.84',5),
                           ('2011-04-30','1260.84',3)]:
    timing='opening' if balance=='1165.83' else 'closing'
    rows.append(pdfobs(f'cash-{date}-{timing}', 'cashEquivalentBalance', balance, page, date=date, timing=timing, unit='USD'))
for id,field,value,date in [('opening-nav','nav','39850.83','2011-04-01'),('closing-nav','nav','41751.64','2011-04-30'),
                           ('income-period','income','95.01','2011-04-30'),('value-change','changeInInvestmentValue','1900.81','2011-04-30')]:
    rows.append(pdfobs(id,field,value,2,date=date,unit='USD'))
transactions=[]
for date,symbol,kind,amount,page in [
    ('2011-04-01','649842CD1','municipal-interest','3.02',3),('2011-04-08','649842CD1','municipal-interest','2.96',4),
    ('2011-04-14','PBT','royalty-payment','77.83',4),('2011-04-15','649842CD1','municipal-interest','2.81',4),
    ('2011-04-22','649842CD1','municipal-interest','3.75',4),('2011-04-27','CMCSA','cash-distribution','3.15',4),
    ('2011-04-29','FNYXX','cash-distribution','0.01',4),('2011-04-29','649842CD1','municipal-interest','1.48',4)]:
    transactions.append(dict(id=f'{symbol}-{date}-{kind}',type=kind,date=date,symbol=symbol,amount=amount,unit='USD',
                             sourceLocator=f'PDF page {page}, Investment Activity',classification='externally-reported'))
books.append(dict(id='fidelity-taxable-201104',label='Broker-published taxable sample, April 2011',sourceId='fidelity-legacy',
                  periodStart='2011-04-01',periodEnd='2011-04-30',currency='USD',observations=rows,transactions=transactions,
                  scope=['Priced holdings and cash-sweep values only; reported NAV explicitly excludes an unpriced municipal security.',
                         'FNYXX cash-sweep value is a fund holding, not a bank cash balance.',
                         'Interest is externally printed cash income; rate-reset/accrual economics are not reconstructed.'],
                  unpricedHoldings=[dict(symbol='649842CD1',quantity='25000',costBasis='25000.00',sourceLocator='PDF page 2, Bonds',classification='externally-reported',marketValue=None)],
                  sourceIssues=['The3.75 municipal-interest transaction is dated April22 in Investment Activity but April25 in Daily Additions. Preserve both; do not silently choose one as an engine effective date.'],
                  missingFields=['Seven equity cost bases printed unknown','All acquisition-lot identities/dates','Market value of municipal holding',
                                 'Daily security prices/NAV','Published investment returns','Complete callable floating-municipal terms']))

parser=TableRows();parser.feed((HERE/'raw/ibkr-individual-20101027.html').read_text(errors='replace'))
positions=[r for r in parser.rows if len(r)==11 and r[0] in ['STEM','ZLCS'] and r[1]=='-']
lotrows=[r for r in parser.rows if len(r)==11 and r[0] in ['STEM','ZLCS'] and re.match(r'2010-\d\d-\d\d,',r[1])]
assert len(positions)==2 and len(lotrows)==7
rows=[];lots=[]
for r in positions:
    symbol=r[0]
    for index,field,unit in [(2,'quantity','shares'),(4,'unitCost','USD/share'),(5,'costBasis','USD'),(6,'price','USD/share'),(7,'marketValue','USD'),(8,'unrealizedPnl','USD')]:
        rows.append(observation(f'{symbol}-{field}',field,r[index].replace(',',''),'HTML Long Open Positions, summary row '+symbol,symbol=symbol,date='2010-10-27',unit=unit))
for i,r in enumerate(lotrows):
    lotkey=f'{r[0]}-printed-row-{i+1}'
    lot=dict(id=lotkey,symbol=r[0],acquiredAt=r[1].replace(', ','T'),quantity=r[2].replace(',',''),unitCost=r[4],costBasis=r[5].replace(',',''),price=r[6],marketValue=r[7].replace(',',''),unrealizedPnl=r[8],
             sourceLocator=f'HTML Long Open Positions / {r[0]}, opening timestamp {r[1]}, quantity {r[2]}',classification='externally-reported',identifierScope='local row locator; source provides no unique broker lot ID')
    lots.append(lot)
    for field in ['quantity','unitCost','costBasis','marketValue','unrealizedPnl']:
        rows.append(observation(f'{lotkey}-{field}',field,lot[field],lot['sourceLocator'],lotId=lotkey,symbol=r[0],date='2010-10-27',unit='shares' if field=='quantity' else 'USD'))
books.append(dict(id='ibkr-long-lots-20101027',label='IBKR public sample: long-stock lot subset',sourceId='ibkr-individual-20101027',asOf='2010-10-27',currency='USD',observations=rows,lots=lots,
                  scope=['Only long STEM/ZLCS positions; whole account also contains unsupported short stocks and negative foreign cash.',
                         'Printed broker unit costs include cost-basis convention/fees; reconstructing opening basis is not validation of the engine fee-expensing convention.',
                         'Use source unit costs at their printed precision and compare monetary outputs to the independently printed cents within half-cent rounding.'],
                  sourceIssues=['Printed STEM lot costs sum1949.21 but printed position basis is1949.20. Multiplying quantities by printed6-decimal unit costs sums1949.2036, which rounds to1949.20. Do not force rounded line items to sum exactly.'],
                  missingFields=['Long-subset cash balance/NAV/return','Unique broker lot IDs','Historical source trade fees for most opening lots','Source unrounded cost precision','Full supported account history']))

navrow=next(r for r in parser.rows if len(r)==6 and r[0]=='Total')
cashrow=next(r for r in parser.rows if len(r)==6 and r[0]=='Cash')
stockrow=next(r for r in parser.rows if len(r)==6 and r[0]=='Stock')
interestrow=next(r for r in parser.rows if len(r)==6 and r[0]=='Interest Accruals')
twrrow=next(r for r in parser.rows if r and r[0]=='Time Weighted Rate of Return')
rows=[]
for id,field,value,date,unit in [
    ('opening-nav','nav',navrow[4],'2010-10-26','USD'),('closing-nav','nav',navrow[1],'2010-10-27','USD'),
    ('opening-cash','cash',cashrow[4],'2010-10-26','USD'),('closing-cash','cash',cashrow[1],'2010-10-27','USD'),
    ('stock-value','marketValue',stockrow[1],'2010-10-27','USD'),('interest-accrual','accruedIncome',interestrow[1],'2010-10-27','USD'),
    ('daily-twr','timeWeightedReturn',twrrow[1].replace('%',''),'2010-10-27','percent')]:
    rows.append(observation(id,field,value.replace(',',''),'HTML NAV In Base Currency / Mark-to-Market Performance Summary',date=date,unit=unit))
books.append(dict(id='ibkr-whole-account-envelope-20101027',label='IBKR sample whole-account envelope: unsupported full-book scope',sourceId='ibkr-individual-20101027',
                  periodStart='2010-10-26',periodEnd='2010-10-27',currency='USD',observations=rows,
                  scope=['Externally printed total NAV, cash, stock value, accrued interest and daily TWR.',
                         'The full book contains short stocks and negative foreign cash; reproducing a long slice does not reconcile this whole-book envelope.',
                         'A separate return-kernel check may compare supplied NAV endpoints to the rounded published daily TWR, with the zero-external-flow assumption explicitly disclosed.',
                         'Return is printed to0.01percentagepoint; compare to its print interval, not exact unrounded equality.'],
                  missingFields=['Supported reconstruction of whole-account shorts/borrowing/accruals','Separately printed explicit zero external-flow field','Full pre-period transaction history']))

rows=[]
for symbol,field,value,unit in [('IBM','quantity','50','shares'),('KD','quantity','10','shares'),('IBM','openingCostBasis','5500.00','USD'),
                               ('IBM','price','120.85','USD/share'),('KD','price','26.38','USD/share'),('IBM','marketValue','6042.50','USD'),
                               ('KD','marketValue','263.80','USD'),('IBM','basisFraction','0.958','fraction'),('KD','basisFraction','0.042','fraction'),
                               ('IBM','costBasis','5269.00','USD'),('KD','costBasis','231.00','USD')]:
    rows.append(pdfobs(f'{symbol}-{field}',field,value,5,symbol=symbol,date='2021-11-04',unit=unit))
books.append(dict(id='ibm-kyndryl-spinoff-example',label='Issuer-published illustrative spin-off basis allocation',sourceId='ibm-kyndryl-8937',asOf='2021-11-04',currency='USD',observations=rows,
                  transactions=[dict(id='issuer-illustrative-original-buy',type='BUY',date='2018-11-01',symbol='IBM',quantity='50',price='110',costBasis='5500',
                                     sourceLocator='PDF page4, Line16 illustrative assumptions',classification='externally-reported',exampleOnly=True)],
                  action=dict(type='spin-off',effectiveDate='2021-11-03',parent='IBM',child='KD',ratio='0.2',basisFraction='0.042',sourceLocator='PDF pages3–5',classification='externally-reported'),
                  scope=['Hypothetical stockholder example supplied by issuer; actual distribution terms and prices.',
                         'Issuer table uses rounded4.2%/95.8% allocations. Exact raw-FMV fractions would produce different dollar basis; reproduce the explicitly supplied allocation.',
                         'Tax jurisdiction advice is not inferred from reproducing the published example.'],
                  missingFields=['Actual investor cash/NAV/history','Individual lot elections','Fractional-share cash settlement amounts']))

apple=simple_text(HERE/'raw/apple-2017-notes.html')
for token in ['037833 CJ7','3.350%','February 9, 2017','February 9, 2027','360-day year consisting of twelve 30-day months']:
    assert token in apple,token
terms=dict(id='AAPL-3.35-20270209',assetClass='bond',currency='USD',couponRate='0.0335',couponFrequency=2,issueDate='2017-02-09',maturityDate='2027-02-09',dayCount='30/360',cusip='037833CJ7',minimumPrincipal='2000',principalIncrement='1000',paymentMonthDays=['02-09','08-09'])
books.append(dict(id='apple-2027-note-terms',label='Apple3.350%2027 note contractual terms',sourceId='apple-2017-notes',currency='USD',observations=[
    observation('coupon-rate','couponRate','0.0335','Officer certificate section8 and ExhibitH',unit='fraction/year'),
    observation('issue-date','issueDate','2017-02-09','Officer certificate section8'),
    observation('maturity-date','maturityDate','2027-02-09','Officer certificate section8; ExhibitH principal promise'),
    observation('frequency','couponFrequency','2','ExhibitH section1 Interest',unit='payments/year')],instrumentTerms=terms,
                  scope=['Issuer contractual terms, not an externally reported investor balance.',
                         'Coupon cashflows calculated from these terms must be labeled independently derived, not externally printed.',
                         'Source also specifies recorddates, business-day postponement, minimum denominations and optional calls. A research adapter that omits these must constrain its chosen scenario explicitly.'],
                  missingFields=['Investor transactions/lots/prices/NAV/returns','Investor coupon cash receipts']))

treasury=simple_text(HERE/'raw/treasury-cfr356.html')
for token in ['$40.','828.40','386.47','July 2, 1990','December 3, 1990']:
    assert token in treasury,token
for id,label,face,rate,payment,details in [
    ('regular','Regular semiannual coupon','1000','0.08','40',dict()),
    ('short','Short first coupon','20000','0.08375','828.40',dict(issueDate='1990-07-02',firstPaymentDate='1990-12-31',referencePeriodDays=184,accrualDays=182,publishedDailyPer1000='0.227581522',publishedUnroundedCoupon='828.39674008')),
    ('long','Long first coupon','7000','0.07875','386.47',dict(issueDate='1990-12-03',firstPaymentDate='1991-08-15',referencePeriodDays=184,stubAccrualDays=74,publishedDailyPer1000='0.213994565',publishedUnroundedCoupon='386.474184670'))]:
    books.append(dict(id='treasury-coupon-example-'+id,label='US Treasury published example: '+label,sourceId='treasury-cfr356',currency='USD',
                      observations=[observation('face','principal',face,'AppendixB sectionIII.A '+label,unit='USD'),
                                    observation('rate','couponRate',rate,'AppendixB sectionIII.A '+label,unit='fraction/year'),
                                    observation('payment','couponCash',payment,'AppendixB sectionIII.A '+label,unit='USD')],
                      terms=details,scope=['Government-published hypothetical calculation; not a custodian account.',
                                           'Treasury semiannual actual/actual conventions with the published daily-decimal rounding. Do not substitute ACT/365 or30/360.',
                                           'Unsupported conventions must remain an explicit coverage gap rather than silently adapting the source.'],
                      missingFields=['Actual investor book','Holdings/NAV/returns']))

output=dict(version=1,sources=sources,books=books,
            scope='Externally printed sample-document observations only. Engine opening events, derived returns, synthetic daily prices and invented lot identities must never be labeled externally reported.',
            normalization=dict(method='Reviewed PDF transcription plus direct HTML lot-row parser; decimal strings preserved.',script='data/reference-books/normalize.py',
                               scriptSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                               unusedCandidateSources=['fidelity-201507','ibkr-adviser-20101112'],
                               monetaryComparison='Per-field printed precision; typically half-cent bound for USD amounts. No blanket percentage tolerance.'))
(HERE/'external-expectations.json').write_text(json.dumps(output,indent=2)+'\n')
checks=[]
for bookid in ['fidelity-ira-201104','fidelity-taxable-201104']:
    book=next(b for b in books if b['id']==bookid)
    for date in ['2011-04-01','2011-04-30']:
        market=sum(Decimal(o['value']) for o in book['observations'] if o['field']=='marketValue' and o.get('date')==date)
        cash=next(Decimal(o['value']) for o in book['observations'] if o['field']=='cashEquivalentBalance' and o.get('date')==date)
        nav=next(Decimal(o['value']) for o in book['observations'] if o['field']=='nav' and o.get('date')==date)
        assert market+cash==nav,(bookid,date,market,cash,nav)
        checks.append(dict(book=bookid,date=date,check='Printed market values plus printed cash-sweep equal printed NAV',status='passed'))
    income=sum(Decimal(t['amount']) for t in book['transactions'])
    expected=next(Decimal(o['value']) for o in book['observations'] if o['field']=='income')
    assert income==expected
    checks.append(dict(book=bookid,check='Printed distribution/interest amounts sum to income total',status='passed'))
ibkr=next(b for b in books if b['id']=='ibkr-long-lots-20101027')
for symbol in ['STEM','ZLCS']:
    selected=[lot for lot in ibkr['lots'] if lot['symbol']==symbol]
    for field in ['quantity','costBasis','marketValue']:
        total=sum(Decimal(lot['quantity'])*Decimal(lot['unitCost']) for lot in selected) if field=='costBasis' else sum(Decimal(lot[field]) for lot in selected)
        expected=next(Decimal(o['value']) for o in ibkr['observations'] if o['field']==field and o['symbol']==symbol and 'lotId' not in o)
        assert abs(total-expected)<(Decimal('.005') if field=='costBasis' else Decimal('1e-20')),(symbol,field,total,expected)
        checks.append(dict(book=ibkr['id'],symbol=symbol,check='Printed acquisition rows versus aggregate '+field,status='passed',difference=str(total-expected)))
audit=dict(version=1,status='passed',checks=checks,
           scope='Source-table arithmetic checks, not accounting-engine reconciliation. Source print precision retained.',
           normalizedSha256=hashlib.sha256((HERE/'external-expectations.json').read_bytes()).hexdigest(),
           normalizerSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
(HERE/'source-arithmetic-checks.json').write_text(json.dumps(audit,indent=2)+'\n')
print(json.dumps({'books':len(books),'observations':sum(len(b['observations']) for b in books),'sourceFiles':len(sources),'lotRows':len(lots),'sourceArithmeticChecks':len(checks)}))
