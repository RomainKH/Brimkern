// L'ATTENTION DE DÉCODAGE SEULE, en fonction de la longueur du contexte (ROADMAP § 34.7).
//
// Pourquoi : un jeton de Qwen3 0.6B passe de ~16 ms à ~25 ms quand le contexte va de 56 à 880
// jetons (relevé du 07/12), alors que relire le cache KV en f32 à 880 jetons ne coûte que ~1,6 ms à
// la bande passante du M4. L'hypothèse : `attention_decode` lance UN workgroup par tête (16 pour
// Qwen3 0.6B) qui balaie seul tout le contexte — le GPU reste presque vide, et le temps croît avec
// la longueur. Ce banc fait tourner le kernel du moteur (source lue dans wgsl/attention.ts) sur une
// chaîne de couches dépendantes, comme dans un forward, et le compare à des PROTOTYPES « split-K »
// (le contexte découpé en tranches traitées par des workgroups distincts, puis recombinées) — pour
// borner le gain AVANT d'écrire quoi que ce soit dans le moteur.
//
// Mesure : temps mur submit → relecture de 4 octets pour `--layers` couches (une passe par
// dispatch, comme le moteur), médiane sur `--rounds` tours ALTERNÉS (l'ordre des variantes tourne).
// Chaque prototype est d'abord comparé au kernel du moteur sur les mêmes entrées (écart relatif max).
//
// Prérequis : un build servi sur 3618 (la page sert d'origine isolée ; le banc crée SON device).
//   node scripts/e2e/attn-decode.mjs                       # formes de Qwen3 0.6B
//   node scripts/e2e/attn-decode.mjs --heads=32 --kv=8 --hd=128 --layers=36 --L=512,2048,8192
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { CHROME as EXE } from './chrome.mjs';

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `=${d}`).split('=').slice(1).join('=');
const NH = Number(arg('heads', 16)), NKV = Number(arg('kv', 8)), HD = Number(arg('hd', 128));
const LAYERS = Number(arg('layers', 28));
const LS = arg('L', '64,512,1024,2048,4096').split(',').map(Number);
const ROUNDS = Number(arg('rounds', 20));
const CHUNKS = arg('chunks', '64,128').split(',').map(Number); // le moteur découpe par 64 (§ 34.7)
// --load=<Mo> : avant chaque attention, une passe qui LIT <Mo> de « poids » (une couche de Qwen3
// 0.6B Q8_0 ≈ 22 Mo) et dont l'attention dépend — le GPU est alors chargé comme dans un vrai forward
// (un GPU presque vide baisse sa fréquence : le kernel seul y paraît plus lent qu'en vrai).
const LOAD = Number(arg('load', 0));

const src = readFileSync(new URL('../../src/lib/webgpu/wgsl/attention.ts', import.meta.url), 'utf8');
const ENGINE = /\n\tattention_decode: `([\s\S]*?)`,/.exec(src)?.[1];
if (!ENGINE || ENGINE.includes('${')) { console.log('✗ attention_decode introuvable (ou interpolé) dans wgsl/attention.ts'); process.exit(1); }

