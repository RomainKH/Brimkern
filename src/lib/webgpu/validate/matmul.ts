// selfValidate — les matmuls : prefill (int4/int3/int8, tuiles), GEMV du décodage, v2, multi-lignes.
// Sections appelées DANS L'ORDRE par ../selfValidate.ts ; `false` = échec bloquant déjà consigné par
// kit.fail (le corps de chaque section est celui de l'ancienne fonction unique, déplacé tel quel).

import { quantizeQ4, dequantizeQ4, type Q4Tensor } from '../../brik/q4web';
import { quantizeQ8, dequantizeQ8, type Q8Tensor } from '../../brik/q8web';
import { quantizeQ3, dequantizeQ3 } from '../../brik/q3web';
import { f32ToF16 } from '../cpuRef';
import { dequantQ4KCpu } from '../cpuRef';
import type { WebGpuEngine } from '../kernels';
import type { Kit } from './kit';

type GPUAny = any;

// matmul f32 / int4 / int3 / int8 (GEMV, tuiles, v2) et conversion GGUF→BRIK par tranches.
export async function checkMatmul(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, close, rand } = kit;
	// matmul 3x4 · 4x5
	const m = 3, k = 4, n = 5;
	const A = rand(m * k), B = rand(k * n);
	const refMM = new Float32Array(m * n);
	for (let r = 0; r < m; r++)
		for (let c = 0; c < n; c++) {
			let s = 0;
			for (let i = 0; i < k; i++) s += A[r * k + i] * B[i * n + c];
			refMM[r * n + c] = s;
		}
	if (!close(await eng.matmul(A, B, m, k, n), refMM)) return fail('matmul');

	// matmul_t (y = a · wᵀ, weight stored [n,k] GGUF-style) — the matmul every real model
	// op goes through (transposed=true). Cover BOTH the vec4 path (k%4==0) and the scalar
	// fallback (k%4≠0), including the m=1 decode shape.
	{
		const refT = (a: Float32Array, wt: Float32Array, mm: number, kk: number, nn: number) => {
			const o = new Float32Array(mm * nn);
			for (let r = 0; r < mm; r++)
				for (let c = 0; c < nn; c++) {
					let s = 0;
					for (let i = 0; i < kk; i++) s += a[r * kk + i] * wt[c * kk + i];
					o[r * nn + c] = s;
				}
			return o;
		};
		const checkT = async (mm: number, kk: number, nn: number) => {
			const a = rand(mm * kk), wt = rand(nn * kk);
			return close(await eng.matmulT(a, wt, mm, kk, nn), refT(a, wt, mm, kk, nn));
		};
		if (!(await checkT(3, 8, 5))) return fail('matmulT.vec4(3,8,5)');
		if (!(await checkT(1, 16, 7))) return fail('matmulT.vec4(1,16,7)');
		if (!(await checkT(2, 6, 4))) return fail('matmulT.scalar(2,6,4)');

		// f16-weight matmul (BRIK fast path), where supported: weight rounded to f16, dot
		// product accumulated in f32. Error stays within the f16 weight-precision budget.
		if (eng.hasF16) {
			const m = 1, k = 16, n = 7;
			const a = rand(m * k), wt = rand(n * k);
			const wBuf = eng.uploadGpuF16(wt);
			const got = await eng.matmulT(a, wBuf, m, k, n, true);
			const ref = new Float32Array(m * n);
			for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[i] * wt[c * k + i]; ref[c] = s; }
			wBuf.destroy?.();
			// f16 weights → relative tolerance (closeRel isn't in scope yet here).
			const tolF16 = (x: Float32Array) => x.length === ref.length && x.every((v, i) => Math.abs(v - ref[i]) <= 3e-2 * (1 + Math.abs(ref[i])));
			if (!tolF16(got)) return fail('matmulT.f16');

			// Same, but the f16 weights are packed ON THE GPU (pack2x16float) from an f32 GPU buffer
			// — the build path that keeps f16 off the main thread. Must match within the f16 budget.
			const wf32 = eng.uploadGpu(wt);
			const wGpuPacked = eng.f32ToF16Gpu(wf32, n * k);
			const got2 = await eng.matmulT(a, wGpuPacked, m, k, n, true);
			wf32.destroy?.(); wGpuPacked.destroy?.();
			if (!tolF16(got2)) return fail('packf16');
		}

		// GEMM f16 TUILÉ (matmul_t_f16w_shared, prefill m ≥ 16) : mêmes sorties que le kernel f16
		// une-ligne-par-thread, exigées sur des formes à BORDS PARTIELS dans m, n ET k. La tuile
		// fait 32 lignes × 64 colonnes, le bloc k vaut 16 (k=48 est un multiple, k=40 non → dernier
		// bloc k incomplet). L'A/B se fait en basculant f16SharedOk, la référence étant le chemin
		// actuel. Gate NON BLOQUANT (motif convTiledOk) : un driver qui le rate repasse
		// f16SharedOk=false — même résultat, juste plus lent. Les deux kernels accumulent en f32
		// sur les MÊMES poids f16 : seul l'ordre de sommation diffère, d'où la tolérance serrée.
		if (eng.hasF16 && eng.f16SharedOk) {
			const shapes = [
				{ m: 20, k: 128, n: 18 }, // une seule tuile, largement incomplète dans m ET n
				{ m: 32, k: 64, n: 64 },  // tuile pleine exacte
				{ m: 70, k: 40, n: 130 }, // 3×3 tuiles à bords partiels + dernier bloc k incomplet
				{ m: 33, k: 48, n: 7 },   // n ≪ 64 (7 colonnes) : garde d'écriture par colonne
			];
			for (const s of shapes) {
				const a = rand(s.m * s.k), wt = rand(s.n * s.k);
				const wBuf = eng.uploadGpuF16(wt);
				const got = await eng.matmulT(a, wBuf, s.m, s.k, s.n, true); // → matmul_t_f16w_shared
				eng.f16SharedOk = false;
				const ref = await eng.matmulT(a, wBuf, s.m, s.k, s.n, true); // → matmul_t_f16w
				eng.f16SharedOk = true;
				wBuf.destroy?.();
				const same = got.length === ref.length && got.every((v, i) => Math.abs(v - ref[i]) <= 1e-3 * (1 + Math.abs(ref[i])));
				if (!same) {
					eng.f16SharedOk = false;
					console.warn(`[selfValidate] matmul_t_f16w_shared KO sur ce GPU (m=${s.m}, k=${s.k}, n=${s.n}) : repli sur matmul_t_f16w (plus lent, même résultat).`);
					break;
				}
			}
		}
	}

	// Fused q4web int4 matmul: quantize a random weight to q4, run matmul_t_q4, and check it
	// equals a · dequant(W)ᵀ (the same dequant the CPU codec produces). Gate for 4-bit weights.
	{
		const m = 1, k = 128, n = 6; // k % 32 == 0
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ4(W);
		const nibBuf = eng.uploadGpuRaw(q.nibbles);
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const mnBuf = eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength));
		const got = await eng.matmulQ4(a, nibBuf, scBuf, mnBuf, m, k, n);
		const Wd = dequantizeQ4(q);
		const ref = new Float32Array(m * n);
		for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[i] * Wd[c * k + i]; ref[c] = s; }
		nibBuf.destroy?.(); scBuf.destroy?.(); mnBuf.destroy?.();
		if (!close(got, ref)) return fail('matmulQ4');

		// GPU-side q4 quantize (quantize_q4): quantize W on the GPU, then (1) its codes must be the CPU
		// codec's to ±1 (cf. sameQuant), (2) the matmul must equal a · dequant(GPU codes)ᵀ exactly.
		const wf32 = eng.uploadGpu(W);
		const qg = eng.f32ToQ4Gpu(wf32, n * k);
		const gotG = await eng.matmulQ4(a, qg.nib, qg.sc, qg.mn, m, k, n);
		const gq = await readQ4(eng, qg, n * k);
		wf32.destroy?.(); qg.nib.destroy?.(); qg.sc.destroy?.(); qg.mn.destroy?.();
		const WdG = dequantizeQ4(gq), refG = new Float32Array(m * n);
		for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[i] * WdG[c * k + i]; refG[c] = s; }
		if (!sameQuant(q4Codes(gq), q4Codes(q), [gq.scales, gq.mins], [q.scales, q.mins]) || !close(gotG, refG)) return fail('quantize_q4');
	}

	// Fused q3web int3 matmul: quantize a random weight to q3, run matmul_t_q3, and check it equals
	// a · dequant(W)ᵀ (same dequant the CPU codec produces). Gate for 3-bit weights. m=5 exercises
	// the row guards (the one q3 kernel serves both decode and prefill).
	{
		const m = 5, k = 128, n = 6; // k % 32 == 0
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ3(W);
		const loBuf = eng.uploadGpuRaw(new Uint8Array(q.lo.buffer, q.lo.byteOffset, q.lo.byteLength));
		const hiBuf = eng.uploadGpuRaw(new Uint8Array(q.hi.buffer, q.hi.byteOffset, q.hi.byteLength));
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const mnBuf = eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength));
		const got = await eng.matmulQ3(a, loBuf, hiBuf, scBuf, mnBuf, m, k, n);
		const Wd = dequantizeQ3(q);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[r * k + i] * Wd[c * k + i]; ref[r * n + c] = s; }
		loBuf.destroy?.(); hiBuf.destroy?.(); scBuf.destroy?.(); mnBuf.destroy?.();
		if (!close(got, ref)) return fail('matmulQ3');
	}

	// Prefill q4 matmul (matmul_t_q4_tiled): 4 token rows per invocation; m=5 (full tile + 1-row
	// tail) exercises the row guards. Must equal the reference a · dequant(W) like the 1-row kernel.
	{
		const m = 5, k = 128, n = 6;
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ4(W);
		const nibBuf = eng.uploadGpuRaw(q.nibbles);
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const mnBuf = eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength));
		const got = await eng.matmulQ4Tiled(a, nibBuf, scBuf, mnBuf, m, k, n);
		const Wd = dequantizeQ4(q);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[r * k + i] * Wd[c * k + i]; ref[r * n + c] = s; }
		nibBuf.destroy?.(); scBuf.destroy?.(); mnBuf.destroy?.();
		if (!close(got, ref)) return fail('matmul_q4_tiled');
	}

	// GEMM q4 tuilé + bloqué en registres (matmul_t_q4_shared, tuile 32 lignes × 64 colonnes).
	// Trois formes : tuile largement incomplète (20×18), tuile pleine exacte (32×64), et 3×3 tuiles
	// à bords partiels des deux côtés (70×130) — c'est là que vivent les gardes d'écriture des
	// 8 accumulateurs. (k reste multiple de 32 = le groupe de quantification, donc jamais de bloc
	// k partiel.) Doit égaler a · dequant(W) exactement comme le kernel 1 ligne.
	for (const s of [{ m: 20, n: 18 }, { m: 32, n: 64 }, { m: 70, n: 130 }]) {
		const m = s.m, k = 128, n = s.n;
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ4(W);
		const nibBuf = eng.uploadGpuRaw(q.nibbles);
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const mnBuf = eng.uploadGpuRaw(new Uint8Array(q.mins.buffer, q.mins.byteOffset, q.mins.byteLength));
		const got = await eng.matmulQ4Shared(a, nibBuf, scBuf, mnBuf, m, k, n);
		const Wd = dequantizeQ4(q);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let cc = 0; cc < n; cc++) { let s2 = 0; for (let i = 0; i < k; i++) s2 += a[r * k + i] * Wd[cc * k + i]; ref[r * n + cc] = s2; }
		nibBuf.destroy?.(); scBuf.destroy?.(); mnBuf.destroy?.();
		if (!close(got, ref)) return fail(`matmul_q4_shared(${m},${n})`);
	}

	// Fused q8web int8 matmul: quantize a random weight to q8, run matmul_t_q8, and check it
	// equals a · dequant(W)ᵀ (the same dequant the CPU codec produces). Gate for the 8-bit tier.
	{
		const m = 1, k = 128, n = 6; // k % 32 == 0
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ8(W);
		const codesBuf = eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength));
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const got = await eng.matmulQ8(a, codesBuf, scBuf, m, k, n);
		const Wd = dequantizeQ8(q);
		const ref = new Float32Array(m * n);
		for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[i] * Wd[c * k + i]; ref[c] = s; }
		codesBuf.destroy?.(); scBuf.destroy?.();
		if (!close(got, ref)) return fail('matmulQ8');

		// GPU-side q8 quantize (quantize_q8): quantize W on the GPU, then (1) its codes must be the CPU
		// codec's to ±1 (cf. sameQuant), (2) the matmul must equal a · dequant(GPU codes)ᵀ exactly.
		// Gates the no-CPU-loop quantization path. Comparer le matmul à dequant(CPU) faisait tomber
		// ce gate BLOQUANT au hasard du tirage (modèle refusé au chargement) : un seul code voisin
		// coûte ~0,008 × une activation, la tolérance est de 1e-3 (graine 1, ROADMAP § 34.5).
		const wf32 = eng.uploadGpu(W);
		const qg = eng.f32ToQ8Gpu(wf32, n * k);
		const gotG = await eng.matmulQ8(a, qg.codes, qg.sc, m, k, n);
		const gq = await readQ8(eng, qg, n * k);
		wf32.destroy?.(); qg.codes.destroy?.(); qg.sc.destroy?.();
		const WdG = dequantizeQ8(gq), refG = new Float32Array(m * n);
		for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[i] * WdG[c * k + i]; refG[c] = s; }
		if (!sameQuant(gq.codes, q.codes, [gq.scales], [q.scales]) || !close(gotG, refG)) return fail('quantize_q8');
	}

	// Prefill q8 matmul (matmul_t_q8_tiled): 4 token rows per invocation. m=5 (a full 4-row tile +
	// a 1-row partial tail) exercises the row guards; must equal the reference a · dequant(W).
	// Gates the prefill fast path (recMatmulQ8 uses the tiled kernel for m >= 2).
	{
		const m = 5, k = 128, n = 6;
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ8(W);
		const codesBuf = eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength));
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const got = await eng.matmulQ8Tiled(a, codesBuf, scBuf, m, k, n);
		const Wd = dequantizeQ8(q);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let s = 0; for (let i = 0; i < k; i++) s += a[r * k + i] * Wd[c * k + i]; ref[r * n + c] = s; }
		codesBuf.destroy?.(); scBuf.destroy?.();
		if (!close(got, ref)) return fail('matmul_q8_tiled');
	}

	// GEMV du DÉCODAGE (matmul_t_q4_vec / matmul_t_q8_vec, m = 1) : mêmes sorties que les kernels
	// par lignes, exigées sur trois largeurs — n petit (une seule colonne de workgroups), n non
	// multiple de la taille de workgroup, et un k long (plusieurs tours de la foulée de 64 groupes).
	// C'est le kernel du chemin CHAUD (un token = tous les poids relus) : une erreur ici passerait
	// inaperçue en vitesse et corrompt chaque réponse.
	for (const sh of [{ k: 128, n: 6 }, { k: 128, n: 130 }, { k: 4096, n: 17 }]) {
		const k = sh.k, n = sh.n;
		const a = rand(k), W = rand(n * k);
		const q4 = quantizeQ4(W);
		const nibBuf = eng.uploadGpuRaw(q4.nibbles);
		const sc4 = eng.uploadGpuRaw(new Uint8Array(q4.scales.buffer, q4.scales.byteOffset, q4.scales.byteLength));
		const mn4 = eng.uploadGpuRaw(new Uint8Array(q4.mins.buffer, q4.mins.byteOffset, q4.mins.byteLength));
		const got4 = await eng.matmulQ4Vec(a, nibBuf, sc4, mn4, k, n);
		const W4 = dequantizeQ4(q4);
		const ref4 = new Float32Array(n);
		for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[i] * W4[c * k + i]; ref4[c] = acc; }
		nibBuf.destroy?.(); sc4.destroy?.(); mn4.destroy?.();
		if (!close(got4, ref4)) return fail(`matmul_q4_vec(${k},${n})`);

		const q8 = quantizeQ8(W);
		const codesBuf = eng.uploadGpuRaw(new Uint8Array(q8.codes.buffer, q8.codes.byteOffset, q8.codes.byteLength));
		const sc8 = eng.uploadGpuRaw(new Uint8Array(q8.scales.buffer, q8.scales.byteOffset, q8.scales.byteLength));
		const got8 = await eng.matmulQ8Vec(a, codesBuf, sc8, k, n);
		const W8 = dequantizeQ8(q8);
		const ref8 = new Float32Array(n);
		for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[i] * W8[c * k + i]; ref8[c] = acc; }
		codesBuf.destroy?.(); sc8.destroy?.();
		if (!close(got8, ref8)) return fail(`matmul_q8_vec(${k},${n})`);
	}

	// GEMM q8 tuilé + bloqué en registres (matmul_t_q8_shared) : mêmes trois formes que le q4 —
	// tuile 32×64 incomplète, pleine, puis 3×3 tuiles à bords partiels des deux côtés. Exerce les
	// gardes de bord et les deux barrières. (k multiple de 32 = le groupe de quant → jamais de bloc
	// k partiel.) Doit égaler a · dequant(W) comme le kernel 1 ligne.
	for (const sh of [{ m: 20, n: 18 }, { m: 32, n: 64 }, { m: 70, n: 130 }]) {
		const m = sh.m, k = 128, n = sh.n;
		const a = rand(m * k), W = rand(n * k);
		const q = quantizeQ8(W);
		const codesBuf = eng.uploadGpuRaw(new Uint8Array(q.codes.buffer, q.codes.byteOffset, q.codes.byteLength));
		const scBuf = eng.uploadGpuRaw(new Uint8Array(q.scales.buffer, q.scales.byteOffset, q.scales.byteLength));
		const got = await eng.matmulQ8Shared(a, codesBuf, scBuf, m, k, n);
		const Wd = dequantizeQ8(q);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let cc = 0; cc < n; cc++) { let s = 0; for (let i = 0; i < k; i++) s += a[r * k + i] * Wd[cc * k + i]; ref[r * n + cc] = s; }
		codesBuf.destroy?.(); scBuf.destroy?.();
		if (!close(got, ref)) return fail(`matmul_q8_shared(${m},${n})`);
	}

	// GEMM q8/q4 v2 (matmul_t_*_shared2, bloc 4×8 vec4, tuile 64 lignes × 128 colonnes) : gate NON
	// BLOQUANT qShared2Ok (motif f16SharedOk) — un driver qui le rate repasse sur v1, même résultat,
	// juste plus lent. Le risque de ce kernel est le TUILAGE et le dépôt transposé en composantes
	// vec4, pas la math — les formes visent donc : tuile pleine exacte (64×128), bords partiels des
	// deux côtés avec plusieurs tuiles (65×130), n ≪ 128 (gardes d'écriture par colonne, k=160 pour
	// varier les groupes d'échelle), et m juste au-dessus du seuil de dispatch avec un n à cheval
	// sur la 2e tuile de colonnes (70×200, k=96). Référence : a · dequant(W), comme v1.
	if (eng.qShared2Ok) {
		const shapes = [
			{ m: 64, k: 128, n: 128 },
			{ m: 65, k: 128, n: 130 },
			{ m: 100, k: 160, n: 18 },
			{ m: 70, k: 96, n: 200 },
		];
		for (const s of shapes) {
			const m = s.m, k = s.k, n = s.n;
			const a = rand(m * k), W = rand(n * k);
			const ref8 = new Float32Array(m * n);
			const q8 = quantizeQ8(W);
			const Wd8 = dequantizeQ8(q8);
			for (let r = 0; r < m; r++) for (let cc = 0; cc < n; cc++) { let s2 = 0; for (let i = 0; i < k; i++) s2 += a[r * k + i] * Wd8[cc * k + i]; ref8[r * n + cc] = s2; }
			const codesBuf = eng.uploadGpuRaw(new Uint8Array(q8.codes.buffer, q8.codes.byteOffset, q8.codes.byteLength));
			const sc8 = eng.uploadGpuRaw(new Uint8Array(q8.scales.buffer, q8.scales.byteOffset, q8.scales.byteLength));
			const got8 = await eng.matmulQ8Shared2(a, codesBuf, sc8, m, k, n);
			codesBuf.destroy?.(); sc8.destroy?.();
			const q4 = quantizeQ4(W);
			const Wd4 = dequantizeQ4(q4);
			const ref4 = new Float32Array(m * n);
			for (let r = 0; r < m; r++) for (let cc = 0; cc < n; cc++) { let s2 = 0; for (let i = 0; i < k; i++) s2 += a[r * k + i] * Wd4[cc * k + i]; ref4[r * n + cc] = s2; }
			const nibBuf = eng.uploadGpuRaw(q4.nibbles);
			const sc4 = eng.uploadGpuRaw(new Uint8Array(q4.scales.buffer, q4.scales.byteOffset, q4.scales.byteLength));
			const mn4 = eng.uploadGpuRaw(new Uint8Array(q4.mins.buffer, q4.mins.byteOffset, q4.mins.byteLength));
			const got4 = await eng.matmulQ4Shared2(a, nibBuf, sc4, mn4, m, k, n);
			nibBuf.destroy?.(); sc4.destroy?.(); mn4.destroy?.();
			if (!close(got8, ref8) || !close(got4, ref4)) {
				eng.qShared2Ok = false;
				console.warn(`[selfValidate] matmul_t_q8/q4_shared2 KO sur ce GPU (m=${m}, k=${k}, n=${n}) : repli sur les tuiles 32×64 v1 (plus lentes, même résultat).`);
				break;
			}
		}
	}

	// Chunked GGUF→BRIK conversion must byte-match the single-pass path. This guards the chunk
	// loop's offset math — what keeps large tensors (token_embd ~1 GB in f32) from silently
	// corrupting against the storage-buffer-binding cap (the GGUF→BRIK "token salad" bug). Force
	// many small chunks on a tiny tensor with a partial tail.
	{
		const cn = 32 * 51; // 1632 elems, 51 groups; chunk of 256 → 7 chunks (last partial)
		const cw = rand(cn);
		const cb = new Uint8Array(cw.buffer, cw.byteOffset, cw.byteLength);
		const eqBytes = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
		if (!eqBytes(await eng.quantizeToBytes('F32', cb, cn, 'q8'), await eng.quantizeToBytes('F32', cb, cn, 'q8', 256))) return fail('quantize_chunk_q8');
		if (!eqBytes(await eng.quantizeToBytes('F32', cb, cn, 'q4'), await eng.quantizeToBytes('F32', cb, cn, 'q4', 256))) return fail('quantize_chunk_q4');
	}
	return true;
}

