// Références CPU des kernels WGSL : chaque gate de selfValidate compare le GPU à l'une d'elles,
// et quelques chemins de repli s'en servent (déquantification sur CPU). Sorties de kernels.ts le
// 2026-12-07 (déplacement tel quel).

import type { LayerCfg, LayerWeights } from './kernels';

// fp16 bits → f32, mirroring the WGSL `f16` helper exactly.
export function f16ToF32(h: number): number {
	const s = (h >> 15) & 1;
	const e = (h >> 10) & 0x1f;
	const m = h & 0x3ff;
	let val: number;
	if (e === 0) val = m * 5.9604645e-8;
	else if (e === 31) val = 65504;
	else val = (1 + m / 1024) * 2 ** (e - 15);
	return s === 1 ? -val : val;
}

// f32 → fp16 bits (round-to-nearest-even), used only to build test data in a range
// that decodes cleanly (no inf/nan/subnormal) on both CPU and GPU.
export function f32ToF16(val: number): number {
	const f = new Float32Array(1);
	const i = new Uint32Array(f.buffer);
	f[0] = val;
	const x = i[0];
	const sign = (x >> 16) & 0x8000;
	let exp = ((x >> 23) & 0xff) - 127 + 15;
	let mant = x & 0x7fffff;
	if (exp <= 0) return sign; // flush tiny to zero (test inputs avoid this)
	if (exp >= 31) return sign | 0x7bff; // clamp to max-normal
	// round mantissa to 10 bits, round-to-nearest-even
	const round = (mant >> 13) + ((mant >> 12) & 1);
	mant = round;
	if (mant === 0x400) { mant = 0; exp += 1; }
	return sign | (exp << 10) | (mant & 0x3ff);
}

// CPU reference for Q4_K dequant, mirroring llama.cpp dequantize_row_q4_K.
export function dequantQ4KCpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 256);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 144;
		const d = f16ToF32(dv.getUint16(base, true));
		const dmin = f16ToF32(dv.getUint16(base + 2, true));
		const sc = (j: number): [number, number] => {
			const s = (k: number) => bytes[base + 4 + k]; // scales[12] at offset 4
			if (j < 4) return [s(j) & 63, s(j + 4) & 63];
			return [
				(s(j + 4) & 0xf) | ((s(j - 4) >> 6) << 4),
				(s(j + 4) >> 4) | ((s(j) >> 6) << 4)
			];
		};
		const outBase = blk * 256;
		let is = 0;
		let qsOff = 0;
		for (let j = 0; j < 256; j += 64) {
			const [a0, a1] = sc(is);
			const d1 = d * a0, m1 = dmin * a1;
			const [b0, b1] = sc(is + 1);
			const d2 = d * b0, m2 = dmin * b1;
			for (let l = 0; l < 32; l++) {
				const v = bytes[base + 16 + qsOff + l]; // qs[128] at offset 16
				out[outBase + j + l] = d1 * (v & 0xf) - m1;
				out[outBase + j + 32 + l] = d2 * (v >> 4) - m2;
			}
			qsOff += 32;
			is += 2;
		}
	}
	return out;
}

// Signed int8 from a byte.
export function si8(b: number): number { return b > 127 ? b - 256 : b; }

// CPU references for the other GGML quant types (mirror llama.cpp dequantize_row_*).
export function dequantQ8_0Cpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 32);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 34;
		const d = f16ToF32(dv.getUint16(base, true));
		for (let l = 0; l < 32; l++) out[blk * 32 + l] = d * si8(bytes[base + 2 + l]);
	}
	return out;
}

export function dequantQ5_0Cpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 32);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 22;
		const d = f16ToF32(dv.getUint16(base, true));
		const qh = dv.getUint32(base + 2, true);
		for (let j = 0; j < 16; j++) {
			const qsj = bytes[base + 6 + j];
			const xh0 = ((qh >>> j) << 4) & 0x10;
			const xh1 = (qh >>> (j + 12)) & 0x10;
			out[blk * 32 + j] = d * (((qsj & 0xf) | xh0) - 16);
			out[blk * 32 + j + 16] = d * (((qsj >> 4) | xh1) - 16);
		}
	}
	return out;
}

