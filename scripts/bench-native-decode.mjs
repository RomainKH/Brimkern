#!/usr/bin/env node
// DÉCODAGE NATIF (Dawn, le chemin de la CLI) sur le chemin du SDK : getModel(url) →
// TransformerWebModel.generateResident, glouton, sans pénalité — les bras doivent rendre le MÊME texte
// (empreinte SHA par tir) quand seul l'ordonnancement change.
//   node scripts/bench-native-decode.mjs <arbre> <modèle> [--tokens=160] [--rounds=3] [--arms=A,B] [--flags='?x=0']
// <arbre>  : la racine dont on bundle src/ (le dépôt, ou une copie figée pour qu'un banc en attente du
//            verrou GPU ne bundle pas des sources en cours d'édition).
// <modèle> : `brik` = coder (Qwen3 4B BRIK) servi depuis le cache de plages de la CLI
//            (~/.cache/brimkern/ranges), ou le chemin d'un .gguf local.
// --arms   : bras ALTERNÉS dans le même processus (même GPU, mêmes poids), A B puis B A… Un bras est
//            `-` (témoin) ou des gates du moteur posés entre deux tirs, `bgCacheOk=false+onePassOk=false`
//            — seuls les gates lus À L'ENREGISTREMENT commutent ainsi ; un kill-switch lu à l'init passe
//            par --flags (même valeur pour tous les bras : comparer alors deux processus).
// --flags='?encstat=1' : découpe par jeton (passes, soumissions, enregistrement, attente, bind groups,
//            écritures), cf. src/lib/webgpu/encStat.ts.
import { build } from 'esbuild';
import { openSync, readSync, readdirSync, writeFileSync, mkdtempSync, fstatSync } from 'node:fs';
import { join } from 'node:path'; import { tmpdir, homedir } from 'node:os'; import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const [WT, MODEL] = process.argv.slice(2);
const arg = (k, d) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || `--${k}=${d}`).slice(k.length + 3);
const N = Number(arg('tokens', 200)), ROUNDS = Number(arg('rounds', 3));
const ARMS = arg('arms', '').split(',');
const dir = mkdtempSync(join(tmpdir(), 'nd-')); const e = join(dir, 'e.ts');
const s = (p) => JSON.stringify(join(WT, p));
writeFileSync(e, `export { getModel } from ${s('src/sdk/engineCore.ts')}; export { formatPrompt } from ${s('src/lib/chatFormat.ts')};`);
await build({ entryPoints: [e], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'o.mjs'), logLevel: 'error', external: ['https://*'], define: { 'process.env.NODE_ENV': '"production"' } });

// --- fetch wrapper: .brik served from the CLI range cache, .gguf from a local path ---
const BRIK_URL = 'https://huggingface.co/romainkh14/Qwen3-4B_BRIK/resolve/main/qwen3-4b-q4.brik';
let pieces = null, total = 0, ggufFd = null, ggufSize = 0;
if (MODEL === 'brik') {
  const d = join(homedir(), '.cache/brimkern/ranges/qwen3-4b-q4.brik');
  pieces = readdirSync(d).map((f) => { const m = f.match(/_range_(\d+)-(\d+)\.bin$/); return m && { s: +m[1], e: +m[2], fd: openSync(join(d, f), 'r') }; }).filter(Boolean).sort((a, b) => a.s - b.s);
  total = Math.max(...pieces.map((p) => p.e)) + 1;
} else { ggufFd = openSync(MODEL, 'r'); ggufSize = fstatSync(ggufFd).size; }
const readRange = (s0, e0) => {
  const out = Buffer.alloc(e0 - s0 + 1);
  if (ggufFd != null) { readSync(ggufFd, out, 0, out.length, s0); return out; }
  for (const p of pieces) {
    if (p.e < s0 || p.s > e0) continue;
    const a = Math.max(s0, p.s), b = Math.min(e0, p.e);
    readSync(p.fd, out, a - s0, b - a + 1, a - p.s);
  }
  return out;
};
const URL_ = MODEL === 'brik' ? BRIK_URL : 'https://local.test/model.gguf';
const size = () => (ggufFd != null ? ggufSize : total);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = typeof input === 'string' ? input : input.url;
  if (u.split('?')[0] !== URL_) return realFetch(input, init);
  const h = new Headers(init.headers || (typeof input === 'object' ? input.headers : undefined));
  const method = (init.method || 'GET').toUpperCase();
  const r = h.get('range');
  const base = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', etag: '"local"' };
  if (method === 'HEAD') return new Response(null, { status: 200, headers: { ...base, 'content-length': String(size()) } });
  if (r) {
    const m = r.match(/bytes=(\d+)-(\d*)/); const a = +m[1]; const b = m[2] ? Math.min(+m[2], size() - 1) : size() - 1;
    return new Response(readRange(a, b), { status: 206, headers: { ...base, 'content-range': `bytes ${a}-${b}/${size()}`, 'content-length': String(b - a + 1) } });
  }
  return new Response(readRange(0, size() - 1), { status: 200, headers: { ...base, 'content-length': String(size()) } });
};

