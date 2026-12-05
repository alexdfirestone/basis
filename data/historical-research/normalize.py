#!/usr/bin/env python3
"""Normalize frozen public data without network calls or accounting-engine imports."""
import csv
import datetime as dt
import hashlib
import json
from pathlib import Path
import re
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo
import zipfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent
START, END = '2022-01-01', '2025-12-31'
SOURCES = {
 'msft-chart-2022-2025.json': {
  'url': 'https://query1.finance.yahoo.com/v8/finance/chart/MSFT?period1=1640995200&period2=1767225600&interval=1d&events=div%2Csplits',
  'description': 'Yahoo Finance chart response: MSFT daily quote close, dividends and splits',
  'rights': 'Public endpoint; unrestricted redistribution rights are not asserted. Local research input, not an open-data licence claim.',
 },
 'msft-dividends.xlsx': {
  'url': 'https://cdn-dynmedia-1.microsoft.com/is/content/microsoftcorp/Microsofts-Dividend-History',
  'description': 'Issuer dividend history linked by Microsoft Investor Relations',
  'sourcePage': 'https://www.microsoft.com/en-us/investor/dividends-and-stock-history',
  'rights': 'Public issuer facts; unrestricted redistribution rights are not asserted.',
 },
 'fed-eur-history.html': {
  'url': 'https://www.federalreserve.gov/releases/h10/hist/dat00_eu.htm',
  'description': 'Board of Governors H.10: noon New York USD per EUR buying rates',
  'rights': 'Board website information is public domain unless otherwise indicated; no contrary series notice observed.',
  'rightsSource': 'https://www.federalreserve.gov/disclaimer.htm',
 },
 'fed-treasury-rates-all.csv': {
  'url': 'https://www.federalreserve.gov/datadownload/Output.aspx?rel=H15&series=bf17364827e38702b42a58cf8eaa3f78&lastobs=&from=&to=&filetype=csv&label=include&layout=seriescolumn&type=package',
  'description': 'Board of Governors H.15 Treasury constant maturity package; three-month investment-basis annual percent selected',
  'sourcePage': 'https://www.federalreserve.gov/datadownload/Choose.aspx?rel=H15',
  'rights': 'Board website information is public domain unless otherwise indicated; no contrary series notice observed.',
  'rightsSource': 'https://www.federalreserve.gov/disclaimer.htm',
 },
}

def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def write(name, value):
 path=ROOT/name
 path.write_text(json.dumps(value,indent=2,ensure_ascii=False)+'\n')
 return {'path': name, 'sha256': sha(path), 'bytes': path.stat().st_size}
def day(timestamp): return dt.datetime.fromtimestamp(timestamp,ZoneInfo('America/New_York')).date().isoformat()
def check(rows, field):
 dates=[row['date'] for row in rows]
 assert dates==sorted(set(dates)) and dates and dates[0]>=START and dates[-1]<=END
 assert all(Decimal(row[field]).is_finite() and Decimal(row[field])>0 for row in rows)
def summary(rows):
 return {'count':len(rows),'first':rows[0]['date'],'last':rows[-1]['date'],
  'observationsByYear':{str(y):sum(row['date'].startswith(str(y)) for row in rows) for y in range(2022,2026)}}

chart=json.loads((ROOT/'raw/msft-chart-2022-2025.json').read_text())
assert chart['chart']['error'] is None
series=chart['chart']['result'][0]
assert series['meta']['symbol']=='MSFT' and series['meta']['currency']=='USD'
assert not series.get('events',{}).get('splits'), 'This no-split sample must not silently accept a split'
prices=[]
for timestamp,close in zip(series['timestamp'],series['indicators']['quote'][0]['close'],strict=True):
 date=day(timestamp)
 if START<=date<=END:
  assert close is not None
  raw=Decimal(str(close)); rounded=raw.quantize(Decimal('.01'),rounding=ROUND_HALF_UP)
  assert abs(raw-rounded)<Decimal('.0001'), 'Price differs materially from cent precision'
  prices.append({'date':date,'close':format(rounded,'f')})
check(prices,'close')
yahoo_dividends={day(v['date']):Decimal(str(v['amount'])) for v in series['events']['dividends'].values()}

