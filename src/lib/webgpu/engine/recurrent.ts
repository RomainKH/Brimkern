// WebGpuEngine — les chemins résidents des modèles récurrents : LFM2 (conv courte + attention) et RWKV-7,
// avec leur état GPU par session.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.

import type { WebGpuEngine, Lfm2LayerGpu, Lfm2Cfg, RwkvLayerGpu, RwkvCfg, RwkvNorms } from '../kernels';

type GPUAny = any;

export function resetLfm2State(this: WebGpuEngine): void {
	for (const e of this.lfm2KvGpu.values()) { e.k.destroy?.(); e.v.destroy?.(); }
	for (const b of this.lfm2ConvGpu.values()) b.destroy?.();
	this.lfm2KvGpu.clear(); this.lfm2ConvGpu.clear(); this.lfm2Session = '';
	for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
	this.bufferPool.clear();
}

export function clearLfm2State(this: WebGpuEngine): void { this.resetLfm2State(); }

// Cache K/V f32 d'une couche d'attention (croît par pas de 1024 lignes, copie GPU→GPU).
export function ensureLfm2Kv(this: WebGpuEngine, layer: number, rows: number, kvDim: number): { k: GPUAny; v: GPUAny; cap: number } {
	const e = this.lfm2KvGpu.get(layer);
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
	const ne = { k, v, cap }; this.lfm2KvGpu.set(layer, ne); return ne;
}

// État conv (LC-1)·D d'une couche conv (persistant, initialisé à zéro à la création).
export function ensureLfm2Conv(this: WebGpuEngine, layer: number, elems: number): GPUAny {
	let b = this.lfm2ConvGpu.get(layer);
	if (!b) { b = this.storage(elems * 4); this.device.queue.writeBuffer(b, 0, new Float32Array(elems)); this.lfm2ConvGpu.set(layer, b); }
	return b;
}

// Shortconv BATCHÉE : y pour les T tokens en une passe (état entrant lu read-only), puis nouvel
// état dans une passe séparée (voir les shaders : lire l'ancien état et écrire le nouveau dans la
// même invocation serait une course). Exige T ≥ lc-1.
export function recLfm2ShortConvBatch(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number, T: number): GPUAny {
	const p = this.uniform([D, LC, T]);
	const out = this.storage(T * D * 4);
	this.recordPass(enc, 'lfm2_shortconv_batch', [p, bcx, wConv, stateBuf, out], this.grid1D(T * D));
	const p2 = this.uniform([D, LC, T]);
	this.recordPass(enc, 'lfm2_shortconv_state', [p2, bcx, stateBuf], this.grid1D((LC - 1) * D));
	trash.push(p, p2, out); // stateBuf persiste
	return out;
}