globalThis.location = { search: arg('flags', '') };
const M = await import(pathToFileURL(join(dir, 'o.mjs')).href);
const { create, globals } = await import('webgpu'); Object.assign(globalThis, globals);
const gpu = create([]); try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }
const q = console.log; const qi = console.info; console.log = () => {}; console.info = () => {};
const { core } = await M.getModel(URL_);
console.log = q; console.info = qi;
{ const e = core.engine; console.log(`gates: ${['bgCacheOk', 'onePassOk', 'chunkSubmitOk', 'qkNormRopeOk', 'gemvOk', 'subgroupsOk'].map((k) => `${k}=${e[k]}`).join(' ')} · validationFailure=${e.validationFailure ?? '-'} · kvQuant=${e.kvQuant}`); }
const PROMPTS = [
  'Write a Python function that returns the n-th Fibonacci number iteratively, with a docstring.',
  'Explain in five sentences how a graphics card differs from a central processor.',
];
const arch = core.arch || "qwen3";
const res = {}; for (const a of ARMS) res[a] = [];
const shot = async (p) => {
  const prompt = M.formatPrompt([{ role: 'user', content: p }], arch, 'You are a concise assistant.');
  let n = 0, tFirst = 0;
  const text = await core.generateResident(prompt, N, () => { if (n++ === 0) tFirst = performance.now(); }, undefined, { sample: false, repeatPenalty: 1.0, reasoning: false });
  const ms = performance.now() - tFirst;
  return { n, tps: (n - 1) / (ms / 1000), sha: createHash('sha1').update(text).digest('hex').slice(0, 8) };
};
await shot(PROMPTS[0]); // warm-up (pipelines, first-call costs)
for (let r = 0; r < ROUNDS; r++) {
  for (const a of (r % 2 ? [...ARMS].reverse() : ARMS)) {
    const saved = {};
    if (a !== '-') for (const kv of a.split('+')) { const [k, v] = kv.split('='); saved[k] = core.engine[k]; core.engine[k] = v === 'true' ? true : v === 'false' ? false : Number(v); }
    for (const p of PROMPTS) {
      globalThis.__encStat?.reset();
      const x = await shot(p);
      const fr = globalThis.__encStat?.frames();
      if (fr?.length) {
        // Un jeton = les trames relues par la même relecture (même tDone) : plusieurs avec la
        // soumission fractionnée. rec = enregistrement cumulé, wait = attente APRÈS la dernière soumission.
        const by = new Map(); for (const f of fr) if (f.tDone) { if (!by.has(f.tDone)) by.set(f.tDone, []); by.get(f.tDone).push(f); }
        const toks = [...by.values()].slice(2, -1);
        const md = (v) => { const t = [...v].sort((x, y) => x - y); return t[Math.floor(t.length / 2)]; };
        const sum = (g, k) => g.reduce((acc, f) => acc + k(f), 0);
        x.enc = ` · ${md(toks.map((g) => sum(g, (f) => f.passes)))} passes · ${md(toks.map((g) => g.length))} submits · rec ${md(toks.map((g) => sum(g, (f) => f.tSubmit - f.t0))).toFixed(2)} ms · first-part rec ${md(toks.map((g) => g[0].tSubmit - g[0].t0)).toFixed(2)} · wait ${md(toks.map((g) => g[0].tDone - g[g.length - 1].tSubmit)).toFixed(2)} ms · bind ${md(toks.map((g) => sum(g, (f) => f.bindMs))).toFixed(2)} (${md(toks.map((g) => sum(g, (f) => f.binds)))}) · write ${md(toks.map((g) => sum(g, (f) => f.writeMs))).toFixed(2)} (${md(toks.map((g) => sum(g, (f) => f.writes)))})`;
      }
      res[a].push(x.tps);
      console.log(`r${r} ${a.padEnd(16)} ${String(x.n).padStart(4)} tok · ${x.tps.toFixed(2)} tok/s · ${x.sha}${x.enc || ''}`);
    }
    for (const k of Object.keys(saved)) core.engine[k] = saved[k];
  }
}
const med = (v) => { const t = [...v].sort((x, y) => x - y); return t[Math.floor(t.length / 2)]; };
for (const a of ARMS) console.log(`ARM ${a.padEnd(16)} median ${med(res[a]).toFixed(2)} tok/s · min ${Math.min(...res[a]).toFixed(2)} · max ${Math.max(...res[a]).toFixed(2)} · n=${res[a].length}`);
process.exit(0);
