import { createHash } from 'node:crypto';
import type { Chunk, Embedder } from '../types.js';

/** Hash outputs of parsing/chunking, not adapter names: a custom adapter can
 * change behavior without exposing a revision. Never reuse on a legacy stamp. */
export function embeddingKey(embedder: Embedder, chunks: Chunk[], texts: string[]): string {
  return createHash('sha256').update(JSON.stringify([
    1, embedder.modelId, embedder.dim, chunks, texts,
  ])).digest('hex');
}
