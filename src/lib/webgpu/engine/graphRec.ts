// WebGpuEngine — les passes ENREGISTRÉES des modèles de langage (une passe dans l'encodeur, sortie gardée
// sur le GPU) : matmuls par format de poids, normes, RoPE, attention, MoE, conv courtes, Qwen 3.5.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.
// L'import de la classe en valeur (constantes statiques) est circulaire mais ne sert qu'à l'appel.

import { WG } from '../limits';
import { GEMV_RT_MAX, GEMV_RT1_COLS, gemvRtName, gemvRtCols, pq2RtName, PQ2_RT_COLS, PQ2_RT2_COLS } from '../wgsl/gemv';
import { WebGpuEngine } from '../kernels';
import type { LayerCfg } from '../kernels';

type GPUAny = any;

// Recording variants of each kernel: allocate the output (and any uniform), record the pass
// into `enc`, push transient buffers onto `trash` for post-submit cleanup, return the output
// buffer. They mirror the public (readback) kernels' parameter packing exactly.
export function recMatmulT(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, w: GPUAny, m: number, k: number, n: number, wF16 = false): GPUAny {
	const dims = this.uniform([m, k, n]);
	const out = this.storage(m * n * 4);
	const plan = this.matmulTPlan(m, k, n, wF16);
	this.recordPass(enc, plan.shader, [dims, a, w, out], plan.grid);
	trash.push(dims, out);
	return out;
}

