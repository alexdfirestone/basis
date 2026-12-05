#!/usr/bin/env python3
"""Fetch immutable evidence snapshots; rerun explicitly to refresh mutable URLs."""
import argparse, hashlib, json, urllib.request
from datetime import datetime, timezone
from pathlib import Path
ROOT = Path(__file__).resolve().parent
SOURCES = [
    ("ecb-eurofxref-history", "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.zip", "ecb-eurofxref-hist.zip", "central-bank-observed-reference-rate", "ECB statistical data may be reused subject to source acknowledgement; reference rates are informational, not execution prices.", "https://www.ecb.europa.eu/services/disclaimer/html/index.en.html"),
    ("iso4217-six-list-one", "https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml", "iso4217-list-one.xml", "standards-maintenance-agency-reference-data", "Publicly downloadable ISO 4217 maintenance list; no general redistribution license established. Publisher rights retained.", "https://www.six-group.com/en/products-services/financial-information/market-reference-data/data-standards.html"),
    ("govuk-bank-holidays", "https://www.gov.uk/bank-holidays.json", "govuk-bank-holidays.json", "government-calendar-reference-data", "Crown copyright; Open Government Licence v3.0 except exempt content; attribute GOV.UK.", "https://www.gov.uk/help/terms-conditions"),
    ("isda-actual-actual-1999", "https://www.isda.org/a/pIJEE/The-Actual-Actual-Day-Count-Fraction-1999.pdf", "isda-actual-actual-1999.pdf", "industry-body-published-calculation-examples", "Freely accessible research paper; no open redistribution license established. Publisher rights retained.", "https://www.isda.org/book/actualactual-day-count-fraction/"),
    ("dmo-gilt-conventions-1998", "https://www.dmo.gov.uk/media/cp1linix/convention_changes.pdf", "dmo-gilt-conventions-1998.pdf", "government-published-calculation-conventions", "UK government/Bank of England publication; retain attribution; source-specific reuse terms not independently confirmed.", "https://www.dmo.gov.uk/publications/gilt-market/formulae-and-examples/"),
    ("ibkr-execution-20101110", "https://www.interactivebrokers.co.uk/images/common/Statements/sample_html_ib_execution.htm", "ibkr-execution-20101110.html", "broker-published-sample-statement", "Publisher copyright retained; no open-data redistribution license established; local research evidence only.", "https://www.interactivebrokers.co.uk/images/common/Statements/sample_html_ib_execution.htm"),
    ("ibkr-individual-20170918", "https://www.interactivebrokers.co.uk/images/common/Statements/sample_default_individual_daily.html", "ibkr-individual-20170918.html", "broker-published-sample-statement", "Publisher copyright retained; no open-data redistribution license established; local research evidence only.", "https://www.interactivebrokers.co.uk/images/common/Statements/sample_default_individual_daily.html"),
]

def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--refresh", action="store_true", help="Explicitly replace frozen successful snapshots; updates hashes and retrieval timestamps")
    args=cli.parse_args()
    existing={s["id"]:s for s in json.loads((ROOT/"downloads.json").read_text())} if (ROOT/"downloads.json").exists() else {}
    results=[]
    for id,url,name,kind,license,terms in SOURCES:
        prior=existing.get(id)
        if prior and not args.refresh:
            if prior.get("sha256"):
                assert hashlib.sha256((ROOT/"raw"/name).read_bytes()).hexdigest()==prior["sha256"], id
            results.append(prior)
            print(id, "retained frozen snapshot")
            continue
        req=urllib.request.Request(url,headers={"User-Agent":"portfolio-lab-reference-research/1.0"})
        try:
            with urllib.request.urlopen(req,timeout=45) as res:
                payload=res.read(); final=res.url; content_type=res.headers.get("Content-Type")
            path=ROOT/"raw"/name; path.write_bytes(payload)
            result=dict(id=id,url=url,resolvedUrl=final,file="data/global-reference/raw/"+name,sha256=hashlib.sha256(payload).hexdigest(),bytes=len(payload),retrievedAt=datetime.now(timezone.utc).isoformat(),kind=kind,license=license,termsUrl=terms,contentType=content_type)
            print(id,len(payload),result["sha256"])
        except Exception as exc:
            result=dict(id=id,url=url,status="unavailable",error=str(exc),retrievedAt=datetime.now(timezone.utc).isoformat(),kind=kind,license=license,termsUrl=terms)
            print(id,"UNAVAILABLE",exc)
        results.append(result)
    (ROOT/"downloads.json").write_text(json.dumps(results,indent=2)+"\n")

if __name__ == "__main__": main()
