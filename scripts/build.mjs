import {spawnSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const lock = join(root, '.build-lock');
const stage = join(root, '.build-' + randomUUID());
const previous = join(root, '.build-previous-' + randomUUID());
const output = join(root, 'dist');
try { mkdirSync(lock); }
catch { throw new Error('A build is already running, or .build-lock remains from an interrupted build.'); }
writeFileSync(join(lock, 'pid'), String(process.pid));
let moved = false;
try {
  if (existsSync(output) && (!lstatSync(output).isDirectory() || lstatSync(output).isSymbolicLink())) {
    throw new Error('Refusing to replace a dist path that is not a regular directory.');
  }
  const compiler = join(root, 'node_modules/typescript/bin/tsc');
  const result = spawnSync(process.execPath, [compiler, '-p', join(root,'tsconfig.json'), '--outDir', stage],
    {cwd:root, stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('TypeScript compilation failed; previous dist is unchanged.');
  if (existsSync(output)) {renameSync(output, previous); moved = true;}
  try {renameSync(stage, output);}
  catch(error) {if (moved) renameSync(previous, output); moved = false; throw error;}
  if (moved) {rmSync(previous, {recursive:true,force:true}); moved = false;}
} finally {
  rmSync(stage, {recursive:true,force:true});
  rmSync(lock, {recursive:true,force:true});
}
