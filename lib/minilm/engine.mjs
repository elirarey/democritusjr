// A small, dependency-free runner for the all-MiniLM-L6-v2 sentence model
// (the quantized ONNX file transformers.js uses), so the exact same meaning
// matching runs on Cloudflare Workers, where transformers.js/onnxruntime can't.
// It interprets the model's own graph (22 simple operation types) and
// reproduces transformers.js's BERT tokenizer and its
// pipeline('feature-extraction', { pooling: 'mean', normalize: true }).
//
//   const model = createModel(graphJson, weightsArrayBuffer)
//   const vec = model.embed('some text')   // Float32Array(384), L2-normalized

const f32 = Math.fround;

// ---------- tensors ----------
const T = (type, dims, data) => ({ type, dims, data });
const size = (dims) => dims.reduce((a, b) => a * b, 1);
const ARR = { f32: Float32Array, u8: Uint8Array, i8: Int8Array, i32: Int32Array, i64: Float64Array, bool: Uint8Array };

function stridesOf(dims) {
  const s = new Array(dims.length);
  let acc = 1;
  for (let i = dims.length - 1; i >= 0; i--) { s[i] = acc; acc *= dims[i]; }
  return s;
}

// numpy-style broadcasting for element-wise ops
function broadcast(a, b, outType, fn) {
  const nd = Math.max(a.dims.length, b.dims.length);
  const ad = Array(nd - a.dims.length).fill(1).concat(a.dims);
  const bd = Array(nd - b.dims.length).fill(1).concat(b.dims);
  const od = ad.map((x, i) => Math.max(x, bd[i]));
  const n = size(od);
  const out = new ARR[outType](n);
  const A = a.data, B = b.data;
  if (A.length === n && B.length === n) { for (let i = 0; i < n; i++) out[i] = fn(A[i], B[i]); return T(outType, od, out); }
  if (B.length === 1) { const v = B[0]; for (let i = 0; i < n && A.length === n; i++) out[i] = fn(A[i], v); if (A.length === n) return T(outType, od, out); }
  if (A.length === 1) { const v = A[0]; for (let i = 0; i < n && B.length === n; i++) out[i] = fn(v, B[i]); if (B.length === n) return T(outType, od, out); }
  const as = stridesOf(ad).map((s, i) => (ad[i] === 1 ? 0 : s));
  const bs = stridesOf(bd).map((s, i) => (bd[i] === 1 ? 0 : s));
  const idx = new Array(nd).fill(0);
  for (let i = 0; i < n; i++) {
    let ai = 0, bi = 0;
    for (let k = 0; k < nd; k++) { ai += idx[k] * as[k]; bi += idx[k] * bs[k]; }
    out[i] = fn(A[ai], B[bi]);
    for (let k = nd - 1; k >= 0; k--) { if (++idx[k] < od[k]) break; idx[k] = 0; }
  }
  return T(outType, od, out);
}

const normAxis = (axis, nd) => (axis < 0 ? axis + nd : axis);

// erf with ~1e-7 accuracy (W. J. Cody's rational approximations are overkill;
// this is Numerical Recipes' erfc Chebyshev fit, |error| < 1.2e-7)
function erf(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - r : r - 1;
}

// round half to even (ONNX quantization rounding)
function rint(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r;
}