// GEMV multi-lignes « 4 colonnes » (gate non bloquant).
export async function checkGemvMulti(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
	// GEMV multi-lignes (non bloquant) : int8 et Q4_K natif, m = 2, 3, 5, 8, k = 2 560 et 10 240
	// (plusieurs tours de lanes), contre le produit CPU sur les MÊMES poids déquantifiés.
	if (eng.gemvMOk) {
		const G = globalThis as any;
		let bad: string | null = null;
		// Ces formes (m = 2 à 8) passeraient par le GEMV tuilé (§ 34.8) : il a son propre test,
		// celui-ci juge les « 4 colonnes », qui restent le repli quand gemvRtOk tombe.
		const rtSaved = eng.gemvRtOk;
		eng.gemvRtOk = false;
		try {
			for (const [kind, m, k, n] of [['q8', 1, 2560, 37], ['q8', 2, 2560, 37], ['q4k', 2, 10240, 7], ['q8', 2, 10240, 7], ['q8', 8, 10240, 5], ['q4k', 1, 2560, 29], ['q4k', 3, 2560, 29], ['q4k', 8, 10240, 5], ['q8', 5, 2560, 11], ['q4', 1, 2560, 33], ['q4', 4, 10240, 6]] as ['q8' | 'q4k' | 'q4', number, number, number][]) {
				let w: GPUAny, wf: Float32Array;
				if (kind === 'q4') {
					wf = rand(n * k);
					const f = eng.uploadGpu(wf);
					w = eng.f32ToQ4Gpu(f, n * k);
					f.destroy?.();
					// Référence sur les poids que le GPU a RÉELLEMENT quantifiés (relus), pas sur ceux du
					// codec CPU : sur une quasi-égalité les deux choisissent deux codes voisins, et un seul
					// écart vaut un pas int4 (~0,13) × une activation, au-dessus de la tolérance (~0,04).
					// Le quantificateur GPU a son propre gate (quantize_q4) ; celui-ci juge le GEMV.
					wf = dequantizeQ4(await readQ4(eng, w, n * k));
				} else if (kind === 'q8') {
					wf = rand(n * k);
					const f = eng.uploadGpu(wf);
					w = eng.f32ToQ8Gpu(f, n * k);
					f.destroy?.();
					// Référence sur les codes que le GPU a RÉELLEMENT écrits (relus), comme pour q4 : le
					// codec CPU prend parfois le code voisin sur une quasi-égalité, et sur NVIDIA (1/s par
					// approximation matérielle) assez souvent pour sortir de la tolérance — ce gate tombait
					// sur la RTX 3060 et sur WARP, toujours au cas q8 (2026-12-13), kernel hors de cause.
					wf = dequantizeQ8(await readQ8(eng, w, n * k));
				} else {
					const nb = (n * k) / 256, b = new Uint8Array(nb * 144);
					for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
					for (let j = 0; j < nb; j++) { const dv = new DataView(b.buffer, j * 144); dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
					wf = dequantQ4KCpu(b, nb);
					w = eng.uploadKq('Q4_K', b);
				}
				const a = rand(m * k);
				const ref = new Float32Array(m * n);
				for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[r * k + i] * wf[c * k + i]; ref[r * n + c] = acc; }
				const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recMM(enc, trash, ab, w, m, k, n, false);
				const read = eng.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
				eng.device.queue.submit([enc.finish()]);
				await read.mapAsync(G.GPUMapMode.READ);
				const got = new Float32Array(read.getMappedRange().slice(0));
				read.unmap(); read.destroy();
				destroyWeightHandle(w);
				eng.release([...trash, ab]);
				let mx = 0; for (const v of ref) mx = Math.max(mx, Math.abs(v));
				if (!got.every((v, i) => Math.abs(v - ref[i]) <= 2e-3 * (mx + 1))) { bad = `${kind} m=${m} k=${k} n=${n}`; break; }
			}
		} catch (e) { bad = String(e); } finally { eng.gemvRtOk = rtSaved; }
		if (bad) { eng.gemvMOk = false; console.error(`[selfValidate] GEMV 4 colonnes KO (${bad}) : repli sur matmul_t_*_vec (m = 1) et les kernels de prefill (m ≥ 2).`); }
		else console.log('[selfValidate] GEMV 4 colonnes OK (int8, q4, Q4_K natif, m = 1 à 8)');
	}
	return true;
}