# XLSX is an open ZIP/XML container. Parse this frozen issuer sheet with stdlib;
# date columns are Excel serial days relative to 1899-12-30 in this workbook.
ns={'s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
with zipfile.ZipFile(ROOT/'raw/msft-dividends.xlsx') as z:
 strings=[''.join(x.itertext()) for x in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('s:si',ns)]
 rows=[]
 for row in ET.fromstring(z.read('xl/worksheets/sheet1.xml')).findall('.//s:sheetData/s:row',ns):
  values=[]
  for c in row.findall('s:c',ns):
   v=c.find('s:v',ns)
   values.append(strings[int(v.text)] if c.attrib.get('t')=='s' else v.text if v is not None else None)
  rows.append(values)
assert rows[0]==['Dividend Period','Amount','Announcement Date','Ex-Dividend Date','Record Date','Payable Date']
exceldate=lambda value:(dt.date(1899,12,30)+dt.timedelta(days=int(value))).isoformat()
dividends=[]
for row in rows[1:]:
 if not row or row[3] is None:continue
 exdate=exceldate(row[3])
 if START<=exdate<=END:
  amount=Decimal(row[1]); assert yahoo_dividends[exdate]==amount
  dividends.append({'date':exdate,'amount':format(amount.quantize(Decimal('.01')),'f'),
   'announcementDate':exceldate(row[2]),'recordDate':exceldate(row[4]),'payDate':exceldate(row[5])})
dividends.sort(key=lambda x:x['date'])
assert len(dividends)==len(yahoo_dividends)==16

html=(ROOT/'raw/fed-eur-history.html').read_text()
matches=re.findall(r'<th id="r1" headers="a1">\s*([^<]+?)\s*</th>\s*<td headers="a2 a1 r1">\s*([^<]+?)\s*</td>',html)
assert len(matches)>6000
fx=[];missing_fx=[]
for date,value in matches:
 date=dt.datetime.strptime(date.strip(),'%d-%b-%y').date().isoformat()
 if START<=date<=END:
  if value.strip()=='ND':missing_fx.append(date)
  else:fx.append({'date':date,'usdPerEur':value.strip()})
check(fx,'usdPerEur')

rates_csv=list(csv.reader((ROOT/'raw/fed-treasury-rates-all.csv').open()))
assert rates_csv[4][2]=='H15/H15/RIFLGFCM03_N.B'
assert rates_csv[1][2]=='Percent:_Per_Year'
assert rates_csv[5][0]=='Time Period' and rates_csv[5][2]=='RIFLGFCM03_N.B'
rates=[];missing_rates=[]
for row in rates_csv[6:]:
 if not row:continue
 if START<=row[0]<=END:
  if row[2] in ('','ND'):missing_rates.append(row[0])
  else:rates.append({'date':row[0],'treasury3mPercent':row[2]})
check(rates,'treasury3mPercent')

source_records=[]
for name,metadata in SOURCES.items():
 path=ROOT/'raw'/name
 source_records.append({'path':'raw/'+name,**metadata,'sha256':sha(path),'bytes':path.stat().st_size,
  'downloadCompletedAt':dt.datetime.fromtimestamp(path.stat().st_mtime,dt.timezone.utc).isoformat()})
market={'schemaVersion':1,'dateRange':{'start':START,'end':END},
 'equity':{'symbol':'MSFT','currency':'USD','priceField':'quote.close','prices':prices,'dividends':dividends,'splits':[]},
 'fx':fx,'rates':rates,
 'missingSourceWeekdays':{'fx':missing_fx,'rates':missing_rates},
 'commonObservationDates':sorted(set(x['date'] for x in prices)&set(x['date'] for x in fx)&set(x['date'] for x in rates)),
 'sourceFiles':[{'path':r['path'],'sha256':r['sha256']} for r in source_records],
 'usage':{'datasetKind':'retrospective market observations, not transaction or custodial truth',
  'equityAdjustment':'quote.close rounded to cents; adjclose deliberately unused. No split events in frozen period. Dividends separately sourced/verified against issuer.',
  'calendar':'Individual source calendars preserved; missing observations not interpolated or filled here. Consumers must record any previous-observation carry-forward.',
  'rates':'Three-month constant-maturity Treasury investment-basis yield in annual percent, not a bill discount rate, executable price, SOFR fixing or forward curve.',
  'vintage':'Downloaded retrospectively in 2026; no claim of unrevised point-in-time data or information availability at historical close.',
  'holdings':'2025Q3 Berkshire and2026 issuer weights are concentration templates only; not historical portfolios or trading strategies.'}}
output=write('market-data.json',market)

holdings=[]
for filename in ['berkshire-2025q3-seed.json','ivv-2026-11-27-seed.json']:
 path=ROOT.parent/filename
 seed=json.loads(path.read_text())
 holdings.append({'name':filename,'path':'../'+filename,'sha256':sha(path),
  'source':seed['source'],'reportingDate':seed['reportingDate'],'rawSourceSha256':seed['sha256'],
  'usage':'Concentration-shape calibration only. Hindsight snapshot; no claim these holdings existed in2022–2025 or constitute historical trades.',
  'holdings':[{'id':h['id'],'weight':h['weight']} for h in seed['holdings']]})
holdings_output=write('holdings-templates.json',holdings)
manifest={'schemaVersion':1,'sources':source_records,'outputs':[output,holdings_output],
 'normalizer':{'path':'normalize.py','sha256':sha(Path(__file__))},
 'summary':{'equity':summary(prices),'fx':summary(fx),'rates':summary(rates),'dividends':len(dividends),
  'commonObservations':len(market['commonObservationDates']),'missingFxWeekdays':len(missing_fx),'missingRateWeekdays':len(missing_rates)},
 'checks':['Dates unique, sorted and inside2022–2025','Prices/rates positive and finite','Raw quote prices within0.0001USD of selected cent-rounded value',
  'All16Yahoo dividend ex-dates/amounts exactly match issuer workbook','No split events in selected equity period',
  'Official Treasury package units and series identifier checked','No FRED-derived values used in normalized inputs'],
 'exclusions':['raw/excluded: FRED downloads excluded after terms review; initial HTML responses not data',
  'Direct Treasury year endpoints returned404; direct Board package used instead',
  'Direct Board date-filtered package requests returned empty200; full package locally date-filtered instead']}
write('manifest.json',manifest)
print(json.dumps({'status':'passed','marketData':output,**manifest['summary']},indent=2))
