/** Bound inference memory per embedder, including overlapping callers. Queue
 * individual batches so a query can run between batches of a large document. */
export function createBatchedInference(
  batchSize: number,
  infer: (texts: string[]) => Promise<number[][]>,
): (texts: string[]) => Promise<number[][]> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('Embedding batchSize must be a positive safe integer');
  }
  let pending: Promise<unknown> = Promise.resolve();
  return async (texts) => {
    const result: number[][] = [];
    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize);
      const work = pending.then(() => infer(batch));
      // A failed call must not poison later requests.
      pending = work.catch(() => undefined);
      const vectors = await work;
      if (vectors.length !== batch.length) {
        throw new Error(`Embedder returned ${vectors.length} vectors for ${batch.length} texts`);
      }
      result.push(...vectors);
      // Native inference and promise continuations can otherwise starve timers
      // and HTTP handlers across a long document, despite the smaller batches.
      if (start + batchSize < texts.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return result;
  };
}