// Enregistre le stack LFM2 pour les T tokens dans `enc`. Retourne le buffer [D] du dernier token
// APRÈS la norme finale (token_embd_norm) — prêt pour la tête liée.
//
// Deux régimes :
//  - BATCHÉ (T ≥ lc-1, gate lfm2BatchOk) : une passe par opérateur pour les T tokens — matmuls
//    (T,IN)×(IN,OUT) qui tapent les kernels tuilés/shared, rmsnorm/rope par lignes, attention
//    causale via pastLen, shortconv batchée. Le NOMBRE de passes devient indépendant de T
//    (~10·NL) : c'est ce qui rend le prefill d'un prompt long tenable (avant, T·NL·~10 passes
//    figeaient le main thread et dépassaient le watchdog GPU → device lost).
//  - SÉQUENTIEL (T < lc-1, ou gate coupé) : la boucle token par token d'origine, conservée comme
//    référence de correction (?lfm2batch=0 → sortie token-exacte identique en greedy).
export function recordLfm2(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], tokEmbdNorm: GPUAny, pastLen: number): GPUAny {
	const { D, nHeads, nKvHeads, headDim, ffn, eps, theta, lc } = cfg;
	const kvDim = nKvHeads * headDim, qDim = nHeads * headDim, rowBytes = kvDim * 4;
	for (let L = 0; L < layers.length; L++) {
		if (layers[L].conv) this.ensureLfm2Conv(L, (lc - 1) * D);
		else this.ensureLfm2Kv(L, pastLen + T, kvDim);
	}

	if (T >= lc - 1 && this.lfm2BatchOk) {
		let x = this.storage(T * D * 4);
		this.device.queue.writeBuffer(x, 0, embeds);
		trash.push(x);
		for (let L = 0; L < layers.length; L++) {
			const w = layers[L];
			const h = this.recRmsnorm(enc, trash, x, w.attnNorm, T, D, eps);
			let out: GPUAny;
			if (w.conv) {
				const bcx = this.recMM(enc, trash, h, w.inProj, T, D, 3 * D, false);
				const conv = this.recLfm2ShortConvBatch(enc, trash, bcx, this.lfm2ConvGpu.get(L)!, w.convW, D, lc, T);
				out = this.recMM(enc, trash, conv, w.outProj, T, D, D, false);
			} else {
				let q = this.recMM(enc, trash, h, w.wq, T, D, qDim, false);
				let k = this.recMM(enc, trash, h, w.wk, T, D, kvDim, false);
				const v = this.recMM(enc, trash, h, w.wv, T, D, kvDim, false);
				q = this.recRmsnorm(enc, trash, q, w.qNorm, T * nHeads, headDim, eps);   // qk-norm par tête
				k = this.recRmsnorm(enc, trash, k, w.kNorm, T * nKvHeads, headDim, eps);
				q = this.recRope(enc, trash, q, T * nHeads, headDim, nHeads, pastLen, theta);
				k = this.recRope(enc, trash, k, T * nKvHeads, headDim, nKvHeads, pastLen, theta);
				const kv = this.lfm2KvGpu.get(L)!;
				enc.copyBufferToBuffer(k, 0, kv.k, pastLen * rowBytes, T * rowBytes);
				enc.copyBufferToBuffer(v, 0, kv.v, pastLen * rowBytes, T * rowBytes);
				const attn = this.recAttention(enc, trash, q, kv.k, kv.v, T, nHeads, nKvHeads, headDim, pastLen + T, pastLen);
				out = this.recMM(enc, trash, attn, w.wo, T, qDim, D, false);
			}
			x = this.recBinary(enc, trash, 'add', x, out, T * D);
			const h2 = this.recRmsnorm(enc, trash, x, w.ffnNorm, T, D, eps);
			const gate = this.recMM(enc, trash, h2, w.wgate, T, D, ffn, false);
			const up = this.recMM(enc, trash, h2, w.wup, T, D, ffn, false);
			const g = this.recBinary(enc, trash, 'swiglu', gate, up, T * ffn);
			const down = this.recMM(enc, trash, g, w.wdown, T, ffn, D, false);
			x = this.recBinary(enc, trash, 'add', x, down, T * D);
		}
		// Seul le DERNIER token porte les logits utiles : on n'extrait qu'une ligne avant la norme
		// finale (la tête D×vocab est de loin la plus chère — inutile de la payer T fois).
		const lastRow = this.storage(D * 4);
		trash.push(lastRow);
		enc.copyBufferToBuffer(x, (T - 1) * D * 4, lastRow, 0, D * 4);
		return this.recRmsnorm(enc, trash, lastRow, tokEmbdNorm, 1, D, eps);
	}

	let lastNormed: GPUAny = null;
	for (let t = 0; t < T; t++) {
		const pos = pastLen + t;
		let x = this.storage(D * 4);
		this.device.queue.writeBuffer(x, 0, embeds.subarray(t * D, (t + 1) * D));
		trash.push(x);
		for (let L = 0; L < layers.length; L++) {
			const w = layers[L];
			const h = this.recRmsnorm(enc, trash, x, w.attnNorm, 1, D, eps);
			let out: GPUAny;
			if (w.conv) {
				const bcx = this.recMM(enc, trash, h, w.inProj, 1, D, 3 * D, false);
				const conv = this.recLfm2ShortConv(enc, trash, bcx, this.lfm2ConvGpu.get(L)!, w.convW, D, lc);
				out = this.recMM(enc, trash, conv, w.outProj, 1, D, D, false);
			} else {
				let q = this.recMM(enc, trash, h, w.wq, 1, D, qDim, false);
				let k = this.recMM(enc, trash, h, w.wk, 1, D, kvDim, false);
				const v = this.recMM(enc, trash, h, w.wv, 1, D, kvDim, false);
				q = this.recRmsnorm(enc, trash, q, w.qNorm, nHeads, headDim, eps);   // qk-norm par tête
				k = this.recRmsnorm(enc, trash, k, w.kNorm, nKvHeads, headDim, eps);
				q = this.recRope(enc, trash, q, nHeads, headDim, nHeads, pos, theta);
				k = this.recRope(enc, trash, k, nKvHeads, headDim, nKvHeads, pos, theta);
				const kv = this.lfm2KvGpu.get(L)!;
				enc.copyBufferToBuffer(k, 0, kv.k, pos * rowBytes, rowBytes);
				enc.copyBufferToBuffer(v, 0, kv.v, pos * rowBytes, rowBytes);
				const attn = this.recAttention(enc, trash, q, kv.k, kv.v, 1, nHeads, nKvHeads, headDim, pos + 1, pos);
				out = this.recMM(enc, trash, attn, w.wo, 1, qDim, D, false);
			}
			x = this.recBinary(enc, trash, 'add', x, out, D);
			const h2 = this.recRmsnorm(enc, trash, x, w.ffnNorm, 1, D, eps);
			const gate = this.recMM(enc, trash, h2, w.wgate, 1, D, ffn, false);
			const up = this.recMM(enc, trash, h2, w.wup, 1, D, ffn, false);
			const g = this.recBinary(enc, trash, 'swiglu', gate, up, ffn);
			const down = this.recMM(enc, trash, g, w.wdown, 1, ffn, D, false);
			x = this.recBinary(enc, trash, 'add', x, down, D);
		}
		if (t === T - 1) lastNormed = this.recRmsnorm(enc, trash, x, tokEmbdNorm, 1, D, eps);
	}
	return lastNormed;
}

