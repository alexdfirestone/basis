/** Small, correctness-gated HTTP workflow benchmark. Not a capacity qualification. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {cpus, tmpdir, totalmem} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {EventStore} from './api/store.js';
import {makeServer} from './api/server.js';
import {createSyntheticImport, type FixturePacket} from './validation/import-workflow.js';

type JsonRow = Record<string, any>;
type Shape = 'shared' | 'wide';
interface Profile {copies: number; shape: Shape}
interface Measurement {wallMs: number; cpuUserMs: number; cpuSystemMs: number; cpuTotalMs: number; rssAfterMiB: number}
const WARM_SAMPLES = 7;
const MAX_COPIES = 50;
const MAX_REQUEST_BYTES = 8_000_000;
const mib = (bytes: number) => bytes / 1024 / 1024;

function cents(value: unknown): bigint {
  assert.equal(typeof value, 'string', 'Money must remain a decimal string');
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value as string);
  assert(match, `Invalid money ${value}`);
  const fraction = match[3] ?? '';
  assert(!/[1-9]/.test(fraction.slice(2)), `Unexpected sub-cent value ${value}`);
  const amount = BigInt(match[2]) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0'));
  return match[1] ? -amount : amount;
}

/** Only raw inputs enter this path. Closing assertions are not imported as state. */
function replicate(profile: Profile) {
  const fixture = createSyntheticImport();
  const packet: FixturePacket = {
    adapterVersion: `${fixture.packet.adapterVersion}/benchmark-replication-v1/${profile.shape}`,
    instruments: [], openingEvents: [], events: [],
  };
  const portfolioIds: string[] = [];
  const prices: Record<string, string> = {};
  const finalMark = fixture.checkpoints.at(-1)!;
  for (let copy = 1; copy <= profile.copies; copy++) {
    const prefix = `copy-${copy}/`;
    const instrumentId = (id: string) => profile.shape === 'wide' ? prefix + id : id;
    if (copy === 1 || profile.shape === 'wide') {
      for (const item of fixture.packet.instruments) {
        const cloned = structuredClone(item);
        cloned.value.id = instrumentId(cloned.value.id);
        // Preserve the hash and raw row locator; adapterVersion describes the replication.
        packet.instruments.push(cloned);
      }
      for (const [id, price] of Object.entries(finalMark.prices)) prices[instrumentId(id)] = price;
    }
    for (const method of fixture.methods) portfolioIds.push(prefix + method);
    for (const section of ['openingEvents', 'events'] as const) {
      for (const item of fixture.packet[section]) {
        const cloned = structuredClone(item), event = cloned.value;
        event.id = prefix + event.id;
        event.portfolioId = prefix + event.portfolioId;
        if (event.instrumentId) event.instrumentId = instrumentId(event.instrumentId);
        for (const key of ['tradeId', 'declarationId', 'lotId']) if (event[key]) event[key] = prefix + event[key];
        for (const lot of event.lotSelections ?? []) lot.lotId = prefix + lot.lotId;
        for (const lot of event.openingCustody?.lots ?? []) {
          lot.lotId = prefix + lot.lotId;
          lot.instrumentId = instrumentId(lot.instrumentId);
        }
        packet[section].push(cloned);
      }
    }
  }
  const events = [...packet.openingEvents, ...packet.events];
  const ids = new Set(events.map(item => item.value.id));
  assert.equal(ids.size, events.length, 'Replicated event identities must be unique');
  const lots = new Set<string>();
  for (const {value} of events) {
    for (const lot of value.openingCustody?.lots ?? []) {
      assert(!lots.has(lot.lotId), 'Replicated opening lots must be unique');
      lots.add(lot.lotId);
    }
    if (value.type === 'BUY') lots.add(value.id);
  }
  for (const {value} of events) {
    for (const key of ['tradeId', 'declarationId']) if (value[key]) {
      assert(ids.has(value[key]), `Unresolved replicated ${key}`);
      assert(value[key].startsWith(value.portfolioId + '/'), `Cross-book ${key}`);
    }
    for (const lot of value.lotSelections ?? []) {
      assert(lots.has(lot.lotId), 'Unresolved replicated specific lot');
      assert(lot.lotId.startsWith(value.portfolioId + '/'), 'Cross-book specific lot');
    }
  }
  assert(packet.events.length <= 20_000 && packet.openingEvents.length <= 20_000);
  assert.equal(packet.instruments.length, profile.shape === 'wide' ? profile.copies * 3 : 3);
  return {packet, portfolioIds, prices, asOf: finalMark.date, inputHashes: fixture.inputHashes,
    openingLots: packet.openingEvents.reduce((sum, item) => sum + item.value.openingCustody.lots.length, 0),
    importedLotIdentities: lots.size};
}

