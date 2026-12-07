// selfValidate — les briques d'une couche : normes, activations, RoPE, attention, couche complète.
// Sections appelées DANS L'ORDRE par ../selfValidate.ts ; `false` = échec bloquant déjà consigné par
// kit.fail (le corps de chaque section est celui de l'ancienne fonction unique, déplacé tel quel).

import { rmsnormCpu, mropeCpu, ropeInterleavedCpu, ropeFactorsCpu, ropeCpu, attentionCpu, geluTanh, layerForwardCpu } from '../cpuRef';
import type { WebGpuEngine, LayerCfg, LayerWeights } from '../kernels';
import { WG, MAX_WG_DIM } from '../limits';
import type { Kit } from './kit';

type GPUAny = any;

// RMSNorm, SwiGLU, GeGLU, add, dispatch 1-D au-delà de 65 535 workgroups.
export async function checkElementwise(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, close, rand } = kit;
	// rmsnorm 2 rows, dim 8
	const rows = 2, dim = 8;
	const X = rand(rows * dim), W = rand(dim);
	const refRN = new Float32Array(rows * dim);
	for (let r = 0; r < rows; r++) {
		let ss = 0;
		for (let i = 0; i < dim; i++) ss += X[r * dim + i] ** 2;
		const inv = 1 / Math.sqrt(ss / dim + 1e-5);
		for (let i = 0; i < dim; i++) refRN[r * dim + i] = X[r * dim + i] * inv * W[i];
	}
	if (!close(await eng.rmsnorm(X, W, rows, dim), refRN)) return fail('rmsnorm');
	// RMSNorm with Gemma's (1+w) gain convention.
	if (!close(await eng.rmsnorm(X, W, rows, dim, 1e-5, true), rmsnormCpu(X, W, rows, dim, 1e-5, true))) return fail('rmsnorm.onePlus');

	// swiglu + add over 16 elems
	const g = rand(16), u = rand(16);
	const refSG = g.map((v, i) => (v / (1 + Math.exp(-v))) * u[i]);
	if (!close(await eng.swiglu(g, u), refSG)) return fail('swiglu');
	// GeGLU (Gemma2 tanh-GELU gate).
	const refGG = g.map((v, i) => geluTanh(v) * u[i]);
	if (!close(await eng.geglu(g, u), refGG)) return fail('geglu');
	const refAdd = g.map((v, i) => v + u[i]);
	if (!close(await eng.add(g, u), refAdd)) return fail('add');

	// Large 1-D dispatch: a buffer just past one dimension's 65535-workgroup cap, forcing grid1D
	// into a 2-D workgroup grid. Gates the flat-index reconstruction the wide element-wise kernels
	// use — the fix for long prompts (where seq×ffn overflows a single dispatch dimension and the
	// whole submit was silently rejected → garbage logits). Only the boundary indices are probed
	// (comparing all ~4.2M would be wasteful); they're the ones the 2-D math must land on exactly.
	{
		const big = MAX_WG_DIM * WG + 257; // just over the single-dimension cap
		const a = new Float32Array(big);
		const b = new Float32Array(big);
		const probes = [0, 1, WG - 1, WG, MAX_WG_DIM * WG - 1, MAX_WG_DIM * WG, big - 1];
		for (const p of probes) { a[p] = (p % 7) - 3; b[p] = (p % 5) - 2; }
		const out = await eng.add(a, b);
		let ok = out.length === big;
		for (const p of probes) if (Math.abs(out[p] - (a[p] + b[p])) > 1e-5) ok = false;
		if (!ok) return fail('grid1D.add(2D)');
	}
	return true;
}

