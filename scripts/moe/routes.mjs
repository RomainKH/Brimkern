// ROADMAP § 34.10 (cache d'experts chauds), mesure 1 : relever le ROUTAGE réel d'un qwen35moe (ids des K experts choisis, par
// couche et par jeton) sur des prompts variés, dans le moteur (Dawn natif, comme la CLI). Le moteur
// n'est pas modifié : on enveloppe engine.recMoeRoute pour copier ses ids dans un tampon lisible.
//   node scripts/moe/routes.mjs <fichier.gguf> <routes.json> [--tokens=200]
//   node scripts/moe/cache-sim.mjs <routes.json>        (taux de réussite selon la politique et la taille)
import { createRequire } from 'node:module';
import { openSync, readSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(join(REPO, 'package.json'));
const { build } = await import(pathToFileURL(req.resolve('esbuild')).href);
const [gguf, outFile] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const N = Number(process.argv.find((a) => a.startsWith('--tokens='))?.split('=')[1] ?? 200);

const PROMPTS = [
  ['py-range', 'Write a Python function that parses an HTTP Range header (bytes=a-b, a-, -n) and returns (start, end) for a given file size. Handle invalid input.'],
  ['ts-debounce', 'Write a TypeScript debounce function with precise generic types, a cancel() method, and a short usage example.'],
  ['sql-index', "Explain what this query does and propose the right index:\nSELECT u.id, count(o.id) FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE o.created_at > now() - interval '30 days' GROUP BY u.id HAVING count(o.id) > 5;"],
  ['bash-fr', 'Écris un script bash qui sauvegarde un dossier dans une archive datée et supprime les archives de plus de 7 jours. Explique chaque étape en français.'],
  ['py-bugfix', 'Find and fix the bug, then explain it:\n```python\ndef chunks(xs, n):\n    return [xs[i:i + n] for i in range(0, len(xs) - n, n)]\n```'],
  ['rust-words', 'Write a Rust function that reverses the order of the words in a String in place, without allocating a new String. Add tests.'],
  ['go-mutex', 'Explain the difference between a mutex and a semaphore, then show a short Go program that limits concurrent downloads to 3.'],
  ['js-async', 'Refactor this to async/await with proper error handling, and explain what changes for the caller:\n```js\nfunction load(url, cb) { fetch(url).then(r => r.json()).then(d => cb(null, d)).catch(e => cb(e)); }\n```'],
];
const fmt = (user) => `<|im_start|>system\nYou are a concise coding assistant.<|im_end|>\n<|im_start|>user\n${user}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`;

const dir = mkdtempSync(join(tmpdir(), 'moetrace-'));
const entry = join(dir, 'entry.ts');
const src = (p) => JSON.stringify(join(REPO, p));
writeFileSync(entry, `export { WebGpuEngine } from ${src('src/lib/webgpu/kernels.ts')};
export { parseGguf } from ${src('src/lib/webgpu/ggufParser.ts')};
export { Qwen35Model } from ${src('src/lib/webgpu/qwen35Model.ts')};
export { tokenizerFromGguf } from ${src('src/lib/ggufTokenizer.ts')};`);
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'out.mjs'), logLevel: 'error', absWorkingDir: REPO });
globalThis.location = { search: process.env.BRIMKERN_FLAGS || '' };
const M = await import(pathToFileURL(join(dir, 'out.mjs')).href);
const { create, globals } = await import(pathToFileURL(req.resolve('webgpu')).href);
Object.assign(globalThis, globals);
const gpu = create([]);
try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }

const fd = openSync(gguf, 'r');
const head = Buffer.alloc(64 << 20); readSync(fd, head, 0, head.length, 0);
const manifest = await M.parseGguf(new Blob([head]));
if (manifest.arch !== 'qwen35moe') throw new Error(`arch ${manifest.arch} : il faut un qwen35moe`);
const source = { bytes: async (off, len) => { const b = Buffer.alloc(len); readSync(fd, b, 0, len, off); return new Uint8Array(b.buffer, b.byteOffset, len); } };
const tok = M.tokenizerFromGguf(manifest).tokenizer;
const md = manifest.metadata;
const E = Number(md['qwen35moe.expert_count']), K = Number(md['qwen35moe.expert_used_count']), L = Number(md['qwen35moe.block_count']);
const STOPS = new Set([Number(md['tokenizer.ggml.eos_token_id']), ...tok.encode('<|im_end|>')]);