// GEMV tuilé en registres (§ 34.8, gate non bloquant) : int8 et Q4_K natif, m = 2 à 16, n NON
// multiple de C (colonnes de bord), k sur un et plusieurs tours de voies, contre le CPU sur les
// MÊMES poids déquantifiés. Les formes réelles de LFM2.5-1.2B (k 2 048 / 8 192) y sont.
export async function checkGemvTiled(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
	if (!eng.gemvRtOk) return true;
	const G = globalThis as any;
	let bad: string | null = null;
	try {
		const cases: ['q8' | 'q4k', number, number, number][] = [
			['q4k', 2, 2048, 9], ['q4k', 3, 2048, 7], ['q4k', 5, 10240, 6], ['q4k', 8, 2048, 13], ['q4k', 9, 2048, 5], ['q4k', 12, 4096, 3], ['q4k', 16, 2048, 5],
			['q8', 2, 2048, 11], ['q8', 4, 8192, 6], ['q8', 7, 2048, 9], ['q8', 8, 2560, 5], ['q8', 10, 8192, 3], ['q8', 16, 2048, 7],
		];
		for (const [kind, m, k, n] of cases) {
			let w: GPUAny, wf: Float32Array;
			if (kind === 'q8') {
				wf = rand(n * k);
				const f = eng.uploadGpu(wf);
				w = eng.f32ToQ8Gpu(f, n * k);
				f.destroy?.();
				wf = dequantizeQ8(await readQ8(eng, w, n * k)); // codes GPU relus (cf. checkGemvMulti)
			} else {
				const nb = (n * k) / 256, b = new Uint8Array(nb * 144);
				for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
				for (let j = 0; j < nb; j++) { const dv = new DataView(b.buffer, j * 144); dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
				wf = dequantQ4KCpu(b, nb);
				w = eng.uploadKq('Q4_K', b);
			}
			const a = rand(m * k);
			const ref = new Float32Array(m * n);
			for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[r * k + i] * wf[c * k + i]; ref[r * n + c] = acc; }
			const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
			const trash: GPUAny[] = [];
			const enc = eng.device.createCommandEncoder();
			const out = eng.recMM(enc, trash, ab, w, m, k, n, false);
			const read = eng.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
			enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
			eng.device.queue.submit([enc.finish()]);
			await read.mapAsync(G.GPUMapMode.READ);
			const got = new Float32Array(read.getMappedRange().slice(0));
			read.unmap(); read.destroy();
			destroyWeightHandle(w);
			eng.release([...trash, ab]);
			let mx = 0; for (const v of ref) mx = Math.max(mx, Math.abs(v));
			if (!got.every((v, i) => Math.abs(v - ref[i]) <= 2e-3 * (mx + 1))) { bad = `${kind} m=${m} k=${k} n=${n}`; break; }
		}
	} catch (e) { bad = String(e); }
	if (bad) { eng.gemvRtOk = false; console.error(`[selfValidate] GEMV tuilé KO (${bad}) : repli sur les GEMV 4 colonnes et les kernels de prefill (m = 2 à 16).`); }
	else console.log('[selfValidate] GEMV tuilé OK (int8, Q4_K natif, m = 2 à 16)');
	return true;
}

