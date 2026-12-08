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

export class DsparkSpec {
	constructor(private readonly target: Lfm3Model, private readonly drafter: DsparkDrafter, private readonly engine: WebGpuEngine) {}

	// feat [T, featDim] : pour chaque ligne, l'ENTRÉE de chaque couche cible = la sortie de la précédente.
	private recordFeat(enc: Gpu, trash: Gpu[], taps: Gpu[], T: number): Gpu {
		const e = this.engine, d = this.drafter.manifest.config.d, F = this.drafter.featDim;
		const feat = e.storage(T * F * 4); trash.push(feat);
		this.drafter.targetLayers.forEach((L, j) => {
			for (let r = 0; r < T; r++) enc.copyBufferToBuffer(taps[L - 1], r * d * 4, feat, (r * F + j * d) * 4, d * 4);
		});
		return feat;
	}

	async generate(prompt: number[], maxNew: number, stops: number[], sessionId: string, o: SpecOptions,
		onTokens?: (toks: number[]) => boolean | void): Promise<{ tokens: number[]; stats: SpecStats }> {
		const t = this.target, dr = this.drafter, e = this.engine;
		const d = t.manifest.config.d, B = Math.max(1, Math.min(o.nMax, dr.blockSize || o.nMax));
		const penalty = o.penalty ?? 1, win = o.recentWindow ?? 64;
		const stats: SpecStats = { rounds: 0, drafted: 0, accepted: 0, draftMs: 0, verifyMs: 0, prefillMs: 0 };
		const out: number[] = [];
		const history = [...prompt];
		// identifiants UNIQUES (comme generateResident) : un doublon pénaliserait deux fois le même logit
		const recentOf = (h: number[]) => (penalty !== 1 ? [...new Set(h.slice(-win))] : []);
		dr.reset();

		// ── Prefill : la cible par tranches, chaque tranche injectée dans le drafter ──
		let t0 = performance.now();
		const CH = o.prefillChunk ?? 256;
		let first = 0;
		for (let off = 0; off < prompt.length; off += CH) {
			const toks = prompt.slice(off, off + CH), T = toks.length;
			const embeds = await t.specPrepare(toks, off, sessionId);
			dr.reserve(off + T + B + 1);
			const trash: Gpu[] = [];
			const enc = e.device.createCommandEncoder();
			const hook: VerifyHook = { taps: [], bcx: new Map(), snap: new Map(), normed: null };
			const normed = t.recordVerify(enc, trash, embeds, T, off, hook);
			dr.recordInject(enc, trash, this.recordFeat(enc, trash, hook.taps, T), T, off);
			if (off + CH >= prompt.length) {
				const [r] = await t.readRows(enc, t.recordRowsTopK(enc, trash, normed, [T - 1], [recentOf(history)], penalty, o.K), o.K);
				first = o.pick(r, history);
			} else e.device.queue.submit([enc.finish()]);
			e.release(trash);
		}
		stats.prefillMs = performance.now() - t0;

		let y = first, n = prompt.length;
		out.push(y); history.push(y);
		if (stops.includes(y) || onTokens?.([y]) === false) return { tokens: out, stats };
		let rewind: { hook: VerifyHook; A: number; T: number; trash: Gpu[] } | null = null;

		while (out.length < maxNew) {
			// ── 1. brouillon (+ rembobinage du tour d'avant) ──
			t0 = performance.now();
			const anchorEmb = await t.embed([y], d);
			dr.reserve(n + B + 1);
			const dTrash: Gpu[] = [];
			let enc = e.device.createCommandEncoder();
			if (rewind) t.recordConvRewind(enc, dTrash, rewind.hook, rewind.A, rewind.T);
			const drafts = await dr.readDrafts(enc, dr.recordDraft(enc, dTrash, y, anchorEmb, n, B));
			if (rewind) e.release(rewind.trash); // soumis : le rembobinage a lu ses bcx
			e.release(dTrash);
			rewind = null;
			stats.draftMs += performance.now() - t0;

			// ── 2. vérification ──
			t0 = performance.now();
			const toks = [y, ...drafts], T = toks.length;
			const embeds = await t.specPrepare(toks, n, sessionId);
			const vTrash: Gpu[] = [];
			enc = e.device.createCommandEncoder();
			const hook: VerifyHook = { taps: [], bcx: new Map(), snap: new Map(), normed: null };
			const normed = t.recordVerify(enc, vTrash, embeds, T, n, hook);
			dr.recordInject(enc, vTrash, this.recordFeat(enc, vTrash, hook.taps, T), T, n);
			const recents = toks.map((_, i) => recentOf(history.concat(drafts.slice(0, i))));
			const rows = await t.readRows(enc, t.recordRowsTopK(enc, vTrash, normed, toks.map((_, i) => i), recents, penalty, o.K), o.K);
			stats.verifyMs += performance.now() - t0;

			// ── acceptation ──
			const accepted: number[] = [];
			let a = 0;
			for (; a <= B; a++) {
				const z = o.pick(rows[a], history.concat(accepted));
				accepted.push(z);
				if (a === B || z !== drafts[a]) break;
			}
			stats.rounds++; stats.drafted += B; stats.accepted += accepted.length - 1;
			// lignes de la cible désormais validées : y, d₁..d_a (a + 1) ; le dernier choix est l'ancre suivante
			const A = accepted.length;
			rewind = { hook, A, T, trash: vTrash };
			n += A;
			let stop = false;
			const fresh: number[] = [];
			for (const z of accepted) {
				fresh.push(z); out.push(z); history.push(z);
				if (stops.includes(z) || out.length >= maxNew) { stop = true; break; }
			}
			y = accepted[accepted.length - 1];
			if (onTokens?.(fresh) === false) stop = true;
			if (stop) break;
		}
		if (rewind) {
			// La session reste reprenable : on rembobine aussi le dernier tour.
			const enc = e.device.createCommandEncoder();
			const tr: Gpu[] = [];
			t.recordConvRewind(enc, tr, rewind.hook, rewind.A, rewind.T);
			e.device.queue.submit([enc.finish()]);
			e.release(rewind.trash); e.release(tr);
		}
		return { tokens: out, stats };
	}
}