// Q4_0 CPU reference (mirror llama.cpp dequantize_row_q4_0): y[j]=d*((q&0xF)-8), y[j+16]=d*((q>>4)-8).
export function dequantQ4_0Cpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 32);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 18;
		const d = f16ToF32(dv.getUint16(base, true));
		for (let j = 0; j < 16; j++) {
			const qsj = bytes[base + 2 + j];
			out[blk * 32 + j] = d * ((qsj & 0xf) - 8);
			out[blk * 32 + j + 16] = d * ((qsj >> 4) - 8);
		}
	}
	return out;
}

// Q5_K CPU reference (mirror llama.cpp dequantize_row_q5_K): Q4_K scales/mins + a 5th bit from qh.
export function dequantQ5_KCpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 256);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 176;
		const d = f16ToF32(dv.getUint16(base, true));
		const dmin = f16ToF32(dv.getUint16(base + 2, true));
		const sc = (j: number): [number, number] => {
			const s = (k: number) => bytes[base + 4 + k]; // scales[12] at offset 4
			if (j < 4) return [s(j) & 63, s(j + 4) & 63];
			return [(s(j + 4) & 0xf) | ((s(j - 4) >> 6) << 4), (s(j + 4) >> 4) | ((s(j) >> 6) << 4)];
		};
		const ob = blk * 256;
		let is = 0, qsOff = 0, u1 = 1, u2 = 2;
		for (let j = 0; j < 256; j += 64) {
			const [a0, a1] = sc(is); const d1 = d * a0, m1 = dmin * a1;
			const [b0, b1] = sc(is + 1); const d2 = d * b0, m2 = dmin * b1;
			for (let l = 0; l < 32; l++) {
				const ql = bytes[base + 48 + qsOff + l];
				const qhl = bytes[base + 16 + l];
				out[ob + j + l] = d1 * ((ql & 0xf) + ((qhl & u1) ? 16 : 0)) - m1;
				out[ob + j + 32 + l] = d2 * ((ql >> 4) + ((qhl & u2) ? 16 : 0)) - m2;
			}
			qsOff += 32; is += 2; u1 <<= 2; u2 <<= 2;
		}
	}
	return out;
}

export function dequantQ6KCpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 256);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 210;
		const d = f16ToF32(dv.getUint16(base + 208, true));
		const ob = blk * 256;
		for (let half = 0; half < 2; half++) {
			const qlB = base + half * 64, qhB = base + 128 + half * 32, scB = base + 192 + half * 8, outB = ob + half * 128;
			for (let l = 0; l < 32; l++) {
				const is = (l / 16) | 0;
				const qll = bytes[qlB + l], qll32 = bytes[qlB + l + 32], qhl = bytes[qhB + l];
				const q1 = ((qll & 0xf) | (((qhl >> 0) & 3) << 4)) - 32;
				const q2 = ((qll32 & 0xf) | (((qhl >> 2) & 3) << 4)) - 32;
				const q3 = ((qll >> 4) | (((qhl >> 4) & 3) << 4)) - 32;
				const q4 = ((qll32 >> 4) | (((qhl >> 6) & 3) << 4)) - 32;
				out[outB + l] = d * si8(bytes[scB + is]) * q1;
				out[outB + l + 32] = d * si8(bytes[scB + is + 2]) * q2;
				out[outB + l + 64] = d * si8(bytes[scB + is + 4]) * q3;
				out[outB + l + 96] = d * si8(bytes[scB + is + 6]) * q4;
			}
		}
	}
	return out;
}

