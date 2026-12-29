import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [source, models, profile, output] = process.argv.slice(2);
if (!source || !models || !profile || !output) throw new Error('Usage: oss-gate.mjs <source> <model-cache> <ci|fast> <output>');
const core = path.join(source, 'packages/core');
if (profile === 'fast') {
  const transformers = await import(pathToFileURL(path.join(core, 'node_modules/@huggingface/transformers/dist/transformers.node.mjs')));
  transformers.env.cacheDir = models;
  transformers.env.allowRemoteModels = false;
}
const { benchmarkCommand } = await import(pathToFileURL(path.join(core, 'src/cli/commands/benchmark-cmd.ts')));
await benchmarkCommand([
  '--profile', profile,
  '--corpus', path.join(source, 'examples/sample-wiki/content'),
  '--questions', path.join(source, 'benchmarks/retrieval/sample-wiki.questions.jsonl'),
  '--output', output,
]);
