// WebGpuEngine — les poids : déquantification (CPU par blocs et GPU), envoi f32/f16/q8/q4/brut, handles de
// matrices et K-quant natifs.
// Méthodes de la classe sorties de ../kernels.ts, qui les pose sur WebGpuEngine.prototype : chaque
// export est une méthode (`this` = le moteur) et s'appelle `eng.nom(…)` comme avant. N'exporter ici
// QUE des méthodes — tout export est installé sur le prototype.
// L'import de la classe en valeur (constantes statiques) est circulaire mais ne sert qu'à l'appel.

import { dequantizeQ4, unpackQ4 } from '../../brik/q4web';
import { dequantizeQ8, unpackQ8 } from '../../brik/q8web';
import { dequantizeQ3, unpackQ3 } from '../../brik/q3web';
import { f16ToF32, f32ToF16, dequantQ3KCpu, dequantQ4_1Cpu, dequantQ5_0Cpu, dequantQ4KCpu, dequantQ8_0Cpu, dequantQ6KCpu, dequantQ4_0Cpu, dequantQ5_KCpu } from '../cpuRef';
import { bf16ToF32, dequantPQ2_0Cpu } from '../cpuRef';
import { WebGpuEngine } from '../kernels';
import type { F16Bytes } from '../kernels';

type GPUAny = any;

