import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const native = vi.hoisted(() => ({ create: vi.fn(), run: vi.fn(), release: vi.fn() }));
vi.mock('onnxruntime-node', () => ({
  InferenceSession: { create: native.create },
  Tensor: class { constructor(public type: string, public data: BigInt64Array, public dims: number[]) {} },
}));
vi.mock('@huggingface/tokenizers', () => ({
  Tokenizer: class {
    token_to_id() { return 0; }
    encode(text: string) {
      const ids = [101, ...text.split(' ').filter(Boolean).map((_, i) => i + 1), 102];
      return { ids, attention_mask: ids.map(() => 1), token_type_ids: ids.map(() => 0) };
    }
  },
}));
import { createTextOnnxEmbedder } from '../src/embedders/text-onnx.js';
import { resolveEmbedder } from '../src/api/resolve-embedder.js';
import { embedder as descriptors } from '../src/config/defaults.js';

describe('text-only ONNX adapter', () => {
  let directory: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(path.join(tmpdir(), 'remember-text-onnx-'));
    await mkdir(path.join(directory, 'onnx'));
    await writeFile(path.join(directory, 'onnx/model.onnx'), 'fake model');
    await writeFile(path.join(directory, 'config.json'), JSON.stringify({ model_type: 'bert', hidden_size: 2, max_position_embeddings: 4 }));
    await writeFile(path.join(directory, 'tokenizer_config.json'), JSON.stringify({ model_max_length: 4, pad_token: '[PAD]' }));
    await writeFile(path.join(directory, 'tokenizer.json'), JSON.stringify({ model: { type: 'WordPiece' } }));
    native.create.mockResolvedValue({ inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
      run: native.run, release: native.release });
    native.release.mockResolvedValue(undefined);
    native.run.mockImplementation(async (feeds) => {
      const [batch, length] = feeds.input_ids.dims;
      const data = new Float32Array(batch * length * 2);
      for (let i = 0; i < batch * length; i++) {
        // Padding has deliberately huge hidden values to catch unmasked pooling.
        data[i * 2] = feeds.attention_mask.data[i] ? 3 : 900;
        data[i * 2 + 1] = feeds.attention_mask.data[i] ? 4 : 900;
      }
      return { last_hidden_state: { dims: [batch, length, 2], data } };
    });
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

  it('resolves through product config and keeps an explicit local choice local', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-only-placeholder');
    vi.stubEnv('REMEMBER_EMBEDDER', '');
    const configured = await resolveEmbedder({ pipeline: {
      embedder: descriptors.textOnnx({ directory, batchSize: 1 }),
    } });
    expect(configured.modelId).toMatch(/^text-onnx-v1:/);
    await configured.embed(['a', 'b']);
    expect(native.run).toHaveBeenCalledTimes(2);
    await configured.dispose?.();
  });

  it('masks padding, truncates tokens, and normalizes vectors', async () => {
    const embedder = await createTextOnnxEmbedder({ directory });
    expect(native.create).not.toHaveBeenCalled();
    expect(await embedder.embed([])).toEqual([]);
    expect(native.create).not.toHaveBeenCalled();
    const vectors = await embedder.embed(['short', 'a b c d e']);
    for (const vector of vectors) {
      expect(vector[0]).toBeCloseTo(0.6, 6);
      expect(vector[1]).toBeCloseTo(0.8, 6);
    }
    const feeds = native.run.mock.calls[0]![0];
    expect(feeds.input_ids.dims).toEqual([2, 4]);
    expect(Array.from(feeds.input_ids.data)).toEqual([101n, 1n, 102n, 0n, 101n, 1n, 2n, 3n]);
    expect(Array.from(feeds.attention_mask.data)).toEqual([1n, 1n, 1n, 0n, 1n, 1n, 1n, 1n]);
    await embedder.dispose();
  });

  it('keys actual model and tokenizer bytes and rejects missing q8 assets', async () => {
    const first = await createTextOnnxEmbedder({ directory });
    await writeFile(path.join(directory, 'onnx/model.onnx'), 'different model');
    const second = await createTextOnnxEmbedder({ directory });
    expect(second.modelId).not.toBe(first.modelId);
    await writeFile(path.join(directory, 'tokenizer.json'), JSON.stringify({ model: { type: 'WordPiece' }, changed: true }));
    const third = await createTextOnnxEmbedder({ directory });
    expect(third.modelId).not.toBe(second.modelId);
    await expect(createTextOnnxEmbedder({ directory, dtype: 'q8' })).rejects.toThrow();
    await first.dispose(); await second.dispose(); await third.dispose();
    expect(native.create).not.toHaveBeenCalled();
  });

  it('retries a failed load and validates native output dimensions', async () => {
    native.create.mockRejectedValueOnce(new Error('native load failed'));
    const embedder = await createTextOnnxEmbedder({ directory });
    await expect(embedder.embed(['a'])).rejects.toThrow('native load failed');
    expect(await embedder.embed(['a'])).toHaveLength(1);
    native.run.mockResolvedValueOnce({ last_hidden_state: { dims: [1, 3, 999], data: new Float32Array(3) } });
    await expect(embedder.embed(['a'])).rejects.toThrow('expected float32 hidden states');
    await embedder.dispose();
  });

  it('waits for queued inference before releasing the session', async () => {
    let finish!: () => void;
    native.run.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ last_hidden_state: { dims: [1, 3, 2], data: new Float32Array([3, 4, 3, 4, 3, 4]) } });
    }));
    const embedder = await createTextOnnxEmbedder({ directory });
    const work = embedder.embed(['a']);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const closing = embedder.dispose();
    expect(native.release).not.toHaveBeenCalled();
    await expect(embedder.embed(['b'])).rejects.toThrow('disposed');
    finish();
    await work; await closing; await embedder.dispose();
    expect(native.release).toHaveBeenCalledTimes(1);
  });

  it('fails explicitly for unsupported architectures', async () => {
    await writeFile(path.join(directory, 'config.json'), JSON.stringify({ model_type: 'roberta', hidden_size: 2, max_position_embeddings: 4 }));
    await expect(createTextOnnxEmbedder({ directory })).rejects.toThrow('BERT/WordPiece');
  });
});
