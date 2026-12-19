// Stand-in for @xenova/transformers on Cloudflare (which can't run it): the
// same MiniLM model, run by lib/minilm/engine.mjs. The weights are a static
// file (public/model/minilm.bin) loaded once per Worker instance.
import { createModel } from '../../lib/minilm/engine.mjs';
import graph from '../../data/minilm.json';

export const env = {};
let modelPromise = null;

function getModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const assets = globalThis.__WORKER_ENV__.ASSETS;
      const res = await assets.fetch('https://assets.local/model/minilm.bin');
      if (!res.ok) throw new Error('model weights missing: ' + res.status);
      return createModel(graph, await res.arrayBuffer());
    })().catch((err) => { modelPromise = null; throw err; });
  }
  return modelPromise;
}

export async function pipeline() {
  const model = await getModel();
  return async (text) => ({ data: model.embed(text) });
}
