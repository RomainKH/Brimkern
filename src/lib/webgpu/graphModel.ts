// Socle des modèles GGUF à GRAPHE PROPRE (gemma4Model.ts, qwen35Model.ts) : ce que leurs forwards
// partagent et que CustomWebModel ne fait pas comme il faut pour eux.
//
//   · précision des matrices d'après leur type SUR DISQUE (Q4_K gardé natif, le reste en int8) ;
//   · embeddings Q6_K déquantifiés sur le CPU (le chemin commun fait un aller-retour GPU PAR token) ;
//   · tête de logits int8 construite tuile par tuile SUR LE GPU (pas de blob int8 complet côté JS) ;
//   · cache KV par couche, session, et la queue du forward (tête → softcap → pénalité → top-K).
//
// Une sous-classe fournit `recordForward` (les couches + la norme finale, rend la dernière ligne
// normée sur le GPU) et `prepareInputs` (ce que son graphe doit téléverser en plus des embeddings).

import { CustomWebModel, type TensorSource, type WeightPrecision } from './model';
import { type WebGpuEngine, dequantQ6KCpu, dequantQ4KCpu, dequantPQ2_0Cpu } from './kernels';
import { type Manifest } from './ggufParser';
import { urlFlag } from './urlFlags';

export type Gpu = any;

export abstract class GraphModel<Extra> extends CustomWebModel {
	// Chargeur de couches propre (prewarmGpu/mat ci-dessous) : le chargement anticipé de
	// CustomWebModel remplirait un layerGpuCache que ce graphe ne lit jamais (VRAM perdue).
	override async loadAhead(): Promise<number> { return 0; }
	protected kv = new Map<number, { k: Gpu; v: Gpu; cap: number }>();
	protected kvSession = '';

	constructor(engine: WebGpuEngine, file: Blob | File | TensorSource, manifest: Manifest) {
		super(engine, file, manifest);
	}

	// ── Ce que le CHAT du site interroge (panneau de précision, bandeau sous chaque réponse) ──────
	// Ici la précision n'est pas un réglage : `mat()` la décide PAR MATRICE d'après son type sur
	// disque, et le cache KV est le f32 de cette classe (le drapeau KV int8 du moteur ne sert qu'au
	// chemin de CustomWebModel). Laisser les réglages hérités faisait mentir l'interface : boutons
	// sans effet, « KV int8 » affiché sur un cache f32. Le SDK et la CLI n'appellent aucun d'eux.
	get fixedPrecision(): boolean { return true; }
	get supportsQ4(): boolean { return false; }
	get supportsQ8(): boolean { return false; }
	get supportsQ3(): boolean { return false; }
	get nativePrecision(): WeightPrecision { return 'q8'; }
	get precision(): WeightPrecision { return 'q8'; }
	get isMixedNative(): boolean { return false; }
	get kvQuant(): boolean { return false; }
	public setKvQuant(_q8: boolean): void { /* cache KV f32 propre à la classe */ }
	public setWeightPrecision(p: WeightPrecision): void {
		if (p !== 'q8') throw new Error(`précision ${p} : fixée par le fichier pour ce modèle`);
	}
	// Le décodage GROUPÉ hérité (CustomWebModel.topKBatch) déroule les couches d'un transformeur
	// standard : sur ces graphes il cherchait « blk.0.attn_q.weight » (absent de LFM3) et le SDK
	// `askBatch` plantait. Indisponible → generateBatch retombe sur le décodage un par un.
	get batchAvailable(): boolean { return false; }

	// Ce qui tourne VRAIMENT, pour le bandeau : la règle de `mat()` appliquée aux matrices quantifiées
	// du fichier (Q4_K et PQ2_0 gardés natifs, le reste en int8). Les tenseurs float (normes, conv,
	// ssm_alpha BF16) n'y figurent pas.
	get precisionLabel(): string {
		const kinds = new Set<string>();
		for (const [name, t] of Object.entries(this.manifest.tensors)) {
			if (!name.startsWith('blk.') || t.shape.length < 2 || /^(F32|F16|BF16)$/.test(t.type)) continue;
			const q4k = t.type === 'Q4_K' && this.engine.kqOk && !GraphModel.q4Requant && t.shape[0] % 256 === 0;
			const q6k = t.type === 'Q6_K' && this.engine.kqOk && GraphModel.q6Native && t.shape[0] % 256 === 0;
			const pq2 = t.type === 'PQ2_0' && this.engine.pq2NativeOk && t.shape[0] % 128 === 0;
			const requant4 = GraphModel.q4Requant && /^Q4_(K|0|1)$/.test(t.type);
			kinds.add(q4k || q6k || pq2 ? t.type : requant4 ? 'int4' : 'int8');
		}
		return [...kinds].sort().join(' + ') || 'int8';
	}

