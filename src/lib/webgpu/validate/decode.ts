// selfValidate — le chemin de décodage : cache KV, argmax, décodage résident, échantillonnage GPU.
// Sections appelées DANS L'ORDRE par ../selfValidate.ts ; `false` = échec bloquant déjà consigné par
// kit.fail (le corps de chaque section est celui de l'ancienne fonction unique, déplacé tel quel).

import { rmsnormCpu } from '../cpuRef';
import type { WebGpuEngine, LayerCfg, LayerWeights, LayerWeightsGpu } from '../kernels';
import type { Kit } from './kit';

type GPUAny = any;

// top-K à réduction parallèle (gate non bloquant).
export async function checkTopKPar(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// cache KV prefill→décodage, projection + argmax, décodage résident, échantillonnage GPU.
export async function checkDecodePath(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { fail, rand, closeRel } = kit;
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
		// (c) Soumission fractionnée (chunkSubmitOk) : sur 3 couches, deux soumissions anticipées (après
		// 1 et 2 couches). Mêmes kernels dans le même ordre, seul le découpage change : le résultat
		// doit être IDENTIQUE au bit près à la soumission unique. Gate non bloquant.
		if (eng.chunkSubmitOk) {
			const three = [gpuW, gpuW, gpuW];
			eng.resetKvGpu(); eng.chunkSubmitOk = false;
			const one = await eng.runDecodeGpu(x, { ...cfg, seq: 4 }, three, 0, finalNormBuf, 'selftest-C');
			eng.resetKvGpu(); eng.chunkSubmitOk = true;
			const split = await eng.runDecodeGpu(x, { ...cfg, seq: 4 }, three, 0, finalNormBuf, 'selftest-D');
			if (!(one.length === split.length && one.every((v, i) => v === split[i]))) {
				eng.chunkSubmitOk = false;
				console.error('[selfValidate] soumission fractionnée ≠ soumission unique → repli une soumission par forward');
			}
		}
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
	return true;
}
