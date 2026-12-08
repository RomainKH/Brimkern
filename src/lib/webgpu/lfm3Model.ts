// LFM3 (LiquidAI, 1.7B) — graphe propre, 100 % résident, une soumission GPU par appel.
//
// Référence : llama.cpp src/models/lfm3.cpp + lfm-base.cpp (ajoutés le 2026-10-27, #31252). Un
// hybride à la LFM2, avec trois différences qui empêchent de réutiliser lfm2Model.ts :
//   1. couches shortconv (head_count_kv = 0) à noyau 7 (LFM2 : 3) — bx = b·x, conv causale sur un
//      état de 6 lignes, y = c·conv, puis out_proj ;
//   2. couches d'attention GQA (16 têtes de 128, 4 KV ; une couche sur deux, 2, 4…22) avec q/k-norm
//      par tête, RoPE NEOX sur toute la tête, PORTE SCALAIRE par tête sigmoid(attn_norm(x)·Wg) avant
//      attn_output (kernel head_gate de Spark-X2.5). Le motif du GGUF met 5 d'entre elles (4, 8…20) à
//      fenêtre glissante (256, θ 1e4, sans facteurs), les 6 autres globales (θ 1e6 + rope_freqs) ;
//   3. normes EN SANDWICH : post_attention_norm sur la sortie du bloc (conv OU attention) avant le
//      résiduel, post_ffw_norm sur celle du FFN (SwiGLU). Tête liée à token_embd, pas d'échelle
//      d'embedding.
// L'état de conv ne se rembobine pas : `recurrentState` (cf. Qwen35Model) — le chat ne reprend une
// session que sur une continuation exacte.
//
// Le MÊME graphe sert les GGUF LFM2/LFM2.5 (profil `lfm2` du parseur, llama.cpp src/models/lfm2.cpp) :
// shortconv à noyau 3, toutes les attentions globales (θ 1e6, pas de rope_freqs), PAS de porte par
// tête ni de normes en sandwich, norme finale nommée `token_embd_norm`. Les .brik LFM2 gardent
// lfm2Model.ts (leurs dtypes q4/q8 maison n'ont pas de chemin ici).

import { CustomWebModel, type TensorSource } from './model';
import { type WebGpuEngine } from './kernels';
import { type Manifest } from './ggufParser';
import { GraphModel, type Gpu } from './graphModel';
import { GateError } from './gateError';
import type { DsparkSpec } from './dsparkSpec';

interface Lfm3Layer {
	attnNorm: Gpu; postAttnNorm?: Gpu; ffnNorm: Gpu; postFfnNorm?: Gpu;
	wgate: Gpu; wup: Gpu; wdown: Gpu;
	// shortconv
	inProj?: Gpu; convW?: Gpu; outProj?: Gpu;
	// attention
	wq?: Gpu; wk?: Gpu; wv?: Gpu; wg?: Gpu; wo?: Gpu; qNorm?: Gpu; kNorm?: Gpu;
}

// Profil commun : LFM3 tel que le parseur le donne, LFM2 ramené à la même forme.
interface LfmProfile { attn: boolean[]; swa: boolean[]; window: number; ropeThetaSwa: number; lCache: number }

// Passe de VÉRIFICATION du décodage spéculatif (DSpark, § 34.8) : ce que recordForward laisse en plus.
// taps = la sortie de CHAQUE couche (entrée de la suivante) ; bcx / snap = par couche conv, l'entrée
// de la conv sur les T lignes et l'état d'AVANT la passe — de quoi rembobiner l'état sur les lignes
// acceptées (recordConvRewind) ; normed = les T lignes après la norme finale [T, d].
// Tout vit dans le `trash` de la passe : ne le relâcher qu'APRÈS avoir soumis le rembobinage.
export interface VerifyHook { taps: Gpu[]; bcx: Map<number, Gpu>; snap: Map<number, Gpu>; normed: Gpu | null }

export class Lfm3Model extends GraphModel<null> {
	private layers: Lfm3Layer[] = [];
	private ropeFf: Gpu = null;
	private convState = new Map<number, Gpu>();
	private readonly l3: LfmProfile;
	protected readonly isLfm2: boolean;
	private hook: VerifyHook | null = null;
	/** Décodage spéculatif DSpark, posé après le chargement quand un drafter existe pour ce modèle
	 *  (dsparkAttach.ts) ; le chat s'en sert s'il est là. Libéré avec le modèle. */
	public dspark: DsparkSpec | null = null;
	/** Vrai après unload() : un drafter arrivé trop tard se libère au lieu de s'accrocher. */
	public unloaded = false;

