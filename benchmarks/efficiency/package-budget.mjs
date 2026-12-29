// Compare complete consumer installs; never prune another package's files.
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const { values } = parseArgs({ options: {
  source: { type: 'string' }, output: { type: 'string' }, scratch: { type: 'string' },
  cache: { type: 'string' },
} });
for (const key of ['source', 'output', 'scratch', 'cache']) if (!values[key]) throw new Error(`--${key} required`);
const scratch = path.resolve(values.scratch);
await mkdir(scratch, { recursive: true });
const env = { ...process.env, npm_config_cache: path.resolve(values.cache), CI: '1' };
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error ?? result.stderr}`);
  return result.stdout;
}
const core = path.join(values.source, 'packages/core');
const [packed] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch], core));
const entries = packed.files.map((file) => file.path);
for (const required of ['dist/embedders/text-onnx.js', 'dist/embedders/text-onnx.d.ts', 'dist/embedders/batched.js', 'dist/indexer/embedding-key.js']) {
  if (!entries.includes(required)) throw new Error(`Missing packed module: ${required}`);
}
if (entries.some((file) => /^(src|tests|benchmarks|node_modules)\//.test(file))) throw new Error('Unexpected private/development files in package');
const report = { source: values.source, node: process.version, platform: process.platform, arch: process.arch,
  package: { name: packed.name, bytes: packed.size, unpackedBytes: packed.unpackedSize, fileCount: packed.entryCount }, tiers: {} };
for (const [tier, dependencies] of [
  ['base', []],
  ['semantic', ['@huggingface/transformers@3.8.1']],
  ['slim', ['onnxruntime-node@1.21.0', '@huggingface/tokenizers@0.1.3']],
]) {
  const consumer = path.join(scratch, tier);
  await mkdir(consumer, { recursive: true });
  await writeFile(path.join(consumer, 'package.json'), JSON.stringify({ name: `remember-budget-${tier}`, private: true, type: 'module' }));
  const started = performance.now();
  run('npm', ['install', '--save-exact', '--omit=dev', '--no-audit', '--no-fund', path.join(scratch, packed.filename), ...dependencies], consumer);
  const installMs = performance.now() - started;
  const lock = JSON.parse(await readFile(path.join(consumer, 'package-lock.json'), 'utf8'));
  const packageCount = Object.keys(lock.packages).filter((key) => key.startsWith('node_modules/')).length;
  const allocatedKiB = Number(run('du', ['-sk', 'node_modules'], consumer).trim().split(/\s+/)[0]);
  run(process.execPath, ['--input-type=module', '-e', `await import('${packed.name}'); await import('${packed.name}/embedders/text-onnx');`], consumer);
  run(process.execPath, ['node_modules/' + packed.name + '/bin/remember.js', '--version'], consumer);
  if (tier === 'slim' && (lock.packages['node_modules/@huggingface/transformers'] || lock.packages['node_modules/sharp'] || lock.packages['node_modules/onnxruntime-web'])) {
    throw new Error('Slim install unexpectedly includes Transformers/image/browser dependencies');
  }
  report.tiers[tier] = { allocatedBytes: allocatedKiB * 1024, packageCount, installMs,
    versions: Object.fromEntries(Object.entries(lock.packages).filter(([key]) => key).map(([key, info]) => [key, info.version])) };
  console.log(JSON.stringify({ package: packed.name, tier, allocatedBytes: allocatedKiB * 1024, packageCount }));
}
await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`);
