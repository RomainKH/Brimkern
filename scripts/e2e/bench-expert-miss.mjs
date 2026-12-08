// Micro-banc ROADMAP § 34.10 (cache d'experts chauds, mesure 2) : ce que coûte un DÉFAUT de cache
// d'experts dans Chrome — lire l'expert dans OPFS, le poser sur le GPU, et savoir côté CPU lesquels
// une couche veut. Pas de build ni de serveur Next : une page servie ici (OPFS exige une origine).
//   node scripts/e2e/bench-expert-miss.mjs
// Un expert de coder-max (qwen35moe, 128 experts, top-8, 40 couches) = 3 tranches dans 3 tenseurs
// distincts : gate 576 Ko (Q4_K 512×2048), up 576 Ko, down 840 Ko (Q6_K 2048×512) → 1,95 Mo.
// Tout se passe dans un worker (OPFS synchrone, WebGPU) : c'est là que vit le moteur du SDK.
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { CHROME } from './chrome.mjs';

const WORKER = String.raw`
const SL = [589824, 589824, 860160]; const EX = SL[0] + SL[1] + SL[2];
const FILE = 2 * 1024 ** 3, REG = Math.floor(FILE / 3);
const NEXP = Math.floor(REG / SL[2]);
const SLOTS = 117; // 117 × 1,95 Mo = 239 Mo < maxBufferSize par défaut
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
const off = (r, e) => r * REG + e * SL[r];
onmessage = async () => { try { postMessage({ ok: true, r: await run() }); } catch (e) { postMessage({ ok: false, e: String(e && e.stack || e) }); } };

async function run() {
  const out = {};
  const ad = await navigator.gpu.requestAdapter();
  const dev = await ad.requestDevice();
  out.adapter = ad.info ? ad.info.vendor + ' ' + ad.info.architecture : '?';
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle('experts.bin', { create: true });
  let h = await fh.createSyncAccessHandle();
  let t = performance.now();
  const chunk = new Uint8Array(64 << 20); for (let i = 0; i < chunk.length; i += 4096) chunk[i] = i & 255;
  for (let o = 0; o < FILE; o += chunk.length) h.write(chunk, { at: o });
  h.flush();
  out.write_GBps = FILE / 1e9 / ((performance.now() - t) / 1000);

  const slots = dev.createBuffer({ size: SLOTS * EX, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const bufs = SL.map((n) => new Uint8Array(n));
  const N = 400;
  const seq = () => Array.from({ length: N }, () => Math.floor(rnd() * NEXP));

  // (a) lecture OPFS synchrone seule, deux passes (le fichier vient d'être écrit : cache de pages chaud)
  for (const pass of ['a1', 'a2']) {
    const s = seq(); const per = [];
    for (const e of s) { const t0 = performance.now(); for (let r = 0; r < 3; r++) h.read(bufs[r], { at: off(r, e) }); per.push(performance.now() - t0); }
    out['read_' + pass] = { ms_med: med(per), ms_p90: q(per, 0.9), GBps: (N * EX) / 1e9 / (per.reduce((a, b) => a + b, 0) / 1000) };
  }
  // (b) writeBuffer seul (données déjà en mémoire JS), N experts puis une attente
  { await dev.queue.onSubmittedWorkDone(); const t0 = performance.now();
    for (let i = 0; i < N; i++) { let o = (i % SLOTS) * EX; for (let r = 0; r < 3; r++) { dev.queue.writeBuffer(slots, o, bufs[r]); o += SL[r]; } }
    await dev.queue.onSubmittedWorkDone();
    out.writeBuffer_GBps = (N * EX) / 1e9 / ((performance.now() - t0) / 1000); }
  // (c) défauts d'une couche : k experts lus puis writeBuffer, puis attente GPU — médiane par couche
  for (const k of [1, 2, 4, 8]) {
    const per = [];
    for (let L = 0; L < 60; L++) {
      const t0 = performance.now();
      for (let j = 0; j < k; j++) { const e = Math.floor(rnd() * NEXP); let o = ((L * 8 + j) % SLOTS) * EX;
        for (let r = 0; r < 3; r++) { h.read(bufs[r], { at: off(r, e) }); dev.queue.writeBuffer(slots, o, bufs[r]); o += SL[r]; } }
      await dev.queue.onSubmittedWorkDone();
      per.push(performance.now() - t0);
    }
    out['layer_writeBuffer_k' + k] = { ms_med: med(per), ms_p90: q(per, 0.9), ms_per_expert: med(per) / k };
  }
  // (d) sans copie : lecture OPFS DIRECTEMENT dans un tampon de transit mappé, puis copie GPU
  {
    const ring = Array.from({ length: 8 }, () => dev.createBuffer({ size: EX, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC, mappedAtCreation: true }));
    for (const k of [1, 2, 4, 8]) {
      const per = [];
      for (let L = 0; L < 60; L++) {
        const t0 = performance.now();
        const enc = dev.createCommandEncoder();
        for (let j = 0; j < k; j++) {
          const e = Math.floor(rnd() * NEXP); const st = ring[j]; const m = new Uint8Array(st.getMappedRange());
          let o = 0; for (let r = 0; r < 3; r++) { h.read(m.subarray(o, o + SL[r]), { at: off(r, e) }); o += SL[r]; }
          st.unmap(); enc.copyBufferToBuffer(st, 0, slots, ((L * 8 + j) % SLOTS) * EX, EX);
        }
        dev.queue.submit([enc.finish()]);
        await Promise.all(ring.slice(0, k).map((b) => b.mapAsync(GPUMapMode.WRITE)));
        per.push(performance.now() - t0);
      }
      out['layer_mapped_k' + k] = { ms_med: med(per), ms_p90: q(per, 0.9), ms_per_expert: med(per) / k };
    }
    ring.forEach((b) => b.destroy());
  }
  // (e) aller-retour GPU → CPU : un petit kernel écrit 8 ids, copie, mapAsync — le prix de « savoir
  // quels experts la couche veut » côté CPU, payé à chaque couche si le routage doit remonter.
  {
    const sm = dev.createShaderModule({ code: '@group(0) @binding(0) var<storage, read_write> o: array<u32>; @compute @workgroup_size(8) fn main(@builtin(global_invocation_id) g: vec3u) { o[g.x] = g.x * 3u + 1u; }' });
    const pl = dev.createComputePipeline({ layout: 'auto', compute: { module: sm, entryPoint: 'main' } });
    const sb = dev.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const rb = dev.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const bg = dev.createBindGroup({ layout: pl.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sb } }] });
    const per = [];
    for (let i = 0; i < 220; i++) {
      const t0 = performance.now();
      const enc = dev.createCommandEncoder(); const p = enc.beginComputePass(); p.setPipeline(pl); p.setBindGroup(0, bg); p.dispatchWorkgroups(1); p.end();
      enc.copyBufferToBuffer(sb, 0, rb, 0, 32); dev.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ); const v = new Uint32Array(rb.getMappedRange())[7]; rb.unmap();
      if (v !== 22) throw new Error('relecture fausse ' + v);
      if (i >= 20) per.push(performance.now() - t0);
    }
    out.readback_ms = { med: med(per), p90: q(per, 0.9), min: Math.min(...per) };
  }
  h.close();
  // (f) API asynchrone (File.slice, utilisable sur le fil principal), 8 experts d'une couche en parallèle
  {
    const f = await fh.getFile(); const per = [];
    for (let L = 0; L < 40; L++) {
      const t0 = performance.now();
      await Promise.all(Array.from({ length: 8 }, () => { const e = Math.floor(rnd() * NEXP); return Promise.all([0, 1, 2].map((r) => f.slice(off(r, e), off(r, e) + SL[r]).arrayBuffer())); }));
      per.push(performance.now() - t0);
    }
    out.async_slice_k8 = { ms_med: med(per), ms_p90: q(per, 0.9), ms_per_expert: med(per) / 8 };
  }
  await root.removeEntry('experts.bin');
  return out;
}`;

const PAGE = '<!doctype html><meta charset="utf-8"><title>opfs</title><p>banc</p>';
const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/w.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(WORKER); }
  else { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }
}).listen(0);
const port = srv.address().port;
// Profil jetable : le fichier OPFS de 2 Go y vit, il part avec lui.
const prof = mkdtempSync(join(tmpdir(), 'opfsprof-'));
const ctx = await chromium.launchPersistentContext(prof, { executablePath: CHROME, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'] });
try {
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(`http://localhost:${port}/`);
  const r = await page.evaluate(() => new Promise((ok) => { const w = new Worker('/w.js'); w.onmessage = (e) => ok(e.data); w.onerror = (e) => ok({ ok: false, e: e.message }); w.postMessage(0); }));
  console.log(JSON.stringify(r, null, 1));
} finally { await ctx.close(); srv.close(); rmSync(prof, { recursive: true, force: true }); }