// Ce que quantize_q4 / quantize_q8 ont RÉELLEMENT écrit, relu dans la forme du codec CPU (mêmes
// dispositions : quartets bas = indices pairs, codes int8 dans l'ordre, une f16 par groupe de 32).
// GEMV tuilé du DÉCODAGE (m = 1, gate non bloquant) : int4 BRIK, int8 et Q4_K natif, contre le CPU sur
// les poids que le GPU a réellement (codes relus pour q4/q8). n NON multiple de GEMV_RT1_COLS
// (colonnes de bord), n < C, un et plusieurs tours de voies, formes de Qwen 3 4B (k 2 560 / 9 728).
export async function checkGemvRt1(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
	if (!eng.gemvRt1Ok) return true;
	const G = globalThis as any;
	let bad: string | null = null;
	try {
		const cases: ['q4' | 'q8' | 'q4k', number, number][] = [
			['q4', 2560, 37], ['q4', 9728, 11], ['q4', 4096, 3], ['q4', 2048, 8],
			['q8', 2560, 37], ['q8', 9728, 9], ['q8', 2048, 5],
			['q4k', 2560, 29], ['q4k', 10240, 7], ['q4k', 2048, 3],
		];
		for (const [kind, k, n] of cases) {
			let w: GPUAny, wf: Float32Array;
			if (kind === 'q4') {
				const f = eng.uploadGpu(rand(n * k));
				w = eng.f32ToQ4Gpu(f, n * k);
				f.destroy?.();
				wf = dequantizeQ4(await readQ4(eng, w, n * k));
			} else if (kind === 'q8') {
				const f = eng.uploadGpu(rand(n * k));
				w = eng.f32ToQ8Gpu(f, n * k);
				f.destroy?.();
				wf = dequantizeQ8(await readQ8(eng, w, n * k));
			} else {
				const nb = (n * k) / 256, b = new Uint8Array(nb * 144);
				for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
				for (let j = 0; j < nb; j++) { const dv = new DataView(b.buffer, j * 144); dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
				wf = dequantQ4KCpu(b, nb);
				w = eng.uploadKq('Q4_K', b);
			}
			const a = rand(k);
			const ref = new Float32Array(n);
			for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[i] * wf[c * k + i]; ref[c] = acc; }
			const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
			const trash: GPUAny[] = [];
			const enc = eng.device.createCommandEncoder();
			const out = eng.recMM(enc, trash, ab, w, 1, k, n, false);
			const read = eng.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
			enc.copyBufferToBuffer(out, 0, read, 0, n * 4);
			eng.device.queue.submit([enc.finish()]);
			await read.mapAsync(G.GPUMapMode.READ);
			const got = new Float32Array(read.getMappedRange().slice(0));
			read.unmap(); read.destroy();
			destroyWeightHandle(w);
			eng.release([...trash, ab]);
			let mx = 0; for (const v of ref) mx = Math.max(mx, Math.abs(v));
			if (!got.every((v, i) => Math.abs(v - ref[i]) <= 2e-3 * (mx + 1))) { bad = `${kind} k=${k} n=${n}`; break; }
		}
	} catch (e) { bad = String(e); }
	if (bad) { eng.gemvRt1Ok = false; console.error(`[selfValidate] GEMV tuilé du décodage KO (${bad}) : repli sur matmul_t_*_vec.`); }
	else console.log('[selfValidate] GEMV tuilé du décodage OK (int4, int8, Q4_K natif, m = 1)');
	return true;
}