export function lfm2SessionReset(this: WebGpuEngine, sessionId: string, pastLen: number): void {
	if (sessionId !== this.lfm2Session || pastLen === 0) {
		if (pastLen > 0) console.error(`[lfm2] session "${sessionId}" inconnue avec pastLen=${pastLen} : état perdu, sortie invalide. Repartir de pastLen 0.`);
		this.resetLfm2State();
		this.lfm2Session = sessionId;
	}
}

// Prefill PUR (pas de tête, pas de logits) : avance l'état K/V + conv de T tokens, une soumission,
// synchronisée par onSubmittedWorkDone (pas de readback). Utilisé par le prefill par tranches de
// generateResident — la projection de tête (D×vocab) ne se paye que sur la DERNIÈRE tranche.
export async function lfm2PrefillGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], tokEmbdNorm: GPUAny, pastLen: number, sessionId: string): Promise<void> {
	this.lfm2SessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
	this.device.queue.submit([enc.finish()]);
	await this.device.queue.onSubmittedWorkDone();
	this.release(trash);
}

// Logits complets du dernier token (classify / bench). UN submit, UN readback.
export async function lfm2LogitsGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], head: GPUAny, tokEmbdNorm: GPUAny, pastLen: number, sessionId: string): Promise<Float32Array> {
	const G = globalThis as any;
	this.lfm2SessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const last = this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
	const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
	const read = this.device.createBuffer({ size: cfg.vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(logits, 0, read, 0, cfg.vocab * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const out = new Float32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy(); this.release(trash);
	return out;
}

// Top-K GPU du dernier token (chat) : projection tête + pénalité de répétition + top_k, UN readback
// (~512 o). Pas de softcap (LFM2). Miroir de decodeTopKQ8.
export async function lfm2TopKGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], head: GPUAny, tokEmbdNorm: GPUAny, pastLen: number, sessionId: string, recent: number[], penalty: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
	const G = globalThis as any;
	this.lfm2SessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const last = this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
	const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
	if (penalty && penalty !== 1 && recent.length) {
		const ids = Uint32Array.from(recent);
		const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
		const p = this.uniform([ids.length], { offset: 4, value: penalty });
		this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
		trash.push(p, idsBuf);
	}
	const out = this.storage(K * 2 * 4);
	trash.push(out);
	{ const p = this.uniform([cfg.vocab, K]); this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]); trash.push(p); }
	const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const raw = new Uint32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy(); this.release(trash);
	return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
}

