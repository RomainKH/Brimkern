// WGSL — GEMV du DÉCODAGE (m = 1, 2, et « 4 colonnes » m ≤ 8) : int8, q4 BRIK, Q4_K / Q6_K / PQ2_0 natifs.
// Fragment de SHADERS (../shaders.ts), qui réunit les familles : sources déplacées telles quelles.

export const GEMV_WGSL = {
	// ── GEMV : le matmul du DÉCODAGE (m = 1) ──────────────────────────────────────────────────────
	// Le décodage relit TOUS les poids pour produire UN token : il est purement borné par la bande
	// passante mémoire. Or les kernels matmul_t_q4/q8 sont dimensionnés pour plusieurs lignes de
	// tokens — grid `ceil(m/8)` sur un workgroup 8×8 — donc à m = 1 : SEPT THREADS SUR HUIT sortent
	// immédiatement (`row >= d.m`), et le huitième parcourt seul toute la boucle k. Mesuré le
	// 2026-08-13 sur les formes d'un 7B : 15 Go/s effectifs, et le q8 aussi rapide que le q4 alors
	// qu'il lit 70 % d'octets en plus — signature d'un kernel qui ne sature pas la mémoire.
	//
	// Ici : UN workgroup de 64 threads par ligne de sortie, les threads se partageant les groupes de
	// quantification (32 éléments), puis réduction en mémoire partagée. Tous les threads travaillent,
	// les lectures de poids sont contiguës par groupe, et l'activation est relue depuis le cache.
	// `col` est reconstruit sur DEUX dimensions de grid : la tête logits atteint n = 152 064, au-delà
	// de la limite de workgroups par dimension.
	matmul_t_q4_vec: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 64>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let k = d.k;
			let nGroups = k / 32u;
			var acc = 0.0;
			if (col < d.n) {
				let wordCol = col * (k / 8u);   // 8 nibbles par mot
				let gBase = col * nGroups;
				// Chaque thread prend un groupe de 32 éléments sur 64 (foulée = taille du workgroup).
				for (var g = tid; g < nGroups; g = g + 64u) {
					let si = gBase + g;
					let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
					let mw = mn[si >> 1u]; let mnv = f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u));
					let w0 = wordCol + g * 4u;   // 4 mots = 32 nibbles
					let aBase = g * 8u;          // 8 vec4 = 32 activations
					var sum = 0.0;
					for (var j = 0u; j < 4u; j = j + 1u) {
						let word = nib[w0 + j];
						let av0 = a[aBase + j * 2u];
						let av1 = a[aBase + j * 2u + 1u];
						let q0 = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu));
						let q1 = vec4<f32>(f32((word >> 16u) & 0xFu), f32((word >> 20u) & 0xFu), f32((word >> 24u) & 0xFu), f32((word >> 28u) & 0xFu));
						sum = sum + dot(av0, q0 * s + vec4<f32>(mnv)) + dot(av1, q1 * s + vec4<f32>(mnv));
					}
					acc = acc + sum;
				}
			}
			part[tid] = acc;
			workgroupBarrier();
			// Réduction en arbre (flux uniforme : la barriere est hors de toute condition sur col).
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,


	// Même GEMV pour les poids q8 (codes int8, une échelle f16 par groupe de 32).
	matmul_t_q8_vec: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 64>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let k = d.k;
			let nGroups = k / 32u;
			var acc = 0.0;
			if (col < d.n) {
				let wordCol = col * (k / 4u);   // 4 codes int8 par mot
				let gBase = col * nGroups;
				for (var g = tid; g < nGroups; g = g + 64u) {
					let si = gBase + g;
					let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
					let w0 = wordCol + g * 8u;   // 8 mots = 32 codes
					let aBase = g * 8u;
					var sum = 0.0;
					for (var j = 0u; j < 8u; j = j + 1u) {
						let word = codes[w0 + j];
						let q = vec4<f32>(
							f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u),
							f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u));
						sum = sum + dot(a[aBase + j], q * s);
					}
					acc = acc + sum;
				}
			}
			part[tid] = acc;
			workgroupBarrier();
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,


	// ── GEMV à DEUX lignes (m = 2 : la vérification du décodage spéculatif) ───────────────────────────
	// Même structure que les GEMV de décodage (un workgroup de 64 par colonne, qui gagnent en situation
	// sur les petites matrices du modèle), avec exactement deux accumulateurs et aucune branche : les
	// poids d'un groupe, lus et déquantifiés une fois, servent les deux lignes.
	matmul_t_q8_vec2: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		var<workgroup> p0: array<f32, 64>;
		var<workgroup> p1: array<f32, 64>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let kv = d.k / 4u;
			let nGroups = d.k / 32u;
			var a0 = 0.0; var a1 = 0.0;
			if (col < d.n) {
				let wordCol = col * kv; let gBase = col * nGroups;
				for (var g = tid; g < nGroups; g = g + 64u) {
					let si = gBase + g;
					let s = unpack2x16float(sc[si >> 1u])[si & 1u];
					let w0 = wordCol + g * 8u; let aBase = g * 8u;
					var s0 = 0.0; var s1 = 0.0;
					for (var j = 0u; j < 8u; j = j + 1u) {
						let word = codes[w0 + j];
						let q = vec4<f32>(f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u), f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u));
						s0 = s0 + dot(a[aBase + j], q);
						s1 = s1 + dot(a[kv + aBase + j], q);
					}
					a0 = a0 + s0 * s; a1 = a1 + s1 * s;
				}
			}
			p0[tid] = a0; p1[tid] = a1;
			workgroupBarrier();
			for (var st = 32u; st > 0u; st = st >> 1u) {
				if (tid < st) { p0[tid] = p0[tid] + p0[tid + st]; p1[tid] = p1[tid] + p1[tid + st]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = p0[0]; c[d.n + col] = p1[0]; }
		}`,


	// Q4_K natif à deux lignes, sommes FACTORISÉES comme matmul_t_q4k_vec : par sous-bloc et par ligne,
	// d·sc·Σa·q − dmin·mn·Σa (une seule multiplication par poids et par ligne).
	matmul_t_q4k_vec2: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> p0: array<f32, 64>;
		var<workgroup> p1: array<f32, 64>;
		fn byteAt(base: u32, k: u32) -> u32 { return (q[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let kv = d.k / 4u;
			let nSub = d.k / 32u;
			var a0 = 0.0; var a1 = 0.0;
			if (col < d.n) {
				let rowBase = col * (d.k / 256u) * 36u;
				for (var g = tid; g < nSub; g = g + 64u) {
					let base = rowBase + (g >> 3u) * 36u;
					let j = g & 7u;
					var sc6: u32; var mn6: u32;
					if (j < 4u) {
						sc6 = byteAt(base, 4u + j) & 63u;
						mn6 = byteAt(base, 8u + j) & 63u;
					} else {
						sc6 = (byteAt(base, 8u + j) & 0xFu) | ((byteAt(base, j) >> 6u) << 4u);
						mn6 = (byteAt(base, 8u + j) >> 4u) | ((byteAt(base, 4u + j) >> 6u) << 4u);
					}
					let dm = unpack2x16float(q[base]);
					let w0 = base + 4u + (j >> 1u) * 8u;
					let sh = (j & 1u) * 4u;
					let aBase = g * 8u;
					var s0 = 0.0; var t0 = 0.0; var s1 = 0.0; var t1 = 0.0;
					for (var w = 0u; w < 8u; w = w + 1u) {
						let word = q[w0 + w] >> sh;
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu));
						let x0 = a[aBase + w]; let x1 = a[kv + aBase + w];
						s0 = s0 + dot(x0, v); t0 = t0 + x0.x + x0.y + x0.z + x0.w;
						s1 = s1 + dot(x1, v); t1 = t1 + x1.x + x1.y + x1.z + x1.w;
					}
					let dd = dm.x * f32(sc6); let mm = dm.y * f32(mn6);
					a0 = a0 + dd * s0 - mm * t0; a1 = a1 + dd * s1 - mm * t1;
				}
			}
			p0[tid] = a0; p1[tid] = a1;
			workgroupBarrier();
			for (var st = 32u; st > 0u; st = st >> 1u) {
				if (tid < st) { p0[tid] = p0[tid] + p0[tid + st]; p1[tid] = p1[tid] + p1[tid + st]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = p0[0]; c[d.n + col] = p1[0]; }
		}`,


	// ── GEMV « 4 colonnes » (m = 1 à 8) : int8, q4 BRIK et Q4_K natif ─────────────────────────────
	// Un workgroup de 128 voies traite 4 colonnes de sortie, 32 voies par colonne (au lieu d'un
	// workgroup de 64 par colonne), réduction en mémoire partagée — PORTABLE, sans hypothèse sur la
	// taille des sous-groupes. Les poids d'un groupe sont déquantifiés une fois et servent aux m lignes
	// d'activation (accumulateurs NOMMÉS : pas de tableau privé indexé, spill/miscompile Adreno/Mali).
	// Mesuré sur Qwen 3.5 4B (forward complet, bras alternés, Mac M4) : 2 tokens par passe en 75-86 ms
	// contre 322 (int8) et 815 ms (Q4_K) avec les kernels de prefill, pour 49-72 ms à 1 token — la
	// seconde ligne est quasi gratuite, ce qui rend rentables le décodage spéculatif (vérifier 2
	// positions par passe) et les appels servis par lots. ⚠️ À m = 1 il PERD en situation (Q4_K 66
	// contre 50 ms, int8 71 contre 63) alors qu'un banc isolé le donnait gagnant : les petites
	// matrices du modèle (32 ou 1 024 sorties) n'alimentent que quelques workgroups de 4 colonnes.
	// Le décodage garde donc les GEMV par colonne. Grille : ⌈n / 4⌉ workgroups (foulée stride).
	matmul_t_q8_vecm: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 1024>;
		@compute @workgroup_size(128)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let lane = lid.x & 31u;
			let col = (wid.y * d.stride + wid.x) * 4u + (lid.x >> 5u);
			let kv = d.k / 4u;
			var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
			var a4 = 0.0; var a5 = 0.0; var a6 = 0.0; var a7 = 0.0;
			if (col < d.n) {
				let nGroups = d.k / 32u;
				let wordCol = col * kv; let gBase = col * nGroups;
				for (var g = lane; g < nGroups; g = g + 32u) {
					let si = gBase + g;
					let s = unpack2x16float(sc[si >> 1u])[si & 1u];
					let w0 = wordCol + g * 8u; let aBase = g * 8u;
					for (var j = 0u; j < 8u; j = j + 1u) {
						let word = codes[w0 + j];
						let v = vec4<f32>(f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u), f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u)) * s;
						let o = aBase + j;
						a0 = a0 + dot(a[o], v);
						if (d.m > 1u) { a1 = a1 + dot(a[kv + o], v); }
						if (d.m > 2u) { a2 = a2 + dot(a[2u * kv + o], v); }
						if (d.m > 3u) { a3 = a3 + dot(a[3u * kv + o], v); }
						if (d.m > 4u) { a4 = a4 + dot(a[4u * kv + o], v); }
						if (d.m > 5u) { a5 = a5 + dot(a[5u * kv + o], v); }
						if (d.m > 6u) { a6 = a6 + dot(a[6u * kv + o], v); }
						if (d.m > 7u) { a7 = a7 + dot(a[7u * kv + o], v); }
					}
				}
			}
			// Réduction : les 32 voies de CHAQUE colonne, lignes < m seulement.
			part[lid.x] = a0; part[128u + lid.x] = a1; part[256u + lid.x] = a2; part[384u + lid.x] = a3;
			part[512u + lid.x] = a4; part[640u + lid.x] = a5; part[768u + lid.x] = a6; part[896u + lid.x] = a7;
			workgroupBarrier();
			for (var st = 16u; st > 0u; st = st >> 1u) {
				if (lane < st) {
					for (var r = 0u; r < d.m; r = r + 1u) { part[r * 128u + lid.x] = part[r * 128u + lid.x] + part[r * 128u + lid.x + st]; }
				}
				workgroupBarrier();
			}
			if (lane < d.m && col < d.n) { c[lane * d.n + col] = part[lane * 128u + (lid.x & ~31u)]; }
		}`,


	// q4 du format BRIK (q4web : quartets + échelle f16 + min f16 par groupe de 32 ; valeur = q·s + mn).
	matmul_t_q4_vecm: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 1024>;
		@compute @workgroup_size(128)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let lane = lid.x & 31u;
			let col = (wid.y * d.stride + wid.x) * 4u + (lid.x >> 5u);
			let kv = d.k / 4u;
			var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
			var a4 = 0.0; var a5 = 0.0; var a6 = 0.0; var a7 = 0.0;
			if (col < d.n) {
				let nGroups = d.k / 32u;
				let wordCol = col * (d.k / 8u); let gBase = col * nGroups;
				for (var g = lane; g < nGroups; g = g + 32u) {
					let si = gBase + g;
					let s = unpack2x16float(sc[si >> 1u])[si & 1u];
					let mnv = unpack2x16float(mn[si >> 1u])[si & 1u];
					let w0 = wordCol + g * 4u; let aBase = g * 8u;
					for (var j = 0u; j < 8u; j = j + 1u) {
						let word = nib[w0 + (j >> 1u)] >> ((j & 1u) * 16u);
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu)) * s + vec4<f32>(mnv);
						let o = aBase + j;
						a0 = a0 + dot(a[o], v);
						if (d.m > 1u) { a1 = a1 + dot(a[kv + o], v); }
						if (d.m > 2u) { a2 = a2 + dot(a[2u * kv + o], v); }
						if (d.m > 3u) { a3 = a3 + dot(a[3u * kv + o], v); }
						if (d.m > 4u) { a4 = a4 + dot(a[4u * kv + o], v); }
						if (d.m > 5u) { a5 = a5 + dot(a[5u * kv + o], v); }
						if (d.m > 6u) { a6 = a6 + dot(a[6u * kv + o], v); }
						if (d.m > 7u) { a7 = a7 + dot(a[7u * kv + o], v); }
					}
				}
			}
			// Réduction : les 32 voies de CHAQUE colonne, lignes < m seulement.
			part[lid.x] = a0; part[128u + lid.x] = a1; part[256u + lid.x] = a2; part[384u + lid.x] = a3;
			part[512u + lid.x] = a4; part[640u + lid.x] = a5; part[768u + lid.x] = a6; part[896u + lid.x] = a7;
			workgroupBarrier();
			for (var st = 16u; st > 0u; st = st >> 1u) {
				if (lane < st) {
					for (var r = 0u; r < d.m; r = r + 1u) { part[r * 128u + lid.x] = part[r * 128u + lid.x] + part[r * 128u + lid.x + st]; }
				}
				workgroupBarrier();
			}
			if (lane < d.m && col < d.n) { c[lane * d.n + col] = part[lane * 128u + (lid.x & ~31u)]; }
		}`,


	// Q4_K NATIF (super-blocs de 144 o / 256 poids, cf. matmul_t_q4k_vec pour les échelles 6 bits).
	matmul_t_q4k_vecm: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		fn byteAt(base: u32, k: u32) -> u32 { return (q[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }
		var<workgroup> part: array<f32, 1024>;
		@compute @workgroup_size(128)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let lane = lid.x & 31u;
			let col = (wid.y * d.stride + wid.x) * 4u + (lid.x >> 5u);
			let kv = d.k / 4u;
			var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
			var a4 = 0.0; var a5 = 0.0; var a6 = 0.0; var a7 = 0.0;
			if (col < d.n) {
				let nSub = d.k / 32u;
				let rowBase = col * (d.k / 256u) * 36u;
				for (var g = lane; g < nSub; g = g + 32u) {
					let base = rowBase + (g >> 3u) * 36u;
					let j8 = g & 7u;
					var sc6: u32; var mn6: u32;
					if (j8 < 4u) {
						sc6 = byteAt(base, 4u + j8) & 63u;
						mn6 = byteAt(base, 8u + j8) & 63u;
					} else {
						sc6 = (byteAt(base, 8u + j8) & 0xFu) | ((byteAt(base, j8) >> 6u) << 4u);
						mn6 = (byteAt(base, 8u + j8) >> 4u) | ((byteAt(base, 4u + j8) >> 6u) << 4u);
					}
					let dm = unpack2x16float(q[base]);
					let dd = dm.x * f32(sc6);
					let mm = dm.y * f32(mn6);
					let w0 = base + 4u + (j8 >> 1u) * 8u;
					let sh = (j8 & 1u) * 4u;
					let aBase = g * 8u;
					for (var w = 0u; w < 8u; w = w + 1u) {
						let word = q[w0 + w] >> sh;
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu)) * dd - vec4<f32>(mm);
						let o = aBase + w;
						a0 = a0 + dot(a[o], v);
						if (d.m > 1u) { a1 = a1 + dot(a[kv + o], v); }
						if (d.m > 2u) { a2 = a2 + dot(a[2u * kv + o], v); }
						if (d.m > 3u) { a3 = a3 + dot(a[3u * kv + o], v); }
						if (d.m > 4u) { a4 = a4 + dot(a[4u * kv + o], v); }
						if (d.m > 5u) { a5 = a5 + dot(a[5u * kv + o], v); }
						if (d.m > 6u) { a6 = a6 + dot(a[6u * kv + o], v); }
						if (d.m > 7u) { a7 = a7 + dot(a[7u * kv + o], v); }
					}
				}
			}
			// Réduction : les 32 voies de CHAQUE colonne, lignes < m seulement.
			part[lid.x] = a0; part[128u + lid.x] = a1; part[256u + lid.x] = a2; part[384u + lid.x] = a3;
			part[512u + lid.x] = a4; part[640u + lid.x] = a5; part[768u + lid.x] = a6; part[896u + lid.x] = a7;
			workgroupBarrier();
			for (var st = 16u; st > 0u; st = st >> 1u) {
				if (lane < st) {
					for (var r = 0u; r < d.m; r = r + 1u) { part[r * 128u + lid.x] = part[r * 128u + lid.x] + part[r * 128u + lid.x + st]; }
				}
				workgroupBarrier();
			}
			if (lane < d.m && col < d.n) { c[lane * d.n + col] = part[lane * 128u + (lid.x & ~31u)]; }
		}`,


	// GEMV sur des poids Q4_K NATIFS (super-blocs GGUF de 144 o / 256 poids, lignes contiguës), sans
	// requantification. Requantifier Q4_K → int4 ajoutait un second arrondi (Gemma 4 : 51/64 premiers
	// choix communs avec llama.cpp au lieu de 64/64) et passer en int8 doublait les octets relus à
	// chaque token (le décodage est limité par la bande passante : ~60 ms/token pour 4,8 Go en int8).
	// Même découpage que matmul_t_q8_vec : un workgroup par colonne de sortie, les 64 lanes se
	// partagent les sous-blocs de 32 poids de la ligne. Par sous-blocs : Σ a·(d·sc·q − dmin·mn)
	// = d·sc·Σ a·q − dmin·mn·Σ a, les deux sommes en vec4 sur 8 mots de 4 quartets.
	matmul_t_q4k_vec: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 64>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn byteAt(base: u32, k: u32) -> u32 { return (q[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let nSub = d.k / 32u;
			var acc = 0.0;
			if (col < d.n) {
				let rowBase = col * (d.k / 256u) * 36u;
				for (var g = tid; g < nSub; g = g + 64u) {
					let base = rowBase + (g >> 3u) * 36u;
					let j = g & 7u;
					let dm = q[base];
					var sc6: u32; var mn6: u32;
					if (j < 4u) {
						sc6 = byteAt(base, 4u + j) & 63u;
						mn6 = byteAt(base, 8u + j) & 63u;
					} else {
						sc6 = (byteAt(base, 8u + j) & 0xFu) | ((byteAt(base, j) >> 6u) << 4u);
						mn6 = (byteAt(base, 8u + j) >> 4u) | ((byteAt(base, 4u + j) >> 6u) << 4u);
					}
					let w0 = base + 4u + (j >> 1u) * 8u;
					let sh = (j & 1u) * 4u;
					let aBase = g * 8u;
					var s = 0.0; var sa = 0.0;
					for (var w = 0u; w < 8u; w = w + 1u) {
						let word = q[w0 + w] >> sh;
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu));
						let av = a[aBase + w];
						s = s + dot(av, v);
						sa = sa + av.x + av.y + av.z + av.w;
					}
					acc = acc + f16d(dm & 0xFFFFu) * f32(sc6) * s - f16d(dm >> 16u) * f32(mn6) * sa;
				}
			}
			part[tid] = acc;
			workgroupBarrier();
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,


	// GEMV sur des poids PQ2_0 NATIFS (ternaire PrismML : 34 o / 128 poids = d f16 + 32 o de codes
	// 2 bits, lignes contiguës). Garde le modèle à ~2,1 bits par poids en VRAM au lieu de 8,5 en int8 :
	// le décodage relit tous les poids à chaque token, c'est le poste qui compte. Unité d'une lane :
	// 16 poids (un mot de codes) → k = 2 560 donne 160 unités pour 64 lanes, là où un bloc entier par
	// lane n'en occupait que 20. Σ a·d·(q − 1) = d·(Σ a·q − Σ a). Les blocs font 34 o : un mot de
	// codes commence à 0 ou 2 modulo 4, d'où word2 qui recolle deux demi-mots.
	matmul_t_pq2_vec: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 64>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn word2(b: u32) -> u32 {
			let i = b >> 2u;
			if ((b & 3u) == 0u) { return q[i]; }
			return (q[i] >> 16u) | (q[i + 1u] << 16u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let nU = d.k / 16u;
			var acc = 0.0;
			if (col < d.n) {
				let rowBase = col * (d.k / 128u) * 34u;
				for (var u = tid; u < nU; u = u + 64u) {
					let base = rowBase + (u >> 3u) * 34u;
					let dw = q[base >> 2u];
					let dh = select(dw & 0xFFFFu, dw >> 16u, (base & 2u) != 0u);
					let w = word2(base + 2u + (u & 7u) * 4u);
					let aBase = u * 4u;
					var s = 0.0; var sa = 0.0;
					for (var v = 0u; v < 4u; v = v + 1u) {
						let x = w >> (v * 8u);
						let qv = vec4<f32>(f32(x & 3u), f32((x >> 2u) & 3u), f32((x >> 4u) & 3u), f32((x >> 6u) & 3u));
						let av = a[aBase + v];
						s = s + dot(av, qv);
						sa = sa + av.x + av.y + av.z + av.w;
					}
					acc = acc + f16d(dh) * (s - sa);
				}
			}
			part[tid] = acc;
			workgroupBarrier();
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,

	// PQ2_0 natif à DEUX lignes (vérification spéculative MTP : y et la proposition en une passe).
	// Même parcours que matmul_t_pq2_vec : chaque mot de codes déquantifié sert les deux lignes, les
	// poids ne sont lus qu'une fois. Sans lui, m = 2 partait dans le GEMM tuilé du prefill (tuiles de
	// 32 lignes, 30 vides) : la passe de vérification coûtait bien plus qu'un token.
	matmul_t_pq2_vec2: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> p0: array<f32, 64>;
		var<workgroup> p1: array<f32, 64>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn word2(b: u32) -> u32 {
			let i = b >> 2u;
			if ((b & 3u) == 0u) { return q[i]; }
			return (q[i] >> 16u) | (q[i + 1u] << 16u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let nU = d.k / 16u;
			let kv = d.k / 4u;
			var acc0 = 0.0; var acc1 = 0.0;
			if (col < d.n) {
				let rowBase = col * (d.k / 128u) * 34u;
				for (var u = tid; u < nU; u = u + 64u) {
					let base = rowBase + (u >> 3u) * 34u;
					let dw = q[base >> 2u];
					let dh = select(dw & 0xFFFFu, dw >> 16u, (base & 2u) != 0u);
					let w = word2(base + 2u + (u & 7u) * 4u);
					let aBase = u * 4u;
					var s0 = 0.0; var sa0 = 0.0; var s1 = 0.0; var sa1 = 0.0;
					for (var v = 0u; v < 4u; v = v + 1u) {
						let x = w >> (v * 8u);
						let qv = vec4<f32>(f32(x & 3u), f32((x >> 2u) & 3u), f32((x >> 4u) & 3u), f32((x >> 6u) & 3u));
						let a0 = a[aBase + v];
						let a1 = a[kv + aBase + v];
						s0 = s0 + dot(a0, qv); sa0 = sa0 + a0.x + a0.y + a0.z + a0.w;
						s1 = s1 + dot(a1, qv); sa1 = sa1 + a1.x + a1.y + a1.z + a1.w;
					}
					let dd = f16d(dh);
					acc0 = acc0 + dd * (s0 - sa0);
					acc1 = acc1 + dd * (s1 - sa1);
				}
			}
			p0[tid] = acc0; p1[tid] = acc1;
			workgroupBarrier();
			for (var st = 32u; st > 0u; st = st >> 1u) {
				if (tid < st) { p0[tid] = p0[tid] + p0[tid + st]; p1[tid] = p1[tid] + p1[tid + st]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = p0[0]; c[d.n + col] = p1[0]; }
		}`,


	// GEMV sur des poids Q6_K NATIFS (210 o / 256 poids : ql[128], qh[64], scales int8[16], d f16).
	// 210 n'étant pas multiple de 4, tout se lit par octet dans le tableau u32. Unité de travail d'une
	// lane : (bloc, moitié, quart de 16 positions l) → 64 poids aux sous-blocs l, l+32, l+64, l+96, dont
	// les échelles sont constantes sur l'unité — mêmes formules que dequant_q6k.
	matmul_t_q6k_vec: `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> part: array<f32, 64>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn si8(b: u32) -> f32 { let s = i32(b); return f32(select(s, s - 256, s > 127)); }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let col = wid.y * d.stride + wid.x;
			let tid = lid.x;
			let nBlk = d.k / 256u;
			var acc = 0.0;
			if (col < d.n) {
				let rowBase = col * nBlk * 210u;
				for (var u = tid; u < nBlk * 4u; u = u + 64u) {
					let b = u >> 2u;
					let half = (u >> 1u) & 1u;
					let lh = u & 1u;
					let base = rowBase + b * 210u;
					let qlB = base + half * 64u;
					let qhB = base + 128u + half * 32u;
					let scB = base + 192u + half * 8u;
					let aB = b * 256u + half * 128u;
					var s1 = 0.0; var s2 = 0.0; var s3 = 0.0; var s4 = 0.0;
					for (var i = 0u; i < 16u; i = i + 1u) {
						let l = lh * 16u + i;
						let qll = gb(qlB + l); let qll32 = gb(qlB + l + 32u); let qhl = gb(qhB + l);
						s1 = s1 + a[aB + l] * f32(i32((qll & 0xFu) | ((qhl & 3u) << 4u)) - 32);
						s2 = s2 + a[aB + l + 32u] * f32(i32((qll32 & 0xFu) | (((qhl >> 2u) & 3u) << 4u)) - 32);
						s3 = s3 + a[aB + l + 64u] * f32(i32((qll >> 4u) | (((qhl >> 4u) & 3u) << 4u)) - 32);
						s4 = s4 + a[aB + l + 96u] * f32(i32((qll32 >> 4u) | (((qhl >> 6u) & 3u) << 4u)) - 32);
					}
					let dd = f16d(gb(base + 208u) | (gb(base + 209u) << 8u));
					acc = acc + dd * (si8(gb(scB + lh)) * s1 + si8(gb(scB + lh + 2u)) * s2 + si8(gb(scB + lh + 4u)) * s3 + si8(gb(scB + lh + 6u)) * s4);
				}
			}
			part[tid] = acc;
			workgroupBarrier();
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,
};

// ── GEMV TUILÉ EN REGISTRES (m = 2 à 16) : int8 et Q4_K natif — ROADMAP § 34.8 ──────────────────
// Les GEMV « 4 colonnes » ci-dessus relisent les activations POUR CHAQUE COLONNE : à m = 8, chaque
// mot de poids (4 poids, 2 o en Q4_K) coûte 8 lectures vec4 d'activations (128 o). Un forward de
// LFM2.5-1.2B à 8 jetons coûtait 3,0× celui d'un jeton (Dawn natif, 2026-12-07), là où les poids
// ne sont lus qu'une fois : le décodage spéculatif à blocs (DSpark, 6-10 positions vérifiées par
// passe) n'y gagnait rien. Ici un thread porte M lignes × C colonnes : chaque vec4 d'activations
// lu sert C colonnes, chaque mot de poids déquantifié sert M lignes. Un workgroup de 64 voies
// partage C colonnes ; la voie g prend les sous-blocs de 32 poids g, g+64… (k = 2 048 : un chacun).
// Réduction : chaque voie dépose ses M·C sommes (pas M·C+1 : sans conflit de bancs), puis M·C
// voies additionnent chacune une colonne de 64. Accumulateurs NOMMÉS, code DÉROULÉ par le
// générateur (pas de tableau privé indexé : spill/miscompile Adreno/Mali, cf. vecm). Un kernel
// par (M, C) exact, compilé à la demande (generatedShader). Grille : ⌈n / C⌉ workgroups (foulée).
export const GEMV_RT_MAX = 16;
export const gemvRtCols = (m: number): number => (m <= 8 ? 4 : 2);
export const gemvRtName = (fmt: 'q8' | 'q4k' | 'q4', m: number, cols = gemvRtCols(m)): string => `matmul_t_${fmt}_rt${m}x${cols}`;
// DÉCODAGE (m = 1) : C lignes de poids par workgroup au lieu d'une (matmul_t_q4_vec, q8_vec, q4k_vec).
// Profil d'une RTX 3060 (Edge, 2026-12-13) : matmul_t_q4_vec = 77,6 % du temps GPU, 343 µs par appel
// sur Qwen 3 4B, ~23 Go/s sur 360 — un workgroup de 64 voies par ligne (≈ 1,26 M workgroups par
// token, chacun 1,3 Ko de poids puis 7 barrières de réduction) et des activations relues à chaque
// ligne. Le M4 l'absorbe, pas NVIDIA. Même remède que PQ2_0 (§ 34.2 ter) : 8 lignes par workgroup,
// activations lues une fois, une seule barrière.
export const GEMV_RT1_COLS = 8;

export function gemvRtWgsl(fmt: 'q8' | 'q4k' | 'q4', M: number, C: number): string {
	const R = [...Array(M).keys()], Cs = [...Array(C).keys()], MC = M * C, P = MC + 1;
	const q4k = fmt === 'q4k', q4 = fmt === 'q4';
	const bindings = q4
		? `@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> y: array<f32>;`
		: q4k
		? `@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		fn byteAt(base: u32, k: u32) -> u32 { return (q[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }`
		: `@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> y: array<f32>;`;
	// int4 BRIK (q4web) : 8 quartets par mot, groupe de 32 = 4 mots ; v = q·s + mn (s, mn en f16 par
	// paire dans un u32) — même lecture que matmul_t_q4_vec : le quartet i du mot j est l'élément 8j+i.
	const colHead = Cs.map((c) => q4 ? `
				let si${c} = cc${c} * nSub + g;
				let s${c} = unpack2x16float(sc[si${c} >> 1u])[si${c} & 1u];
				let m${c} = vec4<f32>(unpack2x16float(mn[si${c} >> 1u])[si${c} & 1u]);
				let w${c} = cc${c} * (d.k / 8u) + g * 4u;` : q4k ? `
				let b${c} = (cc${c} * nSb + sb) * 36u;
				var sc${c}: u32; var mn${c}: u32;
				if (j8 < 4u) { sc${c} = byteAt(b${c}, 4u + j8) & 63u; mn${c} = byteAt(b${c}, 8u + j8) & 63u; }
				else { sc${c} = (byteAt(b${c}, 8u + j8) & 0xFu) | ((byteAt(b${c}, j8) >> 6u) << 4u); mn${c} = (byteAt(b${c}, 8u + j8) >> 4u) | ((byteAt(b${c}, 4u + j8) >> 6u) << 4u); }
				let dm${c} = unpack2x16float(q[b${c}]);
				let dd${c} = dm${c}.x * f32(sc${c}); let mm${c} = vec4<f32>(dm${c}.y * f32(mn${c}));
				let w${c} = b${c} + 4u + (j8 >> 1u) * 8u;` : `
				let si${c} = cc${c} * nSub + g;
				let s${c} = unpack2x16float(sc[si${c} >> 1u])[si${c} & 1u];
				let w${c} = cc${c} * kv + g * 8u;`).join('');
	const perWord = Cs.map((c) => `
					{
						${q4
		? `let word = nib[w${c} + (w >> 1u)] >> ((w & 1u) * 16u);
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu)) * s${c} + m${c};`
		: q4k
		? `let word = q[w${c} + w] >> sh;
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu)) * dd${c} - mm${c};`
		: `let word = codes[w${c} + w];
						let v = vec4<f32>(f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u), f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u)) * s${c};`}
						${R.map((r) => `a${r}_${c} = a${r}_${c} + dot(x${r}, v);`).join(' ')}
					}`).join('');
	return `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		${bindings}
		var<workgroup> part: array<f32, ${64 * P}>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let tid = lid.x;
			let col0 = (wid.y * d.stride + wid.x) * ${C}u;
			let kv = d.k / 4u; let nSub = d.k / 32u;${q4k ? ' let nSb = d.k / 256u;' : ''}
			${Cs.map((c) => `let cc${c} = min(col0 + ${c}u, d.n - 1u);`).join(' ')}
			${R.map((r) => Cs.map((c) => `var a${r}_${c} = 0.0;`).join(' ')).join('\n\t\t\t')}
			for (var g = tid; g < nSub; g = g + 64u) {${q4k ? `
				let j8 = g & 7u; let sb = g >> 3u; let sh = (j8 & 1u) * 4u;` : ''}${colHead}
				let aBase = g * 8u;
				for (var w = 0u; w < 8u; w = w + 1u) {
					let o = aBase + w;
					${R.map((r) => `let x${r} = a[${r}u * kv + o];`).join(' ')}${perWord}
				}
			}
			${R.map((r) => Cs.map((c) => `part[tid * ${P}u + ${r * C + c}u] = a${r}_${c};`).join(' ')).join('\n\t\t\t')}
			workgroupBarrier();
			if (tid < ${MC}u) {
				var acc = 0.0;
				for (var i = 0u; i < 64u; i = i + 1u) { acc = acc + part[i * ${P}u + tid]; }
				let col = col0 + tid % ${C}u;
				if (col < d.n) { y[(tid / ${C}u) * d.n + col] = acc; }
			}
		}`;
}

// ── GEMV PQ2_0 TUILÉ EN REGISTRES (décodage de Bonsai 2.5 27B) — ROADMAP § 34.2 ter ─────────────
// matmul_t_pq2_vec plafonnait à 45-48 GB/s sur les formes du 27B (26-28 sur les petites), contre
// ~100 pour le GEMV int8 sur les mêmes formes : un workgroup par ligne relisait TOUT le vecteur
// d'activations par ligne (20 Kio de f32 pour 1,36 Kio de codes à k = 5 120, 15× plus de trafic de
// cache que de poids), et chaque poids coûtait décalage + masque + conversion + FMA, plus un Σa
// refait par ligne et un f16 décodé par pow() tous les 16 poids. Ici, comme le kernel Metal du fork
// PrismML (kernel_mul_mv_pq2_0_f32 : 8 lignes par simdgroup) : les 16 activations d'une unité sont
// chargées UNE fois et servent C lignes, mises en coefficients prémultipliés par 2^-(8v+2j) pour
// que le champ (v, j) du mot de codes se lise par un simple masque — f32(w & (3 << (8v+2j))) vaut
// t·2^(8v+2j), exact en f32 (deux bits significatifs), et le produit par a·2^-(8v+2j) rend t·a au
// même arrondi. Un poids = masque + conversion + FMA, partagés par les M lignes d'activations.
// Même convention que gemvRtWgsl (accumulateurs nommés, code déroulé, compilé à la demande).
// Réduction en deux temps (64/MC voies par sortie, puis MC voies) : MC divise 64.
export function pq2RtWgsl(M: number, C: number): string {
	const R = [...Array(M).keys()], Cs = [...Array(C).keys()], MC = M * C, P = MC + 1, TPO = 64 / MC;
	const J = [0, 1, 2, 3];
	const mask = (j: number) => `vec4<u32>(${[0, 1, 2, 3].map((v) => `0x${(3 * 2 ** (8 * v + 2 * j)).toString(16)}u`).join(', ')})`;
	const scale = (j: number) => `vec4<f32>(${[0, 1, 2, 3].map((v) => (2 ** -(8 * v + 2 * j)).toExponential()).join(', ')})`;
	return `
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		var<workgroup> part: array<f32, ${64 * P}>;
		fn word2(b: u32) -> u32 {
			let i = b >> 2u;
			if ((b & 3u) == 0u) { return q[i]; }
			return (q[i] >> 16u) | (q[i + 1u] << 16u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let tid = lid.x;
			let col0 = (wid.y * d.stride + wid.x) * ${C}u;
			let kv = d.k / 4u; let nU = d.k / 16u; let rowBytes = (d.k / 128u) * 34u;
			${Cs.map((c) => `let rb${c} = min(col0 + ${c}u, d.n - 1u) * rowBytes;`).join(' ')}
			${R.map((r) => Cs.map((c) => `var a${r}_${c} = 0.0;`).join(' ')).join('\n\t\t\t')}
			for (var u = tid; u < nU; u = u + 64u) {
				let o = u * 4u;
				${R.map((r) => `let x${r}_0 = a[${r}u * kv + o]; let x${r}_1 = a[${r}u * kv + o + 1u]; let x${r}_2 = a[${r}u * kv + o + 2u]; let x${r}_3 = a[${r}u * kv + o + 3u];
				let sa${r} = dot(x${r}_0 + x${r}_1 + x${r}_2 + x${r}_3, vec4<f32>(1.0));
				${J.map((j) => `let k${r}_${j} = vec4<f32>(x${r}_0[${j}], x${r}_1[${j}], x${r}_2[${j}], x${r}_3[${j}]) * ${scale(j)};`).join(' ')}`).join('\n\t\t\t\t')}
				let ub = (u >> 3u) * 34u; let uw = 2u + (u & 7u) * 4u;
				${Cs.map((c) => `{
					let base = rb${c} + ub;
					let dv = unpack2x16float(q[base >> 2u]);
					let dh = select(dv.x, dv.y, (base & 2u) != 0u);
					let w = vec4<u32>(word2(base + uw));
					${J.map((j) => `let f${j} = vec4<f32>(w & ${mask(j)});`).join(' ')}
					${R.map((r) => `a${r}_${c} = a${r}_${c} + dh * (dot(f0, k${r}_0) + dot(f1, k${r}_1) + dot(f2, k${r}_2) + dot(f3, k${r}_3) - sa${r});`).join('\n\t\t\t\t\t')}
				}`).join('\n\t\t\t\t')}
			}
			${R.map((r) => Cs.map((c) => `part[tid * ${P}u + ${r * C + c}u] = a${r}_${c};`).join(' ')).join('\n\t\t\t')}
			workgroupBarrier();
			{
				let oi = tid / ${TPO}u; let seg = tid % ${TPO}u;
				var s = 0.0;
				for (var i = 0u; i < ${MC}u; i = i + 1u) { s = s + part[(seg * ${MC}u + i) * ${P}u + oi]; }
				workgroupBarrier();
				part[oi * ${TPO}u + seg] = s;
			}
			workgroupBarrier();
			if (tid < ${MC}u) {
				var acc = 0.0;
				for (var i = 0u; i < ${TPO}u; i = i + 1u) { acc = acc + part[tid * ${TPO}u + i]; }
				let col = col0 + tid % ${C}u;
				if (col < d.n) { y[(tid / ${C}u) * d.n + col] = acc; }
			}
		}`;
}
// Lignes par workgroup au décodage : 4 et 8 à égalité (banc isolé, formes du 27B), 16 perd ; 8
// comme le fork. Au-delà de 8, les registres débordent (rt1x16 retombe au niveau de l'ancien kernel).
export const PQ2_RT_COLS = 8;
// Vérification MTP (m = 2) : 2×4 bat 2×2 et 2×8 sur toutes les formes du 27B (×1,6-2,1 contre vec2).
export const PQ2_RT2_COLS = 4;
export const pq2RtName = (m: number, cols: number): string => `matmul_t_pq2_rt${m}x${cols}`;

// Shaders produits à la demande (kernels.ts : pipeline()) — les variantes tuilées ci-dessus.
export function generatedShader(name: string): string | null {
	const p = /^matmul_t_pq2_rt(\d+)x(\d+)$/.exec(name);
	if (p) {
		const M = Number(p[1]), C = Number(p[2]);
		// MC divise 64 (réduction en deux temps) et la mémoire partagée reste sous les 16 Kio garantis.
		if (M < 1 || C < 1 || M * C > 32 || 64 % (M * C) !== 0) return null;
		return pq2RtWgsl(M, C);
	}
	const m = /^matmul_t_(q8|q4k|q4)_rt(\d+)x(\d+)$/.exec(name);
	if (!m) return null;
	const M = Number(m[2]), C = Number(m[3]);
	// M·C ≤ 32 : la mémoire partagée de la réduction (64 × (M·C+1) f32) reste sous les 16 Kio garantis.
	if (M < 1 || M > GEMV_RT_MAX || C < 1 || M * C > 32) return null;
	return gemvRtWgsl(m[1] as 'q8' | 'q4k' | 'q4', M, C);
}