// Q3_K CPU reference (mirror llama.cpp dequantize_row_q3_K): 110-byte super-blocks (256 weights).
export function dequantQ3KCpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const kmask1 = 0x03030303;
	const kmask2 = 0x0f0f0f0f;
	const out = new Float32Array(nBlocks * 256);
	let yIdx = 0;
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let i = 0; i < nBlocks; i++) {
		const base = i * 110;
		const d_all = f16ToF32(dv.getUint16(base + 108, true));
		const aux = new Int32Array(4);
		for (let w = 0; w < 3; w++) {
			aux[w] = bytes[base + 96 + w * 4] | (bytes[base + 96 + w * 4 + 1] << 8) | (bytes[base + 96 + w * 4 + 2] << 16) | (bytes[base + 96 + w * 4 + 3] << 24);
		}
		const tmp = aux[2];
		aux[2] = ((aux[0] >>> 4) & kmask2) | (((tmp >>> 4) & kmask1) << 4);
		aux[3] = ((aux[1] >>> 4) & kmask2) | (((tmp >>> 6) & kmask1) << 4);
		aux[0] = (aux[0] & kmask2) | (((tmp >>> 0) & kmask1) << 4);
		aux[1] = (aux[1] & kmask2) | (((tmp >>> 2) & kmask1) << 4);
		const scales = new Int8Array(aux.buffer);
		let is = 0;
		let qBase = base + 32;
		const hmBase = base;
		let m = 1;
		for (let n = 0; n < 256; n += 128) {
			let shift = 0;
			for (let j = 0; j < 4; j++) {
				const dl0 = d_all * (scales[is++] - 32);
				for (let l = 0; l < 16; l++) {
					const qVal = (bytes[qBase + l] >>> shift) & 3;
					const hSub = (bytes[hmBase + l] & m) ? 0 : 4;
					out[yIdx++] = dl0 * (qVal - hSub);
				}
				const dl1 = d_all * (scales[is++] - 32);
				for (let l = 0; l < 16; l++) {
					const qVal = (bytes[qBase + 16 + l] >>> shift) & 3;
					const hSub = (bytes[hmBase + 16 + l] & m) ? 0 : 4;
					out[yIdx++] = dl1 * (qVal - hSub);
				}
				shift += 2;
				m = (m << 1) & 0xff;
			}
			qBase += 32;
		}
	}
	return out;
}

// Q4_1 CPU reference (mirror llama.cpp dequantize_row_q4_1): 20-byte blocks (32 weights).
export function dequantQ4_1Cpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 32);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 20;
		const d = f16ToF32(dv.getUint16(base, true));
		const m = f16ToF32(dv.getUint16(base + 2, true));
		const ob = blk * 32;
		for (let j = 0; j < 16; j++) {
			const qsj = bytes[base + 4 + j];
			out[ob + j] = (qsj & 0x0f) * d + m;
			out[ob + j + 16] = (qsj >> 4) * d + m;
		}
	}
	return out;
}

// PQ2_0 CPU reference (miroir de dequantize_row_pq2_0, fork PrismML-Eng/llama.cpp) : bloc de 34
// octets = d f16 + 32 octets de codes 2 bits, poids j aux bits 2·(j % 4) de l'octet j / 4,
// w = (q − 1)·d (00 = −1, 01 = 0, 10 = +1, 11 = +2 réservé).
// Référence CPU de hadamard_rows (et de l'inverse de l'embedding, cf. hadamardInverseRowCpu) :
// permutation gdn_v_grouped optionnelle, signes, puis Walsh-Hadamard de Sylvester normalisée par
// blocs de 1 024 (FWHT en place).
export function fwhtInPlace(v: Float32Array, off: number, n = 1024): void {
	for (let h = 1; h < n; h *= 2) {
		for (let i = 0; i < n; i += 2 * h) {
			for (let j = i; j < i + h; j++) {
				const a = v[off + j], c = v[off + j + h];
				v[off + j] = a + c; v[off + j + h] = a - c;
			}
		}
	}
	const s = 1 / Math.sqrt(n);
	for (let j = 0; j < n; j++) v[off + j] *= s;
}

export function hadamardRowsCpu(x: Float32Array, T: number, W: number, signs: Float32Array, perm?: { hd: number; nk: number; rep: number }): Float32Array {
	const y = new Float32Array(T * W);
	for (let t = 0; t < T; t++) {
		for (let j = 0; j < W; j++) {
			let src = j;
			if (perm && perm.rep > 1) { const hd = j % perm.hd, q = Math.floor(j / perm.hd); src = hd + perm.hd * (Math.floor(q / perm.rep) + perm.nk * (q % perm.rep)); }
			y[t * W + j] = x[t * W + src] * signs[j];
		}
		for (let b = 0; b < W; b += 1024) fwhtInPlace(y, t * W + b);
	}
	return y;
}

// Inverse après lecture d'un embedding « latent » : h = s ⊙ (H·z) (Hadamard d'abord, signes ensuite).
export function hadamardInverseRowCpu(z: Float32Array, signs: Float32Array): Float32Array {
	const h = Float32Array.from(z);
	for (let b = 0; b < h.length; b += 1024) fwhtInPlace(h, b);
	for (let j = 0; j < h.length; j++) h[j] *= signs[j];
	return h;
}

