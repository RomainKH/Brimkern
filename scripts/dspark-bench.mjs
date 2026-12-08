// DSpark (ROADMAP § 34.8), Dawn natif : décodage glouton jeton par jeton CONTRE spéculatif, bras
// alternés, sur les trois prompts de la référence llama.cpp (code, prose, recette).
// Dit : le texte (identique ? premier écart), l'acceptation (à comparer aux comptes de llama.cpp),
// le temps par tour (brouillon D, vérification) et le débit des deux bras.
// ⚠️ Dawn natif = décision interne ; un chiffre publié se mesure dans Chrome (scripts/e2e).
//   node scripts/dspark-bench.mjs <cible.gguf> <drafter.gguf> [--nmax=5] [--n=200] [--rounds=2]
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync, openSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [TGT, DFT] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `=${d}`).split('=').slice(1).join('=');
const NMAX = Number(arg('nmax', 5)), N = Number(arg('n', 200)), ROUNDS = Number(arg('rounds', 2));
const ONLY = arg('only', ''); // 'plain' | 'spec' : un seul bras
const REPO = new URL('..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'dspark-'));
const src = (p) => JSON.stringify(join(REPO, p));
writeFileSync(join(dir, 'entry.ts'), `export { WebGpuEngine } from ${src('src/lib/webgpu/kernels.ts')};
export { parseGguf } from ${src('src/lib/webgpu/ggufParser.ts')};
export { Lfm3Model } from ${src('src/lib/webgpu/lfm3Model.ts')};
export { DsparkDrafter } from ${src('src/lib/webgpu/dsparkDrafter.ts')};
export { DsparkSpec } from ${src('src/lib/webgpu/dsparkSpec.ts')};
export { tokenizerFromGguf } from ${src('src/lib/ggufTokenizer.ts')};
export { formatProfile } from ${src('src/lib/webgpu/gpuProfile.ts')};`);
await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'out.mjs'), logLevel: 'error' });
globalThis.location = { search: process.env.BRIMKERN_FLAGS || '' };
const M = await import(pathToFileURL(join(dir, 'out.mjs')).href);
const { create, globals } = await import('webgpu');
Object.assign(globalThis, globals);
const gpu = create([]);
try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }

const open = async (path) => {
  const fd = openSync(path, 'r');
  const head = Buffer.alloc(64 << 20); readSync(fd, head, 0, head.length, 0);
  const manifest = await M.parseGguf(new Blob([head]));
  return { manifest, source: { bytes: async (off, len) => { const b = Buffer.alloc(len); readSync(fd, b, 0, len, off); return new Uint8Array(b.buffer, b.byteOffset, len); } } };
};
const engine = new M.WebGpuEngine();
await engine.init();
const quiet = console.log; console.log = () => {}; await engine.selfValidate(); console.log = quiet;
console.log(`gates : dspark ${engine.dsparkOk} · gemvRt ${engine.gemvRtOk} · lfm2Graph ${engine.lfm2GraphOk} · attnFullWg ${engine.attnFullWgOk}`);
const T = await open(TGT), D = await open(DFT);
const target = new M.Lfm3Model(engine, T.source, T.manifest);
await target.prewarmGpu();
const drafter = new M.DsparkDrafter(engine, D.source, D.manifest, target);
await drafter.prewarmGpu();
console.log(`drafter : couches cibles ${drafter.targetLayers.join(',')} · masque ${drafter.maskId} · bloc ${drafter.blockSize} · n_max ${NMAX}`);
const spec = new M.DsparkSpec(target, drafter, engine);
const tok = M.tokenizerFromGguf(T.manifest).tokenizer;
const STOPS = [7, 2];

const PROMPTS = [
  'Write a Python function is_prime(n) that returns True if n is prime, with a short docstring.',
  'Explain in about 150 words how a graphics card differs from a central processor.',
  'Give me a short recipe for a French omelette, as a numbered list.',
];
const greedy = (r) => r.ids[0];

async function plain(ids, sid) {
  const t0 = performance.now();
  let r = await target.topKKV(ids, 0, sid, [], 1);
  const tPrefill = performance.now() - t0;
  const out = [r.ids[0]];
  let n = ids.length;
  const t1 = performance.now();
  while (out.length < N && !STOPS.includes(out[out.length - 1])) {
    r = await target.topKKV([out[out.length - 1]], n, sid, [], 1);
    n++; out.push(r.ids[0]);
  }
  return { tokens: out, decodeMs: performance.now() - t1, prefillMs: tPrefill };
}

engine.profiler?.reset(); // BRIMKERN_FLAGS='?gpuprofile=1' --only=spec : où part le temps d'un tour
const rows = [];
for (let round = 0; round < ROUNDS; round++) {
  for (const [pi, p] of PROMPTS.entries()) {
    const ids = tok.encode(`<|startoftext|><|im_start|>user\n${p}<|im_end|>\n<|im_start|>assistant\n`);
    const arms = ONLY ? [ONLY] : (round % 2 ? ['spec', 'plain'] : ['plain', 'spec']);
    const res = {};
    for (const arm of arms) {
      const sid = `${arm}-${round}-${pi}`;
      if (arm === 'plain') res.plain = await plain(ids, sid);
      else {
        const t0 = performance.now();
        const r = await spec.generate(ids, N, STOPS, sid, { nMax: NMAX, K: 1, pick: greedy });
        res.spec = { ...r, wallMs: performance.now() - t0 };
      }
    }
    const P = res.plain, S = res.spec;
    let line = `[${round}] ${p.slice(0, 28)}…`;
    if (P) line += ` | jeton par jeton ${P.tokens.length} j, ${(1000 * (P.tokens.length - 1) / P.decodeMs).toFixed(1)} t/s (${(P.decodeMs / (P.tokens.length - 1)).toFixed(2)} ms/j)`;
    if (S) {
      const st = S.stats, dec = st.draftMs + st.verifyMs;
      line += ` | DSpark ${S.tokens.length} j, ${(1000 * (S.tokens.length - 1) / dec).toFixed(1)} t/s · acceptés ${st.accepted}/${st.drafted} (${(100 * st.accepted / st.drafted).toFixed(1)} %) · ${st.rounds} tours, ${((S.tokens.length - 1) / st.rounds).toFixed(2)} j/tour · brouillon ${(st.draftMs / st.rounds).toFixed(2)} ms, vérif ${(st.verifyMs / st.rounds).toFixed(2)} ms`;
    }
    if (P && S) {
      const k = P.tokens.findIndex((v, i) => v !== S.tokens[i]);
      line += k < 0 && P.tokens.length === S.tokens.length ? ' | texte IDENTIQUE' : ` | écart au jeton ${k < 0 ? Math.min(P.tokens.length, S.tokens.length) : k}`;
    }
    console.log(line);
    if (round === 0 && S) console.log('   ' + JSON.stringify(tok.decode(S.tokens).slice(0, 140)));
    rows.push({ round, pi, plain: P && { n: P.tokens.length, ms: P.decodeMs }, spec: S && { n: S.tokens.length, stats: S.stats } });
  }
}
if (engine.profiler) console.log(M.formatProfile(await engine.profiler.report()));
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(rows));
process.exit(0);