const OPS = {
  Shape: ([x]) => [T('i64', [x.dims.length], Float64Array.from(x.dims))],
  Gather: ([x, ind], a) => {
    const axis = normAxis(a.axis ?? 0, x.dims.length);
    const outer = size(x.dims.slice(0, axis)), inner = size(x.dims.slice(axis + 1)), n = x.dims[axis];
    const I = ind.data, k = I.length;
    const out = new ARR[x.type](outer * k * inner);
    for (let o = 0; o < outer; o++)
      for (let j = 0; j < k; j++) {
        const src = (o * n + (I[j] < 0 ? I[j] + n : I[j])) * inner;
        out.set(x.data.subarray(src, src + inner), (o * k + j) * inner);
      }
    return [T(x.type, [...x.dims.slice(0, axis), ...ind.dims, ...x.dims.slice(axis + 1)], out)];
  },
  Unsqueeze: ([x], a) => {
    const nd = x.dims.length + a.axes.length;
    const axes = a.axes.map((v) => normAxis(v, nd)).sort((p, q) => p - q);
    const d = [...x.dims];
    for (const ax of axes) d.splice(ax, 0, 1);
    return [T(x.type, d, x.data)];
  },
  Concat: (xs, a) => {
    const axis = normAxis(a.axis, xs[0].dims.length);
    const outer = size(xs[0].dims.slice(0, axis));
    const dims = [...xs[0].dims];
    dims[axis] = xs.reduce((s, x) => s + x.dims[axis], 0);
    const out = new ARR[xs[0].type](size(dims));
    let pos = 0;
    for (let o = 0; o < outer; o++)
      for (const x of xs) {
        const chunk = size(x.dims.slice(axis));
        out.set(x.data.subarray(o * chunk, (o + 1) * chunk), pos);
        pos += chunk;
      }
    return [T(xs[0].type, dims, out)];
  },
  Reshape: ([x, shape]) => {
    const s = Array.from(shape.data).map((v, i) => (v === 0 ? x.dims[i] : v));
    const known = s.filter((v) => v !== -1).reduce((p, q) => p * q, 1);
    return [T(x.type, s.map((v) => (v === -1 ? size(x.dims) / known : v)), x.data)];
  },
  Cast: ([x], a) => {
    const to = { 1: 'f32', 6: 'i32', 7: 'i64', 2: 'u8', 3: 'i8', 9: 'bool' }[a.to];
    if (!to) throw new Error('Cast to ' + a.to);
    const out = new ARR[to](x.data.length);
    for (let i = 0; i < out.length; i++) out[i] = to === 'bool' ? (x.data[i] ? 1 : 0) : x.data[i];
    return [T(to, x.dims, out)];
  },
  Add: ([a, b]) => [broadcast(a, b, a.type, a.type === 'f32' ? (x, y) => f32(x + y) : (x, y) => x + y)],
  Sub: ([a, b]) => [broadcast(a, b, a.type, a.type === 'f32' ? (x, y) => f32(x - y) : (x, y) => x - y)],
  Mul: ([a, b]) => [broadcast(a, b, a.type, a.type === 'f32' ? (x, y) => f32(x * y) : (x, y) => x * y)],
  Div: ([a, b]) => [broadcast(a, b, a.type, a.type === 'f32' ? (x, y) => f32(x / y) : (x, y) => Math.trunc(x / y))],
  Pow: ([a, b]) => [broadcast(a, b, a.type, (x, y) => (y === 2 ? f32(x * x) : f32(Math.pow(x, y))))],
  Sqrt: ([x]) => [T('f32', x.dims, x.data.map(Math.sqrt))],
  Erf: ([x]) => [T('f32', x.dims, x.data.map(erf))],
  Slice: ([x, starts, ends, axesT, stepsT]) => {
    const nd = x.dims.length;
    const axes = axesT ? Array.from(axesT.data).map((v) => normAxis(v, nd)) : starts.data.map((_, i) => i);
    const st = new Array(nd).fill(0), en = [...x.dims], sp = new Array(nd).fill(1);
    axes.forEach((ax, i) => {
      const n = x.dims[ax];
      const step = stepsT ? stepsT.data[i] : 1;
      if (step !== 1) throw new Error('Slice step');
      let s = starts.data[i], e = ends.data[i];
      if (s < 0) s += n; if (e < 0) e += n;
      st[ax] = Math.min(Math.max(s, 0), n);
      en[ax] = Math.min(Math.max(e, 0), n);
    });
    const od = en.map((e, i) => Math.max(e - st[i], 0));
    const xs = stridesOf(x.dims);
    const out = new ARR[x.type](size(od));
    const idx = new Array(nd).fill(0);
    for (let i = 0; i < out.length; i++) {
      let src = 0;
      for (let k = 0; k < nd; k++) src += (idx[k] + st[k]) * xs[k];
      out[i] = x.data[src];
      for (let k = nd - 1; k >= 0; k--) { if (++idx[k] < od[k]) break; idx[k] = 0; }
    }
    return [T(x.type, od, out)];
  },
  ReduceMean: ([x], a) => {
    const nd = x.dims.length;
    const axes = a.axes.map((v) => normAxis(v, nd));
    if (axes.length !== 1 || axes[0] !== nd - 1) throw new Error('ReduceMean axes');
    const last = x.dims[nd - 1], rows = x.data.length / last;
    const out = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
      let s = 0;
      for (let k = 0; k < last; k++) s += x.data[r * last + k];
      out[r] = s / last;
    }
    const keep = a.keepdims ?? 1;
    return [T('f32', keep ? [...x.dims.slice(0, -1), 1] : x.dims.slice(0, -1), out)];
  },
  Softmax: ([x], a) => {
    const nd = x.dims.length;
    const axis = normAxis(a.axis ?? 1, nd);
    const inner = size(x.dims.slice(axis)), rows = x.data.length / inner;
    const out = new Float32Array(x.data.length);
    for (let r = 0; r < rows; r++) {
      const o = r * inner;
      let m = -Infinity;
      for (let k = 0; k < inner; k++) m = Math.max(m, x.data[o + k]);
      let s = 0;
      for (let k = 0; k < inner; k++) { const e = Math.exp(x.data[o + k] - m); out[o + k] = e; s += e; }
      for (let k = 0; k < inner; k++) out[o + k] = out[o + k] / s;
    }
    return [T('f32', x.dims, out)];
  },
  Transpose: ([x], a) => {
    const nd = x.dims.length;
    const perm = a.perm || [...Array(nd).keys()].reverse();
    const od = perm.map((p) => x.dims[p]);
    const xs = stridesOf(x.dims);
    const ps = perm.map((p) => xs[p]);
    const out = new ARR[x.type](x.data.length);
    const idx = new Array(nd).fill(0);
    for (let i = 0; i < out.length; i++) {
      let src = 0;
      for (let k = 0; k < nd; k++) src += idx[k] * ps[k];
      out[i] = x.data[src];
      for (let k = nd - 1; k >= 0; k--) { if (++idx[k] < od[k]) break; idx[k] = 0; }
    }
    return [T(x.type, od, out)];
  },
  MatMul: ([a, b]) => [matmul(a, b, 'f32', (A, ai, B, bi) => A[ai] * B[bi])],
  DynamicQuantizeLinear: ([x]) => {
    let mn = 0, mx = 0;
    for (const v of x.data) { if (v < mn) mn = v; if (v > mx) mx = v; }
    const scale = f32((mx - mn) / 255);
    const zp = scale === 0 ? 0 : Math.min(255, Math.max(0, rint(f32(0 - f32(mn / scale)))));
    const q = new Uint8Array(x.data.length);
    if (scale !== 0) for (let i = 0; i < q.length; i++) q[i] = Math.min(255, Math.max(0, rint(f32(x.data[i] / scale)) + zp));
    else q.fill(zp);
    return [T('u8', x.dims, q), T('f32', [], Float32Array.of(scale)), T('u8', [], Uint8Array.of(zp))];
  },
  MatMulInteger: ([a, b, azp, bzp]) => {
    const za = azp ? azp.data[0] : 0;
    return [intMatmul(a, b, za, bzp ? bzp.data : null)];
  },
  DequantizeLinear: ([x, scale, zp]) => {
    if (scale.data.length !== 1) throw new Error('per-axis dequantize');
    const s = scale.data[0], z = zp ? zp.data[0] : 0;
    const out = new Float32Array(x.data.length);
    for (let i = 0; i < out.length; i++) out[i] = f32((x.data[i] - z) * s);
    return [T('f32', x.dims, out)];
  },
};

