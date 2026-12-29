import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createSqliteVecStore } from '../src/stores/sqlite-vec.js';
import { createHashEmbedder } from '../src/embedders/hash.js';
import { createIndexer } from '../src/indexer/index.js';
import { createRemarkParser } from '../src/parsers/remark.js';
import { createSmartSplitChunker } from '../src/chunkers/smart-split.js';
import { createFsWalker } from '../src/walkers/fs-walker.js';

describe('single-file embedding reuse', () => {
  let root: string;
  let store: Awaited<ReturnType<typeof createSqliteVecStore>>;
  let options: Parameters<typeof createIndexer>[0];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'remember-reuse-'));
    await writeFile(path.join(root, 'a.md'), '# Alpha\n\nOriginal search text.');
    store = await createSqliteVecStore({ path: path.join(root, 'index.db'), dim: 32 });
    options = {
      store, walker: createFsWalker(), parser: createRemarkParser(),
      chunker: createSmartSplitChunker({ size: 900, overlap: 0.15 }),
      embedder: createHashEmbedder(32),
    };
    vi.spyOn(options.embedder, 'embed');
  });
  afterEach(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  it('reuses across indexer instances while refreshing mtime', async () => {
    await createIndexer(options).indexOne(root, 'a.md');
    const modified = new Date('2026-01-02T03:04:05Z');
    await utimes(path.join(root, 'a.md'), modified, modified);
    const result = await createIndexer(options).indexOne(root, 'a.md');
    expect(result.chunks_added).toBe(0);
    expect(options.embedder.embed).toHaveBeenCalledTimes(1);
    expect((await store.queryPages({})).rows[0]?.last_modified).toBe(modified.toISOString());
    expect((await store.searchBm25('Original', 10)).length).toBe(1);
  });

  it('reuses a complete bulk index without reading the whole manifest', async () => {
    await createIndexer(options).indexAll(root);
    vi.spyOn(store, 'getManifest').mockRejectedValue(new Error('no full scan'));
    await createIndexer(options).indexOne(root, 'a.md');
    expect(options.embedder.embed).toHaveBeenCalledTimes(1);
  });

  it('re-embeds changed bytes and honors force', async () => {
    const indexer = createIndexer(options);
    await indexer.indexOne(root, 'a.md');
    await writeFile(path.join(root, 'a.md'), '# Alpha\n\nReplacement text.');
    await indexer.indexOne(root, 'a.md');
    await indexer.indexOne(root, 'a.md', { force: true });
    expect(options.embedder.embed).toHaveBeenCalledTimes(3);
    expect(await store.searchBm25('Original', 10)).toHaveLength(0);
    expect(await store.searchBm25('Replacement', 10)).toHaveLength(1);
  });

  it('rebuilds when model identity or actual chunk output changes', async () => {
    await createIndexer(options).indexOne(root, 'a.md');
    const embedder = { ...options.embedder, modelId: 'different-model' };
    await createIndexer({ ...options, embedder }).indexOne(root, 'a.md');
    const original = options.chunker.chunk.bind(options.chunker);
    const chunker = { chunk: (input: Parameters<typeof original>[0]) =>
      original(input).map((chunk) => ({ ...chunk, text: `Changed pipeline: ${chunk.text}` })) };
    await createIndexer({ ...options, embedder, chunker }).indexOne(root, 'a.md');
    expect(options.embedder.embed).toHaveBeenCalledTimes(3);
  });

  it.each(['chunks', 'fts_chunks', 'vec_chunks'])('repairs missing %s rows', async (table) => {
    await createIndexer(options).indexOne(root, 'a.md');
    const db = new Database(path.join(root, 'index.db'));
    sqliteVec.load(db);
    if (table === 'chunks') await store.deleteByPath('a.md');
    else db.exec(`DELETE FROM ${table}`);
    db.close();
    expect(await store.getManifestEntry?.('a.md')).toBeUndefined();
    await createIndexer(options).indexOne(root, 'a.md');
    expect(options.embedder.embed).toHaveBeenCalledTimes(2);
    expect((await store.getManifestEntry?.('a.md'))?.chunk_count).toBe(1);
  });

  it('does not trust a legacy manifest without embedding identity', async () => {
    await createIndexer(options).indexOne(root, 'a.md');
    const entry = (await store.getManifest())['a.md']!;
    await store.updateManifest('a.md', entry);
    await createIndexer(options).indexOne(root, 'a.md');
    expect(options.embedder.embed).toHaveBeenCalledTimes(2);
  });

  it('adds the identity column to legacy databases without discarding the index', async () => {
    await createIndexer(options).indexOne(root, 'a.md');
    store.close();
    const db = new Database(path.join(root, 'index.db'));
    db.exec('ALTER TABLE manifest DROP COLUMN embedding_key');
    db.close();
    store = await createSqliteVecStore({ path: path.join(root, 'index.db'), dim: 32 });
    options.store = store;
    expect(await store.searchBm25('Original', 10)).toHaveLength(1);
    expect((await store.getManifestEntry?.('a.md'))?.embedding_key).toBeUndefined();
    await createIndexer(options).indexOne(root, 'a.md');
    expect((await store.getManifestEntry?.('a.md'))?.embedding_key).toMatch(/^[a-f0-9]{64}$/);
    expect(options.embedder.embed).toHaveBeenCalledTimes(2);
  });

  it('supports stores without the optional lookup', async () => {
    const indexer = createIndexer({ ...options, store: { ...store, getManifestEntry: undefined } });
    await indexer.indexOne(root, 'a.md');
    await indexer.indexOne(root, 'a.md');
    expect(options.embedder.embed).toHaveBeenCalledTimes(2);
  });
});
