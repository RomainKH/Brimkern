// WGSL — tête de Markov du drafter DSpark (ROADMAP § 34.8), lue dans llama.cpp src/models/dspark.cpp.
// Fragment de SHADERS (../shaders.ts).

export const DSPARK_WGSL = {
	// UN pas de la chaîne de Markov (variante « vanilla », rang R = 256) sur la case i du bloc :
	//   markov = w1[prev] ; col = logits_i + w2 · markov ; prev suivant = argmax(col) (top_k_par).
	// w1 et w2 sont des Q4_K [vocab lignes × 256] : UNE super-bloc (144 o = 36 mots) par ligne.
	// `prev` est lu SUR LE GPU (prevBuf[prevOff] : l'identifiant de tête de la sortie top-K du pas
	// précédent, ou l'ancre téléversée pour le pas 0) — la chaîne tient dans une soumission.
	// Chaque workgroup déquantifie la ligne w1[prev] en mémoire partagée (64 voies × 4 valeurs), puis
	// chaque voie fait le produit scalaire d'UNE ligne de w2. Déquantification Q4_K identique à
	// gemvRtWgsl (wgsl/gemv.ts) : échelles/minimums 6 bits, quartets bas = sous-bloc pair.
	dspark_markov: `
		struct P { n: u32, row: u32, prevOff: u32, pad: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> prevBuf: array<u32>;
		@group(0) @binding(2) var<storage, read> w1: array<u32>;
		@group(0) @binding(3) var<storage, read> w2: array<u32>;
		@group(0) @binding(4) var<storage, read> logits: array<f32>;
		@group(0) @binding(5) var<storage, read_write> col: array<f32>;
		var<workgroup> mk: array<f32, 256>;
		fn b1(base: u32, k: u32) -> u32 { return (w1[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }
		fn b2(base: u32, k: u32) -> u32 { return (w2[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let t = lid.x;
			// ── w1[prev] → mk : voie t = sous-bloc t/8, mot t%8 (4 valeurs) ──
			let base = prevBuf[p.prevOff] * 36u;
			let j8 = t >> 3u;
			var sc: u32; var mn: u32;
			if (j8 < 4u) { sc = b1(base, 4u + j8) & 63u; mn = b1(base, 8u + j8) & 63u; }
			else { sc = (b1(base, 8u + j8) & 0xFu) | ((b1(base, j8) >> 6u) << 4u); mn = (b1(base, 8u + j8) >> 4u) | ((b1(base, 4u + j8) >> 6u) << 4u); }
			let dm = unpack2x16float(w1[base]);
			let dd = dm.x * f32(sc); let mm = dm.y * f32(mn);
			let word = w1[base + 4u + (j8 >> 1u) * 8u + (t & 7u)] >> ((j8 & 1u) * 4u);
			let o = j8 * 32u + (t & 7u) * 4u;
			mk[o] = f32(word & 0xFu) * dd - mm;
			mk[o + 1u] = f32((word >> 8u) & 0xFu) * dd - mm;
			mk[o + 2u] = f32((word >> 16u) & 0xFu) * dd - mm;
			mk[o + 3u] = f32((word >> 24u) & 0xFu) * dd - mm;
			workgroupBarrier();
			// ── une ligne de w2 par voie ──
			let r = (wid.y * nwg.x + wid.x) * 64u + t;
			if (r >= p.n) { return; }
			let rb = r * 36u;
			let dm2 = unpack2x16float(w2[rb]);
			var acc = 0.0;
			for (var j = 0u; j < 8u; j = j + 1u) {
				var s2: u32; var m2: u32;
				if (j < 4u) { s2 = b2(rb, 4u + j) & 63u; m2 = b2(rb, 8u + j) & 63u; }
				else { s2 = (b2(rb, 8u + j) & 0xFu) | ((b2(rb, j) >> 6u) << 4u); m2 = (b2(rb, 8u + j) >> 4u) | ((b2(rb, 4u + j) >> 6u) << 4u); }
				let qb = rb + 4u + (j >> 1u) * 8u;
				let sh = (j & 1u) * 4u;
				var dq = 0.0; var sx = 0.0;
				for (var w = 0u; w < 8u; w = w + 1u) {
					let q = w2[qb + w] >> sh;
					let k0 = j * 32u + w * 4u;
					let x = vec4<f32>(mk[k0], mk[k0 + 1u], mk[k0 + 2u], mk[k0 + 3u]);
					dq = dq + dot(vec4<f32>(f32(q & 0xFu), f32((q >> 8u) & 0xFu), f32((q >> 16u) & 0xFu), f32((q >> 24u) & 0xFu)), x);
					sx = sx + x.x + x.y + x.z + x.w;
				}
				acc = acc + dm2.x * f32(s2) * dq - dm2.y * f32(m2) * sx;
			}
			col[r] = logits[p.row * p.n + r] + acc;
		}`,
};