// Phase 1 du split-K : la boucle du moteur, bornée à une tranche [lo, hi) du contexte ; écrit l'état
// NON normalisé (m, somme, acc[hd]) de la tranche. `vec4` : produit q·k par vec4 au lieu de scalaires.
const split1 = (vec4) => `
	struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32, chunk: u32, nSplits: u32, pad: u32 };
	@group(0) @binding(0) var<uniform> p: AP;
	@group(0) @binding(1) var<storage, read> q: array<f32>;
	@group(0) @binding(2) var<storage, read> k: array<${vec4 ? 'vec4<f32>' : 'f32'}>;
	@group(0) @binding(3) var<storage, read> v: array<f32>;
	@group(0) @binding(4) var<storage, read_write> part: array<f32>;
	var<workgroup> qs: array<${vec4 ? 'vec4<f32>, 32' : 'f32, 128'}>;
	var<workgroup> sc: array<f32, 64>;
	var<workgroup> red: array<f32, 64>;
	fn score(dot: f32) -> f32 {
		let s = dot * p.scale;
		return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
	}
	@compute @workgroup_size(64)
	fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
		let idx = wid.x;
		let sp = wid.y;
		let lane = lid.x;
		let t = idx / p.nHeads;
		let h = idx % p.nHeads;
		let hd = p.headDim;
		let kvh = h / (p.nHeads / p.nKvHeads);
		let qBase = (t * p.nHeads + h) * hd;
		let last = p.pastLen + t;
		var jStart = 0u;
		if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
		let lo = jStart + sp * p.chunk;
		let hi = min(last + 1u, lo + p.chunk);
		let d0 = lane;
		let d1 = lane + 64u;
		${vec4
			? 'if (lane < hd / 4u) { qs[lane] = vec4<f32>(q[qBase + 4u * lane], q[qBase + 4u * lane + 1u], q[qBase + 4u * lane + 2u], q[qBase + 4u * lane + 3u]); }'
			: 'if (d0 < hd) { qs[d0] = q[qBase + d0]; }\n\t\tif (d1 < hd) { qs[d1] = q[qBase + d1]; }'}
		workgroupBarrier();
		var m = -3.0e38;
		var denom = 0.0;
		var acc0 = 0.0;
		var acc1 = 0.0;
		var nChunks = 0u;
		if (hi > lo) { nChunks = (hi - lo + 63u) / 64u; }
		for (var c = 0u; c < nChunks; c = c + 1u) {
			let j = lo + c * 64u + lane;
			var s = -3.0e38;
			if (j < hi) {
				${vec4
					? 'let kB = ((j * p.nKvHeads + kvh) * hd) / 4u;\n\t\t\t\tvar dt = 0.0;\n\t\t\t\tfor (var d = 0u; d < hd / 4u; d = d + 1u) { dt = dt + dot(qs[d], k[kB + d]); }'
					: 'let kB = (j * p.nKvHeads + kvh) * hd;\n\t\t\t\tvar dt = 0.0;\n\t\t\t\tfor (var d = 0u; d < hd; d = d + 1u) { dt = dt + qs[d] * k[kB + d]; }'}
				s = score(dt);
			}
			red[lane] = s;
			workgroupBarrier();
			for (var off = 32u; off > 0u; off = off >> 1u) {
				if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
				workgroupBarrier();
			}
			let newM = max(m, red[0]);
			workgroupBarrier();
			let e = select(0.0, exp(s - newM), j < hi);
			sc[lane] = e;
			red[lane] = e;
			workgroupBarrier();
			for (var off = 32u; off > 0u; off = off >> 1u) {
				if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
				workgroupBarrier();
			}
			let alpha = exp(m - newM);
			denom = denom * alpha + red[0];
			m = newM;
			let nValid = min(64u, hi - lo - c * 64u);
			let vRow0 = ((lo + c * 64u) * p.nKvHeads + kvh) * hd;
			let vStride = p.nKvHeads * hd;
			if (d0 < hd) {
				var a0 = acc0 * alpha;
				for (var i = 0u; i < nValid; i = i + 1u) { a0 = a0 + sc[i] * v[vRow0 + i * vStride + d0]; }
				acc0 = a0;
			}
			if (d1 < hd) {
				var a1 = acc1 * alpha;
				for (var i = 0u; i < nValid; i = i + 1u) { a1 = a1 + sc[i] * v[vRow0 + i * vStride + d1]; }
				acc1 = a1;
			}
			workgroupBarrier();
		}
		let pb = (idx * p.nSplits + sp) * 130u;
		if (lane == 0u) { part[pb] = m; part[pb + 1u] = denom; }
		if (d0 < hd) { part[pb + 2u + d0] = acc0; }
		if (d1 < hd) { part[pb + 2u + d1] = acc1; }
	}`;