// BF16 = les 16 bits de poids fort d'un f32 (Bonsai 27B : ssm_alpha / ssm_beta, [5 120, 48]).
export function bf16ToF32(bytes: Uint8Array, nElems: number): Float32Array {
	const out = new Float32Array(nElems);
	const u = new Uint32Array(out.buffer);
	const dv = new DataView(bytes.buffer, bytes.byteOffset, nElems * 2);
	for (let i = 0; i < nElems; i++) u[i] = dv.getUint16(i * 2, true) << 16;
	return out;
}

export function dequantPQ2_0Cpu(bytes: Uint8Array, nBlocks: number): Float32Array {
	const out = new Float32Array(nBlocks * 128);
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	for (let blk = 0; blk < nBlocks; blk++) {
		const base = blk * 34;
		const d = f16ToF32(dv.getUint16(base, true));
		const ob = blk * 128;
		for (let j = 0; j < 128; j++) out[ob + j] = (((bytes[base + 2 + (j >> 2)] >> ((j & 3) * 2)) & 3) - 1) * d;
	}
	return out;
}

// ── Références CPU des briques du décodeur LTX (miroirs de diffusers autoencoder_kl_ltx.py).
export function conv3dCpu(x: Float32Array, w: Float32Array, b: Float32Array, Cin: number, T: number, H: number, W: number, Cout: number): Float32Array {
	const HW = H * W, m = T * HW, o = new Float32Array(Cout * m);
	for (let co = 0; co < Cout; co++) for (let t = 0; t < T; t++) for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
		let acc = b[co];
		for (let ci = 0; ci < Cin; ci++) for (let kt = 0; kt < 3; kt++) {
			const it = Math.min(Math.max(t + kt - 1, 0), T - 1); // temporel répliqué
			for (let kh = 0; kh < 3; kh++) { const iy = y + kh - 1; if (iy < 0 || iy >= H) continue;
				for (let kw = 0; kw < 3; kw++) { const ix = xx + kw - 1; if (ix < 0 || ix >= W) continue;
					acc += x[((ci * T + it) * H + iy) * W + ix] * w[(((co * Cin + ci) * 3 + kt) * 3 + kh) * 3 + kw];
				} }
		}
		o[co * m + t * HW + y * W + xx] = acc;
	}
	return o;
}

export function ltxNormActCpu(x: Float32Array, ada: Float32Array, C: number, S: number, shiftOff: number, scaleOff: number, eps: number): Float32Array {
	const o = new Float32Array(C * S);
	for (let s = 0; s < S; s++) {
		let ss = 0; for (let c = 0; c < C; c++) { const v = x[c * S + s]; ss += v * v; }
		const inv = 1 / Math.sqrt(ss / C + eps);
		for (let c = 0; c < C; c++) { const v = x[c * S + s] * inv * (1 + ada[scaleOff + c]) + ada[shiftOff + c]; o[c * S + s] = v / (1 + Math.exp(-v)); }
	}
	return o;
}

export function ltxD2sCpu(cv: Float32Array, res: Float32Array | null, C: number, T: number, H: number, W: number, Cres: number): Float32Array {
	const OT = 2 * T - 1, OH = 2 * H, OW = 2 * W, HW = H * W, o = new Float32Array(C * OT * OH * OW);
	for (let c = 0; c < C; c++) for (let ot = 0; ot < OT; ot++) for (let oy = 0; oy < OH; oy++) for (let ox = 0; ox < OW; ox++) {
		const f = ot + 1, t = f >> 1, st = f & 1, h = oy >> 1, sh = oy & 1, w = ox >> 1, sw = ox & 1;
		let v = cv[((((c * 2 + st) * 2 + sh) * 2 + sw) * T + t) * HW + h * W + w];
		if (res) { const cr = c % (Cres / 8); v += res[((((cr * 2 + st) * 2 + sh) * 2 + sw) * T + t) * HW + h * W + w]; }
		o[((c * OT + ot) * OH + oy) * OW + ox] = v;
	}
	return o;
}

export function ltxUnpatchifyCpu(x: Float32Array, C: number, T: number, H: number, W: number): Float32Array {
	const OH = 4 * H, OW = 4 * W, HW = H * W, o = new Float32Array(C * T * OH * OW);
	for (let c = 0; c < C; c++) for (let t = 0; t < T; t++) for (let oy = 0; oy < OH; oy++) for (let ox = 0; ox < OW; ox++) {
		const cin = (c * 4 + (ox & 3)) * 4 + (oy & 3);
		o[((c * T + t) * OH + oy) * OW + ox] = x[(cin * T + t) * HW + (oy >> 2) * W + (ox >> 2)];
	}
	return o;
}

