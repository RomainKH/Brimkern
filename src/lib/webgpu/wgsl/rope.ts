// WGSL — RoPE : classique / NEOX, à facteurs (rope_freqs), M-RoPE, 2D, partielle.
// Fragment de SHADERS (../shaders.ts), qui réunit les familles : sources déplacées telles quelles.

export const ROPE_WGSL = {
	// Rotary position embedding (RoPE), Llama/NeoX "rotate_half" convention.
	// Input is viewed as [rows, headDim] with rows = seq * nHeads; the token
	// position of a row is pastLen + row/nHeads. One invocation per row.
	// DEUX CONVENTIONS d'appariement des dimensions, choisies par `interleaved` :
	//   0 = « rotate_half » / NEOX (paires i et i+headDim/2) — convention Hugging Face : Qwen, Gemma…
	//   1 = « interleaved » / NORM (paires ADJACENTES 2i, 2i+1) — ce que ggml applique aux archs
	//       llama / mistral / smollm3 (LLAMA_ROPE_TYPE_NORM).
	// La fréquence est la MÊME dans les deux cas (index i) : seules les deux composantes tournées
	// changent. Sans la variante NORM il fallait réécrire l'ordre des lignes de Q et K au chargement
	// pour émuler HF (maybeUnpermuteLlamaQk) — coûteux, incompatible avec les layouts quantifiés SoA
	// du BRIK, et source du charabia des modèles llama (cf. docs/ROADMAP.md §6).
	rope: `
		struct RP { rows: u32, headDim: u32, nHeads: u32, pastLen: u32, base: f32, interleaved: u32 };
		@group(0) @binding(0) var<uniform> p: RP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let half = p.headDim / 2u;
			let pos = f32(p.pastLen + r / p.nHeads);
			let base = r * p.headDim;
			let inter = p.interleaved == 1u;
			for (var i = 0u; i < half; i = i + 1u) {
				let freq = pos / pow(p.base, (2.0 * f32(i)) / f32(p.headDim));
				let c = cos(freq); let s = sin(freq);
				let j0 = select(base + i, base + 2u * i, inter);
				let j1 = select(base + i + half, base + 2u * i + 1u, inter);
				let x0 = x[j0];
				let x1 = x[j1];
				o[j0] = x0 * c - x1 * s;
				o[j1] = x1 * c + x0 * s;
			}
		}`,


	// RoPE à FACTEURS par fréquence : identique à `rope`, mais chaque fréquence i est divisée par
	// ff[i] (buffer [headDim/2]). C'est le mécanisme du scaling « llama3 » (Llama 3.1/3.2 : le
	// tenseur rope_freqs.weight du GGUF), et la brique que YaRN (Ministral) et LongRoPE (Phi)
	// réutiliseront. ff[i]=1 partout ≡ rope standard (invariant du gate selfValidate).
	rope_factors: `
		struct RP { rows: u32, headDim: u32, nHeads: u32, pastLen: u32, base: f32, interleaved: u32 };
		@group(0) @binding(0) var<uniform> p: RP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> ff: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let half = p.headDim / 2u;
			let pos = f32(p.pastLen + r / p.nHeads);
			let base = r * p.headDim;
			let inter = p.interleaved == 1u;
			for (var i = 0u; i < half; i = i + 1u) {
				let freq = pos / (pow(p.base, (2.0 * f32(i)) / f32(p.headDim)) * ff[i]);
				let c = cos(freq); let s = sin(freq);
				let j0 = select(base + i, base + 2u * i, inter);
				let j1 = select(base + i + half, base + 2u * i + 1u, inter);
				let x0 = x[j0];
				let x1 = x[j1];
				o[j0] = x0 * c - x1 * s;
				o[j1] = x1 * c + x0 * s;
			}
		}`,


	// M-RoPE du LLM Qwen2-VL : positions 3D (t, h, w) PAR TOKEN. Les fréquences inverses sont les
	// MÊMES que le RoPE standard (base^(-2i/headDim), i continu sur toute la moitié) ; seule la
	// POSITION qui les multiplie change de section : i < c0 → t, c0 ≤ i < c1 → h, sinon → w
	// (2B : sections [16,24,24] → c0=16, c1=40, moitié 64). Sur du texte pur t=h=w → identique au
	// kernel `rope` — mais ce kernel n'est dispatché QUE pour l'arch qwen2vl (gating chemin chaud).
	// `pos` = triplets u32 (t, h, w) par token du forward courant (le token d'une ligne = row/nHeads).
	rope_mrope: `
		struct RP { rows: u32, headDim: u32, nHeads: u32, c0: u32, c1: u32, base: f32 };
		@group(0) @binding(0) var<uniform> p: RP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> pos: array<u32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let half = p.headDim / 2u;
			let tok = r / p.nHeads;
			let base = r * p.headDim;
			for (var i = 0u; i < half; i = i + 1u) {
				let axis = select(select(2u, 1u, i < p.c1), 0u, i < p.c0);
				let posI = f32(pos[tok * 3u + axis]);
				let freq = posI / pow(p.base, (2.0 * f32(i)) / f32(p.headDim));
				let c = cos(freq); let s = sin(freq);
				let x0 = x[base + i];
				let x1 = x[base + i + half];
				o[base + i]        = x0 * c - x1 * s;
				o[base + i + half] = x1 * c + x0 * s;
			}
		}`,


	// RoPE 2D du ViT Qwen2-VL : chaque patch a une position (h, w) ; la moitié tournante basse
	// (indices 0..headDim/4) utilise h, la haute (headDim/4..headDim/2) utilise w — mêmes
	// fréquences inverses base^(-j/(headDim/4)) dans chaque groupe, convention rotate_half
	// identique au kernel `rope` (x0 = x[i], x1 = x[i+half]). `pos` = paires (h, w) par patch,
	// u32. Une invocation par ligne [patch, tête] — la position d'une ligne est pos[row/nHeads].
	rope_2d: `
		struct RP { rows: u32, headDim: u32, nHeads: u32, pad: u32, base: f32 };
		@group(0) @binding(0) var<uniform> p: RP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> pos: array<u32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let half = p.headDim / 2u;
			let quarter = half / 2u;
			let pIdx = r / p.nHeads; // index du patch (« patch » est un mot réservé WGSL)
			let hPos = f32(pos[pIdx * 2u]);
			let wPos = f32(pos[pIdx * 2u + 1u]);
			let base = r * p.headDim;
			for (var i = 0u; i < half; i = i + 1u) {
				let isH = i < quarter;
				let j = select(i - quarter, i, isH);
				let posI = select(wPos, hPos, isH);
				let freq = posI / pow(p.base, f32(j) / f32(quarter));
				let c = cos(freq); let s = sin(freq);
				let x0 = x[base + i];
				let x1 = x[base + i + half];
				o[base + i]        = x0 * c - x1 * s;
				o[base + i + half] = x1 * c + x0 * s;
			}
		}`,


	// RoPE PARTIEL (Qwen 3.5 : 64 dimensions tournées sur des têtes de 256, θ 1e7) : paires NEOX
	// (i, i + nRot/2) avec θ_i = pos·base^(−2i/nRot), dimensions ≥ nRot recopiées. Le M-RoPE du GGUF
	// (sections [11, 11, 10]) se réduit à ce RoPE en texte seul (t = h = w). Le kernel `rope`
	// apparierait (i, i + headDim/2) sur toute la tête : faux dès que nRot < headDim.
	rope_partial: `
		struct RP { rows: u32, headDim: u32, nHeads: u32, pastLen: u32, base: f32, nRot: u32 };
		@group(0) @binding(0) var<uniform> p: RP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let half = p.nRot / 2u;
			let pos = f32(p.pastLen + r / p.nHeads);
			let base = r * p.headDim;
			for (var i = 0u; i < half; i = i + 1u) {
				let freq = pos / pow(p.base, (2.0 * f32(i)) / f32(p.nRot));
				let c = cos(freq); let s = sin(freq);
				let x0 = x[base + i]; let x1 = x[base + i + half];
				o[base + i] = x0 * c - x1 * s;
				o[base + i + half] = x1 * c + x0 * s;
			}
			for (var i = p.nRot; i < p.headDim; i = i + 1u) { o[base + i] = x[base + i]; }
		}`,
};
