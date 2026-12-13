// selfValidate — les formats de poids : déquantification GPU, K-quant natifs, PQ2_0 natif et ses GEMM.
// Sections appelées DANS L'ORDRE par ../selfValidate.ts ; `false` = échec bloquant déjà consigné par
// kit.fail. checkDequant n'a plus de test bloquant depuis le 2026-12-13 (replis CPU par type).

import { f32ToF16, dequantQ8_0Cpu, dequantQ5_0Cpu, dequantQ4_0Cpu, dequantQ5_KCpu, dequantQ3KCpu, dequantQ4_1Cpu } from '../cpuRef';
import { dequantQ4KCpu, dequantQ6KCpu, hadamardRowsCpu, dequantPQ2_0Cpu } from '../cpuRef';
import type { WebGpuEngine } from '../kernels';
import type { Kit } from './kit';

type GPUAny = any;

// déquantification GPU Q4_K, Q8_0, Q5_0, Q6_K, Q4_0, Q5_K, Q3_K, Q4_1, PQ2_0.
export async function checkDequant(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { closeRel } = kit;
	// Chaque type est un gate NON BLOQUANT (repli CPU, cf. dequantGpuOff) : sous D3D12 (FXC), Q5_0 puis
	// Q6_K tombaient, et un échec bloquant arrêtait selfValidate avant les archis. L'indice du premier
	// écart est consigné, pour remonter à la ligne du kernel qui diverge.
	const firstDiff = (got: Float32Array, ref: Float32Array) => ref.findIndex((v, k) => !(Math.abs(got[k] - v) <= 1e-4 * (1 + Math.abs(v))));
	const gate = (type: string, got: Float32Array, ref: Float32Array) => {
		if (closeRel(got, ref, 1e-4)) return;
		eng.dequantGpuOff.add(type);
		const i = firstDiff(got, ref);
		console.warn(`[selfValidate] dequant.${type} en échec (indice ${i} : GPU ${got[i]}, CPU ${ref[i]}), repli sur CPU`);
	};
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
		if (!eng.dequantGpuOff.has('Q4_K')) gate('Q4_K', await eng.dequantizeQ4K(bytes, nBlocks * 256), dequantQ4KCpu(bytes, nBlocks));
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
		gate('Q8_0', await eng.dequantizeByType('Q8_0', q8, nb * 32), dequantQ8_0Cpu(q8, nb));
		// Q5_0 : gate NON BLOQUANT (cf. dequantQ50Ok) — il tombe sous D3D12 sans cause trouvée, et son
		// échec ne doit plus masquer les tests qui suivent. L'indice du premier écart est consigné :
		// sous 16 (quartet bas) ou au-dessus (quartet haut) dit quelle moitié du kernel diverge.
		if (eng.dequantQ50Ok) {
			const q5 = withScale(randBytes(nb * 22), 22);
			const got5 = await eng.dequantizeByType('Q5_0', q5, nb * 32);
			const ref5 = dequantQ5_0Cpu(q5, nb);
			if (!closeRel(got5, ref5, 1e-4)) {
				eng.dequantQ50Ok = false;
				const i = firstDiff(got5, ref5);
				console.warn(`[selfValidate] dequant.Q5_0 en échec (indice ${i} : GPU ${got5[i]}, CPU ${ref5[i]}), repli sur CPU`);
			}
		}
		const q6 = withScale(randBytes(nb * 210), 210);
		gate('Q6_K', await eng.dequantizeByType('Q6_K', q6, nb * 256), dequantQ6KCpu(q6, nb));

		// Q4_0 (18-byte blocks): controlled f16 d at offset 0.
		const q40 = withScale(randBytes(nb * 18), 18);
		gate('Q4_0', await eng.dequantizeByType('Q4_0', q40, nb * 32), dequantQ4_0Cpu(q40, nb));

		// Q5_K (176-byte super-blocks): controlled f16 d (offset 0) + dmin (offset 2).
		const q5k = randBytes(nb * 176);
		const dv5 = new DataView(q5k.buffer);
		for (let blk = 0; blk < nb; blk++) {
			dv5.setUint16(blk * 176, f32ToF16(0.005 + Math.random() * 0.05), true);
			dv5.setUint16(blk * 176 + 2, f32ToF16(0.001 + Math.random() * 0.02), true);
		}
		gate('Q5_K', await eng.dequantizeByType('Q5_K', q5k, nb * 256), dequantQ5_KCpu(q5k, nb));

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
	return true;
}

