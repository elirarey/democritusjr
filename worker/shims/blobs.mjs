// Stand-in for @netlify/blobs on Cloudflare: the question counter is kept in
// Workers KV (binding METER) instead of Netlify Blobs.
export function getStore() {
  const kv = globalThis.__WORKER_ENV__.METER;
  return {
    get: (key, opts) => kv.get(key, opts && opts.type === 'json' ? 'json' : 'text'),
    setJSON: (key, value) => kv.put(key, JSON.stringify(value)),
  };
}