async function measure<T>(operation: () => Promise<T>): Promise<{value: T; measurement: Measurement}> {
  const cpu = process.cpuUsage(), start = performance.now();
  const value = await operation();
  const wallMs = performance.now() - start, used = process.cpuUsage(cpu);
  return {value, measurement: {wallMs, cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000,
    cpuTotalMs: (used.user + used.system) / 1000, rssAfterMiB: mib(process.memoryUsage().rss)}};
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return {min: sorted[0], median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted.at(-1)!};
}

async function runProfile(profile: Profile) {
  const workload = replicate(profile);
  const temp = mkdtempSync(join(tmpdir(), 'basis-workflow-benchmark-'));
  const database = join(temp, 'book.sqlite');
  let store: EventStore | undefined, server: ReturnType<typeof makeServer> | undefined, base = '';
  const open = async () => {
    store = new EventStore(database);
    server = makeServer(store);
    await new Promise<void>((accept, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => {server!.off('error', reject); accept()});
    });
    base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  };
  const close = async () => {
    try {
      if (server?.listening) await new Promise<void>((accept, reject) => {
        server!.close(error => error ? reject(error) : accept());
        server!.closeIdleConnections();
      });
    } finally {store?.close(); store = undefined; server = undefined}
  };
  const post = async (path: string, body: unknown) => {
    const request = JSON.stringify(body), requestBytes = Buffer.byteLength(request);
    assert(requestBytes <= MAX_REQUEST_BYTES, 'Profile exceeds the API 8 MB request bound');
    const response = await fetch(base + path, {method: 'POST', headers: {'content-type': 'application/json'}, body: request});
    const text = await response.text();
    assert(response.ok, `${path} returned HTTP ${response.status}: ${text.slice(0, 1500)}`);
    return {body: JSON.parse(text) as JsonRow, payloadBytes: Buffer.byteLength(text), requestBytes};
  };
  const verifyReport = (envelope: JsonRow, auditHead: string) => {
    assert.equal(envelope.auditHead, auditHead, 'Pinned ledger revision');
    const report = envelope.report;
    assert.equal(report.accounting.length, workload.portfolioIds.length);
    const accounts = new Map<string, JsonRow>(report.accounting.map((row: JsonRow) => [row.portfolioId, row]));
    assert.equal(accounts.size, workload.portfolioIds.length, 'Unique portfolio rows');
    for (const id of workload.portfolioIds) {
      const account = accounts.get(id); assert(account, `Missing ${id}`);
      assert.equal(cents(account.cash), 2_966_600n, `${id} closing cash`);
      assert.equal(cents(account.nav), 5_000_050n, `${id} closing NAV`);
    }
    assert.equal(report.holdings.length, workload.portfolioIds.length * 3);
    const positions = new Map<string, JsonRow>(report.holdings.map((row: JsonRow) => [`${row.portfolioId}|${row.instrumentId}`, row]));
    assert.equal(positions.size, report.holdings.length, 'Unique holding rows');
    for (const id of workload.portfolioIds) for (const [asset, quantity] of Object.entries({EQ: '145', FUND: '101', BOND: '100'})) {
      const instrument = profile.shape === 'wide' ? id.slice(0, id.indexOf('/') + 1) + asset : asset;
      assert.equal(positions.get(`${id}|${instrument}`)?.quantity, quantity, `${id}/${instrument} closing quantity`);
    }
    return report;
  };
  try {
    await open();
    const validate = await measure(() => post('/v1/imports/validate', {packet: workload.packet}));
    assert.equal(validate.value.body.valid, true, JSON.stringify(validate.value.body.errors));
    assert.equal(store!.events().length, 0, 'Dry-run cannot write live events');
    assert.equal(store!.instruments().length, 0, 'Dry-run cannot write live instruments');
    const commit = await measure(() => post('/v1/imports/commit', {packet: workload.packet,
      packetDigest: validate.value.body.packetDigest, expectedHead: validate.value.body.auditHead,
      idempotencyKey: `benchmark-${profile.shape}-${profile.copies}`}));
    const auditHead = commit.value.body.auditHead;
    const request = {expectedHead: auditHead, asOf: workload.asOf, prices: workload.prices, includeJournals: false};
    const afterCommit = await measure(() => post('/v1/reports/bundle', request));
    verifyReport(afterCommit.value.body, auditHead);
    const reportDigest = afterCommit.value.body.reportDigest;
    await close();
    const reopen = await measure(open);
    const cold = await measure(() => post('/v1/reports/bundle', request));
    const report = verifyReport(cold.value.body, auditHead);
    assert.equal(cold.value.body.reportDigest, reportDigest, 'Cold report survives persisted replay');
    const warm: Measurement[] = [];
    for (let i = 0; i < WARM_SAMPLES; i++) {
      const sample = await measure(() => post('/v1/reports/bundle', request));
      verifyReport(sample.value.body, auditHead);
      assert.equal(sample.value.body.reportDigest, reportDigest, 'Warm report digest');
      assert.equal(sample.value.payloadBytes, cold.value.payloadBytes, 'Warm report payload size');
      warm.push(sample.measurement);
    }
    return {
      profile: `${profile.copies}-copies-${profile.shape}`, ...profile, status: 'passed',
      workload: {portfolios: workload.portfolioIds.length, instruments: workload.packet.instruments.length,
        openingEvents: workload.packet.openingEvents.length, activityEvents: workload.packet.events.length,
        totalEvents: workload.packet.openingEvents.length + workload.packet.events.length,
        openingLots: workload.openingLots, importedLotIdentities: workload.importedLotIdentities,
        closingOpenLots: report.openTaxLots.length, closingHoldings: report.holdings.length,
        disposalLotRows: report.disposalTaxLots.length, asOf: workload.asOf,
        validateRequestBytes: validate.value.requestBytes, commitRequestBytes: commit.value.requestBytes,
        reportResponseBytes: cold.value.payloadBytes},
      verification: {cashPerPortfolio: '29666.00', navPerPortfolio: '50000.50',
        quantitiesPerPortfolio: {EQ: '145', FUND: '101', BOND: '100'},
        checkedReports: 2 + WARM_SAMPLES, reportDigest, auditHead,
        scope: 'Every closing cash, NAV and holding quantity; stable complete report digest before/after reopen and on warm repeats. Full daily lot/income/return qualification is a separate command.'},
      fixtureInputSha256: workload.inputHashes,
      measurements: {validate: validate.measurement, commit: commit.measurement, afterCommitReport: afterCommit.measurement,
        reopen: reopen.measurement, coldReport: cold.measurement,
        warmReports: {samples: warm, wallMs: distribution(warm.map(sample => sample.wallMs)),
          cpuTotalMs: distribution(warm.map(sample => sample.cpuTotalMs))},
        processPeakRssMiB: process.resourceUsage().maxRSS / 1024},
    };
  } finally {try {await close()} finally {rmSync(temp, {recursive: true, force: true})}}
}