	constructor(engine: WebGpuEngine, file: Blob | File | TensorSource, manifest: Manifest) {
		super(engine, file, manifest);
		const c = manifest.config;
		if (c.lfm3) { this.l3 = c.lfm3; this.isLfm2 = false; }
		else if (c.lfm2) {
			this.isLfm2 = true;
			this.l3 = { attn: c.lfm2.kvHeadsPerLayer.map((n) => n > 0), swa: c.lfm2.kvHeadsPerLayer.map(() => false), window: 0, ropeThetaSwa: c.ropeTheta, lCache: c.lfm2.lCache };
		} else throw new Error('Lfm3Model : manifeste sans config lfm3 ni lfm2');
	}

	get recurrentState(): boolean { return true; }

	// LFM2 : la norme finale s'appelle token_embd_norm dans le GGUF (llama.cpp : model.tok_norm).
	protected async getFinalNormGpu(): Promise<any> {
		if (!this.finalNormGpu) {
			const name = this.manifest.tensors['output_norm.weight'] ? 'output_norm.weight' : 'token_embd_norm.weight';
			this.finalNormGpu = this.engine.uploadGpu(await this.dequant(name));
		}
		return this.finalNormGpu;
	}

	private async loadLayer(i: number): Promise<Lfm3Layer> {
		await this.ensureLayerSpan(i);
		const p = `blk.${i}`;
		const has = (n: string) => !!this.manifest.tensors[`${p}.${n}.weight`];
		const vec = async (n: string) => this.up(await this.dequant(`${p}.${n}.weight`));
		const [attnNorm, ffnNorm, postAttnNorm, postFfnNorm] = await Promise.all([
			vec('attn_norm'), vec('ffn_norm'),
			has('post_attention_norm') ? vec('post_attention_norm') : Promise.resolve(undefined),
			has('post_ffw_norm') ? vec('post_ffw_norm') : Promise.resolve(undefined),
		]);
		const l: Lfm3Layer = {
			attnNorm, ffnNorm, postAttnNorm, postFfnNorm,
			wgate: await this.mat(`${p}.ffn_gate.weight`),
			wup: await this.mat(`${p}.ffn_up.weight`),
			wdown: await this.mat(`${p}.ffn_down.weight`),
		};
		if (this.l3.attn[i]) {
			l.wq = await this.mat(`${p}.attn_q.weight`);
			l.wk = await this.mat(`${p}.attn_k.weight`);
			l.wv = await this.mat(`${p}.attn_v.weight`);
			if (has('attn_gate')) l.wg = await this.mat(`${p}.attn_gate.weight`); // LFM3 seulement
			l.wo = await this.mat(`${p}.attn_output.weight`);
			l.qNorm = await vec('attn_q_norm');
			l.kNorm = await vec('attn_k_norm');
		} else {
			// conv.weight [LC, D] en F32 : w[i·LC + k], k = LC-1 = le jeton courant (ggml_ssm_conv).
			l.convW = await vec('shortconv.conv');
			l.inProj = await this.mat(`${p}.shortconv.in_proj.weight`);
			l.outProj = await this.mat(`${p}.shortconv.out_proj.weight`);
		}
		this.dropLayerBytes(i);
		return l;
	}

	async prewarmGpu(onProgress?: (doneBytes: number, totalBytes: number) => void): Promise<void> {
		if (this.isLfm2 ? !this.engine.lfm2GraphOk : !this.engine.lfm3Ok) throw this.isLfm2
			? new GateError('LFM2 GGUF is not available on this GPU (startup self-check failed, or ?lfm2gguf=0).', 'LFM2 en GGUF indisponible sur ce GPU (selfValidate, ou ?lfm2gguf=0).')
			: new GateError('LFM3 is not available on this GPU (startup self-check failed, or ?lfm3=0).', 'LFM3 indisponible sur ce GPU (selfValidate, ou ?lfm3=0).');
		const { blockCount, d, headDim } = this.manifest.config;
		const layerBytes = this.layerBytes(blockCount);
		const total = layerBytes.reduce((a, b) => a + b, 0);
		let done = 0;
		const ff = this.manifest.tensors['rope_freqs.weight'] ? await this.dequant('rope_freqs.weight') : new Float32Array(headDim / 2).fill(1);
		this.ropeFf = this.up(ff);
		for (let i = 0; i < blockCount; i++) {
			this.layers[i] = await this.loadLayer(i);
			await this.engine.settleGpu(); // cf. Gemma4Model.prewarmGpu : sans ça le pic double
			done += layerBytes[i];
			onProgress?.(done, total);
		}
		await this.getFinalNormGpu();
		await this.getProjectionQ8(d);
		await this.engine.settleGpu();
	}

	protected prepareInputs(): Promise<null> { return Promise.resolve(null); }