	// Précision des matrices, arbitrée sur Gemma 4 E4B contre llama.cpp (1 667 tokens de contexte, sa
	// séquence forcée, premiers choix identiques) et au décodage (tirs uniques, Mac M4) :
	//   · Q4_K requantifié en int4 (groupes de 32)  : 51/64 — le second arrondi fait décrocher ;
	//   · tout en int8                               : 64/64, 6,1 Go, GPU ~59 ms/token ;
	//   · Q4_K ET Q6_K natifs (GEMV K-quant)         : 64/64, 4,1 Go, GPU ~62 ms/token — le GEMV Q6_K
	//     lit ses blocs de 210 o octet par octet et coûte plus qu'il n'économise ;
	//   · Q4_K natif + le reste en int8 (DÉFAUT)     : 64/64, 5,0 Go, GPU ~52 ms/token.
	// Q6_K → int8 est quasi sans perte (6,6 → 8 bits) ; Q4_0 → int8 aussi (4 → 8 bits).
	// ?q6k=1 remet le Q6_K natif, ?q4req=1 l'int4 requantifié (mémoire d'abord), ?kq=0 tout en int8.
	protected static q4Requant = (() => { try { return urlFlag('q4req') === '1'; } catch { return false; } })();
	protected static q6Native = (() => { try { return urlFlag('q6k') === '1'; } catch { return false; } })();

	protected async mat(name: string, bytesOverride?: Uint8Array, nElemsOverride?: number): Promise<Gpu> {
		const t = this.manifest.tensors[name];
		const bytes = bytesOverride ?? await this.rawTensor(name);
		const nElems = nElemsOverride ?? t.nElems;
		const native = this.engine.kqOk && !GraphModel.q4Requant && t.shape[0] % 256 === 0
			&& (t.type === 'Q4_K' || (t.type === 'Q6_K' && GraphModel.q6Native));
		if (native) return this.engine.uploadKq(t.type as 'Q4_K' | 'Q6_K', bytes);
		// Ternaire PQ2_0 (Bonsai 27B, arch qwen35) : 2 bits natifs comme dans CustomWebModel — requantifié
		// en int8, le 27B demanderait ~28 Go de VRAM au lieu de ~7.
		if (t.type === 'PQ2_0') await this.engine.ensureFamily('pq2'); // gate testé au 1er tenseur PQ2_0
		if (t.type === 'PQ2_0' && this.engine.pq2NativeOk && t.shape[0] % 128 === 0) return this.engine.uploadKq('PQ2_0', bytes);
		const f32 = this.engine.dequantizeToGpu(t.type, bytes, nElems);
		const q = GraphModel.q4Requant && (t.type === 'Q4_K' || t.type === 'Q4_0' || t.type === 'Q4_1')
			? this.engine.f32ToQ4Gpu(f32, nElems)
			: this.engine.f32ToQ8Gpu(f32, nElems);
		f32.destroy?.();
		return q;
	}

	protected up(a: Float32Array): Gpu { return this.engine.uploadGpu(a); }

	// Poids par couche en octets (progression du chargement).
	protected layerBytes(n: number): number[] {
		const out = new Array<number>(n).fill(0);
		for (const [name, t] of Object.entries(this.manifest.tensors)) {
			const m = name.match(/^blk\.(\d+)\./);
			if (m && Number(m[1]) < n) out[Number(m[1])] += t.bytes;
		}
		return out;
	}

	// Octets bruts d'une couche relâchés une fois tout en VRAM (sinon le modèle entier resterait
	// dupliqué dans le tas JS via les vues du span de couche).
	protected dropLayerBytes(i: number): void {
		for (const n of this.rawCache.keys()) if (n.startsWith(`blk.${i}.`)) this.rawCache.delete(n);
		this.layerSpan.delete(i);
	}

