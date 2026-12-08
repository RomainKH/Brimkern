// Drafter DSpark (arch GGUF `dflash`, ROADMAP § 34.8) — lu dans llama.cpp 1579b0254 :
// src/models/dflash.cpp (squelette, injection), src/models/dspark.cpp (tête de Markov),
// common/speculative.cpp (bloc, lecture des brouillons).
//
//   · INJECTION, par position validée de la cible : g = rmsnorm(fc · [h₃ | h₆ | h₉ | h₁₂ | h₁₅]) ⊙ enc.output_norm
//     (h_L = ENTRÉE de la couche L de la cible), puis par couche K = RoPE(rmsnorm_tête(wk·g) ⊙ k_norm),
//     V = wv·g → le KV du drafter à cette position.
//   · BLOC : [ancre @n, masque × (B-1) @n+1..] plongés par le token_embd de la CIBLE ; 5 couches
//     d'attention NON causale sur [KV injecté 0..n-1 + bloc], SwiGLU ; output_norm ; tête liée de la
//     cible → logits [B, vocab]. Les K/V du bloc sont jetables : l'injection du tour suivant les écrase.
//   · MARKOV (rang 256), case i = 0..B-1, prev initial = ancre : col = logits_i + w2·w1[prev] ;
//     brouillon i = argmax(col) = prev suivant. La case i propose le jeton de la position n+i+1.
//   · RoPE NEOX (llama_model_rope_type : squelettes DFlash classiques), θ du GGUF (1e6).
//
// Le drafter ne porte ni embeddings ni tête : il emprunte ceux de la cible (Lfm3Model, profil lfm2).

import { GraphModel, type Gpu } from './graphModel';
import type { WebGpuEngine } from './kernels';
import type { Manifest } from './ggufParser';
import type { TensorSource } from './model';
import { GateError } from './gateError';

interface DLayer {
	attnNorm: Gpu; ffnNorm: Gpu; qNorm: Gpu; kNorm: Gpu;
	wq: any; wk: any; wv: any; wo: any; wgate: any; wup: any; wdown: any;
}

export interface DraftTarget {
	embed(tokens: number[], d: number): Promise<Float32Array>;
	headTiles(): Promise<{ w: any; rows: number; r0: number }[]>;
}

export class DsparkDrafter extends GraphModel<null> {
	private dl: DLayer[] = [];
	private fc: any = null;
	private encNorm: Gpu = null;
	private outNorm: Gpu = null;
	private w1: any = null;
	private w2: any = null;
	private maskEmb: Float32Array | null = null;
	private tiles: { w: any; rows: number; r0: number }[] = [];
	/** Couches de la cible dont on prend l'ENTRÉE (dflash.target_layers). */
	readonly targetLayers: number[];
	readonly maskId: number;
	readonly blockSize: number;

	constructor(engine: WebGpuEngine, file: Blob | File | TensorSource, manifest: Manifest, private readonly target: DraftTarget) {
		super(engine, file, manifest);
		const md = manifest.metadata ?? {};
		const tl = md['dflash.target_layers'];
		this.targetLayers = Array.isArray(tl) ? tl.map(Number) : [];
		this.maskId = Number(md['tokenizer.ggml.mask_token_id'] ?? -1);
		this.blockSize = Number(md['dflash.block_size'] ?? 0);
	}

	/** Le fichier est-il un drafter que ce moteur sait faire tourner ? (sinon : raison, pour le journal) */
	static unsupported(m: Manifest): string | null {
		if (m.arch !== 'dflash') return `arch ${m.arch}, pas dflash`;
		const t = m.tensors;
		if (!t['markov_w1.weight'] || !t['markov_w2.weight']) return 'pas de tête de Markov (DFlash simple)';
		if (t['markov_w1.weight'].type !== 'Q4_K' || t['markov_w2.weight'].type !== 'Q4_K') return `Markov en ${t['markov_w1.weight'].type} (seul Q4_K est câblé)`;
		if (!t['fc.weight'] || t['dspark_joint_proj.weight']) return 'variante non prise en charge (sans fc, ou Markov récurrente)';
		if (Number(m.metadata?.['tokenizer.ggml.mask_token_id'] ?? -1) < 0) return 'mask_token_id absent';
		return null;
	}

	get featDim(): number { return this.targetLayers.length * this.manifest.config.d; }

