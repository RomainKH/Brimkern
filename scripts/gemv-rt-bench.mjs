// Banc ISOLÉ des GEMV multi-lignes (Dawn natif) : vecm/vec2 actuels contre les GEMV tuilés en
// registres (matmul_t_*_rt{M}x{C}), aux formes de LFM2.5-1.2B. Exactitude contre le CPU d'abord.
// ⚠️ Banc isolé = choix du kernel ; le juge reste le forward complet (verify-cost.mjs) puis Chrome.
//   node scripts/gemv-rt-bench.mjs [--rounds=30]
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ROUNDS = Number((process.argv.find((a) => a.startsWith('--rounds=')) || '--rounds=30').slice(9));
const dir = mkdtempSync(join(tmpdir(), 'gemvrt-'));
const src = (p) => JSON.stringify(join(new URL('..', import.meta.url).pathname, p));
writeFileSync(join(dir, 'entry.ts'), `export { WebGpuEngine, dequantQ4KCpu } from ${src('src/lib/webgpu/kernels.ts')};
export { f32ToF16 } from ${src('src/lib/webgpu/cpuRef.ts')};`);
await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'out.mjs'), logLevel: 'error' });
globalThis.location = { search: '' };
const M = await import(pathToFileURL(join(dir, 'out.mjs')).href);
const { create, globals } = await import('webgpu');
Object.assign(globalThis, globals);
const gpu = create([]);
try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }
const eng = new M.WebGpuEngine();
await eng.init();
const G = globalThis;
const rand = (n) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
const q4kWeights = (n, k) => {
  const nb = (n * k) / 256, b = new Uint8Array(nb * 144);
  for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
  for (let j = 0; j < nb; j++) { const dv = new DataView(b.buffer, j * 144); dv.setUint16(0, M.f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, M.f32ToF16(0.005 + Math.random() * 0.01), true); }
  return { w: eng.uploadKq('Q4_K', b), wf: M.dequantQ4KCpu(b, nb) };
};
const q8Weights = async (n, k) => { const f = eng.uploadGpu(rand(n * k)); const w = eng.f32ToQ8Gpu(f, n * k); f.destroy(); return { w, wf: null }; };
const read = async (buf, n) => { const r = eng.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ }); const enc = eng.device.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, r, 0, n * 4); eng.device.queue.submit([enc.finish()]); await r.mapAsync(G.GPUMapMode.READ); const o = new Float32Array(r.getMappedRange().slice(0)); r.unmap(); r.destroy(); return o; };
// Un passage = REPS dispatchs du même GEMV dans un encodeur (amortit soumission/relecture).
const REPS = 100;
const runOld = (fmt, w, ab, m, k, n) => { eng.gemvRtOk = false; const trash = []; const enc = eng.device.createCommandEncoder(); let o; for (let i = 0; i < REPS; i++) o = eng.recMM(enc, trash, ab, w, m, k, n, false); return { enc, trash, o }; };
const runNew = (fmt, w, ab, m, k, n, C) => {
  const trash = []; const enc = eng.device.createCommandEncoder(); let o;
  const name = `matmul_t_${fmt}_rt${m}x${C}`;
  const g = eng.gemvGrid(Math.ceil(n / C));
  for (let i = 0; i < REPS; i++) {
    o = eng.storage(m * n * 4); const dims = eng.uniform([m, k, n, g.stride]); trash.push(o, dims);
    eng.recordPass(enc, name, fmt === 'q4k' ? [dims, ab, w.buf, o] : [dims, ab, w.codes, w.sc, o], g.grid);
  }
  return { enc, trash, o };
};
const time = async (f) => { const t0 = performance.now(); const { enc, trash, o } = f(); eng.device.queue.submit([enc.finish()]); await eng.device.queue.onSubmittedWorkDone(); const dt = (performance.now() - t0) / REPS; return { dt, trash, o }; };
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const SHAPES = [['q4k', 2048, 6144, 'in_proj'], ['q4k', 2048, 8192, 'ffn_up'], ['q8', 8192, 2048, 'ffn_down(int8)'], ['q8', 2048, 65536, 'tête(int8)']];
for (const [fmt, k, n, label] of SHAPES) {
  const { w, wf } = fmt === 'q4k' ? q4kWeights(n, k) : await q8Weights(n, k);
  console.log(`\n${label} ${fmt} k=${k} n=${n}`);
  let base1 = null;
  for (const m of [1, 2, 3, 4, 6, 8, 10, 12, 16]) {
    const a = rand(m * k); const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
    const Cs = [2, 4, 8].filter((c) => m > 1 && m * c <= 32);
    const tOld = [], tNew = Object.fromEntries(Cs.map((c) => [c, []]));
    let errs = '';
    for (let r = 0; r < ROUNDS; r++) {
      const ro = await time(() => runOld(fmt, w, ab, m, k, n)); tOld.push(ro.dt);
      // Référence : CPU sur les poids Q4_K déquantifiés ; int8 : l'ancien kernel (mêmes codes).
      let ref = null;
      if (r === 0) {
        if (wf) { ref = new Float32Array(m * n); for (let i = 0; i < m; i++) for (let c = 0; c < n; c++) { let acc = 0; const wb = c * k, ai = i * k; for (let j = 0; j < k; j++) acc += a[ai + j] * wf[wb + j]; ref[i * n + c] = acc; } }
        else ref = await read(ro.o, m * n);
      }
      eng.release(ro.trash);
      for (const C of Cs) {
        const rn = await time(() => runNew(fmt, w, ab, m, k, n, C)); tNew[C].push(rn.dt);
        if (r === 0) {
          const got = await read(rn.o, m * n);
          let mx = 0, de = 0; for (let i = 0; i < ref.length; i++) { mx = Math.max(mx, Math.abs(ref[i])); de = Math.max(de, Math.abs(ref[i] - got[i])); }
          if (de > 2e-3 * (mx + 1)) errs += ` ✗C${C}(${de.toExponential(1)})`;
        }
        eng.release(rn.trash);
      }
    }
    ab.destroy();
    const o = med(tOld); if (m === 1) base1 = o;
    const bytes = fmt === 'q4k' ? n * k * 144 / 256 : n * k * (1 + 2 / 32);
    console.log(`  m=${String(m).padStart(2)} ancien ${(o * 1000).toFixed(0).padStart(5)} µs (×${(o / base1).toFixed(2)}, ${(bytes / o / 1e6).toFixed(0)} Go/s)` + Cs.map((C) => ` · rt×${C} ${(med(tNew[C]) * 1000).toFixed(0).padStart(5)} µs (×${(med(tNew[C]) / base1).toFixed(2)})`).join('') + errs);
  }
}
process.exit(0);
