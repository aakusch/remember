import { createStudyEmbedder } from './backends.mjs';
import { parseArgs } from 'node:util';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const { values } = parseArgs({ options: {
  source: { type: 'string' }, backend: { type: 'string', default: 'local' },
  models: { type: 'string' }, model: { type: 'string', default: 'BAAI/bge-small-en-v1.5' },
  dtype: { type: 'string', default: 'fp32' }, batch: { type: 'string', default: '16' },
  current: { type: 'string' }, output: { type: 'string' }, mode: { type: 'string', default: 'runtime' },
} });
if (!values.source || !values.models || !values.output) throw new Error('--source, --models and --output are required');
const core = path.resolve(values.source, 'packages/core');
const module = (name) => import(pathToFileURL(path.join(core, 'src', name)));
const started = performance.now();
const embedder = await createStudyEmbedder(values);
const texts = [
  '', 'hello', 'café naïve résumé — punctuation!', '🚀 日本語テキスト',
  'CamelCase snake_case ISS-420 auth/v2', 'https://example.test/a?q=value&n=42',
  '  leading and trailing whitespace  ', '<p>ordinary document text</p>',
  'invoice 42 cost 12.99 USD', '[CLS] a literal special token [SEP]',
  'longword'.repeat(100), 'document access permissions '.repeat(300),
];
let measurements;
if (values.mode === 'parity') {
  const mixed = await embedder.embed(texts);
  const singles = [];
  for (const text of texts) singles.push((await embedder.embed([text]))[0]);
  const concurrent = await Promise.all([embedder.embed(texts.slice(0, 5)), embedder.embed(texts.slice(5))]);
  measurements = { texts, mixed, singles, concurrent: concurrent.flat() };
} else {
  await embedder.embed(['warmup']);
  const coldMs = performance.now() - started;
  const document = Array.from({ length: 48 }, (_, index) =>
    `Section ${index}. ${'Security teams review document access and deployment procedures. '.repeat(12 + index % 24)}`);
  const fullStarted = performance.now();
  const indexing = embedder.embed(document);
  const queryScheduled = performance.now() + 10;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const queryStarted = performance.now();
  await embedder.embed(['How are deployment permissions reviewed?']);
  const queryDuringEmbeddingMs = performance.now() - queryStarted;
  const queryIncludingSchedulingMs = performance.now() - queryScheduled;
  const schedulingDelayMs = queryStarted - queryScheduled;
  const vectors = await indexing;
  const embedMs = performance.now() - fullStarted;
  const { createIndexer } = await module('indexer/index.ts');
  const { createSqliteVecStore } = await module('stores/sqlite-vec.ts');
  const { createFsWalker } = await module('walkers/fs-walker.ts');
  const { createRemarkParser } = await module('parsers/remark.ts');
  const { createSmartSplitChunker } = await module('chunkers/smart-split.ts');
  const root = await mkdtemp(path.join(tmpdir(), 'remember-runtime-'));
  await writeFile(path.join(root, 'document.md'), document.map((text, i) => `# Section ${i}\n\n${text}`).join('\n\n'));
  const store = await createSqliteVecStore({ path: path.join(root, 'index.db'), dim: embedder.dim });
  store.reconcileEmbedder(embedder.modelId, embedder.dim);
  let calls = 0;
  const tracked = { ...embedder, embed(texts) { calls++; return embedder.embed(texts); } };
  const indexer = createIndexer({ store, walker: createFsWalker(), parser: createRemarkParser(),
    chunker: createSmartSplitChunker({ size: 900, overlap: 0.15 }), embedder: tracked });
  const initialStarted = performance.now();
  const initial = await indexer.indexOne(root, 'document.md');
  const initialIndexMs = performance.now() - initialStarted;
  const callsBefore = calls;
  const repeats = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    await indexer.indexOne(root, 'document.md');
    repeats.push(performance.now() - start);
  }
  store.close();
  measurements = { coldMs, embedMs, queryDuringEmbeddingMs, queryIncludingSchedulingMs, schedulingDelayMs, initialIndexMs,
    chunks: initial.chunks_added, unchangedIndexMs: repeats, repeatedEmbeddingCalls: calls - callsBefore,
    vectorHash: createHash('sha256').update(JSON.stringify(vectors)).digest('hex') };
}
const report = { backend: values.backend, source: values.source, model: values.model, dtype: values.dtype,
  batch: Number(values.batch), node: process.version, platform: process.platform, arch: process.arch,
  modelId: embedder.modelId, measurements,
  maxRssBytes: process.resourceUsage().maxRSS * 1024, rssBytes: process.memoryUsage().rss,
  elapsedMs: performance.now() - started };
await embedder.dispose?.();
await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, measurements: values.mode === 'parity' ? 'vectors in artifact' : measurements }));