	// État de conv : remis à zéro avec le KV (createBuffer rend un tampon à zéro, garanti par WebGPU).
	protected resetState(): void {
		super.resetState();
		for (const b of this.convState.values()) b.destroy?.();
		this.convState.clear();
	}
	private convFor(i: number): Gpu {
		let b = this.convState.get(i);
		if (!b) {
			const G = globalThis as any;
			b = this.engine.device.createBuffer({ size: (this.l3.lCache - 1) * this.manifest.config.d * 4, usage: G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC });
			this.convState.set(i, b);
		}
		return b;
	}

	public unload(): void {
		this.unloaded = true;
		this.dspark?.unload();
		this.dspark = null;
		this.resetState();
		for (const l of this.layers) for (const b of Object.values(l)) if (b) CustomWebModel.destroyWeight(b);
		this.layers = [];
		this.ropeFf?.destroy?.();
		this.ropeFf = null;
		super.unload();
	}

	protected recordForward(enc: Gpu, trash: Gpu[], embeds: Float32Array, _extra: null, T: number, pastLen: number, taps?: Gpu[]): Gpu {
		const e = this.engine;
		const c = this.manifest.config, l3 = this.l3;
		const { d, nHeads, nKvHeads, headDim: hd, ffn, rmsEps: eps } = c;
		const qDim = nHeads * hd, kvDim = nKvHeads * hd, kvLen = pastLen + T;
		const x0 = e.storage(embeds.byteLength); trash.push(x0);
		e.device.queue.writeBuffer(x0, 0, embeds);
		let x: Gpu = x0;
		for (let i = 0; i < c.blockCount; i++) {
			const layerStart = trash.length;
			const w = this.layers[i];
			const n1 = e.recRmsnorm(enc, trash, x, w.attnNorm, T, d, eps);
			let o: Gpu;
			if (!l3.attn[i]) {
				const bcx = e.recMM(enc, trash, n1, w.inProj, T, d, 3 * d, false);
				if (this.hook) {
					const st = this.convFor(i), bytes = (l3.lCache - 1) * d * 4;
					const snap = e.storage(bytes); trash.push(snap);
					enc.copyBufferToBuffer(st, 0, snap, 0, bytes);
					this.hook.snap.set(i, snap); this.hook.bcx.set(i, bcx);
				}
				const conv = e.recShortConv(enc, trash, bcx, this.convFor(i), w.convW, d, l3.lCache, T);
				o = e.recMM(enc, trash, conv, w.outProj, T, d, d, false);
			} else {
				const swa = l3.swa[i];
				const rope = (v: Gpu, nH: number) => swa
					? e.recRope(enc, trash, v, T * nH, hd, nH, pastLen, l3.ropeThetaSwa, false)
					: e.recRopeFactors(enc, trash, v, this.ropeFf, T * nH, hd, nH, pastLen, c.ropeTheta, false);
				const q = rope(e.recRmsnorm(enc, trash, e.recMM(enc, trash, n1, w.wq, T, d, qDim, false), w.qNorm, T * nHeads, hd, eps), nHeads);
				const k = rope(e.recRmsnorm(enc, trash, e.recMM(enc, trash, n1, w.wk, T, d, kvDim, false), w.kNorm, T * nKvHeads, hd, eps), nKvHeads);
				const v = e.recMM(enc, trash, n1, w.wv, T, d, kvDim, false);
				const cache = this.ensureKv(i, kvLen, kvDim);
				enc.copyBufferToBuffer(k, 0, cache.k, pastLen * kvDim * 4, T * kvDim * 4);
				enc.copyBufferToBuffer(v, 0, cache.v, pastLen * kvDim * 4, T * kvDim * 4);
				const attn = e.recAttention(enc, trash, q, cache.k, cache.v, T, nHeads, nKvHeads, hd, kvLen, pastLen, 1 / Math.sqrt(hd), 0, swa ? l3.window : 0);
				const gated = w.wg ? e.recHeadGate(enc, trash, attn, e.recMM(enc, trash, n1, w.wg, T, d, nHeads, false), T * qDim, hd) : attn;
				o = e.recMM(enc, trash, gated, w.wo, T, qDim, d, false);
			}
			if (w.postAttnNorm) o = e.recRmsnorm(enc, trash, o, w.postAttnNorm, T, d, eps);
			const h = e.recBinary(enc, trash, 'add', o, x, T * d);

			const n2 = e.recRmsnorm(enc, trash, h, w.ffnNorm, T, d, eps);
			const g = e.recBinary(enc, trash, 'swiglu', e.recMM(enc, trash, n2, w.wgate, T, d, ffn, false), e.recMM(enc, trash, n2, w.wup, T, d, ffn, false), T * ffn);
			let f = e.recMM(enc, trash, g, w.wdown, T, ffn, d, false);
			if (w.postFfnNorm) f = e.recRmsnorm(enc, trash, f, w.postFfnNorm, T, d, eps);
			x = e.recBinary(enc, trash, 'add', f, h, T * d);
			taps?.push(x);
			if (!taps) e.recycleStorage(trash.slice(layerStart).filter((b) => b !== x));
		}
		const normed = e.recRmsnorm(enc, trash, x, this.finalNormGpu, T, d, eps);
		if (this.hook) this.hook.normed = normed;
		const last = e.storage(d * 4); trash.push(last);
		enc.copyBufferToBuffer(normed, (T - 1) * d * 4, last, 0, d * 4);
		return last;
	}