export function resetRwkvState(this: WebGpuEngine): void {
	for (const e of this.rwkvStateGpu.values()) { e.S.destroy?.(); e.tm.destroy?.(); e.cm.destroy?.(); }
	this.rwkvStateGpu.clear();
	this.rwkvVFirst?.destroy?.(); this.rwkvVFirst = null;
	this.rwkvSession = '';
	for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
	this.bufferPool.clear();
}

export function clearRwkvState(this: WebGpuEngine): void { this.resetRwkvState(); }

export function ensureRwkvState(this: WebGpuEngine, layer: number, D: number, NH: number, H: number): { S: GPUAny; tm: GPUAny; cm: GPUAny } {
	let e = this.rwkvStateGpu.get(layer);
	if (!e) {
		const S = this.storage(NH * H * H * 4), tm = this.storage(D * 4), cm = this.storage(D * 4);
		this.device.queue.writeBuffer(S, 0, new Float32Array(NH * H * H));
		this.device.queue.writeBuffer(tm, 0, new Float32Array(D));
		this.device.queue.writeBuffer(cm, 0, new Float32Array(D));
		e = { S, tm, cm };
		this.rwkvStateGpu.set(layer, e);
	}
	return e;
}

export function rwkvSessionReset(this: WebGpuEngine, sessionId: string, pastLen: number): void {
	if (sessionId !== this.rwkvSession || pastLen === 0) {
		if (pastLen > 0) console.error(`[rwkv] session "${sessionId}" inconnue avec pastLen=${pastLen} : état perdu, sortie invalide. Repartir de pastLen 0.`);
		this.resetRwkvState();
		this.rwkvSession = sessionId;
	}
}

