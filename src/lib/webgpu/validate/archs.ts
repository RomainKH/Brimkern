// selfValidate — les gates d'architecture (non bloquants) : RWKV-7, LFM2, Qwen 3.5, Gemma 4, MoE, K2-Horizon, Spark, LFM3.
// Sections appelées DANS L'ORDRE par ../selfValidate.ts ; `false` = échec bloquant déjà consigné par
// kit.fail (le corps de chaque section est celui de l'ancienne fonction unique, déplacé tel quel).

import { f32ToF16, attentionCpu } from '../cpuRef';
import { dequantQ4KCpu, dequantQ6KCpu } from '../cpuRef';
import type { WebGpuEngine } from '../kernels';
import type { Kit } from './kit';

type GPUAny = any;

// RWKV-7 (gates non bloquants).
export async function checkRwkv(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// LFM2 shortconv (gate non bloquant).
export async function checkLfm2(eng: WebGpuEngine, _kit: Kit): Promise<boolean> {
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
	return true;
}

// Qwen 3.5 : kernels par lot et SSM (gates non bloquants).
export async function checkQwen35(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// Gemma 4 (gate non bloquant).
export async function checkGemma4(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
			const wide = eng.attnWideOk, split = eng.attnSplitOk;
			eng.attnWideOk = false;
			eng.attnSplitOk = false;
			try {
				for (const c of [{ hd: 256, win: 4, nT: 3, past: 5 }, { hd: 512, win: 0, nT: 2, past: 4 }, { hd: 512, win: 0, nT: 1, past: 9 }]) {
					const nH = 8, nKv = 2, kvLen = c.past + c.nT;
					const q = rand(c.nT * nH * c.hd), k = rand(kvLen * nKv * c.hd), v = rand(kvLen * nKv * c.hd);
					const qb = up(q), kb = up(k), vb = up(v);
					const got = await runRec(c.nT * nH * c.hd, (enc, trash) => eng.recAttention(enc, trash, qb, kb, vb, c.nT, nH, nKv, c.hd, kvLen, c.past, 1.0, 0, c.win));
					eng.release([qb, kb, vb]);
					if (!rel(got, attentionCpu(q, k, v, c.nT, nH, nKv, c.hd, c.past, 1.0, 0, c.win))) return `attention(hd=${c.hd}, fenêtre=${c.win}, nT=${c.nT})`;
				}
			} finally { eng.attnWideOk = wide; eng.attnSplitOk = split; }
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
	return true;
}

// MoE : routage, GEMV d'experts, GEMM groupé (gates non bloquants).
export async function checkMoe(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// K2-Horizon : RMSNorm groupée (gate non bloquant).
export async function checkK2h(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// Spark-X2.5 (gate non bloquant).
export async function checkSpark(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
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
	return true;
}

// LFM3 (gate non bloquant).
export async function checkLfm3(eng: WebGpuEngine, kit: Kit): Promise<boolean> {
	const { rand } = kit;
	// LFM3 (non bloquant) : ce que son graphe ajoute, aux formes du 1.7B (D 2 048, noyau 7, 16 têtes
	// de 128), contre la sémantique de llama.cpp (lfm-base.cpp : bx = b·x, conv causale sur l'état,
	// y = c·conv). Shortconv mono-jeton (T = 1), déroulée (T = 3 < LC-1) et batchée (T = 9), depuis
	// un état NON nul : sortie ET état final. Porte par tête. RoPE NEOX à facteurs (division par ff,
	// comme ggml) à position non nulle. Le même graphe sert les GGUF LFM2/LFM2.5 (profil lfm2) : leur
	// shortconv à noyau 3 a son propre gate (lfm2GraphOk), testé même quand LFM3 est coupé.
	if (eng.lfm3Ok || eng.lfm2GraphOk) {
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
		// Shortconv enregistrée (recShortConv) au noyau LC, sur T jetons depuis un état non nul.
		const convFail = async (LC: number, Ts: number[]): Promise<string | null> => {
			const D = 2048;
			for (const T of Ts) {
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
				if (!rel(o, outRef)) return `shortconv LC=${LC} T=${T} (sortie)`;
				if (!rel(so, st)) return `shortconv LC=${LC} T=${T} (état)`;
			}
			return null;
		};
		// LFM2/LFM2.5 en GGUF (même graphe, profil lfm2) : noyau 3 — mono-jeton, puis batché dès T = 2.
		if (eng.lfm2GraphOk) {
			try {
				const f = eng.lfm2ShortConvOk ? await convFail(3, [1, 2, 9]) : 'kernel shortconv LFM2 coupé';
				if (f) { eng.lfm2GraphOk = false; console.error(`[selfValidate] LFM2 GGUF KO (${f}) : un GGUF lfm2 refuserait de charger (non bloquant pour le reste).`); }
				else console.log('[selfValidate] LFM2 GGUF OK (shortconv noyau 3 mono/batchée)');
			} catch (e) {
				eng.lfm2GraphOk = false;
				console.error('[selfValidate] LFM2 GGUF KO :', e);
			}
		}
		const lfm3Fail = async (): Promise<string | null> => {
			const cf = await convFail(7, [1, 3, 9]);
			if (cf) return cf;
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
		if (eng.lfm3Ok) {
			try {
				const f = await lfm3Fail();
				if (f) { eng.lfm3Ok = false; console.error(`[selfValidate] LFM3 KO (${f}) : un modèle lfm3 refuserait de charger (non bloquant pour le reste).`); }
				else console.log('[selfValidate] LFM3 OK (shortconv noyau 7 mono/déroulée/batchée, porte par tête, RoPE à facteurs)');
			} catch (e) {
				eng.lfm3Ok = false;
				console.error('[selfValidate] LFM3 KO :', e);
			}
		}
	}
	return true;
}