// Phase 2 : recombine les tranches d'une (token, tête) — une lane par dimension.
const COMBINE = `
	struct CP { nHeads: u32, headDim: u32, nSplits: u32, nTokens: u32 };
	@group(0) @binding(0) var<uniform> p: CP;
	@group(0) @binding(1) var<storage, read> part: array<f32>;
	@group(0) @binding(2) var<storage, read_write> o: array<f32>;
	@compute @workgroup_size(128)
	fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
		let idx = wid.x;
		let d = lid.x;
		let hd = p.headDim;
		let base = idx * p.nSplits * 130u;
		var mx = -3.0e38;
		for (var s = 0u; s < p.nSplits; s = s + 1u) { mx = max(mx, part[base + s * 130u]); }
		var num = 0.0;
		var den = 0.0;
		for (var s = 0u; s < p.nSplits; s = s + 1u) {
			let b = base + s * 130u;
			let w = exp(part[b] - mx);
			den = den + w * part[b + 1u];
			if (d < hd) { num = num + w * part[b + 2u + d]; }
		}
		if (d < hd) { o[idx * hd + d] = num / den; }
	}`;

// La « charge » : somme en grille-pas d'un tampon de poids, et recopie de q (dépendance réelle).
const LOADK = `
	@group(0) @binding(0) var<storage, read> w: array<vec4<f32>>;
	@group(0) @binding(1) var<storage, read> qi: array<f32>;
	@group(0) @binding(2) var<storage, read_write> qo: array<f32>;
	@group(0) @binding(3) var<storage, read_write> sink: array<f32>;
	@compute @workgroup_size(256)
	fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
		let n = arrayLength(&w);
		var acc = vec4<f32>(0.0);
		for (var i = wid.x * 256u + lid.x; i < n; i = i + nw.x * 256u) { acc = acc + w[i]; }
		sink[wid.x * 256u + lid.x] = acc.x + acc.y + acc.z + acc.w;
		if (wid.x == 0u) { for (var d = lid.x; d < arrayLength(&qi); d = d + 256u) { qo[d] = qi[d]; } }
	}`;

const ctx = await chromium.launchPersistentContext(new URL('./chrome-profile', import.meta.url).pathname, {
  executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'],
});
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('[console] ' + m.text().slice(0, 300)); });
await page.goto(`http://localhost:${process.env.PORT || 3618}/`, { waitUntil: 'domcontentloaded' });

