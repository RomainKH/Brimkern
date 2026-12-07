// WGSL — couches récurrentes des hybrides : shortconv LFM2/LFM3, Gated DeltaNet de Qwen 3.5.
// Fragment de SHADERS (../shaders.ts), qui réunit les familles : sources déplacées telles quelles.

export const SSM_WGSL = {
	// LFM2/LFM2.5 shortconv (moteur v2, bloc hybride) : conv causale DEPTHWISE gatée, un token.
	// Entrée bcx [3D] = in_proj·h, découpée en B (gate amont), C (gate aval), X ; par canal i :
	//   bxₜ = B[i]·X[i] ; y = Σ_{k<LC-1} w[i·LC+k]·état[k][i] + w[i·LC+LC-1]·bxₜ ; out = y·C[i]
	// puis décalage d'état (état[k]←état[k+1], dernier←bxₜ). État = (LC-1)·D f32 par couche,
	// CONSTANT (LC=3 sur LFM2.5 → 2·D). Une invocation par canal → chacune ne touche que la
	// colonne i de l'état : aucune course. Sémantique = scripts/lfm2-cpuref.cjs (validée token-exact
	// vs llama-server) ; conv weight GGUF [LC, D] → w[i·LC+k], ne[0]=LC contigu.
	lfm2_shortconv: `
		struct Dims { d: u32, lc: u32 };
		@group(0) @binding(0) var<uniform> dm: Dims;
		@group(0) @binding(1) var<storage, read> bcx: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> state: array<f32>;
		@group(0) @binding(4) var<storage, read_write> outv: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let i = gid.x; let D = dm.d; let LC = dm.lc;
			if (i >= D) { return; }
			let bxn = bcx[i] * bcx[2u * D + i];
			var y = w[i * LC + (LC - 1u)] * bxn;
			for (var k = 0u; k + 1u < LC; k = k + 1u) {
				y = y + w[i * LC + k] * state[k * D + i];
			}
			for (var k = 0u; k + 2u < LC; k = k + 1u) {
				state[k * D + i] = state[(k + 1u) * D + i];
			}
			state[(LC - 2u) * D + i] = bxn;
			outv[i] = y * bcx[D + i];
		}`,


	// Shortconv BATCHÉE (prefill) : même sémantique que lfm2_shortconv, mais les T tokens sont traités
	// en UNE passe — une invocation par (token, canal). La fenêtre de la conv étant CAUSALE et de taille
	// fixe LC, le token t ne dépend que de bx[t-LC+1..t] : les indices ≥ 0 se lisent dans bcx (le batch
	// lui-même), les négatifs dans l'état ENTRANT (read-only ici) → aucune dépendance séquentielle,
	// aucune course. bcx est [T][3D] (B|C|X par ligne), outv [T][D].
	// L'état n'est PAS mis à jour ici : lfm2_shortconv_state le fait dans une passe suivante (une même
	// invocation ne peut pas lire l'ancien état et en écrire le nouveau sans course).
	// Exige T ≥ LC-1 (garanti par l'appelant : sous ce seuil il déroule le kernel mono-token).
	lfm2_shortconv_batch: `
		struct Dims { d: u32, lc: u32, t: u32 };
		@group(0) @binding(0) var<uniform> dm: Dims;
		@group(0) @binding(1) var<storage, read> bcx: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read> state: array<f32>;
		@group(0) @binding(4) var<storage, read_write> outv: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let D = dm.d; let LC = dm.lc; let T = dm.t;
			if (idx >= T * D) { return; }
			let t = idx / D; let i = idx % D;
			let row = 3u * D;
			var y = 0.0;
			for (var k = 0u; k < LC; k = k + 1u) {
				// indice DANS LE BATCH du token dont on lit bx (négatif → état entrant)
				let j = i32(t) + i32(k) - (i32(LC) - 1);
				var bx: f32;
				if (j < 0) {
					bx = state[u32(j + i32(LC) - 1) * D + i];
				} else {
					let b = u32(j) * row;
					bx = bcx[b + i] * bcx[b + 2u * D + i];
				}
				y = y + w[i * LC + k] * bx;
			}
			outv[idx] = y * bcx[t * row + D + i];
		}`,


	// Nouvel état de la shortconv après un batch de T tokens (T ≥ LC-1) : state[k] = bx du token
	// (T + k - LC + 1) du batch — toutes les valeurs viennent de bcx, l'ancien état n'est jamais relu
	// (donc pas de course avec les écritures). Passe séparée, exécutée après lfm2_shortconv_batch.
	lfm2_shortconv_state: `
		struct Dims { d: u32, lc: u32, t: u32 };
		@group(0) @binding(0) var<uniform> dm: Dims;
		@group(0) @binding(1) var<storage, read> bcx: array<f32>;
		@group(0) @binding(2) var<storage, read_write> state: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let D = dm.d; let LC = dm.lc; let T = dm.t;
			if (idx >= (LC - 1u) * D) { return; }
			let k = idx / D; let i = idx % D;
			let j = T + k + 1u - LC;
			let b = j * 3u * D;
			state[idx] = bcx[b + i] * bcx[b + 2u * D + i];
		}`,


	// Qwen 3.5 SSM 1D Causal Convolution with SiLU activation
	qwen35_ssm_conv: `
		struct ConvParams { D: u32, kernelSize: u32 };
		@group(0) @binding(0) var<uniform> p: ConvParams;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> convState: array<f32>;
		@group(0) @binding(4) var<storage, read_write> out: array<f32>;
		@compute @workgroup_size(64, 1, 1)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let d = gid.x;
			if (d >= p.D) { return; }
			var acc: f32 = 0.0;
			acc = acc + convState[0u * p.D + d] * w[0u * p.D + d];
			acc = acc + convState[1u * p.D + d] * w[1u * p.D + d];
			acc = acc + convState[2u * p.D + d] * w[2u * p.D + d];
			acc = acc + x[d] * w[3u * p.D + d];
			convState[0u * p.D + d] = convState[1u * p.D + d];
			convState[1u * p.D + d] = convState[2u * p.D + d];
			convState[2u * p.D + d] = x[d];
			out[d] = acc / (1.0 + exp(-acc));
		}`,


	// ── Qwen 3.5, versions PAR LOT (qwen35Model.ts) — référence : llama.cpp src/models/qwen35.cpp,
	// delta-net-base.cpp et ggml-cpu ops.cpp (gated_delta_net). Les deux kernels « step » ci-dessous
	// ne traitent qu'un token, lisent les poids de conv transposés et attendent q déjà normé : ceux-ci
	// suivent le GGUF tel quel et avalent T tokens en une passe.

	// Convolution causale courte (k = 4) par canal, sur T tokens, suivie de SiLU. conv1d GGUF [4, C] :
	// w[c·4 + k], k = 0 multiplie la plus ANCIENNE des 4 entrées (ggml_ssm_conv sur concat(état, x)).
	// État persistant [3, C] (st[s·C + c], s = 0 le plus ancien), mis à jour en fin de lot. Un thread
	// par canal, les tokens en séquence : la récurrence est portée par des registres.
	// Instantané (décodage spéculatif) : si snapT < T, l'état APRÈS le token snapT est recopié dans
	// `snap` — c'est l'état à restaurer quand le token suivant (la proposition du MTP) est refusé.
	qwen35_conv_batch: `
		struct P { T: u32, C: u32, snapT: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> st: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@group(0) @binding(5) var<storage, read_write> snap: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let c = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (c >= p.C) { return; }
			var s0 = st[c]; var s1 = st[p.C + c]; var s2 = st[2u * p.C + c];
			let w0 = w[c * 4u]; let w1 = w[c * 4u + 1u]; let w2 = w[c * 4u + 2u]; let w3 = w[c * 4u + 3u];
			for (var t = 0u; t < p.T; t = t + 1u) {
				let xt = x[t * p.C + c];
				let acc = s0 * w0 + s1 * w1 + s2 * w2 + xt * w3;
				o[t * p.C + c] = acc / (1.0 + exp(-acc));
				s0 = s1; s1 = s2; s2 = xt;
				if (t == p.snapT) { snap[c] = s0; snap[p.C + c] = s1; snap[2u * p.C + c] = s2; }
			}
			st[c] = s0; st[p.C + c] = s1; st[2u * p.C + c] = s2;
		}`,


	// Gated DeltaNet sur T tokens. Un workgroup de S (= 128) lanes par tête de VALEUR h ; la lane j
	// porte la colonne j de l'état S_h [S×S] (S[i][j] : i = clé, j = valeur, j le plus rapide) — une
	// colonne n'a besoin que d'elle-même, d'où une récurrence exacte sans synchronisation sur S.
	// Par token (ggml gated_delta_net) : q, k normés L2 (x/√(Σx²+ε)), q × 1/√S ; g = exp(softplus(α
	// + dt)·A) ; β = σ(b) ; S ← g·S ; δ = β·(v − Sᵀk) ; S ← S + k·δᵀ ; o = Sᵀq. Tête de clé de la tête
	// de valeur h : h mod Hk (ggml RÉPÈTE q/k en tuile : iq1 = iv1 % neq1, pas en entrelacé).
	// q, k, v sont lus dans la sortie de la conv [T, convStride] aux décalages 0, kOff et vOff.
	qwen35_gdn_batch: `
		struct P { T: u32, Hv: u32, Hk: u32, S: u32, convStride: u32, kOff: u32, vOff: u32, eps: f32, snapT: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> conv: array<f32>;
		@group(0) @binding(2) var<storage, read> alpha: array<f32>;
		@group(0) @binding(3) var<storage, read> braw: array<f32>;
		@group(0) @binding(4) var<storage, read> dt: array<f32>;
		@group(0) @binding(5) var<storage, read> A: array<f32>;
		@group(0) @binding(6) var<storage, read_write> S: array<f32>;
		@group(0) @binding(7) var<storage, read_write> o: array<f32>;
		@group(0) @binding(8) var<storage, read_write> snap: array<f32>;
		var<workgroup> ks: array<f32, 128>;
		var<workgroup> qs: array<f32, 128>;
		var<workgroup> rk: array<f32, 128>;
		var<workgroup> rq: array<f32, 128>;
		@compute @workgroup_size(128)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let h = wid.x;
			let j = lid.x;
			let kh = h % p.Hk;
			let sOff = h * p.S * p.S;
			let qScale = 1.0 / sqrt(f32(p.S));
			for (var t = 0u; t < p.T; t = t + 1u) {
				let base = t * p.convStride;
				let kv = conv[base + p.kOff + kh * p.S + j];
				let qv = conv[base + kh * p.S + j];
				rk[j] = kv * kv;
				rq[j] = qv * qv;
				workgroupBarrier();
				for (var off = 64u; off > 0u; off = off >> 1u) {
					if (j < off) { rk[j] = rk[j] + rk[j + off]; rq[j] = rq[j] + rq[j + off]; }
					workgroupBarrier();
				}
				ks[j] = kv / sqrt(rk[0] + p.eps);
				qs[j] = qv / sqrt(rq[0] + p.eps) * qScale;
				workgroupBarrier();
				let a = alpha[t * p.Hv + h] + dt[h];
				let sp = select(log(1.0 + exp(a)), a, a > 20.0);
				let g = exp(sp * A[h]);
				let beta = 1.0 / (1.0 + exp(-braw[t * p.Hv + h]));
				var sk = 0.0;
				for (var i = 0u; i < p.S; i = i + 1u) { sk = sk + S[sOff + i * p.S + j] * ks[i]; }
				let dlt = (conv[base + p.vOff + h * p.S + j] - g * sk) * beta;
				var acc = 0.0;
				for (var i = 0u; i < p.S; i = i + 1u) {
					let idx = sOff + i * p.S + j;
					let sNew = S[idx] * g + ks[i] * dlt;
					S[idx] = sNew;
					acc = acc + sNew * qs[i];
				}
				o[(t * p.Hv + h) * p.S + j] = acc;
				// Instantané après le token snapT (la colonne j de la lane : aucune course).
				if (t == p.snapT) { for (var i = 0u; i < p.S; i = i + 1u) { snap[sOff + i * p.S + j] = S[sOff + i * p.S + j]; } }
				workgroupBarrier(); // ks/qs/rk/rq réécrits au token suivant
			}
		}`,


	// Qwen 3.5 Gated DeltaNet SSM recurrent step
	qwen35_deltanet_step: `
		struct DeltaParams { Sk: u32, Sv: u32, numHeads: u32 };
		@group(0) @binding(0) var<uniform> p: DeltaParams;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read> decay: array<f32>;
		@group(0) @binding(5) var<storage, read> beta: array<f32>;
		@group(0) @binding(6) var<storage, read_write> S: array<f32>;
		@group(0) @binding(7) var<storage, read_write> out: array<f32>;
		@compute @workgroup_size(64, 1, 1)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let j = gid.x;
			let h = gid.y;
			if (j >= p.Sv || h >= p.numHeads) { return; }
			let g = exp(decay[h]);
			let b = beta[h];
			let headStateOffset = h * (p.Sk * p.Sv);
			let headKOffset = h * p.Sk;
			let headVOffset = h * p.Sv;

			var sk: f32 = 0.0;
			for (var i: u32 = 0u; i < p.Sk; i = i + 1u) {
				let sIdx = headStateOffset + i * p.Sv + j;
				sk = sk + (S[sIdx] * g) * k[headKOffset + i];
			}

			let d = (v[headVOffset + j] - sk) * b;

			var o: f32 = 0.0;
			for (var i: u32 = 0u; i < p.Sk; i = i + 1u) {
				let sIdx = headStateOffset + i * p.Sv + j;
				let sNew = S[sIdx] * g + k[headKOffset + i] * d;
				S[sIdx] = sNew;
				o = o + sNew * q[headKOffset + i];
			}
			out[headVOffset + j] = o;
		}`,
};
