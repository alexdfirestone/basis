import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { Decimal } from 'decimal.js';

export interface SeedHolding { id: string; name: string; shares: string; reportedValue: string; weight: number }
export interface HoldingsSeed { source: string; reportingDate: string; sha256: string; holdings: SeedHolding[]; excludedRows: number }

/** 13F >=2023 values are dollars. Supply 1000 for older $000 filings. Never infer units. */
export function parse13F(xml: string, source: string, reportingDate: string, valueMultiplier = 1): HoldingsSeed {
  if (![1, 1000].includes(valueMultiplier)) throw new Error('Unsupported 13F value multiplier');
  const parsed = new XMLParser({ removeNSPrefix: true, parseTagValue: false }).parse(xml);
  const rows = parsed.informationTable?.infoTable;
  if (!rows) throw new Error('Not a 13F information table');
  const aggregate = new Map<string, { id: string; name: string; shares: bigint; value: bigint }>();
  let excludedRows = 0;
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    // Options and principal amounts must never be mistaken for common stock shares.
    if (row.putCall || row.shrsOrPrnAmt?.sshPrnamtType !== 'SH') { excludedRows++; continue; }
    const id = String(row.cusip);
    if (!/^[A-Z0-9]{9}$/.test(id) || !/^\d+$/.test(row.value) || !/^\d+$/.test(row.shrsOrPrnAmt.sshPrnamt)) throw new Error('Invalid 13F row');
    const previous = aggregate.get(id) ?? { id, name: String(row.nameOfIssuer), shares: 0n, value: 0n };
    previous.shares += BigInt(row.shrsOrPrnAmt.sshPrnamt);
    previous.value += BigInt(row.value) * BigInt(valueMultiplier);
    aggregate.set(id, previous);
  }
  const values = [...aggregate.values()].filter(row => row.shares > 0n && row.value > 0n).sort((a,b) => a.value === b.value ? a.id.localeCompare(b.id) : a.value > b.value ? -1 : 1);
  const total = values.reduce((n, row) => n + row.value, 0n);
  if (!total) throw new Error('No supported equity holdings');
  return { source, reportingDate, sha256: createHash('sha256').update(xml).digest('hex'), excludedRows,
    holdings: values.map(row => ({ id: row.id, name: row.name, shares: row.shares.toString(), reportedValue: row.value.toString(), weight: Number(row.value) / Number(total) })) };
}

export function loadSeed(path?: string): HoldingsSeed {
  const sourcePath = new URL('../../data/berkshire-2025q3-seed.json', import.meta.url);
  const file = path ?? (existsSync(sourcePath) ? sourcePath : new URL('../../../data/berkshire-2025q3-seed.json', import.meta.url));
  const seed = JSON.parse(readFileSync(file, 'utf8')) as HoldingsSeed;
  if (!seed.holdings?.length || seed.holdings.some(h => !Number.isFinite(h.weight) || h.weight <= 0)) throw new Error('Invalid holdings seed');
  return seed;
}

/** Parse an issuer's downloadable CSV without treating cash/futures as equities. */
export function parseIsharesCsv(csv: string, source: string, reportingDate: string): HoldingsSeed {
  const rows: string[][] = []; let row: string[] = [], field = '', quoted = false;
  for (let i=0;i<csv.length;i++) {
    const char=csv[i];
    if (char === '"') { if (quoted && csv[i+1] === '"') { field += '"'; i++; } else quoted=!quoted; }
    else if (char === ',' && !quoted) { row.push(field); field=''; }
    else if (char === '\n' && !quoted) { row.push(field.replace(/\r$/, '')); rows.push(row); row=[]; field=''; }
    else field+=char;
  }
  if (quoted) throw new Error('Unterminated CSV quote');
  if (field || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  const headerIndex=rows.findIndex(r=>r[0]==='Ticker' && r.includes('Asset Class'));
  if (headerIndex<0) throw new Error('Not a supported issuer holdings CSV');
  const header=rows[headerIndex];
  const fields=['Ticker','Name','Asset Class','Market Value','Quantity'];
  if(fields.some(f=>!header.includes(f))) throw new Error('Missing holdings columns');
  const items: SeedHolding[]=[]; let excludedRows=0;
  const D=Decimal.clone({precision:40}); let total=new D(0);
  for(const entry of rows.slice(headerIndex+1)) {
    if(entry.length!==header.length)continue; // issuer disclosure/footer text
    const value=(key:string)=>entry[header.indexOf(key)];
    if(value('Asset Class')!=='Equity'){excludedRows++;continue;}
    const marketValue=value('Market Value').replaceAll(',','');
    const shares=value('Quantity').replaceAll(',','');
    if(!/^\d+(\.\d+)?$/.test(marketValue)||!/^\d+(\.\d+)?$/.test(shares))throw new Error('Invalid issuer equity value');
    if(new D(marketValue).lte(0)||new D(shares).lte(0)){excludedRows++;continue;}
    items.push({id:value('Ticker'),name:value('Name'),shares,reportedValue:marketValue,weight:0});
    total=total.add(marketValue);
  }
  if(!items.length)throw new Error('No supported equities in issuer CSV');
  for(const item of items)item.weight=new D(item.reportedValue).div(total).toNumber();
  items.sort((a,b)=>b.weight-a.weight||a.id.localeCompare(b.id));
  return { source,reportingDate,sha256:createHash('sha256').update(csv).digest('hex'),holdings:items,excludedRows };
}