// Generic GPU dequant: upload the raw GGUF tensor bytes as u32, run the per-type kernel
// (one invocation per quant block), read back the f32 weights. `blockElems` is how many
// weights one block expands to. This is the bridge from streamed quantized model
// weights to real WebGPU compute.
export async function dequantBlocked(this: WebGpuEngine, shader: string, data: Uint8Array, nElems: number, blockElems: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const nBlocks = nElems / blockElems;
	if (!Number.isInteger(nBlocks)) throw new Error(`${shader}: nElems ${nElems} not a multiple of ${blockElems}`);
	// View bytes as u32 (pad to a 4-byte multiple; block sizes aren't all 4-aligned).
	const padded = data.byteLength % 4 === 0 ? data : (() => {
		const t = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
		t.set(data);
		return t;
	})();
	const u32 = new Uint32Array(padded.buffer, padded.byteOffset, padded.byteLength / 4);
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nBlocks]));
	const out = this.device.createBuffer({ size: nElems * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
	return this.run(shader, [p, this.bufU32(u32, ST), out], this.grid1D(nBlocks), out, nElems * 4);
}

export async function dequantizeQ4K(this: WebGpuEngine, data: Uint8Array, nElems: number) { return this.dequantBlocked('dequant_q4k', data, nElems, 256); }

// Repli CPU d'une déquantification dont le gate GPU est tombé (selfValidate) ou coupé par URL ;
// null = le GPU fait le travail. UN SEUL endroit pour les trois chemins (lecture, tampon persistant,
// tampon fourni) : dequantizeIntoGpu ignorait jusqu'ici les replis Q3_K et Q4_1.
function cpuDequant(eng: WebGpuEngine, type: string, data: Uint8Array, nElems: number): Float32Array | null {
	if (type === 'Q3_K' && !eng.dequantQ3kOk) return dequantQ3KCpu(data, Math.floor(nElems / 256));
	if (type === 'Q4_1' && !eng.dequantQ41Ok) return dequantQ4_1Cpu(data, Math.floor(nElems / 32));
	if (type === 'Q5_0' && !eng.dequantQ50Ok) return dequantQ5_0Cpu(data, Math.floor(nElems / 32));
	if (type === 'PQ2_0' && !eng.dequantPq2Ok) return dequantPQ2_0Cpu(data, Math.floor(nElems / 128));
	if (!eng.dequantGpuOff.has(type)) return null;
	if (type === 'Q4_K') return dequantQ4KCpu(data, Math.floor(nElems / 256));
	if (type === 'Q8_0') return dequantQ8_0Cpu(data, Math.floor(nElems / 32));
	if (type === 'Q6_K') return dequantQ6KCpu(data, Math.floor(nElems / 256));
	if (type === 'Q4_0') return dequantQ4_0Cpu(data, Math.floor(nElems / 32));
	if (type === 'Q5_K') return dequantQ5_KCpu(data, Math.floor(nElems / 256));
	return null;
}

// Dequantize a tensor of any supported GGML type to f32, given the manifest's `type`
// string. F32 is returned as-is; F16 is decoded on the CPU (cheap, only norms/biases).
export async function dequantizeByType(this: WebGpuEngine, type: string, data: Uint8Array, nElems: number): Promise<Float32Array> {
	if (type === 'F32') return new Float32Array(data.buffer, data.byteOffset, nElems);
	if (type === 'BF16') return bf16ToF32(data, nElems);
	if (type === 'F16') {
		const dv = new DataView(data.buffer, data.byteOffset);
		const o = new Float32Array(nElems);
		for (let i = 0; i < nElems; i++) o[i] = f16ToF32(dv.getUint16(i * 2, true));
		return o;
	}
	// BRIK-native quants (Q4W/Q8W) decode on the CPU. The fused matmuls consume the packed bytes
	// directly (dequantizeToGpu* below), so this is only hit by the f16/f32 precision toggles.
	if (type === 'Q4W') return dequantizeQ4(unpackQ4(data, nElems));
	if (type === 'Q8W') return dequantizeQ8(unpackQ8(data, nElems));
	if (type === 'Q3W') return dequantizeQ3(unpackQ3(data, nElems));
	const cpu = cpuDequant(this, type, data, nElems);
	if (cpu) return cpu;
	const shader = WebGpuEngine.DEQUANT_SHADER[type];
	const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
	if (!shader || !blockElems) throw new Error(`dequant: unsupported GGML type ${type}`);
	return this.dequantBlocked(shader, data, nElems, blockElems);
}

// Like dequantBlocked but KEEPS the f32 output on the GPU (no readback) and returns the
// buffer — a persistent weight matmul/matmulT can reuse across every decode step.
export function dequantBlockedGpu(this: WebGpuEngine, shader: string, data: Uint8Array, nElems: number, blockElems: number, into?: GPUAny): GPUAny {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	const nBlocks = nElems / blockElems;
	if (!Number.isInteger(nBlocks)) throw new Error(`${shader}: nElems ${nElems} not a multiple of ${blockElems}`);
	const padded = data.byteLength % 4 === 0 ? data : (() => {
		const t = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
		t.set(data);
		return t;
	})();
	const u32 = new Uint32Array(padded.buffer, padded.byteOffset, padded.byteLength / 4);
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nBlocks]));
	const out = into ?? this.device.createBuffer({ size: nElems * 4, usage: ST });
	const raw = this.bufU32(u32, ST);
	this.dispatch(shader, [p, raw, out], this.grid1D(nBlocks));
	// Détruits TOUT DE SUITE (WebGPU attend la fin du travail en file pour libérer). Ils étaient
	// laissés au ramasse-miettes : un chargement GGUF empilait l'équivalent du FICHIER ENTIER en
	// tampons d'octets bruts par-dessus les poids déjà en VRAM — mesuré sur Qwen 3.5 9B (5,9 Go) :
	// pic de 14,4 Go pour 7,9 Go en régime. Même chemin pour tous les GGUF (CustomWebModel compris).
	raw.destroy(); p.destroy();
	return out;
}

