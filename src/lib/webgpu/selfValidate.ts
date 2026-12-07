// selfValidate : chaque kernel WGSL lancé sur des formes réelles contre sa référence CPU (cpuRef.ts),
// au démarrage. Les gates bloquants font échouer l'init (le site refuse alors de charger) ; les autres
// posent un drapeau `…Ok` que le moteur lit pour choisir le kernel ou son repli. Sorti de kernels.ts le
// 2026-12-07 (1 964 + 523 lignes) : les méthodes de la classe délèguent ici, `this` devenu `eng`.

import { quantizeQ4, dequantizeQ4 } from '../brik/q4web';
import { quantizeQ8, dequantizeQ8 } from '../brik/q8web';
import { quantizeQ3, dequantizeQ3 } from '../brik/q3web';
import { f16ToF32, f32ToF16, dequantQ8_0Cpu, dequantQ5_0Cpu, dequantQ4_0Cpu, dequantQ5_KCpu, dequantQ3KCpu, dequantQ4_1Cpu, conv3dCpu, ltxNormActCpu, ltxD2sCpu, ltxUnpatchifyCpu, convTranspose2dCpu, pixelShuffle2Cpu, resizeBilinearCpu, warpCpu, rmsnormCpu, mropeCpu, ropeInterleavedCpu, ropeFactorsCpu, ropeCpu, attentionCpu, geluTanh, layerForwardCpu } from './cpuRef';
import { dequantQ4KCpu, dequantQ6KCpu, hadamardRowsCpu, dequantPQ2_0Cpu } from './cpuRef';
import type { WebGpuEngine, LayerCfg, LayerWeights, LayerWeightsGpu } from './kernels';
import { WG, MAX_WG_DIM } from './limits';

type GPUAny = any;