// Fused int4 matmul recorded into the encoder (weight is a {nib,sc,mn} q4web triple).
export function recMatmulQ4(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, q4: GPUAny, m: number, k: number, n: number): GPUAny {
	// UN uniforme par matmul, posé par la branche choisie : le décodage en créait deux (`dims`, jamais
	// lu par le GEMV, plus le sien, jamais rendu au pool — un tampon neuf par GEMV et par jeton).
	const dimsOf = (stride = 0): GPUAny => { const u = this.uniform([m, k, n, stride]); trash.push(u); return u; };
	const out = this.storage(m * n * 4);
	// Prefill : m ≥ 32 → GEMM tuilé 32×64 bloqué en registres (chaque poids déquantifié une fois
	// pour 32 lignes) ; 2 ≤ m < 32 → kernel 4 lignes par invocation ; décodage (m==1) → 1 ligne.
	if (m === 1 && this.gemvRt1Ok && k % 32 === 0) {
		// Décodage : GEMV_RT1_COLS lignes par workgroup, activations lues une fois (cf. GEMV_RT1_COLS).
		const g = this.gemvGrid(Math.ceil(n / GEMV_RT1_COLS));
		this.recordPass(enc, gemvRtName('q4', 1, GEMV_RT1_COLS), [dimsOf(g.stride), a, q4.nib, q4.sc, q4.mn, out], g.grid);
	} else if (m === 1 && this.gemvOk) {
		// Décodage : un workgroup de 64 threads PAR ligne de sortie (cf. matmul_t_q4_vec).
		const g = this.gemvGrid(n);
		const u = dimsOf(g.stride);
		this.recordPass(enc, 'matmul_t_q4_vec', [u, a, q4.nib, q4.sc, q4.mn, out], g.grid);
	} else if (m <= 8 && this.gemvMOk && k % 32 === 0) {
		// Petits lots : GEMV « 4 colonnes » (cf. matmul_t_q4_vecm).
		const g = this.gemv4Grid(n);
		const u = dimsOf(g.stride);
		this.recordPass(enc, 'matmul_t_q4_vecm', [u, a, q4.nib, q4.sc, q4.mn, out], g.grid);
	} else if (m >= 64 && this.qSharedOk && this.qShared2Ok) {
		// v2 dès m ≥ 64 : en dessous, la moitié de la tuile de 64 lignes serait du travail perdu.
		this.recordPass(enc, 'matmul_t_q4_shared2', [dimsOf(), a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
	} else if (m >= 32 && this.qSharedOk) {
		this.recordPass(enc, 'matmul_t_q4_shared', [dimsOf(), a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
	} else if (m >= 2) {
		this.recordPass(enc, 'matmul_t_q4_tiled', [dimsOf(), a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1]);
	} else {
		this.recordPass(enc, 'matmul_t_q4', [dimsOf(), a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
	}
	trash.push(out);
	return out;
}

// Fused int8 matmul recorded into the encoder (weight is a {codes,sc} q8web pair).
export function recMatmulQ8(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, q8: GPUAny, m: number, k: number, n: number): GPUAny {
	// UN uniforme par matmul, posé par la branche choisie : le décodage en créait deux (`dims`, jamais
	// lu par le GEMV, plus le sien, jamais rendu au pool — un tampon neuf par GEMV et par jeton).
	const dimsOf = (stride = 0): GPUAny => { const u = this.uniform([m, k, n, stride]); trash.push(u); return u; };
	const out = this.storage(m * n * 4);
	// Prefill : m ≥ 32 → GEMM tuilé 32×64 bloqué en registres (chaque poids déquantifié une fois
	// pour 32 lignes) ; 2 ≤ m < 32 → kernel 4 lignes par invocation ; décodage (m==1) → 1 ligne.
	if (m === 1 && this.gemvRt1Ok && k % 32 === 0) {
		const g = this.gemvGrid(Math.ceil(n / GEMV_RT1_COLS));
		this.recordPass(enc, gemvRtName('q8', 1, GEMV_RT1_COLS), [dimsOf(g.stride), a, q8.codes, q8.sc, out], g.grid);
	} else if (m === 1 && this.gemvOk) {
		const g = this.gemvGrid(n);
		const u = dimsOf(g.stride);
		this.recordPass(enc, 'matmul_t_q8_vec', [u, a, q8.codes, q8.sc, out], g.grid);
	} else if (m >= 2 && m <= GEMV_RT_MAX && this.gemvRtOk && k % 32 === 0) {
		// Petits lots (vérification spéculative, appels groupés) : GEMV tuilé en registres (§ 34.8).
		const g = this.gemvGrid(Math.ceil(n / gemvRtCols(m)));
		const u = dimsOf(g.stride);
		this.recordPass(enc, gemvRtName('q8', m), [u, a, q8.codes, q8.sc, out], g.grid);
	} else if (m === 2 && this.gemvMOk && k % 32 === 0) {
		const g = this.gemvGrid(n);
		const u = dimsOf(g.stride);
		this.recordPass(enc, 'matmul_t_q8_vec2', [u, a, q8.codes, q8.sc, out], g.grid);
	} else if (m <= 8 && this.gemvMOk && k % 32 === 0) {
		// Petits lots (vérification spéculative, appels groupés) : GEMV « 4 colonnes ». À m = 1 il
		// perdait en situation (cf. matmul_t_q8_vecm) : le GEMV par colonne reste le chemin du décodage.
		const g = this.gemv4Grid(n);
		const u = dimsOf(g.stride);
		this.recordPass(enc, 'matmul_t_q8_vecm', [u, a, q8.codes, q8.sc, out], g.grid);
	} else if (m >= 64 && this.qSharedOk && this.qShared2Ok) {
		// v2 dès m ≥ 64 : en dessous, la moitié de la tuile de 64 lignes serait du travail perdu.
		this.recordPass(enc, 'matmul_t_q8_shared2', [dimsOf(), a, q8.codes, q8.sc, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
	} else if (m >= 32 && this.qSharedOk) {
		this.recordPass(enc, 'matmul_t_q8_shared', [dimsOf(), a, q8.codes, q8.sc, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
	} else if (m >= 2) {
		this.recordPass(enc, 'matmul_t_q8_tiled', [dimsOf(), a, q8.codes, q8.sc, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1]);
	} else {
		this.recordPass(enc, 'matmul_t_q8', [dimsOf(), a, q8.codes, q8.sc, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
	}
	trash.push(out);
	return out;
}

// Décodage (m = 1) : GEMV natif. Prefill (m ≥ 2) : la matrice est déquantifiée PUIS requantifiée
// en int8 dans des tampons de travail (le pool les recycle d'une couche à l'autre) et part dans
// le GEMM int8 tuilé — le prefill est borné par le calcul, pas par la lecture des poids, et un
// GEMM K-quant tuilé propre reste à écrire (ROADMAP).
export function recMatmulKq(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K' | 'PQ2_0'; buf: GPUAny }, m: number, k: number, n: number): GPUAny {
	if (m === 1 && w.kq === 'PQ2_0' && this.pq2RtOk) {
		// Décodage PQ2_0 : PQ2_RT_COLS lignes par workgroup, activations lues une fois (§ 34.2 ter).
		const g = this.gemvGrid(Math.ceil(n / PQ2_RT_COLS));
		const out = this.storage(n * 4);
		const dims = this.uniform([1, k, n, g.stride]);
		this.recordPass(enc, pq2RtName(1, PQ2_RT_COLS), [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m === 1 && w.kq === 'Q4_K' && this.gemvRt1Ok) {
		const g = this.gemvGrid(Math.ceil(n / GEMV_RT1_COLS));
		const out = this.storage(n * 4);
		const dims = this.uniform([1, k, n, g.stride]);
		this.recordPass(enc, gemvRtName('q4k', 1, GEMV_RT1_COLS), [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m === 1) {
		const g = this.gemvGrid(n);
		const out = this.storage(n * 4);
		const dims = this.uniform([1, k, n, g.stride]);
		this.recordPass(enc, w.kq === 'Q4_K' ? 'matmul_t_q4k_vec' : w.kq === 'Q6_K' ? 'matmul_t_q6k_vec' : 'matmul_t_pq2_vec', [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m >= 2 && m <= GEMV_RT_MAX && w.kq === 'Q4_K' && this.gemvRtOk) {
		const g = this.gemvGrid(Math.ceil(n / gemvRtCols(m)));
		const out = this.storage(m * n * 4);
		const dims = this.uniform([m, k, n, g.stride]);
		this.recordPass(enc, gemvRtName('q4k', m), [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m === 2 && w.kq === 'Q4_K' && this.gemvMOk) {
		const g = this.gemvGrid(n);
		const out = this.storage(2 * n * 4);
		const dims = this.uniform([2, k, n, g.stride]);
		this.recordPass(enc, 'matmul_t_q4k_vec2', [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m <= 8 && w.kq === 'Q4_K' && this.gemvMOk) {
		const g = this.gemv4Grid(n);
		const out = this.storage(m * n * 4);
		const dims = this.uniform([m, k, n, g.stride]);
		this.recordPass(enc, 'matmul_t_q4k_vecm', [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m === 2 && w.kq === 'PQ2_0' && this.pq2Rt2Ok) {
		// Vérification MTP (deux positions) : 2 lignes d'activations × PQ2_RT2_COLS lignes de poids.
		const g = this.gemvGrid(Math.ceil(n / PQ2_RT2_COLS));
		const out = this.storage(2 * n * 4);
		const dims = this.uniform([2, k, n, g.stride]);
		this.recordPass(enc, pq2RtName(2, PQ2_RT2_COLS), [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (m === 2 && w.kq === 'PQ2_0' && this.pq2Vec2Ok) {
		const g = this.gemvGrid(n);
		const out = this.storage(2 * n * 4);
		const dims = this.uniform([2, k, n, g.stride]);
		this.recordPass(enc, 'matmul_t_pq2_vec2', [dims, a, w.buf, out], g.grid);
		trash.push(dims, out);
		return out;
	}
	if (w.kq === 'PQ2_0' && this.pq2GemmOk && k % 128 === 0) {
		const out = this.storage(m * n * 4);
		const dims = this.uniform([m, k, n]);
		if (m >= 64 && this.pq2Gemm2Ok) this.recordPass(enc, 'matmul_t_pq2_shared2', [dims, a, w.buf, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
		else this.recordPass(enc, 'matmul_t_pq2_shared', [dims, a, w.buf, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
		trash.push(dims, out);
		return out;
	}
	const nElems = k * n, nBlocks = nElems / WebGpuEngine.BLOCK_ELEMS[w.kq], nGroups = nElems / 32;
	const { f32, codes, sc } = this.kqScratchFor(nElems, trash);
	const pd = this.uniform([nBlocks]);
	this.recordPass(enc, WebGpuEngine.DEQUANT_SHADER[w.kq], [pd, w.buf, f32], this.grid1D(nBlocks));
	enc.clearBuffer(sc, 0, Math.ceil(nGroups / 2) * 4); // quantize_q8 pose les échelles par atomicOr : repartir de zéro
	const pq = this.uniform([nGroups]);
	this.recordPass(enc, 'quantize_q8', [pq, f32, codes, sc], this.grid1D(nGroups));
	trash.push(pd, pq);
	return this.recMatmulQ8(enc, trash, a, { codes, sc }, m, k, n);
}

export function kqScratchFor(this: WebGpuEngine, nElems: number, trash: GPUAny[]): { f32: GPUAny; codes: GPUAny; sc: GPUAny } {
	if (this.kqScratch && this.kqScratch.cap >= nElems) return this.kqScratch;
	if (this.kqScratch) trash.push(this.kqScratch.f32, this.kqScratch.codes, this.kqScratch.sc);
	const mk = (size: number) => this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
	this.kqScratch = { f32: mk(nElems * 4), codes: mk(nElems), sc: mk(Math.ceil(nElems / 64) * 4), cap: nElems };
	return this.kqScratch;
}

// Grid du GEMV : une ligne de sortie par workgroup, réparti sur DEUX dimensions car `n` atteint
// 152 064 sur une tête logits — au-delà de maxComputeWorkgroupsPerDimension (65 535). `stride` est
// passé au shader pour reconstruire la colonne (col = wid.y * stride + wid.x).
// Grille des GEMV « 4 colonnes » (matmul_t_*_vecm) : ⌈n / 4⌉ workgroups, même foulée 2D.
export function gemv4Grid(this: WebGpuEngine, n: number): { grid: [number, number, number]; stride: number } {
	return this.gemvGrid(Math.ceil(n / 4));
}

export function gemvGrid(this: WebGpuEngine, n: number): { grid: [number, number, number]; stride: number } {
	const stride = 32768;
	return n <= stride
		? { grid: [n, 1, 1], stride }
		: { grid: [stride, Math.ceil(n / stride), 1], stride };
}

// Fused int3 matmul recorded into the encoder (weight is a {lo,hi,sc,mn} q3web quad). One kernel
// for all m (row-guarded) — no tiled/shared variant yet; decode is already bandwidth-bound.
export function recMatmulQ3(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, q3: GPUAny, m: number, k: number, n: number): GPUAny {
	const dims = this.uniform([m, k, n]);
	const out = this.storage(m * n * 4);
	this.recordPass(enc, 'matmul_t_q3', [dims, a, q3.lo, q3.hi, q3.sc, q3.mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
	trash.push(dims, out);
	return out;
}

// Dispatch the right matmul for a weight: q3 quad → fused int3; q4 triple → fused int4; q8 pair →
// fused int8; else f32/f16 buffer. The weight's shape (q3 flag / nib / codes / plain) selects the kernel.
export function recMM(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, w: GPUAny, m: number, k: number, n: number, wF16: boolean): GPUAny {
	if (w && w.kq) return this.recMatmulKq(enc, trash, a, w, m, k, n);
	if (w && w.q3) return this.recMatmulQ3(enc, trash, a, w, m, k, n);
	if (w && w.nib) return this.recMatmulQ4(enc, trash, a, w, m, k, n);
	if (w && w.codes) return this.recMatmulQ8(enc, trash, a, w, m, k, n);
	return this.recMatmulT(enc, trash, a, w, m, k, n, wF16);
}

export function recRmsnorm(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, rows: number, dim: number, eps: number, onePlus = false): GPUAny {
	// u32[2]=onePlus placeholder at offset 8 is overwritten by the eps float tail; onePlus sits at 12.
	const p = this.uniform([rows, dim, 0, onePlus ? 1 : 0], { offset: 8, value: eps });
	const out = this.storage(rows * dim * 4);
	// Un workgroup PAR LIGNE (rmsnorm_vec) : en décodage il n'y a qu'une ligne, et le kernel
	// une-ligne-par-thread y laissait 63 threads sur 64 inutilisés. La grid vaut `rows`, d'où la
	// garde à 65 535 (limite de workgroups par dimension) — au-delà, retour au kernel par lignes,
	// qui est justement bon dans ce régime (beaucoup de lignes, donc beaucoup de threads utiles).
	if (this.rmsVecOk && rows <= 65535) {
		const shader = (this.hasSubgroups && this.subgroupsOk) ? 'rmsnorm_vec_subgroup' : 'rmsnorm_vec';
		this.recordPass(enc, shader, [p, x, w, out], [rows, 1, 1]);
	} else {
		this.recordPass(enc, 'rmsnorm', [p, x, w, out], [Math.ceil(rows / WG), 1, 1]);
	}
	trash.push(p, out);
	return out;
}

// `interleaved` : convention d'appariement des dimensions (0 = rotate_half/HF, 1 = adjacentes/ggml
// NORM pour les archs llama/mistral/smollm3). Écrit à l'offset 20, juste après le `base` f32.
export function recRope(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, interleaved = false): GPUAny {
	const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
	this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
	const out = this.storage(rows * headDim * 4);
	this.recordPass(enc, 'rope', [p, x, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

// M-RoPE (LLM Qwen2-VL) : `pos` = buffer GPU de triplets u32 (t, h, w) par token, `sections` =
// tailles [t, h, w] → bornes cumulées c0/c1 dans l'uniform.
export function recRopeMrope(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, pos: GPUAny, rows: number, headDim: number, nHeads: number, base: number, sections: number[]): GPUAny {
	const c0 = sections[0], c1 = sections[0] + sections[1];
	const p = this.uniform([rows, headDim, nHeads, c0, c1], { offset: 20, value: base });
	const out = this.storage(rows * headDim * 4);
	this.recordPass(enc, 'rope_mrope', [p, x, pos, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

// Upload (une fois par forward) des buffers annexes du RoPE si le cfg en porte — positions 3D
// M-RoPE (qwen2vl) et/ou facteurs de fréquence (llama3). Appelé par les trois forwards
// résidents avant la boucle de couches ; no-op pour les archs qui n'en portent pas.
export function preparePositions(this: WebGpuEngine, cfg: LayerCfg, trash: GPUAny[]): void {
	if (cfg.positions && cfg.mropeSections) {
		const b = this.storage(cfg.positions.byteLength);
		this.device.queue.writeBuffer(b, 0, cfg.positions);
		trash.push(b);
		cfg._posGpu = b;
	}
	if (cfg.ropeFactors) {
		const b = this.storage(cfg.ropeFactors.byteLength);
		this.device.queue.writeBuffer(b, 0, cfg.ropeFactors);
		trash.push(b);
		cfg._ffGpu = b;
	}
}

// RoPE 2D (ViT Qwen2-VL) : `pos` = paires u32 (h, w) par patch (CPU Uint32Array ou buffer GPU).
export function recRope2d(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, pos: GPUAny, rows: number, headDim: number, nHeads: number, base: number): GPUAny {
	const p = this.uniform([rows, headDim, nHeads, 0], { offset: 16, value: base });
	const out = this.storage(rows * headDim * 4);
	this.recordPass(enc, 'rope_2d', [p, x, pos, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

// RoPE à facteurs de fréquence (buffer GPU ff [headDim/2]) — même packing que recRope.
export function recRopeFactors(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, ff: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, interleaved = false): GPUAny {
	const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
	this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
	const out = this.storage(rows * headDim * 4);
	this.recordPass(enc, 'rope_factors', [p, x, ff, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

// SPLIT-K du décodage (ROADMAP § 34.7) — le plan : tranches de 64 positions (mesuré meilleur que 128
// à toutes les longueurs, 96 → 8 192, banc scripts/e2e/attn-decode.mjs), élargies par multiples de
// 64 seulement quand il faudrait plus de tranches que le plafond. Le plafond borne la grille à ~4 096
// workgroups (et le tampon partiel à ~8 Mo pour des têtes de 512) : de quoi remplir n'importe quel
// GPU. null → kernel d'un seul tenant : gate tombé, régime prefill (≥ 256 (token, tête), où le
// parallélisme ne manque pas), ou une seule tranche (contexte ≤ 64 : rien à découper).
// `span` = la plus longue plage vue par un token : tout le cache, ou la fenêtre glissante.
export function attnSplitPlan(this: WebGpuEngine, nTokens: number, nHeads: number, headDim: number, kvLen: number, window = 0): { chunk: number; nSplits: number } | null {
	if (!this.attnSplitOk || nTokens * nHeads >= 256 || headDim > 512) return null;
	const span = window > 0 ? Math.min(kvLen, window) : kvLen;
	const maxSplits = Math.max(1, Math.min(256, Math.floor(4096 / (nTokens * nHeads))));
	const chunk = 64 * Math.ceil(span / (64 * maxSplits));
	const nSplits = Math.ceil(span / chunk);
	return nSplits >= 2 ? { chunk, nSplits } : null;
}

// Enregistre les deux passes du split-K : `kernel` (une des trois variantes …_split) sur la grille
// (token·tête, tranche), qui écrit l'état partiel de chaque tranche, puis la recombinaison dans `out`.
// `p` est l'uniforme d'attention (attnUniform, 48 o) : chunk et nSplits y sont posés aux octets 36-43.
export function recAttnSplit(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], kernel: string, p: GPUAny, inputs: GPUAny[], out: GPUAny, nTokens: number, nHeads: number, headDim: number, plan: { chunk: number; nSplits: number }): void {
	this.device.queue.writeBuffer(p, 36, new Uint32Array([plan.chunk, plan.nSplits]));
	const part = this.storage(nTokens * nHeads * plan.nSplits * (headDim + 2) * 4);
	this.recordPass(enc, kernel, [p, ...inputs, part], [nTokens * nHeads, plan.nSplits, 1]);
	const pc = this.uniform([nHeads, headDim, plan.nSplits, nTokens]);
	this.recordPass(enc, 'attention_split_combine', [pc, part, out], [nTokens * nHeads, 1, 1]);
	trash.push(part, pc);
}

export function recAttention(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale?: number, softcap = 0, window = 0): GPUAny {
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const out = this.storage(nTokens * nHeads * headDim * 4);
	// Décodage à contexte > 64 : split-K d'abord (attnSplitPlan dit quand). Têtes ≤ 128 → la boucle
	// d'attention_decode ; 129-512 (multiples de 4) → celle d'attention_wide.
	const plan = this.attnSplitPlan(nTokens, nHeads, headDim, kvLen, window);
	if (plan && (headDim <= 128 || headDim % 4 === 0)) {
		this.recAttnSplit(enc, trash, headDim <= 128 ? 'attention_decode_split' : 'attention_wide_split', p, [q, k, v], out, nTokens, nHeads, headDim, plan);
		trash.push(p, out);
		return out;
	}
	// Trois kernels, une seule math. Décodage (peu de (token, tête) → l'ancien kernel n'occupait
	// que nTokens·nHeads lanes) : un workgroup PAR (token, tête), softmax en ligne — le coût par
	// token restait linéaire en contexte mais tournait sur ~1 % du GPU (1 t/s mobile à contexte
	// long). Prefill : un workgroup par TUILE DE 4 REQUÊTES, qui amortit le balayage de K/V sur
	// les 4 — là l'occupation n'a jamais manqué, c'est la réutilisation (attention mesurée à
	// 60,5 % du prefill le 16/08). Repli commun sur le kernel thread-par-tête, correct partout.
	// attnDecodeOk / attnPrefillOk : repli automatique si le gate à forme réelle a échoué sur ce
	// GPU (?attndecode=0 et ?attnprefill=0 forcent, pour départager en A/B).
	if (this.attnDecodeOk && nTokens * nHeads < 256 && headDim <= 128) {
		this.recordPass(enc, 'attention_decode', [p, q, k, v, out], [nTokens * nHeads, 1, 1]);
	} else if (this.attnPrefillOk && headDim <= 128) {
		this.recordPass(enc, 'attention_prefill', [p, q, k, v, out], [Math.ceil(nTokens / 4) * nHeads, 1, 1]);
	} else if (this.attnWideOk && headDim > 128 && headDim <= 512 && headDim % 4 === 0 && nTokens * nHeads <= WebGpuEngine.MAX_WG_DIM) {
		this.recordPass(enc, 'attention_wide', [p, q, k, v, out], [nTokens * nHeads, 1, 1]);
	} else {
		this.recordPass(enc, 'attention', [p, q, k, v, out], [Math.ceil((nTokens * nHeads) / WG), 1, 1]);
	}
	trash.push(p, out);
	return out;
}

// Quantize `rows` new K/V rows (f32 src) into the persistent int8 cache + f32 scales at row
// offset. Writes into the PERSISTENT buffers (not trash) — only the uniform is transient.
export function recQuantizeKv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], src: GPUAny, codes: GPUAny, scales: GPUAny, rows: number, nKvHeads: number, headDim: number, rowOffset: number): void {
	const p = this.uniform([rows, nKvHeads, headDim, rowOffset]);
	this.recordPass(enc, 'quantize_kv', [p, src, codes, scales], this.grid1D(rows * nKvHeads));
	trash.push(p);
}

// Attention over the int8 KV cache (codes + scales), fused dequant. Mirrors recAttention's packing.
export function recAttentionQ8(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], q: GPUAny, kc: GPUAny, ks: GPUAny, vc: GPUAny, vs: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale?: number, softcap = 0, window = 0): GPUAny {
	const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
	const out = this.storage(nTokens * nHeads * headDim * 4);
	// Même bascule décodage/prefill (+ replis attnDecodeOk / attnPrefillOk) que recAttention —
	// voir là-bas. Le tuilage compte encore plus ici : le cache int8 est le chemin des contextes
	// LONGS, où le balayage de K/V est justement le poste dominant. Split-K d'abord, comme là-bas.
	const plan = headDim <= 128 ? this.attnSplitPlan(nTokens, nHeads, headDim, kvLen, window) : null;
	if (plan) {
		this.recAttnSplit(enc, trash, 'attention_decode_q8kv_split', p, [q, kc, ks, vc, vs], out, nTokens, nHeads, headDim, plan);
	} else if (this.attnDecodeOk && nTokens * nHeads < 256 && headDim <= 128) {
		this.recordPass(enc, 'attention_decode_q8kv', [p, q, kc, ks, vc, vs, out], [nTokens * nHeads, 1, 1]);
	} else if (this.attnPrefillOk && headDim <= 128) {
		this.recordPass(enc, 'attention_prefill_q8kv', [p, q, kc, ks, vc, vs, out], [Math.ceil(nTokens / 4) * nHeads, 1, 1]);
	} else {
		this.recordPass(enc, 'attention_q8kv', [p, q, kc, ks, vc, vs, out], [Math.ceil((nTokens * nHeads) / WG), 1, 1]);
	}
	trash.push(p, out);
	return out;
}

export function recAddBias(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, bias: GPUAny, rows: number, cols: number): GPUAny {
	const p = this.uniform([rows, cols]);
	const out = this.storage(rows * cols * 4);
	this.recordPass(enc, 'addbias', [p, x, bias, out], this.grid1D(rows * cols));
	trash.push(p, out);
	return out;
}

export function recBinary(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], name: string, a: GPUAny, b: GPUAny, len: number): GPUAny {
	const out = this.storage(len * 4);
	this.recordPass(enc, name, [a, b, out], this.grid1D(len));
	trash.push(out);
	return out;
}

export function snapOrDummy(this: WebGpuEngine, snap?: GPUAny): GPUAny {
	if (snap) return snap;
	if (!this.dummySnap) this.dummySnap = this.device.createBuffer({ size: 16, usage: WebGpuEngine.STORAGE_USAGE });
	return this.dummySnap;
}

export function recQwen35Conv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, state: GPUAny, T: number, C: number, snap?: GPUAny, snapT = 0xFFFFFFFF): GPUAny {
	const p = this.uniform([T, C, snap ? snapT : 0xFFFFFFFF]);
	const out = this.storage(T * C * 4);
	this.recordPass(enc, 'qwen35_conv_batch', [p, x, w, state, out, this.snapOrDummy(snap)], this.grid1D(C));
	trash.push(p, out);
	return out;
}

// Gated DeltaNet sur T tokens : état S [Hv, S, S] mis à jour en place ; sortie [T, Hv, S].
export function recQwen35Gdn(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], conv: GPUAny, alpha: GPUAny, beta: GPUAny, dt: GPUAny, A: GPUAny, state: GPUAny, T: number, Hv: number, Hk: number, S: number, convStride: number, kOff: number, vOff: number, eps: number, snap?: GPUAny, snapT = 0xFFFFFFFF): GPUAny {
	// 9 champs (36 o) : l'uniforme de 32 o d'uniform() ne suffit plus → tampon de 48 o.
	const p = this.uniformOf(48);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([T, Hv, Hk, S, convStride, kOff, vOff]));
	this.device.queue.writeBuffer(p, 28, new Float32Array([eps]));
	this.device.queue.writeBuffer(p, 32, new Uint32Array([snap ? snapT : 0xFFFFFFFF]));
	const out = this.storage(T * Hv * S * 4);
	this.recordPass(enc, 'qwen35_gdn_batch', [p, conv, alpha, beta, dt, A, state, out, this.snapOrDummy(snap)], [Hv, 1, 1]);
	trash.push(p, out);
	return out;
}

// Rotation de Hadamard d'entrée d'un poids replié (cf. wgsl/quant.ts hadamard_rows) : [T, W] → [T, W].
// perm : réordonnancement « gdn_v_grouped » de ssm_out ({ hd, nk, rep }), sinon identité.
export function recHadamard(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, T: number, W: number, signs: GPUAny, perm?: { hd: number; nk: number; rep: number }): GPUAny {
	if (W % 1024 !== 0) throw new Error(`Hadamard : largeur ${W} non multiple de 1 024`);
	const p = this.uniform([T, W, perm?.hd ?? 1, perm?.nk ?? 1, perm?.rep ?? 1]);
	const out = this.storage(T * W * 4);
	if (this.fwhtOk) this.recordPass(enc, 'hadamard_rows', [p, x, signs, out], [W / 1024, T, 1]);
	else this.recordPass(enc, 'hadamard_rows_naive', [p, x, signs, out], this.grid1D(T * W));
	trash.push(p, out);
	return out;
}

export function recRopePartial(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, nRot: number): GPUAny {
	const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
	this.device.queue.writeBuffer(p, 20, new Uint32Array([nRot]));
	const out = this.storage(rows * headDim * 4);
	this.recordPass(enc, 'rope_partial', [p, x, out], [Math.ceil(rows / WG), 1, 1]);
	trash.push(p, out);
	return out;
}

// RMSNorm groupée : x [rows, dim] normé par segments de dim/groups, poids complet [dim].
export function recRmsnormGrouped(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, rows: number, dim: number, groups: number, eps: number): GPUAny {
	const p = this.uniform([rows, dim, groups], { offset: 12, value: eps });
	const out = this.storage(rows * dim * 4);
	this.recordPass(enc, 'rmsnorm_grouped', [p, x, w, out], [rows * groups, 1, 1]);
	trash.push(p, out);
	return out;
}

// ── MoE ───────────────────────────────────────────────────────────────────────────────────
// Routage : logits [T, E] → ids u32 [T, K] et poids f32 [T, K] (softmax sur les K retenus × scale).
export function recMoeRoute(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], logits: GPUAny, T: number, E: number, K: number, scale = 1): { ids: GPUAny; w: GPUAny } {
	if (K > 16) throw new Error(`MoE : K = ${K} > 16 non géré par moe_route`);
	const p = this.uniform([T, E, K], { offset: 12, value: scale });
	const ids = this.storage(T * K * 4), w = this.storage(T * K * 4);
	this.recordPass(enc, 'moe_route', [p, logits, ids, w], [Math.ceil(T / 64), 1, 1]);
	trash.push(p, ids, w);
	return { ids, w };
}

// GEMV d'experts : pour chaque case (T·K), y[case] = W[ids[case]] · a[case / aDiv]. W = tenseur
// K-quant natif [E][n][k] ; aDiv = K quand toutes les cases d'un token lisent x[t] (gate/up), 1
// quand chaque case a sa propre entrée (down). Rend [slots, n].
export function recMoeGemv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K'; buf: GPUAny }, ids: GPUAny, slots: number, aDiv: number, k: number, n: number): GPUAny {
	const g = this.gemvGrid(n);
	const out = this.storage(slots * n * 4);
	const dims = this.uniform([aDiv, k, n, g.stride]);
	this.recordPass(enc, w.kq === 'Q4_K' ? 'moe_q4k_vec' : 'moe_q6k_vec', [dims, a, w.buf, out, ids], [g.grid[0], g.grid[1], slots]);
	trash.push(dims, out);
	return out;
}

// Cases triées par expert : perm [S] (ordre stable) et off [E+1].
export function recMoeGroup(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], ids: GPUAny, S: number, E: number): { perm: GPUAny; off: GPUAny } {
	if (E > 512) throw new Error(`MoE : E = ${E} > 512 non géré par moe_group`);
	const p = this.uniform([S, E]);
	const perm = this.storage(S * 4), off = this.storage((E + 1) * 4);
	this.recordPass(enc, 'moe_group', [p, ids, perm, off], [1, 1, 1]);
	trash.push(p, perm, off);
	return { perm, off };
}

// GEMM groupé : même contrat que recMoeGemv (rend [S, n]), une tuile de poids pour 32 cases d'un
// même expert. maxRows = plafond de cases par expert (T : un token ne choisit un expert qu'une fois).
export function recMoeGemm(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K'; buf: GPUAny }, grp: { perm: GPUAny; off: GPUAny }, S: number, E: number, maxRows: number, aDiv: number, k: number, n: number): GPUAny {
	const out = this.storage(S * n * 4);
	const dims = this.uniform([S, k, n, aDiv]);
	this.recordPass(enc, w.kq === 'Q4_K' ? 'moe_q4k_grouped' : 'moe_q6k_grouped', [dims, a, w.buf, out, grp.perm, grp.off], [Math.ceil(n / 64), Math.ceil(maxRows / 32), E]);
	trash.push(dims, out);
	return out;
}

export function recMoeSum(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], y: GPUAny, w: GPUAny, T: number, K: number, d: number): GPUAny {
	const p = this.uniform([T, K, d]);
	const out = this.storage(T * d * 4);
	this.recordPass(enc, 'moe_sum', [p, y, w, out], this.grid1D(T * d));
	trash.push(p, out);
	return out;
}

// Shortconv LFM sur T jetons pour les modèles à graphe propre (lfm3Model.ts) : batchée dès que
// T ≥ LC-1 (gate lfm2BatchOk), sinon déroulée jeton par jeton — le kernel mono-jeton lit SA
// ligne en tête de tampon, chaque ligne de bcx [T][3D] est donc recopiée à part. L'état
// stateBuf [(LC-1)·D] persiste (mis à jour en place, jamais mis au trash).
export function recShortConv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number, T: number): GPUAny {
	if (T >= LC - 1 && this.lfm2BatchOk) return this.recLfm2ShortConvBatch(enc, trash, bcx, stateBuf, wConv, D, LC, T);
	if (T === 1) return this.recLfm2ShortConv(enc, trash, bcx, stateBuf, wConv, D, LC);
	const out = this.storage(T * D * 4); trash.push(out);
	for (let t = 0; t < T; t++) {
		const row = this.storage(3 * D * 4); trash.push(row);
		enc.copyBufferToBuffer(bcx, t * 3 * D * 4, row, 0, 3 * D * 4);
		const o = this.recLfm2ShortConv(enc, trash, row, stateBuf, wConv, D, LC);
		enc.copyBufferToBuffer(o, 0, out, t * D * 4, D * 4);
	}
	return out;
}

// o = x · sigmoid(g[i / hd]) — porte scalaire par (token, tête), Spark-X2.5. g [T·H].
export function recHeadGate(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, g: GPUAny, len: number, hd: number): GPUAny {
	const p = this.uniform([len, hd]);
	const out = this.storage(len * 4);
	this.recordPass(enc, 'head_gate', [p, x, g, out], this.grid1D(len));
	trash.push(p, out);
	return out;
}

export function recScale(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, s: number, len: number): GPUAny {
	const p = this.uniform([len], { offset: 4, value: s });
	const out = this.storage(len * 4);
	this.recordPass(enc, 'scale', [p, x, out], this.grid1D(len));
	trash.push(p, out);
	return out;
}

// LFM2 shortconv ENREGISTRÉE (chemin résident) : même shader que lfm2ShortConv mais l'état
// `stateBuf` reste sur le GPU (mis à jour in-place par le shader) et n'est PAS mis au trash.
export function recLfm2ShortConv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number): GPUAny {
	const p = this.uniform([D, LC]);
	const out = this.storage(D * 4);
	this.recordPass(enc, 'lfm2_shortconv', [p, bcx, wConv, stateBuf, out], this.grid1D(D));
	trash.push(p, out); // stateBuf persiste
	return out;
}

// Un pas de la chaîne de Markov DSpark (wgsl/dspark.ts) : col = logits[row] + w2 · w1[prevBuf[prevOff]].
// w1, w2 : tampons Q4_K bruts (uploadKq(...).buf), `n` lignes de 256. Rend col [n] (au trash).
export function recDsparkMarkov(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], prevBuf: GPUAny, prevOff: number, w1: GPUAny, w2: GPUAny, logits: GPUAny, row: number, n: number): GPUAny {
	const p = this.uniform([n, row, prevOff, 0]);
	const col = this.storage(n * 4);
	this.recordPass(enc, 'dspark_markov', [p, prevBuf, w1, w2, logits, col], this.grid1D(n));
	trash.push(p, col);
	return col;
}