const engine = new M.WebGpuEngine();
if (!(await engine.init())) throw new Error('WebGPU indisponible');
const quiet = console.log; console.log = () => {}; await engine.selfValidate(); await engine.ensureFamily('moe'); console.log = quiet;
if (!engine.moeOk) throw new Error('gate moeOk tombé');

// Capture : chaque appel de recMoeRoute (un par couche à experts, dans l'ordre) copie ses ids.
let cap = [];
const orig = engine.recMoeRoute;
engine.recMoeRoute = function (enc, trash, logits, T, e, k, scale) {
  const r = orig.call(this, enc, trash, logits, T, e, k, scale);
  const rb = this.device.createBuffer({ size: T * k * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  enc.copyBufferToBuffer(r.ids, 0, rb, 0, T * k * 4);
  cap.push({ rb, T });
  return r;
};
// Rend [T][couches][K] (u8) pour le dernier passage.
async function drain(T) {
  if (cap.length !== L) throw new Error(`${cap.length} routages capturés, ${L} couches attendues`);
  const out = new Uint8Array(T * L * K);
  for (let l = 0; l < L; l++) {
    const { rb, T: t } = cap[l]; if (t !== T) throw new Error('T incohérent');
    await rb.mapAsync(GPUMapMode.READ); const ids = new Uint32Array(rb.getMappedRange());
    for (let i = 0; i < T; i++) for (let j = 0; j < K; j++) { const v = ids[i * K + j]; if (v >= E) throw new Error(`id ${v} ≥ ${E}`); out[(i * L + l) * K + j] = v; }
    rb.unmap(); rb.destroy();
  }
  cap = [];
  return out;
}

const model = new M.Qwen35Model(engine, source, manifest);
let t0 = performance.now();
await model.prewarmGpu();
console.log(`${gguf.split('/').pop()} · E=${E} K=${K} couches=${L} · poids en VRAM en ${((performance.now() - t0) / 1000).toFixed(0)} s`);
const res = { model: gguf.split('/').pop(), E, K, L, prompts: [] };
const b64 = (u8) => Buffer.from(u8).toString('base64');
for (const [name, user] of PROMPTS) {
  const ids = tok.encode(fmt(user));
  const pre = [];
  let lg;
  for (let i = 0; i < ids.length; i += 256) { const ch = ids.slice(i, i + 256); lg = await model.logitsKV(ch, i, "s"); pre.push(await drain(ch.length)); }
  const preAll = new Uint8Array(pre.reduce((a, b) => a + b.length, 0)); { let o = 0; for (const p of pre) { preAll.set(p, o); o += p.length; } }
  const dec = []; const gen = [];
  let next = 0; for (let i = 1; i < lg.length; i++) if (lg[i] > lg[next]) next = i;
  t0 = performance.now();
  for (let s = 0; s < N; s++) {
    gen.push(next);
    if (STOPS.has(next)) break;
    lg = await model.logitsKV([next], ids.length + s, "s");
    dec.push(await drain(1));
    next = 0; for (let i = 1; i < lg.length; i++) if (lg[i] > lg[next]) next = i;
  }
  const decAll = new Uint8Array(dec.length * L * K); dec.forEach((d, i) => decAll.set(d, i * L * K));
  const s = (performance.now() - t0) / 1000;
  console.log(`${name} : prefill ${ids.length} · décodage ${dec.length} jetons en ${s.toFixed(1)} s (${(dec.length / s).toFixed(1)} tok/s, capture comprise) · « ${tok.decode(gen).slice(0, 70).replace(/\n/g, ' ')}… »`);
  res.prompts.push({ name, prefillLen: ids.length, decodeLen: dec.length, prefill: b64(preAll), decode: b64(decAll) });
  writeFileSync(outFile, JSON.stringify(res));
}
console.log(`routes → ${outFile}`);
process.exit(0);
