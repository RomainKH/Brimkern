// selfValidate : chaque kernel WGSL lancé sur des formes réelles contre sa référence CPU (cpuRef.ts),
// au démarrage. Les gates bloquants font échouer l'init (le site refuse alors de charger) ; les autres
// posent un drapeau `…Ok` que le moteur lit pour choisir le kernel ou son repli. Sorti de kernels.ts le
// 2026-12-07 (1 964 + 523 lignes) : les méthodes de la classe délèguent ici, `this` devenu `eng`.
// Le 2026-12-07, la fonction unique (1 960 lignes) a été coupée en sections par famille dans validate/.

import { quantizeQ4, dequantizeQ4 } from '../brik/q4web';
import { quantizeQ8, dequantizeQ8 } from '../brik/q8web';
import { f16ToF32, f32ToF16, conv3dCpu, ltxNormActCpu, ltxD2sCpu, ltxUnpatchifyCpu, convTranspose2dCpu, pixelShuffle2Cpu, resizeBilinearCpu, warpCpu } from './cpuRef';
import type { WebGpuEngine } from './kernels';
import { makeKit, type Kit } from './validate/kit';
import { urlFlag } from './urlFlags';
import { checkMatmul, checkGemvMulti, checkGemvTiled, checkGemvRt1 } from './validate/matmul';
import { checkDsparkMarkov } from './validate/dspark';
import { checkElementwise, checkRope, checkAttention, checkAttentionSplit, checkRmsnormVec, checkLayerForward, checkAttentionWide } from './validate/transformer';
import { checkTopKPar, checkDecodePath } from './validate/decode';
import { checkDequant, checkNativeKQuant, checkPq2 } from './validate/quant';
import { checkRwkv, checkLfm2, checkQwen35, checkGemma4, checkMoe, checkK2h, checkSpark, checkLfm3 } from './validate/archs';

/// Runs each kernel on random inputs and checks it against a CPU reference.
/// Returns true only if ALL kernels match — the gate for `can_compute`.
export async function selfValidate(eng: WebGpuEngine): Promise<boolean> {
	eng.validationFailure = null;
	const kit = makeKit(eng);
	// Les sections, dans l'ordre d'origine : l'ordre compte (un gate en conditionne d'autres, le premier
	// échec bloquant arrête tout et donne son nom à validationFailure).
	// GEMV tuilé (§ 34.8) : coupé pendant les sections qui le précèdent — leurs formes m = 2 à 16
	// (K-quant natifs, archis) passeraient sinon par lui AVANT son propre test, sans le dire. Elles
	// jugent donc les kernels de repli ; checkGemvTiled juge le nouveau, contre le CPU.
	// (Un échec bloquant avant son test le laisse coupé : le moteur refuse alors tout modèle.)
	const gemvRtWanted = eng.gemvRtOk;
	eng.gemvRtOk = false;
	// Même règle pour le GEMV tuilé du DÉCODAGE (m = 1) : toutes les sections antérieures passent par
	// recMM à m = 1 (chemin résident, archis) — elles jugent les *_vec, checkGemvRt1 juge le nouveau.
	const gemvRt1Wanted = eng.gemvRt1Ok;
	eng.gemvRt1Ok = false;
	if (!(await selfValidateSections(eng, kit, gemvRtWanted, gemvRt1Wanted))) return false;
	return selfValidateTail(eng);
}

async function selfValidateSections(eng: WebGpuEngine, kit: Kit, gemvRtWanted: boolean, gemvRt1Wanted: boolean): Promise<boolean> {
	// ?validateall=1 (diagnostic) : un échec bloquant est consigné et la validation CONTINUE, pour
	// voir en un seul lancement TOUT ce qui tombe sur un GPU qu'on n'a pas sous la main (sous D3D12,
	// chaque passage de la CI ne montrait que le premier échec : Q5_0, puis Q6_K…).
	const all = urlFlag('validateall') === '1';
	const failures: string[] = [];
	const go = async (p: Promise<boolean>): Promise<boolean> => {
		if (await p) return true;
		if (!all) return false;
		failures.push(eng.validationFailure || '?');
		return true;
	};
	if (!(await go(checkMatmul(eng, kit)))) return false;
	if (!(await go(checkElementwise(eng, kit)))) return false;
	if (!(await go(checkRope(eng, kit)))) return false;
	if (!(await go(checkAttention(eng, kit)))) return false;
	if (!(await go(checkAttentionSplit(eng, kit)))) return false;
	if (!(await go(checkRmsnormVec(eng, kit)))) return false;
	if (!(await go(checkTopKPar(eng, kit)))) return false;
	if (!(await go(checkLayerForward(eng, kit)))) return false;
	if (!(await go(checkDequant(eng, kit)))) return false;
	if (!(await go(checkDecodePath(eng, kit)))) return false;
	if (!(await go(checkRwkv(eng, kit)))) return false;
	if (!(await go(checkLfm2(eng, kit)))) return false;
	if (!(await go(checkQwen35(eng, kit)))) return false;
	if (!(await go(checkGemma4(eng, kit)))) return false;
	if (all) { if (!(await go(checkMoe(eng, kit)))) return false; } else deferFamily(eng, kit, 'moe', checkMoe);
	if (!(await go(checkK2h(eng, kit)))) return false;
	if (!(await go(checkSpark(eng, kit)))) return false;
	if (!(await go(checkLfm3(eng, kit)))) return false;
	if (!(await go(checkAttentionWide(eng, kit)))) return false;
	if (!(await go(checkNativeKQuant(eng, kit)))) return false;
	if (all) { if (!(await go(checkPq2(eng, kit)))) return false; } else deferFamily(eng, kit, 'pq2', checkPq2);
	if (!(await go(checkGemvMulti(eng, kit)))) return false;
	eng.gemvRtOk = gemvRtWanted;
	if (!(await go(checkGemvTiled(eng, kit)))) return false;
	eng.gemvRt1Ok = gemvRt1Wanted;
	if (!(await go(checkGemvRt1(eng, kit)))) return false;
	if (!(await go(checkDsparkMarkov(eng, kit)))) return false;
	if (failures.length) {
		eng.validationFailure = failures.join(', ');
		console.error(`[selfValidate] validateall : ${failures.length} échec(s) bloquant(s) : ${failures.join(', ')}`);
		return false;
	}
	return true;
}

