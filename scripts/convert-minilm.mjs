// One-off: turn the ONNX model file into (1) a small graph description + the
// vocabulary (JSON, goes in the code) and (2) one binary file with the large
// weights (goes with the site's static files). Run from a project folder that
// has onnx-proto and the cached model:
//   node convert.mjs <model.onnx> <tokenizer.json> <out.json> <out.bin>
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(process.cwd() + '/');
const { onnx } = require('onnx-proto');

const [modelPath, tokPath, outJson, outBin] = process.argv.slice(2);
const m = onnx.ModelProto.decode(fs.readFileSync(modelPath));
const g = m.graph;

const DT = { 1: 'f32', 2: 'u8', 3: 'i8', 6: 'i32', 7: 'i64', 9: 'bool' };
const num = (v) => (typeof v === 'object' && v !== null && 'low' in v ? Number(BigInt.asIntN(64, (BigInt(v.high >>> 0) << 32n) | BigInt(v.low >>> 0))) : Number(v));

function tensorBytes(t) {
  const type = DT[t.dataType];
  if (!type) throw new Error('dtype ' + t.dataType + ' in ' + t.name);
  const dims = t.dims.map(num);
  const n = dims.reduce((a, b) => a * b, 1);
  let arr;
  const raw = t.rawData && t.rawData.length ? t.rawData : null;
  const buf = raw ? raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) : null;
  if (type === 'f32') arr = raw ? new Float32Array(buf) : Float32Array.from(t.floatData);
  else if (type === 'u8') arr = raw ? new Uint8Array(buf) : Uint8Array.from(t.int32Data);
  else if (type === 'i8') arr = raw ? new Int8Array(buf) : Int8Array.from(t.int32Data);
  else if (type === 'i32') arr = raw ? new Int32Array(buf) : Int32Array.from(t.int32Data);
  else if (type === 'i64') arr = raw ? Float64Array.from(new BigInt64Array(buf), Number) : Float64Array.from(t.int64Data.map(num));
  else throw new Error('unsupported ' + type);
  if (arr.length !== n) throw new Error(`size mismatch ${t.name}: ${arr.length} vs ${n}`);
  return { type, dims, arr };
}

const chunks = [];
let offset = 0;
const tensors = {};
function addTensor(name, t) {
  const { type, dims, arr } = tensorBytes(t);
  if (arr.length <= 64) {
    tensors[name] = { type, dims, data: Array.from(arr) };
    return;
  }
  // i64 stored as f64 in the binary (values are small integers).
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  const pad = (8 - (offset % 8)) % 8;
  if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
  tensors[name] = { type, dims, off: offset, len: arr.length };
  chunks.push(bytes);
  offset += bytes.byteLength;
}
for (const t of g.initializer) addTensor(t.name, t);

const nodes = [];
for (const n of g.node) {
  if (n.opType === 'Constant') {
    addTensor(n.output[0], n.attribute.find((a) => a.name === 'value').t);
    continue;
  }
  const a = {};
  for (const at of n.attribute) {
    if (at.ints && at.ints.length) a[at.name] = at.ints.map(num);
    else if (at.type === 2) a[at.name] = num(at.i);
    else if (at.type === 1) a[at.name] = at.f;
    else throw new Error('attr ' + n.opType + '.' + at.name);
  }
  nodes.push({ op: n.opType, i: n.input, o: n.output, a });
}

const tok = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
const out = {
  source: 'Xenova/all-MiniLM-L6-v2 onnx/model_quantized.onnx',
  inputs: g.input.map((i) => i.name),
  output: g.output[0].name,
  nodes,
  tensors,
  vocab: tok.model.vocab,
  maxLength: 512,
};
fs.writeFileSync(outJson, JSON.stringify(out));
fs.writeFileSync(outBin, Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
console.log(`nodes ${nodes.length}, tensors ${Object.keys(tensors).length}, weights ${(offset / 1e6).toFixed(1)} MB, json ${(fs.statSync(outJson).size / 1e6).toFixed(2)} MB`);
