#!/usr/bin/env python3
"""Offline, deterministic evidence normalization; no portfolio engine imports.

Decimal strings and printed precision are preserved. Source-backed rows are not
synthetic accounts. Computed checks are separately classified as derived.
"""
from pathlib import Path
from html.parser import HTMLParser
from zipfile import ZipFile
from decimal import Decimal, localcontext, ROUND_HALF_UP
import csv, hashlib, io, json, re, subprocess, xml.etree.ElementTree as ET

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[1]

def digest(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def dec(text):
    text=text.replace(',', '')
    assert re.fullmatch(r'-?\d+(?:\.\d+)?',text),text
    return text

def obs(id,source,field,value,locator,**kw):
    return dict(id=id,sourceId=source,classification='externally-reported',field=field,value=value,sourceLocator=locator,**kw)

class Rows(HTMLParser):
    def __init__(self):
        super().__init__(); self.div=[];self.rows=[];self.row=None;self.cell=None
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag=='div':self.div.append(attrs.get('id',''))
        if tag=='tr':self.row=dict(section=next((x for x in self.div if x.startswith('tbl') and x.endswith('Body')),''),cells=[],classes=[],attrs=attrs)
        if tag in ('td','th') and self.row is not None:self.cell=[];self.cls=attrs.get('class','')
    def handle_data(self,text):
        if self.cell is not None:self.cell.append(text)
    def handle_endtag(self,tag):
        if tag in ('td','th') and self.cell is not None and self.row is not None:
            self.row['cells'].append(' '.join(''.join(self.cell).split()));self.row['classes'].append(self.cls);self.cell=None
        if tag=='tr' and self.row is not None:self.rows.append(self.row);self.row=None
        if tag=='div' and self.div:self.div.pop()

def main():
    sources=json.loads((HERE/'downloads.json').read_text())
    legacy=json.loads((ROOT/'data/reference-books/downloads.json').read_text())
    sources += [s for s in legacy if s['id']=='treasury-cfr356']
    for s in sources:
        if s.get('status')=='unavailable':continue
        assert digest(ROOT/s['file'])==s['sha256'],s['id']
    borrowed_inputs=json.loads((HERE/'borrowed-inputs.json').read_text())
    for item in borrowed_inputs:
        assert digest(ROOT/item['file'])==item['sha256'],item['file']
    observations=[]; derived=[]; calendars=[]; coupon_examples=[]

    # ECB publication: quote = units of target currency for one EUR. No fill,
    # inversion, triangulation or attempt to use a reference fixing as a trade.
    z=ZipFile(HERE/'raw/ecb-eurofxref-hist.zip')
    csv_name=z.namelist()[0]
    rates=list(csv.DictReader(io.TextIOWrapper(z.open(csv_name))))
    selected=[r for r in rates if ('2024-12-20'<=r['Date']<='2025-01-10') or ('2025-04-14'<=r['Date']<='2025-04-25') or ('2026-11-23'<=r['Date']<='2026-12-01')]
    for r in sorted(selected,key=lambda x:x['Date']):
        for currency in ['USD','GBP','JPY']:
            observations.append(obs(f"ecb-{r['Date']}-EUR-{currency}",'ecb-eurofxref-history','fxRate',dec(r[currency]),f"ZIP member {csv_name}; Date={r['Date']}; column={currency}",date=r['Date'],fromCurrency='EUR',toCurrency=currency,unit=f'{currency}/EUR',evidenceKind='central-bank-reference-rate'))

    # ISO is a present-day reference snapshot, not a historical change ledger.
    iso=ET.parse(HERE/'raw/iso4217-list-one.xml')
    for currency in ['USD','EUR','GBP','JPY','KWD']:
        matches=[r for r in iso.findall('.//CcyNtry') if r.findtext('Ccy')==currency]
        assert matches
        values={r.findtext('CcyMnrUnts') for r in matches};assert len(values)==1
        observations.append(obs(f'iso4217-{currency}-minor-unit','iso4217-six-list-one','minorUnit',values.pop(),f"ISO_4217/CcyTbl/CcyNtry[Ccy='{currency}']/CcyMnrUnts",currency=currency,publishedDate=iso.getroot().attrib['Pblshd'],evidenceKind='standards-reference-data'))

    holiday_json=json.loads((HERE/'raw/govuk-bank-holidays.json').read_text())
    for year in [2025,2026]:
        events=[e for e in holiday_json['england-and-wales']['events'] if e['date'].startswith(str(year))]
        assert len(events)==8,events
        ids=[]
        for e in events:
            id=f"gb-ew-{e['date']}";ids.append(id)
            observations.append(obs(id,'govuk-bank-holidays','holidayDate',e['date'],f"england-and-wales.events[date='{e['date']}']",date=e['date'],name=e['title'],evidenceKind='government-calendar-date'))
        calendars.append(dict(id=f'GB-ENGLAND-WALES-{year}',sourceId='govuk-bank-holidays',validFrom=f'{year}-01-01',validThrough=f'{year}-12-31',holidays=[e['date'] for e in events],weekendDays=[0,6],holidayObservationIds=ids,weekendPolicy='Explicit consumer policy Saturday/Sunday; not a statement extracted from JSON.',scope='England and Wales public bank holidays; not an asserted exchange-specific or joint-currency settlement calendar.'))

    # Direct broker HTML parsing retains row locators, currency, printed values,
    # statement sample status, and parent/lot distinction.
    parser=Rows();parser.feed((HERE/'raw/ibkr-individual-20170918.html').read_text())
    broker_rows=[]; currency=asset=section=''; fx_currency=None
    for index,r in enumerate(parser.rows):
        cells=r['cells']; this_section=r['section']
        if this_section!=section:currency=asset='';section=this_section
        if r['classes'] and r['classes'][0]=='header-currency':currency=cells[0]
        if r['classes'] and r['classes'][0]=='header-asset':asset=cells[0]
        locator=f'HTML #{section}; parsed table row {index+1} (1-based)'
        fields={}; row_type=None; extra={}
        if section=='tblCashReport_UXXXXXXBody' and currency in ['EUR','USD','Base Currency Summary'] and len(cells)==4 and cells[0] not in ['','Total']:
            fields=dict(zip(['total','securities','futures'],cells[1:]));row_type='cash-report';extra=dict(label=cells[0],currency='USD' if currency=='Base Currency Summary' else currency,aggregation='base-currency-summary' if currency=='Base Currency Summary' else 'native-currency')
        elif section=='tblOpenPositions_UXXXXXXBody' and currency=='EUR' and asset in ['Stocks','Bonds'] and len(cells)==10 and re.fullmatch(r'-?[\d,]+(?:\.\d+)?',cells[2]):
            fields={name:cells[i] for name,i in [('quantity',2),('costPrice',4),('costBasis',5),('closePrice',6),('marketValue',7),('unrealizedPnl',8)]}
            if asset=='Bonds' and cells[3]:fields['accruedInterest']=cells[3]
            if asset=='Stocks' and cells[3]:fields['multiplier']=cells[3]
            row_type='position-summary' if cells[1]=='-' else 'opening-lot'
            extra=dict(symbol=cells[0],currency='EUR',assetClass='equity' if asset=='Stocks' else 'bond',openDateTime=cells[1],priceQuote='per-share' if asset=='Stocks' else 'percent-of-par')
        elif section=='tblFxPositions_UXXXXXXBody' and len(cells)==9 and re.fullmatch(r'-?[\d,]+(?:\.\d+)?',cells[2]):
            if cells[1]=='-':fx_currency=cells[0]
            if fx_currency=='EUR':
                fields=dict(zip(['quantity','costFxRate','signedCostBasisBase','closingFxRate','marketValueBase','unrealizedPnlBase'],cells[2:8]));row_type='fx-balance-summary' if cells[1]=='-' else 'fx-opening-lot'
                extra=dict(label=cells[0],currency='EUR',baseCurrency='USD',fxUnit='USD/EUR',openDateTime=cells[1])
        elif section=='tblConversionRates_UXXXXXXBody' and len(cells)==2 and cells[0] in ['EUR','GBP','JPY']:
            fields=dict(fxRate=cells[1]);row_type='statement-fx-rate';extra=dict(fromCurrency=cells[0],toCurrency='USD',unit=f'USD/{cells[0]}')
        if row_type:
            oid={}
            for field,value in fields.items():
                id=f'ibkr-20170918-row-{index+1}-{field}';oid[field]=id
                observations.append(obs(id,'ibkr-individual-20170918',field,dec(value),locator,date='2017-09-18',evidenceKind='broker-published-sample-field',rowType=row_type,**extra))
            broker_rows.append(dict(id=f'ibkr-20170918-row-{index+1}',rowType=row_type,sourceId='ibkr-individual-20170918',sourceLocator=locator,observations=oid,values={k:dec(v) for k,v in fields.items()},**extra))
    assert len([r for r in broker_rows if r['rowType']=='fx-opening-lot'])==15
    assert any(r.get('symbol')=='ENGIp' for r in broker_rows)

    # US Treasury published regular/short/long coupon examples re-bound without
    # changing the previous archive or claiming actual investor cash receipts.
    previous=json.loads((ROOT/'data/reference-books/external-expectations.json').read_text())
    treasury_text=(ROOT/'data/reference-books/raw/treasury-cfr356.html').read_text()
    for book in previous['books']:
        if not book['id'].startswith('treasury-coupon-example-'):continue
        payment=next(o['value'] for o in book['observations'] if o['field']=='couponCash')
        assert payment in treasury_text or payment=='40'
        ids=[]
        for o in book['observations']:
            id=book['id']+'-'+o['field'];ids.append(id)
            observations.append(obs(id,'treasury-cfr356',o['field'],o['value'],o['sourceLocator'],currency='USD',evidenceKind='government-published-hypothetical-example'))
        terms=dict(book.get('terms',{}))
        if book['id'].endswith('-short'):terms.update(nominalPeriods=[dict(start='1990-06-30',end='1990-12-31')],dayCount='ACT/ACT-ICMA',couponFrequency=2)
        if book['id'].endswith('-long'):terms.update(nominalPeriods=[dict(start='1990-08-15',end='1991-02-15'),dict(start='1991-02-15',end='1991-08-15')],dayCount='ACT/ACT-ICMA',couponFrequency=2)
        coupon_examples.append(dict(id=book['id'],sourceId='treasury-cfr356',evidenceKind='government-published-hypothetical-example',observations=ids,terms=terms,roundingPolicy='The regulation rounds daily interest per $1000 to 9 decimal places and final cash to cents. Direct ICMA multiplication agrees at cents for these anchors; sub-cent intermediates are not interchangeable.',scope='No investor holdings, trades or cash account are claimed.'))

    # ACT/360 projected FRN example is explicitly hypothetical (2012 dates).
    for token in ['0.000597286','0.054950312','0.095022819','0.215022819']:
        assert token in treasury_text,token
    frn_id='treasury-act360-projected-frn-20120731'
    frn_obs=[]
    for field,value in [('principal','100'),('indexRate','0.00095022819'),('spread','0.00120'),('couponRate','0.00215022819'),('dailyInterest','0.000597286'),('projectedCouponCash','0.054950312')]:
        id=frn_id+'-'+field;frn_obs.append(id)
        observations.append(obs(id,'treasury-cfr356',field,value,'Appendix B section IV.A; first projected daily-interest formula and Table 3 row 1',currency='USD',evidenceKind='government-published-hypothetical-example'))
    coupon_examples.append(dict(id=frn_id,sourceId='treasury-cfr356',evidenceKind='government-published-hypothetical-example',observations=frn_obs,terms=dict(dayCount='ACT/360',startDate='2012-07-31',endDate='2012-10-31',accrualDays=92,projectionUsesFixedInitialIndex=True,dailyAccrualFloor='0'),roundingPolicy='Daily interest per USD100 is rounded to 9 decimal places before multiplying by 92 days; projected cash is not an actual coupon receipt.',scope='ACT/360 formula anchor; full FRN reset, lockout and discount-margin valuation remain separate product requirements.'))

    # DMO PDF reviewed transcription is checked against a fresh pdftotext output.
    dmo_text=subprocess.check_output(['pdftotext','-layout',str(HERE/'raw/dmo-gilt-conventions-1998.pdf'),'-'],text=True)
    for token in ['£1.353261','−£0.158967','83','184','178']:assert token in dmo_text,token
    for id,terms,value,page in [
      ('dmo-1998-regular-ai',dict(currency='GBP',face='100',couponRate='0.06',couponFrequency=2,startDate='1998-08-10',settlementDate='1998-11-01',nominalPeriods=[dict(start='1998-08-10',end='1999-02-10')],exDividend=False),'1.353261',17),
      ('dmo-1998-exdiv-ai',dict(currency='GBP',face='100',couponRate='0.0975',couponFrequency=2,startDate='1998-05-07',settlementDate='1998-11-01',nominalPeriods=[dict(start='1998-05-07',end='1998-11-07')],exDividend=True,exDividendDate='1998-10-29'),'-0.158967',19)]:
        observations.append(obs(id+'-accrued','dmo-gilt-conventions-1998','accruedInterest',value,f'PDF printed page {page} / Appendix V',currency='GBP',evidenceKind='government-published-hypothetical-example'))
        coupon_examples.append(dict(id=id,sourceId='dmo-gilt-conventions-1998',evidenceKind='government-published-hypothetical-example',observations=[id+'-accrued'],terms=dict(dayCount='ACT/ACT-ICMA',**terms),roundingPolicy='Accrued interest per GBP100 rounded to 6 decimal places.',scope='Historical 1998 convention-change worked example; ex-dividend adjustment is separate from the day-count fraction.'))

    # External amounts may be rounded independently: calculations are not source
    # observations and never overwrite source fields.
    with localcontext() as ctx:
        ctx.prec=50
        for r in broker_rows:
            if r['rowType'] in ['position-summary','opening-lot']:
                v=r['values']; factor=Decimal(100) if r['assetClass']=='bond' else Decimal(1)
                calc=Decimal(v['quantity'])*Decimal(v['closePrice'])/factor
                derived.append(dict(id=r['id']+'-value-check',classification='independent-derived',formula='quantity * closePrice / quoteDivisor',inputs=[r['observations']['quantity'],r['observations']['closePrice']],quoteDivisor=str(factor),value=str(calc),observedValueId=r['observations']['marketValue'],difference=str(calc-Decimal(v['marketValue']))))
        derived.append(dict(id='ecb-2025-04-17-to-22-EURUSD-change',classification='independent-derived',formula='settlement quote minus trade quote (illustrative date-role assignment)',inputs=['ecb-2025-04-22-EUR-USD','ecb-2025-04-17-EUR-USD'],value='0.0116',unit='USD/EUR',scope='Dates are source observations; trade/settlement roles are synthetic test assignments. No actual execution or account is asserted.'))

    output=dict(version=1,sources=sources,borrowedInputs=borrowed_inputs,observations=observations,calendars=calendars,brokerRows=broker_rows,couponExamples=coupon_examples,derived=derived,normalization=dict(script='data/global-reference/normalize.py',sha256=digest(Path(__file__)),method='Hash-checked source snapshots; CSV/XML/JSON/HTML parsing, reviewed PDF transcription checked against text extraction; decimal strings preserved.',ecbArchive=dict(member=csv_name,rows=len(rates),firstDate=rates[-1]['Date'],lastDate=rates[0]['Date']),externalReportScope='Externally-reported means printed by the source. Evidence kind distinguishes actual observed reference fixings, reference metadata, broker samples, and hypothetical calculation examples; none is an authenticated custodian book.'),gaps=[
      'ISDA 1999 worked-example PDF returned HTTP403; no unverified numbers copied into expectations. ISDA exact synthetic tests remain independent-derived until frozen primary evidence is available.',
      'Broker sample is one statement date, with selected historical opening lots. It is not a complete daily event history; settlement events, past daily NAV/returns and historical quote calendars are absent.',
      '2017 broker example has EUR securities and cash; GBP/JPY are only base conversion-rate observations, not foreign holdings.',
      'Broker bond labels do not establish legal coupon/daycount/call terms. Observed accrued interest is retained without reverse-engineering missing instrument terms.',
      'England/Wales holidays alone do not establish exchange or cross-currency joint settlement calendars. Currency minor units are a 2026 reference snapshot, not a historical currency change ledger.',
      'No fabricated custodian history, fund distributions or derivatives lifecycle terms are added. Additional product anchors are queued separately.'
    ])
    out=HERE/'normalized/global-reference.json';out.write_text(json.dumps(output,indent=2)+'\n')
    print(json.dumps(dict(file=str(out.relative_to(ROOT)),observations=len(observations),brokerRows=len(broker_rows),calendars=len(calendars),couponExamples=len(coupon_examples),derivedChecks=len(derived),sha256=digest(out)),indent=2))

if __name__=='__main__':main()
