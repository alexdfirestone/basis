"""Reproduce frozen multi-security inputs; standard library only, no accounting imports."""
from pathlib import Path
from decimal import Decimal, ROUND_HALF_EVEN
import json, hashlib, datetime
ROOT=Path(__file__).resolve().parent
rows=[]; calendars=[]
for source in json.loads((ROOT/'downloads.json').read_text()):
 path=ROOT/'raw'/f"{source['symbol']}.json"
 assert hashlib.sha256(path.read_bytes()).hexdigest()==source['sha256']
 result=json.loads(path.read_text())['chart']['result'][0]
 assert result['meta']['currency']=='USD'
 assert not result.get('events',{}).get('splits'), 'Split-adjusted quote.close needs an explicit historical share convention'
 prices=[]
 for stamp,close in zip(result['timestamp'],result['indicators']['quote'][0]['close']):
  if close is None:continue
  date=datetime.datetime.fromtimestamp(stamp,datetime.timezone.utc).date().isoformat()
  if not ('2024-01-01'<=date<='2025-12-31'):continue
  amount=Decimal(str(close)).quantize(Decimal('.01'),rounding=ROUND_HALF_EVEN)
  assert amount>0 and abs(Decimal(str(close))-amount)<Decimal('.0001')
  prices.append({'date':date,'close':str(amount)})
 dividends=[]
 for item in result.get('events',{}).get('dividends',{}).values():
  date=datetime.datetime.fromtimestamp(item['date'],datetime.timezone.utc).date().isoformat()
  if '2024-01-01'<=date<='2025-12-31':dividends.append({'date':date,'amount':str(item['amount'])})
 prices.sort(key=lambda p:p['date']);dividends.sort(key=lambda p:p['date'])
 assert len(prices)>490 and len({p['date'] for p in prices})==len(prices)
 calendars.append({p['date'] for p in prices})
 rows.append({'symbol':source['symbol'],'assetClass':'fund' if source['symbol'] in ['SPY','AGG'] else 'equity','currency':'USD','prices':prices,'dividends':dividends})
prior=ROOT.parent/'historical-research'/'market-data.json'
fx=[r for r in json.loads(prior.read_text())['fx'] if '2024-01-01'<=r['date']<='2025-12-31']
normalized={'schemaVersion':1,'priceField':'quote.close','dateRange':{'start':'2024-01-01','end':'2025-12-31'},'calendar':sorted(set.intersection(*calendars)),'equities':rows,'fx':fx}
output=ROOT/'market-data.json';output.write_text(json.dumps(normalized,indent=2)+'\n')
manifest={'version':1,'sources':json.loads((ROOT/'downloads.json').read_text()),'upstreamFx':{'file':str(prior.relative_to(ROOT.parent.parent)),'sha256':hashlib.sha256(prior.read_bytes()).hexdigest(),'source':'Federal Reserve Board H.10 direct public-domain observations, provenance data/historical-research/manifest.json'},'normalizerSha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),'normalizedSha256':hashlib.sha256(output.read_bytes()).hexdigest(),'commonTradingDates':len(normalized['calendar']),'equityObservations':sum(len(x['prices']) for x in rows),'fxObservations':len(fx),'dividends':sum(len(x['dividends']) for x in rows),'scope':['Historical quote.close, not adjclose; no splits in these eight source windows.','Close rounded half-even to cents; retain source dividend precision.','USD/EUR is official noon New York buying rate, not executable close.','No independent issuer verification for new dividend records; normalized dividends are retained reference only.','Daily workload uses public closes/FX and synthetic executions, cashflows, distributions and zero-coupon bond marks.','Public access is not an unrestricted redistribution license; no Yahoo license assertion.']}
(ROOT/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({k:manifest[k] for k in ['commonTradingDates','equityObservations','fxObservations','dividends','normalizedSha256']}))