// ── Références CPU des briques RIFE (miroirs PyTorch : ConvTranspose2d, PixelShuffle, F.interpolate
// bilinéaire align_corners=False, grid_sample bilinéaire align_corners=True + border).
export function convTranspose2dCpu(x: Float32Array, w: Float32Array, b: Float32Array, Cin: number, H: number, W: number, Cout: number, k: number, st: number, pad: number): Float32Array {
	const OH = (H - 1) * st - 2 * pad + k, OW = (W - 1) * st - 2 * pad + k;
	const o = new Float32Array(Cout * OH * OW);
	for (let co = 0; co < Cout; co++) o.fill(b[co], co * OH * OW, (co + 1) * OH * OW);
	for (let ci = 0; ci < Cin; ci++) for (let iy = 0; iy < H; iy++) for (let ix = 0; ix < W; ix++) {
		const v = x[(ci * H + iy) * W + ix];
		for (let co = 0; co < Cout; co++) for (let ky = 0; ky < k; ky++) for (let kx = 0; kx < k; kx++) {
			const oy = iy * st - pad + ky, ox = ix * st - pad + kx;
			if (oy < 0 || ox < 0 || oy >= OH || ox >= OW) continue;
			o[(co * OH + oy) * OW + ox] += v * w[((ci * Cout + co) * k + ky) * k + kx];
		}
	}
	return o;
}

export function pixelShuffle2Cpu(x: Float32Array, C: number, H: number, W: number): Float32Array {
	const o = new Float32Array(C * 4 * H * W), OH = 2 * H, OW = 2 * W;
	for (let c = 0; c < C; c++) for (let y = 0; y < OH; y++) for (let xx = 0; xx < OW; xx++)
		o[(c * OH + y) * OW + xx] = x[((c * 4 + (y % 2) * 2 + (xx % 2)) * H + (y >> 1)) * W + (xx >> 1)];
	return o;
}

export function resizeBilinearCpu(x: Float32Array, C: number, H: number, W: number, OH: number, OW: number): Float32Array {
	const o = new Float32Array(C * OH * OW), ry = H / OH, rx = W / OW;
	for (let c = 0; c < C; c++) for (let y = 0; y < OH; y++) for (let xx = 0; xx < OW; xx++) {
		const sy = Math.max((y + 0.5) * ry - 0.5, 0), sx = Math.max((xx + 0.5) * rx - 0.5, 0);
		const y0 = Math.min(Math.floor(sy), H - 1), x0 = Math.min(Math.floor(sx), W - 1);
		const y1 = Math.min(y0 + 1, H - 1), x1 = Math.min(x0 + 1, W - 1), ly = sy - y0, lx = sx - x0, bb = c * H * W;
		const top = x[bb + y0 * W + x0] * (1 - lx) + x[bb + y0 * W + x1] * lx;
		const bot = x[bb + y1 * W + x0] * (1 - lx) + x[bb + y1 * W + x1] * lx;
		o[(c * OH + y) * OW + xx] = top * (1 - ly) + bot * ly;
	}
	return o;
}

export function warpCpu(x: Float32Array, flow: Float32Array, C: number, H: number, W: number, fc: number): Float32Array {
	const HW = H * W, o = new Float32Array(C * HW);
	for (let p = 0; p < HW; p++) {
		const sx = Math.min(Math.max((p % W) + flow[fc * HW + p], 0), W - 1);
		const sy = Math.min(Math.max(Math.floor(p / W) + flow[(fc + 1) * HW + p], 0), H - 1);
		const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(x0 + 1, W - 1), y1 = Math.min(y0 + 1, H - 1), lx = sx - x0, ly = sy - y0;
		for (let c = 0; c < C; c++) {
			const bb = c * HW;
			const top = x[bb + y0 * W + x0] * (1 - lx) + x[bb + y0 * W + x1] * lx;
			const bot = x[bb + y1 * W + x0] * (1 - lx) + x[bb + y1 * W + x1] * lx;
			o[bb + p] = top * (1 - ly) + bot * ly;
		}
	}
	return o;
}