	// ── Décodage spéculatif DSpark (§ 34.8, dsparkSpec.ts) ─────────────────────────────────────────
	// Seulement l'état de conv à noyau 3 (LFM2) est rembobiné par lfm2_shortconv_state ; le KV
	// d'attention, lui, est simplement réécrit au tour suivant (kvLen le borne).

	/** Embeddings des jetons + session (remise à zéro si pastLen = 0 ou autre session). */
	public async specPrepare(tokens: number[], pastLen: number, sessionId: string): Promise<Float32Array> {
		return (await this.prepare(tokens, pastLen, sessionId)).embeds;
	}

	public headTiles(): Promise<{ w: any; rows: number; r0: number }[]> { return this.getProjectionQ8(this.manifest.config.d); }

	/** Forward sur T lignes avec les sorties gardées dans `hook` ; rend les T lignes normées. */
	public recordVerify(enc: Gpu, trash: Gpu[], embeds: Float32Array, T: number, pastLen: number, hook: VerifyHook): Gpu {
		this.hook = hook;
		try { this.recordForward(enc, trash, embeds, null, T, pastLen, hook.taps); } finally { this.hook = null; }
		return hook.normed;
	}

	/** Tête + top-K par ligne : `rows` = une seule ligne de `normed` ([*, d]), ou toutes ses lignes
	 *  0..T-1 — alors UNE tête sur T lignes (GEMV tuilé) plutôt que T têtes d'une ligne (la tête int8
	 *  fait 134 Mo sur LFM2.5). recents[i] = jetons pénalisés de la ligne i. */
	public recordRowsTopK(enc: Gpu, trash: Gpu[], normed: Gpu, rows: number[], recents: number[][], penalty: number, K: number): Gpu[] {
		const e = this.engine, { d } = this.manifest.config, vocab = this.projVocab;
		const tiles = this.projQ8!;
		if (rows.length === 1) {
			const row = e.storage(d * 4); trash.push(row);
			enc.copyBufferToBuffer(normed, rows[0] * d * 4, row, 0, d * 4);
			return [this.recordTopK(enc, trash, this.recordHead(enc, trash, row, 1, tiles), vocab, recents[0] ?? [], penalty, K)];
		}
		if (!rows.every((r, i) => r === i)) throw new Error('recordRowsTopK : une ligne, ou les lignes 0..T-1');
		const all = this.recordHead(enc, trash, normed, rows.length, tiles);
		return rows.map((r, i) => {
			const lg = e.storage(vocab * 4); trash.push(lg);
			enc.copyBufferToBuffer(all, r * vocab * 4, lg, 0, vocab * 4);
			return this.recordTopK(enc, trash, lg, vocab, recents[i] ?? [], penalty, K);
		});
	}

	public readRows(enc: Gpu, outs: Gpu[], K: number): Promise<{ ids: Uint32Array; vals: Float32Array }[]> { return this.readTopKs(enc, outs, K); }

	/** Ramène l'état de conv à « après les A premières lignes » d'une vérification de T lignes. */
	public recordConvRewind(enc: Gpu, trash: Gpu[], hook: VerifyHook, A: number, T: number): void {
		if (A >= T) return;
		const e = this.engine, { d } = this.manifest.config, LC = this.l3.lCache;
		for (const [i, bcx] of hook.bcx) {
			const state = this.convFor(i);
			if (A >= LC - 1 && e.lfm2BatchOk) {
				// état[k] = bx de la ligne A + k + 1 - LC : tout vient des lignes acceptées
				const p = e.uniform([d, LC, A]); trash.push(p);
				e.recordPass(enc, 'lfm2_shortconv_state', [p, bcx, state], e.grid1D((LC - 1) * d));
			} else {
				// moins de LC-1 lignes : l'état d'avant, puis les A lignes jeton par jeton
				enc.copyBufferToBuffer(hook.snap.get(i), 0, state, 0, (LC - 1) * d * 4);
				for (let t = 0; t < A; t++) {
					const row = e.storage(3 * d * 4); trash.push(row);
					enc.copyBufferToBuffer(bcx, t * 3 * d * 4, row, 0, 3 * d * 4);
					e.recLfm2ShortConv(enc, trash, row, state, this.layers[i].convW, d, LC);
				}
			}
		}
	}
}