// Tests de FAMILLE reportés au premier chargement qui en a besoin (engine.ensureFamily, appelé par
// les prewarmGpu). Mesure du 2026-12-13 (M4, natif) : sur 2,5 s de selfValidate, checkMoe prenait
// 817 ms et checkPq2 576 ms, payés à CHAQUE démarrage (une commande `brimkern` ponctuelle les
// repayait toutes) par des modèles qui n'ont ni experts ni poids ternaires. Le gate reste posé
// AVANT tout usage : ses drapeaux valent false jusqu'au test (un chargement qui oublierait
// ensureFamily retombe sur le chemin sûr : modèle à experts refusé, PQ2_0 requantifié en int8),
// puis reprennent leur valeur voulue (kill-switches compris) et le test les juge contre le CPU.
// Non bloquants tous les deux : ils ne posent que leurs propres gates. ?validateall=1 les garde au
// démarrage (diagnostic complet en un lancement).
export const FAMILY_GATES = {
	moe: ['moeOk', 'moeGemmOk'],
	pq2: ['hadamardOk', 'fwhtOk', 'pq2NativeOk', 'pq2GemmOk', 'pq2Gemm2Ok', 'pq2Vec2Ok', 'pq2RtOk', 'pq2Rt2Ok'],
} as const;
export type Family = keyof typeof FAMILY_GATES;

function deferFamily(eng: WebGpuEngine, kit: Kit, f: Family, check: (eng: WebGpuEngine, kit: Kit) => Promise<boolean>): void {
	const E = eng as unknown as Record<string, boolean>;
	const gates = FAMILY_GATES[f];
	const wanted = gates.map((g) => E[g]);
	for (const g of gates) E[g] = false;
	let run: Promise<void> | null = null;
	eng.familyPending[f] = () => (run ??= (async () => {
		gates.forEach((g, i) => { E[g] = wanted[i]; });
		const t0 = performance.now();
		try { await check(eng, kit); } catch (e) { for (const g of gates) E[g] = false; console.error(`[selfValidate] tests ${f} KO :`, e); }
		console.log(`[selfValidate] tests ${f} lancés au chargement du modèle (${Math.round(performance.now() - t0)} ms)`);
	})());
}

async function selfValidateTail(eng: WebGpuEngine): Promise<boolean> {

	// Image-gen primitives (jalon 1) are checked NON-blocking: they're not on the text path yet, so
	// a bug in the new (browser-unvalidated) WGSL must NOT prevent loading an LLM. Logs pass/fail.
	const diffFail = await eng.validateDiffusion();
	if (diffFail) console.warn('[selfValidate] image-gen primitive KO:', diffFail, '(non bloquant: chemin texte intact)');
	else console.log(`[selfValidate] image-gen primitives OK (silu, group_norm, conv2d, conv2d_direct, conv2d_direct_q8/q4, conv 3×3 tuilé q8/q4 ${eng.convTiledQOk ? 'OK' : 'KO (repli direct)'}, relu, upsample_nearest, layernorm, quick_gelu, attention_full)`);

	// Motion résident vidéo (gate NON BLOQUANT, motif convTiledOk) : un kernel raté → videoResidentOk=false
	// → repli JS+readback (correct). Ne gate jamais le texte ni la vidéo POC.
	const vresFail = await eng.validateVideoResident();
	if (vresFail) { eng.videoResidentOk = false; console.warn('[selfValidate] motion résident KO:', vresFail, ', repli JS+readback (plus lent, même résultat).'); }
	else console.log('[selfValidate] motion résident OK (video_motion_gather, video_motion_scatter, video_add_pe, attn_temporal)');

	return true;
}

// Valide les 4 kernels du chemin motion résident vs référence CPU (petites formes). Retourne le nom
// du kernel en échec, ou null. Standalone (rand/closeRel propres), appelé non bloquant par selfValidate.
export async function validateVideoResident(eng: WebGpuEngine): Promise<string | null> {
	const rand = (n: number) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
	const closeRel = (x: Float32Array, y: Float32Array, tol = 5e-3) =>
		x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (1 + Math.abs(y[i])));
	const F = 3, heads = 2, hd = 4, C = heads * hd, S = 5; // C=8

	// video_motion_gather : (F,C,S) → (S·F, C)
	{
		const inp = rand(F * C * S);
		const ref = new Float32Array(S * F * C);
		for (let s = 0; s < S; s++) for (let f = 0; f < F; f++) for (let c = 0; c < C; c++)
			ref[(s * F + f) * C + c] = inp[(f * C + c) * S + s];
		const sess = eng.recordingSession();
		const got = await sess.finish(sess.videoGather(inp, F, C, S), S * F * C);
		if (!closeRel(got, ref, 1e-6)) return 'video_motion_gather';
	}
	// video_motion_scatter : (S·F, C) + résidu (F,C,S) → (F,C,S)
	{
		const h = rand(S * F * C), res = rand(F * C * S);
		const ref = new Float32Array(F * C * S);
		for (let f = 0; f < F; f++) for (let c = 0; c < C; c++) for (let s = 0; s < S; s++)
			ref[(f * C + c) * S + s] = h[(s * F + f) * C + c] + res[(f * C + c) * S + s];
		const sess = eng.recordingSession();
		const got = await sess.finish(sess.videoScatter(h, res, F, C, S), F * C * S);
		if (!closeRel(got, ref, 1e-6)) return 'video_motion_scatter';
	}
	// video_add_pe : (S·F, C) + pe[f·C+c]
	{
		const x = rand(S * F * C), pe = rand(F * C);
		const ref = new Float32Array(S * F * C);
		for (let s = 0; s < S; s++) for (let f = 0; f < F; f++) for (let c = 0; c < C; c++)
			ref[(s * F + f) * C + c] = x[(s * F + f) * C + c] + pe[f * C + c];
		const sess = eng.recordingSession();
		const got = await sess.finish(sess.videoAddPe(x, pe, F, C, S), S * F * C);
		if (!closeRel(got, ref, 1e-6)) return 'video_add_pe';
	}
	// attn_temporal : softmax sur F par (position s, tête), même math que la réf JS du module
	{
		const q = rand(S * F * C), k = rand(S * F * C), v = rand(S * F * C), scale = 1 / Math.sqrt(hd);
		const ref = new Float32Array(S * F * C);
		for (let s = 0; s < S; s++) for (let h = 0; h < heads; h++) {
			const hb = h * hd, bb = s * F;
			for (let ti = 0; ti < F; ti++) {
				const qb = (bb + ti) * C + hb, sc = new Float32Array(F); let mx = -1e30;
				for (let tj = 0; tj < F; tj++) { let d = 0; const kb = (bb + tj) * C + hb; for (let i = 0; i < hd; i++) d += q[qb + i] * k[kb + i]; sc[tj] = d * scale; if (sc[tj] > mx) mx = sc[tj]; }
				let sum = 0; for (let tj = 0; tj < F; tj++) { sc[tj] = Math.exp(sc[tj] - mx); sum += sc[tj]; }
				for (let tj = 0; tj < F; tj++) { const pw = sc[tj] / sum, vb = (bb + tj) * C + hb; for (let i = 0; i < hd; i++) ref[qb + i] += pw * v[vb + i]; }
			}
		}
		const sess = eng.recordingSession();
		const got = await sess.finish(sess.attnTemporal(q, k, v, S, F, heads, hd), S * F * C);
		if (!closeRel(got, ref)) return 'attn_temporal';
	}
	return null;
}

