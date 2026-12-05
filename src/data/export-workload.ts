import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkload, resolveWorkload, type WorkloadShape, type WorkloadSize, type WorkloadMethod, type WorkloadConfig } from './workloads.js';

/** Export an inspectable, replayable corpus without holding its events in memory. */
export async function exportWorkload(config: WorkloadConfig, directory: string) {
  const book = buildWorkload(config), output = resolve(directory);
  await mkdir(dirname(output), { recursive: true });
  // Refuse to overwrite a prior corpus or its evidence.
  await mkdir(output);
  const eventTypes: Record<string, number> = {}, files: Record<string, { bytes: number; sha256: string }> = {};
  const save = async (name: string, value: unknown) => {
    const bytes = JSON.stringify(value, null, 2) + '\n';
    await writeFile(resolve(output, name), bytes);
    files[name] = { bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const temporaryEvents = resolve(output, 'events.ndjson.partial');
  const stream = createWriteStream(temporaryEvents, { flags: 'wx' });
  // Attach rejection handling immediately so an asynchronous write failure is observed.
  const completion = finished(stream); completion.catch(() => {});
  const eventHash = createHash('sha256');
  let count = 0, bytes = 0, firstEffectiveDate: string | undefined, lastEffectiveDate: string | undefined;
  try {
    await save('instruments.json', book.instruments);
    await save('prices.json', book.prices);
    for (const event of book.events) {
      const line = JSON.stringify(event) + '\n';
      if (!stream.write(line)) await once(stream, 'drain');
      eventHash.update(line); bytes += Buffer.byteLength(line); count++;
      eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
      firstEffectiveDate ??= event.effectiveDate; lastEffectiveDate = event.effectiveDate;
    }
    stream.end(); await completion;
    await rename(temporaryEvents, resolve(output, 'events.ndjson'));
    files['events.ndjson'] = { bytes, sha256: eventHash.digest('hex') };
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const generatorFiles: Record<string, string> = {};
    for (const name of ['workloads', 'workload-profiles', 'seed', 'generator']) {
      const source = await readFile(new URL(`./${name}.${extension}`, import.meta.url));
      generatorFiles[`${name}.${extension}`] = createHash('sha256').update(source).digest('hex');
    }
    const seedBytes = await readFile(book.seedPath);
    const manifest = { version: 1, status: 'complete', createdAt: new Date().toISOString(), config: book.config,
      asOf: book.asOf, events: count, eventTypes, firstEffectiveDate, lastEffectiveDate, files, generatorFiles,
      seed: { path: book.seedPath, sha256: createHash('sha256').update(seedBytes).digest('hex') }, notes: book.notes };
    await writeFile(resolve(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  } catch (error) {
    stream.destroy(); await completion.catch(() => {});
    await writeFile(resolve(output, 'manifest.json'), JSON.stringify({ version: 1, status: 'failed', config, eventsWritten: count,
      error: error instanceof Error ? error.message : String(error), files }, null, 2) + '\n');
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2), allowed = new Set(['--shape', '--size', '--method', '--seed', '--transactions', '--portfolios', '--instruments', '--holdings-per-portfolio', '--out']);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!allowed.has(key) || !value || value.startsWith('--') || values.has(key)) throw new Error(`Invalid argument ${key}`);
    values.set(key, value);
  }
  const overrides: Parameters<typeof resolveWorkload>[2] = {};
  for (const [flag, key] of [['--seed', 'seed'], ['--transactions', 'transactions'], ['--portfolios', 'portfolios'], ['--instruments', 'instruments'], ['--holdings-per-portfolio', 'holdingsPerPortfolio']] as const) {
    if (values.has(flag)) overrides[key] = Number(values.get(flag));
  }
  if (values.has('--method')) overrides.method = values.get('--method') as WorkloadMethod;
  const config = resolveWorkload((values.get('--shape') ?? 'concentrated-active') as WorkloadShape, (values.get('--size') ?? 'small') as WorkloadSize, overrides);
  const directory = values.get('--out') ?? `artifacts/workloads/corpora/${config.shape}-${config.size}-${config.method}-${config.seed}`;
  const manifest = await exportWorkload(config, directory);
  console.log(JSON.stringify({ directory: resolve(directory), status: manifest.status, events: manifest.events, eventTypes: manifest.eventTypes }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
