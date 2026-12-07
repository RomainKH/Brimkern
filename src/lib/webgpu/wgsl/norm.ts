// WGSL — RMSNorm des LLM (dont la version par sous-groupes).
// Fragment de SHADERS (../shaders.ts), qui réunit les familles : sources déplacées telles quelles.

export const NORM_WGSL = {
	// RMSNorm over the last dimension (dim = cols), with a per-channel weight.
	rmsnorm: `
		struct P { rows: u32, dim: u32, eps: f32, onePlus: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			var ss = 0.0;
			for (var i = 0u; i < p.dim; i = i + 1u) { let v = x[r * p.dim + i]; ss = ss + v * v; }
			let inv = 1.0 / sqrt(ss / f32(p.dim) + p.eps);
			for (var i = 0u; i < p.dim; i = i + 1u) {
				// Gemma scales by (1 + w) instead of w; onePlus selects the convention.
				let g = select(w[i], 1.0 + w[i], p.onePlus == 1u);
				o[r * p.dim + i] = x[r * p.dim + i] * inv * g;
			}
		}`,


	// RMSNorm PARALLÈLE PAR LIGNE — le kernel du chemin chaud depuis le 2026-08-14.
	//
	// Pourquoi il existe : `rmsnorm` ci-dessus traite UNE LIGNE PAR THREAD. C'est correct au prefill
	// (des centaines de lignes), mais en DÉCODAGE il n'y a qu'une ligne : 63 threads sur 64 sortent
	// immédiatement et le 64e parcourt seul la dimension du modèle — DEUX FOIS (somme des carrés,
	// puis écriture). C'est exactement le défaut qui plombait le GEMV avant le 2026-08-13, et c'est
	// ce que le profileur par passe a fait remonter : rmsnorm = 51,9 % du temps GPU du décodage,
	// DEUX FOIS le GEMV, sur un modèle où il ne fait que normaliser 1024 flottants par appel.
	//
	// Ici : UN workgroup de 256 threads PAR LIGNE, les threads se partagent la ligne (foulée 256),
	// réduction en arbre pour la somme des carrés, puis écriture parallèle. Chaque thread travaille,
	// et les lectures sont contiguës. Même contrat que `rmsnorm` (mêmes bindings, mêmes uniformes) —
	// seule la répartition change, ce qui rend le repli `?rmsvec=0` exact.
	rmsnorm_vec: `
		struct P { rows: u32, dim: u32, eps: f32, onePlus: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		var<workgroup> part: array<f32, 256>;
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let r = wid.x;
			let tid = lid.x;
			let base = r * p.dim;
			var ss = 0.0;
			// (r < p.rows) est UNIFORME dans le workgroup (r vient de workgroup_id) : les barrières
			// restent en flux uniforme même quand le dernier workgroup dépasse le nombre de lignes.
			if (r < p.rows) {
				for (var i = tid; i < p.dim; i = i + 256u) { let v = x[base + i]; ss = ss + v * v; }
			}
			part[tid] = ss;
			workgroupBarrier();
			for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (r >= p.rows) { return; }
			let inv = 1.0 / sqrt(part[0] / f32(p.dim) + p.eps);
			for (var i = tid; i < p.dim; i = i + 256u) {
				// Gemma scales by (1 + w) instead of w; onePlus selects the convention.
				let g = select(w[i], 1.0 + w[i], p.onePlus == 1u);
				o[base + i] = x[base + i] * inv * g;
			}
		}`,


	// RMSNorm parallèle accéléré par SUBGROUPS (réduction intra-warp, sans mémoire partagée pour la
	// première passe). ⚠️ `subgroup_size` est une valeur d'EXÉCUTION : 32 sur Apple/NVIDIA, 32 ou 64
	// sur AMD, mais 8 ou 16 sur les iGPU Intel et 4 ou 16 sur Mali. Le tableau des sommes partielles
	// est donc dimensionné pour le PIRE cas (256/4 = 64 entrées, 256 octets de mémoire partagée) et
	// aucun sous-groupe n'est écarté : avec 8 entrées et un `min(…, 8u)`, tout ce qui dépassait était
	// silencieusement JETÉ — sur un Intel en SIMD16 la moitié de la somme des carrés disparaissait,
	// donc toutes les normalisations du modèle sortaient fausses, sans une ligne de log.
	rmsnorm_vec_subgroup: `
		enable subgroups;
		struct P { rows: u32, dim: u32, eps: f32, onePlus: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		var<workgroup> part: array<f32, 64>;
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(subgroup_invocation_id) sgi: u32, @builtin(subgroup_size) sgs: u32) {
			let r = wid.x;
			let tid = lid.x;
			let base = r * p.dim;
			var ss = 0.0;
			if (r < p.rows) {
				for (var i = tid; i < p.dim; i = i + 256u) { let v = x[base + i]; ss = ss + v * v; }
			}
			let sg_sum = subgroupAdd(ss);
			let num_sg = min((256u + sgs - 1u) / sgs, 64u);
			let sg_id = tid / sgs;
			if (sgi == 0u && sg_id < 64u) {
				part[sg_id] = sg_sum;
			}
			workgroupBarrier();
			// Somme des partielles. Un seul subgroupAdd ne suffit PAS quand il y a plus de sous-groupes
			// que de voies dans un sous-groupe (sgs=4 → 64 partielles pour 4 voies) : chaque voie cumule
			// donc d'abord sa tranche à pas fixe, puis le sous-groupe réduit — correct pour tout sgs.
			var acc = 0.0;
			for (var k = sgi; k < num_sg; k = k + sgs) { acc = acc + part[k]; }
			let total_ss = subgroupAdd(acc);
			if (r >= p.rows) { return; }
			let inv = 1.0 / sqrt(total_ss / f32(p.dim) + p.eps);
			for (var i = tid; i < p.dim; i = i + 256u) {
				let g = select(w[i], 1.0 + w[i], p.onePlus == 1u);
				o[base + i] = x[base + i] * inv * g;
			}
		}`,
};