	async prewarmGpu(): Promise<void> {
		if (!this.engine.dsparkOk) throw new GateError('The DSpark drafter is not available on this GPU (startup self-check failed, or ?dspark=0).', 'Drafter DSpark indisponible sur ce GPU (selfValidate, ou ?dspark=0).');
		const why = DsparkDrafter.unsupported(this.manifest);
		if (why) throw new Error(`drafter DSpark : ${why}`);
		const { blockCount, d } = this.manifest.config;
		const vec = async (n: string) => this.up(await this.dequant(n));
		this.fc = await this.mat('fc.weight');
		this.encNorm = await vec('enc.output_norm.weight');
		this.outNorm = await vec('output_norm.weight');
		this.w1 = this.engine.uploadKq('Q4_K', await this.rawTensor('markov_w1.weight'));
		this.w2 = this.engine.uploadKq('Q4_K', await this.rawTensor('markov_w2.weight'));
		this.rawCache.delete('markov_w1.weight'); this.rawCache.delete('markov_w2.weight'); this.rawCache.delete('fc.weight');
		for (let i = 0; i < blockCount; i++) {
			await this.ensureLayerSpan(i);
			const p = `blk.${i}`;
			this.dl[i] = {
				attnNorm: await vec(`${p}.attn_norm.weight`), ffnNorm: await vec(`${p}.ffn_norm.weight`),
				qNorm: await vec(`${p}.attn_q_norm.weight`), kNorm: await vec(`${p}.attn_k_norm.weight`),
				wq: await this.mat(`${p}.attn_q.weight`), wk: await this.mat(`${p}.attn_k.weight`), wv: await this.mat(`${p}.attn_v.weight`),
				wo: await this.mat(`${p}.attn_output.weight`),
				wgate: await this.mat(`${p}.ffn_gate.weight`), wup: await this.mat(`${p}.ffn_up.weight`), wdown: await this.mat(`${p}.ffn_down.weight`),
			};
			this.dropLayerBytes(i);
			await this.engine.settleGpu();
		}
		this.tiles = await this.target.headTiles();
		this.projVocab = this.tiles.reduce((a, t) => Math.max(a, t.r0 + t.rows), 0);
		this.maskEmb = await this.target.embed([this.maskId], d);
	}

	/** Réserve le KV pour `rows` positions AVANT d'enregistrer : un agrandissement en cours
	 *  d'enregistrement copierait l'ancien tampon avant les écritures déjà enregistrées. */
	reserve(rows: number): void {
		const { blockCount, nKvHeads, headDim } = this.manifest.config;
		for (let i = 0; i < blockCount; i++) this.ensureKv(i, rows, nKvHeads * headDim);
	}

	private kvRope(enc: Gpu, trash: Gpu[], x: Gpu, w: Gpu, rows: number, nH: number, pos0: number): Gpu {
		const { headDim: hd, rmsEps: eps, ropeTheta } = this.manifest.config;
		const e = this.engine;
		return e.recRope(enc, trash, e.recRmsnorm(enc, trash, x, w, rows * nH, hd, eps), rows * nH, hd, nH, pos0, ropeTheta, false);
	}

	/** Injection : `feat` [R, featDim] (entrées des couches cibles, concaténées) aux positions pos0.. */
	recordInject(enc: Gpu, trash: Gpu[], feat: Gpu, R: number, pos0: number): void {
		const e = this.engine, c = this.manifest.config;
		const { d, nKvHeads, headDim: hd, rmsEps: eps } = c, kvDim = nKvHeads * hd;
		const g = e.recRmsnorm(enc, trash, e.recMM(enc, trash, feat, this.fc, R, this.featDim, d, false), this.encNorm, R, d, eps);
		for (let i = 0; i < c.blockCount; i++) {
			const w = this.dl[i];
			const k = this.kvRope(enc, trash, e.recMM(enc, trash, g, w.wk, R, d, kvDim, false), w.kNorm, R, nKvHeads, pos0);
			const v = e.recMM(enc, trash, g, w.wv, R, d, kvDim, false);
			const cache = this.ensureKv(i, pos0 + R, kvDim);
			enc.copyBufferToBuffer(k, 0, cache.k, pos0 * kvDim * 4, R * kvDim * 4);
			enc.copyBufferToBuffer(v, 0, cache.v, pos0 * kvDim * 4, R * kvDim * 4);
		}
	}

