// Gate du drafter DSpark (§ 34.8) : le pas de Markov `dspark_markov` contre le CPU.
// NON bloquant : un échec coupe le drafter (dsparkOk = false), le décodage reste jeton par jeton.

import { f32ToF16, dequantQ4KCpu } from '../cpuRef';
import type { WebGpuEngine } from '../kernels';
import type { Kit } from './kit';

type GPUAny = any;

// Q4_K aléatoire mais réaliste (d, dmin petits) : `rows` lignes d'UNE super-bloc.
function randQ4K(rows: number): Uint8Array {
	const b = new Uint8Array(rows * 144);
	for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
	for (let j = 0; j < rows; j++) {
		const dv = new DataView(b.buffer, j * 144);
		dv.setUint16(0, f32ToF16(0.01 + Math.random() * 0.02), true);
		dv.setUint16(2, f32ToF16(0.005 + Math.random() * 0.01), true);
	}
	return b;
}

export async function checkDsparkMarkov(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	if (!eng.dsparkOk) return true;
	const G = globalThis as any;
	let bad: string | null = null;
	try {
		// n non multiple de 64 (bord de la grille) ; deux lignes de logits, on lit la 2e ; prev lu à un
		// décalage non nul du tampon (comme l'identifiant de tête d'une sortie top-K).
		for (const [n, prev, prevOff] of [[333, 217, 3], [4096 + 17, 4100, 0]] as [number, number, number][]) {
			const w1b = randQ4K(n), w2b = randQ4K(n);
			const w1f = dequantQ4KCpu(w1b.subarray(prev * 144, (prev + 1) * 144), 1);
			const w2f = dequantQ4KCpu(w2b, n);
			const logits = kit.rand(2 * n);
			const ref = new Float32Array(n);
			for (let r = 0; r < n; r++) { let acc = 0; for (let i = 0; i < 256; i++) acc += w2f[r * 256 + i] * w1f[i]; ref[r] = logits[n + r] + acc; }
			const w1 = eng.uploadKq('Q4_K', w1b), w2 = eng.uploadKq('Q4_K', w2b);
			const pv = new Uint32Array(8); pv[prevOff] = prev;
			const pb = eng.storage(pv.byteLength); eng.device.queue.writeBuffer(pb, 0, pv);
			const lb = eng.storage(logits.byteLength); eng.device.queue.writeBuffer(lb, 0, logits);
			const trash: GPUAny[] = [];
			const enc = eng.device.createCommandEncoder();
			const col = eng.recDsparkMarkov(enc, trash, pb, prevOff, w1.buf, w2.buf, lb, 1, n);
			const read = eng.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
			enc.copyBufferToBuffer(col, 0, read, 0, n * 4);
			eng.device.queue.submit([enc.finish()]);
			await read.mapAsync(G.GPUMapMode.READ);
			const got = new Float32Array(read.getMappedRange().slice(0));
			read.unmap(); read.destroy();
			w1.buf.destroy?.(); w2.buf.destroy?.();
			eng.release([...trash, pb, lb]);
			let mx = 0; for (const v of ref) mx = Math.max(mx, Math.abs(v));
			const i = got.findIndex((v, k) => !(Math.abs(v - ref[k]) <= 2e-3 * (mx + 1)));
			if (i >= 0) { bad = `n=${n} ligne ${i} : ${got[i]} contre ${ref[i]}`; break; }
		}
	} catch (e) { bad = String(e); }
	if (bad) { eng.dsparkOk = false; console.error(`[selfValidate] Markov DSpark KO (${bad}) : drafter coupé, décodage jeton par jeton.`); }
	else console.log('[selfValidate] Markov DSpark OK (Q4_K natif, w1[prev] lu sur le GPU)');
	return true;
}