const res = await page.evaluate(async ({ NH, NKV, HD, LAYERS, LS, ROUNDS, CHUNKS, ENGINE, S1, S1V, COMBINE, LOAD, LOADK }) => {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize: adapter.limits.maxBufferSize, maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize } });
  const errs = [];
  device.addEventListener('uncapturederror', (e) => errs.push(String(e.error?.message ?? e).slice(0, 200)));
  const info = adapter.info ? `${adapter.info.vendor} ${adapter.info.architecture}` : '?';
  const mk = (code) => device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
  const P = { engine: mk(ENGINE), s1: mk(S1), s1v: mk(S1V), comb: mk(COMBINE), load: mk(LOADK) };
  const S = GPUBufferUsage;
  const scale = 1 / Math.sqrt(HD);
  let seed = 1;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32 * 2 - 1; };
  const uni = (words) => { const b = device.createBuffer({ size: Math.max(16, Math.ceil(words.byteLength / 16) * 16), usage: S.UNIFORM | S.COPY_DST }); device.queue.writeBuffer(b, 0, words); return b; };
  const apWords = (L, chunk, nSplits) => {
    const a = new ArrayBuffer(48), u = new Uint32Array(a), f = new Float32Array(a);
    u[0] = 1; u[1] = NH; u[2] = NKV; u[3] = HD; u[4] = L; u[5] = L - 1; f[6] = scale; f[7] = 0; u[8] = 0; u[9] = chunk; u[10] = nSplits;
    return a;
  };
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const out = [];
  const read = device.createBuffer({ size: NH * HD * 4, usage: S.COPY_DST | S.MAP_READ });
  const W = [];
  if (LOAD > 0) {
    const pat = new Float32Array(1 << 18); for (let i = 0; i < pat.length; i++) pat[i] = rnd() * 1e-3;
    const bytes = Math.ceil(LOAD * 1e6 / 16) * 16;
    for (let l = 0; l < LAYERS; l++) {
      const w = device.createBuffer({ size: bytes, usage: S.STORAGE | S.COPY_DST });
      for (let o = 0; o < bytes; o += pat.byteLength) device.queue.writeBuffer(w, o, pat, 0, Math.min(pat.length, (bytes - o) / 4));
      W.push(w);
    }
  }
  const Q2 = Array.from({ length: LAYERS }, () => device.createBuffer({ size: NH * HD * 4, usage: S.STORAGE | S.COPY_SRC }));
  const sink = device.createBuffer({ size: 256 * 256 * 4, usage: S.STORAGE });
  for (const L of LS) {
    const kvElems = L * NKV * HD;
    const data = new Float32Array(kvElems); for (let i = 0; i < kvElems; i++) data[i] = rnd();
    const data2 = data.map((_, i) => data[(i * 7 + 3) % kvElems]);
    const K = [], V = [];
    for (let l = 0; l < LAYERS; l++) {
      const k = device.createBuffer({ size: kvElems * 4, usage: S.STORAGE | S.COPY_DST });
      const v = device.createBuffer({ size: kvElems * 4, usage: S.STORAGE | S.COPY_DST });
      device.queue.writeBuffer(k, 0, data); device.queue.writeBuffer(v, 0, data2);
      K.push(k); V.push(v);
    }
    const qd = new Float32Array(NH * HD); for (let i = 0; i < qd.length; i++) qd[i] = rnd() * 2;
    const q0 = device.createBuffer({ size: qd.byteLength, usage: S.STORAGE | S.COPY_DST | S.COPY_SRC }); device.queue.writeBuffer(q0, 0, qd);
    const O = Array.from({ length: LAYERS }, () => device.createBuffer({ size: NH * HD * 4, usage: S.STORAGE | S.COPY_SRC }));
    const maxSplits = Math.ceil(L / Math.min(...CHUNKS));
    const part = device.createBuffer({ size: NH * maxSplits * 130 * 4, usage: S.STORAGE });
    // Une variante = la liste des passes [pipeline, bindGroup, grille] de chaque couche, préparée une fois.
    const variants = {};
    const bg = (pipe, bufs) => device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bufs.map((b, i) => ({ binding: i, resource: { buffer: b } })) });
    // Avec --load : la passe de charge lit W[l] et recopie q (O[l-1]) dans Q2[l], que l'attention lit.
    const loadPass = (l, qin) => [P.load, bg(P.load, [W[l], qin, Q2[l], sink]), [256, 1, 1]];
    const qOf = (l) => (LOAD > 0 ? Q2[l] : l ? O[l - 1] : q0);
    const pre = (l) => (LOAD > 0 ? [loadPass(l, l ? O[l - 1] : q0)] : []);
    const uE = uni(new Uint32Array(apWords(L, 0, 0)));
    if (LOAD > 0) variants['charge seule'] = Array.from({ length: LAYERS }, (_, l) => [loadPass(l, l ? Q2[l - 1] : q0)]);
    variants['moteur'] = Array.from({ length: LAYERS }, (_, l) => [...pre(l), [P.engine, bg(P.engine, [uE, qOf(l), K[l], V[l], O[l]]), [NH, 1, 1]]]);
    for (const vec4 of [false, true]) for (const chunk of CHUNKS) {
      if (chunk >= L && chunk !== CHUNKS[0]) continue;
      const nSplits = Math.ceil(L / chunk);
      const pipe = vec4 ? P.s1v : P.s1;
      const u1 = uni(new Uint32Array(apWords(L, chunk, nSplits)));
      const u2 = uni(new Uint32Array([NH, HD, nSplits, 1]));
      variants[`split${vec4 ? '+vec4' : ''}/${chunk}`] = Array.from({ length: LAYERS }, (_, l) => [
        ...pre(l),
        [pipe, bg(pipe, [u1, qOf(l), K[l], V[l], part]), [NH, nSplits, 1]],
        [P.comb, bg(P.comb, [u2, part, O[l]]), [NH, 1, 1]],
      ]);
    }
    const run = async (passes, layers, last = O[layers - 1]) => {
      const t0 = performance.now();
      const enc = device.createCommandEncoder();
      for (let l = 0; l < layers; l++) for (const [pipe, bg, g] of passes[l]) {
        const p = enc.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(...g); p.end();
      }
      enc.copyBufferToBuffer(last, 0, read, 0, NH * HD * 4);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const o = new Float32Array(read.getMappedRange().slice(0));
      read.unmap();
      return [performance.now() - t0, o];
    };
    const names = Object.keys(variants);
    // Justesse : couche 0 seule, mêmes entrées, contre le kernel du moteur.
    const [, ref] = await run(variants['moteur'], 1);
    const refMax = Math.max(...ref.map(Math.abs));
    const err = {};
    for (const k of names) { if (k === 'charge seule') { err[k] = 0; continue; } const [, o] = await run(variants[k], 1); let e = 0; for (let i = 0; i < o.length; i++) e = Math.max(e, Math.abs(o[i] - ref[i])); err[k] = e / refMax; }
    const lastOf = (k) => (k === 'charge seule' ? Q2[LAYERS - 1] : O[LAYERS - 1]);
    for (const k of names) for (let w = 0; w < 3; w++) await run(variants[k], LAYERS, lastOf(k));
    const t = Object.fromEntries(names.map((k) => [k, []]));
    for (let r = 0; r < ROUNDS; r++) for (let j = 0; j < names.length; j++) {
      const k = names[(j + r) % names.length];
      t[k].push((await run(variants[k], LAYERS, lastOf(k)))[0]);
    }
    out.push({ L, rows: names.map((k) => ({ k, ms: med(t[k]), min: Math.min(...t[k]), max: Math.max(...t[k]), err: err[k] })) });
    for (const b of [...K, ...V, ...O, q0, part]) b.destroy();
  }
  for (const b of [...W, ...Q2, sink]) b.destroy();
  device.destroy();
  return { info, out, errs };
}, { NH, NKV, HD, LAYERS, LS, ROUNDS, CHUNKS, ENGINE, S1: split1(false), S1V: split1(true), COMBINE, LOAD, LOADK });