// Dequantize a tensor straight into a PERSISTENT GPU buffer (no CPU round-trip) — used to
// upload each model weight ONCE and reuse it as a matmul operand across all decode steps.
export function dequantizeToGpu(this: WebGpuEngine, type: string, data: Uint8Array, nElems: number): GPUAny {
	const G = globalThis as any;
	const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
	if (type === 'F32') {
		return this.buf(new Float32Array(data.buffer, data.byteOffset, nElems), ST);
	}
	if (type === 'F16') {
		const dv = new DataView(data.buffer, data.byteOffset);
		const o = new Float32Array(nElems);
		for (let i = 0; i < nElems; i++) o[i] = f16ToF32(dv.getUint16(i * 2, true));
		return this.buf(o, ST);
	}
	if (type === 'BF16') return this.buf(bf16ToF32(data, nElems), ST);
	// BRIK-native quants: no GPU dequant shader; decode on the CPU (cheap, sync) then upload f32.
	// Only hit when a natively-quantized model is forced to the f32 tier.
	if (type === 'Q4W') return this.buf(dequantizeQ4(unpackQ4(data, nElems)), ST);
	if (type === 'Q8W') return this.buf(dequantizeQ8(unpackQ8(data, nElems)), ST);
	if (type === 'Q3W') return this.buf(dequantizeQ3(unpackQ3(data, nElems)), ST);
	const cpu = cpuDequant(this, type, data, nElems);
	if (cpu) return this.buf(cpu, ST);
	const shader = WebGpuEngine.DEQUANT_SHADER[type];
	const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
	if (!shader || !blockElems) throw new Error(`dequant: unsupported GGML type ${type}`);
	return this.dequantBlockedGpu(shader, data, nElems, blockElems);
}

// Déquantification K-quant/Q*_0 DANS un tampon f32 fourni (≥ nElems·4 o) : pour enchaîner des
// tuiles sans allouer puis détruire un intermédiaire à chaque fois — Dawn natif ne libère les
// tampons détruits qu'à ses « ticks », et la tête de Qwen 3.5 9B (15 tuiles de 256 Mo) faisait
// ainsi monter l'empreinte de 5,8 à 12 Go en fin de chargement.
export function dequantizeIntoGpu(this: WebGpuEngine, type: string, data: Uint8Array, nElems: number, into: GPUAny): void {
	const cpu = cpuDequant(this, type, data, nElems);
	if (cpu) {
		this.device.queue.writeBuffer(into, 0, cpu);
		return;
	}
	const shader = WebGpuEngine.DEQUANT_SHADER[type];
	const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
	if (!shader || !blockElems) throw new Error(`dequantizeIntoGpu : type ${type} non géré`);
	this.dequantBlockedGpu(shader, data, nElems, blockElems, into);
}

// Upload an f32 array to a PERSISTENT buffer as packed f16 (for the f16-weight matmul).
export function uploadGpuF16(this: WebGpuEngine, data: Float32Array): GPUAny {
	const u16 = new Uint16Array(data.length);
	for (let i = 0; i < data.length; i++) u16[i] = f32ToF16(data[i]);
	return this.bufU16(u16);
}

// Pack an f32 GPU buffer into a PERSISTENT packed-f16 GPU buffer entirely on the GPU (no CPU
// f32→f16 loop, no readback — the build stays off the main thread). nElems must be even (true for
// weight matrices: k % 4 == 0). Caller owns/frees `src`.
export function f32ToF16Gpu(this: WebGpuEngine, src: GPUAny, nElems: number): GPUAny {
	const G = globalThis as any;
	const pairs = Math.ceil(nElems / 2);
	const out = this.device.createBuffer({ size: pairs * 4, usage: WebGpuEngine.STORAGE_USAGE });
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([pairs]));
	this.dispatch('packf16', [p, src, out], this.grid1D(pairs));
	return out;
}

// Quantize an f32 GPU buffer to q8web (int8 codes + f16 scales) entirely on the GPU — no CPU
// quantize loop. nElems must be a multiple of 32. Returns the {codes, sc} buffers the fused q8
// matmul reads (and the same byte layout packQ8 produces, for serializing to a .brik).
export function f32ToQ8Gpu(this: WebGpuEngine, src: GPUAny, nElems: number): { codes: GPUAny; sc: GPUAny } {
	const G = globalThis as any;
	const nGroups = nElems / 32;
	const codes = this.device.createBuffer({ size: nElems, usage: WebGpuEngine.STORAGE_USAGE });          // nElems int8
	const sc = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE }); // f16/group, zero-init for atomicOr
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nGroups]));
	this.dispatch('quantize_q8', [p, src, codes, sc], this.grid1D(nGroups));
	p.destroy(); // cf. dequantBlockedGpu : rien n'est laissé au ramasse-miettes
	return { codes, sc };
}

