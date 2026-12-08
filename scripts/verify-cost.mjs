// Coût d'une passe de vérification sur la cible : forward à T jetons (+ tête sur 1 ou T lignes),
// Dawn natif. Rondes alternées sur T, médianes.
//   node scripts/verify-cost.mjs <cible.gguf> [--rounds=15]   (BRIMKERN_FLAGS='?gemvrt=0' : bras témoin)
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync, openSync, fstatSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const REPO = new URL('..', import.meta.url).pathname;
const gguf = process.argv[2];
const ROUNDS = Number((process.argv.find((a) => a.startsWith('--rounds=')) || '--rounds=15').slice(9));
const dir = mkdtempSync(join(tmpdir(), 'vcost-'));
const src = (p) => JSON.stringify(join(REPO, p));
writeFileSync(join(dir, 'entry.ts'), `export { WebGpuEngine } from ${src('src/lib/webgpu/kernels.ts')};
export { parseGguf } from ${src('src/lib/webgpu/ggufParser.ts')};
export { Lfm3Model } from ${src('src/lib/webgpu/lfm3Model.ts')};`);
await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'out.mjs'), logLevel: 'error' });
globalThis.location = { search: process.env.BRIMKERN_FLAGS || '' };
const M = await import(pathToFileURL(join(dir, 'out.mjs')).href);
const { create, globals } = await import('webgpu');
Object.assign(globalThis, globals);
const gpu = create([]);
try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }
const fd = openSync(gguf, 'r');
const head = Buffer.alloc(64 << 20); readSync(fd, head, 0, head.length, 0);
const manifest = await M.parseGguf(new Blob([head]));
const source = { bytes: async (off, len) => { const b = Buffer.alloc(len); readSync(fd, b, 0, len, off); return new Uint8Array(b.buffer, b.byteOffset, len); } };
const engine = new M.WebGpuEngine();
await engine.init();
const quiet = console.log; console.log = () => {}; await engine.selfValidate(); console.log = quiet;
console.log('gates : gemvM', engine.gemvMOk, '· lfm2Graph', engine.lfm2GraphOk, '· kq', engine.kqOk);
const model = new M.Lfm3Model(engine, source, manifest);
await model.prewarmGpu();
const { d } = manifest.config;
const tiles = await model.getProjectionQ8(d);
const toks = Array.from({ length: 300 }, (_, i) => 1000 + (i * 37) % 5000);
await model.topKKV(toks.slice(0, 256), 0, 's', [], 1);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const Ts = [1, 2, 4, 6, 8, 10, 16];
const fwd = new Map(Ts.map((t) => [t, []])), headT = new Map(Ts.map((t) => [t, []]));
for (let r = 0; r < ROUNDS; r++) {
  for (const T of (r % 2 ? [...Ts].reverse() : Ts)) {
    // forward T jetons à pastLen 256 (l'état récurrent avance : sans effet sur le temps)
    let t0 = performance.now();
    await model.topKKV(toks.slice(0, T), 256, 's', [], 1);
    fwd.get(T).push(performance.now() - t0);
    // tête seule sur T lignes
    const hid = engine.storage(T * d * 4);
    const trash = [hid];
    t0 = performance.now();
    const enc = engine.device.createCommandEncoder();
    const lg = model.recordHead(enc, trash, hid, T, tiles);
    engine.device.queue.submit([enc.finish()]);
    await engine.readBack(lg, 4 * 64);
    headT.get(T).push(performance.now() - t0);
    engine.release(trash);
  }
}
const b1 = med(fwd.get(1));
for (const T of Ts) console.log(`T=${String(T).padStart(2)} : forward+tête(1) ${med(fwd.get(T)).toFixed(2)} ms (×${(med(fwd.get(T)) / b1).toFixed(2)}) · tête seule sur T lignes ${med(headT.get(T)).toFixed(2)} ms`);
process.exit(0);
