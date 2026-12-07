// WebGpuEngine — l'API à relecture (un appel = une soumission + une lecture CPU) : matmuls, normes, RoPE,
// attention, couche complète, opérations d'architecture isolées. Sert la validation et les chemins non
// résidents.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.

import { WG } from '../limits';
import type { WebGpuEngine, LayerCfg, LayerWeights } from '../kernels';

type GPUAny = any;

// matmul/matmulT accept the weight either as a Float32Array (uploaded each call) OR as a
// persistent GPUBuffer (uploaded ONCE, reused across tokens — the big decode-speed win).
export async function matmul(this: WebGpuEngine, a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const bufB = this.isF32(b) ? this.buf(b, ST) : b;
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul', [dims, this.buf(a, ST), bufB, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// y = a[m,k] · wᵀ where w is [n,k] (GGUF [out,in] layout). out is [m,n].
export async function matmulT(this: WebGpuEngine, a: Float32Array, w: Float32Array | GPUAny, m: number, k: number, n: number, wF16 = false): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const bufW = this.isF32(w) ? this.buf(w, ST) : w;
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	const plan = this.matmulTPlan(m, k, n, wF16);
	return this.run(plan.shader, [dims, this.buf(a, ST), bufW, out], plan.grid, out, m * n * 4);
}