async function readQ4(eng: WebGpuEngine, q: { nib: GPUAny; sc: GPUAny; mn: GPUAny }, nElems: number): Promise<Q4Tensor> {
	const groups = nElems / 32, sz = Math.ceil(groups / 2) * 4;
	const [nib, sc, mn] = await Promise.all([readBytes(eng, q.nib, nElems / 2), readBytes(eng, q.sc, sz), readBytes(eng, q.mn, sz)]);
	return { nibbles: new Uint8Array(nib), scales: new Uint16Array(sc, 0, groups), mins: new Uint16Array(mn, 0, groups), nElems };
}
async function readQ8(eng: WebGpuEngine, q: { codes: GPUAny; sc: GPUAny }, nElems: number): Promise<Q8Tensor> {
	const groups = nElems / 32;
	const [codes, sc] = await Promise.all([readBytes(eng, q.codes, nElems), readBytes(eng, q.sc, Math.ceil(groups / 2) * 4)]);
	return { codes: new Int8Array(codes), scales: new Uint16Array(sc, 0, groups), nElems };
}
const q4Codes = (q: Q4Tensor): Uint8Array => Uint8Array.from({ length: q.nElems }, (_, i) => (i & 1) ? q.nibbles[i >> 1] >> 4 : q.nibbles[i >> 1] & 0xf);