export function matmulCpu(a: Float32Array, b: Float32Array, m: number, k: number, n: number): Float32Array {
	const o = new Float32Array(m * n);
	for (let r = 0; r < m; r++)
		for (let c = 0; c < n; c++) {
			let s = 0;
			for (let i = 0; i < k; i++) s += a[r * k + i] * b[i * n + c];
			o[r * n + c] = s;
		}
	return o;
}

export function rmsnormCpu(x: Float32Array, w: Float32Array, rows: number, dim: number, eps = 1e-5, onePlus = false): Float32Array {
	const o = new Float32Array(rows * dim);
	for (let r = 0; r < rows; r++) {
		let ss = 0;
		for (let i = 0; i < dim; i++) ss += x[r * dim + i] ** 2;
		const inv = 1 / Math.sqrt(ss / dim + eps);
		for (let i = 0; i < dim; i++) o[r * dim + i] = x[r * dim + i] * inv * (onePlus ? 1 + w[i] : w[i]);
	}
	return o;
}

// Référence CPU du M-RoPE : mêmes fréquences que ropeCpu, position choisie par section (t/h/w).
export function mropeCpu(x: Float32Array, pos: Uint32Array, rows: number, headDim: number, nHeads: number, sections: number[], base: number): Float32Array {
	const o = new Float32Array(x.length);
	const half = headDim / 2;
	const c0 = sections[0], c1 = sections[0] + sections[1];
	for (let r = 0; r < rows; r++) {
		const tok = Math.floor(r / nHeads);
		const bse = r * headDim;
		for (let i = 0; i < half; i++) {
			const axis = i < c0 ? 0 : i < c1 ? 1 : 2;
			const p = pos[tok * 3 + axis];
			const freq = p / base ** ((2 * i) / headDim);
			const c = Math.cos(freq), s = Math.sin(freq);
			const x0 = x[bse + i], x1 = x[bse + i + half];
			o[bse + i] = x0 * c - x1 * s;
			o[bse + i + half] = x1 * c + x0 * s;
		}
	}
	return o;
}

// Référence CPU du RoPE à paires ADJACENTES (ggml LLAMA_ROPE_TYPE_NORM) : la fréquence i tourne les
// composantes 2i et 2i+1 (au lieu de i et i+headDim/2). `ff` optionnel = diviseurs par fréquence.
export function ropeInterleavedCpu(x: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000, ff?: Float32Array): Float32Array {
	const out = new Float32Array(x.length);
	const half = headDim / 2;
	for (let r = 0; r < rows; r++) {
		const pos = pastLen + Math.floor(r / nHeads);
		const b = r * headDim;
		for (let i = 0; i < half; i++) {
			const freq = pos / (base ** ((2 * i) / headDim) * (ff ? ff[i] : 1));
			const c = Math.cos(freq), s = Math.sin(freq);
			const x0 = x[b + 2 * i], x1 = x[b + 2 * i + 1];
			out[b + 2 * i] = x0 * c - x1 * s;
			out[b + 2 * i + 1] = x1 * c + x0 * s;
		}
	}
	return out;
}

// Référence CPU du RoPE à facteurs : fréquence i divisée par ff[i].
export function ropeFactorsCpu(x: Float32Array, ff: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000): Float32Array {
	const o = new Float32Array(x.length);
	const half = headDim / 2;
	for (let r = 0; r < rows; r++) {
		const pos = pastLen + Math.floor(r / nHeads);
		const bse = r * headDim;
		for (let i = 0; i < half; i++) {
			const freq = pos / (base ** ((2 * i) / headDim) * ff[i]);
			const c = Math.cos(freq), s = Math.sin(freq);
			const x0 = x[bse + i], x1 = x[bse + i + half];
			o[bse + i] = x0 * c - x1 * s;
			o[bse + i + half] = x1 * c + x0 * s;
		}
	}
	return o;
}

export function ropeCpu(x: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000): Float32Array {
	const o = new Float32Array(x.length);
	const half = headDim / 2;
	for (let r = 0; r < rows; r++) {
		const pos = pastLen + Math.floor(r / nHeads);
		const bse = r * headDim;
		for (let i = 0; i < half; i++) {
			const freq = pos / base ** ((2 * i) / headDim);
			const c = Math.cos(freq), s = Math.sin(freq);
			const x0 = x[bse + i], x1 = x[bse + i + half];
			o[bse + i] = x0 * c - x1 * s;
			o[bse + i + half] = x1 * c + x0 * s;
		}
	}
	return o;
}

