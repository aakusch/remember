# OSS efficiency evidence — 2026-09-06

## Result and decisions

Default local inference now uses at most eight texts per batch, serializes concurrent
inference calls, and yields between batches. Single-file indexing reuses complete
embedding rows when the source, model and actual chunk inputs agree. Metadata is
still refreshed. Neither ranking weights nor the default model/precision changed.

The optional text-only adapter uses local model assets and optional peers. It is
configurable through `defaults.embedder.textOnnx`. Quantization stays opt-in.
No transitive dependency is deleted or pruned by installation scripts.

## Runtime measurement

One generated 48-chunk workload, macOS ARM64 / Node 25.8.1, warm model files, BGE-small
fp32. Three consecutive unchanged-file updates within each process. This is a
workload-specific measurement, not a statistical estimate or a container guarantee.

| Metric | Before | After (batch 8) |
|---|---:|---:|
| Peak process RSS | 1635.1 MiB | 596.0 MiB |
| Initial file indexing | 2815.0 ms | 2584.2 ms |
| Median unchanged-file update | 2818.9 ms | 12.8 ms |
| Embedding calls for 3 unchanged updates | 3 | 0 |
| Query embedding, including timer scheduling delay | 3082.7 ms | 284.7 ms |

Peak RSS fell 63.5% on this workload. The generated
document vectors were byte-identical. `runtime-*.json` is the raw evidence;
`comparison.json` gives exact deltas. The old source ignores the requested `batch`
argument recorded in the harness metadata: its effective batch was unbounded.

## Complete consumer install sizes

Fresh installs of the packed product, no workspace symlinks, no platform pruning.
These numbers include the engine and all installed dependencies, exclude model
assets, and use filesystem allocation (`du -sk`). Registry resolutions and versions
are retained in `package-budget.json`. Install timings include different cache states
and must not be used as a cold-install speed comparison.

| Install | Allocated size | Packages |
|---|---:|---:|
| base | 45.8 MiB | 205 |
| semantic | 423.8 MiB | 278 |
| slim | 259.7 MiB | 231 |

The optional slim install is 38.7% smaller than
the Transformers.js 3.8.1 install with the same engine. Model files are additional
for both; `model-assets.json` records their bytes and checksums.

## Correctness and scope

Both the deterministic hash gate and the real BGE sample-wiki gate reproduce all
30 per-case records (ordered results/candidates and metrics), excluding latency.
The hash profile is a wiring gate, not evidence of semantic quality. Sample-wiki is
saturated: these runs establish non-regression, not a retrieval improvement.

Twelve adversarial input strings cover Unicode, special tokens, empty text,
mixed lengths, and truncation. fp32 slim/local comparisons include batched,
single-input, and concurrent calls. Raw vectors and maximum differences are recorded.
These measurements do not establish parity for every BERT export or every platform.

The manifest gains one optional 64-character embedding signature per file. A legacy
entry is re-embedded on its next single-file update; the migration retains search
rows. The single-path lookup checks lexical/vector completeness and custom stores
without the optional method retain unconditional reindexing. Force, changed bytes,
changed chunk outputs, model identity, missing rows, metadata refresh, legacy-schema
migration, padding, truncation, failure recovery, disposal and config resolution
have regression coverage.

## Reproduction

Use `benchmarks/efficiency/runtime.mjs` with the appropriate source checkout and
its installed `tsx` loader. Compare an unmodified baseline checkout with this
candidate, keeping model cache, generated workload and precision fixed:

```sh
node --import ./packages/core/node_modules/tsx/dist/loader.mjs \
  benchmarks/efficiency/runtime.mjs --source /absolute/path/to/checkout \
  --models /absolute/path/to/model-cache --backend local --batch 8 \
  --output /tmp/runtime.json
```

The cache layout is `<cache>/BAAI/bge-small-en-v1.5/` and
`<cache>/Xenova/bge-small-en-v1.5/`, with the model files recorded in
`model-assets.json`. Add `--mode parity` for the adversarial-vector probe, or
`--backend slim` for the text-only adapter. The alternative runtime uses
`--backend current --current /absolute/path/to/transformers.node.mjs` from
Transformers.js 4.2.0. Dependencies are recorded in the package budget; no benchmark
script installs or removes dependencies implicitly.

`package-budget.mjs` explicitly installs three fresh consumer tiers when invoked;
it takes `--source`, `--scratch`, `--cache`, and `--output`. Build first.

`oss-gate.mjs <source> <model-cache> <ci|fast> <output>` runs the existing OSS
benchmark command with offline model loading. The unmodified baseline is `cc21ab3`.
Both packed base and slim imports and CLI version checks passed in fresh consumers.
