// LE COÛT FIXE D'UNE PASSE, isolé de tout calcul : N dispatchs DÉPENDANTS (même tampon lu/écrit),
// un seul groupe de 64 fils chacun — le GPU n'a rien à faire, ce qui reste est le coût de structure.
// Compagnon de encode-share.mjs (ROADMAP § 34, étape 4) : celui-là dit combien d'un jeton n'est pas
// du calcul ; celui-ci dit QUELLE structure coûte — une passe par dispatch (le moteur aujourd'hui),
// un bind group neuf par dispatch, un uniforme écrit par dispatch — et donc ce que rapporteraient
// les « immediates » (Chrome ≥ 149 : plus d'uniforme ni de bind group pour les constantes), le cache
// de bind groups, ou une seule passe par forward.
//
// Variantes, ALTERNÉES tour par tour (l'ordre tourne à chaque tour, contre la dérive thermique) :
//   passes/neuf/écrit   une passe + un bind group neuf + un uniforme écrit par dispatch (= moteur)
//   passes/cache/écrit  bind groups créés une fois
//   passes/cache/-      … et plus d'écriture d'uniforme (borne haute des immediates)
//   1passe/neuf/écrit   tous les dispatchs dans UNE passe
//   1passe/cache/écrit
//   1passe/cache/-      le plancher
//   1 dispatch          latence nue : submit + relecture de 4 octets
//
// Prérequis : un build servi sur 3618 (la page sert d'origine isolée ; le banc crée SON device).
//   node scripts/e2e/pass-overhead.mjs --n=194,400 --rounds=40
import { chromium } from 'playwright-core';
import { CHROME as EXE, nettoyerVerrous } from './chrome.mjs';

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `=${d}`).split('=').slice(1).join('=');
const NS = arg('n', '194,400').split(',').map(Number);
const ROUNDS = Number(arg('rounds', 40));

const profil = new URL('./chrome-profile', import.meta.url).pathname;
nettoyerVerrous(profil);
const ctx = await chromium.launchPersistentContext(profil, {
  executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'],
});
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('[console] ' + m.text().slice(0, 300)); });
await page.goto(`http://localhost:${process.env.PORT || 3618}/`, { waitUntil: 'domcontentloaded' });

const res = await page.evaluate(async ({ NS, ROUNDS }) => {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice();
  const info = adapter.info ? `${adapter.info.vendor} ${adapter.info.architecture}` : '?';
  const code = `
    struct U { n: u32, a: u32, b: u32, c: u32 };
    @group(0) @binding(0) var<uniform> u: U;
    @group(0) @binding(1) var<storage, read_write> buf: array<f32>;
    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
      if (g.x < u.n) { buf[g.x] = buf[g.x] + 1.0; }
    }`;
  const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
  const S = GPUBufferUsage;
  const buf = device.createBuffer({ size: 256, usage: S.STORAGE | S.COPY_SRC });
  const read = device.createBuffer({ size: 4, usage: S.COPY_DST | S.MAP_READ });
  const out = {};
  for (const N of NS) {
    const unis = Array.from({ length: N }, () => device.createBuffer({ size: 16, usage: S.UNIFORM | S.COPY_DST }));
    for (const u of unis) device.queue.writeBuffer(u, 0, new Uint32Array([64, 0, 0, 0]));
    const cached = unis.map((u) => device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: u } }, { binding: 1, resource: { buffer: buf } }] }));
    const variants = {
      'passes/neuf/écrit': { one: false, fresh: true, write: true, n: N },
      'passes/cache/écrit': { one: false, fresh: false, write: true, n: N },
      'passes/cache/-': { one: false, fresh: false, write: false, n: N },
      '1passe/neuf/écrit': { one: true, fresh: true, write: true, n: N },
      '1passe/cache/écrit': { one: true, fresh: false, write: true, n: N },
      '1passe/cache/-': { one: true, fresh: false, write: false, n: N },
      '1 dispatch': { one: true, fresh: false, write: false, n: 1 },
    };
    const names = Object.keys(variants);
    const t = Object.fromEntries(names.map((k) => [k, { rec: [], tot: [] }]));
    const once = async (v) => {
      const t0 = performance.now();
      const enc = device.createCommandEncoder();
      let pass = v.one ? enc.beginComputePass() : null;
      for (let i = 0; i < v.n; i++) {
        if (v.write) device.queue.writeBuffer(unis[i], 0, new Uint32Array([64, i, 0, 0]));
        const bg = v.fresh
          ? device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: unis[i] } }, { binding: 1, resource: { buffer: buf } }] })
          : cached[i];
        const p = pass ?? enc.beginComputePass();
        p.setPipeline(pipe);
        p.setBindGroup(0, bg);
        p.dispatchWorkgroups(1);
        if (!pass) p.end();
      }
      if (pass) pass.end();
      enc.copyBufferToBuffer(buf, 0, read, 0, 4);
      const t1 = performance.now();
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      read.unmap();
      return [t1 - t0, performance.now() - t0];
    };
    for (const k of names) for (let w = 0; w < 5; w++) await once(variants[k]); // chauffe
    for (let r = 0; r < ROUNDS; r++) {
      for (let j = 0; j < names.length; j++) {
        const k = names[(j + r) % names.length];
        const [rec, tot] = await once(variants[k]);
        t[k].rec.push(rec); t[k].tot.push(tot);
      }
    }
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    out[N] = Object.fromEntries(names.map((k) => [k, { rec: med(t[k].rec), tot: med(t[k].tot) }]));
    for (const u of unis) u.destroy();
  }
  device.destroy();
  return { info, out };
}, { NS, ROUNDS });

console.log(`GPU : ${res.info} — médianes sur ${ROUNDS} tours alternés\n`);
for (const [N, rows] of Object.entries(res.out)) {
  console.log(`N = ${N} dispatchs dépendants`);
  for (const [k, v] of Object.entries(rows)) console.log(`  ${k.padEnd(20)} total ${v.tot.toFixed(3)} ms   dont enregistrement JS ${v.rec.toFixed(3)} ms`);
  console.log('');
}
// Fermeture BORNÉE : vu le 07/12, ctx.close() peut ne jamais rendre après un tir (Chrome garde le
// device du chat) — le superviseur, et donc le serveur, restaient vivants sans fin.
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 10_000))]);
process.exit(0);
