import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Embedder } from '../types.js';
import { createBatchedInference } from './batched.js';

export interface TextOnnxOptions {
  /** Local, immutable Hugging Face model directory. No network access occurs. */
  directory: string;
  dtype?: 'fp32' | 'q8';
  batchSize?: number;
}

/** Experimental text-only BERT/WordPiece adapter. Assets are supplied locally;
 * their bytes key the index so replacing a model cannot silently mix vectors.
 * Keep the Transformers.js adapter for other architectures and hosted loading.
 * Creation reads/hashes assets; native inference loads lazily on the first call. */
export async function createTextOnnxEmbedder(opts: TextOnnxOptions): Promise<Embedder & {
  readonly maxInputTokens: number;
  dispose(): Promise<void>;
}> {
  if (!opts || typeof opts.directory !== 'string' || !opts.directory.trim()) {
    throw new Error('Text ONNX requires a local model directory');
  }
  const directory = path.resolve(opts.directory);
  const dtype = opts.dtype ?? 'fp32';
  if (dtype !== 'fp32' && dtype !== 'q8') throw new Error('Text ONNX dtype must be fp32 or q8');
  const modelPath = path.join(directory, 'onnx', dtype === 'q8' ? 'model_quantized.onnx' : 'model.onnx');
  const [tokenizerBytes, tokenizerConfigBytes, modelConfigBytes] = await Promise.all([
    readFile(path.join(directory, 'tokenizer.json')),
    readFile(path.join(directory, 'tokenizer_config.json')),
    readFile(path.join(directory, 'config.json')),
  ]);
  const tokenizerJson = JSON.parse(tokenizerBytes.toString());
  const tokenizerConfig = JSON.parse(tokenizerConfigBytes.toString());
  const config = JSON.parse(modelConfigBytes.toString());
  if (config.model_type !== 'bert' || tokenizerJson.model?.type !== 'WordPiece' ||
      (tokenizerConfig.padding_side ?? 'right') !== 'right' ||
      (tokenizerConfig.truncation_side ?? 'right') !== 'right') {
    throw new Error('Text ONNX supports BERT/WordPiece with right padding and truncation only');
  }
  const dim: number = config.hidden_size;
  const maxInputTokens = Math.min(tokenizerConfig.model_max_length, config.max_position_embeddings);
  if (!Number.isSafeInteger(dim) || dim < 1 ||
      !Number.isSafeInteger(maxInputTokens) || maxInputTokens < 2) {
    throw new Error('Text ONNX model must declare a valid hidden_size and token limit');
  }
  const digest = createHash('sha256');
  for (const bytes of [tokenizerBytes, tokenizerConfigBytes, modelConfigBytes]) {
    digest.update(String(bytes.length)).update(':').update(bytes);
  }
  for await (const bytes of createReadStream(modelPath)) digest.update(bytes);
  const modelId = `text-onnx-v1:mean:${digest.digest('hex')}`;
  type Runtime = {
    ort: typeof import('onnxruntime-node');
    session: import('onnxruntime-node').InferenceSession;
    tokenizer: {
      encode(text: string, options: { add_special_tokens: boolean; return_token_type_ids: true }):
        { ids: number[]; attention_mask: number[]; token_type_ids: number[] };
      token_to_id(text: string): number | undefined;
    };
    padId: number;
  };
  let loading: Promise<Runtime> | undefined;
  let closed = false;
  const inFlight = new Set<Promise<number[][]>>();
  async function load(): Promise<Runtime> {
    if (!loading) {
      loading = (async () => {
        let ort: typeof import('onnxruntime-node');
        let tokenizers: typeof import('@huggingface/tokenizers');
        try {
          [ort, tokenizers] = await Promise.all([
            import('onnxruntime-node'), import('@huggingface/tokenizers'),
          ]);
        } catch (cause) {
          throw new Error('Text ONNX requires optional peers onnxruntime-node and @huggingface/tokenizers', { cause });
        }
        const tokenizer = new tokenizers.Tokenizer(tokenizerJson, tokenizerConfig);
        const padToken = tokenizerConfig.pad_token;
        const padId = tokenizer.token_to_id(typeof padToken === 'string' ? padToken : padToken?.content);
        if (padId === undefined) throw new Error('Text ONNX tokenizer has no valid pad token');
        const session = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] });
        const inputs = new Set(['input_ids', 'attention_mask', 'token_type_ids']);
        if (!session.inputNames.includes('input_ids') || !session.inputNames.includes('attention_mask') ||
            session.inputNames.some((name) => !inputs.has(name))) {
          await session.release();
          throw new Error('Unsupported text ONNX inputs; expected BERT token ids and attention mask');
        }
        return { ort, session, tokenizer, padId };
      })();
      loading.catch(() => { loading = undefined; });
    }
    return loading;
  }
  const infer = createBatchedInference(opts.batchSize ?? 8, async (texts) => {
    const { ort, session, tokenizer, padId } = await load();
    const encoded = texts.map((text) => tokenizer.encode(text, {
      add_special_tokens: true, return_token_type_ids: true,
    }));
    // Match Transformers.js v3: truncate the post-processed sequence, then pad
    // to the longest sequence in this batch. Padded positions never enter pooling.
    const length = Math.min(maxInputTokens, Math.max(...encoded.map((item) => item.ids.length)));
    const ids = new BigInt64Array(texts.length * length).fill(BigInt(padId));
    const mask = new BigInt64Array(ids.length);
    const types = new BigInt64Array(ids.length);
    for (let batch = 0; batch < encoded.length; batch++) {
      const item = encoded[batch]!;
      for (let i = 0; i < Math.min(length, item.ids.length); i++) {
        const offset = batch * length + i;
        ids[offset] = BigInt(item.ids[i]!);
        mask[offset] = BigInt(item.attention_mask[i]!);
        types[offset] = BigInt(item.token_type_ids[i]!);
      }
    }
    const feeds: Record<string, import('onnxruntime-node').Tensor> = {
      input_ids: new ort.Tensor('int64', ids, [texts.length, length]),
      attention_mask: new ort.Tensor('int64', mask, [texts.length, length]),
    };
    if (session.inputNames.includes('token_type_ids')) {
      feeds.token_type_ids = new ort.Tensor('int64', types, [texts.length, length]);
    }
    const outputs = await session.run(feeds);
    const output = outputs.last_hidden_state ?? outputs.token_embeddings;
    if (!output || output.dims.length !== 3 || output.dims[0] !== texts.length ||
        output.dims[1] !== length || output.dims[2] !== dim || !(output.data instanceof Float32Array)) {
      throw new Error(`Text ONNX expected float32 hidden states [${texts.length}, ${length}, ${dim}]`);
    }
    const vectors: number[][] = [];
    for (let batch = 0; batch < texts.length; batch++) {
      const vector = new Float32Array(dim);
      let count = 0;
      for (let token = 0; token < length; token++) count += Number(mask[batch * length + token]);
      if (!count) throw new Error('Text ONNX encountered an empty attention mask');
      for (let column = 0; column < dim; column++) {
        let sum = 0;
        for (let token = 0; token < length; token++) {
          sum += output.data[(batch * length + token) * dim + column]! * Number(mask[batch * length + token]);
        }
        vector[column] = sum / count;
      }
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      if (!Number.isFinite(norm) || norm === 0) throw new Error('Text ONNX returned an invalid vector');
      for (let i = 0; i < dim; i++) vector[i] = vector[i]! / norm;
      vectors.push(Array.from(vector));
    }
    return vectors;
  });
  return {
    dim, modelId, maxInputTokens,
    embed(texts) {
      if (closed) return Promise.reject(new Error('Text ONNX embedder is disposed'));
      const work = infer(texts);
      inFlight.add(work);
      work.then(() => inFlight.delete(work), () => inFlight.delete(work));
      return work;
    },
    async dispose() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([...inFlight]);
      const runtime = await loading?.catch(() => undefined);
      await runtime?.session.release();
    },
  };
}