// batched [.., M, K] x [.., K, N] (B may have fewer batch dims)
function matmul(a, b, outType, _mul) {
  const M = a.dims[a.dims.length - 2], K = a.dims[a.dims.length - 1], N = b.dims[b.dims.length - 1];
  if (b.dims[b.dims.length - 2] !== K) throw new Error('MatMul shapes');
  const batchA = size(a.dims.slice(0, -2)), batchB = size(b.dims.slice(0, -2));
  const batch = Math.max(batchA, batchB);
  const out = new Float32Array(batch * M * N);
  const A = a.data, B = b.data;
  const row = new Float64Array(N);
  for (let bt = 0; bt < batch; bt++) {
    const ao = (batchA === 1 ? 0 : bt) * M * K, bo = (batchB === 1 ? 0 : bt) * K * N, oo = bt * M * N;
    for (let i = 0; i < M; i++) {
      row.fill(0);
      for (let k = 0; k < K; k++) {
        const av = A[ao + i * K + k];
        if (av === 0) continue;
        const bb = bo + k * N;
        for (let j = 0; j < N; j++) row[j] += av * B[bb + j];
      }
      for (let j = 0; j < N; j++) out[oo + i * N + j] = row[j];
    }
  }
  const dims = (a.dims.length >= b.dims.length ? a.dims : b.dims).slice(0, -2).concat([M, N]);
  return T(outType, dims, out);
}

