// WebGpuEngine — l'image et la vidéo : opérations à relecture de la diffusion, passes enregistrées (UNet,
// VAE, LTX, RIFE, module motion) et la session d'enregistrement publique.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.

import { WG } from '../limits';
import type { WebGpuEngine } from '../kernels';

type GPUAny = any;

// ── Image-generation primitives (diffusion). See docs/image-gen-feasibility.md. ──

// o = silu(x), element-wise. (Diffusion ResBlocks; the LLM path uses fused swiglu/geglu instead.)
export async function silu(this: WebGpuEngine, x: Float32Array): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('silu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
}

// GroupNorm over one image x=[C,HW] with `groups` groups + per-channel affine (gamma,beta length C).
export async function groupNorm(this: WebGpuEngine, x: Float32Array, gamma: Float32Array, beta: Float32Array, C: number, HW: number, groups: number, eps = 1e-5, shader = 'group_norm'): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([C, HW, groups]));
	this.device.queue.writeBuffer(p, 12, new Float32Array([eps]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run(shader, [p, this.buf(x, ST), this.buf(gamma, ST), this.buf(beta, ST), out], [groups, 1, 1], out, x.byteLength);
}

// conv2d on ONE image (NCHW): input [Cin,H,W], weight [Cout,Cin,kh,kw] row-major, optional bias
// [Cout]. Returns [Cout,OH,OW] flattened. Implemented as im2col (GPU) → GEMM (reuses matmul). f32
// for now — quantif viendra avec le packaging BRIK image (jalon 6).
export async function conv2d(this: WebGpuEngine, input: Float32Array, weight: Float32Array, bias: Float32Array | null, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride = 1, pad = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const OH = Math.floor((H + 2 * pad - kh) / stride) + 1;
	const OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
	const K = Cin * kh * kw, np = OH * OW;
	// im2col needs a [K·np] f32 column buffer; at high resolution that exceeds the storage-binding
	// cap (e.g. 64ch·3×3 at 512² ≈ 600 MB). Fall back to the memory-safe direct conv there.
	if (K * np * 4 > this.maxStorageBufferBindingSize * 0.9) {
		return this.conv2dDirect(input, weight, bias, Cin, H, W, Cout, kh, kw, stride, pad);
	}
	const p = this.device.createBuffer({ size: 48, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, kh, kw, stride, pad, OH, OW]));
	const col = this.device.createBuffer({ size: K * np * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	this.dispatch('im2col', [p, this.buf(input, ST), col], this.grid1D(K * np));
	// GEMM: weight[Cout,K] · col[K,np] → out[Cout,np]
	const out = await this.matmul(weight, col, Cout, K, np);
	col.destroy?.(); p.destroy?.();
	if (bias) for (let co = 0; co < Cout; co++) { const b = bias[co]; for (let i = 0; i < np; i++) out[co * np + i] += b; }
	return out;
}

// Direct conv2d (no im2col column buffer) — memory-safe at full resolution. Same result as conv2d.
export async function conv2dDirect(this: WebGpuEngine, input: Float32Array, weight: Float32Array, bias: Float32Array | null, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride = 1, pad = 0): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const OH = Math.floor((H + 2 * pad - kh) / stride) + 1;
	const OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
	const n = Cout * OH * OW;
	const p = this.device.createBuffer({ size: 48, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
	const biasArr = bias ?? new Float32Array(Cout); // shader always reads bias[co]; zeros if none
	const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('conv2d_direct', [p, this.buf(input, ST), this.buf(weight, ST), this.buf(biasArr, ST), out], this.grid1D(n), out, n * 4);
}

// LayerNorm over [rows, dim] with affine gamma/beta (length dim). CLIP text encoder.
export async function layernorm(this: WebGpuEngine, x: Float32Array, gamma: Float32Array, beta: Float32Array, rows: number, dim: number, eps = 1e-5): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
	this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('layernorm', [p, this.buf(x, ST), this.buf(gamma, ST), this.buf(beta, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
}

// o = quick_gelu(x) = x·sigmoid(1.702x), element-wise. CLIP MLP activation.
export async function quickGelu(this: WebGpuEngine, x: Float32Array): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('quick_gelu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
}

// gelu (tanh-approx). OpenCLIP ViT-H text encoder activation.
export async function gelu(this: WebGpuEngine, x: Float32Array): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('gelu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
}

// o = relu(x), element-wise. (TAESD decoder activation.)
export async function relu(this: WebGpuEngine, x: Float32Array): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('relu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
}

// Nearest-neighbour upsample of x=[C,H,W] by `scale` → [C, H·scale, W·scale].
export async function upsampleNearest(this: WebGpuEngine, x: Float32Array, C: number, H: number, W: number, scale = 2): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const OH = H * scale, OW = W * scale, n = C * OH * OW;
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([C, H, W, scale]));
	const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run('upsample_nearest', [p, this.buf(x, ST), out], this.grid1D(n), out, n * 4);
}

// Upscale 2× haute fidélité résidente sur GPU avec rehaussement de netteté adaptatif.
export async function upscale2x(this: WebGpuEngine, imgF32: Float32Array, C: number, H: number, W: number, sharpness = 0.5): Promise<Float32Array> {
	const outH = H * 2, outW = W * 2;
	const s = this.recordingSession();
	const inBuf = this.uploadGpu(imgF32);
	const outBuf = s.upscale2x(inBuf, C, H, W, sharpness);
	const res = await s.finish(outBuf, C * outH * outW);
	this.releaseGpu([inBuf]);
	return res;
}

// ── Recorded (GPU-resident, no readback) diffusion ops — the foundation of the fast UNet path.
//    Each records ONE pass into `enc`, returns its output buffer (kept on the GPU), and pushes
//    scratch onto `trash`. Chaining these in one encoder turns a UNet forward's ~hundreds of
//    submit+readback round-trips into a single submit. See docs/image-gen-feasibility.md (chemin B).

export function recConv2dDirect(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], inp: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
	const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
	const n = Cout * OH * OW;
	const p = this.uniformOf(48);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
	// The dominant image-decode shape (3×3 stride 1 pad 1) takes the tiled kernel: each input
	// pixel read once per workgroup (not 9×), each weight once (not 256×). z-dim = Cout ≤ 65535 ✓.
	if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledOk) {
		const out = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_3x3_tiled', [p, inp, w, bias, out], [Math.ceil(OW / 16), Math.ceil(OH / 16), Cout]);
		trash.push(p, out);
		return out;
	}
	const out = this.storage(n * 4);
	this.recordPass(enc, 'conv2d_direct', [p, inp, w, bias, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

// conv2d_direct with a q8web weight (a {codes,sc} pair, e.g. from quantizeQ8Gpu) — fused dequant,
// weights stay int8 in VRAM. Mirrors recConv2dDirect's parameter packing.
export function recConv2dDirectQ8(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], inp: GPUAny, q8: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
	const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
	const n = Cout * OH * OW;
	const p = this.uniformOf(48);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
	if (this.convGemmOk && (Cin * kh * kw) % 4 === 0) {
		const outG = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_igemm_q8', [p, inp, q8.codes, q8.sc, bias, outG], [Math.ceil(Cout / 128), Math.ceil((OH * OW) / 64), 1]);
		trash.push(p, outG);
		return outG;
	}
	// La forme DOMINANTE de l'UNet (3×3, stride 1, pad 1) prend le kernel tuilé : chaque pixel
	// d'entrée lu une fois par workgroup au lieu de 9, chaque poids déquantifié une fois au lieu
	// de 256. Mesuré sur une génération 256px : conv2d_direct_q8 pesait 70,2 % du GPU.
	if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledQOk) {
		const outT = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_3x3_tiled_q8', [p, inp, q8.codes, q8.sc, bias, outT], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
		trash.push(p, outT);
		return outT;
	}
	// Raccourcis de resnet (1×1) : même blocage par canaux de sortie, sans patch partagé.
	if (kh === 1 && kw === 1 && stride === 1 && pad === 0 && this.convTiledQOk) {
		const out1 = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_1x1_q8', [p, inp, q8.codes, q8.sc, bias, out1], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
		trash.push(p, out1);
		return out1;
	}
	// Descentes du UNet (3×3, stride 2, pad 1) : kernel tuilé stride-2 avec blocage 8 canaux
	if (kh === 3 && kw === 3 && stride === 2 && pad === 1 && this.convTiledQOk && this.convS2Ok) {
		const outS2 = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_3x3_s2_tiled_q8', [p, inp, q8.codes, q8.sc, bias, outS2], [Math.ceil(OW / 16), Math.ceil(OH / 8), Math.ceil(Cout / 8)]);
		trash.push(p, outS2);
		return outS2;
	}
	const out = this.storage(n * 4);
	this.recordPass(enc, 'conv2d_direct_q8', [p, inp, q8.codes, q8.sc, bias, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

// conv2d_direct avec un poids q4web ({nib, sc, mn}) — déquant fusionnée, poids int4 résidents.
// Sert le tier « light » des BRIK image. Même packing de paramètres que la variante q8.
export function recConv2dDirectQ4(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], inp: GPUAny, q4: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
	const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
	const n = Cout * OH * OW;
	const p = this.uniformOf(48);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
	if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledQOk) {
		const outT = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_3x3_tiled_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, outT], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
		trash.push(p, outT);
		return outT;
	}
	if (kh === 1 && kw === 1 && stride === 1 && pad === 0 && this.convTiledQOk) {
		const out1 = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_1x1_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, out1], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
		trash.push(p, out1);
		return out1;
	}
	if (kh === 3 && kw === 3 && stride === 2 && pad === 1 && this.convTiledQOk && this.convS2Ok) {
		const outS2 = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_3x3_s2_tiled_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, outS2], [Math.ceil(OW / 16), Math.ceil(OH / 8), Math.ceil(Cout / 8)]);
		trash.push(p, outS2);
		return outS2;
	}
	const out = this.storage(n * 4);
	this.recordPass(enc, 'conv2d_direct_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

export function recGroupNorm(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, gamma: GPUAny, beta: GPUAny, C: number, HW: number, groups: number, eps: number): GPUAny {
	const p = this.uniform([C, HW, groups], { offset: 12, value: eps });
	const out = this.storage(C * HW * 4);
	const shader = (this.hasSubgroups && this.subgroupsOk) ? 'group_norm_subgroup' : 'group_norm';
	this.recordPass(enc, shader, [p, x, gamma, beta, out], [groups, 1, 1]);
	trash.push(p, out);
	return out;
}

export function recUnary(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], name: string, x: GPUAny, len: number): GPUAny {
	const out = this.storage(len * 4);
	this.recordPass(enc, name, [x, out], this.grid1D(len));
	trash.push(out);
	return out;
}