	// Embeddings : lignes de token_embd (× embedScale). Q6_K déquantifié sur le CPU.
	// Embeddings : lignes de token_embd (× embedScale), déquantifiées sur le CPU pour Q6_K et Q4_K.
	public async embed(tokens: number[], d: number): Promise<Float32Array> {
		const info = this.manifest.tensors['token_embd.weight'];
		// PQ2_0 (Bonsai 27B) : blocs de 128 — sur le CPU aussi, plutôt qu'un aller-retour GPU par jeton.
		const cpu = info.type === 'Q6_K' ? dequantQ6KCpu : info.type === 'Q4_K' ? dequantQ4KCpu
			: info.type === 'PQ2_0' ? (b: Uint8Array, n: number) => dequantPQ2_0Cpu(b, n * 2) : null;
		if (!cpu) return super.embed(tokens, d);
		const raw = await this.rawTensor('token_embd.weight');
		const rowBytes = (d / 256) * (info.type === 'Q6_K' ? 210 : info.type === 'PQ2_0' ? 68 : 144);
		const s = this.manifest.config.embedScale ?? 1;
		const out = new Float32Array(tokens.length * d);
		for (let i = 0; i < tokens.length; i++) {
			const row = cpu(raw.subarray(tokens[i] * rowBytes, (tokens[i] + 1) * rowBytes), d / 256);
			for (let j = 0; j < d; j++) out[i * d + j] = row[j] * s;
		}
		return out;
	}

	// Tête de logits liée à token_embd (Q6_K) construite en int8 TUILE PAR TUILE SUR LE GPU : déquant
	// → quantize_q8 → tuile résidente. Le chemin commun (quantizeToBytes) passe par un blob int8
	// complet relu sur le CPU puis renvoyé tuile par tuile : ~1,4 Go de copies JS jetables pour un
	// vocabulaire de 262 144 — l'essentiel du pic qui restait au chargement de Gemma 4.
	protected async getProjectionQ8(d: number): Promise<{ w: any; rows: number; r0: number }[]> {
		if (this.projQ8) return this.projQ8;
		// Tête séparée (output.weight : Qwen 3.5 9B) ou liée à token_embd (Gemma 4, Qwen 3.5 4B).
		const name = this.manifest.tensors['output.weight'] ? 'output.weight' : 'token_embd.weight';
		const info = this.manifest.tensors[name];
		const gpuDequant = ['Q6_K', 'Q4_K', 'Q5_K', 'Q8_0', 'Q4_0', 'Q5_0'].includes(info.type);
		if (!gpuDequant) return super.getProjectionQ8(d);
		const vocab = info.nElems / d;
		this.projVocab = vocab;
		const raw = await this.rawTensor(name);
		const rowBytes = info.bytes / vocab;
		if (info.type === 'Q6_K' && this.engine.kqOk && !GraphModel.q4Requant && GraphModel.q6Native) {
			const T6 = Math.max(1, Math.floor((this.engine.maxStorageBufferBindingSize * 0.9) / rowBytes));
			const tiles6: { w: any; rows: number; r0: number }[] = [];
			for (let r0 = 0; r0 < vocab; r0 += T6) {
				const rows = Math.min(T6, vocab - r0);
				tiles6.push({ w: this.engine.uploadKq('Q6_K', raw.subarray(r0 * rowBytes, (r0 + rows) * rowBytes)), rows, r0 });
			}
			this.projQ8 = tiles6;
			return tiles6;
		}
		// Le f32 intermédiaire doit tenir dans UNE liaison de stockage, et rester petit : à la limite
		// de liaison (plusieurs Go sur Metal), chaque tuile allouait un f32 géant d'un coup.
		const TILE = Math.max(1, Math.floor(Math.min(this.engine.maxStorageBufferBindingSize * 0.9, 256 << 20) / (d * 4)));
		const tiles: { w: any; rows: number; r0: number }[] = [];
		// UN intermédiaire f32 réutilisé par toutes les tuiles (les passes s'exécutent dans l'ordre de
		// soumission) : en allouer un par tuile laissait ~4 Go de tampons détruits mais pas encore
		// libérés par Dawn natif sur la tête de Qwen 3.5 9B (pic 13,9 Go pour 8 Go en régime).
		const G = globalThis as any;
		const scratch = this.engine.device.createBuffer({ size: TILE * d * 4, usage: G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC });
		for (let r0 = 0; r0 < vocab; r0 += TILE) {
			const rows = Math.min(TILE, vocab - r0);
			this.engine.dequantizeIntoGpu(info.type, raw.subarray(r0 * rowBytes, (r0 + rows) * rowBytes), rows * d, scratch);
			tiles.push({ w: this.engine.f32ToQ8Gpu(scratch, rows * d), rows, r0 });
			await this.engine.settleGpu();
		}
		scratch.destroy();
		// Tête séparée : ses octets bruts ne servent plus (token_embd, lui, reste pour les embeddings).
		if (name === 'output.weight') this.rawCache.delete(name);
		this.projQ8 = tiles;
		return tiles;
	}

