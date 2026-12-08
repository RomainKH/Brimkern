// Boucle de décodage SPÉCULATIF DSpark (ROADMAP § 34.8) : cible LFM2/LFM2.5 GGUF (Lfm3Model, profil
// lfm2) + drafter DSpark (dsparkDrafter.ts).
//
// Un tour = deux soumissions :
//   1. BROUILLON : (rembobinage de l'état conv du tour d'avant) + bloc du drafter à partir de l'ancre y
//      (position n, pas encore vue par la cible) → B brouillons d₁..d_B relus.
//   2. VÉRIFICATION : forward de la cible sur [y, d₁..d_B] (positions n..n+B), sorties de couche
//      injectées dans le KV du drafter (TOUTES les lignes : celles au-delà des acceptées seront
//      écrasées par le bloc suivant, qui part de n+a+1 et couvre B positions), tête + top-K par ligne.
// Acceptation sur le CPU : la ligne i donne le jeton choisi APRÈS y, d₁..d_i (pick : argmax, ou le
// tirage du chat) ; on garde dᵢ₊₁ tant qu'il est égal au choix de la ligne i. Tirer puis comparer est
// EXACT : chaque jeton gardé est un tirage de la cible elle-même — les brouillons ne font que deviner.
// ⚠️ Pas bit-exact face au décodage jeton par jeton : la vérification à T lignes passe par le GEMV
// tuilé, pas par `vec` ; une quasi-égalité peut basculer (llama.cpp fait pareil, § 34.8).
//
// API pas à pas (le chat la pilote, generate() aussi) : prefill() par tranches, puis step() rend
// les jetons acceptés d'un tour ; l'appelant dit par keep(k) combien il en garde (arrêt au milieu
// d'un tour : jeton de fin, plafond), et l'état de conv est rembobiné sur exactement ces k lignes au
// début du tour suivant ou par finish(). La session reste alors reprenable au tour de chat suivant.

import type { Lfm3Model, VerifyHook } from './lfm3Model';
import type { DsparkDrafter } from './dsparkDrafter';
import type { WebGpuEngine } from './kernels';

type Gpu = any;

export interface SpecRow { ids: Uint32Array; vals: Float32Array }
export interface SpecOptions {
	nMax: number;                                   // brouillons par tour (llama.cpp : 5 est le bon réglage ici)
	K: number;                                      // top-K relu par ligne (1 = glouton)
	pick: (row: SpecRow, history: number[]) => number;
	penalty?: number;                               // pénalité de répétition (1 = aucune)
	recentWindow?: number;                          // jetons récents pénalisés
	prefillChunk?: number;
}
export interface SpecStats { rounds: number; drafted: number; accepted: number; draftMs: number; verifyMs: number; prefillMs: number }
export interface StepOptions {
	B: number;                                      // brouillons demandés
	K: number;                                      // top-K par ligne
	penalty: number;                                // pénalité de répétition (1 = aucune)
	window: number[];                               // fenêtre de pénalité courante, ancre y comprise
	W: number;                                      // taille de cette fenêtre
	pick: (row: SpecRow, i: number, prefix: number[]) => number; // choix sur la ligne i (après y + prefix = d₁..d_i)
}

// identifiants UNIQUES (comme generateResident) : un doublon pénaliserait deux fois le même logit
const recentOf = (penalty: number, h: number[], W: number) => (penalty !== 1 ? [...new Set(h.slice(-W))] : []);

export class DsparkSpec {
	readonly stats: SpecStats = { rounds: 0, drafted: 0, accepted: 0, draftMs: 0, verifyMs: 0, prefillMs: 0 };
	private session = '';
	private n = 0;                                  // lignes vues par la cible ET injectées dans le drafter
	// vérification en attente de son rembobinage : A = lignes gardées sur T
	private pending: { hook: VerifyHook; T: number; A: number; n0: number; trash: Gpu[] } | null = null;

	constructor(private readonly target: Lfm3Model, private readonly drafter: DsparkDrafter, private readonly engine: WebGpuEngine) {}

	/** Le tour de chat peut-il reprendre la session là où elle est ? (sinon : prefill depuis 0) */
	canContinue(sessionId: string, pastLen: number): boolean {
		return pastLen === 0 || (sessionId === this.session && pastLen === this.position);
	}