export function addBiasCpu(x: Float32Array, bias: Float32Array, cols: number): Float32Array {
	return x.map((v, i) => v + bias[i % cols]) as Float32Array;
}

export function attentionCpu(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scaleOverride?: number, softcap = 0, window = 0): Float32Array {
	const o = new Float32Array(nTokens * nHeads * headDim);
	const scale = scaleOverride ?? 1 / Math.sqrt(headDim);
	const cap = (s: number) => (softcap > 0 ? softcap * Math.tanh(s / softcap) : s);
	const group = nHeads / nKvHeads;
	for (let t = 0; t < nTokens; t++)
		for (let h = 0; h < nHeads; h++) {
			const kvh = Math.floor(h / group);
			const qB = (t * nHeads + h) * headDim;
			const last = pastLen + t;
			const jStart = window > 0 ? Math.max(0, last + 1 - window) : 0;
			const scores: number[] = [];
			let mx = -Infinity;
			for (let j = jStart; j <= last; j++) {
				const kB = (j * nKvHeads + kvh) * headDim;
				let dot = 0;
				for (let dd = 0; dd < headDim; dd++) dot += q[qB + dd] * k[kB + dd];
				const s = cap(dot * scale);
				scores[j] = s;
				if (s > mx) mx = s;
			}
			let denom = 0;
			for (let j = jStart; j <= last; j++) { scores[j] = Math.exp(scores[j] - mx); denom += scores[j]; }
			for (let j = jStart; j <= last; j++) {
				const w = scores[j] / denom;
				const vB = (j * nKvHeads + kvh) * headDim;
				for (let dd = 0; dd < headDim; dd++) o[qB + dd] += w * v[vB + dd];
			}
		}
	return o;
}

// Tanh-approx GELU, matching the geglu shader.
export function geluTanh(v: number): number {
	return 0.5 * v * (1 + Math.tanh(0.7978845608 * (v + 0.044715 * v * v * v)));
}

export function layerForwardCpu(x: Float32Array, cfg: LayerCfg, w: LayerWeights): Float32Array {
	const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
	const kvDim = nKvHeads * headDim;
	const qDim = nHeads * headDim;
	const onePlus = cfg.rmsGainOnePlus === true;
	const softcap = cfg.attnLogitSoftcap ?? 0;
	const n1 = rmsnormCpu(x, w.attnNorm, seq, d, eps, onePlus);
	let qP = matmulCpu(n1, w.wq, seq, d, qDim);
	let kP = matmulCpu(n1, w.wk, seq, d, kvDim);
	let vP = matmulCpu(n1, w.wv, seq, d, kvDim);
	if (w.bq) qP = addBiasCpu(qP, w.bq, qDim);
	if (w.bk) kP = addBiasCpu(kP, w.bk, kvDim);
	if (w.bv) vP = addBiasCpu(vP, w.bv, kvDim);
	if (w.qNorm) qP = rmsnormCpu(qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
	if (w.kNorm) kP = rmsnormCpu(kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
	const q = ropeCpu(qP, seq * nHeads, headDim, nHeads, 0, ropeTheta);
	const k = ropeCpu(kP, seq * nKvHeads, headDim, nKvHeads, 0, ropeTheta);
	const attn = attentionCpu(q, k, vP, seq, nHeads, nKvHeads, headDim, 0, cfg.attnScale, softcap);
	let proj = matmulCpu(attn, w.wo, seq, qDim, d);
	if (w.postAttnNorm) proj = rmsnormCpu(proj, w.postAttnNorm, seq, d, eps, onePlus);
	const h = x.map((val, i) => val + proj[i]) as Float32Array;
	const n2 = rmsnormCpu(h, w.ffnNorm, seq, d, eps, onePlus);
	const gate = matmulCpu(n2, w.wgate, seq, d, ffn);
	const up = matmulCpu(n2, w.wup, seq, d, ffn);
	const g = (cfg.act === 'gelu'
		? gate.map((val, i) => geluTanh(val) * up[i])
		: gate.map((val, i) => (val / (1 + Math.exp(-val))) * up[i])) as Float32Array;
	let down = matmulCpu(g, w.wdown, seq, ffn, d);
	if (w.postFfnNorm) down = rmsnormCpu(down, w.postFfnNorm, seq, d, eps, onePlus);
	return h.map((val, i) => val + down[i]) as Float32Array;
}