// Quantize an f32 GPU buffer to q4web (int4 nibbles + f16 scale + f16 min) entirely on the GPU.
// nElems must be a multiple of 32. Returns the {nib, sc, mn} buffers the fused q4 matmul reads.
export function f32ToQ4Gpu(this: WebGpuEngine, src: GPUAny, nElems: number): { nib: GPUAny; sc: GPUAny; mn: GPUAny } {
	const G = globalThis as any;
	const nGroups = nElems / 32;
	const nib = this.device.createBuffer({ size: nElems / 2, usage: WebGpuEngine.STORAGE_USAGE });          // n/2 nibble bytes
	const sc = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE }); // f16/group, zero-init
	const mn = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE });
	const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nGroups]));
	this.dispatch('quantize_q4', [p, src, nib, sc, mn], this.grid1D(nGroups));
	p.destroy();
	return { nib, sc, mn };
}

// Upload raw f16 bytes (e.g. straight from a BRIK shard) to a PERSISTENT buffer, no conversion.
export function uploadGpuRawF16(this: WebGpuEngine, bytes: Uint8Array): GPUAny {
	// writeBuffer needs a 4-byte-multiple length; pad the buffer if necessary.
	const size = Math.ceil(bytes.byteLength / 4) * 4;
	const b = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
	this.device.queue.writeBuffer(b, 0, bytes, 0, bytes.byteLength - (bytes.byteLength % 4));
	if (bytes.byteLength % 4) {
		const tail = new Uint8Array(4); tail.set(bytes.subarray(bytes.byteLength - (bytes.byteLength % 4)));
		this.device.queue.writeBuffer(b, bytes.byteLength - (bytes.byteLength % 4), tail);
	}
	return b;
}

export function bufU16(this: WebGpuEngine, data: Uint16Array): GPUAny {
	const b = this.device.createBuffer({ size: data.byteLength, usage: WebGpuEngine.STORAGE_USAGE });
	this.device.queue.writeBuffer(b, 0, data);
	return b;
}

// Upload arbitrary raw bytes (BRIK q4 nibbles/scales/mins) to a PERSISTENT storage buffer,
// padded to a 4-byte multiple so it can be read as array<u32> in a shader.
export function uploadGpuRaw(this: WebGpuEngine, bytes: Uint8Array): GPUAny {
	const size = Math.ceil(bytes.byteLength / 4) * 4;
	const b = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
	const whole = bytes.byteLength - (bytes.byteLength % 4);
	this.device.queue.writeBuffer(b, 0, bytes, 0, whole);
	if (bytes.byteLength % 4) {
		const tail = new Uint8Array(4); tail.set(bytes.subarray(whole));
		this.device.queue.writeBuffer(b, whole, tail);
	}
	return b;
}

// Raw IEEE-f16 bytes → persistent f32 GPU buffer, converted ON the GPU (f16_to_f32 kernel).
// The f16 staging is transient. No 4-byte f32 copy ever exists in JS.
export function f16ToF32Gpu(this: WebGpuEngine, bytes: Uint8Array, nElems: number): GPUAny {
	const staging = this.uploadGpuRawF16(bytes);
	const out = this.device.createBuffer({ size: nElems * 4, usage: WebGpuEngine.STORAGE_USAGE });
	const p = this.uniformOf(16);
	this.device.queue.writeBuffer(p, 0, new Uint32Array([nElems]));
	this.dispatch('f16_to_f32', [p, staging, out], this.grid1D(Math.ceil(nElems / 2)));
	staging.destroy?.();
	this.release([p]);
	return out;
}