// RoPE : NEOX, à facteurs, paires adjacentes, M-RoPE.
export async function checkRope(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, rand, closeRel } = kit;
	// RoPE: 1 token, 2 heads, headDim 4, pastLen 1 (so positions = 1).
	{
		const nHeads = 2, headDim = 4, rows = 1 * nHeads, pastLen = 1, base = 10000;
		const xr = rand(rows * headDim);
		if (!closeRel(await eng.rope(xr, rows, headDim, nHeads, pastLen, base), ropeCpu(xr, rows, headDim, nHeads, pastLen, base))) return fail('rope');
	}

	// RoPE à facteurs (llama3/YaRN/LongRoPE) : ff=1 partout ≡ rope standard, puis facteurs
	// distincts vs référence CPU (formes réelles Llama 3.2 1B : headDim 64, base 500000).
	{
		const nHeads = 2, headDim = 64, rows = 3 * nHeads, pastLen = 7, base = 500000;
		const xr = rand(rows * headDim);
		const ones = new Float32Array(headDim / 2).fill(1);
		if (!closeRel(await eng.ropeFactors(xr, ones, rows, headDim, nHeads, pastLen, base), ropeCpu(xr, rows, headDim, nHeads, pastLen, base))) return fail('rope_factors.ones');
		const ff = Float32Array.from({ length: headDim / 2 }, (_, i) => 1 + (i % 5) * 0.7);
		if (!closeRel(await eng.ropeFactors(xr, ff, rows, headDim, nHeads, pastLen, base), ropeFactorsCpu(xr, ff, rows, headDim, nHeads, pastLen, base))) return fail('rope_factors');
	}

	// RoPE à paires ADJACENTES (ggml NORM : llama, mistral, smollm3) — la convention qui manquait
	// et qui obligeait à réécrire les lignes de Q/K au chargement. Trois propriétés :
	//  (1) sortie = référence CPU interleaved, sur les formes réelles de Llama 3.2 1B (headDim 64,
	//      base 500000) ET une forme minuscule (headDim 4) où l'appariement se vérifie à la main ;
	//  (2) à la position 0, RoPE est l'IDENTITÉ dans les DEUX conventions (angles nuls) — invariant
	//      qui attrape une inversion d'indices sans dépendre d'une référence ;
	//  (3) une PERMUTATION des composantes relie les deux conventions : tourner en interleaved des
	//      données permutées donne le même résultat que tourner en rotate_half les données
	//      d'origine, puis permuter. C'est exactement ce que faisait la dé-permutation des poids,
	//      donc ce test prouve que le nouveau kernel remplace bien l'ancien contournement.
	{
		const nHeads = 2, headDim = 64, rows = 3 * nHeads, pastLen = 7, base = 500000;
		const xr = rand(rows * headDim);
		if (!closeRel(await eng.rope(xr, rows, headDim, nHeads, pastLen, base, true), ropeInterleavedCpu(xr, rows, headDim, nHeads, pastLen, base))) return fail('rope.interleaved');
		const small = rand(2 * 4);
		if (!closeRel(await eng.rope(small, 2, 4, 2, 3, 10000, true), ropeInterleavedCpu(small, 2, 4, 2, 3, 10000))) return fail('rope.interleaved.hd4');
		// (2) position 0 : identité dans les deux conventions.
		const z = rand(rows * headDim);
		if (!closeRel(await eng.rope(z, rows, headDim, nHeads, 0, base, true), ropeInterleavedCpu(z, rows, headDim, nHeads, 0, base))) return fail('rope.interleaved.pos0');
		// (3) équivalence par permutation des composantes (i, i+half) ↔ (2i, 2i+1).
		const half = headDim / 2;
		const perm = new Float32Array(rows * headDim);
		for (let r = 0; r < rows; r++) for (let i = 0; i < half; i++) {
			perm[r * headDim + 2 * i] = xr[r * headDim + i];
			perm[r * headDim + 2 * i + 1] = xr[r * headDim + i + half];
		}
		const gotInter = await eng.rope(perm, rows, headDim, nHeads, pastLen, base, true);
		const gotHalf = await eng.rope(xr, rows, headDim, nHeads, pastLen, base, false);
		const halfPermuted = new Float32Array(rows * headDim);
		for (let r = 0; r < rows; r++) for (let i = 0; i < half; i++) {
			halfPermuted[r * headDim + 2 * i] = gotHalf[r * headDim + i];
			halfPermuted[r * headDim + 2 * i + 1] = gotHalf[r * headDim + i + half];
		}
		if (!closeRel(gotInter, halfPermuted)) return fail('rope.interleaved.equivalence');
		// Et la variante à facteurs partage le même appariement.
		const ff = Float32Array.from({ length: half }, (_, i) => 1 + (i % 5) * 0.7);
		if (!closeRel(await eng.ropeFactors(xr, ff, rows, headDim, nHeads, pastLen, base, true), ropeInterleavedCpu(xr, rows, headDim, nHeads, pastLen, base, ff))) return fail('rope_factors.interleaved');
	}

	// M-RoPE (qwen2vl) — gate NON BLOQUANT (le kernel n'est dispatché que pour l'arch qwen2vl :
	// un échec coupe la vision via mropeOk=false, jamais le chat texte). Deux propriétés :
	// (1) positions dégénérées t=h=w=pos ⇒ IDENTIQUE au RoPE 1D (l'invariant clé du gating) ;
	// (2) positions 3D distinctes vs référence CPU, aux tailles réelles 2B (headDim 128, [16,24,24]).
	{
		const nHeads = 2, headDim = 128, sections = [16, 24, 24], base = 1000000;
		const seq = 3, rows = seq * nHeads, pastLen = 5;
		const xr = rand(rows * headDim);
		const degenerate = new Uint32Array(seq * 3);
		for (let t = 0; t < seq; t++) { const p = pastLen + t; degenerate.set([p, p, p], t * 3); }
		const distinct = new Uint32Array([5, 5, 5, 5, 6, 9, 5, 7, 5]);
		const ok1 = closeRel(await eng.ropeMrope(xr, degenerate, rows, headDim, nHeads, sections, base), ropeCpu(xr, rows, headDim, nHeads, pastLen, base));
		const ok2 = closeRel(await eng.ropeMrope(xr, distinct, rows, headDim, nHeads, sections, base), mropeCpu(xr, distinct, rows, headDim, nHeads, sections, base));
		if (!ok1 || !ok2) {
			eng.mropeOk = false;
			console.error(`[selfValidate] rope_mrope KO sur ce GPU (${!ok1 ? 'dégénéré≠rope' : 'positions 3D'}). Vision désactivée, chat texte intact.`);
		}
	}
	return true;
}