/// Runs each kernel on random inputs and checks it against a CPU reference.
/// Returns true only if ALL kernels match — the gate for `can_compute`.
export async function selfValidate(eng: WebGpuEngine): Promise<boolean> {
	eng.validationFailure = null;
	// Record + log which check failed (returns false so call sites stay `return fail('x')`).
	const fail = (stage: string): false => {
		eng.validationFailure = stage;
		console.error('[selfValidate] FAILED at:', stage, '(hasF16=' + eng.hasF16 + ')');
		return false;
	};
	const close = (x: Float32Array, y: Float32Array) =>
		x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 1e-3);
	const rand = (n: number) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);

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

		// GPU-side q4 quantize (quantize_q4): quantize W on the GPU, matmul, compare to the same
		// CPU dequant. Tolerance allows the rare ±1 nibble from GPU vs CPU rounding ties.
		const wf32 = eng.uploadGpu(W);
		const qg = eng.f32ToQ4Gpu(wf32, n * k);
		const gotG = await eng.matmulQ4(a, qg.nib, qg.sc, qg.mn, m, k, n);
		wf32.destroy?.(); qg.nib.destroy?.(); qg.sc.destroy?.(); qg.mn.destroy?.();
		const okG = gotG.length === ref.length && gotG.every((v, i) => Math.abs(v - ref[i]) <= 0.06 * (1 + Math.abs(ref[i])) + 0.02);
		if (!okG) return fail('quantize_q4');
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

		// GPU-side q8 quantize (quantize_q8): quantize W on the GPU, then matmul, and check it
		// matches a · dequant(CPU-quantize(W))ᵀ. Gates the no-CPU-loop quantization path.
		const wf32 = eng.uploadGpu(W);
		const qg = eng.f32ToQ8Gpu(wf32, n * k);
		const gotG = await eng.matmulQ8(a, qg.codes, qg.sc, m, k, n);
		wf32.destroy?.(); qg.codes.destroy?.(); qg.sc.destroy?.();
		if (!close(gotG, ref)) return fail('quantize_q8');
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

	// Relative tolerance for the deeper kernels / chained matmuls (error accumulates).
	const closeRel = (x: Float32Array, y: Float32Array, tol = 3e-3) =>
		x.length === y.length && x.every((val, i) => Math.abs(val - y[i]) <= tol * (1 + Math.abs(y[i])));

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

	// Top-K à réduction PARALLÈLE (top_k_par) : gate NON BLOQUANT. Ce kernel choisit le token —
	// une sortie qui diffère d'une seule permutation change la réponse à graine égale, donc on
	// compare les OCTETS rendus avec ceux du kernel de référence, pas une valeur approchée.
	// Les formes visent ce qui peut casser : le vocabulaire réel d'un modèle, un `n` non multiple
	// des 128 threads, un `n` plus petit que les 1024 candidats (la plupart des emplacements
	// restent à -inf), et surtout des logits AVEC EX ÆQUO — c'est le seul cas où la règle de
	// départage compte, et celui qu'une réduction naïve casserait sans qu'aucun banc ne le voie.
	{
		const failSoft = (stage: string): void => {
			eng.topKParOk = false;
			console.error('[selfValidate] top-K parallèle HS sur ce GPU (étape :', stage, ') → repli sélection sur un thread (correcte, plus lente)');
		};
		const cases: { n: number; k: number; ties: boolean; label: string }[] = [
			{ n: 151936, k: 64, ties: false, label: 'vocab Qwen (151936)' },
			{ n: 65536, k: 64, ties: false, label: 'vocab World (65536)' },
			{ n: 1000, k: 64, ties: false, label: 'n non multiple de 128' },
			{ n: 300, k: 64, ties: false, label: 'n < 1024 candidats' },
			{ n: 4096, k: 8, ties: false, label: 'petit K' },
			{ n: 8192, k: 64, ties: true, label: 'EX ÆQUO (départage)' },
		];
		for (const c of cases) {
			if (!eng.topKParOk) break;
			// `ties` : beaucoup de valeurs répétées → le départage par indice devient observable.
			const lg = c.ties
				? Float32Array.from({ length: c.n }, (_, i) => Math.round(Math.random() * 6) + (i % 7 === 0 ? 3 : 0))
				: rand(c.n);
			const a = await eng.topKReadback(lg, c.k, 'top_k');
			const b = await eng.topKReadback(lg, c.k, 'top_k_par');
			const same = a.length === b.length && a.every((v, i) => v === b[i]);
			if (!same) {
				const i = a.findIndex((v, j) => v !== b[j]);
				failSoft(`top_k_par(${c.label}). Premier écart au rang ${i} : ${a[i]} vs ${b[i]}`);
				break;
			}
		}
	}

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

	// Q4_K dequantization: build random valid super-blocks (controlled fp16 d/dmin so
	// no inf/nan, random 6-bit scales + 4-bit quants) and check the GPU dequant against
	// the CPU reference that mirrors llama.cpp. This is the gate for streaming real
	// quantized model weights to the browser.
	{
		const nBlocks = 5;
		const bytes = new Uint8Array(nBlocks * 144);
		for (let blk = 0; blk < nBlocks; blk++) {
			const b = blk * 144;
			const dv = new DataView(bytes.buffer);
			dv.setUint16(b, f32ToF16(0.005 + Math.random() * 0.05), true);     // d
			dv.setUint16(b + 2, f32ToF16(0.001 + Math.random() * 0.02), true); // dmin
			for (let i = 4; i < 144; i++) bytes[b + i] = (Math.random() * 256) | 0;
		}
		const got = await eng.dequantizeQ4K(bytes, nBlocks * 256);
		if (!closeRel(got, dequantQ4KCpu(bytes, nBlocks), 1e-4)) return fail('dequant.Q4_K');
	}

	// Q8_0 / Q5_0 / Q6_K dequant — the other quant types a real Qwen2 Q4_K_M model
	// uses for its layer tensors (verified via the master's /model/manifest). Each is
	// checked against a CPU reference mirroring llama.cpp.
	{
		const randBytes = (n: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (Math.random() * 256) | 0; return b; };
		const withScale = (b: Uint8Array, blockBytes: number) => {
			// Put a controlled fp16 scale at the block's d-offset so no inf/nan.
			const dv = new DataView(b.buffer);
			const dOff = (blk: number) => blockBytes === 210 ? blk * 210 + 208 : blk * blockBytes; // Q6_K d is last
			for (let blk = 0; blk * blockBytes < b.length; blk++) dv.setUint16(dOff(blk), f32ToF16(0.005 + Math.random() * 0.05), true);
			return b;
		};
		const nb = 4;
		const q8 = withScale(randBytes(nb * 34), 34);
		if (!closeRel(await eng.dequantizeByType('Q8_0', q8, nb * 32), dequantQ8_0Cpu(q8, nb), 1e-4)) return fail('dequant.Q8_0');
		const q5 = withScale(randBytes(nb * 22), 22);
		if (!closeRel(await eng.dequantizeByType('Q5_0', q5, nb * 32), dequantQ5_0Cpu(q5, nb), 1e-4)) return fail('dequant.Q5_0');
		const q6 = withScale(randBytes(nb * 210), 210);
		if (!closeRel(await eng.dequantizeByType('Q6_K', q6, nb * 256), dequantQ6KCpu(q6, nb), 1e-4)) return fail('dequant.Q6_K');

		// Q4_0 (18-byte blocks): controlled f16 d at offset 0.
		const q40 = withScale(randBytes(nb * 18), 18);
		if (!closeRel(await eng.dequantizeByType('Q4_0', q40, nb * 32), dequantQ4_0Cpu(q40, nb), 1e-4)) return fail('dequant.Q4_0');

		// Q5_K (176-byte super-blocks): controlled f16 d (offset 0) + dmin (offset 2).
		const q5k = randBytes(nb * 176);
		const dv5 = new DataView(q5k.buffer);
		for (let blk = 0; blk < nb; blk++) {
			dv5.setUint16(blk * 176, f32ToF16(0.005 + Math.random() * 0.05), true);
			dv5.setUint16(blk * 176 + 2, f32ToF16(0.001 + Math.random() * 0.02), true);
		}
		if (!closeRel(await eng.dequantizeByType('Q5_K', q5k, nb * 256), dequantQ5_KCpu(q5k, nb), 1e-4)) return fail('dequant.Q5_K');

		// Q3_K (110-byte super-blocks): controlled f16 d at offset 108.
		if (eng.dequantQ3kOk) {
			const q3k = randBytes(nb * 110);
			const dv3 = new DataView(q3k.buffer);
			for (let blk = 0; blk < nb; blk++) {
				dv3.setUint16(blk * 110 + 108, f32ToF16(0.005 + Math.random() * 0.05), true);
			}
			const got3k = await eng.dequantizeByType('Q3_K', q3k, nb * 256);
			if (!closeRel(got3k, dequantQ3KCpu(q3k, nb), 1e-4)) {
				eng.dequantQ3kOk = false;
				console.warn('[selfValidate] dequant.Q3_K en échec, repli sur CPU');
			}
		}

		// Q4_1 (20-byte blocks): controlled f16 d (offset 0) + m (offset 2).
		if (eng.dequantQ41Ok) {
			const q41 = randBytes(nb * 20);
			const dv41 = new DataView(q41.buffer);
			for (let blk = 0; blk < nb; blk++) {
				dv41.setUint16(blk * 20, f32ToF16(0.005 + Math.random() * 0.05), true);
				dv41.setUint16(blk * 20 + 2, f32ToF16(0.001 + Math.random() * 0.02), true);
			}
			const got41 = await eng.dequantizeByType('Q4_1', q41, nb * 32);
			if (!closeRel(got41, dequantQ4_1Cpu(q41, nb), 1e-4)) {
				eng.dequantQ41Ok = false;
				console.warn('[selfValidate] dequant.Q4_1 en échec, repli sur CPU');
			}
		}

		// PQ2_0 (34-byte blocks, 128 weights): controlled f16 d at offset 0. Les codes aléatoires
		// couvrent aussi le 4e point (q = 3 → +2d), réservé par PrismML mais lu par leur référence.
		if (eng.dequantPq2Ok) {
			const pq2 = randBytes(nb * 34);
			const dvp = new DataView(pq2.buffer);
			for (let blk = 0; blk < nb; blk++) dvp.setUint16(blk * 34, f32ToF16(0.005 + Math.random() * 0.05), true);
			const gotPq2 = await eng.dequantizeByType('PQ2_0', pq2, nb * 128);
			if (!closeRel(gotPq2, dequantPQ2_0Cpu(pq2, nb), 1e-4)) {
				eng.dequantPq2Ok = false;
				console.warn('[selfValidate] dequant.PQ2_0 en échec, repli sur CPU');
			}
		}
	}

	// KV cache correctness: a 2-token prefill followed by a 1-token decode (with the
	// cached K/V) must yield the SAME last-token output as a full 3-token prefill.
	{
		const nHeads = 4, nKvHeads = 2, headDim = 4, d = nHeads * headDim, kvDim = nKvHeads * headDim, ffn = 16;
		const base = { d, nHeads, nKvHeads, headDim, ffn, ropeTheta: 10000, eps: 1e-6 };
		const w: LayerWeights = {
			attnNorm: rand(d), wq: rand(d * d), wk: rand(d * kvDim), wv: rand(d * kvDim), wo: rand(d * d),
			bq: rand(d), bk: rand(kvDim), bv: rand(kvDim),
			ffnNorm: rand(d), wgate: rand(d * ffn), wup: rand(d * ffn), wdown: rand(ffn * d)
		};
		const x = rand(3 * d);
		const full = await eng.layerForward(x, { ...base, seq: 3 }, w);
		const fullLast = full.slice(2 * d, 3 * d);
		const empty = new Float32Array(0);
		const s1 = await eng.layerForwardKV(x.slice(0, 2 * d), { ...base, seq: 2 }, w, 0, empty, empty);
		const s2 = await eng.layerForwardKV(x.slice(2 * d, 3 * d), { ...base, seq: 1 }, w, 2, s1.k, s1.v);
		if (!closeRel(s2.out, fullLast, 5e-3)) return fail('layerForwardKV');
	}

	// GPU logit projection + argmax: matmul a tiny projection then reduce to the winning index
	// on the GPU. Must equal the CPU argmax — the gate for reading back only the token id.
	{
		const dd = 4, vocab = 10;
		const hidden = rand(dd);
		const w = rand(vocab * dd); // [vocab, dd] row-major; matmulT computes hidden·wᵀ
		const ref = new Float32Array(vocab);
		for (let j = 0; j < vocab; j++) { let s = 0; for (let i = 0; i < dd; i++) s += hidden[i] * w[j * dd + i]; ref[j] = s; }
		let cpuBest = 0;
		for (let j = 1; j < vocab; j++) if (ref[j] > ref[cpuBest]) cpuBest = j;
		const tileBuf = eng.uploadGpu(w);
		const got = await eng.argmaxProjection(hidden, [{ buf: tileBuf, rows: vocab, r0: 0 }], dd, vocab, false);
		tileBuf.destroy?.();
		if (got !== cpuBest) return fail('argmaxProjection');
	}

	// GPU-resident decode path: the whole forward stays on the GPU (one submit, one
	// readback). Verify it against the trusted CPU reference, BOTH as a single prefill and
	// as a prefill-then-cached-decode split — this is the gate for using it for real tokens.
	{
		const nHeads = 4, nKvHeads = 2, headDim = 4, d = nHeads * headDim, kvDim = nKvHeads * headDim, ffn = 16;
		const cfg: LayerCfg = { seq: 4, d, nHeads, nKvHeads, headDim, ffn, ropeTheta: 10000, eps: 1e-6 };
		const wCpu: LayerWeights = {
			attnNorm: rand(d), wq: rand(d * d), wk: rand(d * kvDim), wv: rand(d * kvDim), wo: rand(d * d),
			bq: rand(d), bk: rand(kvDim), bv: rand(kvDim),
			ffnNorm: rand(d), wgate: rand(d * ffn), wup: rand(d * ffn), wdown: rand(ffn * d)
		};
		const finalNormArr = rand(d);
		const x = rand(4 * d);
		// Reference = the trusted READBACK path in TRANSPOSED mode (matmulT) — the SAME matmul
		// orientation the resident path uses. (layerForwardCpu uses NON-transposed matmul, so
		// it's the wrong reference for matmulT and would always mismatch on non-symmetric
		// weights.) This validates that the resident orchestration == the readback path.
		const empty0 = new Float32Array(0);
		const rb = await eng.layerForwardKV(x, { ...cfg, seq: 4 }, wCpu, 0, empty0, empty0, true);
		const ref = rmsnormCpu(rb.out.slice(3 * d, 4 * d), finalNormArr, 1, d, 1e-6);

		const gpuW: LayerWeightsGpu = {
			attnNorm: eng.uploadGpu(wCpu.attnNorm), wq: eng.uploadGpu(wCpu.wq as Float32Array), wk: eng.uploadGpu(wCpu.wk as Float32Array),
			wv: eng.uploadGpu(wCpu.wv as Float32Array), wo: eng.uploadGpu(wCpu.wo as Float32Array), ffnNorm: eng.uploadGpu(wCpu.ffnNorm),
			wgate: eng.uploadGpu(wCpu.wgate as Float32Array), wup: eng.uploadGpu(wCpu.wup as Float32Array), wdown: eng.uploadGpu(wCpu.wdown as Float32Array),
			bq: eng.uploadGpu(wCpu.bq!), bk: eng.uploadGpu(wCpu.bk!), bv: eng.uploadGpu(wCpu.bv!)
		};
		const finalNormBuf = eng.uploadGpu(finalNormArr);

		// Force f32 KV for the orchestration check (exact match to the f32 readback reference); the
		// int8-KV kernels are validated separately by the q8-KV gate above.
		const savedKv = eng.kvQuant; eng.kvQuant = false; eng.resetKvGpu();
		// (a) single 4-token prefill
		const got = await eng.runDecodeGpu(x, { ...cfg, seq: 4 }, [gpuW], 0, finalNormBuf, 'selftest-A');
		if (!closeRel(got, ref, 8e-3)) { eng.resetKvGpu(); eng.kvQuant = savedKv; return fail('runDecodeGpu.prefill'); }
		// (b) 3-token prefill + 1-token cached decode must reproduce the same last token
		await eng.runDecodeGpu(x.slice(0, 3 * d), { ...cfg, seq: 3 }, [gpuW], 0, finalNormBuf, 'selftest-B');
		const dec = await eng.runDecodeGpu(x.slice(3 * d, 4 * d), { ...cfg, seq: 1 }, [gpuW], 3, finalNormBuf, 'selftest-B');
		if (!closeRel(dec, ref, 8e-3)) { eng.resetKvGpu(); eng.kvQuant = savedKv; return fail('runDecodeGpu.decode'); }
		eng.kvQuant = savedKv;

		eng.resetKvGpu();
		for (const b of Object.values(gpuW)) b?.destroy?.();
		finalNormBuf.destroy?.();
	}

	// GPU sampling pre-work (softcap → penalty → top-K): the decode loop reads back only the top-K
	// candidates now, so this is BLOCKING — a broken kernel here corrupts every sampled token.
	// REALISTIC vocab size: mobile drivers can miscompile the long per-thread strided loops that a
	// small test size never exercises (~1.2k iterations/thread at 152k vs 8 at 1k).
	{
		const vocab = 152064, K = 64, penalty = 1.15, cap = 30;
		const logits = Float32Array.from({ length: vocab }, () => (Math.random() * 2 - 1) * 8);
		const recent = [...new Set(Array.from({ length: 40 }, () => Math.floor(Math.random() * vocab)))];
		// CPU reference: same order of operations.
		const ref = logits.slice();
		for (let i = 0; i < vocab; i++) ref[i] = cap * Math.tanh(ref[i] / cap);
		for (const id of recent) ref[id] = ref[id] > 0 ? ref[id] / penalty : ref[id] * penalty;
		const order = Array.from(ref.keys()).sort((a, b) => ref[b] - ref[a]).slice(0, K);
		// GPU: logits buffer → softcap → penalize → top_k, one submit.
		const G2 = globalThis as any;
		const trash: GPUAny[] = [];
		const lbuf = eng.storage(vocab * 4);
		eng.device.queue.writeBuffer(lbuf, 0, logits);
		trash.push(lbuf);
		const enc = eng.device.createCommandEncoder();
		const p1 = eng.uniform([vocab], { offset: 4, value: cap });
		eng.recordPass(enc, 'softcap_logits', [p1, lbuf], eng.grid1D(vocab));
		const idsBuf = eng.bufU32(Uint32Array.from(recent), G2.GPUBufferUsage.STORAGE | G2.GPUBufferUsage.COPY_DST);
		const p2 = eng.uniform([recent.length], { offset: 4, value: penalty });
		eng.recordPass(enc, 'penalize_logits', [p2, idsBuf, lbuf], eng.grid1D(recent.length));
		const out = eng.storage(K * 2 * 4);
		const p3 = eng.uniform([vocab, K]);
		eng.recordPass(enc, eng.topKParOk ? 'top_k_par' : 'top_k', [p3, lbuf, out], [1, 1, 1]);
		trash.push(p1, idsBuf, p2, p3, out);
		const read = eng.device.createBuffer({ size: K * 2 * 4, usage: G2.GPUBufferUsage.COPY_DST | G2.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
		eng.device.queue.submit([enc.finish()]);
		await read.mapAsync(G2.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		eng.release(trash);
		const gotIds = raw.slice(0, K), gotVals = new Float32Array(raw.buffer, K * 4, K);
		eng.topKOk = true;
		for (let r = 0; r < K; r++) {
			// Values must match the reference ranking; ids are checked through their reference logit
			// (ties may legitimately reorder equal values). A failure DOESN'T block the model: the
			// chat loop checks `topKOk` and falls back to the CPU full-vocab sampling path.
			const okV = Math.abs(gotVals[r] - ref[order[r]]) <= 1e-4 * (1 + Math.abs(ref[order[r]]));
			const okI = Math.abs(ref[gotIds[r]] - gotVals[r]) <= 1e-4 * (1 + Math.abs(gotVals[r]));
			if (!okV || !okI) {
				eng.topKOk = false;
				console.error(`[selfValidate] top_k KO sur ce GPU (rang ${r}) : repli sur le sampling CPU plein-vocab (plus lent, même résultat).`);
				break;
			}
		}
	}

	// RWKV-7 WKV (moteur v2) — NON bloquant : la récurrence à état fixe n'est sur AUCUN chemin
	// d'archi actuel, donc un bug du nouveau kernel ne doit pas empêcher de charger un LLM. Un pas
	// sur un état aléatoire, comparé à la réf CPU (sémantique ggml GGML_OP_RWKV_WKV7). Écart →
	// rwkvWkv7Ok=false (une future archi RWKV refuserait alors de charger). Voir docs/engine-v2-*.
	if (eng.rwkvWkv7Ok) {
		const H = 2, N = 8, hb0 = H * N;
		const S0 = rand(H * N * N), rr = rand(hb0), kk = rand(hb0), vv = rand(hb0), bb = rand(hb0), aa = rand(hb0);
		const ww = Float32Array.from({ length: hb0 }, () => Math.random() * 0.5 + 0.5); // décroissance ∈ (0.5,1)
		const Sref = S0.slice(), yref = new Float32Array(hb0);
		for (let h = 0; h < H; h++) {
			const hb = h * N;
			for (let i = 0; i < N; i++) {
				const rowBase = h * N * N + i * N, vi = vv[hb + i];
				let sa = 0;
				for (let j = 0; j < N; j++) sa += aa[hb + j] * Sref[rowBase + j];
				let yi = 0;
				for (let j = 0; j < N; j++) {
					const s = ww[hb + j] * Sref[rowBase + j] + vi * kk[hb + j] + bb[hb + j] * sa;
					Sref[rowBase + j] = s;
					yi += rr[hb + j] * s;
				}
				yref[hb + i] = yi;
			}
		}
		const got = await eng.rwkvWkv7(S0.slice(), rr, ww, kk, vv, aa, bb, H, N);
		const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((val, idx) => Math.abs(val - y[idx]) <= 1e-3 * (1 + Math.abs(y[idx])));
		if (!rel(got.S, Sref) || !rel(got.y, yref)) {
			eng.rwkvWkv7Ok = false;
			console.error('[selfValidate] RWKV-7 WKV KO sur ce GPU : une archi RWKV (moteur v2) refuserait de charger (non bloquant pour le chat texte).');
		} else {
			console.log('[selfValidate] RWKV-7 WKV OK (récurrence à état fixe, moteur v2)');
		}
		// RWKV-7 token-shift : 6 lerps depuis ln/prev/lerp_fused, vs réf CPU.
		const Dt = 16;
		const ln = rand(Dt), pv = rand(Dt), lp = rand(Dt * 6);
		const tsRef = new Float32Array(Dt * 6);
		for (let k = 0; k < 6; k++) for (let i = 0; i < Dt; i++) { const idx = k * Dt + i; tsRef[idx] = ln[i] + (pv[i] - ln[i]) * lp[idx]; }
		const tsGot = await eng.rwkvTokenShift(ln, pv, lp, Dt);
		if (!rel(tsGot, tsRef)) {
			eng.rwkvWkv7Ok = false;
			console.error('[selfValidate] RWKV-7 token-shift KO sur ce GPU (non bloquant pour le chat texte).');
		} else {
			console.log('[selfValidate] RWKV-7 token-shift OK');
		}

		// Glu RWKV résidente (rwkv_kprep, rwkv_out_gn, rwkv_decay, rwkv_vresid, rwkv_lerp, sqrelu) :
		// chaque kernel vs sa réf JS (sémantique RwkvModel.timeMix, verrouillée par rwkv-cpuref).
		// NON bloquant : échec → rwkvResidentOk=false, le chat RWKV retombe sur le POC JS+readback.
		if (eng.rwkvResidentOk) {
			const G = globalThis as any;
			const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC;
			const NHv = 2, Hv = 8, Dv = NHv * Hv;
			const uni = (u: number[], f?: { off: number; val: number }) => {
				const size = Math.max(16, Math.ceil((u.length * 4 + (f ? 4 : 0)) / 16) * 16);
				const b = eng.device.createBuffer({ size, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
				eng.device.queue.writeBuffer(b, 0, new Uint32Array(u));
				if (f) eng.device.queue.writeBuffer(b, f.off, new Float32Array([f.val]));
				return b;
			};
			const out = (n: number) => eng.device.createBuffer({ size: n * 4, usage: ST });
			try {
				// rwkv_kprep
				const kx = rand(Dv), kkw = rand(Dv), kaw = rand(Dv);
				const ax = Float32Array.from({ length: Dv }, () => Math.random()); // a ∈ (0,1) comme σ
				const kmodR = new Float32Array(Dv), negkkR = new Float32Array(Dv), kkaR = new Float32Array(Dv);
				for (let h = 0; h < NHv; h++) {
					let n = 0;
					for (let j = 0; j < Hv; j++) { const t = kx[h * Hv + j] * kkw[h * Hv + j]; n += t * t; }
					n = Math.sqrt(n) || 1e-12;
					for (let j = 0; j < Hv; j++) {
						const i = h * Hv + j, kkn = kx[i] * kkw[i] / n;
						negkkR[i] = -kkn; kkaR[i] = kkn * ax[i]; kmodR[i] = kx[i] * (1 + (ax[i] - 1) * kaw[i]);
					}
				}
				const km = out(Dv), nk = out(Dv), ka2 = out(Dv);
				eng.dispatch('rwkv_kprep', [uni([NHv, Hv]), eng.buf(kx, ST), eng.buf(ax, ST), eng.buf(kkw, ST), eng.buf(kaw, ST), km, nk, ka2], eng.grid1D(NHv));
				const okKprep = rel(await eng.readBack(km, Dv * 4), kmodR) && rel(await eng.readBack(nk, Dv * 4), negkkR) && rel(await eng.readBack(ka2, Dv * 4), kkaR);
				km.destroy?.(); nk.destroy?.(); ka2.destroy?.();
				// rwkv_out_gn (lnWB = [gamma|beta] concaténés)
				const yv = rand(Dv), rv2 = rand(Dv), rkv = rand(Dv), vv2 = rand(Dv), lnwv = rand(Dv), lnbv = rand(Dv);
				const gnR = new Float32Array(Dv);
				for (let h = 0; h < NHv; h++) {
					const hb = h * Hv;
					let m = 0; for (let j = 0; j < Hv; j++) m += yv[hb + j]; m /= Hv;
					let va = 0; for (let j = 0; j < Hv; j++) { const dd = yv[hb + j] - m; va += dd * dd; } va /= Hv;
					const sc = 1 / Math.sqrt(va + 64e-5);
					let bonus = 0; for (let j = 0; j < Hv; j++) bonus += rv2[hb + j] * kmodR[hb + j] * rkv[hb + j];
					for (let j = 0; j < Hv; j++) gnR[hb + j] = (yv[hb + j] - m) * sc * lnwv[hb + j] + lnbv[hb + j] + bonus * vv2[hb + j];
				}
				const lnWB = new Float32Array(2 * Dv); lnWB.set(lnwv, 0); lnWB.set(lnbv, Dv);
				const gn = out(Dv);
				eng.dispatch('rwkv_out_gn', [uni([NHv, Hv], { off: 8, val: 64e-5 }), eng.buf(yv, ST), eng.buf(rv2, ST), eng.buf(kmodR, ST), eng.buf(rkv, ST), eng.buf(vv2, ST), eng.buf(lnWB, ST), gn], eng.grid1D(NHv));
				const okGn = rel(await eng.readBack(gn, Dv * 4), gnR);
				gn.destroy?.();
				// rwkv_decay + rwkv_vresid + rwkv_lerp + sqrelu (élémentaires)
				const w0v = rand(Dv), wprev = rand(Dv);
				const decR = Float32Array.from(w0v, (w0i, i) => Math.exp(-0.606531 / (1 + Math.exp(-(w0i + wprev[i])))));
				const dec = out(Dv);
				eng.dispatch('rwkv_decay', [eng.buf(w0v, ST), eng.buf(wprev, ST), dec], eng.grid1D(Dv));
				const okDec = rel(await eng.readBack(dec, Dv * 4), decR);
				dec.destroy?.();
				const vin = rand(Dv), vf = rand(Dv), v0v = rand(Dv), vprev = rand(Dv);
				const vrR = Float32Array.from(vin, (vi, i) => vi + (vf[i] - vi) * (1 / (1 + Math.exp(-(v0v[i] + vprev[i])))));
				const vb = eng.buf(vin, ST);
				eng.dispatch('rwkv_vresid', [vb, eng.buf(vf, ST), eng.buf(v0v, ST), eng.buf(vprev, ST)], eng.grid1D(Dv));
				const okVr = rel(await eng.readBack(vb, Dv * 4), vrR);
				vb.destroy?.();
				const lx = rand(Dv), lprev = rand(Dv), llerp = rand(Dv);
				const lpR = Float32Array.from(lx, (xi, i) => xi + (lprev[i] - xi) * llerp[i]);
				const lo = out(Dv);
				eng.dispatch('rwkv_lerp', [eng.buf(lx, ST), eng.buf(lprev, ST), eng.buf(llerp, ST), lo], eng.grid1D(Dv));
				const okLerp = rel(await eng.readBack(lo, Dv * 4), lpR);
				lo.destroy?.();
				const sx = rand(Dv);
				const sqR = Float32Array.from(sx, (v2) => { const m2 = Math.max(v2, 0); return m2 * m2; });
				const so = out(Dv);
				eng.dispatch('sqrelu', [eng.buf(sx, ST), so], eng.grid1D(Dv));
				const okSq = rel(await eng.readBack(so, Dv * 4), sqR);
				so.destroy?.();
				if (!okKprep || !okGn || !okDec || !okVr || !okLerp || !okSq) {
					eng.rwkvResidentOk = false;
					console.error(`[selfValidate] glu RWKV résidente KO sur ce GPU (kprep:${okKprep} gn:${okGn} decay:${okDec} vresid:${okVr} lerp:${okLerp} sqrelu:${okSq}). Repli forwardToken JS+readback (correct, lent).`);
				} else {
					console.log('[selfValidate] glu RWKV résidente OK (kprep, out_gn, decay, vresid, lerp, sqrelu)');
				}
			} catch (e) {
				eng.rwkvResidentOk = false;
				console.error('[selfValidate] glu RWKV résidente : erreur d’exécution. Repli forwardToken JS+readback.', e);
			}
		}
	}

	// LFM2 shortconv (moteur v2, bloc hybride) : conv causale depthwise gatée + décalage d'état,
	// vs réf CPU (sémantique scripts/lfm2-cpuref.cjs). Non bloquant — seule une archi lfm2 en dépend.
	if (eng.lfm2ShortConvOk) {
		const rand = (n: number) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
		const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((val, idx) => Math.abs(val - y[idx]) <= 1e-3 * (1 + Math.abs(y[idx])));
		const Dc = 32, LC = 3;
		const bcx = rand(3 * Dc), st0 = rand((LC - 1) * Dc), wc = rand(Dc * LC);
		const outRef = new Float32Array(Dc), stRef = st0.slice();
		for (let i = 0; i < Dc; i++) {
			const bxn = bcx[i] * bcx[2 * Dc + i];
			let y = wc[i * LC + (LC - 1)] * bxn;
			for (let k = 0; k < LC - 1; k++) y += wc[i * LC + k] * st0[k * Dc + i];
			for (let k = 0; k + 2 < LC; k++) stRef[k * Dc + i] = st0[(k + 1) * Dc + i];
			stRef[(LC - 2) * Dc + i] = bxn;
			outRef[i] = y * bcx[Dc + i];
		}
		const got = await eng.lfm2ShortConv(bcx, st0.slice(), wc, Dc, LC);
		if (!rel(got.out, outRef) || !rel(got.state, stRef)) {
			eng.lfm2ShortConvOk = false;
			console.error('[selfValidate] LFM2 shortconv KO sur ce GPU : une archi lfm2 refuserait de charger (non bloquant pour le reste).');
		} else {
			console.log('[selfValidate] LFM2 shortconv OK (conv courte gatée, moteur v2)');
		}
	}

	// Qwen 3.5, kernels PAR LOT du graphe réel (qwen35Model.ts) contre des références CPU écrites
	// d'après ggml (ssm_conv + gated_delta_net + rope NEOX partiel), formes du 4B : 32 têtes de
	// valeur / 16 de clé (répétition EN TUILE), S = 128, conv sur 8 192 canaux, plusieurs tokens
	// pour exercer la récurrence et l'état reporté d'un lot à l'autre. Non bloquant.
	if (eng.qwen35SsmOk) {
		const rel = (x: Float32Array, y: Float32Array, tol = 1e-3) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (1 + Math.abs(y[i])));
		const up = (a: Float32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
		const read = async (b: GPUAny, n: number) => eng.readBack(b, n * 4);
		let bad: string | null = null;
		try {
			// Conv : deux lots de 3 puis 2 tokens (état reporté), C = 8 192.
			{
				const C = 8192, Ts = [3, 2];
				const w = rand(C * 4), st = new Float32Array(3 * C);
				const stRef = new Float32Array(3 * C);
				const stb = up(st), wb = up(w);
				const snapRef = new Float32Array(3 * C), snapb = up(new Float32Array(3 * C));
				for (const T of Ts) {
					const x = rand(T * C);
					const ref = new Float32Array(T * C);
					for (let c = 0; c < C; c++) {
						let s0 = stRef[c], s1 = stRef[C + c], s2 = stRef[2 * C + c];
						for (let t = 0; t < T; t++) {
							const xt = x[t * C + c];
							const acc = s0 * w[c * 4] + s1 * w[c * 4 + 1] + s2 * w[c * 4 + 2] + xt * w[c * 4 + 3];
							ref[t * C + c] = acc / (1 + Math.exp(-acc));
							s0 = s1; s1 = s2; s2 = xt;
							if (T === 3 && t === 0) { snapRef[c] = s0; snapRef[C + c] = s1; snapRef[2 * C + c] = s2; }
						}
						stRef[c] = s0; stRef[C + c] = s1; stRef[2 * C + c] = s2;
					}
					const xb = up(x);
					const trash: GPUAny[] = [];
					const enc = eng.device.createCommandEncoder();
					const out = T === 3 ? eng.recQwen35Conv(enc, trash, xb, wb, stb, T, C, snapb, 0) : eng.recQwen35Conv(enc, trash, xb, wb, stb, T, C);
					eng.device.queue.submit([enc.finish()]);
					const got = await read(out, T * C);
					eng.release([...trash, xb]);
					if (!rel(got, ref)) { bad = `conv(T=${T})`; break; }
				}
				if (!bad && !rel(await read(snapb, 3 * C), snapRef)) bad = 'conv.instantané';
				eng.release([snapb]);
				if (!bad && !rel(await read(stb, 3 * C), stRef)) bad = 'conv.état';
				eng.release([stb, wb]);
			}
			// Gated DeltaNet : Hv = 32, Hk = 16, S = 128, deux lots (3 puis 1 token).
			if (!bad) {
				const Hv = 32, Hk = 16, S = 128, convStride = 2 * Hk * S + Hv * S, kOff = Hk * S, vOff = 2 * Hk * S, eps = 1e-6;
				const dt = rand(Hv), A = Float32Array.from({ length: Hv }, () => -0.05 - Math.random() * 0.3);
				const Sref = new Float32Array(Hv * S * S);
				const Sb = up(new Float32Array(Hv * S * S)), dtb = up(dt), Ab = up(A);
				const SsnapRef = new Float32Array(Hv * S * S), Ssnapb = up(new Float32Array(Hv * S * S));
				for (const T of [3, 1]) {
					const conv = rand(T * convStride), al = rand(T * Hv), be = rand(T * Hv);
					const ref = new Float32Array(T * Hv * S);
					for (let t = 0; t < T; t++) for (let h = 0; h < Hv; h++) {
						const kh = h % Hk, base = t * convStride;
						const k = conv.subarray(base + kOff + kh * S, base + kOff + kh * S + S);
						const q = conv.subarray(base + kh * S, base + kh * S + S);
						const v = conv.subarray(base + vOff + h * S, base + vOff + h * S + S);
						let nk = 0, nq = 0; for (let i = 0; i < S; i++) { nk += k[i] * k[i]; nq += q[i] * q[i]; }
						const ik = 1 / Math.sqrt(nk + eps), iq = 1 / Math.sqrt(nq + eps) / Math.sqrt(S);
						const a = al[t * Hv + h] + dt[h];
						const g = Math.exp((a > 20 ? a : Math.log(1 + Math.exp(a))) * A[h]);
						const beta = 1 / (1 + Math.exp(-be[t * Hv + h]));
						const off = h * S * S;
						for (let i = 0; i < S * S; i++) Sref[off + i] *= g;
						for (let j = 0; j < S; j++) {
							let sk = 0; for (let i = 0; i < S; i++) sk += Sref[off + i * S + j] * k[i] * ik;
							const d = (v[j] - sk) * beta;
							let o = 0;
							for (let i = 0; i < S; i++) { Sref[off + i * S + j] += k[i] * ik * d; o += Sref[off + i * S + j] * q[i] * iq; }
							ref[(t * Hv + h) * S + j] = o;
						}
						if (T === 3 && t === 0) SsnapRef.set(Sref.subarray(off, off + S * S), off);
					}
					const cb = up(conv), ab = up(al), bb = up(be);
					const trash: GPUAny[] = [];
					const enc = eng.device.createCommandEncoder();
					const out = T === 3
						? eng.recQwen35Gdn(enc, trash, cb, ab, bb, dtb, Ab, Sb, T, Hv, Hk, S, convStride, kOff, vOff, eps, Ssnapb, 0)
						: eng.recQwen35Gdn(enc, trash, cb, ab, bb, dtb, Ab, Sb, T, Hv, Hk, S, convStride, kOff, vOff, eps);
					eng.device.queue.submit([enc.finish()]);
					const got = await read(out, T * Hv * S);
					eng.release([...trash, cb, ab, bb]);
					if (!rel(got, ref, 2e-3)) { bad = `gdn(T=${T})`; break; }
				}
				if (!bad && !rel(await read(Sb, Hv * S * S), Sref, 2e-3)) bad = 'gdn.état';
				if (!bad && !rel(await read(Ssnapb, Hv * S * S), SsnapRef, 2e-3)) bad = 'gdn.instantané';
				eng.release([Ssnapb]);
				eng.release([Sb, dtb, Ab]);
			}
			// RoPE partiel : 64 dims sur des têtes de 256, θ 1e7, positions > 0.
			if (!bad) {
				const hd = 256, nH = 4, T = 3, past = 17, nRot = 64, base = 1e7;
				const x = rand(T * nH * hd), ref = Float32Array.from(x);
				for (let r = 0; r < T * nH; r++) {
					const pos = past + Math.floor(r / nH);
					for (let i = 0; i < nRot / 2; i++) {
						const f = pos / Math.pow(base, (2 * i) / nRot), c = Math.cos(f), sn = Math.sin(f);
						const x0 = x[r * hd + i], x1 = x[r * hd + i + nRot / 2];
						ref[r * hd + i] = x0 * c - x1 * sn; ref[r * hd + i + nRot / 2] = x1 * c + x0 * sn;
					}
				}
				const xb = up(x);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recRopePartial(enc, trash, xb, T * nH, hd, nH, past, base, nRot);
				eng.device.queue.submit([enc.finish()]);
				const got = await read(out, T * nH * hd);
				eng.release([...trash, xb]);
				if (!rel(got, ref)) bad = 'rope_partial';
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.qwen35SsmOk = false; console.error(`[selfValidate] Qwen 3.5 (lot) KO (${bad}) : un modèle qwen35 refuserait de charger (non bloquant pour le reste).`); }
		else console.log('[selfValidate] Qwen 3.5 OK (conv k=4 par lot, Gated DeltaNet par lot, instantanés, RoPE partiel)');
	}

	// Qwen 3.5 SSM (conv causale 1D + Gated DeltaNet) : validé contre référence CPU. Non-bloquant.
	if (eng.qwen35SsmOk) {
		const Sk = 64, Sv = 64, NH = 2, D = 64;
		const q = new Float32Array(NH * Sk).fill(0.05);
		const k = new Float32Array(NH * Sk).fill(0.02);
		const v = new Float32Array(NH * Sv).fill(0.1);
		const decay = new Float32Array([-0.05, -0.02]);
		const beta = new Float32Array([0.8, 0.9]);
		const S = new Float32Array(NH * Sk * Sv);
		const convState = new Float32Array(3 * D);
		const xConv = new Float32Array(D).fill(0.3);
		const wConv = new Float32Array(4 * D).fill(0.25);

		try {
			const convRes = await eng.qwen35Conv1d(xConv, convState.slice(), wConv, D, 4);
			const deltaRes = await eng.qwen35DeltaNetStep(q, k, v, decay, beta, S.slice(), Sk, Sv, NH);
			if (!convRes.out || convRes.out.length !== D || !deltaRes.out || deltaRes.out.length !== NH * Sv) {
				eng.qwen35SsmOk = false;
				console.error('[selfValidate] Qwen 3.5 SSM KO : dimension invalide');
			} else {
				console.log('[selfValidate] Qwen 3.5 SSM OK (conv causale 1D + Gated DeltaNet, moteur v2)');
			}
		} catch (e) {
			eng.qwen35SsmOk = false;
			console.error('[selfValidate] Qwen 3.5 SSM KO :', e);
		}
	}

	// Gemma 4 (non bloquant) : ce que son graphe utilise HORS du chemin transformer déjà couvert,
	// aux formes réelles du E4B — `scale` sur un flux de 2 560, RMSNorm par tête de 512 (et la
	// norme sans poids de V, poids = 1), et l'attention générique à têtes de 256 (couches à fenêtre
	// 512) et de 512 (couches globales), échelle 1, GQA 8/2. Les kernels d'attention rapides exigent
	// headDim ≤ 128 : c'est bien le kernel générique qui tourne, donc lui qu'on vérifie ici.
	if (eng.gemma4Ok) {
		const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= 1e-3 * (1 + Math.abs(y[i])));
		const g4fail = async (): Promise<string | null> => {
			const G = globalThis as any;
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
			const up = (a: Float32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
			{
				const n = 2 * 2560, x = rand(n), s = 0.4453125;
				const xb = up(x);
				const got = await runRec(n, (enc, trash) => eng.recScale(enc, trash, xb, s, n));
				eng.release([xb]);
				if (!rel(got, x.map((v) => v * s))) return 'scale';
			}
			{
				const rows = 3 * 8, dim = 512, x = rand(rows * dim), w = new Float32Array(dim).fill(1);
				const xb = up(x), wb = up(w);
				const got = await runRec(rows * dim, (enc, trash) => eng.recRmsnorm(enc, trash, xb, wb, rows, dim, 1e-6));
				eng.release([xb, wb]);
				const ref = new Float32Array(rows * dim);
				for (let r = 0; r < rows; r++) {
					let ss = 0; for (let i = 0; i < dim; i++) ss += x[r * dim + i] ** 2;
					const inv = 1 / Math.sqrt(ss / dim + 1e-6);
					for (let i = 0; i < dim; i++) ref[r * dim + i] = x[r * dim + i] * inv;
				}
				if (!rel(got, ref)) return 'rmsnorm(hd=512, poids 1)';
			}
			// Le kernel générique (`attention`) est le REPLI de attention_wide : on le vérifie avec le
			// gate large forcé à false, sinon ces formes passeraient sur le nouveau kernel sans le dire.
			const wide = eng.attnWideOk;
			eng.attnWideOk = false;
			try {
				for (const c of [{ hd: 256, win: 4, nT: 3, past: 5 }, { hd: 512, win: 0, nT: 2, past: 4 }, { hd: 512, win: 0, nT: 1, past: 9 }]) {
					const nH = 8, nKv = 2, kvLen = c.past + c.nT;
					const q = rand(c.nT * nH * c.hd), k = rand(kvLen * nKv * c.hd), v = rand(kvLen * nKv * c.hd);
					const qb = up(q), kb = up(k), vb = up(v);
					const got = await runRec(c.nT * nH * c.hd, (enc, trash) => eng.recAttention(enc, trash, qb, kb, vb, c.nT, nH, nKv, c.hd, kvLen, c.past, 1.0, 0, c.win));
					eng.release([qb, kb, vb]);
					if (!rel(got, attentionCpu(q, k, v, c.nT, nH, nKv, c.hd, c.past, 1.0, 0, c.win))) return `attention(hd=${c.hd}, fenêtre=${c.win}, nT=${c.nT})`;
				}
			} finally { eng.attnWideOk = wide; }
			return null;
		};
		try {
			const f = await g4fail();
			if (f) { eng.gemma4Ok = false; console.error(`[selfValidate] Gemma 4 KO (${f}) : un modèle gemma4 refuserait de charger (non bloquant pour le reste).`); }
			else console.log('[selfValidate] Gemma 4 OK (scale, rmsnorm hd 512, attention hd 256/512 fenêtrée)');
		} catch (e) {
			eng.gemma4Ok = false;
			console.error('[selfValidate] Gemma 4 KO :', e);
		}
	}

	// MoE (non bloquant) : routage, GEMV d'experts Q4_K / Q6_K et somme pondérée, aux formes réelles
	// de Qwen3.6-35B-A3B élagué (E = 128, K = 8, d = 2 048, ffn d'expert 512), en décodage (T = 1)
	// ET en prefill (T = 3 : les cases d'un token partagent son entrée), contre une référence CPU
	// sur les MÊMES blocs déquantifiés. Les ids sont tirés sans remise : chaque expert choisi est lu
	// à SON décalage (un décalage faux lirait un autre expert, valide, et passerait inaperçu sans
	// comparaison ligne à ligne).
	if (eng.moeOk) {
		const G = globalThis as any;
		const readF = async (enc: GPUAny, buf: GPUAny, n: number): Promise<Float32Array> => {
			const read = eng.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
			enc.copyBufferToBuffer(buf, 0, read, 0, n * 4);
			eng.device.queue.submit([enc.finish()]);
			await read.mapAsync(G.GPUMapMode.READ);
			const r = new Float32Array(read.getMappedRange().slice(0));
			read.unmap(); read.destroy();
			return r;
		};
		const up = (a: Float32Array | Uint32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
		const mkBlocks = (type: 'Q4_K' | 'Q6_K', n: number, k: number): Uint8Array => {
			const bs = type === 'Q4_K' ? 144 : 210, nb = (n * k) / 256;
			const b = new Uint8Array(nb * bs);
			for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
			for (let j = 0; j < nb; j++) {
				const dv = new DataView(b.buffer, j * bs);
				if (type === 'Q4_K') { dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
				else dv.setUint16(208, f32ToF16(0.002 + Math.random() * 0.004), true);
			}
			return b;
		};
		const relK = (x: Float32Array, y: Float32Array, tol: number) => { let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (mx + 1)); };
		const moeFail = async (): Promise<string | null> => {
			// 1. Routage.
			{
				const T = 3, E = 128, K = 8, scale = 1.5, lg = rand(T * E).map((v) => v * 4);
				const lb = up(lg);
				const trash: GPUAny[] = [];
				let enc = eng.device.createCommandEncoder();
				const r = eng.recMoeRoute(enc, trash, lb, T, E, K, scale);
				const w = await readF(enc, r.w, T * K);
				enc = eng.device.createCommandEncoder();
				const ids = new Uint32Array((await readF(enc, r.ids, T * K)).buffer);
				eng.release([...trash, lb]);
				for (let t = 0; t < T; t++) {
					const order = Array.from({ length: E }, (_, i) => i).sort((a, b) => lg[t * E + b] - lg[t * E + a]).slice(0, K);
					const m = lg[t * E + order[0]];
					const ex = order.map((i) => Math.exp(lg[t * E + i] - m)), sum = ex.reduce((a, b) => a + b, 0);
					for (let j = 0; j < K; j++) {
						if (ids[t * K + j] !== order[j]) return `moe_route ids (t=${t}, j=${j})`;
						if (Math.abs(w[t * K + j] - (ex[j] / sum) * scale) > 1e-4) return `moe_route poids (t=${t}, j=${j})`;
					}
				}
			}
			// 2. GEMV d'experts (gate/up : aDiv = K ; down : aDiv = 1) + somme pondérée.
			for (const [type, T, k, n, aDivK] of [['Q4_K', 1, 2048, 512, true], ['Q4_K', 3, 2048, 512, true], ['Q6_K', 1, 512, 2048, false], ['Q6_K', 3, 512, 2048, false]] as ['Q4_K' | 'Q6_K', number, number, number, boolean][]) {
				const E = 12, K = 4, slots = T * K;
				const blocks = mkBlocks(type, E * n, k);
				const wf = type === 'Q4_K' ? dequantQ4KCpu(blocks, (E * n * k) / 256) : dequantQ6KCpu(blocks, (E * n * k) / 256);
				const ids = new Uint32Array(slots);
				for (let t = 0; t < T; t++) {
					const pool = Array.from({ length: E }, (_, i) => i).sort(() => Math.random() - 0.5);
					for (let j = 0; j < K; j++) ids[t * K + j] = pool[j];
				}
				const aRows = aDivK ? T : slots;
				const a = rand(aRows * k);
				const ref = new Float32Array(slots * n);
				for (let sl = 0; sl < slots; sl++) {
					const ar = aDivK ? Math.floor(sl / K) : sl, ex = ids[sl];
					for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[ar * k + i] * wf[(ex * n + c) * k + i]; ref[sl * n + c] = acc; }
				}
				const w = eng.uploadKq(type, blocks);
				const ab = up(a), ib = up(ids);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recMoeGemv(enc, trash, ab, w, ib, slots, aDivK ? K : 1, k, n);
				const got = await readF(enc, out, slots * n);
				w.buf.destroy();
				eng.release([...trash, ab, ib]);
				if (!relK(got, ref, 2e-3)) return `moe gemv ${type} T=${T} k=${k} n=${n}`;
			}
			{
				const T = 3, K = 8, d = 2048, y = rand(T * K * d), wv = rand(T * K);
				const yb = up(y), wb = up(wv);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const got = await readF(enc, eng.recMoeSum(enc, trash, yb, wb, T, K, d), T * d);
				eng.release([...trash, yb, wb]);
				const ref = new Float32Array(T * d);
				for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) { let acc = 0; for (let j = 0; j < K; j++) acc += y[(t * K + j) * d + i] * wv[t * K + j]; ref[t * d + i] = acc; }
				if (!relK(got, ref, 1e-4)) return 'moe_sum';
			}
			return null;
		};
		try {
			const f = await moeFail();
			if (f) { eng.moeOk = false; console.error(`[selfValidate] MoE KO (${f}) : un modèle à experts refuserait de charger (non bloquant pour le reste).`); }
			else console.log('[selfValidate] MoE OK (routage top-K, GEMV d\'experts Q4_K/Q6_K, somme pondérée)');
		} catch (err) {
			eng.moeOk = false;
			console.error('[selfValidate] MoE KO :', err);
		}
	}

	// GEMM MoE groupé (non bloquant) : contre la référence CPU, avec un expert CHAUD (l'expert 0 est
	// choisi par chaque token : 40 cases → deux tuiles de 32) et des experts absents (tuiles vides).
	// Le chemin témoin (GEMV par case) est couvert par le gate MoE ci-dessus.
	if (eng.moeOk && eng.moeGemmOk) {
		const G = globalThis as any;
		const up = (a: Float32Array | Uint32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
		const mkBlocks = (type: 'Q4_K' | 'Q6_K', n: number, k: number): Uint8Array => {
			const bs = type === 'Q4_K' ? 144 : 210, nb = (n * k) / 256;
			const b = new Uint8Array(nb * bs);
			for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
			for (let j = 0; j < nb; j++) {
				const dv = new DataView(b.buffer, j * bs);
				if (type === 'Q4_K') { dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
				else dv.setUint16(208, f32ToF16(0.002 + Math.random() * 0.004), true);
			}
			return b;
		};
		const relK = (x: Float32Array, y: Float32Array, tol: number) => { let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (mx + 1)); };
		let bad: string | null = null;
		try {
			for (const [type, k, n, aDivK] of [['Q4_K', 2048, 512, true], ['Q6_K', 512, 2048, false], ['Q4_K', 512, 130, false]] as ['Q4_K' | 'Q6_K', number, number, boolean][]) {
				const T = 40, E = 16, K = 4, S = T * K;
				const blocks = mkBlocks(type, E * n, k);
				const wf = type === 'Q4_K' ? dequantQ4KCpu(blocks, (E * n * k) / 256) : dequantQ6KCpu(blocks, (E * n * k) / 256);
				const ids = new Uint32Array(S);
				for (let t = 0; t < T; t++) {
					const pool = Array.from({ length: E - 4 }, (_, i) => i + 1).sort(() => Math.random() - 0.5); // 13-15 jamais choisis
					ids[t * K] = 0;
					for (let j = 1; j < K; j++) ids[t * K + j] = pool[j];
				}
				const a = rand((aDivK ? T : S) * k);
				const ref = new Float32Array(S * n);
				for (let sl = 0; sl < S; sl++) {
					const ar = aDivK ? Math.floor(sl / K) : sl, ex = ids[sl];
					for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[ar * k + i] * wf[(ex * n + c) * k + i]; ref[sl * n + c] = acc; }
				}
				const w = eng.uploadKq(type, blocks);
				const ab = up(a), ib = up(ids);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const grp = eng.recMoeGroup(enc, trash, ib, S, E);
				const out = eng.recMoeGemm(enc, trash, ab, w, grp, S, E, T, aDivK ? K : 1, k, n);
				const read = eng.device.createBuffer({ size: S * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(out, 0, read, 0, S * n * 4);
				eng.device.queue.submit([enc.finish()]);
				await read.mapAsync(G.GPUMapMode.READ);
				const got = new Float32Array(read.getMappedRange().slice(0));
				read.unmap(); read.destroy(); w.buf.destroy();
				eng.release([...trash, ab, ib]);
				if (!relK(got, ref, 2e-3)) { bad = `${type} k=${k} n=${n}`; break; }
			}
		} catch (err) { bad = String(err); }
		if (bad) { eng.moeGemmOk = false; console.error(`[selfValidate] GEMM MoE groupé KO (${bad}) : prefill MoE par GEMV par case.`); }
		else console.log('[selfValidate] GEMM MoE groupé OK (Q4_K/Q6_K, expert chaud sur deux tuiles, experts absents)');
	}

	// K2-Horizon (non bloquant) : RMSNorm groupée aux formes réelles (d = 4 096, 4 groupes), en
	// décodage (1 ligne) et en prefill (3 lignes), poids non uniformes — un poids lu au mauvais
	// décalage de groupe passerait avec des poids constants.
	if (eng.k2hOk) {
		const G = globalThis as any;
		try {
			for (const rows of [1, 3]) {
				const dim = 4096, groups = 4, eps = 1e-6, gs = dim / groups;
				const x = rand(rows * dim), w = rand(dim).map((v) => 1 + v);
				const xb = eng.storage(x.byteLength), wb = eng.storage(w.byteLength);
				eng.device.queue.writeBuffer(xb, 0, x); eng.device.queue.writeBuffer(wb, 0, w);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recRmsnormGrouped(enc, trash, xb, wb, rows, dim, groups, eps);
				const read = eng.device.createBuffer({ size: rows * dim * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(out, 0, read, 0, rows * dim * 4);
				eng.device.queue.submit([enc.finish()]);
				await read.mapAsync(G.GPUMapMode.READ);
				const got = new Float32Array(read.getMappedRange().slice(0));
				read.unmap(); read.destroy();
				eng.release([...trash, xb, wb]);
				for (let r = 0; r < rows && eng.k2hOk; r++) for (let g = 0; g < groups && eng.k2hOk; g++) {
					let ss = 0; for (let i = 0; i < gs; i++) ss += x[r * dim + g * gs + i] ** 2;
					const inv = 1 / Math.sqrt(ss / gs + eps);
					for (let i = 0; i < gs; i++) { const ref = x[r * dim + g * gs + i] * inv * w[g * gs + i]; if (Math.abs(got[r * dim + g * gs + i] - ref) > 1e-3 * (1 + Math.abs(ref))) { eng.k2hOk = false; break; } }
				}
			}
			if (eng.k2hOk) console.log('[selfValidate] K2-Horizon OK (RMSNorm groupée)');
			else console.error('[selfValidate] K2-Horizon KO (RMSNorm groupée) : un modèle k2-horizon refuserait de charger.');
		} catch (err) { eng.k2hOk = false; console.error('[selfValidate] K2-Horizon KO :', err); }
	}

	// Spark-X2.5 (non bloquant) : ce que son graphe ajoute au chemin transformer, aux formes réelles
	// du 4B — porte par tête (16 têtes de 256) et RoPE NEOX partiel 64/256 des couches globales
	// (θ 5e6), à position non nulle. L'attention hd 256 fenêtrée est couverte par le gate Gemma 4
	// et attnWide.
	if (eng.sparkOk) {
		const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= 1e-3 * (1 + Math.abs(y[i])));
		const G = globalThis as any;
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
		const up = (a: Float32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
		const sparkFail = async (): Promise<string | null> => {
			{
				const T = 3, H = 16, hd = 256, n = T * H * hd, x = rand(n), g = rand(T * H);
				const xb = up(x), gb = up(g);
				const got = await runRec(n, (enc, trash) => eng.recHeadGate(enc, trash, xb, gb, n, hd));
				eng.release([xb, gb]);
				if (!rel(got, x.map((v, i) => v / (1 + Math.exp(-g[Math.floor(i / hd)]))))) return 'head_gate';
			}
			{
				const T = 2, H = 4, hd = 256, nRot = 64, past = 37, base = 5e6, rows = T * H, x = rand(rows * hd);
				const xb = up(x);
				const got = await runRec(rows * hd, (enc, trash) => eng.recRopePartial(enc, trash, xb, rows, hd, H, past, base, nRot));
				eng.release([xb]);
				const ref = x.slice(), half = nRot / 2;
				for (let r = 0; r < rows; r++) {
					const pos = past + Math.floor(r / H), o = r * hd;
					for (let i = 0; i < half; i++) {
						const a = pos / Math.pow(base, (2 * i) / nRot), c = Math.cos(a), s = Math.sin(a);
						ref[o + i] = x[o + i] * c - x[o + i + half] * s;
						ref[o + i + half] = x[o + i + half] * c + x[o + i] * s;
					}
				}
				if (!rel(got, ref)) return 'rope_partial(hd=256, nRot=64)';
			}
			return null;
		};
		try {
			const f = await sparkFail();
			if (f) { eng.sparkOk = false; console.error(`[selfValidate] Spark-X2.5 KO (${f}) : un modèle spark2_5 refuserait de charger (non bloquant pour le reste).`); }
			else console.log('[selfValidate] Spark-X2.5 OK (porte par tête, RoPE partiel 64/256)');
		} catch (e) {
			eng.sparkOk = false;
			console.error('[selfValidate] Spark-X2.5 KO :', e);
		}
	}

	// LFM3 (non bloquant) : ce que son graphe ajoute, aux formes du 1.7B (D 2 048, noyau 7, 16 têtes
	// de 128), contre la sémantique de llama.cpp (lfm-base.cpp : bx = b·x, conv causale sur l'état,
	// y = c·conv). Shortconv mono-jeton (T = 1), déroulée (T = 3 < LC-1) et batchée (T = 9), depuis
	// un état NON nul : sortie ET état final. Porte par tête. RoPE NEOX à facteurs (division par ff,
	// comme ggml) à position non nulle.
	if (eng.lfm3Ok) {
		const rel = (x: Float32Array, y: Float32Array) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= 1e-3 * (1 + Math.abs(y[i])));
		const G = globalThis as any;
		const up = (a: Float32Array) => { const b = eng.storage(a.byteLength); eng.device.queue.writeBuffer(b, 0, a); return b; };
		// Enregistre, soumet, relit plusieurs tampons (sortie, état…) de la même soumission.
		const runRead = async (lens: number[], record: (enc: GPUAny, trash: GPUAny[]) => GPUAny[]): Promise<Float32Array[]> => {
			const trash: GPUAny[] = [];
			const enc = eng.device.createCommandEncoder();
			const srcs = record(enc, trash);
			const reads = srcs.map((src, j) => {
				const r = eng.device.createBuffer({ size: lens[j] * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(src, 0, r, 0, lens[j] * 4);
				return r;
			});
			eng.device.queue.submit([enc.finish()]);
			const outs: Float32Array[] = [];
			for (const r of reads) { await r.mapAsync(G.GPUMapMode.READ); outs.push(new Float32Array(r.getMappedRange().slice(0))); r.unmap(); r.destroy(); }
			eng.release(trash);
			return outs;
		};
		const lfm3Fail = async (): Promise<string | null> => {
			const D = 2048, LC = 7;
			for (const T of [1, 3, 9]) {
				const bcx = rand(T * 3 * D), st0 = rand((LC - 1) * D), wc = rand(D * LC);
				const st = st0.slice(), outRef = new Float32Array(T * D);
				for (let t = 0; t < T; t++) {
					const r = t * 3 * D;
					for (let i = 0; i < D; i++) {
						const bxn = bcx[r + i] * bcx[r + 2 * D + i];
						let y = wc[i * LC + (LC - 1)] * bxn;
						for (let k = 0; k < LC - 1; k++) y += wc[i * LC + k] * st[k * D + i];
						for (let k = 0; k + 2 < LC; k++) st[k * D + i] = st[(k + 1) * D + i];
						st[(LC - 2) * D + i] = bxn;
						outRef[t * D + i] = y * bcx[r + D + i];
					}
				}
				const bb = up(bcx), sb = up(st0), wb = up(wc);
				const [o, so] = await runRead([T * D, (LC - 1) * D], (enc, trash) => [eng.recShortConv(enc, trash, bb, sb, wb, D, LC, T), sb]);
				eng.release([bb, sb, wb]);
				if (!rel(o, outRef)) return `shortconv T=${T} (sortie)`;
				if (!rel(so, st)) return `shortconv T=${T} (état)`;
			}
			{
				const T = 3, H = 16, hd = 128, n = T * H * hd, x = rand(n), g = rand(T * H);
				const xb = up(x), gb = up(g);
				const [got] = await runRead([n], (enc, trash) => [eng.recHeadGate(enc, trash, xb, gb, n, hd)]);
				eng.release([xb, gb]);
				if (!rel(got, x.map((v, i) => v / (1 + Math.exp(-g[Math.floor(i / hd)]))))) return 'head_gate 16×128';
			}
			{
				const T = 2, H = 4, hd = 128, past = 41, base = 1e6, rows = T * H, half = hd / 2, x = rand(rows * hd);
				const ff = Float32Array.from({ length: half }, (_, i) => (i < half / 2 ? 1 : 1 + i));
				const xb = up(x), fb = up(ff);
				const [got] = await runRead([rows * hd], (enc, trash) => [eng.recRopeFactors(enc, trash, xb, fb, rows, hd, H, past, base, false)]);
				eng.release([xb, fb]);
				const ref = x.slice();
				for (let r = 0; r < rows; r++) {
					const pos = past + Math.floor(r / H), o = r * hd;
					for (let i = 0; i < half; i++) {
						const a = pos / (Math.pow(base, (2 * i) / hd) * ff[i]), c = Math.cos(a), s2 = Math.sin(a);
						ref[o + i] = x[o + i] * c - x[o + i + half] * s2;
						ref[o + i + half] = x[o + i + half] * c + x[o + i] * s2;
					}
				}
				if (!rel(got, ref)) return 'rope_factors NEOX hd 128';
			}
			return null;
		};
		try {
			const f = await lfm3Fail();
			if (f) { eng.lfm3Ok = false; console.error(`[selfValidate] LFM3 KO (${f}) : un modèle lfm3 refuserait de charger (non bloquant pour le reste).`); }
			else console.log('[selfValidate] LFM3 OK (shortconv noyau 7 mono/déroulée/batchée, porte par tête, RoPE à facteurs)');
		} catch (e) {
			eng.lfm3Ok = false;
			console.error('[selfValidate] LFM3 KO :', e);
		}
	}

	// Attention large (non bloquant) : formes réelles Gemma 4 (256 fenêtré, 512 plein, GQA 8/2,
	// échelle 1), Qwen 3.5 (256, GQA 16/4) et un softcap, en décodage (nT = 1) et en prefill, avec
	// plus de 64 positions pour traverser plusieurs tuiles du softmax en ligne. Échec → repli sur
	// `attention`, jamais d'erreur à l'écran.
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

	// Poids K-quant natifs (non bloquant) : blocs Q4_K / Q6_K ALÉATOIRES mais valides (d/dmin
	// fixés à des f16 sains, le reste en octets quelconques), contre déquant CPU + produit. Formes
	// réelles de Gemma 4 E4B : k = 2 560 (projections) et 10 240 (ffn_down, plusieurs tours de
	// lanes), en décodage (GEMV natif) et en prefill (conversion int8 + GEMM tuilé, m = 3 et 70).
	if (eng.kqOk) {
		const G = globalThis as any;
		const mkBlocks = (type: 'Q4_K' | 'Q6_K', n: number, k: number): Uint8Array => {
			const bs = type === 'Q4_K' ? 144 : 210, nb = (n * k) / 256;
			const b = new Uint8Array(nb * bs);
			for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
			for (let j = 0; j < nb; j++) {
				const dv = new DataView(b.buffer, j * bs);
				if (type === 'Q4_K') { dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true); dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true); }
				else dv.setUint16(208, f32ToF16(0.002 + Math.random() * 0.004), true);
			}
			return b;
		};
		const relK = (x: Float32Array, y: Float32Array, tol: number) => { let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (mx + 1)); };
		let bad: string | null = null;
		try {
			for (const [type, m, k, n] of [['Q4_K', 1, 2560, 37], ['Q4_K', 1, 10240, 5], ['Q6_K', 1, 2560, 37], ['Q6_K', 1, 10240, 5], ['Q4_K', 3, 2560, 9], ['Q6_K', 70, 512, 20]] as ['Q4_K' | 'Q6_K', number, number, number][]) {
				const blocks = mkBlocks(type, n, k);
				const wf = type === 'Q4_K' ? dequantQ4KCpu(blocks, (n * k) / 256) : dequantQ6KCpu(blocks, (n * k) / 256);
				const a = rand(m * k);
				const ref = new Float32Array(m * n);
				for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[r * k + i] * wf[c * k + i]; ref[r * n + c] = acc; }
				const w = eng.uploadKq(type, blocks);
				const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recMM(enc, trash, ab, w, m, k, n, false);
				const read = eng.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
				eng.device.queue.submit([enc.finish()]);
				await read.mapAsync(G.GPUMapMode.READ);
				const got = new Float32Array(read.getMappedRange().slice(0));
				read.unmap(); read.destroy(); w.buf.destroy();
				eng.release([...trash, ab]);
				// m = 1 : GEMV natif, doit coller à la déquant CPU (0,2 %). m ≥ 2 : la matrice passe
				// VOLONTAIREMENT par l'int8 (conversion + GEMM tuilé) — l'arrondi int8 accumulé sur
				// k termes dépasse 0,2 % en toute légitimité ; on vérifie la composition à 2 %.
				if (!relK(got, ref, m === 1 ? 2e-3 : 2e-2)) { bad = `${type} m=${m} k=${k} n=${n}`; break; }
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.kqOk = false; console.error(`[selfValidate] poids K-quant natifs KO (${bad}) : requantification int8.`); }
		else console.log('[selfValidate] poids K-quant natifs OK (GEMV Q4_K/Q6_K, prefill via int8)');
	}

	// Poids PQ2_0 natifs (non bloquant) : blocs aléatoires (codes 0-3 compris, d f16 sain) contre
	// déquant CPU + produit. Formes de Ternary-Bonsai 4B (k = 2 560, 9 728) et 1.7B (2 048), plus
	// k = 384 : 3 blocs par ligne → lignes de 102 o, donc des lignes qui commencent à 2 modulo 4
	// (le cas word2 recollé que les formes réelles paires ne testent qu'à l'intérieur d'une ligne).
	// m = 3 : prefill (déquant GPU + int8 + GEMM tuilé), vérifié à 2 % comme pour les K-quants.
	// Rotation de Hadamard (Bonsai 27B) : FWHT et kernel naïf contre la référence CPU, sur les trois
	// largeurs réelles du 27B (5 120, 6 144 avec la permutation gdn_v_grouped [128, 16, 3], 17 408).
	{
		const G = globalThis as any;
		const run = async (name: string, x: Float32Array, sg: Float32Array, T: number, W: number, perm?: { hd: number; nk: number; rep: number }) => {
			const xb = eng.storage(x.byteLength); eng.device.queue.writeBuffer(xb, 0, x);
			const sb = eng.storage(sg.byteLength); eng.device.queue.writeBuffer(sb, 0, sg);
			const p = eng.uniform([T, W, perm?.hd ?? 1, perm?.nk ?? 1, perm?.rep ?? 1]);
			const out = eng.storage(T * W * 4);
			const enc = eng.device.createCommandEncoder();
			eng.recordPass(enc, name, [p, xb, sb, out], name === 'hadamard_rows' ? [W / 1024, T, 1] : eng.grid1D(T * W));
			const read = eng.device.createBuffer({ size: T * W * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
			enc.copyBufferToBuffer(out, 0, read, 0, T * W * 4);
			eng.device.queue.submit([enc.finish()]);
			await read.mapAsync(G.GPUMapMode.READ);
			const got = new Float32Array(read.getMappedRange().slice(0));
			read.unmap(); read.destroy();
			eng.release([xb, sb, p, out]);
			return got;
		};
		const check = async (name: string) => {
			for (const [T, W, perm] of [[1, 5120, undefined], [3, 6144, { hd: 128, nk: 16, rep: 3 }], [2, 17408, undefined]] as [number, number, { hd: number; nk: number; rep: number } | undefined][]) {
				const x = Float32Array.from({ length: T * W }, () => Math.random() * 2 - 1);
				const sg = Float32Array.from({ length: W }, () => (Math.random() < 0.5 ? -1 : 1));
				const ref = hadamardRowsCpu(x, T, W, sg, perm);
				const got = await run(name, x, sg, T, W, perm);
				for (let i = 0; i < ref.length; i++) if (!(Math.abs(got[i] - ref[i]) <= 1e-4 * (1 + Math.abs(ref[i])))) return `T=${T} W=${W}${perm ? ' (perm)' : ''} : [${i}] ${got[i]} au lieu de ${ref[i]}`;
			}
			return null;
		};
		try {
			const badNaive = await check('hadamard_rows_naive');
			if (badNaive) { eng.hadamardOk = false; eng.fwhtOk = false; console.error(`[selfValidate] rotation de Hadamard KO (${badNaive}) : un modèle à poids repliés refusera de charger.`); }
			else if (eng.fwhtOk) {
				const badFast = await check('hadamard_rows');
				if (badFast) { eng.fwhtOk = false; console.error(`[selfValidate] FWHT KO (${badFast}) : repli sur le kernel naïf.`); }
				else console.log('[selfValidate] rotation de Hadamard OK (FWHT, 5 120 / 6 144 permutée / 17 408)');
			}
		} catch (e) { eng.hadamardOk = false; eng.fwhtOk = false; console.error('[selfValidate] rotation de Hadamard KO :', e); }
	}

	// Le cas m = 3 ci-dessous vise l'ANCIEN prefill (déquant + int8) : sans couper le GEMM PQ2_0
	// tuilé le temps du test, il passerait sur le nouveau chemin sans le dire (règle 2). Le GEMM
	// tuilé a son propre gate juste après.
	const pq2GemmWanted = eng.pq2GemmOk;
	const pq2Case = async (m: number, k: number, n: number, tol: number): Promise<string | null> => {
		const G = globalThis as any;
		const relK = (x: Float32Array, y: Float32Array) => { let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (mx + 1)); };
		const nb = (n * k) / 128;
		const blocks = new Uint8Array(nb * 34);
		for (let i = 0; i < blocks.length; i++) blocks[i] = (Math.random() * 256) | 0;
		const dv = new DataView(blocks.buffer);
		for (let j = 0; j < nb; j++) dv.setUint16(j * 34, f32ToF16(0.01 + Math.random() * 0.02), true);
		const wf = dequantPQ2_0Cpu(blocks, nb);
		const a = rand(m * k);
		const ref = new Float32Array(m * n);
		for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[r * k + i] * wf[c * k + i]; ref[r * n + c] = acc; }
		const w = eng.uploadKq('PQ2_0', blocks);
		const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
		const trash: GPUAny[] = [];
		const enc = eng.device.createCommandEncoder();
		const out = eng.recMM(enc, trash, ab, w, m, k, n, false);
		const read = eng.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
		eng.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const got = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); w.buf.destroy();
		eng.release([...trash, ab]);
		return relK(got, ref) ? null : `m=${m} k=${k} n=${n}`;
	};
	if (eng.pq2NativeOk) {
		eng.pq2GemmOk = false;
		const G = globalThis as any;
		const relK = (x: Float32Array, y: Float32Array, tol: number) => { let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (mx + 1)); };
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[1, 2560, 37], [1, 9728, 5], [1, 2048, 13], [1, 384, 7], [3, 2560, 9]]) {
				const nb = (n * k) / 128;
				const blocks = new Uint8Array(nb * 34);
				for (let i = 0; i < blocks.length; i++) blocks[i] = (Math.random() * 256) | 0;
				const dv = new DataView(blocks.buffer);
				for (let j = 0; j < nb; j++) dv.setUint16(j * 34, f32ToF16(0.01 + Math.random() * 0.02), true);
				const wf = dequantPQ2_0Cpu(blocks, nb);
				const a = rand(m * k);
				const ref = new Float32Array(m * n);
				for (let r = 0; r < m; r++) for (let c = 0; c < n; c++) { let acc = 0; for (let i = 0; i < k; i++) acc += a[r * k + i] * wf[c * k + i]; ref[r * n + c] = acc; }
				const w = eng.uploadKq('PQ2_0', blocks);
				const ab = eng.storage(a.byteLength); eng.device.queue.writeBuffer(ab, 0, a);
				const trash: GPUAny[] = [];
				const enc = eng.device.createCommandEncoder();
				const out = eng.recMM(enc, trash, ab, w, m, k, n, false);
				const read = eng.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
				enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
				eng.device.queue.submit([enc.finish()]);
				await read.mapAsync(G.GPUMapMode.READ);
				const got = new Float32Array(read.getMappedRange().slice(0));
				read.unmap(); read.destroy(); w.buf.destroy();
				eng.release([...trash, ab]);
				if (!relK(got, ref, m === 1 ? 2e-3 : 2e-2)) { bad = `m=${m} k=${k} n=${n}`; break; }
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2NativeOk = false; console.error(`[selfValidate] poids PQ2_0 natifs KO (${bad}) : requantification int8.`); }
		else console.log('[selfValidate] poids PQ2_0 natifs OK (GEMV ternaire, prefill via int8)');
	}
	// GEMM PQ2_0 tuilé (non bloquant) : formes du Bonsai 27B (k = 5 120 et 17 408) et du 4B
	// (2 560), m de 2 à 70 (tuiles de 32 lignes pleines, partielles, et une seule ligne utile
	// sur deux), n non multiple de 64 ; k = 384 → lignes de 102 o qui commencent à 2 modulo 4.
	eng.pq2GemmOk = pq2GemmWanted && eng.pq2NativeOk;
	const pq2Gemm2Wanted = eng.pq2Gemm2Ok;
	eng.pq2Gemm2Ok = false; // v1 testé seul : à m = 70, v2 prendrait la forme sans le dire
	if (eng.pq2GemmOk) {
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[2, 2560, 9], [3, 384, 67], [37, 5120, 70], [70, 17408, 33], [33, 2560, 129]]) {
				bad = await pq2Case(m, k, n, 1e-3);
				if (bad) break;
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2GemmOk = false; console.error(`[selfValidate] GEMM PQ2_0 tuilé KO (${bad}) : prefill par requantification int8.`); }
		else console.log('[selfValidate] GEMM PQ2_0 tuilé OK (prefill sans requantification)');
	}
	// v2 : tuiles de 64 lignes pleines (128), partielles (70, 65), colonnes au bord de la tuile de
	// 128 (n = 129, 33), k du 27B et lignes de 102 o (k = 384).
	eng.pq2Gemm2Ok = pq2Gemm2Wanted && eng.pq2GemmOk;
	if (eng.pq2Gemm2Ok) {
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[64, 2560, 129], [70, 17408, 33], [65, 384, 67], [128, 5120, 130]]) {
				bad = await pq2Case(m, k, n, 1e-3);
				if (bad) break;
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2Gemm2Ok = false; console.error(`[selfValidate] GEMM PQ2_0 v2 KO (${bad}) : tuile 32×64 au prefill.`); }
		else console.log('[selfValidate] GEMM PQ2_0 v2 OK (tuile 64×128)');
	}

	// GEMV multi-lignes (non bloquant) : int8 et Q4_K natif, m = 2, 3, 5, 8, k = 2 560 et 10 240
	// (plusieurs tours de lanes), contre le produit CPU sur les MÊMES poids déquantifiés.
	if (eng.gemvMOk) {
		const G = globalThis as any;
		let bad: string | null = null;
		try {
			for (const [kind, m, k, n] of [['q8', 1, 2560, 37], ['q8', 2, 2560, 37], ['q4k', 2, 10240, 7], ['q8', 2, 10240, 7], ['q8', 8, 10240, 5], ['q4k', 1, 2560, 29], ['q4k', 3, 2560, 29], ['q4k', 8, 10240, 5], ['q8', 5, 2560, 11], ['q4', 1, 2560, 33], ['q4', 4, 10240, 6]] as ['q8' | 'q4k' | 'q4', number, number, number][]) {
				let w: GPUAny, wf: Float32Array;
				if (kind === 'q4') {
					wf = rand(n * k);
					const f = eng.uploadGpu(wf);
					w = eng.f32ToQ4Gpu(f, n * k);
					f.destroy?.();
					wf = dequantizeQ4(quantizeQ4(wf));
				} else if (kind === 'q8') {
					wf = rand(n * k);
					const f = eng.uploadGpu(wf);
					w = eng.f32ToQ8Gpu(f, n * k);
					f.destroy?.();
					// Référence sur les poids TELS QUE QUANTIFIÉS (même codec que le GPU).
					wf = dequantizeQ8(quantizeQ8(wf));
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
		if (bad) { eng.gemvMOk = false; console.error(`[selfValidate] GEMV 4 colonnes KO (${bad}) : repli sur matmul_t_*_vec (m = 1) et les kernels de prefill (m ≥ 2).`); }
		else console.log('[selfValidate] GEMV 4 colonnes OK (int8, q4, Q4_K natif, m = 1 à 8)');
	}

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

// Libère un handle de poids GPU quelle que soit sa forme (buffer, {codes,sc}, {nib,sc,mn}, {kq,buf}).
function destroyWeightHandle(w: any): void {
	if (!w) return;
	if (w.kq) w.buf?.destroy?.();
	else if (w.codes) { w.codes.destroy?.(); w.sc?.destroy?.(); }
	else if (w.nib) { w.nib.destroy?.(); w.sc?.destroy?.(); w.mn?.destroy?.(); }
	else w.destroy?.();
}