	// ── KV : un cache f32 par couche d'attention ──────────────────────────────────────────────────
	protected ensureKv(layer: number, rows: number, kvDim: number): { k: Gpu; v: Gpu; cap: number } {
		const e = this.kv.get(layer);
		if (e && e.cap >= rows) return e;
		const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
		const G = globalThis as any;
		const mk = () => this.engine.device.createBuffer({ size: cap * kvDim * 4, usage: G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC });
		const k = mk(), v = mk();
		if (e) {
			const enc = this.engine.device.createCommandEncoder();
			enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * 4);
			enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * 4);
			this.engine.device.queue.submit([enc.finish()]);
			e.k.destroy?.(); e.v.destroy?.();
		}
		const ne = { k, v, cap };
		this.kv.set(layer, ne);
		return ne;
	}

	// Remise à zéro de TOUT l'état de séquence (KV, et l'état récurrent des sous-classes).
	protected resetState(): void {
		for (const e of this.kv.values()) { e.k.destroy?.(); e.v.destroy?.(); }
		this.kv.clear();
		this.kvSession = '';
	}

	public reset(): void {
		this.resetState();
		super.reset();
	}

	// Ces graphes tiennent leur propre cache KV (et leur état récurrent) : c'est SA session qui compte.
	override kvLiveSession(): string { return this.visionSegments.length ? '' : this.kvSession; }

	// Les couches + la norme finale ; rend la dernière ligne normée ([d], sur le GPU).
	protected abstract recordForward(enc: Gpu, trash: Gpu[], embeds: Float32Array, extra: Extra, T: number, pastLen: number): Gpu;
	protected abstract prepareInputs(tokens: number[]): Promise<Extra>;

	protected async prepare(tokens: number[], pastLen: number, sessionId: string) {
		if (sessionId !== this.kvSession || pastLen === 0) { this.resetState(); this.kvSession = sessionId; }
		const { d } = this.manifest.config;
		const [embeds, extra, tiles] = await Promise.all([this.embed(tokens, d), this.prepareInputs(tokens), this.getProjectionQ8(d)]);
		await this.getFinalNormGpu();
		return { embeds, extra, tiles };
	}

	// Queue de sélection d'UNE ligne de logits (softcap → pénalité → top-K) dans l'encodeur ; rend le
	// tampon [K ids | K valeurs]. Partagée par topKKV et la vérification du décodage spéculatif.
	protected recordTopK(enc: Gpu, trash: Gpu[], logits: Gpu, vocab: number, recent: number[], penalty: number, K = 64): Gpu {
		const e = this.engine;
		const cap = this.manifest.config.finalLogitSoftcap ?? 0;
		if (cap > 0) {
			const p = e.uniform([vocab], { offset: 4, value: cap });
			e.recordPass(enc, 'softcap_logits', [p, logits], e.grid1D(vocab));
			trash.push(p);
		}
		if (penalty && penalty !== 1 && recent.length) {
			const ids = Uint32Array.from(recent);
			const idsBuf = e.storage(Math.max(16, ids.byteLength)); trash.push(idsBuf);
			e.device.queue.writeBuffer(idsBuf, 0, ids);
			const p = e.uniform([ids.length], { offset: 4, value: penalty });
			e.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], e.grid1D(ids.length));
			trash.push(p);
		}
		const out = e.storage(K * 2 * 4); trash.push(out);
		const pk = e.uniform([vocab, K]); trash.push(pk);
		e.recordPass(enc, e.topKParOk ? 'top_k_par' : 'top_k', [pk, logits, out], [1, 1, 1]);
		return out;
	}

	// Tête de logits sur `rows` lignes consécutives de `hidden` ([rows, d]) → logits [rows, vocab].
	protected recordHead(enc: Gpu, trash: Gpu[], hidden: Gpu, rows: number, tiles: { w: any; rows: number; r0: number }[]): Gpu {
		const e = this.engine, { d } = this.manifest.config, vocab = this.projVocab;
		const logits = e.storage(rows * vocab * 4); trash.push(logits);
		for (const t of tiles) {
			const tl = e.recMM(enc, trash, hidden, t.w, rows, d, t.rows, false);
			for (let r = 0; r < rows; r++) enc.copyBufferToBuffer(tl, r * t.rows * 4, logits, (r * vocab + t.r0) * 4, t.rows * 4);
		}
		return logits;
	}

	// Relit plusieurs tampons top-K ([K ids | K valeurs]) en une seule attente.
	protected async readTopKs(enc: Gpu, outs: Gpu[], K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }[]> {
		const e = this.engine, G = globalThis as any;
		const read = e.device.createBuffer({ size: outs.length * K * 8, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		outs.forEach((o, i) => enc.copyBufferToBuffer(o, 0, read, i * K * 8, K * 8));
		e.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		return outs.map((_, i) => ({ ids: raw.slice(i * 2 * K, i * 2 * K + K), vals: new Float32Array(raw.buffer, (i * 2 * K + K) * 4, K) }));
	}

	// Chemin du chat (TransformerWebModel) : forward + tête + softcap + pénalité + top-K, UNE
	// soumission, K ids + K valeurs relus. Même queue de passes que engine.decodeTopKQ8.
	async topKKV(tokens: number[], pastLen: number, sessionId: string, recent: number[], penalty: number): Promise<{ ids: Uint32Array; vals: Float32Array }> {
		const e = this.engine;
		const { embeds, extra, tiles } = await this.prepare(tokens, pastLen, sessionId);
		const trash: Gpu[] = [];
		const enc = e.encoder();
		const last = this.recordForward(enc, trash, embeds, extra, tokens.length, pastLen);
		const logits = this.recordHead(enc, trash, last, 1, tiles);
		const out = this.recordTopK(enc, trash, logits, this.projVocab, recent, penalty);
		const [r] = await this.readTopKs(enc, [out]);
		e.release(trash);
		return r;
	}

	// Logits complets (softcap appliqué) — bancs et comparaison à llama.cpp.
	async logitsKV(tokens: number[], pastLen: number, sessionId: string): Promise<Float32Array> {
		const e = this.engine;
		const T = CustomWebModel.timingOn ? (label: string, t0: number) => console.info(`[timing:graph] ${label} ${(performance.now() - t0).toFixed(1)} ms`) : null;
		let t0 = performance.now();
		const { embeds, extra, tiles } = await this.prepare(tokens, pastLen, sessionId);
		T?.('préparation CPU', t0); t0 = performance.now();
		const vocab = this.projVocab;
		const trash: Gpu[] = [];
		const enc = e.encoder();
		const last = this.recordForward(enc, trash, embeds, extra, tokens.length, pastLen);
		// PAR recordHead, comme topKKV : une sous-classe peut transformer l'entrée de la tête. La copie
		// en ligne qui était ici sautait la rotation de Hadamard de Qwen35Model (Bonsai 27B) — logits
		// quasi uniformes (~0,1 % le premier choix) par ce chemin, alors que topK était juste.
		const logits = this.recordHead(enc, trash, last, 1, tiles);
		T?.(`enregistrement (${trash.length} buffers)`, t0); t0 = performance.now();
		e.device.queue.submit([enc.finish()]);
		const out = await e.readBack(logits, vocab * 4);
		T?.('GPU (submit → readback)', t0);
		e.release(trash);
		const cap = this.manifest.config.finalLogitSoftcap ?? 0;
		if (cap > 0) for (let i = 0; i < out.length; i++) out[i] = cap * Math.tanh(out[i] / cap);
		return out;
	}
}