// Validates the diffusion primitives (silu, group_norm, conv2d) against CPU references. Returns the
// failing stage name, or null if all pass. Standalone (own rand/closeRel) and called non-blocking by
// selfValidate so an unproven image kernel can't gate the LLM path. See docs/image-gen-feasibility.md.
export async function validateDiffusion(eng: WebGpuEngine): Promise<string | null> {
	const rand = (n: number) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
	const closeRel = (x: Float32Array, y: Float32Array, tol = 5e-3) =>
		x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (1 + Math.abs(y[i])));

	// silu
	const sx = rand(70);
	const sref = sx.map((v) => v / (1 + Math.exp(-v)));
	if (!closeRel(await eng.silu(sx), sref)) return 'silu';

	// group_norm: C=4, HW=5, G=2, with affine
	const C = 4, HW = 5, groups = 2, eps = 1e-5;
	const gx = rand(C * HW), gGamma = rand(C), gBeta = rand(C);
	const gref = new Float32Array(C * HW);
	const cpg = C / groups;
	for (let grp = 0; grp < groups; grp++) {
		const base = grp * cpg * HW, n2 = cpg * HW;
		let mean = 0; for (let i = 0; i < n2; i++) mean += gx[base + i]; mean /= n2;
		let varr = 0; for (let i = 0; i < n2; i++) { const dv = gx[base + i] - mean; varr += dv * dv; } varr /= n2;
		const inv = 1 / Math.sqrt(varr + eps);
		for (let i = 0; i < n2; i++) { const ch = grp * cpg + Math.floor(i / HW); gref[base + i] = (gx[base + i] - mean) * inv * gGamma[ch] + gBeta[ch]; }
	}
	if (!closeRel(await eng.groupNorm(gx, gGamma, gBeta, C, HW, groups, eps), gref)) return 'group_norm';

	// conv2d: Cin=2, H=W=4, Cout=3, 3×3, stride 1, pad 1 → OH=OW=4
	const Cin = 2, Hh = 4, Ww = 4, Cout = 3, kk = 3, st = 1, pd = 1, OH = 4, OW = 4;
	const cin = rand(Cin * Hh * Ww), cw = rand(Cout * Cin * kk * kk), cb = rand(Cout);
	const cref = new Float32Array(Cout * OH * OW);
	for (let co = 0; co < Cout; co++)
		for (let oy = 0; oy < OH; oy++)
			for (let ox = 0; ox < OW; ox++) {
				let acc = cb[co];
				for (let ci = 0; ci < Cin; ci++)
					for (let ky = 0; ky < kk; ky++)
						for (let kx = 0; kx < kk; kx++) {
							const iy = oy * st + ky - pd, ix = ox * st + kx - pd;
							if (iy >= 0 && iy < Hh && ix >= 0 && ix < Ww)
								acc += cin[ci * Hh * Ww + iy * Ww + ix] * cw[((co * Cin + ci) * kk + ky) * kk + kx];
						}
				cref[(co * OH + oy) * OW + ox] = acc;
			}
	if (!closeRel(await eng.conv2d(cin, cw, cb, Cin, Hh, Ww, Cout, kk, kk, st, pd), cref)) return 'conv2d';
	// same conv via the direct (no-im2col) path → must match the same reference
	if (!closeRel(await eng.conv2dDirect(cin, cw, cb, Cin, Hh, Ww, Cout, kk, kk, st, pd), cref)) return 'conv2d_direct';

	// conv2d_3x3_tiled vs conv2d_direct: same output required on a shape that exercises full AND
	// partial edge tiles (20×20 → 2×2 grid of 16×16 tiles with ragged edges). On mismatch the
	// tiled kernel is disabled (convTiledOk=false) and everything falls back to the direct one.
	{
		const tCin = 3, tH = 20, tW = 20, tCout = 4;
		const tx = rand(tCin * tH * tW), tw = rand(tCout * tCin * 9), tb = rand(tCout);
		const refDirect = await eng.conv2dDirect(tx, tw, tb, tCin, tH, tW, tCout, 3, 3, 1, 1);
		const saved = eng.convTiledOk;
		eng.convTiledOk = true; // force the tiled path through the session dispatch
		const st = eng.recordingSession();
		const gotTiled = await st.finish(st.conv2d(tx, tw, tb, tCin, tH, tW, tCout, 3, 3, 1, 1), tCout * tH * tW);
		eng.convTiledOk = saved;
		if (!closeRel(gotTiled, refDirect)) {
			eng.convTiledOk = false;
			console.warn('[selfValidate] conv2d_3x3_tiled KO sur ce GPU : repli sur conv2d_direct (plus lent, même résultat).');
		}
	}

	// Les tests q8 ci-dessous visent les kernels DIRECT / tuilés : sans ce verrou, leurs formes (k % 4
	// == 0) partiraient sur le GEMM implicite et passeraient sans le dire. Le GEMM a son test dédié,
	// après eux, et le gate est restauré là.
	const savedGemm = eng.convGemmOk;
	eng.convGemmOk = false;

	// conv2d_direct_q8 (fused int8 dequant): quantize the weights CPU-side (q8web), upload the
	// EXACT codes/scales bytes, and compare the q8 conv against the f32 direct conv run on the
	// DEQUANTIZED weights — both paths see identical int8+f16 values, so they must match to
	// accumulation order. Weight count 4·8·9 = 288 = 9×32 (q8web needs %32, true of all real convs).
	{
		const qCin = 8, qCout = 4;
		const qx = rand(qCin * Hh * Ww), qw = rand(qCout * qCin * kk * kk), qb = rand(qCout);
		const qt = quantizeQ8(qw);
		const qref = await eng.conv2dDirect(qx, dequantizeQ8(qt), qb, qCin, Hh, Ww, qCout, kk, kk, st, pd);
		const q8 = {
			codes: eng.uploadGpuRaw(new Uint8Array(qt.codes.buffer, qt.codes.byteOffset, qt.codes.byteLength)),
			sc: eng.uploadGpuRaw(new Uint8Array(qt.scales.buffer, qt.scales.byteOffset, qt.scales.byteLength)),
		};
		const savedQT = eng.convTiledQOk;
		eng.convTiledQOk = false; // forcer le chemin DIRECT : sa forme (3×3/1/1) prend le tuilé sinon
		const s = eng.recordingSession();
		const got = await s.finish(s.conv2d(qx, q8, qb, qCin, Hh, Ww, qCout, kk, kk, st, pd), qCout * Hh * Ww);
		eng.convTiledQOk = savedQT;
		eng.releaseGpu([q8.codes, q8.sc]);
		if (!closeRel(got, qref)) return 'conv2d_direct_q8';
	}

	// conv2d_direct_q4 (fused int4 dequant, tier « light » des BRIK image) : même protocole que
	// le q8 — les MÊMES nibbles/scales/mins vus par le GPU et par la référence CPU déquantifiée.
	{
		const qCin = 8, qCout = 4;
		const qx = rand(qCin * Hh * Ww), qw = rand(qCout * qCin * kk * kk), qb = rand(qCout);
		const qt = quantizeQ4(qw);
		const qref = await eng.conv2dDirect(qx, dequantizeQ4(qt), qb, qCin, Hh, Ww, qCout, kk, kk, st, pd);
		const q4 = {
			nib: eng.uploadGpuRaw(qt.nibbles),
			sc: eng.uploadGpuRaw(new Uint8Array(qt.scales.buffer, qt.scales.byteOffset, qt.scales.byteLength)),
			mn: eng.uploadGpuRaw(new Uint8Array(qt.mins.buffer, qt.mins.byteOffset, qt.mins.byteLength)),
		};
		const savedQT = eng.convTiledQOk;
		eng.convTiledQOk = false;
		const s = eng.recordingSession();
		const got = await s.finish(s.conv2d(qx, q4, qb, qCin, Hh, Ww, qCout, kk, kk, st, pd), qCout * Hh * Ww);
		eng.convTiledQOk = savedQT;
		eng.releaseGpu([q4.nib, q4.sc, q4.mn]);
		if (!closeRel(got, qref)) return 'conv2d_direct_q4';
	}

	// conv2d_1x1_q8 / _q4 vs le kernel direct, sur une forme qui exerce les deux restes : Cout = 12
	// n'est pas multiple de 8 (bloc de sortie incomplet) et Cin = 40 ne l'est pas de 32 (paquet de
	// poids incomplet). Poids : 12·40 = 480 = 15×32, la contrainte de groupe de q8web/q4web.
	{
		const oCin = 40, oCout = 12, oH = 20, oW = 20;
		const ox = rand(oCin * oH * oW), ow = rand(oCout * oCin), ob = rand(oCout);
		const savedQT = eng.convTiledQOk;
		for (const prec of ['q8', 'q4'] as const) {
			const packed = prec === 'q8'
				? (() => { const q = quantizeQ8(ow); return { deq: dequantizeQ8(q), gpu: {
					codes: eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength)),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)) } }; })()
				: (() => { const q = quantizeQ4(ow); return { deq: dequantizeQ4(q), gpu: {
					nib: eng.uploadGpuRaw(q.nibbles),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)),
					mn: eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength)) } }; })();
			const ref = await eng.conv2dDirect(ox, packed.deq, ob, oCin, oH, oW, oCout, 1, 1, 1, 0);
			eng.convTiledQOk = true;
			const ss = eng.recordingSession();
			const got = await ss.finish(ss.conv2d(ox, packed.gpu as never, ob, oCin, oH, oW, oCout, 1, 1, 1, 0), oCout * oH * oW);
			eng.releaseGpu(Object.values(packed.gpu));
			if (!closeRel(got, ref)) {
				if (savedQT) console.warn(`[selfValidate] conv2d_1x1_${prec} KO sur ce GPU : repli sur conv2d_direct_${prec}.`);
				eng.convTiledQOk = false;
				break;
			}
		}
		eng.convTiledQOk = eng.convTiledQOk && savedQT;
	}

	// conv2d_3x3_tiled_q8 / _q4 vs leur homologue DIRECT — le kernel qui porte 70 % du GPU d'une
	// génération. Forme 20×20 : une grille 2×2 de tuiles 16×16, donc des tuiles pleines ET des
	// bords déchiquetés (le piège classique du tuilage). Poids : 8·4·9 = 288 = 9×32, la
	// contrainte de groupe de q8web/q4web (vraie sur toutes les convs réelles).
	// Gate NON BLOQUANT, comme le tuilé f32 : un GPU qui rate ce kernel retombe sur le direct,
	// plus lent mais juste — on ne casse jamais la génération pour une optimisation.
	{
		const tCin = 8, tH = 20, tW = 20, tCout = 4;
		const tx = rand(tCin * tH * tW), tw = rand(tCout * tCin * 9), tb = rand(tCout);
		const savedQT = eng.convTiledQOk;
		for (const prec of ['q8', 'q4'] as const) {
			const packed = prec === 'q8'
				? (() => { const q = quantizeQ8(tw); return { deq: dequantizeQ8(q), gpu: {
					codes: eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength)),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)) } }; })()
				: (() => { const q = quantizeQ4(tw); return { deq: dequantizeQ4(q), gpu: {
					nib: eng.uploadGpuRaw(q.nibbles),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)),
					mn: eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength)) } }; })();
			// Référence : le MÊME conv sur les poids déquantifiés — les deux chemins voient des
			// valeurs identiques, ils doivent donc coïncider à l'ordre d'accumulation près.
			const ref = await eng.conv2dDirect(tx, packed.deq, tb, tCin, tH, tW, tCout, 3, 3, 1, 1);
			eng.convTiledQOk = true;
			const ss = eng.recordingSession();
			const got = await ss.finish(ss.conv2d(tx, packed.gpu as never, tb, tCin, tH, tW, tCout, 3, 3, 1, 1), tCout * tH * tW);
			eng.releaseGpu(Object.values(packed.gpu));
			if (!closeRel(got, ref)) {
				if (savedQT) console.warn(`[selfValidate] conv2d_3x3_tiled_${prec} KO sur ce GPU : repli sur conv2d_direct_${prec} (plus lent, même résultat).`);
				eng.convTiledQOk = false;
				break;
			}
		}
		eng.convTiledQOk = eng.convTiledQOk && savedQT;
	}

	// conv2d_3x3_s2_tiled_q8 / _q4 vs direct (descentes spatiales du UNet)
	{
		const tCin = 8, tH = 20, tW = 20, tCout = 4;
		const tx = rand(tCin * tH * tW), tw = rand(tCout * tCin * 9), tb = rand(tCout);
		const savedS2 = eng.convS2Ok;
		const tOH = Math.floor((tH + 2 * 1 - 3) / 2) + 1, tOW = Math.floor((tW + 2 * 1 - 3) / 2) + 1;
		for (const prec of ['q8', 'q4'] as const) {
			const packed = prec === 'q8'
				? (() => { const q = quantizeQ8(tw); return { deq: dequantizeQ8(q), gpu: {
					codes: eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength)),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)) } }; })()
				: (() => { const q = quantizeQ4(tw); return { deq: dequantizeQ4(q), gpu: {
					nib: eng.uploadGpuRaw(q.nibbles),
					sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)),
					mn: eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength)) } }; })();
			const ref = await eng.conv2dDirect(tx, packed.deq, tb, tCin, tH, tW, tCout, 3, 3, 2, 1);
			eng.convS2Ok = true;
			const ss = eng.recordingSession();
			const got = await ss.finish(ss.conv2d(tx, packed.gpu as never, tb, tCin, tH, tW, tCout, 3, 3, 2, 1), tCout * tOH * tOW);
			eng.releaseGpu(Object.values(packed.gpu));
			if (!closeRel(got, ref)) {
				if (savedS2) console.warn(`[selfValidate] conv2d_3x3_s2_tiled_${prec} KO sur ce GPU : repli sur direct.`);
				eng.convS2Ok = false;
				break;
			}
		}
		eng.convS2Ok = eng.convS2Ok && savedS2;
	}

	// conv2d_igemm_q8 (convolution en GEMM implicite) vs le conv DIRECT f32 sur les mêmes poids
	// déquantifiés. Formes : 3×3/1/1 et 3×3/2/1 avec Cout = 12 (tuile de 128 canaux très
	// incomplète) ; 1×1 avec k = 40 (groupes d'échelles de 32 À CHEVAL sur deux canaux — le cas où
	// l'échelle doit se lire sur l'index aplati) ; 32→136 canaux en 18×18 (plusieurs tuiles de 64
	// pixels, colonne de 128 incomplète, k = 288) ; Cin = 4 (k = 36, la conv d'entrée du UNet).
	eng.convGemmOk = savedGemm;
	if (eng.convGemmOk) {
		for (const [gCin, gH, gW, gCout, gk, gs, gp] of [[8, 20, 20, 12, 3, 1, 1], [8, 20, 20, 12, 3, 2, 1], [40, 20, 20, 12, 1, 1, 0], [32, 18, 18, 136, 3, 1, 1], [4, 12, 12, 8, 3, 1, 1]]) {
			const gx = rand(gCin * gH * gW), gw = rand(gCout * gCin * gk * gk), gb = rand(gCout);
			const q = quantizeQ8(gw);
			const gOH = Math.floor((gH + 2 * gp - gk) / gs) + 1, gOW = Math.floor((gW + 2 * gp - gk) / gs) + 1;
			const ref = await eng.conv2dDirect(gx, dequantizeQ8(q), gb, gCin, gH, gW, gCout, gk, gk, gs, gp);
			const gpu = {
				codes: eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength)),
				sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)),
			};
			const ss = eng.recordingSession();
			const got = await ss.finish(ss.conv2d(gx, gpu as never, gb, gCin, gH, gW, gCout, gk, gk, gs, gp), gCout * gOH * gOW);
			eng.releaseGpu([gpu.codes, gpu.sc]);
			if (!closeRel(got, ref)) {
				console.warn(`[selfValidate] conv2d_igemm_q8 KO (${gCin}→${gCout}, ${gk}×${gk}/${gs}) : repli sur les kernels tuilés.`);
				eng.convGemmOk = false;
				break;
			}
		}
		if (eng.convGemmOk) console.log('[selfValidate] convolution q8 en GEMM implicite OK (3×3, stride 2, 1×1, Cin = 4)');
	}

	// Attention T5 avec biais (sans 1/√d) contre le CPU : L = 7 (non multiple), H = 3, DK = 4.
	if (eng.ltxOk) {
		let bad: string | null = null;
		try {
			const L = 7, H = 3, DK = 4, Dm = H * DK;
			const q = rand(L * Dm), k = rand(L * Dm), v = rand(L * Dm), bias = rand(H * L * L);
			const ref = new Float32Array(L * Dm);
			for (let h = 0; h < H; h++) for (let i = 0; i < L; i++) {
				const sc = new Float32Array(L); let mx = -Infinity;
				for (let j = 0; j < L; j++) { let a = 0; for (let d = 0; d < DK; d++) a += q[i * Dm + h * DK + d] * k[j * Dm + h * DK + d]; sc[j] = a + bias[(h * L + i) * L + j]; mx = Math.max(mx, sc[j]); }
				let den = 0; for (let j = 0; j < L; j++) { sc[j] = Math.exp(sc[j] - mx); den += sc[j]; }
				for (let d = 0; d < DK; d++) { let a = 0; for (let j = 0; j < L; j++) a += sc[j] * v[j * Dm + h * DK + d]; ref[i * Dm + h * DK + d] = a / den; }
			}
			const ss = eng.recordingSession();
			const got = await ss.finish(ss.attentionBias(q, k, v, bias, L, H, DK), L * Dm);
			if (!closeRel(got, ref)) bad = 'attention_bias';
		} catch (e) { bad = String(e); }
		if (bad) { eng.ltxOk = false; console.warn(`[selfValidate] attention T5 KO (${bad}) : briques LTX coupées.`); }
	}

	// Briques du transformeur LTX (rope par tables, modulation, résidu avec porte) contre le CPU.
	if (eng.ltxOk) {
		let bad: string | null = null;
		try {
			const rows = 5, dim = 12, half = dim / 2;
			const x = rand(rows * dim), y = rand(rows * dim), ada = rand(6 * dim), cs = rand(rows * half), sn = rand(rows * half);
			const run = async (rec: (ss: any) => any, n: number) => { const ss = eng.recordingSession(); return ss.finish(rec(ss), n); };
			const rRef = new Float32Array(rows * dim);
			for (let i = 0; i < rows * half; i++) { rRef[2 * i] = x[2 * i] * cs[i] - x[2 * i + 1] * sn[i]; rRef[2 * i + 1] = x[2 * i + 1] * cs[i] + x[2 * i] * sn[i]; }
			const checks: [string, Promise<Float32Array>, Float32Array][] = [
				['rope_ltx', run((ss) => ss.ropeLtx(x, cs, sn, rows, dim), rows * dim), rRef],
				['modulate', run((ss) => ss.ltxModulate(x, ada, rows, dim, dim, 2 * dim), rows * dim), x.map((v, i) => v * (1 + ada[2 * dim + (i % dim)]) + ada[dim + (i % dim)])],
				['gated_add', run((ss) => ss.ltxGatedAdd(x, y, ada, rows, dim, 5 * dim), rows * dim), x.map((v, i) => v + ada[5 * dim + (i % dim)] * y[i])],
			];
			for (const [name, got, ref] of checks) if (!closeRel(await got, ref)) { bad = name; break; }
		} catch (e) { bad = String(e); }
		if (bad) { eng.ltxOk = false; console.warn(`[selfValidate] transformeur LTX KO (${bad}) : briques coupées.`); }
	}

	// Briques du décodeur LTX contre leurs références CPU. conv3d : Cout = 12 (tuile de colonnes très
	// incomplète) puis 136 (deux tuiles) et m non multiple de 64 ; q8 sur la ligne aplatie Cin·27.
	if (eng.ltxOk) {
		let bad: string | null = null;
		try {
			const run = async (rec: (ss: any) => any, n: number) => { const ss = eng.recordingSession(); return ss.finish(rec(ss), n); };
			for (const [Cin, T, H, W, Cout] of [[32, 3, 5, 6, 12], [64, 2, 4, 4, 136]]) {
				const x = rand(Cin * T * H * W), w = rand(Cout * Cin * 27), b = rand(Cout);
				const q = quantizeQ8(w);
				const gpu = { codes: eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength)), sc: eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength)) };
				const got = await run((ss) => ss.conv3d(x, gpu, b, Cin, T, H, W, Cout), Cout * T * H * W);
				eng.releaseGpu([gpu.codes, gpu.sc]);
				if (!closeRel(got, conv3dCpu(x, dequantizeQ8(q), b, Cin, T, H, W, Cout))) { bad = `conv3d ${Cin}→${Cout}`; break; }
			}
			if (!bad) {
				const C = 8, T = 3, H = 4, W = 5, S = T * H * W;
				const x = rand(C * S), ada = rand(4 * C), cv = rand(8 * C * S), res = rand(16 * S);
				const checks: [string, Promise<Float32Array>, Float32Array][] = [
					['norm_act', run((ss) => ss.ltxNormAct(x, ada, C, S, 2 * C, 3 * C, 1e-8), C * S), ltxNormActCpu(x, ada, C, S, 2 * C, 3 * C, 1e-8)],
					['d2s+res', run((ss) => ss.ltxD2s(cv, res, C, T, H, W, 16), C * (2 * T - 1) * 4 * H * W), ltxD2sCpu(cv, res, C, T, H, W, 16)],
					['d2s', run((ss) => ss.ltxD2s(cv, null, C, T, H, W, 0), C * (2 * T - 1) * 4 * H * W), ltxD2sCpu(cv, null, C, T, H, W, 0)],
					['unpatchify', run((ss) => ss.ltxUnpatchify(cv.subarray(0, 48 * S), 3, T, H, W), 3 * T * 16 * H * W), ltxUnpatchifyCpu(cv.subarray(0, 48 * S), 3, T, H, W)],
				];
				for (const [name, got, ref] of checks) if (!closeRel(await got, ref)) { bad = name; break; }
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.ltxOk = false; console.warn(`[selfValidate] décodeur LTX KO (${bad}) : briques coupées.`); }
		else console.log('[selfValidate] briques du décodeur LTX OK (conv3d GEMM implicite q8, norme+AdaLN+SiLU, depth-to-space ×2 avec résidu, dépatchification)');
	}

	// Briques RIFE contre leurs références CPU (formes impaires et non carrées : bords des tuiles,
	// sur-échantillonnage ×4 ET sous-échantillonnage ÷2, flot qui sort de l'image → padding border).
	if (eng.rifeOk) {
		let bad: string | null = null;
		try {
			const C = 3, H = 6, W = 5, HW = H * W;
			const x = rand(C * HW), x2 = rand(C * HW), beta = rand(C), wT = rand(4 * 6 * 4 * 4), bT = rand(6);
			const flow = new Float32Array(4 * HW).map(() => (Math.random() - 0.5) * 8);
			const m = rand(HW);
			const sigm = (v: number) => 1 / (1 + Math.exp(-v));
			const run = async (rec: (ss: any) => any, n: number) => { const ss = eng.recordingSession(); return ss.finish(rec(ss), n); };
			const checks: [string, Promise<Float32Array>, Float32Array][] = [
				['act', run((ss) => ss.rifeAct(x, C * HW, 1.7, true), C * HW), x.map((v) => { const u = v * 1.7; return u < 0 ? u * 0.2 : u; })],
				['resconv', run((ss) => ss.rifeResconv(x, x2, beta, C, HW), C * HW), x.map((v, i) => { const u = v * beta[Math.floor(i / HW)] + x2[i]; return u < 0 ? u * 0.2 : u; })],
				['convT', run((ss) => ss.convTranspose2d(x.subarray(0, 4 * 2 * 3), wT, bT, 4, 2, 3, 6, 4, 2, 1), 6 * 4 * 6), convTranspose2dCpu(x.subarray(0, 4 * 2 * 3), wT, bT, 4, 2, 3, 6, 4, 2, 1)],
				['pixelShuffle', run((ss) => ss.pixelShuffle2(x.subarray(0, 8 * 3), 2, 3, 1), 8 * 3), pixelShuffle2Cpu(x.subarray(0, 8 * 3), 2, 3, 1)],
				['resize×4', run((ss) => ss.resizeBilinear(x, C, H, W, H * 4, W * 4), C * HW * 16), resizeBilinearCpu(x, C, H, W, H * 4, W * 4)],
				['resize÷2', run((ss) => ss.resizeBilinear(x, C, H, W, H / 2, Math.floor(W / 2)), C * (H / 2) * Math.floor(W / 2)), resizeBilinearCpu(x, C, H, W, H / 2, Math.floor(W / 2))],
				['warp', run((ss) => ss.warp(x, flow, C, H, W, 2), C * HW), warpCpu(x, flow, C, H, W, 2)],
				['blend', run((ss) => ss.rifeBlend(x, x2, m, C, HW), C * HW), x.map((v, i) => { const sg = sigm(m[i % HW]); return v * sg + x2[i] * (1 - sg); })],
			];
			for (const [name, got, ref] of checks) if (!closeRel(await got, ref)) { bad = name; break; }
		} catch (e) { bad = String(e); }
		if (bad) { eng.rifeOk = false; console.warn(`[selfValidate] RIFE KO (${bad}) : clips sans interpolation.`); }
		else console.log('[selfValidate] briques RIFE OK (convT, pixel shuffle, resize bilinéaire ×4/÷2, warp border, resconv, blend)');
	}

	// Réductions par SUBGROUPS (rmsnorm_vec_subgroup / group_norm_subgroup) vs les mêmes calculs
	// en mémoire partagée. Ces kernels dépendent de `subgroup_size`, qui n'existe qu'à l'exécution
	// et vaut 4 à 128 selon le GPU (8/16 sur iGPU Intel, 4/16 sur Mali, 32 ailleurs) : aucune
	// relecture de code ne peut les valider, seule la machine répond. D'où ce gate NON BLOQUANT —
	// à l'identique de convS2Ok juste au-dessus — sinon un GPU en SIMD8 sortait des normalisations
	// fausses sur TOUT le modèle, sans erreur ni log. Un shader qui ne compile pas rend des zéros
	// (les erreurs WebGPU sont asynchrones) : la comparaison le rattrape aussi.
	if (eng.hasSubgroups && eng.subgroupsOk) {
		try {
			const sgRows = 5, sgDim = 300;   // dim non multiple de 256 → dernière tranche partielle
			const sx = rand(sgRows * sgDim), sw = rand(sgDim);
			const okRms = closeRel(
				await eng.rmsnormVec(sx, sw, sgRows, sgDim, 1e-5, false, 'rmsnorm_vec_subgroup'),
				await eng.rmsnormVec(sx, sw, sgRows, sgDim, 1e-5, false),
			);
			const gC = 8, gHW = 130, gG = 4;  // HW non multiple de 256, plusieurs canaux par groupe
			const gx = rand(gC * gHW), gg = rand(gC), gb = rand(gC);
			const okGn = closeRel(
				await eng.groupNorm(gx, gg, gb, gC, gHW, gG, 1e-5, 'group_norm_subgroup'),
				await eng.groupNorm(gx, gg, gb, gC, gHW, gG),
			);
			if (!okRms || !okGn) {
				const quoi = [!okRms && 'rmsnorm_vec_subgroup', !okGn && 'group_norm_subgroup'].filter(Boolean).join(' + ');
				console.warn(`[selfValidate] ${quoi} KO sur ce GPU : repli sur la réduction en mémoire partagée.`);
				eng.subgroupsOk = false;
			}
		} catch (e) {
			console.warn('[selfValidate] subgroups indisponibles à l\'exécution : repli sur la mémoire partagée.', e);
			eng.subgroupsOk = false;
		}
	}

	// f16_to_f32 (bulk GPU conversion for safetensors F16 weights): round-trip random values
	// through CPU f16 encode → GPU decode, compare against the CPU decoder (same IEEE decode).
	{
		const n = 66; // odd word-tail covered (n not a multiple of 2 words)
		const vals = rand(n);
		const bits = new Uint16Array(n);
		for (let i = 0; i < n; i++) bits[i] = f32ToF16(vals[i]);
		const fref = new Float32Array(n);
		for (let i = 0; i < n; i++) fref[i] = f16ToF32(bits[i]);
		const out = eng.f16ToF32Gpu(new Uint8Array(bits.buffer, bits.byteOffset, bits.byteLength), n);
		const got = await eng.readGpu(out, n);
		out.destroy?.();
		if (!closeRel(got, fref, 1e-6)) return 'f16_to_f32';
	}

	// relu
	const rx = rand(70);
	if (!closeRel(await eng.relu(rx), rx.map((v) => Math.max(v, 0)))) return 'relu';

	// upsample_nearest: C=2, H=W=2, scale=2 → [2,4,4]
	const uC = 2, uH = 2, uW = 2, us = 2, uOH = uH * us, uOW = uW * us;
	const ux = rand(uC * uH * uW);
	const uref = new Float32Array(uC * uOH * uOW);
	for (let c = 0; c < uC; c++)
		for (let oy = 0; oy < uOH; oy++)
			for (let ox = 0; ox < uOW; ox++)
				uref[c * uOH * uOW + oy * uOW + ox] = ux[c * uH * uW + Math.floor(oy / us) * uW + Math.floor(ox / us)];
	if (!closeRel(await eng.upsampleNearest(ux, uC, uH, uW, us), uref)) return 'upsample_nearest';

	// layernorm: 2 rows × 8 dims, with affine (mean-subtract + std-divide + gamma/beta) — CLIP.
	const lr = 2, ld = 8, leps = 1e-5;
	const lx = rand(lr * ld), lg = rand(ld), lb = rand(ld);
	const lref = new Float32Array(lr * ld);
	for (let r = 0; r < lr; r++) {
		const b = r * ld;
		let mean = 0; for (let i = 0; i < ld; i++) mean += lx[b + i]; mean /= ld;
		let varr = 0; for (let i = 0; i < ld; i++) { const d = lx[b + i] - mean; varr += d * d; } varr /= ld;
		const inv = 1 / Math.sqrt(varr + leps);
		for (let i = 0; i < ld; i++) lref[b + i] = (lx[b + i] - mean) * inv * lg[i] + lb[i];
	}
	if (!closeRel(await eng.layernorm(lx, lg, lb, lr, ld, leps), lref)) return 'layernorm';

	// quick_gelu: x·sigmoid(1.702x) — CLIP activation
	const qx = rand(70);
	if (!closeRel(await eng.quickGelu(qx), qx.map((v) => v / (1 + Math.exp(-1.702 * v))))) return 'quick_gelu';

	// attention_full: NON-causal, kvLen != nTokens (UNet cross-attention shape). 3 queries, 5 keys.
	{
		const nT = 3, kvL = 5, nH = 2, hd2 = 4, dd = nH * hd2, sc = 1 / Math.sqrt(hd2);
		const aq = rand(nT * dd), ak = rand(kvL * dd), av = rand(kvL * dd);
		const aref = new Float32Array(nT * dd);
		for (let h = 0; h < nH; h++) for (let t = 0; t < nT; t++) {
			const s = new Float32Array(kvL); let mx = -Infinity;
			for (let j = 0; j < kvL; j++) { let d2 = 0; for (let e2 = 0; e2 < hd2; e2++) d2 += aq[t * dd + h * hd2 + e2] * ak[j * dd + h * hd2 + e2]; s[j] = d2 * sc; if (s[j] > mx) mx = s[j]; }
			let sum = 0; for (let j = 0; j < kvL; j++) { s[j] = Math.exp(s[j] - mx); sum += s[j]; }
			for (let e2 = 0; e2 < hd2; e2++) { let acc = 0; for (let j = 0; j < kvL; j++) acc += (s[j] / sum) * av[j * dd + h * hd2 + e2]; aref[t * dd + h * hd2 + e2] = acc; }
		}
		if (!closeRel(await eng.attentionFull(aq, ak, av, nT, nH, nH, hd2, kvL), aref)) return 'attention_full';
	}

	// attention_flash64 vs attention_full_wg : bords déchiquetés (130 jetons = 2 blocs + 2 rangées,
	// 130 clés = 4 tuiles + 2), attention croisée (70 → 37 clés), GQA (4 têtes pour 2 K/V), softcap.
	if (eng.attnFlashOk && eng.attnFullWgOk) {
		let bad: string | null = null;
		try {
			for (const [nT, kvLen, nH, nKv, softcap] of [[130, 130, 3, 3, 0], [70, 37, 4, 2, 0], [64, 200, 2, 2, 30]]) {
				const hd = 64, q = rand(nT * nH * hd), k = rand(kvLen * nKv * hd), v = rand(kvLen * nKv * hd);
				const got = await eng.attentionFullDirect(q, k, v, nT, nH, nKv, hd, kvLen, softcap, true);
				const ref = await eng.attentionFullDirect(q, k, v, nT, nH, nKv, hd, kvLen, softcap, false);
				if (!closeRel(got, ref)) { bad = `nT=${nT} kv=${kvLen} nH=${nH}/${nKv} softcap=${softcap}`; break; }
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.attnFlashOk = false; console.warn(`[selfValidate] attention flash KO (${bad}) : repli attention_full_wg.`); }
		else console.log('[selfValidate] attention tuilée flash OK (headDim 64, bords, croisée, GQA, softcap)');
	}

	// attention_full_wg vs attention_full : mêmes sorties exigées sur des formes RÉELLES de l'UNet —
	// self-attention headDim 64 (SD-Turbo), cross-attention kvLen 77, et headDim 160 (SDXS niveau
	// 1280ch, exerce le 3e scalaire d'accumulation) avec tuile partielle (kvLen non multiple de 64).
	// Gate NON BLOQUANT (motif convTiledOk) : un driver qui le rate bascule attnFullWgOk=false →
	// repli silencieux sur le kernel thread-par-tête, correct partout.
	if (eng.attnFullWgOk) {
		const wgCases = [
			{ nT: 70, kvL: 70, nH: 5, hd: 64 },   // self-attn SD-Turbo (tuile partielle : 70 % 64 ≠ 0)
			{ nT: 16, kvL: 77, nH: 5, hd: 64 },   // cross-attn vers le texte CLIP (77 tokens)
			{ nT: 9, kvL: 9, nH: 8, hd: 160 },    // SDXS 1280ch : headDim > 128 (acc2)
		];
		for (const c of wgCases) {
			const dd = c.nH * c.hd;
			const q = rand(c.nT * dd), k = rand(c.kvL * dd), v = rand(c.kvL * dd);
			const ref = await eng.attentionFull(q, k, v, c.nT, c.nH, c.nH, c.hd, c.kvL);
			const got = await eng.attentionFullWg(q, k, v, c.nT, c.nH, c.nH, c.hd, c.kvL);
			if (!closeRel(got, ref)) {
				eng.attnFullWgOk = false;
				console.warn(`[selfValidate] attention_full_wg KO sur ce GPU (hd=${c.hd}, kv=${c.kvL}) : repli sur attention_full (plus lent, même résultat).`);
				break;
			}
		}
	}

	return null;
}
