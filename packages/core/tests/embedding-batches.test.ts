import { describe, expect, it } from 'vitest';
import { createBatchedInference } from '../src/embedders/batched.js';

describe('bounded inference', () => {
  it('bounds concurrent calls, interleaves requests, and preserves each result order', async () => {
    let active = 0;
    let peak = 0;
    const calls: string[][] = [];
    const infer = createBatchedInference(2, async (texts) => {
      calls.push(texts);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return texts.map((text) => [Number(text)]);
    });
    const [document, query] = await Promise.all([infer(['0', '1', '2', '3', '4']), infer(['9'])]);
    expect(document).toEqual([[0], [1], [2], [3], [4]]);
    expect(query).toEqual([[9]]);
    expect(peak).toBe(1);
    expect(calls).toEqual([['0', '1'], ['9'], ['2', '3'], ['4']]);
  });

  it('recovers after a failed batch and does not infer for empty input', async () => {
    let calls = 0;
    const infer = createBatchedInference(2, async (texts) => {
      calls++;
      if (texts[0] === 'fail') throw new Error('inference failed');
      return texts.map(() => [1]);
    });
    expect(await infer([])).toEqual([]);
    expect(calls).toBe(0);
    await expect(infer(['fail'])).rejects.toThrow('inference failed');
    expect(await infer(['ok'])).toEqual([[1]]);
  });

  it('rejects invalid bounds and incomplete inference output', async () => {
    for (const size of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => createBatchedInference(size, async () => [])).toThrow('batchSize');
    }
    await expect(createBatchedInference(2, async () => [])(['a'])).rejects.toThrow('0 vectors for 1');
  });
});