export async function rmsnorm(this: WebGpuEngine, x: Float32Array, w: Float32Array, rows: number, dim: number, eps = 1e-5, onePlus = false): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
	this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
	this.device.queue.writeBuffer(p, 12, new Uint32Array([onePlus ? 1 : 0]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('rmsnorm', [p, this.buf(x, ST), this.buf(w, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// Top-K avec readback, sur le kernel DEMANDÉ — pour selfValidate, qui compare les deux variantes
// sur les mêmes logits. Rend le tampon brut [K ids u32 | K valeurs f32-bits], tel que le
// sampling le consomme, pour que la comparaison porte sur les OCTETS et pas sur une relecture
// interprétée (une permutation d'ex æquo doit sauter aux yeux).
export async function topKReadback(this: WebGpuEngine, logits: Float32Array, k: number, shader: 'top_k' | 'top_k_par'): Promise<Uint32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([logits.length, k]));
	const out = this.device.createBuffer({ size: k * 2 * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	const read = this.device.createBuffer({ size: k * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	const enc = this.device.createCommandEncoder();
	const lbuf = this.buf(logits, ST);
	this.recordPass(enc, shader, [p, lbuf, out], [1, 1, 1]);
	enc.copyBufferToBuffer(out, 0, read, 0, k * 2 * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const raw = new Uint32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy(); out.destroy?.(); p.destroy?.(); lbuf.destroy?.();
	return raw;
}

// RMSNorm parallèle par ligne avec readback — pour selfValidate (le chemin chaud passe par
// recRmsnorm, qui enregistre la passe sans readback).
// `shader` : 'rmsnorm_vec' (référence, réduction en mémoire partagée) ou 'rmsnorm_vec_subgroup'
// — selfValidate compare les deux sur CE GPU, la taille de sous-groupe n'étant connue qu'à
// l'exécution.
export async function rmsnormVec(this: WebGpuEngine, x: Float32Array, w: Float32Array, rows: number, dim: number, eps = 1e-5, onePlus = false, shader = 'rmsnorm_vec'): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
	this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
	this.device.queue.writeBuffer(p, 12, new Uint32Array([onePlus ? 1 : 0]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run(shader, [p, this.buf(x, ST), this.buf(w, ST), out], [rows, 1, 1], out, x.byteLength);
}

export async function binary(this: WebGpuEngine, name: string, a: Float32Array, b: Float32Array): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const out = this.device.createBuffer({ size: a.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run(name, [this.buf(a, ST), this.buf(b, ST), out], this.grid1D(a.length), out, a.byteLength);
}

export function swiglu(this: WebGpuEngine, gate: Float32Array, up: Float32Array) { return this.binary('swiglu', gate, up); }

export function geglu(this: WebGpuEngine, gate: Float32Array, up: Float32Array) { return this.binary('geglu', gate, up); }

export function add(this: WebGpuEngine, a: Float32Array, b: Float32Array) { return this.binary('add', a, b); }

// RoPE over x viewed as [rows, headDim], rows = seq * nHeads.
export async function rope(this: WebGpuEngine, x: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000, interleaved = false): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, pastLen]));
	this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
	return this.run('rope', [p, this.buf(x, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// RoPE à facteurs avec readback — pour le gate selfValidate ; le chemin résident passe par
// recRopeFactors. ff = [headDim/2] diviseurs de fréquence (rope_freqs.weight).
export async function ropeFactors(this: WebGpuEngine, x: Float32Array, ff: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000, interleaved = false): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, pastLen]));
	this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
	const ffB = this.device.createBuffer({ size: ff.byteLength, usage: ST });
	this.device.queue.writeBuffer(ffB, 0, ff);
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
	return this.run('rope_factors', [p, this.buf(x, ST), ffB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// M-RoPE (LLM Qwen2-VL) avec readback — pour le gate selfValidate ; le chemin résident passe
// par recRopeMrope. `pos` = triplets u32 (t, h, w) par token.
export async function ropeMrope(this: WebGpuEngine, x: Float32Array, pos: Uint32Array, rows: number, headDim: number, nHeads: number, sections: number[], base = 10000): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, sections[0], sections[0] + sections[1]]));
	this.device.queue.writeBuffer(p, 20, new Float32Array([base]));
	const posB = this.device.createBuffer({ size: pos.byteLength, usage: ST });
	this.device.queue.writeBuffer(posB, 0, pos);
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('rope_mrope', [p, this.buf(x, ST), posB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// RoPE 2D (ViT Qwen2-VL) avec readback — pour les self-tests ; le chemin résident passe par la
// session (`s.rope2d`). `pos` = paires u32 (h, w) par patch, x = [rows=nPatch·nHeads, headDim].
export async function rope2d(this: WebGpuEngine, x: Float32Array, pos: Uint32Array, rows: number, headDim: number, nHeads: number, base = 10000): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, 0]));
	this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
	const posB = this.device.createBuffer({ size: pos.byteLength, usage: ST });
	this.device.queue.writeBuffer(posB, 0, pos);
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('rope_2d', [p, this.buf(x, ST), posB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// Causal attention with KV cache + GQA. q: [nTokens,nHeads,headDim]; k,v:
// [kvLen,nKvHeads,headDim], kvLen = pastLen + nTokens. Returns [nTokens,nHeads,headDim].
export async function attention(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
}

// Variante « décodage » (un workgroup de 64 lanes par (token, tête), softmax en ligne) —
// readback exposé pour selfValidate ; le chemin résident passe par recAttention.
export async function attentionDecode(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_decode', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
}

// Variante « prefill » (un workgroup de 64 lanes par tuile de 4 requêtes, softmax en ligne, K/V
// amortis sur les 4) — readback exposé pour selfValidate ; le chemin résident passe par
// recAttention. Le dispatch est en ⌈nTokens/4⌉ tuiles : la dernière est partielle.
export async function attentionPrefill(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_prefill', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil(nTokens / 4) * nHeads, 1, 1], out, outBytes);
}

// Non-causal full attention (UNet self/cross-attention). q:[nTokens,nHeads,headDim], k/v:[kvLen,
// nKvHeads,headDim]; kvLen is independent of nTokens (cross-attn: kvLen = text length). Every query
// attends to all kvLen keys. Default scale 1/√headDim.
export async function attentionFull(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number, softcap = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, 0]));
	this.device.queue.writeBuffer(p, 24, new Float32Array([scale ?? 1 / Math.sqrt(headDim), softcap]));
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_full', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
}

// Variante « workgroup par (token, tête) » de attentionFull (softmax en ligne, une passe sur K) —
// readback exposé pour le gate de validateDiffusion ; le chemin résident passe par recAttentionFull.
export async function attentionFullWg(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number, softcap = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, 0]));
	this.device.queue.writeBuffer(p, 24, new Float32Array([scale ?? 1 / Math.sqrt(headDim), softcap]));
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_full_wg', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
}

// Quantize K/V rows to the int8 layout and read back {codes, scales} — for tests / gating.
export async function quantizeKvReadback(this: WebGpuEngine, src: Float32Array, rows: number, nKvHeads: number, headDim: number): Promise<{ codes: Uint32Array; scales: Float32Array }> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC;
	const kvDim = nKvHeads * headDim;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, nKvHeads, headDim, 0]));
	const codes = this.device.createBuffer({ size: rows * kvDim, usage: ST });
	const scales = this.device.createBuffer({ size: rows * nKvHeads * 4, usage: ST });
	this.dispatch('quantize_kv', [p, this.buf(src, ST), codes, scales], this.grid1D(rows * nKvHeads));
	const codesF = await this.readBack(codes, rows * kvDim);   // bytes read as f32 view length
	const codesU32 = new Uint32Array(codesF.buffer, 0, (rows * kvDim) / 4);
	const scalesF = await this.readBack(scales, rows * nKvHeads * 4);
	codes.destroy?.(); scales.destroy?.();
	return { codes: codesU32, scales: scalesF };
}