	/** Bloc de B cases à partir de l'ancre (position `pos`) → B tampons top-1 [id | valeur], un par
	 *  pas de Markov. `anchorEmb` = token_embd de la cible pour l'ancre (CPU, une ligne). */
	recordDraft(enc: Gpu, trash: Gpu[], anchor: number, anchorEmb: Float32Array, pos: number, B: number): Gpu[] {
		const e = this.engine, c = this.manifest.config;
		const { d, nHeads, nKvHeads, headDim: hd, ffn, rmsEps: eps } = c;
		const qDim = nHeads * hd, kvDim = nKvHeads * hd, kvLen = pos + B;
		const emb = new Float32Array(B * d);
		emb.set(anchorEmb.subarray(0, d), 0);
		for (let i = 1; i < B; i++) emb.set(this.maskEmb!, i * d);
		const x0 = e.storage(emb.byteLength); trash.push(x0);
		e.device.queue.writeBuffer(x0, 0, emb);
		let x: Gpu = x0;
		for (let i = 0; i < c.blockCount; i++) {
			const w = this.dl[i];
			const n1 = e.recRmsnorm(enc, trash, x, w.attnNorm, B, d, eps);
			const q = this.kvRope(enc, trash, e.recMM(enc, trash, n1, w.wq, B, d, qDim, false), w.qNorm, B, nHeads, pos);
			const k = this.kvRope(enc, trash, e.recMM(enc, trash, n1, w.wk, B, d, kvDim, false), w.kNorm, B, nKvHeads, pos);
			const v = e.recMM(enc, trash, n1, w.wv, B, d, kvDim, false);
			const cache = this.ensureKv(i, kvLen, kvDim);
			enc.copyBufferToBuffer(k, 0, cache.k, pos * kvDim * 4, B * kvDim * 4);
			enc.copyBufferToBuffer(v, 0, cache.v, pos * kvDim * 4, B * kvDim * 4);
			const attn = e.recAttentionFull(enc, trash, q, cache.k, cache.v, B, nHeads, nKvHeads, hd, kvLen, 1 / Math.sqrt(hd));
			const h = e.recBinary(enc, trash, 'add', e.recMM(enc, trash, attn, w.wo, B, qDim, d, false), x, B * d);
			const n2 = e.recRmsnorm(enc, trash, h, w.ffnNorm, B, d, eps);
			const g = e.recBinary(enc, trash, 'swiglu', e.recMM(enc, trash, n2, w.wgate, B, d, ffn, false), e.recMM(enc, trash, n2, w.wup, B, d, ffn, false), B * ffn);
			x = e.recBinary(enc, trash, 'add', e.recMM(enc, trash, g, w.wdown, B, ffn, d, false), h, B * d);
		}
		const tEmb = e.recRmsnorm(enc, trash, x, this.outNorm, B, d, eps);
		const logits = this.recordHead(enc, trash, tEmb, B, this.tiles);
		const vocab = this.projVocab;
		const prev0 = e.storage(16); trash.push(prev0);
		e.device.queue.writeBuffer(prev0, 0, new Uint32Array([anchor, 0, 0, 0]));
		const outs: Gpu[] = [];
		let prev = prev0;
		for (let i = 0; i < B; i++) {
			const col = e.recDsparkMarkov(enc, trash, prev, 0, this.w1.buf, this.w2.buf, logits, i, vocab);
			prev = this.recordTopK(enc, trash, col, vocab, [], 1, 1);
			outs.push(prev);
		}
		return outs;
	}

	/** Lit les brouillons (identifiants de tête des B sorties top-1) — soumet l'encodeur. */
	async readDrafts(enc: Gpu, outs: Gpu[]): Promise<number[]> {
		const r = await this.readTopKs(enc, outs, 1);
		return r.map((x) => x.ids[0]);
	}

	// GraphModel exige ces deux-là ; le drafter n'a pas de forward « jeton par jeton ».
	protected recordForward(): Gpu { throw new Error('DsparkDrafter : pas de forward autonome (recordDraft)'); }
	protected prepareInputs(): Promise<null> { return Promise.resolve(null); }

	public unload(): void {
		this.resetState();
		for (const l of this.dl) for (const b of Object.values(l)) if (b) GraphModel.destroyWeight(b);
		this.dl = [];
		for (const b of [this.fc, this.encNorm, this.outNorm]) if (b) GraphModel.destroyWeight(b);
		this.w1?.buf?.destroy?.(); this.w2?.buf?.destroy?.();
		this.fc = this.encNorm = this.outNorm = this.w1 = this.w2 = null;
		this.tiles = []; // tuiles de la CIBLE : ne pas les détruire
		this.projQ8 = null;
		super.unload();
	}
}