// Enregistre le forward d'UN token (x = [D] déjà passé par la norme d'embedding) dans `enc`.
// Sémantique = RwkvModel.timeMix/channelMix (elle-même byte-identique à scripts/rwkv-cpuref.cjs).
export function recRwkvToken(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: RwkvCfg, layers: RwkvLayerGpu[], vFirst: GPUAny): GPUAny {
	const { D, H, NH } = cfg;
	const EPS_LN = 1e-5, EPS_GN = 64e-5; // GroupNorm têtes : constante GGUF (= 6.4e-4)
	for (let L = 0; L < layers.length; L++) {
		const w = layers[L];
		const st = this.rwkvStateGpu.get(L)!;
		// ── time-mix ──
		const h = this.recLayernorm(enc, trash, x, w.attnNormW, w.attnNormB, 1, D, EPS_LN);
		const six = this.storage(6 * D * 4);
		{ const p = this.uniform([D]); this.recordPass(enc, 'rwkv_token_shift', [p, h, st.tm, w.lerpFused, six], this.grid1D(6 * D)); trash.push(p, six); }
		enc.copyBufferToBuffer(h, 0, st.tm, 0, D * 4); // prev ← ln (APRÈS la lecture par le pass)
		const slice = (k: number): GPUAny => { const b = this.storage(D * 4); enc.copyBufferToBuffer(six, k * D * 4, b, 0, D * 4); trash.push(b); return b; };
		const xr = slice(0), xw = slice(1), xk = slice(2), xv = slice(3), xa = slice(4), xg = slice(5);
		const r = this.recMM(enc, trash, xr, w.R, 1, D, D, false);
		const k = this.recMM(enc, trash, xk, w.K, 1, D, D, false);
		const v = this.recMM(enc, trash, xv, w.V, 1, D, D, false);
		// décroissance w = exp(-0.606531·σ(w0 + w2·tanh(w1·xw)))
		const wt = this.recUnary(enc, trash, 'tanh_act', this.recMM(enc, trash, xw, w.w1, 1, D, w.rw, false), w.rw);
		const wpre = this.recMM(enc, trash, wt, w.w2, 1, w.rw, D, false);
		const wd = this.storage(D * 4);
		{ this.recordPass(enc, 'rwkv_decay', [w.w0, wpre, wd], this.grid1D(D)); trash.push(wd); }
		// a (taux d'apprentissage en contexte) = σ(a0 + a2·(a1·xa))
		const apre = this.recMM(enc, trash, this.recMM(enc, trash, xa, w.a1, 1, D, w.ra, false), w.a2, 1, w.ra, D, false);
		const av = this.storage(D * 4);
		{ this.recordPass(enc, 'rwkv_bias_sigmoid', [w.a0, apre, av], this.grid1D(D)); trash.push(av); }
		// gate g = g2·σ(g1·xg)
		const gt = this.recUnary(enc, trash, 'sigmoid', this.recMM(enc, trash, xg, w.g1, 1, D, w.rg, false), w.rg);
		const g = this.recMM(enc, trash, gt, w.g2, 1, w.rg, D, false);
		// résidu de valeur : couche 0 POSE vFirst ; ensuite v ← v + (vFirst−v)·σ(v0 + v2·(v1·xv))
		if (L === 0) {
			enc.copyBufferToBuffer(v, 0, vFirst, 0, D * 4);
		} else {
			const vpre = this.recMM(enc, trash, this.recMM(enc, trash, xv, w.v1!, 1, D, w.rv!, false), w.v2!, 1, w.rv!, D, false);
			this.recordPass(enc, 'rwkv_vresid', [v, vFirst, w.v0!, vpre], this.grid1D(D)); // v in-place
		}
		// clés WKV : kk L2/tête, kmod, ±
		const kmod = this.storage(D * 4), negkk = this.storage(D * 4), kka = this.storage(D * 4);
		{ const p = this.uniform([NH, H]); this.recordPass(enc, 'rwkv_kprep', [p, k, av, w.kk, w.ka, kmod, negkk, kka], this.grid1D(NH)); trash.push(p, kmod, negkk, kka); }
		// récurrence WKV (état S in-place)
		const y = this.storage(D * 4);
		{ const p = this.uniform([NH, H]); this.recordPass(enc, 'rwkv_wkv7', [p, r, wd, kmod, v, negkk, kka, st.S, y], this.grid1D(NH * H)); trash.push(p, y); }
		// GroupNorm/tête + bonus r·k, puis gate g, puis projection de sortie
		const gn = this.storage(D * 4);
		{ const p = this.uniform([NH, H], { offset: 8, value: EPS_GN }); this.recordPass(enc, 'rwkv_out_gn', [p, y, r, kmod, w.rk, v, w.lnWB, gn], this.grid1D(NH)); trash.push(p, gn); }
		const og = this.recBinary(enc, trash, 'mul', gn, g, D);
		const tmOut = this.recMM(enc, trash, og, w.O, 1, D, D, false);
		x = this.recBinary(enc, trash, 'add', x, tmOut, D);
		// ── channel-mix ──
		const h2 = this.recLayernorm(enc, trash, x, w.attnNorm2W, w.attnNorm2B, 1, D, EPS_LN);
		const xk2 = this.storage(D * 4);
		{ this.recordPass(enc, 'rwkv_lerp', [h2, st.cm, w.lerpK, xk2], this.grid1D(D)); trash.push(xk2); }
		enc.copyBufferToBuffer(h2, 0, st.cm, 0, D * 4);
		const kc = this.recUnary(enc, trash, 'sqrelu', this.recMM(enc, trash, xk2, w.cmK, 1, D, w.ffn, false), w.ffn);
		const cmOut = this.recMM(enc, trash, kc, w.cmV, 1, w.ffn, D, false);
		x = this.recBinary(enc, trash, 'add', x, cmOut, D);
	}
	return x;
}

