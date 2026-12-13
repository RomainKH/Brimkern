// WebGpuEngine — le chemin de décodage des transformeurs : couche enregistrée avec cache KV, cache KV
// (quantifié, par contexte), décodage résident, logits, top-K, lots.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.
// L'import de la classe en valeur (constantes statiques) est circulaire mais ne sert qu'à l'appel.

import { WebGpuEngine } from '../kernels';
import type { LayerCfg, LayerWeightsGpu, KvEntry } from '../kernels';

type GPUAny = any;

// Records one full pre-norm transformer layer (with KV cache + GQA) into `enc`, all on the
// GPU. `kBuf`/`vBuf` are this layer's PERSISTENT cache (capacity ≥ pastLen+seq rows of
// kvDim): the freshly-projected, RoPE'd K and V for the new tokens are copied in at row
// offset `pastLen`, then attention reads the whole [0, pastLen+seq) range. Returns the
// output hidden-state buffer (the next layer's input).
export function recordLayerKV(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: LayerCfg, w: LayerWeightsGpu, pastLen: number, kv: KvEntry): GPUAny {
	const kBuf = kv.k, vBuf = kv.v;
	const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const kvLen = pastLen + seq;
	const f16 = w.matF16 === true; // f16 projection matrices → f16 matmul (q4 triples auto-detected)
	const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2 (key_length ≠ d/nHeads)
	const onePlus = cfg.rmsGainOnePlus === true;
	const softcap = cfg.attnLogitSoftcap ?? 0;
	const actName = cfg.act === 'gelu' ? 'geglu' : 'swiglu';
	const n1 = this.recRmsnorm(enc, trash, x, w.attnNorm, seq, d, eps, onePlus);
	let qP = this.recMM(enc, trash, n1, w.wq, seq, d, qDim, f16);
	let kP = this.recMM(enc, trash, n1, w.wk, seq, d, kvDim, f16);
	let vP = this.recMM(enc, trash, n1, w.wv, seq, d, kvDim, f16);
	if (w.bq) qP = this.recAddBias(enc, trash, qP, w.bq, seq, qDim);
	if (w.bk) kP = this.recAddBias(enc, trash, kP, w.bk, seq, kvDim);
	if (w.bv) vP = this.recAddBias(enc, trash, vP, w.bv, seq, kvDim);
	// QK-Norm (Qwen3/Gemma3) : RMSNorm par tête avant le RoPE.
	if (w.qNorm) qP = this.recRmsnorm(enc, trash, qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
	if (w.kNorm) kP = this.recRmsnorm(enc, trash, kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
	// M-RoPE (qwen2vl) si positions 3D ; RoPE à facteurs (llama3) si rope_freqs ; sinon RoPE 1D
	// standard — le chemin chaud des archs existantes est inchangé.
	const posGpu = cfg._posGpu, ffGpu = cfg._ffGpu;
	// NoPE (SmolLM3) : la couche saute le RoPE — q/k passent tels quels (c'est ce qui donne au
	// modèle son extrapolation en contexte long). Toutes les autres archis : skipRope absent.
	// `cfg.ropeInterleaved` : convention d'appariement (paires adjacentes de ggml vs rotate_half).
	// Elle n'était PAS transmise ici — le commutateur `?ropenorm=1`, censé lire les poids llama
	// tels quels avec le kernel à paires adjacentes, laissait donc le kernel rotate_half tourner
	// des poids non dé-permutés : un opt-in qui ne commutait rien et produisait silencieusement
	// des sorties fausses (corrélation 0,83 contre 1,00 en défaut, mesuré). Transmise, la voie
	// devient réellement équivalente — c'est aussi elle qui rendra les BRIK quantifiés de la
	// famille llama chargeables (leur layout SoA interdit la réécriture par lignes).
	const inter = cfg.ropeInterleaved === true;
	const doRope = (x: GPUAny, rows: number, nH: number): GPUAny =>
		cfg.skipRope ? x
		: posGpu ? this.recRopeMrope(enc, trash, x, posGpu, rows, headDim, nH, ropeTheta, cfg.mropeSections!)
		: ffGpu ? this.recRopeFactors(enc, trash, x, ffGpu, rows, headDim, nH, pastLen, ropeTheta, inter)
		: this.recRope(enc, trash, x, rows, headDim, nH, pastLen, ropeTheta, inter);
	const q = doRope(qP, seq * nHeads, nHeads);
	const newK = doRope(kP, seq * nKvHeads, nKvHeads);
	// Append the new tokens' K/V into the persistent cache at row offset pastLen, then attend.
	let attn: GPUAny;
	if (kv.kScale) {
		// q8 KV: quantize the new rows into the int8 cache (+ per-(row,head) scale), attend in place.
		this.recQuantizeKv(enc, trash, newK, kBuf, kv.kScale, seq, nKvHeads, headDim, pastLen);
		this.recQuantizeKv(enc, trash, vP, vBuf, kv.vScale, seq, nKvHeads, headDim, pastLen);
		attn = this.recAttentionQ8(enc, trash, q, kBuf, kv.kScale, vBuf, kv.vScale, seq, nHeads, nKvHeads, headDim, kvLen, pastLen, cfg.attnScale, softcap, cfg.window ?? 0);
	} else {
		// f32 KV: raw copy (kvDim*4 is 4-aligned), attend f32. Capacity ensured ≥ kvLen by caller.
		const rowBytes = kvDim * 4;
		enc.copyBufferToBuffer(newK, 0, kBuf, pastLen * rowBytes, seq * rowBytes);
		enc.copyBufferToBuffer(vP, 0, vBuf, pastLen * rowBytes, seq * rowBytes);
		attn = this.recAttention(enc, trash, q, kBuf, vBuf, seq, nHeads, nKvHeads, headDim, kvLen, pastLen, cfg.attnScale, softcap, cfg.window ?? 0);
	}
	let proj = this.recMM(enc, trash, attn, w.wo, seq, qDim, d, f16);
	// Gemma2 sandwich: RMSNorm the attn sub-block output before the residual add.
	if (w.postAttnNorm) proj = this.recRmsnorm(enc, trash, proj, w.postAttnNorm, seq, d, eps, onePlus);
	const h = this.recBinary(enc, trash, 'add', x, proj, seq * d);
	const n2 = this.recRmsnorm(enc, trash, h, w.ffnNorm, seq, d, eps, onePlus);
	const gate = this.recMM(enc, trash, n2, w.wgate, seq, d, ffn, f16);
	const up = this.recMM(enc, trash, n2, w.wup, seq, d, ffn, f16);
	const g = this.recBinary(enc, trash, actName, gate, up, seq * ffn);
	let down = this.recMM(enc, trash, g, w.wdown, seq, ffn, d, f16);
	if (w.postFfnNorm) down = this.recRmsnorm(enc, trash, down, w.postFfnNorm, seq, d, eps, onePlus);
	return this.recBinary(enc, trash, 'add', h, down, seq * d);
}

// Switch the KV cache precision (q8 ⇄ f32). Resets the cache (layouts differ); weights stay.
export function setKvQuant(this: WebGpuEngine, q8: boolean): void {
	if (this.kvQuant === q8) return;
	this.kvQuant = q8;
	this.resetKvGpu();
}

// Public (sans `private`) : selfValidate.ts l'appelle.
export function resetKvGpu(this: WebGpuEngine): void {
	for (const e of this.kvGpu.values()) { e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.(); }
	this.kvGpu.clear();
	this.kvSession = '';
	// Free the scratch pool too — it's reused within a generation's decode loop, but bounded
	// per generation so a long prompt's big prefill buffers don't linger across messages.
	for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
	this.bufferPool.clear();
	this.clearBindGroupCache(); // ses entrées pointaient sur les tampons qu'on vient de détruire
}

// Public: drop the GPU KV cache (called between generations; weights stay resident).
export function clearKvCache(this: WebGpuEngine): void { this.resetKvGpu(); }

// Ensure layer `layer`'s KV buffers hold at least `rows` rows of `kvDim`. Grows (alloc +
// GPU-side copy of the old contents) in ≥1024-row steps so growth is rare and never touches
// the CPU. Returns the (possibly new) buffers.
export function ensureKv(this: WebGpuEngine, layer: number, rows: number, kvDim: number, nKvHeads: number): KvEntry {
	const e = this.kvGpu.get(layer);
	if (e && e.cap >= rows) return e;
	const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
	const q8 = this.kvQuant;
	// q8: int8 codes (1 byte/elem) + f32 scale per (row, head). f32: 4 bytes/elem, no scales.
	const k = this.storage(cap * kvDim * (q8 ? 1 : 4));
	const v = this.storage(cap * kvDim * (q8 ? 1 : 4));
	const kScale = q8 ? this.storage(cap * nKvHeads * 4) : undefined;
	const vScale = q8 ? this.storage(cap * nKvHeads * 4) : undefined;
	if (e) {
		const enc = this.device.createCommandEncoder();
		enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * (q8 ? 1 : 4));
		enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * (q8 ? 1 : 4));
		if (q8 && e.kScale) {
			enc.copyBufferToBuffer(e.kScale, 0, kScale, 0, e.cap * nKvHeads * 4);
			enc.copyBufferToBuffer(e.vScale, 0, vScale, 0, e.cap * nKvHeads * 4);
		}
		this.device.queue.submit([enc.finish()]);
		e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.();
	}
	const ne: KvEntry = { k, v, cap, kScale, vScale };
	this.kvGpu.set(layer, ne);
	return ne;
}