function intMatmul(a, b, za, zb) {
  const M = size(a.dims.slice(0, -1)), K = a.dims[a.dims.length - 1], N = b.dims[b.dims.length - 1];
  if (b.dims.length !== 2 || b.dims[0] !== K) throw new Error('MatMulInteger shapes');
  const A = a.data, B = b.data;
  // weight zero point: one for the whole matrix, or one per output column
  const Bz = new Int32Array(K * N);
  for (let i = 0; i < Bz.length; i++) Bz[i] = B[i] - (zb ? (zb.length === 1 ? zb[0] : zb[i % N]) : 0);
  const out = new Int32Array(M * N);
  const row = new Int32Array(N);
  for (let i = 0; i < M; i++) {
    row.fill(0);
    for (let k = 0; k < K; k++) {
      const av = A[i * K + k] - za;
      if (av === 0) continue;
      const bb = k * N;
      for (let j = 0; j < N; j++) row[j] += av * Bz[bb + j];
    }
    out.set(row, i * N);
  }
  return T('i32', [...a.dims.slice(0, -1), N], out);
}

// ---------- tokenizer (BERT, uncased — mirrors transformers.js v2) ----------
const PUNCT = '\\p{P}\\u0021-\\u002F\\u003A-\\u0040\\u005B-\\u0060\\u007B-\\u007E';
const PRE_RE = new RegExp(`[^\\s${PUNCT}]+|[${PUNCT}]`, 'gu');

function isChinese(cp) {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f);
}
function isControl(ch) {
  if (ch === '\t' || ch === '\n' || ch === '\r') return false;
  return /^\p{Cc}|\p{Cf}|\p{Co}|\p{Cs}$/u.test(ch);
}
function normalize(text) {
  // clean_text
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === 0 || cp === 0xfffd || isControl(ch)) continue;
    out += /^\s$/.test(ch) ? ' ' : ch;
  }
  // handle_chinese_chars
  let o2 = '';
  for (const ch of out) o2 += isChinese(ch.codePointAt(0)) ? ` ${ch} ` : ch;
  // lowercase + strip accents
  return o2.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function makeTokenizer(vocab, maxLength) {
  const map = new Map(Object.entries(vocab));
  const UNK = map.get('[UNK]'), CLS = map.get('[CLS]'), SEP = map.get('[SEP]');
  function wordpiece(word) {
    const chars = [...word];
    if (chars.length > 100) return [UNK];
    const ids = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length, cur = null;
      while (start < end) {
        let sub = chars.slice(start, end).join('');
        if (start > 0) sub = '##' + sub;
        if (map.has(sub)) { cur = map.get(sub); break; }
        end--;
      }
      if (cur === null) return [UNK];
      ids.push(cur);
      start = end;
    }
    return ids;
  }
  return (text) => {
    const words = normalize(text).match(PRE_RE) || [];
    // transformers.js v2 cuts the finished sequence at maxLength (so a long
    // text loses its closing [SEP]); copied exactly to give the same results.
    return [CLS, ...words.flatMap(wordpiece), SEP].slice(0, maxLength);
  };
}

// ---------- model ----------
export function createModel(graph, weights) {
  const consts = {};
  for (const [name, t] of Object.entries(graph.tensors)) {
    if (t.data) consts[name] = T(t.type, t.dims, ARR[t.type].from(t.data));
    else {
      const C = ARR[t.type];
      consts[name] = T(t.type, t.dims, new C(weights, t.off, t.len));
    }
  }
  const tokenize = makeTokenizer(graph.vocab, graph.maxLength);

  function run(ids) {
    const n = ids.length;
    const vals = new Map(Object.entries(consts));
    const feeds = {
      input_ids: T('i64', [1, n], Float64Array.from(ids)),
      attention_mask: T('i64', [1, n], new Float64Array(n).fill(1)),
      token_type_ids: T('i64', [1, n], new Float64Array(n)),
    };
    for (const name of graph.inputs) vals.set(name, feeds[name]);
    for (const node of graph.nodes) {
      const fn = OPS[node.op];
      if (!fn) throw new Error('op ' + node.op);
      const ins = node.i.map((name) => (name ? vals.get(name) : undefined));
      const res = fn(ins, node.a || {});
      node.o.forEach((name, k) => vals.set(name, res[k]));
    }
    return vals.get(graph.output);
  }

  function embed(text) {
    const ids = tokenize(text);
    const h = run(ids); // [1, n, 384]
    const n = h.dims[1], d = h.dims[2];
    const v = new Float32Array(d);
    for (let t = 0; t < n; t++) for (let k = 0; k < d; k++) v[k] += h.data[t * d + k];
    let norm = 0;
    for (let k = 0; k < d; k++) { v[k] /= n; norm += v[k] * v[k]; }
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < d; k++) v[k] /= norm;
    return v;
  }

  return { embed, tokenize };
}
