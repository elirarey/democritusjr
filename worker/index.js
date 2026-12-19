// democritusjr on Cloudflare Workers. The site's pages are the static files
// in public/; this script answers the chat (same address as on Netlify,
// /.netlify/functions/chat) by running the unchanged Netlify chat function.
// Two Netlify-only pieces are swapped in wrangler.jsonc ("alias"):
//   @xenova/transformers → worker/shims/transformers.mjs (same MiniLM model,
//     run by lib/minilm/engine.mjs; weights in public/model/minilm.bin)
//   @netlify/blobs       → worker/shims/blobs.mjs (question counter in KV)
// Secret: ANTHROPIC_API_KEY. Optional vars: METER_SALT, FEEDBACK_PROMPT_AFTER.
import chat from '../netlify/functions/chat.mjs';
import indexData from '../data/index.json';

globalThis.__INDEX_DATA__ = indexData;

export default {
  async fetch(request, env) {
    globalThis.__WORKER_ENV__ = env;
    const url = new URL(request.url);
    if (url.hostname.startsWith('www.')) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === '/.netlify/functions/chat' || url.pathname === '/api/chat') {
      // The chat function reads the visitor's address from Netlify's header.
      const headers = new Headers(request.headers);
      headers.set('x-nf-client-connection-ip', request.headers.get('cf-connecting-ip') || '');
      return chat(new Request(request, { headers }));
    }
    return env.ASSETS.fetch(request);
  },
};