// attention KV + GQA, décodage, prefill.
export async function checkAttention(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, rand, closeRel } = kit;
	// Attention with KV cache + GQA: 2 new tokens, 4 q-heads / 2 kv-heads, headDim 4, pastLen 2.
	{
		const nTokens = 2, nHeads = 4, nKvHeads = 2, headDim = 4, pastLen = 2, kvLen = pastLen + nTokens;
		const q = rand(nTokens * nHeads * headDim);
		const k = rand(kvLen * nKvHeads * headDim);
		const v = rand(kvLen * nKvHeads * headDim);
		if (!closeRel(await eng.attention(q, k, v, nTokens, nHeads, nKvHeads, headDim, pastLen), attentionCpu(q, k, v, nTokens, nHeads, nKvHeads, headDim, pastLen))) return fail('attention');
		// Gemma2 attention: custom scale + tanh logit softcap.
		const sc = 0.3, cap = 5.0;
		if (!closeRel(
			await eng.attention(q, k, v, nTokens, nHeads, nKvHeads, headDim, pastLen, sc, cap),
			attentionCpu(q, k, v, nTokens, nHeads, nKvHeads, headDim, pastLen, sc, cap)
		)) return fail('attention.softcap');
		// Sliding window (Gemma 3) : sur une forme plus longue, chaque fenêtre testée contre la
		// réf CPU — dont window ≥ contexte (doit redonner EXACTEMENT l'attention pleine) et
		// window = 1 (chaque requête ne voit qu'elle-même). Les deux familles de kernels sont
		// couvertes : `attention` (prefill, thread par tête) et `attention_decode` (workgroup).
		{
			const nT = 3, nH = 2, nKv = 1, hd = 4, past = 9, kvL = past + nT;
			const qw = rand(nT * nH * hd), kw = rand(kvL * nKv * hd), vw = rand(kvL * nKv * hd);
			for (const win of [1, 4, 8, 64]) {
				if (!closeRel(
					await eng.attention(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
					attentionCpu(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
				)) return fail(`attention.window(${win})`);
				if (!closeRel(
					await eng.attentionDecode(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
					attentionCpu(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
				)) return fail(`attention_decode.window(${win})`);
			}
		}

		// q8 KV cache: quantize K/V to int8 (+ per-(row,head) scale), run attention_q8kv, and check
		// it matches the trusted f32 attention over the SAME codes dequantized — gates quantize_kv
		// + attention_q8kv together (the int8-context path). Also bound the int8 round-trip error.
		{
			const kq = await eng.quantizeKvReadback(k, kvLen, nKvHeads, headDim);
			const vq = await eng.quantizeKvReadback(v, kvLen, nKvHeads, headDim);
			const got = await eng.attentionQ8Kv(q, kq.codes, kq.scales, vq.codes, vq.scales, nTokens, nHeads, nKvHeads, headDim, pastLen);
			const deq = (codes: Uint32Array, scales: Float32Array) => {
				const out = new Float32Array(kvLen * nKvHeads * headDim);
				for (let row = 0; row < kvLen; row++) for (let head = 0; head < nKvHeads; head++) {
					const s = scales[row * nKvHeads + head];
					for (let dd = 0; dd < headDim; dd++) {
						const e = row * nKvHeads * headDim + head * headDim + dd;
						const byte = (codes[e >> 2] >> ((e & 3) * 8)) & 0xff;
						out[e] = (byte < 128 ? byte : byte - 256) * s;
					}
				}
				return out;
			};
			const kDeq = deq(kq.codes, kq.scales), vDeq = deq(vq.codes, vq.scales);
			const ref = attentionCpu(q, kDeq, vDeq, nTokens, nHeads, nKvHeads, headDim, pastLen);
			if (!closeRel(got, ref, 5e-3)) return fail('attention.q8kv');
			let maxAbs = 0; for (let i = 0; i < k.length; i++) maxAbs = Math.max(maxAbs, Math.abs(kDeq[i] - k[i]));
			if (maxAbs > 0.05) return fail('quantize_kv.error');
		}
	}

	// Attention « décodage » (workgroup par (token, tête), softmax en ligne, tuiles de 64) —
	// le chemin chaud du chat. Gates NON BLOQUANTS (comme top_k) : un driver qui les rate
	// bascule attnDecodeOk=false → repli silencieux sur les kernels thread-par-tête, corrects
	// partout — jamais un modèle refusé pour ça. Formes : la forme RÉELLE Qwen 0.5B (14 têtes /
	// 2 KV = ratio GQA 7, headDim 64), en décodage pur (nT=1, contexte long) ET en prefill
	// multi-tokens avec pastLen (nT=10 — le chemin « préfixe KV réutilisé » qui a produit du
	// charabia sur mobile alors que les petits gates passaient) ; tuile partielle (pastLen non
	// multiple de 64) ; softcap Gemma2 ; headDim 128 ; variante q8 sur les MÊMES codes que le
	// kernel classique (validé contre le CPU juste au-dessus).
	{
		const failSoft = (stage: string): void => {
			eng.attnDecodeOk = false;
			console.error('[selfValidate] attention décodage HS sur ce GPU (étape :', stage, ') → repli kernels classiques (plus lents à contexte long, corrects)');
		};
		const decodeCases = [
			{ nT: 1, nH: 14, nKv: 2, hd: 64, past: 300 },
			{ nT: 10, nH: 14, nKv: 2, hd: 64, past: 173 },
		];
		for (const c of decodeCases) {
			if (!eng.attnDecodeOk) break;
			const kvLen = c.past + c.nT;
			const q = rand(c.nT * c.nH * c.hd);
			const k = rand(kvLen * c.nKv * c.hd);
			const v = rand(kvLen * c.nKv * c.hd);
			if (!closeRel(await eng.attentionDecode(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past),
				attentionCpu(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past))) { failSoft(`decode(nT=${c.nT})`); break; }
			const kq = await eng.quantizeKvReadback(k, kvLen, c.nKv, c.hd);
			const vq = await eng.quantizeKvReadback(v, kvLen, c.nKv, c.hd);
			const got = await eng.attentionQ8KvDecode(q, kq.codes, kq.scales, vq.codes, vq.scales, c.nT, c.nH, c.nKv, c.hd, c.past);
			const ref = await eng.attentionQ8Kv(q, kq.codes, kq.scales, vq.codes, vq.scales, c.nT, c.nH, c.nKv, c.hd, c.past);
			if (!closeRel(got, ref, 5e-3)) { failSoft(`decode.q8kv(nT=${c.nT})`); break; }
		}
		if (eng.attnDecodeOk) {
			const nT = 2, nH = 4, nKv = 2, hd = 8, past = 173;
			const q = rand(nT * nH * hd), k = rand((past + nT) * nKv * hd), v = rand((past + nT) * nKv * hd);
			if (!closeRel(await eng.attentionDecode(q, k, v, nT, nH, nKv, hd, past, 0.3, 5.0),
				attentionCpu(q, k, v, nT, nH, nKv, hd, past, 0.3, 5.0))) failSoft('decode.softcap');
		}
		if (eng.attnDecodeOk) {
			const nT = 1, nH = 2, nKv = 1, hd = 128, past = 70;
			const q = rand(nT * nH * hd), k = rand((past + nT) * nKv * hd), v = rand((past + nT) * nKv * hd);
			if (!closeRel(await eng.attentionDecode(q, k, v, nT, nH, nKv, hd, past),
				attentionCpu(q, k, v, nT, nH, nKv, hd, past))) failSoft('decode.hd128');
		}
	}

	// Attention « prefill » (workgroup par tuile de 4 requêtes, K/V amortis sur la tuile) — l'autre
	// chemin chaud : la première réponse de chaque conversation. Gate NON BLOQUANT (motif
	// attnDecodeOk) : un driver qui le rate repasse sur `attention`, plus lent, correct partout.
	// Le risque propre à ce kernel est le TUILAGE, pas la math : une tuile mêle 4 requêtes qui
	// n'ont ni la même borne causale ni la même fenêtre, et la dernière tuile est partielle. Les
	// cas ci-dessous visent exactement ça — nTokens non multiple de 4 (37, 13, 9, 6, 5), tuile à
	// une seule rangée vivante (nT=1, le cas où attnDecodeOk=false renvoie le décodage ici),
	// multiple exact (nT=4), préfixe KV réutilisé (pastLen non multiple de 64), fenêtre glissante
	// à cheval sur une tuile, softcap Gemma2 et headDim 128.
	{
		const failSoft = (stage: string): void => {
			eng.attnPrefillOk = false;
			console.error('[selfValidate] attention prefill tuilée HS sur ce GPU (étape :', stage, ') → repli kernel classique (plus lent en prefill, correct)');
		};
		const cases = [
			{ nT: 37, nH: 14, nKv: 2, hd: 64, past: 0, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 13, nH: 14, nKv: 2, hd: 64, past: 173, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 1, nH: 14, nKv: 2, hd: 64, past: 300, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 4, nH: 4, nKv: 2, hd: 32, past: 7, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 5, nH: 4, nKv: 2, hd: 32, past: 0, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 9, nH: 2, nKv: 1, hd: 128, past: 70, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 6, nH: 4, nKv: 2, hd: 8, past: 17, sc: 0.3 as number | undefined, cap: 5.0, win: 0 },
		];
		for (const c of cases) {
			const kvLen = c.past + c.nT;
			const q = rand(c.nT * c.nH * c.hd);
			const k = rand(kvLen * c.nKv * c.hd);
			const v = rand(kvLen * c.nKv * c.hd);
			if (!closeRel(
				await eng.attentionPrefill(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past, c.sc, c.cap, c.win),
				attentionCpu(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past, c.sc, c.cap, c.win),
			)) { failSoft(`prefill(nT=${c.nT},hd=${c.hd},past=${c.past}${c.cap > 0 ? ',softcap' : ''})`); break; }
		}
		// Fenêtre glissante : le cas où les 4 rangées d'une tuile divergent le plus — chacune a son
		// jStart. window ≥ contexte doit redonner l'attention pleine, window = 1 chaque requête
		// seule avec elle-même. nT=10 → deux tuiles pleines + une partielle.
		if (eng.attnPrefillOk) {
			const nT = 10, nH = 2, nKv = 1, hd = 4, past = 9, kvL = past + nT;
			const qw = rand(nT * nH * hd), kw = rand(kvL * nKv * hd), vw = rand(kvL * nKv * hd);
			for (const win of [1, 4, 8, 64]) {
				if (!closeRel(
					await eng.attentionPrefill(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
					attentionCpu(qw, kw, vw, nT, nH, nKv, hd, past, undefined, 0, win),
				)) { failSoft(`prefill.window(${win})`); break; }
			}
		}
		// Variante int8 (contextes longs) : comparée au kernel q8 thread-par-tête sur LES MÊMES
		// codes — pas au CPU f32. C'est la seule comparaison qui isole le tuilage : opposer un
		// kernel q8 à une référence f32 mesurerait surtout l'erreur de quantification, déjà
		// bornée au gate `attention.q8kv` plus haut. Même découpe de cas (tuile partielle,
		// préfixe réutilisé, fenêtre à cheval).
		const casQ8 = [
			{ nT: 37, nH: 14, nKv: 2, hd: 64, past: 0, win: 0 },
			{ nT: 13, nH: 14, nKv: 2, hd: 64, past: 173, win: 0 },
			{ nT: 10, nH: 2, nKv: 1, hd: 8, past: 9, win: 4 },
		];
		for (const c of casQ8) {
			if (!eng.attnPrefillOk) break;
			const kvLen = c.past + c.nT;
			const q = rand(c.nT * c.nH * c.hd);
			const k = rand(kvLen * c.nKv * c.hd);
			const v = rand(kvLen * c.nKv * c.hd);
			const kq = await eng.quantizeKvReadback(k, kvLen, c.nKv, c.hd);
			const vq = await eng.quantizeKvReadback(v, kvLen, c.nKv, c.hd);
			const got = await eng.attentionQ8KvPrefill(q, kq.codes, kq.scales, vq.codes, vq.scales, c.nT, c.nH, c.nKv, c.hd, c.past, undefined, 0, c.win);
			const ref = await eng.attentionQ8Kv(q, kq.codes, kq.scales, vq.codes, vq.scales, c.nT, c.nH, c.nKv, c.hd, c.past, undefined, 0, c.win);
			if (!closeRel(got, ref, 5e-3)) { failSoft(`prefill.q8kv(nT=${c.nT},win=${c.win})`); break; }
		}
	}
	return true;
}

// RMSNorm parallèle par ligne (gate non bloquant).
export async function checkRmsnormVec(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand, closeRel } = kit;
	// RMSNorm PARALLÈLE par ligne (rmsnorm_vec) : gate NON BLOQUANT — un GPU qui la compile mal
	// bascule rmsVecOk=false → repli sur le kernel une-ligne-par-thread, correct partout.
	// Formes choisies pour exercer ce qui casse : la ligne UNIQUE du décodage (rows=1, le cas
	// chaud), une dimension NON multiple des 256 threads (donc une foulée qui retombe au milieu
	// et une réduction sur des cases partiellement nulles), une dimension PLUS PETITE que le
	// workgroup (qNorm : headDim 64 < 256 threads, la majorité des threads n'entre jamais dans la
	// boucle), plusieurs lignes à la fois (qNorm/kNorm en prefill), et la convention (1+w) de
	// Gemma. Référence : le kernel `rmsnorm` déjà validé contre le CPU plus haut.
	{
		const failSoft = (stage: string): void => {
			eng.rmsVecOk = false;
			console.error('[selfValidate] RMSNorm parallèle HS sur ce GPU (étape :', stage, ') → repli kernel une-ligne-par-thread (correct, plus lent en décodage)');
		};
		const cases = [
			{ rows: 1, dim: 1024, onePlus: false },   // décodage, dimension pleine
			{ rows: 1, dim: 1536, onePlus: false },   // dim non multiple de 256 (6 tours + reste)
			{ rows: 1, dim: 100, onePlus: false },    // dim < workgroup : 156 threads inactifs
			{ rows: 14, dim: 64, onePlus: false },    // qNorm en décodage (nHeads lignes, headDim)
			{ rows: 37, dim: 2048, onePlus: false },  // plusieurs lignes, dim pleine
			{ rows: 3, dim: 128, onePlus: true },     // convention Gemma (1 + w)
		];
		for (const c of cases) {
			const x = rand(c.rows * c.dim), w = rand(c.dim);
			const got = await eng.rmsnormVec(x, w, c.rows, c.dim, 1e-6, c.onePlus);
			const ref = await eng.rmsnorm(x, w, c.rows, c.dim, 1e-6, c.onePlus);
			// Tolérance RELATIVE : la réduction en arbre ne somme pas dans le même ordre que la
			// boucle séquentielle — les deux sont justes, leurs derniers bits diffèrent.
			if (!closeRel(got, ref, 5e-3)) { failSoft(`rmsnorm_vec(${c.rows}×${c.dim}${c.onePlus ? ',1+w' : ''})`); break; }
		}
	}
	return true;
}

// couche complète, formes Qwen2 / Gemma2 / Qwen3.
export async function checkLayerForward(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, rand, closeRel } = kit;
	// Full transformer-layer forward (prefill) in a Qwen2-shaped config: GQA (4 q / 2 kv
	// heads), q/k/v biases, RoPE base 10000, eps 1e-6 — the gate for a real swarm contribution.
	{
		const seq = 3, nHeads = 4, nKvHeads = 2, headDim = 4, d = nHeads * headDim, kvDim = nKvHeads * headDim, ffn = 16;
		const cfg: LayerCfg = { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta: 10000, eps: 1e-6 };
		const w: LayerWeights = {
			attnNorm: rand(d), wq: rand(d * d), wk: rand(d * kvDim), wv: rand(d * kvDim), wo: rand(d * d),
			bq: rand(d), bk: rand(kvDim), bv: rand(kvDim),
			ffnNorm: rand(d), wgate: rand(d * ffn), wup: rand(d * ffn), wdown: rand(ffn * d)
		};
		const x = rand(seq * d);
		if (!closeRel(await eng.layerForward(x, cfg, w), layerForwardCpu(x, cfg, w), 5e-3)) return fail('layerForward');
	}

	// Gemma2-shaped layer forward: custom attn scale + logit softcap, GELU gate, (1+w) RMSNorm,
	// the sandwich post-attn / post-ffn norms, AND a head dim where nHeads·headDim ≠ d (Gemma2's
	// key_length differs from d/nHeads) — exercises the qDim generalization. Validates the whole
	// arch-portability path against the independent CPU reference.
	{
		const seq = 3, nHeads = 4, nKvHeads = 2, headDim = 4, qDim = nHeads * headDim, d = 12, kvDim = nKvHeads * headDim, ffn = 16;
		const cfg: LayerCfg = {
			seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta: 10000, eps: 1e-6,
			attnScale: 1 / Math.sqrt(headDim), attnLogitSoftcap: 5.0, act: 'gelu', rmsGainOnePlus: true,
		};
		const w: LayerWeights = {
			attnNorm: rand(d), wq: rand(d * qDim), wk: rand(d * kvDim), wv: rand(d * kvDim), wo: rand(qDim * d),
			ffnNorm: rand(d), wgate: rand(d * ffn), wup: rand(d * ffn), wdown: rand(ffn * d),
			postAttnNorm: rand(d), postFfnNorm: rand(d),
		};
		const x = rand(seq * d);
		if (!closeRel(await eng.layerForward(x, cfg, w), layerForwardCpu(x, cfg, w), 5e-3)) return fail('layerForward.gemma2');
	}

	// Qwen3-shaped layer forward: QK-Norm (per-head RMSNorm on q/k before RoPE), NO q/k/v biases,
	// and nHeads·headDim ≠ d (Qwen3-4B: d=2560, 32 têtes × headDim 128 → qDim 4096).
	{
		const seq = 3, nHeads = 4, nKvHeads = 2, headDim = 4, qDim = nHeads * headDim, d = 12, kvDim = nKvHeads * headDim, ffn = 16;
		const cfg: LayerCfg = { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta: 1000000, eps: 1e-6 };
		const w: LayerWeights = {
			attnNorm: rand(d), wq: rand(d * qDim), wk: rand(d * kvDim), wv: rand(d * kvDim), wo: rand(qDim * d),
			ffnNorm: rand(d), wgate: rand(d * ffn), wup: rand(d * ffn), wdown: rand(ffn * d),
			qNorm: rand(headDim), kNorm: rand(headDim),
		};
		const x = rand(seq * d);
		if (!closeRel(await eng.layerForward(x, cfg, w), layerForwardCpu(x, cfg, w), 5e-3)) return fail('layerForward.qwen3');
	}
	return true;
}

// Split-K du décodage (ROADMAP § 34.7) — gate NON BLOQUANT : un échec pose attnSplitOk=false et le
// moteur garde les kernels d'un seul tenant (plus lents à contexte long, corrects). Passe par le VRAI
// point d'entrée (recAttention / recAttentionQ8) et vérifie d'abord que le plan découpe : sans ça, une
// forme sous le seuil validerait l'ancien chemin sans le dire. Les échelles sont choisies pour un
// softmax PIQUÉ (une recombinaison fausse — poids e^(m_s − M) oubliés — y donne des écarts d'ordre 1 ;
// sur un softmax plat elle passerait sous la tolérance). Formes : Qwen3 0.6B réelle (16/8, 128) à 700
// de contexte, dernière tranche partielle ; Qwen 0.5B (14/2, 64) ; vérification spéculative (nT = 7) ;
// fenêtre glissante + softcap (tranches vides pour les premiers tokens) ; 128 (token, tête) à 2 500 de
// contexte (tranches élargies au-delà du plafond) ; têtes larges 256/512 ; cache int8 contre
// attention_q8kv (validé contre le CPU dans checkAttention). Appelé juste après checkAttention : les
// sections suivantes (forward de couche, archis) passent ensuite par le split-K VALIDÉ.
export async function checkAttentionSplit(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	if (!eng.attnSplitOk) return true;
	const { rand, closeRel } = kit;
	const G = globalThis as any;
	const up = (a: Float32Array | Uint32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
	const runRec = async (outLen: number, record: (enc: GPUAny, trash: GPUAny[]) => GPUAny): Promise<Float32Array> => {
		const trash: GPUAny[] = [];
		const enc = eng.device.createCommandEncoder();
		const out = record(enc, trash);
		const read = eng.device.createBuffer({ size: outLen * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, outLen * 4);
		eng.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const r = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		eng.release(trash);
		return r;
	};
	let bad: string | null = null;
	try {
		for (const c of [
			{ nT: 1, nH: 16, nKv: 8, hd: 128, past: 700, sc: undefined as number | undefined, cap: 0, win: 0 },
			{ nT: 1, nH: 16, nKv: 8, hd: 128, past: 700, sc: 0.5, cap: 0, win: 0 },
			{ nT: 1, nH: 14, nKv: 2, hd: 64, past: 300, sc: 1.0, cap: 0, win: 0 },
			{ nT: 7, nH: 16, nKv: 8, hd: 128, past: 400, sc: 0.5, cap: 0, win: 0 },
			{ nT: 3, nH: 4, nKv: 2, hd: 64, past: 600, sc: 0.3, cap: 5.0, win: 256 },
			{ nT: 8, nH: 16, nKv: 2, hd: 32, past: 2500, sc: 1.0, cap: 0, win: 0 },
			{ nT: 1, nH: 8, nKv: 2, hd: 256, past: 700, sc: 0.25, cap: 0, win: 512 },
			{ nT: 1, nH: 8, nKv: 2, hd: 512, past: 300, sc: 0.2, cap: 0, win: 0 },
			{ nT: 4, nH: 16, nKv: 4, hd: 256, past: 200, sc: 0.25, cap: 0, win: 0 },
		]) {
			const kvLen = c.past + c.nT;
			const tag = `nT=${c.nT} têtes=${c.nH}/${c.nKv} hd=${c.hd} contexte=${kvLen}${c.win ? ` fenêtre=${c.win}` : ''}`;
			if (!eng.attnSplitPlan(c.nT, c.nH, c.hd, kvLen, c.win)) { bad = `plan absent (${tag})`; break; }
			const q = rand(c.nT * c.nH * c.hd), k = rand(kvLen * c.nKv * c.hd), v = rand(kvLen * c.nKv * c.hd);
			const qb = up(q), kb = up(k), vb = up(v);
			const got = await runRec(c.nT * c.nH * c.hd, (enc, trash) => eng.recAttention(enc, trash, qb, kb, vb, c.nT, c.nH, c.nKv, c.hd, kvLen, c.past, c.sc, c.cap, c.win));
			eng.release([qb, kb, vb]);
			if (!closeRel(got, attentionCpu(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past, c.sc, c.cap, c.win), 1e-3)) { bad = tag; break; }
		}
		if (!bad) for (const c of [
			{ nT: 1, nH: 16, nKv: 8, hd: 128, past: 700, win: 0 },
			{ nT: 5, nH: 14, nKv: 2, hd: 64, past: 300, win: 128 },
		]) {
			const kvLen = c.past + c.nT;
			const tag = `int8 nT=${c.nT} hd=${c.hd} contexte=${kvLen}${c.win ? ` fenêtre=${c.win}` : ''}`;
			if (!eng.attnSplitPlan(c.nT, c.nH, c.hd, kvLen, c.win)) { bad = `plan absent (${tag})`; break; }
			const q = rand(c.nT * c.nH * c.hd), k = rand(kvLen * c.nKv * c.hd), v = rand(kvLen * c.nKv * c.hd);
			for (let i = 0; i < q.length; i++) q[i] *= 4; // softmax piqué (échelle par défaut 1/√hd)
			const kq = await eng.quantizeKvReadback(k, kvLen, c.nKv, c.hd);
			const vq = await eng.quantizeKvReadback(v, kvLen, c.nKv, c.hd);
			const bufs = [up(q), up(kq.codes), up(kq.scales), up(vq.codes), up(vq.scales)];
			const got = await runRec(c.nT * c.nH * c.hd, (enc, trash) => eng.recAttentionQ8(enc, trash, bufs[0], bufs[1], bufs[2], bufs[3], bufs[4], c.nT, c.nH, c.nKv, c.hd, kvLen, c.past, undefined, 0, c.win));
			eng.release(bufs);
			const ref = await eng.attentionQ8Kv(q, kq.codes, kq.scales, vq.codes, vq.scales, c.nT, c.nH, c.nKv, c.hd, c.past, undefined, 0, c.win);
			if (!closeRel(got, ref, 1e-3)) { bad = tag; break; }
		}
	} catch (e) { bad = String(e); }
	if (bad) { eng.attnSplitOk = false; console.error(`[selfValidate] attention de décodage découpée (split-K) KO (${bad}) : repli sur un workgroup par tête.`); }
	else console.log('[selfValidate] attention split-K OK (f32, int8, têtes 64-512, fenêtre, softcap, nT ≤ 8, tranches élargies)');
	return true;
}

// attention large, formes réelles Gemma 4 (gate non bloquant).
export async function checkAttentionWide(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
	// Attention large (non bloquant) : formes réelles Gemma 4 (256 fenêtré, 512 plein, GQA 8/2,
	// échelle 1), Qwen 3.5 (256, GQA 16/4) et un softcap, en décodage (nT = 1) et en prefill, avec
	// plus de 64 positions pour traverser plusieurs tuiles du softmax en ligne. Échec → repli sur
	// `attention`, jamais d'erreur à l'écran.
	// Split-K coupé le temps de ce test : ses formes de décodage (contexte 701, 131…) passeraient
	// sinon par attention_wide_split, et attention_wide — le repli — ne serait plus vérifié du tout.
	const split = eng.attnSplitOk;
	eng.attnSplitOk = false;
	try {
		if (eng.attnWideOk) {
			const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= 1e-3 * (1 + Math.abs(y[i])));
			const G = globalThis as any;
			const up = (a: Float32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
			let bad: string | null = null;
			try {
				for (const c of [
					{ hd: 256, nH: 8, nKv: 2, win: 512, nT: 1, past: 700, sc: 1.0, cap: 0 },
					{ hd: 512, nH: 8, nKv: 2, win: 0, nT: 1, past: 130, sc: 1.0, cap: 0 },
					{ hd: 512, nH: 8, nKv: 2, win: 0, nT: 5, past: 70, sc: 1.0, cap: 0 },
					{ hd: 256, nH: 8, nKv: 2, win: 40, nT: 7, past: 90, sc: 1.0, cap: 0 },
					{ hd: 256, nH: 16, nKv: 4, win: 0, nT: 3, past: 66, sc: 1 / 16, cap: 0 },
					{ hd: 256, nH: 4, nKv: 1, win: 0, nT: 2, past: 10, sc: 1 / 16, cap: 5.0 },
				]) {
					const kvLen = c.past + c.nT;
					const q = rand(c.nT * c.nH * c.hd), k = rand(kvLen * c.nKv * c.hd), v = rand(kvLen * c.nKv * c.hd);
					const qb = up(q), kb = up(k), vb = up(v);
					const trash: GPUAny[] = [];
					const enc = eng.device.createCommandEncoder();
					const out = eng.recAttention(enc, trash, qb, kb, vb, c.nT, c.nH, c.nKv, c.hd, kvLen, c.past, c.sc, c.cap, c.win);
					const n = c.nT * c.nH * c.hd;
					const read = eng.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
					enc.copyBufferToBuffer(out, 0, read, 0, n * 4);
					eng.device.queue.submit([enc.finish()]);
					await read.mapAsync(G.GPUMapMode.READ);
					const got = new Float32Array(read.getMappedRange().slice(0));
					read.unmap(); read.destroy();
					eng.release([...trash, qb, kb, vb]);
					if (!rel(got, attentionCpu(q, k, v, c.nT, c.nH, c.nKv, c.hd, c.past, c.sc, c.cap, c.win))) { bad = `hd=${c.hd} nT=${c.nT} past=${c.past} fenêtre=${c.win}`; break; }
				}
			} catch (e) { bad = String(e); }
			if (bad) { eng.attnWideOk = false; console.error(`[selfValidate] attention large KO (${bad}) : repli sur le kernel un-thread-par-tête.`); }
			else console.log('[selfValidate] attention large OK (têtes 256/512, fenêtre, GQA, softcap, décodage + prefill)');
		}
	} finally { eng.attnSplitOk = split; }
	return true;
}