export function recLayernorm(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, gamma: GPUAny, beta: GPUAny, rows: number, dim: number, eps: number): GPUAny {
	const p = this.uniform([rows, dim], { offset: 8, value: eps });
	const out = this.storage(rows * dim * 4);
	this.recordPass(enc, 'layernorm', [p, x, gamma, beta, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

export function recAttentionFull(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number): GPUAny {
	const p = this.uniform([nTokens, nHeads, nKvHeads, headDim, kvLen, 0], { offset: 24, value: [scale ?? 1 / Math.sqrt(headDim), 0] });
	const out = this.storage(nTokens * nHeads * headDim * 4);
	// Kernel workgroup-par-tête (softmax en ligne, une passe sur K) quand il est sain et que la
	// forme rentre : headDim ≤ 192 (3 scalaires/lane) et nTokens·nHeads ≤ 65535 (une dimension de
	// grille, un workgroup par (token, tête) — 512px SD-Turbo culmine à 20480). Repli sinon.
	const n = nTokens * nHeads;
	// Flash : un workgroup par bloc de 64 requêtes et par tête — dès 64 jetons (en dessous, le bloc
	// serait presque vide et attention_full_wg suffit), headDim 64 (SD-Turbo, LTX), grille y ≤ 65535.
	if (this.attnFlashOk && headDim === 64 && nTokens >= 64 && nHeads <= 65535) {
		this.recordPass(enc, 'attention_flash64', [p, q, k, v, out], [Math.ceil(nTokens / 64), nHeads, 1]);
	} else if (this.attnFullWgOk && headDim <= 192 && n <= 65535) {
		this.recordPass(enc, 'attention_full_wg', [p, q, k, v, out], [n, 1, 1]);
	} else {
		this.recordPass(enc, 'attention_full', [p, q, k, v, out], [Math.ceil(n / WG), 1, 1]);
	}
	trash.push(p, out);
	return out;
}

// ── Encodeur T5 : attention avec biais additif (shader attention_bias).
export function recAttentionBias(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, bias: GPUAny, L: number, H: number, DK: number): GPUAny {
	if (L > 256) throw new Error(`attention_bias : L = ${L} > 256`);
	const p = this.uniform([L, H, DK]);
	const out = this.storage(L * H * DK * 4);
	this.recordPass(enc, 'attention_bias', [p, q, k, v, bias, out], this.grid1D(L * H));
	trash.push(p, out);
	return out;
}

// ── Briques du transformeur LTX (shaders rope_ltx / ltx_modulate / ltx_gated_add).
export function recRopeLtx(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, cs: GPUAny, sn: GPUAny, rows: number, dim: number): GPUAny {
	const half = dim / 2, p = this.uniform([rows, half]);
	const out = this.storage(rows * dim * 4);
	this.recordPass(enc, 'rope_ltx', [p, x, cs, sn, out], this.grid1D(rows * half));
	trash.push(p, out);
	return out;
}

export function recLtxModulate(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, ada: GPUAny, rows: number, dim: number, shiftOff: number, scaleOff: number): GPUAny {
	const p = this.uniform([rows, dim, shiftOff, scaleOff]);
	const out = this.storage(rows * dim * 4);
	this.recordPass(enc, 'ltx_modulate', [p, x, ada, out], this.grid1D(rows * dim));
	trash.push(p, out);
	return out;
}

export function recLtxGatedAdd(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, y: GPUAny, ada: GPUAny, rows: number, dim: number, gateOff: number): GPUAny {
	const p = this.uniform([rows, dim, gateOff]);
	const out = this.storage(rows * dim * 4);
	this.recordPass(enc, 'ltx_gated_add', [p, x, y, ada, out], this.grid1D(rows * dim));
	trash.push(p, out);
	return out;
}

// ── Briques du décodeur LTX (shaders conv3d_igemm_q8 / ltx_norm_act / ltx_d2s / ltx_unpatchify).
export function recConv3dQ8(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], inp: GPUAny, q8: GPUAny, bias: GPUAny, Cin: number, T: number, H: number, W: number, Cout: number): GPUAny {
	const m = T * H * W;
	const p = this.uniform([Cin, T, H, W, Cout]);
	const out = this.storage(Cout * m * 4);
	this.recordPass(enc, 'conv3d_igemm_q8', [p, inp, q8.codes, q8.sc, bias, out], [Math.ceil(Cout / 128), Math.ceil(m / 64), 1]);
	trash.push(p, out);
	return out;
}

export function recLtxNormAct(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, ada: GPUAny, C: number, S: number, shiftOff: number, scaleOff: number, eps: number): GPUAny {
	const p = this.uniform([C, S, shiftOff, scaleOff], { offset: 16, value: eps });
	const out = this.storage(C * S * 4);
	this.recordPass(enc, 'ltx_norm_act', [p, x, ada, out], this.grid1D(S));
	trash.push(p, out);
	return out;
}

export function recLtxD2s(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], cv: GPUAny, res: GPUAny | null, C: number, T: number, H: number, W: number, Cres: number): GPUAny {
	const n = C * (2 * T - 1) * 4 * H * W;
	const p = this.uniform([C, T, H, W, Cres, res ? 1 : 0]);
	const out = this.storage(n * 4);
	this.recordPass(enc, 'ltx_d2s', [p, cv, res ?? cv, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

export function recLtxUnpatchify(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, T: number, H: number, W: number): GPUAny {
	const n = C * T * 16 * H * W;
	const p = this.uniform([C, T, H, W]);
	const out = this.storage(n * 4);
	this.recordPass(enc, 'ltx_unpatchify', [p, x, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

// ── Briques RIFE (shaders rife_* / conv_transpose2d / pixel_shuffle2 / resize_bilinear / warp_bilinear).
export function recRifeAct(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, n: number, mul: number, leaky: boolean): GPUAny {
	const p = this.uniform([n, leaky ? 1 : 0], { offset: 8, value: [mul, 0.2] });
	const out = this.storage(n * 4);
	this.recordPass(enc, 'rife_act', [p, x, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

export function recRifeResconv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], cv: GPUAny, x: GPUAny, beta: GPUAny, C: number, HW: number): GPUAny {
	const p = this.uniform([C, HW]);
	const out = this.storage(C * HW * 4);
	this.recordPass(enc, 'rife_resconv', [p, cv, x, beta, out], this.grid1D(C * HW));
	trash.push(p, out);
	return out;
}

export function recConvTranspose2d(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, k: number, st: number, pad: number): GPUAny {
	const OH = (H - 1) * st - 2 * pad + k, OW = (W - 1) * st - 2 * pad + k;
	const p = this.uniformOf(48);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, k, st, pad, OH, OW]));
	const out = this.storage(Cout * OH * OW * 4);
	this.recordPass(enc, 'conv_transpose2d', [p, x, w, bias, out], this.grid1D(Cout * OH * OW));
	trash.push(p, out);
	return out;
}

export function recPixelShuffle2(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number): GPUAny {
	const p = this.uniform([C, H, W]);
	const out = this.storage(C * 4 * H * W * 4);
	this.recordPass(enc, 'pixel_shuffle2', [p, x, out], this.grid1D(C * 4 * H * W));
	trash.push(p, out);
	return out;
}

export function recResizeBilinear(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, OH: number, OW: number): GPUAny {
	const p = this.uniform([C, H, W, OH, OW], { offset: 20, value: [H / OH, W / OW] });
	const out = this.storage(C * OH * OW * 4);
	this.recordPass(enc, 'resize_bilinear', [p, x, out], this.grid1D(C * OH * OW));
	trash.push(p, out);
	return out;
}

export function recWarp(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, flow: GPUAny, C: number, H: number, W: number, fc: number): GPUAny {
	const p = this.uniform([C, H, W, fc]);
	const out = this.storage(C * H * W * 4);
	this.recordPass(enc, 'warp_bilinear', [p, x, flow, out], this.grid1D(C * H * W));
	trash.push(p, out);
	return out;
}

export function recRifeBlend(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], w0: GPUAny, w1: GPUAny, m: GPUAny, C: number, HW: number): GPUAny {
	const p = this.uniform([C, HW]);
	const out = this.storage(C * HW * 4);
	this.recordPass(enc, 'rife_blend', [p, w0, w1, m, out], this.grid1D(C * HW));
	trash.push(p, out);
	return out;
}

export function recUpsample(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, scale: number): GPUAny {
	const p = this.uniform([C, H, W, scale]);
	const n = C * (H * scale) * (W * scale);
	const out = this.storage(n * 4);
	this.recordPass(enc, 'upsample_nearest', [p, x, out], this.grid1D(n));
	trash.push(p, out);
	return out;
}

export function recConcat(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, b: GPUAny, Ca: number, Cb: number, HW: number): GPUAny {
	const out = this.storage((Ca + Cb) * HW * 4);
	enc.copyBufferToBuffer(a, 0, out, 0, Ca * HW * 4);
	enc.copyBufferToBuffer(b, 0, out, Ca * HW * 4, Cb * HW * 4);
	trash.push(out);
	return out;
}

export function recAddChannelBias(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, bias: GPUAny, C: number, HW: number): GPUAny {
	const p = this.uniform([C, HW]);
	const out = this.storage(C * HW * 4);
	this.recordPass(enc, 'add_channel_bias', [p, x, bias, out], this.grid1D(C * HW));
	trash.push(p, out);
	return out;
}

export function recTranspose(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, cols: number): GPUAny {
	const p = this.uniform([rows, cols]);
	const out = this.storage(rows * cols * 4);
	this.recordPass(enc, 'transpose2d', [p, x, out], this.grid1D(rows * cols));
	trash.push(p, out);
	return out;
}

export function recGegluSplit(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], proj: GPUAny, rows: number, F: number): GPUAny {
	const p = this.uniform([rows, F]);
	const out = this.storage(rows * F * 4);
	this.recordPass(enc, 'geglu_split', [p, proj, out], this.grid1D(rows * F));
	trash.push(p, out);
	return out;
}

export function recUpscale2x(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, sharpness = 0.5): GPUAny {
	const p = this.uniform([C, H, W], { offset: 12, value: sharpness });
	const outW = W * 2, outH = H * 2;
	const out = this.storage(C * outH * outW * 4);
	this.recordPass(enc, 'upscale2x_enhanced', [p, x, out], [Math.ceil(outW / 16), Math.ceil(outH / 16), C]);
	trash.push(p, out);
	return out;
}

// ── VIDÉO motion résident : reshapes (F,C,S)↔(S·F,C), PE temporel, attention temporelle. ──
export function recVideoGather(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], inp: GPUAny, F: number, C: number, S: number): GPUAny {
	const p = this.uniform([F, C, S]);
	const out = this.storage(S * F * C * 4);
	this.recordPass(enc, 'video_motion_gather', [p, inp, out], this.grid1D(S * F * C));
	trash.push(p, out);
	return out;
}

export function recVideoScatter(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], h: GPUAny, res: GPUAny, F: number, C: number, S: number): GPUAny {
	const p = this.uniform([F, C, S]);
	const out = this.storage(F * C * S * 4);
	this.recordPass(enc, 'video_motion_scatter', [p, h, res, out], this.grid1D(F * C * S));
	trash.push(p, out);
	return out;
}

export function recVideoAddPe(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, pe: GPUAny, F: number, C: number, S: number): GPUAny {
	const p = this.uniform([F, C, S]);
	const out = this.storage(S * F * C * 4);
	this.recordPass(enc, 'video_add_pe', [p, x, pe, out], this.grid1D(S * F * C));
	trash.push(p, out);
	return out;
}

export function recAttnTemporal(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, S: number, F: number, heads: number, hd: number): GPUAny {
	const p = this.uniform([S, F, heads, hd], { offset: 16, value: 1 / Math.sqrt(hd) });
	const out = this.storage(S * F * heads * hd * 4);
	this.recordPass(enc, 'attn_temporal', [p, q, k, v, out], this.grid1D(S * F * heads));
	trash.push(p, out);
	return out;
}

// Public recording session: a fluent set of ops that record into ONE command encoder (no per-op
// readback), plus finish() which submits once and reads back a chosen output. Lets a whole UNet
// block run as a single GPU submit instead of one-submit-per-op. Float32Array inputs (weights/
// activations from CPU) are uploaded to GPU buffers on the fly; everything is freed after finish().
export function recordingSession(this: WebGpuEngine) {
	const enc = this.device.createCommandEncoder();
	const trash: GPUAny[] = [];
	const up = (x: GPUAny): GPUAny => { if (x instanceof Float32Array) { const b = this.uploadGpu(x); trash.push(b); return b; } return x; };
	return {
		// conv2d / matmulT accept an f32 weight (Float32Array or GPU buffer), a q8web {codes,sc}
		// pair, OR a q4web {nib,sc,mn} triple — the fused-dequant kernel is picked automatically.
		conv2d: (inp: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, st: number, pd: number) =>
			(w && w.nib)
				? this.recConv2dDirectQ4(enc, trash, up(inp), w, up(bias), Cin, H, W, Cout, kh, kw, st, pd)
				: (w && w.codes)
					? this.recConv2dDirectQ8(enc, trash, up(inp), w, up(bias), Cin, H, W, Cout, kh, kw, st, pd)
					: this.recConv2dDirect(enc, trash, up(inp), up(w), up(bias), Cin, H, W, Cout, kh, kw, st, pd),
		groupNorm: (x: GPUAny, g: GPUAny, b: GPUAny, C: number, HW: number, groups: number, eps: number) => this.recGroupNorm(enc, trash, up(x), up(g), up(b), C, HW, groups, eps),
		silu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'silu', up(x), len),
		quickGelu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'quick_gelu', up(x), len),
		gelu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'gelu', up(x), len),
		relu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'relu', up(x), len),
		add: (a: GPUAny, b: GPUAny, len: number) => this.recBinary(enc, trash, 'add', up(a), up(b), len),
		geglu: (gate: GPUAny, hidden: GPUAny, len: number) => this.recBinary(enc, trash, 'geglu', up(gate), up(hidden), len),
		matmulT: (a: GPUAny, w: GPUAny, m: number, k: number, n: number) => this.recMM(enc, trash, up(a), (w instanceof Float32Array) ? up(w) : w, m, k, n, false),
		addBias: (x: GPUAny, bias: GPUAny, rows: number, cols: number) => this.recAddBias(enc, trash, up(x), up(bias), rows, cols),
		addChannelBias: (x: GPUAny, bias: GPUAny, C: number, HW: number) => this.recAddChannelBias(enc, trash, up(x), up(bias), C, HW),
		attentionFull: (q: GPUAny, k: GPUAny, v: GPUAny, nT: number, nH: number, nKv: number, hd: number, kvLen: number) => this.recAttentionFull(enc, trash, up(q), up(k), up(v), nT, nH, nKv, hd, kvLen),
		// RoPE 2D du ViT (positions (h,w) par patch — Uint32Array plate [h0,w0,h1,w1,…] ou buffer GPU).
		rope2d: (x: GPUAny, pos: GPUAny, rows: number, hd: number, nH: number, base: number) => {
			const posBuf = pos instanceof Uint32Array ? (() => { const b = this.uploadGpuRaw(new Uint8Array(pos.buffer, pos.byteOffset, pos.byteLength)); trash.push(b); return b; })() : pos;
			return this.recRope2d(enc, trash, up(x), posBuf, rows, hd, nH, base);
		},
		// CAUSAL attention (mask j ≤ pastLen+t) — CLIP's text encoder recorded in-session.
		attention: (q: GPUAny, k: GPUAny, v: GPUAny, nT: number, nH: number, nKv: number, hd: number, kvLen: number, pastLen: number) => this.recAttention(enc, trash, up(q), up(k), up(v), nT, nH, nKv, hd, kvLen, pastLen),
		upsample: (x: GPUAny, C: number, H: number, W: number, s: number) => this.recUpsample(enc, trash, up(x), C, H, W, s),
		// Encodeur T5 (video/ltxT5.ts).
		attentionBias: (q: GPUAny, k: GPUAny, v: GPUAny, bias: GPUAny, L: number, H: number, DK: number) => this.recAttentionBias(enc, trash, up(q), up(k), up(v), up(bias), L, H, DK),
		// Transformeur LTX (video/ltxTransformer.ts) : données [rows, dim].
		ropeLtx: (x: GPUAny, cs: GPUAny, sn: GPUAny, rows: number, dim: number) => this.recRopeLtx(enc, trash, up(x), up(cs), up(sn), rows, dim),
		ltxModulate: (x: GPUAny, ada: GPUAny, rows: number, dim: number, shiftOff: number, scaleOff: number) => this.recLtxModulate(enc, trash, up(x), up(ada), rows, dim, shiftOff, scaleOff),
		ltxGatedAdd: (x: GPUAny, y: GPUAny, ada: GPUAny, rows: number, dim: number, gateOff: number) => this.recLtxGatedAdd(enc, trash, up(x), up(y), up(ada), rows, dim, gateOff),
		rmsnorm: (x: GPUAny, w: GPUAny, rows: number, dim: number, eps: number) => this.recRmsnorm(enc, trash, up(x), up(w), rows, dim, eps),
		// Décodeur LTX (video/ltxDecoder.ts) : poids q8 {codes, sc}, biais f32, données [C, T, H, W].
		conv3d: (x: GPUAny, q8: GPUAny, b: GPUAny, Cin: number, T: number, H: number, W: number, Cout: number) => this.recConv3dQ8(enc, trash, up(x), q8, up(b), Cin, T, H, W, Cout),
		ltxNormAct: (x: GPUAny, ada: GPUAny, C: number, S: number, shiftOff: number, scaleOff: number, eps = 1e-8) => this.recLtxNormAct(enc, trash, up(x), up(ada), C, S, shiftOff, scaleOff, eps),
		ltxD2s: (cv: GPUAny, res: GPUAny | null, C: number, T: number, H: number, W: number, Cres: number) => this.recLtxD2s(enc, trash, up(cv), res ? up(res) : null, C, T, H, W, Cres),
		ltxUnpatchify: (x: GPUAny, C: number, T: number, H: number, W: number) => this.recLtxUnpatchify(enc, trash, up(x), C, T, H, W),
		// RIFE (video/rife.ts).
		rifeAct: (x: GPUAny, n: number, mul: number, leaky: boolean) => this.recRifeAct(enc, trash, up(x), n, mul, leaky),
		rifeResconv: (cv: GPUAny, x: GPUAny, beta: GPUAny, C: number, HW: number) => this.recRifeResconv(enc, trash, up(cv), up(x), up(beta), C, HW),
		convTranspose2d: (x: GPUAny, w: GPUAny, b: GPUAny, Cin: number, H: number, W: number, Cout: number, k: number, st: number, pad: number) => this.recConvTranspose2d(enc, trash, up(x), up(w), up(b), Cin, H, W, Cout, k, st, pad),
		pixelShuffle2: (x: GPUAny, C: number, H: number, W: number) => this.recPixelShuffle2(enc, trash, up(x), C, H, W),
		resizeBilinear: (x: GPUAny, C: number, H: number, W: number, OH: number, OW: number) => this.recResizeBilinear(enc, trash, up(x), C, H, W, OH, OW),
		warp: (x: GPUAny, flow: GPUAny, C: number, H: number, W: number, fc: number) => this.recWarp(enc, trash, up(x), up(flow), C, H, W, fc),
		rifeBlend: (w0: GPUAny, w1: GPUAny, m: GPUAny, C: number, HW: number) => this.recRifeBlend(enc, trash, up(w0), up(w1), up(m), C, HW),
		upscale2x: (x: GPUAny, C: number, H: number, W: number, sharpness = 0.5) => this.recUpscale2x(enc, trash, up(x), C, H, W, sharpness),
		layernorm: (x: GPUAny, g: GPUAny, b: GPUAny, rows: number, dim: number, eps: number) => this.recLayernorm(enc, trash, up(x), up(g), up(b), rows, dim, eps),
		concat: (a: GPUAny, b: GPUAny, Ca: number, Cb: number, HW: number) => this.recConcat(enc, trash, up(a), up(b), Ca, Cb, HW),
		transpose: (x: GPUAny, rows: number, cols: number) => this.recTranspose(enc, trash, up(x), rows, cols),
		gegluSplit: (proj: GPUAny, rows: number, F: number) => this.recGegluSplit(enc, trash, up(proj), rows, F),
		// VIDÉO motion résident (voir shaders video_*). gather/scatter/addPe/attnTemporal.
		videoGather: (inp: GPUAny, F: number, C: number, S: number) => this.recVideoGather(enc, trash, up(inp), F, C, S),
		videoScatter: (h: GPUAny, res: GPUAny, F: number, C: number, S: number) => this.recVideoScatter(enc, trash, up(h), up(res), F, C, S),
		videoAddPe: (x: GPUAny, pe: GPUAny, F: number, C: number, S: number) => this.recVideoAddPe(enc, trash, up(x), up(pe), F, C, S),
		attnTemporal: (q: GPUAny, k: GPUAny, v: GPUAny, S: number, F: number, heads: number, hd: number) => this.recAttnTemporal(enc, trash, up(q), up(k), up(v), S, F, heads, hd),
		// Buffer scratch alloué dans la session (poolé, libéré à finish sauf s'il est gardé).
		alloc: (bytes: number): GPUAny => { const b = this.storage(bytes); trash.push(b); return b; },
		// Copie GPU→GPU (concat/split des F frames) : dst[dstOff..] ← src[srcOff..], en octets.
		copy: (dst: GPUAny, dstOffBytes: number, src: GPUAny, srcOffBytes: number, bytes: number): void => {
			enc.copyBufferToBuffer(src, srcOffBytes, dst, dstOffBytes, bytes);
		},
		finish: async (outBuf: GPUAny, outLen: number): Promise<Float32Array> => {
			this.device.queue.submit([enc.finish()]);
			const out = await this.readBack(outBuf, outLen * 4);
			this.release(trash);
			return out;
		},
		// Submit WITHOUT reading back: ownership of `outBuf` transfers to the caller (it is pulled
		// out of the trash), everything else is released. The GPU-resident chaining primitive —
		// the returned buffer feeds the next session as an input, and the caller must eventually
		// releaseGpu() it (or read it with readGpu()). Queue ordering makes the pool reuse safe.
		finishKeep: (outBuf: GPUAny): GPUAny => {
			this.device.queue.submit([enc.finish()]);
			const i = trash.indexOf(outBuf);
			if (i >= 0) trash.splice(i, 1);
			this.release(trash);
			return outBuf;
		},
		// Comme finishKeep mais garde PLUSIEURS buffers (les F frames de sortie du module motion) —
		// tous retirés du trash avant libération du reste ; le caller les possède (releaseGpu ensuite).
		finishKeepMany: (bufs: GPUAny[]): GPUAny[] => {
			this.device.queue.submit([enc.finish()]);
			for (const b of bufs) { const i = trash.indexOf(b); if (i >= 0) trash.splice(i, 1); }
			this.release(trash);
			return bufs;
		},
	};
}