// Enregistre le stack pour T tokens : embed LN par token, boucle recRwkvToken. Retourne le buffer
// [D] du dernier token APRÈS la norme finale (output_norm) — prêt pour la tête.
export function recordRwkv(this: WebGpuEngine, enc: GPUAny, trash: GPUAny[], embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], norms: RwkvNorms): GPUAny {
	const { D, H, NH } = cfg;
	for (let L = 0; L < layers.length; L++) this.ensureRwkvState(L, D, NH, H);
	if (!this.rwkvVFirst) this.rwkvVFirst = this.storage(D * 4);
	let last: GPUAny = null;
	for (let t = 0; t < T; t++) {
		const e = this.storage(D * 4);
		this.device.queue.writeBuffer(e, 0, embeds.subarray(t * D, (t + 1) * D));
		trash.push(e);
		const x0 = this.recLayernorm(enc, trash, e, norms.tokW, norms.tokB, 1, D, 1e-5);
		const xN = this.recRwkvToken(enc, trash, x0, cfg, layers, this.rwkvVFirst);
		if (t === T - 1) last = this.recLayernorm(enc, trash, xN, norms.outW, norms.outB, 1, D, 1e-5);
	}
	return last;
}

// Prefill pur : avance l'état de T tokens, une soumission, pas de readback (tranches non finales).
export async function rwkvPrefillGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], norms: RwkvNorms, pastLen: number, sessionId: string): Promise<void> {
	this.rwkvSessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
	this.device.queue.submit([enc.finish()]);
	await this.device.queue.onSubmittedWorkDone();
	this.release(trash);
}

// Logits complets du dernier token (classify / bench). UN submit, UN readback.
export async function rwkvLogitsGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], head: GPUAny, norms: RwkvNorms, pastLen: number, sessionId: string): Promise<Float32Array> {
	const G = globalThis as any;
	this.rwkvSessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const last = this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
	const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
	const read = this.device.createBuffer({ size: cfg.vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(logits, 0, read, 0, cfg.vocab * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const out = new Float32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy(); this.release(trash);
	return out;
}

// Top-K GPU du dernier token (chat) : tête + pénalité + top_k, UN readback (~512 o). Miroir lfm2TopKGpu.
export async function rwkvTopKGpu(this: WebGpuEngine, embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], head: GPUAny, norms: RwkvNorms, pastLen: number, sessionId: string, recent: number[], penalty: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
	const G = globalThis as any;
	this.rwkvSessionReset(sessionId, pastLen);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const last = this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
	const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
	if (penalty && penalty !== 1 && recent.length) {
		const ids = Uint32Array.from(recent);
		const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
		const p = this.uniform([ids.length], { offset: 4, value: penalty });
		this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
		trash.push(p, idsBuf);
	}
	const out = this.storage(K * 2 * 4);
	trash.push(out);
	{ const p = this.uniform([cfg.vocab, K]); this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]); trash.push(p); }
	const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const raw = new Uint32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy(); this.release(trash);
	return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
}