// poids Q4_K / Q6_K natifs (gate non bloquant).
export async function checkNativeKQuant(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// poids PQ2_0 natifs, GEMM tuilé v1 et v2 (gates non bloquants).
export async function checkPq2(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	// Idem pour le GEMV à deux lignes : le cas m = 2 du GEMM tuilé passerait par lui. Coupé pendant
	// les tests natifs et GEMM, testé seul à la fin.
	const pq2Vec2Wanted = eng.pq2Vec2Ok;
	eng.pq2Vec2Ok = false;
	// Et pour le GEMV tuilé en registres : les cas m = 1 du gate natif visent matmul_t_pq2_vec (son
	// repli). Coupé ici, testé seul à la fin.
	const pq2RtWanted = eng.pq2RtOk;
	eng.pq2RtOk = false;
	// Idem à deux lignes : les cas m = 2 du GEMM et de vec2 passeraient par rt2x4.
	const pq2Rt2Wanted = eng.pq2Rt2Ok;
	eng.pq2Rt2Ok = false;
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
	// GEMV PQ2_0 à deux lignes (vérification MTP) : k du 27B (5 120, 6 144, 17 408) et du 4B (2 560),
	// lignes de 102 o (k = 384 : codes qui commencent à 2 modulo 4), n non multiple de 64 et au-delà
	// d'une foulée de grille (n = 130).
	eng.pq2Vec2Ok = pq2Vec2Wanted && eng.pq2NativeOk;
	if (eng.pq2Vec2Ok) {
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[2, 5120, 37], [2, 17408, 9], [2, 6144, 13], [2, 384, 67], [2, 2560, 130]]) {
				bad = await pq2Case(m, k, n, 2e-3);
				if (bad) break;
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2Vec2Ok = false; console.error(`[selfValidate] GEMV PQ2_0 à deux lignes KO (${bad}) : m = 2 par le GEMM tuilé.`); }
		else console.log('[selfValidate] GEMV PQ2_0 à deux lignes OK (vérification MTP)');
	}
	// GEMV PQ2_0 tuilé en registres (décodage, 8 lignes par workgroup) : k du 27B (5 120, 6 144,
	// 17 408) et du 4B (2 560 : 20 blocs, pas un multiple de 8) ; n non multiple de 8 (dernières
	// lignes du workgroup bornées) ; k = 384 et k = 128 → lignes de 102 et 34 o, qui commencent à 2
	// modulo 4 une sur deux (deux parités dans un même workgroup) ; k = 128, n = 262 153 → plus de
	// 32 768 workgroups, grille en deux dimensions (foulée de gemvGrid).
	eng.pq2RtOk = pq2RtWanted && eng.pq2NativeOk;
	if (eng.pq2RtOk) {
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[1, 5120, 37], [1, 17408, 9], [1, 6144, 16], [1, 2560, 130], [1, 384, 67], [1, 128, 262153]]) {
				bad = await pq2Case(m, k, n, 2e-3);
				if (bad) break;
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2RtOk = false; console.error(`[selfValidate] GEMV PQ2_0 tuilé KO (${bad}) : décodage par matmul_t_pq2_vec.`); }
		else console.log('[selfValidate] GEMV PQ2_0 tuilé OK (décodage, 8 lignes par workgroup)');
	}
	// À deux lignes d'activations (vérification MTP, 4 lignes de poids par workgroup) : mêmes formes.
	eng.pq2Rt2Ok = pq2Rt2Wanted && eng.pq2NativeOk;
	if (eng.pq2Rt2Ok) {
		let bad: string | null = null;
		try {
			for (const [m, k, n] of [[2, 5120, 37], [2, 17408, 9], [2, 6144, 16], [2, 2560, 130], [2, 384, 67], [2, 128, 131077]]) {
				bad = await pq2Case(m, k, n, 2e-3);
				if (bad) break;
			}
		} catch (e) { bad = String(e); }
		if (bad) { eng.pq2Rt2Ok = false; console.error(`[selfValidate] GEMV PQ2_0 tuilé à deux lignes KO (${bad}) : vérification MTP par vec2.`); }
		else console.log('[selfValidate] GEMV PQ2_0 tuilé à deux lignes OK (vérification MTP)');
	}
	return true;
}
