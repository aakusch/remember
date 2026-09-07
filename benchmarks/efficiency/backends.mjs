import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function createStudyEmbedder(values) {
const core = path.resolve(values.source, 'packages/core');
const module = (name) => import(pathToFileURL(path.join(core, 'src', name)));
let embedder;
if (values.backend === 'slim') {
  const { createTextOnnxEmbedder } = await module('embedders/text-onnx.ts');
  embedder = await createTextOnnxEmbedder({ directory: path.join(values.models, values.model),
    dtype: values.dtype, batchSize: Number(values.batch) });
} else {
  const transformersPath = values.backend === 'current' ? values.current :
    path.join(core, 'node_modules/@huggingface/transformers/dist/transformers.node.mjs');
  const transformers = await import(pathToFileURL(transformersPath));
  transformers.env.cacheDir = values.models;
  transformers.env.allowRemoteModels = false;
  if (values.backend === 'current') {
    const pipe = await transformers.pipeline('feature-extraction', values.model, { dtype: values.dtype });
    const { createBatchedInference } = await module('embedders/batched.ts');
    embedder = { dim: 384, modelId: `current:${values.model}:${values.dtype}`, maxInputTokens: 512,
      embed: createBatchedInference(Number(values.batch), async (texts) => {
        const result = await pipe(texts, { pooling: 'mean', normalize: true });
        return result.tolist();
      }), dispose: () => pipe.dispose() };
  } else {
    const { createLocalOnnxEmbedder } = await module('embedders/local-onnx.ts');
    embedder = createLocalOnnxEmbedder({ model: values.model, dim: 384,
      dtype: values.dtype, batchSize: Number(values.batch) });
  }
}
return embedder;
}