console.log(`GPU : ${res.info} — ${NH} têtes, ${NKV} têtes KV, headDim ${HD}, ${LAYERS} couches, KV f32${LOAD ? `, charge ${LOAD} Mo/couche` : ''} — médianes sur ${ROUNDS} tours alternés`);
if (res.errs.length) console.log('⚠️ erreurs WebGPU :\n  ' + res.errs.join('\n  '));
for (const { L, rows } of res.out) {
  const bytes = LAYERS * L * NKV * HD * 4 * 2;
  console.log(`\nL = ${L} positions — cache K+V relu : ${(bytes / 1e6).toFixed(1)} Mo (${(bytes / 120e9 * 1e3).toFixed(2)} ms à 120 Go/s)`);
  // Avec charge : l'attention = total − « charge seule » ; c'est elle qu'on compare.
  const load = rows.find((r) => r.k === 'charge seule')?.ms ?? 0;
  const base = rows.find((r) => r.k === 'moteur').ms - load;
  for (const r of rows) {
    if (r.k === 'charge seule') { console.log(`  ${r.k.padEnd(16)} ${r.ms.toFixed(3).padStart(8)} ms  [${r.min.toFixed(2)}–${r.max.toFixed(2)}]`); continue; }
    const att = r.ms - load;
    console.log(`  ${r.k.padEnd(16)} ${r.ms.toFixed(3).padStart(8)} ms  [${r.min.toFixed(2)}–${r.max.toFixed(2)}]${load ? `  attention ${att.toFixed(2).padStart(6)} ms` : ''}  ×${(base / att).toFixed(2)}  ${(bytes / att / 1e6).toFixed(0).padStart(5)} Go/s  écart ${r.err.toExponential(1)}`);
  }
}
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 10_000))]);
process.exit(0);