function sourceEvidence() {
  const files: string[] = [];
  const walk = (path: string) => {
    for (const item of readdirSync(path, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = join(path, item.name);
      if (item.isDirectory()) walk(name); else if (item.name.endsWith('.ts')) files.push(name);
    }
  };
  walk(resolve('src'));
  files.push(resolve('package-lock.json'), resolve('tsconfig.json'));
  const hash = createHash('sha256');
  for (const file of files.sort()) hash.update(relative(process.cwd(), file)).update('\0').update(readFileSync(file)).update('\0');
  let gitRevision: string | null = null, gitDirty: boolean | null = null;
  try {
    gitRevision = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    gitDirty = Boolean(execFileSync('git', ['status', '--porcelain'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim());
  } catch { /* Source digest remains available in an exported archive. */ }
  return {gitRevision, gitDirty, sourceSha256: hash.digest('hex'), hashedFiles: files.length,
    hashScope: 'Sorted relative paths and bytes of src/**/*.ts, package-lock.json and tsconfig.json, separated by NUL bytes'};
}

function worker(profile: Profile): Promise<JsonRow> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--worker', JSON.stringify(profile)],
      {stdio: ['ignore', 'pipe', 'inherit']});
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {output += data});
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code !== 0) return reject(new Error(`Benchmark worker failed: exit=${code}, signal=${signal}`));
      try {accept(JSON.parse(output))} catch (error) {reject(error)}
    });
  });
}