// Quantificateur GPU contre codec CPU : le GPU multiplie par 1/s en f32 et arrondit les demis au
// pair (round WGSL), le CPU divise en f64 et arrondit les demis vers le haut (Math.round). Sur une
// quasi-égalité ils prennent deux codes VOISINS, tous deux justes ; l'échelle f16 peut aussi tomber
// à 1 ulp (arrondi de pack2x16float). Au-delà de ±1, le quantificateur est faux.
function sameQuant(gpu: ArrayLike<number>, cpu: ArrayLike<number>, gpuF16: Uint16Array[], cpuF16: Uint16Array[]): boolean {
	if (gpu.length !== cpu.length) return false;
	for (let i = 0; i < gpu.length; i++) if (Math.abs(gpu[i] - cpu[i]) > 1) return false;
	return gpuF16.every((g, j) => g.length === cpuF16[j].length && g.every((b, i) => Math.abs(b - cpuF16[j][i]) <= 1));
}

// Copie d'un buffer GPU (STORAGE_USAGE porte COPY_SRC) relue côté CPU.
async function readBytes(eng: WebGpuEngine, buf: GPUAny, size: number): Promise<ArrayBuffer> {
	const G = globalThis as any;
	const r = eng.device.createBuffer({ size, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	const enc = eng.device.createCommandEncoder();
	enc.copyBufferToBuffer(buf, 0, r, 0, size);
	eng.device.queue.submit([enc.finish()]);
	await r.mapAsync(G.GPUMapMode.READ);
	const out = r.getMappedRange().slice(0);
	r.unmap(); r.destroy();
	return out;
}

// Libère un handle de poids GPU quelle que soit sa forme (buffer, {codes,sc}, {nib,sc,mn}, {kq,buf}).
function destroyWeightHandle(w: any): void {
	if (!w) return;
	if (w.kq) w.buf?.destroy?.();
	else if (w.codes) { w.codes.destroy?.(); w.sc?.destroy?.(); }
	else if (w.nib) { w.nib.destroy?.(); w.sc?.destroy?.(); w.mn?.destroy?.(); }
	else w.destroy?.();
}