// Quantize a weight to a GPU-resident q8web {codes,sc} pair (GPU quantize kernel; staging is
// transient). Accepts an f32 CPU array OR raw f16 bytes ({f16, n} — converted on the GPU, no JS
// loop). Falls back to a plain f32 buffer when n % 32 ≠ 0.
export function quantizeQ8Gpu(this: WebGpuEngine, data: Float32Array | F16Bytes): GPUAny {
	const n = data instanceof Float32Array ? data.length : data.n;
	if (n % 32 !== 0) return this.uploadGpu(data);
	const staging = data instanceof Float32Array ? this.buf(data, WebGpuEngine.STORAGE_USAGE) : this.f16ToF32Gpu(data.f16, n);
	const q8 = this.f32ToQ8Gpu(staging, n);
	staging.destroy?.();
	return q8;
}

// a·Wᵀ avec relecture, pour N'IMPORTE QUEL handle de poids recMM (q8, q4, K-quant natif, PQ2_0) :
// l'équivalent de matmulQ8 / matmulQ4 pour les formats natifs.
export async function matmulHandle(this: WebGpuEngine, a: Float32Array, w: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
	const G = globalThis as any;
	const ab = this.storage(a.byteLength); this.device.queue.writeBuffer(ab, 0, a);
	const trash: GPUAny[] = [];
	const enc = this.device.createCommandEncoder();
	const out = this.recMM(enc, trash, ab, w, m, k, n, false);
	const read = this.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
	enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
	this.device.queue.submit([enc.finish()]);
	await read.mapAsync(G.GPUMapMode.READ);
	const got = new Float32Array(read.getMappedRange().slice(0));
	read.unmap(); read.destroy();
	this.release([...trash, ab]);
	return got;
}

// Contrôle d'une matrice PQ2_0 NATIVE sur ses vrais poids : un GEMV contre la déquantification CPU
// de lignes échantillonnées — la première, la dernière, celles autour de 65 535 (la grille passe en
// 2-D au-delà) et 44 au hasard. Sert à la tête du Bonsai (n = 151 669 × k = 2 560), une forme que
// le gate pq2NativeOk ne couvre pas. Rend null si conforme, sinon la première ligne fautive.
export async function checkPq2Matrix(this: WebGpuEngine, w: { kq: 'PQ2_0'; buf: GPUAny }, blocks: Uint8Array, k: number, n: number): Promise<string | null> {
	const a = Float32Array.from({ length: k }, () => Math.random() * 2 - 1);
	const got = await this.matmulHandle(a, w, 1, k, n);
	const rowBytes = (k / 128) * 34;
	const rows = new Set<number>([0, n - 1, Math.min(n - 1, 65535), Math.min(n - 1, 65536)]);
	for (let i = 0; i < 44; i++) rows.add(Math.floor(Math.random() * n));
	const refs = new Map<number, number>();
	let mx = 0;
	for (const r of rows) {
		const wf = dequantPQ2_0Cpu(blocks.subarray(r * rowBytes, (r + 1) * rowBytes), k / 128);
		let acc = 0;
		for (let i = 0; i < k; i++) acc += a[i] * wf[i];
		refs.set(r, acc);
		mx = Math.max(mx, Math.abs(acc));
	}
	for (const [r, ref] of refs) if (!(Math.abs(got[r] - ref) <= 2e-3 * (mx + 1))) return `ligne ${r} : ${got[r]} au lieu de ${ref}`;
	return null;
}

export function uploadKq<T extends 'Q4_K' | 'Q6_K' | 'PQ2_0'>(this: WebGpuEngine, type: T, bytes: Uint8Array): { kq: T; buf: GPUAny } {
	const size = Math.ceil(bytes.byteLength / 4) * 4;
	const buf = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
	if (size === bytes.byteLength) this.device.queue.writeBuffer(buf, 0, bytes);
	else { const t = new Uint8Array(size); t.set(bytes); this.device.queue.writeBuffer(buf, 0, t); }
	return { kq: type, buf };
}
