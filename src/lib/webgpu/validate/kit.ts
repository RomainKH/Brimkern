// Outils partagés des sections de selfValidate : consignation de l'échec, tolérances, tirage.
import type { WebGpuEngine } from '../kernels';

export interface Kit {
	fail: (stage: string) => false;
	close: (x: Float32Array, y: Float32Array) => boolean;
	rand: (n: number) => Float32Array;
	closeRel: (x: Float32Array, y: Float32Array, tol?: number) => boolean;
}

export function makeKit(eng: WebGpuEngine): Kit {
	// Record + log which check failed (returns false so call sites stay `return fail('x')`).
	const fail = (stage: string): false => {
		eng.validationFailure = stage;
		console.error('[selfValidate] FAILED at:', stage, '(hasF16=' + eng.hasF16 + ')');
		return false;
	};
	const close = (x: Float32Array, y: Float32Array) =>
		x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 1e-3);
	const rand = (n: number) => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
	// Relative tolerance for the deeper kernels / chained matmuls (error accumulates).
	const closeRel = (x: Float32Array, y: Float32Array, tol = 3e-3) =>
		x.length === y.length && x.every((val, i) => Math.abs(val - y[i]) <= tol * (1 + Math.abs(y[i])));
	return { fail, close, rand, closeRel };
}