async function main(args: string[]) {
  if (args[0] === '--worker') {
    const profile = JSON.parse(args[1]) as Profile;
    assert(Number.isSafeInteger(profile.copies) && profile.copies >= 1 && profile.copies <= MAX_COPIES);
    assert(profile.shape === 'shared' || profile.shape === 'wide');
    process.stdout.write(JSON.stringify(await runProfile(profile)));
    return;
  }
  let copies = [1, 10, 50], output = 'artifacts/benchmark/workflow.json';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help') {
      console.log('Usage: node dist/src/benchmark-workflow.js [--copies 1,10,50] [--output artifacts/benchmark/workflow.json]\nEach copy has four portfolios. Runs shared instruments at every size and a wide universe at the largest size. Copies must be integers from 1 to 50. Output must not already exist.');
      return;
    }
    if (args[i] === '--copies') {
      const value = args[++i]; assert(value && /^\d+(,\d+)*$/.test(value), '--copies requires comma-separated integers');
      copies = [...new Set(value.split(',').map(Number))].sort((a, b) => a - b);
      assert(copies.every(value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_COPIES), '--copies must be between 1 and 50');
    } else if (args[i] === '--output') {
      const value = args[++i]; assert(value && !value.startsWith('--'), '--output requires a path'); output = value;
    } else throw new Error(`Unknown argument ${args[i]}`);
  }
  assert(!existsSync(output), `Refusing to overwrite evidence: ${output}; choose a fresh --output path`);
  const startedAt = new Date().toISOString(), source = sourceEvidence();
  const profiles: Profile[] = [...copies.map(copies => ({copies, shape: 'shared' as const})), {copies: copies.at(-1)!, shape: 'wide'}];
  const results: JsonRow[] = [];
  for (const profile of profiles) {
    process.stderr.write(`Benchmarking ${profile.copies * 4} portfolios, ${profile.shape} instruments...\n`);
    results.push(await worker(profile));
  }
  assert.equal(sourceEvidence().sourceSha256, source.sourceSha256, 'Source changed during the benchmark; rerun after edits stop');
  const artifact = {schemaVersion: 1, status: 'passed', startedAt, completedAt: new Date().toISOString(),
    command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)], source,
    runtime: {node: process.version, platform: process.platform, arch: process.arch, cpuModel: cpus()[0]?.model,
      logicalCpus: cpus().length, hostMemoryMiB: mib(totalmem())},
    methodology: {scope: 'Small synthetic import-to-report smoke benchmark; not a capacity, Pareto-frontier or statistical qualification',
      transport: 'Loopback HTTP; client and server in one Node worker per profile; no parallel profile execution',
      timing: 'End-to-end wall and worker CPU include request serialization, server work, response transfer and client JSON parsing; assertions are outside phase timers',
      cold: 'First report after closing/reopening SQLite and recreating the API service; OS pages, filesystem caches and process JIT are not reset',
      warm: `${WARM_SAMPLES} identical requests after the cold report; observed min/median/max, no confidence intervals`,
      report: 'POST /v1/reports/bundle at 2025-03-31, pinned ledger head, supplied closing prices, includeJournals=false; this is not the historical-return report',
      memory: 'Per-profile fresh-process maximum RSS, including imports, client, server, fixture replication and all phases; not report-only RAM. Host memory/CPU metadata may exceed container limits.',
      data: 'Deterministic replicas of the original synthetic fixture; no expected output is loaded as import state, no real custodian or firm-volume claim',
      qualification: 'Run npm test and npm run qualify before collecting performance evidence; this benchmark does not rerun full daily qualification',
      requestLimitBytes: MAX_REQUEST_BYTES},
    results};
  mkdirSync(dirname(resolve(output)), {recursive: true});
  writeFileSync(output, JSON.stringify(artifact, null, 2) + '\n', {flag: 'wx'});
  console.table(results.map(result => ({profile: result.profile, portfolios: result.workload.portfolios,
    instruments: result.workload.instruments, events: result.workload.totalEvents,
    coldMs: result.measurements.coldReport.wallMs.toFixed(2),
    warmMedianMs: result.measurements.warmReports.wallMs.median.toFixed(2),
    peakRssMiB: result.measurements.processPeakRssMiB.toFixed(1)})));
  console.log(`Passed smoke checks; wrote ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {console.error(error); process.exitCode = 1});
}