	// feat [T, featDim] : pour chaque ligne, l'ENTRÉE de chaque couche cible = la sortie de la précédente.
	private recordFeat(enc: Gpu, trash: Gpu[], taps: Gpu[], T: number): Gpu {
		const e = this.engine, d = this.drafter.manifest.config.d, F = this.drafter.featDim;
		const feat = e.storage(T * F * 4); trash.push(feat);
		this.drafter.targetLayers.forEach((L, j) => {
			for (let r = 0; r < T; r++) enc.copyBufferToBuffer(taps[L - 1], r * d * 4, feat, (r * F + j * d) * 4, d * 4);
		});
		return feat;
	}

	/** Une tranche de prompt aux positions pastLen.. : cible + injection dans le drafter. `last` : rend
	 *  le top-K de la dernière ligne (le premier jeton de la réponse se tire dessus). */
	async prefill(tokens: number[], pastLen: number, sessionId: string, last: boolean, recent: number[], penalty: number, K: number): Promise<SpecRow | null> {
		return this.guard(() => this.prefillInner(tokens, pastLen, sessionId, last, recent, penalty, K));
	}

	/** Une erreur en plein tour laisse le KV du drafter et l'état de conv dans un état inconnu : la
	 *  session est oubliée, le tour de chat suivant repartira d'un prefill complet (canContinue). */
	private async guard<R>(f: () => Promise<R>): Promise<R> {
		try {
			return await f();
		} catch (err) {
			if (this.pending) { this.engine.release(this.pending.trash); this.pending = null; }
			this.session = '';
			throw err;
		}
	}

	private async prefillInner(tokens: number[], pastLen: number, sessionId: string, last: boolean, recent: number[], penalty: number, K: number): Promise<SpecRow | null> {
		const t = this.target, dr = this.drafter, e = this.engine;
		const t0 = performance.now();
		if (pastLen === 0 || sessionId !== this.session) {
			// la cible se remet à zéro d'elle-même (prepare) ; un rembobinage en attente n'a plus d'objet
			if (this.pending) { e.release(this.pending.trash); this.pending = null; }
			dr.reset();
			this.session = sessionId;
		} else if (pastLen !== this.position) {
			throw new Error(`DSpark : prefill à ${pastLen}, la session est à ${this.position} (canContinue d'abord)`);
		}
		this.flush();
		const T = tokens.length;
		const embeds = await t.specPrepare(tokens, pastLen, sessionId);
		dr.reserve(pastLen + T + 1);
		const trash: Gpu[] = [];
		const enc = e.device.createCommandEncoder();
		const hook: VerifyHook = { taps: [], bcx: new Map(), snap: new Map(), normed: null };
		const normed = t.recordVerify(enc, trash, embeds, T, pastLen, hook);
		dr.recordInject(enc, trash, this.recordFeat(enc, trash, hook.taps, T), T, pastLen);
		let row: SpecRow | null = null;
		if (last) [row] = await t.readRows(enc, t.recordRowsTopK(enc, trash, normed, [T - 1], [recent], penalty, K), K);
		else e.device.queue.submit([enc.finish()]);
		e.release(trash);
		this.n = pastLen + T;
		this.stats.prefillMs += performance.now() - t0;
		return row;
	}

	/** Un tour à partir de l'ancre y (position n = lignes déjà vues) : rend les jetons acceptés (≥ 1),
	 *  le dernier étant le choix de la cible là où le brouillon a divergé (ou après le dernier). */
	async step(y: number, n: number, sessionId: string, o: StepOptions): Promise<number[]> {
		return this.guard(() => this.stepInner(y, n, sessionId, o));
	}