// Attention over an int8 KV cache (codes + f32 scales), read back — for tests / gating.
export async function attentionQ8Kv(this: WebGpuEngine, q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
}

// Variante « décodage » de attentionQ8Kv (workgroup par tête) — readback pour selfValidate.
export async function attentionQ8KvDecode(this: WebGpuEngine, q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_decode_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
}

// Variante « prefill » de attentionQ8Kv (workgroup par tuile de 4 requêtes) — readback pour
// selfValidate ; le chemin résident passe par recAttentionQ8.
export async function attentionQ8KvPrefill(this: WebGpuEngine, q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const kvLen = pastLen + nTokens;
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const outBytes = nTokens * nHeads * headDim * 4;
	const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('attention_prefill_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [Math.ceil(nTokens / 4) * nHeads, 1, 1], out, outBytes);
}

// o[r, c] = x[r, c] + bias[c]. Used for Qwen2's q/k/v projection biases.
export async function addBias(this: WebGpuEngine, x: Float32Array, bias: Float32Array, rows: number, cols: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, cols]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('addbias', [p, this.buf(x, ST), this.buf(bias, ST), out], this.grid1D(x.length), out, x.byteLength);
}

// Full pre-norm transformer layer forward (prefill, no KV cache) using the GPU kernels.
// Supports GQA (nKvHeads ≤ nHeads), optional q/k/v biases, configurable RoPE base + eps —
// i.e. both Llama and Qwen2. d = nHeads * headDim; k/v project to kvDim = nKvHeads*headDim.
// `transposed` selects the weight layout: false ⇒ row-major [in, out] (used by the
// self-test); true ⇒ GGUF [out, in] consumed directly via matmulT (real model weights).
export async function layerForward(this: WebGpuEngine, x: Float32Array, cfg: LayerCfg, w: LayerWeights, transposed = false): Promise<Float32Array> {
	const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const mm = transposed
		? (a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number) => this.matmulT(a, b, m, k, n)
		: (a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number) => this.matmul(a, b, m, k, n);
	const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2
	const onePlus = cfg.rmsGainOnePlus === true;
	const softcap = cfg.attnLogitSoftcap ?? 0;
	const gateAct = (g: Float32Array, u: Float32Array) => cfg.act === 'gelu' ? this.geglu(g, u) : this.swiglu(g, u);
	const n1 = await this.rmsnorm(x, w.attnNorm, seq, d, eps, onePlus);
	let qP = await mm(n1, w.wq, seq, d, qDim);
	let kP = await mm(n1, w.wk, seq, d, kvDim);
	let vP = await mm(n1, w.wv, seq, d, kvDim);
	if (w.bq) qP = await this.addBias(qP, w.bq, seq, qDim);
	if (w.bk) kP = await this.addBias(kP, w.bk, seq, kvDim);
	if (w.bv) vP = await this.addBias(vP, w.bv, seq, kvDim);
	if (w.qNorm) qP = await this.rmsnorm(qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
	if (w.kNorm) kP = await this.rmsnorm(kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
	const q = await this.rope(qP, seq * nHeads, headDim, nHeads, 0, ropeTheta);
	const k = await this.rope(kP, seq * nKvHeads, headDim, nKvHeads, 0, ropeTheta);
	const attn = await this.attention(q, k, vP, seq, nHeads, nKvHeads, headDim, 0, cfg.attnScale, softcap);
	let proj = await mm(attn, w.wo, seq, qDim, d);
	if (w.postAttnNorm) proj = await this.rmsnorm(proj, w.postAttnNorm, seq, d, eps, onePlus);
	const h = await this.add(x, proj);
	const n2 = await this.rmsnorm(h, w.ffnNorm, seq, d, eps, onePlus);
	const gate = await mm(n2, w.wgate, seq, d, ffn);
	const up = await mm(n2, w.wup, seq, d, ffn);
	const g = await gateAct(gate, up);
	let down = await mm(g, w.wdown, seq, ffn, d);
	if (w.postFfnNorm) down = await this.rmsnorm(down, w.postFfnNorm, seq, d, eps, onePlus);
	return this.add(h, down);
}

// Same as layerForward but with a KV cache: processes `seq` NEW tokens at absolute
// positions [pastLen, pastLen+seq), attends over the past K/V (`pastK`/`pastV`, laid out
// [pastLen, nKvHeads, headDim]) plus the new ones, and returns the OUTPUT hidden state
// together with the GROWN cache {k, v} to persist for the next decode step. This turns a
// distributed slice into an incremental decoder — no O(n²) re-prefill each token.
export async function layerForwardKV(this: WebGpuEngine, 
	x: Float32Array, cfg: LayerCfg, w: LayerWeights,
	pastLen: number, pastK: Float32Array, pastV: Float32Array, transposed = false
): Promise<{ out: Float32Array; k: Float32Array; v: Float32Array }> {
	const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const mm = transposed
		? (a: Float32Array, b: Float32Array | GPUAny, mm_: number, kk: number, nn: number) => this.matmulT(a, b, mm_, kk, nn)
		: (a: Float32Array, b: Float32Array | GPUAny, mm_: number, kk: number, nn: number) => this.matmul(a, b, mm_, kk, nn);
	const cat = (a: Float32Array, b: Float32Array) => { const c = new Float32Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
	const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2
	const onePlus = cfg.rmsGainOnePlus === true;
	const softcap = cfg.attnLogitSoftcap ?? 0;
	const gateAct = (g: Float32Array, u: Float32Array) => cfg.act === 'gelu' ? this.geglu(g, u) : this.swiglu(g, u);
	const n1 = await this.rmsnorm(x, w.attnNorm, seq, d, eps, onePlus);
	let qP = await mm(n1, w.wq, seq, d, qDim);
	let kP = await mm(n1, w.wk, seq, d, kvDim);
	let vP = await mm(n1, w.wv, seq, d, kvDim);
	if (w.bq) qP = await this.addBias(qP, w.bq, seq, qDim);
	if (w.bk) kP = await this.addBias(kP, w.bk, seq, kvDim);
	if (w.bv) vP = await this.addBias(vP, w.bv, seq, kvDim);
	if (w.qNorm) qP = await this.rmsnorm(qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
	if (w.kNorm) kP = await this.rmsnorm(kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
	const q = await this.rope(qP, seq * nHeads, headDim, nHeads, pastLen, ropeTheta);
	const newK = await this.rope(kP, seq * nKvHeads, headDim, nKvHeads, pastLen, ropeTheta);
	// Append the new tokens' K/V to the cache (token axis), then attend over all of it.
	const fullK = cat(pastK, newK);
	const fullV = cat(pastV, vP);
	const attn = await this.attention(q, fullK, fullV, seq, nHeads, nKvHeads, headDim, pastLen, cfg.attnScale, softcap);
	let proj = await mm(attn, w.wo, seq, qDim, d);
	if (w.postAttnNorm) proj = await this.rmsnorm(proj, w.postAttnNorm, seq, d, eps, onePlus);
	const h = await this.add(x, proj);
	const n2 = await this.rmsnorm(h, w.ffnNorm, seq, d, eps, onePlus);
	const gate = await mm(n2, w.wgate, seq, d, ffn);
	const up = await mm(n2, w.wup, seq, d, ffn);
	const g = await gateAct(gate, up);
	let down = await mm(g, w.wdown, seq, ffn, d);
	if (w.postFfnNorm) down = await this.rmsnorm(down, w.postFfnNorm, seq, d, eps, onePlus);
	const out = await this.add(h, down);
	return { out, k: fullK, v: fullV };
}

// C = A · Wᵀ where W is BRIK int4 (q4web). nib/sc/mn are persistent GPU buffers holding the raw
// q4 bytes (nibbles, f16 scales, f16 mins). Requires k % 32 == 0. Weights stay 4-bit in VRAM.
export async function matmulQ4(this: WebGpuEngine, a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q4', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// Prefill-optimized q4 matmul (matmul_t_q4_tiled): 4 token rows per invocation. Same output as
// matmulQ4 — used by selfValidate and the decode path's prefill branch.
export async function matmulQ4Tiled(this: WebGpuEngine, a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q4_tiled', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// Shared-memory tiled q4 matmul (matmul_t_q4_shared): 16×16 output tiles. Used at prefill (m ≥ 16);
// same output as matmulQ4.
export async function matmulQ4Shared(this: WebGpuEngine, a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q4_shared', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1], out, m * n * 4);
}

// C = A · Wᵀ where W is BRIK int3 (q3web). lo/hi/sc/mn are persistent GPU buffers holding the raw
// q3 bytes (2-bit plane, 1-bit plane, f16 scales, f16 mins). Requires k % 32 == 0. Weights stay
// 3-bit in VRAM. One kernel handles any m (row-guarded).
export async function matmulQ3(this: WebGpuEngine, a: Float32Array, lo: GPUAny, hi: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q3', [dims, this.buf(a, ST), lo, hi, sc, mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// RWKV-7 WKV (moteur v2) — UN pas de récurrence sur l'état S (H·N·N). Uploade S + les 6 vecteurs
// d'entrée du token, dispatch rwkv_wkv7, relit l'état MIS À JOUR + la sortie y. Utilisé par
// selfValidate (le chemin résident enregistrera le pass sans readback). Voir docs/engine-v2-*.md.
export async function rwkvWkv7(this: WebGpuEngine, S: Float32Array, r: Float32Array, w: Float32Array, k: Float32Array, v: Float32Array, a: Float32Array, b: Float32Array, H: number, N: number): Promise<{ S: Float32Array; y: Float32Array }> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([H, N]));
	const sBuf = this.device.createBuffer({ size: S.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.device.queue.writeBuffer(sBuf, 0, S);
	const yBuf = this.device.createBuffer({ size: H * N * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('rwkv_wkv7', [dims, this.buf(r, ST), this.buf(w, ST), this.buf(k, ST), this.buf(v, ST), this.buf(a, ST), this.buf(b, ST), sBuf, yBuf], this.grid1D(H * N));
	const newS = await this.readBack(sBuf, S.byteLength);
	const y = await this.readBack(yBuf, H * N * 4);
	sBuf.destroy?.(); yBuf.destroy?.();
	return { S: newS, y };
}

// RWKV-7 token-shift (moteur v2) : ln[D] + prev[D] + lerp[6D] → 6 vecteurs lerpés [6D]
// (xr,xw,xk,xv,xa,xg). Utilisé par selfValidate ; le chemin résident enregistrera le pass.
export async function rwkvTokenShift(this: WebGpuEngine, ln: Float32Array, prev: Float32Array, lerp: Float32Array, D: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([D]));
	const out = this.device.createBuffer({ size: 6 * D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('rwkv_token_shift', [dims, this.buf(ln, ST), this.buf(prev, ST), this.buf(lerp, ST), out], this.grid1D(D * 6));
	const r = await this.readBack(out, 6 * D * 4);
	out.destroy?.();
	return r;
}

// LFM2 shortconv (moteur v2) : bcx[3D] (=in_proj·h) + état[(LC-1)·D] + conv w[D·LC] → sortie
// gatée [D] et état décalé. Un token (décodage). Utilisé par selfValidate et le chemin glu du
// POC Lfm2Model ; le chemin résident enregistrera le pass sans readback.
export async function lfm2ShortConv(this: WebGpuEngine, bcx: Float32Array, state: Float32Array, w: Float32Array, D: number, LC: number): Promise<{ out: Float32Array; state: Float32Array }> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([D, LC]));
	const stBuf = this.buf(state, ST | G.GPUBufferUsage.COPY_SRC);
	const out = this.device.createBuffer({ size: D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('lfm2_shortconv', [dims, this.buf(bcx, ST), this.buf(w, ST), stBuf, out], this.grid1D(D));
	const o = await this.readBack(out, D * 4);
	const s = await this.readBack(stBuf, (LC - 1) * D * 4);
	out.destroy?.(); stBuf.destroy?.();
	return { out: o, state: s };
}

// Qwen 3.5 SSM 1D Causal Convolution (moteur v2) : x[D] + convState[3D] + w[4D] → out[D] (SiLU)
export async function qwen35Conv1d(this: WebGpuEngine, x: Float32Array, state: Float32Array, w: Float32Array, D: number, kernelSize = 4): Promise<{ out: Float32Array; state: Float32Array }> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([D, kernelSize]));
	const stBuf = this.buf(state, ST | G.GPUBufferUsage.COPY_SRC);
	const out = this.device.createBuffer({ size: D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('qwen35_ssm_conv', [dims, this.buf(x, ST), this.buf(w, ST), stBuf, out], this.grid1D(D));
	const o = await this.readBack(out, D * 4);
	const s = await this.readBack(stBuf, (kernelSize - 1) * D * 4);
	out.destroy?.(); stBuf.destroy?.(); dims.destroy?.();
	return { out: o, state: s };
}

// Qwen 3.5 Gated DeltaNet SSM recurrent step : q, k, v + decay + beta + S (état persistant) → out
export async function qwen35DeltaNetStep(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, decay: Float32Array, beta: Float32Array, S: Float32Array, Sk: number, Sv: number, numHeads: number): Promise<{ out: Float32Array; S: Float32Array }> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([Sk, Sv, numHeads]));
	const sBuf = this.buf(S, ST | G.GPUBufferUsage.COPY_SRC);
	const out = this.device.createBuffer({ size: numHeads * Sv * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('qwen35_deltanet_step', [dims, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), this.buf(decay, ST), this.buf(beta, ST), sBuf, out], [Math.ceil(Sv / 64), numHeads, 1]);
	const o = await this.readBack(out, numHeads * Sv * 4);
	const sOut = await this.readBack(sBuf, numHeads * Sk * Sv * 4);
	out.destroy?.(); sBuf.destroy?.(); dims.destroy?.();
	return { out: o, S: sOut };
}

// C = A · Wᵀ where W is BRIK int8 (q8web). codes/sc are persistent GPU buffers holding the raw q8
// bytes (signed int8 codes, f16 scales). Requires k % 32 == 0. Weights stay 8-bit in VRAM.
export async function matmulQ8(this: WebGpuEngine, a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q8', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// Prefill-optimized q8 matmul (matmul_t_q8_tiled): each invocation does 4 token rows. Same output
// as matmulQ8 — used by selfValidate and the decode path's prefill branch.
export async function matmulQ8Tiled(this: WebGpuEngine, a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q8_tiled', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1], out, m * n * 4);
}

// Shared-memory tiled q8 matmul (matmul_t_q8_shared): 16×16 output tiles. Used at prefill (m ≥ 16);
// same output as matmulQ8. Grid is (cols/16, rows/16) — the kernel reads workgroup_id directly.
export async function matmulQ8Shared(this: WebGpuEngine, a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q8_shared', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1], out, m * n * 4);
}

// GEMM q8 v2 (matmul_t_q8_shared2, bloc 4×8 vec4, tuile 64×128) avec readback — pour selfValidate
// et __gemmBench, qui comparent explicitement ce kernel à v1 et à la référence CPU.
export async function matmulQ8Shared2(this: WebGpuEngine, a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q8_shared2', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1], out, m * n * 4);
}

// Idem q4 v2 (matmul_t_q4_shared2).
export async function matmulQ4Shared2(this: WebGpuEngine, a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
	const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q4_shared2', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1], out, m * n * 4);
}

// Attention pleine avec readback, en forçant (ou non) le chemin flash — pour selfValidate uniquement.
// Public (sans `private`) : selfValidate.ts l'appelle.
export async function attentionFullDirect(this: WebGpuEngine, q: Float32Array, k: Float32Array, v: Float32Array, nT: number, nH: number, nKv: number, hd: number, kvLen: number, softcap: number, flash: boolean): Promise<Float32Array> {
	const saved = this.attnFlashOk; this.attnFlashOk = flash;
	try {
		const enc = this.device.createCommandEncoder(); const trash: GPUAny[] = [];
		const qb = this.uploadGpu(q), kb = this.uploadGpu(k), vb = this.uploadGpu(v);
		const p = this.uniform([nT, nH, nKv, hd, kvLen, 0], { offset: 24, value: [1 / Math.sqrt(hd), softcap] });
		const out = this.storage(nT * nH * hd * 4);
		const n = nT * nH;
		if (this.attnFlashOk && hd === 64 && nT >= 64) this.recordPass(enc, 'attention_flash64', [p, qb, kb, vb, out], [Math.ceil(nT / 64), nH, 1]);
		else this.recordPass(enc, 'attention_full_wg', [p, qb, kb, vb, out], [n, 1, 1]);
		trash.push(p, out);
		this.device.queue.submit([enc.finish()]);
		const res = await this.readBack(out, nT * nH * hd * 4);
		this.release(trash); this.releaseGpu([qb, kb, vb]);
		return res;
	} finally { this.attnFlashOk = saved; }
}

// GEMV q4/q8 avec readback — pour selfValidate (le chemin chaud passe par recMatmulQ4/Q8).
export async function matmulQ4Vec(this: WebGpuEngine, a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const g = this.gemvGrid(n);
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([1, k, n, g.stride]));
	const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q4_vec', [dims, this.buf(a, ST), nib, sc, mn, out], g.grid, out, n * 4);
}

export async function matmulQ8Vec(this: WebGpuEngine, a: Float32Array, codes: GPUAny, sc: GPUAny, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const g = this.gemvGrid(n);
	const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(dims, 0, new Uint32Array([1, k, n, g.stride]));
	const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('matmul_t_q8_vec', [dims, this.buf(a, ST), codes, sc, out], g.grid, out, n * 4);
}