// GPU-resident forward over the token sequence: embed buffer → every layer → final norm,
// recorded into a single command encoder, ONE submit, ONE readback of the last token's
// hidden state ([d] f32). Handles both prefill (pastLen 0, seq = promptLen) and decode
// (seq 1) — the KV cache persists per layer keyed by `sessionId`, reset when the session
// changes or pastLen is 0.
export async function runDecodeGpu(this: WebGpuEngine, embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string): Promise<Float32Array> {
	const { seq, d, nKvHeads, headDim, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const kvLen = pastLen + seq;
	if (sessionId !== this.kvSession || pastLen === 0) {
		// pastLen > 0 sur une session que l'engine ne connaît pas = le caller croit réutiliser un
		// cache qui n'existe plus (reset intervenu ?) → l'attention lirait des K/V vides. On
		// continue (sortie fausse mais non fatale) en le disant très fort.
		if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
		this.resetKvGpu();
		this.kvSession = sessionId;
	}
	for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

	const trash: GPUAny[] = [];
	this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
	const enc = this.encoder();
	let x = this.storage(embeds.byteLength);
	this.device.queue.writeBuffer(x, 0, embeds);
	trash.push(x);
	for (let i = 0; i < layers.length; i++) {
		const kv = this.kvGpu.get(i)!;
		x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		this.flushAt(enc, i, layers.length);
	}
	const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
	const lastRow = this.storage(d * 4);
	enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
	this.device.queue.submit([enc.finish()]);
	const out = await this.readBack(lastRow, d * 4);
	trash.push(lastRow);
	this.release(trash); // scratch back to the pool (GPU done after the readback above)
	return out;
}

// Fused decode + logit projection: the layer stack + final norm + the Q8 lm_head over the whole
// vocab, ALL recorded into ONE command encoder → ONE submit → ONE readback (the logits). This
// replaces runDecodeGpu (reads the hidden state back) + a separate projection submit for the chat
// decode path: 2 GPU↔CPU syncs/token become 1. On a mobile tiler the per-token cost is the flush
// each sync forces, NOT the bytes — so collapsing two syncs into one is the real win. The hidden
// state never leaves the GPU. Same numbers as the two-step path.
// projTiles : tuiles de la projection logits — `w` est un handle recMM ({codes,sc} q8 OU
// {nib,sc,mn} q4 : les embeddings int4 du tier q4 projettent en q4 natif, ½ VRAM).
export async function decodeLogitsQ8(this: WebGpuEngine, embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number): Promise<Float32Array> {
	const G = globalThis as any;
	const { seq, d, nKvHeads, headDim, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const kvLen = pastLen + seq;
	if (sessionId !== this.kvSession || pastLen === 0) {
		// pastLen > 0 sur une session que l'engine ne connaît pas = le caller croit réutiliser un
		// cache qui n'existe plus (reset intervenu ?) → l'attention lirait des K/V vides. On
		// continue (sortie fausse mais non fatale) en le disant très fort.
		if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
		this.resetKvGpu();
		this.kvSession = sessionId;
	}
	for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

	const trash: GPUAny[] = [];
	this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
	const enc = this.encoder();
	let x = this.storage(embeds.byteLength);
	this.device.queue.writeBuffer(x, 0, embeds);
	trash.push(x);
	for (let i = 0; i < layers.length; i++) {
		const kv = this.kvGpu.get(i)!;
		x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		this.flushAt(enc, i, layers.length);
	}
	const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
	// Last token's hidden row stays on the GPU and feeds the projection directly (no readback).
	const lastRow = this.storage(d * 4);
	enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
	trash.push(lastRow);
	const logits = this.storage(vocab * 4);
	trash.push(logits);
	for (const t of projTiles) {
		const tileLogits = this.recMM(enc, trash, lastRow, t.w, 1, d, t.rows, false);
		enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
	}
	const read = this.device.createBuffer({ size: vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(logits, 0, read, 0, vocab * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const out = new Float32Array(read.getMappedRange().slice(0));
	read.unmap();
	read.destroy();
	this.release(trash);
	return out;
}

// Same forward+projection as decodeLogitsQ8, but the sampling PRE-work happens on the GPU:
// softcap (Gemma, cap>0) → repetition penalty (deduped recent ids) → top-K selection. Only
// K ids + K values are read back (~512 o vs ~600 Ko for the full vocab — the per-token
// readback was the decode floor on mobile). Values come back sorted descending; the CPU then
// finishes with temperature/top-p over these candidates (sampleFromTopK), which is EXACTLY
// what it did over the full vector (top-K here ⊇ sampling top-k).
export async function decodeTopKQ8(this: WebGpuEngine, embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number, recent: number[], penalty: number, softcap: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
	const G = globalThis as any;
	const { seq, d, nKvHeads, headDim, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const kvLen = pastLen + seq;
	if (sessionId !== this.kvSession || pastLen === 0) {
		if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
		this.resetKvGpu();
		this.kvSession = sessionId;
	}
	for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

	// Chronométrage interne (?timing=1) : le PREMIER appel d'une session coûtait 12,8 s sur un 7B
	// contre ~96 ms ensuite, poids déjà en VRAM. On sépare l'ENREGISTREMENT des passes (où le
	// driver compile les pipelines WGSL au premier usage) de l'exécution GPU (submit → readback).
	const TT = WebGpuEngine.timingOn ? (label: string, t0: number) => console.info(`[timing:gpu] ${label} ${(performance.now() - t0).toFixed(0)} ms`) : null;
	let tt = performance.now();
	const trash: GPUAny[] = [];
	this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
	const enc = this.encoder();
	let x = this.storage(embeds.byteLength);
	this.device.queue.writeBuffer(x, 0, embeds);
	trash.push(x);
	for (let i = 0; i < layers.length; i++) {
		const kv = this.kvGpu.get(i)!;
		x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		this.flushAt(enc, i, layers.length);
	}
	const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
	const lastRow = this.storage(d * 4);
	enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
	trash.push(lastRow);
	const logits = this.storage(vocab * 4);
	trash.push(logits);
	for (const t of projTiles) {
		const tileLogits = this.recMM(enc, trash, lastRow, t.w, 1, d, t.rows, false);
		enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
	}
	// Sampling pre-work, recorded in the SAME submit — mirrors the CPU order exactly.
	if (softcap && softcap > 0) {
		const p = this.uniform([vocab], { offset: 4, value: softcap });
		this.recordPass(enc, 'softcap_logits', [p, logits], this.grid1D(vocab));
		trash.push(p);
	}
	if (penalty && penalty !== 1 && recent.length) {
		const ids = Uint32Array.from(recent);
		const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
		const p = this.uniform([ids.length], { offset: 4, value: penalty });
		this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
		trash.push(p, idsBuf);
	}
	const out = this.storage(K * 2 * 4); // [K ids u32 | K vals f32-bits]
	trash.push(out);
	{
		const p = this.uniform([vocab, K]);
		this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]);
		trash.push(p);
	}
	const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
	TT?.('enregistrement des passes (compilation des pipelines incluse)', tt); tt = performance.now();
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	TT?.('execution GPU (submit + readback)', tt);
	const raw = new Uint32Array(read.getMappedRange().slice(0));
	read.unmap();
	read.destroy();
	this.release(trash);
	return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
}

// Bascule le cache KV courant sur le contexte `id` (créé vide au besoin), sans détruire les autres.
export function useKvContext(this: WebGpuEngine, id: string): void {
	if (id === this.kvCtxId) return;
	this.kvStore.set(this.kvCtxId, this.kvGpu);
	this.kvGpu = this.kvStore.get(id) ?? new Map();
	this.kvStore.delete(id);
	this.kvCtxId = id;
	this.kvSession = id;
}

// Libère tous les contextes de lot et revient au contexte par défaut.
export function dropKvContexts(this: WebGpuEngine): void {
	this.useKvContext('');
	for (const m of this.kvStore.values()) for (const e of m.values()) { e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.(); }
	this.kvStore.clear();
}

export function kvMapFor(this: WebGpuEngine, id: string): Map<number, KvEntry> {
	if (id === this.kvCtxId) return this.kvGpu;
	let m = this.kvStore.get(id);
	if (!m) { m = new Map(); this.kvStore.set(id, m); }
	return m;
}

export function ensureKvIn(this: WebGpuEngine, map: Map<number, KvEntry>, layer: number, rows: number, kvDim: number): KvEntry {
	const e = map.get(layer);
	if (e && e.cap >= rows) return e;
	const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
	const k = this.storage(cap * kvDim * 4), v = this.storage(cap * kvDim * 4);
	if (e) {
		const enc = this.device.createCommandEncoder();
		enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * 4);
		enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * 4);
		this.device.queue.submit([enc.finish()]);
		e.k.destroy?.(); e.v.destroy?.();
	}
	const ne: KvEntry = { k, v, cap };
	map.set(layer, ne);
	return ne;
}

// Une couche pour B séquences (une ligne chacune). `seqs[b]` : cache KV et position de la séquence b.
export function recordLayerBatch(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: LayerCfg, w: LayerWeightsGpu, idx: number, seqs: { kv: Map<number, KvEntry>; pastLen: number }[]): GPUAny {
	const B = seqs.length;
	const { d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
	const kvDim = nKvHeads * headDim, qDim = nHeads * headDim;
	const f16 = w.matF16 === true, onePlus = cfg.rmsGainOnePlus === true, softcap = cfg.attnLogitSoftcap ?? 0;
	const actName = cfg.act === 'gelu' ? 'geglu' : 'swiglu';
	const n1 = this.recRmsnorm(enc, trash, x, w.attnNorm, B, d, eps, onePlus);
	let qP = this.recMM(enc, trash, n1, w.wq, B, d, qDim, f16);
	let kP = this.recMM(enc, trash, n1, w.wk, B, d, kvDim, f16);
	let vP = this.recMM(enc, trash, n1, w.wv, B, d, kvDim, f16);
	if (w.bq) qP = this.recAddBias(enc, trash, qP, w.bq, B, qDim);
	if (w.bk) kP = this.recAddBias(enc, trash, kP, w.bk, B, kvDim);
	if (w.bv) vP = this.recAddBias(enc, trash, vP, w.bv, B, kvDim);
	if (w.qNorm) qP = this.recRmsnorm(enc, trash, qP, w.qNorm, B * nHeads, headDim, eps, onePlus);
	if (w.kNorm) kP = this.recRmsnorm(enc, trash, kP, w.kNorm, B * nKvHeads, headDim, eps, onePlus);
	const ffGpu = cfg._ffGpu, inter = cfg.ropeInterleaved === true;
	const rope = (v: GPUAny, nH: number, past: number) => cfg.skipRope ? v
		: ffGpu ? this.recRopeFactors(enc, trash, v, ffGpu, nH, headDim, nH, past, ropeTheta, inter)
		: this.recRope(enc, trash, v, nH, headDim, nH, past, ropeTheta, inter);
	const attAll = this.storage(B * qDim * 4); trash.push(attAll);
	for (let b = 0; b < B; b++) {
		const past = seqs[b].pastLen;
		const kv = this.ensureKvIn(seqs[b].kv, idx, past + 1, kvDim);
		const qb = this.storage(qDim * 4), kb = this.storage(kvDim * 4); trash.push(qb, kb);
		enc.copyBufferToBuffer(qP, b * qDim * 4, qb, 0, qDim * 4);
		enc.copyBufferToBuffer(kP, b * kvDim * 4, kb, 0, kvDim * 4);
		const q = rope(qb, nHeads, past);
		enc.copyBufferToBuffer(rope(kb, nKvHeads, past), 0, kv.k, past * kvDim * 4, kvDim * 4);
		enc.copyBufferToBuffer(vP, b * kvDim * 4, kv.v, past * kvDim * 4, kvDim * 4);
		const att = this.recAttention(enc, trash, q, kv.k, kv.v, 1, nHeads, nKvHeads, headDim, past + 1, past, cfg.attnScale, softcap, cfg.window ?? 0);
		enc.copyBufferToBuffer(att, 0, attAll, b * qDim * 4, qDim * 4);
	}
	let proj = this.recMM(enc, trash, attAll, w.wo, B, qDim, d, f16);
	if (w.postAttnNorm) proj = this.recRmsnorm(enc, trash, proj, w.postAttnNorm, B, d, eps, onePlus);
	const h = this.recBinary(enc, trash, 'add', x, proj, B * d);
	const n2 = this.recRmsnorm(enc, trash, h, w.ffnNorm, B, d, eps, onePlus);
	const g = this.recBinary(enc, trash, actName, this.recMM(enc, trash, n2, w.wgate, B, d, ffn, f16), this.recMM(enc, trash, n2, w.wup, B, d, ffn, f16), B * ffn);
	let down = this.recMM(enc, trash, g, w.wdown, B, ffn, d, f16);
	if (w.postFfnNorm) down = this.recRmsnorm(enc, trash, down, w.postFfnNorm, B, d, eps, onePlus);
	return this.recBinary(enc, trash, 'add', h, down, B * d);
}

// Décodage GROUPÉ : B séquences, un token chacune (`embeds` [B, d]), une soumission, B top-K.
// `ctx[b]` : contexte KV de la séquence b (cf. useKvContext), `pastLen[b]` sa position.
export async function decodeTopKBatch(this: WebGpuEngine, embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], ctx: string[], pastLen: number[], finalNorm: GPUAny, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number, recents: number[][], penalty: number, softcap: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }[]> {
	const G = globalThis as any;
	const B = ctx.length, { d, eps } = cfg;
	if (cfg.mropeSections) throw new Error('decodeTopKBatch : M-RoPE non géré (vision)');
	const seqs = ctx.map((id, b) => ({ kv: this.kvMapFor(id), pastLen: pastLen[b] }));
	const trash: GPUAny[] = [];
	this.preparePositions(cfg, trash);
	const enc = this.device.createCommandEncoder();
	let x = this.storage(embeds.byteLength); trash.push(x);
	this.device.queue.writeBuffer(x, 0, embeds);
	for (let i = 0; i < layers.length; i++) x = this.recordLayerBatch(enc, trash, x, layerCfg(cfg, B, i, this.swaOk), layers[i], i, seqs);
	const normed = this.recRmsnorm(enc, trash, x, finalNorm, B, d, eps, cfg.rmsGainOnePlus === true);
	const logits = this.storage(B * vocab * 4); trash.push(logits);
	for (const t of projTiles) {
		const tl = this.recMM(enc, trash, normed, t.w, B, d, t.rows, false);
		for (let b = 0; b < B; b++) enc.copyBufferToBuffer(tl, b * t.rows * 4, logits, (b * vocab + t.r0) * 4, t.rows * 4);
	}
	const outs: GPUAny[] = [];
	for (let b = 0; b < B; b++) {
		const row = this.storage(vocab * 4); trash.push(row);
		enc.copyBufferToBuffer(logits, b * vocab * 4, row, 0, vocab * 4);
		if (softcap && softcap > 0) { const p = this.uniform([vocab], { offset: 4, value: softcap }); this.recordPass(enc, 'softcap_logits', [p, row], this.grid1D(vocab)); trash.push(p); }
		if (penalty && penalty !== 1 && recents[b]?.length) {
			const ids = Uint32Array.from(recents[b]);
			const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
			const p = this.uniform([ids.length], { offset: 4, value: penalty });
			this.recordPass(enc, 'penalize_logits', [p, idsBuf, row], this.grid1D(ids.length));
			trash.push(p, idsBuf);
		}
		const out = this.storage(K * 8); trash.push(out);
		const pk = this.uniform([vocab, K]); trash.push(pk);
		this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [pk, row, out], [1, 1, 1]);
		outs.push(out);
	}
	const read = this.device.createBuffer({ size: B * K * 8, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	outs.forEach((o, b) => enc.copyBufferToBuffer(o, 0, read, b * K * 8, K * 8));
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const raw = new Uint32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy();
	this.release(trash);
	return outs.map((_, b) => ({ ids: raw.slice(b * 2 * K, b * 2 * K + K), vals: new Float32Array(raw.buffer, (b * 2 * K + K) * 4, K) }));
}

// GPU greedy logit projection + argmax. Given the last hidden state and the cached projection
// tiles ([n_vocab tile] each), it matmuls every tile into one logits buffer and reduces to the
// winning token id ON the GPU — so only ONE u32 is read back per token (vs the whole ~152k
// logits vector). One submit per call. wF16 picks the f16 matmul when the tiles are f16.
export async function argmaxProjection(this: WebGpuEngine, hidden: Float32Array, tiles: { buf: GPUAny; rows: number; r0: number }[], d: number, vocab: number, wF16 = false): Promise<number> {
	const G = globalThis as any;
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const hBuf = this.storage(hidden.byteLength);
	this.device.queue.writeBuffer(hBuf, 0, hidden);
	trash.push(hBuf);
	const logits = this.storage(vocab * 4);
	trash.push(logits);
	for (const t of tiles) {
		const tileLogits = this.recMatmulT(enc, trash, hBuf, t.buf, 1, d, t.rows, wF16);
		enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
	}
	const idx = this.storage(4); // u32 winner
	const p = this.uniform([vocab]);
	trash.push(idx, p);
	this.recordPass(enc, 'argmax', [p, logits, idx], [1, 1, 1]);
	// read back the single u32 index
	const read = this.device.createBuffer({ size: 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(idx, 0, read, 0, 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const bestIdx = new Uint32Array(read.getMappedRange().slice(0))[0];
	read.unmap();
	read.destroy();
	this.release(trash); // scratch back to the pool (GPU done after the readback above)
	return bestIdx;
}

// Same projection as argmaxProjection, but reads back the FULL logits vector (vocab floats)
// instead of reducing to the argmax on the GPU. Costs one ~vocab·4-byte readback per token
// (negligible at decode speed) and lets the caller apply a repetition penalty + sampling on the
// CPU. Use argmaxProjection when plain greedy is enough (e.g. the benchmark).
export async function projectLogits(this: WebGpuEngine, hidden: Float32Array, tiles: { buf: GPUAny; rows: number; r0: number }[], d: number, vocab: number, wF16 = false): Promise<Float32Array> {
	const G = globalThis as any;
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const hBuf = this.storage(hidden.byteLength);
	this.device.queue.writeBuffer(hBuf, 0, hidden);
	trash.push(hBuf);
	const logits = this.storage(vocab * 4);
	trash.push(logits);
	for (const t of tiles) {
		const tileLogits = this.recMatmulT(enc, trash, hBuf, t.buf, 1, d, t.rows, wF16);
		enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
	}
	const read = this.device.createBuffer({ size: vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(logits, 0, read, 0, vocab * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const out = new Float32Array(read.getMappedRange().slice(0));
	read.unmap();
	read.destroy();
	this.release(trash);
	return out;
}

// Config d'UNE couche : la fenêtre et la base RoPE peuvent varier par couche (Gemma 3 alterne
// 5 couches locales fenêtrées θ=10k et 1 globale pleine θ=1M). Absents → comportement historique.
function layerCfg(cfg: LayerCfg, seq: number, idx: number, swaOk = true): LayerCfg {
	const window = swaOk ? (cfg.windowPerLayer?.[idx] ?? cfg.window ?? 0) : 0;
	const ropeTheta = cfg.ropeThetaPerLayer?.[idx] ?? cfg.ropeTheta;
	const skipRope = cfg.skipRopePerLayer?.[idx] ?? cfg.skipRope ?? false;
	return { ...cfg, seq, window, ropeTheta, skipRope };
}
