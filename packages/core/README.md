# @useremember/core

Headless retrieval engine for [`remember`](../../README.md). It turns Markdown
into ranked, source-cited evidence for humans and agents. Provides:

- **CLI** — `setup | init | index | search | get | list | status | doctor | mcp | tools | capabilities | dev | start`. Formatted output for humans, stable `--json` on every read command for agents.
- **MCP server** (`remember mcp`) — stdio, so Claude Code / Desktop, Cursor, Codex and any MCP client drive the wiki as native tools.
- **HTTP API** (Hono, optional) — `/v1/search`, `/v1/pages`, `/v1/status`, `/v1/doctor`, `/v1/capabilities`, `/v1/tools`, `/v1/openapi.json`.
- **Indexer** — walks Markdown (plus optional PDF and Office formats), parses, chunks, embeds, stores.
- **Pluggable adapters** — `Walker`, `Parser`, `Chunker`, `Embedder`, `Store`, `SearchEngine`, `Reranker`.
- **Deterministic foundation** — planning and reranking are zero-cost passthrough by default; retrieval is BM25 + vector + RRF.

## Status

**v0.4.0.** In this CLI- and MCP-first OSS release,
indexing, SQLite/sqlite-vec storage,
concurrent BM25 + vector retrieval, weighted RRF over a bounded candidate set,
path/heading signals, page-diversity backfill, structured ranking traces,
corpus-health `doctor`, machine-readable `capabilities`, benchmark tooling, and
a native MCP server are implemented. The default planner and reranker are
zero-cost passthrough adapters.

The engine is **CLI + MCP + optional HTTP** — the browser viewer/editor is a Pro
feature and lives outside this package. Built-in connectors were removed in
0.3.0: the corpus is plain Markdown on disk, so your agent (or you) writes into
`content/`. The inert `intent` search parameter is accepted for compatibility
but reaches no stage.

### What it needs to run

Node ≥ 20, macOS or Linux. Windows is not yet verified — CI runs it, but as an
informational job (two native modules plus an ONNX runtime; prebuilt binaries
are not guaranteed for every target).

**Node 20 needs a C++ compiler and Python 3 to install.** `better-sqlite3` 12.10 and later publish no
prebuilt binary for Node 20, so npm compiles it during install (Debian/Ubuntu:
`apt-get install -y python3 make g++`; macOS: `xcode-select --install`). Node 22, 24,
25 and 26 download a prebuilt binary, so prefer one of those.

Local embeddings allocate native memory outside the JavaScript heap, so
`--max-old-space-size` does not cap total memory. Inference now uses batches of
eight texts and yields between batches; measure your own corpus before setting
container limits. The repository's `benchmarks/results/efficiency-2026-09-06/`
records the before/after workload and its limits.

Measured on a 496-document, 2.3 MB Markdown vault (macOS ARM, Node 20,
`bge-small-en-v1.5`): full index 113s → 3,117 chunks in an 11 MB database;
one changed file re-indexed in 360ms; one deleted file in 42ms; warm search
p50 6ms.

### Honest boundary

A result means the corpus contains text that ranked for the query — **not** that
an answer exists. There is no abstention: one was built, measured, and removed
because no threshold proved trustworthy across corpus shapes, so the engine
never withholds a result and never signals "I don't know". `score` is a fused
rank score, comparable only within one result set — never a probability.

The competitive retrieval, evaluation, and future Answer direction is in
[`docs/retrieval-intelligence.md`](../../docs/retrieval-intelligence.md).

## Use as a library

```ts
import { defineConfig, defaults } from '@useremember/core';

export default defineConfig({
  content: './content',
  pipeline: {
    embedder: defaults.embedder.localOnnx(),
    chunker:  defaults.chunker.smartSplit({ size: 900, overlap: 0.15 }),
    store:    defaults.store.sqliteVec({ path: '.remember/index.db' }),
  },
});
```

See the [architecture overview](../../docs/architecture.md) for the full API surface.


## Lower-memory local inference

The normal local embedder limits each inference call to eight texts and shares
one inference queue across concurrent callers. It yields between batches so
queries can run during a large document's indexing. Override the batch size with
`defaults.embedder.localOnnx({ batchSize: 8 })` when measuring a different budget.
Ranking weights, model precision, pooling, and chunking defaults are unchanged.

Single-file indexing still reads and parses the document to refresh metadata.
It skips embedding and chunk/FTS/vector rewrites when the bytes, actual chunk/embedding
inputs, model identity, and stored chunk/FTS/vector counts agree. Existing indexes
receive an additive manifest column; legacy entries acquire a signature on their
next single-file reindex. Library callers can request
`indexer.indexOne(root, path, { force: true })` to rebuild explicitly.

An experimental text-only adapter avoids installing Transformers.js and its
image/browser dependencies. Install its optional peers in the wiki project:

```bash
npm install onnxruntime-node@1.21.0 @huggingface/tokenizers@0.1.3
```

Supply an immutable local BERT/WordPiece model directory containing
`config.json`, `tokenizer.json`, `tokenizer_config.json`, and `onnx/model.onnx`:

```ts
import { defineConfig, defaults } from '@useremember/core';

export default defineConfig({
  pipeline: {
    embedder: defaults.embedder.textOnnx({
      directory: '/absolute/path/to/bge-small-en-v1.5',
      batchSize: 8,
    }),
  },
});
```

Keep the rest of your existing config. This adapter performs no downloads and
an explicit selection stays local even if `OPENAI_API_KEY` is set. It supports
BERT/WordPiece with right padding, right truncation, and mean pooling; other
architectures continue to use the normal adapter. BGE-small is the model verified
by this study; other exports need their own parity checks. Its content-based model
identity causes the normal full reindex when switching adapters or model assets.

For library use, `createTextOnnxEmbedder` is available from
`@useremember/core/embedders/text-onnx`; await creation and call `dispose()` when finished.

`dtype: 'q8'` selects `onnx/model_quantized.onnx` from the supplied directory.
Quantization changes retrieval results and remains opt-in; it is not a
quality-neutral default. Existing installations do not change precision or
inference library automatically.