	private async stepInner(y: number, n: number, sessionId: string, o: StepOptions): Promise<number[]> {
		const t = this.target, dr = this.drafter, e = this.engine;
		const d = t.manifest.config.d, B = Math.max(1, Math.min(o.B, dr.blockSize || o.B));
		if (sessionId !== this.session || n !== this.position) throw new Error(`DSpark : position ${n} ≠ état de la session (${this.position})`);

		// ── 1. brouillon (+ rembobinage du tour d'avant) ──
		let t0 = performance.now();
		const anchorEmb = await t.embed([y], d);
		dr.reserve(n + B + 1);
		const dTrash: Gpu[] = [];
		let enc = e.device.createCommandEncoder();
		const prev = this.pending;
		if (prev) t.recordConvRewind(enc, dTrash, prev.hook, prev.A, prev.T);
		const drafts = await dr.readDrafts(enc, dr.recordDraft(enc, dTrash, y, anchorEmb, n, B));
		if (prev) e.release(prev.trash); // soumis : le rembobinage a lu ses bcx
		e.release(dTrash);
		this.pending = null;
		this.stats.draftMs += performance.now() - t0;

		// ── 2. vérification ──
		t0 = performance.now();
		const toks = [y, ...drafts], T = toks.length;
		const embeds = await t.specPrepare(toks, n, sessionId);
		const vTrash: Gpu[] = [];
		enc = e.device.createCommandEncoder();
		const hook: VerifyHook = { taps: [], bcx: new Map(), snap: new Map(), normed: null };
		const normed = t.recordVerify(enc, vTrash, embeds, T, n, hook);
		dr.recordInject(enc, vTrash, this.recordFeat(enc, vTrash, hook.taps, T), T, n);
		const recents = toks.map((_, i) => recentOf(o.penalty, o.window.concat(drafts.slice(0, i)), o.W));
		const rows = await t.readRows(enc, t.recordRowsTopK(enc, vTrash, normed, toks.map((_, i) => i), recents, o.penalty, o.K), o.K);
		this.stats.verifyMs += performance.now() - t0;

		// ── acceptation ──
		const accepted: number[] = [];
		for (let a = 0; a <= B; a++) {
			const z = o.pick(rows[a], a, drafts.slice(0, a));
			accepted.push(z);
			if (a === B || z !== drafts[a]) break;
		}
		this.stats.rounds++; this.stats.drafted += B; this.stats.accepted += accepted.length - 1;
		// lignes validées par défaut : y, d₁..d_a (= accepted.length) ; le dernier choix est l'ancre suivante
		this.pending = { hook, T, A: accepted.length, n0: n, trash: vTrash };
		this.n = n + T;
		return accepted;
	}

	/** L'appelant ne garde que les k premiers jetons du dernier tour (1 ≤ k ≤ rendus) : la cible
	 *  n'aura vu que y et les k-1 premiers d'entre eux. */
	keep(k: number): void {
		if (!this.pending) return;
		this.pending.A = Math.max(0, Math.min(k, this.pending.A));
	}

	/** Lignes vues par la cible une fois le dernier tour rembobiné. */
	get position(): number { return this.pending ? this.pending.n0 + this.pending.A : this.n; }

	/** Soumet le rembobinage en attente : la session est alors reprenable telle quelle. */
	finish(): void { this.flush(); }

	private flush(): void {
		const p = this.pending;
		if (!p) return;
		const e = this.engine;
		const enc = e.device.createCommandEncoder();
		const tr: Gpu[] = [];
		this.target.recordConvRewind(enc, tr, p.hook, p.A, p.T);
		e.device.queue.submit([enc.finish()]);
		e.release(p.trash); e.release(tr);
		this.n = p.n0 + p.A;
		this.pending = null;
	}

	unload(): void {
		if (this.pending) { this.engine.release(this.pending.trash); this.pending = null; }
		this.drafter.unload();
	}

	/** Banc (scripts/dspark-bench.mjs) : prefill complet puis tours jusqu'à un arrêt. */
	async generate(prompt: number[], maxNew: number, stops: number[], sessionId: string, o: SpecOptions,
		onTokens?: (toks: number[]) => boolean | void): Promise<{ tokens: number[]; stats: SpecStats }> {
		const penalty = o.penalty ?? 1, W = o.recentWindow ?? 64;
		Object.assign(this.stats, { rounds: 0, drafted: 0, accepted: 0, draftMs: 0, verifyMs: 0, prefillMs: 0 });
		const out: number[] = [];
		const history = [...prompt];
		const CH = o.prefillChunk ?? 256;
		let row: SpecRow | null = null;
		for (let off = 0; off < prompt.length; off += CH) {
			const last = off + CH >= prompt.length;
			row = await this.prefill(prompt.slice(off, off + CH), off, sessionId, last, last ? recentOf(penalty, history, W) : [], penalty, o.K);
		}
		let y = o.pick(row!, history);
		out.push(y); history.push(y);
		if (stops.includes(y) || onTokens?.([y]) === false) return { tokens: out, stats: { ...this.stats } };
		let n = prompt.length;
		while (out.length < maxNew) {
			const accepted = await this.step(y, n, sessionId, { B: o.nMax, K: o.K, penalty, window: history.slice(-W), W, pick: (r, _i, prefix) => o.pick(r, history.concat(prefix)) });
			let kept = 0, stop = false;
			const fresh: number[] = [];
			for (const z of accepted) {
				kept++; fresh.push(z); out.push(z); history.push(z);
				if (stops.includes(z) || out.length >= maxNew) { stop = true; break; }
			}
			this.keep(kept);
			n += kept;
			y = out[out.length - 1];
			if (onTokens?.(fresh) === false) stop = true;
			if (stop) break;
		}
		this.finish();
		return { tokens: out, stats: { ...this.stats } };
	}
}
