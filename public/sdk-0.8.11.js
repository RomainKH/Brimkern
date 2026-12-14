"use strict";(()=>{var ko=Object.defineProperty;var V=(r,n,t)=>()=>{if(t)throw t[0];try{return r&&(n=r(r=0)),n}catch(e){throw t=[e],e}};var Ze=(r,n)=>{for(var t in n)ko(r,t,{get:n[t],enumerable:!0})};var Qr,ua,ca=V(()=>{"use strict";Qr=`
	enable f16;
	struct Dims { m: u32, k: u32, n: u32 };
	@group(0) @binding(0) var<uniform> d: Dims;
	@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
	@group(0) @binding(2) var<storage, read> w: array<vec4<f16>>;
	@group(0) @binding(3) var<storage, read_write> c: array<f32>;
	@compute @workgroup_size(8, 8)
	fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
		let row = gid.x; let col = gid.y;
		if (row >= d.m || col >= d.n) { return; }
		let kv = d.k / 4u;
		let aBase = row * kv;
		let wBase = col * kv;
		var acc = vec4<f32>(0.0);
		for (var i = 0u; i < kv; i = i + 1u) {
			acc = acc + a[aBase + i] * vec4<f32>(w[wBase + i]);
		}
		c[row * d.n + col] = acc.x + acc.y + acc.z + acc.w;
	}`,ua={matmul:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> b: array<f32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			var acc = 0.0;
			for (var i = 0u; i < d.k; i = i + 1u) {
				acc = acc + a[row * d.k + i] * b[i * d.n + col];
			}
			c[row * d.n + col] = acc;
		}`,matmul_t:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			var acc = 0.0;
			for (var i = 0u; i < d.k; i = i + 1u) {
				acc = acc + a[row * d.k + i] * w[col * d.k + i];
			}
			c[row * d.n + col] = acc;
		}`,matmul_t_vec4:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> w: array<vec4<f32>>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			let kv = d.k / 4u;             // k is a multiple of 4 (checked on the CPU side)
			let aBase = row * kv;
			let wBase = col * kv;
			var acc = vec4<f32>(0.0);
			for (var i = 0u; i < kv; i = i + 1u) {
				acc = acc + a[aBase + i] * w[wBase + i];   // 128-bit load \xD7 128-bit load, fused multiply-add
			}
			c[row * d.n + col] = acc.x + acc.y + acc.z + acc.w;
		}`,matmul_t_q4:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			let k = d.k; let nGroups = k / 32u;
			let aVecRow = row * (k / 4u);  // a is vec4: 4 floats per element
			let wordRow = col * (k / 8u);  // 8 nibbles per u32 word
			let gBase = col * nGroups;
			var acc = vec4<f32>(0.0);
			for (var g = 0u; g < nGroups; g = g + 1u) {
				let si = gBase + g;
				let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
				let mw = mn[si >> 1u]; let mvec = vec4<f32>(f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u)));
				let wb = wordRow + g * 4u;
				let avb = aVecRow + g * 8u;
				for (var w = 0u; w < 4u; w = w + 1u) {
					let word = nib[wb + w];
					let n0 = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu));
					let n1 = vec4<f32>(f32((word >> 16u) & 0xFu), f32((word >> 20u) & 0xFu), f32((word >> 24u) & 0xFu), f32((word >> 28u) & 0xFu));
					acc = acc + a[avb + w * 2u] * (n0 * s + mvec) + a[avb + w * 2u + 1u] * (n1 * s + mvec);
				}
			}
			c[row * d.n + col] = acc.x + acc.y + acc.z + acc.w;
		}`,matmul_t_q4_tiled:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let col = gid.y;
			if (col >= d.n) { return; }
			let row0 = gid.x * 4u;
			let k = d.k; let nGroups = k / 32u; let kv = k / 4u;
			let wordRow = col * (k / 8u);
			let gBase = col * nGroups;
			let m = d.m;
			let r0 = row0 < m; let r1 = row0 + 1u < m; let r2 = row0 + 2u < m; let r3 = row0 + 3u < m;
			let a0 = row0 * kv; let a1 = (row0 + 1u) * kv; let a2 = (row0 + 2u) * kv; let a3 = (row0 + 3u) * kv;
			var acc0 = vec4<f32>(0.0); var acc1 = vec4<f32>(0.0); var acc2 = vec4<f32>(0.0); var acc3 = vec4<f32>(0.0);
			for (var g = 0u; g < nGroups; g = g + 1u) {
				let si = gBase + g;
				let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
				let mw = mn[si >> 1u]; let mvec = vec4<f32>(f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u)));
				let wb = wordRow + g * 4u;
				let aoff = g * 8u;
				for (var w = 0u; w < 4u; w = w + 1u) {
					let word = nib[wb + w];
					let n0 = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu));
					let n1 = vec4<f32>(f32((word >> 16u) & 0xFu), f32((word >> 20u) & 0xFu), f32((word >> 24u) & 0xFu), f32((word >> 28u) & 0xFu));
					let wv0 = n0 * s + mvec; let wv1 = n1 * s + mvec;
					let i0 = aoff + w * 2u; let i1 = i0 + 1u;
					if (r0) { acc0 = acc0 + a[a0 + i0] * wv0 + a[a0 + i1] * wv1; }
					if (r1) { acc1 = acc1 + a[a1 + i0] * wv0 + a[a1 + i1] * wv1; }
					if (r2) { acc2 = acc2 + a[a2 + i0] * wv0 + a[a2 + i1] * wv1; }
					if (r3) { acc3 = acc3 + a[a3 + i0] * wv0 + a[a3 + i1] * wv1; }
				}
			}
			if (r0) { c[row0 * d.n + col] = acc0.x + acc0.y + acc0.z + acc0.w; }
			if (r1) { c[(row0 + 1u) * d.n + col] = acc1.x + acc1.y + acc1.z + acc1.w; }
			if (r2) { c[(row0 + 2u) * d.n + col] = acc2.x + acc2.y + acc2.z + acc2.w; }
			if (r3) { c[(row0 + 3u) * d.n + col] = acc3.x + acc3.y + acc3.z + acc3.w; }
		}`,matmul_t_q3:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> lo: array<u32>;
		@group(0) @binding(3) var<storage, read> hi: array<u32>;
		@group(0) @binding(4) var<storage, read> sc: array<u32>;
		@group(0) @binding(5) var<storage, read> mn: array<u32>;
		@group(0) @binding(6) var<storage, read_write> c: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			let k = d.k; let nGroups = k / 32u;
			let aVecRow = row * (k / 4u);  // a is vec4: 4 floats per element
			let loRow = col * (k / 16u);   // 16 low-2bit codes per u32 word
			let hiRow = col * (k / 32u);   // 32 high-1bit codes per u32 word
			let gBase = col * nGroups;
			var acc = vec4<f32>(0.0);
			for (var g = 0u; g < nGroups; g = g + 1u) {
				let si = gBase + g;
				let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
				let mw = mn[si >> 1u]; let mvec = vec4<f32>(f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u)));
				let lo0 = lo[loRow + g * 2u];
				let lo1 = lo[loRow + g * 2u + 1u];
				let hiW = hi[hiRow + g];
				let avb = aVecRow + g * 8u;
				for (var w = 0u; w < 8u; w = w + 1u) {
					let loWord = select(lo0, lo1, w >= 4u);
					let baseBit = (w & 3u) * 8u;   // 4 codes start at bit 8*(w mod 4) within the 16-code word
					let j = w * 4u;
					let q0 = ((loWord >> baseBit) & 3u) | (((hiW >> j) & 1u) << 2u);
					let q1 = ((loWord >> (baseBit + 2u)) & 3u) | (((hiW >> (j + 1u)) & 1u) << 2u);
					let q2 = ((loWord >> (baseBit + 4u)) & 3u) | (((hiW >> (j + 2u)) & 1u) << 2u);
					let q3v = ((loWord >> (baseBit + 6u)) & 3u) | (((hiW >> (j + 3u)) & 1u) << 2u);
					let wv = vec4<f32>(f32(q0), f32(q1), f32(q2), f32(q3v)) * s + mvec;
					acc = acc + a[avb + w] * wv;
				}
			}
			c[row * d.n + col] = acc.x + acc.y + acc.z + acc.w;
		}`,matmul_t_q8:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		// The 4 signed int8 packed in a u32 word as a vec4<f32>. Sign-extend each byte by shifting
		// it into the top 8 bits then arithmetic-right-shifting back (>> on i32 is arithmetic in
		// WGSL) \u2014 branchless, no per-byte compare.
		fn s8x4(word: u32) -> vec4<f32> {
			return vec4<f32>(
				f32(i32(word << 24u) >> 24u),
				f32(i32(word << 16u) >> 24u),
				f32(i32(word << 8u) >> 24u),
				f32(i32(word) >> 24u));
		}
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let row = gid.x; let col = gid.y;
			if (row >= d.m || col >= d.n) { return; }
			let k = d.k; let nGroups = k / 32u;
			let aVecRow = row * (k / 4u);  // a is vec4: 4 floats per element \u2192 k/4 per row
			let wordRow = col * (k / 4u);  // 4 int8 per u32 word \u2192 k/4 words per row
			let gBase = col * nGroups;
			var acc = vec4<f32>(0.0);
			for (var g = 0u; g < nGroups; g = g + 1u) {
				let si = gBase + g;
				let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
				let wb = wordRow + g * 8u;   // 32 weights = 8 words per group
				let avb = aVecRow + g * 8u;  // 32 floats   = 8 vec4 per group
				for (var w = 0u; w < 8u; w = w + 1u) {
					acc = acc + a[avb + w] * (s8x4(codes[wb + w]) * s);
				}
			}
			c[row * d.n + col] = acc.x + acc.y + acc.z + acc.w;
		}`,matmul_t_q8_tiled:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn s8x4(word: u32) -> vec4<f32> {
			return vec4<f32>(
				f32(i32(word << 24u) >> 24u),
				f32(i32(word << 16u) >> 24u),
				f32(i32(word << 8u) >> 24u),
				f32(i32(word) >> 24u));
		}
		@compute @workgroup_size(8, 8)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let col = gid.y;
			if (col >= d.n) { return; }
			let row0 = gid.x * 4u;
			let k = d.k; let nGroups = k / 32u; let kv = k / 4u;
			let wordRow = col * kv;
			let gBase = col * nGroups;
			let m = d.m;
			let r0 = row0 < m; let r1 = row0 + 1u < m; let r2 = row0 + 2u < m; let r3 = row0 + 3u < m;
			let a0 = row0 * kv; let a1 = (row0 + 1u) * kv; let a2 = (row0 + 2u) * kv; let a3 = (row0 + 3u) * kv;
			var acc0 = vec4<f32>(0.0); var acc1 = vec4<f32>(0.0); var acc2 = vec4<f32>(0.0); var acc3 = vec4<f32>(0.0);
			for (var g = 0u; g < nGroups; g = g + 1u) {
				let si = gBase + g;
				let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
				let wb = wordRow + g * 8u;
				let off = g * 8u;
				for (var w = 0u; w < 8u; w = w + 1u) {
					let wv = s8x4(codes[wb + w]) * s;
					if (r0) { acc0 = acc0 + a[a0 + off + w] * wv; }
					if (r1) { acc1 = acc1 + a[a1 + off + w] * wv; }
					if (r2) { acc2 = acc2 + a[a2 + off + w] * wv; }
					if (r3) { acc3 = acc3 + a[a3 + off + w] * wv; }
				}
			}
			if (r0) { c[row0 * d.n + col] = acc0.x + acc0.y + acc0.z + acc0.w; }
			if (r1) { c[(row0 + 1u) * d.n + col] = acc1.x + acc1.y + acc1.z + acc1.w; }
			if (r2) { c[(row0 + 2u) * d.n + col] = acc2.x + acc2.y + acc2.z + acc2.w; }
			if (r3) { c[(row0 + 3u) * d.n + col] = acc3.x + acc3.y + acc3.z + acc3.w; }
		}`,matmul_t_q8_shared:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		var<workgroup> As: array<f32, 512>;   // [16 k][32 lignes]
		var<workgroup> Ws: array<f32, 1024>;  // [16 k][64 colonnes]
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 32u;
			let col0 = wid.x * 64u;
			let aRow = tid >> 3u; let aK = (tid & 7u) * 2u;
			let aGRow = row0 + aRow;
			let wCol = tid >> 2u; let wK = (tid & 3u) * 4u;
			let wGCol = col0 + wCol;
			let tr = (tid >> 4u) * 2u; let tc = (tid & 15u) * 4u;
			var acc0 = 0.0; var acc1 = 0.0; var acc2 = 0.0; var acc3 = 0.0;
			var acc4 = 0.0; var acc5 = 0.0; var acc6 = 0.0; var acc7 = 0.0;
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				let aOk = aGRow < m;
				As[aK * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK], aOk && (kk + aK) < k);
				As[(aK + 1u) * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK + 1u], aOk && (kk + aK + 1u) < k);
				var v0 = 0.0; var v1 = 0.0; var v2 = 0.0; var v3 = 0.0;
				if (wGCol < n && (kk + wK) < k) {
					let idx = wGCol * k + kk + wK;
					let word = codes[idx >> 2u];
					let si = wGCol * (k / 32u) + ((kk + wK) / 32u);
					let sw = sc[si >> 1u];
					let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
					v0 = f32(i32(word << 24u) >> 24u) * s;
					v1 = f32(i32(word << 16u) >> 24u) * s;
					v2 = f32(i32(word << 8u) >> 24u) * s;
					v3 = f32(i32(word) >> 24u) * s;
				}
				Ws[wK * 64u + wCol] = v0;
				Ws[(wK + 1u) * 64u + wCol] = v1;
				Ws[(wK + 2u) * 64u + wCol] = v2;
				Ws[(wK + 3u) * 64u + wCol] = v3;
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let ab = i * 32u + tr; let wb = i * 64u + tc;
					let av0 = As[ab]; let av1 = As[ab + 1u];
					let wv0 = Ws[wb]; let wv1 = Ws[wb + 1u]; let wv2 = Ws[wb + 2u]; let wv3 = Ws[wb + 3u];
					acc0 = acc0 + av0 * wv0; acc1 = acc1 + av0 * wv1; acc2 = acc2 + av0 * wv2; acc3 = acc3 + av0 * wv3;
					acc4 = acc4 + av1 * wv0; acc5 = acc5 + av1 * wv1; acc6 = acc6 + av1 * wv2; acc7 = acc7 + av1 * wv3;
				}
				workgroupBarrier();
			}
			let gr0 = row0 + tr; let gr1 = gr0 + 1u; let gc = col0 + tc;
			if (gr0 < m) {
				if (gc < n) { c[gr0 * n + gc] = acc0; }
				if (gc + 1u < n) { c[gr0 * n + gc + 1u] = acc1; }
				if (gc + 2u < n) { c[gr0 * n + gc + 2u] = acc2; }
				if (gc + 3u < n) { c[gr0 * n + gc + 3u] = acc3; }
			}
			if (gr1 < m) {
				if (gc < n) { c[gr1 * n + gc] = acc4; }
				if (gc + 1u < n) { c[gr1 * n + gc + 1u] = acc5; }
				if (gc + 2u < n) { c[gr1 * n + gc + 2u] = acc6; }
				if (gc + 3u < n) { c[gr1 * n + gc + 3u] = acc7; }
			}
		}`,matmul_t_q4_shared:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		var<workgroup> As: array<f32, 512>;
		var<workgroup> Ws: array<f32, 1024>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 32u;
			let col0 = wid.x * 64u;
			let aRow = tid >> 3u; let aK = (tid & 7u) * 2u;
			let aGRow = row0 + aRow;
			let wCol = tid >> 2u; let wK = (tid & 3u) * 4u;
			let wGCol = col0 + wCol;
			let tr = (tid >> 4u) * 2u; let tc = (tid & 15u) * 4u;
			var acc0 = 0.0; var acc1 = 0.0; var acc2 = 0.0; var acc3 = 0.0;
			var acc4 = 0.0; var acc5 = 0.0; var acc6 = 0.0; var acc7 = 0.0;
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				let aOk = aGRow < m;
				As[aK * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK], aOk && (kk + aK) < k);
				As[(aK + 1u) * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK + 1u], aOk && (kk + aK + 1u) < k);
				var v0 = 0.0; var v1 = 0.0; var v2 = 0.0; var v3 = 0.0;
				if (wGCol < n && (kk + wK) < k) {
					let idx = wGCol * k + kk + wK;
					let word = nib[idx >> 3u];
					let sh = (idx & 7u) * 4u;
					let si = wGCol * (k / 32u) + ((kk + wK) / 32u);
					let sw = sc[si >> 1u]; let s = f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
					let mw = mn[si >> 1u]; let mnv = f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u));
					v0 = f32((word >> sh) & 0xFu) * s + mnv;
					v1 = f32((word >> (sh + 4u)) & 0xFu) * s + mnv;
					v2 = f32((word >> (sh + 8u)) & 0xFu) * s + mnv;
					v3 = f32((word >> (sh + 12u)) & 0xFu) * s + mnv;
				}
				Ws[wK * 64u + wCol] = v0;
				Ws[(wK + 1u) * 64u + wCol] = v1;
				Ws[(wK + 2u) * 64u + wCol] = v2;
				Ws[(wK + 3u) * 64u + wCol] = v3;
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let ab = i * 32u + tr; let wb = i * 64u + tc;
					let av0 = As[ab]; let av1 = As[ab + 1u];
					let wv0 = Ws[wb]; let wv1 = Ws[wb + 1u]; let wv2 = Ws[wb + 2u]; let wv3 = Ws[wb + 3u];
					acc0 = acc0 + av0 * wv0; acc1 = acc1 + av0 * wv1; acc2 = acc2 + av0 * wv2; acc3 = acc3 + av0 * wv3;
					acc4 = acc4 + av1 * wv0; acc5 = acc5 + av1 * wv1; acc6 = acc6 + av1 * wv2; acc7 = acc7 + av1 * wv3;
				}
				workgroupBarrier();
			}
			let gr0 = row0 + tr; let gr1 = gr0 + 1u; let gc = col0 + tc;
			if (gr0 < m) {
				if (gc < n) { c[gr0 * n + gc] = acc0; }
				if (gc + 1u < n) { c[gr0 * n + gc + 1u] = acc1; }
				if (gc + 2u < n) { c[gr0 * n + gc + 2u] = acc2; }
				if (gc + 3u < n) { c[gr0 * n + gc + 3u] = acc3; }
			}
			if (gr1 < m) {
				if (gc < n) { c[gr1 * n + gc] = acc4; }
				if (gc + 1u < n) { c[gr1 * n + gc + 1u] = acc5; }
				if (gc + 2u < n) { c[gr1 * n + gc + 2u] = acc6; }
				if (gc + 3u < n) { c[gr1 * n + gc + 3u] = acc7; }
			}
		}`,matmul_t_q8_shared2:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> c: array<f32>;
		var<workgroup> Asv: array<vec4<f32>, 256>;  // [16 k][16 groupes de 4 lignes]
		var<workgroup> Wsv: array<vec4<f32>, 512>;  // [16 k][32 groupes de 4 colonnes]
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn q8x4(word: u32, s: f32) -> vec4<f32> {
			return vec4<f32>(
				f32(i32(word << 24u) >> 24u),
				f32(i32(word << 16u) >> 24u),
				f32(i32(word << 8u) >> 24u),
				f32(i32(word) >> 24u)) * s;
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 64u;
			let col0 = wid.x * 128u;
			let nG = k / 32u;
			// Threads 0-127 : W par micro-tuile 4 colonnes \xD7 4 k. Threads 128-255 : A, 2 vec4 chacun.
			let wCG = (tid >> 2u) & 31u; let wKq = tid & 3u;
			let tA = tid - 128u;
			let tr = (tid >> 4u) * 4u; let tc = (tid & 15u) * 8u; // calcul : bloc 4 lignes \xD7 8 colonnes
			var r00 = vec4<f32>(0.0); var r01 = vec4<f32>(0.0);
			var r10 = vec4<f32>(0.0); var r11 = vec4<f32>(0.0);
			var r20 = vec4<f32>(0.0); var r21 = vec4<f32>(0.0);
			var r30 = vec4<f32>(0.0); var r31 = vec4<f32>(0.0);
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				if (tid < 128u) {
					let kp = kk + wKq * 4u;
					let cBase = col0 + wCG * 4u;
					var v0 = vec4<f32>(0.0); var v1 = vec4<f32>(0.0); var v2 = vec4<f32>(0.0); var v3 = vec4<f32>(0.0);
					if (kp < k) {
						let gOff = kp / 32u;
						if (cBase < n) { let idx = cBase * k + kp; let si = cBase * nG + gOff; let sw = sc[si >> 1u]; v0 = q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 1u < n) { let idx = (cBase + 1u) * k + kp; let si = (cBase + 1u) * nG + gOff; let sw = sc[si >> 1u]; v1 = q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 2u < n) { let idx = (cBase + 2u) * k + kp; let si = (cBase + 2u) * nG + gOff; let sw = sc[si >> 1u]; v2 = q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 3u < n) { let idx = (cBase + 3u) * k + kp; let si = (cBase + 3u) * nG + gOff; let sw = sc[si >> 1u]; v3 = q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u))); }
					}
					// Transposition 4\xD74 en registres : composantes STATIQUES uniquement (cf. le\xE7on Metal).
					let wb = (wKq * 4u) * 32u + wCG;
					Wsv[wb] = vec4<f32>(v0.x, v1.x, v2.x, v3.x);
					Wsv[wb + 32u] = vec4<f32>(v0.y, v1.y, v2.y, v3.y);
					Wsv[wb + 64u] = vec4<f32>(v0.z, v1.z, v2.z, v3.z);
					Wsv[wb + 96u] = vec4<f32>(v0.w, v1.w, v2.w, v3.w);
				} else {
					for (var p = 0u; p < 2u; p = p + 1u) {
						let slot = tA * 2u + p;
						let aK = slot >> 4u; let aRG = slot & 15u;
						let kp = kk + aK;
						let ar = row0 + aRG * 4u;
						var av = vec4<f32>(0.0);
						if (kp < k) {
							if (ar < m) { av.x = a[ar * k + kp]; }
							if (ar + 1u < m) { av.y = a[(ar + 1u) * k + kp]; }
							if (ar + 2u < m) { av.z = a[(ar + 2u) * k + kp]; }
							if (ar + 3u < m) { av.w = a[(ar + 3u) * k + kp]; }
						}
						Asv[aK * 16u + aRG] = av;
					}
				}
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let avc = Asv[i * 16u + (tr >> 2u)];
					let wb2 = i * 32u + (tc >> 2u);
					let wv0 = Wsv[wb2]; let wv1 = Wsv[wb2 + 1u];
					r00 = fma(vec4<f32>(avc.x), wv0, r00); r01 = fma(vec4<f32>(avc.x), wv1, r01);
					r10 = fma(vec4<f32>(avc.y), wv0, r10); r11 = fma(vec4<f32>(avc.y), wv1, r11);
					r20 = fma(vec4<f32>(avc.z), wv0, r20); r21 = fma(vec4<f32>(avc.z), wv1, r21);
					r30 = fma(vec4<f32>(avc.w), wv0, r30); r31 = fma(vec4<f32>(avc.w), wv1, r31);
				}
				workgroupBarrier();
			}
			let gr = row0 + tr;
			let gc = col0 + tc;
			if (gr < m) {
				if (gc < n) { c[gr * n + gc] = r00.x; }
				if (gc + 1u < n) { c[gr * n + gc + 1u] = r00.y; }
				if (gc + 2u < n) { c[gr * n + gc + 2u] = r00.z; }
				if (gc + 3u < n) { c[gr * n + gc + 3u] = r00.w; }
				if (gc + 4u < n) { c[gr * n + gc + 4u] = r01.x; }
				if (gc + 5u < n) { c[gr * n + gc + 5u] = r01.y; }
				if (gc + 6u < n) { c[gr * n + gc + 6u] = r01.z; }
				if (gc + 7u < n) { c[gr * n + gc + 7u] = r01.w; }
			}
			if (gr + 1u < m) {
				if (gc < n) { c[(gr + 1u) * n + gc] = r10.x; }
				if (gc + 1u < n) { c[(gr + 1u) * n + gc + 1u] = r10.y; }
				if (gc + 2u < n) { c[(gr + 1u) * n + gc + 2u] = r10.z; }
				if (gc + 3u < n) { c[(gr + 1u) * n + gc + 3u] = r10.w; }
				if (gc + 4u < n) { c[(gr + 1u) * n + gc + 4u] = r11.x; }
				if (gc + 5u < n) { c[(gr + 1u) * n + gc + 5u] = r11.y; }
				if (gc + 6u < n) { c[(gr + 1u) * n + gc + 6u] = r11.z; }
				if (gc + 7u < n) { c[(gr + 1u) * n + gc + 7u] = r11.w; }
			}
			if (gr + 2u < m) {
				if (gc < n) { c[(gr + 2u) * n + gc] = r20.x; }
				if (gc + 1u < n) { c[(gr + 2u) * n + gc + 1u] = r20.y; }
				if (gc + 2u < n) { c[(gr + 2u) * n + gc + 2u] = r20.z; }
				if (gc + 3u < n) { c[(gr + 2u) * n + gc + 3u] = r20.w; }
				if (gc + 4u < n) { c[(gr + 2u) * n + gc + 4u] = r21.x; }
				if (gc + 5u < n) { c[(gr + 2u) * n + gc + 5u] = r21.y; }
				if (gc + 6u < n) { c[(gr + 2u) * n + gc + 6u] = r21.z; }
				if (gc + 7u < n) { c[(gr + 2u) * n + gc + 7u] = r21.w; }
			}
			if (gr + 3u < m) {
				if (gc < n) { c[(gr + 3u) * n + gc] = r30.x; }
				if (gc + 1u < n) { c[(gr + 3u) * n + gc + 1u] = r30.y; }
				if (gc + 2u < n) { c[(gr + 3u) * n + gc + 2u] = r30.z; }
				if (gc + 3u < n) { c[(gr + 3u) * n + gc + 3u] = r30.w; }
				if (gc + 4u < n) { c[(gr + 3u) * n + gc + 4u] = r31.x; }
				if (gc + 5u < n) { c[(gr + 3u) * n + gc + 5u] = r31.y; }
				if (gc + 6u < n) { c[(gr + 3u) * n + gc + 6u] = r31.z; }
				if (gc + 7u < n) { c[(gr + 3u) * n + gc + 7u] = r31.w; }
			}
		}`,matmul_t_q4_shared2:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> c: array<f32>;
		var<workgroup> Asv: array<vec4<f32>, 256>;
		var<workgroup> Wsv: array<vec4<f32>, 512>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn q4x4(word: u32, sh: u32, s: f32, mnv: f32) -> vec4<f32> {
			return vec4<f32>(
				f32((word >> sh) & 0xFu),
				f32((word >> (sh + 4u)) & 0xFu),
				f32((word >> (sh + 8u)) & 0xFu),
				f32((word >> (sh + 12u)) & 0xFu)) * s + vec4<f32>(mnv);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 64u;
			let col0 = wid.x * 128u;
			let nG = k / 32u;
			let wCG = (tid >> 2u) & 31u; let wKq = tid & 3u;
			let tA = tid - 128u;
			let tr = (tid >> 4u) * 4u; let tc = (tid & 15u) * 8u;
			var r00 = vec4<f32>(0.0); var r01 = vec4<f32>(0.0);
			var r10 = vec4<f32>(0.0); var r11 = vec4<f32>(0.0);
			var r20 = vec4<f32>(0.0); var r21 = vec4<f32>(0.0);
			var r30 = vec4<f32>(0.0); var r31 = vec4<f32>(0.0);
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				if (tid < 128u) {
					let kp = kk + wKq * 4u;
					let cBase = col0 + wCG * 4u;
					var v0 = vec4<f32>(0.0); var v1 = vec4<f32>(0.0); var v2 = vec4<f32>(0.0); var v3 = vec4<f32>(0.0);
					if (kp < k) {
						let gOff = kp / 32u;
						if (cBase < n) { let idx = cBase * k + kp; let si = cBase * nG + gOff; let sw = sc[si >> 1u]; let mw = mn[si >> 1u]; v0 = q4x4(nib[idx >> 3u], (idx & 7u) * 4u, f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)), f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 1u < n) { let idx = (cBase + 1u) * k + kp; let si = (cBase + 1u) * nG + gOff; let sw = sc[si >> 1u]; let mw = mn[si >> 1u]; v1 = q4x4(nib[idx >> 3u], (idx & 7u) * 4u, f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)), f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 2u < n) { let idx = (cBase + 2u) * k + kp; let si = (cBase + 2u) * nG + gOff; let sw = sc[si >> 1u]; let mw = mn[si >> 1u]; v2 = q4x4(nib[idx >> 3u], (idx & 7u) * 4u, f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)), f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u))); }
						if (cBase + 3u < n) { let idx = (cBase + 3u) * k + kp; let si = (cBase + 3u) * nG + gOff; let sw = sc[si >> 1u]; let mw = mn[si >> 1u]; v3 = q4x4(nib[idx >> 3u], (idx & 7u) * 4u, f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)), f16d(select(mw & 0xFFFFu, mw >> 16u, (si & 1u) == 1u))); }
					}
					let wb = (wKq * 4u) * 32u + wCG;
					Wsv[wb] = vec4<f32>(v0.x, v1.x, v2.x, v3.x);
					Wsv[wb + 32u] = vec4<f32>(v0.y, v1.y, v2.y, v3.y);
					Wsv[wb + 64u] = vec4<f32>(v0.z, v1.z, v2.z, v3.z);
					Wsv[wb + 96u] = vec4<f32>(v0.w, v1.w, v2.w, v3.w);
				} else {
					for (var p = 0u; p < 2u; p = p + 1u) {
						let slot = tA * 2u + p;
						let aK = slot >> 4u; let aRG = slot & 15u;
						let kp = kk + aK;
						let ar = row0 + aRG * 4u;
						var av = vec4<f32>(0.0);
						if (kp < k) {
							if (ar < m) { av.x = a[ar * k + kp]; }
							if (ar + 1u < m) { av.y = a[(ar + 1u) * k + kp]; }
							if (ar + 2u < m) { av.z = a[(ar + 2u) * k + kp]; }
							if (ar + 3u < m) { av.w = a[(ar + 3u) * k + kp]; }
						}
						Asv[aK * 16u + aRG] = av;
					}
				}
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let avc = Asv[i * 16u + (tr >> 2u)];
					let wb2 = i * 32u + (tc >> 2u);
					let wv0 = Wsv[wb2]; let wv1 = Wsv[wb2 + 1u];
					r00 = fma(vec4<f32>(avc.x), wv0, r00); r01 = fma(vec4<f32>(avc.x), wv1, r01);
					r10 = fma(vec4<f32>(avc.y), wv0, r10); r11 = fma(vec4<f32>(avc.y), wv1, r11);
					r20 = fma(vec4<f32>(avc.z), wv0, r20); r21 = fma(vec4<f32>(avc.z), wv1, r21);
					r30 = fma(vec4<f32>(avc.w), wv0, r30); r31 = fma(vec4<f32>(avc.w), wv1, r31);
				}
				workgroupBarrier();
			}
			let gr = row0 + tr;
			let gc = col0 + tc;
			if (gr < m) {
				if (gc < n) { c[gr * n + gc] = r00.x; }
				if (gc + 1u < n) { c[gr * n + gc + 1u] = r00.y; }
				if (gc + 2u < n) { c[gr * n + gc + 2u] = r00.z; }
				if (gc + 3u < n) { c[gr * n + gc + 3u] = r00.w; }
				if (gc + 4u < n) { c[gr * n + gc + 4u] = r01.x; }
				if (gc + 5u < n) { c[gr * n + gc + 5u] = r01.y; }
				if (gc + 6u < n) { c[gr * n + gc + 6u] = r01.z; }
				if (gc + 7u < n) { c[gr * n + gc + 7u] = r01.w; }
			}
			if (gr + 1u < m) {
				if (gc < n) { c[(gr + 1u) * n + gc] = r10.x; }
				if (gc + 1u < n) { c[(gr + 1u) * n + gc + 1u] = r10.y; }
				if (gc + 2u < n) { c[(gr + 1u) * n + gc + 2u] = r10.z; }
				if (gc + 3u < n) { c[(gr + 1u) * n + gc + 3u] = r10.w; }
				if (gc + 4u < n) { c[(gr + 1u) * n + gc + 4u] = r11.x; }
				if (gc + 5u < n) { c[(gr + 1u) * n + gc + 5u] = r11.y; }
				if (gc + 6u < n) { c[(gr + 1u) * n + gc + 6u] = r11.z; }
				if (gc + 7u < n) { c[(gr + 1u) * n + gc + 7u] = r11.w; }
			}
			if (gr + 2u < m) {
				if (gc < n) { c[(gr + 2u) * n + gc] = r20.x; }
				if (gc + 1u < n) { c[(gr + 2u) * n + gc + 1u] = r20.y; }
				if (gc + 2u < n) { c[(gr + 2u) * n + gc + 2u] = r20.z; }
				if (gc + 3u < n) { c[(gr + 2u) * n + gc + 3u] = r20.w; }
				if (gc + 4u < n) { c[(gr + 2u) * n + gc + 4u] = r21.x; }
				if (gc + 5u < n) { c[(gr + 2u) * n + gc + 5u] = r21.y; }
				if (gc + 6u < n) { c[(gr + 2u) * n + gc + 6u] = r21.z; }
				if (gc + 7u < n) { c[(gr + 2u) * n + gc + 7u] = r21.w; }
			}
			if (gr + 3u < m) {
				if (gc < n) { c[(gr + 3u) * n + gc] = r30.x; }
				if (gc + 1u < n) { c[(gr + 3u) * n + gc + 1u] = r30.y; }
				if (gc + 2u < n) { c[(gr + 3u) * n + gc + 2u] = r30.z; }
				if (gc + 3u < n) { c[(gr + 3u) * n + gc + 3u] = r30.w; }
				if (gc + 4u < n) { c[(gr + 3u) * n + gc + 4u] = r31.x; }
				if (gc + 5u < n) { c[(gr + 3u) * n + gc + 5u] = r31.y; }
				if (gc + 6u < n) { c[(gr + 3u) * n + gc + 6u] = r31.z; }
				if (gc + 7u < n) { c[(gr + 3u) * n + gc + 7u] = r31.w; }
			}
		}`,matmul_t_f16w_shared:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> As: array<f32, 512>;   // [16 k][32 lignes]
		var<workgroup> Ws: array<f32, 1024>;  // [16 k][64 colonnes]
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 32u;
			let col0 = wid.x * 64u;
			// Chargement de A : 512 \xE9l\xE9ments / 256 threads = 2 chacun. Un thread prend 2 k CONTIGUS
			// d'une ligne, et 8 threads cons\xE9cutifs couvrent les 16 k de la ligne \u2192 lecture globale
			// contigu\xEB (64 octets par groupe de 8).
			let aRow = tid >> 3u;         // 0..31 (ligne locale)
			let aK = (tid & 7u) * 2u;     // 0,2,\u2026,14
			let aGRow = row0 + aRow;
			// Chargement de W : 1024 \xE9l\xE9ments / 256 threads = 4 chacun, soit 4 k contigus (= 2 mots u32)
			// d'une colonne ; 4 threads cons\xE9cutifs couvrent les 16 k (32 octets contigus).
			let wCol = tid >> 2u;         // 0..63 (colonne locale)
			let wK = (tid & 3u) * 4u;     // 0,4,8,12
			let wGCol = col0 + wCol;
			// Le thread calcule 2 lignes \xD7 4 colonnes de la tuile.
			let tr = (tid >> 4u) * 2u;    // 0,2,\u2026,30
			let tc = (tid & 15u) * 4u;    // 0,4,\u2026,60
			var acc0 = 0.0; var acc1 = 0.0; var acc2 = 0.0; var acc3 = 0.0;
			var acc4 = 0.0; var acc5 = 0.0; var acc6 = 0.0; var acc7 = 0.0;
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				let aOk = aGRow < m;
				let a0ok = aOk && (kk + aK) < k;
				let a1ok = aOk && (kk + aK + 1u) < k;
				As[aK * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK], a0ok);
				As[(aK + 1u) * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK + 1u], a1ok);
				// 4 poids = 2 mots u32. k % 4 == 0 et wK multiple de 4 \u2192 le groupe de 4 est ENTIER
				// dedans ou ENTIER dehors : un seul garde suffit.
				var p0 = vec2<f32>(0.0); var p1 = vec2<f32>(0.0);
				if (wGCol < n && (kk + wK) < k) {
					let word = (wGCol * k + kk + wK) >> 1u;
					p0 = unpack2x16float(w[word]);
					p1 = unpack2x16float(w[word + 1u]);
				}
				Ws[wK * 64u + wCol] = p0.x;
				Ws[(wK + 1u) * 64u + wCol] = p0.y;
				Ws[(wK + 2u) * 64u + wCol] = p1.x;
				Ws[(wK + 3u) * 64u + wCol] = p1.y;
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let ab = i * 32u + tr; let wb = i * 64u + tc;
					let av0 = As[ab]; let av1 = As[ab + 1u];
					let wv0 = Ws[wb]; let wv1 = Ws[wb + 1u]; let wv2 = Ws[wb + 2u]; let wv3 = Ws[wb + 3u];
					acc0 = acc0 + av0 * wv0; acc1 = acc1 + av0 * wv1; acc2 = acc2 + av0 * wv2; acc3 = acc3 + av0 * wv3;
					acc4 = acc4 + av1 * wv0; acc5 = acc5 + av1 * wv1; acc6 = acc6 + av1 * wv2; acc7 = acc7 + av1 * wv3;
				}
				workgroupBarrier();
			}
			let gr0 = row0 + tr; let gr1 = gr0 + 1u; let gc = col0 + tc;
			if (gr0 < m) {
				if (gc < n) { c[gr0 * n + gc] = acc0; }
				if (gc + 1u < n) { c[gr0 * n + gc + 1u] = acc1; }
				if (gc + 2u < n) { c[gr0 * n + gc + 2u] = acc2; }
				if (gc + 3u < n) { c[gr0 * n + gc + 3u] = acc3; }
			}
			if (gr1 < m) {
				if (gc < n) { c[gr1 * n + gc] = acc4; }
				if (gc + 1u < n) { c[gr1 * n + gc + 1u] = acc5; }
				if (gc + 2u < n) { c[gr1 * n + gc + 2u] = acc6; }
				if (gc + 3u < n) { c[gr1 * n + gc + 3u] = acc7; }
			}
		}`,matmul_t_pq2_shared:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> As: array<f32, 512>;   // [16 k][32 lignes]
		var<workgroup> Ws: array<f32, 1024>;  // [16 k][64 colonnes]
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 32u;
			let col0 = wid.x * 64u;
			let aRow = tid >> 3u; let aK = (tid & 7u) * 2u;
			let aGRow = row0 + aRow;
			let wCol = tid >> 2u; let wK = (tid & 3u) * 4u;
			let wGCol = col0 + wCol;
			let rowBase = wGCol * (k / 128u) * 34u;
			let tr = (tid >> 4u) * 2u; let tc = (tid & 15u) * 4u;
			var acc0 = 0.0; var acc1 = 0.0; var acc2 = 0.0; var acc3 = 0.0;
			var acc4 = 0.0; var acc5 = 0.0; var acc6 = 0.0; var acc7 = 0.0;
			let nTiles = k / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				let aOk = aGRow < m;
				As[aK * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK], aOk);
				As[(aK + 1u) * 32u + aRow] = select(0.0, a[aGRow * k + kk + aK + 1u], aOk);
				var v0 = 0.0; var v1 = 0.0; var v2 = 0.0; var v3 = 0.0;
				if (wGCol < n) {
					let e = kk + wK;
					let base = rowBase + (e >> 7u) * 34u;
					let dw = q[base >> 2u];
					let s = f16d(select(dw & 0xFFFFu, dw >> 16u, (base & 2u) != 0u));
					let p = base + 2u + ((e & 127u) >> 2u);
					let x = (q[p >> 2u] >> ((p & 3u) * 8u)) & 0xFFu;
					v0 = (f32(x & 3u) - 1.0) * s;
					v1 = (f32((x >> 2u) & 3u) - 1.0) * s;
					v2 = (f32((x >> 4u) & 3u) - 1.0) * s;
					v3 = (f32((x >> 6u) & 3u) - 1.0) * s;
				}
				Ws[wK * 64u + wCol] = v0;
				Ws[(wK + 1u) * 64u + wCol] = v1;
				Ws[(wK + 2u) * 64u + wCol] = v2;
				Ws[(wK + 3u) * 64u + wCol] = v3;
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let ab = i * 32u + tr; let wb = i * 64u + tc;
					let av0 = As[ab]; let av1 = As[ab + 1u];
					let wv0 = Ws[wb]; let wv1 = Ws[wb + 1u]; let wv2 = Ws[wb + 2u]; let wv3 = Ws[wb + 3u];
					acc0 = acc0 + av0 * wv0; acc1 = acc1 + av0 * wv1; acc2 = acc2 + av0 * wv2; acc3 = acc3 + av0 * wv3;
					acc4 = acc4 + av1 * wv0; acc5 = acc5 + av1 * wv1; acc6 = acc6 + av1 * wv2; acc7 = acc7 + av1 * wv3;
				}
				workgroupBarrier();
			}
			let gr0 = row0 + tr; let gr1 = gr0 + 1u; let gc = col0 + tc;
			if (gr0 < m) {
				if (gc < n) { c[gr0 * n + gc] = acc0; }
				if (gc + 1u < n) { c[gr0 * n + gc + 1u] = acc1; }
				if (gc + 2u < n) { c[gr0 * n + gc + 2u] = acc2; }
				if (gc + 3u < n) { c[gr0 * n + gc + 3u] = acc3; }
			}
			if (gr1 < m) {
				if (gc < n) { c[gr1 * n + gc] = acc4; }
				if (gc + 1u < n) { c[gr1 * n + gc + 1u] = acc5; }
				if (gc + 2u < n) { c[gr1 * n + gc + 2u] = acc6; }
				if (gc + 3u < n) { c[gr1 * n + gc + 3u] = acc7; }
			}
		}`,matmul_t_pq2_shared2:`
		struct Dims { m: u32, k: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<f32>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		var<workgroup> Asv: array<vec4<f32>, 256>;  // [16 k][16 groupes de 4 lignes]
		var<workgroup> Wsv: array<vec4<f32>, 512>;  // [16 k][32 groupes de 4 colonnes]
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		// 4 poids contigus (kp multiple de 4) de la ligne col : UN octet de codes + le d du bloc.
		fn pq2x4(col: u32, kp: u32) -> vec4<f32> {
			let base = col * (d.k / 128u) * 34u + (kp >> 7u) * 34u;
			let dw = q[base >> 2u];
			let s = f16d(select(dw & 0xFFFFu, dw >> 16u, (base & 2u) != 0u));
			let p = base + 2u + ((kp & 127u) >> 2u);
			let x = (q[p >> 2u] >> ((p & 3u) * 8u)) & 0xFFu;
			return (vec4<f32>(f32(x & 3u), f32((x >> 2u) & 3u), f32((x >> 4u) & 3u), f32((x >> 6u) & 3u)) - vec4<f32>(1.0)) * s;
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = d.m; let k = d.k; let n = d.n;
			let row0 = wid.y * 64u;
			let col0 = wid.x * 128u;
			// Threads 0-127 : W par micro-tuile 4 colonnes \xD7 4 k. Threads 128-255 : A, 2 vec4 chacun.
			let wCG = (tid >> 2u) & 31u; let wKq = tid & 3u;
			let tA = tid - 128u;
			let tr = (tid >> 4u) * 4u; let tc = (tid & 15u) * 8u; // calcul : bloc 4 lignes \xD7 8 colonnes
			var r00 = vec4<f32>(0.0); var r01 = vec4<f32>(0.0);
			var r10 = vec4<f32>(0.0); var r11 = vec4<f32>(0.0);
			var r20 = vec4<f32>(0.0); var r21 = vec4<f32>(0.0);
			var r30 = vec4<f32>(0.0); var r31 = vec4<f32>(0.0);
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				if (tid < 128u) {
					let kp = kk + wKq * 4u;
					let cBase = col0 + wCG * 4u;
					var v0 = vec4<f32>(0.0); var v1 = vec4<f32>(0.0); var v2 = vec4<f32>(0.0); var v3 = vec4<f32>(0.0);
					if (kp < k) {
						if (cBase < n) { v0 = pq2x4(cBase, kp); }
						if (cBase + 1u < n) { v1 = pq2x4(cBase + 1u, kp); }
						if (cBase + 2u < n) { v2 = pq2x4(cBase + 2u, kp); }
						if (cBase + 3u < n) { v3 = pq2x4(cBase + 3u, kp); }
					}
					// Transposition 4\xD74 en registres : composantes STATIQUES uniquement (cf. le\xE7on Metal).
					let wb = (wKq * 4u) * 32u + wCG;
					Wsv[wb] = vec4<f32>(v0.x, v1.x, v2.x, v3.x);
					Wsv[wb + 32u] = vec4<f32>(v0.y, v1.y, v2.y, v3.y);
					Wsv[wb + 64u] = vec4<f32>(v0.z, v1.z, v2.z, v3.z);
					Wsv[wb + 96u] = vec4<f32>(v0.w, v1.w, v2.w, v3.w);
				} else {
					for (var p = 0u; p < 2u; p = p + 1u) {
						let slot = tA * 2u + p;
						let aK = slot >> 4u; let aRG = slot & 15u;
						let kp = kk + aK;
						let ar = row0 + aRG * 4u;
						var av = vec4<f32>(0.0);
						if (kp < k) {
							if (ar < m) { av.x = a[ar * k + kp]; }
							if (ar + 1u < m) { av.y = a[(ar + 1u) * k + kp]; }
							if (ar + 2u < m) { av.z = a[(ar + 2u) * k + kp]; }
							if (ar + 3u < m) { av.w = a[(ar + 3u) * k + kp]; }
						}
						Asv[aK * 16u + aRG] = av;
					}
				}
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let avc = Asv[i * 16u + (tr >> 2u)];
					let wb2 = i * 32u + (tc >> 2u);
					let wv0 = Wsv[wb2]; let wv1 = Wsv[wb2 + 1u];
					r00 = fma(vec4<f32>(avc.x), wv0, r00); r01 = fma(vec4<f32>(avc.x), wv1, r01);
					r10 = fma(vec4<f32>(avc.y), wv0, r10); r11 = fma(vec4<f32>(avc.y), wv1, r11);
					r20 = fma(vec4<f32>(avc.z), wv0, r20); r21 = fma(vec4<f32>(avc.z), wv1, r21);
					r30 = fma(vec4<f32>(avc.w), wv0, r30); r31 = fma(vec4<f32>(avc.w), wv1, r31);
				}
				workgroupBarrier();
			}
			let gr = row0 + tr;
			let gc = col0 + tc;
			if (gr < m) {
				if (gc < n) { c[gr * n + gc] = r00.x; }
				if (gc + 1u < n) { c[gr * n + gc + 1u] = r00.y; }
				if (gc + 2u < n) { c[gr * n + gc + 2u] = r00.z; }
				if (gc + 3u < n) { c[gr * n + gc + 3u] = r00.w; }
				if (gc + 4u < n) { c[gr * n + gc + 4u] = r01.x; }
				if (gc + 5u < n) { c[gr * n + gc + 5u] = r01.y; }
				if (gc + 6u < n) { c[gr * n + gc + 6u] = r01.z; }
				if (gc + 7u < n) { c[gr * n + gc + 7u] = r01.w; }
			}
			if (gr + 1u < m) {
				if (gc < n) { c[(gr + 1u) * n + gc] = r10.x; }
				if (gc + 1u < n) { c[(gr + 1u) * n + gc + 1u] = r10.y; }
				if (gc + 2u < n) { c[(gr + 1u) * n + gc + 2u] = r10.z; }
				if (gc + 3u < n) { c[(gr + 1u) * n + gc + 3u] = r10.w; }
				if (gc + 4u < n) { c[(gr + 1u) * n + gc + 4u] = r11.x; }
				if (gc + 5u < n) { c[(gr + 1u) * n + gc + 5u] = r11.y; }
				if (gc + 6u < n) { c[(gr + 1u) * n + gc + 6u] = r11.z; }
				if (gc + 7u < n) { c[(gr + 1u) * n + gc + 7u] = r11.w; }
			}
			if (gr + 2u < m) {
				if (gc < n) { c[(gr + 2u) * n + gc] = r20.x; }
				if (gc + 1u < n) { c[(gr + 2u) * n + gc + 1u] = r20.y; }
				if (gc + 2u < n) { c[(gr + 2u) * n + gc + 2u] = r20.z; }
				if (gc + 3u < n) { c[(gr + 2u) * n + gc + 3u] = r20.w; }
				if (gc + 4u < n) { c[(gr + 2u) * n + gc + 4u] = r21.x; }
				if (gc + 5u < n) { c[(gr + 2u) * n + gc + 5u] = r21.y; }
				if (gc + 6u < n) { c[(gr + 2u) * n + gc + 6u] = r21.z; }
				if (gc + 7u < n) { c[(gr + 2u) * n + gc + 7u] = r21.w; }
			}
			if (gr + 3u < m) {
				if (gc < n) { c[(gr + 3u) * n + gc] = r30.x; }
				if (gc + 1u < n) { c[(gr + 3u) * n + gc + 1u] = r30.y; }
				if (gc + 2u < n) { c[(gr + 3u) * n + gc + 2u] = r30.z; }
				if (gc + 3u < n) { c[(gr + 3u) * n + gc + 3u] = r30.w; }
				if (gc + 4u < n) { c[(gr + 3u) * n + gc + 4u] = r31.x; }
				if (gc + 5u < n) { c[(gr + 3u) * n + gc + 5u] = r31.y; }
				if (gc + 6u < n) { c[(gr + 3u) * n + gc + 6u] = r31.z; }
				if (gc + 7u < n) { c[(gr + 3u) * n + gc + 7u] = r31.w; }
			}
		}`}});function Co(r,n,t){let e=[...Array(n).keys()],a=[...Array(t).keys()],s=n*t,i=s+1,u=r==="q4k",o=r==="q4",c=o?`@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read_write> y: array<f32>;`:u?`@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		fn byteAt(base: u32, k: u32) -> u32 { return (q[base + (k >> 2u)] >> ((k & 3u) * 8u)) & 0xFFu; }`:`@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read_write> y: array<f32>;`,l=a.map(f=>o?`
				let si${f} = cc${f} * nSub + g;
				let s${f} = unpack2x16float(sc[si${f} >> 1u])[si${f} & 1u];
				let m${f} = vec4<f32>(unpack2x16float(mn[si${f} >> 1u])[si${f} & 1u]);
				let w${f} = cc${f} * (d.k / 8u) + g * 4u;`:u?`
				let b${f} = (cc${f} * nSb + sb) * 36u;
				var sc${f}: u32; var mn${f}: u32;
				if (j8 < 4u) { sc${f} = byteAt(b${f}, 4u + j8) & 63u; mn${f} = byteAt(b${f}, 8u + j8) & 63u; }
				else { sc${f} = (byteAt(b${f}, 8u + j8) & 0xFu) | ((byteAt(b${f}, j8) >> 6u) << 4u); mn${f} = (byteAt(b${f}, 8u + j8) >> 4u) | ((byteAt(b${f}, 4u + j8) >> 6u) << 4u); }
				let dm${f} = unpack2x16float(q[b${f}]);
				let dd${f} = dm${f}.x * f32(sc${f}); let mm${f} = vec4<f32>(dm${f}.y * f32(mn${f}));
				let w${f} = b${f} + 4u + (j8 >> 1u) * 8u;`:`
				let si${f} = cc${f} * nSub + g;
				let s${f} = unpack2x16float(sc[si${f} >> 1u])[si${f} & 1u];
				let w${f} = cc${f} * kv + g * 8u;`).join(""),d=a.map(f=>`
					{
						${o?`let word = nib[w${f} + (w >> 1u)] >> ((w & 1u) * 16u);
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 4u) & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 12u) & 0xFu)) * s${f} + m${f};`:u?`let word = q[w${f} + w] >> sh;
						let v = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu)) * dd${f} - mm${f};`:`let word = codes[w${f} + w];
						let v = vec4<f32>(f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u), f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u)) * s${f};`}
						${e.map(p=>`a${p}_${f} = a${p}_${f} + dot(x${p}, v);`).join(" ")}
					}`).join("");return`
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		${c}
		var<workgroup> part: array<f32, ${64*i}>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let tid = lid.x;
			let col0 = (wid.y * d.stride + wid.x) * ${t}u;
			let kv = d.k / 4u; let nSub = d.k / 32u;${u?" let nSb = d.k / 256u;":""}
			${a.map(f=>`let cc${f} = min(col0 + ${f}u, d.n - 1u);`).join(" ")}
			${e.map(f=>a.map(p=>`var a${f}_${p} = 0.0;`).join(" ")).join(`
			`)}
			for (var g = tid; g < nSub; g = g + 64u) {${u?`
				let j8 = g & 7u; let sb = g >> 3u; let sh = (j8 & 1u) * 4u;`:""}${l}
				let aBase = g * 8u;
				for (var w = 0u; w < 8u; w = w + 1u) {
					let o = aBase + w;
					${e.map(f=>`let x${f} = a[${f}u * kv + o];`).join(" ")}${d}
				}
			}
			${e.map(f=>a.map(p=>`part[tid * ${i}u + ${f*t+p}u] = a${f}_${p};`).join(" ")).join(`
			`)}
			workgroupBarrier();
			if (tid < ${s}u) {
				var acc = 0.0;
				for (var i = 0u; i < 64u; i = i + 1u) { acc = acc + part[i * ${i}u + tid]; }
				let col = col0 + tid % ${t}u;
				if (col < d.n) { y[(tid / ${t}u) * d.n + col] = acc; }
			}
		}`}function Ro(r,n){let t=[...Array(r).keys()],e=[...Array(n).keys()],a=r*n,s=a+1,i=64/a,u=[0,1,2,3],o=l=>`vec4<u32>(${[0,1,2,3].map(d=>`0x${(3*2**(8*d+2*l)).toString(16)}u`).join(", ")})`,c=l=>`vec4<f32>(${[0,1,2,3].map(d=>(2**-(8*d+2*l)).toExponential()).join(", ")})`;return`
		struct Dims { m: u32, k: u32, n: u32, stride: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> a: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> q: array<u32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		var<workgroup> part: array<f32, ${64*s}>;
		fn word2(b: u32) -> u32 {
			let i = b >> 2u;
			if ((b & 3u) == 0u) { return q[i]; }
			return (q[i] >> 16u) | (q[i + 1u] << 16u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let tid = lid.x;
			let col0 = (wid.y * d.stride + wid.x) * ${n}u;
			let kv = d.k / 4u; let nU = d.k / 16u; let rowBytes = (d.k / 128u) * 34u;
			${e.map(l=>`let rb${l} = min(col0 + ${l}u, d.n - 1u) * rowBytes;`).join(" ")}
			${t.map(l=>e.map(d=>`var a${l}_${d} = 0.0;`).join(" ")).join(`
			`)}
			for (var u = tid; u < nU; u = u + 64u) {
				let o = u * 4u;
				${t.map(l=>`let x${l}_0 = a[${l}u * kv + o]; let x${l}_1 = a[${l}u * kv + o + 1u]; let x${l}_2 = a[${l}u * kv + o + 2u]; let x${l}_3 = a[${l}u * kv + o + 3u];
				let sa${l} = dot(x${l}_0 + x${l}_1 + x${l}_2 + x${l}_3, vec4<f32>(1.0));
				${u.map(d=>`let k${l}_${d} = vec4<f32>(x${l}_0[${d}], x${l}_1[${d}], x${l}_2[${d}], x${l}_3[${d}]) * ${c(d)};`).join(" ")}`).join(`
				`)}
				let ub = (u >> 3u) * 34u; let uw = 2u + (u & 7u) * 4u;
				${e.map(l=>`{
					let base = rb${l} + ub;
					let dv = unpack2x16float(q[base >> 2u]);
					let dh = select(dv.x, dv.y, (base & 2u) != 0u);
					let w = vec4<u32>(word2(base + uw));
					${u.map(d=>`let f${d} = vec4<f32>(w & ${o(d)});`).join(" ")}
					${t.map(d=>`a${d}_${l} = a${d}_${l} + dh * (dot(f0, k${d}_0) + dot(f1, k${d}_1) + dot(f2, k${d}_2) + dot(f3, k${d}_3) - sa${d});`).join(`
					`)}
				}`).join(`
				`)}
			}
			${t.map(l=>e.map(d=>`part[tid * ${s}u + ${l*n+d}u] = a${l}_${d};`).join(" ")).join(`
			`)}
			workgroupBarrier();
			{
				let oi = tid / ${i}u; let seg = tid % ${i}u;
				var s = 0.0;
				for (var i = 0u; i < ${a}u; i = i + 1u) { s = s + part[(seg * ${a}u + i) * ${s}u + oi]; }
				workgroupBarrier();
				part[oi * ${i}u + seg] = s;
			}
			workgroupBarrier();
			if (tid < ${a}u) {
				var acc = 0.0;
				for (var i = 0u; i < ${i}u; i = i + 1u) { acc = acc + part[tid * ${i}u + i]; }
				let col = col0 + tid % ${n}u;
				if (col < d.n) { y[(tid / ${n}u) * d.n + col] = acc; }
			}
		}`}function fa(r){let n=/^matmul_t_pq2_rt(\d+)x(\d+)$/.exec(r);if(n){let s=Number(n[1]),i=Number(n[2]);return s<1||i<1||s*i>32||64%(s*i)!==0?null:Ro(s,i)}let t=/^matmul_t_(q8|q4k|q4)_rt(\d+)x(\d+)$/.exec(r);if(!t)return null;let e=Number(t[2]),a=Number(t[3]);return e<1||e>nr||a<1||e*a>32?null:Co(t[1],e,a)}var la,nr,ar,gt,it,zr,Ir,Vr,ir=V(()=>{"use strict";la={matmul_t_q4_vec:`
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
				// Chaque thread prend un groupe de 32 \xE9l\xE9ments sur 64 (foul\xE9e = taille du workgroup).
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
			// R\xE9duction en arbre (flux uniforme : la barriere est hors de toute condition sur col).
			for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
				if (tid < stride) { part[tid] = part[tid] + part[tid + stride]; }
				workgroupBarrier();
			}
			if (tid == 0u && col < d.n) { c[col] = part[0]; }
		}`,matmul_t_q8_vec:`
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
		}`,matmul_t_q8_vec2:`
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
		}`,matmul_t_q4k_vec2:`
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
		}`,matmul_t_q8_vecm:`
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
			// R\xE9duction : les 32 voies de CHAQUE colonne, lignes < m seulement.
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
		}`,matmul_t_q4_vecm:`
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
			// R\xE9duction : les 32 voies de CHAQUE colonne, lignes < m seulement.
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
		}`,matmul_t_q4k_vecm:`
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
			// R\xE9duction : les 32 voies de CHAQUE colonne, lignes < m seulement.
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
		}`,matmul_t_q4k_vec:`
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
		}`,matmul_t_pq2_vec:`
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
		}`,matmul_t_pq2_vec2:`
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
		}`,matmul_t_q6k_vec:`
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
		}`},nr=16,ar=r=>r<=8?4:2,gt=(r,n,t=ar(n))=>`matmul_t_${r}_rt${n}x${t}`,it=8;zr=8,Ir=4,Vr=(r,n)=>`matmul_t_pq2_rt${r}x${n}`});var da,pa=V(()=>{"use strict";da={attention:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		// Score = dot\xB7scale, optionally tanh-softcapped (Gemma2): c\xB7tanh(s/c). softcap<=0 disables.
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let idx = gid.x;
			if (idx >= p.nTokens * p.nHeads) { return; }
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads); // grouped-query: map q-head \u2192 kv-head
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			// Sliding window (Gemma 3, Mistral\u2026) : la requ\xEAte ne voit que les p.window derni\xE8res
			// positions, elle comprise. p.window == 0 \u2192 attention causale pleine, inchang\xE9e.
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			var m = -3.0e38;
			for (var j = jStart; j <= last; j = j + 1u) {
				let kB = (j * p.nKvHeads + kvh) * hd;
				var dot = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				m = max(m, score(dot));
			}
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = 0.0; }
			var denom = 0.0;
			for (var j = jStart; j <= last; j = j + 1u) {
				let kB = (j * p.nKvHeads + kvh) * hd;
				var dot = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				let w = exp(score(dot) - m);
				denom = denom + w;
				let vB = (j * p.nKvHeads + kvh) * hd;
				for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = o[qBase + d] + w * v[vB + d]; }
			}
			let inv = 1.0 / denom;
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = o[qBase + d] * inv; }
		}`,attention_prefill:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 512>;  // 4 requ\xEAtes \xD7 pas fixe 128 (headDim \u2264 128)
		var<workgroup> sc: array<f32, 256>;  // poids exp de la tuile : 4 rang\xE9es \xD7 64 positions
		var<workgroup> red: array<f32, 256>; // scratch de r\xE9duction \u2014 les 4 rang\xE9es r\xE9duites ENSEMBLE
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		// La position j est-elle visible par la rang\xE9e r de la tuile d\xE9marrant \xE0 t0 ? Les 4 requ\xEAtes
		// d'une tuile n'ont NI la m\xEAme borne causale NI la m\xEAme fen\xEAtre glissante \u2014 d'o\xF9 un masque
		// par rang\xE9e et non par tuile. (j + window < last + 1 : forme sans soustraction, u32 oblige.)
		fn visible(r: u32, t0: u32, j: u32) -> bool {
			let t = t0 + r;
			if (t >= p.nTokens) { return false; }
			let last = p.pastLen + t;
			if (j > last) { return false; }
			if (p.window > 0u && last + 1u > p.window && j + p.window < last + 1u) { return false; }
			return true;
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let lane = lid.x;
			// t\xEAte en dimension RAPIDE : les workgroups voisins partagent la tuile de requ\xEAtes et,
			// en GQA, la m\xEAme t\xEAte KV (ratio 7 sur Qwen 0.5B) \u2014 K/V restent chauds en L2.
			let tile = wid.x / p.nHeads;
			let h = wid.x % p.nHeads;
			let t0 = tile * 4u;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads); // grouped-query: map q-head \u2192 kv-head
			let d0 = lane;
			let d1 = lane + 64u;
			// Les 4 requ\xEAtes en m\xE9moire partag\xE9e : lues une fois, relues \xE0 CHAQUE position K balay\xE9e.
			for (var r = 0u; r < 4u; r = r + 1u) {
				var g0 = 0.0;
				var g1 = 0.0;
				if (t0 + r < p.nTokens) {
					let qBase = ((t0 + r) * p.nHeads + h) * hd;
					if (d0 < hd) { g0 = q[qBase + d0]; }
					if (d1 < hd) { g1 = q[qBase + d1]; }
				}
				if (d0 < hd) { qs[r * 128u + d0] = g0; }
				if (d1 < hd) { qs[r * 128u + d1] = g1; }
			}
			workgroupBarrier();
			// Bornes du balayage de la TUILE : la derni\xE8re rang\xE9e valide fixe la fin, la rang\xE9e 0 \u2014
			// dont la fen\xEAtre glissante d\xE9marre au plus t\xF4t \u2014 fixe le d\xE9but.
			let lastMax = p.pastLen + min(t0 + 3u, p.nTokens - 1u);
			let last0 = p.pastLen + t0;
			var jStart = 0u;
			if (p.window > 0u && last0 + 1u > p.window) { jStart = last0 + 1u - p.window; }
			var m0 = -3.0e38; var m1 = -3.0e38; var m2 = -3.0e38; var m3 = -3.0e38;
			var n0 = 0.0; var n1 = 0.0; var n2 = 0.0; var n3 = 0.0;
			var a00 = 0.0; var a01 = 0.0; var a02 = 0.0; var a03 = 0.0;
			var a10 = 0.0; var a11 = 0.0; var a12 = 0.0; var a13 = 0.0;
			let vStride = p.nKvHeads * hd;
			let nChunks = (lastMax - jStart + 64u) / 64u; // \u2308(lastMax-jStart+1)/64\u2309 \u2014 \u2265 1
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = jStart + c * 64u + lane;
				// UNE position K par lane, QUATRE produits scalaires : k[kB+d] traverse la m\xE9moire
				// une seule fois et sert aux 4 rang\xE9es. Le gain du kernel est dans ces 4 lignes.
				var p0 = 0.0; var p1 = 0.0; var p2 = 0.0; var p3 = 0.0;
				if (j <= lastMax) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					for (var d = 0u; d < hd; d = d + 1u) {
						let kd = k[kB + d];
						p0 = p0 + qs[d] * kd;
						p1 = p1 + qs[128u + d] * kd;
						p2 = p2 + qs[256u + d] * kd;
						p3 = p3 + qs[384u + d] * kd;
					}
				}
				let w0 = visible(0u, t0, j); let w1 = visible(1u, t0, j);
				let w2 = visible(2u, t0, j); let w3 = visible(3u, t0, j);
				var s0 = -3.0e38; if (w0) { s0 = score(p0); }
				var s1 = -3.0e38; if (w1) { s1 = score(p1); }
				var s2 = -3.0e38; if (w2) { s2 = score(p2); }
				var s3 = -3.0e38; if (w3) { s3 = score(p3); }
				// Les 4 rang\xE9es r\xE9duites dans le M\xCAME arbre : 6 barri\xE8res pour 4 softmax, pas 24.
				red[lane] = s0; red[64u + lane] = s1; red[128u + lane] = s2; red[192u + lane] = s3;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) {
						red[lane] = max(red[lane], red[lane + off]);
						red[64u + lane] = max(red[64u + lane], red[64u + lane + off]);
						red[128u + lane] = max(red[128u + lane], red[128u + lane + off]);
						red[192u + lane] = max(red[192u + lane], red[192u + lane + off]);
					}
					workgroupBarrier();
				}
				let x0 = max(m0, red[0]); let x1 = max(m1, red[64u]);
				let x2 = max(m2, red[128u]); let x3 = max(m3, red[192u]);
				workgroupBarrier(); // red[*] lu par toutes les lanes avant r\xE9\xE9criture
				// Le masque force e = 0 : sans lui, une rang\xE9e dont TOUTE la tuile est masqu\xE9e ferait
				// exp(-3e38 \u2212 (\u22123e38)) = exp(0) = 1, un poids fant\xF4me inject\xE9 dans la somme.
				var e0 = 0.0; if (w0) { e0 = exp(s0 - x0); }
				var e1 = 0.0; if (w1) { e1 = exp(s1 - x1); }
				var e2 = 0.0; if (w2) { e2 = exp(s2 - x2); }
				var e3 = 0.0; if (w3) { e3 = exp(s3 - x3); }
				sc[lane] = e0; sc[64u + lane] = e1; sc[128u + lane] = e2; sc[192u + lane] = e3;
				red[lane] = e0; red[64u + lane] = e1; red[128u + lane] = e2; red[192u + lane] = e3;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) {
						red[lane] = red[lane] + red[lane + off];
						red[64u + lane] = red[64u + lane] + red[64u + lane + off];
						red[128u + lane] = red[128u + lane] + red[128u + lane + off];
						red[192u + lane] = red[192u + lane] + red[192u + lane + off];
					}
					workgroupBarrier();
				}
				// alpha : m initial -3e38 \u2192 exp(0)=1 sur un accumulateur nul, ou exp(-inf)=0 d\xE8s que
				// le max devient fini \u2014 \xE9crase l'\xE9tat vide sans jamais produire de NaN.
				let b0 = exp(m0 - x0); let b1 = exp(m1 - x1);
				let b2 = exp(m2 - x2); let b3 = exp(m3 - x3);
				n0 = n0 * b0 + red[0]; n1 = n1 * b1 + red[64u];
				n2 = n2 * b2 + red[128u]; n3 = n3 * b3 + red[192u];
				m0 = x0; m1 = x1; m2 = x2; m3 = x3;
				// Accumulation V, r\xE9partie par dimension : v[\u2026+d] lu UNE fois par lane et vers\xE9 dans
				// les 4 rang\xE9es. nValid borne la tuile sur lastMax ; le masque PAR RANG\xC9E est d\xE9j\xE0
				// dans sc (poids nul), donc rien \xE0 re-tester ici.
				let nValid = min(64u, lastMax + 1u - jStart - c * 64u);
				let vRow0 = ((jStart + c * 64u) * p.nKvHeads + kvh) * hd;
				if (d0 < hd) {
					var y0 = a00 * b0; var y1 = a01 * b1; var y2 = a02 * b2; var y3 = a03 * b3;
					for (var i = 0u; i < nValid; i = i + 1u) {
						let vv = v[vRow0 + i * vStride + d0];
						y0 = y0 + sc[i] * vv;
						y1 = y1 + sc[64u + i] * vv;
						y2 = y2 + sc[128u + i] * vv;
						y3 = y3 + sc[192u + i] * vv;
					}
					a00 = y0; a01 = y1; a02 = y2; a03 = y3;
				}
				if (d1 < hd) {
					var y0 = a10 * b0; var y1 = a11 * b1; var y2 = a12 * b2; var y3 = a13 * b3;
					for (var i = 0u; i < nValid; i = i + 1u) {
						let vv = v[vRow0 + i * vStride + d1];
						y0 = y0 + sc[i] * vv;
						y1 = y1 + sc[64u + i] * vv;
						y2 = y2 + sc[128u + i] * vv;
						y3 = y3 + sc[192u + i] * vv;
					}
					a10 = y0; a11 = y1; a12 = y2; a13 = y3;
				}
				workgroupBarrier(); // sc/red r\xE9utilis\xE9s \xE0 la tuile suivante
			}
			// Une rang\xE9e \xE9crite par requ\xEAte R\xC9ELLE : la derni\xE8re tuile en compte moins de 4, et une
			// rang\xE9e hors nTokens a n = 0 (donc a/n = NaN) \u2014 elle ne doit jamais atteindre o.
			let oB = (t0 * p.nHeads + h) * hd;
			let oStride = p.nHeads * hd;
			if (d0 < hd) {
				if (t0 < p.nTokens) { o[oB + d0] = a00 / n0; }
				if (t0 + 1u < p.nTokens) { o[oB + oStride + d0] = a01 / n1; }
				if (t0 + 2u < p.nTokens) { o[oB + 2u * oStride + d0] = a02 / n2; }
				if (t0 + 3u < p.nTokens) { o[oB + 3u * oStride + d0] = a03 / n3; }
			}
			if (d1 < hd) {
				if (t0 < p.nTokens) { o[oB + d1] = a10 / n0; }
				if (t0 + 1u < p.nTokens) { o[oB + oStride + d1] = a11 / n1; }
				if (t0 + 2u < p.nTokens) { o[oB + 2u * oStride + d1] = a12 / n2; }
				if (t0 + 3u < p.nTokens) { o[oB + 3u * oStride + d1] = a13 / n3; }
			}
		}`,attention_full:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let idx = gid.x;
			if (idx >= p.nTokens * p.nHeads) { return; }
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			var m = -3.0e38;
			for (var j = 0u; j < p.kvLen; j = j + 1u) {
				let kB = (j * p.nKvHeads + kvh) * hd;
				var dot = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				m = max(m, score(dot));
			}
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = 0.0; }
			var denom = 0.0;
			for (var j = 0u; j < p.kvLen; j = j + 1u) {
				let kB = (j * p.nKvHeads + kvh) * hd;
				var dot = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				let w = exp(score(dot) - m);
				denom = denom + w;
				let vB = (j * p.nKvHeads + kvh) * hd;
				for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = o[qBase + d] + w * v[vB + d]; }
			}
			let inv = 1.0 / denom;
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = o[qBase + d] * inv; }
		}`,attention_flash64:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<vec4<f32>>;
		@group(0) @binding(2) var<storage, read> k: array<vec4<f32>>;
		@group(0) @binding(3) var<storage, read> v: array<vec4<f32>>;
		@group(0) @binding(4) var<storage, read_write> o: array<vec4<f32>>;
		var<workgroup> Ks: array<vec4<f32>, 512>; // 32 cl\xE9s \xD7 16 vec4
		var<workgroup> Vs: array<vec4<f32>, 512>;
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let h = wid.y;
			let t = wid.x * 64u + lid.x;
			let live = t < p.nTokens;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (min(t, p.nTokens - 1u) * p.nHeads + h) * 16u;
			// q et l'accumulateur en 16 vec4 CHACUN, index\xE9s STATIQUEMENT (d\xE9roulage g\xE9n\xE9r\xE9) : un tableau local
			// index\xE9 dynamiquement part en m\xE9moire locale sur Metal \u2014 la v1 plafonnait \xE0 ~330 GFLOP/s.
${Array.from({length:16},(r,n)=>`			let q${n} = q[qBase + ${n}u]; var a${n} = vec4<f32>(0.0);`).join(`
`)}
			var m = -3.0e38; var l = 0.0;
			let nTiles = (p.kvLen + 31u) / 32u;
			for (var tile = 0u; tile < nTiles; tile = tile + 1u) {
				let j0 = tile * 32u;
				for (var r = 0u; r < 8u; r = r + 1u) {
					let i = lid.x + r * 64u;
					let jj = i >> 4u; let c = i & 15u;
					let src = (min(j0 + jj, p.kvLen - 1u) * p.nKvHeads + kvh) * 16u + c;
					Ks[i] = k[src]; Vs[i] = v[src];
				}
				workgroupBarrier();
				if (live) {
					let nj = min(32u, p.kvLen - j0);
					for (var jj = 0u; jj < nj; jj = jj + 1u) {
						let kb = jj * 16u;
						let d = ${Array.from({length:16},(r,n)=>`dot(q${n}, Ks[kb + ${n}u])`).join(" + ")};
						let sc = score(d);
						let mNew = max(m, sc);
						let corr = exp(m - mNew);
						let pw = exp(sc - mNew);
						l = l * corr + pw;
${Array.from({length:16},(r,n)=>`						a${n} = fma(vec4<f32>(pw), Vs[kb + ${n}u], a${n} * corr);`).join(`
`)}
						m = mNew;
					}
				}
				workgroupBarrier();
			}
			if (live) {
				let inv = 1.0 / l;
				let oBase = (t * p.nHeads + h) * 16u;
${Array.from({length:16},(r,n)=>`				o[oBase + ${n}u] = a${n} * inv;`).join(`
`)}
			}
		}`,attention_full_wg:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 192>;  // la query de cette t\xEAte (headDim \u2264 192)
		var<workgroup> sc: array<f32, 64>;   // poids exp de la tuile
		var<workgroup> red: array<f32, 64>;  // scratch de r\xE9duction (max puis somme)
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			let d0 = lane;
			let d1 = lane + 64u;
			let d2 = lane + 128u;
			if (d0 < hd) { qs[d0] = q[qBase + d0]; }
			if (d1 < hd) { qs[d1] = q[qBase + d1]; }
			if (d2 < hd) { qs[d2] = q[qBase + d2]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var acc0 = 0.0;
			var acc1 = 0.0;
			var acc2 = 0.0;
			let nChunks = (p.kvLen + 63u) / 64u; // \u2308kvLen/64\u2309 (kvLen \u2265 1)
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = c * 64u + lane;
				var s = -3.0e38;
				if (j < p.kvLen) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					var dot = 0.0;
					for (var d = 0u; d < hd; d = d + 1u) { dot = dot + qs[d] * k[kB + d]; }
					s = score(dot);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier(); // red[0] lu par toutes les lanes avant r\xE9\xE9criture
				let e = select(0.0, exp(s - newM), j < p.kvLen);
				sc[lane] = e;
				red[lane] = e;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM); // m initial -3e38 \u2192 alpha 0 : \xE9crase l'\xE9tat vide, jamais NaN
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, p.kvLen - c * 64u);
				let vRow0 = (c * 64u * p.nKvHeads + kvh) * hd;
				let vStride = p.nKvHeads * hd;
				if (d0 < hd) {
					var a0 = acc0 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a0 = a0 + sc[i] * v[vRow0 + i * vStride + d0]; }
					acc0 = a0;
				}
				if (d1 < hd) {
					var a1 = acc1 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a1 = a1 + sc[i] * v[vRow0 + i * vStride + d1]; }
					acc1 = a1;
				}
				if (d2 < hd) {
					var a2 = acc2 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a2 = a2 + sc[i] * v[vRow0 + i * vStride + d2]; }
					acc2 = a2;
				}
				workgroupBarrier(); // sc/red r\xE9utilis\xE9s \xE0 la tuile suivante
			}
			let inv = 1.0 / denom;
			if (d0 < hd) { o[qBase + d0] = acc0 * inv; }
			if (d1 < hd) { o[qBase + d1] = acc1 * inv; }
			if (d2 < hd) { o[qBase + d2] = acc2 * inv; }
		}`,quantize_kv:`
		struct QP { rows: u32, nKvHeads: u32, headDim: u32, rowOffset: u32 };
		@group(0) @binding(0) var<uniform> p: QP;
		@group(0) @binding(1) var<storage, read> src: array<f32>;
		@group(0) @binding(2) var<storage, read_write> codes: array<u32>;
		@group(0) @binding(3) var<storage, read_write> scales: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.rows * p.nKvHeads) { return; }
			let row = idx / p.nKvHeads;
			let head = idx % p.nKvHeads;
			let hd = p.headDim;
			let kvDim = p.nKvHeads * hd;
			let srcBase = row * kvDim + head * hd;
			var amax = 0.0;
			for (var d = 0u; d < hd; d = d + 1u) { amax = max(amax, abs(src[srcBase + d])); }
			let scale = select(amax / 127.0, 1e-8, amax == 0.0);
			let dstRow = p.rowOffset + row;
			scales[dstRow * p.nKvHeads + head] = scale;
			let wordBase = (dstRow * kvDim + head * hd) / 4u;
			let inv = 1.0 / scale;
			let words = hd / 4u;
			for (var w = 0u; w < words; w = w + 1u) {
				var word = 0u;
				for (var b = 0u; b < 4u; b = b + 1u) {
					var qd = i32(round(src[srcBase + w * 4u + b] * inv));
					qd = clamp(qd, -127, 127);
					word = word | ((u32(qd) & 0xFFu) << (b * 8u));
				}
				codes[wordBase + w] = word;
			}
		}`,attention_q8kv:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> kc: array<u32>;
		@group(0) @binding(3) var<storage, read> ks: array<f32>;
		@group(0) @binding(4) var<storage, read> vc: array<u32>;
		@group(0) @binding(5) var<storage, read> vs: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		fn sbyte(word: u32, b: u32) -> f32 { return f32(i32(word << ((3u - b) * 8u)) >> 24u); }
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let idx = gid.x;
			if (idx >= p.nTokens * p.nHeads) { return; }
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let kvDim = p.nKvHeads * hd;
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			// Sliding window (Gemma 3, Mistral\u2026) : la requ\xEAte ne voit que les p.window derni\xE8res
			// positions, elle comprise. p.window == 0 \u2192 attention causale pleine, inchang\xE9e.
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			var m = -3.0e38;
			for (var j = jStart; j <= last; j = j + 1u) {
				let eb = j * kvDim + kvh * hd;
				var raw = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { let e = eb + d; raw = raw + q[qBase + d] * sbyte(kc[e >> 2u], e & 3u); }
				m = max(m, score(raw * ks[j * p.nKvHeads + kvh]));
			}
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = 0.0; }
			var denom = 0.0;
			for (var j = jStart; j <= last; j = j + 1u) {
				let eb = j * kvDim + kvh * hd;
				var raw = 0.0;
				for (var d = 0u; d < hd; d = d + 1u) { let e = eb + d; raw = raw + q[qBase + d] * sbyte(kc[e >> 2u], e & 3u); }
				let w = exp(score(raw * ks[j * p.nKvHeads + kvh]) - m);
				denom = denom + w;
				let vsc = vs[j * p.nKvHeads + kvh];
				for (var d = 0u; d < hd; d = d + 1u) { let e = eb + d; o[qBase + d] = o[qBase + d] + w * vsc * sbyte(vc[e >> 2u], e & 3u); }
			}
			let inv = 1.0 / denom;
			for (var d = 0u; d < hd; d = d + 1u) { o[qBase + d] = o[qBase + d] * inv; }
		}`,attention_decode:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 128>;  // la query de cette t\xEAte (headDim \u2264 128)
		var<workgroup> sc: array<f32, 64>;   // scores de la tuile \u2192 poids exp
		var<workgroup> red: array<f32, 64>;  // scratch de r\xE9duction (max puis somme)
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t; // uniforme dans le workgroup (t l'est)
			// Sliding window (Gemma 3, Mistral\u2026) : la requ\xEAte ne voit que les p.window derni\xE8res
			// positions, elle comprise. p.window == 0 \u2192 attention causale pleine, inchang\xE9e.
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			// Accumulation V en DEUX SCALAIRES par lane (d0 = lane, d1 = lane+64 ; headDim \u2264 128
			// garanti au dispatch) \u2014 pas de tableau priv\xE9 index\xE9 dynamiquement, motif connu pour
			// spiller ou miscompiler sur les drivers mobiles (Adreno/Mali).
			let d0 = lane;
			let d1 = lane + 64u;
			if (d0 < hd) { qs[d0] = q[qBase + d0]; }
			if (d1 < hd) { qs[d1] = q[qBase + d1]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var acc0 = 0.0;
			var acc1 = 0.0;
			let nChunks = (last - jStart + 64u) / 64u; // \u2308(last-jStart+1)/64\u2309 \u2014 \u2265 1, la tuile 0 contient j=jStart
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = jStart + c * 64u + lane;
				var s = -3.0e38;
				if (j <= last) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					var dot = 0.0;
					for (var d = 0u; d < hd; d = d + 1u) { dot = dot + qs[d] * k[kB + d]; }
					s = score(dot);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier(); // red[0] lu par toutes les lanes avant r\xE9\xE9criture
				let e = select(0.0, exp(s - newM), j <= last);
				sc[lane] = e;
				red[lane] = e;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM); // m initial -3e38 \u2192 alpha 0 : \xE9crase l'\xE9tat vide, jamais NaN
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, last + 1u - jStart - c * 64u);
				let vRow0 = ((jStart + c * 64u) * p.nKvHeads + kvh) * hd;
				let vStride = p.nKvHeads * hd;
				if (d0 < hd) {
					var a0 = acc0 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a0 = a0 + sc[i] * v[vRow0 + i * vStride + d0]; }
					acc0 = a0;
				}
				if (d1 < hd) {
					var a1 = acc1 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a1 = a1 + sc[i] * v[vRow0 + i * vStride + d1]; }
					acc1 = a1;
				}
				workgroupBarrier(); // sc/red r\xE9utilis\xE9s \xE0 la tuile suivante
			}
			let inv = 1.0 / denom;
			if (d0 < hd) { o[qBase + d0] = acc0 * inv; }
			if (d1 < hd) { o[qBase + d1] = acc1 * inv; }
		}`,attention_wide:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 512>;
		var<workgroup> sc: array<f32, 64>;
		var<workgroup> red: array<f32, 64>;
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			for (var d = lane; d < hd; d = d + 64u) { qs[d] = q[qBase + d]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
			var a4 = 0.0; var a5 = 0.0; var a6 = 0.0; var a7 = 0.0;
			let vStride = p.nKvHeads * hd;
			let nChunks = (last - jStart + 64u) / 64u;
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = jStart + c * 64u + lane;
				var s = -3.0e38;
				if (j <= last) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					var qk = 0.0;
					for (var d = 0u; d < hd; d = d + 4u) {
						qk = qk + dot(vec4<f32>(qs[d], qs[d + 1u], qs[d + 2u], qs[d + 3u]), vec4<f32>(k[kB + d], k[kB + d + 1u], k[kB + d + 2u], k[kB + d + 3u]));
					}
					s = score(qk);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier();
				let e = select(0.0, exp(s - newM), j <= last);
				sc[lane] = e;
				red[lane] = e;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM);
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, last + 1u - jStart - c * 64u);
				let vRow0 = ((jStart + c * 64u) * p.nKvHeads + kvh) * hd + lane;
				a0 = a0 * alpha; a1 = a1 * alpha; a2 = a2 * alpha; a3 = a3 * alpha;
				a4 = a4 * alpha; a5 = a5 * alpha; a6 = a6 * alpha; a7 = a7 * alpha;
				for (var i = 0u; i < nValid; i = i + 1u) {
					let w = sc[i];
					let b = vRow0 + i * vStride;
					if (lane < hd) { a0 = a0 + w * v[b]; }
					if (lane + 64u < hd) { a1 = a1 + w * v[b + 64u]; }
					if (lane + 128u < hd) { a2 = a2 + w * v[b + 128u]; }
					if (lane + 192u < hd) { a3 = a3 + w * v[b + 192u]; }
					if (lane + 256u < hd) { a4 = a4 + w * v[b + 256u]; }
					if (lane + 320u < hd) { a5 = a5 + w * v[b + 320u]; }
					if (lane + 384u < hd) { a6 = a6 + w * v[b + 384u]; }
					if (lane + 448u < hd) { a7 = a7 + w * v[b + 448u]; }
				}
				workgroupBarrier();
			}
			let inv = 1.0 / denom;
			if (lane < hd) { o[qBase + lane] = a0 * inv; }
			if (lane + 64u < hd) { o[qBase + lane + 64u] = a1 * inv; }
			if (lane + 128u < hd) { o[qBase + lane + 128u] = a2 * inv; }
			if (lane + 192u < hd) { o[qBase + lane + 192u] = a3 * inv; }
			if (lane + 256u < hd) { o[qBase + lane + 256u] = a4 * inv; }
			if (lane + 320u < hd) { o[qBase + lane + 320u] = a5 * inv; }
			if (lane + 384u < hd) { o[qBase + lane + 384u] = a6 * inv; }
			if (lane + 448u < hd) { o[qBase + lane + 448u] = a7 * inv; }
		}`,attention_decode_q8kv:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> kc: array<u32>;
		@group(0) @binding(3) var<storage, read> ks: array<f32>;
		@group(0) @binding(4) var<storage, read> vc: array<u32>;
		@group(0) @binding(5) var<storage, read> vs: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 128>;
		var<workgroup> sc: array<f32, 64>;
		var<workgroup> red: array<f32, 64>;
		fn sbyte(word: u32, b: u32) -> f32 { return f32(i32(word << ((3u - b) * 8u)) >> 24u); }
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let kvDim = p.nKvHeads * hd;
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			// Sliding window (Gemma 3, Mistral\u2026) : la requ\xEAte ne voit que les p.window derni\xE8res
			// positions, elle comprise. p.window == 0 \u2192 attention causale pleine, inchang\xE9e.
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			let d0 = lane;
			let d1 = lane + 64u;
			if (d0 < hd) { qs[d0] = q[qBase + d0]; }
			if (d1 < hd) { qs[d1] = q[qBase + d1]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var acc0 = 0.0;
			var acc1 = 0.0;
			let nChunks = (last - jStart + 64u) / 64u;
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = jStart + c * 64u + lane;
				var s = -3.0e38;
				if (j <= last) {
					let eb = j * kvDim + kvh * hd;
					var raw = 0.0;
					for (var d = 0u; d < hd; d = d + 1u) { let e = eb + d; raw = raw + qs[d] * sbyte(kc[e >> 2u], e & 3u); }
					s = score(raw * ks[j * p.nKvHeads + kvh]);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier();
				// Poids \xD7 scale de V fusionn\xE9s \xE0 l'\xE9criture : denom veut le poids NU, donc deux tampons.
				// L'index de vs est gard\xE9 par un if (PAS un select : il \xE9value ses deux branches, et
				// j peut d\xE9passer kvLen sur la derni\xE8re tuile \u2014 le\xE7on conv2d tuil\xE9e).
				let e = select(0.0, exp(s - newM), j <= last);
				red[lane] = e;
				var ev = 0.0;
				if (j <= last) { ev = e * vs[j * p.nKvHeads + kvh]; }
				sc[lane] = ev;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM);
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, last + 1u - jStart - c * 64u);
				let vRow0 = (jStart + c * 64u) * kvDim + kvh * hd;
				if (d0 < hd) {
					var a0 = acc0 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { let e2 = vRow0 + i * kvDim + d0; a0 = a0 + sc[i] * sbyte(vc[e2 >> 2u], e2 & 3u); }
					acc0 = a0;
				}
				if (d1 < hd) {
					var a1 = acc1 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { let e2 = vRow0 + i * kvDim + d1; a1 = a1 + sc[i] * sbyte(vc[e2 >> 2u], e2 & 3u); }
					acc1 = a1;
				}
				workgroupBarrier();
			}
			let inv = 1.0 / denom;
			if (d0 < hd) { o[qBase + d0] = acc0 * inv; }
			if (d1 < hd) { o[qBase + d1] = acc1 * inv; }
		}`,attention_prefill_q8kv:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> kc: array<u32>;
		@group(0) @binding(3) var<storage, read> ks: array<f32>;
		@group(0) @binding(4) var<storage, read> vc: array<u32>;
		@group(0) @binding(5) var<storage, read> vs: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		var<workgroup> qs: array<f32, 512>;  // 4 requ\xEAtes \xD7 pas fixe 128 (headDim \u2264 128)
		var<workgroup> sc: array<f32, 256>;  // poids \xD7 scale de V : 4 rang\xE9es \xD7 64 positions
		var<workgroup> red: array<f32, 256>; // scratch de r\xE9duction \u2014 poids NU pour le d\xE9nominateur
		fn sbyte(word: u32, b: u32) -> f32 { return f32(i32(word << ((3u - b) * 8u)) >> 24u); }
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		// Identique \xE0 attention_prefill : causalit\xE9 + fen\xEAtre glissante, PAR RANG\xC9E de la tuile.
		fn visible(r: u32, t0: u32, j: u32) -> bool {
			let t = t0 + r;
			if (t >= p.nTokens) { return false; }
			let last = p.pastLen + t;
			if (j > last) { return false; }
			if (p.window > 0u && last + 1u > p.window && j + p.window < last + 1u) { return false; }
			return true;
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let lane = lid.x;
			let tile = wid.x / p.nHeads;
			let h = wid.x % p.nHeads;
			let t0 = tile * 4u;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let kvDim = p.nKvHeads * hd;
			let d0 = lane;
			let d1 = lane + 64u;
			for (var r = 0u; r < 4u; r = r + 1u) {
				var g0 = 0.0;
				var g1 = 0.0;
				if (t0 + r < p.nTokens) {
					let qBase = ((t0 + r) * p.nHeads + h) * hd;
					if (d0 < hd) { g0 = q[qBase + d0]; }
					if (d1 < hd) { g1 = q[qBase + d1]; }
				}
				if (d0 < hd) { qs[r * 128u + d0] = g0; }
				if (d1 < hd) { qs[r * 128u + d1] = g1; }
			}
			workgroupBarrier();
			let lastMax = p.pastLen + min(t0 + 3u, p.nTokens - 1u);
			let last0 = p.pastLen + t0;
			var jStart = 0u;
			if (p.window > 0u && last0 + 1u > p.window) { jStart = last0 + 1u - p.window; }
			var m0 = -3.0e38; var m1 = -3.0e38; var m2 = -3.0e38; var m3 = -3.0e38;
			var n0 = 0.0; var n1 = 0.0; var n2 = 0.0; var n3 = 0.0;
			var a00 = 0.0; var a01 = 0.0; var a02 = 0.0; var a03 = 0.0;
			var a10 = 0.0; var a11 = 0.0; var a12 = 0.0; var a13 = 0.0;
			let nChunks = (lastMax - jStart + 64u) / 64u;
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = jStart + c * 64u + lane;
				// Un octet de K d\xE9quantifi\xE9 UNE fois, vers\xE9 dans les 4 produits scalaires.
				var p0 = 0.0; var p1 = 0.0; var p2 = 0.0; var p3 = 0.0;
				if (j <= lastMax) {
					let eb = j * kvDim + kvh * hd;
					for (var d = 0u; d < hd; d = d + 1u) {
						let e = eb + d;
						let kd = sbyte(kc[e >> 2u], e & 3u);
						p0 = p0 + qs[d] * kd;
						p1 = p1 + qs[128u + d] * kd;
						p2 = p2 + qs[256u + d] * kd;
						p3 = p3 + qs[384u + d] * kd;
					}
					// Le scale de K factorise hors du produit scalaire : une multiplication, pas hd.
					let kscale = ks[j * p.nKvHeads + kvh];
					p0 = p0 * kscale; p1 = p1 * kscale; p2 = p2 * kscale; p3 = p3 * kscale;
				}
				let w0 = visible(0u, t0, j); let w1 = visible(1u, t0, j);
				let w2 = visible(2u, t0, j); let w3 = visible(3u, t0, j);
				var s0 = -3.0e38; if (w0) { s0 = score(p0); }
				var s1 = -3.0e38; if (w1) { s1 = score(p1); }
				var s2 = -3.0e38; if (w2) { s2 = score(p2); }
				var s3 = -3.0e38; if (w3) { s3 = score(p3); }
				red[lane] = s0; red[64u + lane] = s1; red[128u + lane] = s2; red[192u + lane] = s3;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) {
						red[lane] = max(red[lane], red[lane + off]);
						red[64u + lane] = max(red[64u + lane], red[64u + lane + off]);
						red[128u + lane] = max(red[128u + lane], red[128u + lane + off]);
						red[192u + lane] = max(red[192u + lane], red[192u + lane + off]);
					}
					workgroupBarrier();
				}
				let x0 = max(m0, red[0]); let x1 = max(m1, red[64u]);
				let x2 = max(m2, red[128u]); let x3 = max(m3, red[192u]);
				workgroupBarrier(); // red[*] lu par toutes les lanes avant r\xE9\xE9criture
				var e0 = 0.0; if (w0) { e0 = exp(s0 - x0); }
				var e1 = 0.0; if (w1) { e1 = exp(s1 - x1); }
				var e2 = 0.0; if (w2) { e2 = exp(s2 - x2); }
				var e3 = 0.0; if (w3) { e3 = exp(s3 - x3); }
				red[lane] = e0; red[64u + lane] = e1; red[128u + lane] = e2; red[192u + lane] = e3;
				// Le scale de V fusionn\xE9 DANS le poids : gard\xE9 par un if et NON par un select, qui
				// \xE9valuerait ses deux branches \u2014 or j d\xE9passe kvLen sur la derni\xE8re tuile (le\xE7on conv2d).
				var vsc = 0.0;
				if (j <= lastMax) { vsc = vs[j * p.nKvHeads + kvh]; }
				sc[lane] = e0 * vsc; sc[64u + lane] = e1 * vsc;
				sc[128u + lane] = e2 * vsc; sc[192u + lane] = e3 * vsc;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) {
						red[lane] = red[lane] + red[lane + off];
						red[64u + lane] = red[64u + lane] + red[64u + lane + off];
						red[128u + lane] = red[128u + lane] + red[128u + lane + off];
						red[192u + lane] = red[192u + lane] + red[192u + lane + off];
					}
					workgroupBarrier();
				}
				let b0 = exp(m0 - x0); let b1 = exp(m1 - x1);
				let b2 = exp(m2 - x2); let b3 = exp(m3 - x3);
				n0 = n0 * b0 + red[0]; n1 = n1 * b1 + red[64u];
				n2 = n2 * b2 + red[128u]; n3 = n3 * b3 + red[192u];
				m0 = x0; m1 = x1; m2 = x2; m3 = x3;
				let nValid = min(64u, lastMax + 1u - jStart - c * 64u);
				let vRow0 = (jStart + c * 64u) * kvDim + kvh * hd;
				if (d0 < hd) {
					var y0 = a00 * b0; var y1 = a01 * b1; var y2 = a02 * b2; var y3 = a03 * b3;
					for (var i = 0u; i < nValid; i = i + 1u) {
						let e4 = vRow0 + i * kvDim + d0;
						let vv = sbyte(vc[e4 >> 2u], e4 & 3u);
						y0 = y0 + sc[i] * vv;
						y1 = y1 + sc[64u + i] * vv;
						y2 = y2 + sc[128u + i] * vv;
						y3 = y3 + sc[192u + i] * vv;
					}
					a00 = y0; a01 = y1; a02 = y2; a03 = y3;
				}
				if (d1 < hd) {
					var y0 = a10 * b0; var y1 = a11 * b1; var y2 = a12 * b2; var y3 = a13 * b3;
					for (var i = 0u; i < nValid; i = i + 1u) {
						let e4 = vRow0 + i * kvDim + d1;
						let vv = sbyte(vc[e4 >> 2u], e4 & 3u);
						y0 = y0 + sc[i] * vv;
						y1 = y1 + sc[64u + i] * vv;
						y2 = y2 + sc[128u + i] * vv;
						y3 = y3 + sc[192u + i] * vv;
					}
					a10 = y0; a11 = y1; a12 = y2; a13 = y3;
				}
				workgroupBarrier(); // sc/red r\xE9utilis\xE9s \xE0 la tuile suivante
			}
			let oB = (t0 * p.nHeads + h) * hd;
			let oStride = p.nHeads * hd;
			if (d0 < hd) {
				if (t0 < p.nTokens) { o[oB + d0] = a00 / n0; }
				if (t0 + 1u < p.nTokens) { o[oB + oStride + d0] = a01 / n1; }
				if (t0 + 2u < p.nTokens) { o[oB + 2u * oStride + d0] = a02 / n2; }
				if (t0 + 3u < p.nTokens) { o[oB + 3u * oStride + d0] = a03 / n3; }
			}
			if (d1 < hd) {
				if (t0 < p.nTokens) { o[oB + d1] = a10 / n0; }
				if (t0 + 1u < p.nTokens) { o[oB + oStride + d1] = a11 / n1; }
				if (t0 + 2u < p.nTokens) { o[oB + 2u * oStride + d1] = a12 / n2; }
				if (t0 + 3u < p.nTokens) { o[oB + 3u * oStride + d1] = a13 / n3; }
			}
		}`,attention_decode_split:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32, chunk: u32, nSplits: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> part: array<f32>;
		var<workgroup> qs: array<f32, 128>;
		var<workgroup> sc: array<f32, 64>;
		var<workgroup> red: array<f32, 64>;
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let sp = wid.y;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			let lo = jStart + sp * p.chunk;
			let hi = min(last + 1u, lo + p.chunk); // exclusif ; lo \u2265 hi \u2192 tranche vide
			let d0 = lane;
			let d1 = lane + 64u;
			if (d0 < hd) { qs[d0] = q[qBase + d0]; }
			if (d1 < hd) { qs[d1] = q[qBase + d1]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var acc0 = 0.0;
			var acc1 = 0.0;
			var nChunks = 0u;
			if (hi > lo) { nChunks = (hi - lo + 63u) / 64u; }
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = lo + c * 64u + lane;
				var s = -3.0e38;
				if (j < hi) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					var dot = 0.0;
					for (var d = 0u; d < hd; d = d + 1u) { dot = dot + qs[d] * k[kB + d]; }
					s = score(dot);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier();
				let e = select(0.0, exp(s - newM), j < hi);
				sc[lane] = e;
				red[lane] = e;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM);
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, hi - lo - c * 64u);
				let vRow0 = ((lo + c * 64u) * p.nKvHeads + kvh) * hd;
				let vStride = p.nKvHeads * hd;
				if (d0 < hd) {
					var a0 = acc0 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a0 = a0 + sc[i] * v[vRow0 + i * vStride + d0]; }
					acc0 = a0;
				}
				if (d1 < hd) {
					var a1 = acc1 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { a1 = a1 + sc[i] * v[vRow0 + i * vStride + d1]; }
					acc1 = a1;
				}
				workgroupBarrier();
			}
			let pb = (idx * p.nSplits + sp) * (hd + 2u);
			if (lane == 0u) { part[pb] = m; part[pb + 1u] = denom; }
			if (d0 < hd) { part[pb + 2u + d0] = acc0; }
			if (d1 < hd) { part[pb + 2u + d1] = acc1; }
		}`,attention_decode_q8kv_split:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32, chunk: u32, nSplits: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> kc: array<u32>;
		@group(0) @binding(3) var<storage, read> ks: array<f32>;
		@group(0) @binding(4) var<storage, read> vc: array<u32>;
		@group(0) @binding(5) var<storage, read> vs: array<f32>;
		@group(0) @binding(6) var<storage, read_write> part: array<f32>;
		var<workgroup> qs: array<f32, 128>;
		var<workgroup> sc: array<f32, 64>;
		var<workgroup> red: array<f32, 64>;
		fn sbyte(word: u32, b: u32) -> f32 { return f32(i32(word << ((3u - b) * 8u)) >> 24u); }
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let sp = wid.y;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let kvDim = p.nKvHeads * hd;
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			let lo = jStart + sp * p.chunk;
			let hi = min(last + 1u, lo + p.chunk);
			let d0 = lane;
			let d1 = lane + 64u;
			if (d0 < hd) { qs[d0] = q[qBase + d0]; }
			if (d1 < hd) { qs[d1] = q[qBase + d1]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var acc0 = 0.0;
			var acc1 = 0.0;
			var nChunks = 0u;
			if (hi > lo) { nChunks = (hi - lo + 63u) / 64u; }
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = lo + c * 64u + lane;
				var s = -3.0e38;
				if (j < hi) {
					let eb = j * kvDim + kvh * hd;
					var raw = 0.0;
					for (var d = 0u; d < hd; d = d + 1u) { let e = eb + d; raw = raw + qs[d] * sbyte(kc[e >> 2u], e & 3u); }
					s = score(raw * ks[j * p.nKvHeads + kvh]);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier();
				let e = select(0.0, exp(s - newM), j < hi);
				red[lane] = e;
				var ev = 0.0;
				if (j < hi) { ev = e * vs[j * p.nKvHeads + kvh]; }
				sc[lane] = ev;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM);
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, hi - lo - c * 64u);
				let vRow0 = (lo + c * 64u) * kvDim + kvh * hd;
				if (d0 < hd) {
					var a0 = acc0 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { let e2 = vRow0 + i * kvDim + d0; a0 = a0 + sc[i] * sbyte(vc[e2 >> 2u], e2 & 3u); }
					acc0 = a0;
				}
				if (d1 < hd) {
					var a1 = acc1 * alpha;
					for (var i = 0u; i < nValid; i = i + 1u) { let e2 = vRow0 + i * kvDim + d1; a1 = a1 + sc[i] * sbyte(vc[e2 >> 2u], e2 & 3u); }
					acc1 = a1;
				}
				workgroupBarrier();
			}
			let pb = (idx * p.nSplits + sp) * (hd + 2u);
			if (lane == 0u) { part[pb] = m; part[pb + 1u] = denom; }
			if (d0 < hd) { part[pb + 2u + d0] = acc0; }
			if (d1 < hd) { part[pb + 2u + d1] = acc1; }
		}`,attention_wide_split:`
		struct AP { nTokens: u32, nHeads: u32, nKvHeads: u32, headDim: u32, kvLen: u32, pastLen: u32, scale: f32, softcap: f32, window: u32, chunk: u32, nSplits: u32 };
		@group(0) @binding(0) var<uniform> p: AP;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> part: array<f32>;
		var<workgroup> qs: array<f32, 512>;
		var<workgroup> sc: array<f32, 64>;
		var<workgroup> red: array<f32, 64>;
		fn score(dot: f32) -> f32 {
			let s = dot * p.scale;
			return select(s, p.softcap * tanh(s / p.softcap), p.softcap > 0.0);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let sp = wid.y;
			let lane = lid.x;
			let t = idx / p.nHeads;
			let h = idx % p.nHeads;
			let hd = p.headDim;
			let kvh = h / (p.nHeads / p.nKvHeads);
			let qBase = (t * p.nHeads + h) * hd;
			let last = p.pastLen + t;
			var jStart = 0u;
			if (p.window > 0u && last + 1u > p.window) { jStart = last + 1u - p.window; }
			let lo = jStart + sp * p.chunk;
			let hi = min(last + 1u, lo + p.chunk);
			for (var d = lane; d < hd; d = d + 64u) { qs[d] = q[qBase + d]; }
			workgroupBarrier();
			var m = -3.0e38;
			var denom = 0.0;
			var a0 = 0.0; var a1 = 0.0; var a2 = 0.0; var a3 = 0.0;
			var a4 = 0.0; var a5 = 0.0; var a6 = 0.0; var a7 = 0.0;
			let vStride = p.nKvHeads * hd;
			var nChunks = 0u;
			if (hi > lo) { nChunks = (hi - lo + 63u) / 64u; }
			for (var c = 0u; c < nChunks; c = c + 1u) {
				let j = lo + c * 64u + lane;
				var s = -3.0e38;
				if (j < hi) {
					let kB = (j * p.nKvHeads + kvh) * hd;
					var qk = 0.0;
					for (var d = 0u; d < hd; d = d + 4u) {
						qk = qk + dot(vec4<f32>(qs[d], qs[d + 1u], qs[d + 2u], qs[d + 3u]), vec4<f32>(k[kB + d], k[kB + d + 1u], k[kB + d + 2u], k[kB + d + 3u]));
					}
					s = score(qk);
				}
				red[lane] = s;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = max(red[lane], red[lane + off]); }
					workgroupBarrier();
				}
				let newM = max(m, red[0]);
				workgroupBarrier();
				let e = select(0.0, exp(s - newM), j < hi);
				sc[lane] = e;
				red[lane] = e;
				workgroupBarrier();
				for (var off = 32u; off > 0u; off = off >> 1u) {
					if (lane < off) { red[lane] = red[lane] + red[lane + off]; }
					workgroupBarrier();
				}
				let alpha = exp(m - newM);
				denom = denom * alpha + red[0];
				m = newM;
				let nValid = min(64u, hi - lo - c * 64u);
				let vRow0 = ((lo + c * 64u) * p.nKvHeads + kvh) * hd + lane;
				a0 = a0 * alpha; a1 = a1 * alpha; a2 = a2 * alpha; a3 = a3 * alpha;
				a4 = a4 * alpha; a5 = a5 * alpha; a6 = a6 * alpha; a7 = a7 * alpha;
				for (var i = 0u; i < nValid; i = i + 1u) {
					let w = sc[i];
					let b = vRow0 + i * vStride;
					if (lane < hd) { a0 = a0 + w * v[b]; }
					if (lane + 64u < hd) { a1 = a1 + w * v[b + 64u]; }
					if (lane + 128u < hd) { a2 = a2 + w * v[b + 128u]; }
					if (lane + 192u < hd) { a3 = a3 + w * v[b + 192u]; }
					if (lane + 256u < hd) { a4 = a4 + w * v[b + 256u]; }
					if (lane + 320u < hd) { a5 = a5 + w * v[b + 320u]; }
					if (lane + 384u < hd) { a6 = a6 + w * v[b + 384u]; }
					if (lane + 448u < hd) { a7 = a7 + w * v[b + 448u]; }
				}
				workgroupBarrier();
			}
			let pb = (idx * p.nSplits + sp) * (hd + 2u) + 2u;
			if (lane == 0u) { part[pb - 2u] = m; part[pb - 1u] = denom; }
			if (lane < hd) { part[pb + lane] = a0; }
			if (lane + 64u < hd) { part[pb + lane + 64u] = a1; }
			if (lane + 128u < hd) { part[pb + lane + 128u] = a2; }
			if (lane + 192u < hd) { part[pb + lane + 192u] = a3; }
			if (lane + 256u < hd) { part[pb + lane + 256u] = a4; }
			if (lane + 320u < hd) { part[pb + lane + 320u] = a5; }
			if (lane + 384u < hd) { part[pb + lane + 384u] = a6; }
			if (lane + 448u < hd) { part[pb + lane + 448u] = a7; }
		}`,attention_split_combine:`
		struct CP { nHeads: u32, headDim: u32, nSplits: u32, nTokens: u32 };
		@group(0) @binding(0) var<uniform> p: CP;
		@group(0) @binding(1) var<storage, read> part: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(128)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = wid.x;
			let hd = p.headDim;
			let stride = hd + 2u;
			let base = idx * p.nSplits * stride;
			var mx = -3.0e38;
			for (var s = 0u; s < p.nSplits; s = s + 1u) { mx = max(mx, part[base + s * stride]); }
			var den = 0.0;
			for (var s = 0u; s < p.nSplits; s = s + 1u) {
				let b = base + s * stride;
				den = den + exp(part[b] - mx) * part[b + 1u];
			}
			let inv = 1.0 / den;
			for (var d = lid.x; d < hd; d = d + 128u) {
				var num = 0.0;
				for (var s = 0u; s < p.nSplits; s = s + 1u) {
					let b = base + s * stride;
					num = num + exp(part[b] - mx) * part[b + 2u + d];
				}
				o[idx * hd + d] = num * inv;
			}
		}`}});var ma,ha=V(()=>{"use strict";ma={rope:`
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
		}`,rope_factors:`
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
		}`,rope_mrope:`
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
		}`,rope_2d:`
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
			let pIdx = r / p.nHeads; // index du patch (\xAB patch \xBB est un mot r\xE9serv\xE9 WGSL)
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
		}`,rope_partial:`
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
		}`}});var ga,ba=V(()=>{"use strict";ga={rmsnorm:`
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
		}`,rmsnorm_vec:`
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
			// (r < p.rows) est UNIFORME dans le workgroup (r vient de workgroup_id) : les barri\xE8res
			// restent en flux uniforme m\xEAme quand le dernier workgroup d\xE9passe le nombre de lignes.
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
		}`,rmsnorm_vec_subgroup:`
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
			// que de voies dans un sous-groupe (sgs=4 \u2192 64 partielles pour 4 voies) : chaque voie cumule
			// donc d'abord sa tranche \xE0 pas fixe, puis le sous-groupe r\xE9duit \u2014 correct pour tout sgs.
			var acc = 0.0;
			for (var k = sgi; k < num_sg; k = k + sgs) { acc = acc + part[k]; }
			let total_ss = subgroupAdd(acc);
			if (r >= p.rows) { return; }
			let inv = 1.0 / sqrt(total_ss / f32(p.dim) + p.eps);
			for (var i = tid; i < p.dim; i = i + 256u) {
				let g = select(w[i], 1.0 + w[i], p.onePlus == 1u);
				o[base + i] = x[base + i] * inv * g;
			}
		}`}});var va,wa=V(()=>{"use strict";va={mul:`
		@group(0) @binding(0) var<storage, read> a: array<f32>;
		@group(0) @binding(1) var<storage, read> b: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = a[i] * b[i];
		}`,sigmoid:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = 1.0 / (1.0 + exp(-x[i]));
		}`,tanh_act:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = tanh(clamp(x[i], -20.0, 20.0));
		}`,sqrelu:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			let v = max(x[i], 0.0);
			o[i] = v * v;
		}`,swiglu:`
		@group(0) @binding(0) var<storage, read> a: array<f32>;
		@group(0) @binding(1) var<storage, read> b: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;  // 2-D workgroup grid \u2192 flat index (no dim > 65535)
			if (i >= arrayLength(&o)) { return; }
			let v = a[i];
			o[i] = (v / (1.0 + exp(-v))) * b[i];
		}`,geglu:`
		@group(0) @binding(0) var<storage, read> a: array<f32>;
		@group(0) @binding(1) var<storage, read> b: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;  // 2-D workgroup grid \u2192 flat index (no dim > 65535)
			if (i >= arrayLength(&o)) { return; }
			let v = a[i];
			// tanh-approx GELU: 0.5\xB7v\xB7(1 + tanh(\u221A(2/\u03C0)\xB7(v + 0.044715\xB7v\xB3)))
			// Clamp l'argument du tanh : pour v\u224810 l'argument atteint ~45, et les drivers qui calculent
			// tanh via (exp(2x)\u22121)/(exp(2x)+1) d\xE9bordent f32 (exp(90)>3.4e38 \u2192 inf/inf = NaN). tanh est
			// satur\xE9 (tanh(20)=1.0 en f32) donc clamper \xE0 \xB120 est exact et tue le NaN (bug Gemma geglu).
			let arg = clamp(0.7978845608 * (v + 0.044715 * v * v * v), -20.0, 20.0);
			let gelu = 0.5 * v * (1.0 + tanh(arg));
			o[i] = gelu * b[i];
		}`,add:`
		@group(0) @binding(0) var<storage, read> a: array<f32>;
		@group(0) @binding(1) var<storage, read> b: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;  // 2-D workgroup grid \u2192 flat index (no dim > 65535)
			if (i >= arrayLength(&o)) { return; }
			o[i] = a[i] + b[i];
		}`,scale:`
		struct SP { n: u32, s: f32 };
		@group(0) @binding(0) var<uniform> p: SP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.n) { return; }
			o[i] = x[i] * p.s;
		}`,head_gate:`
		struct HG { n: u32, hd: u32 };
		@group(0) @binding(0) var<uniform> p: HG;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> g: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.n) { return; }
			o[i] = x[i] / (1.0 + exp(-g[i / p.hd]));
		}`,addbias:`
		struct BP { rows: u32, cols: u32 };
		@group(0) @binding(0) var<uniform> p: BP;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> bias: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;  // 2-D workgroup grid \u2192 flat index (no dim > 65535)
			if (i >= p.rows * p.cols) { return; }
			o[i] = x[i] + bias[i % p.cols];
		}`}});var ya,ka=V(()=>{"use strict";ya={f16_to_f32:`
		struct P { n: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> src: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x; // one u32 word = 2 halves
			let base = i * 2u;
			if (base >= p.n) { return; }
			let v = unpack2x16float(src[i]);
			o[base] = v.x;
			if (base + 1u < p.n) { o[base + 1u] = v.y; }
		}`,packf16:`
		struct P { nPairs: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> src: array<f32>;
		@group(0) @binding(2) var<storage, read_write> dst: array<u32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.nPairs) { return; }
			dst[i] = pack2x16float(vec2<f32>(src[i * 2u], src[i * 2u + 1u]));
		}`,quantize_q8:`
		struct QP { nGroups: u32 };
		@group(0) @binding(0) var<uniform> p: QP;
		@group(0) @binding(1) var<storage, read> src: array<f32>;
		@group(0) @binding(2) var<storage, read_write> codes: array<u32>;
		@group(0) @binding(3) var<storage, read_write> scales: array<atomic<u32>>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let g = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (g >= p.nGroups) { return; }
			let base = g * 32u;
			var amax = 0.0;
			for (var d = 0u; d < 32u; d = d + 1u) { amax = max(amax, abs(src[base + d])); }
			let scale = select(amax / 127.0, 1e-8, amax == 0.0);
			// low 16 bits of pack2x16float(scale,0) = the f16 bits of scale.
			let bits = pack2x16float(vec2<f32>(scale, 0.0)) & 0xFFFFu;
			atomicOr(&scales[g >> 1u], bits << ((g & 1u) * 16u));
			// Quantize against the f16-DECODED scale (what the matmul dequantizes with + what the CPU
			// codec uses) \u2014 not the raw f32 scale, else quantize and dequant disagree.
			var sD = unpack2x16float(bits).x; sD = select(sD, 1e-8, sD == 0.0);
			let inv = 1.0 / sD;
			let wb = g * 8u;
			for (var w = 0u; w < 8u; w = w + 1u) {
				var word = 0u;
				for (var b = 0u; b < 4u; b = b + 1u) {
					var q = i32(round(src[base + w * 4u + b] * inv));
					q = clamp(q, -127, 127);
					word = word | ((u32(q) & 0xFFu) << (b * 8u));
				}
				codes[wb + w] = word;
			}
		}`,quantize_q4:`
		struct QP { nGroups: u32 };
		@group(0) @binding(0) var<uniform> p: QP;
		@group(0) @binding(1) var<storage, read> src: array<f32>;
		@group(0) @binding(2) var<storage, read_write> nibbles: array<u32>;
		@group(0) @binding(3) var<storage, read_write> scales: array<atomic<u32>>;
		@group(0) @binding(4) var<storage, read_write> mins: array<atomic<u32>>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let g = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (g >= p.nGroups) { return; }
			let base = g * 32u;
			var mn = src[base]; var mx = src[base];
			for (var d = 1u; d < 32u; d = d + 1u) { let v = src[base + d]; mn = min(mn, v); mx = max(mx, v); }
			let scale = select((mx - mn) / 15.0, 1e-8, mx == mn);
			let sBits = pack2x16float(vec2<f32>(scale, 0.0)) & 0xFFFFu;
			let mBits = pack2x16float(vec2<f32>(mn, 0.0)) & 0xFFFFu;
			atomicOr(&scales[g >> 1u], sBits << ((g & 1u) * 16u));
			atomicOr(&mins[g >> 1u], mBits << ((g & 1u) * 16u));
			var sD = unpack2x16float(sBits).x; sD = select(sD, 1e-8, sD == 0.0);
			let mD = unpack2x16float(mBits).x;
			let inv = 1.0 / sD;
			let wb = g * 4u;
			for (var w = 0u; w < 4u; w = w + 1u) {
				var word = 0u;
				for (var h = 0u; h < 4u; h = h + 1u) {
					let ci = (w * 4u + h) * 2u; // group-local even code index
					var q0 = i32(round((src[base + ci] - mD) * inv)); q0 = clamp(q0, 0, 15);
					var q1 = i32(round((src[base + ci + 1u] - mD) * inv)); q1 = clamp(q1, 0, 15);
					word = word | ((u32(q0) | (u32(q1) << 4u)) << (h * 8u));
				}
				nibbles[wb + w] = word;
			}
		}`,dequant_q4k:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;

		fn f16(h: u32) -> f32 {
			let s = (h >> 15u) & 1u;
			let e = (h >> 10u) & 0x1Fu;
			let m = h & 0x3FFu;
			var val: f32;
			if (e == 0u) {
				val = f32(m) * 5.9604645e-8;               // 2^-24 (subnormal)
			} else if (e == 31u) {
				val = 65504.0;                              // clamp inf/nan (shouldn't occur)
			} else {
				val = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0);
			}
			return select(val, -val, s == 1u);
		}

		// Byte k (0..143) of the super-block at u32 index base (36 u32 per block).
		fn byteAt(base: u32, k: u32) -> u32 {
			let word = q[base + (k >> 2u)];
			return (word >> ((k & 3u) * 8u)) & 0xFFu;
		}

		// get_scale_min_k4: returns (6-bit scale, 6-bit min) for sub-block j (0..7).
		// scales[12] live at byte offset 4 within the block.
		fn scaleMin(base: u32, j: u32) -> vec2<f32> {
			var d6: u32; var m6: u32;
			if (j < 4u) {
				d6 = byteAt(base, 4u + j) & 63u;
				m6 = byteAt(base, 4u + j + 4u) & 63u;
			} else {
				d6 = (byteAt(base, 4u + j + 4u) & 0xFu) | ((byteAt(base, 4u + j - 4u) >> 6u) << 4u);
				m6 = (byteAt(base, 4u + j + 4u) >> 4u) | ((byteAt(base, 4u + j) >> 6u) << 4u);
			}
			return vec2<f32>(f32(d6), f32(m6));
		}

		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (blk >= p.nBlocks) { return; }
			let base = blk * 36u;
			let d = f16(q[base] & 0xFFFFu);
			let dmin = f16((q[base] >> 16u) & 0xFFFFu);
			let outBase = blk * 256u;
			var is = 0u;
			var qsOff = 0u;
			for (var j = 0u; j < 256u; j = j + 64u) {
				let a = scaleMin(base, is);
				let d1 = d * a.x; let m1 = dmin * a.y;
				let b = scaleMin(base, is + 1u);
				let d2 = d * b.x; let m2 = dmin * b.y;
				for (var l = 0u; l < 32u; l = l + 1u) {
					let v = byteAt(base, 16u + qsOff + l);
					o[outBase + j + l]        = d1 * f32(v & 0xFu) - m1;
					o[outBase + j + 32u + l]  = d2 * f32(v >> 4u) - m2;
				}
				qsOff = qsOff + 32u;
				is = is + 2u;
			}
		}`,dequant_q8_0:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		fn si8(b: u32) -> f32 { let s=i32(b); return f32(select(s, s-256, s>127)); }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*34u; let d=f16(gb(base)|(gb(base+1u)<<8u)); let ob=blk*32u;
			for(var l=0u;l<32u;l=l+1u){ o[ob+l]=d*si8(gb(base+2u+l)); }
		}`,dequant_q5_0:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*22u;
			let d=f16(gb(base)|(gb(base+1u)<<8u));
			let qh=gb(base+2u)|(gb(base+3u)<<8u)|(gb(base+4u)<<16u)|(gb(base+5u)<<24u);
			let ob=blk*32u;
			for(var j=0u;j<16u;j=j+1u){
				let qsj=gb(base+6u+j);
				let xh0=((qh>>j)<<4u)&0x10u;
				let xh1=(qh>>(j+12u))&0x10u;
				o[ob+j]      = d*f32(i32((qsj&0xFu)|xh0)-16);
				o[ob+j+16u]  = d*f32(i32((qsj>>4u)|xh1)-16);
			}
		}`,dequant_q4_0:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*18u;
			let d=f16(gb(base)|(gb(base+1u)<<8u));
			let ob=blk*32u;
			for(var j=0u;j<16u;j=j+1u){
				let qsj=gb(base+2u+j);
				o[ob+j]     = d*f32(i32(qsj&0xFu)-8);
				o[ob+j+16u] = d*f32(i32(qsj>>4u)-8);
			}
		}`,dequant_pq2_0:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*34u;
			let d=f16(gb(base)|(gb(base+1u)<<8u));
			let ob=blk*128u;
			for(var b=0u;b<32u;b=b+1u){
				let qb=gb(base+2u+b);
				for(var k=0u;k<4u;k=k+1u){ o[ob+b*4u+k]=d*f32(i32((qb>>(k*2u))&3u)-1); }
			}
		}`,dequant_q5k:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		fn byteAt(base: u32, k: u32) -> u32 { let word = q[base + (k >> 2u)]; return (word >> ((k & 3u) * 8u)) & 0xFFu; }
		fn scaleMin(base: u32, j: u32) -> vec2<f32> {
			var d6: u32; var m6: u32;
			if (j < 4u) {
				d6 = byteAt(base, 4u + j) & 63u;
				m6 = byteAt(base, 4u + j + 4u) & 63u;
			} else {
				d6 = (byteAt(base, 4u + j + 4u) & 0xFu) | ((byteAt(base, 4u + j - 4u) >> 6u) << 4u);
				m6 = (byteAt(base, 4u + j + 4u) >> 4u) | ((byteAt(base, 4u + j) >> 6u) << 4u);
			}
			return vec2<f32>(f32(d6), f32(m6));
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (blk >= p.nBlocks) { return; }
			let base = blk * 44u; // 176 bytes
			let d = f16(q[base] & 0xFFFFu);
			let dmin = f16((q[base] >> 16u) & 0xFFFFu);
			let outBase = blk * 256u;
			var is = 0u; var qsOff = 0u; var u1 = 1u; var u2 = 2u;
			for (var j = 0u; j < 256u; j = j + 64u) {
				let a = scaleMin(base, is);   let d1 = d * a.x; let m1 = dmin * a.y;
				let b = scaleMin(base, is + 1u); let d2 = d * b.x; let m2 = dmin * b.y;
				for (var l = 0u; l < 32u; l = l + 1u) {
					let ql = byteAt(base, 48u + qsOff + l);
					let qhl = byteAt(base, 16u + l);
					let hi1 = select(0u, 16u, (qhl & u1) != 0u);
					let hi2 = select(0u, 16u, (qhl & u2) != 0u);
					o[outBase + j + l]       = d1 * f32((ql & 0xFu) + hi1) - m1;
					o[outBase + j + 32u + l] = d2 * f32((ql >> 4u) + hi2) - m2;
				}
				qsOff = qsOff + 32u; is = is + 2u; u1 = u1 << 2u; u2 = u2 << 2u;
			}
		}`,dequant_q6k:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		fn si8(b: u32) -> f32 { let s=i32(b); return f32(select(s, s-256, s>127)); }
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*210u;
			let d=f16(gb(base+208u)|(gb(base+209u)<<8u));
			let ob=blk*256u;
			for(var half=0u;half<2u;half=half+1u){
				let qlB=base+half*64u;
				let qhB=base+128u+half*32u;
				let scB=base+192u+half*8u;
				let outB=ob+half*128u;
				for(var l=0u;l<32u;l=l+1u){
					let is=l/16u;
					let qll=gb(qlB+l); let qll32=gb(qlB+l+32u); let qhl=gb(qhB+l);
					let q1=i32((qll&0xFu)|(((qhl>>0u)&3u)<<4u))-32;
					let q2=i32((qll32&0xFu)|(((qhl>>2u)&3u)<<4u))-32;
					let q3=i32((qll>>4u)|(((qhl>>4u)&3u)<<4u))-32;
					let q4=i32((qll32>>4u)|(((qhl>>6u)&3u)<<4u))-32;
					o[outB+l]     = d*si8(gb(scB+is+0u))*f32(q1);
					o[outB+l+32u] = d*si8(gb(scB+is+2u))*f32(q2);
					o[outB+l+64u] = d*si8(gb(scB+is+4u))*f32(q3);
					o[outB+l+96u] = d*si8(gb(scB+is+6u))*f32(q4);
				}
			}
		}`,dequant_q3k:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s = (h >> 15u) & 1u;
			let e = (h >> 10u) & 0x1Fu;
			let m = h & 0x3FFu;
			var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; }
			else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (blk >= p.nBlocks) { return; }
			let base = blk * 110u;
			let d = f16(gb(base + 108u) | (gb(base + 109u) << 8u));

			let aux0 = gb(base + 96u)  | (gb(base + 97u) << 8u)  | (gb(base + 98u) << 16u)  | (gb(base + 99u) << 24u);
			let aux1 = gb(base + 100u) | (gb(base + 101u) << 8u) | (gb(base + 102u) << 16u) | (gb(base + 103u) << 24u);
			let aux2 = gb(base + 104u) | (gb(base + 105u) << 8u) | (gb(base + 106u) << 16u) | (gb(base + 107u) << 24u);

			let kmask1 = 0x03030303u;
			let kmask2 = 0x0f0f0f0fu;

			let tmp = aux2;
			let a2 = ((aux0 >> 4u) & kmask2) | (((tmp >> 4u) & kmask1) << 4u);
			let a3 = ((aux1 >> 4u) & kmask2) | (((tmp >> 6u) & kmask1) << 4u);
			let a0 = (aux0 & kmask2) | (((tmp >> 0u) & kmask1) << 4u);
			let a1 = (aux1 & kmask2) | (((tmp >> 2u) & kmask1) << 4u);

			let outBase = blk * 256u;
			var is = 0u;
			var qOffset = base + 32u;
			let hmOffset = base;
			var m = 1u;

			for (var n = 0u; n < 256u; n = n + 128u) {
				var shift = 0u;
				for (var j = 0u; j < 4u; j = j + 1u) {
					var w0: u32;
					if (is < 4u) { w0 = a0; }
					else if (is < 8u) { w0 = a1; }
					else if (is < 12u) { w0 = a2; }
					else { w0 = a3; }
					let sc0 = f32(i32((w0 >> ((is & 3u) * 8u)) & 0xFFu) - 32);
					let dl0 = d * sc0;
					is = is + 1u;

					for (var l = 0u; l < 16u; l = l + 1u) {
						let qval = (gb(qOffset + l) >> shift) & 3u;
						let hmBit = gb(hmOffset + l) & m;
						let hSub = select(4.0, 0.0, hmBit != 0u);
						o[outBase + n + j * 32u + l] = dl0 * (f32(qval) - hSub);
					}

					var w1: u32;
					if (is < 4u) { w1 = a0; }
					else if (is < 8u) { w1 = a1; }
					else if (is < 12u) { w1 = a2; }
					else { w1 = a3; }
					let sc1 = f32(i32((w1 >> ((is & 3u) * 8u)) & 0xFFu) - 32);
					let dl1 = d * sc1;
					is = is + 1u;

					for (var l = 0u; l < 16u; l = l + 1u) {
						let qval = (gb(qOffset + 16u + l) >> shift) & 3u;
						let hmBit = gb(hmOffset + 16u + l) & m;
						let hSub = select(4.0, 0.0, hmBit != 0u);
						o[outBase + n + j * 32u + 16u + l] = dl1 * (f32(qval) - hSub);
					}

					shift = shift + 2u;
					m = m << 1u;
				}
				qOffset = qOffset + 32u;
			}
		}`,dequant_q4_1:`
		struct DQ { nBlocks: u32 };
		@group(0) @binding(0) var<uniform> p: DQ;
		@group(0) @binding(1) var<storage, read> q: array<u32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
		fn f16(h: u32) -> f32 {
			let s=(h>>15u)&1u; let e=(h>>10u)&0x1Fu; let m=h&0x3FFu; var v:f32;
			if(e==0u){v=f32(m)*5.9604645e-8;}else if(e==31u){v=65504.0;}else{v=(1.0+f32(m)/1024.0)*pow(2.0,f32(e)-15.0);}
			return select(v,-v,s==1u);
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let blk=(wid.y*nwg.x+wid.x)*64u+lid.x; if(blk>=p.nBlocks){return;}
			let base=blk*20u;
			let d=f16(gb(base)|(gb(base+1u)<<8u));
			let m=f16(gb(base+2u)|(gb(base+3u)<<8u));
			let ob=blk*32u;
			for(var j=0u;j<16u;j=j+1u){
				let qsj=gb(base+4u+j);
				o[ob+j]     = d*f32(qsj&0xFu) + m;
				o[ob+j+16u] = d*f32(qsj>>4u) + m;
			}
		}`,hadamard_rows:`
		struct P { T: u32, W: u32, hd: u32, nk: u32, rep: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> sgn: array<f32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		var<workgroup> buf: array<f32, 1024>;
		fn src(j: u32) -> u32 {
			if (p.rep <= 1u) { return j; }
			let hd = j % p.hd;
			let q = j / p.hd;
			return hd + p.hd * (q / p.rep + p.nk * (q % p.rep));
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let b = wid.x;
			let t = wid.y;
			for (var r = 0u; r < 4u; r++) {
				let i = lid.x + r * 256u;
				let j = b * 1024u + i;
				buf[i] = x[t * p.W + src(j)] * sgn[j];
			}
			workgroupBarrier();
			for (var h = 1u; h < 1024u; h = h * 2u) {
				for (var r = 0u; r < 2u; r++) {
					let k = lid.x + r * 256u;
					let lo = (k / h) * 2u * h + (k % h);
					let a = buf[lo];
					let c = buf[lo + h];
					buf[lo] = a + c;
					buf[lo + h] = a - c;
				}
				workgroupBarrier();
			}
			for (var r = 0u; r < 4u; r++) {
				let i = lid.x + r * 256u;
				y[t * p.W + b * 1024u + i] = buf[i] * 0.03125;
			}
		}
	`,hadamard_rows_naive:`
		struct P { T: u32, W: u32, hd: u32, nk: u32, rep: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> sgn: array<f32>;
		@group(0) @binding(3) var<storage, read_write> y: array<f32>;
		fn src(j: u32) -> u32 {
			if (p.rep <= 1u) { return j; }
			let hd = j % p.hd;
			let q = j / p.hd;
			return hd + p.hd * (q / p.rep + p.nk * (q % p.rep));
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 256u + lid.x;
			if (idx >= p.T * p.W) { return; }
			let t = idx / p.W;
			let j = idx % p.W;
			let b = j / 1024u;
			let r = j % 1024u;
			var acc = 0.0;
			for (var c = 0u; c < 1024u; c++) {
				let jc = b * 1024u + c;
				let v = x[t * p.W + src(jc)] * sgn[jc];
				acc = acc + select(v, -v, (countOneBits(r & c) & 1u) == 1u);
			}
			y[idx] = acc * 0.03125;
		}
	`}});var xa,_a=V(()=>{"use strict";xa={softcap_logits:`
		struct P { n: u32, cap: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read_write> logits: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.n) { return; }
			logits[i] = p.cap * tanh(logits[i] / p.cap);
		}`,penalize_logits:`
		struct P { n: u32, penalty: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> recent: array<u32>;
		@group(0) @binding(2) var<storage, read_write> logits: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let i = gid.x;
			if (i >= p.n) { return; }
			let id = recent[i];
			let v = logits[id];
			logits[id] = select(v * p.penalty, v / p.penalty, v > 0.0);
		}`,top_k_par:`
		struct P { n: u32, k: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> logits: array<f32>;
		@group(0) @binding(2) var<storage, read_write> outv: array<u32>;
		var<workgroup> candV: array<f32, 1024>;
		var<workgroup> candI: array<u32, 1024>;
		var<workgroup> redV: array<f32, 128>;
		var<workgroup> redI: array<u32, 128>;
		@compute @workgroup_size(128)
		fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
			let t = lid.x;
			// \u2500\u2500 Phase 1 : identique \xE0 top_k \u2014 chaque thread garde ses 8 meilleurs sur sa tranche. \u2500\u2500
			var vs: array<f32, 8>;
			var ix: array<u32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { vs[j] = -3.4e38; ix[j] = 0u; }
			var minPos = 0u;
			for (var i = t; i < p.n; i = i + 128u) {
				let v = logits[i];
				if (v > vs[minPos]) {
					vs[minPos] = v; ix[minPos] = i;
					minPos = 0u;
					for (var j = 1u; j < 8u; j = j + 1u) { if (vs[j] < vs[minPos]) { minPos = j; } }
				}
			}
			for (var j = 0u; j < 8u; j = j + 1u) { candV[t * 8u + j] = vs[j]; candI[t * 8u + j] = ix[j]; }
			workgroupBarrier();
			// \u2500\u2500 Phase 2 : K passes, le maximum trouv\xE9 PAR R\xC9DUCTION au lieu d'un balayage solitaire. \u2500\u2500
			for (var r = 0u; r < p.k; r = r + 1u) {
				var bv = -3.4e38;
				var bi = 0u;
				// Chaque thread balaie 8 candidats (foul\xE9e 128), indices CROISSANTS : \xE0 valeur \xE9gale
				// il garde le plus petit, comme le fait le balayage s\xE9quentiel.
				for (var c = t; c < 1024u; c = c + 128u) {
					if (candV[c] > bv) { bv = candV[c]; bi = c; }
				}
				redV[t] = bv; redI[t] = bi;
				workgroupBarrier();
				for (var s = 64u; s > 0u; s = s >> 1u) {
					if (t < s) {
						let o = t + s;
						if (redV[o] > redV[t] || (redV[o] == redV[t] && redI[o] < redI[t])) { redV[t] = redV[o]; redI[t] = redI[o]; }
					}
					workgroupBarrier();
				}
				if (t == 0u) {
					let best = redI[0];
					outv[r] = candI[best];
					outv[p.k + r] = bitcast<u32>(redV[0]);
					candV[best] = -3.4e38;   // retir\xE9 des candidats pour la passe suivante
				}
				workgroupBarrier();          // l'\xE9criture ci-dessus doit \xEAtre vue par tous avant la suite
			}
		}`,top_k:`
		struct P { n: u32, k: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> logits: array<f32>;
		@group(0) @binding(2) var<storage, read_write> outv: array<u32>;
		var<workgroup> candV: array<f32, 1024>;
		var<workgroup> candI: array<u32, 1024>;
		@compute @workgroup_size(128)
		fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
			let t = lid.x;
			var vs: array<f32, 8>;
			var ix: array<u32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { vs[j] = -3.4e38; ix[j] = 0u; }
			var minPos = 0u;
			for (var i = t; i < p.n; i = i + 128u) {
				let v = logits[i];
				if (v > vs[minPos]) {
					vs[minPos] = v; ix[minPos] = i;
					minPos = 0u;
					for (var j = 1u; j < 8u; j = j + 1u) { if (vs[j] < vs[minPos]) { minPos = j; } }
				}
			}
			for (var j = 0u; j < 8u; j = j + 1u) { candV[t * 8u + j] = vs[j]; candI[t * 8u + j] = ix[j]; }
			workgroupBarrier();
			if (t == 0u) {
				for (var r = 0u; r < p.k; r = r + 1u) {
					var best = 0u; var bv = -3.4e38;
					for (var c = 0u; c < 1024u; c = c + 1u) { if (candV[c] > bv) { bv = candV[c]; best = c; } }
					outv[r] = candI[best];
					outv[p.k + r] = bitcast<u32>(bv);
					candV[best] = -3.4e38;
				}
			}
		}`,argmax:`
		struct P { n: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<u32>;
		var<workgroup> sVal: array<f32, 256>;
		var<workgroup> sIdx: array<u32, 256>;
		@compute @workgroup_size(256)
		fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
			let tid = lid.x;
			var bestV = -3.0e38;
			var bestI = 0u;
			var i = tid;
			loop {
				if (i >= p.n) { break; }
				let v = x[i];
				if (v > bestV) { bestV = v; bestI = i; }
				i = i + 256u;
			}
			sVal[tid] = bestV;
			sIdx[tid] = bestI;
			workgroupBarrier();
			var stride = 128u;
			loop {
				if (stride == 0u) { break; }
				if (tid < stride) {
					if (sVal[tid + stride] > sVal[tid]) {
						sVal[tid] = sVal[tid + stride];
						sIdx[tid] = sIdx[tid + stride];
					}
				}
				workgroupBarrier();
				stride = stride / 2u;
			}
			if (tid == 0u) { o[0] = sIdx[0]; }
		}`}});var Ga,Aa=V(()=>{"use strict";Ga={moe_route:`
		struct P { T: u32, E: u32, K: u32, scale: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> lg: array<f32>;
		@group(0) @binding(2) var<storage, read_write> ids: array<u32>;
		@group(0) @binding(3) var<storage, read_write> w: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let t = gid.x;
			if (t >= p.T) { return; }
			var sel: array<u32, 16>;
			var val: array<f32, 16>;
			for (var j = 0u; j < p.K; j = j + 1u) {
				var best = 0xFFFFFFFFu; var bv = -3.4e38;
				for (var i = 0u; i < p.E; i = i + 1u) {
					var taken = false;
					for (var q = 0u; q < j; q = q + 1u) { if (sel[q] == i) { taken = true; } }
					let v = lg[t * p.E + i];
					if (!taken && (best == 0xFFFFFFFFu || v > bv)) { best = i; bv = v; }
				}
				sel[j] = best; val[j] = bv;
			}
			var sum = 0.0;
			let mx = val[0];
			for (var j = 0u; j < p.K; j = j + 1u) { val[j] = exp(val[j] - mx); sum = sum + val[j]; }
			for (var j = 0u; j < p.K; j = j + 1u) {
				ids[t * p.K + j] = sel[j];
				w[t * p.K + j] = val[j] / sum * p.scale;
			}
		}`,moe_sum:`
		struct P { T: u32, K: u32, d: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> y: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.T * p.d) { return; }
			let t = idx / p.d; let i = idx % p.d;
			var acc = 0.0;
			for (var j = 0u; j < p.K; j = j + 1u) { acc = acc + y[(t * p.K + j) * p.d + i] * w[t * p.K + j]; }
			o[idx] = acc;
		}`}});var Pa,Ua=V(()=>{"use strict";Pa={rwkv_token_shift:`
		struct Dims { d: u32 };
		@group(0) @binding(0) var<uniform> dm: Dims;
		@group(0) @binding(1) var<storage, read> ln: array<f32>;
		@group(0) @binding(2) var<storage, read> prev: array<f32>;
		@group(0) @binding(3) var<storage, read> lerp: array<f32>;
		@group(0) @binding(4) var<storage, read_write> out: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let idx = gid.x; let D = dm.d;
			if (idx >= D * 6u) { return; }
			let i = idx % D;
			out[idx] = ln[i] + (prev[i] - ln[i]) * lerp[idx];
		}`,rwkv_wkv7:`
		struct Dims { h: u32, n: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> r: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read> k: array<f32>;
		@group(0) @binding(4) var<storage, read> v: array<f32>;
		@group(0) @binding(5) var<storage, read> a: array<f32>;
		@group(0) @binding(6) var<storage, read> b: array<f32>;
		@group(0) @binding(7) var<storage, read_write> S: array<f32>;
		@group(0) @binding(8) var<storage, read_write> y: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let n = d.n;
			let idx = gid.x;              // (t\xEAte, i) aplati
			if (idx >= d.h * n) { return; }
			let head = idx / n;
			let i = idx % n;
			let hb = head * n;           // base des vecteurs de cette t\xEAte
			let rowBase = head * n * n + i * n; // base de la ligne i de l'\xE9tat de cette t\xEAte
			let vi = v[hb + i];
			var sa = 0.0;
			for (var j = 0u; j < n; j = j + 1u) { sa = sa + a[hb + j] * S[rowBase + j]; }
			var yi = 0.0;
			for (var j = 0u; j < n; j = j + 1u) {
				let s = w[hb + j] * S[rowBase + j] + vi * k[hb + j] + b[hb + j] * sa;
				S[rowBase + j] = s;
				yi = yi + r[hb + j] * s;
			}
			y[hb + i] = yi;
		}`,rwkv_lerp:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read> prev: array<f32>;
		@group(0) @binding(2) var<storage, read> lerp: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = x[i] + (prev[i] - x[i]) * lerp[i];
		}`,rwkv_decay:`
		@group(0) @binding(0) var<storage, read> w0: array<f32>;
		@group(0) @binding(1) var<storage, read> wpre: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = exp(-0.606531 / (1.0 + exp(-(w0[i] + wpre[i]))));
		}`,rwkv_bias_sigmoid:`
		@group(0) @binding(0) var<storage, read> bb: array<f32>;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = 1.0 / (1.0 + exp(-(bb[i] + x[i])));
		}`,rwkv_vresid:`
		@group(0) @binding(0) var<storage, read_write> v: array<f32>;
		@group(0) @binding(1) var<storage, read> vfirst: array<f32>;
		@group(0) @binding(2) var<storage, read> v0: array<f32>;
		@group(0) @binding(3) var<storage, read> vpre: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&v)) { return; }
			let s = 1.0 / (1.0 + exp(-(v0[i] + vpre[i])));
			v[i] = v[i] + (vfirst[i] - v[i]) * s;
		}`,rwkv_kprep:`
		struct Dims { nh: u32, hs: u32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> k: array<f32>;
		@group(0) @binding(2) var<storage, read> a: array<f32>;
		@group(0) @binding(3) var<storage, read> kkw: array<f32>;
		@group(0) @binding(4) var<storage, read> kaw: array<f32>;
		@group(0) @binding(5) var<storage, read_write> kmod: array<f32>;
		@group(0) @binding(6) var<storage, read_write> negkk: array<f32>;
		@group(0) @binding(7) var<storage, read_write> kka: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let h = gid.x;
			if (h >= d.nh) { return; }
			let H = d.hs; let hb = h * H;
			var n = 0.0;
			for (var j = 0u; j < H; j = j + 1u) { let kv = k[hb + j] * kkw[hb + j]; n = n + kv * kv; }
			var nn = sqrt(n);
			if (nn == 0.0) { nn = 1e-12; }
			for (var j = 0u; j < H; j = j + 1u) {
				let i = hb + j;
				let kkn = (k[i] * kkw[i]) / nn;
				negkk[i] = -kkn;
				kka[i] = kkn * a[i];
				kmod[i] = k[i] * (1.0 + (a[i] - 1.0) * kaw[i]);
			}
		}`,rwkv_out_gn:`
		struct Dims { nh: u32, hs: u32, eps: f32 };
		@group(0) @binding(0) var<uniform> d: Dims;
		@group(0) @binding(1) var<storage, read> y: array<f32>;
		@group(0) @binding(2) var<storage, read> r: array<f32>;
		@group(0) @binding(3) var<storage, read> kmod: array<f32>;
		@group(0) @binding(4) var<storage, read> rk: array<f32>;
		@group(0) @binding(5) var<storage, read> v: array<f32>;
		@group(0) @binding(6) var<storage, read> lnw: array<f32>;
		@group(0) @binding(7) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let h = gid.x;
			if (h >= d.nh) { return; }
			let H = d.hs; let hb = h * H;
			var m = 0.0;
			for (var j = 0u; j < H; j = j + 1u) { m = m + y[hb + j]; }
			m = m / f32(H);
			var vv = 0.0;
			for (var j = 0u; j < H; j = j + 1u) { let dj = y[hb + j] - m; vv = vv + dj * dj; }
			vv = vv / f32(H);
			let sc = 1.0 / sqrt(vv + d.eps);
			var bonus = 0.0;
			for (var j = 0u; j < H; j = j + 1u) { bonus = bonus + r[hb + j] * kmod[hb + j] * rk[hb + j]; }
			// lnw contient [gamma | beta] concat\xE9n\xE9s (2\xB7D) \u2014 8 storage max par stage, on fusionne.
			let D = d.nh * H;
			for (var j = 0u; j < H; j = j + 1u) {
				let i = hb + j;
				o[i] = (y[i] - m) * sc * lnw[i] + lnw[D + i] + bonus * v[i];
			}
		}`}});var qa,Ba=V(()=>{"use strict";qa={lfm2_shortconv:`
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
		}`,lfm2_shortconv_batch:`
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
				// indice DANS LE BATCH du token dont on lit bx (n\xE9gatif \u2192 \xE9tat entrant)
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
		}`,lfm2_shortconv_state:`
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
		}`,qwen35_ssm_conv:`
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
		}`,qwen35_conv_batch:`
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
		}`,qwen35_gdn_batch:`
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
				// Instantan\xE9 apr\xE8s le token snapT (la colonne j de la lane : aucune course).
				if (t == p.snapT) { for (var i = 0u; i < p.S; i = i + 1u) { snap[sOff + i * p.S + j] = S[sOff + i * p.S + j]; } }
				workgroupBarrier(); // ks/qs/rk/rq r\xE9\xE9crits au token suivant
			}
		}`,qwen35_deltanet_step:`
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
		}`}});var Sa,Fa=V(()=>{"use strict";Sa={conv2d_igemm_q8:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		var<workgroup> Asv: array<vec4<f32>, 256>;  // [16 k][16 groupes de 4 pixels]
		var<workgroup> Wsv: array<vec4<f32>, 512>;  // [16 k][32 groupes de 4 canaux]
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn q8x4(word: u32, s: f32) -> vec4<f32> {
			return vec4<f32>(
				f32(i32(word << 24u) >> 24u),
				f32(i32(word << 16u) >> 24u),
				f32(i32(word << 8u) >> 24u),
				f32(i32(word) >> 24u)) * s;
		}
		fn wvec(col: u32, kp: u32, k: u32) -> vec4<f32> {
			if (col >= p.Cout) { return vec4<f32>(0.0); }
			let idx = col * k + kp;
			let si = idx >> 5u;
			let sw = sc[si >> 1u];
			return q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)));
		}
		fn px(r: u32, m: u32, ci: u32, ky: u32, kx: u32) -> f32 {
			if (r >= m) { return 0.0; }
			let oy = r / p.OW; let ox = r - oy * p.OW;
			let iy = i32(oy * p.stride + ky) - i32(p.pad);
			let ix = i32(ox * p.stride + kx) - i32(p.pad);
			if (iy < 0 || ix < 0 || iy >= i32(p.H) || ix >= i32(p.W)) { return 0.0; }
			return inp[(ci * p.H + u32(iy)) * p.W + u32(ix)];
		}
		fn st(r: u32, col: u32, m: u32, v: f32) {
			if (r < m && col < p.Cout) { o[col * m + r] = v + bias[col]; }
		}
		fn st4(r: u32, c0: u32, m: u32, v: vec4<f32>) {
			st(r, c0, m, v.x); st(r, c0 + 1u, m, v.y); st(r, c0 + 2u, m, v.z); st(r, c0 + 3u, m, v.w);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = p.OH * p.OW;
			let khw = p.kh * p.kw;
			let k = p.Cin * khw;
			let row0 = wid.y * 64u;
			let col0 = wid.x * 128u;
			let wCG = (tid >> 2u) & 31u; let wKq = tid & 3u;
			let tA = tid - 128u;
			let tr = (tid >> 4u) * 4u; let tc = (tid & 15u) * 8u;
			var r00 = vec4<f32>(0.0); var r01 = vec4<f32>(0.0);
			var r10 = vec4<f32>(0.0); var r11 = vec4<f32>(0.0);
			var r20 = vec4<f32>(0.0); var r21 = vec4<f32>(0.0);
			var r30 = vec4<f32>(0.0); var r31 = vec4<f32>(0.0);
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				if (tid < 128u) {
					let kp = kk + wKq * 4u;
					let cBase = col0 + wCG * 4u;
					var v0 = vec4<f32>(0.0); var v1 = vec4<f32>(0.0); var v2 = vec4<f32>(0.0); var v3 = vec4<f32>(0.0);
					if (kp < k) {
						v0 = wvec(cBase, kp, k); v1 = wvec(cBase + 1u, kp, k);
						v2 = wvec(cBase + 2u, kp, k); v3 = wvec(cBase + 3u, kp, k);
					}
					// Transposition 4\xD74 en registres : composantes STATIQUES uniquement (le\xE7on Metal du GEMM v2).
					let wb = (wKq * 4u) * 32u + wCG;
					Wsv[wb] = vec4<f32>(v0.x, v1.x, v2.x, v3.x);
					Wsv[wb + 32u] = vec4<f32>(v0.y, v1.y, v2.y, v3.y);
					Wsv[wb + 64u] = vec4<f32>(v0.z, v1.z, v2.z, v3.z);
					Wsv[wb + 96u] = vec4<f32>(v0.w, v1.w, v2.w, v3.w);
				} else {
					for (var q = 0u; q < 2u; q = q + 1u) {
						let slot = tA * 2u + q;
						let aK = slot >> 4u; let aRG = slot & 15u;
						let kp = kk + aK;
						let ar = row0 + aRG * 4u;
						var av = vec4<f32>(0.0);
						if (kp < k) {
							let ci = kp / khw; let rr = kp - ci * khw;
							let ky = rr / p.kw; let kx = rr - ky * p.kw;
							av = vec4<f32>(px(ar, m, ci, ky, kx), px(ar + 1u, m, ci, ky, kx), px(ar + 2u, m, ci, ky, kx), px(ar + 3u, m, ci, ky, kx));
						}
						Asv[aK * 16u + aRG] = av;
					}
				}
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let avc = Asv[i * 16u + (tr >> 2u)];
					let wb2 = i * 32u + (tc >> 2u);
					let wv0 = Wsv[wb2]; let wv1 = Wsv[wb2 + 1u];
					r00 = fma(vec4<f32>(avc.x), wv0, r00); r01 = fma(vec4<f32>(avc.x), wv1, r01);
					r10 = fma(vec4<f32>(avc.y), wv0, r10); r11 = fma(vec4<f32>(avc.y), wv1, r11);
					r20 = fma(vec4<f32>(avc.z), wv0, r20); r21 = fma(vec4<f32>(avc.z), wv1, r21);
					r30 = fma(vec4<f32>(avc.w), wv0, r30); r31 = fma(vec4<f32>(avc.w), wv1, r31);
				}
				workgroupBarrier();
			}
			let gr = row0 + tr; let gc = col0 + tc;
			st4(gr, gc, m, r00); st4(gr, gc + 4u, m, r01);
			st4(gr + 1u, gc, m, r10); st4(gr + 1u, gc + 4u, m, r11);
			st4(gr + 2u, gc, m, r20); st4(gr + 2u, gc + 4u, m, r21);
			st4(gr + 3u, gc, m, r30); st4(gr + 3u, gc + 4u, m, r31);
		}`,silu:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			let v = x[i];
			o[i] = v / (1.0 + exp(-v));
		}`,group_norm:`
		struct P { C: u32, HW: u32, G: u32, eps: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> gamma: array<f32>;
		@group(0) @binding(3) var<storage, read> beta: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> ssum: array<f32, 256>;
		var<workgroup> ssq: array<f32, 256>;
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let g = wid.x;
			if (g >= p.G) { return; }            // uniform across the workgroup \u2192 no barrier in divergence
			let cpg = p.C / p.G;                  // channels per group
			let n = cpg * p.HW;                   // elements in this group
			let base = g * cpg * p.HW;
			var s = 0.0; var sq = 0.0;
			var i = lid.x;
			loop {
				if (i >= n) { break; }
				let v = x[base + i];
				s = s + v; sq = sq + v * v;
				i = i + 256u;
			}
			ssum[lid.x] = s; ssq[lid.x] = sq;
			workgroupBarrier();
			var stride = 128u;
			loop {
				if (stride == 0u) { break; }
				if (lid.x < stride) { ssum[lid.x] = ssum[lid.x] + ssum[lid.x + stride]; ssq[lid.x] = ssq[lid.x] + ssq[lid.x + stride]; }
				workgroupBarrier();
				stride = stride / 2u;
			}
			let mean = ssum[0] / f32(n);
			let varr = ssq[0] / f32(n) - mean * mean;
			let inv = 1.0 / sqrt(varr + p.eps);
			var j = lid.x;
			loop {
				if (j >= n) { break; }
				let ch = g * cpg + j / p.HW;
				o[base + j] = (x[base + j] - mean) * inv * gamma[ch] + beta[ch];
				j = j + 256u;
			}
		}`,im2col:`
		struct P { Cin: u32, H: u32, W: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read_write> col: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let np = p.OH * p.OW;                 // number of output pixels
			let K = p.Cin * p.kh * p.kw;          // patch length
			if (idx >= K * np) { return; }
			let krow = idx / np;                  // which (cin, ky, kx)
			let pix = idx % np;                   // which output pixel
			let kx = krow % p.kw;
			let ky = (krow / p.kw) % p.kh;
			let cin = krow / (p.kw * p.kh);
			let ox = pix % p.OW;
			let oy = pix / p.OW;
			let iy = i32(oy * p.stride + ky) - i32(p.pad);
			let ix = i32(ox * p.stride + kx) - i32(p.pad);
			var v = 0.0;
			if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) {
				v = inp[cin * p.H * p.W + u32(iy) * p.W + u32(ix)];
			}
			col[idx] = v;
		}`,relu:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			o[i] = max(x[i], 0.0);
		}`,add_channel_bias:`
		struct P { C: u32, HW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> bias: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.C * p.HW) { return; }
			o[i] = x[i] + bias[i / p.HW];
		}`,transpose2d:`
		struct P { rows: u32, cols: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.rows * p.cols) { return; }
			let row = idx / p.cols;
			let col = idx % p.cols;
			o[col * p.rows + row] = x[idx];
		}`,geglu_split:`
		struct P { rows: u32, F: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> proj: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.rows * p.F) { return; }
			let row = idx / p.F;
			let i = idx % p.F;
			let base = row * 2u * p.F;
			let hid = proj[base + i];
			let g = proj[base + p.F + i];
			let arg = clamp(0.7978845608 * (g + 0.044715 * g * g * g), -20.0, 20.0);
			o[idx] = hid * (0.5 * g * (1.0 + tanh(arg)));
		}`,upsample_nearest:`
		struct P { C: u32, H: u32, W: u32, scale: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let OW = p.W * p.scale;
			let OH = p.H * p.scale;
			if (idx >= p.C * OH * OW) { return; }
			let ox = idx % OW;
			let oy = (idx / OW) % OH;
			let c = idx / (OW * OH);
			let iy = oy / p.scale;
			let ix = ox / p.scale;
			o[idx] = inp[c * p.H * p.W + iy * p.W + ix];
		}`,conv2d_direct_q8:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		// weight[i] = signed byte i of codes (4 per u32 word) \xD7 its 32-group's f16 scale.
		fn wq8(i: u32) -> f32 {
			let q = f32(i32(codes[i >> 2u] << ((3u - (i & 3u)) * 8u)) >> 24u);
			let si = i >> 5u;
			let sw = sc[si >> 1u];
			return q * f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let np = p.OH * p.OW;
			if (idx >= p.Cout * np) { return; }
			let ox = idx % p.OW;
			let oy = (idx / p.OW) % p.OH;
			let co = idx / np;
			var acc = bias[co];
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let inBase = ci * p.H * p.W;
				let wBase = (co * p.Cin + ci) * p.kh * p.kw;
				for (var ky = 0u; ky < p.kh; ky = ky + 1u) {
					let iy = i32(oy * p.stride + ky) - i32(p.pad);
					if (iy < 0 || iy >= i32(p.H)) { continue; }
					for (var kx = 0u; kx < p.kw; kx = kx + 1u) {
						let ix = i32(ox * p.stride + kx) - i32(p.pad);
						if (ix < 0 || ix >= i32(p.W)) { continue; }
						acc = acc + inp[inBase + u32(iy) * p.W + u32(ix)] * wq8(wBase + ky * p.kw + kx);
					}
				}
			}
			o[idx] = acc;
		}`,conv2d_direct_q4:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read> bias: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq4(i: u32) -> f32 {
			let q = f32((nib[i >> 3u] >> ((i & 7u) * 4u)) & 0xFu);
			let si = i >> 5u;
			let half = (si & 1u) == 1u;
			let s = f16d(select(sc[si >> 1u] & 0xFFFFu, sc[si >> 1u] >> 16u, half));
			let m = f16d(select(mn[si >> 1u] & 0xFFFFu, mn[si >> 1u] >> 16u, half));
			return q * s + m;
		}
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let np = p.OH * p.OW;
			if (idx >= p.Cout * np) { return; }
			let ox = idx % p.OW;
			let oy = (idx / p.OW) % p.OH;
			let co = idx / np;
			var acc = bias[co];
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let inBase = ci * p.H * p.W;
				let wBase = (co * p.Cin + ci) * p.kh * p.kw;
				for (var ky = 0u; ky < p.kh; ky = ky + 1u) {
					let iy = i32(oy * p.stride + ky) - i32(p.pad);
					if (iy < 0 || iy >= i32(p.H)) { continue; }
					for (var kx = 0u; kx < p.kw; kx = kx + 1u) {
						let ix = i32(ox * p.stride + kx) - i32(p.pad);
						if (ix < 0 || ix >= i32(p.W)) { continue; }
						acc = acc + inp[inBase + u32(iy) * p.W + u32(ix)] * wq4(wBase + ky * p.kw + kx);
					}
				}
			}
			o[idx] = acc;
		}`,conv2d_3x3_tiled:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> wt: array<f32>;
		@group(0) @binding(3) var<storage, read> bias: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> tile: array<f32, 324>; // 18\xD718 input patch (16 out + 1px halo each side)
		var<workgroup> wloc: array<f32, 9>;   // the 3\xD73 weights of (co, ci)
		@compute @workgroup_size(16, 16)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co = wid.z;
			let oy0 = wid.y * 16u;
			let ox0 = wid.x * 16u;
			let oy = oy0 + lid.y;
			let ox = ox0 + lid.x;
			let inBounds = oy < p.OH && ox < p.OW;
			let tid = lid.y * 16u + lid.x;
			var acc = 0.0;
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let base = ci * p.H * p.W;
				// Cooperative patch load (324 cells over 256 threads \u2192 \u22642 each). Guarded branch, not
				// select(): select evaluates both sides and an OOB index would read garbage.
				for (var t = tid; t < 324u; t = t + 256u) {
					let iy = i32(oy0 + t / 18u) - 1;
					let ix = i32(ox0 + t % 18u) - 1;
					var v = 0.0;
					if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) { v = inp[base + u32(iy) * p.W + u32(ix)]; }
					tile[t] = v;
				}
				if (tid < 9u) { wloc[tid] = wt[(co * p.Cin + ci) * 9u + tid]; }
				workgroupBarrier();
				if (inBounds) {
					let r0 = lid.y * 18u + lid.x;        // top-left of this output's 3\xD73 window in the patch
					acc = acc
						+ tile[r0]           * wloc[0u] + tile[r0 + 1u]        * wloc[1u] + tile[r0 + 2u]        * wloc[2u]
						+ tile[r0 + 18u]     * wloc[3u] + tile[r0 + 19u]       * wloc[4u] + tile[r0 + 20u]       * wloc[5u]
						+ tile[r0 + 36u]     * wloc[6u] + tile[r0 + 37u]       * wloc[7u] + tile[r0 + 38u]       * wloc[8u];
				}
				workgroupBarrier(); // the next ci overwrites the patch
			}
			if (inBounds) { o[(co * p.OH + oy) * p.OW + ox] = acc + bias[co]; }
		}`,conv2d_3x3_tiled_q8:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq8(i: u32) -> f32 {
			let q = f32(i32(codes[i >> 2u] << ((3u - (i & 3u)) * 8u)) >> 24u);
			let si = i >> 5u;
			let sw = sc[si >> 1u];
			return q * f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
		}
		var<workgroup> tile: array<f32, 324>;
		var<workgroup> wloc: array<f32, 72>;   // 8 canaux de sortie \xD7 9 poids
		@compute @workgroup_size(16, 16)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy0 = wid.y * 16u;
			let ox0 = wid.x * 16u;
			let oy = oy0 + lid.y;
			let ox = ox0 + lid.x;
			let inBounds = oy < p.OH && ox < p.OW;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let base = ci * p.H * p.W;
				// Le patch d'entr\xE9e : charg\xE9 UNE fois pour les 8 canaux de sortie (c'est tout l'objet
				// du bloc). Branche gard\xE9e, pas select() : un indice hors bornes lirait n'importe quoi.
				for (var t = tid; t < 324u; t = t + 256u) {
					let iy = i32(oy0 + t / 18u) - 1;
					let ix = i32(ox0 + t % 18u) - 1;
					var v = 0.0;
					if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) { v = inp[base + u32(iy) * p.W + u32(ix)]; }
					tile[t] = v;
				}
				// Les 72 poids du bloc, d\xE9quantifi\xE9s une seule fois par les 72 premiers threads.
				if (tid < 72u) {
					let j = tid / 9u;
					let co = co0 + j;
					if (co < p.Cout) { wloc[tid] = wq8((co * p.Cin + ci) * 9u + (tid % 9u)); }
					else { wloc[tid] = 0.0; }
				}
				workgroupBarrier();
				if (inBounds) {
					let r0 = lid.y * 18u + lid.x;
					// Les 9 valeurs du patch sont lues UNE fois puis r\xE9utilis\xE9es pour les 8 canaux :
					// 72 FMA pour 18 lectures partag\xE9es, contre 9 pour 18 dans la version d'avant.
					let v0 = tile[r0];       let v1 = tile[r0 + 1u];  let v2 = tile[r0 + 2u];
					let v3 = tile[r0 + 18u]; let v4 = tile[r0 + 19u]; let v5 = tile[r0 + 20u];
					let v6 = tile[r0 + 36u]; let v7 = tile[r0 + 37u]; let v8 = tile[r0 + 38u];
					for (var j = 0u; j < 8u; j = j + 1u) {
						let b = j * 9u;
						acc[j] = acc[j]
							+ v0 * wloc[b]      + v1 * wloc[b + 1u] + v2 * wloc[b + 2u]
							+ v3 * wloc[b + 3u] + v4 * wloc[b + 4u] + v5 * wloc[b + 5u]
							+ v6 * wloc[b + 6u] + v7 * wloc[b + 7u] + v8 * wloc[b + 8u];
					}
				}
				workgroupBarrier();
			}
			if (inBounds) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[(co * p.OH + oy) * p.OW + ox] = acc[j] + bias[co]; }
				}
			}
		}`,conv2d_1x1_q8:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq8(i: u32) -> f32 {
			let q = f32(i32(codes[i >> 2u] << ((3u - (i & 3u)) * 8u)) >> 24u);
			let si = i >> 5u;
			let sw = sc[si >> 1u];
			return q * f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
		}
		var<workgroup> wloc: array<f32, 256>;   // 8 canaux de sortie \xD7 32 canaux d'entr\xE9e
		@compute @workgroup_size(16, 16)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy = wid.y * 16u + lid.y;
			let ox = wid.x * 16u + lid.x;
			let dedans = oy < p.OH && ox < p.OW;
			let np = p.OH * p.OW;
			let pos = oy * p.OW + ox;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			// Les poids par PAQUETS de 32 canaux d'entr\xE9e : une barri\xE8re tous les 32 ci au lieu d'une
			// par ci (Cin monte \xE0 1920 sur les raccourcis montants du UNet). Les 256 threads chargent
			// exactement les 8\xD732 poids du paquet.
			for (var cb = 0u; cb < p.Cin; cb = cb + 32u) {
				let j = tid / 32u;
				let k = tid % 32u;
				let co = co0 + j;
				let ci = cb + k;
				wloc[tid] = select(0.0, wq8(co * p.Cin + ci), co < p.Cout && ci < p.Cin);
				workgroupBarrier();
				if (dedans) {
					var fin = 32u;
					if (p.Cin - cb < 32u) { fin = p.Cin - cb; }
					// Une lecture globale par canal d'entr\xE9e, r\xE9utilis\xE9e pour les 8 canaux de sortie :
					// c'est tout le gain (le kernel direct la relisait pour CHAQUE canal de sortie).
					for (var k2 = 0u; k2 < fin; k2 = k2 + 1u) {
						let v = inp[(cb + k2) * np + pos];
						for (var j2 = 0u; j2 < 8u; j2 = j2 + 1u) { acc[j2] = acc[j2] + v * wloc[j2 * 32u + k2]; }
					}
				}
				workgroupBarrier();
			}
			if (dedans) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[co * np + pos] = acc[j] + bias[co]; }
				}
			}
		}`,conv2d_3x3_tiled_q4:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read> bias: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq4(i: u32) -> f32 {
			let q = f32((nib[i >> 3u] >> ((i & 7u) * 4u)) & 0xFu);
			let si = i >> 5u;
			let half = (si & 1u) == 1u;
			let s = f16d(select(sc[si >> 1u] & 0xFFFFu, sc[si >> 1u] >> 16u, half));
			let m = f16d(select(mn[si >> 1u] & 0xFFFFu, mn[si >> 1u] >> 16u, half));
			return q * s + m;
		}
		var<workgroup> tile: array<f32, 324>;
		var<workgroup> wloc: array<f32, 72>;   // 8 canaux de sortie \xD7 9 poids
		@compute @workgroup_size(16, 16)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy0 = wid.y * 16u;
			let ox0 = wid.x * 16u;
			let oy = oy0 + lid.y;
			let ox = ox0 + lid.x;
			let inBounds = oy < p.OH && ox < p.OW;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let base = ci * p.H * p.W;
				// Le patch d'entr\xE9e : charg\xE9 UNE fois pour les 8 canaux de sortie (c'est tout l'objet
				// du bloc). Branche gard\xE9e, pas select() : un indice hors bornes lirait n'importe quoi.
				for (var t = tid; t < 324u; t = t + 256u) {
					let iy = i32(oy0 + t / 18u) - 1;
					let ix = i32(ox0 + t % 18u) - 1;
					var v = 0.0;
					if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) { v = inp[base + u32(iy) * p.W + u32(ix)]; }
					tile[t] = v;
				}
				// Les 72 poids du bloc, d\xE9quantifi\xE9s une seule fois par les 72 premiers threads.
				if (tid < 72u) {
					let j = tid / 9u;
					let co = co0 + j;
					if (co < p.Cout) { wloc[tid] = wq4((co * p.Cin + ci) * 9u + (tid % 9u)); }
					else { wloc[tid] = 0.0; }
				}
				workgroupBarrier();
				if (inBounds) {
					let r0 = lid.y * 18u + lid.x;
					// Les 9 valeurs du patch sont lues UNE fois puis r\xE9utilis\xE9es pour les 8 canaux :
					// 72 FMA pour 18 lectures partag\xE9es, contre 9 pour 18 dans la version d'avant.
					let v0 = tile[r0];       let v1 = tile[r0 + 1u];  let v2 = tile[r0 + 2u];
					let v3 = tile[r0 + 18u]; let v4 = tile[r0 + 19u]; let v5 = tile[r0 + 20u];
					let v6 = tile[r0 + 36u]; let v7 = tile[r0 + 37u]; let v8 = tile[r0 + 38u];
					for (var j = 0u; j < 8u; j = j + 1u) {
						let b = j * 9u;
						acc[j] = acc[j]
							+ v0 * wloc[b]      + v1 * wloc[b + 1u] + v2 * wloc[b + 2u]
							+ v3 * wloc[b + 3u] + v4 * wloc[b + 4u] + v5 * wloc[b + 5u]
							+ v6 * wloc[b + 6u] + v7 * wloc[b + 7u] + v8 * wloc[b + 8u];
					}
				}
				workgroupBarrier();
			}
			if (inBounds) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[(co * p.OH + oy) * p.OW + ox] = acc[j] + bias[co]; }
				}
			}
		}`,conv2d_3x3_s2_tiled_q8:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq8(i: u32) -> f32 {
			let q = f32(i32(codes[i >> 2u] << ((3u - (i & 3u)) * 8u)) >> 24u);
			let si = i >> 5u;
			let sw = sc[si >> 1u];
			return q * f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u));
		}
		var<workgroup> tile: array<f32, 561>;
		var<workgroup> wloc: array<f32, 72>;
		@compute @workgroup_size(16, 8)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy0 = wid.y * 8u;
			let ox0 = wid.x * 16u;
			let oy = oy0 + lid.y;
			let ox = ox0 + lid.x;
			let inBounds = oy < p.OH && ox < p.OW;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let base = ci * p.H * p.W;
				for (var t = tid; t < 561u; t = t + 128u) {
					let ty = t / 33u;
					let tx = t % 33u;
					let iy = i32(oy0 * 2u + ty) - 1;
					let ix = i32(ox0 * 2u + tx) - 1;
					var v = 0.0;
					if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) { v = inp[base + u32(iy) * p.W + u32(ix)]; }
					tile[t] = v;
				}
				if (tid < 72u) {
					let j = tid / 9u;
					let co = co0 + j;
					if (co < p.Cout) { wloc[tid] = wq8((co * p.Cin + ci) * 9u + (tid % 9u)); }
					else { wloc[tid] = 0.0; }
				}
				workgroupBarrier();
				if (inBounds) {
					let r0 = (lid.y * 2u) * 33u + (lid.x * 2u);
					let v0 = tile[r0];       let v1 = tile[r0 + 1u];  let v2 = tile[r0 + 2u];
					let v3 = tile[r0 + 33u]; let v4 = tile[r0 + 34u]; let v5 = tile[r0 + 35u];
					let v6 = tile[r0 + 66u]; let v7 = tile[r0 + 67u]; let v8 = tile[r0 + 68u];
					for (var j = 0u; j < 8u; j = j + 1u) {
						let b = j * 9u;
						acc[j] = acc[j]
							+ v0 * wloc[b]      + v1 * wloc[b + 1u] + v2 * wloc[b + 2u]
							+ v3 * wloc[b + 3u] + v4 * wloc[b + 4u] + v5 * wloc[b + 5u]
							+ v6 * wloc[b + 6u] + v7 * wloc[b + 7u] + v8 * wloc[b + 8u];
					}
				}
				workgroupBarrier();
			}
			if (inBounds) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[(co * p.OH + oy) * p.OW + ox] = acc[j] + bias[co]; }
				}
			}
		}`,conv2d_3x3_s2_tiled_q4:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read> bias: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq4(i: u32) -> f32 {
			let q = f32((nib[i >> 3u] >> ((i & 7u) * 4u)) & 0xFu);
			let si = i >> 5u;
			let half = (si & 1u) == 1u;
			let s = f16d(select(sc[si >> 1u] & 0xFFFFu, sc[si >> 1u] >> 16u, half));
			let m = f16d(select(mn[si >> 1u] & 0xFFFFu, mn[si >> 1u] >> 16u, half));
			return q * s + m;
		}
		var<workgroup> tile: array<f32, 561>;
		var<workgroup> wloc: array<f32, 72>;
		@compute @workgroup_size(16, 8)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy0 = wid.y * 8u;
			let ox0 = wid.x * 16u;
			let oy = oy0 + lid.y;
			let ox = ox0 + lid.x;
			let inBounds = oy < p.OH && ox < p.OW;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let base = ci * p.H * p.W;
				for (var t = tid; t < 561u; t = t + 128u) {
					let ty = t / 33u;
					let tx = t % 33u;
					let iy = i32(oy0 * 2u + ty) - 1;
					let ix = i32(ox0 * 2u + tx) - 1;
					var v = 0.0;
					if (iy >= 0 && iy < i32(p.H) && ix >= 0 && ix < i32(p.W)) { v = inp[base + u32(iy) * p.W + u32(ix)]; }
					tile[t] = v;
				}
				if (tid < 72u) {
					let j = tid / 9u;
					let co = co0 + j;
					if (co < p.Cout) { wloc[tid] = wq4((co * p.Cin + ci) * 9u + (tid % 9u)); }
					else { wloc[tid] = 0.0; }
				}
				workgroupBarrier();
				if (inBounds) {
					let r0 = (lid.y * 2u) * 33u + (lid.x * 2u);
					let v0 = tile[r0];       let v1 = tile[r0 + 1u];  let v2 = tile[r0 + 2u];
					let v3 = tile[r0 + 33u]; let v4 = tile[r0 + 34u]; let v5 = tile[r0 + 35u];
					let v6 = tile[r0 + 66u]; let v7 = tile[r0 + 67u]; let v8 = tile[r0 + 68u];
					for (var j = 0u; j < 8u; j = j + 1u) {
						let b = j * 9u;
						acc[j] = acc[j]
							+ v0 * wloc[b]      + v1 * wloc[b + 1u] + v2 * wloc[b + 2u]
							+ v3 * wloc[b + 3u] + v4 * wloc[b + 4u] + v5 * wloc[b + 5u]
							+ v6 * wloc[b + 6u] + v7 * wloc[b + 7u] + v8 * wloc[b + 8u];
					}
				}
				workgroupBarrier();
			}
			if (inBounds) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[(co * p.OH + oy) * p.OW + ox] = acc[j] + bias[co]; }
				}
			}
		}`,group_norm_subgroup:`
		enable subgroups;
		struct P { C: u32, HW: u32, G: u32, eps: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> gamma: array<f32>;
		@group(0) @binding(3) var<storage, read> beta: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		var<workgroup> ssum: array<f32, 64>;
		var<workgroup> ssq: array<f32, 64>;
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(subgroup_invocation_id) sgi: u32, @builtin(subgroup_size) sgs: u32) {
			let g = wid.x;
			if (g >= p.G) { return; }
			let cpg = p.C / p.G;
			let n = cpg * p.HW;
			let base = g * cpg * p.HW;
			var s = 0.0; var sq = 0.0;
			var i = lid.x;
			loop {
				if (i >= n) { break; }
				let v = x[base + i];
				s = s + v; sq = sq + v * v;
				i = i + 256u;
			}
			let sg_s = subgroupAdd(s);
			let sg_sq = subgroupAdd(sq);
			let num_sg = min((256u + sgs - 1u) / sgs, 64u);
			let sg_id = lid.x / sgs;
			if (sgi == 0u && sg_id < 64u) {
				ssum[sg_id] = sg_s;
				ssq[sg_id] = sg_sq;
			}
			workgroupBarrier();
			var acc_s = 0.0;
			var acc_sq = 0.0;
			for (var k = sgi; k < num_sg; k = k + sgs) { acc_s = acc_s + ssum[k]; acc_sq = acc_sq + ssq[k]; }
			let total_s = subgroupAdd(acc_s);
			let total_sq = subgroupAdd(acc_sq);
			let mean = total_s / f32(n);
			// max(\u2026, 0) : E[x\xB2] - moyenne\xB2 est math\xE9matiquement positif mais peut passer sous z\xE9ro en
			// f32 sur un groupe presque constant \u2014 sqrt d'un n\xE9gatif rendrait NaN sur tout le groupe.
			let varr = max(total_sq / f32(n) - mean * mean, 0.0);
			let inv = 1.0 / sqrt(varr + p.eps);
			var j = lid.x;
			loop {
				if (j >= n) { break; }
				let ch = g * cpg + j / p.HW;
				o[base + j] = (x[base + j] - mean) * inv * gamma[ch] + beta[ch];
				j = j + 256u;
			}
		}`,upscale2x_enhanced:`
		struct P { C: u32, H: u32, W: u32, sharpness: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;

		fn sampleInp(c: u32, y: i32, x: i32) -> f32 {
			let cy = u32(clamp(y, 0, i32(p.H) - 1));
			let cx = u32(clamp(x, 0, i32(p.W) - 1));
			return inp[(c * p.H + cy) * p.W + cx];
		}

		// Laplacien discret \xE0 5 points en (y,x). sampleInp borne les coordonn\xE9es, donc les bords se
		// comportent comme un prolongement par la valeur du bord (pas de halo noir).
		fn laplacien(c: u32, y: i32, x: i32) -> f32 {
			let centre = sampleInp(c, y, x);
			return (sampleInp(c, y - 1, x) + sampleInp(c, y + 1, x) + sampleInp(c, y, x - 1) + sampleInp(c, y, x + 1)) * 0.25 - centre;
		}

		fn cubic(x: f32) -> vec4<f32> {
			let x2 = x * x;
			let x3 = x2 * x;
			let w0 = -0.5 * x3 + x2 - 0.5 * x;
			let w1 = 1.5 * x3 - 2.5 * x2 + 1.0;
			let w2 = -1.5 * x3 + 2.0 * x2 + 0.5 * x;
			let w3 = 0.5 * x3 - 0.5 * x2;
			return vec4<f32>(w0, w1, w2, w3);
		}

		@compute @workgroup_size(16, 16)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let ox = gid.x;
			let oy = gid.y;
			let c = gid.z;
			let outW = p.W * 2u;
			let outH = p.H * 2u;
			if (ox >= outW || oy >= outH || c >= p.C) { return; }

			let srcX = (f32(ox) + 0.5) * 0.5 - 0.5;
			let srcY = (f32(oy) + 0.5) * 0.5 - 0.5;

			let x0 = i32(floor(srcX));
			let y0 = i32(floor(srcY));
			let fx = srcX - f32(x0);
			let fy = srcY - f32(y0);

			let wx = cubic(fx);
			let wy = cubic(fy);

			var bicubicVal = 0.0;
			for (var j = 0; j < 4; j = j + 1) {
				let py = y0 - 1 + j;
				var rowVal = 0.0;
				for (var i = 0; i < 4; i = i + 1) {
					let px = x0 - 1 + i;
					let s = sampleInp(c, py, px);
					rowVal = rowVal + s * wx[i];
				}
				bicubicVal = bicubicVal + rowVal * wy[j];
			}

			// Rehaussement d'ar\xEAtes : on retire au r\xE9sultat un laplacien (moyenne des 4 voisins moins le
			// centre) \u2014 soustraire un flou, c'est accentuer. Le laplacien est INTERPOL\xC9 \xE0 la position
			// r\xE9\xE9chantillonn\xE9e : \xE9valu\xE9 au seul pixel source floor(srcX/Y), les 4 pixels de sortie
			// issus d'un m\xEAme pixel source recevaient tous la M\xCAME correction, ce qui redessinait la
			// grille source en damier de blocs 2\xD72 sur les contours francs. Quatre laplaciens aux coins
			// entiers, puis une bilin\xE9aire : le rehaussement varie alors contin\xFBment comme le bicubique
			// qu'il corrige. Co\xFBt : 12 lectures de plus, toutes dans le m\xEAme voisinage d\xE9j\xE0 chaud.
			let lap00 = laplacien(c, y0, x0);
			let lap01 = laplacien(c, y0, x0 + 1);
			let lap10 = laplacien(c, y0 + 1, x0);
			let lap11 = laplacien(c, y0 + 1, x0 + 1);
			let lapTop = mix(lap00, lap01, fx);
			let lapBot = mix(lap10, lap11, fx);
			let laplacian = mix(lapTop, lapBot, fy);

			let enhanced = bicubicVal - p.sharpness * laplacian;
			let clamped = clamp(enhanced, 0.0, 1.0);

			o[(c * outH + oy) * outW + ox] = clamped;
		}`,conv2d_1x1_q4:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> nib: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> mn: array<u32>;
		@group(0) @binding(5) var<storage, read> bias: array<f32>;
		@group(0) @binding(6) var<storage, read_write> o: array<f32>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let m = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(m) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(m) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn wq4(i: u32) -> f32 {
			let q = f32((nib[i >> 3u] >> ((i & 7u) * 4u)) & 0xFu);
			let si = i >> 5u;
			let half = (si & 1u) == 1u;
			let s = f16d(select(sc[si >> 1u] & 0xFFFFu, sc[si >> 1u] >> 16u, half));
			let m = f16d(select(mn[si >> 1u] & 0xFFFFu, mn[si >> 1u] >> 16u, half));
			return q * s + m;
		}
		var<workgroup> wloc: array<f32, 256>;   // 8 canaux de sortie \xD7 32 canaux d'entr\xE9e
		@compute @workgroup_size(16, 16)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let co0 = wid.z * 8u;
			let oy = wid.y * 16u + lid.y;
			let ox = wid.x * 16u + lid.x;
			let dedans = oy < p.OH && ox < p.OW;
			let np = p.OH * p.OW;
			let pos = oy * p.OW + ox;
			let tid = lid.y * 16u + lid.x;
			var acc: array<f32, 8>;
			for (var j = 0u; j < 8u; j = j + 1u) { acc[j] = 0.0; }
			// Les poids par PAQUETS de 32 canaux d'entr\xE9e : une barri\xE8re tous les 32 ci au lieu d'une
			// par ci (Cin monte \xE0 1920 sur les raccourcis montants du UNet). Les 256 threads chargent
			// exactement les 8\xD732 poids du paquet.
			for (var cb = 0u; cb < p.Cin; cb = cb + 32u) {
				let j = tid / 32u;
				let k = tid % 32u;
				let co = co0 + j;
				let ci = cb + k;
				wloc[tid] = select(0.0, wq4(co * p.Cin + ci), co < p.Cout && ci < p.Cin);
				workgroupBarrier();
				if (dedans) {
					var fin = 32u;
					if (p.Cin - cb < 32u) { fin = p.Cin - cb; }
					// Une lecture globale par canal d'entr\xE9e, r\xE9utilis\xE9e pour les 8 canaux de sortie :
					// c'est tout le gain (le kernel direct la relisait pour CHAQUE canal de sortie).
					for (var k2 = 0u; k2 < fin; k2 = k2 + 1u) {
						let v = inp[(cb + k2) * np + pos];
						for (var j2 = 0u; j2 < 8u; j2 = j2 + 1u) { acc[j2] = acc[j2] + v * wloc[j2 * 32u + k2]; }
					}
				}
				workgroupBarrier();
			}
			if (dedans) {
				for (var j = 0u; j < 8u; j = j + 1u) {
					let co = co0 + j;
					if (co < p.Cout) { o[co * np + pos] = acc[j] + bias[co]; }
				}
			}
		}`,conv2d_direct:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, kh: u32, kw: u32, stride: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> wt: array<f32>;
		@group(0) @binding(3) var<storage, read> bias: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let np = p.OH * p.OW;
			if (idx >= p.Cout * np) { return; }
			let ox = idx % p.OW;
			let oy = (idx / p.OW) % p.OH;
			let co = idx / np;
			var acc = bias[co];
			for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
				let inBase = ci * p.H * p.W;
				let wBase = (co * p.Cin + ci) * p.kh * p.kw;
				for (var ky = 0u; ky < p.kh; ky = ky + 1u) {
					let iy = i32(oy * p.stride + ky) - i32(p.pad);
					if (iy < 0 || iy >= i32(p.H)) { continue; }
					for (var kx = 0u; kx < p.kw; kx = kx + 1u) {
						let ix = i32(ox * p.stride + kx) - i32(p.pad);
						if (ix < 0 || ix >= i32(p.W)) { continue; }
						acc = acc + inp[inBase + u32(iy) * p.W + u32(ix)] * wt[wBase + ky * p.kw + kx];
					}
				}
			}
			o[idx] = acc;
		}`,layernorm:`
		struct P { rows: u32, dim: u32, eps: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> gamma: array<f32>;
		@group(0) @binding(3) var<storage, read> beta: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
			let r = gid.x;
			if (r >= p.rows) { return; }
			let base = r * p.dim;
			var mean = 0.0;
			for (var i = 0u; i < p.dim; i = i + 1u) { mean = mean + x[base + i]; }
			mean = mean / f32(p.dim);
			var v = 0.0;
			for (var i = 0u; i < p.dim; i = i + 1u) { let d = x[base + i] - mean; v = v + d * d; }
			let inv = 1.0 / sqrt(v / f32(p.dim) + p.eps);
			for (var i = 0u; i < p.dim; i = i + 1u) {
				o[base + i] = (x[base + i] - mean) * inv * gamma[i] + beta[i];
			}
		}`,quick_gelu:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			let v = x[i];
			o[i] = v / (1.0 + exp(-1.702 * v));
		}`,gelu:`
		@group(0) @binding(0) var<storage, read> x: array<f32>;
		@group(0) @binding(1) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= arrayLength(&o)) { return; }
			let v = x[i];
			let arg = clamp(0.7978845608 * (v + 0.044715 * v * v * v), -20.0, 20.0);
			o[i] = 0.5 * v * (1.0 + tanh(arg));
		}`}});var Ma,Oa=V(()=>{"use strict";Ma={rife_act:`
		struct P { n: u32, leaky: u32, mul: f32, slope: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.n) { return; }
			let v = x[i] * p.mul;
			o[i] = select(v, v * p.slope, p.leaky == 1u && v < 0.0);
		}`,rife_resconv:`
		struct P { C: u32, HW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> cv: array<f32>;
		@group(0) @binding(2) var<storage, read> x: array<f32>;
		@group(0) @binding(3) var<storage, read> beta: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.C * p.HW) { return; }
			let v = cv[i] * beta[i / p.HW] + x[i];
			o[i] = select(v, v * 0.2, v < 0.0);
		}`,conv_transpose2d:`
		struct P { Cin: u32, H: u32, W: u32, Cout: u32, k: u32, s: u32, pad: u32, OH: u32, OW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> w: array<f32>;
		@group(0) @binding(3) var<storage, read> bias: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.Cout * p.OH * p.OW) { return; }
			let ox = i32(i % p.OW); let oy = i32((i / p.OW) % p.OH); let co = i / (p.OW * p.OH);
			let s = i32(p.s); let pd = i32(p.pad); let k = i32(p.k);
			var acc = bias[co];
			for (var ky = 0; ky < k; ky = ky + 1) {
				let ty = oy + pd - ky;
				if (ty < 0 || ty % s != 0) { continue; }
				let iy = ty / s;
				if (iy >= i32(p.H)) { continue; }
				for (var kx = 0; kx < k; kx = kx + 1) {
					let tx = ox + pd - kx;
					if (tx < 0 || tx % s != 0) { continue; }
					let ix = tx / s;
					if (ix >= i32(p.W)) { continue; }
					for (var ci = 0u; ci < p.Cin; ci = ci + 1u) {
						acc = acc + inp[(ci * p.H + u32(iy)) * p.W + u32(ix)] * w[((ci * p.Cout + co) * p.k + u32(ky)) * p.k + u32(kx)];
					}
				}
			}
			o[i] = acc;
		}`,pixel_shuffle2:`
		struct P { C: u32, H: u32, W: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let OW = p.W * 2u; let OH = p.H * 2u;
			if (i >= p.C * OH * OW) { return; }
			let ox = i % OW; let oy = (i / OW) % OH; let c = i / (OW * OH);
			let ic = c * 4u + (oy % 2u) * 2u + (ox % 2u);
			o[i] = x[(ic * p.H + oy / 2u) * p.W + ox / 2u];
		}`,resize_bilinear:`
		struct P { C: u32, H: u32, W: u32, OH: u32, OW: u32, ry: f32, rx: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.C * p.OH * p.OW) { return; }
			let ox = i % p.OW; let oy = (i / p.OW) % p.OH; let c = i / (p.OW * p.OH);
			let sy = max((f32(oy) + 0.5) * p.ry - 0.5, 0.0);
			let sx = max((f32(ox) + 0.5) * p.rx - 0.5, 0.0);
			let y0 = min(u32(sy), p.H - 1u); let x0 = min(u32(sx), p.W - 1u);
			let y1 = min(y0 + 1u, p.H - 1u); let x1 = min(x0 + 1u, p.W - 1u);
			let ly = sy - f32(y0); let lx = sx - f32(x0);
			let b = c * p.H * p.W;
			let top = x[b + y0 * p.W + x0] * (1.0 - lx) + x[b + y0 * p.W + x1] * lx;
			let bot = x[b + y1 * p.W + x0] * (1.0 - lx) + x[b + y1 * p.W + x1] * lx;
			o[i] = top * (1.0 - ly) + bot * ly;
		}`,warp_bilinear:`
		struct P { C: u32, H: u32, W: u32, fc: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> flow: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let HW = p.H * p.W;
			if (i >= p.C * HW) { return; }
			let px = i % HW; let c = i / HW;
			let xx = f32(px % p.W); let yy = f32(px / p.W);
			let sx = clamp(xx + flow[p.fc * HW + px], 0.0, f32(p.W - 1u));
			let sy = clamp(yy + flow[(p.fc + 1u) * HW + px], 0.0, f32(p.H - 1u));
			let x0 = u32(floor(sx)); let y0 = u32(floor(sy));
			let x1 = min(x0 + 1u, p.W - 1u); let y1 = min(y0 + 1u, p.H - 1u);
			let lx = sx - f32(x0); let ly = sy - f32(y0);
			let b = c * HW;
			let top = x[b + y0 * p.W + x0] * (1.0 - lx) + x[b + y0 * p.W + x1] * lx;
			let bot = x[b + y1 * p.W + x0] * (1.0 - lx) + x[b + y1 * p.W + x1] * lx;
			o[i] = top * (1.0 - ly) + bot * ly;
		}`,rife_blend:`
		struct P { C: u32, HW: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> w0: array<f32>;
		@group(0) @binding(2) var<storage, read> w1: array<f32>;
		@group(0) @binding(3) var<storage, read> m: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.C * p.HW) { return; }
			let sg = 1.0 / (1.0 + exp(-m[i % p.HW]));
			o[i] = w0[i] * sg + w1[i] * (1.0 - sg);
		}`,conv3d_igemm_q8:`
		struct P { Cin: u32, T: u32, H: u32, W: u32, Cout: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read> codes: array<u32>;
		@group(0) @binding(3) var<storage, read> sc: array<u32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		var<workgroup> Asv: array<vec4<f32>, 256>;
		var<workgroup> Wsv: array<vec4<f32>, 512>;
		fn f16d(h: u32) -> f32 {
			let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
			if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
			else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
			return select(v, -v, s == 1u);
		}
		fn q8x4(word: u32, s: f32) -> vec4<f32> {
			return vec4<f32>(f32(i32(word << 24u) >> 24u), f32(i32(word << 16u) >> 24u), f32(i32(word << 8u) >> 24u), f32(i32(word) >> 24u)) * s;
		}
		fn wvec(col: u32, kp: u32, k: u32) -> vec4<f32> {
			if (col >= p.Cout) { return vec4<f32>(0.0); }
			let idx = col * k + kp;
			let si = idx >> 5u;
			let sw = sc[si >> 1u];
			return q8x4(codes[idx >> 2u], f16d(select(sw & 0xFFFFu, sw >> 16u, (si & 1u) == 1u)));
		}
		fn px(r: u32, m: u32, ci: u32, kt: u32, kh: u32, kw: u32) -> f32 {
			if (r >= m) { return 0.0; }
			let HW = p.H * p.W;
			let t = r / HW; let rem = r - t * HW; let y = rem / p.W; let x = rem - y * p.W;
			let it = clamp(i32(t) + i32(kt) - 1, 0, i32(p.T) - 1);
			let iy = i32(y) + i32(kh) - 1; let ix = i32(x) + i32(kw) - 1;
			if (iy < 0 || ix < 0 || iy >= i32(p.H) || ix >= i32(p.W)) { return 0.0; }
			return inp[((ci * p.T + u32(it)) * p.H + u32(iy)) * p.W + u32(ix)];
		}
		fn st(r: u32, col: u32, m: u32, v: f32) {
			if (r < m && col < p.Cout) { o[col * m + r] = v + bias[col]; }
		}
		fn st4(r: u32, c0: u32, m: u32, v: vec4<f32>) {
			st(r, c0, m, v.x); st(r, c0 + 1u, m, v.y); st(r, c0 + 2u, m, v.z); st(r, c0 + 3u, m, v.w);
		}
		@compute @workgroup_size(256)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
			let m = p.T * p.H * p.W;
			let k = p.Cin * 27u;
			let row0 = wid.y * 64u;
			let col0 = wid.x * 128u;
			let wCG = (tid >> 2u) & 31u; let wKq = tid & 3u;
			let tA = tid - 128u;
			let tr = (tid >> 4u) * 4u; let tc = (tid & 15u) * 8u;
			var r00 = vec4<f32>(0.0); var r01 = vec4<f32>(0.0);
			var r10 = vec4<f32>(0.0); var r11 = vec4<f32>(0.0);
			var r20 = vec4<f32>(0.0); var r21 = vec4<f32>(0.0);
			var r30 = vec4<f32>(0.0); var r31 = vec4<f32>(0.0);
			let nTiles = (k + 15u) / 16u;
			for (var t = 0u; t < nTiles; t = t + 1u) {
				let kk = t * 16u;
				if (tid < 128u) {
					let kp = kk + wKq * 4u;
					let cBase = col0 + wCG * 4u;
					var v0 = vec4<f32>(0.0); var v1 = vec4<f32>(0.0); var v2 = vec4<f32>(0.0); var v3 = vec4<f32>(0.0);
					if (kp < k) {
						v0 = wvec(cBase, kp, k); v1 = wvec(cBase + 1u, kp, k);
						v2 = wvec(cBase + 2u, kp, k); v3 = wvec(cBase + 3u, kp, k);
					}
					let wb = (wKq * 4u) * 32u + wCG;
					Wsv[wb] = vec4<f32>(v0.x, v1.x, v2.x, v3.x);
					Wsv[wb + 32u] = vec4<f32>(v0.y, v1.y, v2.y, v3.y);
					Wsv[wb + 64u] = vec4<f32>(v0.z, v1.z, v2.z, v3.z);
					Wsv[wb + 96u] = vec4<f32>(v0.w, v1.w, v2.w, v3.w);
				} else {
					for (var q = 0u; q < 2u; q = q + 1u) {
						let slot = tA * 2u + q;
						let aK = slot >> 4u; let aRG = slot & 15u;
						let kp = kk + aK;
						let ar = row0 + aRG * 4u;
						var av = vec4<f32>(0.0);
						if (kp < k) {
							let ci = kp / 27u; let rr = kp - ci * 27u;
							let kt = rr / 9u; let kh = (rr / 3u) % 3u; let kw = rr % 3u;
							av = vec4<f32>(px(ar, m, ci, kt, kh, kw), px(ar + 1u, m, ci, kt, kh, kw), px(ar + 2u, m, ci, kt, kh, kw), px(ar + 3u, m, ci, kt, kh, kw));
						}
						Asv[aK * 16u + aRG] = av;
					}
				}
				workgroupBarrier();
				for (var i = 0u; i < 16u; i = i + 1u) {
					let avc = Asv[i * 16u + (tr >> 2u)];
					let wb2 = i * 32u + (tc >> 2u);
					let wv0 = Wsv[wb2]; let wv1 = Wsv[wb2 + 1u];
					r00 = fma(vec4<f32>(avc.x), wv0, r00); r01 = fma(vec4<f32>(avc.x), wv1, r01);
					r10 = fma(vec4<f32>(avc.y), wv0, r10); r11 = fma(vec4<f32>(avc.y), wv1, r11);
					r20 = fma(vec4<f32>(avc.z), wv0, r20); r21 = fma(vec4<f32>(avc.z), wv1, r21);
					r30 = fma(vec4<f32>(avc.w), wv0, r30); r31 = fma(vec4<f32>(avc.w), wv1, r31);
				}
				workgroupBarrier();
			}
			let gr = row0 + tr; let gc = col0 + tc;
			st4(gr, gc, m, r00); st4(gr, gc + 4u, m, r01);
			st4(gr + 1u, gc, m, r10); st4(gr + 1u, gc + 4u, m, r11);
			st4(gr + 2u, gc, m, r20); st4(gr + 2u, gc + 4u, m, r21);
			st4(gr + 3u, gc, m, r30); st4(gr + 3u, gc + 4u, m, r31);
		}`,attention_bias:`
		struct P { L: u32, H: u32, DK: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read> bias: array<f32>;
		@group(0) @binding(5) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.L * p.H) { return; }
			let i = idx / p.H; let h = idx % p.H;
			let D = p.H * p.DK;
			var sc: array<f32, 256>;
			var mx = -3.0e38;
			for (var j = 0u; j < p.L; j = j + 1u) {
				var acc = 0.0;
				for (var d = 0u; d < p.DK; d = d + 1u) { acc = acc + q[i * D + h * p.DK + d] * k[j * D + h * p.DK + d]; }
				let sv = acc + bias[(h * p.L + i) * p.L + j];
				sc[j] = sv; mx = max(mx, sv);
			}
			var den = 0.0;
			for (var j = 0u; j < p.L; j = j + 1u) { let e = exp(sc[j] - mx); sc[j] = e; den = den + e; }
			let inv = 1.0 / den;
			for (var d = 0u; d < p.DK; d = d + 1u) {
				var acc = 0.0;
				for (var j = 0u; j < p.L; j = j + 1u) { acc = acc + sc[j] * v[j * D + h * p.DK + d]; }
				o[i * D + h * p.DK + d] = acc * inv;
			}
		}`,rope_ltx:`
		struct P { rows: u32, half: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> cs: array<f32>;
		@group(0) @binding(3) var<storage, read> sn: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.rows * p.half) { return; }
			let x0 = x[2u * i]; let x1 = x[2u * i + 1u]; let c = cs[i]; let s = sn[i];
			o[2u * i] = x0 * c - x1 * s;
			o[2u * i + 1u] = x1 * c + x0 * s;
		}`,ltx_modulate:`
		struct P { rows: u32, dim: u32, shiftOff: u32, scaleOff: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> ada: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.rows * p.dim) { return; }
			let c = i % p.dim;
			o[i] = x[i] * (1.0 + ada[p.scaleOff + c]) + ada[p.shiftOff + c];
		}`,ltx_gated_add:`
		struct P { rows: u32, dim: u32, gateOff: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> y: array<f32>;
		@group(0) @binding(3) var<storage, read> ada: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let i = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (i >= p.rows * p.dim) { return; }
			o[i] = x[i] + ada[p.gateOff + (i % p.dim)] * y[i];
		}`,ltx_norm_act:`
		struct P { C: u32, S: u32, shiftOff: u32, scaleOff: u32, eps: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> ada: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let s = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (s >= p.S) { return; }
			var ss = 0.0;
			for (var c = 0u; c < p.C; c = c + 1u) { let v = x[c * p.S + s]; ss = ss + v * v; }
			let inv = inverseSqrt(ss / f32(p.C) + p.eps);
			for (var c = 0u; c < p.C; c = c + 1u) {
				let v = x[c * p.S + s] * inv * (1.0 + ada[p.scaleOff + c]) + ada[p.shiftOff + c];
				o[c * p.S + s] = v / (1.0 + exp(-v));
			}
		}`,ltx_d2s:`
		struct P { C: u32, T: u32, H: u32, W: u32, Cres: u32, hasRes: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> cv: array<f32>;
		@group(0) @binding(2) var<storage, read> res: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let OT = 2u * p.T - 1u; let OH = 2u * p.H; let OW = 2u * p.W;
			if (idx >= p.C * OT * OH * OW) { return; }
			let ox = idx % OW; let oy = (idx / OW) % OH; let ot = (idx / (OW * OH)) % OT; let c = idx / (OW * OH * OT);
			let f = ot + 1u; let t = f / 2u; let stt = f % 2u;
			let h = oy / 2u; let sh = oy % 2u; let w = ox / 2u; let sw = ox % 2u;
			let HW = p.H * p.W;
			let cin = ((c * 2u + stt) * 2u + sh) * 2u + sw;
			var v = cv[(cin * p.T + t) * HW + h * p.W + w];
			if (p.hasRes == 1u) {
				let cr = c % (p.Cres / 8u);
				let rin = ((cr * 2u + stt) * 2u + sh) * 2u + sw;
				v = v + res[(rin * p.T + t) * HW + h * p.W + w];
			}
			o[idx] = v;
		}`,ltx_unpatchify:`
		struct P { C: u32, T: u32, H: u32, W: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			let OH = 4u * p.H; let OW = 4u * p.W;
			if (idx >= p.C * p.T * OH * OW) { return; }
			let ox = idx % OW; let oy = (idx / OW) % OH; let t = (idx / (OW * OH)) % p.T; let c = idx / (OW * OH * p.T);
			let h = oy / 4u; let pb = oy % 4u; let w = ox / 4u; let pa = ox % 4u;
			let cin = (c * 4u + pa) * 4u + pb;
			o[idx] = x[(cin * p.T + t) * p.H * p.W + h * p.W + w];
		}`,video_motion_gather:`
		struct P { F: u32, C: u32, S: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> inp: array<f32>;
		@group(0) @binding(2) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.S * p.F * p.C) { return; }
			let c = idx % p.C;
			let r = idx / p.C;          // s\xB7F + f
			let f = r % p.F;
			let s = r / p.F;
			o[idx] = inp[f * p.C * p.S + c * p.S + s];
		}`,video_motion_scatter:`
		struct P { F: u32, C: u32, S: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> h: array<f32>;
		@group(0) @binding(2) var<storage, read> res: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.F * p.C * p.S) { return; }
			let s = idx % p.S;
			let t = idx / p.S;
			let c = t % p.C;
			let f = t / p.C;
			o[idx] = h[(s * p.F + f) * p.C + c] + res[idx];
		}`,video_add_pe:`
		struct P { F: u32, C: u32, S: u32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> x: array<f32>;
		@group(0) @binding(2) var<storage, read> pe: array<f32>;
		@group(0) @binding(3) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let idx = (wid.y * nwg.x + wid.x) * 64u + lid.x;
			if (idx >= p.S * p.F * p.C) { return; }
			let c = idx % p.C;
			let f = (idx / p.C) % p.F;
			o[idx] = x[idx] + pe[f * p.C + c];
		}`,attn_temporal:`
		struct P { S: u32, F: u32, heads: u32, hd: u32, scale: f32 };
		@group(0) @binding(0) var<uniform> p: P;
		@group(0) @binding(1) var<storage, read> q: array<f32>;
		@group(0) @binding(2) var<storage, read> k: array<f32>;
		@group(0) @binding(3) var<storage, read> v: array<f32>;
		@group(0) @binding(4) var<storage, read_write> o: array<f32>;
		@compute @workgroup_size(64)
		fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
			let unit = (wid.y * nwg.x + wid.x) * 64u + lid.x; // (ligne\xB7heads + t\xEAte)
			if (unit >= p.S * p.F * p.heads) { return; }
			let h = unit % p.heads;
			let r = unit / p.heads;      // s\xB7F + ti
			let s = r / p.F;
			let C = p.heads * p.hd;
			let blockBase = s * p.F;     // 1re ligne du bloc s
			let qBase = r * C + h * p.hd;
			var m = -3.0e38;
			for (var tj = 0u; tj < p.F; tj = tj + 1u) {
				let kB = (blockBase + tj) * C + h * p.hd;
				var dot = 0.0;
				for (var d = 0u; d < p.hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				m = max(m, dot * p.scale);
			}
			for (var d = 0u; d < p.hd; d = d + 1u) { o[qBase + d] = 0.0; }
			var denom = 0.0;
			for (var tj = 0u; tj < p.F; tj = tj + 1u) {
				let kB = (blockBase + tj) * C + h * p.hd;
				var dot = 0.0;
				for (var d = 0u; d < p.hd; d = d + 1u) { dot = dot + q[qBase + d] * k[kB + d]; }
				let w = exp(dot * p.scale - m);
				denom = denom + w;
				let vB = (blockBase + tj) * C + h * p.hd;
				for (var d = 0u; d < p.hd; d = d + 1u) { o[qBase + d] = o[qBase + d] + w * v[vB + d]; }
			}
			let inv = 1.0 / denom;
			for (var d = 0u; d < p.hd; d = d + 1u) { o[qBase + d] = o[qBase + d] * inv; }
		}`}});var Ca,Ra=V(()=>{"use strict";Ca={dspark_markov:`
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
			// \u2500\u2500 w1[prev] \u2192 mk : voie t = sous-bloc t/8, mot t%8 (4 valeurs) \u2500\u2500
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
			// \u2500\u2500 une ligne de w2 par voie \u2500\u2500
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
		}`}});function Ta(r,n,t,e,a){let s=(u,o,c)=>{if(!u.includes(o))throw new Error(`moeGemv : motif absent \xAB ${o} \xBB`);return u.replace(o,c)},i=s(r,"@group(0) @binding(3) var<storage, read_write> c: array<f32>;",`@group(0) @binding(3) var<storage, read_write> c: array<f32>;
		@group(0) @binding(4) var<storage, read> ids: array<u32>;`);return i=s(i,"let col = wid.y * d.stride + wid.x;",`let col = wid.y * d.stride + wid.x;
			let slot = wid.z; let ex = ids[slot]; let arow = slot / d.m;`),i=s(i,n,t),i=s(i,e,a),s(i,"if (tid == 0u && col < d.n) { c[col] = part[0]; }","if (tid == 0u && col < d.n) { c[slot * d.n + col] = part[0]; }")}function Ea(r,n){return`
	struct Dims { S: u32, k: u32, n: u32, aDiv: u32 };
	@group(0) @binding(0) var<uniform> d: Dims;
	@group(0) @binding(1) var<storage, read> a: array<f32>;
	@group(0) @binding(2) var<storage, read> q: array<u32>;
	@group(0) @binding(3) var<storage, read_write> c: array<f32>;
	@group(0) @binding(4) var<storage, read> perm: array<u32>;
	@group(0) @binding(5) var<storage, read> off: array<u32>;
	var<workgroup> As: array<f32, 512>;   // [16 k][32 cases]
	var<workgroup> Ws: array<f32, 1024>;  // [16 k][64 colonnes]
	var<workgroup> mOff: u32;
	var<workgroup> mEnd: u32;
	fn f16d(h: u32) -> f32 {
		let s = (h >> 15u) & 1u; let e = (h >> 10u) & 0x1Fu; let mm = h & 0x3FFu; var v: f32;
		if (e == 0u) { v = f32(mm) * 5.9604645e-8; } else if (e == 31u) { v = 65504.0; }
		else { v = (1.0 + f32(mm) / 1024.0) * pow(2.0, f32(e) - 15.0); }
		return select(v, -v, s == 1u);
	}
	${n}
	@compute @workgroup_size(256)
	fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
		let ex = wid.z;
		// Bornes lues par un thread puis diffus\xE9es par workgroupUniformLoad : la sortie anticip\xE9e qui
		// suit doit \xEAtre UNIFORME (les barri\xE8res de la boucle l'exigent \u2014 analyse d'uniformit\xE9 WGSL).
		if (tid == 0u) { mOff = off[ex]; mEnd = off[ex + 1u]; }
		let o0 = workgroupUniformLoad(&mOff);
		let cnt = workgroupUniformLoad(&mEnd) - o0;
		let row0 = wid.y * 32u;
		if (row0 >= cnt) { return; }
		let k = d.k; let n = d.n;
		let col0 = wid.x * 64u;
		let aRow = tid >> 3u; let aK = (tid & 7u) * 2u;
		let aOk = row0 + aRow < cnt;
		var aBase = 0u;
		if (aOk) { aBase = (perm[o0 + row0 + aRow] / d.aDiv) * k; }
		let wCol = tid >> 2u; let wK = (tid & 3u) * 4u;
		let wGCol = col0 + wCol;
		let tr = (tid >> 4u) * 2u; let tc = (tid & 15u) * 4u;
		var acc0 = 0.0; var acc1 = 0.0; var acc2 = 0.0; var acc3 = 0.0;
		var acc4 = 0.0; var acc5 = 0.0; var acc6 = 0.0; var acc7 = 0.0;
		for (var kk = 0u; kk < k; kk = kk + 16u) {
			As[aK * 32u + aRow] = select(0.0, a[aBase + kk + aK], aOk);
			As[(aK + 1u) * 32u + aRow] = select(0.0, a[aBase + kk + aK + 1u], aOk);
			var v = vec4<f32>(0.0);
			if (wGCol < n) { v = ${r}(ex * n + wGCol, kk + wK); }
			Ws[wK * 64u + wCol] = v.x;
			Ws[(wK + 1u) * 64u + wCol] = v.y;
			Ws[(wK + 2u) * 64u + wCol] = v.z;
			Ws[(wK + 3u) * 64u + wCol] = v.w;
			workgroupBarrier();
			for (var i = 0u; i < 16u; i = i + 1u) {
				let ab = i * 32u + tr; let wb = i * 64u + tc;
				let av0 = As[ab]; let av1 = As[ab + 1u];
				let wv0 = Ws[wb]; let wv1 = Ws[wb + 1u]; let wv2 = Ws[wb + 2u]; let wv3 = Ws[wb + 3u];
				acc0 = acc0 + av0 * wv0; acc1 = acc1 + av0 * wv1; acc2 = acc2 + av0 * wv2; acc3 = acc3 + av0 * wv3;
				acc4 = acc4 + av1 * wv0; acc5 = acc5 + av1 * wv1; acc6 = acc6 + av1 * wv2; acc7 = acc7 + av1 * wv3;
			}
			workgroupBarrier();
		}
		let gc = col0 + tc;
		if (row0 + tr < cnt) {
			let s = perm[o0 + row0 + tr];
			if (gc < n) { c[s * n + gc] = acc0; }
			if (gc + 1u < n) { c[s * n + gc + 1u] = acc1; }
			if (gc + 2u < n) { c[s * n + gc + 2u] = acc2; }
			if (gc + 3u < n) { c[s * n + gc + 3u] = acc3; }
		}
		if (row0 + tr + 1u < cnt) {
			let s = perm[o0 + row0 + tr + 1u];
			if (gc < n) { c[s * n + gc] = acc4; }
			if (gc + 1u < n) { c[s * n + gc + 1u] = acc5; }
			if (gc + 2u < n) { c[s * n + gc + 2u] = acc6; }
			if (gc + 3u < n) { c[s * n + gc + 3u] = acc7; }
		}
	}`}var We,La=V(()=>{"use strict";ca();ir();pa();ha();ba();wa();ka();_a();Aa();Ua();Ba();Fa();Oa();Ra();We={...ua,...la,...da,...ma,...ga,...va,...ya,...xa,...Ga,...Pa,...qa,...Sa,...Ma,...Ca};We.moe_q4k_vec=Ta(We.matmul_t_q4k_vec,"let rowBase = col * (d.k / 256u) * 36u;","let rowBase = (ex * d.n + col) * (d.k / 256u) * 36u;","let aBase = g * 8u;","let aBase = arow * (d.k / 4u) + g * 8u;");We.moe_q6k_vec=Ta(We.matmul_t_q6k_vec,"let rowBase = col * nBlk * 210u;","let rowBase = (ex * d.n + col) * nBlk * 210u;","let aB = b * 256u + half * 128u;","let aB = arow * d.k + b * 256u + half * 128u;");We.moe_group=`
	struct P { S: u32, E: u32 };
	@group(0) @binding(0) var<uniform> p: P;
	@group(0) @binding(1) var<storage, read> ids: array<u32>;
	@group(0) @binding(2) var<storage, read_write> perm: array<u32>;
	@group(0) @binding(3) var<storage, read_write> off: array<u32>;
	var<workgroup> cnt: array<u32, 512>;
	@compute @workgroup_size(256)
	fn main(@builtin(local_invocation_index) tid: u32) {
		for (var e = tid; e < p.E; e = e + 256u) {
			var c = 0u;
			for (var s = 0u; s < p.S; s = s + 1u) { if (ids[s] == e) { c = c + 1u; } }
			cnt[e] = c;
		}
		workgroupBarrier();
		if (tid == 0u) {
			var acc = 0u;
			for (var e = 0u; e < p.E; e = e + 1u) { off[e] = acc; acc = acc + cnt[e]; }
			off[p.E] = acc;
		}
		workgroupBarrier();
		for (var e = tid; e < p.E; e = e + 256u) {
			var o = off[e];
			for (var s = 0u; s < p.S; s = s + 1u) { if (ids[s] == e) { perm[o] = s; o = o + 1u; } }
		}
	}`;We.moe_q4k_grouped=Ea("dq4",`
	fn byteAt(base: u32, i: u32) -> u32 { return (q[base + (i >> 2u)] >> ((i & 3u) * 8u)) & 0xFFu; }
	fn dq4(row: u32, kidx: u32) -> vec4<f32> {
		let base = row * (d.k / 256u) * 36u + (kidx / 256u) * 36u;
		let j = (kidx % 256u) / 32u; let l = kidx % 32u;
		let dm = q[base];
		var sc6: u32; var mn6: u32;
		if (j < 4u) { sc6 = byteAt(base, 4u + j) & 63u; mn6 = byteAt(base, 8u + j) & 63u; }
		else {
			sc6 = (byteAt(base, 8u + j) & 0xFu) | ((byteAt(base, j) >> 6u) << 4u);
			mn6 = (byteAt(base, 8u + j) >> 4u) | ((byteAt(base, 4u + j) >> 6u) << 4u);
		}
		let word = q[base + 4u + (j >> 1u) * 8u + (l >> 2u)] >> ((j & 1u) * 4u);
		let nib = vec4<f32>(f32(word & 0xFu), f32((word >> 8u) & 0xFu), f32((word >> 16u) & 0xFu), f32((word >> 24u) & 0xFu));
		return f16d(dm & 0xFFFFu) * f32(sc6) * nib - vec4<f32>(f16d(dm >> 16u) * f32(mn6));
	}`);We.moe_q6k_grouped=Ea("dq6",`
	fn gb(i: u32) -> u32 { return (q[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu; }
	fn si8(b: u32) -> f32 { let s = i32(b); return f32(select(s, s - 256, s > 127)); }
	fn dq6one(base: u32, t: u32) -> f32 {
		let half = t / 128u; let tt = t % 128u; let qd = tt / 32u; let l = tt % 32u;
		let qlb = gb(base + half * 64u + l + (qd & 1u) * 32u);
		let lo = select(qlb & 0xFu, qlb >> 4u, qd >= 2u);
		let hi = (gb(base + 128u + half * 32u + l) >> (2u * qd)) & 3u;
		let sc = si8(gb(base + 192u + half * 8u + l / 16u + 2u * qd));
		return sc * f32(i32(lo | (hi << 4u)) - 32);
	}
	fn dq6(row: u32, kidx: u32) -> vec4<f32> {
		let base = row * (d.k / 256u) * 210u + (kidx / 256u) * 210u;
		let t = kidx % 256u;
		let dd = f16d(gb(base + 208u) | (gb(base + 209u) << 8u));
		return dd * vec4<f32>(dq6one(base, t), dq6one(base, t + 1u), dq6one(base, t + 2u), dq6one(base, t + 3u));
	}`);We.rmsnorm_grouped=`
	struct P { rows: u32, dim: u32, groups: u32, eps: f32 };
	@group(0) @binding(0) var<uniform> p: P;
	@group(0) @binding(1) var<storage, read> x: array<f32>;
	@group(0) @binding(2) var<storage, read> w: array<f32>;
	@group(0) @binding(3) var<storage, read_write> o: array<f32>;
	var<workgroup> part: array<f32, 64>;
	@compute @workgroup_size(64)
	fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
		let seg = wid.x;
		let r = seg / p.groups; let g = seg % p.groups;
		let gs = p.dim / p.groups;
		let base = r * p.dim + g * gs;
		var ss = 0.0;
		for (var i = lid.x; i < gs; i = i + 64u) { let v = x[base + i]; ss = ss + v * v; }
		part[lid.x] = ss;
		workgroupBarrier();
		for (var s = 32u; s > 0u; s = s >> 1u) {
			if (lid.x < s) { part[lid.x] = part[lid.x] + part[lid.x + s]; }
			workgroupBarrier();
		}
		let inv = 1.0 / sqrt(part[0] / f32(gs) + p.eps);
		for (var i = lid.x; i < gs; i = i + 64u) { o[base + i] = x[base + i] * inv * w[g * gs + i]; }
	}`});function Da(r){let n=[`temps GPU mesur\xE9 : ${r.totalMs.toFixed(1)} ms sur ${r.samples} passes horodat\xE9es`+(r.dropped?` (+${r.dropped} non mesur\xE9es)`:"")+` \xB7 quantification ~${r.quantumUs} \xB5s`,"kernel                          tirs      total ms   moyenne \xB5s   part"];for(let t of r.passes)n.push(`${t.name.padEnd(30)}${String(t.calls).padStart(6)}${t.totalMs.toFixed(1).padStart(12)}${t.meanUs.toFixed(1).padStart(13)}${(t.share*100).toFixed(1).padStart(7)}%`+(t.reliable?"":"  \u26A0\uFE0F < 50 tirs, non concluant"));return n.join(`
`)}var sr,Yr=V(()=>{"use strict";sr=class{constructor(n){this.sets=[];this.cur=0;this.next=0;this.names=[];this.acc=new Map;this.dropped=0;this.pending=[];this.fenetre=0;this.device=n;let t=globalThis;for(let e=0;e<2;e++)this.sets.push({qs:n.createQuerySet({type:"timestamp",count:4096}),resolve:n.createBuffer({size:4096*8,usage:t.GPUBufferUsage.QUERY_RESOLVE|t.GPUBufferUsage.COPY_SRC}),read:n.createBuffer({size:4096*8,usage:t.GPUBufferUsage.COPY_DST|t.GPUBufferUsage.MAP_READ}),busy:!1})}slot(n){if(this.next+2>4096&&(this.rotate(),this.next+2>4096))return this.dropped++,null;let t=this.sets[this.cur];if(t.busy)return this.dropped++,null;let e=this.next;return this.next+=2,this.names.push(n),{querySet:t.qs,beginningOfPassWriteIndex:e,endOfPassWriteIndex:e+1}}rotate(){let n=this.cur,t=this.sets[n],e=this.names,a=this.next;if(this.cur=(this.cur+1)%2,this.next=0,this.names=[],!a||t.busy)return;t.busy=!0;let s=this.fenetre,i=this.device.createCommandEncoder();i.resolveQuerySet(t.qs,0,a,t.resolve,0),i.copyBufferToBuffer(t.resolve,0,t.read,0,a*8),this.device.queue.submit([i.finish()]);let u=globalThis,o=t.read.mapAsync(u.GPUMapMode.READ,0,a*8).then(()=>{let c=new BigUint64Array(t.read.getMappedRange(0,a*8).slice(0));if(t.read.unmap(),s===this.fenetre)for(let l=0;l<e.length;l++){let d=c[l*2],f=c[l*2+1];if(!d||!f||f<=d)continue;let p=Number(f-d),m=this.acc.get(e[l]);m?(m.calls++,m.ns+=p):this.acc.set(e[l],{calls:1,ns:p})}}).catch(()=>{}).finally(()=>{t.busy=!1});this.pending.push(o)}async report(){this.rotate();let n=this.pending;this.pending=[],await Promise.all(n);let t=0,e=0;for(let s of this.acc.values())t+=s.ns,e+=s.calls;return{passes:[...this.acc.entries()].map(([s,i])=>({name:s,calls:i.calls,totalMs:i.ns/1e6,meanUs:i.ns/i.calls/1e3,share:t?i.ns/t:0,reliable:i.calls>=50})).sort((s,i)=>i.totalMs-s.totalMs),totalMs:t/1e6,samples:e,dropped:this.dropped,quantumUs:100}}reset(){this.fenetre++,this.acc.clear(),this.dropped=0}destroy(){for(let n of this.sets)try{n.qs.destroy(),n.resolve.destroy(),n.read.destroy()}catch{}this.sets=[]}}});function Ka(r){let n=globalThis,t=()=>performance.now(),e=[],a=null,s=[],i=new WeakMap,u=r.createCommandEncoder.bind(r);r.createCommandEncoder=m=>{let h=u(m),g={t0:t(),tSubmit:0,submitMs:0,tDone:0,passes:0,binds:0,bindMs:0,layouts:0,layoutMs:0,writes:0,writeBytes:0,writeMs:0};a=g;let b=h.beginComputePass.bind(h);h.beginComputePass=w=>(g.passes++,b(w));let v=h.finish.bind(h);return h.finish=w=>{let y=v(w);return i.set(y,g),y},h};let o=r.createBindGroup.bind(r);r.createBindGroup=m=>{let h=t(),g=o(m);return a&&(a.binds++,a.bindMs+=t()-h),g};let c=r.createComputePipeline.bind(r);r.createComputePipeline=m=>{let h=c(m),g=h.getBindGroupLayout.bind(h);return h.getBindGroupLayout=b=>{let v=t(),w=g(b);return a&&(a.layouts++,a.layoutMs+=t()-v),w},h};let l=r.queue,d=l.writeBuffer.bind(l);l.writeBuffer=(...m)=>{let h=t();d(...m),a&&(a.writes++,a.writeBytes+=m[4]!==void 0?m[4]*(m[2]?.BYTES_PER_ELEMENT??1):m[2]?.byteLength??0,a.writeMs+=t()-h)};let f=l.submit.bind(l);l.submit=m=>{let h=t();f(m);let g=t()-h;for(let b of m){let v=i.get(b);v&&(v.tSubmit=h,v.submitMs=g,e.push(v),s.push(v),v===a&&(a=null))}e.length>5e4&&(e=e.slice(-25e3))};let p=r.createBuffer.bind(r);r.createBuffer=m=>{let h=p(m);if(m&&m.usage&n.GPUBufferUsage.MAP_READ){let g=h.mapAsync.bind(h);h.mapAsync=(...b)=>{let v=s;return s=[],g(...b).then(w=>{let y=t();for(let _ of v)_.tDone||(_.tDone=y);return w})}}return h},n.__encStat={reset(){e=[],s=[],a=null},frames(){return e.map(m=>({...m}))}},console.info("[webgpu] ?encstat=1 : chronom\xE9trage CPU par trame ACTIF \u2014 __encStat.frames()")}var ja=V(()=>{"use strict"});var or,Wa=V(()=>{"use strict";or=class{constructor(n){this.queue=n;this.seq=0;this.watching=!1;this.busySince=0;this.busyMs=0;this.windowStart=performance.now();this.dead=!1;let t=n.submit.bind(n);n.submit=e=>{t(e),this.onSubmit()}}onSubmit(){this.seq++,!(this.watching||this.dead)&&(this.watching=!0,this.busySince||(this.busySince=performance.now()),this.watch())}async watch(){for(;;){let n=this.seq;try{await this.queue.onSubmittedWorkDone()}catch{this.dead=!0}if(this.dead||this.seq===n)break}this.busySince&&(this.busyMs+=performance.now()-this.busySince),this.busySince=0,this.watching=!1}sample(){let n=performance.now(),t=this.busyMs;this.busySince&&(t+=n-this.busySince,this.busySince=n);let e=n-this.windowStart;return this.busyMs=0,this.windowStart=n,e>0?Math.max(0,Math.min(1,t/e)):0}}});function To(){if($a!==null)return $a;try{let r=globalThis.__brimkernSearch;if(typeof r=="string")return r}catch{}try{return typeof location<"u"?location.search:""}catch{return""}}function z(r){try{return new URLSearchParams(To()).get(r)}catch{return null}}var $a,st=V(()=>{"use strict";$a=null});var Lt,Ha=V(()=>{"use strict";Lt=class{constructor(n){this.device=n;this.parts=0;this.inner=n.createCommandEncoder()}beginComputePass(n){return this.inner.beginComputePass(n)}copyBufferToBuffer(...n){this.inner.copyBufferToBuffer(...n)}clearBuffer(...n){this.inner.clearBuffer(...n)}resolveQuerySet(...n){this.inner.resolveQuerySet(...n)}finish(n){return this.inner.finish(n)}submitPart(){this.device.queue.submit([this.finish()]),this.inner=this.device.createCommandEncoder(),this.parts++}}});function Ge(r){let n=r>>15&1,t=r>>10&31,e=r&1023,a;return t===0?a=e*59604645e-15:t===31?a=65504:a=(1+e/1024)*2**(t-15),n===1?-a:a}function ce(r){let n=new Float32Array(1),t=new Uint32Array(n.buffer);n[0]=r;let e=t[0],a=e>>16&32768,s=(e>>23&255)-127+15,i=e&8388607;return s<=0?a:s>=31?a|31743:(i=(i>>13)+(i>>12&1),i===1024&&(i=0,s+=1),a|s<<10|i&1023)}function ve(r,n){let t=new Float32Array(n*256),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*144,i=Ge(e.getUint16(s,!0)),u=Ge(e.getUint16(s+2,!0)),o=f=>{let p=m=>r[s+4+m];return f<4?[p(f)&63,p(f+4)&63]:[p(f+4)&15|p(f-4)>>6<<4,p(f+4)>>4|p(f)>>6<<4]},c=a*256,l=0,d=0;for(let f=0;f<256;f+=64){let[p,m]=o(l),h=i*p,g=u*m,[b,v]=o(l+1),w=i*b,y=u*v;for(let _=0;_<32;_++){let G=r[s+16+d+_];t[c+f+_]=h*(G&15)-g,t[c+f+32+_]=w*(G>>4)-y}d+=32,l+=2}}return t}function Dt(r){return r>127?r-256:r}function vt(r,n){let t=new Float32Array(n*32),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*34,i=Ge(e.getUint16(s,!0));for(let u=0;u<32;u++)t[a*32+u]=i*Dt(r[s+2+u])}return t}function wt(r,n){let t=new Float32Array(n*32),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*22,i=Ge(e.getUint16(s,!0)),u=e.getUint32(s+2,!0);for(let o=0;o<16;o++){let c=r[s+6+o],l=u>>>o<<4&16,d=u>>>o+12&16;t[a*32+o]=i*((c&15|l)-16),t[a*32+o+16]=i*((c>>4|d)-16)}}return t}function yt(r,n){let t=new Float32Array(n*32),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*18,i=Ge(e.getUint16(s,!0));for(let u=0;u<16;u++){let o=r[s+2+u];t[a*32+u]=i*((o&15)-8),t[a*32+u+16]=i*((o>>4)-8)}}return t}function kt(r,n){let t=new Float32Array(n*256),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*176,i=Ge(e.getUint16(s,!0)),u=Ge(e.getUint16(s+2,!0)),o=m=>{let h=g=>r[s+4+g];return m<4?[h(m)&63,h(m+4)&63]:[h(m+4)&15|h(m-4)>>6<<4,h(m+4)>>4|h(m)>>6<<4]},c=a*256,l=0,d=0,f=1,p=2;for(let m=0;m<256;m+=64){let[h,g]=o(l),b=i*h,v=u*g,[w,y]=o(l+1),_=i*w,G=u*y;for(let x=0;x<32;x++){let k=r[s+48+d+x],A=r[s+16+x];t[c+m+x]=b*((k&15)+(A&f?16:0))-v,t[c+m+32+x]=_*((k>>4)+(A&p?16:0))-G}d+=32,l+=2,f<<=2,p<<=2}}return t}function Be(r,n){let t=new Float32Array(n*256),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*210,i=Ge(e.getUint16(s+208,!0)),u=a*256;for(let o=0;o<2;o++){let c=s+o*64,l=s+128+o*32,d=s+192+o*8,f=u+o*128;for(let p=0;p<32;p++){let m=p/16|0,h=r[c+p],g=r[c+p+32],b=r[l+p],v=(h&15|(b>>0&3)<<4)-32,w=(g&15|(b>>2&3)<<4)-32,y=(h>>4|(b>>4&3)<<4)-32,_=(g>>4|(b>>6&3)<<4)-32;t[f+p]=i*Dt(r[d+m])*v,t[f+p+32]=i*Dt(r[d+m+2])*w,t[f+p+64]=i*Dt(r[d+m+4])*y,t[f+p+96]=i*Dt(r[d+m+6])*_}}}return t}function xt(r,n){let a=new Float32Array(n*256),s=0,i=new DataView(r.buffer,r.byteOffset);for(let u=0;u<n;u++){let o=u*110,c=Ge(i.getUint16(o+108,!0)),l=new Int32Array(4);for(let b=0;b<3;b++)l[b]=r[o+96+b*4]|r[o+96+b*4+1]<<8|r[o+96+b*4+2]<<16|r[o+96+b*4+3]<<24;let d=l[2];l[2]=l[0]>>>4&252645135|(d>>>4&50529027)<<4,l[3]=l[1]>>>4&252645135|(d>>>6&50529027)<<4,l[0]=l[0]&252645135|(d>>>0&50529027)<<4,l[1]=l[1]&252645135|(d>>>2&50529027)<<4;let f=new Int8Array(l.buffer),p=0,m=o+32,h=o,g=1;for(let b=0;b<256;b+=128){let v=0;for(let w=0;w<4;w++){let y=c*(f[p++]-32);for(let G=0;G<16;G++){let x=r[m+G]>>>v&3,k=r[h+G]&g?0:4;a[s++]=y*(x-k)}let _=c*(f[p++]-32);for(let G=0;G<16;G++){let x=r[m+16+G]>>>v&3,k=r[h+16+G]&g?0:4;a[s++]=_*(x-k)}v+=2,g=g<<1&255}m+=32}}return a}function _t(r,n){let t=new Float32Array(n*32),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*20,i=Ge(e.getUint16(s,!0)),u=Ge(e.getUint16(s+2,!0)),o=a*32;for(let c=0;c<16;c++){let l=r[s+4+c];t[o+c]=(l&15)*i+u,t[o+c+16]=(l>>4)*i+u}}return t}function Jr(r,n,t=1024){for(let a=1;a<t;a*=2)for(let s=0;s<t;s+=2*a)for(let i=s;i<s+a;i++){let u=r[n+i],o=r[n+i+a];r[n+i]=u+o,r[n+i+a]=u-o}let e=1/Math.sqrt(t);for(let a=0;a<t;a++)r[n+a]*=e}function Zr(r,n,t,e,a){let s=new Float32Array(n*t);for(let i=0;i<n;i++){for(let u=0;u<t;u++){let o=u;if(a&&a.rep>1){let c=u%a.hd,l=Math.floor(u/a.hd);o=c+a.hd*(Math.floor(l/a.rep)+a.nk*(l%a.rep))}s[i*t+u]=r[i*t+o]*e[u]}for(let u=0;u<t;u+=1024)Jr(s,i*t+u)}return s}function en(r,n){let t=Float32Array.from(r);for(let e=0;e<t.length;e+=1024)Jr(t,e);for(let e=0;e<t.length;e++)t[e]*=n[e];return t}function ur(r,n){let t=new Float32Array(n),e=new Uint32Array(t.buffer),a=new DataView(r.buffer,r.byteOffset,n*2);for(let s=0;s<n;s++)e[s]=a.getUint16(s*2,!0)<<16;return t}function Te(r,n){let t=new Float32Array(n*128),e=new DataView(r.buffer,r.byteOffset);for(let a=0;a<n;a++){let s=a*34,i=Ge(e.getUint16(s,!0)),u=a*128;for(let o=0;o<128;o++)t[u+o]=((r[s+2+(o>>2)]>>(o&3)*2&3)-1)*i}return t}function Na(r,n,t,e,a,s,i,u){let o=s*i,c=a*o,l=new Float32Array(u*c);for(let d=0;d<u;d++)for(let f=0;f<a;f++)for(let p=0;p<s;p++)for(let m=0;m<i;m++){let h=t[d];for(let g=0;g<e;g++)for(let b=0;b<3;b++){let v=Math.min(Math.max(f+b-1,0),a-1);for(let w=0;w<3;w++){let y=p+w-1;if(!(y<0||y>=s))for(let _=0;_<3;_++){let G=m+_-1;G<0||G>=i||(h+=r[((g*a+v)*s+y)*i+G]*n[(((d*e+g)*3+b)*3+w)*3+_])}}}l[d*c+f*o+p*i+m]=h}return l}function Qa(r,n,t,e,a,s,i){let u=new Float32Array(t*e);for(let o=0;o<e;o++){let c=0;for(let d=0;d<t;d++){let f=r[d*e+o];c+=f*f}let l=1/Math.sqrt(c/t+i);for(let d=0;d<t;d++){let f=r[d*e+o]*l*(1+n[s+d])+n[a+d];u[d*e+o]=f/(1+Math.exp(-f))}}return u}function tn(r,n,t,e,a,s,i){let u=2*e-1,o=2*a,c=2*s,l=a*s,d=new Float32Array(t*u*o*c);for(let f=0;f<t;f++)for(let p=0;p<u;p++)for(let m=0;m<o;m++)for(let h=0;h<c;h++){let g=p+1,b=g>>1,v=g&1,w=m>>1,y=m&1,_=h>>1,G=h&1,x=r[((((f*2+v)*2+y)*2+G)*e+b)*l+w*s+_];if(n){let k=f%(i/8);x+=n[((((k*2+v)*2+y)*2+G)*e+b)*l+w*s+_]}d[((f*u+p)*o+m)*c+h]=x}return d}function za(r,n,t,e,a){let s=4*e,i=4*a,u=e*a,o=new Float32Array(n*t*s*i);for(let c=0;c<n;c++)for(let l=0;l<t;l++)for(let d=0;d<s;d++)for(let f=0;f<i;f++){let p=(c*4+(f&3))*4+(d&3);o[((c*t+l)*s+d)*i+f]=r[(p*t+l)*u+(d>>2)*a+(f>>2)]}return o}function Ia(r,n,t,e,a,s,i,u,o,c){let l=(a-1)*o-2*c+u,d=(s-1)*o-2*c+u,f=new Float32Array(i*l*d);for(let p=0;p<i;p++)f.fill(t[p],p*l*d,(p+1)*l*d);for(let p=0;p<e;p++)for(let m=0;m<a;m++)for(let h=0;h<s;h++){let g=r[(p*a+m)*s+h];for(let b=0;b<i;b++)for(let v=0;v<u;v++)for(let w=0;w<u;w++){let y=m*o-c+v,_=h*o-c+w;y<0||_<0||y>=l||_>=d||(f[(b*l+y)*d+_]+=g*n[((p*i+b)*u+v)*u+w])}}return f}function Va(r,n,t,e){let a=new Float32Array(n*4*t*e),s=2*t,i=2*e;for(let u=0;u<n;u++)for(let o=0;o<s;o++)for(let c=0;c<i;c++)a[(u*s+o)*i+c]=r[((u*4+o%2*2+c%2)*t+(o>>1))*e+(c>>1)];return a}function rn(r,n,t,e,a,s){let i=new Float32Array(n*a*s),u=t/a,o=e/s;for(let c=0;c<n;c++)for(let l=0;l<a;l++)for(let d=0;d<s;d++){let f=Math.max((l+.5)*u-.5,0),p=Math.max((d+.5)*o-.5,0),m=Math.min(Math.floor(f),t-1),h=Math.min(Math.floor(p),e-1),g=Math.min(m+1,t-1),b=Math.min(h+1,e-1),v=f-m,w=p-h,y=c*t*e,_=r[y+m*e+h]*(1-w)+r[y+m*e+b]*w,G=r[y+g*e+h]*(1-w)+r[y+g*e+b]*w;i[(c*a+l)*s+d]=_*(1-v)+G*v}return i}function Ya(r,n,t,e,a,s){let i=e*a,u=new Float32Array(t*i);for(let o=0;o<i;o++){let c=Math.min(Math.max(o%a+n[s*i+o],0),a-1),l=Math.min(Math.max(Math.floor(o/a)+n[(s+1)*i+o],0),e-1),d=Math.floor(c),f=Math.floor(l),p=Math.min(d+1,a-1),m=Math.min(f+1,e-1),h=c-d,g=l-f;for(let b=0;b<t;b++){let v=b*i,w=r[v+f*a+d]*(1-h)+r[v+f*a+p]*h,y=r[v+m*a+d]*(1-h)+r[v+m*a+p]*h;u[v+o]=w*(1-g)+y*g}}return u}function ot(r,n,t,e,a){let s=new Float32Array(t*a);for(let i=0;i<t;i++)for(let u=0;u<a;u++){let o=0;for(let c=0;c<e;c++)o+=r[i*e+c]*n[c*a+u];s[i*a+u]=o}return s}function $e(r,n,t,e,a=1e-5,s=!1){let i=new Float32Array(t*e);for(let u=0;u<t;u++){let o=0;for(let l=0;l<e;l++)o+=r[u*e+l]**2;let c=1/Math.sqrt(o/e+a);for(let l=0;l<e;l++)i[u*e+l]=r[u*e+l]*c*(s?1+n[l]:n[l])}return i}function Xa(r,n,t,e,a,s,i){let u=new Float32Array(r.length),o=e/2,c=s[0],l=s[0]+s[1];for(let d=0;d<t;d++){let f=Math.floor(d/a),p=d*e;for(let m=0;m<o;m++){let h=m<c?0:m<l?1:2,b=n[f*3+h]/i**(2*m/e),v=Math.cos(b),w=Math.sin(b),y=r[p+m],_=r[p+m+o];u[p+m]=y*v-_*w,u[p+m+o]=_*v+y*w}}return u}function Kt(r,n,t,e,a=0,s=1e4,i){let u=new Float32Array(r.length),o=t/2;for(let c=0;c<n;c++){let l=a+Math.floor(c/e),d=c*t;for(let f=0;f<o;f++){let p=l/(s**(2*f/t)*(i?i[f]:1)),m=Math.cos(p),h=Math.sin(p),g=r[d+2*f],b=r[d+2*f+1];u[d+2*f]=g*m-b*h,u[d+2*f+1]=b*m+g*h}}return u}function Ja(r,n,t,e,a,s=0,i=1e4){let u=new Float32Array(r.length),o=e/2;for(let c=0;c<t;c++){let l=s+Math.floor(c/a),d=c*e;for(let f=0;f<o;f++){let p=l/(i**(2*f/e)*n[f]),m=Math.cos(p),h=Math.sin(p),g=r[d+f],b=r[d+f+o];u[d+f]=g*m-b*h,u[d+f+o]=b*m+g*h}}return u}function bt(r,n,t,e,a=0,s=1e4){let i=new Float32Array(r.length),u=t/2;for(let o=0;o<n;o++){let c=a+Math.floor(o/e),l=o*t;for(let d=0;d<u;d++){let f=c/s**(2*d/t),p=Math.cos(f),m=Math.sin(f),h=r[l+d],g=r[l+d+u];i[l+d]=h*p-g*m,i[l+d+u]=g*p+h*m}}return i}function Xr(r,n,t){return r.map((e,a)=>e+n[a%t])}function Ue(r,n,t,e,a,s,i,u=0,o,c=0,l=0){let d=new Float32Array(e*a*i),f=o??1/Math.sqrt(i),p=h=>c>0?c*Math.tanh(h/c):h,m=a/s;for(let h=0;h<e;h++)for(let g=0;g<a;g++){let b=Math.floor(g/m),v=(h*a+g)*i,w=u+h,y=l>0?Math.max(0,w+1-l):0,_=[],G=-1/0;for(let k=y;k<=w;k++){let A=(k*s+b)*i,U=0;for(let B=0;B<i;B++)U+=r[v+B]*n[A+B];let P=p(U*f);_[k]=P,P>G&&(G=P)}let x=0;for(let k=y;k<=w;k++)_[k]=Math.exp(_[k]-G),x+=_[k];for(let k=y;k<=w;k++){let A=_[k]/x,U=(k*s+b)*i;for(let P=0;P<i;P++)d[v+P]+=A*t[U+P]}}return d}function nn(r){return .5*r*(1+Math.tanh(.7978845608*(r+.044715*r*r*r)))}function cr(r,n,t){let{seq:e,d:a,nHeads:s,nKvHeads:i,headDim:u,ffn:o,ropeTheta:c,eps:l}=n,d=i*u,f=s*u,p=n.rmsGainOnePlus===!0,m=n.attnLogitSoftcap??0,h=$e(r,t.attnNorm,e,a,l,p),g=ot(h,t.wq,e,a,f),b=ot(h,t.wk,e,a,d),v=ot(h,t.wv,e,a,d);t.bq&&(g=Xr(g,t.bq,f)),t.bk&&(b=Xr(b,t.bk,d)),t.bv&&(v=Xr(v,t.bv,d)),t.qNorm&&(g=$e(g,t.qNorm,e*s,u,l,p)),t.kNorm&&(b=$e(b,t.kNorm,e*i,u,l,p));let w=bt(g,e*s,u,s,0,c),y=bt(b,e*i,u,i,0,c),_=Ue(w,y,v,e,s,i,u,0,n.attnScale,m),G=ot(_,t.wo,e,f,a);t.postAttnNorm&&(G=$e(G,t.postAttnNorm,e,a,l,p));let x=r.map((F,q)=>F+G[q]),k=$e(x,t.ffnNorm,e,a,l,p),A=ot(k,t.wgate,e,a,o),U=ot(k,t.wup,e,a,o),P=n.act==="gelu"?A.map((F,q)=>nn(F)*U[q]):A.map((F,q)=>F/(1+Math.exp(-F))*U[q]),B=ot(P,t.wdown,e,o,a);return t.postFfnNorm&&(B=$e(B,t.postFfnNorm,e,a,l,p)),x.map((F,q)=>F+B[q])}var Se=V(()=>{"use strict"});var Gt=V(()=>{"use strict"});function et(r){let n=new Float32Array(1),t=new Uint32Array(n.buffer);n[0]=r;let e=t[0],a=e>>16&32768,s=(e>>23&255)-127+15,i=e&8388607;if(s<=0){if(s<-10)return a;let o=(i|8388608)>>>0,c=14-s,l=o>>>c,d=o&(1<<c)-1,f=1<<c-1;return(d>f||d===f&&l&1)&&l++,a|l}return s>=31?a|31743:(i=(i>>13)+(i>>12&1),i===1024&&(i=0,s+=1),a|s<<10|i&1023)}function xe(r){let n=r>>15&1,t=r>>10&31,e=r&1023,a;return t===0?a=e*59604645e-15:t===31?a=e?NaN:1/0:a=(1+e/1024)*2**(t-15),n===1?-a:a}var At=V(()=>{"use strict"});function De(r){let n=r.length;if(n%He!==0)throw new Error(`q4web: length ${n} not a multiple of ${He}`);let t=n/He,e=new Uint8Array(n/2),a=new Uint16Array(t),s=new Uint16Array(t);for(let i=0;i<t;i++){let u=i*He,o=1/0,c=-1/0;for(let h=0;h<He;h++){let g=r[u+h];g<o&&(o=g),g>c&&(c=g)}let l=(c-o)/15||1e-8,d=et(l),f=et(o);a[i]=d,s[i]=f;let p=xe(d)||1e-8,m=xe(f);for(let h=0;h<He;h++){let g=Math.round((r[u+h]-m)/p);g=g<0?0:g>15?15:g;let b=u+h;(h&1)===0?e[b>>1]=g:e[b>>1]|=g<<4}}return{nibbles:e,scales:a,mins:s,nElems:n}}function Fe(r,n){let t=n/He,e=n/2,a=r.slice(0,e),s=new Uint16Array(t),i=new Uint16Array(t),u=new DataView(r.buffer,r.byteOffset);for(let o=0;o<t;o++)s[o]=u.getUint16(e+o*2,!0);for(let o=0;o<t;o++)i[o]=u.getUint16(e+t*2+o*2,!0);return{nibbles:a,scales:s,mins:i,nElems:n}}function be(r){let n=new Float32Array(r.nElems),t=r.nElems/He;for(let e=0;e<t;e++){let a=xe(r.scales[e]),s=xe(r.mins[e]),i=e*He;for(let u=0;u<He;u++){let o=i+u,c=r.nibbles[o>>1],l=(u&1)===0?c&15:c>>4;n[o]=l*a+s}}return n}var He,ut=V(()=>{"use strict";At();He=32});function Oe(r){let n=r.length;if(n%Ne!==0)throw new Error(`q8web: length ${n} not a multiple of ${Ne}`);let t=n/Ne,e=new Int8Array(n),a=new Uint16Array(t);for(let s=0;s<t;s++){let i=s*Ne,u=0;for(let d=0;d<Ne;d++){let f=Math.abs(r[i+d]);f>u&&(u=f)}let o=u/127||1e-8,c=et(o);a[s]=c;let l=xe(c)||1e-8;for(let d=0;d<Ne;d++){let f=Math.round(r[i+d]/l);f=f<-127?-127:f>127?127:f,e[i+d]=f}}return{codes:e,scales:a,nElems:n}}function Ce(r,n){let t=n/Ne,e=new Int8Array(r.buffer.slice(r.byteOffset,r.byteOffset+n)),a=new Uint16Array(t),s=new DataView(r.buffer,r.byteOffset);for(let i=0;i<t;i++)a[i]=s.getUint16(n+i*2,!0);return{codes:e,scales:a,nElems:n}}function ge(r){let n=new Float32Array(r.nElems),t=r.nElems/Ne;for(let e=0;e<t;e++){let a=xe(r.scales[e]),s=e*Ne;for(let i=0;i<Ne;i++)n[s+i]=r.codes[s+i]*a}return n}var Ne,ct=V(()=>{"use strict";At();Ne=32});function Za(r){return{fail:s=>(r.validationFailure=s,console.error("[selfValidate] FAILED at:",s,"(hasF16="+r.hasF16+")"),!1),close:(s,i)=>s.length===i.length&&s.every((u,o)=>Math.abs(u-i[o])<.001),rand:s=>Float32Array.from({length:s},()=>Math.random()*2-1),closeRel:(s,i,u=.003)=>s.length===i.length&&s.every((o,c)=>Math.abs(o-i[c])<=u*(1+Math.abs(i[c])))}}var ei=V(()=>{"use strict"});function ti(r){let n=r.length;if(n%Qe!==0)throw new Error(`q3web: length ${n} not a multiple of ${Qe}`);let t=n/Qe,e=new Uint32Array(n/16),a=new Uint32Array(n/32),s=new Uint16Array(t),i=new Uint16Array(t);for(let u=0;u<t;u++){let o=u*Qe,c=1/0,l=-1/0;for(let g=0;g<Qe;g++){let b=r[o+g];b<c&&(c=b),b>l&&(l=b)}let d=(l-c)/7||1e-8,f=et(d),p=et(c);s[u]=f,i[u]=p;let m=xe(f)||1e-8,h=xe(p);for(let g=0;g<Qe;g++){let b=Math.round((r[o+g]-h)/m);b=b<0?0:b>7?7:b;let v=o+g;e[v>>4]|=(b&3)<<(v&15)*2,a[v>>5]|=b>>2<<(v&31)}}return{lo:e,hi:a,scales:s,mins:i,nElems:n}}function Ee(r,n){let t=n/Qe,e=n/16,a=n/32,s=e*4,i=a*4,u=new DataView(r.buffer,r.byteOffset),o=new Uint32Array(e),c=new Uint32Array(a),l=new Uint16Array(t),d=new Uint16Array(t);for(let m=0;m<e;m++)o[m]=u.getUint32(m*4,!0);for(let m=0;m<a;m++)c[m]=u.getUint32(s+m*4,!0);let f=s+i,p=f+t*2;for(let m=0;m<t;m++)l[m]=u.getUint16(f+m*2,!0);for(let m=0;m<t;m++)d[m]=u.getUint16(p+m*2,!0);return{lo:o,hi:c,scales:l,mins:d,nElems:n}}function Ie(r){let n=new Float32Array(r.nElems),t=r.nElems/Qe;for(let e=0;e<t;e++){let a=xe(r.scales[e]),s=xe(r.mins[e]),i=e*Qe;for(let u=0;u<Qe;u++){let o=i+u,c=r.lo[o>>4]>>(o&15)*2&3|(r.hi[o>>5]>>(o&31)&1)<<2;n[o]=c*a+s}}return n}var Qe,Pt=V(()=>{"use strict";At();Qe=32});async function ai(r,n){let{fail:t,close:e,rand:a}=n,s=3,i=4,u=5,o=a(s*i),c=a(i*u),l=new Float32Array(s*u);for(let d=0;d<s;d++)for(let f=0;f<u;f++){let p=0;for(let m=0;m<i;m++)p+=o[d*i+m]*c[m*u+f];l[d*u+f]=p}if(!e(await r.matmul(o,c,s,i,u),l))return t("matmul");{let d=(p,m,h,g,b)=>{let v=new Float32Array(h*b);for(let w=0;w<h;w++)for(let y=0;y<b;y++){let _=0;for(let G=0;G<g;G++)_+=p[w*g+G]*m[y*g+G];v[w*b+y]=_}return v},f=async(p,m,h)=>{let g=a(p*m),b=a(h*m);return e(await r.matmulT(g,b,p,m,h),d(g,b,p,m,h))};if(!await f(3,8,5))return t("matmulT.vec4(3,8,5)");if(!await f(1,16,7))return t("matmulT.vec4(1,16,7)");if(!await f(2,6,4))return t("matmulT.scalar(2,6,4)");if(r.hasF16){let g=a(16),b=a(112),v=r.uploadGpuF16(b),w=await r.matmulT(g,v,1,16,7,!0),y=new Float32Array(7);for(let A=0;A<7;A++){let U=0;for(let P=0;P<16;P++)U+=g[P]*b[A*16+P];y[A]=U}v.destroy?.();let _=A=>A.length===y.length&&A.every((U,P)=>Math.abs(U-y[P])<=.03*(1+Math.abs(y[P])));if(!_(w))return t("matmulT.f16");let G=r.uploadGpu(b),x=r.f32ToF16Gpu(G,112),k=await r.matmulT(g,x,1,16,7,!0);if(G.destroy?.(),x.destroy?.(),!_(k))return t("packf16")}if(r.hasF16&&r.f16SharedOk){let p=[{m:20,k:128,n:18},{m:32,k:64,n:64},{m:70,k:40,n:130},{m:33,k:48,n:7}];for(let m of p){let h=a(m.m*m.k),g=a(m.n*m.k),b=r.uploadGpuF16(g),v=await r.matmulT(h,b,m.m,m.k,m.n,!0);r.f16SharedOk=!1;let w=await r.matmulT(h,b,m.m,m.k,m.n,!0);if(r.f16SharedOk=!0,b.destroy?.(),!(v.length===w.length&&v.every((_,G)=>Math.abs(_-w[G])<=.001*(1+Math.abs(w[G]))))){r.f16SharedOk=!1,console.warn(`[selfValidate] matmul_t_f16w_shared KO sur ce GPU (m=${m.m}, k=${m.k}, n=${m.n}) : repli sur matmul_t_f16w (plus lent, m\xEAme r\xE9sultat).`);break}}}}{let m=a(128),h=a(768),g=De(h),b=r.uploadGpuRaw(g.nibbles),v=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),w=r.uploadGpuRaw(new Uint8Array(g.mins.buffer,g.mins.byteOffset,g.mins.byteLength)),y=await r.matmulQ4(m,b,v,w,1,128,6),_=be(g),G=new Float32Array(6);for(let F=0;F<6;F++){let q=0;for(let S=0;S<128;S++)q+=m[S]*_[F*128+S];G[F]=q}if(b.destroy?.(),v.destroy?.(),w.destroy?.(),!e(y,G))return t("matmulQ4");let x=r.uploadGpu(h),k=r.f32ToQ4Gpu(x,768),A=await r.matmulQ4(m,k.nib,k.sc,k.mn,1,128,6),U=await an(r,k,768);x.destroy?.(),k.nib.destroy?.(),k.sc.destroy?.(),k.mn.destroy?.();let P=be(U),B=new Float32Array(6);for(let F=0;F<6;F++){let q=0;for(let S=0;S<128;S++)q+=m[S]*P[F*128+S];B[F]=q}if(!ni(ri(U),ri(g),[U.scales,U.mins],[g.scales,g.mins])||!e(A,B))return t("quantize_q4")}{let m=a(640),h=a(768),g=ti(h),b=r.uploadGpuRaw(new Uint8Array(g.lo.buffer,g.lo.byteOffset,g.lo.byteLength)),v=r.uploadGpuRaw(new Uint8Array(g.hi.buffer,g.hi.byteOffset,g.hi.byteLength)),w=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),y=r.uploadGpuRaw(new Uint8Array(g.mins.buffer,g.mins.byteOffset,g.mins.byteLength)),_=await r.matmulQ3(m,b,v,w,y,5,128,6),G=Ie(g),x=new Float32Array(30);for(let k=0;k<5;k++)for(let A=0;A<6;A++){let U=0;for(let P=0;P<128;P++)U+=m[k*128+P]*G[A*128+P];x[k*6+A]=U}if(b.destroy?.(),v.destroy?.(),w.destroy?.(),y.destroy?.(),!e(_,x))return t("matmulQ3")}{let m=a(640),h=a(768),g=De(h),b=r.uploadGpuRaw(g.nibbles),v=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),w=r.uploadGpuRaw(new Uint8Array(g.mins.buffer,g.mins.byteOffset,g.mins.byteLength)),y=await r.matmulQ4Tiled(m,b,v,w,5,128,6),_=be(g),G=new Float32Array(30);for(let x=0;x<5;x++)for(let k=0;k<6;k++){let A=0;for(let U=0;U<128;U++)A+=m[x*128+U]*_[k*128+U];G[x*6+k]=A}if(b.destroy?.(),v.destroy?.(),w.destroy?.(),!e(y,G))return t("matmul_q4_tiled")}for(let d of[{m:20,n:18},{m:32,n:64},{m:70,n:130}]){let f=d.m,p=128,m=d.n,h=a(f*p),g=a(m*p),b=De(g),v=r.uploadGpuRaw(b.nibbles),w=r.uploadGpuRaw(new Uint8Array(b.scales.buffer,b.scales.byteOffset,b.scales.byteLength)),y=r.uploadGpuRaw(new Uint8Array(b.mins.buffer,b.mins.byteOffset,b.mins.byteLength)),_=await r.matmulQ4Shared(h,v,w,y,f,p,m),G=be(b),x=new Float32Array(f*m);for(let k=0;k<f;k++)for(let A=0;A<m;A++){let U=0;for(let P=0;P<p;P++)U+=h[k*p+P]*G[A*p+P];x[k*m+A]=U}if(v.destroy?.(),w.destroy?.(),y.destroy?.(),!e(_,x))return t(`matmul_q4_shared(${f},${m})`)}{let m=a(128),h=a(768),g=Oe(h),b=r.uploadGpuRaw(new Uint8Array(g.codes.buffer,g.codes.byteOffset,g.codes.byteLength)),v=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),w=await r.matmulQ8(m,b,v,1,128,6),y=ge(g),_=new Float32Array(6);for(let B=0;B<6;B++){let F=0;for(let q=0;q<128;q++)F+=m[q]*y[B*128+q];_[B]=F}if(b.destroy?.(),v.destroy?.(),!e(w,_))return t("matmulQ8");let G=r.uploadGpu(h),x=r.f32ToQ8Gpu(G,768),k=await r.matmulQ8(m,x.codes,x.sc,1,128,6),A=await lr(r,x,768);G.destroy?.(),x.codes.destroy?.(),x.sc.destroy?.();let U=ge(A),P=new Float32Array(6);for(let B=0;B<6;B++){let F=0;for(let q=0;q<128;q++)F+=m[q]*U[B*128+q];P[B]=F}if(!ni(A.codes,g.codes,[A.scales],[g.scales])||!e(k,P))return t("quantize_q8")}{let m=a(640),h=a(768),g=Oe(h),b=r.uploadGpuRaw(new Uint8Array(g.codes.buffer,g.codes.byteOffset,g.codes.byteLength)),v=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),w=await r.matmulQ8Tiled(m,b,v,5,128,6),y=ge(g),_=new Float32Array(30);for(let G=0;G<5;G++)for(let x=0;x<6;x++){let k=0;for(let A=0;A<128;A++)k+=m[G*128+A]*y[x*128+A];_[G*6+x]=k}if(b.destroy?.(),v.destroy?.(),!e(w,_))return t("matmul_q8_tiled")}for(let d of[{k:128,n:6},{k:128,n:130},{k:4096,n:17}]){let f=d.k,p=d.n,m=a(f),h=a(p*f),g=De(h),b=r.uploadGpuRaw(g.nibbles),v=r.uploadGpuRaw(new Uint8Array(g.scales.buffer,g.scales.byteOffset,g.scales.byteLength)),w=r.uploadGpuRaw(new Uint8Array(g.mins.buffer,g.mins.byteOffset,g.mins.byteLength)),y=await r.matmulQ4Vec(m,b,v,w,f,p),_=be(g),G=new Float32Array(p);for(let F=0;F<p;F++){let q=0;for(let S=0;S<f;S++)q+=m[S]*_[F*f+S];G[F]=q}if(b.destroy?.(),v.destroy?.(),w.destroy?.(),!e(y,G))return t(`matmul_q4_vec(${f},${p})`);let x=Oe(h),k=r.uploadGpuRaw(new Uint8Array(x.codes.buffer,x.codes.byteOffset,x.codes.byteLength)),A=r.uploadGpuRaw(new Uint8Array(x.scales.buffer,x.scales.byteOffset,x.scales.byteLength)),U=await r.matmulQ8Vec(m,k,A,f,p),P=ge(x),B=new Float32Array(p);for(let F=0;F<p;F++){let q=0;for(let S=0;S<f;S++)q+=m[S]*P[F*f+S];B[F]=q}if(k.destroy?.(),A.destroy?.(),!e(U,B))return t(`matmul_q8_vec(${f},${p})`)}for(let d of[{m:20,n:18},{m:32,n:64},{m:70,n:130}]){let f=d.m,p=128,m=d.n,h=a(f*p),g=a(m*p),b=Oe(g),v=r.uploadGpuRaw(new Uint8Array(b.codes.buffer,b.codes.byteOffset,b.codes.byteLength)),w=r.uploadGpuRaw(new Uint8Array(b.scales.buffer,b.scales.byteOffset,b.scales.byteLength)),y=await r.matmulQ8Shared(h,v,w,f,p,m),_=ge(b),G=new Float32Array(f*m);for(let x=0;x<f;x++)for(let k=0;k<m;k++){let A=0;for(let U=0;U<p;U++)A+=h[x*p+U]*_[k*p+U];G[x*m+k]=A}if(v.destroy?.(),w.destroy?.(),!e(y,G))return t(`matmul_q8_shared(${f},${m})`)}if(r.qShared2Ok){let d=[{m:64,k:128,n:128},{m:65,k:128,n:130},{m:100,k:160,n:18},{m:70,k:96,n:200}];for(let f of d){let p=f.m,m=f.k,h=f.n,g=a(p*m),b=a(h*m),v=new Float32Array(p*h),w=Oe(b),y=ge(w);for(let S=0;S<p;S++)for(let M=0;M<h;M++){let O=0;for(let R=0;R<m;R++)O+=g[S*m+R]*y[M*m+R];v[S*h+M]=O}let _=r.uploadGpuRaw(new Uint8Array(w.codes.buffer,w.codes.byteOffset,w.codes.byteLength)),G=r.uploadGpuRaw(new Uint8Array(w.scales.buffer,w.scales.byteOffset,w.scales.byteLength)),x=await r.matmulQ8Shared2(g,_,G,p,m,h);_.destroy?.(),G.destroy?.();let k=De(b),A=be(k),U=new Float32Array(p*h);for(let S=0;S<p;S++)for(let M=0;M<h;M++){let O=0;for(let R=0;R<m;R++)O+=g[S*m+R]*A[M*m+R];U[S*h+M]=O}let P=r.uploadGpuRaw(k.nibbles),B=r.uploadGpuRaw(new Uint8Array(k.scales.buffer,k.scales.byteOffset,k.scales.byteLength)),F=r.uploadGpuRaw(new Uint8Array(k.mins.buffer,k.mins.byteOffset,k.mins.byteLength)),q=await r.matmulQ4Shared2(g,P,B,F,p,m,h);if(P.destroy?.(),B.destroy?.(),F.destroy?.(),!e(x,v)||!e(q,U)){r.qShared2Ok=!1,console.warn(`[selfValidate] matmul_t_q8/q4_shared2 KO sur ce GPU (m=${p}, k=${m}, n=${h}) : repli sur les tuiles 32\xD764 v1 (plus lentes, m\xEAme r\xE9sultat).`);break}}}{let f=a(1632),p=new Uint8Array(f.buffer,f.byteOffset,f.byteLength),m=(h,g)=>h.length===g.length&&h.every((b,v)=>b===g[v]);if(!m(await r.quantizeToBytes("F32",p,1632,"q8"),await r.quantizeToBytes("F32",p,1632,"q8",256)))return t("quantize_chunk_q8");if(!m(await r.quantizeToBytes("F32",p,1632,"q4"),await r.quantizeToBytes("F32",p,1632,"q4",256)))return t("quantize_chunk_q4")}return!0}async function ii(r,n){let{rand:t}=n;if(r.gemvMOk){let e=globalThis,a=null,s=r.gemvRtOk;r.gemvRtOk=!1;try{for(let[i,u,o,c]of[["q8",1,2560,37],["q8",2,2560,37],["q4k",2,10240,7],["q8",2,10240,7],["q8",8,10240,5],["q4k",1,2560,29],["q4k",3,2560,29],["q4k",8,10240,5],["q8",5,2560,11],["q4",1,2560,33],["q4",4,10240,6]]){let l,d;if(i==="q4"){d=t(c*o);let _=r.uploadGpu(d);l=r.f32ToQ4Gpu(_,c*o),_.destroy?.(),d=be(await an(r,l,c*o))}else if(i==="q8"){d=t(c*o);let _=r.uploadGpu(d);l=r.f32ToQ8Gpu(_,c*o),_.destroy?.(),d=ge(await lr(r,l,c*o))}else{let _=c*o/256,G=new Uint8Array(_*144);for(let x=0;x<G.length;x++)G[x]=Math.random()*256|0;for(let x=0;x<_;x++){let k=new DataView(G.buffer,x*144);k.setUint16(0,ce(.01+Math.random()*.02),!0),k.setUint16(2,ce(.005+Math.random()*.01),!0)}d=ve(G,_),l=r.uploadKq("Q4_K",G)}let f=t(u*o),p=new Float32Array(u*c);for(let _=0;_<u;_++)for(let G=0;G<c;G++){let x=0;for(let k=0;k<o;k++)x+=f[_*o+k]*d[G*o+k];p[_*c+G]=x}let m=r.storage(f.byteLength);r.device.queue.writeBuffer(m,0,f);let h=[],g=r.device.createCommandEncoder(),b=r.recMM(g,h,m,l,u,o,c,!1),v=r.device.createBuffer({size:u*c*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});g.copyBufferToBuffer(b,0,v,0,u*c*4),r.device.queue.submit([g.finish()]),await v.mapAsync(e.GPUMapMode.READ);let w=new Float32Array(v.getMappedRange().slice(0));v.unmap(),v.destroy(),sn(l),r.release([...h,m]);let y=0;for(let _ of p)y=Math.max(y,Math.abs(_));if(!w.every((_,G)=>Math.abs(_-p[G])<=.002*(y+1))){a=`${i} m=${u} k=${o} n=${c}`;break}}}catch(i){a=String(i)}finally{r.gemvRtOk=s}a?(r.gemvMOk=!1,console.error(`[selfValidate] GEMV 4 colonnes KO (${a}) : repli sur matmul_t_*_vec (m = 1) et les kernels de prefill (m \u2265 2).`)):console.log("[selfValidate] GEMV 4 colonnes OK (int8, q4, Q4_K natif, m = 1 \xE0 8)")}return!0}async function si(r,n){let{rand:t}=n;if(!r.gemvRtOk)return!0;let e=globalThis,a=null;try{let s=[["q4k",2,2048,9],["q4k",3,2048,7],["q4k",5,10240,6],["q4k",8,2048,13],["q4k",9,2048,5],["q4k",12,4096,3],["q4k",16,2048,5],["q8",2,2048,11],["q8",4,8192,6],["q8",7,2048,9],["q8",8,2560,5],["q8",10,8192,3],["q8",16,2048,7]];for(let[i,u,o,c]of s){let l,d;if(i==="q8"){d=t(c*o);let _=r.uploadGpu(d);l=r.f32ToQ8Gpu(_,c*o),_.destroy?.(),d=ge(await lr(r,l,c*o))}else{let _=c*o/256,G=new Uint8Array(_*144);for(let x=0;x<G.length;x++)G[x]=Math.random()*256|0;for(let x=0;x<_;x++){let k=new DataView(G.buffer,x*144);k.setUint16(0,ce(.01+Math.random()*.02),!0),k.setUint16(2,ce(.005+Math.random()*.01),!0)}d=ve(G,_),l=r.uploadKq("Q4_K",G)}let f=t(u*o),p=new Float32Array(u*c);for(let _=0;_<u;_++)for(let G=0;G<c;G++){let x=0;for(let k=0;k<o;k++)x+=f[_*o+k]*d[G*o+k];p[_*c+G]=x}let m=r.storage(f.byteLength);r.device.queue.writeBuffer(m,0,f);let h=[],g=r.device.createCommandEncoder(),b=r.recMM(g,h,m,l,u,o,c,!1),v=r.device.createBuffer({size:u*c*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});g.copyBufferToBuffer(b,0,v,0,u*c*4),r.device.queue.submit([g.finish()]),await v.mapAsync(e.GPUMapMode.READ);let w=new Float32Array(v.getMappedRange().slice(0));v.unmap(),v.destroy(),sn(l),r.release([...h,m]);let y=0;for(let _ of p)y=Math.max(y,Math.abs(_));if(!w.every((_,G)=>Math.abs(_-p[G])<=.002*(y+1))){a=`${i} m=${u} k=${o} n=${c}`;break}}}catch(s){a=String(s)}return a?(r.gemvRtOk=!1,console.error(`[selfValidate] GEMV tuil\xE9 KO (${a}) : repli sur les GEMV 4 colonnes et les kernels de prefill (m = 2 \xE0 16).`)):console.log("[selfValidate] GEMV tuil\xE9 OK (int8, Q4_K natif, m = 2 \xE0 16)"),!0}async function oi(r,n){let{rand:t}=n;if(!r.gemvRt1Ok)return!0;let e=globalThis,a=null;try{let s=[["q4",2560,37],["q4",9728,11],["q4",4096,3],["q4",2048,8],["q8",2560,37],["q8",9728,9],["q8",2048,5],["q4k",2560,29],["q4k",10240,7],["q4k",2048,3]];for(let[i,u,o]of s){let c,l;if(i==="q4"){let y=r.uploadGpu(t(o*u));c=r.f32ToQ4Gpu(y,o*u),y.destroy?.(),l=be(await an(r,c,o*u))}else if(i==="q8"){let y=r.uploadGpu(t(o*u));c=r.f32ToQ8Gpu(y,o*u),y.destroy?.(),l=ge(await lr(r,c,o*u))}else{let y=o*u/256,_=new Uint8Array(y*144);for(let G=0;G<_.length;G++)_[G]=Math.random()*256|0;for(let G=0;G<y;G++){let x=new DataView(_.buffer,G*144);x.setUint16(0,ce(.01+Math.random()*.02),!0),x.setUint16(2,ce(.005+Math.random()*.01),!0)}l=ve(_,y),c=r.uploadKq("Q4_K",_)}let d=t(u),f=new Float32Array(o);for(let y=0;y<o;y++){let _=0;for(let G=0;G<u;G++)_+=d[G]*l[y*u+G];f[y]=_}let p=r.storage(d.byteLength);r.device.queue.writeBuffer(p,0,d);let m=[],h=r.device.createCommandEncoder(),g=r.recMM(h,m,p,c,1,u,o,!1),b=r.device.createBuffer({size:o*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});h.copyBufferToBuffer(g,0,b,0,o*4),r.device.queue.submit([h.finish()]),await b.mapAsync(e.GPUMapMode.READ);let v=new Float32Array(b.getMappedRange().slice(0));b.unmap(),b.destroy(),sn(c),r.release([...m,p]);let w=0;for(let y of f)w=Math.max(w,Math.abs(y));if(!v.every((y,_)=>Math.abs(y-f[_])<=.002*(w+1))){a=`${i} k=${u} n=${o}`;break}}}catch(s){a=String(s)}return a?(r.gemvRt1Ok=!1,console.error(`[selfValidate] GEMV tuil\xE9 du d\xE9codage KO (${a}) : repli sur matmul_t_*_vec.`)):console.log("[selfValidate] GEMV tuil\xE9 du d\xE9codage OK (int4, int8, Q4_K natif, m = 1)"),!0}async function an(r,n,t){let e=t/32,a=Math.ceil(e/2)*4,[s,i,u]=await Promise.all([jt(r,n.nib,t/2),jt(r,n.sc,a),jt(r,n.mn,a)]);return{nibbles:new Uint8Array(s),scales:new Uint16Array(i,0,e),mins:new Uint16Array(u,0,e),nElems:t}}async function lr(r,n,t){let e=t/32,[a,s]=await Promise.all([jt(r,n.codes,t),jt(r,n.sc,Math.ceil(e/2)*4)]);return{codes:new Int8Array(a),scales:new Uint16Array(s,0,e),nElems:t}}function ni(r,n,t,e){if(r.length!==n.length)return!1;for(let a=0;a<r.length;a++)if(Math.abs(r[a]-n[a])>1)return!1;return t.every((a,s)=>a.length===e[s].length&&a.every((i,u)=>Math.abs(i-e[s][u])<=1))}async function jt(r,n,t){let e=globalThis,a=r.device.createBuffer({size:t,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ}),s=r.device.createCommandEncoder();s.copyBufferToBuffer(n,0,a,0,t),r.device.queue.submit([s.finish()]),await a.mapAsync(e.GPUMapMode.READ);let i=a.getMappedRange().slice(0);return a.unmap(),a.destroy(),i}function sn(r){r&&(r.kq?r.buf?.destroy?.():r.codes?(r.codes.destroy?.(),r.sc?.destroy?.()):r.nib?(r.nib.destroy?.(),r.sc?.destroy?.(),r.mn?.destroy?.()):r.destroy?.())}var ri,ui=V(()=>{"use strict";ut();ct();Pt();Se();Se();ri=r=>Uint8Array.from({length:r.nElems},(n,t)=>t&1?r.nibbles[t>>1]>>4:r.nibbles[t>>1]&15)});function ci(r){let n=new Uint8Array(r*144);for(let t=0;t<n.length;t++)n[t]=Math.random()*256|0;for(let t=0;t<r;t++){let e=new DataView(n.buffer,t*144);e.setUint16(0,ce(.01+Math.random()*.02),!0),e.setUint16(2,ce(.005+Math.random()*.01),!0)}return n}async function li(r,n){if(!r.dsparkOk)return!0;let t=globalThis,e=null;try{for(let[a,s,i]of[[333,217,3],[4113,4100,0]]){let u=ci(a),o=ci(a),c=ve(u.subarray(s*144,(s+1)*144),1),l=ve(o,a),d=n.rand(2*a),f=new Float32Array(a);for(let A=0;A<a;A++){let U=0;for(let P=0;P<256;P++)U+=l[A*256+P]*c[P];f[A]=d[a+A]+U}let p=r.uploadKq("Q4_K",u),m=r.uploadKq("Q4_K",o),h=new Uint32Array(8);h[i]=s;let g=r.storage(h.byteLength);r.device.queue.writeBuffer(g,0,h);let b=r.storage(d.byteLength);r.device.queue.writeBuffer(b,0,d);let v=[],w=r.device.createCommandEncoder(),y=r.recDsparkMarkov(w,v,g,i,p.buf,m.buf,b,1,a),_=r.device.createBuffer({size:a*4,usage:t.GPUBufferUsage.COPY_DST|t.GPUBufferUsage.MAP_READ});w.copyBufferToBuffer(y,0,_,0,a*4),r.device.queue.submit([w.finish()]),await _.mapAsync(t.GPUMapMode.READ);let G=new Float32Array(_.getMappedRange().slice(0));_.unmap(),_.destroy(),p.buf.destroy?.(),m.buf.destroy?.(),r.release([...v,g,b]);let x=0;for(let A of f)x=Math.max(x,Math.abs(A));let k=G.findIndex((A,U)=>!(Math.abs(A-f[U])<=.002*(x+1)));if(k>=0){e=`n=${a} ligne ${k} : ${G[k]} contre ${f[k]}`;break}}}catch(a){e=String(a)}return e?(r.dsparkOk=!1,console.error(`[selfValidate] Markov DSpark KO (${e}) : drafter coup\xE9, d\xE9codage jeton par jeton.`)):console.log("[selfValidate] Markov DSpark OK (Q4_K natif, w1[prev] lu sur le GPU)"),!0}var fi=V(()=>{"use strict";Se()});async function di(r,n){let{fail:t,close:e,rand:a}=n,s=2,i=8,u=a(s*i),o=a(i),c=new Float32Array(s*i);for(let h=0;h<s;h++){let g=0;for(let v=0;v<i;v++)g+=u[h*i+v]**2;let b=1/Math.sqrt(g/i+1e-5);for(let v=0;v<i;v++)c[h*i+v]=u[h*i+v]*b*o[v]}if(!e(await r.rmsnorm(u,o,s,i),c))return t("rmsnorm");if(!e(await r.rmsnorm(u,o,s,i,1e-5,!0),$e(u,o,s,i,1e-5,!0)))return t("rmsnorm.onePlus");let l=a(16),d=a(16),f=l.map((h,g)=>h/(1+Math.exp(-h))*d[g]);if(!e(await r.swiglu(l,d),f))return t("swiglu");let p=l.map((h,g)=>nn(h)*d[g]);if(!e(await r.geglu(l,d),p))return t("geglu");let m=l.map((h,g)=>h+d[g]);if(!e(await r.add(l,d),m))return t("add");{let h=65535*64+257,g=new Float32Array(h),b=new Float32Array(h),v=[0,1,63,64,65535*64-1,65535*64,h-1];for(let _ of v)g[_]=_%7-3,b[_]=_%5-2;let w=await r.add(g,b),y=w.length===h;for(let _ of v)Math.abs(w[_]-(g[_]+b[_]))>1e-5&&(y=!1);if(!y)return t("grid1D.add(2D)")}return!0}async function pi(r,n){let{fail:t,rand:e,closeRel:a}=n;{let l=e(8);if(!a(await r.rope(l,2,4,2,1,1e4),bt(l,2,4,2,1,1e4)))return t("rope")}{let l=e(384),d=new Float32Array(64/2).fill(1);if(!a(await r.ropeFactors(l,d,6,64,2,7,5e5),bt(l,6,64,2,7,5e5)))return t("rope_factors.ones");let f=Float32Array.from({length:64/2},(p,m)=>1+m%5*.7);if(!a(await r.ropeFactors(l,f,6,64,2,7,5e5),Ja(l,f,6,64,2,7,5e5)))return t("rope_factors")}{let l=e(384);if(!a(await r.rope(l,6,64,2,7,5e5,!0),Kt(l,6,64,2,7,5e5)))return t("rope.interleaved");let d=e(8);if(!a(await r.rope(d,2,4,2,3,1e4,!0),Kt(d,2,4,2,3,1e4)))return t("rope.interleaved.hd4");let f=e(384);if(!a(await r.rope(f,6,64,2,0,5e5,!0),Kt(f,6,64,2,0,5e5)))return t("rope.interleaved.pos0");let p=64/2,m=new Float32Array(384);for(let w=0;w<6;w++)for(let y=0;y<p;y++)m[w*64+2*y]=l[w*64+y],m[w*64+2*y+1]=l[w*64+y+p];let h=await r.rope(m,6,64,2,7,5e5,!0),g=await r.rope(l,6,64,2,7,5e5,!1),b=new Float32Array(384);for(let w=0;w<6;w++)for(let y=0;y<p;y++)b[w*64+2*y]=g[w*64+y],b[w*64+2*y+1]=g[w*64+y+p];if(!a(h,b))return t("rope.interleaved.equivalence");let v=Float32Array.from({length:p},(w,y)=>1+y%5*.7);if(!a(await r.ropeFactors(l,v,6,64,2,7,5e5,!0),Kt(l,6,64,2,7,5e5,v)))return t("rope_factors.interleaved")}{let u=[16,24,24],o=1e6,c=3,l=c*2,d=5,f=e(l*128),p=new Uint32Array(c*3);for(let b=0;b<c;b++){let v=d+b;p.set([v,v,v],b*3)}let m=new Uint32Array([5,5,5,5,6,9,5,7,5]),h=a(await r.ropeMrope(f,p,l,128,2,u,o),bt(f,l,128,2,d,o)),g=a(await r.ropeMrope(f,m,l,128,2,u,o),Xa(f,m,l,128,2,u,o));(!h||!g)&&(r.mropeOk=!1,console.error(`[selfValidate] rope_mrope KO sur ce GPU (${h?"positions 3D":"d\xE9g\xE9n\xE9r\xE9\u2260rope"}). Vision d\xE9sactiv\xE9e, chat texte intact.`))}return!0}async function mi(r,n){let{fail:t,rand:e,closeRel:a}=n;{let d=e(32),f=e(32),p=e(32);if(!a(await r.attention(d,f,p,2,4,2,4,2),Ue(d,f,p,2,4,2,4,2)))return t("attention");let m=.3,h=5;if(!a(await r.attention(d,f,p,2,4,2,4,2,m,h),Ue(d,f,p,2,4,2,4,2,m,h)))return t("attention.softcap");{let G=e(24),x=e(48),k=e(48);for(let A of[1,4,8,64]){if(!a(await r.attention(G,x,k,3,2,1,4,9,void 0,0,A),Ue(G,x,k,3,2,1,4,9,void 0,0,A)))return t(`attention.window(${A})`);if(!a(await r.attentionDecode(G,x,k,3,2,1,4,9,void 0,0,A),Ue(G,x,k,3,2,1,4,9,void 0,0,A)))return t(`attention_decode.window(${A})`)}}{let g=await r.quantizeKvReadback(f,4,2,4),b=await r.quantizeKvReadback(p,4,2,4),v=await r.attentionQ8Kv(d,g.codes,g.scales,b.codes,b.scales,2,4,2,4,2),w=(k,A)=>{let U=new Float32Array(32);for(let P=0;P<4;P++)for(let B=0;B<2;B++){let F=A[P*2+B];for(let q=0;q<4;q++){let S=P*2*4+B*4+q,M=k[S>>2]>>(S&3)*8&255;U[S]=(M<128?M:M-256)*F}}return U},y=w(g.codes,g.scales),_=w(b.codes,b.scales),G=Ue(d,y,_,2,4,2,4,2);if(!a(v,G,.005))return t("attention.q8kv");let x=0;for(let k=0;k<f.length;k++)x=Math.max(x,Math.abs(y[k]-f[k]));if(x>.05)return t("quantize_kv.error")}}{let s=u=>{r.attnDecodeOk=!1,console.error("[selfValidate] attention d\xE9codage HS sur ce GPU (\xE9tape :",u,") \u2192 repli kernels classiques (plus lents \xE0 contexte long, corrects)")},i=[{nT:1,nH:14,nKv:2,hd:64,past:300},{nT:10,nH:14,nKv:2,hd:64,past:173}];for(let u of i){if(!r.attnDecodeOk)break;let o=u.past+u.nT,c=e(u.nT*u.nH*u.hd),l=e(o*u.nKv*u.hd),d=e(o*u.nKv*u.hd);if(!a(await r.attentionDecode(c,l,d,u.nT,u.nH,u.nKv,u.hd,u.past),Ue(c,l,d,u.nT,u.nH,u.nKv,u.hd,u.past))){s(`decode(nT=${u.nT})`);break}let f=await r.quantizeKvReadback(l,o,u.nKv,u.hd),p=await r.quantizeKvReadback(d,o,u.nKv,u.hd),m=await r.attentionQ8KvDecode(c,f.codes,f.scales,p.codes,p.scales,u.nT,u.nH,u.nKv,u.hd,u.past),h=await r.attentionQ8Kv(c,f.codes,f.scales,p.codes,p.scales,u.nT,u.nH,u.nKv,u.hd,u.past);if(!a(m,h,.005)){s(`decode.q8kv(nT=${u.nT})`);break}}if(r.attnDecodeOk){let f=e(64),p=e(350*8),m=e(350*8);a(await r.attentionDecode(f,p,m,2,4,2,8,173,.3,5),Ue(f,p,m,2,4,2,8,173,.3,5))||s("decode.softcap")}if(r.attnDecodeOk){let f=e(256),p=e(9088),m=e(9088);a(await r.attentionDecode(f,p,m,1,2,1,128,70),Ue(f,p,m,1,2,1,128,70))||s("decode.hd128")}}{let s=o=>{r.attnPrefillOk=!1,console.error("[selfValidate] attention prefill tuil\xE9e HS sur ce GPU (\xE9tape :",o,") \u2192 repli kernel classique (plus lent en prefill, correct)")},i=[{nT:37,nH:14,nKv:2,hd:64,past:0,sc:void 0,cap:0,win:0},{nT:13,nH:14,nKv:2,hd:64,past:173,sc:void 0,cap:0,win:0},{nT:1,nH:14,nKv:2,hd:64,past:300,sc:void 0,cap:0,win:0},{nT:4,nH:4,nKv:2,hd:32,past:7,sc:void 0,cap:0,win:0},{nT:5,nH:4,nKv:2,hd:32,past:0,sc:void 0,cap:0,win:0},{nT:9,nH:2,nKv:1,hd:128,past:70,sc:void 0,cap:0,win:0},{nT:6,nH:4,nKv:2,hd:8,past:17,sc:.3,cap:5,win:0}];for(let o of i){let c=o.past+o.nT,l=e(o.nT*o.nH*o.hd),d=e(c*o.nKv*o.hd),f=e(c*o.nKv*o.hd);if(!a(await r.attentionPrefill(l,d,f,o.nT,o.nH,o.nKv,o.hd,o.past,o.sc,o.cap,o.win),Ue(l,d,f,o.nT,o.nH,o.nKv,o.hd,o.past,o.sc,o.cap,o.win))){s(`prefill(nT=${o.nT},hd=${o.hd},past=${o.past}${o.cap>0?",softcap":""})`);break}}if(r.attnPrefillOk){let m=e(80),h=e(76),g=e(76);for(let b of[1,4,8,64])if(!a(await r.attentionPrefill(m,h,g,10,2,1,4,9,void 0,0,b),Ue(m,h,g,10,2,1,4,9,void 0,0,b))){s(`prefill.window(${b})`);break}}let u=[{nT:37,nH:14,nKv:2,hd:64,past:0,win:0},{nT:13,nH:14,nKv:2,hd:64,past:173,win:0},{nT:10,nH:2,nKv:1,hd:8,past:9,win:4}];for(let o of u){if(!r.attnPrefillOk)break;let c=o.past+o.nT,l=e(o.nT*o.nH*o.hd),d=e(c*o.nKv*o.hd),f=e(c*o.nKv*o.hd),p=await r.quantizeKvReadback(d,c,o.nKv,o.hd),m=await r.quantizeKvReadback(f,c,o.nKv,o.hd),h=await r.attentionQ8KvPrefill(l,p.codes,p.scales,m.codes,m.scales,o.nT,o.nH,o.nKv,o.hd,o.past,void 0,0,o.win),g=await r.attentionQ8Kv(l,p.codes,p.scales,m.codes,m.scales,o.nT,o.nH,o.nKv,o.hd,o.past,void 0,0,o.win);if(!a(h,g,.005)){s(`prefill.q8kv(nT=${o.nT},win=${o.win})`);break}}}return!0}async function hi(r,n){let{rand:t,closeRel:e}=n;{let a=i=>{r.rmsVecOk=!1,console.error("[selfValidate] RMSNorm parall\xE8le HS sur ce GPU (\xE9tape :",i,") \u2192 repli kernel une-ligne-par-thread (correct, plus lent en d\xE9codage)")},s=[{rows:1,dim:1024,onePlus:!1},{rows:1,dim:1536,onePlus:!1},{rows:1,dim:100,onePlus:!1},{rows:14,dim:64,onePlus:!1},{rows:37,dim:2048,onePlus:!1},{rows:3,dim:128,onePlus:!0}];for(let i of s){let u=t(i.rows*i.dim),o=t(i.dim),c=await r.rmsnormVec(u,o,i.rows,i.dim,1e-6,i.onePlus),l=await r.rmsnorm(u,o,i.rows,i.dim,1e-6,i.onePlus);if(!e(c,l,.005)){a(`rmsnorm_vec(${i.rows}\xD7${i.dim}${i.onePlus?",1+w":""})`);break}}}return!0}async function gi(r,n){let{fail:t,rand:e,closeRel:a}=n;{let f={seq:3,d:16,nHeads:4,nKvHeads:2,headDim:4,ffn:16,ropeTheta:1e4,eps:1e-6},p={attnNorm:e(16),wq:e(256),wk:e(128),wv:e(128),wo:e(256),bq:e(16),bk:e(8),bv:e(8),ffnNorm:e(16),wgate:e(256),wup:e(256),wdown:e(256)},m=e(48);if(!a(await r.layerForward(m,f,p),cr(m,f,p),.005))return t("layerForward")}{let p={seq:3,d:12,nHeads:4,nKvHeads:2,headDim:4,ffn:16,ropeTheta:1e4,eps:1e-6,attnScale:1/Math.sqrt(4),attnLogitSoftcap:5,act:"gelu",rmsGainOnePlus:!0},m={attnNorm:e(12),wq:e(192),wk:e(96),wv:e(96),wo:e(192),ffnNorm:e(12),wgate:e(192),wup:e(192),wdown:e(192),postAttnNorm:e(12),postFfnNorm:e(12)},h=e(36);if(!a(await r.layerForward(h,p,m),cr(h,p,m),.005))return t("layerForward.gemma2")}{let p={seq:3,d:12,nHeads:4,nKvHeads:2,headDim:4,ffn:16,ropeTheta:1e6,eps:1e-6},m={attnNorm:e(12),wq:e(192),wk:e(96),wv:e(96),wo:e(192),ffnNorm:e(12),wgate:e(192),wup:e(192),wdown:e(192),qNorm:e(4),kNorm:e(4)},h=e(36);if(!a(await r.layerForward(h,p,m),cr(h,p,m),.005))return t("layerForward.qwen3")}return!0}async function bi(r,n){if(!r.attnSplitOk)return!0;let{rand:t,closeRel:e}=n,a=globalThis,s=o=>{let c=r.storage(o.byteLength);return r.device.queue.writeBuffer(c,0,o),c},i=async(o,c)=>{let l=[],d=r.device.createCommandEncoder(),f=c(d,l),p=r.device.createBuffer({size:o*4,usage:a.GPUBufferUsage.COPY_DST|a.GPUBufferUsage.MAP_READ});d.copyBufferToBuffer(f,0,p,0,o*4),r.device.queue.submit([d.finish()]),await p.mapAsync(a.GPUMapMode.READ);let m=new Float32Array(p.getMappedRange().slice(0));return p.unmap(),p.destroy(),r.release(l),m},u=null;try{for(let o of[{nT:1,nH:16,nKv:8,hd:128,past:700,sc:void 0,cap:0,win:0},{nT:1,nH:16,nKv:8,hd:128,past:700,sc:.5,cap:0,win:0},{nT:1,nH:14,nKv:2,hd:64,past:300,sc:1,cap:0,win:0},{nT:7,nH:16,nKv:8,hd:128,past:400,sc:.5,cap:0,win:0},{nT:3,nH:4,nKv:2,hd:64,past:600,sc:.3,cap:5,win:256},{nT:8,nH:16,nKv:2,hd:32,past:2500,sc:1,cap:0,win:0},{nT:1,nH:8,nKv:2,hd:256,past:700,sc:.25,cap:0,win:512},{nT:1,nH:8,nKv:2,hd:512,past:300,sc:.2,cap:0,win:0},{nT:4,nH:16,nKv:4,hd:256,past:200,sc:.25,cap:0,win:0}]){let c=o.past+o.nT,l=`nT=${o.nT} t\xEAtes=${o.nH}/${o.nKv} hd=${o.hd} contexte=${c}${o.win?` fen\xEAtre=${o.win}`:""}`;if(!r.attnSplitPlan(o.nT,o.nH,o.hd,c,o.win)){u=`plan absent (${l})`;break}let d=t(o.nT*o.nH*o.hd),f=t(c*o.nKv*o.hd),p=t(c*o.nKv*o.hd),m=s(d),h=s(f),g=s(p),b=await i(o.nT*o.nH*o.hd,(v,w)=>r.recAttention(v,w,m,h,g,o.nT,o.nH,o.nKv,o.hd,c,o.past,o.sc,o.cap,o.win));if(r.release([m,h,g]),!e(b,Ue(d,f,p,o.nT,o.nH,o.nKv,o.hd,o.past,o.sc,o.cap,o.win),.001)){u=l;break}}if(!u)for(let o of[{nT:1,nH:16,nKv:8,hd:128,past:700,win:0},{nT:5,nH:14,nKv:2,hd:64,past:300,win:128}]){let c=o.past+o.nT,l=`int8 nT=${o.nT} hd=${o.hd} contexte=${c}${o.win?` fen\xEAtre=${o.win}`:""}`;if(!r.attnSplitPlan(o.nT,o.nH,o.hd,c,o.win)){u=`plan absent (${l})`;break}let d=t(o.nT*o.nH*o.hd),f=t(c*o.nKv*o.hd),p=t(c*o.nKv*o.hd);for(let w=0;w<d.length;w++)d[w]*=4;let m=await r.quantizeKvReadback(f,c,o.nKv,o.hd),h=await r.quantizeKvReadback(p,c,o.nKv,o.hd),g=[s(d),s(m.codes),s(m.scales),s(h.codes),s(h.scales)],b=await i(o.nT*o.nH*o.hd,(w,y)=>r.recAttentionQ8(w,y,g[0],g[1],g[2],g[3],g[4],o.nT,o.nH,o.nKv,o.hd,c,o.past,void 0,0,o.win));r.release(g);let v=await r.attentionQ8Kv(d,m.codes,m.scales,h.codes,h.scales,o.nT,o.nH,o.nKv,o.hd,o.past,void 0,0,o.win);if(!e(b,v,.001)){u=l;break}}}catch(o){u=String(o)}return u?(r.attnSplitOk=!1,console.error(`[selfValidate] attention de d\xE9codage d\xE9coup\xE9e (split-K) KO (${u}) : repli sur un workgroup par t\xEAte.`)):console.log("[selfValidate] attention split-K OK (f32, int8, t\xEAtes 64-512, fen\xEAtre, softcap, nT \u2264 8, tranches \xE9largies)"),!0}async function vi(r,n){let{rand:t}=n,e=r.attnSplitOk;r.attnSplitOk=!1;try{if(r.attnWideOk){let a=(o,c)=>o.length===c.length&&o.every((l,d)=>Math.abs(l-c[d])<=.001*(1+Math.abs(c[d]))),s=globalThis,i=o=>{let c=r.storage(o.byteLength);return r.device.queue.writeBuffer(c,0,o),c},u=null;try{for(let o of[{hd:256,nH:8,nKv:2,win:512,nT:1,past:700,sc:1,cap:0},{hd:512,nH:8,nKv:2,win:0,nT:1,past:130,sc:1,cap:0},{hd:512,nH:8,nKv:2,win:0,nT:5,past:70,sc:1,cap:0},{hd:256,nH:8,nKv:2,win:40,nT:7,past:90,sc:1,cap:0},{hd:256,nH:16,nKv:4,win:0,nT:3,past:66,sc:1/16,cap:0},{hd:256,nH:4,nKv:1,win:0,nT:2,past:10,sc:1/16,cap:5}]){let c=o.past+o.nT,l=t(o.nT*o.nH*o.hd),d=t(c*o.nKv*o.hd),f=t(c*o.nKv*o.hd),p=i(l),m=i(d),h=i(f),g=[],b=r.device.createCommandEncoder(),v=r.recAttention(b,g,p,m,h,o.nT,o.nH,o.nKv,o.hd,c,o.past,o.sc,o.cap,o.win),w=o.nT*o.nH*o.hd,y=r.device.createBuffer({size:w*4,usage:s.GPUBufferUsage.COPY_DST|s.GPUBufferUsage.MAP_READ});b.copyBufferToBuffer(v,0,y,0,w*4),r.device.queue.submit([b.finish()]),await y.mapAsync(s.GPUMapMode.READ);let _=new Float32Array(y.getMappedRange().slice(0));if(y.unmap(),y.destroy(),r.release([...g,p,m,h]),!a(_,Ue(l,d,f,o.nT,o.nH,o.nKv,o.hd,o.past,o.sc,o.cap,o.win))){u=`hd=${o.hd} nT=${o.nT} past=${o.past} fen\xEAtre=${o.win}`;break}}}catch(o){u=String(o)}u?(r.attnWideOk=!1,console.error(`[selfValidate] attention large KO (${u}) : repli sur le kernel un-thread-par-t\xEAte.`)):console.log("[selfValidate] attention large OK (t\xEAtes 256/512, fen\xEAtre, GQA, softcap, d\xE9codage + prefill)")}}finally{r.attnSplitOk=e}return!0}var wi=V(()=>{"use strict";Se();Gt()});async function yi(r,n){let{rand:t}=n;{let e=s=>{r.topKParOk=!1,console.error("[selfValidate] top-K parall\xE8le HS sur ce GPU (\xE9tape :",s,") \u2192 repli s\xE9lection sur un thread (correcte, plus lente)")},a=[{n:151936,k:64,ties:!1,label:"vocab Qwen (151936)"},{n:65536,k:64,ties:!1,label:"vocab World (65536)"},{n:1e3,k:64,ties:!1,label:"n non multiple de 128"},{n:300,k:64,ties:!1,label:"n < 1024 candidats"},{n:4096,k:8,ties:!1,label:"petit K"},{n:8192,k:64,ties:!0,label:"EX \xC6QUO (d\xE9partage)"}];for(let s of a){if(!r.topKParOk)break;let i=s.ties?Float32Array.from({length:s.n},(l,d)=>Math.round(Math.random()*6)+(d%7===0?3:0)):t(s.n),u=await r.topKReadback(i,s.k,"top_k"),o=await r.topKReadback(i,s.k,"top_k_par");if(!(u.length===o.length&&u.every((l,d)=>l===o[d]))){let l=u.findIndex((d,f)=>d!==o[f]);e(`top_k_par(${s.label}). Premier \xE9cart au rang ${l} : ${u[l]} vs ${o[l]}`);break}}}return!0}async function ki(r,n){let{fail:t,rand:e,closeRel:a}=n;{let d={d:16,nHeads:4,nKvHeads:2,headDim:4,ffn:16,ropeTheta:1e4,eps:1e-6},f={attnNorm:e(16),wq:e(256),wk:e(128),wv:e(128),wo:e(256),bq:e(16),bk:e(8),bv:e(8),ffnNorm:e(16),wgate:e(256),wup:e(256),wdown:e(256)},p=e(48),h=(await r.layerForward(p,{...d,seq:3},f)).slice(32,48),g=new Float32Array(0),b=await r.layerForwardKV(p.slice(0,32),{...d,seq:2},f,0,g,g),v=await r.layerForwardKV(p.slice(32,48),{...d,seq:1},f,2,b.k,b.v);if(!a(v.out,h,.005))return t("layerForwardKV")}{let u=e(4),o=e(40),c=new Float32Array(10);for(let p=0;p<10;p++){let m=0;for(let h=0;h<4;h++)m+=u[h]*o[p*4+h];c[p]=m}let l=0;for(let p=1;p<10;p++)c[p]>c[l]&&(l=p);let d=r.uploadGpu(o),f=await r.argmaxProjection(u,[{buf:d,rows:10,r0:0}],4,10,!1);if(d.destroy?.(),f!==l)return t("argmaxProjection")}{let d={seq:4,d:16,nHeads:4,nKvHeads:2,headDim:4,ffn:16,ropeTheta:1e4,eps:1e-6},f={attnNorm:e(16),wq:e(256),wk:e(128),wv:e(128),wo:e(256),bq:e(16),bk:e(8),bv:e(8),ffnNorm:e(16),wgate:e(256),wup:e(256),wdown:e(256)},p=e(16),m=e(64),h=new Float32Array(0),g=await r.layerForwardKV(m,{...d,seq:4},f,0,h,h,!0),b=$e(g.out.slice(48,64),p,1,16,1e-6),v={attnNorm:r.uploadGpu(f.attnNorm),wq:r.uploadGpu(f.wq),wk:r.uploadGpu(f.wk),wv:r.uploadGpu(f.wv),wo:r.uploadGpu(f.wo),ffnNorm:r.uploadGpu(f.ffnNorm),wgate:r.uploadGpu(f.wgate),wup:r.uploadGpu(f.wup),wdown:r.uploadGpu(f.wdown),bq:r.uploadGpu(f.bq),bk:r.uploadGpu(f.bk),bv:r.uploadGpu(f.bv)},w=r.uploadGpu(p),y=r.kvQuant;r.kvQuant=!1,r.resetKvGpu();let _=await r.runDecodeGpu(m,{...d,seq:4},[v],0,w,"selftest-A");if(!a(_,b,.008))return r.resetKvGpu(),r.kvQuant=y,t("runDecodeGpu.prefill");await r.runDecodeGpu(m.slice(0,48),{...d,seq:3},[v],0,w,"selftest-B");let G=await r.runDecodeGpu(m.slice(48,64),{...d,seq:1},[v],3,w,"selftest-B");if(!a(G,b,.008))return r.resetKvGpu(),r.kvQuant=y,t("runDecodeGpu.decode");if(r.chunkSubmitOk){let x=[v,v,v];r.resetKvGpu(),r.chunkSubmitOk=!1;let k=await r.runDecodeGpu(m,{...d,seq:4},x,0,w,"selftest-C");r.resetKvGpu(),r.chunkSubmitOk=!0;let A=await r.runDecodeGpu(m,{...d,seq:4},x,0,w,"selftest-D");k.length===A.length&&k.every((U,P)=>U===A[P])||(r.chunkSubmitOk=!1,console.error("[selfValidate] soumission fractionn\xE9e \u2260 soumission unique \u2192 repli une soumission par forward"))}r.kvQuant=y,r.resetKvGpu();for(let x of Object.values(v))x?.destroy?.();w.destroy?.()}{let c=Float32Array.from({length:152064},()=>(Math.random()*2-1)*8),l=[...new Set(Array.from({length:40},()=>Math.floor(Math.random()*152064)))],d=c.slice();for(let U=0;U<152064;U++)d[U]=30*Math.tanh(d[U]/30);for(let U of l)d[U]=d[U]>0?d[U]/1.15:d[U]*1.15;let f=Array.from(d.keys()).sort((U,P)=>d[P]-d[U]).slice(0,64),p=globalThis,m=[],h=r.storage(152064*4);r.device.queue.writeBuffer(h,0,c),m.push(h);let g=r.device.createCommandEncoder(),b=r.uniform([152064],{offset:4,value:30});r.recordPass(g,"softcap_logits",[b,h],r.grid1D(152064));let v=r.bufU32(Uint32Array.from(l),p.GPUBufferUsage.STORAGE|p.GPUBufferUsage.COPY_DST),w=r.uniform([l.length],{offset:4,value:1.15});r.recordPass(g,"penalize_logits",[w,v,h],r.grid1D(l.length));let y=r.storage(512),_=r.uniform([152064,64]);r.recordPass(g,r.topKParOk?"top_k_par":"top_k",[_,h,y],[1,1,1]),m.push(b,v,w,_,y);let G=r.device.createBuffer({size:512,usage:p.GPUBufferUsage.COPY_DST|p.GPUBufferUsage.MAP_READ});g.copyBufferToBuffer(y,0,G,0,512),r.device.queue.submit([g.finish()]),await G.mapAsync(p.GPUMapMode.READ);let x=new Uint32Array(G.getMappedRange().slice(0));G.unmap(),G.destroy(),r.release(m);let k=x.slice(0,64),A=new Float32Array(x.buffer,256,64);r.topKOk=!0;for(let U=0;U<64;U++){let P=Math.abs(A[U]-d[f[U]])<=1e-4*(1+Math.abs(d[f[U]])),B=Math.abs(d[k[U]]-A[U])<=1e-4*(1+Math.abs(A[U]));if(!P||!B){r.topKOk=!1,console.error(`[selfValidate] top_k KO sur ce GPU (rang ${U}) : repli sur le sampling CPU plein-vocab (plus lent, m\xEAme r\xE9sultat).`);break}}}return!0}var xi=V(()=>{"use strict";Se()});async function _i(r,n){let{closeRel:t}=n,e=(s,i)=>i.findIndex((u,o)=>!(Math.abs(s[o]-u)<=1e-4*(1+Math.abs(u)))),a=(s,i,u)=>{if(t(i,u,1e-4))return;r.dequantGpuOff.add(s);let o=e(i,u);console.warn(`[selfValidate] dequant.${s} en \xE9chec (indice ${o} : GPU ${i[o]}, CPU ${u[o]}), repli sur CPU`)};{let i=new Uint8Array(720);for(let u=0;u<5;u++){let o=u*144,c=new DataView(i.buffer);c.setUint16(o,ce(.005+Math.random()*.05),!0),c.setUint16(o+2,ce(.001+Math.random()*.02),!0);for(let l=4;l<144;l++)i[o+l]=Math.random()*256|0}r.dequantGpuOff.has("Q4_K")||a("Q4_K",await r.dequantizeQ4K(i,5*256),ve(i,5))}{let s=p=>{let m=new Uint8Array(p);for(let h=0;h<p;h++)m[h]=Math.random()*256|0;return m},i=(p,m)=>{let h=new DataView(p.buffer),g=b=>m===210?b*210+208:b*m;for(let b=0;b*m<p.length;b++)h.setUint16(g(b),ce(.005+Math.random()*.05),!0);return p},o=i(s(136),34);if(a("Q8_0",await r.dequantizeByType("Q8_0",o,128),vt(o,4)),r.dequantQ50Ok){let p=i(s(88),22),m=await r.dequantizeByType("Q5_0",p,128),h=wt(p,4);if(!t(m,h,1e-4)){r.dequantQ50Ok=!1;let g=e(m,h);console.warn(`[selfValidate] dequant.Q5_0 en \xE9chec (indice ${g} : GPU ${m[g]}, CPU ${h[g]}), repli sur CPU`)}}let c=i(s(840),210);a("Q6_K",await r.dequantizeByType("Q6_K",c,4*256),Be(c,4));let l=i(s(72),18);a("Q4_0",await r.dequantizeByType("Q4_0",l,128),yt(l,4));let d=s(704),f=new DataView(d.buffer);for(let p=0;p<4;p++)f.setUint16(p*176,ce(.005+Math.random()*.05),!0),f.setUint16(p*176+2,ce(.001+Math.random()*.02),!0);if(a("Q5_K",await r.dequantizeByType("Q5_K",d,4*256),kt(d,4)),r.dequantQ3kOk){let p=s(440),m=new DataView(p.buffer);for(let g=0;g<4;g++)m.setUint16(g*110+108,ce(.005+Math.random()*.05),!0);let h=await r.dequantizeByType("Q3_K",p,4*256);t(h,xt(p,4),1e-4)||(r.dequantQ3kOk=!1,console.warn("[selfValidate] dequant.Q3_K en \xE9chec, repli sur CPU"))}if(r.dequantQ41Ok){let p=s(80),m=new DataView(p.buffer);for(let g=0;g<4;g++)m.setUint16(g*20,ce(.005+Math.random()*.05),!0),m.setUint16(g*20+2,ce(.001+Math.random()*.02),!0);let h=await r.dequantizeByType("Q4_1",p,128);t(h,_t(p,4),1e-4)||(r.dequantQ41Ok=!1,console.warn("[selfValidate] dequant.Q4_1 en \xE9chec, repli sur CPU"))}if(r.dequantPq2Ok){let p=s(136),m=new DataView(p.buffer);for(let g=0;g<4;g++)m.setUint16(g*34,ce(.005+Math.random()*.05),!0);let h=await r.dequantizeByType("PQ2_0",p,512);t(h,Te(p,4),1e-4)||(r.dequantPq2Ok=!1,console.warn("[selfValidate] dequant.PQ2_0 en \xE9chec, repli sur CPU"))}}return!0}async function Gi(r,n){let{rand:t}=n;if(r.kqOk){let e=globalThis,a=(u,o,c)=>{let l=u==="Q4_K"?144:210,d=o*c/256,f=new Uint8Array(d*l);for(let p=0;p<f.length;p++)f[p]=Math.random()*256|0;for(let p=0;p<d;p++){let m=new DataView(f.buffer,p*l);u==="Q4_K"?(m.setUint16(0,ce(.01+Math.random()*.02),!0),m.setUint16(2,ce(.005+Math.random()*.01),!0)):m.setUint16(208,ce(.002+Math.random()*.004),!0)}return f},s=(u,o,c)=>{let l=0;for(let d of o)l=Math.max(l,Math.abs(d));return u.length===o.length&&u.every((d,f)=>Math.abs(d-o[f])<=c*(l+1))},i=null;try{for(let[u,o,c,l]of[["Q4_K",1,2560,37],["Q4_K",1,10240,5],["Q6_K",1,2560,37],["Q6_K",1,10240,5],["Q4_K",3,2560,9],["Q6_K",70,512,20]]){let d=a(u,l,c),f=u==="Q4_K"?ve(d,l*c/256):Be(d,l*c/256),p=t(o*c),m=new Float32Array(o*l);for(let G=0;G<o;G++)for(let x=0;x<l;x++){let k=0;for(let A=0;A<c;A++)k+=p[G*c+A]*f[x*c+A];m[G*l+x]=k}let h=r.uploadKq(u,d),g=r.storage(p.byteLength);r.device.queue.writeBuffer(g,0,p);let b=[],v=r.device.createCommandEncoder(),w=r.recMM(v,b,g,h,o,c,l,!1),y=r.device.createBuffer({size:o*l*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});v.copyBufferToBuffer(w,0,y,0,o*l*4),r.device.queue.submit([v.finish()]),await y.mapAsync(e.GPUMapMode.READ);let _=new Float32Array(y.getMappedRange().slice(0));if(y.unmap(),y.destroy(),h.buf.destroy(),r.release([...b,g]),!s(_,m,o===1?.002:.02)){i=`${u} m=${o} k=${c} n=${l}`;break}}}catch(u){i=String(u)}i?(r.kqOk=!1,console.error(`[selfValidate] poids K-quant natifs KO (${i}) : requantification int8.`)):console.log("[selfValidate] poids K-quant natifs OK (GEMV Q4_K/Q6_K, prefill via int8)")}return!0}async function on(r,n){let{rand:t}=n;{let c=globalThis,l=async(f,p,m,h,g,b)=>{let v=r.storage(p.byteLength);r.device.queue.writeBuffer(v,0,p);let w=r.storage(m.byteLength);r.device.queue.writeBuffer(w,0,m);let y=r.uniform([h,g,b?.hd??1,b?.nk??1,b?.rep??1]),_=r.storage(h*g*4),G=r.device.createCommandEncoder();r.recordPass(G,f,[y,v,w,_],f==="hadamard_rows"?[g/1024,h,1]:r.grid1D(h*g));let x=r.device.createBuffer({size:h*g*4,usage:c.GPUBufferUsage.COPY_DST|c.GPUBufferUsage.MAP_READ});G.copyBufferToBuffer(_,0,x,0,h*g*4),r.device.queue.submit([G.finish()]),await x.mapAsync(c.GPUMapMode.READ);let k=new Float32Array(x.getMappedRange().slice(0));return x.unmap(),x.destroy(),r.release([v,w,y,_]),k},d=async f=>{for(let[p,m,h]of[[1,5120,void 0],[3,6144,{hd:128,nk:16,rep:3}],[2,17408,void 0]]){let g=Float32Array.from({length:p*m},()=>Math.random()*2-1),b=Float32Array.from({length:m},()=>Math.random()<.5?-1:1),v=Zr(g,p,m,b,h),w=await l(f,g,b,p,m,h);for(let y=0;y<v.length;y++)if(!(Math.abs(w[y]-v[y])<=1e-4*(1+Math.abs(v[y]))))return`T=${p} W=${m}${h?" (perm)":""} : [${y}] ${w[y]} au lieu de ${v[y]}`}return null};try{let f=await d("hadamard_rows_naive");if(f)r.hadamardOk=!1,r.fwhtOk=!1,console.error(`[selfValidate] rotation de Hadamard KO (${f}) : un mod\xE8le \xE0 poids repli\xE9s refusera de charger.`);else if(r.fwhtOk){let p=await d("hadamard_rows");p?(r.fwhtOk=!1,console.error(`[selfValidate] FWHT KO (${p}) : repli sur le kernel na\xEFf.`)):console.log("[selfValidate] rotation de Hadamard OK (FWHT, 5 120 / 6 144 permut\xE9e / 17 408)")}}catch(f){r.hadamardOk=!1,r.fwhtOk=!1,console.error("[selfValidate] rotation de Hadamard KO :",f)}}let e=r.pq2GemmOk,a=r.pq2Vec2Ok;r.pq2Vec2Ok=!1;let s=r.pq2RtOk;r.pq2RtOk=!1;let i=r.pq2Rt2Ok;r.pq2Rt2Ok=!1;let u=async(c,l,d,f)=>{let p=globalThis,m=(B,F)=>{let q=0;for(let S of F)q=Math.max(q,Math.abs(S));return B.length===F.length&&B.every((S,M)=>Math.abs(S-F[M])<=f*(q+1))},h=d*l/128,g=new Uint8Array(h*34);for(let B=0;B<g.length;B++)g[B]=Math.random()*256|0;let b=new DataView(g.buffer);for(let B=0;B<h;B++)b.setUint16(B*34,ce(.01+Math.random()*.02),!0);let v=Te(g,h),w=t(c*l),y=new Float32Array(c*d);for(let B=0;B<c;B++)for(let F=0;F<d;F++){let q=0;for(let S=0;S<l;S++)q+=w[B*l+S]*v[F*l+S];y[B*d+F]=q}let _=r.uploadKq("PQ2_0",g),G=r.storage(w.byteLength);r.device.queue.writeBuffer(G,0,w);let x=[],k=r.device.createCommandEncoder(),A=r.recMM(k,x,G,_,c,l,d,!1),U=r.device.createBuffer({size:c*d*4,usage:p.GPUBufferUsage.COPY_DST|p.GPUBufferUsage.MAP_READ});k.copyBufferToBuffer(A,0,U,0,c*d*4),r.device.queue.submit([k.finish()]),await U.mapAsync(p.GPUMapMode.READ);let P=new Float32Array(U.getMappedRange().slice(0));return U.unmap(),U.destroy(),_.buf.destroy(),r.release([...x,G]),m(P,y)?null:`m=${c} k=${l} n=${d}`};if(r.pq2NativeOk){r.pq2GemmOk=!1;let c=globalThis,l=(f,p,m)=>{let h=0;for(let g of p)h=Math.max(h,Math.abs(g));return f.length===p.length&&f.every((g,b)=>Math.abs(g-p[b])<=m*(h+1))},d=null;try{for(let[f,p,m]of[[1,2560,37],[1,9728,5],[1,2048,13],[1,384,7],[3,2560,9]]){let h=m*p/128,g=new Uint8Array(h*34);for(let B=0;B<g.length;B++)g[B]=Math.random()*256|0;let b=new DataView(g.buffer);for(let B=0;B<h;B++)b.setUint16(B*34,ce(.01+Math.random()*.02),!0);let v=Te(g,h),w=t(f*p),y=new Float32Array(f*m);for(let B=0;B<f;B++)for(let F=0;F<m;F++){let q=0;for(let S=0;S<p;S++)q+=w[B*p+S]*v[F*p+S];y[B*m+F]=q}let _=r.uploadKq("PQ2_0",g),G=r.storage(w.byteLength);r.device.queue.writeBuffer(G,0,w);let x=[],k=r.device.createCommandEncoder(),A=r.recMM(k,x,G,_,f,p,m,!1),U=r.device.createBuffer({size:f*m*4,usage:c.GPUBufferUsage.COPY_DST|c.GPUBufferUsage.MAP_READ});k.copyBufferToBuffer(A,0,U,0,f*m*4),r.device.queue.submit([k.finish()]),await U.mapAsync(c.GPUMapMode.READ);let P=new Float32Array(U.getMappedRange().slice(0));if(U.unmap(),U.destroy(),_.buf.destroy(),r.release([...x,G]),!l(P,y,f===1?.002:.02)){d=`m=${f} k=${p} n=${m}`;break}}}catch(f){d=String(f)}d?(r.pq2NativeOk=!1,console.error(`[selfValidate] poids PQ2_0 natifs KO (${d}) : requantification int8.`)):console.log("[selfValidate] poids PQ2_0 natifs OK (GEMV ternaire, prefill via int8)")}r.pq2GemmOk=e&&r.pq2NativeOk;let o=r.pq2Gemm2Ok;if(r.pq2Gemm2Ok=!1,r.pq2GemmOk){let c=null;try{for(let[l,d,f]of[[2,2560,9],[3,384,67],[37,5120,70],[70,17408,33],[33,2560,129]])if(c=await u(l,d,f,.001),c)break}catch(l){c=String(l)}c?(r.pq2GemmOk=!1,console.error(`[selfValidate] GEMM PQ2_0 tuil\xE9 KO (${c}) : prefill par requantification int8.`)):console.log("[selfValidate] GEMM PQ2_0 tuil\xE9 OK (prefill sans requantification)")}if(r.pq2Gemm2Ok=o&&r.pq2GemmOk,r.pq2Gemm2Ok){let c=null;try{for(let[l,d,f]of[[64,2560,129],[70,17408,33],[65,384,67],[128,5120,130]])if(c=await u(l,d,f,.001),c)break}catch(l){c=String(l)}c?(r.pq2Gemm2Ok=!1,console.error(`[selfValidate] GEMM PQ2_0 v2 KO (${c}) : tuile 32\xD764 au prefill.`)):console.log("[selfValidate] GEMM PQ2_0 v2 OK (tuile 64\xD7128)")}if(r.pq2Vec2Ok=a&&r.pq2NativeOk,r.pq2Vec2Ok){let c=null;try{for(let[l,d,f]of[[2,5120,37],[2,17408,9],[2,6144,13],[2,384,67],[2,2560,130]])if(c=await u(l,d,f,.002),c)break}catch(l){c=String(l)}c?(r.pq2Vec2Ok=!1,console.error(`[selfValidate] GEMV PQ2_0 \xE0 deux lignes KO (${c}) : m = 2 par le GEMM tuil\xE9.`)):console.log("[selfValidate] GEMV PQ2_0 \xE0 deux lignes OK (v\xE9rification MTP)")}if(r.pq2RtOk=s&&r.pq2NativeOk,r.pq2RtOk){let c=null;try{for(let[l,d,f]of[[1,5120,37],[1,17408,9],[1,6144,16],[1,2560,130],[1,384,67],[1,128,262153]])if(c=await u(l,d,f,.002),c)break}catch(l){c=String(l)}c?(r.pq2RtOk=!1,console.error(`[selfValidate] GEMV PQ2_0 tuil\xE9 KO (${c}) : d\xE9codage par matmul_t_pq2_vec.`)):console.log("[selfValidate] GEMV PQ2_0 tuil\xE9 OK (d\xE9codage, 8 lignes par workgroup)")}if(r.pq2Rt2Ok=i&&r.pq2NativeOk,r.pq2Rt2Ok){let c=null;try{for(let[l,d,f]of[[2,5120,37],[2,17408,9],[2,6144,16],[2,2560,130],[2,384,67],[2,128,131077]])if(c=await u(l,d,f,.002),c)break}catch(l){c=String(l)}c?(r.pq2Rt2Ok=!1,console.error(`[selfValidate] GEMV PQ2_0 tuil\xE9 \xE0 deux lignes KO (${c}) : v\xE9rification MTP par vec2.`)):console.log("[selfValidate] GEMV PQ2_0 tuil\xE9 \xE0 deux lignes OK (v\xE9rification MTP)")}return!0}var Ai=V(()=>{"use strict";Se();Se()});async function Pi(r,n){let{rand:t}=n;if(r.rwkvWkv7Ok){let i=t(128),u=t(16),o=t(16),c=t(16),l=t(16),d=t(16),f=Float32Array.from({length:16},()=>Math.random()*.5+.5),p=i.slice(),m=new Float32Array(16);for(let x=0;x<2;x++){let k=x*8;for(let A=0;A<8;A++){let U=x*8*8+A*8,P=c[k+A],B=0;for(let q=0;q<8;q++)B+=d[k+q]*p[U+q];let F=0;for(let q=0;q<8;q++){let S=f[k+q]*p[U+q]+P*o[k+q]+l[k+q]*B;p[U+q]=S,F+=u[k+q]*S}m[k+A]=F}}let h=await r.rwkvWkv7(i.slice(),u,f,o,c,d,l,2,8),g=(x,k)=>x.length===k.length&&x.every((A,U)=>Math.abs(A-k[U])<=.001*(1+Math.abs(k[U])));!g(h.S,p)||!g(h.y,m)?(r.rwkvWkv7Ok=!1,console.error("[selfValidate] RWKV-7 WKV KO sur ce GPU : une archi RWKV (moteur v2) refuserait de charger (non bloquant pour le chat texte).")):console.log("[selfValidate] RWKV-7 WKV OK (r\xE9currence \xE0 \xE9tat fixe, moteur v2)");let b=16,v=t(b),w=t(b),y=t(b*6),_=new Float32Array(b*6);for(let x=0;x<6;x++)for(let k=0;k<b;k++){let A=x*b+k;_[A]=v[k]+(w[k]-v[k])*y[A]}let G=await r.rwkvTokenShift(v,w,y,b);if(g(G,_)?console.log("[selfValidate] RWKV-7 token-shift OK"):(r.rwkvWkv7Ok=!1,console.error("[selfValidate] RWKV-7 token-shift KO sur ce GPU (non bloquant pour le chat texte).")),r.rwkvResidentOk){let x=globalThis,k=x.GPUBufferUsage.STORAGE|x.GPUBufferUsage.COPY_DST|x.GPUBufferUsage.COPY_SRC,A=2,U=8,P=A*U,B=(q,S)=>{let M=Math.max(16,Math.ceil((q.length*4+(S?4:0))/16)*16),O=r.device.createBuffer({size:M,usage:x.GPUBufferUsage.UNIFORM|x.GPUBufferUsage.COPY_DST});return r.device.queue.writeBuffer(O,0,new Uint32Array(q)),S&&r.device.queue.writeBuffer(O,S.off,new Float32Array([S.val])),O},F=q=>r.device.createBuffer({size:q*4,usage:k});try{let q=t(P),S=t(P),M=t(P),O=Float32Array.from({length:P},()=>Math.random()),R=new Float32Array(P),D=new Float32Array(P),C=new Float32Array(P);for(let ke=0;ke<A;ke++){let he=0;for(let Me=0;Me<U;Me++){let Pe=q[ke*U+Me]*S[ke*U+Me];he+=Pe*Pe}he=Math.sqrt(he)||1e-12;for(let Me=0;Me<U;Me++){let Pe=ke*U+Me,Zt=q[Pe]*S[Pe]/he;D[Pe]=-Zt,C[Pe]=Zt*O[Pe],R[Pe]=q[Pe]*(1+(O[Pe]-1)*M[Pe])}}let $=F(P),N=F(P),ne=F(P);r.dispatch("rwkv_kprep",[B([A,U]),r.buf(q,k),r.buf(O,k),r.buf(S,k),r.buf(M,k),$,N,ne],r.grid1D(A));let ae=g(await r.readBack($,P*4),R)&&g(await r.readBack(N,P*4),D)&&g(await r.readBack(ne,P*4),C);$.destroy?.(),N.destroy?.(),ne.destroy?.();let ie=t(P),ue=t(P),j=t(P),I=t(P),T=t(P),L=t(P),Q=new Float32Array(P);for(let ke=0;ke<A;ke++){let he=ke*U,Me=0;for(let we=0;we<U;we++)Me+=ie[he+we];Me/=U;let Pe=0;for(let we=0;we<U;we++){let Jn=ie[he+we]-Me;Pe+=Jn*Jn}Pe/=U;let Zt=1/Math.sqrt(Pe+64e-5),Xn=0;for(let we=0;we<U;we++)Xn+=ue[he+we]*R[he+we]*j[he+we];for(let we=0;we<U;we++)Q[he+we]=(ie[he+we]-Me)*Zt*T[he+we]+L[he+we]+Xn*I[he+we]}let H=new Float32Array(2*P);H.set(T,0),H.set(L,P);let K=F(P);r.dispatch("rwkv_out_gn",[B([A,U],{off:8,val:64e-5}),r.buf(ie,k),r.buf(ue,k),r.buf(R,k),r.buf(j,k),r.buf(I,k),r.buf(H,k),K],r.grid1D(A));let E=g(await r.readBack(K,P*4),Q);K.destroy?.();let W=t(P),ee=t(P),J=Float32Array.from(W,(ke,he)=>Math.exp(-.606531/(1+Math.exp(-(ke+ee[he]))))),re=F(P);r.dispatch("rwkv_decay",[r.buf(W,k),r.buf(ee,k),re],r.grid1D(P));let te=g(await r.readBack(re,P*4),J);re.destroy?.();let oe=t(P),Z=t(P),Y=t(P),me=t(P),X=Float32Array.from(oe,(ke,he)=>ke+(Z[he]-ke)*(1/(1+Math.exp(-(Y[he]+me[he]))))),pe=r.buf(oe,k);r.dispatch("rwkv_vresid",[pe,r.buf(Z,k),r.buf(Y,k),r.buf(me,k)],r.grid1D(P));let se=g(await r.readBack(pe,P*4),X);pe.destroy?.();let Je=t(P),Re=t(P),zn=t(P),wo=Float32Array.from(Je,(ke,he)=>ke+(Re[he]-ke)*zn[he]),Kr=F(P);r.dispatch("rwkv_lerp",[r.buf(Je,k),r.buf(Re,k),r.buf(zn,k),Kr],r.grid1D(P));let In=g(await r.readBack(Kr,P*4),wo);Kr.destroy?.();let Vn=t(P),yo=Float32Array.from(Vn,ke=>{let he=Math.max(ke,0);return he*he}),jr=F(P);r.dispatch("sqrelu",[r.buf(Vn,k),jr],r.grid1D(P));let Yn=g(await r.readBack(jr,P*4),yo);jr.destroy?.(),!ae||!E||!te||!se||!In||!Yn?(r.rwkvResidentOk=!1,console.error(`[selfValidate] glu RWKV r\xE9sidente KO sur ce GPU (kprep:${ae} gn:${E} decay:${te} vresid:${se} lerp:${In} sqrelu:${Yn}). Repli forwardToken JS+readback (correct, lent).`)):console.log("[selfValidate] glu RWKV r\xE9sidente OK (kprep, out_gn, decay, vresid, lerp, sqrelu)")}catch(q){r.rwkvResidentOk=!1,console.error("[selfValidate] glu RWKV r\xE9sidente : erreur d\u2019ex\xE9cution. Repli forwardToken JS+readback.",q)}}}return!0}async function Ui(r,n){if(r.lfm2ShortConvOk){let t=f=>Float32Array.from({length:f},()=>Math.random()*2-1),e=(f,p)=>f.length===p.length&&f.every((m,h)=>Math.abs(m-p[h])<=.001*(1+Math.abs(p[h]))),i=t(96),u=t(64),o=t(96),c=new Float32Array(32),l=u.slice();for(let f=0;f<32;f++){let p=i[f]*i[64+f],m=o[f*3+2]*p;for(let h=0;h<2;h++)m+=o[f*3+h]*u[h*32+f];for(let h=0;h+2<3;h++)l[h*32+f]=u[(h+1)*32+f];l[32+f]=p,c[f]=m*i[32+f]}let d=await r.lfm2ShortConv(i,u.slice(),o,32,3);!e(d.out,c)||!e(d.state,l)?(r.lfm2ShortConvOk=!1,console.error("[selfValidate] LFM2 shortconv KO sur ce GPU : une archi lfm2 refuserait de charger (non bloquant pour le reste).")):console.log("[selfValidate] LFM2 shortconv OK (conv courte gat\xE9e, moteur v2)")}return!0}async function qi(r,n){let{rand:t}=n;if(r.qwen35SsmOk){let e=(u,o,c=.001)=>u.length===o.length&&u.every((l,d)=>Math.abs(l-o[d])<=c*(1+Math.abs(o[d]))),a=u=>{let o=r.storage(u.byteLength);return r.device.queue.writeBuffer(o,0,u),o},s=async(u,o)=>r.readBack(u,o*4),i=null;try{{let o=[3,2],c=t(8192*4),l=new Float32Array(3*8192),d=new Float32Array(3*8192),f=a(l),p=a(c),m=new Float32Array(3*8192),h=a(new Float32Array(3*8192));for(let g of o){let b=t(g*8192),v=new Float32Array(g*8192);for(let k=0;k<8192;k++){let A=d[k],U=d[8192+k],P=d[2*8192+k];for(let B=0;B<g;B++){let F=b[B*8192+k],q=A*c[k*4]+U*c[k*4+1]+P*c[k*4+2]+F*c[k*4+3];v[B*8192+k]=q/(1+Math.exp(-q)),A=U,U=P,P=F,g===3&&B===0&&(m[k]=A,m[8192+k]=U,m[2*8192+k]=P)}d[k]=A,d[8192+k]=U,d[2*8192+k]=P}let w=a(b),y=[],_=r.device.createCommandEncoder(),G=g===3?r.recQwen35Conv(_,y,w,p,f,g,8192,h,0):r.recQwen35Conv(_,y,w,p,f,g,8192);r.device.queue.submit([_.finish()]);let x=await s(G,g*8192);if(r.release([...y,w]),!e(x,v)){i=`conv(T=${g})`;break}}!i&&!e(await s(h,3*8192),m)&&(i="conv.instantan\xE9"),r.release([h]),!i&&!e(await s(f,3*8192),d)&&(i="conv.\xE9tat"),r.release([f,p])}if(!i){let m=t(32),h=Float32Array.from({length:32},()=>-.05-Math.random()*.3),g=new Float32Array(4096*128),b=a(new Float32Array(4096*128)),v=a(m),w=a(h),y=new Float32Array(4096*128),_=a(new Float32Array(4096*128));for(let G of[3,1]){let x=t(G*8192),k=t(G*32),A=t(G*32),U=new Float32Array(G*32*128);for(let R=0;R<G;R++)for(let D=0;D<32;D++){let C=D%16,$=R*8192,N=x.subarray($+2048+C*128,$+2048+C*128+128),ne=x.subarray($+C*128,$+C*128+128),ae=x.subarray($+4096+D*128,$+4096+D*128+128),ie=0,ue=0;for(let K=0;K<128;K++)ie+=N[K]*N[K],ue+=ne[K]*ne[K];let j=1/Math.sqrt(ie+1e-6),I=1/Math.sqrt(ue+1e-6)/Math.sqrt(128),T=k[R*32+D]+m[D],L=Math.exp((T>20?T:Math.log(1+Math.exp(T)))*h[D]),Q=1/(1+Math.exp(-A[R*32+D])),H=D*128*128;for(let K=0;K<16384;K++)g[H+K]*=L;for(let K=0;K<128;K++){let E=0;for(let J=0;J<128;J++)E+=g[H+J*128+K]*N[J]*j;let W=(ae[K]-E)*Q,ee=0;for(let J=0;J<128;J++)g[H+J*128+K]+=N[J]*j*W,ee+=g[H+J*128+K]*ne[J]*I;U[(R*32+D)*128+K]=ee}G===3&&R===0&&y.set(g.subarray(H,H+16384),H)}let P=a(x),B=a(k),F=a(A),q=[],S=r.device.createCommandEncoder(),M=G===3?r.recQwen35Gdn(S,q,P,B,F,v,w,b,G,32,16,128,8192,2048,4096,1e-6,_,0):r.recQwen35Gdn(S,q,P,B,F,v,w,b,G,32,16,128,8192,2048,4096,1e-6);r.device.queue.submit([S.finish()]);let O=await s(M,G*32*128);if(r.release([...q,P,B,F]),!e(O,U,.002)){i=`gdn(T=${G})`;break}}!i&&!e(await s(b,4096*128),g,.002)&&(i="gdn.\xE9tat"),!i&&!e(await s(_,4096*128),y,.002)&&(i="gdn.instantan\xE9"),r.release([_]),r.release([b,v,w])}if(!i){let p=t(3072),m=Float32Array.from(p);for(let y=0;y<12;y++){let _=17+Math.floor(y/4);for(let G=0;G<64/2;G++){let x=_/Math.pow(1e7,2*G/64),k=Math.cos(x),A=Math.sin(x),U=p[y*256+G],P=p[y*256+G+64/2];m[y*256+G]=U*k-P*A,m[y*256+G+64/2]=P*k+U*A}}let h=a(p),g=[],b=r.device.createCommandEncoder(),v=r.recRopePartial(b,g,h,12,256,4,17,1e7,64);r.device.queue.submit([b.finish()]);let w=await s(v,12*256);r.release([...g,h]),e(w,m)||(i="rope_partial")}}catch(u){i=String(u)}i?(r.qwen35SsmOk=!1,console.error(`[selfValidate] Qwen 3.5 (lot) KO (${i}) : un mod\xE8le qwen35 refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] Qwen 3.5 OK (conv k=4 par lot, Gated DeltaNet par lot, instantan\xE9s, RoPE partiel)")}if(r.qwen35SsmOk){let u=new Float32Array(128).fill(.05),o=new Float32Array(128).fill(.02),c=new Float32Array(128).fill(.1),l=new Float32Array([-.05,-.02]),d=new Float32Array([.8,.9]),f=new Float32Array(8192),p=new Float32Array(192),m=new Float32Array(64).fill(.3),h=new Float32Array(256).fill(.25);try{let g=await r.qwen35Conv1d(m,p.slice(),h,64,4),b=await r.qwen35DeltaNetStep(u,o,c,l,d,f.slice(),64,64,2);!g.out||g.out.length!==64||!b.out||b.out.length!==128?(r.qwen35SsmOk=!1,console.error("[selfValidate] Qwen 3.5 SSM KO : dimension invalide")):console.log("[selfValidate] Qwen 3.5 SSM OK (conv causale 1D + Gated DeltaNet, moteur v2)")}catch(g){r.qwen35SsmOk=!1,console.error("[selfValidate] Qwen 3.5 SSM KO :",g)}}return!0}async function Bi(r,n){let{rand:t}=n;if(r.gemma4Ok){let e=(s,i)=>s.length===i.length&&s.every((u,o)=>Math.abs(u-i[o])<=.001*(1+Math.abs(i[o]))),a=async()=>{let s=globalThis,i=async(l,d)=>{let f=[],p=r.device.createCommandEncoder(),m=d(p,f),h=r.device.createBuffer({size:l*4,usage:s.GPUBufferUsage.COPY_DST|s.GPUBufferUsage.MAP_READ});p.copyBufferToBuffer(m,0,h,0,l*4),r.device.queue.submit([p.finish()]),await h.mapAsync(s.GPUMapMode.READ);let g=new Float32Array(h.getMappedRange().slice(0));return h.unmap(),h.destroy(),r.release(f),g},u=l=>{let d=r.storage(l.byteLength);return r.device.queue.writeBuffer(d,0,l),d};{let d=t(5120),f=.4453125,p=u(d),m=await i(5120,(h,g)=>r.recScale(h,g,p,f,5120));if(r.release([p]),!e(m,d.map(h=>h*f)))return"scale"}{let f=t(12288),p=new Float32Array(512).fill(1),m=u(f),h=u(p),g=await i(24*512,(v,w)=>r.recRmsnorm(v,w,m,h,24,512,1e-6));r.release([m,h]);let b=new Float32Array(24*512);for(let v=0;v<24;v++){let w=0;for(let _=0;_<512;_++)w+=f[v*512+_]**2;let y=1/Math.sqrt(w/512+1e-6);for(let _=0;_<512;_++)b[v*512+_]=f[v*512+_]*y}if(!e(g,b))return"rmsnorm(hd=512, poids 1)"}let o=r.attnWideOk,c=r.attnSplitOk;r.attnWideOk=!1,r.attnSplitOk=!1;try{for(let l of[{hd:256,win:4,nT:3,past:5},{hd:512,win:0,nT:2,past:4},{hd:512,win:0,nT:1,past:9}]){let p=l.past+l.nT,m=t(l.nT*8*l.hd),h=t(p*2*l.hd),g=t(p*2*l.hd),b=u(m),v=u(h),w=u(g),y=await i(l.nT*8*l.hd,(_,G)=>r.recAttention(_,G,b,v,w,l.nT,8,2,l.hd,p,l.past,1,0,l.win));if(r.release([b,v,w]),!e(y,Ue(m,h,g,l.nT,8,2,l.hd,l.past,1,0,l.win)))return`attention(hd=${l.hd}, fen\xEAtre=${l.win}, nT=${l.nT})`}}finally{r.attnWideOk=o,r.attnSplitOk=c}return null};try{let s=await a();s?(r.gemma4Ok=!1,console.error(`[selfValidate] Gemma 4 KO (${s}) : un mod\xE8le gemma4 refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] Gemma 4 OK (scale, rmsnorm hd 512, attention hd 256/512 fen\xEAtr\xE9e)")}catch(s){r.gemma4Ok=!1,console.error("[selfValidate] Gemma 4 KO :",s)}}return!0}async function un(r,n){let{rand:t}=n;if(r.moeOk){let e=globalThis,a=async(c,l,d)=>{let f=r.device.createBuffer({size:d*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});c.copyBufferToBuffer(l,0,f,0,d*4),r.device.queue.submit([c.finish()]),await f.mapAsync(e.GPUMapMode.READ);let p=new Float32Array(f.getMappedRange().slice(0));return f.unmap(),f.destroy(),p},s=c=>{let l=r.storage(c.byteLength);return r.device.queue.writeBuffer(l,0,c),l},i=(c,l,d)=>{let f=c==="Q4_K"?144:210,p=l*d/256,m=new Uint8Array(p*f);for(let h=0;h<m.length;h++)m[h]=Math.random()*256|0;for(let h=0;h<p;h++){let g=new DataView(m.buffer,h*f);c==="Q4_K"?(g.setUint16(0,ce(.01+Math.random()*.02),!0),g.setUint16(2,ce(.005+Math.random()*.01),!0)):g.setUint16(208,ce(.002+Math.random()*.004),!0)}return m},u=(c,l,d)=>{let f=0;for(let p of l)f=Math.max(f,Math.abs(p));return c.length===l.length&&c.every((p,m)=>Math.abs(p-l[m])<=d*(f+1))},o=async()=>{{let p=t(384).map(y=>y*4),m=s(p),h=[],g=r.device.createCommandEncoder(),b=r.recMoeRoute(g,h,m,3,128,8,1.5),v=await a(g,b.w,24);g=r.device.createCommandEncoder();let w=new Uint32Array((await a(g,b.ids,24)).buffer);r.release([...h,m]);for(let y=0;y<3;y++){let _=Array.from({length:128},(A,U)=>U).sort((A,U)=>p[y*128+U]-p[y*128+A]).slice(0,8),G=p[y*128+_[0]],x=_.map(A=>Math.exp(p[y*128+A]-G)),k=x.reduce((A,U)=>A+U,0);for(let A=0;A<8;A++){if(w[y*8+A]!==_[A])return`moe_route ids (t=${y}, j=${A})`;if(Math.abs(v[y*8+A]-x[A]/k*1.5)>1e-4)return`moe_route poids (t=${y}, j=${A})`}}}for(let[c,l,d,f,p]of[["Q4_K",1,2048,512,!0],["Q4_K",3,2048,512,!0],["Q6_K",1,512,2048,!1],["Q6_K",3,512,2048,!1]]){let g=l*4,b=i(c,12*f,d),v=c==="Q4_K"?ve(b,12*f*d/256):Be(b,12*f*d/256),w=new Uint32Array(g);for(let q=0;q<l;q++){let S=Array.from({length:12},(M,O)=>O).sort(()=>Math.random()-.5);for(let M=0;M<4;M++)w[q*4+M]=S[M]}let _=t((p?l:g)*d),G=new Float32Array(g*f);for(let q=0;q<g;q++){let S=p?Math.floor(q/4):q,M=w[q];for(let O=0;O<f;O++){let R=0;for(let D=0;D<d;D++)R+=_[S*d+D]*v[(M*f+O)*d+D];G[q*f+O]=R}}let x=r.uploadKq(c,b),k=s(_),A=s(w),U=[],P=r.device.createCommandEncoder(),B=r.recMoeGemv(P,U,k,x,A,g,p?4:1,d,f),F=await a(P,B,g*f);if(x.buf.destroy(),r.release([...U,k,A]),!u(F,G,.002))return`moe gemv ${c} T=${l} k=${d} n=${f}`}{let f=t(49152),p=t(24),m=s(f),h=s(p),g=[],b=r.device.createCommandEncoder(),v=await a(b,r.recMoeSum(b,g,m,h,3,8,2048),3*2048);r.release([...g,m,h]);let w=new Float32Array(3*2048);for(let y=0;y<3;y++)for(let _=0;_<2048;_++){let G=0;for(let x=0;x<8;x++)G+=f[(y*8+x)*2048+_]*p[y*8+x];w[y*2048+_]=G}if(!u(v,w,1e-4))return"moe_sum"}return null};try{let c=await o();c?(r.moeOk=!1,console.error(`[selfValidate] MoE KO (${c}) : un mod\xE8le \xE0 experts refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] MoE OK (routage top-K, GEMV d'experts Q4_K/Q6_K, somme pond\xE9r\xE9e)")}catch(c){r.moeOk=!1,console.error("[selfValidate] MoE KO :",c)}}if(r.moeOk&&r.moeGemmOk){let e=globalThis,a=o=>{let c=r.storage(o.byteLength);return r.device.queue.writeBuffer(c,0,o),c},s=(o,c,l)=>{let d=o==="Q4_K"?144:210,f=c*l/256,p=new Uint8Array(f*d);for(let m=0;m<p.length;m++)p[m]=Math.random()*256|0;for(let m=0;m<f;m++){let h=new DataView(p.buffer,m*d);o==="Q4_K"?(h.setUint16(0,ce(.01+Math.random()*.02),!0),h.setUint16(2,ce(.005+Math.random()*.01),!0)):h.setUint16(208,ce(.002+Math.random()*.004),!0)}return p},i=(o,c,l)=>{let d=0;for(let f of c)d=Math.max(d,Math.abs(f));return o.length===c.length&&o.every((f,p)=>Math.abs(f-c[p])<=l*(d+1))},u=null;try{for(let[o,c,l,d]of[["Q4_K",2048,512,!0],["Q6_K",512,2048,!1],["Q4_K",512,130,!1]]){let g=s(o,16*l,c),b=o==="Q4_K"?ve(g,16*l*c/256):Be(g,16*l*c/256),v=new Uint32Array(160);for(let q=0;q<40;q++){let S=Array.from({length:12},(M,O)=>O+1).sort(()=>Math.random()-.5);v[q*4]=0;for(let M=1;M<4;M++)v[q*4+M]=S[M]}let w=t((d?40:160)*c),y=new Float32Array(160*l);for(let q=0;q<160;q++){let S=d?Math.floor(q/4):q,M=v[q];for(let O=0;O<l;O++){let R=0;for(let D=0;D<c;D++)R+=w[S*c+D]*b[(M*l+O)*c+D];y[q*l+O]=R}}let _=r.uploadKq(o,g),G=a(w),x=a(v),k=[],A=r.device.createCommandEncoder(),U=r.recMoeGroup(A,k,x,160,16),P=r.recMoeGemm(A,k,G,_,U,160,16,40,d?4:1,c,l),B=r.device.createBuffer({size:160*l*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});A.copyBufferToBuffer(P,0,B,0,160*l*4),r.device.queue.submit([A.finish()]),await B.mapAsync(e.GPUMapMode.READ);let F=new Float32Array(B.getMappedRange().slice(0));if(B.unmap(),B.destroy(),_.buf.destroy(),r.release([...k,G,x]),!i(F,y,.002)){u=`${o} k=${c} n=${l}`;break}}}catch(o){u=String(o)}u?(r.moeGemmOk=!1,console.error(`[selfValidate] GEMM MoE group\xE9 KO (${u}) : prefill MoE par GEMV par case.`)):console.log("[selfValidate] GEMM MoE group\xE9 OK (Q4_K/Q6_K, expert chaud sur deux tuiles, experts absents)")}return!0}async function Si(r,n){let{rand:t}=n;if(r.k2hOk){let e=globalThis;try{for(let a of[1,3]){let c=t(a*4096),l=t(4096).map(v=>1+v),d=r.storage(c.byteLength),f=r.storage(l.byteLength);r.device.queue.writeBuffer(d,0,c),r.device.queue.writeBuffer(f,0,l);let p=[],m=r.device.createCommandEncoder(),h=r.recRmsnormGrouped(m,p,d,f,a,4096,4,1e-6),g=r.device.createBuffer({size:a*4096*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ});m.copyBufferToBuffer(h,0,g,0,a*4096*4),r.device.queue.submit([m.finish()]),await g.mapAsync(e.GPUMapMode.READ);let b=new Float32Array(g.getMappedRange().slice(0));g.unmap(),g.destroy(),r.release([...p,d,f]);for(let v=0;v<a&&r.k2hOk;v++)for(let w=0;w<4&&r.k2hOk;w++){let y=0;for(let G=0;G<1024;G++)y+=c[v*4096+w*1024+G]**2;let _=1/Math.sqrt(y/1024+1e-6);for(let G=0;G<1024;G++){let x=c[v*4096+w*1024+G]*_*l[w*1024+G];if(Math.abs(b[v*4096+w*1024+G]-x)>.001*(1+Math.abs(x))){r.k2hOk=!1;break}}}}r.k2hOk?console.log("[selfValidate] K2-Horizon OK (RMSNorm group\xE9e)"):console.error("[selfValidate] K2-Horizon KO (RMSNorm group\xE9e) : un mod\xE8le k2-horizon refuserait de charger.")}catch(a){r.k2hOk=!1,console.error("[selfValidate] K2-Horizon KO :",a)}}return!0}async function Fi(r,n){let{rand:t}=n;if(r.sparkOk){let e=(o,c)=>o.length===c.length&&o.every((l,d)=>Math.abs(l-c[d])<=.001*(1+Math.abs(c[d]))),a=globalThis,s=async(o,c)=>{let l=[],d=r.device.createCommandEncoder(),f=c(d,l),p=r.device.createBuffer({size:o*4,usage:a.GPUBufferUsage.COPY_DST|a.GPUBufferUsage.MAP_READ});d.copyBufferToBuffer(f,0,p,0,o*4),r.device.queue.submit([d.finish()]),await p.mapAsync(a.GPUMapMode.READ);let m=new Float32Array(p.getMappedRange().slice(0));return p.unmap(),p.destroy(),r.release(l),m},i=o=>{let c=r.storage(o.byteLength);return r.device.queue.writeBuffer(c,0,o),c},u=async()=>{{let f=t(12288),p=t(48),m=i(f),h=i(p),g=await s(12288,(b,v)=>r.recHeadGate(b,v,m,h,12288,256));if(r.release([m,h]),!e(g,f.map((b,v)=>b/(1+Math.exp(-p[Math.floor(v/256)])))))return"head_gate"}{let h=t(2048),g=i(h),b=await s(8*256,(y,_)=>r.recRopePartial(y,_,g,8,256,4,37,5e6,64));r.release([g]);let v=h.slice(),w=64/2;for(let y=0;y<8;y++){let _=37+Math.floor(y/4),G=y*256;for(let x=0;x<w;x++){let k=_/Math.pow(5e6,2*x/64),A=Math.cos(k),U=Math.sin(k);v[G+x]=h[G+x]*A-h[G+x+w]*U,v[G+x+w]=h[G+x+w]*A+h[G+x]*U}}if(!e(b,v))return"rope_partial(hd=256, nRot=64)"}return null};try{let o=await u();o?(r.sparkOk=!1,console.error(`[selfValidate] Spark-X2.5 KO (${o}) : un mod\xE8le spark2_5 refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] Spark-X2.5 OK (porte par t\xEAte, RoPE partiel 64/256)")}catch(o){r.sparkOk=!1,console.error("[selfValidate] Spark-X2.5 KO :",o)}}return!0}async function Mi(r,n){let{rand:t}=n;if(r.lfm3Ok||r.lfm2GraphOk){let e=(c,l)=>c.length===l.length&&c.every((d,f)=>Math.abs(d-l[f])<=.001*(1+Math.abs(l[f]))),a=globalThis,s=c=>{let l=r.storage(c.byteLength);return r.device.queue.writeBuffer(l,0,c),l},i=async(c,l)=>{let d=[],f=r.device.createCommandEncoder(),m=l(f,d).map((g,b)=>{let v=r.device.createBuffer({size:c[b]*4,usage:a.GPUBufferUsage.COPY_DST|a.GPUBufferUsage.MAP_READ});return f.copyBufferToBuffer(g,0,v,0,c[b]*4),v});r.device.queue.submit([f.finish()]);let h=[];for(let g of m)await g.mapAsync(a.GPUMapMode.READ),h.push(new Float32Array(g.getMappedRange().slice(0))),g.unmap(),g.destroy();return r.release(d),h},u=async(c,l)=>{for(let f of l){let p=t(f*3*2048),m=t((c-1)*2048),h=t(2048*c),g=m.slice(),b=new Float32Array(f*2048);for(let x=0;x<f;x++){let k=x*3*2048;for(let A=0;A<2048;A++){let U=p[k+A]*p[k+4096+A],P=h[A*c+(c-1)]*U;for(let B=0;B<c-1;B++)P+=h[A*c+B]*g[B*2048+A];for(let B=0;B+2<c;B++)g[B*2048+A]=g[(B+1)*2048+A];g[(c-2)*2048+A]=U,b[x*2048+A]=P*p[k+2048+A]}}let v=s(p),w=s(m),y=s(h),[_,G]=await i([f*2048,(c-1)*2048],(x,k)=>[r.recShortConv(x,k,v,w,y,2048,c,f),w]);if(r.release([v,w,y]),!e(_,b))return`shortconv LC=${c} T=${f} (sortie)`;if(!e(G,g))return`shortconv LC=${c} T=${f} (\xE9tat)`}return null};if(r.lfm2GraphOk)try{let c=r.lfm2ShortConvOk?await u(3,[1,2,9]):"kernel shortconv LFM2 coup\xE9";c?(r.lfm2GraphOk=!1,console.error(`[selfValidate] LFM2 GGUF KO (${c}) : un GGUF lfm2 refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] LFM2 GGUF OK (shortconv noyau 3 mono/batch\xE9e)")}catch(c){r.lfm2GraphOk=!1,console.error("[selfValidate] LFM2 GGUF KO :",c)}let o=async()=>{let c=await u(7,[1,3,9]);if(c)return c;{let m=t(6144),h=t(48),g=s(m),b=s(h),[v]=await i([6144],(w,y)=>[r.recHeadGate(w,y,g,b,6144,128)]);if(r.release([g,b]),!e(v,m.map((w,y)=>w/(1+Math.exp(-h[Math.floor(y/128)])))))return"head_gate 16\xD7128"}{let b=t(1024),v=Float32Array.from({length:64},(x,k)=>k<64/2?1:1+k),w=s(b),y=s(v),[_]=await i([1024],(x,k)=>[r.recRopeFactors(x,k,w,y,8,128,4,41,1e6,!1)]);r.release([w,y]);let G=b.slice();for(let x=0;x<8;x++){let k=41+Math.floor(x/4),A=x*128;for(let U=0;U<64;U++){let P=k/(Math.pow(1e6,2*U/128)*v[U]),B=Math.cos(P),F=Math.sin(P);G[A+U]=b[A+U]*B-b[A+U+64]*F,G[A+U+64]=b[A+U+64]*B+b[A+U]*F}}if(!e(_,G))return"rope_factors NEOX hd 128"}return null};if(r.lfm3Ok)try{let c=await o();c?(r.lfm3Ok=!1,console.error(`[selfValidate] LFM3 KO (${c}) : un mod\xE8le lfm3 refuserait de charger (non bloquant pour le reste).`)):console.log("[selfValidate] LFM3 OK (shortconv noyau 7 mono/d\xE9roul\xE9e/batch\xE9e, porte par t\xEAte, RoPE \xE0 facteurs)")}catch(c){r.lfm3Ok=!1,console.error("[selfValidate] LFM3 KO :",c)}}return!0}var Oi=V(()=>{"use strict";Se();Se()});async function Ri(r){r.validationFailure=null;let n=Za(r),t=r.gemvRtOk;r.gemvRtOk=!1;let e=r.gemvRt1Ok;return r.gemvRt1Ok=!1,await Eo(r,n,t,e)?Do(r):!1}async function Eo(r,n,t,e){let a=z("validateall")==="1",s=[],i=async u=>await u?!0:a?(s.push(r.validationFailure||"?"),!0):!1;if(!await i(ai(r,n))||!await i(di(r,n))||!await i(pi(r,n))||!await i(mi(r,n))||!await i(bi(r,n))||!await i(hi(r,n))||!await i(yi(r,n))||!await i(gi(r,n))||!await i(_i(r,n))||!await i(ki(r,n))||!await i(Pi(r,n))||!await i(Ui(r,n))||!await i(qi(r,n))||!await i(Bi(r,n)))return!1;if(a){if(!await i(un(r,n)))return!1}else Ci(r,n,"moe",un);if(!await i(Si(r,n))||!await i(Fi(r,n))||!await i(Mi(r,n))||!await i(vi(r,n))||!await i(Gi(r,n)))return!1;if(a){if(!await i(on(r,n)))return!1}else Ci(r,n,"pq2",on);return!await i(ii(r,n))||(r.gemvRtOk=t,!await i(si(r,n)))||(r.gemvRt1Ok=e,!await i(oi(r,n)))||!await i(li(r,n))?!1:s.length?(r.validationFailure=s.join(", "),console.error(`[selfValidate] validateall : ${s.length} \xE9chec(s) bloquant(s) : ${s.join(", ")}`),!1):!0}function Ci(r,n,t,e){let a=r,s=Lo[t],i=s.map(o=>a[o]);for(let o of s)a[o]=!1;let u=null;r.familyPending[t]=()=>u??(u=(async()=>{s.forEach((c,l)=>{a[c]=i[l]});let o=performance.now();try{await e(r,n)}catch(c){for(let l of s)a[l]=!1;console.error(`[selfValidate] tests ${t} KO :`,c)}console.log(`[selfValidate] tests ${t} lanc\xE9s au chargement du mod\xE8le (${Math.round(performance.now()-o)} ms)`)})())}async function Do(r){let n=await r.validateDiffusion();n?console.warn("[selfValidate] image-gen primitive KO:",n,"(non bloquant: chemin texte intact)"):console.log(`[selfValidate] image-gen primitives OK (silu, group_norm, conv2d, conv2d_direct, conv2d_direct_q8/q4, conv 3\xD73 tuil\xE9 q8/q4 ${r.convTiledQOk?"OK":"KO (repli direct)"}, relu, upsample_nearest, layernorm, quick_gelu, attention_full)`);let t=await r.validateVideoResident();return t?(r.videoResidentOk=!1,console.warn("[selfValidate] motion r\xE9sident KO:",t,", repli JS+readback (plus lent, m\xEAme r\xE9sultat).")):console.log("[selfValidate] motion r\xE9sident OK (video_motion_gather, video_motion_scatter, video_add_pe, attn_temporal)"),!0}async function Ti(r){let n=o=>Float32Array.from({length:o},()=>Math.random()*2-1),t=(o,c,l=.005)=>o.length===c.length&&o.every((d,f)=>Math.abs(d-c[f])<=l*(1+Math.abs(c[f])));{let o=n(120),c=new Float32Array(120);for(let f=0;f<5;f++)for(let p=0;p<3;p++)for(let m=0;m<8;m++)c[(f*3+p)*8+m]=o[(p*8+m)*5+f];let l=r.recordingSession(),d=await l.finish(l.videoGather(o,3,8,5),120);if(!t(d,c,1e-6))return"video_motion_gather"}{let o=n(120),c=n(120),l=new Float32Array(120);for(let p=0;p<3;p++)for(let m=0;m<8;m++)for(let h=0;h<5;h++)l[(p*8+m)*5+h]=o[(h*3+p)*8+m]+c[(p*8+m)*5+h];let d=r.recordingSession(),f=await d.finish(d.videoScatter(o,c,3,8,5),120);if(!t(f,l,1e-6))return"video_motion_scatter"}{let o=n(120),c=n(24),l=new Float32Array(120);for(let p=0;p<5;p++)for(let m=0;m<3;m++)for(let h=0;h<8;h++)l[(p*3+m)*8+h]=o[(p*3+m)*8+h]+c[m*8+h];let d=r.recordingSession(),f=await d.finish(d.videoAddPe(o,c,3,8,5),120);if(!t(f,l,1e-6))return"video_add_pe"}{let o=n(120),c=n(120),l=n(120),d=1/Math.sqrt(4),f=new Float32Array(120);for(let h=0;h<5;h++)for(let g=0;g<2;g++){let b=g*4,v=h*3;for(let w=0;w<3;w++){let y=(v+w)*8+b,_=new Float32Array(3),G=-1e30;for(let k=0;k<3;k++){let A=0,U=(v+k)*8+b;for(let P=0;P<4;P++)A+=o[y+P]*c[U+P];_[k]=A*d,_[k]>G&&(G=_[k])}let x=0;for(let k=0;k<3;k++)_[k]=Math.exp(_[k]-G),x+=_[k];for(let k=0;k<3;k++){let A=_[k]/x,U=(v+k)*8+b;for(let P=0;P<4;P++)f[y+P]+=A*l[U+P]}}}let p=r.recordingSession(),m=await p.finish(p.attnTemporal(o,c,l,5,3,2,4),120);if(!t(m,f))return"attn_temporal"}return null}async function Ei(r){let n=T=>Float32Array.from({length:T},()=>Math.random()*2-1),t=(T,L,Q=.005)=>T.length===L.length&&T.every((H,K)=>Math.abs(H-L[K])<=Q*(1+Math.abs(L[K]))),e=n(70),a=e.map(T=>T/(1+Math.exp(-T)));if(!t(await r.silu(e),a))return"silu";let s=4,i=5,u=2,o=1e-5,c=n(s*i),l=n(s),d=n(s),f=new Float32Array(s*i),p=s/u;for(let T=0;T<u;T++){let L=T*p*i,Q=p*i,H=0;for(let W=0;W<Q;W++)H+=c[L+W];H/=Q;let K=0;for(let W=0;W<Q;W++){let ee=c[L+W]-H;K+=ee*ee}K/=Q;let E=1/Math.sqrt(K+o);for(let W=0;W<Q;W++){let ee=T*p+Math.floor(W/i);f[L+W]=(c[L+W]-H)*E*l[ee]+d[ee]}}if(!t(await r.groupNorm(c,l,d,s,i,u,o),f))return"group_norm";let m=2,h=4,g=4,b=3,v=3,w=1,y=1,_=4,G=4,x=n(m*h*g),k=n(b*m*v*v),A=n(b),U=new Float32Array(b*_*G);for(let T=0;T<b;T++)for(let L=0;L<_;L++)for(let Q=0;Q<G;Q++){let H=A[T];for(let K=0;K<m;K++)for(let E=0;E<v;E++)for(let W=0;W<v;W++){let ee=L*w+E-y,J=Q*w+W-y;ee>=0&&ee<h&&J>=0&&J<g&&(H+=x[K*h*g+ee*g+J]*k[((T*m+K)*v+E)*v+W])}U[(T*_+L)*G+Q]=H}if(!t(await r.conv2d(x,k,A,m,h,g,b,v,v,w,y),U))return"conv2d";if(!t(await r.conv2dDirect(x,k,A,m,h,g,b,v,v,w,y),U))return"conv2d_direct";{let K=n(1200),E=n(108),W=n(4),ee=await r.conv2dDirect(K,E,W,3,20,20,4,3,3,1,1),J=r.convTiledOk;r.convTiledOk=!0;let re=r.recordingSession(),te=await re.finish(re.conv2d(K,E,W,3,20,20,4,3,3,1,1),1600);r.convTiledOk=J,t(te,ee)||(r.convTiledOk=!1,console.warn("[selfValidate] conv2d_3x3_tiled KO sur ce GPU : repli sur conv2d_direct (plus lent, m\xEAme r\xE9sultat)."))}let P=r.convGemmOk;r.convGemmOk=!1;{let Q=n(8*h*g),H=n(32*v*v),K=n(4),E=Oe(H),W=await r.conv2dDirect(Q,ge(E),K,8,h,g,4,v,v,w,y),ee={codes:r.uploadGpuRaw(new Uint8Array(E.codes.buffer,E.codes.byteOffset,E.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(E.scales.buffer,E.scales.byteOffset,E.scales.byteLength))},J=r.convTiledQOk;r.convTiledQOk=!1;let re=r.recordingSession(),te=await re.finish(re.conv2d(Q,ee,K,8,h,g,4,v,v,w,y),4*h*g);if(r.convTiledQOk=J,r.releaseGpu([ee.codes,ee.sc]),!t(te,W))return"conv2d_direct_q8"}{let Q=n(8*h*g),H=n(32*v*v),K=n(4),E=De(H),W=await r.conv2dDirect(Q,be(E),K,8,h,g,4,v,v,w,y),ee={nib:r.uploadGpuRaw(E.nibbles),sc:r.uploadGpuRaw(new Uint8Array(E.scales.buffer,E.scales.byteOffset,E.scales.byteLength)),mn:r.uploadGpuRaw(new Uint8Array(E.mins.buffer,E.mins.byteOffset,E.mins.byteLength))},J=r.convTiledQOk;r.convTiledQOk=!1;let re=r.recordingSession(),te=await re.finish(re.conv2d(Q,ee,K,8,h,g,4,v,v,w,y),4*h*g);if(r.convTiledQOk=J,r.releaseGpu([ee.nib,ee.sc,ee.mn]),!t(te,W))return"conv2d_direct_q4"}{let K=n(16e3),E=n(480),W=n(12),ee=r.convTiledQOk;for(let J of["q8","q4"]){let re=J==="q8"?(()=>{let Y=Oe(E);return{deq:ge(Y),gpu:{codes:r.uploadGpuRaw(new Uint8Array(Y.codes.buffer,Y.codes.byteOffset,Y.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(Y.scales.buffer,Y.scales.byteOffset,Y.scales.byteLength))}}})():(()=>{let Y=De(E);return{deq:be(Y),gpu:{nib:r.uploadGpuRaw(Y.nibbles),sc:r.uploadGpuRaw(new Uint8Array(Y.scales.buffer,Y.scales.byteOffset,Y.scales.byteLength)),mn:r.uploadGpuRaw(new Uint8Array(Y.mins.buffer,Y.mins.byteOffset,Y.mins.byteLength))}}})(),te=await r.conv2dDirect(K,re.deq,W,40,20,20,12,1,1,1,0);r.convTiledQOk=!0;let oe=r.recordingSession(),Z=await oe.finish(oe.conv2d(K,re.gpu,W,40,20,20,12,1,1,1,0),4800);if(r.releaseGpu(Object.values(re.gpu)),!t(Z,te)){ee&&console.warn(`[selfValidate] conv2d_1x1_${J} KO sur ce GPU : repli sur conv2d_direct_${J}.`),r.convTiledQOk=!1;break}}r.convTiledQOk=r.convTiledQOk&&ee}{let K=n(3200),E=n(288),W=n(4),ee=r.convTiledQOk;for(let J of["q8","q4"]){let re=J==="q8"?(()=>{let Y=Oe(E);return{deq:ge(Y),gpu:{codes:r.uploadGpuRaw(new Uint8Array(Y.codes.buffer,Y.codes.byteOffset,Y.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(Y.scales.buffer,Y.scales.byteOffset,Y.scales.byteLength))}}})():(()=>{let Y=De(E);return{deq:be(Y),gpu:{nib:r.uploadGpuRaw(Y.nibbles),sc:r.uploadGpuRaw(new Uint8Array(Y.scales.buffer,Y.scales.byteOffset,Y.scales.byteLength)),mn:r.uploadGpuRaw(new Uint8Array(Y.mins.buffer,Y.mins.byteOffset,Y.mins.byteLength))}}})(),te=await r.conv2dDirect(K,re.deq,W,8,20,20,4,3,3,1,1);r.convTiledQOk=!0;let oe=r.recordingSession(),Z=await oe.finish(oe.conv2d(K,re.gpu,W,8,20,20,4,3,3,1,1),1600);if(r.releaseGpu(Object.values(re.gpu)),!t(Z,te)){ee&&console.warn(`[selfValidate] conv2d_3x3_tiled_${J} KO sur ce GPU : repli sur conv2d_direct_${J} (plus lent, m\xEAme r\xE9sultat).`),r.convTiledQOk=!1;break}}r.convTiledQOk=r.convTiledQOk&&ee}{let K=n(3200),E=n(288),W=n(4),ee=r.convS2Ok,J=Math.floor(19/2)+1,re=Math.floor(19/2)+1;for(let te of["q8","q4"]){let oe=te==="q8"?(()=>{let X=Oe(E);return{deq:ge(X),gpu:{codes:r.uploadGpuRaw(new Uint8Array(X.codes.buffer,X.codes.byteOffset,X.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(X.scales.buffer,X.scales.byteOffset,X.scales.byteLength))}}})():(()=>{let X=De(E);return{deq:be(X),gpu:{nib:r.uploadGpuRaw(X.nibbles),sc:r.uploadGpuRaw(new Uint8Array(X.scales.buffer,X.scales.byteOffset,X.scales.byteLength)),mn:r.uploadGpuRaw(new Uint8Array(X.mins.buffer,X.mins.byteOffset,X.mins.byteLength))}}})(),Z=await r.conv2dDirect(K,oe.deq,W,8,20,20,4,3,3,2,1);r.convS2Ok=!0;let Y=r.recordingSession(),me=await Y.finish(Y.conv2d(K,oe.gpu,W,8,20,20,4,3,3,2,1),4*J*re);if(r.releaseGpu(Object.values(oe.gpu)),!t(me,Z)){ee&&console.warn(`[selfValidate] conv2d_3x3_s2_tiled_${te} KO sur ce GPU : repli sur direct.`),r.convS2Ok=!1;break}}r.convS2Ok=r.convS2Ok&&ee}if(r.convGemmOk=P,r.convGemmOk){for(let[T,L,Q,H,K,E,W]of[[8,20,20,12,3,1,1],[8,20,20,12,3,2,1],[40,20,20,12,1,1,0],[32,18,18,136,3,1,1],[4,12,12,8,3,1,1]]){let ee=n(T*L*Q),J=n(H*T*K*K),re=n(H),te=Oe(J),oe=Math.floor((L+2*W-K)/E)+1,Z=Math.floor((Q+2*W-K)/E)+1,Y=await r.conv2dDirect(ee,ge(te),re,T,L,Q,H,K,K,E,W),me={codes:r.uploadGpuRaw(new Uint8Array(te.codes.buffer,te.codes.byteOffset,te.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(te.scales.buffer,te.scales.byteOffset,te.scales.byteLength))},X=r.recordingSession(),pe=await X.finish(X.conv2d(ee,me,re,T,L,Q,H,K,K,E,W),H*oe*Z);if(r.releaseGpu([me.codes,me.sc]),!t(pe,Y)){console.warn(`[selfValidate] conv2d_igemm_q8 KO (${T}\u2192${H}, ${K}\xD7${K}/${E}) : repli sur les kernels tuil\xE9s.`),r.convGemmOk=!1;break}}r.convGemmOk&&console.log("[selfValidate] convolution q8 en GEMM implicite OK (3\xD73, stride 2, 1\xD71, Cin = 4)")}if(r.ltxOk){let T=null;try{let E=n(84),W=n(84),ee=n(84),J=n(147),re=new Float32Array(84);for(let Z=0;Z<3;Z++)for(let Y=0;Y<7;Y++){let me=new Float32Array(7),X=-1/0;for(let se=0;se<7;se++){let Je=0;for(let Re=0;Re<4;Re++)Je+=E[Y*12+Z*4+Re]*W[se*12+Z*4+Re];me[se]=Je+J[(Z*7+Y)*7+se],X=Math.max(X,me[se])}let pe=0;for(let se=0;se<7;se++)me[se]=Math.exp(me[se]-X),pe+=me[se];for(let se=0;se<4;se++){let Je=0;for(let Re=0;Re<7;Re++)Je+=me[Re]*ee[Re*12+Z*4+se];re[Y*12+Z*4+se]=Je/pe}}let te=r.recordingSession(),oe=await te.finish(te.attentionBias(E,W,ee,J,7,3,4),84);t(oe,re)||(T="attention_bias")}catch(L){T=String(L)}T&&(r.ltxOk=!1,console.warn(`[selfValidate] attention T5 KO (${T}) : briques LTX coup\xE9es.`))}if(r.ltxOk){let T=null;try{let K=n(60),E=n(60),W=n(72),ee=n(30),J=n(30),re=async(Z,Y)=>{let me=r.recordingSession();return me.finish(Z(me),Y)},te=new Float32Array(60);for(let Z=0;Z<30;Z++)te[2*Z]=K[2*Z]*ee[Z]-K[2*Z+1]*J[Z],te[2*Z+1]=K[2*Z+1]*ee[Z]+K[2*Z]*J[Z];let oe=[["rope_ltx",re(Z=>Z.ropeLtx(K,ee,J,5,12),60),te],["modulate",re(Z=>Z.ltxModulate(K,W,5,12,12,24),60),K.map((Z,Y)=>Z*(1+W[24+Y%12])+W[12+Y%12])],["gated_add",re(Z=>Z.ltxGatedAdd(K,E,W,5,12,60),60),K.map((Z,Y)=>Z+W[60+Y%12]*E[Y])]];for(let[Z,Y,me]of oe)if(!t(await Y,me)){T=Z;break}}catch(L){T=String(L)}T&&(r.ltxOk=!1,console.warn(`[selfValidate] transformeur LTX KO (${T}) : briques coup\xE9es.`))}if(r.ltxOk){let T=null;try{let L=async(Q,H)=>{let K=r.recordingSession();return K.finish(Q(K),H)};for(let[Q,H,K,E,W]of[[32,3,5,6,12],[64,2,4,4,136]]){let ee=n(Q*H*K*E),J=n(W*Q*27),re=n(W),te=Oe(J),oe={codes:r.uploadGpuRaw(new Uint8Array(te.codes.buffer,te.codes.byteOffset,te.codes.byteLength)),sc:r.uploadGpuRaw(new Uint8Array(te.scales.buffer,te.scales.byteOffset,te.scales.byteLength))},Z=await L(Y=>Y.conv3d(ee,oe,re,Q,H,K,E,W),W*H*K*E);if(r.releaseGpu([oe.codes,oe.sc]),!t(Z,Na(ee,ge(te),re,Q,H,K,E,W))){T=`conv3d ${Q}\u2192${W}`;break}}if(!T){let ee=n(480),J=n(32),re=n(3840),te=n(960),oe=[["norm_act",L(Z=>Z.ltxNormAct(ee,J,8,60,16,24,1e-8),480),Qa(ee,J,8,60,16,24,1e-8)],["d2s+res",L(Z=>Z.ltxD2s(re,te,8,3,4,5,16),640*5),tn(re,te,8,3,4,5,16)],["d2s",L(Z=>Z.ltxD2s(re,null,8,3,4,5,0),640*5),tn(re,null,8,3,4,5,0)],["unpatchify",L(Z=>Z.ltxUnpatchify(re.subarray(0,2880),3,3,4,5),576*5),za(re.subarray(0,2880),3,3,4,5)]];for(let[Z,Y,me]of oe)if(!t(await Y,me)){T=Z;break}}}catch(L){T=String(L)}T?(r.ltxOk=!1,console.warn(`[selfValidate] d\xE9codeur LTX KO (${T}) : briques coup\xE9es.`)):console.log("[selfValidate] briques du d\xE9codeur LTX OK (conv3d GEMM implicite q8, norme+AdaLN+SiLU, depth-to-space \xD72 avec r\xE9sidu, d\xE9patchification)")}if(r.rifeOk){let T=null;try{let E=n(90),W=n(90),ee=n(3),J=n(384),re=n(6),te=new Float32Array(120).map(()=>(Math.random()-.5)*8),oe=n(30),Z=X=>1/(1+Math.exp(-X)),Y=async(X,pe)=>{let se=r.recordingSession();return se.finish(X(se),pe)},me=[["act",Y(X=>X.rifeAct(E,90,1.7,!0),90),E.map(X=>{let pe=X*1.7;return pe<0?pe*.2:pe})],["resconv",Y(X=>X.rifeResconv(E,W,ee,3,30),90),E.map((X,pe)=>{let se=X*ee[Math.floor(pe/30)]+W[pe];return se<0?se*.2:se})],["convT",Y(X=>X.convTranspose2d(E.subarray(0,24),J,re,4,2,3,6,4,2,1),144),Ia(E.subarray(0,24),J,re,4,2,3,6,4,2,1)],["pixelShuffle",Y(X=>X.pixelShuffle2(E.subarray(0,24),2,3,1),24),Va(E.subarray(0,24),2,3,1)],["resize\xD74",Y(X=>X.resizeBilinear(E,3,6,5,24,20),1440),rn(E,3,6,5,24,20)],["resize\xF72",Y(X=>X.resizeBilinear(E,3,6,5,6/2,Math.floor(5/2)),3*(6/2)*Math.floor(5/2)),rn(E,3,6,5,6/2,Math.floor(5/2))],["warp",Y(X=>X.warp(E,te,3,6,5,2),90),Ya(E,te,3,6,5,2)],["blend",Y(X=>X.rifeBlend(E,W,oe,3,30),90),E.map((X,pe)=>{let se=Z(oe[pe%30]);return X*se+W[pe]*(1-se)})]];for(let[X,pe,se]of me)if(!t(await pe,se)){T=X;break}}catch(L){T=String(L)}T?(r.rifeOk=!1,console.warn(`[selfValidate] RIFE KO (${T}) : clips sans interpolation.`)):console.log("[selfValidate] briques RIFE OK (convT, pixel shuffle, resize bilin\xE9aire \xD74/\xF72, warp border, resconv, blend)")}if(r.hasSubgroups&&r.subgroupsOk)try{let Q=n(1500),H=n(300),K=t(await r.rmsnormVec(Q,H,5,300,1e-5,!1,"rmsnorm_vec_subgroup"),await r.rmsnormVec(Q,H,5,300,1e-5,!1)),E=8,W=130,ee=4,J=n(E*W),re=n(E),te=n(E),oe=t(await r.groupNorm(J,re,te,E,W,ee,1e-5,"group_norm_subgroup"),await r.groupNorm(J,re,te,E,W,ee));if(!K||!oe){let Z=[!K&&"rmsnorm_vec_subgroup",!oe&&"group_norm_subgroup"].filter(Boolean).join(" + ");console.warn(`[selfValidate] ${Z} KO sur ce GPU : repli sur la r\xE9duction en m\xE9moire partag\xE9e.`),r.subgroupsOk=!1}}catch(T){console.warn("[selfValidate] subgroups indisponibles \xE0 l'ex\xE9cution : repli sur la m\xE9moire partag\xE9e.",T),r.subgroupsOk=!1}{let L=n(66),Q=new Uint16Array(66);for(let W=0;W<66;W++)Q[W]=ce(L[W]);let H=new Float32Array(66);for(let W=0;W<66;W++)H[W]=Ge(Q[W]);let K=r.f16ToF32Gpu(new Uint8Array(Q.buffer,Q.byteOffset,Q.byteLength),66),E=await r.readGpu(K,66);if(K.destroy?.(),!t(E,H,1e-6))return"f16_to_f32"}let B=n(70);if(!t(await r.relu(B),B.map(T=>Math.max(T,0))))return"relu";let F=2,q=2,S=2,M=2,O=q*M,R=S*M,D=n(F*q*S),C=new Float32Array(F*O*R);for(let T=0;T<F;T++)for(let L=0;L<O;L++)for(let Q=0;Q<R;Q++)C[T*O*R+L*R+Q]=D[T*q*S+Math.floor(L/M)*S+Math.floor(Q/M)];if(!t(await r.upsampleNearest(D,F,q,S,M),C))return"upsample_nearest";let $=2,N=8,ne=1e-5,ae=n($*N),ie=n(N),ue=n(N),j=new Float32Array($*N);for(let T=0;T<$;T++){let L=T*N,Q=0;for(let E=0;E<N;E++)Q+=ae[L+E];Q/=N;let H=0;for(let E=0;E<N;E++){let W=ae[L+E]-Q;H+=W*W}H/=N;let K=1/Math.sqrt(H+ne);for(let E=0;E<N;E++)j[L+E]=(ae[L+E]-Q)*K*ie[E]+ue[E]}if(!t(await r.layernorm(ae,ie,ue,$,N,ne),j))return"layernorm";let I=n(70);if(!t(await r.quickGelu(I),I.map(T=>T/(1+Math.exp(-1.702*T)))))return"quick_gelu";{let E=1/Math.sqrt(4),W=n(24),ee=n(40),J=n(40),re=new Float32Array(24);for(let te=0;te<2;te++)for(let oe=0;oe<3;oe++){let Z=new Float32Array(5),Y=-1/0;for(let X=0;X<5;X++){let pe=0;for(let se=0;se<4;se++)pe+=W[oe*8+te*4+se]*ee[X*8+te*4+se];Z[X]=pe*E,Z[X]>Y&&(Y=Z[X])}let me=0;for(let X=0;X<5;X++)Z[X]=Math.exp(Z[X]-Y),me+=Z[X];for(let X=0;X<4;X++){let pe=0;for(let se=0;se<5;se++)pe+=Z[se]/me*J[se*8+te*4+X];re[oe*8+te*4+X]=pe}}if(!t(await r.attentionFull(W,ee,J,3,2,2,4,5),re))return"attention_full"}if(r.attnFlashOk&&r.attnFullWgOk){let T=null;try{for(let[L,Q,H,K,E]of[[130,130,3,3,0],[70,37,4,2,0],[64,200,2,2,30]]){let ee=n(L*H*64),J=n(Q*K*64),re=n(Q*K*64),te=await r.attentionFullDirect(ee,J,re,L,H,K,64,Q,E,!0),oe=await r.attentionFullDirect(ee,J,re,L,H,K,64,Q,E,!1);if(!t(te,oe)){T=`nT=${L} kv=${Q} nH=${H}/${K} softcap=${E}`;break}}}catch(L){T=String(L)}T?(r.attnFlashOk=!1,console.warn(`[selfValidate] attention flash KO (${T}) : repli attention_full_wg.`)):console.log("[selfValidate] attention tuil\xE9e flash OK (headDim 64, bords, crois\xE9e, GQA, softcap)")}if(r.attnFullWgOk){let T=[{nT:70,kvL:70,nH:5,hd:64},{nT:16,kvL:77,nH:5,hd:64},{nT:9,kvL:9,nH:8,hd:160}];for(let L of T){let Q=L.nH*L.hd,H=n(L.nT*Q),K=n(L.kvL*Q),E=n(L.kvL*Q),W=await r.attentionFull(H,K,E,L.nT,L.nH,L.nH,L.hd,L.kvL),ee=await r.attentionFullWg(H,K,E,L.nT,L.nH,L.nH,L.hd,L.kvL);if(!t(ee,W)){r.attnFullWgOk=!1,console.warn(`[selfValidate] attention_full_wg KO sur ce GPU (hd=${L.hd}, kv=${L.kvL}) : repli sur attention_full (plus lent, m\xEAme r\xE9sultat).`);break}}}return null}var Lo,Li=V(()=>{"use strict";ut();ct();Se();ei();st();ui();fi();wi();xi();Ai();Oi();Lo={moe:["moeOk","moeGemmOk"],pq2:["hadamardOk","fwhtOk","pq2NativeOk","pq2GemmOk","pq2Gemm2Ok","pq2Vec2Ok","pq2RtOk","pq2Rt2Ok"]}});var cn={};Ze(cn,{add:()=>Vo,addBias:()=>cu,attention:()=>eu,attentionDecode:()=>tu,attentionFull:()=>nu,attentionFullDirect:()=>Pu,attentionFullWg:()=>au,attentionPrefill:()=>ru,attentionQ8Kv:()=>su,attentionQ8KvDecode:()=>ou,attentionQ8KvPrefill:()=>uu,binary:()=>Qo,geglu:()=>Io,layerForward:()=>lu,layerForwardKV:()=>fu,lfm2ShortConv:()=>vu,matmul:()=>jo,matmulQ3:()=>hu,matmulQ4:()=>du,matmulQ4Shared:()=>mu,matmulQ4Shared2:()=>Au,matmulQ4Tiled:()=>pu,matmulQ4Vec:()=>Uu,matmulQ8:()=>ku,matmulQ8Shared:()=>_u,matmulQ8Shared2:()=>Gu,matmulQ8Tiled:()=>xu,matmulQ8Vec:()=>qu,matmulT:()=>Wo,quantizeKvReadback:()=>iu,qwen35Conv1d:()=>wu,qwen35DeltaNetStep:()=>yu,rmsnorm:()=>$o,rmsnormVec:()=>No,rope:()=>Yo,rope2d:()=>Zo,ropeFactors:()=>Xo,ropeMrope:()=>Jo,rwkvTokenShift:()=>bu,rwkvWkv7:()=>gu,swiglu:()=>zo,topKReadback:()=>Ho});async function jo(r,n,t,e,a){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(u,0,new Uint32Array([t,e,a]));let o=this.isF32(n)?this.buf(n,i):n,c=this.device.createBuffer({size:t*a*4,usage:i|s.GPUBufferUsage.COPY_SRC});return this.run("matmul",[u,this.buf(r,i),o,c],[Math.ceil(t/8),Math.ceil(a/8),1],c,t*a*4)}async function Wo(r,n,t,e,a,s=!1){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([t,e,a]));let c=this.isF32(n)?this.buf(n,u):n,l=this.device.createBuffer({size:t*a*4,usage:u|i.GPUBufferUsage.COPY_SRC}),d=this.matmulTPlan(t,e,a,s);return this.run(d.shader,[o,this.buf(r,u),c,l],d.grid,l,t*a*4)}async function $o(r,n,t,e,a=1e-5,s=!1){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([t,e])),this.device.queue.writeBuffer(o,8,new Float32Array([a])),this.device.queue.writeBuffer(o,12,new Uint32Array([s?1:0]));let c=this.device.createBuffer({size:r.byteLength,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("rmsnorm",[o,this.buf(r,u),this.buf(n,u),c],[Math.ceil(t/64),1,1],c,r.byteLength)}async function Ho(r,n,t){let e=globalThis,a=e.GPUBufferUsage.STORAGE|e.GPUBufferUsage.COPY_DST,s=this.device.createBuffer({size:8,usage:e.GPUBufferUsage.UNIFORM|e.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(s,0,new Uint32Array([r.length,n]));let i=this.device.createBuffer({size:n*2*4,usage:a|e.GPUBufferUsage.COPY_SRC}),u=this.device.createBuffer({size:n*2*4,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ}),o=this.device.createCommandEncoder(),c=this.buf(r,a);this.recordPass(o,t,[s,c,i],[1,1,1]),o.copyBufferToBuffer(i,0,u,0,n*2*4),this.device.queue.submit([o.finish()]),await u.mapAsync(e.GPUMapMode.READ);let l=new Uint32Array(u.getMappedRange().slice(0));return u.unmap(),u.destroy(),i.destroy?.(),s.destroy?.(),c.destroy?.(),l}async function No(r,n,t,e,a=1e-5,s=!1,i="rmsnorm_vec"){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:16,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([t,e])),this.device.queue.writeBuffer(c,8,new Float32Array([a])),this.device.queue.writeBuffer(c,12,new Uint32Array([s?1:0]));let l=this.device.createBuffer({size:r.byteLength,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run(i,[c,this.buf(r,o),this.buf(n,o),l],[t,1,1],l,r.byteLength)}async function Qo(r,n,t){let e=globalThis,a=e.GPUBufferUsage.STORAGE|e.GPUBufferUsage.COPY_DST,s=this.device.createBuffer({size:n.byteLength,usage:a|e.GPUBufferUsage.COPY_SRC});return this.run(r,[this.buf(n,a),this.buf(t,a),s],this.grid1D(n.length),s,n.byteLength)}function zo(r,n){return this.binary("swiglu",r,n)}function Io(r,n){return this.binary("geglu",r,n)}function Vo(r,n){return this.binary("add",r,n)}async function Yo(r,n,t,e,a=0,s=1e4,i=!1){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:32,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([n,t,e,a])),this.device.queue.writeBuffer(c,16,new Float32Array([s]));let l=this.device.createBuffer({size:r.byteLength,usage:o|u.GPUBufferUsage.COPY_SRC});return this.device.queue.writeBuffer(c,20,new Uint32Array([i?1:0])),this.run("rope",[c,this.buf(r,o),l],[Math.ceil(n/64),1,1],l,r.byteLength)}async function Xo(r,n,t,e,a,s=0,i=1e4,u=!1){let o=globalThis,c=o.GPUBufferUsage.STORAGE|o.GPUBufferUsage.COPY_DST,l=this.device.createBuffer({size:32,usage:o.GPUBufferUsage.UNIFORM|o.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(l,0,new Uint32Array([t,e,a,s])),this.device.queue.writeBuffer(l,16,new Float32Array([i]));let d=this.device.createBuffer({size:n.byteLength,usage:c});this.device.queue.writeBuffer(d,0,n);let f=this.device.createBuffer({size:r.byteLength,usage:c|o.GPUBufferUsage.COPY_SRC});return this.device.queue.writeBuffer(l,20,new Uint32Array([u?1:0])),this.run("rope_factors",[l,this.buf(r,c),d,f],[Math.ceil(t/64),1,1],f,r.byteLength)}async function Jo(r,n,t,e,a,s,i=1e4){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:32,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([t,e,a,s[0],s[0]+s[1]])),this.device.queue.writeBuffer(c,20,new Float32Array([i]));let l=this.device.createBuffer({size:n.byteLength,usage:o});this.device.queue.writeBuffer(l,0,n);let d=this.device.createBuffer({size:r.byteLength,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run("rope_mrope",[c,this.buf(r,o),l,d],[Math.ceil(t/64),1,1],d,r.byteLength)}async function Zo(r,n,t,e,a,s=1e4){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:32,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([t,e,a,0])),this.device.queue.writeBuffer(o,16,new Float32Array([s]));let c=this.device.createBuffer({size:n.byteLength,usage:u});this.device.queue.writeBuffer(c,0,n);let l=this.device.createBuffer({size:r.byteLength,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("rope_2d",[o,this.buf(r,u),c,l],[Math.ceil(t/64),1,1],l,r.byteLength)}async function eu(r,n,t,e,a,s,i,u=0,o,c=0,l=0){let d=globalThis,f=d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST,p=u+e,m=this.attnUniform(e,a,s,i,p,u,o??1/Math.sqrt(i),c,l),h=e*a*i*4,g=this.device.createBuffer({size:h,usage:f|d.GPUBufferUsage.COPY_SRC});return this.run("attention",[m,this.buf(r,f),this.buf(n,f),this.buf(t,f),g],[Math.ceil(e*a/64),1,1],g,h)}async function tu(r,n,t,e,a,s,i,u=0,o,c=0,l=0){let d=globalThis,f=d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST,p=u+e,m=this.attnUniform(e,a,s,i,p,u,o??1/Math.sqrt(i),c,l),h=e*a*i*4,g=this.device.createBuffer({size:h,usage:f|d.GPUBufferUsage.COPY_SRC});return this.run("attention_decode",[m,this.buf(r,f),this.buf(n,f),this.buf(t,f),g],[e*a,1,1],g,h)}async function ru(r,n,t,e,a,s,i,u=0,o,c=0,l=0){let d=globalThis,f=d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST,p=u+e,m=this.attnUniform(e,a,s,i,p,u,o??1/Math.sqrt(i),c,l),h=e*a*i*4,g=this.device.createBuffer({size:h,usage:f|d.GPUBufferUsage.COPY_SRC});return this.run("attention_prefill",[m,this.buf(r,f),this.buf(n,f),this.buf(t,f),g],[Math.ceil(e/4)*a,1,1],g,h)}async function nu(r,n,t,e,a,s,i,u,o,c=0){let l=globalThis,d=l.GPUBufferUsage.STORAGE|l.GPUBufferUsage.COPY_DST,f=this.device.createBuffer({size:32,usage:l.GPUBufferUsage.UNIFORM|l.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(f,0,new Uint32Array([e,a,s,i,u,0])),this.device.queue.writeBuffer(f,24,new Float32Array([o??1/Math.sqrt(i),c]));let p=e*a*i*4,m=this.device.createBuffer({size:p,usage:d|l.GPUBufferUsage.COPY_SRC});return this.run("attention_full",[f,this.buf(r,d),this.buf(n,d),this.buf(t,d),m],[Math.ceil(e*a/64),1,1],m,p)}async function au(r,n,t,e,a,s,i,u,o,c=0){let l=globalThis,d=l.GPUBufferUsage.STORAGE|l.GPUBufferUsage.COPY_DST,f=this.device.createBuffer({size:32,usage:l.GPUBufferUsage.UNIFORM|l.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(f,0,new Uint32Array([e,a,s,i,u,0])),this.device.queue.writeBuffer(f,24,new Float32Array([o??1/Math.sqrt(i),c]));let p=e*a*i*4,m=this.device.createBuffer({size:p,usage:d|l.GPUBufferUsage.COPY_SRC});return this.run("attention_full_wg",[f,this.buf(r,d),this.buf(n,d),this.buf(t,d),m],[e*a,1,1],m,p)}async function iu(r,n,t,e){let a=globalThis,s=a.GPUBufferUsage.STORAGE|a.GPUBufferUsage.COPY_DST|a.GPUBufferUsage.COPY_SRC,i=t*e,u=this.device.createBuffer({size:16,usage:a.GPUBufferUsage.UNIFORM|a.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(u,0,new Uint32Array([n,t,e,0]));let o=this.device.createBuffer({size:n*i,usage:s}),c=this.device.createBuffer({size:n*t*4,usage:s});this.dispatch("quantize_kv",[u,this.buf(r,s),o,c],this.grid1D(n*t));let l=await this.readBack(o,n*i),d=new Uint32Array(l.buffer,0,n*i/4),f=await this.readBack(c,n*t*4);return o.destroy?.(),c.destroy?.(),{codes:d,scales:f}}async function su(r,n,t,e,a,s,i,u,o,c=0,l,d=0,f=0){let p=globalThis,m=p.GPUBufferUsage.STORAGE|p.GPUBufferUsage.COPY_DST,h=c+s,g=this.attnUniform(s,i,u,o,h,c,l??1/Math.sqrt(o),d,f),b=s*i*o*4,v=this.device.createBuffer({size:b,usage:m|p.GPUBufferUsage.COPY_SRC});return this.run("attention_q8kv",[g,this.buf(r,m),this.bufU32(n,m),this.buf(t,m),this.bufU32(e,m),this.buf(a,m),v],[Math.ceil(s*i/64),1,1],v,b)}async function ou(r,n,t,e,a,s,i,u,o,c=0,l,d=0,f=0){let p=globalThis,m=p.GPUBufferUsage.STORAGE|p.GPUBufferUsage.COPY_DST,h=c+s,g=this.attnUniform(s,i,u,o,h,c,l??1/Math.sqrt(o),d,f),b=s*i*o*4,v=this.device.createBuffer({size:b,usage:m|p.GPUBufferUsage.COPY_SRC});return this.run("attention_decode_q8kv",[g,this.buf(r,m),this.bufU32(n,m),this.buf(t,m),this.bufU32(e,m),this.buf(a,m),v],[s*i,1,1],v,b)}async function uu(r,n,t,e,a,s,i,u,o,c=0,l,d=0,f=0){let p=globalThis,m=p.GPUBufferUsage.STORAGE|p.GPUBufferUsage.COPY_DST,h=c+s,g=this.attnUniform(s,i,u,o,h,c,l??1/Math.sqrt(o),d,f),b=s*i*o*4,v=this.device.createBuffer({size:b,usage:m|p.GPUBufferUsage.COPY_SRC});return this.run("attention_prefill_q8kv",[g,this.buf(r,m),this.bufU32(n,m),this.buf(t,m),this.bufU32(e,m),this.buf(a,m),v],[Math.ceil(s/4)*i,1,1],v,b)}async function cu(r,n,t,e){let a=globalThis,s=a.GPUBufferUsage.STORAGE|a.GPUBufferUsage.COPY_DST,i=this.device.createBuffer({size:8,usage:a.GPUBufferUsage.UNIFORM|a.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(i,0,new Uint32Array([t,e]));let u=this.device.createBuffer({size:r.byteLength,usage:s|a.GPUBufferUsage.COPY_SRC});return this.run("addbias",[i,this.buf(r,s),this.buf(n,s),u],this.grid1D(r.length),u,r.byteLength)}async function lu(r,n,t,e=!1){let{seq:a,d:s,nHeads:i,nKvHeads:u,headDim:o,ffn:c,ropeTheta:l,eps:d}=n,f=u*o,p=e?(M,O,R,D,C)=>this.matmulT(M,O,R,D,C):(M,O,R,D,C)=>this.matmul(M,O,R,D,C),m=i*o,h=n.rmsGainOnePlus===!0,g=n.attnLogitSoftcap??0,b=(M,O)=>n.act==="gelu"?this.geglu(M,O):this.swiglu(M,O),v=await this.rmsnorm(r,t.attnNorm,a,s,d,h),w=await p(v,t.wq,a,s,m),y=await p(v,t.wk,a,s,f),_=await p(v,t.wv,a,s,f);t.bq&&(w=await this.addBias(w,t.bq,a,m)),t.bk&&(y=await this.addBias(y,t.bk,a,f)),t.bv&&(_=await this.addBias(_,t.bv,a,f)),t.qNorm&&(w=await this.rmsnorm(w,t.qNorm,a*i,o,d,h)),t.kNorm&&(y=await this.rmsnorm(y,t.kNorm,a*u,o,d,h));let G=await this.rope(w,a*i,o,i,0,l),x=await this.rope(y,a*u,o,u,0,l),k=await this.attention(G,x,_,a,i,u,o,0,n.attnScale,g),A=await p(k,t.wo,a,m,s);t.postAttnNorm&&(A=await this.rmsnorm(A,t.postAttnNorm,a,s,d,h));let U=await this.add(r,A),P=await this.rmsnorm(U,t.ffnNorm,a,s,d,h),B=await p(P,t.wgate,a,s,c),F=await p(P,t.wup,a,s,c),q=await b(B,F),S=await p(q,t.wdown,a,c,s);return t.postFfnNorm&&(S=await this.rmsnorm(S,t.postFfnNorm,a,s,d,h)),this.add(U,S)}async function fu(r,n,t,e,a,s,i=!1){let{seq:u,d:o,nHeads:c,nKvHeads:l,headDim:d,ffn:f,ropeTheta:p,eps:m}=n,h=l*d,g=i?(ne,ae,ie,ue,j)=>this.matmulT(ne,ae,ie,ue,j):(ne,ae,ie,ue,j)=>this.matmul(ne,ae,ie,ue,j),b=(ne,ae)=>{let ie=new Float32Array(ne.length+ae.length);return ie.set(ne),ie.set(ae,ne.length),ie},v=c*d,w=n.rmsGainOnePlus===!0,y=n.attnLogitSoftcap??0,_=(ne,ae)=>n.act==="gelu"?this.geglu(ne,ae):this.swiglu(ne,ae),G=await this.rmsnorm(r,t.attnNorm,u,o,m,w),x=await g(G,t.wq,u,o,v),k=await g(G,t.wk,u,o,h),A=await g(G,t.wv,u,o,h);t.bq&&(x=await this.addBias(x,t.bq,u,v)),t.bk&&(k=await this.addBias(k,t.bk,u,h)),t.bv&&(A=await this.addBias(A,t.bv,u,h)),t.qNorm&&(x=await this.rmsnorm(x,t.qNorm,u*c,d,m,w)),t.kNorm&&(k=await this.rmsnorm(k,t.kNorm,u*l,d,m,w));let U=await this.rope(x,u*c,d,c,e,p),P=await this.rope(k,u*l,d,l,e,p),B=b(a,P),F=b(s,A),q=await this.attention(U,B,F,u,c,l,d,e,n.attnScale,y),S=await g(q,t.wo,u,v,o);t.postAttnNorm&&(S=await this.rmsnorm(S,t.postAttnNorm,u,o,m,w));let M=await this.add(r,S),O=await this.rmsnorm(M,t.ffnNorm,u,o,m,w),R=await g(O,t.wgate,u,o,f),D=await g(O,t.wup,u,o,f),C=await _(R,D),$=await g(C,t.wdown,u,f,o);return t.postFfnNorm&&($=await this.rmsnorm($,t.postFfnNorm,u,o,m,w)),{out:await this.add(M,$),k:B,v:F}}async function du(r,n,t,e,a,s,i){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:16,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([a,s,i]));let l=this.device.createBuffer({size:a*i*4,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q4",[c,this.buf(r,o),n,t,e,l],[Math.ceil(a/8),Math.ceil(i/8),1],l,a*i*4)}async function pu(r,n,t,e,a,s,i){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:16,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([a,s,i]));let l=this.device.createBuffer({size:a*i*4,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q4_tiled",[c,this.buf(r,o),n,t,e,l],[Math.ceil(Math.ceil(a/4)/8),Math.ceil(i/8),1],l,a*i*4)}async function mu(r,n,t,e,a,s,i){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:16,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([a,s,i]));let l=this.device.createBuffer({size:a*i*4,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q4_shared",[c,this.buf(r,o),n,t,e,l],[Math.ceil(i/64),Math.ceil(a/32),1],l,a*i*4)}async function hu(r,n,t,e,a,s,i,u){let o=globalThis,c=o.GPUBufferUsage.STORAGE|o.GPUBufferUsage.COPY_DST,l=this.device.createBuffer({size:16,usage:o.GPUBufferUsage.UNIFORM|o.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(l,0,new Uint32Array([s,i,u]));let d=this.device.createBuffer({size:s*u*4,usage:c|o.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q3",[l,this.buf(r,c),n,t,e,a,d],[Math.ceil(s/8),Math.ceil(u/8),1],d,s*u*4)}async function gu(r,n,t,e,a,s,i,u,o){let c=globalThis,l=c.GPUBufferUsage.STORAGE|c.GPUBufferUsage.COPY_DST,d=this.device.createBuffer({size:8,usage:c.GPUBufferUsage.UNIFORM|c.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(d,0,new Uint32Array([u,o]));let f=this.device.createBuffer({size:r.byteLength,usage:l|c.GPUBufferUsage.COPY_SRC});this.device.queue.writeBuffer(f,0,r);let p=this.device.createBuffer({size:u*o*4,usage:l|c.GPUBufferUsage.COPY_SRC});this.dispatch("rwkv_wkv7",[d,this.buf(n,l),this.buf(t,l),this.buf(e,l),this.buf(a,l),this.buf(s,l),this.buf(i,l),f,p],this.grid1D(u*o));let m=await this.readBack(f,r.byteLength),h=await this.readBack(p,u*o*4);return f.destroy?.(),p.destroy?.(),{S:m,y:h}}async function bu(r,n,t,e){let a=globalThis,s=a.GPUBufferUsage.STORAGE|a.GPUBufferUsage.COPY_DST,i=this.device.createBuffer({size:16,usage:a.GPUBufferUsage.UNIFORM|a.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(i,0,new Uint32Array([e]));let u=this.device.createBuffer({size:6*e*4,usage:s|a.GPUBufferUsage.COPY_SRC});this.dispatch("rwkv_token_shift",[i,this.buf(r,s),this.buf(n,s),this.buf(t,s),u],this.grid1D(e*6));let o=await this.readBack(u,6*e*4);return u.destroy?.(),o}async function vu(r,n,t,e,a){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(u,0,new Uint32Array([e,a]));let o=this.buf(n,i|s.GPUBufferUsage.COPY_SRC),c=this.device.createBuffer({size:e*4,usage:i|s.GPUBufferUsage.COPY_SRC});this.dispatch("lfm2_shortconv",[u,this.buf(r,i),this.buf(t,i),o,c],this.grid1D(e));let l=await this.readBack(c,e*4),d=await this.readBack(o,(a-1)*e*4);return c.destroy?.(),o.destroy?.(),{out:l,state:d}}async function wu(r,n,t,e,a=4){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(u,0,new Uint32Array([e,a]));let o=this.buf(n,i|s.GPUBufferUsage.COPY_SRC),c=this.device.createBuffer({size:e*4,usage:i|s.GPUBufferUsage.COPY_SRC});this.dispatch("qwen35_ssm_conv",[u,this.buf(r,i),this.buf(t,i),o,c],this.grid1D(e));let l=await this.readBack(c,e*4),d=await this.readBack(o,(a-1)*e*4);return c.destroy?.(),o.destroy?.(),u.destroy?.(),{out:l,state:d}}async function yu(r,n,t,e,a,s,i,u,o){let c=globalThis,l=c.GPUBufferUsage.STORAGE|c.GPUBufferUsage.COPY_DST,d=this.device.createBuffer({size:16,usage:c.GPUBufferUsage.UNIFORM|c.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(d,0,new Uint32Array([i,u,o]));let f=this.buf(s,l|c.GPUBufferUsage.COPY_SRC),p=this.device.createBuffer({size:o*u*4,usage:l|c.GPUBufferUsage.COPY_SRC});this.dispatch("qwen35_deltanet_step",[d,this.buf(r,l),this.buf(n,l),this.buf(t,l),this.buf(e,l),this.buf(a,l),f,p],[Math.ceil(u/64),o,1]);let m=await this.readBack(p,o*u*4),h=await this.readBack(f,o*i*u*4);return p.destroy?.(),f.destroy?.(),d.destroy?.(),{out:m,S:h}}async function ku(r,n,t,e,a,s){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([e,a,s]));let c=this.device.createBuffer({size:e*s*4,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q8",[o,this.buf(r,u),n,t,c],[Math.ceil(e/8),Math.ceil(s/8),1],c,e*s*4)}async function xu(r,n,t,e,a,s){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([e,a,s]));let c=this.device.createBuffer({size:e*s*4,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q8_tiled",[o,this.buf(r,u),n,t,c],[Math.ceil(Math.ceil(e/4)/8),Math.ceil(s/8),1],c,e*s*4)}async function _u(r,n,t,e,a,s){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([e,a,s]));let c=this.device.createBuffer({size:e*s*4,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q8_shared",[o,this.buf(r,u),n,t,c],[Math.ceil(s/64),Math.ceil(e/32),1],c,e*s*4)}async function Gu(r,n,t,e,a,s){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([e,a,s]));let c=this.device.createBuffer({size:e*s*4,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q8_shared2",[o,this.buf(r,u),n,t,c],[Math.ceil(s/128),Math.ceil(e/64),1],c,e*s*4)}async function Au(r,n,t,e,a,s,i){let u=globalThis,o=u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST,c=this.device.createBuffer({size:16,usage:u.GPUBufferUsage.UNIFORM|u.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([a,s,i]));let l=this.device.createBuffer({size:a*i*4,usage:o|u.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q4_shared2",[c,this.buf(r,o),n,t,e,l],[Math.ceil(i/128),Math.ceil(a/64),1],l,a*i*4)}async function Pu(r,n,t,e,a,s,i,u,o,c){let l=this.attnFlashOk;this.attnFlashOk=c;try{let d=this.device.createCommandEncoder(),f=[],p=this.uploadGpu(r),m=this.uploadGpu(n),h=this.uploadGpu(t),g=this.uniform([e,a,s,i,u,0],{offset:24,value:[1/Math.sqrt(i),o]}),b=this.storage(e*a*i*4),v=e*a;this.attnFlashOk&&i===64&&e>=64?this.recordPass(d,"attention_flash64",[g,p,m,h,b],[Math.ceil(e/64),a,1]):this.recordPass(d,"attention_full_wg",[g,p,m,h,b],[v,1,1]),f.push(g,b),this.device.queue.submit([d.finish()]);let w=await this.readBack(b,e*a*i*4);return this.release(f),this.releaseGpu([p,m,h]),w}finally{this.attnFlashOk=l}}async function Uu(r,n,t,e,a,s){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.gemvGrid(s),c=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([1,a,s,o.stride]));let l=this.device.createBuffer({size:s*4,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q4_vec",[c,this.buf(r,u),n,t,e,l],o.grid,l,s*4)}async function qu(r,n,t,e,a){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=this.gemvGrid(a),o=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([1,e,a,u.stride]));let c=this.device.createBuffer({size:a*4,usage:i|s.GPUBufferUsage.COPY_SRC});return this.run("matmul_t_q8_vec",[o,this.buf(r,i),n,t,c],u.grid,c,a*4)}var Di=V(()=>{"use strict";Gt()});var fn={};Ze(fn,{bufU16:()=>Ku,checkPq2Matrix:()=>Nu,dequantBlocked:()=>Bu,dequantBlockedGpu:()=>Mu,dequantizeByType:()=>Fu,dequantizeIntoGpu:()=>Cu,dequantizeQ4K:()=>Su,dequantizeToGpu:()=>Ou,f16ToF32Gpu:()=>Wu,f32ToF16Gpu:()=>Tu,f32ToQ4Gpu:()=>Lu,f32ToQ8Gpu:()=>Eu,matmulHandle:()=>Hu,quantizeQ8Gpu:()=>$u,uploadGpuF16:()=>Ru,uploadGpuRaw:()=>ju,uploadGpuRawF16:()=>Du,uploadKq:()=>Qu});async function Bu(r,n,t,e){let a=globalThis,s=a.GPUBufferUsage.STORAGE|a.GPUBufferUsage.COPY_DST,i=t/e;if(!Number.isInteger(i))throw new Error(`${r}: nElems ${t} not a multiple of ${e}`);let u=n.byteLength%4===0?n:(()=>{let d=new Uint8Array(Math.ceil(n.byteLength/4)*4);return d.set(n),d})(),o=new Uint32Array(u.buffer,u.byteOffset,u.byteLength/4),c=this.device.createBuffer({size:16,usage:a.GPUBufferUsage.UNIFORM|a.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(c,0,new Uint32Array([i]));let l=this.device.createBuffer({size:t*4,usage:s|a.GPUBufferUsage.COPY_SRC});return this.run(r,[c,this.bufU32(o,s),l],this.grid1D(i),l,t*4)}async function Su(r,n){return this.dequantBlocked("dequant_q4k",r,n,256)}function ln(r,n,t,e){return n==="Q3_K"&&!r.dequantQ3kOk?xt(t,Math.floor(e/256)):n==="Q4_1"&&!r.dequantQ41Ok?_t(t,Math.floor(e/32)):n==="Q5_0"&&!r.dequantQ50Ok?wt(t,Math.floor(e/32)):n==="PQ2_0"&&!r.dequantPq2Ok?Te(t,Math.floor(e/128)):r.dequantGpuOff.has(n)?n==="Q4_K"?ve(t,Math.floor(e/256)):n==="Q8_0"?vt(t,Math.floor(e/32)):n==="Q6_K"?Be(t,Math.floor(e/256)):n==="Q4_0"?yt(t,Math.floor(e/32)):n==="Q5_K"?kt(t,Math.floor(e/256)):null:null}async function Fu(r,n,t){if(r==="F32")return new Float32Array(n.buffer,n.byteOffset,t);if(r==="BF16")return ur(n,t);if(r==="F16"){let i=new DataView(n.buffer,n.byteOffset),u=new Float32Array(t);for(let o=0;o<t;o++)u[o]=Ge(i.getUint16(o*2,!0));return u}if(r==="Q4W")return be(Fe(n,t));if(r==="Q8W")return ge(Ce(n,t));if(r==="Q3W")return Ie(Ee(n,t));let e=ln(this,r,n,t);if(e)return e;let a=le.DEQUANT_SHADER[r],s=le.BLOCK_ELEMS[r];if(!a||!s)throw new Error(`dequant: unsupported GGML type ${r}`);return this.dequantBlocked(a,n,t,s)}function Mu(r,n,t,e,a){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=t/e;if(!Number.isInteger(u))throw new Error(`${r}: nElems ${t} not a multiple of ${e}`);let o=n.byteLength%4===0?n:(()=>{let p=new Uint8Array(Math.ceil(n.byteLength/4)*4);return p.set(n),p})(),c=new Uint32Array(o.buffer,o.byteOffset,o.byteLength/4),l=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(l,0,new Uint32Array([u]));let d=a??this.device.createBuffer({size:t*4,usage:i}),f=this.bufU32(c,i);return this.dispatch(r,[l,f,d],this.grid1D(u)),f.destroy(),l.destroy(),d}function Ou(r,n,t){let e=globalThis,a=e.GPUBufferUsage.STORAGE|e.GPUBufferUsage.COPY_DST;if(r==="F32")return this.buf(new Float32Array(n.buffer,n.byteOffset,t),a);if(r==="F16"){let o=new DataView(n.buffer,n.byteOffset),c=new Float32Array(t);for(let l=0;l<t;l++)c[l]=Ge(o.getUint16(l*2,!0));return this.buf(c,a)}if(r==="BF16")return this.buf(ur(n,t),a);if(r==="Q4W")return this.buf(be(Fe(n,t)),a);if(r==="Q8W")return this.buf(ge(Ce(n,t)),a);if(r==="Q3W")return this.buf(Ie(Ee(n,t)),a);let s=ln(this,r,n,t);if(s)return this.buf(s,a);let i=le.DEQUANT_SHADER[r],u=le.BLOCK_ELEMS[r];if(!i||!u)throw new Error(`dequant: unsupported GGML type ${r}`);return this.dequantBlockedGpu(i,n,t,u)}function Cu(r,n,t,e){let a=ln(this,r,n,t);if(a){this.device.queue.writeBuffer(e,0,a);return}let s=le.DEQUANT_SHADER[r],i=le.BLOCK_ELEMS[r];if(!s||!i)throw new Error(`dequantizeIntoGpu : type ${r} non g\xE9r\xE9`);this.dequantBlockedGpu(s,n,t,i,e)}function Ru(r){let n=new Uint16Array(r.length);for(let t=0;t<r.length;t++)n[t]=ce(r[t]);return this.bufU16(n)}function Tu(r,n){let t=globalThis,e=Math.ceil(n/2),a=this.device.createBuffer({size:e*4,usage:le.STORAGE_USAGE}),s=this.device.createBuffer({size:16,usage:t.GPUBufferUsage.UNIFORM|t.GPUBufferUsage.COPY_DST});return this.device.queue.writeBuffer(s,0,new Uint32Array([e])),this.dispatch("packf16",[s,r,a],this.grid1D(e)),a}function Eu(r,n){let t=globalThis,e=n/32,a=this.device.createBuffer({size:n,usage:le.STORAGE_USAGE}),s=this.device.createBuffer({size:Math.ceil(e/2)*4,usage:le.STORAGE_USAGE}),i=this.device.createBuffer({size:16,usage:t.GPUBufferUsage.UNIFORM|t.GPUBufferUsage.COPY_DST});return this.device.queue.writeBuffer(i,0,new Uint32Array([e])),this.dispatch("quantize_q8",[i,r,a,s],this.grid1D(e)),i.destroy(),{codes:a,sc:s}}function Lu(r,n){let t=globalThis,e=n/32,a=this.device.createBuffer({size:n/2,usage:le.STORAGE_USAGE}),s=this.device.createBuffer({size:Math.ceil(e/2)*4,usage:le.STORAGE_USAGE}),i=this.device.createBuffer({size:Math.ceil(e/2)*4,usage:le.STORAGE_USAGE}),u=this.device.createBuffer({size:16,usage:t.GPUBufferUsage.UNIFORM|t.GPUBufferUsage.COPY_DST});return this.device.queue.writeBuffer(u,0,new Uint32Array([e])),this.dispatch("quantize_q4",[u,r,a,s,i],this.grid1D(e)),u.destroy(),{nib:a,sc:s,mn:i}}function Du(r){let n=Math.ceil(r.byteLength/4)*4,t=this.device.createBuffer({size:n,usage:le.STORAGE_USAGE});if(this.device.queue.writeBuffer(t,0,r,0,r.byteLength-r.byteLength%4),r.byteLength%4){let e=new Uint8Array(4);e.set(r.subarray(r.byteLength-r.byteLength%4)),this.device.queue.writeBuffer(t,r.byteLength-r.byteLength%4,e)}return t}function Ku(r){let n=this.device.createBuffer({size:r.byteLength,usage:le.STORAGE_USAGE});return this.device.queue.writeBuffer(n,0,r),n}function ju(r){let n=Math.ceil(r.byteLength/4)*4,t=this.device.createBuffer({size:n,usage:le.STORAGE_USAGE}),e=r.byteLength-r.byteLength%4;if(this.device.queue.writeBuffer(t,0,r,0,e),r.byteLength%4){let a=new Uint8Array(4);a.set(r.subarray(e)),this.device.queue.writeBuffer(t,e,a)}return t}function Wu(r,n){let t=this.uploadGpuRawF16(r),e=this.device.createBuffer({size:n*4,usage:le.STORAGE_USAGE}),a=this.uniformOf(16);return this.device.queue.writeBuffer(a,0,new Uint32Array([n])),this.dispatch("f16_to_f32",[a,t,e],this.grid1D(Math.ceil(n/2))),t.destroy?.(),this.release([a]),e}function $u(r){let n=r instanceof Float32Array?r.length:r.n;if(n%32!==0)return this.uploadGpu(r);let t=r instanceof Float32Array?this.buf(r,le.STORAGE_USAGE):this.f16ToF32Gpu(r.f16,n),e=this.f32ToQ8Gpu(t,n);return t.destroy?.(),e}async function Hu(r,n,t,e,a){let s=globalThis,i=this.storage(r.byteLength);this.device.queue.writeBuffer(i,0,r);let u=[],o=this.device.createCommandEncoder(),c=this.recMM(o,u,i,n,t,e,a,!1),l=this.device.createBuffer({size:t*a*4,usage:s.GPUBufferUsage.COPY_DST|s.GPUBufferUsage.MAP_READ});o.copyBufferToBuffer(c,0,l,0,t*a*4),this.device.queue.submit([o.finish()]),await l.mapAsync(s.GPUMapMode.READ);let d=new Float32Array(l.getMappedRange().slice(0));return l.unmap(),l.destroy(),this.release([...u,i]),d}async function Nu(r,n,t,e){let a=Float32Array.from({length:t},()=>Math.random()*2-1),s=await this.matmulHandle(a,r,1,t,e),i=t/128*34,u=new Set([0,e-1,Math.min(e-1,65535),Math.min(e-1,65536)]);for(let l=0;l<44;l++)u.add(Math.floor(Math.random()*e));let o=new Map,c=0;for(let l of u){let d=Te(n.subarray(l*i,(l+1)*i),t/128),f=0;for(let p=0;p<t;p++)f+=a[p]*d[p];o.set(l,f),c=Math.max(c,Math.abs(f))}for(let[l,d]of o)if(!(Math.abs(s[l]-d)<=.002*(c+1)))return`ligne ${l} : ${s[l]} au lieu de ${d}`;return null}function Qu(r,n){let t=Math.ceil(n.byteLength/4)*4,e=this.device.createBuffer({size:t,usage:le.STORAGE_USAGE});if(t===n.byteLength)this.device.queue.writeBuffer(e,0,n);else{let a=new Uint8Array(t);a.set(n),this.device.queue.writeBuffer(e,0,a)}return{kq:r,buf:e}}var Ki=V(()=>{"use strict";ut();ct();Pt();Se();Se();Ve()});var dn={};Ze(dn,{attnSplitPlan:()=>uc,gemv4Grid:()=>Ju,gemvGrid:()=>Zu,kqScratchFor:()=>Xu,preparePositions:()=>ic,recAddBias:()=>pc,recAttention:()=>lc,recAttentionQ8:()=>dc,recAttnSplit:()=>cc,recBinary:()=>mc,recDsparkMarkov:()=>Sc,recHadamard:()=>vc,recHeadGate:()=>Uc,recLfm2ShortConv:()=>Bc,recMM:()=>tc,recMatmulKq:()=>Yu,recMatmulQ3:()=>ec,recMatmulQ4:()=>Iu,recMatmulQ8:()=>Vu,recMatmulT:()=>zu,recMoeGemm:()=>Gc,recMoeGemv:()=>xc,recMoeGroup:()=>_c,recMoeRoute:()=>kc,recMoeSum:()=>Ac,recQuantizeKv:()=>fc,recQwen35Conv:()=>gc,recQwen35Gdn:()=>bc,recRmsnorm:()=>rc,recRmsnormGrouped:()=>yc,recRope:()=>nc,recRope2d:()=>sc,recRopeFactors:()=>oc,recRopeMrope:()=>ac,recRopePartial:()=>wc,recScale:()=>qc,recShortConv:()=>Pc,snapOrDummy:()=>hc});function zu(r,n,t,e,a,s,i,u=!1){let o=this.uniform([a,s,i]),c=this.storage(a*i*4),l=this.matmulTPlan(a,s,i,u);return this.recordPass(r,l.shader,[o,t,e,c],l.grid),n.push(o,c),c}function Iu(r,n,t,e,a,s,i){let u=(c=0)=>{let l=this.uniform([a,s,i,c]);return n.push(l),l},o=this.storage(a*i*4);if(a===1&&this.gemvRt1Ok&&s%32===0){let c=this.gemvGrid(Math.ceil(i/it));this.recordPass(r,gt("q4",1,it),[u(c.stride),t,e.nib,e.sc,e.mn,o],c.grid)}else if(a===1&&this.gemvOk){let c=this.gemvGrid(i),l=u(c.stride);this.recordPass(r,"matmul_t_q4_vec",[l,t,e.nib,e.sc,e.mn,o],c.grid)}else if(a<=8&&this.gemvMOk&&s%32===0){let c=this.gemv4Grid(i),l=u(c.stride);this.recordPass(r,"matmul_t_q4_vecm",[l,t,e.nib,e.sc,e.mn,o],c.grid)}else a>=64&&this.qSharedOk&&this.qShared2Ok?this.recordPass(r,"matmul_t_q4_shared2",[u(),t,e.nib,e.sc,e.mn,o],[Math.ceil(i/128),Math.ceil(a/64),1]):a>=32&&this.qSharedOk?this.recordPass(r,"matmul_t_q4_shared",[u(),t,e.nib,e.sc,e.mn,o],[Math.ceil(i/64),Math.ceil(a/32),1]):a>=2?this.recordPass(r,"matmul_t_q4_tiled",[u(),t,e.nib,e.sc,e.mn,o],[Math.ceil(Math.ceil(a/4)/8),Math.ceil(i/8),1]):this.recordPass(r,"matmul_t_q4",[u(),t,e.nib,e.sc,e.mn,o],[Math.ceil(a/8),Math.ceil(i/8),1]);return n.push(o),o}function Vu(r,n,t,e,a,s,i){let u=(c=0)=>{let l=this.uniform([a,s,i,c]);return n.push(l),l},o=this.storage(a*i*4);if(a===1&&this.gemvRt1Ok&&s%32===0){let c=this.gemvGrid(Math.ceil(i/it));this.recordPass(r,gt("q8",1,it),[u(c.stride),t,e.codes,e.sc,o],c.grid)}else if(a===1&&this.gemvOk){let c=this.gemvGrid(i),l=u(c.stride);this.recordPass(r,"matmul_t_q8_vec",[l,t,e.codes,e.sc,o],c.grid)}else if(a>=2&&a<=nr&&this.gemvRtOk&&s%32===0){let c=this.gemvGrid(Math.ceil(i/ar(a))),l=u(c.stride);this.recordPass(r,gt("q8",a),[l,t,e.codes,e.sc,o],c.grid)}else if(a===2&&this.gemvMOk&&s%32===0){let c=this.gemvGrid(i),l=u(c.stride);this.recordPass(r,"matmul_t_q8_vec2",[l,t,e.codes,e.sc,o],c.grid)}else if(a<=8&&this.gemvMOk&&s%32===0){let c=this.gemv4Grid(i),l=u(c.stride);this.recordPass(r,"matmul_t_q8_vecm",[l,t,e.codes,e.sc,o],c.grid)}else a>=64&&this.qSharedOk&&this.qShared2Ok?this.recordPass(r,"matmul_t_q8_shared2",[u(),t,e.codes,e.sc,o],[Math.ceil(i/128),Math.ceil(a/64),1]):a>=32&&this.qSharedOk?this.recordPass(r,"matmul_t_q8_shared",[u(),t,e.codes,e.sc,o],[Math.ceil(i/64),Math.ceil(a/32),1]):a>=2?this.recordPass(r,"matmul_t_q8_tiled",[u(),t,e.codes,e.sc,o],[Math.ceil(Math.ceil(a/4)/8),Math.ceil(i/8),1]):this.recordPass(r,"matmul_t_q8",[u(),t,e.codes,e.sc,o],[Math.ceil(a/8),Math.ceil(i/8),1]);return n.push(o),o}function Yu(r,n,t,e,a,s,i){if(a===1&&e.kq==="PQ2_0"&&this.pq2RtOk){let h=this.gemvGrid(Math.ceil(i/zr)),g=this.storage(i*4),b=this.uniform([1,s,i,h.stride]);return this.recordPass(r,Vr(1,zr),[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a===1&&e.kq==="Q4_K"&&this.gemvRt1Ok){let h=this.gemvGrid(Math.ceil(i/it)),g=this.storage(i*4),b=this.uniform([1,s,i,h.stride]);return this.recordPass(r,gt("q4k",1,it),[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a===1){let h=this.gemvGrid(i),g=this.storage(i*4),b=this.uniform([1,s,i,h.stride]);return this.recordPass(r,e.kq==="Q4_K"?"matmul_t_q4k_vec":e.kq==="Q6_K"?"matmul_t_q6k_vec":"matmul_t_pq2_vec",[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a>=2&&a<=nr&&e.kq==="Q4_K"&&this.gemvRtOk){let h=this.gemvGrid(Math.ceil(i/ar(a))),g=this.storage(a*i*4),b=this.uniform([a,s,i,h.stride]);return this.recordPass(r,gt("q4k",a),[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a===2&&e.kq==="Q4_K"&&this.gemvMOk){let h=this.gemvGrid(i),g=this.storage(2*i*4),b=this.uniform([2,s,i,h.stride]);return this.recordPass(r,"matmul_t_q4k_vec2",[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a<=8&&e.kq==="Q4_K"&&this.gemvMOk){let h=this.gemv4Grid(i),g=this.storage(a*i*4),b=this.uniform([a,s,i,h.stride]);return this.recordPass(r,"matmul_t_q4k_vecm",[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a===2&&e.kq==="PQ2_0"&&this.pq2Rt2Ok){let h=this.gemvGrid(Math.ceil(i/Ir)),g=this.storage(2*i*4),b=this.uniform([2,s,i,h.stride]);return this.recordPass(r,Vr(2,Ir),[b,t,e.buf,g],h.grid),n.push(b,g),g}if(a===2&&e.kq==="PQ2_0"&&this.pq2Vec2Ok){let h=this.gemvGrid(i),g=this.storage(2*i*4),b=this.uniform([2,s,i,h.stride]);return this.recordPass(r,"matmul_t_pq2_vec2",[b,t,e.buf,g],h.grid),n.push(b,g),g}if(e.kq==="PQ2_0"&&this.pq2GemmOk&&s%128===0){let h=this.storage(a*i*4),g=this.uniform([a,s,i]);return a>=64&&this.pq2Gemm2Ok?this.recordPass(r,"matmul_t_pq2_shared2",[g,t,e.buf,h],[Math.ceil(i/128),Math.ceil(a/64),1]):this.recordPass(r,"matmul_t_pq2_shared",[g,t,e.buf,h],[Math.ceil(i/64),Math.ceil(a/32),1]),n.push(g,h),h}let u=s*i,o=u/le.BLOCK_ELEMS[e.kq],c=u/32,{f32:l,codes:d,sc:f}=this.kqScratchFor(u,n),p=this.uniform([o]);this.recordPass(r,le.DEQUANT_SHADER[e.kq],[p,e.buf,l],this.grid1D(o)),r.clearBuffer(f,0,Math.ceil(c/2)*4);let m=this.uniform([c]);return this.recordPass(r,"quantize_q8",[m,l,d,f],this.grid1D(c)),n.push(p,m),this.recMatmulQ8(r,n,t,{codes:d,sc:f},a,s,i)}function Xu(r,n){if(this.kqScratch&&this.kqScratch.cap>=r)return this.kqScratch;this.kqScratch&&n.push(this.kqScratch.f32,this.kqScratch.codes,this.kqScratch.sc);let t=e=>this.device.createBuffer({size:e,usage:le.STORAGE_USAGE});return this.kqScratch={f32:t(r*4),codes:t(r),sc:t(Math.ceil(r/64)*4),cap:r},this.kqScratch}function Ju(r){return this.gemvGrid(Math.ceil(r/4))}function Zu(r){return r<=32768?{grid:[r,1,1],stride:32768}:{grid:[32768,Math.ceil(r/32768),1],stride:32768}}function ec(r,n,t,e,a,s,i){let u=this.uniform([a,s,i]),o=this.storage(a*i*4);return this.recordPass(r,"matmul_t_q3",[u,t,e.lo,e.hi,e.sc,e.mn,o],[Math.ceil(a/8),Math.ceil(i/8),1]),n.push(u,o),o}function tc(r,n,t,e,a,s,i,u){return e&&e.kq?this.recMatmulKq(r,n,t,e,a,s,i):e&&e.q3?this.recMatmulQ3(r,n,t,e,a,s,i):e&&e.nib?this.recMatmulQ4(r,n,t,e,a,s,i):e&&e.codes?this.recMatmulQ8(r,n,t,e,a,s,i):this.recMatmulT(r,n,t,e,a,s,i,u)}function rc(r,n,t,e,a,s,i,u=!1){let o=this.uniform([a,s,0,u?1:0],{offset:8,value:i}),c=this.storage(a*s*4);if(this.rmsVecOk&&a<=65535){let l=this.hasSubgroups&&this.subgroupsOk?"rmsnorm_vec_subgroup":"rmsnorm_vec";this.recordPass(r,l,[o,t,e,c],[a,1,1])}else this.recordPass(r,"rmsnorm",[o,t,e,c],[Math.ceil(a/64),1,1]);return n.push(o,c),c}function nc(r,n,t,e,a,s,i,u,o=!1){let c=this.uniform([e,a,s,i],{offset:16,value:u});this.device.queue.writeBuffer(c,20,new Uint32Array([o?1:0]));let l=this.storage(e*a*4);return this.recordPass(r,"rope",[c,t,l],[Math.ceil(e/64),1,1]),n.push(c,l),l}function ac(r,n,t,e,a,s,i,u,o){let c=o[0],l=o[0]+o[1],d=this.uniform([a,s,i,c,l],{offset:20,value:u}),f=this.storage(a*s*4);return this.recordPass(r,"rope_mrope",[d,t,e,f],[Math.ceil(a/64),1,1]),n.push(d,f),f}function ic(r,n){if(r.positions&&r.mropeSections){let t=this.storage(r.positions.byteLength);this.device.queue.writeBuffer(t,0,r.positions),n.push(t),r._posGpu=t}if(r.ropeFactors){let t=this.storage(r.ropeFactors.byteLength);this.device.queue.writeBuffer(t,0,r.ropeFactors),n.push(t),r._ffGpu=t}}function sc(r,n,t,e,a,s,i,u){let o=this.uniform([a,s,i,0],{offset:16,value:u}),c=this.storage(a*s*4);return this.recordPass(r,"rope_2d",[o,t,e,c],[Math.ceil(a/64),1,1]),n.push(o,c),c}function oc(r,n,t,e,a,s,i,u,o,c=!1){let l=this.uniform([a,s,i,u],{offset:16,value:o});this.device.queue.writeBuffer(l,20,new Uint32Array([c?1:0]));let d=this.storage(a*s*4);return this.recordPass(r,"rope_factors",[l,t,e,d],[Math.ceil(a/64),1,1]),n.push(l,d),d}function uc(r,n,t,e,a=0){if(!this.attnSplitOk||r*n>=256||t>512)return null;let s=a>0?Math.min(e,a):e,i=Math.max(1,Math.min(256,Math.floor(4096/(r*n)))),u=64*Math.ceil(s/(64*i)),o=Math.ceil(s/u);return o>=2?{chunk:u,nSplits:o}:null}function cc(r,n,t,e,a,s,i,u,o,c){this.device.queue.writeBuffer(e,36,new Uint32Array([c.chunk,c.nSplits]));let l=this.storage(i*u*c.nSplits*(o+2)*4);this.recordPass(r,t,[e,...a,l],[i*u,c.nSplits,1]);let d=this.uniform([u,o,c.nSplits,i]);this.recordPass(r,"attention_split_combine",[d,l,s],[i*u,1,1]),n.push(l,d)}function lc(r,n,t,e,a,s,i,u,o,c,l,d,f=0,p=0){let m=this.attnUniform(s,i,u,o,c,l,d??1/Math.sqrt(o),f,p),h=this.storage(s*i*o*4),g=this.attnSplitPlan(s,i,o,c,p);return g&&(o<=128||o%4===0)?(this.recAttnSplit(r,n,o<=128?"attention_decode_split":"attention_wide_split",m,[t,e,a],h,s,i,o,g),n.push(m,h),h):(this.attnDecodeOk&&s*i<256&&o<=128?this.recordPass(r,"attention_decode",[m,t,e,a,h],[s*i,1,1]):this.attnPrefillOk&&o<=128?this.recordPass(r,"attention_prefill",[m,t,e,a,h],[Math.ceil(s/4)*i,1,1]):this.attnWideOk&&o>128&&o<=512&&o%4===0&&s*i<=le.MAX_WG_DIM?this.recordPass(r,"attention_wide",[m,t,e,a,h],[s*i,1,1]):this.recordPass(r,"attention",[m,t,e,a,h],[Math.ceil(s*i/64),1,1]),n.push(m,h),h)}function fc(r,n,t,e,a,s,i,u,o){let c=this.uniform([s,i,u,o]);this.recordPass(r,"quantize_kv",[c,t,e,a],this.grid1D(s*i)),n.push(c)}function dc(r,n,t,e,a,s,i,u,o,c,l,d,f,p,m=0,h=0){let g=this.attnUniform(u,o,c,l,d,f,p??1/Math.sqrt(l),m,h),b=this.storage(u*o*l*4),v=l<=128?this.attnSplitPlan(u,o,l,d,h):null;return v?this.recAttnSplit(r,n,"attention_decode_q8kv_split",g,[t,e,a,s,i],b,u,o,l,v):this.attnDecodeOk&&u*o<256&&l<=128?this.recordPass(r,"attention_decode_q8kv",[g,t,e,a,s,i,b],[u*o,1,1]):this.attnPrefillOk&&l<=128?this.recordPass(r,"attention_prefill_q8kv",[g,t,e,a,s,i,b],[Math.ceil(u/4)*o,1,1]):this.recordPass(r,"attention_q8kv",[g,t,e,a,s,i,b],[Math.ceil(u*o/64),1,1]),n.push(g,b),b}function pc(r,n,t,e,a,s){let i=this.uniform([a,s]),u=this.storage(a*s*4);return this.recordPass(r,"addbias",[i,t,e,u],this.grid1D(a*s)),n.push(i,u),u}function mc(r,n,t,e,a,s){let i=this.storage(s*4);return this.recordPass(r,t,[e,a,i],this.grid1D(s)),n.push(i),i}function hc(r){return r||(this.dummySnap||(this.dummySnap=this.device.createBuffer({size:16,usage:le.STORAGE_USAGE})),this.dummySnap)}function gc(r,n,t,e,a,s,i,u,o=4294967295){let c=this.uniform([s,i,u?o:4294967295]),l=this.storage(s*i*4);return this.recordPass(r,"qwen35_conv_batch",[c,t,e,a,l,this.snapOrDummy(u)],this.grid1D(i)),n.push(c,l),l}function bc(r,n,t,e,a,s,i,u,o,c,l,d,f,p,m,h,g,b=4294967295){let v=this.uniformOf(48);this.device.queue.writeBuffer(v,0,new Uint32Array([o,c,l,d,f,p,m])),this.device.queue.writeBuffer(v,28,new Float32Array([h])),this.device.queue.writeBuffer(v,32,new Uint32Array([g?b:4294967295]));let w=this.storage(o*c*d*4);return this.recordPass(r,"qwen35_gdn_batch",[v,t,e,a,s,i,u,w,this.snapOrDummy(g)],[c,1,1]),n.push(v,w),w}function vc(r,n,t,e,a,s,i){if(a%1024!==0)throw new Error(`Hadamard : largeur ${a} non multiple de 1 024`);let u=this.uniform([e,a,i?.hd??1,i?.nk??1,i?.rep??1]),o=this.storage(e*a*4);return this.fwhtOk?this.recordPass(r,"hadamard_rows",[u,t,s,o],[a/1024,e,1]):this.recordPass(r,"hadamard_rows_naive",[u,t,s,o],this.grid1D(e*a)),n.push(u,o),o}function wc(r,n,t,e,a,s,i,u,o){let c=this.uniform([e,a,s,i],{offset:16,value:u});this.device.queue.writeBuffer(c,20,new Uint32Array([o]));let l=this.storage(e*a*4);return this.recordPass(r,"rope_partial",[c,t,l],[Math.ceil(e/64),1,1]),n.push(c,l),l}function yc(r,n,t,e,a,s,i,u){let o=this.uniform([a,s,i],{offset:12,value:u}),c=this.storage(a*s*4);return this.recordPass(r,"rmsnorm_grouped",[o,t,e,c],[a*i,1,1]),n.push(o,c),c}function kc(r,n,t,e,a,s,i=1){if(s>16)throw new Error(`MoE : K = ${s} > 16 non g\xE9r\xE9 par moe_route`);let u=this.uniform([e,a,s],{offset:12,value:i}),o=this.storage(e*s*4),c=this.storage(e*s*4);return this.recordPass(r,"moe_route",[u,t,o,c],[Math.ceil(e/64),1,1]),n.push(u,o,c),{ids:o,w:c}}function xc(r,n,t,e,a,s,i,u,o){let c=this.gemvGrid(o),l=this.storage(s*o*4),d=this.uniform([i,u,o,c.stride]);return this.recordPass(r,e.kq==="Q4_K"?"moe_q4k_vec":"moe_q6k_vec",[d,t,e.buf,l,a],[c.grid[0],c.grid[1],s]),n.push(d,l),l}function _c(r,n,t,e,a){if(a>512)throw new Error(`MoE : E = ${a} > 512 non g\xE9r\xE9 par moe_group`);let s=this.uniform([e,a]),i=this.storage(e*4),u=this.storage((a+1)*4);return this.recordPass(r,"moe_group",[s,t,i,u],[1,1,1]),n.push(s,i,u),{perm:i,off:u}}function Gc(r,n,t,e,a,s,i,u,o,c,l){let d=this.storage(s*l*4),f=this.uniform([s,c,l,o]);return this.recordPass(r,e.kq==="Q4_K"?"moe_q4k_grouped":"moe_q6k_grouped",[f,t,e.buf,d,a.perm,a.off],[Math.ceil(l/64),Math.ceil(u/32),i]),n.push(f,d),d}function Ac(r,n,t,e,a,s,i){let u=this.uniform([a,s,i]),o=this.storage(a*i*4);return this.recordPass(r,"moe_sum",[u,t,e,o],this.grid1D(a*i)),n.push(u,o),o}function Pc(r,n,t,e,a,s,i,u){if(u>=i-1&&this.lfm2BatchOk)return this.recLfm2ShortConvBatch(r,n,t,e,a,s,i,u);if(u===1)return this.recLfm2ShortConv(r,n,t,e,a,s,i);let o=this.storage(u*s*4);n.push(o);for(let c=0;c<u;c++){let l=this.storage(3*s*4);n.push(l),r.copyBufferToBuffer(t,c*3*s*4,l,0,3*s*4);let d=this.recLfm2ShortConv(r,n,l,e,a,s,i);r.copyBufferToBuffer(d,0,o,c*s*4,s*4)}return o}function Uc(r,n,t,e,a,s){let i=this.uniform([a,s]),u=this.storage(a*4);return this.recordPass(r,"head_gate",[i,t,e,u],this.grid1D(a)),n.push(i,u),u}function qc(r,n,t,e,a){let s=this.uniform([a],{offset:4,value:e}),i=this.storage(a*4);return this.recordPass(r,"scale",[s,t,i],this.grid1D(a)),n.push(s,i),i}function Bc(r,n,t,e,a,s,i){let u=this.uniform([s,i]),o=this.storage(s*4);return this.recordPass(r,"lfm2_shortconv",[u,t,a,e,o],this.grid1D(s)),n.push(u,o),o}function Sc(r,n,t,e,a,s,i,u,o){let c=this.uniform([o,u,e,0]),l=this.storage(o*4);return this.recordPass(r,"dspark_markov",[c,t,a,s,i,l],this.grid1D(o)),n.push(c,l),l}var ji=V(()=>{"use strict";Gt();ir();Ve()});var pn={};Ze(pn,{argmaxProjection:()=>Nc,clearKvCache:()=>Cc,decodeLogitsQ8:()=>Ec,decodeTopKBatch:()=>Hc,decodeTopKQ8:()=>Lc,dropKvContexts:()=>Kc,ensureKv:()=>Rc,ensureKvIn:()=>Wc,kvMapFor:()=>jc,projectLogits:()=>Qc,recordLayerBatch:()=>$c,recordLayerKV:()=>Fc,resetKvGpu:()=>Oc,runDecodeGpu:()=>Tc,setKvQuant:()=>Mc,useKvContext:()=>Dc});function Fc(r,n,t,e,a,s,i){let u=i.k,o=i.v,{seq:c,d:l,nHeads:d,nKvHeads:f,headDim:p,ffn:m,ropeTheta:h,eps:g}=e,b=f*p,v=s+c,w=a.matF16===!0,y=d*p,_=e.rmsGainOnePlus===!0,G=e.attnLogitSoftcap??0,x=e.act==="gelu"?"geglu":"swiglu",k=this.recRmsnorm(r,n,t,a.attnNorm,c,l,g,_),A=this.recMM(r,n,k,a.wq,c,l,y,w),U=this.recMM(r,n,k,a.wk,c,l,b,w),P=this.recMM(r,n,k,a.wv,c,l,b,w);a.bq&&(A=this.recAddBias(r,n,A,a.bq,c,y)),a.bk&&(U=this.recAddBias(r,n,U,a.bk,c,b)),a.bv&&(P=this.recAddBias(r,n,P,a.bv,c,b)),a.qNorm&&(A=this.recRmsnorm(r,n,A,a.qNorm,c*d,p,g,_)),a.kNorm&&(U=this.recRmsnorm(r,n,U,a.kNorm,c*f,p,g,_));let B=e._posGpu,F=e._ffGpu,q=e.ropeInterleaved===!0,S=(ue,j,I)=>e.skipRope?ue:B?this.recRopeMrope(r,n,ue,B,j,p,I,h,e.mropeSections):F?this.recRopeFactors(r,n,ue,F,j,p,I,s,h,q):this.recRope(r,n,ue,j,p,I,s,h,q),M=S(A,c*d,d),O=S(U,c*f,f),R;if(i.kScale)this.recQuantizeKv(r,n,O,u,i.kScale,c,f,p,s),this.recQuantizeKv(r,n,P,o,i.vScale,c,f,p,s),R=this.recAttentionQ8(r,n,M,u,i.kScale,o,i.vScale,c,d,f,p,v,s,e.attnScale,G,e.window??0);else{let ue=b*4;r.copyBufferToBuffer(O,0,u,s*ue,c*ue),r.copyBufferToBuffer(P,0,o,s*ue,c*ue),R=this.recAttention(r,n,M,u,o,c,d,f,p,v,s,e.attnScale,G,e.window??0)}let D=this.recMM(r,n,R,a.wo,c,y,l,w);a.postAttnNorm&&(D=this.recRmsnorm(r,n,D,a.postAttnNorm,c,l,g,_));let C=this.recBinary(r,n,"add",t,D,c*l),$=this.recRmsnorm(r,n,C,a.ffnNorm,c,l,g,_),N=this.recMM(r,n,$,a.wgate,c,l,m,w),ne=this.recMM(r,n,$,a.wup,c,l,m,w),ae=this.recBinary(r,n,x,N,ne,c*m),ie=this.recMM(r,n,ae,a.wdown,c,m,l,w);return a.postFfnNorm&&(ie=this.recRmsnorm(r,n,ie,a.postFfnNorm,c,l,g,_)),this.recBinary(r,n,"add",C,ie,c*l)}function Mc(r){this.kvQuant!==r&&(this.kvQuant=r,this.resetKvGpu())}function Oc(){for(let r of this.kvGpu.values())r.k.destroy?.(),r.v.destroy?.(),r.kScale?.destroy?.(),r.vScale?.destroy?.();this.kvGpu.clear(),this.kvSession="";for(let r of this.bufferPool.values())for(let n of r)n.destroy?.();this.bufferPool.clear(),this.clearBindGroupCache()}function Cc(){this.resetKvGpu()}function Rc(r,n,t,e){let a=this.kvGpu.get(r);if(a&&a.cap>=n)return a;let s=Math.max(n,(a?.cap??0)+1024,1024),i=this.kvQuant,u=this.storage(s*t*(i?1:4)),o=this.storage(s*t*(i?1:4)),c=i?this.storage(s*e*4):void 0,l=i?this.storage(s*e*4):void 0;if(a){let f=this.device.createCommandEncoder();f.copyBufferToBuffer(a.k,0,u,0,a.cap*t*(i?1:4)),f.copyBufferToBuffer(a.v,0,o,0,a.cap*t*(i?1:4)),i&&a.kScale&&(f.copyBufferToBuffer(a.kScale,0,c,0,a.cap*e*4),f.copyBufferToBuffer(a.vScale,0,l,0,a.cap*e*4)),this.device.queue.submit([f.finish()]),a.k.destroy?.(),a.v.destroy?.(),a.kScale?.destroy?.(),a.vScale?.destroy?.()}let d={k:u,v:o,cap:s,kScale:c,vScale:l};return this.kvGpu.set(r,d),d}async function Tc(r,n,t,e,a,s){let{seq:i,d:u,nKvHeads:o,headDim:c,eps:l}=n,d=o*c,f=e+i;(s!==this.kvSession||e===0)&&(e>0&&console.error(`[kv] session "${s}" inconnue avec pastLen=${e} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`),this.resetKvGpu(),this.kvSession=s);for(let w=0;w<t.length;w++)this.ensureKv(w,f,d,o);let p=[];this.preparePositions(n,p);let m=this.encoder(),h=this.storage(r.byteLength);this.device.queue.writeBuffer(h,0,r),p.push(h);for(let w=0;w<t.length;w++){let y=this.kvGpu.get(w);h=this.recordLayerKV(m,p,h,fr(n,i,w,this.swaOk),t[w],e,y),this.flushAt(m,w,t.length)}let g=this.recRmsnorm(m,p,h,a,i,u,l,n.rmsGainOnePlus===!0),b=this.storage(u*4);m.copyBufferToBuffer(g,(i-1)*u*4,b,0,u*4),this.device.queue.submit([m.finish()]);let v=await this.readBack(b,u*4);return p.push(b),this.release(p),v}async function Ec(r,n,t,e,a,s,i,u){let o=globalThis,{seq:c,d:l,nKvHeads:d,headDim:f,eps:p}=n,m=d*f,h=e+c;(s!==this.kvSession||e===0)&&(e>0&&console.error(`[kv] session "${s}" inconnue avec pastLen=${e} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`),this.resetKvGpu(),this.kvSession=s);for(let k=0;k<t.length;k++)this.ensureKv(k,h,m,d);let g=[];this.preparePositions(n,g);let b=this.encoder(),v=this.storage(r.byteLength);this.device.queue.writeBuffer(v,0,r),g.push(v);for(let k=0;k<t.length;k++){let A=this.kvGpu.get(k);v=this.recordLayerKV(b,g,v,fr(n,c,k,this.swaOk),t[k],e,A),this.flushAt(b,k,t.length)}let w=this.recRmsnorm(b,g,v,a,c,l,p,n.rmsGainOnePlus===!0),y=this.storage(l*4);b.copyBufferToBuffer(w,(c-1)*l*4,y,0,l*4),g.push(y);let _=this.storage(u*4);g.push(_);for(let k of i){let A=this.recMM(b,g,y,k.w,1,l,k.rows,!1);b.copyBufferToBuffer(A,0,_,k.r0*4,k.rows*4)}let G=this.device.createBuffer({size:u*4,usage:o.GPUBufferUsage.COPY_DST|o.GPUBufferUsage.MAP_READ});b.copyBufferToBuffer(_,0,G,0,u*4),this.device.queue.submit([b.finish()]),await G.mapAsync(o.GPUMapMode.READ);let x=new Float32Array(G.getMappedRange().slice(0));return G.unmap(),G.destroy(),this.release(g),x}async function Lc(r,n,t,e,a,s,i,u,o,c,l,d=64){let f=globalThis,{seq:p,d:m,nKvHeads:h,headDim:g,eps:b}=n,v=h*g,w=e+p;(s!==this.kvSession||e===0)&&(e>0&&console.error(`[kv] session "${s}" inconnue avec pastLen=${e} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`),this.resetKvGpu(),this.kvSession=s);for(let S=0;S<t.length;S++)this.ensureKv(S,w,v,h);let y=le.timingOn?(S,M)=>console.info(`[timing:gpu] ${S} ${(performance.now()-M).toFixed(0)} ms`):null,_=performance.now(),G=[];this.preparePositions(n,G);let x=this.encoder(),k=this.storage(r.byteLength);this.device.queue.writeBuffer(k,0,r),G.push(k);for(let S=0;S<t.length;S++){let M=this.kvGpu.get(S);k=this.recordLayerKV(x,G,k,fr(n,p,S,this.swaOk),t[S],e,M),this.flushAt(x,S,t.length)}let A=this.recRmsnorm(x,G,k,a,p,m,b,n.rmsGainOnePlus===!0),U=this.storage(m*4);x.copyBufferToBuffer(A,(p-1)*m*4,U,0,m*4),G.push(U);let P=this.storage(u*4);G.push(P);for(let S of i){let M=this.recMM(x,G,U,S.w,1,m,S.rows,!1);x.copyBufferToBuffer(M,0,P,S.r0*4,S.rows*4)}if(l&&l>0){let S=this.uniform([u],{offset:4,value:l});this.recordPass(x,"softcap_logits",[S,P],this.grid1D(u)),G.push(S)}if(c&&c!==1&&o.length){let S=Uint32Array.from(o),M=this.bufU32(S,f.GPUBufferUsage.STORAGE|f.GPUBufferUsage.COPY_DST),O=this.uniform([S.length],{offset:4,value:c});this.recordPass(x,"penalize_logits",[O,M,P],this.grid1D(S.length)),G.push(O,M)}let B=this.storage(d*2*4);G.push(B);{let S=this.uniform([u,d]);this.recordPass(x,this.topKParOk?"top_k_par":"top_k",[S,P,B],[1,1,1]),G.push(S)}let F=this.device.createBuffer({size:d*2*4,usage:f.GPUBufferUsage.COPY_DST|f.GPUBufferUsage.MAP_READ});x.copyBufferToBuffer(B,0,F,0,d*2*4),y?.("enregistrement des passes (compilation des pipelines incluse)",_),_=performance.now(),this.device.queue.submit([x.finish()]),await F.mapAsync(f.GPUMapMode.READ),y?.("execution GPU (submit + readback)",_);let q=new Uint32Array(F.getMappedRange().slice(0));return F.unmap(),F.destroy(),this.release(G),{ids:q.slice(0,d),vals:new Float32Array(q.buffer,d*4,d)}}function Dc(r){r!==this.kvCtxId&&(this.kvStore.set(this.kvCtxId,this.kvGpu),this.kvGpu=this.kvStore.get(r)??new Map,this.kvStore.delete(r),this.kvCtxId=r,this.kvSession=r)}function Kc(){this.useKvContext("");for(let r of this.kvStore.values())for(let n of r.values())n.k.destroy?.(),n.v.destroy?.(),n.kScale?.destroy?.(),n.vScale?.destroy?.();this.kvStore.clear()}function jc(r){if(r===this.kvCtxId)return this.kvGpu;let n=this.kvStore.get(r);return n||(n=new Map,this.kvStore.set(r,n)),n}function Wc(r,n,t,e){let a=r.get(n);if(a&&a.cap>=t)return a;let s=Math.max(t,(a?.cap??0)+1024,1024),i=this.storage(s*e*4),u=this.storage(s*e*4);if(a){let c=this.device.createCommandEncoder();c.copyBufferToBuffer(a.k,0,i,0,a.cap*e*4),c.copyBufferToBuffer(a.v,0,u,0,a.cap*e*4),this.device.queue.submit([c.finish()]),a.k.destroy?.(),a.v.destroy?.()}let o={k:i,v:u,cap:s};return r.set(n,o),o}function $c(r,n,t,e,a,s,i){let u=i.length,{d:o,nHeads:c,nKvHeads:l,headDim:d,ffn:f,ropeTheta:p,eps:m}=e,h=l*d,g=c*d,b=a.matF16===!0,v=e.rmsGainOnePlus===!0,w=e.attnLogitSoftcap??0,y=e.act==="gelu"?"geglu":"swiglu",_=this.recRmsnorm(r,n,t,a.attnNorm,u,o,m,v),G=this.recMM(r,n,_,a.wq,u,o,g,b),x=this.recMM(r,n,_,a.wk,u,o,h,b),k=this.recMM(r,n,_,a.wv,u,o,h,b);a.bq&&(G=this.recAddBias(r,n,G,a.bq,u,g)),a.bk&&(x=this.recAddBias(r,n,x,a.bk,u,h)),a.bv&&(k=this.recAddBias(r,n,k,a.bv,u,h)),a.qNorm&&(G=this.recRmsnorm(r,n,G,a.qNorm,u*c,d,m,v)),a.kNorm&&(x=this.recRmsnorm(r,n,x,a.kNorm,u*l,d,m,v));let A=e._ffGpu,U=e.ropeInterleaved===!0,P=(R,D,C)=>e.skipRope?R:A?this.recRopeFactors(r,n,R,A,D,d,D,C,p,U):this.recRope(r,n,R,D,d,D,C,p,U),B=this.storage(u*g*4);n.push(B);for(let R=0;R<u;R++){let D=i[R].pastLen,C=this.ensureKvIn(i[R].kv,s,D+1,h),$=this.storage(g*4),N=this.storage(h*4);n.push($,N),r.copyBufferToBuffer(G,R*g*4,$,0,g*4),r.copyBufferToBuffer(x,R*h*4,N,0,h*4);let ne=P($,c,D);r.copyBufferToBuffer(P(N,l,D),0,C.k,D*h*4,h*4),r.copyBufferToBuffer(k,R*h*4,C.v,D*h*4,h*4);let ae=this.recAttention(r,n,ne,C.k,C.v,1,c,l,d,D+1,D,e.attnScale,w,e.window??0);r.copyBufferToBuffer(ae,0,B,R*g*4,g*4)}let F=this.recMM(r,n,B,a.wo,u,g,o,b);a.postAttnNorm&&(F=this.recRmsnorm(r,n,F,a.postAttnNorm,u,o,m,v));let q=this.recBinary(r,n,"add",t,F,u*o),S=this.recRmsnorm(r,n,q,a.ffnNorm,u,o,m,v),M=this.recBinary(r,n,y,this.recMM(r,n,S,a.wgate,u,o,f,b),this.recMM(r,n,S,a.wup,u,o,f,b),u*f),O=this.recMM(r,n,M,a.wdown,u,f,o,b);return a.postFfnNorm&&(O=this.recRmsnorm(r,n,O,a.postFfnNorm,u,o,m,v)),this.recBinary(r,n,"add",q,O,u*o)}async function Hc(r,n,t,e,a,s,i,u,o,c,l,d=64){let f=globalThis,p=e.length,{d:m,eps:h}=n;if(n.mropeSections)throw new Error("decodeTopKBatch : M-RoPE non g\xE9r\xE9 (vision)");let g=e.map((A,U)=>({kv:this.kvMapFor(A),pastLen:a[U]})),b=[];this.preparePositions(n,b);let v=this.device.createCommandEncoder(),w=this.storage(r.byteLength);b.push(w),this.device.queue.writeBuffer(w,0,r);for(let A=0;A<t.length;A++)w=this.recordLayerBatch(v,b,w,fr(n,p,A,this.swaOk),t[A],A,g);let y=this.recRmsnorm(v,b,w,s,p,m,h,n.rmsGainOnePlus===!0),_=this.storage(p*u*4);b.push(_);for(let A of i){let U=this.recMM(v,b,y,A.w,p,m,A.rows,!1);for(let P=0;P<p;P++)v.copyBufferToBuffer(U,P*A.rows*4,_,(P*u+A.r0)*4,A.rows*4)}let G=[];for(let A=0;A<p;A++){let U=this.storage(u*4);if(b.push(U),v.copyBufferToBuffer(_,A*u*4,U,0,u*4),l&&l>0){let F=this.uniform([u],{offset:4,value:l});this.recordPass(v,"softcap_logits",[F,U],this.grid1D(u)),b.push(F)}if(c&&c!==1&&o[A]?.length){let F=Uint32Array.from(o[A]),q=this.bufU32(F,f.GPUBufferUsage.STORAGE|f.GPUBufferUsage.COPY_DST),S=this.uniform([F.length],{offset:4,value:c});this.recordPass(v,"penalize_logits",[S,q,U],this.grid1D(F.length)),b.push(S,q)}let P=this.storage(d*8);b.push(P);let B=this.uniform([u,d]);b.push(B),this.recordPass(v,this.topKParOk?"top_k_par":"top_k",[B,U,P],[1,1,1]),G.push(P)}let x=this.device.createBuffer({size:p*d*8,usage:f.GPUBufferUsage.COPY_DST|f.GPUBufferUsage.MAP_READ});G.forEach((A,U)=>v.copyBufferToBuffer(A,0,x,U*d*8,d*8)),this.device.queue.submit([v.finish()]),await x.mapAsync(f.GPUMapMode.READ);let k=new Uint32Array(x.getMappedRange().slice(0));return x.unmap(),x.destroy(),this.release(b),G.map((A,U)=>({ids:k.slice(U*2*d,U*2*d+d),vals:new Float32Array(k.buffer,(U*2*d+d)*4,d)}))}async function Nc(r,n,t,e,a=!1){let s=globalThis,i=[],u=this.device.createCommandEncoder(),o=this.storage(r.byteLength);this.device.queue.writeBuffer(o,0,r),i.push(o);let c=this.storage(e*4);i.push(c);for(let m of n){let h=this.recMatmulT(u,i,o,m.buf,1,t,m.rows,a);u.copyBufferToBuffer(h,0,c,m.r0*4,m.rows*4)}let l=this.storage(4),d=this.uniform([e]);i.push(l,d),this.recordPass(u,"argmax",[d,c,l],[1,1,1]);let f=this.device.createBuffer({size:4,usage:s.GPUBufferUsage.COPY_DST|s.GPUBufferUsage.MAP_READ});u.copyBufferToBuffer(l,0,f,0,4),this.device.queue.submit([u.finish()]),await f.mapAsync(s.GPUMapMode.READ);let p=new Uint32Array(f.getMappedRange().slice(0))[0];return f.unmap(),f.destroy(),this.release(i),p}async function Qc(r,n,t,e,a=!1){let s=globalThis,i=[],u=this.device.createCommandEncoder(),o=this.storage(r.byteLength);this.device.queue.writeBuffer(o,0,r),i.push(o);let c=this.storage(e*4);i.push(c);for(let f of n){let p=this.recMatmulT(u,i,o,f.buf,1,t,f.rows,a);u.copyBufferToBuffer(p,0,c,f.r0*4,f.rows*4)}let l=this.device.createBuffer({size:e*4,usage:s.GPUBufferUsage.COPY_DST|s.GPUBufferUsage.MAP_READ});u.copyBufferToBuffer(c,0,l,0,e*4),this.device.queue.submit([u.finish()]),await l.mapAsync(s.GPUMapMode.READ);let d=new Float32Array(l.getMappedRange().slice(0));return l.unmap(),l.destroy(),this.release(i),d}function fr(r,n,t,e=!0){let a=e?r.windowPerLayer?.[t]??r.window??0:0,s=r.ropeThetaPerLayer?.[t]??r.ropeTheta,i=r.skipRopePerLayer?.[t]??r.skipRope??!1;return{...r,seq:n,window:a,ropeTheta:s,skipRope:i}}var Wi=V(()=>{"use strict";Ve()});var mn={};Ze(mn,{clearLfm2State:()=>Ic,clearRwkvState:()=>al,ensureLfm2Conv:()=>Yc,ensureLfm2Kv:()=>Vc,ensureRwkvState:()=>il,lfm2LogitsGpu:()=>tl,lfm2PrefillGpu:()=>el,lfm2SessionReset:()=>Zc,lfm2TopKGpu:()=>rl,recLfm2ShortConvBatch:()=>Xc,recRwkvToken:()=>ol,recordLfm2:()=>Jc,recordRwkv:()=>ul,resetLfm2State:()=>zc,resetRwkvState:()=>nl,rwkvLogitsGpu:()=>ll,rwkvPrefillGpu:()=>cl,rwkvSessionReset:()=>sl,rwkvTopKGpu:()=>fl});function zc(){for(let r of this.lfm2KvGpu.values())r.k.destroy?.(),r.v.destroy?.();for(let r of this.lfm2ConvGpu.values())r.destroy?.();this.lfm2KvGpu.clear(),this.lfm2ConvGpu.clear(),this.lfm2Session="";for(let r of this.bufferPool.values())for(let n of r)n.destroy?.();this.bufferPool.clear()}function Ic(){this.resetLfm2State()}function Vc(r,n,t){let e=this.lfm2KvGpu.get(r);if(e&&e.cap>=n)return e;let a=Math.max(n,(e?.cap??0)+1024,1024),s=this.storage(a*t*4),i=this.storage(a*t*4);if(e){let o=this.device.createCommandEncoder();o.copyBufferToBuffer(e.k,0,s,0,e.cap*t*4),o.copyBufferToBuffer(e.v,0,i,0,e.cap*t*4),this.device.queue.submit([o.finish()]),e.k.destroy?.(),e.v.destroy?.()}let u={k:s,v:i,cap:a};return this.lfm2KvGpu.set(r,u),u}function Yc(r,n){let t=this.lfm2ConvGpu.get(r);return t||(t=this.storage(n*4),this.device.queue.writeBuffer(t,0,new Float32Array(n)),this.lfm2ConvGpu.set(r,t)),t}function Xc(r,n,t,e,a,s,i,u){let o=this.uniform([s,i,u]),c=this.storage(u*s*4);this.recordPass(r,"lfm2_shortconv_batch",[o,t,a,e,c],this.grid1D(u*s));let l=this.uniform([s,i,u]);return this.recordPass(r,"lfm2_shortconv_state",[l,t,e],this.grid1D((i-1)*s)),n.push(o,l,c),c}function Jc(r,n,t,e,a,s,i,u){let{D:o,nHeads:c,nKvHeads:l,headDim:d,ffn:f,eps:p,theta:m,lc:h}=a,g=l*d,b=c*d,v=g*4;for(let y=0;y<s.length;y++)s[y].conv?this.ensureLfm2Conv(y,(h-1)*o):this.ensureLfm2Kv(y,u+e,g);if(e>=h-1&&this.lfm2BatchOk){let y=this.storage(e*o*4);this.device.queue.writeBuffer(y,0,t),n.push(y);for(let G=0;G<s.length;G++){let x=s[G],k=this.recRmsnorm(r,n,y,x.attnNorm,e,o,p),A;if(x.conv){let S=this.recMM(r,n,k,x.inProj,e,o,3*o,!1),M=this.recLfm2ShortConvBatch(r,n,S,this.lfm2ConvGpu.get(G),x.convW,o,h,e);A=this.recMM(r,n,M,x.outProj,e,o,o,!1)}else{let S=this.recMM(r,n,k,x.wq,e,o,b,!1),M=this.recMM(r,n,k,x.wk,e,o,g,!1),O=this.recMM(r,n,k,x.wv,e,o,g,!1);S=this.recRmsnorm(r,n,S,x.qNorm,e*c,d,p),M=this.recRmsnorm(r,n,M,x.kNorm,e*l,d,p),S=this.recRope(r,n,S,e*c,d,c,u,m),M=this.recRope(r,n,M,e*l,d,l,u,m);let R=this.lfm2KvGpu.get(G);r.copyBufferToBuffer(M,0,R.k,u*v,e*v),r.copyBufferToBuffer(O,0,R.v,u*v,e*v);let D=this.recAttention(r,n,S,R.k,R.v,e,c,l,d,u+e,u);A=this.recMM(r,n,D,x.wo,e,b,o,!1)}y=this.recBinary(r,n,"add",y,A,e*o);let U=this.recRmsnorm(r,n,y,x.ffnNorm,e,o,p),P=this.recMM(r,n,U,x.wgate,e,o,f,!1),B=this.recMM(r,n,U,x.wup,e,o,f,!1),F=this.recBinary(r,n,"swiglu",P,B,e*f),q=this.recMM(r,n,F,x.wdown,e,f,o,!1);y=this.recBinary(r,n,"add",y,q,e*o)}let _=this.storage(o*4);return n.push(_),r.copyBufferToBuffer(y,(e-1)*o*4,_,0,o*4),this.recRmsnorm(r,n,_,i,1,o,p)}let w=null;for(let y=0;y<e;y++){let _=u+y,G=this.storage(o*4);this.device.queue.writeBuffer(G,0,t.subarray(y*o,(y+1)*o)),n.push(G);for(let x=0;x<s.length;x++){let k=s[x],A=this.recRmsnorm(r,n,G,k.attnNorm,1,o,p),U;if(k.conv){let M=this.recMM(r,n,A,k.inProj,1,o,3*o,!1),O=this.recLfm2ShortConv(r,n,M,this.lfm2ConvGpu.get(x),k.convW,o,h);U=this.recMM(r,n,O,k.outProj,1,o,o,!1)}else{let M=this.recMM(r,n,A,k.wq,1,o,b,!1),O=this.recMM(r,n,A,k.wk,1,o,g,!1),R=this.recMM(r,n,A,k.wv,1,o,g,!1);M=this.recRmsnorm(r,n,M,k.qNorm,c,d,p),O=this.recRmsnorm(r,n,O,k.kNorm,l,d,p),M=this.recRope(r,n,M,c,d,c,_,m),O=this.recRope(r,n,O,l,d,l,_,m);let D=this.lfm2KvGpu.get(x);r.copyBufferToBuffer(O,0,D.k,_*v,v),r.copyBufferToBuffer(R,0,D.v,_*v,v);let C=this.recAttention(r,n,M,D.k,D.v,1,c,l,d,_+1,_);U=this.recMM(r,n,C,k.wo,1,b,o,!1)}G=this.recBinary(r,n,"add",G,U,o);let P=this.recRmsnorm(r,n,G,k.ffnNorm,1,o,p),B=this.recMM(r,n,P,k.wgate,1,o,f,!1),F=this.recMM(r,n,P,k.wup,1,o,f,!1),q=this.recBinary(r,n,"swiglu",B,F,f),S=this.recMM(r,n,q,k.wdown,1,f,o,!1);G=this.recBinary(r,n,"add",G,S,o)}y===e-1&&(w=this.recRmsnorm(r,n,G,i,1,o,p))}return w}function Zc(r,n){(r!==this.lfm2Session||n===0)&&(n>0&&console.error(`[lfm2] session "${r}" inconnue avec pastLen=${n} : \xE9tat perdu, sortie invalide. Repartir de pastLen 0.`),this.resetLfm2State(),this.lfm2Session=r)}async function el(r,n,t,e,a,s,i){this.lfm2SessionReset(i,s);let u=[],o=this.device.createCommandEncoder();this.recordLfm2(o,u,r,n,t,e,a,s),this.device.queue.submit([o.finish()]),await this.device.queue.onSubmittedWorkDone(),this.release(u)}async function tl(r,n,t,e,a,s,i,u){let o=globalThis;this.lfm2SessionReset(u,i);let c=[],l=this.device.createCommandEncoder(),d=this.recordLfm2(l,c,r,n,t,e,s,i),f=this.recMM(l,c,d,a,1,t.D,t.vocab,!1),p=this.device.createBuffer({size:t.vocab*4,usage:o.GPUBufferUsage.COPY_DST|o.GPUBufferUsage.MAP_READ});l.copyBufferToBuffer(f,0,p,0,t.vocab*4),this.device.queue.submit([l.finish()]),await p.mapAsync(o.GPUMapMode.READ);let m=new Float32Array(p.getMappedRange().slice(0));return p.unmap(),p.destroy(),this.release(c),m}async function rl(r,n,t,e,a,s,i,u,o,c,l=64){let d=globalThis;this.lfm2SessionReset(u,i);let f=[],p=this.device.createCommandEncoder(),m=this.recordLfm2(p,f,r,n,t,e,s,i),h=this.recMM(p,f,m,a,1,t.D,t.vocab,!1);if(c&&c!==1&&o.length){let w=Uint32Array.from(o),y=this.bufU32(w,d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST),_=this.uniform([w.length],{offset:4,value:c});this.recordPass(p,"penalize_logits",[_,y,h],this.grid1D(w.length)),f.push(_,y)}let g=this.storage(l*2*4);f.push(g);{let w=this.uniform([t.vocab,l]);this.recordPass(p,this.topKParOk?"top_k_par":"top_k",[w,h,g],[1,1,1]),f.push(w)}let b=this.device.createBuffer({size:l*2*4,usage:d.GPUBufferUsage.COPY_DST|d.GPUBufferUsage.MAP_READ});p.copyBufferToBuffer(g,0,b,0,l*2*4),this.device.queue.submit([p.finish()]),await b.mapAsync(d.GPUMapMode.READ);let v=new Uint32Array(b.getMappedRange().slice(0));return b.unmap(),b.destroy(),this.release(f),{ids:v.slice(0,l),vals:new Float32Array(v.buffer,l*4,l)}}function nl(){for(let r of this.rwkvStateGpu.values())r.S.destroy?.(),r.tm.destroy?.(),r.cm.destroy?.();this.rwkvStateGpu.clear(),this.rwkvVFirst?.destroy?.(),this.rwkvVFirst=null,this.rwkvSession="";for(let r of this.bufferPool.values())for(let n of r)n.destroy?.();this.bufferPool.clear()}function al(){this.resetRwkvState()}function il(r,n,t,e){let a=this.rwkvStateGpu.get(r);if(!a){let s=this.storage(t*e*e*4),i=this.storage(n*4),u=this.storage(n*4);this.device.queue.writeBuffer(s,0,new Float32Array(t*e*e)),this.device.queue.writeBuffer(i,0,new Float32Array(n)),this.device.queue.writeBuffer(u,0,new Float32Array(n)),a={S:s,tm:i,cm:u},this.rwkvStateGpu.set(r,a)}return a}function sl(r,n){(r!==this.rwkvSession||n===0)&&(n>0&&console.error(`[rwkv] session "${r}" inconnue avec pastLen=${n} : \xE9tat perdu, sortie invalide. Repartir de pastLen 0.`),this.resetRwkvState(),this.rwkvSession=r)}function ol(r,n,t,e,a,s){let{D:i,H:u,NH:o}=e,c=1e-5,l=64e-5;for(let d=0;d<a.length;d++){let f=a[d],p=this.rwkvStateGpu.get(d),m=this.recLayernorm(r,n,t,f.attnNormW,f.attnNormB,1,i,c),h=this.storage(6*i*4);{let I=this.uniform([i]);this.recordPass(r,"rwkv_token_shift",[I,m,p.tm,f.lerpFused,h],this.grid1D(6*i)),n.push(I,h)}r.copyBufferToBuffer(m,0,p.tm,0,i*4);let g=I=>{let T=this.storage(i*4);return r.copyBufferToBuffer(h,I*i*4,T,0,i*4),n.push(T),T},b=g(0),v=g(1),w=g(2),y=g(3),_=g(4),G=g(5),x=this.recMM(r,n,b,f.R,1,i,i,!1),k=this.recMM(r,n,w,f.K,1,i,i,!1),A=this.recMM(r,n,y,f.V,1,i,i,!1),U=this.recUnary(r,n,"tanh_act",this.recMM(r,n,v,f.w1,1,i,f.rw,!1),f.rw),P=this.recMM(r,n,U,f.w2,1,f.rw,i,!1),B=this.storage(i*4);this.recordPass(r,"rwkv_decay",[f.w0,P,B],this.grid1D(i)),n.push(B);let F=this.recMM(r,n,this.recMM(r,n,_,f.a1,1,i,f.ra,!1),f.a2,1,f.ra,i,!1),q=this.storage(i*4);this.recordPass(r,"rwkv_bias_sigmoid",[f.a0,F,q],this.grid1D(i)),n.push(q);let S=this.recUnary(r,n,"sigmoid",this.recMM(r,n,G,f.g1,1,i,f.rg,!1),f.rg),M=this.recMM(r,n,S,f.g2,1,f.rg,i,!1);if(d===0)r.copyBufferToBuffer(A,0,s,0,i*4);else{let I=this.recMM(r,n,this.recMM(r,n,y,f.v1,1,i,f.rv,!1),f.v2,1,f.rv,i,!1);this.recordPass(r,"rwkv_vresid",[A,s,f.v0,I],this.grid1D(i))}let O=this.storage(i*4),R=this.storage(i*4),D=this.storage(i*4);{let I=this.uniform([o,u]);this.recordPass(r,"rwkv_kprep",[I,k,q,f.kk,f.ka,O,R,D],this.grid1D(o)),n.push(I,O,R,D)}let C=this.storage(i*4);{let I=this.uniform([o,u]);this.recordPass(r,"rwkv_wkv7",[I,x,B,O,A,R,D,p.S,C],this.grid1D(o*u)),n.push(I,C)}let $=this.storage(i*4);{let I=this.uniform([o,u],{offset:8,value:l});this.recordPass(r,"rwkv_out_gn",[I,C,x,O,f.rk,A,f.lnWB,$],this.grid1D(o)),n.push(I,$)}let N=this.recBinary(r,n,"mul",$,M,i),ne=this.recMM(r,n,N,f.O,1,i,i,!1);t=this.recBinary(r,n,"add",t,ne,i);let ae=this.recLayernorm(r,n,t,f.attnNorm2W,f.attnNorm2B,1,i,c),ie=this.storage(i*4);this.recordPass(r,"rwkv_lerp",[ae,p.cm,f.lerpK,ie],this.grid1D(i)),n.push(ie),r.copyBufferToBuffer(ae,0,p.cm,0,i*4);let ue=this.recUnary(r,n,"sqrelu",this.recMM(r,n,ie,f.cmK,1,i,f.ffn,!1),f.ffn),j=this.recMM(r,n,ue,f.cmV,1,f.ffn,i,!1);t=this.recBinary(r,n,"add",t,j,i)}return t}function ul(r,n,t,e,a,s,i){let{D:u,H:o,NH:c}=a;for(let d=0;d<s.length;d++)this.ensureRwkvState(d,u,c,o);this.rwkvVFirst||(this.rwkvVFirst=this.storage(u*4));let l=null;for(let d=0;d<e;d++){let f=this.storage(u*4);this.device.queue.writeBuffer(f,0,t.subarray(d*u,(d+1)*u)),n.push(f);let p=this.recLayernorm(r,n,f,i.tokW,i.tokB,1,u,1e-5),m=this.recRwkvToken(r,n,p,a,s,this.rwkvVFirst);d===e-1&&(l=this.recLayernorm(r,n,m,i.outW,i.outB,1,u,1e-5))}return l}async function cl(r,n,t,e,a,s,i){this.rwkvSessionReset(i,s);let u=[],o=this.device.createCommandEncoder();this.recordRwkv(o,u,r,n,t,e,a),this.device.queue.submit([o.finish()]),await this.device.queue.onSubmittedWorkDone(),this.release(u)}async function ll(r,n,t,e,a,s,i,u){let o=globalThis;this.rwkvSessionReset(u,i);let c=[],l=this.device.createCommandEncoder(),d=this.recordRwkv(l,c,r,n,t,e,s),f=this.recMM(l,c,d,a,1,t.D,t.vocab,!1),p=this.device.createBuffer({size:t.vocab*4,usage:o.GPUBufferUsage.COPY_DST|o.GPUBufferUsage.MAP_READ});l.copyBufferToBuffer(f,0,p,0,t.vocab*4),this.device.queue.submit([l.finish()]),await p.mapAsync(o.GPUMapMode.READ);let m=new Float32Array(p.getMappedRange().slice(0));return p.unmap(),p.destroy(),this.release(c),m}async function fl(r,n,t,e,a,s,i,u,o,c,l=64){let d=globalThis;this.rwkvSessionReset(u,i);let f=[],p=this.device.createCommandEncoder(),m=this.recordRwkv(p,f,r,n,t,e,s),h=this.recMM(p,f,m,a,1,t.D,t.vocab,!1);if(c&&c!==1&&o.length){let w=Uint32Array.from(o),y=this.bufU32(w,d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST),_=this.uniform([w.length],{offset:4,value:c});this.recordPass(p,"penalize_logits",[_,y,h],this.grid1D(w.length)),f.push(_,y)}let g=this.storage(l*2*4);f.push(g);{let w=this.uniform([t.vocab,l]);this.recordPass(p,this.topKParOk?"top_k_par":"top_k",[w,h,g],[1,1,1]),f.push(w)}let b=this.device.createBuffer({size:l*2*4,usage:d.GPUBufferUsage.COPY_DST|d.GPUBufferUsage.MAP_READ});p.copyBufferToBuffer(g,0,b,0,l*2*4),this.device.queue.submit([p.finish()]),await b.mapAsync(d.GPUMapMode.READ);let v=new Uint32Array(b.getMappedRange().slice(0));return b.unmap(),b.destroy(),this.release(f),{ids:v.slice(0,l),vals:new Float32Array(v.buffer,l*4,l)}}var $i=V(()=>{"use strict"});var hn={};Ze(hn,{conv2d:()=>ml,conv2dDirect:()=>hl,gelu:()=>vl,groupNorm:()=>pl,layernorm:()=>gl,quickGelu:()=>bl,recAddChannelBias:()=>Ql,recAttentionBias:()=>Bl,recAttentionFull:()=>ql,recAttnTemporal:()=>Zl,recConcat:()=>Nl,recConv2dDirect:()=>xl,recConv2dDirectQ4:()=>Gl,recConv2dDirectQ8:()=>_l,recConv3dQ8:()=>Ol,recConvTranspose2d:()=>Dl,recGegluSplit:()=>Il,recGroupNorm:()=>Al,recLayernorm:()=>Ul,recLtxD2s:()=>Rl,recLtxGatedAdd:()=>Ml,recLtxModulate:()=>Fl,recLtxNormAct:()=>Cl,recLtxUnpatchify:()=>Tl,recPixelShuffle2:()=>Kl,recResizeBilinear:()=>jl,recRifeAct:()=>El,recRifeBlend:()=>$l,recRifeResconv:()=>Ll,recRopeLtx:()=>Sl,recTranspose:()=>zl,recUnary:()=>Pl,recUpsample:()=>Hl,recUpscale2x:()=>Vl,recVideoAddPe:()=>Jl,recVideoGather:()=>Yl,recVideoScatter:()=>Xl,recWarp:()=>Wl,recordingSession:()=>ef,relu:()=>wl,silu:()=>dl,upsampleNearest:()=>yl,upscale2x:()=>kl});async function dl(r){let n=globalThis,t=n.GPUBufferUsage.STORAGE|n.GPUBufferUsage.COPY_DST,e=this.device.createBuffer({size:r.byteLength,usage:t|n.GPUBufferUsage.COPY_SRC});return this.run("silu",[this.buf(r,t),e],this.grid1D(r.length),e,r.byteLength)}async function pl(r,n,t,e,a,s,i=1e-5,u="group_norm"){let o=globalThis,c=o.GPUBufferUsage.STORAGE|o.GPUBufferUsage.COPY_DST,l=this.device.createBuffer({size:16,usage:o.GPUBufferUsage.UNIFORM|o.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(l,0,new Uint32Array([e,a,s])),this.device.queue.writeBuffer(l,12,new Float32Array([i]));let d=this.device.createBuffer({size:r.byteLength,usage:c|o.GPUBufferUsage.COPY_SRC});return this.run(u,[l,this.buf(r,c),this.buf(n,c),this.buf(t,c),d],[s,1,1],d,r.byteLength)}async function ml(r,n,t,e,a,s,i,u,o,c=1,l=0){let d=globalThis,f=d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST,p=Math.floor((a+2*l-u)/c)+1,m=Math.floor((s+2*l-o)/c)+1,h=e*u*o,g=p*m;if(h*g*4>this.maxStorageBufferBindingSize*.9)return this.conv2dDirect(r,n,t,e,a,s,i,u,o,c,l);let b=this.device.createBuffer({size:48,usage:d.GPUBufferUsage.UNIFORM|d.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(b,0,new Uint32Array([e,a,s,u,o,c,l,p,m]));let v=this.device.createBuffer({size:h*g*4,usage:f|d.GPUBufferUsage.COPY_SRC});this.dispatch("im2col",[b,this.buf(r,f),v],this.grid1D(h*g));let w=await this.matmul(n,v,i,h,g);if(v.destroy?.(),b.destroy?.(),t)for(let y=0;y<i;y++){let _=t[y];for(let G=0;G<g;G++)w[y*g+G]+=_}return w}async function hl(r,n,t,e,a,s,i,u,o,c=1,l=0){let d=globalThis,f=d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST,p=Math.floor((a+2*l-u)/c)+1,m=Math.floor((s+2*l-o)/c)+1,h=i*p*m,g=this.device.createBuffer({size:48,usage:d.GPUBufferUsage.UNIFORM|d.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(g,0,new Uint32Array([e,a,s,i,u,o,c,l,p,m]));let b=t??new Float32Array(i),v=this.device.createBuffer({size:h*4,usage:f|d.GPUBufferUsage.COPY_SRC});return this.run("conv2d_direct",[g,this.buf(r,f),this.buf(n,f),this.buf(b,f),v],this.grid1D(h),v,h*4)}async function gl(r,n,t,e,a,s=1e-5){let i=globalThis,u=i.GPUBufferUsage.STORAGE|i.GPUBufferUsage.COPY_DST,o=this.device.createBuffer({size:16,usage:i.GPUBufferUsage.UNIFORM|i.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(o,0,new Uint32Array([e,a])),this.device.queue.writeBuffer(o,8,new Float32Array([s]));let c=this.device.createBuffer({size:r.byteLength,usage:u|i.GPUBufferUsage.COPY_SRC});return this.run("layernorm",[o,this.buf(r,u),this.buf(n,u),this.buf(t,u),c],[Math.ceil(e/64),1,1],c,r.byteLength)}async function bl(r){let n=globalThis,t=n.GPUBufferUsage.STORAGE|n.GPUBufferUsage.COPY_DST,e=this.device.createBuffer({size:r.byteLength,usage:t|n.GPUBufferUsage.COPY_SRC});return this.run("quick_gelu",[this.buf(r,t),e],this.grid1D(r.length),e,r.byteLength)}async function vl(r){let n=globalThis,t=n.GPUBufferUsage.STORAGE|n.GPUBufferUsage.COPY_DST,e=this.device.createBuffer({size:r.byteLength,usage:t|n.GPUBufferUsage.COPY_SRC});return this.run("gelu",[this.buf(r,t),e],this.grid1D(r.length),e,r.byteLength)}async function wl(r){let n=globalThis,t=n.GPUBufferUsage.STORAGE|n.GPUBufferUsage.COPY_DST,e=this.device.createBuffer({size:r.byteLength,usage:t|n.GPUBufferUsage.COPY_SRC});return this.run("relu",[this.buf(r,t),e],this.grid1D(r.length),e,r.byteLength)}async function yl(r,n,t,e,a=2){let s=globalThis,i=s.GPUBufferUsage.STORAGE|s.GPUBufferUsage.COPY_DST,u=t*a,o=e*a,c=n*u*o,l=this.device.createBuffer({size:16,usage:s.GPUBufferUsage.UNIFORM|s.GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(l,0,new Uint32Array([n,t,e,a]));let d=this.device.createBuffer({size:c*4,usage:i|s.GPUBufferUsage.COPY_SRC});return this.run("upsample_nearest",[l,this.buf(r,i),d],this.grid1D(c),d,c*4)}async function kl(r,n,t,e,a=.5){let s=t*2,i=e*2,u=this.recordingSession(),o=this.uploadGpu(r),c=u.upscale2x(o,n,t,e,a),l=await u.finish(c,n*s*i);return this.releaseGpu([o]),l}function xl(r,n,t,e,a,s,i,u,o,c,l,d,f){let p=Math.floor((i+2*f-c)/d)+1,m=Math.floor((u+2*f-l)/d)+1,h=o*p*m,g=this.uniformOf(48);if(this.device.queue.writeBuffer(g,0,new Uint32Array([s,i,u,o,c,l,d,f,p,m])),c===3&&l===3&&d===1&&f===1&&this.convTiledOk){let v=this.storage(h*4);return this.recordPass(r,"conv2d_3x3_tiled",[g,t,e,a,v],[Math.ceil(m/16),Math.ceil(p/16),o]),n.push(g,v),v}let b=this.storage(h*4);return this.recordPass(r,"conv2d_direct",[g,t,e,a,b],this.grid1D(h)),n.push(g,b),b}function _l(r,n,t,e,a,s,i,u,o,c,l,d,f){let p=Math.floor((i+2*f-c)/d)+1,m=Math.floor((u+2*f-l)/d)+1,h=o*p*m,g=this.uniformOf(48);if(this.device.queue.writeBuffer(g,0,new Uint32Array([s,i,u,o,c,l,d,f,p,m])),this.convGemmOk&&s*c*l%4===0){let v=this.storage(h*4);return this.recordPass(r,"conv2d_igemm_q8",[g,t,e.codes,e.sc,a,v],[Math.ceil(o/128),Math.ceil(p*m/64),1]),n.push(g,v),v}if(c===3&&l===3&&d===1&&f===1&&this.convTiledQOk){let v=this.storage(h*4);return this.recordPass(r,"conv2d_3x3_tiled_q8",[g,t,e.codes,e.sc,a,v],[Math.ceil(m/16),Math.ceil(p/16),Math.ceil(o/8)]),n.push(g,v),v}if(c===1&&l===1&&d===1&&f===0&&this.convTiledQOk){let v=this.storage(h*4);return this.recordPass(r,"conv2d_1x1_q8",[g,t,e.codes,e.sc,a,v],[Math.ceil(m/16),Math.ceil(p/16),Math.ceil(o/8)]),n.push(g,v),v}if(c===3&&l===3&&d===2&&f===1&&this.convTiledQOk&&this.convS2Ok){let v=this.storage(h*4);return this.recordPass(r,"conv2d_3x3_s2_tiled_q8",[g,t,e.codes,e.sc,a,v],[Math.ceil(m/16),Math.ceil(p/8),Math.ceil(o/8)]),n.push(g,v),v}let b=this.storage(h*4);return this.recordPass(r,"conv2d_direct_q8",[g,t,e.codes,e.sc,a,b],this.grid1D(h)),n.push(g,b),b}function Gl(r,n,t,e,a,s,i,u,o,c,l,d,f){let p=Math.floor((i+2*f-c)/d)+1,m=Math.floor((u+2*f-l)/d)+1,h=o*p*m,g=this.uniformOf(48);if(this.device.queue.writeBuffer(g,0,new Uint32Array([s,i,u,o,c,l,d,f,p,m])),c===3&&l===3&&d===1&&f===1&&this.convTiledQOk){let v=this.storage(h*4);return this.recordPass(r,"conv2d_3x3_tiled_q4",[g,t,e.nib,e.sc,e.mn,a,v],[Math.ceil(m/16),Math.ceil(p/16),Math.ceil(o/8)]),n.push(g,v),v}if(c===1&&l===1&&d===1&&f===0&&this.convTiledQOk){let v=this.storage(h*4);return this.recordPass(r,"conv2d_1x1_q4",[g,t,e.nib,e.sc,e.mn,a,v],[Math.ceil(m/16),Math.ceil(p/16),Math.ceil(o/8)]),n.push(g,v),v}if(c===3&&l===3&&d===2&&f===1&&this.convTiledQOk&&this.convS2Ok){let v=this.storage(h*4);return this.recordPass(r,"conv2d_3x3_s2_tiled_q4",[g,t,e.nib,e.sc,e.mn,a,v],[Math.ceil(m/16),Math.ceil(p/8),Math.ceil(o/8)]),n.push(g,v),v}let b=this.storage(h*4);return this.recordPass(r,"conv2d_direct_q4",[g,t,e.nib,e.sc,e.mn,a,b],this.grid1D(h)),n.push(g,b),b}function Al(r,n,t,e,a,s,i,u,o){let c=this.uniform([s,i,u],{offset:12,value:o}),l=this.storage(s*i*4),d=this.hasSubgroups&&this.subgroupsOk?"group_norm_subgroup":"group_norm";return this.recordPass(r,d,[c,t,e,a,l],[u,1,1]),n.push(c,l),l}function Pl(r,n,t,e,a){let s=this.storage(a*4);return this.recordPass(r,t,[e,s],this.grid1D(a)),n.push(s),s}function Ul(r,n,t,e,a,s,i,u){let o=this.uniform([s,i],{offset:8,value:u}),c=this.storage(s*i*4);return this.recordPass(r,"layernorm",[o,t,e,a,c],[Math.ceil(s/64),1,1]),n.push(o,c),c}function ql(r,n,t,e,a,s,i,u,o,c,l){let d=this.uniform([s,i,u,o,c,0],{offset:24,value:[l??1/Math.sqrt(o),0]}),f=this.storage(s*i*o*4),p=s*i;return this.attnFlashOk&&o===64&&s>=64&&i<=65535?this.recordPass(r,"attention_flash64",[d,t,e,a,f],[Math.ceil(s/64),i,1]):this.attnFullWgOk&&o<=192&&p<=65535?this.recordPass(r,"attention_full_wg",[d,t,e,a,f],[p,1,1]):this.recordPass(r,"attention_full",[d,t,e,a,f],[Math.ceil(p/64),1,1]),n.push(d,f),f}function Bl(r,n,t,e,a,s,i,u,o){if(i>256)throw new Error(`attention_bias : L = ${i} > 256`);let c=this.uniform([i,u,o]),l=this.storage(i*u*o*4);return this.recordPass(r,"attention_bias",[c,t,e,a,s,l],this.grid1D(i*u)),n.push(c,l),l}function Sl(r,n,t,e,a,s,i){let u=i/2,o=this.uniform([s,u]),c=this.storage(s*i*4);return this.recordPass(r,"rope_ltx",[o,t,e,a,c],this.grid1D(s*u)),n.push(o,c),c}function Fl(r,n,t,e,a,s,i,u){let o=this.uniform([a,s,i,u]),c=this.storage(a*s*4);return this.recordPass(r,"ltx_modulate",[o,t,e,c],this.grid1D(a*s)),n.push(o,c),c}function Ml(r,n,t,e,a,s,i,u){let o=this.uniform([s,i,u]),c=this.storage(s*i*4);return this.recordPass(r,"ltx_gated_add",[o,t,e,a,c],this.grid1D(s*i)),n.push(o,c),c}function Ol(r,n,t,e,a,s,i,u,o,c){let l=i*u*o,d=this.uniform([s,i,u,o,c]),f=this.storage(c*l*4);return this.recordPass(r,"conv3d_igemm_q8",[d,t,e.codes,e.sc,a,f],[Math.ceil(c/128),Math.ceil(l/64),1]),n.push(d,f),f}function Cl(r,n,t,e,a,s,i,u,o){let c=this.uniform([a,s,i,u],{offset:16,value:o}),l=this.storage(a*s*4);return this.recordPass(r,"ltx_norm_act",[c,t,e,l],this.grid1D(s)),n.push(c,l),l}function Rl(r,n,t,e,a,s,i,u,o){let c=a*(2*s-1)*4*i*u,l=this.uniform([a,s,i,u,o,e?1:0]),d=this.storage(c*4);return this.recordPass(r,"ltx_d2s",[l,t,e??t,d],this.grid1D(c)),n.push(l,d),d}function Tl(r,n,t,e,a,s,i){let u=e*a*16*s*i,o=this.uniform([e,a,s,i]),c=this.storage(u*4);return this.recordPass(r,"ltx_unpatchify",[o,t,c],this.grid1D(u)),n.push(o,c),c}function El(r,n,t,e,a,s){let i=this.uniform([e,s?1:0],{offset:8,value:[a,.2]}),u=this.storage(e*4);return this.recordPass(r,"rife_act",[i,t,u],this.grid1D(e)),n.push(i,u),u}function Ll(r,n,t,e,a,s,i){let u=this.uniform([s,i]),o=this.storage(s*i*4);return this.recordPass(r,"rife_resconv",[u,t,e,a,o],this.grid1D(s*i)),n.push(u,o),o}function Dl(r,n,t,e,a,s,i,u,o,c,l,d){let f=(i-1)*l-2*d+c,p=(u-1)*l-2*d+c,m=this.uniformOf(48);this.device.queue.writeBuffer(m,0,new Uint32Array([s,i,u,o,c,l,d,f,p]));let h=this.storage(o*f*p*4);return this.recordPass(r,"conv_transpose2d",[m,t,e,a,h],this.grid1D(o*f*p)),n.push(m,h),h}function Kl(r,n,t,e,a,s){let i=this.uniform([e,a,s]),u=this.storage(e*4*a*s*4);return this.recordPass(r,"pixel_shuffle2",[i,t,u],this.grid1D(e*4*a*s)),n.push(i,u),u}function jl(r,n,t,e,a,s,i,u){let o=this.uniform([e,a,s,i,u],{offset:20,value:[a/i,s/u]}),c=this.storage(e*i*u*4);return this.recordPass(r,"resize_bilinear",[o,t,c],this.grid1D(e*i*u)),n.push(o,c),c}function Wl(r,n,t,e,a,s,i,u){let o=this.uniform([a,s,i,u]),c=this.storage(a*s*i*4);return this.recordPass(r,"warp_bilinear",[o,t,e,c],this.grid1D(a*s*i)),n.push(o,c),c}function $l(r,n,t,e,a,s,i){let u=this.uniform([s,i]),o=this.storage(s*i*4);return this.recordPass(r,"rife_blend",[u,t,e,a,o],this.grid1D(s*i)),n.push(u,o),o}function Hl(r,n,t,e,a,s,i){let u=this.uniform([e,a,s,i]),o=e*(a*i)*(s*i),c=this.storage(o*4);return this.recordPass(r,"upsample_nearest",[u,t,c],this.grid1D(o)),n.push(u,c),c}function Nl(r,n,t,e,a,s,i){let u=this.storage((a+s)*i*4);return r.copyBufferToBuffer(t,0,u,0,a*i*4),r.copyBufferToBuffer(e,0,u,a*i*4,s*i*4),n.push(u),u}function Ql(r,n,t,e,a,s){let i=this.uniform([a,s]),u=this.storage(a*s*4);return this.recordPass(r,"add_channel_bias",[i,t,e,u],this.grid1D(a*s)),n.push(i,u),u}function zl(r,n,t,e,a){let s=this.uniform([e,a]),i=this.storage(e*a*4);return this.recordPass(r,"transpose2d",[s,t,i],this.grid1D(e*a)),n.push(s,i),i}function Il(r,n,t,e,a){let s=this.uniform([e,a]),i=this.storage(e*a*4);return this.recordPass(r,"geglu_split",[s,t,i],this.grid1D(e*a)),n.push(s,i),i}function Vl(r,n,t,e,a,s,i=.5){let u=this.uniform([e,a,s],{offset:12,value:i}),o=s*2,c=a*2,l=this.storage(e*c*o*4);return this.recordPass(r,"upscale2x_enhanced",[u,t,l],[Math.ceil(o/16),Math.ceil(c/16),e]),n.push(u,l),l}function Yl(r,n,t,e,a,s){let i=this.uniform([e,a,s]),u=this.storage(s*e*a*4);return this.recordPass(r,"video_motion_gather",[i,t,u],this.grid1D(s*e*a)),n.push(i,u),u}function Xl(r,n,t,e,a,s,i){let u=this.uniform([a,s,i]),o=this.storage(a*s*i*4);return this.recordPass(r,"video_motion_scatter",[u,t,e,o],this.grid1D(a*s*i)),n.push(u,o),o}function Jl(r,n,t,e,a,s,i){let u=this.uniform([a,s,i]),o=this.storage(i*a*s*4);return this.recordPass(r,"video_add_pe",[u,t,e,o],this.grid1D(i*a*s)),n.push(u,o),o}function Zl(r,n,t,e,a,s,i,u,o){let c=this.uniform([s,i,u,o],{offset:16,value:1/Math.sqrt(o)}),l=this.storage(s*i*u*o*4);return this.recordPass(r,"attn_temporal",[c,t,e,a,l],this.grid1D(s*i*u)),n.push(c,l),l}function ef(){let r=this.device.createCommandEncoder(),n=[],t=e=>{if(e instanceof Float32Array){let a=this.uploadGpu(e);return n.push(a),a}return e};return{conv2d:(e,a,s,i,u,o,c,l,d,f,p)=>a&&a.nib?this.recConv2dDirectQ4(r,n,t(e),a,t(s),i,u,o,c,l,d,f,p):a&&a.codes?this.recConv2dDirectQ8(r,n,t(e),a,t(s),i,u,o,c,l,d,f,p):this.recConv2dDirect(r,n,t(e),t(a),t(s),i,u,o,c,l,d,f,p),groupNorm:(e,a,s,i,u,o,c)=>this.recGroupNorm(r,n,t(e),t(a),t(s),i,u,o,c),silu:(e,a)=>this.recUnary(r,n,"silu",t(e),a),quickGelu:(e,a)=>this.recUnary(r,n,"quick_gelu",t(e),a),gelu:(e,a)=>this.recUnary(r,n,"gelu",t(e),a),relu:(e,a)=>this.recUnary(r,n,"relu",t(e),a),add:(e,a,s)=>this.recBinary(r,n,"add",t(e),t(a),s),geglu:(e,a,s)=>this.recBinary(r,n,"geglu",t(e),t(a),s),matmulT:(e,a,s,i,u)=>this.recMM(r,n,t(e),a instanceof Float32Array?t(a):a,s,i,u,!1),addBias:(e,a,s,i)=>this.recAddBias(r,n,t(e),t(a),s,i),addChannelBias:(e,a,s,i)=>this.recAddChannelBias(r,n,t(e),t(a),s,i),attentionFull:(e,a,s,i,u,o,c,l)=>this.recAttentionFull(r,n,t(e),t(a),t(s),i,u,o,c,l),rope2d:(e,a,s,i,u,o)=>{let c=a instanceof Uint32Array?(()=>{let l=this.uploadGpuRaw(new Uint8Array(a.buffer,a.byteOffset,a.byteLength));return n.push(l),l})():a;return this.recRope2d(r,n,t(e),c,s,i,u,o)},attention:(e,a,s,i,u,o,c,l,d)=>this.recAttention(r,n,t(e),t(a),t(s),i,u,o,c,l,d),upsample:(e,a,s,i,u)=>this.recUpsample(r,n,t(e),a,s,i,u),attentionBias:(e,a,s,i,u,o,c)=>this.recAttentionBias(r,n,t(e),t(a),t(s),t(i),u,o,c),ropeLtx:(e,a,s,i,u)=>this.recRopeLtx(r,n,t(e),t(a),t(s),i,u),ltxModulate:(e,a,s,i,u,o)=>this.recLtxModulate(r,n,t(e),t(a),s,i,u,o),ltxGatedAdd:(e,a,s,i,u,o)=>this.recLtxGatedAdd(r,n,t(e),t(a),t(s),i,u,o),rmsnorm:(e,a,s,i,u)=>this.recRmsnorm(r,n,t(e),t(a),s,i,u),conv3d:(e,a,s,i,u,o,c,l)=>this.recConv3dQ8(r,n,t(e),a,t(s),i,u,o,c,l),ltxNormAct:(e,a,s,i,u,o,c=1e-8)=>this.recLtxNormAct(r,n,t(e),t(a),s,i,u,o,c),ltxD2s:(e,a,s,i,u,o,c)=>this.recLtxD2s(r,n,t(e),a?t(a):null,s,i,u,o,c),ltxUnpatchify:(e,a,s,i,u)=>this.recLtxUnpatchify(r,n,t(e),a,s,i,u),rifeAct:(e,a,s,i)=>this.recRifeAct(r,n,t(e),a,s,i),rifeResconv:(e,a,s,i,u)=>this.recRifeResconv(r,n,t(e),t(a),t(s),i,u),convTranspose2d:(e,a,s,i,u,o,c,l,d,f)=>this.recConvTranspose2d(r,n,t(e),t(a),t(s),i,u,o,c,l,d,f),pixelShuffle2:(e,a,s,i)=>this.recPixelShuffle2(r,n,t(e),a,s,i),resizeBilinear:(e,a,s,i,u,o)=>this.recResizeBilinear(r,n,t(e),a,s,i,u,o),warp:(e,a,s,i,u,o)=>this.recWarp(r,n,t(e),t(a),s,i,u,o),rifeBlend:(e,a,s,i,u)=>this.recRifeBlend(r,n,t(e),t(a),t(s),i,u),upscale2x:(e,a,s,i,u=.5)=>this.recUpscale2x(r,n,t(e),a,s,i,u),layernorm:(e,a,s,i,u,o)=>this.recLayernorm(r,n,t(e),t(a),t(s),i,u,o),concat:(e,a,s,i,u)=>this.recConcat(r,n,t(e),t(a),s,i,u),transpose:(e,a,s)=>this.recTranspose(r,n,t(e),a,s),gegluSplit:(e,a,s)=>this.recGegluSplit(r,n,t(e),a,s),videoGather:(e,a,s,i)=>this.recVideoGather(r,n,t(e),a,s,i),videoScatter:(e,a,s,i,u)=>this.recVideoScatter(r,n,t(e),t(a),s,i,u),videoAddPe:(e,a,s,i,u)=>this.recVideoAddPe(r,n,t(e),t(a),s,i,u),attnTemporal:(e,a,s,i,u,o,c)=>this.recAttnTemporal(r,n,t(e),t(a),t(s),i,u,o,c),alloc:e=>{let a=this.storage(e);return n.push(a),a},copy:(e,a,s,i,u)=>{r.copyBufferToBuffer(s,i,e,a,u)},finish:async(e,a)=>{this.device.queue.submit([r.finish()]);let s=await this.readBack(e,a*4);return this.release(n),s},finishKeep:e=>{this.device.queue.submit([r.finish()]);let a=n.indexOf(e);return a>=0&&n.splice(a,1),this.release(n),e},finishKeepMany:e=>{this.device.queue.submit([r.finish()]);for(let a of e){let s=n.indexOf(a);s>=0&&n.splice(s,1)}return this.release(n),e}}}var Hi=V(()=>{"use strict";Gt()});var Ae,le,Ve=V(()=>{"use strict";La();ir();Yr();ja();Wa();st();Ha();Se();Gt();Li();Di();Ki();ji();Wi();$i();Hi();Ae=class Ae{constructor(){this.device=null;this.modules={};this.pipelines={};this.maxStorageBufferBindingSize=0;this.hasF16=!1;this.adapterInfo=null;this.busy=null;this.validationFailure=null;this.lost=!1;this.onLost=null;this.attnDecodeOk=!0;this.attnPrefillOk=!0;this.attnFullWgOk=!0;this.attnFlashOk=!0;this.mropeOk=!0;this.rwkvWkv7Ok=!0;this.lfm2ShortConvOk=!0;this.qwen35SsmOk=!0;this.fwhtOk=!0;this.hadamardOk=!0;this.gemma4Ok=!0;this.sparkOk=!0;this.lfm3Ok=!0;this.lfm2GraphOk=!0;this.dsparkOk=!0;this.moeOk=!0;this.moeGemmOk=!0;this.k2hOk=!0;this.attnWideOk=!0;this.attnSplitOk=!0;this.kqOk=!0;this.pq2NativeOk=!0;this.pq2HeadOk=!0;this.pq2GemmOk=!0;this.pq2Gemm2Ok=!0;this.pq2Vec2Ok=!0;this.pq2RtOk=!0;this.pq2Rt2Ok=!0;this.bgCacheOk=!0;this.onePassOk=!0;this.chunkSubmitOk=!0;this.rifeOk=!0;this.ltxOk=!0;this.gemvMOk=!0;this.gemvRtOk=!0;this.gemvRt1Ok=!0;this.lfm2ResidentOk=!0;this.lfm2BatchOk=!0;this.swaOk=!0;this.rwkvResidentOk=!0;this.videoOk=!0;this.videoResidentOk=!0;this.f16SharedOk=!0;this.qSharedOk=!0;this.qShared2Ok=!0;this.gemvOk=!0;this.rmsVecOk=!0;this.convS2Ok=!0;this.hasSubgroups=!1;this.subgroupsOk=!0;this.topKParOk=!0;this.dequantQ3kOk=!0;this.dequantQ41Ok=!0;this.dequantQ50Ok=!0;this.dequantGpuOff=new Set;this.dequantPq2Ok=!0;this.profiler=null;this.bgLayouts=new Map;this.bgCache=new Map;this.bufIds=new WeakMap;this.nextBufId=1;this.openPass=new WeakMap;this.bufferPool=new Map;this.poolSize=new WeakMap;this.pooled=new WeakSet;this.uniformPool=new Map;this.uniformSize=new WeakMap;this.convTiledOk=!0;this.convTiledQOk=!0;this.convGemmOk=!0;this.gpuMem={live:0,peak:0,buffers:0,instrumented:!1};this.kqScratch=null;this.dummySnap=null;this.kvGpu=new Map;this.topKOk=!0;this.kvSession="";this.kvQuant=!1;this.kvStore=new Map;this.kvCtxId="";this.lfm2KvGpu=new Map;this.lfm2ConvGpu=new Map;this.lfm2Session="";this.rwkvStateGpu=new Map;this.rwkvVFirst=null;this.rwkvSession="";this.familyPending={}}busyMeter(){if(!this.busy&&this.device&&!this.lost){try{if(z("gpumeter")==="0")return null}catch{}this.busy=new or(this.device.queue)}return this.busy}async init(){let n=navigator.gpu;if(!n)return!1;let t=await n.requestAdapter();if(!t)return!1;let e=t.limits,a={maxStorageBufferBindingSize:e.maxStorageBufferBindingSize,maxBufferSize:e.maxBufferSize},s=[];try{t.features?.has("shader-f16")&&s.push("shader-f16")}catch{}try{t.features?.has("subgroups")&&s.push("subgroups")}catch{}try{Ae.profileOn&&t.features?.has("timestamp-query")&&s.push("timestamp-query")}catch{}try{this.device=await t.requestDevice({requiredLimits:a,requiredFeatures:s})}catch{try{this.device=await t.requestDevice({requiredLimits:a})}catch{this.device=await t.requestDevice()}}this.instrumentMemory();try{let i=t.info;i&&(this.adapterInfo={vendor:i.vendor||"",architecture:i.architecture||"",description:i.description||"",subgroupMinSize:i.subgroupMinSize,subgroupMaxSize:i.subgroupMaxSize})}catch{}Ae.encStatOn&&Ka(this.device),this.maxStorageBufferBindingSize=this.device.limits?.maxStorageBufferBindingSize??134217728,this.hasF16=!!this.device.features?.has?.("shader-f16"),this.hasSubgroups=!!this.device.features?.has?.("subgroups"),Ae.profileOn&&(this.device.features?.has?.("timestamp-query")?(this.profiler=new sr(this.device),console.info("[webgpu] profilage par passe ACTIF (?gpuprofile=1) : __gpuProfile() pour le rapport")):console.warn("[webgpu] ?gpuprofile=1 demand\xE9 mais la feature timestamp-query est ABSENTE de cet adapter : aucune mesure ne sera prise."));try{z("attndecode")==="0"&&(this.attnDecodeOk=!1,console.warn("[webgpu] attention d\xE9codage COUP\xC9E par ?attndecode=0 : kernels classiques")),z("attnfullwg")==="0"&&(this.attnFullWgOk=!1,console.warn("[webgpu] attention_full workgroup COUP\xC9E par ?attnfullwg=0 : kernel classique")),z("attnprefill")==="0"&&(this.attnPrefillOk=!1,console.warn("[webgpu] attention prefill tuil\xE9e COUP\xC9E par ?attnprefill=0 : kernel classique")),z("rmsvec")==="0"&&(this.rmsVecOk=!1,console.warn("[webgpu] RMSNorm parall\xE8le COUP\xC9E par ?rmsvec=0 : kernel une-ligne-par-thread")),z("topkpar")==="0"&&(this.topKParOk=!1,console.warn("[webgpu] top-K parall\xE8le COUP\xC9E par ?topkpar=0 : s\xE9lection finale sur un seul thread")),z("rwkv")==="0"&&(this.rwkvWkv7Ok=!1,console.warn("[webgpu] kernel RWKV-7 WKV COUP\xC9 par ?rwkv=0")),z("lfm2")==="0"&&(this.lfm2ShortConvOk=!1,console.warn("[webgpu] kernel shortconv LFM2 COUP\xC9 par ?lfm2=0")),z("lfm3")==="0"&&(this.lfm3Ok=!1,console.warn("[webgpu] chemin LFM3 COUP\xC9 par ?lfm3=0 : un mod\xE8le lfm3 refusera de charger")),z("gemvrt")==="0"&&(this.gemvRtOk=!1,console.warn("[webgpu] GEMV tuil\xE9 (m = 2 \xE0 16) COUP\xC9 par ?gemvrt=0 : GEMV 4 colonnes / prefill")),z("gemvrt1")==="0"&&(this.gemvRt1Ok=!1,console.warn("[webgpu] GEMV tuil\xE9 du d\xE9codage COUP\xC9 par ?gemvrt1=0 : matmul_t_*_vec")),z("dspark")==="0"&&(this.dsparkOk=!1,console.warn("[webgpu] drafter DSpark COUP\xC9 par ?dspark=0 : d\xE9codage jeton par jeton")),z("lfm2gguf")==="0"&&(this.lfm2GraphOk=!1,console.warn("[webgpu] chemin LFM2 GGUF COUP\xC9 par ?lfm2gguf=0 : un GGUF lfm2 refusera de charger")),z("lfm2resident")==="0"&&(this.lfm2ResidentOk=!1,console.warn("[webgpu] LFM2 r\xE9sident COUP\xC9 par ?lfm2resident=0 : forwardToken JS+readback")),z("lfm2batch")==="0"&&(this.lfm2BatchOk=!1,console.warn("[webgpu] prefill LFM2 batch\xE9 COUP\xC9 par ?lfm2batch=0 : token par token")),z("convs2")==="0"&&(this.convS2Ok=!1,console.warn("[webgpu] conv2d 3\xD73 stride-2 tuil\xE9 COUP\xC9 par ?convs2=0 : repli sur direct")),z("subgroups")==="0"&&(this.subgroupsOk=!1,console.warn("[webgpu] subgroups COUP\xC9 par ?subgroups=0 : repli sur shared memory")),z("swa")==="0"&&(this.swaOk=!1,console.warn("[webgpu] fen\xEAtre glissante COUP\xC9E par ?swa=0 : attention causale pleine sur toutes les couches")),z("rwkvresident")==="0"&&(this.rwkvResidentOk=!1,console.warn("[webgpu] RWKV r\xE9sident COUP\xC9 par ?rwkvresident=0 : forwardToken JS+readback")),z("video")==="0"&&(this.videoOk=!1,console.warn("[webgpu] chemin vid\xE9o (module motion) COUP\xC9 par ?video=0")),z("qwen35ssm")==="0"&&(this.qwen35SsmOk=!1,console.warn("[webgpu] kernel Qwen 3.5 SSM COUP\xC9 par ?qwen35ssm=0")),z("attnflash")==="0"&&(this.attnFlashOk=!1,console.warn("[webgpu] attention tuil\xE9e flash COUP\xC9E par ?attnflash=0 : attention_full_wg (K/V relus par jeton)")),z("attnsplit")==="0"&&(this.attnSplitOk=!1,console.warn("[webgpu] attention de d\xE9codage d\xE9coup\xE9e (split-K) COUP\xC9E par ?attnsplit=0 : un workgroup par t\xEAte")),z("attnwide")==="0"&&(this.attnWideOk=!1,console.warn("[webgpu] attention large COUP\xC9E par ?attnwide=0 : t\xEAtes > 128 sur le kernel un-thread-par-t\xEAte")),z("gemvm")==="0"&&(this.gemvMOk=!1,console.warn("[webgpu] GEMV multi-lignes COUP\xC9 par ?gemvm=0 : kernels de prefill d\xE8s m \u2265 2")),z("kq")==="0"&&(this.kqOk=!1,console.warn("[webgpu] poids K-quant natifs COUP\xC9S par ?kq=0 : requantification int8")),z("ltx")==="0"&&(this.ltxOk=!1,console.warn("[webgpu] briques du d\xE9codeur LTX COUP\xC9ES par ?ltx=0")),z("rife")==="0"&&(this.rifeOk=!1,console.warn("[webgpu] interpolation RIFE COUP\xC9E par ?rife=0 : clips sans images interm\xE9diaires")),z("pq2native")==="0"&&(this.pq2NativeOk=!1,console.warn("[webgpu] poids PQ2_0 natifs COUP\xC9S par ?pq2native=0 : requantification int8")),z("fwht")==="0"&&(this.fwhtOk=!1,console.warn("[webgpu] FWHT COUP\xC9E par ?fwht=0 : rotation de Hadamard par le kernel na\xEFf")),z("pq2gemm")==="0"&&(this.pq2GemmOk=!1,console.warn("[webgpu] GEMM PQ2_0 tuil\xE9 COUP\xC9 par ?pq2gemm=0 : prefill par requantification int8")),z("pq2gemm2")==="0"&&(this.pq2Gemm2Ok=!1,console.warn("[webgpu] GEMM PQ2_0 v2 COUP\xC9 par ?pq2gemm2=0 : tuile 32\xD764 au prefill")),z("pq2rt")==="0"&&(this.pq2RtOk=!1,console.warn("[webgpu] GEMV PQ2_0 tuil\xE9 COUP\xC9 par ?pq2rt=0 : d\xE9codage par matmul_t_pq2_vec")),z("pq2rt2")==="0"&&(this.pq2Rt2Ok=!1,console.warn("[webgpu] GEMV PQ2_0 tuil\xE9 \xE0 deux lignes COUP\xC9 par ?pq2rt2=0 : v\xE9rification MTP par matmul_t_pq2_vec2")),z("pq2vec2")==="0"&&(this.pq2Vec2Ok=!1,console.warn("[webgpu] GEMV PQ2_0 \xE0 deux lignes COUP\xC9 par ?pq2vec2=0 : m = 2 par le GEMM tuil\xE9")),z("bgcache")==="0"&&(this.bgCacheOk=!1,console.warn("[webgpu] cache de bind groups COUP\xC9 par ?bgcache=0 : un bind group neuf par passe")),(z("chunksubmit")==="0"||z("splitsubmit")==="0")&&(this.chunkSubmitOk=!1,console.warn("[webgpu] soumission fractionn\xE9e COUP\xC9E par ?chunksubmit=0 (ou ?splitsubmit=0) : une soumission par forward")),z("onepass")==="0"&&(this.onePassOk=!1,console.warn("[webgpu] passe partag\xE9e COUP\xC9E par ?onepass=0 : une passe de calcul par dispatch")),z("pq2head")==="0"&&(this.pq2HeadOk=!1,console.warn("[webgpu] t\xEAte PQ2_0 native COUP\xC9E par ?pq2head=0 : t\xEAte requantifi\xE9e en int8")),z("gemma4")==="0"&&(this.gemma4Ok=!1,console.warn("[webgpu] chemin Gemma 4 COUP\xC9 par ?gemma4=0 : un mod\xE8le gemma4 refusera de charger")),z("moe")==="0"&&(this.moeOk=!1,console.warn("[webgpu] chemin MoE COUP\xC9 par ?moe=0 : un mod\xE8le \xE0 experts refusera de charger")),z("moegemm")==="0"&&(this.moeGemmOk=!1,console.warn("[webgpu] GEMM MoE group\xE9 COUP\xC9 par ?moegemm=0 : prefill MoE par GEMV par case")),z("k2h")==="0"&&(this.k2hOk=!1,console.warn("[webgpu] chemin K2-Horizon COUP\xC9 par ?k2h=0 : un mod\xE8le k2-horizon refusera de charger")),z("spark")==="0"&&(this.sparkOk=!1,console.warn("[webgpu] chemin Spark-X2.5 COUP\xC9 par ?spark=0 : un mod\xE8le spark2_5 refusera de charger")),z("f16shared")==="0"&&(this.f16SharedOk=!1,console.warn("[webgpu] GEMM f16 tuil\xE9 COUP\xC9 par ?f16shared=0 : matmul_t_f16w pour tous les m")),z("gemv")==="0"&&(this.gemvOk=!1,console.warn("[webgpu] GEMV de d\xE9codage COUP\xC9 par ?gemv=0 : kernels par lignes")),z("qshared")==="0"&&(this.qSharedOk=!1,console.warn("[webgpu] GEMM q8/q4 tuil\xE9s COUP\xC9S par ?qshared=0 : kernels 4 lignes/invocation")),z("qshared2")==="0"&&(this.qShared2Ok=!1,console.warn("[webgpu] GEMM q8/q4 v2 (bloc 4\xD78 vec4) COUP\xC9S par ?qshared2=0 : tuile 32\xD764 v1")),z("convtq")==="0"&&(this.convTiledQOk=!1,console.warn("[webgpu] conv 3\xD73 tuil\xE9 q8/q4 COUP\xC9 par ?convtq=0 : conv2d_direct_q8/q4 (plus lent, m\xEAme r\xE9sultat)")),z("videoresident")==="0"&&(this.videoResidentOk=!1,console.warn("[webgpu] motion r\xE9sident COUP\xC9 par ?videoresident=0 : chemin JS+readback")),z("dequantq3k")==="0"&&(this.dequantQ3kOk=!1,console.warn("[webgpu] d\xE9quantification GPU Q3_K COUP\xC9E par ?dequantq3k=0 : repli CPU")),z("dequantq50")==="0"&&(this.dequantQ50Ok=!1,console.warn("[webgpu] d\xE9quantification GPU Q5_0 COUP\xC9E par ?dequantq50=0 : repli CPU"));for(let i of(z("dequantcpu")||"").split(",").map(u=>u.trim()).filter(Boolean))this.dequantGpuOff.add(i),console.warn(`[webgpu] d\xE9quantification GPU ${i} COUP\xC9E par ?dequantcpu : repli CPU`);z("dequantq41")==="0"&&(this.dequantQ41Ok=!1,console.warn("[webgpu] d\xE9quantification GPU Q4_1 COUP\xC9E par ?dequantq41=0 : repli CPU")),z("convgemm")==="0"&&(this.convGemmOk=!1,console.warn("[webgpu] convolution q8 en GEMM implicite COUP\xC9E par ?convgemm=0 : kernels tuil\xE9s par forme")),z("dequantpq2")==="0"&&(this.dequantPq2Ok=!1,console.warn("[webgpu] d\xE9quantification GPU PQ2_0 COUP\xC9E par ?dequantpq2=0 : repli CPU"))}catch{}this.device.lost?.then?.(i=>{this.lost=!0,console.warn("[webgpu] device GPU perdu :",i?.reason||"unknown",i?.message||""),this.onLost?.(i)});for(let[i,u]of Object.entries(We))!this.hasSubgroups&&/^\s*enable subgroups;/m.test(u)||(this.modules[i]=this.device.createShaderModule({code:u}));return this.hasF16&&(this.modules.matmul_t_f16w=this.device.createShaderModule({code:Qr})),!0}buf(n,t){let e=this.device.createBuffer({size:n.byteLength,usage:t});return this.device.queue.writeBuffer(e,0,n),e}bufU32(n,t){let e=this.device.createBuffer({size:n.byteLength,usage:t});return this.device.queue.writeBuffer(e,0,n),e}async readBack(n,t){let e=globalThis,a=this.device.createBuffer({size:t,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ}),s=this.device.createCommandEncoder();s.copyBufferToBuffer(n,0,a,0,t),this.device.queue.submit([s.finish()]),await a.mapAsync(e.GPUMapMode.READ);let i=new Float32Array(a.getMappedRange().slice(0));return a.unmap(),a.destroy(),i}async readBackBytes(n,t){let e=globalThis,a=Math.ceil(t/4)*4,s=this.device.createBuffer({size:a,usage:e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.MAP_READ}),i=this.device.createCommandEncoder();i.copyBufferToBuffer(n,0,s,0,a),this.device.queue.submit([i.finish()]),await s.mapAsync(e.GPUMapMode.READ);let u=new Uint8Array(s.getMappedRange().slice(0,t));return s.unmap(),s.destroy(),u}async quantizeToBytes(n,t,e,a,s){let i=e/32,u=a==="q8"?new Uint8Array(e+i*2):new Uint8Array(e/2+i*4),o=Ae.BLOCK_ELEMS[n]??1,c=e/o,l=t.byteLength/c,d=(h,g)=>g===0?h:d(g,h%g),f=o*32/d(o,32),p=Math.floor(this.maxStorageBufferBindingSize*.9/4),m=s??p;m=Math.max(f,Math.floor(m/f)*f);for(let h=0;h<e;h+=m){let g=Math.min(m,e-h),b=t.slice(h/o*l,(h+g)/o*l),v=this.dequantizeToGpu(n,b,g);try{if(a==="q8"){let{codes:w,sc:y}=this.f32ToQ8Gpu(v,g),_=await this.readBackBytes(w,g),G=await this.readBackBytes(y,g/32*2);w.destroy?.(),y.destroy?.(),u.set(_,h),u.set(G,e+h/32*2)}else{let{nib:w,sc:y,mn:_}=this.f32ToQ4Gpu(v,g),G=await this.readBackBytes(w,g/2),x=await this.readBackBytes(y,g/32*2),k=await this.readBackBytes(_,g/32*2);w.destroy?.(),y.destroy?.(),_.destroy?.(),u.set(G,h/2),u.set(x,e/2+h/32*2),u.set(k,e/2+i*2+h/32*2)}}finally{v.destroy?.()}}return u}pipeline(n){let t=this.pipelines[n];if(!t){if(!this.modules[n]){let e=fa(n);e&&(this.modules[n]=this.device.createShaderModule({code:e}))}t=this.device.createComputePipeline({layout:"auto",compute:{module:this.modules[n],entryPoint:"main"}}),this.pipelines[n]=t}return t}grid1D(n){let t=Math.ceil(n/64);if(t<=Ae.MAX_WG_DIM)return[t,1,1];let e=Ae.MAX_WG_DIM;return[e,Math.ceil(t/e),1]}recordPass(n,t,e,a){let s=this.pipeline(t),i=this.bgCacheOk?this.cachedBindGroup(t,s,e):this.device.createBindGroup({layout:s.getBindGroupLayout(0),entries:e.map((c,l)=>({binding:l,resource:{buffer:c}}))}),u=this.profiler?.slot(t);if(this.onePassOk&&!u){let c=this.passOf(n);c.setPipeline(s),c.setBindGroup(0,i),c.dispatchWorkgroups(...a);return}let o=n.beginComputePass(u?{timestampWrites:u}:void 0);o.setPipeline(s),o.setBindGroup(0,i),o.dispatchWorkgroups(...a),o.end()}cachedBindGroup(n,t,e){let a=n;for(let u of e){let o=this.bufIds.get(u);o===void 0&&(o=this.nextBufId++,this.bufIds.set(u,o)),a+=","+o}let s=this.bgCache.get(a);if(s)return s;let i=this.bgLayouts.get(n);return i||(i=t.getBindGroupLayout(0),this.bgLayouts.set(n,i)),s=this.device.createBindGroup({layout:i,entries:e.map((u,o)=>({binding:o,resource:{buffer:u}}))}),this.bgCache.size>=8192&&this.bgCache.clear(),this.bgCache.set(a,s),s}clearBindGroupCache(){this.bgCache.clear()}encoder(){return this.chunkSubmitOk?new Lt(this.device):this.device.createCommandEncoder()}flushAt(n,t,e){if(!(n instanceof Lt))return;let a=t+1;a>=e||(a&a-1)!==0||n.submitPart()}passOf(n){let t=this.openPass.get(n);if(t)return t;if(!n.__brimPassWrapped){n.__brimPassWrapped=!0;let e=()=>{let a=this.openPass.get(n);a&&(this.openPass.delete(n),a.end())};for(let a of["copyBufferToBuffer","copyBufferToTexture","copyTextureToBuffer","copyTextureToTexture","clearBuffer","beginComputePass","beginRenderPass","resolveQuerySet","writeTimestamp","insertDebugMarker","pushDebugGroup","popDebugGroup","finish"]){let s=n[a];typeof s=="function"&&(n[a]=(...i)=>(e(),s.apply(n,i)))}}return t=n.beginComputePass(),this.openPass.set(n,t),t}dispatch(n,t,e){let a=this.device.createCommandEncoder();this.recordPass(a,n,t,e),this.device.queue.submit([a.finish()])}async run(n,t,e,a,s){return this.dispatch(n,t,e),this.readBack(a,s)}isF32(n){return n instanceof Float32Array}matmulTPlan(n,t,e,a){return a&&this.hasF16?this.f16SharedOk&&n>=32&&t%4===0?{shader:"matmul_t_f16w_shared",grid:[Math.ceil(e/64),Math.ceil(n/32),1]}:{shader:"matmul_t_f16w",grid:[Math.ceil(n/8),Math.ceil(e/8),1]}:{shader:t%4===0?"matmul_t_vec4":"matmul_t",grid:[Math.ceil(n/8),Math.ceil(e/8),1]}}storage(n){let t=this.bufferPool.get(n);if(t&&t.length){let a=t.pop();return this.pooled.delete(a),a}let e=this.device.createBuffer({size:n,usage:Ae.STORAGE_USAGE});return this.poolSize.set(e,n),e}release(n){for(let t=n.length-1;t>=0;t--){let e=n[t];if(!e)continue;let a=this.poolSize.get(e);if(a!==void 0){if(this.pooled.has(e))continue;this.pooled.add(e);let i=this.bufferPool.get(a);i||(i=[],this.bufferPool.set(a,i)),i.push(e);continue}let s=this.uniformSize.get(e);if(s!==void 0){if(this.pooled.has(e))continue;this.pooled.add(e);let i=this.uniformPool.get(s);i||(i=[],this.uniformPool.set(s,i)),i.push(e);continue}e.destroy?.()}}recycleStorage(n){this.release(n.filter(t=>t&&this.poolSize.has(t)))}uploadGpu(n){return n instanceof Float32Array?this.buf(n,Ae.STORAGE_USAGE):this.f16ToF32Gpu(n.f16,n.n)}uniformOf(n){let t=globalThis,e=this.uniformPool.get(n);if(e&&e.length){let s=e.pop();return this.pooled.delete(s),s}let a=this.device.createBuffer({size:n,usage:t.GPUBufferUsage.UNIFORM|t.GPUBufferUsage.COPY_DST});return this.uniformSize.set(a,n),a}uniform(n,t){let e=this.uniformOf(32);if(!t)return this.device.queue.writeBuffer(e,0,new Uint32Array(n)),e;let a=Array.isArray(t.value)?t.value:[t.value],s=Math.max(n.length,t.offset/4+a.length),i=new Uint32Array(s);return i.set(n),new Float32Array(i.buffer,t.offset,a.length).set(a),this.device.queue.writeBuffer(e,0,i),e}attnUniform(n,t,e,a,s,i,u,o,c){let l=this.uniformOf(48);return this.device.queue.writeBuffer(l,0,new Uint32Array([n,t,e,a,s,i])),this.device.queue.writeBuffer(l,24,new Float32Array([u,o])),this.device.queue.writeBuffer(l,32,new Uint32Array([c])),l}readGpu(n,t){return this.readBack(n,t*4)}trimPool(n=64<<20){let t=[...this.bufferPool.keys()].sort((a,s)=>s-a),e=0;for(let a of this.bufferPool.values())for(let s of a)e+=this.poolSize.get(s)??0;for(let a of t){let s=this.bufferPool.get(a);for(;s.length&&e>n;){let i=s.pop();this.pooled.delete(i),this.poolSize.delete(i),i.destroy?.(),e-=a}}}releaseGpu(n){this.release(n)}waitGpu(){return this.device.queue.onSubmittedWorkDone()}async settleGpu(){this.device.queue.submit([]),await this.device.queue.onSubmittedWorkDone(),await new Promise(n=>setTimeout(n,0))}async benchMatmul(n,t,e,a,s,i={}){let{iters:u=10,shared:o=!0,shared2:c=!0,wF16:l=!1}=i,d=this.f16SharedOk,f=this.qSharedOk,p=this.qShared2Ok;this.f16SharedOk=o,this.qSharedOk=o,this.qShared2Ok=o&&c;let m=this.uploadGpu(n),h=[],g=this.device.createCommandEncoder();this.recMM(g,h,m,t,e,a,s,l),this.device.queue.submit([g.finish()]),await this.device.queue.onSubmittedWorkDone();let b=this.device.createCommandEncoder();for(let y=0;y<u;y++)this.recMM(b,h,m,t,e,a,s,l);let v=performance.now();this.device.queue.submit([b.finish()]),await this.device.queue.onSubmittedWorkDone();let w=(performance.now()-v)/u;return this.release(h),m.destroy?.(),this.f16SharedOk=d,this.qSharedOk=f,this.qShared2Ok=p,w}destroy(){try{this.profiler?.destroy()}catch{}this.profiler=null;try{this.device?.destroy?.()}catch{}this.bufferPool.clear(),this.uniformPool.clear()}async validateResidentOps(){let n=globalThis,t=P=>Float32Array.from({length:P},()=>(Math.random()*2-1)*.5),e=(P,B,F=.005)=>P.length===B.length&&P.every((q,S)=>Math.abs(q-B[S])<=F*(1+Math.abs(B[S]))),a=4,s=4,i=4,u=4,o=2,c=1e-5,l=u*s*i,d=t(a*s*i),f=t(u*a*9),p=t(u),m=t(u),h=t(u),g=await this.silu(await this.groupNorm(await this.conv2dDirect(d,f,p,a,s,i,u,3,3,1,1),m,h,u,s*i,o,c)),b=[],v=this.device.createCommandEncoder(),w=this.uploadGpu(d),y=this.uploadGpu(f),_=this.uploadGpu(p),G=this.uploadGpu(m),x=this.uploadGpu(h);b.push(w,y,_,G,x);let k=this.recConv2dDirect(v,b,w,y,_,a,s,i,u,3,3,1,1);k=this.recGroupNorm(v,b,k,G,x,u,s*i,o,c),k=this.recUnary(v,b,"silu",k,l);let A=this.device.createBuffer({size:l*4,usage:n.GPUBufferUsage.COPY_DST|n.GPUBufferUsage.MAP_READ});v.copyBufferToBuffer(k,0,A,0,l*4),this.device.queue.submit([v.finish()]),await A.mapAsync(n.GPUMapMode.READ);let U=new Float32Array(A.getMappedRange().slice(0));return A.unmap(),A.destroy(),this.release(b),e(U,g)?null:"resident_ops"}instrumentMemory(){let n=this.device,t=this.gpuMem;try{let e=n.createBuffer.bind(n);n.createBuffer=a=>{let s=e(a),i=Number(a?.size)||0;t.live+=i,t.buffers++,t.live>t.peak&&(t.peak=t.live);try{let u=s.destroy.bind(s),o=!1;s.destroy=()=>(o||(o=!0,t.live-=i,t.buffers--),u())}catch{}return s},t.instrumented=!0}catch{}}resetGpuMemPeak(){this.gpuMem.peak=this.gpuMem.live}async selfValidate(){return Ri(this)}async ensureFamily(n){await this.familyPending[n]?.()}async ensureFamiliesFor(n,t={}){t.moe&&await this.ensureFamily("moe"),(t.hadamard||Object.values(n).some(e=>e.type==="PQ2_0"))&&await this.ensureFamily("pq2")}async validateVideoResident(){return Ti(this)}async validateDiffusion(){return Ei(this)}};Ae.timingOn=(()=>{try{return z("timing")==="1"}catch{return!1}})(),Ae.profileOn=(()=>{try{return z("gpuprofile")==="1"}catch{return!1}})(),Ae.encStatOn=(()=>{try{return z("encstat")==="1"}catch{return!1}})(),Ae.MAX_WG_DIM=65535,Ae.BLOCK_ELEMS={Q4_K:256,Q5_K:256,Q6_K:256,Q8_0:32,Q5_0:32,Q4_0:32,Q3_K:256,Q4_1:32,PQ2_0:128,F32:1,F16:1},Ae.DEQUANT_SHADER={Q4_K:"dequant_q4k",Q8_0:"dequant_q8_0",Q5_0:"dequant_q5_0",Q6_K:"dequant_q6k",Q4_0:"dequant_q4_0",Q5_K:"dequant_q5k",Q3_K:"dequant_q3k",Q4_1:"dequant_q4_1",PQ2_0:"dequant_pq2_0"},Ae.STORAGE_USAGE=140;le=Ae;for(let r of[cn,fn,dn,pn,mn,hn])for(let[n,t]of Object.entries(r))Object.defineProperty(le.prototype,n,{value:t,writable:!0,configurable:!0})});var ye,Ye=V(()=>{"use strict";ye=class extends Error{constructor(n,t){super(n),this.name="GateError",this.fr=t}}});function Ni(r,n){let t=new DataView(r.buffer,r.byteOffset,r.byteLength),e=new Float32Array(n);for(let a=0;a<n;a++)e[a]=xe(t.getUint16(a*2,!0));return e}function Qi(r,n){let t=new DataView(r.buffer,r.byteOffset,r.byteLength),e=new Float32Array(n);for(let a=0;a<n;a++)e[a]=t.getFloat32(a*4,!0);return e}function $t(r,n,t,e){let a=0;for(let u=0;u<t;u++)a+=r[u]*r[u];let s=1/Math.sqrt(a/t+e),i=new Float32Array(t);for(let u=0;u<t;u++)i[u]=r[u]*s*n[u];return i}var tf,lt,dr,zi=V(()=>{"use strict";ut();Pt();ct();At();Ye();tf=r=>r/(1+Math.exp(-r)),lt=class lt{constructor(n,t,e){this.engine=n;this.manifest=t;this.raw=e;this.w=new Map;this.g=new Map;this.pos=0;this.rLayers=[];this.tokNormGpu=null;this.normBufs=[];this.ffn=0;this.residentLock=Promise.resolve()}isBigProj(n){return/\.(shortconv\.(in_proj|out_proj)|attn_(q|k|v|output)|ffn_(gate|up|down))\.weight$/.test(n)}async load(n){if(!this.engine.lfm2ShortConvOk)throw new ye("The LFM2 shortconv kernel failed its self-check on this GPU: lfm2 architecture refused.","kernel shortconv LFM2 invalid\xE9 sur ce GPU (selfValidate) : archi lfm2 refus\xE9e.");let t=this.manifest.arch;if(this.D=t.d,this.NH=t.nHeads,this.NKV=t.nKvHeads,this.HD=t.headDim,this.NL=t.blockCount,this.vocab=t.vocab,this.EPS=t.rmsEps,this.THETA=t.ropeTheta,!t.lfm2)throw new Error("manifest sans profil lfm2");this.LC=t.lfm2.lCache,this.convLayer=t.lfm2.kvHeadsPerLayer.map(e=>e===0),this.tok=n,this.stops=new Set(this.manifest.chat?.stopTokenIds?.length?this.manifest.chat.stopTokenIds:[7]);for(let[e,a]of Object.entries(this.manifest.tensors)){if(e==="token_embd.weight"){if(this.embedBytes=await this.raw(e),this.embedDtype=a.dtype,a.dtype==="q4"){let i=Fe(this.embedBytes,a.nElems);this.g.set("head",{kind:"q4",nib:this.engine.uploadGpuRaw(i.nibbles),sc:this.up(i.scales),mn:this.up(i.mins),IN:this.D,OUT:this.vocab})}else if(a.dtype==="q8"){let i=Ce(this.embedBytes,a.nElems);this.g.set("head",{kind:"q8",codes:this.upI8(i.codes),sc:this.up(i.scales),IN:this.D,OUT:this.vocab})}else if(a.dtype==="q3")throw new Error("LFM2 : t\xEAte li\xE9e en q3 non support\xE9e (le convertisseur garde un plancher q4)");continue}let s=await this.raw(e);if(this.isBigProj(e)&&(a.dtype==="q3"||a.dtype==="q4"||a.dtype==="q8")){let i=a.shape[0],u=a.nElems/i;if(a.dtype==="q8"){let o=Ce(s,a.nElems);this.g.set(e,{kind:"q8",codes:this.upI8(o.codes),sc:this.up(o.scales),IN:i,OUT:u})}else if(a.dtype==="q3"){let o=Ee(s,a.nElems);this.g.set(e,{kind:"q3",q3:!0,lo:this.up32(o.lo),hi:this.up32(o.hi),sc:this.up(o.scales),mn:this.up(o.mins),IN:i,OUT:u})}else{let o=Fe(s,a.nElems);this.g.set(e,{kind:"q4",nib:this.engine.uploadGpuRaw(o.nibbles),sc:this.up(o.scales),mn:this.up(o.mins),IN:i,OUT:u})}}else this.w.set(e,this.decodePetit(e,s,a))}this.buildResidentLayers(),this.reset()}buildResidentLayers(){let n=t=>{let e=this.engine.uploadGpu(this.w.get(t));return this.normBufs.push(e),e};this.tokNormGpu=n("token_embd_norm.weight"),this.ffn=this.g.get("blk.0.ffn_gate.weight")?.OUT??0,this.rLayers=[];for(let t=0;t<this.NL;t++){let e=`blk.${t}.`,a={attnNorm:n(e+"attn_norm.weight"),ffnNorm:n(e+"ffn_norm.weight"),wgate:this.g.get(e+"ffn_gate.weight"),wup:this.g.get(e+"ffn_up.weight"),wdown:this.g.get(e+"ffn_down.weight")};this.convLayer[t]?this.rLayers.push({conv:!0,...a,convW:n(e+"shortconv.conv.weight"),inProj:this.g.get(e+"shortconv.in_proj.weight"),outProj:this.g.get(e+"shortconv.out_proj.weight")}):this.rLayers.push({conv:!1,...a,qNorm:n(e+"attn_q_norm.weight"),kNorm:n(e+"attn_k_norm.weight"),wq:this.g.get(e+"attn_q.weight"),wk:this.g.get(e+"attn_k.weight"),wv:this.g.get(e+"attn_v.weight"),wo:this.g.get(e+"attn_output.weight")})}}residentAvailable(){return this.engine.lfm2ResidentOk!==!1&&!!this.g.get("head")&&this.rLayers.length===this.NL&&this.ffn>0}cfg(){return{D:this.D,nHeads:this.NH,nKvHeads:this.NKV,headDim:this.HD,ffn:this.ffn,eps:this.EPS,theta:this.THETA,lc:this.LC,vocab:this.vocab}}embedsFor(n){let t=this.D,e=new Float32Array(n.length*t);for(let a=0;a<n.length;a++)e.set(this.embedRow(n[a]),a*t);return e}async logitsGpu(n,t,e){return this.pos=t+n.length,this.engine.lfm2LogitsGpu(this.embedsFor(n),n.length,this.cfg(),this.rLayers,this.g.get("head"),this.tokNormGpu,t,e)}async topKGpu(n,t,e,a,s,i=40){return this.pos=t+n.length,this.engine.lfm2TopKGpu(this.embedsFor(n),n.length,this.cfg(),this.rLayers,this.g.get("head"),this.tokNormGpu,t,e,a,s,i)}async prefillGpu(n,t,e){this.pos=t+n.length,await this.engine.lfm2PrefillGpu(this.embedsFor(n),n.length,this.cfg(),this.rLayers,this.tokNormGpu,t,e)}decodePetit(n,t,e){switch(e.dtype){case"f32":return Qi(t,e.nElems);case"f16":return Ni(t,e.nElems);case"q8":return ge(Ce(t,e.nElems));case"q4":return be(Fe(t,e.nElems));case"q3":return Ie(Ee(t,e.nElems));default:throw new Error(`LFM2 : dtype \xAB ${e.dtype} \xBB non support\xE9 pour ${n}`)}}up(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}up32(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}upI8(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}unload(){for(let n of this.g.values())for(let t of["nib","sc","mn","codes"])n[t]?.destroy?.();for(let n of this.normBufs)n?.destroy?.();this.normBufs=[],this.rLayers=[],this.tokNormGpu=null,this.engine.clearLfm2State?.(),this.g.clear(),this.w.clear()}reset(){this.pos=0,this.state=Array.from({length:this.NL},(n,t)=>this.convLayer[t]?{conv:new Float32Array((this.LC-1)*this.D)}:{K:[],V:[]})}async gemm(n,t){let e=this.g.get(n);if(!e){let a=this.w.get(n==="head"?"token_embd.weight":n),s=a.length/t.length,i=new Float32Array(s);for(let u=0;u<s;u++){let o=0,c=u*t.length;for(let l=0;l<t.length;l++)o+=a[c+l]*t[l];i[u]=o}return i}return e.kind==="q8"?this.engine.matmulQ8(t,e.codes,e.sc,1,e.IN,e.OUT):e.kind==="q3"?this.engine.matmulQ3(t,e.lo,e.hi,e.sc,e.mn,1,e.IN,e.OUT):this.engine.matmulQ4(t,e.nib,e.sc,e.mn,1,e.IN,e.OUT)}embedRow(n){let t=this.D;if(this.embedDtype==="f16")return Ni(this.embedBytes.subarray(n*t*2,n*t*2+t*2),t);if(this.embedDtype==="f32")return Qi(this.embedBytes.subarray(n*t*4,n*t*4+t*4),t);if(this.embedDtype==="q8"){let o=this.vocab*t,c=t/32,l=new Int8Array(this.embedBytes.buffer,this.embedBytes.byteOffset+n*t,t),d=this.embedBytes.subarray(o+n*c*2,o+n*c*2+c*2),f=new DataView(d.buffer,d.byteOffset,d.byteLength),p=new Float32Array(t);for(let m=0;m<c;m++){let h=xe(f.getUint16(m*2,!0));for(let g=0;g<32;g++)p[m*32+g]=l[m*32+g]*h}return p}let e=this.vocab*t,a=t/32,s=e/2,i=e/2+e/32*2,u=new Uint8Array(t/2+a*2*2);return u.set(this.embedBytes.subarray(n*t/2,n*t/2+t/2),0),u.set(this.embedBytes.subarray(s+n*a*2,s+n*a*2+a*2),t/2),u.set(this.embedBytes.subarray(i+n*a*2,i+n*a*2+a*2),t/2+a*2),be(Fe(u,t))}rope(n,t,e){let a=this.HD,s=n.slice();for(let i=0;i<t;i++){let u=i*a;for(let o=0;o<a/2;o++){let c=Math.pow(this.THETA,-2*o/a),l=Math.cos(e*c),d=Math.sin(e*c),f=n[u+o],p=n[u+o+a/2];s[u+o]=f*l-p*d,s[u+o+a/2]=f*d+p*l}}return s}async forwardToken(n){let t=this.D,e=this.pos++,a=this.embedRow(n);for(let s=0;s<this.NL;s++){let i=`blk.${s}.`,u=this.state[s],o=$t(a,this.w.get(i+"attn_norm.weight"),t,this.EPS),c;if(this.convLayer[s]){let m=await this.gemm(i+"shortconv.in_proj.weight",o),h=await this.engine.lfm2ShortConv(m,u.conv,this.w.get(i+"shortconv.conv.weight"),t,this.LC);u.conv=h.state,c=await this.gemm(i+"shortconv.out_proj.weight",h.out)}else{let m=await this.gemm(i+"attn_q.weight",o),h=await this.gemm(i+"attn_k.weight",o),g=await this.gemm(i+"attn_v.weight",o),b=this.w.get(i+"attn_q_norm.weight"),v=this.w.get(i+"attn_k_norm.weight");for(let x=0;x<this.NH;x++)m.set($t(m.slice(x*this.HD,(x+1)*this.HD),b,this.HD,this.EPS),x*this.HD);for(let x=0;x<this.NKV;x++)h.set($t(h.slice(x*this.HD,(x+1)*this.HD),v,this.HD,this.EPS),x*this.HD);m=this.rope(m,this.NH,e),h=this.rope(h,this.NKV,e),u.K.push(h),u.V.push(g);let w=new Float32Array(this.NH*this.HD),y=u.K.length,_=1/Math.sqrt(this.HD),G=this.NH/this.NKV;for(let x=0;x<this.NH;x++){let k=Math.floor(x/G),A=x*this.HD,U=k*this.HD,P=new Float32Array(y),B=-1e30;for(let q=0;q<y;q++){let S=0;for(let M=0;M<this.HD;M++)S+=m[A+M]*u.K[q][U+M];P[q]=S*_,P[q]>B&&(B=P[q])}let F=0;for(let q=0;q<y;q++)P[q]=Math.exp(P[q]-B),F+=P[q];for(let q=0;q<y;q++){let S=P[q]/F;for(let M=0;M<this.HD;M++)w[A+M]+=S*u.V[q][U+M]}}c=await this.gemm(i+"attn_output.weight",w)}for(let m=0;m<t;m++)a[m]+=c[m];let l=$t(a,this.w.get(i+"ffn_norm.weight"),t,this.EPS),d=await this.gemm(i+"ffn_gate.weight",l),f=await this.gemm(i+"ffn_up.weight",l);for(let m=0;m<d.length;m++)d[m]=tf(d[m])*f[m];let p=await this.gemm(i+"ffn_down.weight",d);for(let m=0;m<t;m++)a[m]+=p[m]}return a=$t(a,this.w.get("token_embd_norm.weight"),t,this.EPS),this.gemm("head",a)}async classify(n,t){let e=this.tok.encode(n),a;if(this.residentAvailable())a=await this.locked(()=>this.feedThen(e,0,"cls",(i,u)=>this.logitsGpu(i,u,"cls")));else{this.reset();for(let i of e)a=await this.forwardToken(i)}let s=t.map(i=>{let u=this.tok.encode(i);return{label:i,logit:a[u[1]??u[0]]}}).sort((i,u)=>u.logit-i.logit);return{label:s[0].label,scores:s}}banTools(n){for(let t of lt.TOOL_BAN)t<n.length&&(n[t]=-1e30);return n}sampleTok(n,t,e){let{temperature:a=.8,topK:s=40,repeatPenalty:i=1.3}=e,u=new Set(t),o=[];for(let f=0;f<n.length;f++){let p=n[f];u.has(f)&&(p=p>0?p/i:p*i),o.push({i:f,v:p})}o.sort((f,p)=>p.v-f.v),o.length=s;let c=o[0].v,l=0;for(let f of o)f.p=Math.exp((f.v-c)/a),l+=f.p;let d=Math.random()*l;for(let f of o)if(d-=f.p,d<=0)return f.i;return o[0].i}async generate(n,t,e,a,s){this.reset();let i=this.tok.encode(n),u;for(let c of i)u=await this.forwardToken(c);let o=[];for(let c=0;c<t&&!a?.();c++){this.banTools(u);let l;if(s?.sample)l=this.sampleTok(u,o.slice(-64),s);else{l=0;for(let d=1;d<u.length;d++)u[d]>u[l]&&(l=d)}if(this.stops.has(l))break;o.push(l),e&&e(this.tok.decode(o)),u=await this.forwardToken(l)}return o.length?this.tok.decode(o):""}locked(n){let t=this.residentLock.then(n,n);return this.residentLock=t.catch(()=>{}),t}async feedThen(n,t,e,a,s){let i=0;for(;;){if(s?.())return null;let u=Math.min(i+lt.PREFILL_CHUNK,n.length),o=n.slice(i,u);if(u<n.length)await this.prefillGpu(o,t+i,e);else return a(o,t+i);i=u}}pickFromTopK(n,t){let e=[],a=[];for(let f=0;f<n.ids.length;f++)if(!lt.TOOL_BAN.includes(n.ids[f])){if(n.vals[f]<=-3e38)break;e.push(n.ids[f]),a.push(n.vals[f])}if(!e.length)return n.ids[0];if(!t?.sample)return e[0];let{temperature:s=.8,topK:i=40}=t,u=Math.min(i,e.length),o=a[0],c=0,l=new Array(u);for(let f=0;f<u;f++)l[f]=Math.exp((a[f]-o)/s),c+=l[f];let d=Math.random()*c;for(let f=0;f<u;f++)if(d-=l[f],d<=0)return e[f];return e[0]}async generateResident(n,t,e,a,s){return this.residentAvailable()?this.locked(async()=>{let u=s?.repeatPenalty??(s?.sample?1.3:1),o=this.tok.encode(n),c=await this.feedThen(o,0,"gen",(f,p)=>this.topKGpu(f,p,"gen",[],1,48),a);if(!c)return"";let l=o.length,d=[];for(let f=0;f<t&&!a?.();f++){let p=this.pickFromTopK(c,s);if(this.stops.has(p))break;d.push(p),e&&e(this.tok.decode(d)),c=await this.topKGpu([p],l,"gen",u!==1?[...new Set(d.slice(-64))]:[],u,48),l++}return d.length?this.tok.decode(d):""}):this.generate(n,t,e,a,s)}};lt.TOOL_BAN=[8,10,12],lt.PREFILL_CHUNK=128;dr=lt});function rf(r){let n=[];for(let t=0;t<r.length;t++){let e=r[t];if(e==="\\"&&t+1<r.length){let s=r[t+1];if(s==="x"){n.push(parseInt(r.substr(t+2,2),16)&255),t+=3;continue}if(s==="t"){n.push(9),t++;continue}if(s==="n"){n.push(10),t++;continue}if(s==="r"){n.push(13),t++;continue}if(s==="0"){n.push(0),t++;continue}if(s==="\\"){n.push(92),t++;continue}if(s==="'"){n.push(39),t++;continue}if(s==='"'){n.push(34),t++;continue}n.push(92);continue}let a=e.codePointAt(0);if(a<128)n.push(a);else for(let s of new TextEncoder().encode(e))n.push(s)}return new Uint8Array(n)}var pr,Ii=V(()=>{"use strict";pr=class{constructor(n,t=0){this.root={next:new Map};this.idToBytes=[];this.vocabSize=n.length,this.eosId=t;for(let e=0;e<n.length;e++){let a=rf(n[e]);if(this.idToBytes[e]=a,e===0||a.length===0)continue;let s=this.root;for(let i of a){let u=s.next.get(i);u||(u={next:new Map},s.next.set(i,u)),s=u}s.id=e}}encode(n){let t=new TextEncoder().encode(n),e=[],a=0;for(;a<t.length;){let s=this.root,i=-1,u=0,o=0;for(let c=a;c<t.length;c++){let l=s.next.get(t[c]);if(!l)break;s=l,o++,l.id!==void 0&&(i=l.id,u=o)}i<0&&(i=t[a]+1,u=1),e.push(i),a+=u}return e}decode(n){let t=[];for(let e of n){if(e===this.eosId)continue;let a=this.idToBytes[e];if(a)for(let s of a)t.push(s)}return new TextDecoder("utf-8",{fatal:!1}).decode(new Uint8Array(t))}}});function gn(r,n){let t=new DataView(r.buffer,r.byteOffset,r.byteLength),e=new Float32Array(n);for(let a=0;a<n;a++)e[a]=xe(t.getUint16(a*2,!0));return e}function bn(r,n){let t=new DataView(r.buffer,r.byteOffset,r.byteLength),e=new Float32Array(n);for(let a=0;a<n;a++)e[a]=t.getFloat32(a*4,!0);return e}function Xe(r,n,t,e){let a=new Float32Array(e);for(let s=0;s<e;s++){let i=0,u=s*t;for(let o=0;o<t;o++)i+=r[u+o]*n[o];a[s]=i}return a}function hr(r,n,t,e,a=1e-5){let s=0;for(let c=0;c<e;c++)s+=r[c];s/=e;let i=0;for(let c=0;c<e;c++){let l=r[c]-s;i+=l*l}i/=e;let u=1/Math.sqrt(i+a),o=new Float32Array(e);for(let c=0;c<e;c++)o[c]=(r[c]-s)*u*n[c]+t[c];return o}var mr,ft,Ht,Vi=V(()=>{"use strict";Pt();ut();ct();At();Ii();mr=r=>1/(1+Math.exp(-r));ft=class ft{constructor(n,t,e){this.engine=n;this.manifest=t;this.raw=e;this.w=new Map;this.g=new Map;this.rLayers=[];this.rNorms=null;this.normBufs=[];this.residentLock=Promise.resolve()}isBigProj(n){return/\.(time_mix_(receptance|key|value|output)|channel_mix_(key|value))\.weight$/.test(n)}async load(n){let t=this.manifest.arch;this.D=t.d,this.H=t.rwkv.headSize,this.NH=this.D/this.H,this.NL=t.blockCount,this.vocab=t.vocab,this.tok=new pr(n,0);for(let[e,a]of Object.entries(this.manifest.tensors)){if(e==="token_embd.weight"){this.embedBytes=await this.raw(e),this.embedDtype=a.dtype;continue}let s=await this.raw(e);if(e==="output.weight"){if(a.dtype==="q4"){let i=Fe(s,a.nElems);this.g.set(e,{kind:"q4",nib:this.engine.uploadGpuRaw(i.nibbles),sc:this.up(i.scales),mn:this.up(i.mins),IN:this.D,OUT:this.vocab})}else if(a.dtype==="q3"){let i=Ee(s,a.nElems);this.g.set(e,{kind:"q3",q3:!0,lo:this.up32(i.lo),hi:this.up32(i.hi),sc:this.up(i.scales),mn:this.up(i.mins),IN:this.D,OUT:this.vocab})}else if(a.dtype==="q8"){let i=Ce(s,a.nElems);this.g.set(e,{kind:"q8",codes:this.upI8(i.codes),sc:this.up(i.scales),IN:this.D,OUT:this.vocab})}else this.w.set(e,a.dtype==="f32"?bn(s,a.nElems):gn(s,a.nElems));continue}if(this.isBigProj(e)&&(a.dtype==="q3"||a.dtype==="q4"||a.dtype==="q8")){let i=a.shape[0],u=a.nElems/i;if(a.dtype==="q3"){let o=Ee(s,a.nElems);this.g.set(e,{kind:"q3",q3:!0,lo:this.up32(o.lo),hi:this.up32(o.hi),sc:this.up(o.scales),mn:this.up(o.mins),IN:i,OUT:u})}else if(a.dtype==="q8"){let o=Ce(s,a.nElems);this.g.set(e,{kind:"q8",codes:this.upI8(o.codes),sc:this.up(o.scales),IN:i,OUT:u})}else{let o=Fe(s,a.nElems);this.g.set(e,{kind:"q4",nib:this.engine.uploadGpuRaw(o.nibbles),sc:this.up(o.scales),mn:this.up(o.mins),IN:i,OUT:u})}}else this.w.set(e,a.dtype==="f32"?bn(s,a.nElems):a.dtype==="f16"?gn(s,a.nElems):a.dtype==="q3"?Ie(Ee(s,a.nElems)):a.dtype==="q8"?ge(Ce(s,a.nElems)):be(Fe(s,a.nElems)))}this.buildResidentLayers(),this.reset()}buildResidentLayers(){try{let n=e=>{let a=this.w.get(e);if(!a)throw new Error(`r\xE9sident : tenseur manquant ${e}`);let s=this.engine.uploadGpu(a);return this.normBufs.push(s),s};this.rNorms={tokW:n("token_embd_norm.weight"),tokB:n("token_embd_norm.bias"),outW:n("output_norm.weight"),outB:n("output_norm.bias")};let t=[];for(let e=0;e<this.NL;e++){let a=`blk.${e}.`,s=(h,g)=>{let b=this.w.get(a+h);if(!b)throw new Error(`r\xE9sident : ${a}${h} manquant`);return b.length/g},i=this.w.get(a+"time_mix_ln.weight"),u=this.w.get(a+"time_mix_ln.bias");if(!i||!u)throw new Error(`r\xE9sident : ${a}time_mix_ln manquant`);let o=new Float32Array(2*this.D);o.set(i,0),o.set(u,this.D);let c=this.engine.uploadGpu(o);this.normBufs.push(c);let l=h=>{let g=this.g.get(a+h);if(!g)throw new Error(`r\xE9sident : ${a}${h} non quantifi\xE9e GPU`);return g},d=s("time_mix_w1.weight",this.D),f=s("time_mix_a1.weight",this.D),p=s("time_mix_g1.weight",this.D),m={attnNormW:n(a+"attn_norm.weight"),attnNormB:n(a+"attn_norm.bias"),attnNorm2W:n(a+"attn_norm_2.weight"),attnNorm2B:n(a+"attn_norm_2.bias"),lerpFused:n(a+"time_mix_lerp_fused.weight"),lerpK:n(a+"channel_mix_lerp_k.weight"),w0:n(a+"time_mix_w0.weight"),w1:n(a+"time_mix_w1.weight"),w2:n(a+"time_mix_w2.weight"),rw:d,a0:n(a+"time_mix_a0.weight"),a1:n(a+"time_mix_a1.weight"),a2:n(a+"time_mix_a2.weight"),ra:f,g1:n(a+"time_mix_g1.weight"),g2:n(a+"time_mix_g2.weight"),rg:p,kk:n(a+"time_mix_k_k.weight"),ka:n(a+"time_mix_k_a.weight"),rk:n(a+"time_mix_r_k.weight"),lnWB:c,R:l("time_mix_receptance.weight"),K:l("time_mix_key.weight"),V:l("time_mix_value.weight"),O:l("time_mix_output.weight"),cmK:l("channel_mix_key.weight"),cmV:l("channel_mix_value.weight"),ffn:this.g.get(a+"channel_mix_key.weight").OUT};e>0&&(m.rv=s("time_mix_v1.weight",this.D),m.v0=n(a+"time_mix_v0.weight"),m.v1=n(a+"time_mix_v1.weight"),m.v2=n(a+"time_mix_v2.weight")),t.push(m)}this.rLayers=t}catch(n){console.warn("[rwkv] chemin r\xE9sident indisponible (montage) : repli forwardToken JS+readback.",n),this.rLayers=[],this.rNorms=null}}residentAvailable(){let n=this.engine;return n.rwkvResidentOk!==!1&&n.rwkvWkv7Ok!==!1&&!!this.g.get("output.weight")&&this.rLayers.length===this.NL&&!!this.rNorms}cfg(){return{D:this.D,H:this.H,NH:this.NH,vocab:this.vocab}}embedsFor(n){let t=this.D,e=new Float32Array(n.length*t);for(let a=0;a<n.length;a++)e.set(this.embedRow(n[a]),a*t);return e}async prefillGpu(n,t,e){for(let a=0;a<n.length;a+=ft.PREFILL_CHUNK){let s=n.slice(a,a+ft.PREFILL_CHUNK);await this.engine.rwkvPrefillGpu(this.embedsFor(s),s.length,this.cfg(),this.rLayers,this.rNorms,t+a,e)}}locked(n){let t=this.residentLock.then(n,n);return this.residentLock=t.catch(()=>{}),t}async feedThen(n,t,e,a){let s=n.length>ft.PREFILL_CHUNK?n.slice(0,n.length-ft.PREFILL_CHUNK):[];return s.length&&await this.prefillGpu(s,t,e),a(n.slice(s.length),t+s.length)}async logitsGpu(n,t,e){return this.feedThen(n,t,e,(a,s)=>this.engine.rwkvLogitsGpu(this.embedsFor(a),a.length,this.cfg(),this.rLayers,this.g.get("output.weight"),this.rNorms,s,e))}async topKGpu(n,t,e,a,s,i=40){return this.feedThen(n,t,e,(u,o)=>this.engine.rwkvTopKGpu(this.embedsFor(u),u.length,this.cfg(),this.rLayers,this.g.get("output.weight"),this.rNorms,o,e,a,s,i))}up(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}up32(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}upI8(n){return this.engine.uploadGpuRaw(new Uint8Array(n.buffer,n.byteOffset,n.byteLength))}reset(){this.state=Array.from({length:this.NL},()=>({S:Array.from({length:this.NH},()=>new Float32Array(this.H*this.H)),tm:new Float32Array(this.D),cm:new Float32Array(this.D)}))}unload(){for(let n of this.g.values())for(let t of["nib","sc","mn","codes","lo","hi"])n[t]?.destroy?.();for(let n of this.normBufs)n?.destroy?.();this.normBufs=[],this.rLayers=[],this.rNorms=null,this.engine.clearRwkvState?.(),this.g.clear(),this.w.clear()}async gemm(n,t){let e=this.g.get(n);if(!e){let a=this.w.get(n);return Xe(a,t,t.length,a.length/t.length)}return e.kind==="q3"?this.engine.matmulQ3(t,e.lo,e.hi,e.sc,e.mn,1,e.IN,e.OUT):e.kind==="q8"?this.engine.matmulQ8(t,e.codes,e.sc,1,e.IN,e.OUT):this.engine.matmulQ4(t,e.nib,e.sc,e.mn,1,e.IN,e.OUT)}embedRow(n){let t=this.D;if(this.embedDtype==="f16")return gn(this.embedBytes.subarray(n*t*2,n*t*2+t*2),t);if(this.embedDtype==="f32")return bn(this.embedBytes.subarray(n*t*4,n*t*4+t*4),t);if(this.embedDtype==="q8"){let c=this.vocab*t,l=t/32,d=new Int8Array(this.embedBytes.buffer,this.embedBytes.byteOffset+n*t,t),f=this.embedBytes.subarray(c+n*l*2,c+n*l*2+l*2),p=new DataView(f.buffer,f.byteOffset,f.byteLength),m=new Float32Array(t);for(let h=0;h<l;h++){let g=xe(p.getUint16(h*2,!0));for(let b=0;b<32;b++)m[h*32+b]=d[h*32+b]*g}return m}let e=this.vocab*t,a=t/32,s=0,i=e/2,u=e/2+e/32*2,o=new Uint8Array(t/2+a*2*2);return o.set(this.embedBytes.subarray(s+n*t/2,s+n*t/2+t/2),0),o.set(this.embedBytes.subarray(i+n*a*2,i+n*a*2+a*2),t/2),o.set(this.embedBytes.subarray(u+n*a*2,u+n*a*2+a*2),t/2+a*2),be(Fe(o,t))}async timeMix(n,t,e,a){let s=this.D,i=this.H,u=this.NH,o=`blk.${n}.`,c=j=>this.w.get(o+j),l=new Float32Array(s);for(let j=0;j<s;j++)l[j]=e.tm[j]-t[j];e.tm=t.slice();let d=c("time_mix_lerp_fused.weight"),f=j=>{let I=new Float32Array(s);for(let T=0;T<s;T++)I[T]=t[T]+l[T]*d[j*s+T];return I},[p,m,h,g,b,v]=[f(0),f(1),f(2),f(3),f(4),f(5)],w=await this.gemm(o+"time_mix_receptance.weight",p),y=await this.gemm(o+"time_mix_key.weight",h),_=await this.gemm(o+"time_mix_value.weight",g),G=Xe(c("time_mix_w1.weight"),m,s,c("time_mix_w1.weight").length/s);for(let j=0;j<G.length;j++)G[j]=Math.tanh(G[j]);let x=Xe(c("time_mix_w2.weight"),G,G.length,s),k=c("time_mix_w0.weight"),A=new Float32Array(s);for(let j=0;j<s;j++)A[j]=Math.exp(-.606531*mr(k[j]+x[j]));let U=c("time_mix_a1.weight"),P=Xe(c("time_mix_a2.weight"),Xe(U,b,s,U.length/s),U.length/s,s),B=c("time_mix_a0.weight"),F=new Float32Array(s);for(let j=0;j<s;j++)F[j]=mr(B[j]+P[j]);let q=c("time_mix_g1.weight"),S=Xe(q,v,s,q.length/s);for(let j=0;j<S.length;j++)S[j]=mr(S[j]);let M=Xe(c("time_mix_g2.weight"),S,S.length,s);if(n===0)a.vFirst=_.slice();else{let j=c("time_mix_v1.weight"),I=Xe(c("time_mix_v2.weight"),Xe(j,g,s,j.length/s),j.length/s,s),T=c("time_mix_v0.weight");for(let L=0;L<s;L++)_[L]=_[L]+(a.vFirst[L]-_[L])*mr(T[L]+I[L])}let O=c("time_mix_k_k.weight"),R=c("time_mix_k_a.weight"),D=new Float32Array(s);for(let j=0;j<s;j++)D[j]=y[j]*O[j];for(let j=0;j<u;j++){let I=0;for(let T=0;T<i;T++){let L=D[j*i+T];I+=L*L}I=Math.sqrt(I)||1e-12;for(let T=0;T<i;T++)D[j*i+T]/=I}let C=new Float32Array(s);for(let j=0;j<s;j++)C[j]=y[j]*(1+(F[j]-1)*R[j]);let $=new Float32Array(s);for(let j=0;j<u;j++){let I=j*i,T=e.S[j];for(let L=0;L<i;L++){let Q=0;for(let E=0;E<i;E++)Q+=-D[I+E]*T[L*i+E];let H=0,K=_[I+L];for(let E=0;E<i;E++){let W=A[I+E]*T[L*i+E]+K*C[I+E]+D[I+E]*F[I+E]*Q;T[L*i+E]=W,H+=w[I+E]*W}$[I+L]=H}}let N=c("time_mix_ln.weight"),ne=c("time_mix_ln.bias"),ae=c("time_mix_r_k.weight"),ie=new Float32Array(s);for(let j=0;j<u;j++){let I=j*i,T=0;for(let H=0;H<i;H++)T+=$[I+H];T/=i;let L=0;for(let H=0;H<i;H++){let K=$[I+H]-T;L+=K*K}L/=i;let Q=1/Math.sqrt(L+64e-5);for(let H=0;H<i;H++)ie[I+H]=($[I+H]-T)*Q*N[I+H]+ne[I+H]}for(let j=0;j<u;j++){let I=j*i,T=0;for(let L=0;L<i;L++)T+=w[I+L]*C[I+L]*ae[I+L];for(let L=0;L<i;L++)ie[I+L]+=T*_[I+L]}let ue=new Float32Array(s);for(let j=0;j<s;j++)ue[j]=ie[j]*M[j];return this.gemm(o+"time_mix_output.weight",ue)}async channelMix(n,t,e){let a=this.D,s=`blk.${n}.`,i=this.w.get(s+"channel_mix_lerp_k.weight"),u=new Float32Array(a);for(let l=0;l<a;l++)u[l]=e.cm[l]-t[l];e.cm=t.slice();let o=new Float32Array(a);for(let l=0;l<a;l++)o[l]=t[l]+u[l]*i[l];let c=await this.gemm(s+"channel_mix_key.weight",o);for(let l=0;l<c.length;l++)c[l]=c[l]>0?c[l]*c[l]:0;return this.gemm(s+"channel_mix_value.weight",c)}async forwardToken(n){let t=this.D,e={vFirst:null},a=this.embedRow(n);a=hr(a,this.w.get("token_embd_norm.weight"),this.w.get("token_embd_norm.bias"),t);for(let s=0;s<this.NL;s++){let i=this.state[s],u=`blk.${s}.`,o=await this.timeMix(s,hr(a,this.w.get(u+"attn_norm.weight"),this.w.get(u+"attn_norm.bias"),t),i,e);for(let l=0;l<t;l++)a[l]+=o[l];let c=await this.channelMix(s,hr(a,this.w.get(u+"attn_norm_2.weight"),this.w.get(u+"attn_norm_2.bias"),t),i);for(let l=0;l<t;l++)a[l]+=c[l]}return a=hr(a,this.w.get("output_norm.weight"),this.w.get("output_norm.bias"),t),this.gemm("output.weight",a)}async classify(n,t){let e=this.tok.encode(n),a;if(this.residentAvailable())a=await this.locked(()=>this.logitsGpu(e,0,"cls"));else{this.reset();for(let i of e)a=await this.forwardToken(i)}let s=t.map(i=>({label:i,logit:a[this.tok.encode(" "+i)[0]]})).sort((i,u)=>u.logit-i.logit);return{label:s[0].label,scores:s}}sampleTok(n,t,e){let{temperature:a=.8,topK:s=40,repeatPenalty:i=1.3}=e,u=new Set(t),o=[];for(let f=0;f<n.length;f++){let p=n[f];u.has(f)&&(p=p>0?p/i:p*i),o.push({i:f,v:p})}o.sort((f,p)=>p.v-f.v),o.length=s;let c=o[0].v,l=0;for(let f of o)f.p=Math.exp((f.v-c)/a),l+=f.p;let d=Math.random()*l;for(let f of o)if(d-=f.p,d<=0)return f.i;return o[0].i}async generate(n,t,e,a,s){this.reset();let i=this.tok.encode(n),u;for(let c of i)u=await this.forwardToken(c);let o=[];for(let c=0;c<t&&!a?.();c++){let l;if(s?.sample)l=this.sampleTok(u,o.slice(-64),s);else{l=0;for(let d=1;d<u.length;d++)u[d]>u[l]&&(l=d)}if(l===0)break;o.push(l),e&&e(this.tok.decode(o)),u=await this.forwardToken(l)}return this.tok.decode(o)}pickFromTopK(n,t){if(!t?.sample)return n.ids[0];let{temperature:e=.8,topK:a=40}=t,s=Math.min(a,n.ids.length);for(;s>1&&n.vals[s-1]<=-3e38;)s--;let i=n.vals[0],u=0,o=new Array(s);for(let l=0;l<s;l++)o[l]=Math.exp((n.vals[l]-i)/e),u+=o[l];let c=Math.random()*u;for(let l=0;l<s;l++)if(c-=o[l],c<=0)return n.ids[l];return n.ids[0]}async generateResident(n,t,e,a,s){return this.residentAvailable()?this.locked(async()=>{let u=s?.repeatPenalty??(s?.sample?1.3:1),o=this.tok.encode(n),c=await this.topKGpu(o,0,"gen",[],1,48),l=o.length,d=[];for(let f=0;f<t&&!a?.();f++){let p=this.pickFromTopK(c,s);if(p===0)break;d.push(p),e&&e(this.tok.decode(d)),c=await this.topKGpu([p],l,"gen",u!==1?[...new Set(d.slice(-64))]:[],u,48),l++}return this.tok.decode(d)}):this.generate(n,t,e,a,s)}};ft.PREFILL_CHUNK=32;Ht=ft});function Ut(r){if(!r.length)return null;let n=1/0,t=0,e=0;for(let a of r)n=Math.min(n,a.offset),t=Math.max(t,a.offset+a.bytes),e+=a.bytes;return t-n>64<<20||t-n>e*1.5?null:{start:n,end:t}}function Xi(r){let n=[];for(let t=0;t<r.bytes;t+=Ke)n.push({off:r.offset+t,len:Math.min(Ke,r.bytes-t)});return n}function vn(r,n){let t=new Map;for(let s of Object.keys(r)){let i=s.match(/^blk\.(\d+)\./);if(!i)continue;let u=t.get(i[1]);u||t.set(i[1],u=[]),u.push(s)}let e=new Map,a=new Map;return async s=>{let i=r[s];if(!i)throw new Error(`tenseur absent : ${s}`);let u=s.match(/^blk\.(\d+)\./),o=u?t.get(u[1]):void 0,c=o?Ut(o.map(g=>r[g])):null;if(!u||!o||!c)return n.bytes(i.offset,i.bytes);let l=u[1],d=e.get(l);d||(d=n.bytes(c.start,c.end-c.start).then(g=>({start:c.start,bytes:g})),e.set(l,d),a.set(l,o.length));let{start:f,bytes:p}=await d,m=p.subarray(i.offset-f,i.offset-f+i.bytes),h=(a.get(l)??1)-1;return h<=0?(e.delete(l),a.delete(l),new Uint8Array(m)):(a.set(l,h),m)}}var Yi,Ke,qt=V(()=>{"use strict";Yi=new Set(["per_layer_token_embd.weight"]),Ke=4<<20});function wn(r){return r==="llama"||r==="mistral3"||r==="smollm3"}var Ji=V(()=>{"use strict"});function nf(r){return r instanceof Blob?{bytes:async(n,t)=>new Uint8Array(await r.slice(n,n+t).arrayBuffer())}:r}var fe,_e,tt=V(()=>{"use strict";Ve();qt();Ji();ut();ct();Pt();st();Ye();Se();qt();fe=class fe{constructor(n,t,e){this.rawCache=new Map;this.layerSpan=new Map;this.weightPrecision="f32";this.precOverrides=null;this.layerCache=new Map;this.layerGpuCache=new Map;this.finalNormGpu=null;this.projQ8=null;this.projVocab=0;this.visionSegments=[];this.engine=n,this.source=nf(t),this.manifest=e,this.weightPrecision=this.nativePrecision}get nativePrecision(){let n=this.manifest.tensors["blk.0.attn_q.weight"];return n?.type==="Q4W"?"q4":n?.type==="Q8W"?"q8":n?.type==="Q3W"?"q3":this.supportsQ8?"q8":this.engine?.hasF16?"f16":"f32"}get isMixedNative(){let n=this.manifest.tensors["blk.0.attn_q.weight"]?.type,t=this.manifest.tensors["blk.0.ffn_gate.weight"]?.type;return(n==="Q4W"||n==="Q8W")&&(t==="Q4W"||t==="Q8W")&&n!==t}get loaded(){return this.manifest!==null}async loadManifest(){return this.manifest}async rawTensor(n){let t=this.rawCache.get(n);if(t)return t;let e=this.manifest.tensors[n];if(!e)throw new Error("tensor absent du manifeste: "+n);let a=await this.source.bytes(e.offset,e.bytes);return this.cacheRaw(n,a)}cacheRaw(n,t){let e=this.maybeUnpermuteLlamaQk(n,t);return this.rawCache.set(n,e),e}maybeUnpermuteLlamaQk(n,t){if(!fe.unpermOn||fe.ropeNormOn&&wn(this.manifest.arch)||!["llama","mistral3","smollm3"].includes(this.manifest.arch))return t;let e=n.endsWith(".attn_q.weight"),a=n.endsWith(".attn_k.weight");if(!e&&!a)return t;let{nHeads:s,nKvHeads:i,headDim:u}=this.manifest.config,o=this.manifest.tensors[n];if(o.type==="Q8W"||o.type==="Q4W"||o.type==="Q3W")throw new Error("BRIK d\u2019un mod\xE8le llama non support\xE9 (lignes Q/K permut\xE9es) : charger le GGUF directement.");let c=e?s:i,l=c*u,d=o.bytes/l;if(!Number.isInteger(d))throw new Error(`${n} : lignes non uniformes (${o.bytes} o / ${l} lignes). D\xE9-permutation impossible.`);let f=u/2,p=new Uint8Array(t.byteLength);for(let m=0;m<c;m++){let h=m*u;for(let g=0;g<f;g++)p.set(t.subarray((h+2*g)*d,(h+2*g+1)*d),(h+g)*d),p.set(t.subarray((h+2*g+1)*d,(h+2*g+2)*d),(h+f+g)*d)}return p}ensureLayerSpan(n){let t=this.layerSpan.get(n);return t||(t=this.fetchLayerSpan(n).catch(()=>{this.layerSpan.delete(n)}),this.layerSpan.set(n,t)),t}async fetchLayerSpan(n){let t=`blk.${n}.`,e=Object.entries(this.manifest.tensors).filter(([i])=>i.startsWith(t)),a=Ut(e.map(([,i])=>i));if(!a)return;let s=await this.source.bytes(a.start,a.end-a.start);for(let[i,u]of e)this.rawCache.has(i)||this.cacheRaw(i,s.subarray(u.offset-a.start,u.offset-a.start+u.bytes))}async debugTensorF32(n,t=!1){if(!t)return this.dequant(n);let e=fe.unpermOn,a=this.rawCache.has(n),s=this.rawCache.get(n);try{return fe.unpermOn=!1,this.rawCache.delete(n),await this.dequant(n)}finally{fe.unpermOn=e,this.rawCache.delete(n),a&&s&&this.rawCache.set(n,s)}}async dequant(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);return this.engine.dequantizeByType(t.type,e,t.nElems)}async dequantGpu(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);return this.engine.dequantizeToGpu(t.type,e,t.nElems)}async dequantGpuF16(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);if(t.type==="F16")return this.engine.uploadGpuRawF16(e);let a=this.engine.dequantizeToGpu(t.type,e,t.nElems),s=this.engine.f32ToF16Gpu(a,t.nElems);return a.destroy?.(),s}async dequantGpuQ4(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);if(t.type!=="Q4W"){let s=this.engine.dequantizeToGpu(t.type,e,t.nElems),i=this.engine.f32ToQ4Gpu(s,t.nElems);return s.destroy?.(),i}let a=Fe(e,t.nElems);return{nib:this.engine.uploadGpuRaw(a.nibbles),sc:this.engine.uploadGpuRaw(new Uint8Array(a.scales.buffer,a.scales.byteOffset,a.scales.byteLength)),mn:this.engine.uploadGpuRaw(new Uint8Array(a.mins.buffer,a.mins.byteOffset,a.mins.byteLength))}}async dequantGpuQ3(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);if(t.type!=="Q3W")return this.engine.dequantizeToGpu(t.type,e,t.nElems);let a=Ee(e,t.nElems);return{q3:!0,lo:this.engine.uploadGpuRaw(new Uint8Array(a.lo.buffer,a.lo.byteOffset,a.lo.byteLength)),hi:this.engine.uploadGpuRaw(new Uint8Array(a.hi.buffer,a.hi.byteOffset,a.hi.byteLength)),sc:this.engine.uploadGpuRaw(new Uint8Array(a.scales.buffer,a.scales.byteOffset,a.scales.byteLength)),mn:this.engine.uploadGpuRaw(new Uint8Array(a.mins.buffer,a.mins.byteOffset,a.mins.byteLength))}}async dequantGpuQ8(n){let t=this.manifest.tensors[n],e=await this.rawTensor(n);if(t.type==="Q4_K"&&this.engine.kqOk&&t.shape[0]%256===0)return this.engine.uploadKq("Q4_K",e);if(t.type==="PQ2_0"&&await this.engine.ensureFamily("pq2"),t.type==="PQ2_0"&&this.engine.pq2NativeOk&&t.shape[0]%128===0)return this.engine.uploadKq("PQ2_0",e);if(t.type!=="Q8W"){let s=this.engine.dequantizeToGpu(t.type,e,t.nElems),i=this.engine.f32ToQ8Gpu(s,t.nElems);return s.destroy?.(),i}let a=Ce(e,t.nElems);return{codes:this.engine.uploadGpuRaw(new Uint8Array(a.codes.buffer,a.codes.byteOffset,a.codes.byteLength)),sc:this.engine.uploadGpuRaw(new Uint8Array(a.scales.buffer,a.scales.byteOffset,a.scales.byteLength))}}static destroyWeight(n){if(n){if(n.kq){n.buf?.destroy?.();return}n.q3?(n.lo?.destroy?.(),n.hi?.destroy?.(),n.sc?.destroy?.(),n.mn?.destroy?.()):n.nib?(n.nib?.destroy?.(),n.sc?.destroy?.(),n.mn?.destroy?.()):n.codes?(n.codes?.destroy?.(),n.sc?.destroy?.()):n.destroy?.()}}get precision(){return this.weightPrecision}get supportsQ4(){let{d:n,ffn:t}=this.manifest.config;return n%32===0&&t%32===0}get supportsQ8(){return this.supportsQ4}get supportsQ3(){return this.supportsQ4}matPrecision(n){let t=this.weightPrecision;if((t==="q4"||t==="q8")&&this.precOverrides){for(let[e,a]of this.precOverrides)if(n.includes(e))return a}if(t===this.nativePrecision){let e=this.manifest.tensors[n]?.type;if(e==="Q4W")return"q4";if(e==="Q8W")return"q8";if(e==="Q3W")return"q3"}return t}setWeightPrecision(n){if(n!==this.weightPrecision){if((n==="q4"||n==="q8")&&!this.supportsQ4)throw new Error(`${n} indisponible : d ou ffn non multiple de 32`);for(let t of this.layerGpuCache.values())for(let e of Object.values(t))fe.destroyWeight(e);this.layerGpuCache.clear(),this.weightPrecision=n}}async layerWeights(n){let t=this.layerCache.get(n);if(t)return t;let e=`blk.${n}`,[a,s,i,u,o,c,l,d,f,p,m,h]=await Promise.all([this.dequant(`${e}.attn_norm.weight`),this.dequantGpu(`${e}.attn_q.weight`),this.dequantGpu(`${e}.attn_k.weight`),this.dequantGpu(`${e}.attn_v.weight`),this.dequantGpu(`${e}.attn_output.weight`),this.dequant(`${e}.ffn_norm.weight`),this.dequantGpu(`${e}.ffn_gate.weight`),this.dequantGpu(`${e}.ffn_up.weight`),this.dequantGpu(`${e}.ffn_down.weight`),this.dequant(`${e}.attn_q.bias`).catch(()=>{}),this.dequant(`${e}.attn_k.bias`).catch(()=>{}),this.dequant(`${e}.attn_v.bias`).catch(()=>{})]),[g,b,v,w]=await Promise.all([this.dequant(`${e}.post_attention_norm.weight`).catch(()=>{}),this.dequant(`${e}.post_ffw_norm.weight`).catch(()=>{}),this.dequant(`${e}.attn_q_norm.weight`).catch(()=>{}),this.dequant(`${e}.attn_k_norm.weight`).catch(()=>{})]),y={attnNorm:a,wq:s,wk:i,wv:u,wo:o,ffnNorm:c,wgate:l,wup:d,wdown:f,bq:p,bk:m,bv:h,postAttnNorm:g,postFfnNorm:b,qNorm:v,kNorm:w};return this.layerCache.set(n,y),y}async warmup(n){let{blockCount:t,d:e}=this.manifest.config,a=t+1;for(let s=0;s<t;s++)await this.layerWeightsGpu(s),n?.(s+1,a);await this.getFinalNormGpu(),await this.getRopeFactors(),await this.getProjectionQ8(e);try{await this.topKKV([0],0,"brimkern-warmup",[],1),this.reset()}catch(s){console.warn("[warmup] passe \xE0 blanc impossible. Le premier message paiera le transfert :",s)}n?.(a,a)}async layerWeightsGpu(n){let t=this.layerGpuCache.get(n);if(t)return t;await this.ensureLayerSpan(n);let e=`blk.${n}`,a=U=>this.engine.uploadGpu(U),i=this.weightPrecision==="f16",u=U=>{let P=this.matPrecision(U);return P==="q3"?this.dequantGpuQ3(U):P==="q4"?this.dequantGpuQ4(U):P==="q8"?this.dequantGpuQ8(U):P==="f16"?this.dequantGpuF16(U):this.dequantGpu(U)},[o,c,l,d,f,p,m,h,g,b,v,w]=await Promise.all([this.dequant(`${e}.attn_norm.weight`).then(a),u(`${e}.attn_q.weight`),u(`${e}.attn_k.weight`),u(`${e}.attn_v.weight`),u(`${e}.attn_output.weight`),this.dequant(`${e}.ffn_norm.weight`).then(a),u(`${e}.ffn_gate.weight`),u(`${e}.ffn_up.weight`),u(`${e}.ffn_down.weight`),this.dequant(`${e}.attn_q.bias`).then(a).catch(()=>{}),this.dequant(`${e}.attn_k.bias`).then(a).catch(()=>{}),this.dequant(`${e}.attn_v.bias`).then(a).catch(()=>{})]),[y,_,G,x]=await Promise.all([this.dequant(`${e}.post_attention_norm.weight`).then(a).catch(()=>{}),this.dequant(`${e}.post_ffw_norm.weight`).then(a).catch(()=>{}),this.dequant(`${e}.attn_q_norm.weight`).then(a).catch(()=>{}),this.dequant(`${e}.attn_k_norm.weight`).then(a).catch(()=>{})]),k={attnNorm:o,wq:c,wk:l,wv:d,wo:f,ffnNorm:p,wgate:m,wup:h,wdown:g,bq:b,bk:v,bv:w,postAttnNorm:y,postFfnNorm:_,qNorm:G,kNorm:x,matF16:i};this.layerGpuCache.set(n,k);let A=`blk.${n}.`;for(let U of this.rawCache.keys())U.startsWith(A)&&this.rawCache.delete(U);return this.layerSpan.delete(n),k}async getFinalNormGpu(){return this.finalNormGpu||(this.finalNormGpu=this.engine.uploadGpu(await this.dequant("output_norm.weight"))),this.finalNormGpu}async loadAhead(n){try{if(z("loadahead")==="0")return 0}catch{}let{blockCount:t}=this.manifest.config,e=0;for(let a=0;a<t&&!n()&&this.layerGateFree(a);a++)await this.layerWeightsGpu(a),++e%4===0&&await this.engine.settleGpu();return e}layerGateFree(n){let t=`blk.${n}.`;for(let[e,a]of Object.entries(this.manifest.tensors)){if(!e.startsWith(t)||a.type==="F32")continue;let s=this.matPrecision(e);if(!(s==="q4"&&a.type==="Q4W"||s==="q8"&&a.type==="Q8W"||s==="q3"&&a.type==="Q3W"))return!1}return!0}async prewarmGpu(n){let{blockCount:t,d:e}=this.manifest.config,a=new Array(t).fill(0);for(let[o,c]of Object.entries(this.manifest.tensors)){let l=o.match(/^blk\.(\d+)\./);l&&(a[Number(l[1])]+=c.bytes)}let s=a.reduce((o,c)=>o+c,0),i=0,u=4;for(let o=0;o<t;o+=u){let c=Math.min(u,t-o);await Promise.all(Array.from({length:c},(l,d)=>this.layerWeightsGpu(o+d))),await this.engine.settleGpu();for(let l=0;l<c;l++)i+=a[o+l];n?.(i,s)}await this.getFinalNormGpu(),await this.getProjectionQ8(e)}static q8RowsBlob(n,t,e,a,s){let i=s/32,u=e*s,o=a*s,c=t+e*i*2,l=a*i*2,d=new Uint8Array(o+l);return d.set(n.subarray(u,u+o),0),d.set(n.subarray(c,c+l),o),d}static q4RowsBlob(n,t,e,a,s){let i=s/32,u=0,o=t/2,c=t/2+t/32*2,l=a*s/2,d=a*i*2,f=new Uint8Array(l+d*2);return f.set(n.subarray(u+e*s/2,u+e*s/2+l),0),f.set(n.subarray(o+e*i*2,o+e*i*2+d),l),f.set(n.subarray(c+e*i*2,c+e*i*2+d),l+d),f}async embed(n,t){let e=this.manifest.tensors["token_embd.weight"],a=e.nElems/t,s=e.type==="Q8W",i=e.type==="Q4W",u=e.bytes/a;if(!s&&!i&&!Number.isInteger(u))throw new Error("token_embd: lignes non uniformes");let o=await this.rawTensor("token_embd.weight"),c=this.manifest.config.embedScale??1,l=new Float32Array(n.length*t);for(let d=0;d<n.length;d++){let f=n[d],p=s?fe.q8RowsBlob(o,e.nElems,f,1,t):i?fe.q4RowsBlob(o,e.nElems,f,1,t):o.subarray(f*u,(f+1)*u),m=fe.embedCpuOn?fe.EMBED_CPU[e.type]:void 0,h=m?m(p,t/le.BLOCK_ELEMS[e.type]):await this.engine.dequantizeByType(e.type,p,t);if(c!==1)for(let g=0;g<t;g++)h[g]*=c;l.set(h,d*t)}return l}async getProjectionQ8(n){if(this.projQ8)return this.projQ8;let t=this.manifest.tensors["output.weight"]?"output.weight":"token_embd.weight",e=this.manifest.tensors[t];if(!e)throw new Error("Logits projection tensor not found (output.weight / token_embd.weight)");let a=e.nElems/n;this.projVocab=a;let s=await this.rawTensor(t),i=Math.max(1,Math.floor(this.engine.maxStorageBufferBindingSize*.9/n)),u=[];if(e.type==="Q4W"){for(let c=0;c<a;c+=i){let l=Math.min(i,a-c),d=fe.q4RowsBlob(s,e.nElems,c,l,n),f=l*n/2,p=l*(n/32)*2;u.push({w:{nib:this.engine.uploadGpuRaw(d.subarray(0,f)),sc:this.engine.uploadGpuRaw(d.subarray(f,f+p)),mn:this.engine.uploadGpuRaw(d.subarray(f+p))},rows:l,r0:c})}return this.projQ8=u,u}if(e.type==="PQ2_0"&&await this.engine.ensureFamily("pq2"),e.type==="PQ2_0"&&this.engine.pq2NativeOk&&this.engine.pq2HeadOk&&n%128===0&&e.bytes%a===0){let c=e.bytes/a,l=Math.max(1,Math.floor(this.engine.maxStorageBufferBindingSize*.9/c)),d=[];for(let p=0;p<a;p+=l){let m=Math.min(l,a-p);d.push({w:this.engine.uploadKq("PQ2_0",s.subarray(p*c,(p+m)*c)),rows:m,r0:p})}let f=null;for(let p of d)if(f=await this.engine.checkPq2Matrix(p.w,s.subarray(p.r0*c,(p.r0+p.rows)*c),n,p.rows),f)break;if(!f)return t==="output.weight"&&this.rawCache.delete(t),this.projQ8=d,d;for(let p of d)fe.destroyWeight(p.w);console.error(`[pq2head] t\xEAte PQ2_0 native KO (${f}) : repli int8`)}if(["Q6_K","Q4_K","Q5_K","Q8_0","Q4_0","Q5_0","PQ2_0"].includes(e.type)&&e.bytes%a===0){let c=e.bytes/a,l=Math.max(1,Math.floor(Math.min(this.engine.maxStorageBufferBindingSize*.9,256<<20)/(n*4))),d=globalThis,f=this.engine.device.createBuffer({size:l*n*4,usage:d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST|d.GPUBufferUsage.COPY_SRC});for(let p=0;p<a;p+=l){let m=Math.min(l,a-p);this.engine.dequantizeIntoGpu(e.type,s.subarray(p*c,(p+m)*c),m*n,f),u.push({w:this.engine.f32ToQ8Gpu(f,m*n),rows:m,r0:p}),await this.engine.settleGpu()}return f.destroy(),t==="output.weight"&&this.rawCache.delete(t),this.projQ8=u,u}let o=e.type==="Q8W"?s:await this.engine.quantizeToBytes(e.type,s,e.nElems,"q8");for(let c=0;c<a;c+=i){let l=Math.min(i,a-c),d=fe.q8RowsBlob(o,e.nElems,c,l,n),f=l*n;u.push({w:{codes:this.engine.uploadGpuRaw(d.subarray(0,f)),sc:this.engine.uploadGpuRaw(d.subarray(f))},rows:l,r0:c})}return this.projQ8=u,u}async argmaxLogits(n,t){let e=await this.getProjectionQ8(t),a=0,s=-1/0;for(let i of e){let u=i.w.kq?await this.engine.matmulHandle(n,i.w,1,t,i.rows):i.w.nib?await this.engine.matmulQ4(n,i.w.nib,i.w.sc,i.w.mn,1,t,i.rows):await this.engine.matmulQ8(n,i.w.codes,i.w.sc,1,t,i.rows);for(let o=0;o<u.length;o++)u[o]>s&&(s=u[o],a=i.r0+o)}return a}archFlags(){let n=this.manifest.config;return{attnScale:n.attnScale,attnLogitSoftcap:n.attnLogitSoftcap,act:n.act,rmsGainOnePlus:n.rmsGainOnePlus,windowPerLayer:n.windowPerLayer,ropeThetaPerLayer:n.ropeThetaPerLayer,skipRopePerLayer:n.skipRopePerLayer,ropeInterleaved:fe.ropeNormOn?n.ropeInterleaved??(wn(this.manifest.arch)||void 0):void 0}}mropePositions(n,t){let e=n+t,a=new Uint32Array(t*3),s=[...this.visionSegments].sort((l,d)=>l.at-d.at),i=(l,d,f,p)=>{l>=n&&l<e&&(a[(l-n)*3]=d,a[(l-n)*3+1]=f,a[(l-n)*3+2]=p)},u=0,o=0,c=0;for(;u<e;){let l=c<s.length?s[c]:null;if(l&&u===l.at){let d=o,f=l.gh*l.gw;for(let p=0;p<f;p++)i(u+p,d,d+Math.floor(p/l.gw),d+p%l.gw);o=d+Math.max(l.gh,l.gw),u+=f,c++}else i(u,o,o,o),o++,u++}return a}async getRopeFactors(){if(this.ropeFactorsCache!==void 0)return this.ropeFactorsCache;if(!fe.ropeFactorsOn)return console.warn("[model] facteurs RoPE COUP\xC9S par ?ropefactors=0 : RoPE standard"),this.ropeFactorsCache=null,null;if(this.manifest.tensors["rope_freqs.weight"])this.ropeFactorsCache=await this.dequant("rope_freqs.weight"),console.log("[model] rope_freqs.weight pr\xE9sent : RoPE \xE0 facteurs (scaling llama3) actif");else if(this.manifest.config.yarn){let{factor:n,betaFast:t,betaSlow:e,origCtx:a}=this.manifest.config.yarn,{headDim:s,ropeTheta:i}=this.manifest.config,u=s/2,o=f=>s*Math.log(a/(f*2*Math.PI))/(2*Math.log(i)),c=o(t),l=o(e),d=new Float32Array(u);for(let f=0;f<u;f++){let p=1-Math.min(1,Math.max(0,(f-c)/Math.max(.001,l-c)));d[f]=1/(1/n*(1-p)+p)}this.ropeFactorsCache=d,console.log(`[model] YaRN statique actif (factor ${n}, dims corr ${c.toFixed(1)}\u2013${l.toFixed(1)})`)}else this.ropeFactorsCache=null;return this.ropeFactorsCache}applyMrope(n,t,e){let a=this.manifest.config.mropeSections;if(a){if(!this.engine.mropeOk)throw new ye("M-RoPE is not available on this GPU (startup self-check failed): vision disabled.","M-RoPE indisponible sur ce GPU (selfValidate) : vision d\xE9sactiv\xE9e.");n.mropeSections=a,n.positions=this.mropePositions(t,e)}}static applyInjections(n,t,e,a,s){if(s)for(let i of s){let u=i.rows.length/t;for(let o=0;o<u;o++){let c=i.at+o-e;c>=0&&c<a&&n.set(i.rows.subarray(o*t,(o+1)*t),c*t)}}}get kvQuant(){return this.engine.kvQuant===!0}setKvQuant(n){this.engine.setKvQuant(n)}kvLiveSession(){return this.engine.kvCtxId===""&&!this.visionSegments.length?this.engine.kvSession:""}reset(){this.engine.clearKvCache(),this.visionSegments=[]}unload(){this.reset();for(let n of this.layerGpuCache.values())for(let t of Object.values(n))fe.destroyWeight(t);this.layerGpuCache.clear(),this.finalNormGpu?.destroy?.(),this.finalNormGpu=null;for(let n of this.projQ8??[])fe.destroyWeight(n.w);this.projQ8=null,this.layerCache.clear(),this.rawCache.clear(),this.layerSpan.clear()}async hiddenKV(n,t,e,a){let s=this.manifest,{d:i,nHeads:u,nKvHeads:o,headDim:c,ffn:l,blockCount:d,ropeTheta:f,rmsEps:p}=s.config,m={seq:n.length,d:i,nHeads:u,nKvHeads:o,headDim:c,ffn:l,ropeTheta:f,eps:p,...this.archFlags()};this.applyMrope(m,t,n.length),m.ropeFactors=await this.getRopeFactors()??void 0;let h=await this.embed(n,i);fe.applyInjections(h,i,t,n.length,a);let g=await Promise.all(Array.from({length:d},(v,w)=>this.layerWeightsGpu(w))),b=await this.getFinalNormGpu();return this.engine.runDecodeGpu(h,m,g,t,b,e)}async generateNextKV(n,t,e,a){let s=await this.hiddenKV(n,t,e,a);return this.argmaxLogits(s,this.manifest.config.d)}async logitsKV(n,t,e,a){let s=this.manifest,{d:i,nHeads:u,nKvHeads:o,headDim:c,ffn:l,blockCount:d,ropeTheta:f,rmsEps:p}=s.config,m={seq:n.length,d:i,nHeads:u,nKvHeads:o,headDim:c,ffn:l,ropeTheta:f,eps:p,...this.archFlags()};this.applyMrope(m,t,n.length),m.ropeFactors=await this.getRopeFactors()??void 0;let h=fe.timingOn?(x,k)=>console.info(`[timing] ${x} ${(performance.now()-k).toFixed(0)} ms`):null,g=performance.now(),b=await this.embed(n,i);h?.("embed",g),g=performance.now(),fe.applyInjections(b,i,t,n.length,a);let v=await Promise.all(Array.from({length:d},(x,k)=>this.layerWeightsGpu(k)));h?.("poids des couches",g),g=performance.now();let w=await this.getFinalNormGpu(),y=await this.getProjectionQ8(i);h?.("norme finale + t\xEAte de projection",g),g=performance.now();let _=await this.engine.decodeLogitsQ8(b,m,v,t,w,e,y,this.projVocab);h?.("forward + logits",g);let G=s.config.finalLogitSoftcap;if(G&&G>0)for(let x=0;x<_.length;x++)_[x]=G*Math.tanh(_[x]/G);return _}async topKKV(n,t,e,a,s,i){let u=this.manifest,{d:o,nHeads:c,nKvHeads:l,headDim:d,ffn:f,blockCount:p,ropeTheta:m,rmsEps:h}=u.config,g={seq:n.length,d:o,nHeads:c,nKvHeads:l,headDim:d,ffn:f,ropeTheta:m,eps:h,...this.archFlags()};this.applyMrope(g,t,n.length),g.ropeFactors=await this.getRopeFactors()??void 0;let b=fe.timingOn?(k,A)=>console.info(`[timing] ${k} ${(performance.now()-A).toFixed(0)} ms`):null,v=performance.now(),w=await this.embed(n,o);b?.("embed",v),v=performance.now(),fe.applyInjections(w,o,t,n.length,i);let y=await Promise.all(Array.from({length:p},(k,A)=>this.layerWeightsGpu(A)));b?.("poids des couches",v),v=performance.now();let _=await this.getFinalNormGpu(),G=await this.getProjectionQ8(o);b?.("norme finale + tete de projection",v),v=performance.now();let x=await this.engine.decodeTopKQ8(w,g,y,t,_,e,G,this.projVocab,a,s,u.config.finalLogitSoftcap??0);return b?.("forward + top-k",v),x}get batchAvailable(){return!this.engine.kvQuant&&!this.manifest.config.mropeSections&&this.engine.gemvMOk}async topKBatch(n,t,e,a,s){let i=this.manifest,{d:u,nHeads:o,nKvHeads:c,headDim:l,ffn:d,blockCount:f,ropeTheta:p,rmsEps:m}=i.config,h={seq:n.length,d:u,nHeads:o,nKvHeads:c,headDim:l,ffn:d,ropeTheta:p,eps:m,...this.archFlags()};h.ropeFactors=await this.getRopeFactors()??void 0;let g=await this.embed(n,u),b=await Promise.all(Array.from({length:f},(y,_)=>this.layerWeightsGpu(_))),v=await this.getFinalNormGpu(),w=await this.getProjectionQ8(u);return this.engine.decodeTopKBatch(g,h,b,t,e,v,w,this.projVocab,a,s,i.config.finalLogitSoftcap??0)}async debugHiddenPerLayer(n){let t=this.manifest,{d:e,nHeads:a,nKvHeads:s,headDim:i,ffn:u,blockCount:o,ropeTheta:c,rmsEps:l}=t.config,f={seq:n.length,d:e,nHeads:a,nKvHeads:s,headDim:i,ffn:u,ropeTheta:c,eps:l,...this.archFlags()};f.ropeFactors=await this.getRopeFactors()??void 0;let p=await this.embed(n,e),m=[];for(let h=0;h<o;h++)p=await this.engine.layerForward(p,f,await this.layerWeights(h),!0),m.push(Float32Array.from(p));return m}};fe.timingOn=(()=>{try{return z("timing")==="1"}catch{return!1}})(),fe.ropeNormOn=(()=>{try{return z("ropenorm")!=="0"}catch{return!0}})(),fe.unpermOn=(()=>{try{return z("unperm")!=="0"}catch{return!0}})(),fe.embedCpuOn=(()=>{try{return z("embedcpu")!=="0"}catch{return!0}})(),fe.EMBED_CPU={Q4_K:ve,Q8_0:vt,Q5_0:wt,Q4_0:yt,Q5_K:kt,Q6_K:Be,Q3_K:xt,Q4_1:_t,PQ2_0:Te},fe.ropeFactorsOn=(()=>{try{return z("ropefactors")!=="0"}catch{return!0}})();_e=fe});var Le,qe,dt=V(()=>{"use strict";tt();Ve();st();Le=class Le extends _e{constructor(t,e,a){super(t,e,a);this.kv=new Map;this.kvSession=""}async loadAhead(){return 0}get fixedPrecision(){return!0}get supportsQ4(){return!1}get supportsQ8(){return!1}get supportsQ3(){return!1}get nativePrecision(){return"q8"}get precision(){return"q8"}get isMixedNative(){return!1}get kvQuant(){return!1}setKvQuant(t){}setWeightPrecision(t){if(t!=="q8")throw new Error(`pr\xE9cision ${t} : fix\xE9e par le fichier pour ce mod\xE8le`)}get batchAvailable(){return!1}get precisionLabel(){let t=new Set;for(let[e,a]of Object.entries(this.manifest.tensors)){if(!e.startsWith("blk.")||a.shape.length<2||/^(F32|F16|BF16)$/.test(a.type))continue;let s=a.type==="Q4_K"&&this.engine.kqOk&&!Le.q4Requant&&a.shape[0]%256===0,i=a.type==="Q6_K"&&this.engine.kqOk&&Le.q6Native&&a.shape[0]%256===0,u=a.type==="PQ2_0"&&this.engine.pq2NativeOk&&a.shape[0]%128===0,o=Le.q4Requant&&/^Q4_(K|0|1)$/.test(a.type);t.add(s||i||u?a.type:o?"int4":"int8")}return[...t].sort().join(" + ")||"int8"}async mat(t,e,a){let s=this.manifest.tensors[t],i=e??await this.rawTensor(t),u=a??s.nElems;if(this.engine.kqOk&&!Le.q4Requant&&s.shape[0]%256===0&&(s.type==="Q4_K"||s.type==="Q6_K"&&Le.q6Native))return this.engine.uploadKq(s.type,i);if(s.type==="PQ2_0"&&await this.engine.ensureFamily("pq2"),s.type==="PQ2_0"&&this.engine.pq2NativeOk&&s.shape[0]%128===0)return this.engine.uploadKq("PQ2_0",i);let c=this.engine.dequantizeToGpu(s.type,i,u),l=Le.q4Requant&&(s.type==="Q4_K"||s.type==="Q4_0"||s.type==="Q4_1")?this.engine.f32ToQ4Gpu(c,u):this.engine.f32ToQ8Gpu(c,u);return c.destroy?.(),l}up(t){return this.engine.uploadGpu(t)}layerBytes(t){let e=new Array(t).fill(0);for(let[a,s]of Object.entries(this.manifest.tensors)){let i=a.match(/^blk\.(\d+)\./);i&&Number(i[1])<t&&(e[Number(i[1])]+=s.bytes)}return e}dropLayerBytes(t){for(let e of this.rawCache.keys())e.startsWith(`blk.${t}.`)&&this.rawCache.delete(e);this.layerSpan.delete(t)}async embed(t,e){let a=this.manifest.tensors["token_embd.weight"],s=a.type==="Q6_K"?Be:a.type==="Q4_K"?ve:a.type==="PQ2_0"?(l,d)=>Te(l,d*2):null;if(!s)return super.embed(t,e);let i=await this.rawTensor("token_embd.weight"),u=e/256*(a.type==="Q6_K"?210:a.type==="PQ2_0"?68:144),o=this.manifest.config.embedScale??1,c=new Float32Array(t.length*e);for(let l=0;l<t.length;l++){let d=s(i.subarray(t[l]*u,(t[l]+1)*u),e/256);for(let f=0;f<e;f++)c[l*e+f]=d[f]*o}return c}async getProjectionQ8(t){if(this.projQ8)return this.projQ8;let e=this.manifest.tensors["output.weight"]?"output.weight":"token_embd.weight",a=this.manifest.tensors[e];if(!["Q6_K","Q4_K","Q5_K","Q8_0","Q4_0","Q5_0"].includes(a.type))return super.getProjectionQ8(t);let i=a.nElems/t;this.projVocab=i;let u=await this.rawTensor(e),o=a.bytes/i;if(a.type==="Q6_K"&&this.engine.kqOk&&!Le.q4Requant&&Le.q6Native){let p=Math.max(1,Math.floor(this.engine.maxStorageBufferBindingSize*.9/o)),m=[];for(let h=0;h<i;h+=p){let g=Math.min(p,i-h);m.push({w:this.engine.uploadKq("Q6_K",u.subarray(h*o,(h+g)*o)),rows:g,r0:h})}return this.projQ8=m,m}let c=Math.max(1,Math.floor(Math.min(this.engine.maxStorageBufferBindingSize*.9,256<<20)/(t*4))),l=[],d=globalThis,f=this.engine.device.createBuffer({size:c*t*4,usage:d.GPUBufferUsage.STORAGE|d.GPUBufferUsage.COPY_DST|d.GPUBufferUsage.COPY_SRC});for(let p=0;p<i;p+=c){let m=Math.min(c,i-p);this.engine.dequantizeIntoGpu(a.type,u.subarray(p*o,(p+m)*o),m*t,f),l.push({w:this.engine.f32ToQ8Gpu(f,m*t),rows:m,r0:p}),await this.engine.settleGpu()}return f.destroy(),e==="output.weight"&&this.rawCache.delete(e),this.projQ8=l,l}ensureKv(t,e,a){let s=this.kv.get(t);if(s&&s.cap>=e)return s;let i=Math.max(e,(s?.cap??0)+1024,1024),u=globalThis,o=()=>this.engine.device.createBuffer({size:i*a*4,usage:u.GPUBufferUsage.STORAGE|u.GPUBufferUsage.COPY_DST|u.GPUBufferUsage.COPY_SRC}),c=o(),l=o();if(s){let f=this.engine.device.createCommandEncoder();f.copyBufferToBuffer(s.k,0,c,0,s.cap*a*4),f.copyBufferToBuffer(s.v,0,l,0,s.cap*a*4),this.engine.device.queue.submit([f.finish()]),s.k.destroy?.(),s.v.destroy?.()}let d={k:c,v:l,cap:i};return this.kv.set(t,d),d}resetState(){for(let t of this.kv.values())t.k.destroy?.(),t.v.destroy?.();this.kv.clear(),this.kvSession=""}reset(){this.resetState(),super.reset()}kvLiveSession(){return this.visionSegments.length?"":this.kvSession}async prepare(t,e,a){(a!==this.kvSession||e===0)&&(this.resetState(),this.kvSession=a);let{d:s}=this.manifest.config,[i,u,o]=await Promise.all([this.embed(t,s),this.prepareInputs(t),this.getProjectionQ8(s)]);return await this.getFinalNormGpu(),{embeds:i,extra:u,tiles:o}}recordTopK(t,e,a,s,i,u,o=64){let c=this.engine,l=this.manifest.config.finalLogitSoftcap??0;if(l>0){let p=c.uniform([s],{offset:4,value:l});c.recordPass(t,"softcap_logits",[p,a],c.grid1D(s)),e.push(p)}if(u&&u!==1&&i.length){let p=Uint32Array.from(i),m=c.storage(Math.max(16,p.byteLength));e.push(m),c.device.queue.writeBuffer(m,0,p);let h=c.uniform([p.length],{offset:4,value:u});c.recordPass(t,"penalize_logits",[h,m,a],c.grid1D(p.length)),e.push(h)}let d=c.storage(o*2*4);e.push(d);let f=c.uniform([s,o]);return e.push(f),c.recordPass(t,c.topKParOk?"top_k_par":"top_k",[f,a,d],[1,1,1]),d}recordHead(t,e,a,s,i){let u=this.engine,{d:o}=this.manifest.config,c=this.projVocab,l=u.storage(s*c*4);e.push(l);for(let d of i){let f=u.recMM(t,e,a,d.w,s,o,d.rows,!1);for(let p=0;p<s;p++)t.copyBufferToBuffer(f,p*d.rows*4,l,(p*c+d.r0)*4,d.rows*4)}return l}async readTopKs(t,e,a=64){let s=this.engine,i=globalThis,u=s.device.createBuffer({size:e.length*a*8,usage:i.GPUBufferUsage.COPY_DST|i.GPUBufferUsage.MAP_READ});e.forEach((c,l)=>t.copyBufferToBuffer(c,0,u,l*a*8,a*8)),s.device.queue.submit([t.finish()]),await u.mapAsync(i.GPUMapMode.READ);let o=new Uint32Array(u.getMappedRange().slice(0));return u.unmap(),u.destroy(),e.map((c,l)=>({ids:o.slice(l*2*a,l*2*a+a),vals:new Float32Array(o.buffer,(l*2*a+a)*4,a)}))}async topKKV(t,e,a,s,i){let u=this.engine,{embeds:o,extra:c,tiles:l}=await this.prepare(t,e,a),d=[],f=u.encoder(),p=this.recordForward(f,d,o,c,t.length,e),m=this.recordHead(f,d,p,1,l),h=this.recordTopK(f,d,m,this.projVocab,s,i),[g]=await this.readTopKs(f,[h]);return u.release(d),g}async logitsKV(t,e,a){let s=this.engine,i=_e.timingOn?(v,w)=>console.info(`[timing:graph] ${v} ${(performance.now()-w).toFixed(1)} ms`):null,u=performance.now(),{embeds:o,extra:c,tiles:l}=await this.prepare(t,e,a);i?.("pr\xE9paration CPU",u),u=performance.now();let d=this.projVocab,f=[],p=s.encoder(),m=this.recordForward(p,f,o,c,t.length,e),h=this.recordHead(p,f,m,1,l);i?.(`enregistrement (${f.length} buffers)`,u),u=performance.now(),s.device.queue.submit([p.finish()]);let g=await s.readBack(h,d*4);i?.("GPU (submit \u2192 readback)",u),s.release(f);let b=this.manifest.config.finalLogitSoftcap??0;if(b>0)for(let v=0;v<g.length;v++)g[v]=b*Math.tanh(g[v]/b);return g}};Le.q4Requant=(()=>{try{return z("q4req")==="1"}catch{return!1}})(),Le.q6Native=(()=>{try{return z("q6k")==="1"}catch{return!1}})();qe=Le});var Zi,gr,es=V(()=>{"use strict";tt();Ve();qt();dt();Ye();Zi="per_layer_token_embd.weight",gr=class extends qe{constructor(t,e,a){super(t,e,a);this.layers=[];this.ones256=null;this.ones512=null;this.ropeFf=null;this.pleNormW=null;this.pleChunks=new Map;this.pleProjCache=null;if(!a.config.gemma4)throw new Error("Gemma4Model : manifeste sans config gemma4")}get g4(){return this.manifest.config.gemma4}async loadLayer(t){await this.ensureLayerSpan(t);let e=`blk.${t}`,a=t<this.g4.nLayerKv,s=async A=>this.up(await this.dequant(`${e}.${A}.weight`)),[i,u,o,c,l,d,f]=await Promise.all([s("attn_norm"),s("attn_q_norm"),a?s("attn_k_norm"):Promise.resolve(void 0),s("post_attention_norm"),s("ffn_norm"),s("post_ffw_norm"),s("post_norm")]),p=this.manifest.tensors[`${e}.layer_output_scale.weight`]?(await this.dequant(`${e}.layer_output_scale.weight`))[0]:1,m=await this.mat(`${e}.attn_q.weight`),h=a?await this.mat(`${e}.attn_k.weight`):void 0,g=a&&this.manifest.tensors[`${e}.attn_v.weight`]?await this.mat(`${e}.attn_v.weight`):void 0,b=await this.mat(`${e}.attn_output.weight`),v=await this.mat(`${e}.ffn_gate.weight`),w=await this.mat(`${e}.ffn_up.weight`),y=await this.mat(`${e}.ffn_down.weight`),_=await this.mat(`${e}.inp_gate.weight`),G=await this.mat(`${e}.proj.weight`),x=await this.pleProjection(t);this.dropLayerBytes(t);let k=this.manifest.tensors[`${e}.ffn_gate.weight`].shape[1];return{attnNorm:i,qNorm:u,kNorm:o,postAttnNorm:c,ffnNorm:l,postFfnNorm:d,postNorm:f,wq:m,wk:h,wv:g,wo:b,wgate:v,wup:w,wdown:y,inpGate:_,proj:G,wPle:x,outScale:p,ffn:k}}async pleProjection(t){let e="per_layer_model_proj.weight",a=this.manifest.tensors[e],{d:s}=this.manifest.config,i=this.g4.perLayer;this.pleProjCache||(this.pleProjCache=await this.rawTensor(e));let u=this.pleProjCache,o=i*s,c=new Float32Array(o),l=1/Math.sqrt(s);if(a.type==="BF16"){let p=new Uint16Array(u.buffer,u.byteOffset+t*o*2,o),m=new Uint32Array(c.buffer);for(let h=0;h<o;h++)m[h]=p[h]<<16;for(let h=0;h<o;h++)c[h]*=l}else if(a.type==="F32"){c.set(new Float32Array(u.buffer.slice(u.byteOffset+t*o*4,u.byteOffset+(t+1)*o*4)));for(let p=0;p<o;p++)c[p]*=l}else throw new Error(`Gemma 4 : per_layer_model_proj en ${a.type} non g\xE9r\xE9 (BF16/F32 attendus)`);let d=this.up(c),f=this.engine.f32ToQ8Gpu(d,o);return d.destroy?.(),f}async prewarmGpu(t){if(!this.engine.gemma4Ok)throw new ye("Gemma 4 is not available on this GPU (startup self-check failed, or ?gemma4=0).","Gemma 4 indisponible sur ce GPU (selfValidate, ou ?gemma4=0).");let{blockCount:e,d:a}=this.manifest.config,s=this.layerBytes(e),i=s.reduce((l,d)=>l+d,0),u=0;this.ones256=this.up(new Float32Array(this.g4.headDimSwa).fill(1)),this.ones512=this.up(new Float32Array(this.manifest.config.headDim).fill(1));let o=this.manifest.tensors["rope_freqs.weight"]?await this.dequant("rope_freqs.weight"):new Float32Array(this.manifest.config.headDim/2).fill(1);this.ropeFf=this.up(o);let c=await this.dequant("per_layer_proj_norm.weight");this.pleNormW=this.up(c.map(l=>l*Math.SQRT1_2));for(let l=0;l<e;l++)this.layers[l]=await this.loadLayer(l),await this.engine.settleGpu(),u+=s[l],t?.(u,i);this.pleProjCache=null,this.rawCache.delete("per_layer_model_proj.weight"),await this.getFinalNormGpu(),await this.getProjectionQ8(a),await this.engine.settleGpu()}async pleChunk(t){let e=this.pleChunks.get(t);if(e)return this.pleChunks.delete(t),this.pleChunks.set(t,e),e;let a=this.manifest.tensors[Zi],s=t*Ke,i=await this.source.bytes(a.offset+s,Math.min(Ke,a.bytes-s));return this.pleChunks.set(t,i),this.pleChunks.size>32&&this.pleChunks.delete(this.pleChunks.keys().next().value),i}async pleRow(t){let e=this.manifest.tensors[Zi],a=e.shape[0],s=e.type==="Q6_K"?{blockBytes:210,dequant:Be}:e.type==="Q4_K"?{blockBytes:144,dequant:ve}:null;if(!s)throw new Error(`Gemma 4 : table PLE en ${e.type} non g\xE9r\xE9e (Q6_K ou Q4_K attendu)`);let i=a/256*s.blockBytes,u=t*i,o=Math.floor(u/Ke),c=Math.floor((u+i-1)/Ke),l;if(o===c)l=(await this.pleChunk(o)).subarray(u-o*Ke,u-o*Ke+i);else{let p=await this.pleChunk(o),m=await this.pleChunk(c);l=new Uint8Array(i);let h=c*Ke-u;l.set(p.subarray(u-o*Ke),0),l.set(m.subarray(0,i-h),h)}let d=s.dequant(l,a/256),f=Math.sqrt(this.g4.perLayer)*Math.SQRT1_2;for(let p=0;p<d.length;p++)d[p]*=f;return d}async pleInputs(t){let e=this.manifest.config.blockCount,a=this.g4.perLayer,s=t.length,i=new Float32Array(e*s*a);for(let u=0;u<s;u++){let o=await this.pleRow(t[u]);for(let c=0;c<e;c++)i.set(o.subarray(c*a,(c+1)*a),(c*s+u)*a)}return i}prepareInputs(t){return this.pleInputs(t)}unload(){this.resetState();for(let t of this.layers)for(let e of Object.values(t))typeof e!="number"&&_e.destroyWeight(e);this.layers=[];for(let t of[this.ones256,this.ones512,this.ropeFf,this.pleNormW])t?.destroy?.();this.pleChunks.clear(),super.unload()}recordForward(t,e,a,s,i,u,o,c){let l=this.engine,d=this.manifest.config,f=this.g4,{d:p,nHeads:m,nKvHeads:h,rmsEps:g}=d,b=f.perLayer,v=u+i,w=A=>{let U=l.storage(A.byteLength);return l.device.queue.writeBuffer(U,0,A),e.push(U),U},y=w(a),_=y,G=w(s);for(let A=0;A<d.blockCount;A++){let U=e.length,P=this.layers[A],B=(J,re,te)=>(c&&c.layer===A&&c.out.set(J,{buf:re,cols:te}),re),F=f.swa[A],q=F?f.headDimSwa:d.headDim,S=F?f.ropeThetaSwa:d.ropeTheta,M=m*q,O=h*q,R=(J,re,te)=>F?l.recRope(t,e,J,re,q,te,u,S,!1):l.recRopeFactors(t,e,J,this.ropeFf,re,q,te,u,S,!1),D=l.storage(i*b*4);e.push(D),t.copyBufferToBuffer(G,A*i*b*4,D,0,i*b*4);let C=l.recRmsnorm(t,e,l.recMM(t,e,_,P.wPle,i,p,b,!1),this.pleNormW,i,b,g),$=B("inp_per_layer (permuted) (cont) (view)",l.recBinary(t,e,"add",C,D,i*b),b);A===0&&B("inp_scaled",y,p);let N=B(`attn_norm-${A}`,l.recRmsnorm(t,e,y,P.attnNorm,i,p,g),p),ne=l.recMM(t,e,N,P.wq,i,p,M,!1);ne=R(l.recRmsnorm(t,e,ne,P.qNorm,i*m,q,g),i*m,m);let ae=f.kvSrc[A],ie=this.ensureKv(ae,v,O);if(ae===A){let J=l.recMM(t,e,N,P.wk,i,p,O,!1),re=P.wv?l.recMM(t,e,N,P.wv,i,p,O,!1):J,te=R(l.recRmsnorm(t,e,J,P.kNorm,i*h,q,g),i*h,h),oe=l.recRmsnorm(t,e,re,F?this.ones256:this.ones512,i*h,q,g);t.copyBufferToBuffer(te,0,ie.k,u*O*4,i*O*4),t.copyBufferToBuffer(oe,0,ie.v,u*O*4,i*O*4)}let ue=B(`kqv_out-${A}`,l.recAttention(t,e,ne,ie.k,ie.v,i,m,h,q,v,u,1,0,F?f.window:0),M),j=l.recRmsnorm(t,e,l.recMM(t,e,ue,P.wo,i,M,p,!1),P.postAttnNorm,i,p,g),I=B(`attn_out-${A}`,l.recBinary(t,e,"add",j,y,i*p),p),T=P.ffn,L=l.recRmsnorm(t,e,I,P.ffnNorm,i,p,g),Q=l.recBinary(t,e,"geglu",l.recMM(t,e,L,P.wgate,i,p,T,!1),l.recMM(t,e,L,P.wup,i,p,T,!1),i*T),H=l.recRmsnorm(t,e,B(`ffn_out-${A}`,l.recMM(t,e,Q,P.wdown,i,T,p,!1),p),P.postFfnNorm,i,p,g),K=B(`pe_in-${A}`,l.recBinary(t,e,"add",H,I,i*p),p),E=l.recBinary(t,e,"geglu",l.recMM(t,e,K,P.inpGate,i,p,b,!1),$,i*b),W=B(`per_layer_embd_out-${A}`,l.recRmsnorm(t,e,l.recMM(t,e,E,P.proj,i,b,p,!1),P.postNorm,i,p,g),p),ee=l.recBinary(t,e,"add",K,W,i*p);y=P.outScale!==1?l.recScale(t,e,ee,P.outScale,i*p):ee,B(`l_out-${A}`,y,p),o?.push(y),!o&&!c&&l.recycleStorage(e.slice(U).filter(J=>J!==y))}let x=l.recRmsnorm(t,e,y,this.finalNormGpu,i,p,g),k=l.storage(p*4);return e.push(k),t.copyBufferToBuffer(x,(i-1)*p*4,k,0,p*4),k}async debugLayerOutputs(t){let e=this.engine,{embeds:a,extra:s}=await this.prepare(t,0,"debug-layers"),{d:i}=this.manifest.config,u=[],o=[],c=e.device.createCommandEncoder();this.recordForward(c,u,a,s,t.length,0,o),e.device.queue.submit([c.finish()]);let l=[];for(let d of o)l.push(await e.readBack(d,t.length*i*4));return e.release(u),l}async debugLayerSteps(t,e){let a=this.engine,{embeds:s,extra:i}=await this.prepare(t,0,"debug-steps"),u=[],o={layer:e,out:new Map},c=a.device.createCommandEncoder();this.recordForward(c,u,s,i,t.length,0,void 0,o),a.device.queue.submit([c.finish()]);let l=new Map;for(let[d,{buf:f,cols:p}]of o.out)l.set(d,{data:await a.readBack(f,t.length*p*4),cols:p});return a.release(u),l}}});function af(r,n){let t={Q4_K:144,Q5_K:176,Q6_K:210,Q8_K:292},e={Q8_0:34,Q4_0:18,Q4_1:20,Q5_0:22,Q5_1:24};if(t[r])return n/256*t[r];if(e[r])return n/32*e[r];if(r==="F16"||r==="BF16")return n*2;if(r==="F32")return n*4;throw new Error(`Spark : type ${r} non g\xE9r\xE9 pour attn_qkv`)}var br,ts=V(()=>{"use strict";tt();dt();Ye();br=class extends qe{constructor(t,e,a){super(t,e,a);this.layers=[];if(!a.config.spark)throw new Error("SparkModel : manifeste sans config spark")}get sp(){return this.manifest.config.spark}async loadLayer(t){await this.ensureLayerSpan(t);let e=`blk.${t}`,{d:a,nHeads:s,nKvHeads:i,headDim:u}=this.manifest.config,[o,c]=await Promise.all([this.dequant(`${e}.attn_norm.weight`).then(A=>this.up(A)),this.dequant(`${e}.ffn_norm.weight`).then(A=>this.up(A))]),l=`${e}.attn_qkv.weight`,d=this.manifest.tensors[l],f=await this.rawTensor(l),p=af(d.type,a),m=s*u,h=i*u,g=(A,U)=>this.mat(l,f.subarray(A*p,(A+U)*p),U*a),b=await g(0,m),v=await g(m,h),w=await g(m+h,h),y=await this.mat(`${e}.attn_gate.weight`),_=await this.mat(`${e}.attn_output.weight`),G=await this.mat(`${e}.ffn_gate.weight`),x=await this.mat(`${e}.ffn_up.weight`),k=await this.mat(`${e}.ffn_down.weight`);return this.dropLayerBytes(t),{attnNorm:o,ffnNorm:c,wq:b,wk:v,wv:w,wg:y,wo:_,wgate:G,wup:x,wdown:k}}async prewarmGpu(t){if(!this.engine.sparkOk)throw new ye("Spark-X2.5 is not available on this GPU (startup self-check failed, or ?spark=0).","Spark-X2.5 indisponible sur ce GPU (selfValidate, ou ?spark=0).");let{blockCount:e,d:a}=this.manifest.config,s=this.layerBytes(e),i=s.reduce((o,c)=>o+c,0),u=0;for(let o=0;o<e;o++)this.layers[o]=await this.loadLayer(o),await this.engine.settleGpu(),u+=s[o],t?.(u,i);await this.getFinalNormGpu(),await this.getProjectionQ8(a),await this.engine.settleGpu()}prepareInputs(){return Promise.resolve(null)}unload(){this.resetState();for(let t of this.layers)for(let e of Object.values(t))_e.destroyWeight(e);this.layers=[],super.unload()}recordForward(t,e,a,s,i,u,o){let c=this.engine,l=this.manifest.config,d=this.sp,{d:f,nHeads:p,nKvHeads:m,headDim:h,ffn:g,rmsEps:b}=l,v=p*h,w=m*h,y=u+i,_=c.storage(a.byteLength);e.push(_),c.device.queue.writeBuffer(_,0,a);let G=_;for(let A=0;A<l.blockCount;A++){let U=e.length,P=this.layers[A],B=d.swa[A],F=B?d.ropeThetaSwa:l.ropeTheta,q=B?d.nRotSwa:d.nRot,S=(j,I)=>q>=h?c.recRope(t,e,j,i*I,h,I,u,F,!1):c.recRopePartial(t,e,j,i*I,h,I,u,F,q),M=c.recRmsnorm(t,e,G,P.attnNorm,i,f,b),O=S(c.recMM(t,e,M,P.wq,i,f,v,!1),p),R=S(c.recMM(t,e,M,P.wk,i,f,w,!1),m),D=c.recMM(t,e,M,P.wv,i,f,w,!1),C=this.ensureKv(A,y,w);t.copyBufferToBuffer(R,0,C.k,u*w*4,i*w*4),t.copyBufferToBuffer(D,0,C.v,u*w*4,i*w*4);let $=c.recAttention(t,e,O,C.k,C.v,i,p,m,h,y,u,1/Math.sqrt(h),0,B?d.window:0),N=c.recMM(t,e,M,P.wg,i,f,p,!1),ne=c.recHeadGate(t,e,$,N,i*v,h),ae=c.recBinary(t,e,"add",c.recMM(t,e,ne,P.wo,i,v,f,!1),G,i*f),ie=c.recRmsnorm(t,e,ae,P.ffnNorm,i,f,b),ue=c.recBinary(t,e,"geglu",c.recMM(t,e,ie,P.wgate,i,f,g,!1),c.recMM(t,e,ie,P.wup,i,f,g,!1),i*g);G=c.recBinary(t,e,"add",c.recMM(t,e,ue,P.wdown,i,g,f,!1),ae,i*f),o?.push(G),o||c.recycleStorage(e.slice(U).filter(j=>j!==G))}let x=c.recRmsnorm(t,e,G,this.finalNormGpu,i,f,b),k=c.storage(f*4);return e.push(k),t.copyBufferToBuffer(x,(i-1)*f*4,k,0,f*4),k}async debugLayerOutputs(t){let e=this.engine,{embeds:a}=await this.prepare(t,0,"debug-layers"),{d:s}=this.manifest.config,i=[],u=[],o=e.device.createCommandEncoder();this.recordForward(o,i,a,null,t.length,0,u),e.device.queue.submit([o.finish()]);let c=[];for(let l of u)c.push(await e.readBack(l,t.length*s*4));return e.release(i),c}}});var vr,rs=V(()=>{"use strict";tt();dt();Ye();vr=class extends qe{constructor(t,e,a){super(t,e,a);this.layers=[];this.finalNormW=null;let s=a.config.k2h;if(!s)throw new Error("K2hModel : manifeste sans config k2h");if(s.nExpert>0)throw new Error("K2-Horizon : variante \xE0 experts (MoE/MoVA) non g\xE9r\xE9e \u2014 seul le mod\xE8le dense l'est");if(a.tensors["blk.0.attn_q_norm.weight"]||a.tensors["blk.0.attn_gate.weight"])throw new Error("K2-Horizon : q/k norm ou porte d'attention non g\xE9r\xE9es")}get groups(){return this.manifest.config.k2h.normGroups}async loadLayer(t){await this.ensureLayerSpan(t);let e=`blk.${t}`,a=async i=>this.up(await this.dequant(`${e}.${i}.weight`)),s={attnNorm:await a("attn_norm"),ffnNorm:await a("ffn_norm"),wq:await this.mat(`${e}.attn_q.weight`),wk:await this.mat(`${e}.attn_k.weight`),wv:await this.mat(`${e}.attn_v.weight`),wo:await this.mat(`${e}.attn_output.weight`),wgate:await this.mat(`${e}.ffn_gate.weight`),wup:await this.mat(`${e}.ffn_up.weight`),wdown:await this.mat(`${e}.ffn_down.weight`)};return this.dropLayerBytes(t),s}async prewarmGpu(t){if(!this.engine.k2hOk)throw new ye("K2-Horizon is not available on this GPU (startup self-check failed, or ?k2h=0).","K2-Horizon indisponible sur ce GPU (selfValidate, ou ?k2h=0).");let{blockCount:e,d:a}=this.manifest.config,s=this.layerBytes(e),i=s.reduce((o,c)=>o+c,0),u=0;for(let o=0;o<e;o++)this.layers[o]=await this.loadLayer(o),await this.engine.settleGpu(),u+=s[o],t?.(u,i);this.finalNormW=this.up(await this.dequant("output_norm.weight")),await this.getProjectionQ8(a),await this.engine.settleGpu()}prepareInputs(){return Promise.resolve(null)}unload(){this.resetState();for(let t of this.layers)for(let e of Object.values(t))_e.destroyWeight(e);this.layers=[],this.finalNormW?.destroy?.(),super.unload()}recordForward(t,e,a,s,i,u){let o=this.engine,c=this.manifest.config,{d:l,nHeads:d,nKvHeads:f,headDim:p,ffn:m,rmsEps:h,ropeTheta:g}=c,b=this.groups,v=d*p,w=f*p,y=u+i,_=o.storage(a.byteLength);e.push(_),o.device.queue.writeBuffer(_,0,a);let G=_;for(let A=0;A<c.blockCount;A++){let U=e.length,P=this.layers[A],B=o.recRmsnormGrouped(t,e,G,P.attnNorm,i,l,b,h),F=o.recRope(t,e,o.recMM(t,e,B,P.wq,i,l,v,!1),i*d,p,d,u,g,!1),q=o.recRope(t,e,o.recMM(t,e,B,P.wk,i,l,w,!1),i*f,p,f,u,g,!1),S=o.recMM(t,e,B,P.wv,i,l,w,!1),M=this.ensureKv(A,y,w);t.copyBufferToBuffer(q,0,M.k,u*w*4,i*w*4),t.copyBufferToBuffer(S,0,M.v,u*w*4,i*w*4);let O=o.recAttention(t,e,F,M.k,M.v,i,d,f,p,y,u,1/Math.sqrt(p),0,0),R=o.recBinary(t,e,"add",o.recMM(t,e,O,P.wo,i,v,l,!1),G,i*l),D=o.recRmsnormGrouped(t,e,R,P.ffnNorm,i,l,b,h),C=o.recBinary(t,e,"swiglu",o.recMM(t,e,D,P.wgate,i,l,m,!1),o.recMM(t,e,D,P.wup,i,l,m,!1),i*m);G=o.recBinary(t,e,"add",o.recMM(t,e,C,P.wdown,i,m,l,!1),R,i*l),o.recycleStorage(e.slice(U).filter($=>$!==G))}let x=o.recRmsnormGrouped(t,e,G,this.finalNormW,i,l,b,h),k=o.storage(l*4);return e.push(k),t.copyBufferToBuffer(x,(i-1)*l*4,k,0,l*4),k}}});var yr,wr,ns=V(()=>{"use strict";tt();Ve();dt();st();Ye();yr=class yr extends qe{constructor(t,e,a){super(t,e,a);this.layers=[];this.hd=null;this.mtp=null;this.convState=new Map;this.ssmState=new Map;this.convSnap=new Map;this.ssmSnap=new Map;this.hLast=null;this.hVerify=null;if(!a.config.qwen35)throw new Error("Qwen35Model : manifeste sans config qwen35")}get recurrentState(){return!0}get q(){return this.manifest.config.qwen35}get nLayer(){return this.q.nLayer}isRecurrent(t){return(t+1)%this.q.fullAttnInterval!==0}get ssm(){let t=this.q.dState,e=this.q.nGroup,a=this.q.dtRank;return{S:t,Hk:e,Hv:a,kOff:e*t,vOff:2*e*t,C:2*e*t+a*t,dInner:a*t}}async splitQGate(t){let e=await this.rawTensor(t),{nHeads:a,headDim:s,d:i}=this.manifest.config,u=2*a*s,o=e.byteLength/u;if(!Number.isInteger(o))throw new Error(`${t} : lignes non uniformes`);let c=new Uint8Array(a*s*o),l=new Uint8Array(a*s*o);for(let f=0;f<a;f++){let p=f*2*s*o,m=f*s*o,h=s*o;c.set(e.subarray(p,p+h),m),l.set(e.subarray(p+h,p+2*h),m)}let d=a*s*i;return[await this.mat(t,c,d),await this.mat(t,l,d)]}async splitEh(t){let e=await this.rawTensor(t),{d:a}=this.manifest.config,s=e.byteLength/a,i=s/2;if(!Number.isInteger(i))throw new Error(`${t} : lignes non coupables en deux`);let u=new Uint8Array(a*i),o=new Uint8Array(a*i);for(let c=0;c<a;c++)u.set(e.subarray(c*s,c*s+i),c*i),o.set(e.subarray(c*s+i,(c+1)*s),c*i);return[await this.mat(t,u,a*a),await this.mat(t,o,a*a)]}async loadAttn(t){let e=async i=>this.up(await this.dequant(`${t}.${i}`)),[a,s]=await this.splitQGate(`${t}.attn_q.weight`);return{wq:a,wqGate:s,wk:await this.mat(`${t}.attn_k.weight`),wv:await this.mat(`${t}.attn_v.weight`),wo:await this.mat(`${t}.attn_output.weight`),qNorm:await e("attn_q_norm.weight"),kNorm:await e("attn_k_norm.weight")}}async loadLayer(t){await this.ensureLayerSpan(t);let e=`blk.${t}`,a=async u=>this.up(await this.dequant(`${e}.${u}`)),s=this.isRecurrent(t),i={recurrent:s,attnNorm:await a("attn_norm.weight"),ffnNorm:await a("post_attention_norm.weight")};return this.q.moe?i.moe={router:await a("ffn_gate_inp.weight"),gateExps:await this.experts(`${e}.ffn_gate_exps.weight`),upExps:await this.experts(`${e}.ffn_up_exps.weight`),downExps:await this.experts(`${e}.ffn_down_exps.weight`),shGate:await this.mat(`${e}.ffn_gate_shexp.weight`),shUp:await this.mat(`${e}.ffn_up_shexp.weight`),shDown:await this.mat(`${e}.ffn_down_shexp.weight`),shInp:await a("ffn_gate_inp_shexp.weight")}:(i.wgate=await this.mat(`${e}.ffn_gate.weight`),i.wup=await this.mat(`${e}.ffn_up.weight`),i.wdown=await this.mat(`${e}.ffn_down.weight`)),s?(i.wqkv=await this.mat(`${e}.attn_qkv.weight`),i.wz=await this.mat(`${e}.attn_gate.weight`),i.walpha=await this.mat(`${e}.ssm_alpha.weight`),i.wbeta=await this.mat(`${e}.ssm_beta.weight`),i.conv=await a("ssm_conv1d.weight"),i.dt=await a("ssm_dt.bias"),i.A=await a("ssm_a"),i.ssmNorm=await a("ssm_norm.weight"),i.wout=await this.mat(`${e}.ssm_out.weight`)):i.attn=await this.loadAttn(e),this.dropLayerBytes(t),i}async experts(t){let e=this.manifest.tensors[t];if(e.type!=="Q4_K"&&e.type!=="Q6_K"||e.shape[0]%256!==0)throw new Error(`MoE : ${t} en ${e.type} (k = ${e.shape[0]}) non g\xE9r\xE9 \u2014 Q4_K/Q6_K, k multiple de 256`);return this.engine.uploadKq(e.type,await this.rawTensor(t))}async loadMtp(){let t=this.nLayer,e=`blk.${t}`;if(!this.manifest.tensors[`${e}.nextn.eh_proj.weight`]||!this.manifest.tensors[`${e}.attn_q.weight`])return null;await this.ensureLayerSpan(t);let a=async c=>this.up(await this.dequant(c)),[s,i]=await this.splitEh(`${e}.nextn.eh_proj.weight`),u=this.manifest.tensors[`${e}.nextn.shared_head_norm.weight`]?`${e}.nextn.shared_head_norm.weight`:"output_norm.weight",o={we:s,wh:i,enorm:await a(`${e}.nextn.enorm.weight`),hnorm:await a(`${e}.nextn.hnorm.weight`),headNorm:await a(u),attnNorm:await a(`${e}.attn_norm.weight`),attn:await this.loadAttn(e),ffnNorm:await a(`${e}.post_attention_norm.weight`),wgate:await this.mat(`${e}.ffn_gate.weight`),wup:await this.mat(`${e}.ffn_up.weight`),wdown:await this.mat(`${e}.ffn_down.weight`)};return this.dropLayerBytes(t),o}async prewarmGpu(t){if(!this.engine.qwen35SsmOk)throw new ye("Qwen 3.5 is not available on this GPU (startup self-check failed, or ?qwen35ssm=0).","Qwen 3.5 indisponible sur ce GPU (selfValidate, ou ?qwen35ssm=0).");if(await this.engine.ensureFamiliesFor(this.manifest.tensors,{moe:!!this.q.moe,hadamard:this.manifest.metadata["prism.hadamard.version"]!==void 0}),this.q.moe&&!this.engine.moeOk)throw new ye("Mixture-of-experts models are not available on this GPU (MoE self-check failed, or ?moe=0).","Mod\xE8le \xE0 experts indisponible sur ce GPU (selfValidate MoE, ou ?moe=0).");this.loadHadamard();let{d:e}=this.manifest.config,a=this.layerBytes(this.nLayer),s=a.reduce((l,d)=>l+d,0),i=0;for(let l=0;l<this.nLayer;l++)this.layers[l]=await this.loadLayer(l),await this.engine.settleGpu(),i+=a[l],t?.(i,s);let u=!!this.hd&&[...this.hd.rot,...this.hd.inv].some(l=>l.startsWith(`blk.${this.nLayer}.`));yr.mtpOn&&this.engine.gemvMOk&&!this.q.moe&&!u&&(this.mtp=await this.loadMtp().catch(l=>(console.warn("[qwen35] couche MTP illisible, d\xE9codage classique :",l),null)),await this.engine.settleGpu()),await this.getFinalNormGpu(),await this.getProjectionQ8(e);let o=globalThis,c=l=>this.engine.device.createBuffer({size:l,usage:o.GPUBufferUsage.STORAGE|o.GPUBufferUsage.COPY_DST|o.GPUBufferUsage.COPY_SRC});this.hLast=c(e*4),this.hVerify=c(2*e*4),await this.engine.settleGpu()}resetState(){super.resetState();for(let t of[this.convState,this.ssmState,this.convSnap,this.ssmSnap]){for(let e of t.values())e.destroy?.();t.clear()}}zeroed(t){let e=globalThis;return this.engine.device.createBuffer({size:t,usage:e.GPUBufferUsage.STORAGE|e.GPUBufferUsage.COPY_DST|e.GPUBufferUsage.COPY_SRC})}stateFor(t,e,a){let s=t.get(e);return s||(s=this.zeroed(a),t.set(e,s)),s}prepareInputs(){return Promise.resolve(null)}loadHadamard(){let t=this.manifest.metadata,e=t["prism.hadamard.version"];if(e===void 0)return;let a=f=>{throw new Error(`prism.hadamard : ${f} \u2014 ce mod\xE8le ne peut pas tourner correctement ici.`)};Number(e)!==1&&a(`version ${String(e)} non g\xE9r\xE9e (1 seulement : t\xEAte explicite, pas de t\xEAte latente partag\xE9e)`),Number(t["prism.hadamard.block_size"])!==1024&&a(`bloc de ${String(t["prism.hadamard.block_size"])} (1 024 seulement)`),t["prism.hadamard.transform"]!=="normalized-sylvester-walsh-hadamard"&&a(`transform\xE9e \xAB ${String(t["prism.hadamard.transform"])} \xBB`),t["prism.hadamard.axis"]!=="input-last-dimension"&&a(`axe \xAB ${String(t["prism.hadamard.axis"])} \xBB`),this.q.moe&&a("mod\xE8le \xE0 experts"),this.engine.hadamardOk||a("rotation de Hadamard indisponible sur ce GPU (selfValidate)");let s=t["prism.hadamard.sign_widths"]??[],i=t["prism.hadamard.sign_values"]??[],u=new Map,o=0;for(let f of s){let p=Float32Array.from(i.slice(o,o+f));(p.length!==f||p.some(m=>m!==1&&m!==-1))&&a(`signes de largeur ${f} invalides`),u.set(f,p),o+=f}o!==i.length&&a("longueur des signes incoh\xE9rente");let{S:c,Hk:l,Hv:d}=this.ssm;this.hd={rot:new Set(t["prism.hadamard.weight_names"]??[]),inv:new Set(t["prism.hadamard.inverse_weight_names"]??[]),signsCpu:u,signs:new Map([...u].map(([f,p])=>[f,this.up(p)])),perm:t["prism.hadamard.gdn_v_grouped"]?{hd:c,nk:l,rep:d/l}:null},console.info(`[qwen35] prism.hadamard : ${this.hd.rot.size} poids repli\xE9s, ${this.hd.inv.size} table(s) latente(s), FWHT ${this.engine.fwhtOk?"rapide":"na\xEFve"}`)}rotIn(t,e,a,s,i,u,o=!1){if(!this.hd)return a;let c=u.filter(d=>this.hd.rot.has(d)).length;if(c===0)return a;if(c!==u.length)throw new Error(`prism.hadamard : ${u.join(", ")} partagent une entr\xE9e mais pas leur repliement`);let l=this.hd.signs.get(i);if(!l)throw new Error(`prism.hadamard : pas de signes pour la largeur ${i}`);return this.engine.recHadamard(t,e,a,s,i,l,o?this.hd.perm??void 0:void 0)}async embed(t,e){let a=await super.embed(t,e);if(!this.hd?.inv.has("token_embd.weight"))return a;let s=this.hd.signsCpu.get(e);if(!s)throw new Error(`prism.hadamard : pas de signes pour l'embedding (largeur ${e})`);for(let i=0;i<t.length;i++)a.set(en(a.subarray(i*e,(i+1)*e),s),i*e);return a}recordHead(t,e,a,s,i){let u=this.rotIn(t,e,a,s,this.manifest.config.d,["output.weight"]);return super.recordHead(t,e,u,s,i)}unload(){this.resetState();let t=a=>"destroy"in a||"codes"in a||"nib"in a||"kq"in a,e=a=>{for(let[s,i]of Object.entries(a))s==="recurrent"||!i||typeof i!="object"||(t(i)?_e.destroyWeight(i):e(i))};for(let a of this.layers)e(a);this.mtp&&e(this.mtp),this.layers=[],this.mtp=null,this.hLast?.destroy?.(),this.hVerify?.destroy?.(),super.unload()}recordAttn(t,e,a,s,i,u,o){let c=this.engine,{d:l,nHeads:d,nKvHeads:f,headDim:p,rmsEps:m,ropeTheta:h}=this.manifest.config,g=o+u,b=f*p,v=d*p,w=`blk.${i}`,y=this.rotIn(t,e,a,u,l,[`${w}.attn_q.weight`,`${w}.attn_k.weight`,`${w}.attn_v.weight`]),_=c.recMM(t,e,y,s.wq,u,l,v,!1),G=c.recMM(t,e,y,s.wqGate,u,l,v,!1),x=c.recMM(t,e,y,s.wk,u,l,b,!1),k=c.recMM(t,e,y,s.wv,u,l,b,!1);_=c.recRopePartial(t,e,c.recRmsnorm(t,e,_,s.qNorm,u*d,p,m),u*d,p,d,o,h,this.q.nRot);let A=c.recRopePartial(t,e,c.recRmsnorm(t,e,x,s.kNorm,u*f,p,m),u*f,p,f,o,h,this.q.nRot),U=this.ensureKv(i,g,b);t.copyBufferToBuffer(A,0,U.k,o*b*4,u*b*4),t.copyBufferToBuffer(k,0,U.v,o*b*4,u*b*4);let P=c.recAttention(t,e,_,U.k,U.v,u,d,f,p,g,o,1/Math.sqrt(p),0,0),B=c.storage(u*v*4);e.push(B),c.recordPass(t,"sigmoid",[G,B],c.grid1D(u*v));let F=this.rotIn(t,e,c.recBinary(t,e,"mul",P,B,u*v),u,v,[`${w}.attn_output.weight`]);return c.recMM(t,e,F,s.wo,u,v,l,!1)}recordLayers(t,e,a,s,i,u=!1){let o=this.engine,c=this.manifest.config,{d:l,ffn:d,rmsEps:f}=c,{S:p,Hk:m,Hv:h,kOff:g,vOff:b,C:v,dInner:w}=this.ssm,y=o.storage(a.byteLength);e.push(y),o.device.queue.writeBuffer(y,0,a);for(let _=0;_<this.nLayer;_++){let G=e.length,x=this.layers[_],k=`blk.${_}`,A=o.recRmsnorm(t,e,y,x.attnNorm,s,l,f),U;if(x.recurrent){let F=this.stateFor(this.convState,_,3*v*4),q=this.stateFor(this.ssmState,_,h*p*p*4),S=u?this.stateFor(this.convSnap,_,3*v*4):void 0,M=u?this.stateFor(this.ssmSnap,_,h*p*p*4):void 0,O=this.rotIn(t,e,A,s,l,[`${k}.attn_qkv.weight`,`${k}.attn_gate.weight`]),R=o.recMM(t,e,O,x.wqkv,s,l,v,!1),D=o.recMM(t,e,O,x.wz,s,l,w,!1),C=o.recMM(t,e,this.rotIn(t,e,A,s,l,[`${k}.ssm_alpha.weight`]),x.walpha,s,l,h,!1),$=o.recMM(t,e,this.rotIn(t,e,A,s,l,[`${k}.ssm_beta.weight`]),x.wbeta,s,l,h,!1),N=o.recQwen35Conv(t,e,R,x.conv,F,s,v,S,0),ne=o.recQwen35Gdn(t,e,N,C,$,x.dt,x.A,q,s,h,m,p,v,g,b,f,M,0),ae=o.recRmsnorm(t,e,ne,x.ssmNorm,s*h,p,f),ie=o.recBinary(t,e,"swiglu",D,ae,s*w);U=o.recMM(t,e,this.rotIn(t,e,ie,s,w,[`${k}.ssm_out.weight`],!0),x.wout,s,w,l,!1)}else U=this.recordAttn(t,e,A,x.attn,_,s,i);let P=o.recBinary(t,e,"add",y,U,s*l),B=o.recRmsnorm(t,e,P,x.ffnNorm,s,l,f);if(x.moe)y=o.recBinary(t,e,"add",P,this.recordMoe(t,e,B,x.moe,s),s*l);else{let F=this.rotIn(t,e,B,s,l,[`${k}.ffn_gate.weight`,`${k}.ffn_up.weight`]),q=o.recBinary(t,e,"swiglu",o.recMM(t,e,F,x.wgate,s,l,d,!1),o.recMM(t,e,F,x.wup,s,l,d,!1),s*d);y=o.recBinary(t,e,"add",P,o.recMM(t,e,this.rotIn(t,e,q,s,d,[`${k}.ffn_down.weight`]),x.wdown,s,d,l,!1),s*l)}o.recycleStorage(e.slice(G).filter(F=>F!==y)),o.flushAt(t,_,this.nLayer)}return o.recRmsnorm(t,e,y,this.finalNormGpu,s,l,f)}recordMoe(t,e,a,s,i){let u=this.engine,{d:o}=this.manifest.config,{nExpert:c,nUsed:l,ffExp:d,ffShexp:f,scale:p}=this.q.moe,m=u.recMM(t,e,a,s.router,i,o,c,!1),h=u.recMoeRoute(t,e,m,i,c,l,p),g=i>=8&&u.moeGemmOk?u.recMoeGroup(t,e,h.ids,i*l,c):null,b=(A,U,P,B,F)=>g?u.recMoeGemm(t,e,A,U,g,i*l,c,i,P,B,F):u.recMoeGemv(t,e,A,U,h.ids,i*l,P,B,F),v=b(a,s.gateExps,l,o,d),w=b(a,s.upExps,l,o,d),y=u.recBinary(t,e,"swiglu",v,w,i*l*d),_=b(y,s.downExps,1,d,o),G=u.recMoeSum(t,e,_,h.w,i,l,o),x=u.recMM(t,e,u.recBinary(t,e,"swiglu",u.recMM(t,e,a,s.shGate,i,o,f,!1),u.recMM(t,e,a,s.shUp,i,o,f,!1),i*f),s.shDown,i,f,o,!1),k=u.recMM(t,e,a,s.shInp,i,o,1,!1);return u.recBinary(t,e,"add",G,u.recHeadGate(t,e,x,k,i*o,o),i*o)}async topKKV(t,e,a,s,i){let u=this.engine,{embeds:o,extra:c,tiles:l}=await this.prepare(t,e,a),d=[],f=u.encoder(),p=this.recordForward(f,d,o,c,t.length,e),m=this.recordHead(f,d,p,1,l),h=this.recordTopK(f,d,m,this.projVocab,s,i),[g]=await this.readTopKs(f,[h]);return u.release(d),g}recordForward(t,e,a,s,i,u){let{d:o}=this.manifest.config,c=this.recordLayers(t,e,a,i,u),l=this.engine.storage(o*4);return e.push(l),t.copyBufferToBuffer(c,(i-1)*o*4,l,0,o*4),l}recordMtp(t,e,a,s,i,u){let o=this.engine,c=this.mtp,{d:l,ffn:d,rmsEps:f}=this.manifest.config,p=o.storage(s.byteLength);e.push(p),o.device.queue.writeBuffer(p,0,s);let m=o.recRmsnorm(t,e,p,c.enorm,i,l,f),h=o.recRmsnorm(t,e,a,c.hnorm,i,l,f),g=o.recBinary(t,e,"add",o.recMM(t,e,m,c.we,i,l,l,!1),o.recMM(t,e,h,c.wh,i,l,l,!1),i*l),b=o.recRmsnorm(t,e,g,c.attnNorm,i,l,f),v=o.recBinary(t,e,"add",g,this.recordAttn(t,e,b,c.attn,this.nLayer,i,u),i*l),w=o.recRmsnorm(t,e,v,c.ffnNorm,i,l,f),y=o.recBinary(t,e,"swiglu",o.recMM(t,e,w,c.wgate,i,l,d,!1),o.recMM(t,e,w,c.wup,i,l,d,!1),i*d),_=o.recBinary(t,e,"add",v,o.recMM(t,e,y,c.wdown,i,d,l,!1),i*l);return o.recRmsnorm(t,e,_,c.headNorm,i,l,f)}speculativeReady(){return!!this.mtp}async specPrefill(t,e,a,s,i){let u=this.engine,{d:o}=this.manifest.config,c=t.length,{embeds:l,tiles:d}=await this.prepare(t,e,a),f=[],p=u.encoder(),m=this.recordLayers(p,f,l,c,e),h=u.storage(o*4);f.push(h),p.copyBufferToBuffer(m,(c-1)*o*4,h,0,o*4);let g=e===0?1:0,b=c-g;if(b>0){let y=u.storage(b*o*4);f.push(y),g===0&&p.copyBufferToBuffer(this.hLast,0,y,0,o*4),c>1&&p.copyBufferToBuffer(m,0,y,(1-g)*o*4,(c-1)*o*4),this.recordMtp(p,f,y,l.subarray(g*o),b,e+g)}p.copyBufferToBuffer(h,0,this.hLast,0,o*4);let v=this.recordTopK(p,f,this.recordHead(p,f,h,1,d),this.projVocab,s,i),[w]=await this.readTopKs(p,[v]);return u.release(f),w}async specDraft(t,e,a){let s=this.engine,{d:i}=this.manifest.config,u=t.length,o=await this.embed(t,i),c=await this.getProjectionQ8(i),l=[],d=s.device.createCommandEncoder(),f=a==="last"?this.hLast:this.hVerify,p=this.recordMtp(d,l,f,o,u,e),m=s.storage(i*4);l.push(m),d.copyBufferToBuffer(p,(u-1)*i*4,m,0,i*4);let h=this.recordTopK(d,l,this.recordHead(d,l,m,1,c),this.projVocab,[],1,64),[g]=await this.readTopKs(d,[h]);return s.release(l),g.ids[0]}async specVerify(t,e,a,s,i,u,o){let c=this.engine,{d:l}=this.manifest.config,d=this.projVocab,{embeds:f,tiles:p}=await this.prepare([t,e],a,s),m=[],h=c.encoder(),g=this.recordLayers(h,m,f,2,a,!0);h.copyBufferToBuffer(g,0,this.hVerify,0,2*l*4);let b=this.recordHead(h,m,g,2,p),v=c.storage(d*4);m.push(v),h.copyBufferToBuffer(b,d*4,v,0,d*4);let w=this.recordTopK(h,m,b,d,i,o),y=this.recordTopK(h,m,v,d,u,o),[_,G]=await this.readTopKs(h,[w,y]);return c.release(m),[_,G]}specSettle(t){let e=this.manifest.config.d,a=this.engine.device.createCommandEncoder();a.copyBufferToBuffer(this.hVerify,t*e*4,this.hLast,0,e*4),this.engine.device.queue.submit([a.finish()])}specRollback(){let t=this.engine.device.createCommandEncoder();for(let[e,a]of this.convSnap)t.copyBufferToBuffer(a,0,this.convState.get(e),0,a.size);for(let[e,a]of this.ssmSnap)t.copyBufferToBuffer(a,0,this.ssmState.get(e),0,a.size);this.engine.device.queue.submit([t.finish()])}};yr.mtpOn=(()=>{try{return z("mtp")!=="0"}catch{return!0}})();wr=yr});var Bt,as=V(()=>{"use strict";tt();dt();Ye();Bt=class extends qe{constructor(t,e,a){super(t,e,a);this.layers=[];this.ropeFf=null;this.convState=new Map;this.hook=null;this.dspark=null;this.unloaded=!1;let s=a.config;if(s.lfm3)this.l3=s.lfm3,this.isLfm2=!1;else if(s.lfm2)this.isLfm2=!0,this.l3={attn:s.lfm2.kvHeadsPerLayer.map(i=>i>0),swa:s.lfm2.kvHeadsPerLayer.map(()=>!1),window:0,ropeThetaSwa:s.ropeTheta,lCache:s.lfm2.lCache};else throw new Error("Lfm3Model : manifeste sans config lfm3 ni lfm2")}get recurrentState(){return!0}async getFinalNormGpu(){if(!this.finalNormGpu){let t=this.manifest.tensors["output_norm.weight"]?"output_norm.weight":"token_embd_norm.weight";this.finalNormGpu=this.engine.uploadGpu(await this.dequant(t))}return this.finalNormGpu}async loadLayer(t){await this.ensureLayerSpan(t);let e=`blk.${t}`,a=d=>!!this.manifest.tensors[`${e}.${d}.weight`],s=async d=>this.up(await this.dequant(`${e}.${d}.weight`)),[i,u,o,c]=await Promise.all([s("attn_norm"),s("ffn_norm"),a("post_attention_norm")?s("post_attention_norm"):Promise.resolve(void 0),a("post_ffw_norm")?s("post_ffw_norm"):Promise.resolve(void 0)]),l={attnNorm:i,ffnNorm:u,postAttnNorm:o,postFfnNorm:c,wgate:await this.mat(`${e}.ffn_gate.weight`),wup:await this.mat(`${e}.ffn_up.weight`),wdown:await this.mat(`${e}.ffn_down.weight`)};return this.l3.attn[t]?(l.wq=await this.mat(`${e}.attn_q.weight`),l.wk=await this.mat(`${e}.attn_k.weight`),l.wv=await this.mat(`${e}.attn_v.weight`),a("attn_gate")&&(l.wg=await this.mat(`${e}.attn_gate.weight`)),l.wo=await this.mat(`${e}.attn_output.weight`),l.qNorm=await s("attn_q_norm"),l.kNorm=await s("attn_k_norm")):(l.convW=await s("shortconv.conv"),l.inProj=await this.mat(`${e}.shortconv.in_proj.weight`),l.outProj=await this.mat(`${e}.shortconv.out_proj.weight`)),this.dropLayerBytes(t),l}async prewarmGpu(t){if(this.isLfm2?!this.engine.lfm2GraphOk:!this.engine.lfm3Ok)throw this.isLfm2?new ye("LFM2 GGUF is not available on this GPU (startup self-check failed, or ?lfm2gguf=0).","LFM2 en GGUF indisponible sur ce GPU (selfValidate, ou ?lfm2gguf=0)."):new ye("LFM3 is not available on this GPU (startup self-check failed, or ?lfm3=0).","LFM3 indisponible sur ce GPU (selfValidate, ou ?lfm3=0).");let{blockCount:e,d:a,headDim:s}=this.manifest.config,i=this.layerBytes(e),u=i.reduce((l,d)=>l+d,0),o=0,c=this.manifest.tensors["rope_freqs.weight"]?await this.dequant("rope_freqs.weight"):new Float32Array(s/2).fill(1);this.ropeFf=this.up(c);for(let l=0;l<e;l++)this.layers[l]=await this.loadLayer(l),await this.engine.settleGpu(),o+=i[l],t?.(o,u);await this.getFinalNormGpu(),await this.getProjectionQ8(a),await this.engine.settleGpu()}prepareInputs(){return Promise.resolve(null)}resetState(){super.resetState();for(let t of this.convState.values())t.destroy?.();this.convState.clear()}convFor(t){let e=this.convState.get(t);if(!e){let a=globalThis;e=this.engine.device.createBuffer({size:(this.l3.lCache-1)*this.manifest.config.d*4,usage:a.GPUBufferUsage.STORAGE|a.GPUBufferUsage.COPY_DST|a.GPUBufferUsage.COPY_SRC}),this.convState.set(t,e)}return e}unload(){this.unloaded=!0,this.dspark?.unload(),this.dspark=null,this.resetState();for(let t of this.layers)for(let e of Object.values(t))e&&_e.destroyWeight(e);this.layers=[],this.ropeFf?.destroy?.(),this.ropeFf=null,super.unload()}recordForward(t,e,a,s,i,u,o){let c=this.engine,l=this.manifest.config,d=this.l3,{d:f,nHeads:p,nKvHeads:m,headDim:h,ffn:g,rmsEps:b}=l,v=p*h,w=m*h,y=u+i,_=c.storage(a.byteLength);e.push(_),c.device.queue.writeBuffer(_,0,a);let G=_;for(let A=0;A<l.blockCount;A++){let U=e.length,P=this.layers[A],B=c.recRmsnorm(t,e,G,P.attnNorm,i,f,b),F;if(d.attn[A]){let R=d.swa[A],D=(ue,j)=>R?c.recRope(t,e,ue,i*j,h,j,u,d.ropeThetaSwa,!1):c.recRopeFactors(t,e,ue,this.ropeFf,i*j,h,j,u,l.ropeTheta,!1),C=D(c.recRmsnorm(t,e,c.recMM(t,e,B,P.wq,i,f,v,!1),P.qNorm,i*p,h,b),p),$=D(c.recRmsnorm(t,e,c.recMM(t,e,B,P.wk,i,f,w,!1),P.kNorm,i*m,h,b),m),N=c.recMM(t,e,B,P.wv,i,f,w,!1),ne=this.ensureKv(A,y,w);t.copyBufferToBuffer($,0,ne.k,u*w*4,i*w*4),t.copyBufferToBuffer(N,0,ne.v,u*w*4,i*w*4);let ae=c.recAttention(t,e,C,ne.k,ne.v,i,p,m,h,y,u,1/Math.sqrt(h),0,R?d.window:0),ie=P.wg?c.recHeadGate(t,e,ae,c.recMM(t,e,B,P.wg,i,f,p,!1),i*v,h):ae;F=c.recMM(t,e,ie,P.wo,i,v,f,!1)}else{let R=c.recMM(t,e,B,P.inProj,i,f,3*f,!1);if(this.hook){let C=this.convFor(A),$=(d.lCache-1)*f*4,N=c.storage($);e.push(N),t.copyBufferToBuffer(C,0,N,0,$),this.hook.snap.set(A,N),this.hook.bcx.set(A,R)}let D=c.recShortConv(t,e,R,this.convFor(A),P.convW,f,d.lCache,i);F=c.recMM(t,e,D,P.outProj,i,f,f,!1)}P.postAttnNorm&&(F=c.recRmsnorm(t,e,F,P.postAttnNorm,i,f,b));let q=c.recBinary(t,e,"add",F,G,i*f),S=c.recRmsnorm(t,e,q,P.ffnNorm,i,f,b),M=c.recBinary(t,e,"swiglu",c.recMM(t,e,S,P.wgate,i,f,g,!1),c.recMM(t,e,S,P.wup,i,f,g,!1),i*g),O=c.recMM(t,e,M,P.wdown,i,g,f,!1);P.postFfnNorm&&(O=c.recRmsnorm(t,e,O,P.postFfnNorm,i,f,b)),G=c.recBinary(t,e,"add",O,q,i*f),o?.push(G),o||c.recycleStorage(e.slice(U).filter(R=>R!==G))}let x=c.recRmsnorm(t,e,G,this.finalNormGpu,i,f,b);this.hook&&(this.hook.normed=x);let k=c.storage(f*4);return e.push(k),t.copyBufferToBuffer(x,(i-1)*f*4,k,0,f*4),k}async specPrepare(t,e,a){return(await this.prepare(t,e,a)).embeds}headTiles(){return this.getProjectionQ8(this.manifest.config.d)}recordVerify(t,e,a,s,i,u){this.hook=u;try{this.recordForward(t,e,a,null,s,i,u.taps)}finally{this.hook=null}return u.normed}recordRowsTopK(t,e,a,s,i,u,o){let c=this.engine,{d:l}=this.manifest.config,d=this.projVocab,f=this.projQ8;if(s.length===1){let m=c.storage(l*4);return e.push(m),t.copyBufferToBuffer(a,s[0]*l*4,m,0,l*4),[this.recordTopK(t,e,this.recordHead(t,e,m,1,f),d,i[0]??[],u,o)]}if(!s.every((m,h)=>m===h))throw new Error("recordRowsTopK : une ligne, ou les lignes 0..T-1");let p=this.recordHead(t,e,a,s.length,f);return s.map((m,h)=>{let g=c.storage(d*4);return e.push(g),t.copyBufferToBuffer(p,m*d*4,g,0,d*4),this.recordTopK(t,e,g,d,i[h]??[],u,o)})}readRows(t,e,a){return this.readTopKs(t,e,a)}recordConvRewind(t,e,a,s,i){if(s>=i)return;let u=this.engine,{d:o}=this.manifest.config,c=this.l3.lCache;for(let[l,d]of a.bcx){let f=this.convFor(l);if(s>=c-1&&u.lfm2BatchOk){let p=u.uniform([o,c,s]);e.push(p),u.recordPass(t,"lfm2_shortconv_state",[p,d,f],u.grid1D((c-1)*o))}else{t.copyBufferToBuffer(a.snap.get(l),0,f,0,(c-1)*o*4);for(let p=0;p<s;p++){let m=u.storage(3*o*4);e.push(m),t.copyBufferToBuffer(d,p*3*o*4,m,0,3*o*4),u.recLfm2ShortConv(t,e,m,f,this.layers[l].convW,o,c)}}}}}});var kr,is=V(()=>{"use strict";dt();Ye();kr=class r extends qe{constructor(t,e,a,s){super(t,e,a);this.target=s;this.dl=[];this.fc=null;this.encNorm=null;this.outNorm=null;this.w1=null;this.w2=null;this.maskEmb=null;this.tiles=[];let i=a.metadata??{},u=i["dflash.target_layers"];this.targetLayers=Array.isArray(u)?u.map(Number):[],this.maskId=Number(i["tokenizer.ggml.mask_token_id"]??-1),this.blockSize=Number(i["dflash.block_size"]??0)}static unsupported(t){if(t.arch!=="dflash")return`arch ${t.arch}, pas dflash`;let e=t.tensors;return!e["markov_w1.weight"]||!e["markov_w2.weight"]?"pas de t\xEAte de Markov (DFlash simple)":e["markov_w1.weight"].type!=="Q4_K"||e["markov_w2.weight"].type!=="Q4_K"?`Markov en ${e["markov_w1.weight"].type} (seul Q4_K est c\xE2bl\xE9)`:!e["fc.weight"]||e["dspark_joint_proj.weight"]?"variante non prise en charge (sans fc, ou Markov r\xE9currente)":Number(t.metadata?.["tokenizer.ggml.mask_token_id"]??-1)<0?"mask_token_id absent":null}get featDim(){return this.targetLayers.length*this.manifest.config.d}async prewarmGpu(){if(!this.engine.dsparkOk)throw new ye("The DSpark drafter is not available on this GPU (startup self-check failed, or ?dspark=0).","Drafter DSpark indisponible sur ce GPU (selfValidate, ou ?dspark=0).");let t=r.unsupported(this.manifest);if(t)throw new Error(`drafter DSpark : ${t}`);let{blockCount:e,d:a}=this.manifest.config,s=async i=>this.up(await this.dequant(i));this.fc=await this.mat("fc.weight"),this.encNorm=await s("enc.output_norm.weight"),this.outNorm=await s("output_norm.weight"),this.w1=this.engine.uploadKq("Q4_K",await this.rawTensor("markov_w1.weight")),this.w2=this.engine.uploadKq("Q4_K",await this.rawTensor("markov_w2.weight")),this.rawCache.delete("markov_w1.weight"),this.rawCache.delete("markov_w2.weight"),this.rawCache.delete("fc.weight");for(let i=0;i<e;i++){await this.ensureLayerSpan(i);let u=`blk.${i}`;this.dl[i]={attnNorm:await s(`${u}.attn_norm.weight`),ffnNorm:await s(`${u}.ffn_norm.weight`),qNorm:await s(`${u}.attn_q_norm.weight`),kNorm:await s(`${u}.attn_k_norm.weight`),wq:await this.mat(`${u}.attn_q.weight`),wk:await this.mat(`${u}.attn_k.weight`),wv:await this.mat(`${u}.attn_v.weight`),wo:await this.mat(`${u}.attn_output.weight`),wgate:await this.mat(`${u}.ffn_gate.weight`),wup:await this.mat(`${u}.ffn_up.weight`),wdown:await this.mat(`${u}.ffn_down.weight`)},this.dropLayerBytes(i),await this.engine.settleGpu()}this.tiles=await this.target.headTiles(),this.projVocab=this.tiles.reduce((i,u)=>Math.max(i,u.r0+u.rows),0),this.maskEmb=await this.target.embed([this.maskId],a)}reserve(t){let{blockCount:e,nKvHeads:a,headDim:s}=this.manifest.config;for(let i=0;i<e;i++)this.ensureKv(i,t,a*s)}kvRope(t,e,a,s,i,u,o){let{headDim:c,rmsEps:l,ropeTheta:d}=this.manifest.config,f=this.engine;return f.recRope(t,e,f.recRmsnorm(t,e,a,s,i*u,c,l),i*u,c,u,o,d,!1)}recordInject(t,e,a,s,i){let u=this.engine,o=this.manifest.config,{d:c,nKvHeads:l,headDim:d,rmsEps:f}=o,p=l*d,m=u.recRmsnorm(t,e,u.recMM(t,e,a,this.fc,s,this.featDim,c,!1),this.encNorm,s,c,f);for(let h=0;h<o.blockCount;h++){let g=this.dl[h],b=this.kvRope(t,e,u.recMM(t,e,m,g.wk,s,c,p,!1),g.kNorm,s,l,i),v=u.recMM(t,e,m,g.wv,s,c,p,!1),w=this.ensureKv(h,i+s,p);t.copyBufferToBuffer(b,0,w.k,i*p*4,s*p*4),t.copyBufferToBuffer(v,0,w.v,i*p*4,s*p*4)}}recordDraft(t,e,a,s,i,u){let o=this.engine,c=this.manifest.config,{d:l,nHeads:d,nKvHeads:f,headDim:p,ffn:m,rmsEps:h}=c,g=d*p,b=f*p,v=i+u,w=new Float32Array(u*l);w.set(s.subarray(0,l),0);for(let B=1;B<u;B++)w.set(this.maskEmb,B*l);let y=o.storage(w.byteLength);e.push(y),o.device.queue.writeBuffer(y,0,w);let _=y;for(let B=0;B<c.blockCount;B++){let F=this.dl[B],q=o.recRmsnorm(t,e,_,F.attnNorm,u,l,h),S=this.kvRope(t,e,o.recMM(t,e,q,F.wq,u,l,g,!1),F.qNorm,u,d,i),M=this.kvRope(t,e,o.recMM(t,e,q,F.wk,u,l,b,!1),F.kNorm,u,f,i),O=o.recMM(t,e,q,F.wv,u,l,b,!1),R=this.ensureKv(B,v,b);t.copyBufferToBuffer(M,0,R.k,i*b*4,u*b*4),t.copyBufferToBuffer(O,0,R.v,i*b*4,u*b*4);let D=o.recAttentionFull(t,e,S,R.k,R.v,u,d,f,p,v,1/Math.sqrt(p)),C=o.recBinary(t,e,"add",o.recMM(t,e,D,F.wo,u,g,l,!1),_,u*l),$=o.recRmsnorm(t,e,C,F.ffnNorm,u,l,h),N=o.recBinary(t,e,"swiglu",o.recMM(t,e,$,F.wgate,u,l,m,!1),o.recMM(t,e,$,F.wup,u,l,m,!1),u*m);_=o.recBinary(t,e,"add",o.recMM(t,e,N,F.wdown,u,m,l,!1),C,u*l)}let G=o.recRmsnorm(t,e,_,this.outNorm,u,l,h),x=this.recordHead(t,e,G,u,this.tiles),k=this.projVocab,A=o.storage(16);e.push(A),o.device.queue.writeBuffer(A,0,new Uint32Array([a,0,0,0]));let U=[],P=A;for(let B=0;B<u;B++){let F=o.recDsparkMarkov(t,e,P,0,this.w1.buf,this.w2.buf,x,B,k);P=this.recordTopK(t,e,F,k,[],1,1),U.push(P)}return U}async readDrafts(t,e){return(await this.readTopKs(t,e,1)).map(s=>s.ids[0])}recordForward(){throw new Error("DsparkDrafter : pas de forward autonome (recordDraft)")}prepareInputs(){return Promise.resolve(null)}unload(){this.resetState();for(let t of this.dl)for(let e of Object.values(t))e&&qe.destroyWeight(e);this.dl=[];for(let t of[this.fc,this.encNorm,this.outNorm])t&&qe.destroyWeight(t);this.w1?.buf?.destroy?.(),this.w2?.buf?.destroy?.(),this.fc=this.encNorm=this.outNorm=this.w1=this.w2=null,this.tiles=[],this.projQ8=null,super.unload()}}});var ss,xr,os=V(()=>{"use strict";ss=(r,n,t)=>r!==1?[...new Set(n.slice(-t))]:[],xr=class{constructor(n,t,e){this.target=n;this.drafter=t;this.engine=e;this.stats={rounds:0,drafted:0,accepted:0,draftMs:0,verifyMs:0,prefillMs:0};this.session="";this.n=0;this.pending=null}canContinue(n,t){return t===0||n===this.session&&t===this.position}recordFeat(n,t,e,a){let s=this.engine,i=this.drafter.manifest.config.d,u=this.drafter.featDim,o=s.storage(a*u*4);return t.push(o),this.drafter.targetLayers.forEach((c,l)=>{for(let d=0;d<a;d++)n.copyBufferToBuffer(e[c-1],d*i*4,o,(d*u+l*i)*4,i*4)}),o}async prefill(n,t,e,a,s,i,u){return this.guard(()=>this.prefillInner(n,t,e,a,s,i,u))}async guard(n){try{return await n()}catch(t){throw this.pending&&(this.engine.release(this.pending.trash),this.pending=null),this.session="",t}}async prefillInner(n,t,e,a,s,i,u){let o=this.target,c=this.drafter,l=this.engine,d=performance.now();if(t===0||e!==this.session)this.pending&&(l.release(this.pending.trash),this.pending=null),c.reset(),this.session=e;else if(t!==this.position)throw new Error(`DSpark : prefill \xE0 ${t}, la session est \xE0 ${this.position} (canContinue d'abord)`);this.flush();let f=n.length,p=await o.specPrepare(n,t,e);c.reserve(t+f+1);let m=[],h=l.device.createCommandEncoder(),g={taps:[],bcx:new Map,snap:new Map,normed:null},b=o.recordVerify(h,m,p,f,t,g);c.recordInject(h,m,this.recordFeat(h,m,g.taps,f),f,t);let v=null;return a?[v]=await o.readRows(h,o.recordRowsTopK(h,m,b,[f-1],[s],i,u),u):l.device.queue.submit([h.finish()]),l.release(m),this.n=t+f,this.stats.prefillMs+=performance.now()-d,v}async step(n,t,e,a){return this.guard(()=>this.stepInner(n,t,e,a))}async stepInner(n,t,e,a){let s=this.target,i=this.drafter,u=this.engine,o=s.manifest.config.d,c=Math.max(1,Math.min(a.B,i.blockSize||a.B));if(e!==this.session||t!==this.position)throw new Error(`DSpark : position ${t} \u2260 \xE9tat de la session (${this.position})`);let l=performance.now(),d=await s.embed([n],o);i.reserve(t+c+1);let f=[],p=u.device.createCommandEncoder(),m=this.pending;m&&s.recordConvRewind(p,f,m.hook,m.A,m.T);let h=await i.readDrafts(p,i.recordDraft(p,f,n,d,t,c));m&&u.release(m.trash),u.release(f),this.pending=null,this.stats.draftMs+=performance.now()-l,l=performance.now();let g=[n,...h],b=g.length,v=await s.specPrepare(g,t,e),w=[];p=u.device.createCommandEncoder();let y={taps:[],bcx:new Map,snap:new Map,normed:null},_=s.recordVerify(p,w,v,b,t,y);i.recordInject(p,w,this.recordFeat(p,w,y.taps,b),b,t);let G=g.map((A,U)=>ss(a.penalty,a.window.concat(h.slice(0,U)),a.W)),x=await s.readRows(p,s.recordRowsTopK(p,w,_,g.map((A,U)=>U),G,a.penalty,a.K),a.K);this.stats.verifyMs+=performance.now()-l;let k=[];for(let A=0;A<=c;A++){let U=a.pick(x[A],A,h.slice(0,A));if(k.push(U),A===c||U!==h[A])break}return this.stats.rounds++,this.stats.drafted+=c,this.stats.accepted+=k.length-1,this.pending={hook:y,T:b,A:k.length,n0:t,trash:w},this.n=t+b,k}keep(n){this.pending&&(this.pending.A=Math.max(0,Math.min(n,this.pending.A)))}get position(){return this.pending?this.pending.n0+this.pending.A:this.n}finish(){this.flush()}flush(){let n=this.pending;if(!n)return;let t=this.engine,e=t.device.createCommandEncoder(),a=[];this.target.recordConvRewind(e,a,n.hook,n.A,n.T),t.device.queue.submit([e.finish()]),t.release(n.trash),t.release(a),this.n=n.n0+n.A,this.pending=null}unload(){this.pending&&(this.engine.release(this.pending.trash),this.pending=null),this.drafter.unload()}async generate(n,t,e,a,s,i){let u=s.penalty??1,o=s.recentWindow??64;Object.assign(this.stats,{rounds:0,drafted:0,accepted:0,draftMs:0,verifyMs:0,prefillMs:0});let c=[],l=[...n],d=s.prefillChunk??256,f=null;for(let h=0;h<n.length;h+=d){let g=h+d>=n.length;f=await this.prefill(n.slice(h,h+d),h,a,g,g?ss(u,l,o):[],u,s.K)}let p=s.pick(f,l);if(c.push(p),l.push(p),e.includes(p)||i?.([p])===!1)return{tokens:c,stats:{...this.stats}};let m=n.length;for(;c.length<t;){let h=await this.step(p,m,a,{B:s.nMax,K:s.K,penalty:u,window:l.slice(-o),W:o,pick:(w,y,_)=>s.pick(w,l.concat(_))}),g=0,b=!1,v=[];for(let w of h)if(g++,v.push(w),c.push(w),l.push(w),e.includes(w)||c.length>=t){b=!0;break}if(this.keep(g),m+=g,p=c[c.length-1],i?.(v)===!1&&(b=!0),b)break}return this.finish(),{tokens:c,stats:{...this.stats}}}}});async function _r(r){let n=Math.min(r.size,104857600),e=await r.slice(0,n).arrayBuffer(),a=new yn(e),s=[String.fromCharCode(a.uint8()),String.fromCharCode(a.uint8()),String.fromCharCode(a.uint8()),String.fromCharCode(a.uint8())].join("");if(s!=="GGUF")throw new Error(`Fichier GGUF invalide. Sceau magique absent : ${s}`);let i=a.uint32();if(i!==2&&i!==3)throw new Error(`Version GGUF non support\xE9e : ${i}`);let u=a.uint64(),o=a.uint64();if(!Number.isSafeInteger(u)||u<0||u>1e5)throw new Error(`GGUF invalide : nombre de tenseurs hors bornes (${u})`);if(!Number.isSafeInteger(o)||o<0||o>1e5)throw new Error(`GGUF invalide : nombre de m\xE9tadonn\xE9es hors bornes (${o})`);let c=2e6,l=(S,M=0)=>{if(M>8)throw new Error("GGUF invalide : imbrication de m\xE9tadonn\xE9es excessive");switch(S){case 0:return a.uint8();case 1:return a.int8();case 2:return a.uint16();case 3:return a.int16();case 4:return a.uint32();case 5:return a.int32();case 6:return a.float32();case 7:return a.uint8()!==0;case 8:return a.string();case 9:{let O=a.uint32(),R=a.uint64();if(!Number.isSafeInteger(R)||R<0||R>c)throw new Error(`GGUF invalide : longueur de tableau de m\xE9tadonn\xE9es hors bornes (${R})`);let D=[];for(let C=0;C<R;C++)D.push(l(O,M+1));return D}case 10:return a.uint64();case 11:return a.int64();case 12:return a.float64();default:throw new Error(`Type de m\xE9tadonn\xE9es non support\xE9 : ${S}`)}},d={};for(let S=0;S<o;S++){let M=a.string(),O=a.uint32(),R=l(O);M!=="__proto__"&&M!=="constructor"&&M!=="prototype"&&(d[M]=R)}let f=Number(d["general.alignment"]??32),p=Number.isSafeInteger(f)&&f>0&&f<=4096&&(f&f-1)===0?f:32,m=typeof d["general.architecture"]=="string"?d["general.architecture"]:"llama",h=[];for(let S=0;S<u;S++){let M=a.string(),O=a.uint32();if(O>8)throw new Error(`GGUF invalide : nombre de dimensions hors bornes (${O}) pour ${M}`);let R=[];for(let $=0;$<O;$++){let N=a.uint64();if(!Number.isSafeInteger(N)||N<0||N>1e9)throw new Error(`GGUF invalide : dimension hors bornes (${N}) pour ${M}`);R.push(N)}let D=a.uint32(),C=a.uint64();if(!Number.isSafeInteger(C)||C<0)throw new Error(`GGUF invalide : offset n\xE9gatif ou hors bornes (${C}) pour ${M}`);h.push({name:M,shape:R,typeIdx:D,relativeOffset:C})}let g=a.getOffset(),b=Math.ceil(g/p)*p,v={};for(let S=0;S<h.length;S++){let M=h[S];if(M.name==="__proto__"||M.name==="constructor"||M.name==="prototype")continue;let O=of[M.typeIdx]||uf[M.typeIdx]||"UNKNOWN",R=M.shape.reduce((C,$)=>C*$,1);if(!Number.isSafeInteger(R)||R<0)throw new Error(`GGUF invalide : nombre d'\xE9l\xE9ments hors bornes pour ${M.name}`);let D=0;if(S<h.length-1){D=h[S+1].relativeOffset-M.relativeOffset;try{let{block:C,size:$}=us(O),N=R/C*$;Number.isInteger(N)&&(D<0||N<=D)&&(D=N)}catch{}}else{let{block:C,size:$}=us(O);D=R/C*$}if(!Number.isSafeInteger(D)||D<0)throw new Error(`GGUF invalide : taille d'octets invalide (${D}) pour ${M.name}`);v[M.name]={offset:b+M.relativeOffset,bytes:D,nElems:R,type:O,shape:M.shape}}let w=(S,M)=>{let O=d[`${m}.${S}`];return O!==void 0?Number(O):M},y=(S,M)=>{let O=d[`${m}.${S}`];return O!==void 0?Number(O):M},_=w("embedding_length",0),G=w("attention.head_count",0),x=w("attention.head_count_kv",G),k=w("block_count",0),A=y("rope.freq_base",1e4),U=y("attention.layer_norm_rms_epsilon",1e-5),P=w("attention.key_length",0)||(G>0?_/G:0),B=d[`${m}.feed_forward_length`],F=Array.isArray(B)?Math.max(...B.map(Number)):w("feed_forward_length",0),q={d:_,nHeads:G,nKvHeads:x,headDim:P,ffn:F,blockCount:k,ropeTheta:A,rmsEps:U};if(m==="rwkv7"||m==="rwkv6"){let S=w("wkv.head_size",64);q.headDim=S,q.nHeads=S>0?Math.floor(_/S):0,q.nKvHeads=q.nHeads,q.rwkv={headSize:S,decayLoraRank:w("attention.decay_lora_rank",64),iclrLoraRank:w("attention.iclr_lora_rank",64),valueLoraRank:w("attention.value_residual_mix_lora_rank",32),gateLoraRank:w("attention.gate_lora_rank",128)}}if(m==="lfm2"){let S=d["lfm2.attention.head_count_kv"],M=Array.isArray(S)?S.map(Number):[];q.nKvHeads=M.length?Math.max(...M):G,q.headDim=P||64,q.lfm2={lCache:w("shortconv.l_cache",3),kvHeadsPerLayer:M.length?M:Array(k).fill(q.nKvHeads)}}if(m==="lfm3"){let S=d["lfm3.attention.head_count_kv"],M=Array.isArray(S)?S.map(Number):[],O=d["lfm3.attention.sliding_window_pattern"];q.nKvHeads=M.length?Math.max(...M):G,q.headDim=P||128,q.lfm3={attn:M.length===k?M.map(R=>R>0):Array(k).fill(!0),swa:Array.isArray(O)&&O.length===k?O.map(R=>R===!0||R===1):Array(k).fill(!1),window:w("attention.sliding_window",256),ropeThetaSwa:y("rope.freq_base_swa",1e4),lCache:w("shortconv.l_cache",7)}}if(m==="qwen35"||m==="qwen3_5"||m==="qwen35moe"){let S=w("full_attention_interval",4);q.qwen35={fullAttnInterval:S,dConv:w("ssm.conv_kernel",4),dInner:w("ssm.inner_size",2*_),dState:w("ssm.state_size",128),dtRank:w("ssm.time_step_rank",32),nGroup:w("ssm.group_count",16),nRot:w("rope.dimension_count",P),nLayer:k-w("nextn_predict_layers",0),moe:m==="qwen35moe"?{nExpert:w("expert_count",0),nUsed:w("expert_used_count",8),ffExp:w("expert_feed_forward_length",0),ffShexp:w("expert_shared_feed_forward_length",0),scale:y("expert_weights_scale",1)||1}:void 0}}if((m==="gemma"||m==="gemma2")&&(q.act="gelu",q.embedScale=Math.sqrt(_)),m==="gemma2"){q.attnLogitSoftcap=y("attn_logit_softcapping",50),q.finalLogitSoftcap=y("final_logit_softcapping",30);let S=w("attention.query_pre_attn_scalar",0);q.attnScale=S>0?1/Math.sqrt(S):P>0?1/Math.sqrt(P):void 0}{let S=d[`${m}.rope.scaling.type`],M=y("rope.scaling.factor",1);if(S==="yarn"&&M>1&&P>0){q.yarn={factor:M,betaFast:y("rope.scaling.yarn_beta_fast",32),betaSlow:y("rope.scaling.yarn_beta_slow",1),origCtx:w("rope.scaling.original_context_length",0)};let O=1+.1*Math.log(M);q.attnScale=O*O/Math.sqrt(P)}}if(m==="gemma3"){q.act="gelu",q.embedScale=Math.sqrt(_);let S=w("attention.sliding_window",512),M=w("attention.sliding_window_pattern",6)||6,O=y("rope.local_freq_base",1e4),R=D=>(D+1)%M===0;q.windowPerLayer=Array.from({length:k},(D,C)=>R(C)?0:S),q.ropeThetaPerLayer=Array.from({length:k},(D,C)=>R(C)?A:O)}if(m==="gemma4"){let S=d["gemma4.attention.sliding_window_pattern"],M=Array.isArray(S)&&S.length===k?S.map(D=>D===!0||D===1):Array.from({length:k},(D,C)=>(C+1)%6!==0),O=k-w("attention.shared_kv_layers",0),R=D=>{for(let C=O-1;C>=0;C--)if(M[C]===D)return C;return-1};q.act="gelu",q.embedScale=Math.sqrt(_),q.attnScale=1,q.finalLogitSoftcap=y("final_logit_softcapping",0)||void 0,q.gemma4={swa:M,headDimSwa:w("attention.key_length_swa",256),ropeThetaSwa:y("rope.freq_base_swa",1e4),window:w("attention.sliding_window",512),perLayer:w("embedding_length_per_layer_input",0),nLayerKv:O,kvSrc:Array.from({length:k},(D,C)=>C<O?C:R(M[C]))}}if(m==="k2-horizon"&&(q.k2h={normGroups:w("attention.group_norm_groups",1)||1,nExpert:w("expert_count",0)}),m==="spark2_5"){let S=d["spark2_5.attention.sliding_window_pattern"],M=Array.isArray(S)&&S.length===k?S.map(O=>O===!0||O===1):Array.from({length:k},(O,R)=>(R+1)%4!==0);q.act="gelu",q.spark={swa:M,window:w("attention.sliding_window",512),ropeThetaSwa:y("rope.freq_base_swa",A),nRot:w("rope.dimension_count",P),nRotSwa:w("rope.dimension_count_swa",P)}}if(m==="smollm3"){let S=d[`${m}.no_rope_layers`],M=Array.isArray(S)?S.map(Number):[];q.skipRopePerLayer=M.length===k?M.map(O=>O===0):Array.from({length:k},(O,R)=>(R+1)%4===0)}if((m==="llama"||m==="mistral3"||m==="smollm3")&&(q.ropeInterleaved=!0),m==="qwen2vl"){let S=d["qwen2vl.rope.dimension_sections"],M=Array.isArray(S)?S.map(Number).filter(O=>O>0):[];q.mropeSections=M.length===3?M:[16,24,24]}return{arch:m,config:q,tensors:v,metadata:d}}var yn,sf,of,uf,us,kn=V(()=>{"use strict";yn=class{constructor(n){this.offset=0;this.view=new DataView(n)}getOffset(){return this.offset}setOffset(n){this.offset=n}uint8(){let n=this.view.getUint8(this.offset);return this.offset+=1,n}int8(){let n=this.view.getInt8(this.offset);return this.offset+=1,n}uint16(){let n=this.view.getUint16(this.offset,!0);return this.offset+=2,n}int16(){let n=this.view.getInt16(this.offset,!0);return this.offset+=2,n}uint32(){let n=this.view.getUint32(this.offset,!0);return this.offset+=4,n}int32(){let n=this.view.getInt32(this.offset,!0);return this.offset+=4,n}float32(){let n=this.view.getFloat32(this.offset,!0);return this.offset+=4,n}float64(){let n=this.view.getFloat64(this.offset,!0);return this.offset+=8,n}uint64(){let n=this.view.getUint32(this.offset,!0),t=this.view.getUint32(this.offset+4,!0);return this.offset+=8,n+t*4294967296}int64(){let n=this.view.getUint32(this.offset,!0),t=this.view.getInt32(this.offset+4,!0);return this.offset+=8,n+t*4294967296}string(){let n=this.uint64();if(this.offset+n>this.view.byteLength)throw new Error(`BinaryReader: string length ${n} exceeds buffer size`);let t=new Uint8Array(this.view.buffer,this.offset,n);return this.offset+=n,sf.decode(t)}},sf=new TextDecoder("utf-8",{ignoreBOM:!0}),of=["F32","F16","Q4_0","Q4_1","Q4_2","Q4_3","Q5_0","Q5_1","Q8_0","Q8_1","Q2_K","Q3_K","Q4_K","Q5_K","Q6_K","Q8_K","IQ2_XXS","IQ2_XS","IQ3_XXS","IQ1_S","IQ4_NL","IQ3_S","IQ2_S","IQ4_XS","I8","I16","I32","I64","F64","IQ1_M","BF16","Q4_0_4_4","Q4_0_4_8","Q4_0_8_8","TQ1_0","TQ2_0"],uf={142:"PQ2_0",143:"PTQ1_0"},us=r=>{switch(r){case"F32":return{block:1,size:4};case"F16":return{block:1,size:2};case"Q4_0":return{block:32,size:18};case"Q4_1":return{block:32,size:20};case"Q5_0":return{block:32,size:22};case"Q5_1":return{block:32,size:24};case"Q8_0":return{block:32,size:34};case"Q2_K":return{block:256,size:66};case"Q3_K":return{block:256,size:110};case"Q4_K":return{block:256,size:144};case"Q5_K":return{block:256,size:176};case"Q6_K":return{block:256,size:210};case"Q8_K":return{block:256,size:288};case"PQ2_0":return{block:128,size:34};case"BF16":return{block:1,size:2};default:throw new Error(`Type GGML non support\xE9 : ${r}. Types lus : F32, F16, Q4_0/1, Q5_0/1, Q8_0, Q2_K\u2026Q8_K, PQ2_0.`)}}});function Ar(r,n=16){return Math.ceil(r/n)*n}function Nt(r){if(r.length>128||r.includes(".."))return!1;let n=r.split("/");return n.length<=2&&n.every(t=>ff.test(t))}function ls(r){let n=i=>{throw new Error(`BRIK: manifeste invalide \u2014 ${i}`)};(!r||typeof r!="object")&&n("ce n'est pas un objet"),r.format!=="brik"&&n(`champ format \xAB ${String(r.format)} \xBB (attendu \xAB brik \xBB)`),(!rt(r.version,1024)||r.version<1)&&n(`version ${String(r.version)}`),(!r.model||typeof r.model.name!="string"||r.model.name.length>512)&&n("champ model.name");let t=r.arch;(!t||typeof t!="object"||typeof t.arch!="string"||t.arch.length>64)&&n("champ arch.arch");for(let[i,u]of[["d",262144],["nHeads",4096],["nKvHeads",4096],["headDim",4096],["ffn",1048576],["blockCount",1024],["vocab",1e7]])rt(t[i],u)||n(`arch.${i} = ${String(t[i])}`);for(let i of["ropeTheta","rmsEps"])(typeof t[i]!="number"||!Number.isFinite(t[i]))&&n(`arch.${i} = ${String(t[i])}`);r.tokenizer&&(r.tokenizer.kind!=="hf-hub"&&r.tokenizer.kind!=="embedded"&&n(`tokenizer.kind \xAB ${String(r.tokenizer.kind)} \xBB`),r.tokenizer.id&&!Nt(r.tokenizer.id)&&n(`tokenizer.id \xAB ${r.tokenizer.id} \xBB (attendu : \xAB auteur/d\xE9p\xF4t \xBB ou une sentinelle sans barre oblique)`)),(!Array.isArray(r.shards)||r.shards.length===0||r.shards.length>cs)&&n(`${Array.isArray(r.shards)?r.shards.length:"aucun"} shard`);let e=new Map;for(let i of r.shards)rt(i.id,cs)||n(`shard.id = ${String(i.id)}`),e.has(i.id)&&n(`shard ${i.id} d\xE9clar\xE9 deux fois`),(typeof i.file!="string"||i.file.length>256)&&n(`shard.file du shard ${i.id}`),rt(i.byteLength,Gr)||n(`shard.byteLength du shard ${i.id} = ${String(i.byteLength)}`),i.sha256!==void 0&&(typeof i.sha256!="string"||!df.test(i.sha256))&&n(`shard.sha256 du shard ${i.id}`),e.set(i.id,i.byteLength);(!r.tensors||typeof r.tensors!="object")&&n("champ tensors");let a=Object.keys(r.tensors);(a.length===0||a.length>cf)&&n(`${a.length} tenseurs`);let s=0;for(let i of a){let u=r.tensors[i];(!u||typeof u!="object")&&n(`tenseur ${i}`),lf.includes(u.dtype)||n(`dtype \xAB ${String(u.dtype)} \xBB du tenseur ${i}`),(!Array.isArray(u.shape)||u.shape.length>8||!u.shape.every(c=>rt(c,2**32)))&&n(`shape du tenseur ${i}`),rt(u.nElems,2**40)||n(`nElems du tenseur ${i}`),(!rt(u.offset,Gr)||!rt(u.byteLength,Gr))&&n(`offset/byteLength du tenseur ${i}`);let o=e.get(u.shard);o===void 0&&n(`le tenseur ${i} r\xE9f\xE9rence le shard ${String(u.shard)}, absent du manifeste`),u.offset+u.byteLength>o&&n(`le tenseur ${i} d\xE9passe son shard (${u.offset}+${u.byteLength} > ${o})`),s+=u.byteLength}return s>Gr&&n(`${s} octets de tenseurs au total`),r}var cs,cf,Gr,lf,ff,rt,df,Pr=V(()=>{"use strict";cs=4096,cf=2e5,Gr=64*1024*1024*1024,lf=["f16","f32","q4","q8","q3"],ff=/^[A-Za-z0-9._-]+$/;rt=(r,n)=>typeof r=="number"&&Number.isInteger(r)&&r>=0&&r<=n,df=/^[0-9a-f]{64}$/i});function zt(r){if(r.length<Qt)throw new Error("BRIK: fichier tronqu\xE9 (en-t\xEAte)");let n=String.fromCharCode(r[0],r[1],r[2],r[3]);if(n!==pf)throw new Error(`BRIK: sceau magique absent (${n})`);let t=new DataView(r.buffer,r.byteOffset,r.byteLength),e=t.getUint32(4,!0);if(e!==1)throw new Error(`BRIK: version non support\xE9e (${e})`);let a=t.getUint32(8,!0);if(a===0||a>mf)throw new Error(`BRIK: taille de manifeste invalide (${a} o)`);return a}function hf(r){return Ar(Qt+r)}function Ur(r){let n=zt(r);if(Qt+n>r.length)throw new Error("BRIK: manifeste tronqu\xE9");return{manifest:ls(JSON.parse(new TextDecoder().decode(r.subarray(Qt,Qt+n)))),version:1,dataStart:hf(n)}}function ds(r){let{manifest:n,version:t,dataStart:e}=Ur(r),a=r.subarray(e),s=[...n.shards].sort((u,o)=>u.id-o.id),i=0;for(let u of s){if(i+u.byteLength>a.byteLength)throw new Error(`BRIK: section de donn\xE9es tronqu\xE9e au shard ${u.id} (${a.byteLength} < ${i+u.byteLength})`);i+=u.byteLength}return{manifest:n,version:t,dataStart:e,data:a}}var pf,Qt,mf,ps=V(()=>{"use strict";Pr();pf="BRIK",Qt=12,mf=64*1024*1024});function xn(r){let n=[...r].sort((a,s)=>a.id-s.id),t=[],e=0;for(let a of n)t[a.id]=e,e+=a.byteLength;return t}function _n(r){let n=xn(r.shards),t={};for(let[a,s]of Object.entries(r.tensors)){let i=gf[s.dtype];if(!i)throw new Error(`dtype BRIK inconnu pour ${a} : ${s.dtype}`);if(n[s.shard]===void 0)throw new Error(`shard ${s.shard} absent du manifeste (tenseur ${a})`);t[a]={offset:n[s.shard]+s.offset,bytes:s.byteLength,nElems:s.nElems,type:i,shape:s.shape}}let e=r.arch;return{arch:e.arch,config:{d:e.d,nHeads:e.nHeads,nKvHeads:e.nKvHeads,headDim:e.headDim,ffn:e.ffn,blockCount:e.blockCount,ropeTheta:e.ropeTheta,rmsEps:e.rmsEps,attnLogitSoftcap:e.attnLogitSoftcap,finalLogitSoftcap:e.finalLogitSoftcap,attnScale:e.attnScale,act:e.act,rmsGainOnePlus:e.rmsGainOnePlus,embedScale:e.embedScale,rwkv:e.rwkv,lfm2:e.lfm2},tensors:t}}var gf,ms=V(()=>{"use strict";gf={f16:"F16",f32:"F32",q4:"Q4W",q8:"Q8W",q3:"Q3W"}});function wf(){return globalThis.process?.getBuiltinModule?.("node:crypto")?.createHash??null}function yf(r){let n=wf();return n?n("sha256").update(r).digest("hex"):kf(r)}function kf(r){let n=r.byteLength,t=new DataView(r.buffer,r.byteOffset,n),e=Math.floor(n/64),a=n-e*64,s=new Uint8Array(a+9>64?128:64);s.set(r.subarray(e*64)),s[a]=128;let i=new DataView(s.buffer);i.setUint32(s.length-8,Math.floor(n/536870912),!1),i.setUint32(s.length-4,n%536870912*8,!1);let u=1779033703,o=3144134277,c=1013904242,l=2773480762,d=1359893119,f=2600822924,p=528734635,m=1541459225,h=new Uint32Array(64),g=(b,v)=>{for(let P=0;P<16;P++)h[P]=b.getUint32(v+P*4,!1);for(let P=16;P<64;P++){let B=h[P-15],F=h[P-2],q=(B>>>7|B<<25)^(B>>>18|B<<14)^B>>>3,S=(F>>>17|F<<15)^(F>>>19|F<<13)^F>>>10;h[P]=h[P-16]+q+h[P-7]+S>>>0}let w=u,y=o,_=c,G=l,x=d,k=f,A=p,U=m;for(let P=0;P<64;P++){let B=(x>>>6|x<<26)^(x>>>11|x<<21)^(x>>>25|x<<7),F=x&k^~x&A,q=U+B+F+vf[P]+h[P]>>>0,S=(w>>>2|w<<30)^(w>>>13|w<<19)^(w>>>22|w<<10),M=w&y^w&_^y&_,O=S+M>>>0;U=A,A=k,k=x,x=G+q>>>0,G=_,_=y,y=w,w=q+O>>>0}u=u+w>>>0,o=o+y>>>0,c=c+_>>>0,l=l+G>>>0,d=d+x>>>0,f=f+k>>>0,p=p+A>>>0,m=m+U>>>0};for(let b=0;b<e;b++)g(t,b*64);for(let b=0;b<s.length;b+=64)g(i,b);return[u,o,c,l,d,f,p,m].map(b=>b.toString(16).padStart(8,"0")).join("")}function _f(r){return bf[r]}async function hs(r){return typeof crypto<"u"&&crypto.subtle?xf(await crypto.subtle.digest("SHA-256",r)):yf(r)}async function qr(r,n){let t=_f(r);if(!t)return;let e=await hs(n);if(e!==t)throw console.error(`[int\xE9grit\xE9] manifeste inattendu pour ${r}
  attendu : ${t}
  obtenu  : ${e}`),new Error("Ce mod\xE8le ne correspond pas \xE0 celui que Brimkern publie : son manifeste a une empreinte diff\xE9rente de celle attendue. Chargement refus\xE9. Si tu viens de t\xE9l\xE9verser une nouvelle version, relance `npm run brik:digest`.")}async function Gn(r,n,t){if(!n)return;let e=await hs(t);if(e!==n.toLowerCase())throw new Error(`BRIK: int\xE9grit\xE9 du shard ${r} compromise (SHA-256 attendu ${n.slice(0,12)}\u2026, obtenu ${e.slice(0,12)}\u2026)`)}async function gs(r,n){let t=0;for(let e of[...r.shards].sort((a,s)=>a.id-s.id)){if(t+e.byteLength>n.byteLength)throw new Error(`BRIK: section de donn\xE9es tronqu\xE9e au shard ${e.id} (${n.byteLength} < ${t+e.byteLength})`);await Gn(e.id,e.sha256,n.subarray(t,t+e.byteLength)),t+=e.byteLength}}var bf,vf,xf,bs=V(()=>{"use strict";bf={"https://huggingface.co/romainkh14/LFM2.5-230M_BRIK/resolve/main/lfm25-230m-q4.brik":"aca6214b45c294c1d4c51c46aa23acc22cc53cb95a6894c62d2bd0570ca12afe","https://huggingface.co/romainkh14/Qwen2.5-0.5B-Instruct_BRIK/resolve/main/qwen2.5-0.5b-instruct-mixed.brik":"315d2a1cc17b64b029eb24e9668e5c959fd151ae926c9758bddc6a8193e52f6d","https://huggingface.co/romainkh14/Qwen3-0.6B-Shop-ENFR_BRIK/resolve/main/qwen3-0.6b-shop-enfr-q4.brik":"f45dc8b089e66d8a3ed53902a788aa2c86bc26f1fa286a32bee426c07a264272","https://huggingface.co/romainkh14/Qwen3-4B_BRIK/resolve/main/qwen3-4b-q4.brik":"23f9c0cc66ec21056e656bdaa5cbfda2e93673718ea3ab0dfad19c6e7f583f7d","https://huggingface.co/romainkh14/RWKV-7-G1-0.1B_BRIK/resolve/main/rwkv7-g1-0.1b-q4.brik":"bb8d211e1f95af415b7dca8b0b074c236ebe9d0844f1f372c11eecbcf15fb372","https://huggingface.co/romainkh14/RWKV-7-G1a-0.4B_BRIK/resolve/main/rwkv7-g1a-0.4b-q4.brik":"47e67144bb9dcd41918f3117aa6ee21420ff94f93289c338d8331620d3153b10","https://huggingface.co/romainkh14/brimkern-image-BRIK/resolve/main/sd-turbo-clip-mixed.brik":"b873aaad23ca70d4e29c0350d124fd6ee0a18470aaf59719f14c9eb9f227b3ac","https://huggingface.co/romainkh14/brimkern-image-BRIK/resolve/main/sd-turbo-clip-q8.brik":"b3e05c74f8f0327e878787100224983a454e4228d2ae008902875a6256fb2bae","https://huggingface.co/romainkh14/brimkern-image-BRIK/resolve/main/sd-turbo-unet-q8.brik":"ca3a5c21512542656a8a736c88f67d37a482cacbf499a080c9bf32ca36bf6b0f","https://huggingface.co/romainkh14/brimkern-image-BRIK/resolve/main/sdxs-unet-light.brik":"42f7c0e82971a558d56548edec947b1ed7d9c0e509d634b51fc29429177e7654","https://huggingface.co/romainkh14/brimkern-ltx-BRIK/resolve/1d1881d2dd873eb809acf357f65d9dee4a5e67ad/ltx-t5-light.brik":"9805a6e78a811a2e1b73763ea26d8d030cecc97bab52ef0eb8534f3656b83654","https://huggingface.co/romainkh14/brimkern-ltx-BRIK/resolve/1d1881d2dd873eb809acf357f65d9dee4a5e67ad/ltx-transformer-light.brik":"4de043f5f4402ab776955da5feb24c94e8ba204c7298c8626e9fd1c3f60015e3","https://huggingface.co/romainkh14/brimkern-ltx-BRIK/resolve/1d1881d2dd873eb809acf357f65d9dee4a5e67ad/ltx-vae-decoder-q8-v2.brik":"61581c9124ad7200dc31737da7de453bb3986c886cc317d6a4e60441426973da","https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main/video-clip-q8.brik":"e81ca57426716237dce2853703c70172a829f78704b7df77c9ee980534c82a76","https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main/video-motion-1step-q8.brik":"68ed19de02fc8380ab49d03b623664f9b77d2dc20b4174117ed12b17515fcf4c","https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main/video-motion-2step-q8.brik":"33200f99849dcc116e06432550561cbad4118d831bf3dbe8fadab7ff692c0fe1","https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main/video-motion-q8.brik":"e976e13a5bc0858b8277eefed59cc0d77239b5a30ecae68d483e24eb983ae481","https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main/video-unet-q8.brik":"d112b2884afcd038cdbd90bb62ce6b248b404852fb9ce20003b8585927a362b9"},vf=new Uint32Array([1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298]);xf=r=>[...new Uint8Array(r)].map(n=>n.toString(16).padStart(2,"0")).join("")});function Br(r){let n=Af.exec(r);return n&&Gf.has(n[2])?`${n[1]}main/${r.slice(n[0].length)}`:r}var Gf,Af,vs=V(()=>{"use strict";Gf=new Set(["067b946cf014b7c697f3654f621d577a3e3afd1c","0a9035302dea19872c96076896304552890a73c2","1f2362bff662708edca4836deda762da0c046dd0","23749fefcc72300e3a2ad315e1317431b06b590a","260dffbddaba1f7edb30f823118247e477fc8877","361004151d4f4f6b446dc5e6d46fbf4422a80d5f","855f67caed130e1befc571b52bd181be2e858883","86b3536ed1ca0dcb4716745642db4e6804bf3d32","91cad51170dc346986eccefdc2dd33a9da36ead9","9217f5db79a29953eb74d5343926648285ec7e67","9cc28b17e86fa2415fcb070f8ee5ec27c965aa61","c90975dbd40c0c7b275fefaae758c3415c906238","d342b33b2ce2f54e9a24cd062bcc9ff37326c4db","ebb2015119c907b064c512bf053e945850b5875f","f86cb2c1fa58255f8052cc32aeede1b7482d4361"]),Af=/^(https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/)([0-9a-f]{40})\//});function Sr(r,n,t){let e=Br(r);return`${e}${e.includes("?")?"&":"?"}__brik=${n}-${t}`}async function Fr(){try{return await caches.open(Pf)}catch{return null}}async function Uf(r,n,t){let e=await Fr();e&&await e.delete(Sr(r,n,n+t-1)).catch(()=>{})}async function ze(r,n,t,e){if(!Number.isSafeInteger(n)||n<0||!Number.isSafeInteger(t)||t<=0)throw new Error(`range fetch invalide : offset=${n} length=${t}`);let a=n+t-1,s=await Fr(),i=Sr(r,n,a);if(s){let o=await s.match(i);if(o){let c=new Uint8Array(await o.arrayBuffer());if(c.byteLength===t)return{bytes:c,ranged:!0};await s.delete(i).catch(()=>{})}}let u;for(let o=0;o<4;o++)try{let c=await fetch(r,{headers:{Range:`bytes=${n}-${a}`},signal:e});if(!c.ok&&c.status!==206)throw new Error(`range fetch ${n}-${a} \xE9chou\xE9 : HTTP ${c.status}`);let l=c.status===206,d=c.headers.get("Content-Length"),f=d?parseInt(d,10):0,p=new Uint8Array(await c.arrayBuffer());if(f>0&&p.byteLength!==f)throw new Error(`range fetch ${n}-${a} tronqu\xE9 : re\xE7u ${p.byteLength} o sur ${f} annonc\xE9s`);let m=l?p:p.subarray(n,n+t);if(s&&l&&m.byteLength===t)try{await s.put(i,new Response(m,{headers:{"Content-Length":String(m.byteLength)}}))}catch(h){ks(h)}return{bytes:m,ranged:l}}catch(c){if(e?.aborted)throw c;u=c,o<3&&await new Promise(l=>setTimeout(l,500*2**o))}throw u instanceof Error?u:new Error(String(u))}function ks(r){ws||(ws=!0,console.warn("[cache] \xE9criture refus\xE9e (quota plein ? navigation priv\xE9e ?) : les t\xE9l\xE9chargements de mod\xE8les ne seront PAS r\xE9utilisables \xE0 la prochaine visite. Lib\xE9rez de l'espace via le panneau Stockage.",r))}async function Un(r){let n=Br(r);try{let s=await(await caches.open(An)).match(n);if(s)return new Uint8Array(await s.arrayBuffer())}catch{}let t=await fetch(r);if(!t.ok)throw new Error(`HTTP ${t.status}`);let e=new Uint8Array(await t.arrayBuffer());try{await(await caches.open(An)).put(n,new Response(e.slice(),{headers:{"Content-Length":String(e.byteLength)}}))}catch(a){ks(a)}return e}function qn(r,n,t){return qf({bytes:async(a,s)=>(await ze(r,n+a,s)).bytes},t,(a,s)=>Uf(r,n+a,s))}function qf(r,n,t){let e=new Map;if(n&&n.some(a=>a.sha256)){let a=xn(n);for(let s of n)s.sha256&&a[s.id]!==void 0&&e.set(a[s.id],s)}return e.size===0?r:{...r,bytes:async(a,s)=>{let i=await r.bytes(a,s),u=e.get(a);if(u&&u.sha256&&(s===u.byteLength||Ar(s)===u.byteLength)){let o=s===u.byteLength?i:(()=>{let c=new Uint8Array(u.byteLength);return c.set(i),c})();try{await Gn(u.id,u.sha256,o)}catch(c){throw await t?.(a,s),c}}return i}}}function Bf(r){return{bytes:async(n,t)=>r.subarray(n,n+t)}}async function xs(r){let n=await ze(r,0,12);if(!n.ranged){let i=await Un(r);await qr(r,Pn(i));let{manifest:u,data:o}=ds(i);return await gs(u,o),ys(u,Bf(o))}let t=zt(n.bytes),e=await ze(r,0,12+t);await qr(r,Pn(e.bytes));let{manifest:a,dataStart:s}=Ur(e.bytes);return ys(a,qn(r,s,a.shards))}function Pn(r){let n=zt(r);if(12+n>r.byteLength)throw new Error("BRIK: manifeste tronqu\xE9");return r.subarray(12,12+n)}function ys(r,n){if(r.model?.uiArch==="image")throw new Error("Ce fichier est un BRIK image (UNet/CLIP) : il se charge via la tuile de g\xE9n\xE9ration d'image, pas comme un LLM.");return{source:n,manifest:_n(r),tokenizerId:r.tokenizer?.id,tokenizer:r.tokenizer,uiArch:r.model?.uiArch,modelName:r.model.name,stopTokenIds:r.chat?.stopTokenIds}}async function Mr(r,n){return await Sf(r)||!(await ze(r,0,12,n)).ranged?null:{manifest:await _s(r,n),source:qn(r,0)}}async function Sf(r){try{return!!await(await caches.open(An)).match(Br(r))}catch{return!1}}async function _s(r,n){let t=qn(r,0),e;for(let a=8*1024*1024;a<=128*1024*1024;a*=2)try{let s=await t.bytes(0,a);return await _r(new Blob([s.slice()]))}catch(s){if(n?.aborted)throw s;e=s}throw e instanceof Error?e:new Error("en-t\xEAte GGUF illisible par plages")}async function Ff(r,n){let t=await Fr();if(!t)return null;let e=await ze(r,0,12,n);if(!e.ranged)return null;let a=zt(e.bytes),s=await ze(r,0,12+a,n);await qr(r,Pn(s.bytes));let{manifest:i,dataStart:u}=Ur(s.bytes);return{cache:t,ranges:Gs(_n(i),u)}}function Gs(r,n){let t=new Map,e=[];for(let[a,s]of Object.entries(r.tensors)){let i=a.match(/^blk\.(\d+)\./);if(i){let u=t.get(i[1]);u||t.set(i[1],u=[]),u.push(s)}else if(Yi.has(a))for(let u of Xi(s))e.push({off:n+u.off,len:u.len});else e.push({off:n+s.offset,len:s.bytes})}for(let a of t.values()){let s=Ut(a);if(s)e.push({off:n+s.start,len:s.end-s.start});else for(let i of a)e.push({off:n+i.offset,len:i.bytes})}return e}async function Mf(r,n){let t=await Fr();return!t||!(await ze(r,0,12,n)).ranged?null:{cache:t,ranges:Gs(await _s(r,n),0)}}async function As(r,n,t){return Ps(r,await Ff(r,t),n,t)}async function Bn(r,n,t){return Ps(r,await Mf(r,t),n,t)}async function Ps(r,n,t,e){if(!n)return"unstorable";let{cache:a,ranges:s}=n;s.sort((m,h)=>m.off-h.off);let i=s.reduce((m,h)=>m+h.len,0),u=await Promise.all(s.map(m=>a.match(Sr(r,m.off,m.off+m.len-1)))),o=0,c=[];s.forEach((m,h)=>{u[h]?o+=m.len:c.push(m)}),t?.({doneBytes:o,totalBytes:i});let l=0,d=!1,f=null,p=async()=>{for(;!d&&f===null;){let m=l++;if(m>=c.length)return;let h=c[m];if(e?.aborted)return;try{await ze(r,h.off,h.len,e)}catch(g){f=g;return}if(!await a.match(Sr(r,h.off,h.off+h.len-1))){d=!0;return}o+=h.len,t?.({doneBytes:o,totalBytes:i})}};if(await Promise.all(Array.from({length:Math.min(4,c.length)},p)),e?.aborted)return"aborted";if(f!==null)throw f instanceof Error?f:new Error(String(f));return d?"unstorable":"done"}var Pf,ws,An,Sn=V(()=>{"use strict";"use client";qt();kn();ps();ms();bs();vs();Pr();Pf="brik-range-v1";ws=!1;An="brimkern-model-cache"});function Us(r,n){return Of.find(t=>t.match(r,n))?.url??null}async function qs(r,n,t){let e=await Mr(t);if(!e)throw new Error("drafter DSpark : lecture par plages indisponible");let a=new kr(r,e.source,e.manifest,n);try{await a.prewarmGpu()}catch(s){throw a.unload(),s}return new xr(n,a,r)}var Of,Bs=V(()=>{"use strict";is();os();Sn();Of=[{match:(r,n)=>r.arch==="lfm2"&&r.config.blockCount===16&&r.config.d===2048&&/lfm2\.5-1\.2b-instruct/i.test(n),url:"https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-DSpark-GGUF/resolve/9235d674d3bbda8a775ca42a4275d11a8c0ab008/LFM2.5-1.2B-Instruct-DSpark-Q4_K_M.gguf"}]});function Ss(r){let n=r.metadata;if(String(n["tokenizer.ggml.model"]??"")!=="gemma4")return null;let t=n["tokenizer.ggml.tokens"],e=n["tokenizer.ggml.merges"];if(!Array.isArray(t)||!Array.isArray(e))return null;let a=n["tokenizer.ggml.token_type"]??[],s=l=>Number.isFinite(Number(l))&&l!==void 0?Number(l):null,i=s(n["tokenizer.ggml.bos_token_id"]),u=s(n["tokenizer.ggml.eos_token_id"]),o=new Fn(t,a,e,i,!0),c=a.flatMap((l,d)=>l===3?[d]:[]);return{tokenizer:o,bosId:i,eosId:u,controlIds:c}}var Fn,Fs=V(()=>{"use strict";Fn=class{constructor(n,t,e,a,s){this.bosId=a;this.addBos=s;this.vocab=new Map;this.ranks=new Map;this.byteIds=new Int32Array(256).fill(-1);this.cache=new Map;this.pieces=n,this.types=t;for(let u=0;u<n.length;u++)this.vocab.set(n[u],u);e.forEach((u,o)=>{let c=u.indexOf(" ",1);c>0&&this.ranks.set(u.slice(0,c)+"\0"+u.slice(c+1),o)});for(let u=0;u<256;u++){let o=this.vocab.get(`<0x${u.toString(16).toUpperCase().padStart(2,"0")}>`);o!==void 0&&(this.byteIds[u]=o)}let i=n.filter((u,o)=>t[o]===3||t[o]===4).sort((u,o)=>o.length-u.length).map(u=>u.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"));this.specialRe=i.length?new RegExp(i.join("|"),"g"):null}encode(n){let t=[];this.addBos&&this.bosId!=null&&t.push(this.bosId);let e=0;if(this.specialRe){this.specialRe.lastIndex=0;for(let a=this.specialRe.exec(n);a;a=this.specialRe.exec(n))a.index>e&&this.encodeSegment(n.slice(e,a.index),t),t.push(this.vocab.get(a[0])),e=a.index+a[0].length}return e<n.length&&this.encodeSegment(n.slice(e),t),t}encodeSegment(n,t){let e=n.replace(/ /g,"\u2581");for(let a of e.match(/[^\n]+|\n+/g)??[]){let s=this.cache.get(a);if(s){t.push(...s);continue}let i=this.encodeWord(a);this.cache.size<2e4&&this.cache.set(a,i),t.push(...i)}}encodeWord(n){if(n[0]===`
`){let a=this.vocab.get(n);if(a!==void 0)return[a]}let t=Array.from(n);for(;t.length>1;){let a=-1,s=1/0;for(let i=0;i<t.length-1;i++){let u=this.ranks.get(t[i]+"\0"+t[i+1]);u!==void 0&&u<s&&(s=u,a=i)}if(a<0)break;t.splice(a,2,t[a]+t[a+1])}let e=[];for(let a of t){let s=this.vocab.get(a);if(s!==void 0){e.push(s);continue}for(let i of new TextEncoder().encode(a))this.byteIds[i]>=0&&e.push(this.byteIds[i])}return e}decode(n){let t=[],e=new TextEncoder;for(let a of n){let s=this.types[a]??1;if(s===3)continue;let i=this.pieces[a];if(i!==void 0){if(s===6){t.push(parseInt(i.slice(3,5),16));continue}for(let u of e.encode(s===4?i:i.replace(/▁/g," ")))t.push(u)}}return new TextDecoder("utf-8",{ignoreBOM:!0}).decode(new Uint8Array(t))}}});function Cf(r){let n=r;r=r.replace(/<(\/?)ifm\|think(?:_fast|_faster)?>/g,"<$1think>");let t=r.indexOf("<think>");if(t===-1)return r;let e=r.indexOf("</think>",t);return e!==-1&&!r.slice(t+7,e).trim()?n:(e===-1?r.slice(0,t):r.slice(0,t)+r.slice(e+8)).trim()}function Mn(r,n){if(!Rf.has(n))return r;if(n==="qwen35"||n==="minicpm")return r.map(e=>e.role==="user"&&!/\/no_think\s*$/.test(e.content)?{...e,content:`${e.content} /no_think`}:e);let t=r.length-1;return t<0||r[t].role!=="user"||/\/no_think\s*$/.test(r[t].content)?r:[...r.slice(0,t),{...r[t],content:`${r[t].content} /no_think`}]}function On(r){let n=r.replace(/<(\/?)ifm\|think(?:_fast|_faster)?>/g,"<$1think>").replace(/<think>[\s\S]*?<\/think>/g,""),t=n.indexOf("<think>");t!==-1&&(n=n.slice(0,t));let e=n.lastIndexOf("</think>");return e!==-1&&(n=n.slice(e+8)),n.replace(/^\s+/,"")}function Os(r){return r==="lfm3"}function Cn(r,n,t){r=r.map(a=>a.role==="assistant"?{...a,content:Cf(a.content)}:a);let e="";if(n==="deepseek"){e+="<\uFF5Cbegin\u2581of\u2581sentence\uFF5C>",t.trim()&&(e+=t);for(let a of r)a.role==="user"?e+=`<\uFF5CUser\uFF5C>${a.content}`:a.role==="assistant"&&(e+=`<\uFF5CAssistant\uFF5C>${a.content}<\uFF5Cend\u2581of\u2581sentence\uFF5C>`);return e+="<\uFF5CAssistant\uFF5C>",e}if(n==="k2h"){let a=!0;return t.trim()&&(e+=`<|ifm|im_start|>system
${t.trim()}<|ifm|im_end|>`),r.forEach((s,i)=>{let u=s.content;s.role==="user"&&i===r.length-1&&/\s*\/no_think\s*$/.test(u)&&(u=u.replace(/\s*\/no_think\s*$/,""),a=!1),e+=`<|ifm|im_start|>${s.role}
${u}<|ifm|im_end|>`}),e+=`<|ifm|im_start|>assistant
<ifm|think>
${a?"":`</ifm|think>
`}`,e}if(n==="lfm3"){let a=!0;return e+="<|startoftext|>",t.trim()&&(e+=`<|im_start|>system
${t}<|im_end|>
`),r.forEach((s,i)=>{let u=s.content;s.role==="user"&&i===r.length-1&&/\s*\/no_think\s*$/.test(u)&&(u=u.replace(/\s*\/no_think\s*$/,""),a=!1),e+=`<|im_start|>${s.role}
${s.role==="assistant"?"<think></think>":""}${u}<|im_end|>
`}),e+=`<|im_start|>assistant
${a?"<think>":"<think></think>"}`,e}if(n==="spark"){let a="<\uFF5Cstart\u2581of\u2581sentence\uFF5C>",s="<\uFF5Cend\u2581of\u2581sentence\uFF5C>",i=!0;return e+=`${a}<|System|>
you are a helpful assistant.${t.trim()?`

${t.trim()}`:""}${s}`,r.forEach((u,o)=>{let c=u.content;u.role==="user"&&o===r.length-1&&/\s*\/no_think\s*$/.test(c)&&(c=c.replace(/\s*\/no_think\s*$/,""),i=!1),u.role==="user"?e+=`${a}<|User|>${c}${s}`:u.role==="assistant"&&(e+=`${a}<|Bot|></think>${c}${s}`)}),e+=`${a}<|Bot|>${i?"<think>":"</think>"}`,e}if(n==="rwkv7"){t.trim()&&(e+=`System: ${t.trim()}

`);for(let a of r)a.role==="user"?e+=`User: ${a.content.trim()}

`:a.role==="assistant"&&(e+=`Assistant: ${a.content.trim()}

`);return e+="Assistant:",e}if(n==="qwen"||n==="qwen3"||n==="qwen35"||n==="lfm2"||n==="smollm3"||n==="minicpm"){let a=!0;if((n==="qwen35"||n==="minicpm")&&r.length&&r[r.length-1].role==="user"&&/\s*\/no_think\s*$/.test(r[r.length-1].content)&&(a=!1,r=[...r.slice(0,-1),{...r[r.length-1],content:r[r.length-1].content.replace(/\s*\/no_think\s*$/,"")}]),n==="qwen35"||n==="minicpm"){let s=!1;r=r.map(i=>i.role==="user"?(s=/\s*\/no_think\s*$/.test(i.content),s?{...i,content:i.content.replace(/\s*\/no_think\s*$/,"")}:i):i.role==="assistant"&&s&&!i.content.startsWith("<think>")?{...i,content:`<think>

</think>

${i.content}`}:i)}n==="minicpm"&&(e+="<s>"),t.trim()&&(e+=`<|im_start|>system
${t}<|im_end|>
`);for(let s of r)e+=`<|im_start|>${s.role}
${s.content}<|im_end|>
`;e+=`<|im_start|>assistant
`,n==="qwen35"?e+=a?`<think>
`:`<think>

</think>

`:n==="minicpm"&&!a&&(e+=`<think>

</think>

`)}else if(n==="llama3"){e+="<|begin_of_text|>",t.trim()&&(e+=`<|start_header_id|>system<|end_header_id|>

${t}<|eot_id|>`);for(let a of r)e+=`<|start_header_id|>${a.role}<|end_header_id|>

${a.content}<|eot_id|>`;e+=`<|start_header_id|>assistant<|end_header_id|>

`}else if(n==="mistral3"){e+="<s>",t.trim()&&(e+=`[SYSTEM_PROMPT]${t}[/SYSTEM_PROMPT]`);for(let a of r)a.role==="user"?e+=`[INST]${a.content}[/INST]`:a.role==="assistant"&&(e+=`${a.content}</s>`)}else if(n==="gemma4"){t.trim()&&(e+=`<|turn>system
${t.trim()}<turn|>
`);for(let a of r)e+=`<|turn>${a.role==="assistant"?"model":"user"}
${a.content.trim()}<turn|>
`;e+=`<|turn>model
`}else if(n==="gemma"||n==="gemma3"){t.trim()&&(e+=`<start_of_turn>model
${t}<end_of_turn>
`);for(let a of r)e+=`<start_of_turn>${a.role==="assistant"?"model":"user"}
${a.content}<end_of_turn>
`;e+=`<start_of_turn>model
`}return e}function Cs(r){let n=new Set;for(let t of["tokenizer.ggml.eos_token_id","tokenizer.ggml.eot_token_id","tokenizer.ggml.eom_token_id"]){let e=r?.[t],a=typeof e=="number"?e:Number(e);Number.isFinite(a)&&a>=0&&n.add(a)}return[...n]}var Ms,Rf,Rs=V(()=>{"use strict";Ms=["<\uFF5Cend\u2581of\u2581sentence\uFF5C>","<\uFF5CAssistant\uFF5C>","<\uFF5CUser\uFF5C>","<\uFF5Cbegin\u2581of\u2581sentence\uFF5C>","<\uFF5Cstart\u2581of\u2581sentence\uFF5C>","<|ifm|im_end|>","<|ifm|im_start|>","<|im_end|>","<|im_start|>","<|eot_id|>","<|begin_of_text|>","<|start_header_id|>","<|end_header_id|>","</s>","<s>","<end_of_turn>","<start_of_turn>","[INST]","[/INST]","[SYSTEM_PROMPT]","</model>","</assistant>","</user>","<|assistant|>","<|user|>",`
User:`];Rf=new Set(["qwen3","qwen35","spark","k2h","minicpm","lfm3"])});function Tf(){let r=[];for(let s=33;s<=126;s++)r.push(s);for(let s=161;s<=172;s++)r.push(s);for(let s=174;s<=255;s++)r.push(s);let n=r.slice(),t=0;for(let s=0;s<256;s++)r.includes(s)||(r.push(s),n.push(256+t),t++);let e=new Array(256),a=new Map;for(let s=0;s<r.length;s++)e[r[s]]=String.fromCodePoint(n[s]),a.set(String.fromCodePoint(n[s]),r[s]);return{enc:e,dec:a}}var Ts,pt,Rn=V(()=>{"use strict";Ts="'(?:[sdmt]|ll|ve|re)| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)|\\s+",pt=class r{constructor(n){this.vocab=new Map;this.idToTok=new Map;this.ranks=new Map;this.added=[];this.specialIds=new Set;this.addedRe=null;this.bosIds=[];this.cache=new Map;let t=typeof n=="string"?JSON.parse(n):n;if(t?.model?.type!=="BPE")throw new Error(`BpeTokenizer : model.type ${t?.model?.type} non couvert (BPE uniquement)`);({enc:this.byteEnc,dec:this.byteDec}=Tf());for(let[u,o]of Object.entries(t.model.vocab))this.vocab.set(u,o),this.idToTok.set(o,u);(t.model.merges??[]).forEach((u,o)=>this.ranks.set(Array.isArray(u)?`${u[0]} ${u[1]}`:u,o));for(let u of t.added_tokens??[])this.added.push(u),this.vocab.set(u.content,u.id),this.idToTok.set(u.id,u.content),u.special&&this.specialIds.add(u.id);if(this.added.length){let u=this.added.map(o=>o.content.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).sort((o,c)=>c.length-o.length);this.addedRe=new RegExp(`(${u.join("|")})`,"g")}let a=r.findSplitPattern(t.pre_tokenizer)??Ts;this.splitRe=new RegExp(a,"gu");let s=u=>{if(!u)return null;if(u.type==="TemplateProcessing")return u.single;if(u.type==="Sequence")for(let o of u.processors??[]){let c=s(o);if(c)return c}return null},i=s(t.post_processor);if(Array.isArray(i))for(let u of i)if(u.SpecialToken){let o=this.vocab.get(u.SpecialToken.id);o!==void 0&&this.bosIds.push(o)}else break}static findSplitPattern(n){if(!n)return null;if(n.type==="Split"&&n.pattern?.Regex)return n.pattern.Regex;if(n.type==="ByteLevel"&&n.use_regex!==!1)return Ts;if(n.type==="Sequence")for(let t of n.pretokenizers??[]){let e=r.findSplitPattern(t);if(e)return e}return null}bpe(n){let t=this.cache.get(n);if(t)return t;let e=Array.from(n);for(;e.length>1;){let s=-1,i=1/0;for(let u=0;u<e.length-1;u++){let o=this.ranks.get(`${e[u]} ${e[u+1]}`);o!==void 0&&o<i&&(i=o,s=u)}if(s<0)break;e=[...e.slice(0,s),e[s]+e[s+1],...e.slice(s+2)]}let a=[];for(let s of e){let i=this.vocab.get(s);if(i!==void 0)a.push(i);else for(let u of s){let o=this.vocab.get(u);o!==void 0&&a.push(o)}}return this.cache.set(n,a),a}encodeChunk(n){let t=[];for(let e of n.match(this.splitRe)??[]){let a=new TextEncoder().encode(e),s="";for(let i of a)s+=this.byteEnc[i];t.push(...this.bpe(s))}return t}encode(n){let t=[...this.bosIds];if(this.addedRe)for(let e of n.split(this.addedRe)){if(!e)continue;let a=this.vocab.get(e);a!==void 0&&this.added.some(s=>s.content===e)?t.push(a):t.push(...this.encodeChunk(e))}else t.push(...this.encodeChunk(n));return t}decode(n){let t=[];for(let e of n){if(this.specialIds.has(e))continue;let a=this.idToTok.get(e);if(a!==void 0)for(let s of a){let i=this.byteDec.get(s);if(i!==void 0)t.push(i);else for(let u of new TextEncoder().encode(s))t.push(u)}}return new TextDecoder("utf-8",{fatal:!1}).decode(new Uint8Array(t))}}});function Ds(r){let n=r.metadata,t=String(n["tokenizer.ggml.model"]??""),e=n["tokenizer.ggml.tokens"],a=n["tokenizer.ggml.merges"];if(!Array.isArray(e)||!e.length||!Array.isArray(a)||!a.length||t!=="gpt2"&&t!=="llama")return null;let s=String(n["tokenizer.ggml.pre"]??"gpt2"),i=n["tokenizer.ggml.token_type"]??[],u=Ls(n["tokenizer.ggml.bos_token_id"]),o=Ls(n["tokenizer.ggml.eos_token_id"]),c=n["tokenizer.ggml.add_bos_token"]===!0,l={},d=[],f=[];for(let m=0;m<e.length;m++){let h=e[m],g=i[m]??1;g===3||g===4?(d.push({id:m,content:h,special:g===3}),g===3&&f.push(m)):l[h]=m}let p={version:"1.0",added_tokens:d,pre_tokenizer:{type:"Split",pattern:{Regex:Es[s]??Es.gpt2}},post_processor:c&&u!=null?{type:"TemplateProcessing",single:[{SpecialToken:{id:e[u],type_id:0}},{Sequence:{id:"A",type_id:0}}]}:void 0,model:{type:"BPE",vocab:l,merges:a}};try{return{tokenizer:new pt(p),nVocab:e.length,pre:s,bosId:u,eosId:o,controlIds:f}}catch(m){return console.warn("[gguf-tok] vocabulaire non consommable par BpeTokenizer. Repli sur le tokenizer HF :",m),null}}function Ls(r){let n=Number(r);return Number.isFinite(n)?n:null}var Es,Ks=V(()=>{"use strict";Rn();Es={"llama-bpe":"(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+",qwen2:"(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+",gpt2:"'(?:[sdmt]|ll|ve|re)| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)|\\s+",lfm2:"(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+",spark2_5:"\\p{N}|[\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FF]+|[!\"#$%&'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~][A-Za-z]+|[^\\r\\n\\p{L}\\p{P}\\p{S}\\p{N}]?(?:(?![\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FF])[\\p{L}\\p{M}])+| ?(?:(?![\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FF])[\\p{P}\\p{S}])+|[\\r\\n]|\\s+(?![^\\s\\p{N}\u4E00-\u9FA5\u3040-\u309F\u30A0-\u30FF])|\\s+|[^\\s\\p{L}\\p{M}\\p{P}\\p{S}\\p{N}]+","k2-horizon":"(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?(?:\\p{L}|\\p{M}|\\u200C|\\u200D)+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+",qwen35:"(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?[\\p{L}\\p{M}]+|\\p{N}| ?[^\\s\\p{L}\\p{M}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+"}});function mt(r,n,t={}){let{temperature:e=.7,topK:a=40,topP:s=.9,rng:i=Math.random}=t;if(!e||e<=0)return r[0];let u=a&&a>0?Math.min(a,r.length):r.length,o=1/e,c=n[0],l=new Float64Array(u),d=0;for(let h=0;h<u;h++){let g=Math.exp((n[h]-c)*o);l[h]=g,d+=g}for(let h=0;h<u;h++)l[h]/=d;let f=u;if(s&&s<1){let h=0;for(let g=0;g<u;g++)if(h+=l[g],h>=s){f=g+1;break}}let p=0;for(let h=0;h<f;h++)p+=l[h];let m=i()*p;for(let h=0;h<f;h++)if(m-=l[h],m<=0)return r[h];return r[f-1]}var js=V(()=>{"use strict"});function Hs(r,n){if(r==="llama"){if(n&&n>=1e5)return Ws.llama;if(n&&n<1e5){console.warn(`[brimkern] GGUF arch="llama" avec un vocab de ${n} \u2192 famille Llama 2 / Mistral / TinyLlama : pas de tokenizer par d\xE9faut pour celle-ci, la s\xE9lection actuelle est conserv\xE9e (une r\xE9ponse incoh\xE9rente = mauvais tokenizer).`);return}return}return Ws[r]}var $s,Ef,Lf,nt,St,Df,Kf,Lh,Tn,Dh,Kh,Ws,Ns=V(()=>{"use strict";$s="https://huggingface.co/romainkh14/Qwen3-0.6B-Shop-ENFR_BRIK/resolve/main/qwen3-0.6b-shop-enfr-q4.brik",Ef="https://huggingface.co/madebyollin/taesd/resolve/614f76814bbe30edbe2e627ace1c2234c81a2c0e",Lf=`${Ef}/taesd_decoder.safetensors`,nt="https://huggingface.co/romainkh14/brimkern-image-BRIK/resolve/main",St="https://huggingface.co/romainkh14/brimkern-video-BRIK/resolve/main",Df={4:`${St}/video-motion-q8.brik`,2:`${St}/video-motion-2step-q8.brik`,1:`${St}/video-motion-1step-q8.brik`},Kf=1,Lh={unet:`${St}/video-unet-q8.brik`,motion:Df[Kf],clip:`${St}/video-clip-q8.brik`,taesd:Lf,rife:`${St}/rife-4.26-f16.safetensors`},Tn="https://huggingface.co/romainkh14/brimkern-ltx-BRIK/resolve/1d1881d2dd873eb809acf357f65d9dee4a5e67ad",Dh={t5:`${Tn}/ltx-t5-light.brik`,transformer:`${Tn}/ltx-transformer-light.brik`,decoder:`${Tn}/ltx-vae-decoder-q8-v2.brik`},Kh={sdturbo:{unet:`${nt}/sd-turbo-unet-q8.brik`,clip:`${nt}/sd-turbo-clip-q8.brik`},sdxs:{unet:`${nt}/sdxs-unet-light.brik`,clip:`${nt}/sd-turbo-clip-mixed.brik`},realvisxl:{unet:`${nt}/realvisxl-unet-mixed.brik`,clip:`${nt}/realvisxl-clip2-q8.brik`,clip1:`${nt}/realvisxl-clip1-q8.brik`,vae:`${nt}/realvisxl-vae-q8.brik`}},Ws={gemma:{archType:"gemma",tokenizerId:"Xenova/gemma-tokenizer"},gemma2:{archType:"gemma",tokenizerId:"Xenova/gemma-tokenizer"},gemma3:{archType:"gemma3",tokenizerId:"unsloth/gemma-3-270m-it"},gemma4:{archType:"gemma4",tokenizerId:"google/gemma-4-E4B-it"},smollm3:{archType:"smollm3",tokenizerId:"HuggingFaceTB/SmolLM3-3B"},qwen3:{archType:"qwen3",tokenizerId:"Qwen/Qwen3-0.6B"},qwen35:{archType:"qwen35",tokenizerId:"Qwen/Qwen2.5-Coder-3B-Instruct"},qwen3_5:{archType:"qwen35",tokenizerId:"Qwen/Qwen2.5-Coder-3B-Instruct"},lfm3:{archType:"lfm3",tokenizerId:"LiquidAI/LFM3-1.7B"},lfm2:{archType:"lfm2",tokenizerId:"LiquidAI/LFM2.5-1.2B-Instruct"},mistral3:{archType:"mistral3",tokenizerId:"unsloth/Ministral-3-3B-Instruct-2512"},llama:{archType:"llama3",tokenizerId:"unsloth/Llama-3.2-1B-Instruct"}}});function Qs(r){let n=r.arch||"";if(n==="lfm3")return"lfm3";if(n==="lfm2"||r.config?.lfm2)return"lfm2";if(n==="rwkv7"||r.config?.rwkv)return"rwkv7";if(n==="qwen2"||n.includes("qwen2"))return"qwen";if(n==="qwen35"||n==="qwen3_5"||n==="qwen35moe")return"qwen35";if(n==="qwen3"||n.includes("qwen3"))return"qwen3";if(n==="smollm3"||n.includes("smollm"))return"smollm3";if(n==="mistral3"||n.includes("mistral"))return"mistral3";if(n==="gemma4")return"gemma4";if(n==="spark2_5")return"spark";if(n==="k2-horizon")return"k2h";if(n==="gemma3")return"gemma3";if(n==="gemma"||n==="gemma2")return"gemma";if(n==="deepseek")return"deepseek";if(n==="llama"){let t=r.metadata?.["tokenizer.chat_template"];if(typeof t=="string"&&t.includes("<|im_start|>"))return"minicpm";let e=r.tensors?.["token_embd.weight"],a=r.config?.d,s=e&&a?e.nElems/a:null;return s&&s<1e5?"llama2":"llama3"}return"qwen"}async function Hf(r,n){let t=new le;if(!await t.init())throw Object.assign(new Error("WebGPU is not available in this browser."),{code:"no-webgpu"});t.onLost=_=>{console.warn("[brimkern] device GPU perdu ("+(_?.reason||"unknown")+"): rechargement au prochain appel"),je.delete(r)};let e=!1,a=t.selfValidate().finally(()=>{e=!0});a.catch(()=>{});let s=async()=>{await a;let _=t.profiler;_?.reset(),_&&(globalThis.__brimkernProfile=async(G=!1)=>{let x=await _.report();return G&&_.reset(),Da(x)})},i=async _=>{await _.loadAhead(()=>e).catch(()=>0),await s()},u=await ze(r,0,12).catch(()=>null);if((u?.bytes&&u.bytes.length>=4?String.fromCharCode(...u.bytes.subarray(0,4)):"")==="GGUF"||r.toLowerCase().includes(".gguf")){let _=!1;await Bn(r,O=>{O.doneBytes<O.totalBytes&&(_=!0),_&&n("download",{loaded:O.doneBytes,total:O.totalBytes})}).catch(O=>{console.warn("[gguf] pr\xE9chargement par plages indisponible :",O)});let G=await Mr(r).catch(O=>(console.warn("[gguf] streaming par plages \xE9chou\xE9, repli complet :",O),null)),x,k;if(G)x=G.manifest,k=G.source;else{let O=await Un(r);x=await _r(new Blob([O.buffer])),k={bytes:async(R,D)=>O.subarray(R,R+D)}}let A=Qs(x),U=A==="gemma4"?Ss(x):Ds(x),P,B=Cs(x.metadata);if(U)P=U.tokenizer,U.eosId!=null&&B.push(U.eosId),U.controlIds?.length&&B.push(...U.controlIds);else{console.warn("[brimkern] tokenizer GGUF non-BPE : repli transformers.js (CDN)");let O=await import(Or),R=x.tensors?.["token_embd.weight"],D=R&&x.config?.d?R.nElems/x.config.d:null,C=Hs(String(x.arch||""),D),$=x.metadata?.["tokenizer.ggml.id"]||"",N=A==="llama3"?"unsloth/Llama-3.2-1B-Instruct":"Qwen/Qwen2.5-Coder-0.5B-Instruct",ne=C?.tokenizerId||(Nt($)?$:N);if(!Nt(ne))throw new Error(`[brimkern] identifiant de tokenizer refus\xE9 : "${ne}"`);let ae=await O.AutoTokenizer.from_pretrained(ne);P={encode:ie=>Array.from(ae(ie).input_ids.data,ue=>Number(ue)),decode:ie=>ae.decode(ie,{skip_special_tokens:!0})}}A==="gemma3"&&B.push(106,1),A==="gemma4"&&B.push(106,1,50),A==="lfm2"&&B.push(7,2,8,10,12),A==="gemma"&&B.push(107,1);let F=A==="gemma4"?new gr(t,k,x):A==="qwen35"?new wr(t,k,x):A==="lfm3"||A==="lfm2"?new Bt(t,k,x):A==="spark"?new br(t,k,x):A==="k2h"?new vr(t,k,x):new _e(t,k,x);await i(F),n("tokenizer"),n("gpu"),await F.prewarmGpu((O,R)=>{n("gpu",{loaded:O,total:R})});let q=decodeURIComponent(r.split(/[?#]/)[0].split("/").pop()||""),S=F instanceof Bt?Us(x,q):null;return{core:new Ft(t,F,P,A,B,S),engine:t}}let l=await xs(r),d=l.manifest,f=d?.config?.lfm2?"lfm2":d?.config?.rwkv?"rwkv7":"transformer";if(f==="transformer"){if(u?.ranged){let U=!1;await As(r,P=>{P.doneBytes<P.totalBytes&&(U=!0),U&&n("download",{loaded:P.doneBytes,total:P.totalBytes})}).catch(P=>{console.warn("[brik] pr\xE9chargement par plages indisponible :",P)})}let _;if(l.tokenizer?.json)try{let U=new pt(l.tokenizer.json);_={encode:P=>U.encode(P),decode:P=>U.decode(P)}}catch(U){console.warn("[brimkern] tokenizer.json non couvert par le BPE bundl\xE9 : repli transformers.js (CDN)",U);let P=await import(Or),B=new P.PreTrainedTokenizer(JSON.parse(l.tokenizer.json),JSON.parse(l.tokenizer.config));_={encode:F=>Array.from(B(F).input_ids.data,q=>Number(q)),decode:F=>B.decode(F,{skip_special_tokens:!0})}}else{let U=await import(Or),P=l.tokenizerId||"Qwen/Qwen2.5-0.5B-Instruct";if(!Nt(P))throw new Error(`[brimkern] identifiant de tokenizer refus\xE9 : "${P}"`);let B=await U.AutoTokenizer.from_pretrained(P);_={encode:F=>Array.from(B(F).input_ids.data,q=>Number(q)),decode:F=>B.decode(F,{skip_special_tokens:!0})}}let G=new _e(t,l.source,d);await i(G),n("tokenizer"),n("gpu"),await G.prewarmGpu((U,P)=>{n("gpu",{loaded:U,total:P})});let x=Qs(d),k=l.stopTokenIds?.length?l.stopTokenIds:[151645,151643];return{core:new Ft(t,G,_,x,k),engine:t}}let p=d.tensors["token_embd.weight"],m={arch:{...d.config,arch:f,vocab:p?p.nElems/d.config.d:0},tensors:Object.fromEntries(Object.entries(d.tensors).map(([_,G])=>[_,{dtype:$f[G.type]??G.type,shape:G.shape,nElems:G.nElems,shard:0,offset:G.offset,byteLength:G.bytes}])),shards:[{id:0,file:"",byteLength:0}],chat:f==="lfm2"?{template:"chatml",stopTokenIds:[7,2,8,10,12]}:{template:"rwkv",stopTokenIds:[0]}},h=Object.values(d.tensors).reduce((_,G)=>_+G.bytes,0),g=0,b=vn(d.tensors,l.source),v=async _=>{let G=d.tensors[_];if(!G)throw new Error(`tenseur absent : ${_}`);let x=await b(_);return g+=G.bytes,n("download",{loaded:g,total:h}),x};if(await s(),n("tokenizer"),f==="rwkv7"){let _=l.tokenizer?.json?JSON.parse(l.tokenizer.json):null;if(!_?.tokens)throw new Error("RWKV .brik without its embedded World vocab (rebuild the BRIK).");let G=new Ht(t,m,v);return n("gpu"),await G.load(_.tokens),{core:G,engine:t}}let w;try{let _=new pt(l.tokenizer.json);w={encode:G=>_.encode(G),decode:G=>_.decode(G)}}catch(_){console.warn("[brimkern] tokenizer.json non couvert par le BPE bundl\xE9 : repli transformers.js (CDN)",_);let G=await import(Or),x=new G.PreTrainedTokenizer(JSON.parse(l.tokenizer.json),JSON.parse(l.tokenizer.config));w={encode:k=>Array.from(x(k).input_ids.data,A=>Number(A)),decode:k=>x.decode(k,{skip_special_tokens:!0})}}let y=new dr(t,m,v);return n("gpu"),await y.load(w),{core:y,engine:t}}function Mt(r){if(!r)return Cr["qwen3-0.6b-shop"];if(r.startsWith("https://")||/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(r))return r;if(Cr[r])return Cr[r];let n=/^http:\/\//.test(r)?"plain http is only allowed for localhost (use https)":/^file:\/\//.test(r)?"file:// URLs are not supported (serve the file over http://localhost)":`unknown model key (known: ${Object.keys(Cr).join(", ")})`;throw new Error(`[brimkern] model "${r}" cannot be loaded: ${n}`)}async function Vs(r,n){let{core:t}=await It(r);return t instanceof Ft&&await t.ensureDspark(n)!==null}function It(r,n){let t=je.get(r);if(!t){let e={status:"init",state:"loading",listeners:new Set,promise:null};e.promise=Hf(r,(a,s)=>{e.status=a,e.progress=s,e.listeners.forEach(i=>i(a,s))}).then(a=>(e.state="ready",a)).catch(a=>{throw e.state="error",je.delete(r),a}),je.set(r,e),t=e}return n&&(t.state!=="ready"&&n(t.status,t.progress),t.listeners.add(n),t.promise.finally(()=>t.listeners.delete(n)).catch(()=>{})),t.promise}async function zs(r,n){let t=await It(r,n);return t.engine.lost?(je.delete(r),(await It(r,n)).core):t.core}function Dn(r,n){let t=Nf(r,n),e=Ln.get(r);e||Ln.set(r,e=new Set),e.add(t);let a=()=>{e.delete(t)};return t.then(a,a),t}async function Ys(r){let n=je.get(r);if(!n)return!1;je.delete(r);let t=Ln.get(r);t?.size&&await Promise.allSettled([...t]);let e=await n.promise.catch(()=>null);if(!e)return!1;e.engine.onLost=null;try{e.core.unload()}catch{}try{e.engine.destroy()}catch{}return console.info(`[brimkern] mod\xE8le d\xE9charg\xE9 : ${r.split("/").pop()}`),!0}async function Nf(r,n){let t=await zs(r);try{return await n(t)}catch(e){let a=je.get(r);if(!(!a||await a.promise.then(i=>i.engine.lost).catch(()=>!0)))throw e;return console.warn("[brimkern] g\xE9n\xE9ration interrompue par une perte de device : nouvelle tentative"),je.delete(r),n(await zs(r))}}function Xs(r,n){let t=r.replace(/<\|[a-z_]+\|>/g,"");if(t=t.replace(/\s*-{2,}\s*(?:E(?:N(?:D(?:\s*O(?:F(?:\s*N(?:O(?:T(?:E(?:S)?)?)?)?)?)?)?)?)?|N(?:O(?:T(?:E(?:S)?)?)?)?)\s*-*\s*$/i,""),n){let e=t.replace(/^\s*(hello|hi|hey|bonjour|salut)\s*[!,.]\s*/i,"");e.trim()&&(t=e)}return t.trimEnd()}function Js(r){let n=-1;for(let t of Ms){let e=r.indexOf(t);e!==-1&&(n===-1||e<n)&&(n=e)}return n===-1?{text:r,hit:!1}:{text:r.slice(0,n),hit:!0}}function Zs(r,n,t){if(t||!Os(n))return{text:r,hit:!1};let e=r.indexOf("</think>");return e===-1?{text:r,hit:!1}:{text:r.slice(0,e),hit:!0}}async function Kn(r,n,t,e,a,s,i,u=[],o=1.3,c=!1,l=!1){let d=r.arch||(r instanceof Ht?"rwkv7":"lfm2"),f=[...u,...n.slice(-Is)],p=Cn(c?f:Mn(f,d),d,t),m=u.some(w=>w.role==="assistant")||n.some(w=>w.role==="assistant"),h="",g=!1,b=r.residentAvailable?.()?r.generateResident.bind(r):r.generate.bind(r),v={sample:a>0,temperature:a,topK:40,repeatPenalty:o,speculative:l};return await b(p,e,w=>{let y=Js(w),_=Zs(y.text,d,c);(y.hit||_.hit)&&(g=!0),h=Xs(c?_.text:On(_.text),m),s?.(h)},()=>g||!!i?.(),v),h}async function eo(r,n,t,e,a=1.3,s=!1){let i=r;if(!(r instanceof Ft)||!i.batchAvailable()||n.length<2){let c=[];for(let l of n)c.push(await Kn(r,l.history,l.system,t,e,void 0,void 0,l.pinned??[],a,s));return c}let u=n.map(c=>{let l=[...c.pinned??[],...c.history.slice(-Is)];return Cn(s?l:Mn(l,i.arch),i.arch,c.system)});return(await i.generateBatch(u,t,{sample:e>0,temperature:e,topK:40,repeatPenalty:a})).map((c,l)=>{let d=Zs(Js(c).text,i.arch,s).text;return Xs(s?d:On(d),n[l].history.some(f=>f.role==="assistant"))})}var En,jf,Ft,Wf,Or,Cr,$f,Is,je,Ln,jn=V(()=>{"use strict";Ve();st();Yr();zi();Vi();tt();es();ts();rs();ns();as();Bs();Fs();Sn();qt();Rs();Rn();Ks();js();kn();Pr();Ns();En=z("kvreuse")!=="0",jf=0,Ft=class{constructor(n,t,e,a,s,i=null){this.engine=n;this.model=t;this.tok=e;this.drafterUrl=i;this.dsparkLoad=null;this.dspark=null;this.kvFed=null;this.lastSpecStats=null;this.arch=a,this.stops=new Set(s||[])}planKvReuse(n){let t=this.kvFed;if(this.kvFed=null,En&&t&&t.fed.length>0&&this.model.kvLiveSession()===t.sid){let i=Math.min(t.fed.length,n.length-1),u=0;for(;u<i&&t.fed[u]===n[u];)u++;let o=!this.model.recurrentState;if(u>0&&(o||u===t.fed.length)){let c=t.fed.slice(0,u);return this.kvFed={sid:t.sid,fed:c},console.info(`[kv] pr\xE9fixe r\xE9utilis\xE9 : ${u}/${n.length} tokens d\xE9j\xE0 en cache`),{sid:t.sid,pastLen:u,fed:c}}}let e="";if(En&&t?.fed.length){let i=0;for(;i<t.fed.length&&i<n.length&&t.fed[i]===n[i];)i++;let u=o=>JSON.stringify(this.tok.decode(o.slice(Math.max(0,i-6),i+10)));e=` \u2014 pr\xE9fixe commun ${i}/${t.fed.length}, lu ${u(t.fed)} \u2260 nouveau ${u(n)}`}console.info(`[kv] prefill complet (${n.length} tokens)${En?"":" [?kvreuse=0]"}${e}`),this.model.reset();let a=`sdk-gen-${++jf}`,s=[];return this.kvFed={sid:a,fed:s},{sid:a,pastLen:0,fed:s}}ensureDspark(n){let t=this.drafterUrl;if(!t||!this.engine.dsparkOk||!(this.model instanceof Bt))return Promise.resolve(null);let e=this.model;return this.dsparkLoad??(this.dsparkLoad=(async()=>{try{await Bn(t,s=>{s.doneBytes<s.totalBytes&&n?.("download",{loaded:s.doneBytes,total:s.totalBytes})}).catch(()=>{});let a=await qs(this.engine,e,t);return e.unloaded?(a.unload(),null):(e.dspark=a,this.dspark=a,console.info("[brimkern] drafter DSpark pr\xEAt : d\xE9codage sp\xE9culatif actif"),a)}catch(a){return console.warn("[brimkern] drafter DSpark indisponible, d\xE9codage jeton par jeton :",a),null}})()),this.dsparkLoad}residentAvailable(){return!0}reset(){this.model.reset()}unload(){this.model.unload()}async generate(n,t,e,a,s){return this.generateResident(n,t,e,a,s)}async generateResident(n,t,e,a,s){let i="sdk-gen",u=s?.repeatPenalty??(s?.sample?1.3:1),o=s?.temperature??.55,c=s?.topK??40,l=64;if(s?.speculative&&this.dspark)return this.generateDspark(this.dspark,n,t,e,a,{sid:i,penalty:u,temp:o,topK:c,sample:s.sample!==!1,window:l});let d=this.model;if(typeof d.speculativeReady=="function"&&d.speculativeReady())return this.generateSpeculative(d,n,t,e,a,{sid:i,penalty:u,temp:o,topK:c,sample:s?.sample!==!1,window:l});let f=this.tok.encode(n);if(!f.length)return"";let{sid:p,pastLen:m,fed:h}=this.planKvReuse(f),g=256,b=m,v=0;for(let x=m;x<f.length;x+=g){if(a?.())return"";let k=f.slice(x,x+g);if(x+g>=f.length){let U=await this.model.topKKV(k,b,p,f.slice(-l),u);v=mt(U.ids,U.vals,{temperature:s?.sample===!1?0:o,topK:c})}else await this.model.topKKV(k,b,p,[],1);b+=k.length;for(let U of k)h.push(U)}if(!Number.isInteger(v)||v<0||this.stops.has(v))return"";let w=[v],y=[...f.slice(-l),v].slice(-l),_=new Map;for(let x of y)_.set(x,(_.get(x)??0)+1);let G=x=>{if(y.push(x),_.set(x,(_.get(x)??0)+1),y.length>l){let k=y.shift(),A=_.get(k)-1;A===0?_.delete(k):_.set(k,A)}};e&&e(this.tok.decode(w));for(let x=1;x<t&&!a?.();x++){let k=f.length+x-1,A=await this.model.topKKV([v],k,p,[..._.keys()],u);if(h.push(v),!A.ids||!A.ids.length)break;let U=mt(A.ids,A.vals,{temperature:s?.sample===!1?0:o,topK:c});if(!Number.isInteger(U)||U<0||this.stops.has(U))break;v=U,w.push(v),G(v),e&&e(this.tok.decode(w))}return this.tok.decode(w)}batchAvailable(){return this.model.batchAvailable===!0&&typeof this.model.topKBatch=="function"}async generateBatch(n,t,e,a){if(!this.batchAvailable()||n.length<2){let p=[];for(let m=0;m<n.length;m++)p.push(await this.generateResident(n[m],t,h=>a?.(m,h),void 0,e));return p}let s=this.engine,i=this.model,u=e?.repeatPenalty??(e?.sample?1.3:1),o=e?.sample===!1?0:e?.temperature??.55,c=e?.topK??40,l=64,d=256,f=[];try{this.model.reset();for(let p=0;p<n.length;p++){let m=`batch-${p}`;s.useKvContext(m);let h=this.tok.encode(n[p]),g=null;for(let w=0;w<h.length;w+=d){let y=h.slice(w,w+d),_=w+d>=h.length;g=await this.model.topKKV(y,w,m,_?h.slice(-l):[],_?u:1)}let b=g?mt(g.ids,g.vals,{temperature:o,topK:c}):-1,v=!h.length||!Number.isInteger(b)||b<0||this.stops.has(b);f.push({i:p,ctx:m,pos:h.length,last:b,out:v?[]:[b],win:[...h.slice(-l),b].slice(-l),done:v}),v||a?.(p,this.tok.decode([b]))}for(let p=1;p<t;p++){let m=f.filter(g=>!g.done);if(!m.length)break;let h=await i.topKBatch(m.map(g=>g.last),m.map(g=>g.ctx),m.map(g=>g.pos),m.map(g=>[...new Set(g.win)]),u);m.forEach((g,b)=>{g.pos++;let v=mt(h[b].ids,h[b].vals,{temperature:o,topK:c});if(!Number.isInteger(v)||v<0||this.stops.has(v)){g.done=!0;return}g.out.push(v),g.last=v,g.win.push(v),g.win.length>l&&g.win.shift(),a?.(g.i,this.tok.decode(g.out))})}}finally{s.dropKvContexts()}return f.map(p=>this.tok.decode(p.out))}async generateDspark(n,t,e,a,s,i){this.model.reset();let u=this.tok.encode(t);if(!u.length)return"";let o=v=>mt(v.ids,v.vals,{temperature:i.sample?i.temp:0,topK:i.topK}),c=Math.max(64,i.topK),l=256,d=null;for(let v=0;v<u.length;v+=l){if(s?.())return"";let w=v+l>=u.length;d=await n.prefill(u.slice(v,v+l),v,i.sid,w,w?u.slice(-i.window):[],w?i.penalty:1,c)}let f=o(d);if(!Number.isInteger(f)||f<0||this.stops.has(f))return"";let p=[f],m=[...u.slice(-i.window),f];a?.(this.tok.decode(p));let h={...n.stats},g=f,b=u.length;try{e:for(;p.length<e&&!s?.();){let v=await n.step(g,b,i.sid,{B:Wf,K:c,penalty:i.penalty,window:m.slice(-i.window),W:i.window,pick:y=>o(y)}),w=0;for(let y of v){if(w++,!Number.isInteger(y)||y<0||this.stops.has(y)){n.keep(w);break e}if(p.push(y),m.push(y),a?.(this.tok.decode(p)),p.length>=e||s?.()){n.keep(w);break e}}n.keep(w),m.length>4*i.window&&(m=m.slice(-i.window)),b+=w,g=p[p.length-1]}}finally{n.finish()}return this.lastSpecStats={drafts:n.stats.drafted-h.drafted,accepted:n.stats.accepted-h.accepted},this.tok.decode(p)}async generateSpeculative(n,t,e,a,s,i){let u=this.tok.encode(t);if(!u.length)return"";let{sid:o,pastLen:c,fed:l}=this.planKvReuse(u),d=x=>mt(x.ids,x.vals,{temperature:i.sample?i.temp:0,topK:i.topK}),f=256,p=null;for(let x=c;x<u.length;x+=f){if(s?.())return"";let k=u.slice(x,x+f),A=x+f>=u.length;p=await n.specPrefill(k,x,o,A?u.slice(-i.window):[],A?i.penalty:1);for(let U of k)l.push(U)}let m=d(p);if(!Number.isInteger(m)||m<0||this.stops.has(m))return"";let h=[m],g=[...u.slice(-i.window),m].slice(-i.window),b=new Map;for(let x of g)b.set(x,(b.get(x)??0)+1);let v=x=>{if(h.push(x),g.push(x),b.set(x,(b.get(x)??0)+1),g.length>i.window){let k=g.shift(),A=b.get(k)-1;A===0?b.delete(k):b.set(k,A)}a?.(this.tok.decode(h))};a?.(this.tok.decode(h));let w=u.length,y=await n.specDraft([m],w,"last"),_={drafts:0,accepted:0},G=-1;for(;h.length<e&&!s?.();){let x=[...b.keys()],k=b.has(y)?x:[...x,y],[A,U]=await n.specVerify(m,y,w,o,x,k,i.penalty);_.drafts++;let P=d(A);if(!Number.isInteger(P)||P<0||this.stops.has(P)){n.specRollback(),l.push(m),G=0;break}if(P===y){if(_.accepted++,l.push(m,y),G=1,v(y),h.length>=e||s?.())break;let B=d(U);if(!Number.isInteger(B)||B<0||this.stops.has(B))break;v(B),y=await n.specDraft([P,B],w+1,"verify"),m=B,w+=2}else n.specRollback(),l.push(m),G=0,v(P),y=await n.specDraft([P],w+1,"verify0"),m=P,w+=1}return G>=0&&n.specSettle(G),this.lastSpecStats=_,this.tok.decode(h)}},Wf=5,Or="https://esm.sh/@huggingface/transformers@4.2.0",Cr={"qwen3-0.6b-shop":$s,"lfm2.5-230m":"https://huggingface.co/romainkh14/LFM2.5-230M_BRIK/resolve/main/lfm25-230m-q4.brik","qwen-0.5b":"https://huggingface.co/romainkh14/Qwen2.5-0.5B-Instruct_BRIK/resolve/main/qwen2.5-0.5b-instruct-mixed.brik","coder-0.5b":"https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/ebb2015119c907b064c512bf053e945850b5875f/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf","coder-1.5b":"https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf","lfm2.5-1.2b":"https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF/resolve/8ed288026e23958ad9dfa92d53ed773a8eee7125/LFM2.5-1.2B-Instruct-Q4_K_M.gguf","rwkv-0.4b":"https://huggingface.co/romainkh14/RWKV-7-G1a-0.4B_BRIK/resolve/main/rwkv7-g1a-0.4b-q4.brik","rwkv-0.1b":"https://huggingface.co/romainkh14/RWKV-7-G1-0.1B_BRIK/resolve/main/rwkv7-g1-0.1b-q4.brik"},$f={F16:"f16",F32:"f32",Q4W:"q4",Q8W:"q8",Q3W:"q3"},Is=12;je=new Map;Ln=new Map});var to={};Ze(to,{LocalBackend:()=>Vt});var Vt,Wn=V(()=>{"use strict";jn();Vt=class{constructor(){this.kind="main"}async preload(n,t,e){await It(n,t),e?.speculative&&await Vs(n,t)}state(n){return je.get(n)?.state}turn(n,t,e){return Dn(n.url,a=>Kn(a,n.history,n.system,n.maxTokens,n.temperature,t,()=>!!e?.aborted,n.pinned,n.repeatPenalty,n.reasoning,n.speculative))}turnBatch(n){let t=n[0];return Dn(t.url,e=>eo(e,n,t.maxTokens,t.temperature,t.repeatPenalty,t.reasoning))}unload(n){return Ys(n)}dispose(){}}});function Qf(){try{if(typeof document>"u")return"";let r=document.currentScript;if(r?.src)return new URL(r.src,document.baseURI).href}catch{}return""}function no(r){ro=r}function ao(){return ro||zf}var zf,ro,$n=V(()=>{"use strict";zf=Qf(),ro=""});var io={};Ze(io,{WorkerBackend:()=>Hn});var Hn,so=V(()=>{"use strict";$n();Hn=class{constructor(){this.kind="worker";this.seq=0;this.pending=new Map;this.states=new Map;if(typeof Worker>"u")throw new Error("Worker indisponible");let n=ao();if(!n)throw new Error("URL du script introuvable (import ESM ?) : passez workerUrl");let t=(()=>{try{return location.search}catch{return""}})(),e=`self.__brimkernSearch=${JSON.stringify(t)};importScripts(${JSON.stringify(n)});`,a=new Blob([e],{type:"text/javascript"});this.url=URL.createObjectURL(a),this.worker=new Worker(this.url);let s,i;this.hello=new Promise((u,o)=>{s=u,i=o}),this.worker.onerror=u=>i(new Error(`worker: ${u.message||"\xE9chec de chargement"}`)),this.worker.onmessage=u=>{let o=u.data;if(o.type==="hello"){s();return}let c=this.pending.get(o.id);if(c){if(o.type==="progress"){c.onProgress?.(o.status,o.progress);return}if(o.type==="token"){c.onToken?.(o.text);return}this.pending.delete(o.id),o.type==="error"?c.reject(new Error(o.message)):o.type==="state"?c.resolve(o.state):o.type==="unloaded"?c.resolve(o.ok):c.resolve(o.text??"")}}}ready(){return this.hello}send(n,t={}){let e=++this.seq,a=new Promise((s,i)=>{this.pending.set(e,{resolve:s,reject:i,...t}),this.worker.postMessage({...n,id:e})});return{id:e,done:a}}async preload(n,t,e){await this.hello,this.states.get(n)!=="ready"&&this.states.set(n,"loading");try{await this.send({type:"preload",url:n,speculative:e?.speculative},{onProgress:t}).done,this.states.set(n,"ready")}catch(a){throw this.states.set(n,"error"),a}}state(n){return this.states.get(n)}async turn(n,t,e){await this.hello;let{id:a,done:s}=this.send({type:"turn",req:n},{onToken:t}),i=()=>this.worker.postMessage({type:"stop",id:a});e?.aborted?i():e?.addEventListener("abort",i,{once:!0});try{let u=await s;return this.states.set(n.url,"ready"),u}finally{e?.removeEventListener("abort",i)}}async unload(n){await this.hello;let t=await this.send({type:"unload",url:n}).done;return this.states.delete(n),t}dispose(){this.worker.terminate(),URL.revokeObjectURL(this.url);for(let n of this.pending.values())n.reject(new Error("worker arr\xEAt\xE9"));this.pending.clear()}}});var Zf={};var Tr,Er,at,ho=V(()=>{"use strict";Wn();Tr=new Vt,Er=new Set,at=r=>self.postMessage(r);self.onmessage=async r=>{let n=r.data;if(n.type==="stop"){Er.add(n.id);return}if(n.type==="state"){at({type:"state",id:n.id,state:Tr.state(n.url)});return}try{if(n.type==="preload"){await Tr.preload(n.url,(t,e)=>at({type:"progress",id:n.id,status:t,progress:e}),{speculative:n.speculative}),at({type:"done",id:n.id});return}if(n.type==="unload"){at({type:"unloaded",id:n.id,ok:await Tr.unload(n.url)});return}if(n.type==="turn"){let t=new AbortController,e=new Proxy(t.signal,{get:(c,l)=>l==="aborted"?Er.has(n.id):Reflect.get(c,l)}),a=16,s=0,i=null,u=()=>{i!==null&&(at({type:"token",id:n.id,text:i}),i=null,s=Date.now())},o=await Tr.turn(n.req,c=>{i=c,Date.now()-s>=a&&u()},e);u(),at({type:"done",id:n.id,text:o}),Er.delete(n.id);return}}catch(t){Er.delete(n.id),at({type:"error",id:n.id,message:t instanceof Error?t.message:String(t)})}};at({type:"hello"})});var xo=new Set(["avec","pour","dans","les","des","une","est","sur","par","que","qui","quoi","comment","pourquoi","quand","vous","nous","votre","notre","mais","plus","tout","tous","cette","sont","avez","puis","faire","fait","fais","font","the","and","for","with","what","who","how","why","when","about","your","our","you","are","can","does","did","this","that","from","have","je","tu","il","elle","on","ils","elles","du","de","la","le","un","en","au","aux","ce","ces","cet","se","sa","son","ses","mon","ma","mes","ton","ta","tes","me","te","ne","pas","si","ou","et","ni","car","donc","or","to","in","at","it","is","be","as","an","by","do","no","so","my","he","we","us","me","am","was","were","been","quel","quelle","quels","quelles","which","where","bonjour","salut","hello","merci"]),er=new Map,_o=2e4;function Wr(r){let n=er.get(r);if(n!==void 0)return n;let t=Go(r);return er.size>=_o&&er.clear(),er.set(r,t),t}function Go(r){let n=r.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");return n.length<=3||(n=n.replace(/(?:ments?|ements?|eront|erait|aient|antes?|ances?|euses?|ables?|tions?|sions?|eaux|eurs?|euse|ique|iques|istes?|ings?|ness|able|ible|less|full?)$/,""),n.length>3&&(n=n.replace(/(?:er|ir|ez|ent|ais|ait|ant|ees?|es?|ed|ly|s)$/,""))),n}function Rt(r){let n=(r.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]).filter(t=>xo.has(t)?!1:/\d/.test(t)?!0:t.length>=2);return[...new Set(n)]}function ta(r,n=600){let t=[];return r.forEach((e,a)=>{let s=(e.title||"").trim(),i=(e.text||"").split(/\n\s*\n+/).map(c=>c.trim()).filter(Boolean),u="",o=()=>{u.trim()&&t.push({title:s,text:u.trim(),doc:a}),u=""};for(let c of i){if(c.length>n*1.6){o();let l=c.split(/(?<=[.!?])\s+/),d="";for(let f of l)d&&(d+" "+f).length>n?(t.push({title:s,text:d.trim(),doc:a}),d=f):d=d?`${d} ${f}`:f;d.trim()&&t.push({title:s,text:d.trim(),doc:a});continue}u&&(u+`

`+c).length>n&&o(),u=u?`${u}

${c}`:c}o()}),t}var Zn=new WeakMap;function ea(r){let n=new Set;for(let t of r)t.length>=4&&n.add(t.slice(0,4));return n}function Ao(r){let n=Zn.get(r);if(n)return n;let t=`${r.title} ${r.text}`.toLowerCase(),e=r.title.toLowerCase(),a=new Set(Rt(t).map(Wr)),s=new Set(Rt(e).map(Wr)),i={hay:t,titre:e,docStems:a,titreStems:s,docPrefix4:ea(a),titrePrefix4:ea(s)};return Zn.set(r,i),i}function Po(r,n,t){if(!r.length)return 0;let e=Ao(n),a=0,s=0;for(let i of r){let u=t.get(i)??1;s+=u;let o=Wr(i),c=o.length>=4?o.slice(0,4):null;if(e.hay.includes(i)||e.docStems.has(o)||c!==null&&e.docPrefix4.has(c)){let d=e.titre.includes(i)||e.titreStems.has(o)||c!==null&&e.titrePrefix4.has(c);a+=u*(d?2.2:1)}}return s?a/s:0}function Uo(r){let n=new Map;for(let a of r)for(let s of Rt(`${a.title} ${a.text}`))n.set(s,(n.get(s)??0)+1);let t=new Map,e=Math.max(1,r.length);for(let[a,s]of n)t.set(a,Math.log(1+e/s));return t}function ra(r,n,t=1200,e=3,a=.22,s=.5){let i=Rt(r);if(!i.length||!n.length)return[];let u=Uo(n),o=n.map(m=>({c:m,s:Po(i,m,u)})).filter(m=>m.s>=a).sort((m,h)=>h.s-m.s),c=o.length?o[0].s*s:0,l=o.filter(m=>m.s>=c),d=[],f=new Set,p=t;for(let{c:m,s:h}of l)d.length>=e||m.text.length>p||f.has(m.doc)||(d.push({chunk:m,score:h}),f.add(m.doc),p-=m.text.length);for(let{c:m,s:h}of l){if(d.length>=e)break;d.some(g=>g.chunk===m)||m.text.length>p||(d.push({chunk:m,score:h}),p-=m.text.length)}return d}function $r(r){if(Rt(r).length<2)return!1;let n=r.trim().toLowerCase();return/\?\s*$/.test(n)?!0:/^(?:who|what|when|where|why|how|which|whose|is|are|was|were|do|does|did|can|could|will|would|should|may|have|has|qui|que|quoi|quand|où|pourquoi|comment|combien|quel|quelles?|quels|est|sont|était|avez|peux|pouvez|puis|vous|y a-t-il|est-ce)\b/.test(n)}function Hr(r,n=!1){let t=r.trim();return t?n?/pas cette information|n[’']ai pas (?:cette|ces|d[’']information)|ne (?:sais|dispose) pas|pas en mesure de (?:vous )?(?:aider|répondre|renseigner|fournir)|ne peux pas (?:vous )?(?:aider|fournir|renseigner|répondre)/i.test(t):/do not have (?:that|this|any) information|don[’']t have (?:that|this|any) information|no information (?:about|on)|(?:can[’']t|cannot|not able to|unable to) (?:assist|provide|answer|access|help you with that)/i.test(t):!1}function qo(r){let n=r.trim().toLowerCase().replace(/[!?.,;:\-_]/g,"").trim();return/^(hi|hello|hey|greetings|good\s+(morning|afternoon|evening|day)|bonjour|salut|coucou|bonsoir|how\s+are\s+you|how\s+are\s+you\s+doing|ça\s+va|ca\s+va|comment\s+vas?-tu|comment\s+allez-vous|who\s+are\s+you|qui\s+es-tu|merci|thanks|thank\s+you|what\s+can\s+you\s+do|que\s+peux-tu\s+faire)$/i.test(n)}function tr(r,n,t=!1){if(n&&qo(n))return"";if(!r.length)return n&&!$r(n)?t?`

Ce message n\u2019appelle aucune fiche : r\xE9ponds en une phrase courte et aimable.`:`

This message needs no reference note: reply in one short, friendly sentence.`:t?`

Aucune fiche de r\xE9f\xE9rence ne correspond \xE0 cette question. Dis que tu n\u2019as pas cette information : ne devine pas.`:`

No reference note matches this question. Say that you do not have this information: do not guess.`;let e=r.map((s,i)=>`[${i+1}]${s.title?` ${s.title}`:""}
${s.text}`).join(`

`);return`

${t?"R\xE9ponds UNIQUEMENT \xE0 partir des fiches ci-dessous, en fran\xE7ais. Reprends leurs chiffres exactement. Si la r\xE9ponse n\u2019y est pas, dis que tu n\u2019as pas cette information : n\u2019invente jamais pour combler.":"Answer using ONLY the reference notes below. Copy their figures exactly. If the answer is not in them, say you do not have that information: never fill the gap with what you assume."}

--- NOTES ---
${e}
--- END OF NOTES ---`}function na(r){let n=Array.isArray(r)?r:[r],t=[];for(let e of n)typeof e=="string"&&e.trim()?t.push({text:e}):e&&typeof e=="object"&&typeof e.text=="string"&&e.text.trim()&&t.push({title:e.title,text:e.text});return t}function Bo(r){let n=r.replace(/×/g,"*").replace(/÷/g,"/").replace(/,/g,".").replace(/[\s  ]/g,"").replace(/=+$/,"");if(!n||n.length>200)return null;let t=0,e=()=>n[t],a=()=>{let d=/^\d+(\.\d+)?/.exec(n.slice(t));return d?(t+=d[0].length,parseFloat(d[0])):null},s=()=>{if(e()==="("){t++;let d=c();return d===null||e()!==")"?null:(t++,d)}return a()},i=()=>{if(e()==="-"){t++;let d=i();return d===null?null:-d}return s()},u=()=>{let d=i();if(d===null)return null;if(e()==="^"){t++;let f=u();return f===null?null:Math.pow(d,f)}return d},o=()=>{let d=u();for(;d!==null&&(e()==="*"||e()==="/"||e()==="%");){let f=n[t++],p=u();if(p===null)return null;d=f==="*"?d*p:f==="/"?d/p:d%p}return d},c=()=>{let d=o();for(;d!==null&&(e()==="+"||e()==="-");){let f=n[t++],p=o();if(p===null)return null;d=f==="+"?d+p:d-p}return d},l=c();return t===n.length&&l!==null&&Number.isFinite(l)?l:null}function aa(r,n=3){let t=[],e=new Set,a=/[\d(][\d\s  .,+\-*/×÷%^()]*[\d)]\s*=?/g;for(let s of r.matchAll(a)){let i=s[0].trim();if(t.length>=n)break;if(e.has(i)||/\d{1,2}[/.]\d{1,2}[/.]\d{2,4}/.test(i)||/\d+:\d+/.test(r.slice(Math.max(0,s.index-1),s.index+i.length+1)))continue;let u=(i.match(/[+\-*/×÷%^]/g)||[]).length,o=/[*×÷%^(]/.test(i)||/=$/.test(i)||u>=2;if(u===0||!o)continue;let c=Bo(i);if(c===null)continue;let l=i.replace(/=+$/,"").trim();/[+\-*/×÷%^]/.test(l)&&(e.add(i),t.push({expr:l,value:c}))}return t}function ia(r){let n=Math.round(r*1e9)/1e9;return Number.isInteger(n),String(n)}function rr(r){return new Date().toLocaleDateString(r==="fr"?"fr-FR":"en-US",{weekday:"long",year:"numeric",month:"long",day:"numeric"})}var So=1e4,Fo=600;function Tt(r){if(!Array.isArray(r))return[];let n=[];for(let t of r){if(t==="calc"||t==="date"){n.push(t);continue}let e=t;if(e&&typeof e=="object"&&typeof e.name=="string"&&e.name.trim()&&typeof e.run=="function"&&(e.match instanceof RegExp||typeof e.match=="function")){n.push(e);continue}console.warn("[brimkern] outil ignor\xE9 (attendu : 'calc', 'date', ou { name, match, run }) :",t)}return n}var sa=r=>r.includes("date");function oa(r){return r?`
(Date du jour : ${rr("fr")}.)`:`
(Today's date: ${rr("en")}.)`}var Mo=/\b(?:today|tonight|what\s+day|which\s+day|what\s+date|what\s+year|what\s+month|current\s+(?:date|day|year)|aujourd(?:'|’)hui|quel\s+jour|quelle\s+date|quelle\s+ann[ée]e|quel\s+mois|on\s+est\s+quel)\b/i,Oo=(r,n)=>new Promise((t,e)=>{let a=setTimeout(()=>e(new Error(`outil sans r\xE9ponse apr\xE8s ${n} ms`)),n);r.then(s=>{clearTimeout(a),t(s)},s=>{clearTimeout(a),e(s)})});async function Nr(r,n,t){let e=[];for(let a of r){if(a==="date"){Mo.test(n)&&e.push({name:"date",result:rr(t?"fr":"en")});continue}if(a==="calc"){let s=aa(n);s.length&&e.push({name:t?"calculatrice":"calculator",result:s.map(i=>`${i.expr} = ${ia(i.value)}`).join(" ; ")});continue}try{if(!(a.match instanceof RegExp?a.match.test(n):a.match(n)))continue;let i=await Oo(Promise.resolve(a.run(n)),So),u=String(i??"").replace(/\s+/g," ").trim().slice(0,Fo);u&&e.push({name:a.name.replace(/\s+/g," ").trim().slice(0,40),result:u})}catch(s){console.error(`[brimkern] outil \xAB ${a.name} \xBB a \xE9chou\xE9 :`,s)}}return e}function Et(r,n){if(!r.length)return"";let t=r.map(e=>n?`${e.name} : ${e.result}`:`${e.name}: ${e.result}`).join(" \xB7 ");return n?`[R\xE9sultats d\u2019outils locaux. Exacts, utilise-les tels quels : ${t}]`:`[Local tool results. Exact values, use them as-is: ${t}]`}jn();async function oo(r){let{LocalBackend:n}=await Promise.resolve().then(()=>(Wn(),to));if(r!==!0)return new n;try{let{WorkerBackend:t}=await Promise.resolve().then(()=>(so(),io)),e=new t;return await e.ready(),e}catch(t){return console.warn("[brimkern] Web Worker indisponible : inf\xE9rence sur le thread principal",t),new n}}$n();var If=`
Answer briefly and honestly. If you do not know something, say so: never invent facts or details.
You have no tools and no internet access: never emit tool calls, reply in plain text only.`,Vf=`
Answer briefly and honestly. If you do not know something, say so: never invent facts or details.
Bracketed tool results in the message are exact facts: use them as-is. Never emit tool calls yourself, reply in plain text only.`;function ht(r){return r.lang?r.lang==="fr":r.system?/[àâäéèêëîïôöùûüç]|\b(?:bonjour|salut|vous|tu|réponds|conseiller|boutique|aide|aidez|client|magasin)\b/i.test(r.system):!!(typeof document<"u"&&/^fr\b/i.test(document.documentElement.lang||"")||typeof navigator<"u"&&/^fr\b/i.test(navigator.language||""))}function Ot(r){let n=Tt(r.tools),t=sa(n)?oa(ht(r)):"",e=r.guardrails===!1?"":n.length?Vf:If,a=(r.system||"You are a helpful assistant.")+e+t,s=d=>d.flatMap(f=>[{role:"user",content:f.user},{role:"assistant",content:f.assistant}]),i=n.length?Yf(ht(r)):[];if(!r.knowledge)return{system:()=>a,userTurn:(d,f)=>({text:f?`${d}

${f}`:d,sources:[],conversationnel:!1}),pinned:s([...i,...r.examples||[]])};let u=ta(na(r.knowledge)),o=r.knowledgeBudget??1200,c=ht(r),l=c?a+`

Le message utilisateur peut inclure des fiches de r\xE9f\xE9rence entre des balises ---. Dans ce cas, r\xE9ponds uniquement \xE0 partir de ces fiches en citant fid\xE8lement leurs informations dans la langue de la question. Si aucune note ne correspond, indique poliment que tu n\u2019as pas cette information.`:a+`

The user message may include reference notes between --- markers. When it does, answer from those notes and quote their figures exactly. When it says no note matches, say you do not have that information.`;return{system:()=>l,userTurn:(d,f)=>{let p=ra(d,u,o);if(f&&!p.length)return{text:`${d}

${f}`,sources:[],conversationnel:!1};let m=tr(p.map(g=>g.chunk),d,c).trim(),h=g=>f?`${g}

${f}`:g;return{text:m?`${h(m)}

Question: ${d}`:h(d),sources:m?p.map(({chunk:g,score:b})=>({title:g.title,text:g.text,score:b,doc:g.doc})):[],conversationnel:!p.length&&!$r(d)}},pinned:s([...Xf(c),...i,...r.examples||[]])}}function Yf(r=!1){let n=(t,e)=>`${t}

${Et(e,r)}`;return r?[{user:n("Combien font 45*3 ?",[{name:"calculatrice",result:"45*3 = 135"}]),assistant:"45*3 = 135."},{user:n("Il vous en reste en rayon ?",[{name:"rayon",result:"3 exemplaires en rayon"}]),assistant:"Oui \u2014 il en reste 3 exemplaires en rayon."}]:[{user:n("What is 45*3?",[{name:"calculator",result:"45*3 = 135"}]),assistant:"45*3 = 135."},{user:n("Do you still have some on the shelf?",[{name:"shelf",result:"3 items on the shelf"}]),assistant:"Yes \u2014 3 items are on the shelf."}]}function Xf(r=!1){let n=(a,s)=>({title:a,text:s,doc:0}),t=(a,s)=>`${tr(a,void 0,r).trim()}

Question: ${s}`,e=(a,s)=>`${tr(a,s,r).trim()}

Question: ${s}`;return r?[{user:"Bonjour !",assistant:"Bonjour ! Comment puis-je vous aider ?"},{user:t([n("Guide des tailles",`Tableau des correspondances :
- Pointure EU 38 : 24,0 cm (US 6,5)
- Pointure EU 39 : 24,5 cm (US 7,0)
- Pointure EU 41 : 26,0 cm (US 8,0)`)],"Je fais du 41, quelle taille en cm ?"),assistant:"La pointure 41 correspond \xE0 26,0 cm."},{user:t([n("Retours","Les retours sont gratuits sous 14 jours. Le remboursement est effectu\xE9 sous 3 jours ouvr\xE9s.")],"Combien de temps pour retourner un article ?"),assistant:"Vous disposez de 14 jours pour retourner un article."},{user:t([],"Qui a gagn\xE9 la Coupe du Monde 1998 ?"),assistant:"Je n\u2019ai pas cette information dans mes fiches."},{user:e([],"Tu es un robot ?"),assistant:"Je suis un assistant automatique, oui. Comment puis-je vous aider ?"}]:[{user:"Hello!",assistant:"Hello! How can I help you today?"},{user:t([n("Size guide",`Size conversions:
- Size EU 38: 24.0 cm (US 6.5)
- Size EU 39: 24.5 cm (US 7.0)
- Size EU 41: 26.0 cm (US 8.0)`)],"I wear a 41, what is that in cm?"),assistant:"A size 41 is 26.0 cm."},{user:t([n("Returns","Returns are free within 14 days. Refunds are issued within 3 working days.")],"How long do I have to return an item?"),assistant:"You have 14 days to return an item."},{user:t([],"Who won the 1998 World Cup?"),assistant:"I do not have that information in my notes."},{user:e([],"Are you a robot?"),assistant:"I am an automated assistant, yes. How can I help?"}]}function uo(r){let n=r.trim(),t=n.match(/```(?:json)?\s*([\s\S]*?)```/i),e=t?t[1].trim():n,a=e.search(/[\[{]/);if(a===-1)return null;let s=e[a],i=s==="{"?"}":"]",u=0,o=!1,c=!1;for(let l=a;l<e.length;l++){let d=e[l];if(o){if(c){c=!1;continue}if(d==="\\"){c=!0;continue}d==='"'&&(o=!1);continue}if(d==='"'){o=!0;continue}if(d===s)u++;else if(d===i&&(u--,u===0))return e.slice(a,l+1)}return null}function Rr(r,n,t="$"){let e=[];if(n.enum&&!n.enum.some(a=>Object.is(a,r)))return e.push(`${t}: expected one of ${JSON.stringify(n.enum)}, got ${JSON.stringify(r)}`),e;if(n.type&&!(n.type==="null"&&r===null||n.type==="boolean"&&typeof r=="boolean"||n.type==="string"&&typeof r=="string"||n.type==="number"&&typeof r=="number"&&Number.isFinite(r)||n.type==="integer"&&typeof r=="number"&&Number.isInteger(r)||n.type==="array"&&Array.isArray(r)||n.type==="object"&&typeof r=="object"&&r!==null&&!Array.isArray(r)))return e.push(`${t}: expected ${n.type}, got ${r===null?"null":Array.isArray(r)?"array":typeof r}`),e;if(n.type==="object"&&r&&typeof r=="object"&&!Array.isArray(r)){let a=r;for(let s of n.required??[])(!(s in a)||a[s]===void 0)&&e.push(`${t}.${s}: missing required field`);if(n.properties)for(let[s,i]of Object.entries(n.properties))s in a&&a[s]!==void 0&&e.push(...Rr(a[s],i,`${t}.${s}`))}return n.type==="array"&&Array.isArray(r)&&n.items&&r.forEach((a,s)=>e.push(...Rr(a,n.items,`${t}[${s}]`))),e}function co(r,n,t="en"){let e=JSON.stringify(r),a=t==="fr"?`R\xE9ponds UNIQUEMENT par un JSON valide respectant strictement ce sch\xE9ma (aucun texte avant ni apr\xE8s, aucun bloc markdown) :
${e}`:`Reply ONLY with valid JSON strictly matching this schema (no text before or after, no markdown fences):
${e}`;return n?`${n.trim()}

${a}`:a}async function lo(r,n,t,e={}){let a=Math.max(1,(e.retries??1)+1),s="",i="";for(let u=1;u<=a;u++){let o=u===1?n:e.lang==="fr"?`Ta r\xE9ponse pr\xE9c\xE9dente n'\xE9tait pas valide (${i}). Corrige et rends UNIQUEMENT le JSON valide.`:`Your previous reply was invalid (${i}). Fix it and return ONLY valid JSON.`;s=await r(o);let c=uo(s);if(!c){i="no JSON object or array found";continue}try{let l=JSON.parse(c),d=Rr(l,t);if(d.length===0)return{data:l,raw:s,attempts:u};i=d.join("; ")}catch(l){i=String(l?.message||"invalid JSON syntax")}}throw new Error(`Brimkern.generateJson failed after ${a} attempt(s): ${i}`)}function Jf(r){return typeof r=="string"?r:Array.isArray(r)?r.map(n=>n?.type==="text"&&typeof n.text=="string"?n.text:"").join(""):""}function fo(r){let n=[],t=[];for(let a of r){let s=Jf(a.content);a.role==="system"?s.trim()&&n.push(s.trim()):(a.role==="user"||a.role==="assistant")&&t.push({role:a.role,content:s})}let e=t.length&&t[t.length-1].role==="user"?t.pop().content:"";return{system:n.length?n.join(`

`):void 0,history:t,lastUser:e}}function po(r,n={}){function t(e){let{system:a,history:s,lastUser:i}=fo(e.messages||[]),u=e.model||n.model||"qwen3-0.6b-shop",o=r({...n,model:u,system:a??n.system,history:s,maxTokens:e.max_tokens??n.maxTokens,temperature:e.temperature??n.temperature}),c=`chatcmpl-bk-${Date.now().toString(36)}`,l=Math.floor(Date.now()/1e3);return e.stream?{async*[Symbol.asyncIterator](){let d=[],f=null,p=!1,m=null,h="",g=!1,b=v=>{d.push(v),f?.(),f=null};for(o.ask(i,{signal:e.signal,onToken:v=>{let w=v.slice(h.length);if(h=v,!w)return;let y={id:c,object:"chat.completion.chunk",created:l,model:u,choices:[{index:0,delta:g?{content:w}:{role:"assistant",content:w},finish_reason:null}]};g=!0,b(y)}}).then(()=>{b({id:c,object:"chat.completion.chunk",created:l,model:u,choices:[{index:0,delta:{},finish_reason:"stop"}]}),p=!0,f?.()}).catch(v=>{m=v,p=!0,f?.()}).finally(()=>o.destroy());!p||d.length>0;)d.length>0?yield d.shift():await new Promise(v=>{f=v});if(m)throw m}}:o.ask(i,{signal:e.signal}).then(d=>({id:c,object:"chat.completion",created:l,model:u,choices:[{index:0,message:{role:"assistant",content:d},finish_reason:"stop"}]})).finally(()=>o.destroy())}return{chat:{completions:{create:t}}}}function mo(r,n={}){let t=n.model||"qwen3-0.6b-shop";function e(a){let s=a.filter(i=>i.role==="system"||i.role==="user"||i.role==="assistant").map(i=>({role:i.role,content:i.content}));return fo(s)}return{specificationVersion:"v1",provider:"brimkern",modelId:t,defaultObjectGenerationMode:"json",async doGenerate(a){let{system:s,history:i,lastUser:u}=e(a.prompt||[]),o=r({...n,model:t,system:s??n.system,history:i,maxTokens:a.maxTokens??n.maxTokens,temperature:a.temperature??n.temperature});try{return{text:await o.ask(u,{signal:a.abortSignal}),finishReason:"stop",usage:{promptTokens:NaN,completionTokens:NaN},rawCall:{rawPrompt:u,rawSettings:{model:t}}}}finally{o.destroy()}},async doStream(a){let{system:s,history:i,lastUser:u}=e(a.prompt||[]),o=r({...n,model:t,system:s??n.system,history:i,maxTokens:a.maxTokens??n.maxTokens,temperature:a.temperature??n.temperature}),c="";return{stream:new ReadableStream({start(d){o.ask(u,{signal:a.abortSignal,onToken:f=>{let p=f.slice(c.length);c=f,p&&d.enqueue({type:"text-delta",textDelta:p})}}).then(()=>{d.enqueue({type:"finish",finishReason:"stop",usage:{promptTokens:NaN,completionTokens:NaN}}),d.close()}).catch(f=>{d.enqueue({type:"error",error:f}),d.close()}).finally(()=>o.destroy())}}),rawCall:{rawPrompt:u,rawSettings:{model:t}}}}}}var ed=typeof self<"u"&&typeof self.importScripts=="function"&&typeof document>"u";ed&&Promise.resolve().then(()=>(ho(),Zf));var Dr=null,Yt=null,Nn;function Ct(){return Dr||(Dr=oo(Nn).then(r=>(Yt=r,r))),Dr}var td=()=>Yt?.kind??"pending";function Qn(r){if(r.workerUrl&&no(r.workerUrl),r.worker!==void 0){if(Dr&&Nn!==r.worker){console.warn("[brimkern] option `worker` ignor\xE9e : le backend est d\xE9j\xE0 d\xE9marr\xE9 et partag\xE9 par la page.");return}Nn=r.worker}}function bo(){let r=new Map;return{on(n,t){let e=r.get(n);return e||r.set(n,e=new Set),e.add(t),()=>{e.delete(t)}},emit(n,...t){let e=r.get(n);if(e)for(let a of[...e])try{a(...t)}catch(s){console.error("[brimkern] \xE9couteur `"+n+"` a lev\xE9 :",s)}},clear(){r.clear()}}}function Xt(r){if(!Array.isArray(r))return[];let n=[];for(let t of r){let e=t?.role,a=t?.content;(e==="user"||e==="assistant")&&typeof a=="string"&&a.trim()&&n.push({role:e,content:a})}return n}var vo={en:{ouvrir:"Open the chat",fermer:"Close",placeholder:"Type a message\u2026",note:"Local AI \u2014 runs on your GPU, nothing is sent anywhere.",erreur:"Error: ",vide:"Sorry, I can only answer in plain text here: could you rephrase?",aide:"I\u2019m here to help \u2014 what would you like to know?",mo:"MB",sources:"Sources:",phases:{init:"Starting up\u2026",download:"downloading the model\u2026",tokenizer:"tokenizer\u2026",gpu:"weights to the GPU\u2026"},erreurs:{"no-webgpu":"This browser does not support WebGPU: the local assistant cannot run here."}},fr:{ouvrir:"Ouvrir le chat",fermer:"Fermer",placeholder:"\xC9cris un message\u2026",note:"IA locale \u2014 tourne sur votre GPU, aucune donn\xE9e envoy\xE9e.",erreur:"Erreur : ",vide:"D\xE9sol\xE9, je ne peux r\xE9pondre qu\u2019en texte simple ici : pouvez-vous reformuler ?",aide:"Je suis l\xE0 pour vous aider \u2014 que voulez-vous savoir ?",mo:"Mo",sources:"Sources :",phases:{init:"initialisation\u2026",download:"t\xE9l\xE9chargement du mod\xE8le\u2026",tokenizer:"tokenizer\u2026",gpu:"poids sur le GPU\u2026"},erreurs:{"no-webgpu":"Ce navigateur ne prend pas en charge WebGPU : l\u2019assistant local ne peut pas tourner ici."}}};function rd(r,n){if(!n)return r;let t=a=>typeof a=="string"&&!!a.trim(),e={...r.phases};if(n.phases&&typeof n.phases=="object")for(let[a,s]of Object.entries(n.phases))t(s)&&(e[a]=s);return{...r,...t(n.open)?{ouvrir:n.open}:null,...t(n.close)?{fermer:n.close}:null,...t(n.placeholder)?{placeholder:n.placeholder}:null,...t(n.note)?{note:n.note}:null,...t(n.error)?{erreur:n.error}:null,...t(n.empty)?{vide:n.empty}:null,...t(n.help)?{aide:n.help}:null,...t(n.sources)?{sources:n.sources}:null,...t(n.mb)?{mo:n.mb}:null,phases:e}}var nd=(r,n)=>r.phases[n]??n,go=(r,n)=>n?.code&&r.erreurs[n.code]||n?.message||String(n);function Jt(r={}){Qn(r);let n=Mt(r.model),t=r.maxTokens||220,e=r.knowledge,a=Ot(r),s=ht(r),i=Xt(r.history),u=[],o=bo(),c=!1,l=!1,d=!1,f=()=>r.temperature??(e?.25:.55),p=Tt(r.tools),m=h=>{if(c)throw new Error(`brimkern: ${h} impossible pendant une g\xE9n\xE9ration`)};return{async ask(h,g={}){if(l)throw new Error("session d\xE9truite");if(c)throw new Error("g\xE9n\xE9ration d\xE9j\xE0 en cours sur cette session");c=!0,i.push({role:"user",content:h}),o.emit("message",{role:"user",content:h});try{let b=await Nr(p,h,s);for(let A of b)o.emit("tool",A);let{text:v,sources:w,conversationnel:y}=a.userTurn(h,Et(b,s));u=w,g.onSources?.(w);let _=[...i.slice(0,-1),{role:"user",content:v}],G=await Ct();await G.preload(n,(A,U)=>o.emit("progress",A,U),{speculative:r.speculative}),d||(d=!0,o.emit("ready"));let x={url:n,history:_,system:a.system(h),maxTokens:g.maxTokens||t,temperature:g.temperature??f(),pinned:a.pinned,repeatPenalty:r.repeatPenalty,reasoning:r.reasoning,speculative:r.speculative},k=await G.turn(x,g.onToken,g.signal);return g.signal?.aborted?(i.pop(),""):(y&&Hr(k,s)&&(k=vo[s?"fr":"en"].aide),i.push({role:"assistant",content:k}),o.emit("message",{role:"assistant",content:k,sources:w}),k)}catch(b){throw i.pop(),o.emit("error",b instanceof Error?b:new Error(String(b))),b}finally{c=!1}},async askBatch(h,g={}){if(l)throw new Error("session d\xE9truite");if(c)throw new Error("g\xE9n\xE9ration d\xE9j\xE0 en cours sur cette session");if(!h.length)return[];c=!0;try{let b=await Ct();await b.preload(n,(y,_)=>o.emit("progress",y,_),{speculative:r.speculative}),d||(d=!0,o.emit("ready"));let v=h.map(y=>({url:n,history:[{role:"user",content:a.userTurn(y,"").text}],system:a.system(y),maxTokens:g.maxTokens??t,temperature:f(),pinned:a.pinned,repeatPenalty:r.repeatPenalty,reasoning:r.reasoning,speculative:r.speculative}));if(b.turnBatch)return await b.turnBatch(v);let w=[];for(let y of v)w.push(await b.turn(y));return w}catch(b){throw o.emit("error",b instanceof Error?b:new Error(String(b))),b}finally{c=!1}},reset(){i=[],u=[]},destroy(){l=!0,i=[],u=[],o.clear()},get history(){return i.slice()},get lastSources(){return u.slice()},setHistory(h){m("setHistory"),i=Xt(h)},setKnowledge(h){m("setKnowledge"),e=h,a=Ot({...r,knowledge:h}),u=[]},setSystem(h,g={}){m("setSystem"),r={...r,system:h,...g.guardrails!==void 0?{guardrails:g.guardrails}:{}},a=Ot({...r,knowledge:e})},on:o.on}}function ad(){if(document.getElementById("bk-style"))return;let r=document.createElement("style");r.id="bk-style",r.textContent=`
  .bk-fab{position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:16px;background:var(--bk-accent);color:#fff;border:none;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25);font-size:24px;z-index:2147483000;display:flex;align-items:center;justify-content:center;transition:transform .15s}
  .bk-fab:hover{transform:translateY(-2px)}
  .bk-panel{position:fixed;right:20px;bottom:88px;width:360px;max-width:calc(100vw - 40px);height:520px;max-height:calc(100vh - 120px);background:var(--bk-bg,#f2efe8);border:1px solid var(--bk-border,#e0dccf);border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.28);z-index:2147483000;display:none;flex-direction:column;overflow:hidden;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;color:var(--bk-text,#1a1a1a)}
  .bk-panel.bk-open{display:flex}
  .bk-hd{padding:12px 14px;background:var(--bk-surface,#fff);border-bottom:1px solid var(--bk-border2,#ece8dd);display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px}
  .bk-hd .bk-dot{width:8px;height:8px;border-radius:50%;background:var(--bk-accent)}
  .bk-hd .bk-x{margin-left:auto;background:none;border:none;cursor:pointer;color:var(--bk-muted,#8b887f);font-size:18px;line-height:1}
  .bk-msgs{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px}
  .bk-m{max-width:82%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word}
  .bk-m.bk-u{align-self:flex-end;background:var(--bk-accent);color:#fff;border-bottom-right-radius:4px}
  .bk-m.bk-a{align-self:flex-start;background:var(--bk-surface,#fff);border:1px solid var(--bk-border2,#ece8dd);border-bottom-left-radius:4px}
  .bk-src{align-self:flex-start;max-width:82%;margin-top:-6px;font-size:10.5px;line-height:1.4;color:var(--bk-muted,#8b887f)}
  .bk-src b{font-weight:600;color:var(--bk-muted2,#6f6c64)}
  .bk-foot{padding:10px;border-top:1px solid var(--bk-border2,#ece8dd);background:var(--bk-surface,#fff);display:flex;gap:8px}
  .bk-in{flex:1;border:1px solid var(--bk-border,#e0dccf);border-radius:10px;padding:9px 11px;font-size:14px;font-family:inherit;background:var(--bk-surface,#fff);color:var(--bk-text,#1a1a1a);resize:none;outline:none}
  .bk-in:focus{border-color:var(--bk-accent)}
  .bk-send{background:var(--bk-accent);color:#fff;border:none;border-radius:10px;padding:0 14px;cursor:pointer;font-size:14px}
  .bk-send:disabled{opacity:.5;cursor:default}
  .bk-note{font-size:10.5px;color:var(--bk-muted,#8b887f);text-align:center;padding:4px 8px 8px}
  `,document.head.appendChild(r)}function id(r){if(!r)return"#c72c1e";if(/^#[0-9a-fA-F]{3,8}$/.test(r))return r;try{if(typeof CSS<"u"&&CSS.supports("color",r)&&!/[{};()]/.test(r))return r}catch{}return"#c72c1e"}function sd(r,n){let t=r.knowledge,e=Ot(r),a=ht(r),s=rd(vo[a?"fr":"en"],r.labels),i=id(r.accent),u=r.title||"Assistant",o=r.maxTokens||220,c=Tt(r.tools);ad();let l=document.createElement("button");l.className="bk-fab",l.setAttribute("aria-label",s.ouvrir),l.textContent="\u{1F4AC}";let d=document.createElement("div");if(d.className="bk-panel",l.style.setProperty("--bk-accent",i),d.style.setProperty("--bk-accent",i),r.position==="bottom-left")for(let C of[l,d])C.style.left="20px",C.style.right="auto";let f=(C,$,N)=>typeof C=="number"&&Number.isFinite(C)?Math.min(N,Math.max($,Math.round(C))):null,p=f(r.width,300,480),m=f(r.height,380,720);p&&(d.style.width=`${p}px`),m&&(d.style.height=`${m}px`);let h={"--bk-bg":"#211f1c","--bk-surface":"#2c2a26","--bk-border":"#413e38","--bk-border2":"#3a3733","--bk-text":"#f0eee8","--bk-muted":"#a29e93","--bk-muted2":"#c6c2b8"},g=C=>{for(let $ of[l,d])for(let[N,ne]of Object.entries(h))C?$.style.setProperty(N,ne):$.style.removeProperty(N)},b=null,v=null;r.theme==="dark"?g(!0):r.theme==="auto"&&typeof matchMedia=="function"&&(b=matchMedia("(prefers-color-scheme: dark)"),g(b.matches),v=C=>g(C.matches),b.addEventListener("change",v)),d.innerHTML=`
    <div class="bk-hd"><span class="bk-dot"></span><span>${Lr(u)}</span><button class="bk-x" aria-label="${Lr(s.fermer)}">\xD7</button></div>
    <div class="bk-msgs"></div>
    <div class="bk-foot"><textarea class="bk-in" rows="1" placeholder="${Lr(s.placeholder)}"></textarea><button class="bk-send">\u2191</button></div>
    <div class="bk-note">${Lr(s.note)}</div>`,document.body.appendChild(l),document.body.appendChild(d);let w=d.querySelector(".bk-msgs"),y=d.querySelector(".bk-in"),_=d.querySelector(".bk-send"),G=d.querySelector(".bk-x"),x=Xt(r.history),k=!1,A=!1,U=!1,P=new AbortController,B=(C,$)=>{let N=document.createElement("div");return N.className=`bk-m ${C==="user"?"bk-u":"bk-a"}`,N.textContent=$,w.appendChild(N),w.scrollTop=w.scrollHeight,N},F=C=>{if(!r.showSources||!C.length)return;let $=document.createElement("div");$.className="bk-src";let N=document.createElement("b");N.textContent=`${s.sources} `,$.appendChild(N),$.appendChild(document.createTextNode(C.map((ne,ae)=>`[${ae+1}] ${ne.title||ne.text.slice(0,40).replace(/\s+/g," ").trim()+"\u2026"}`).join(" \xB7 "))),w.appendChild($),w.scrollTop=w.scrollHeight},q=()=>{w.textContent="";for(let C of x)B(C.role,C.content)};x.length?q():r.greeting&&(x.push({role:"assistant",content:r.greeting}),B("assistant",r.greeting));let S=Mt(r.model),M=()=>{if(!A){A=!0;let C=B("assistant",s.phases.init);C.classList.add("bk-status"),Ct().then($=>$.preload(S,(N,ne)=>{n.emit("progress",N,ne);let ae=nd(s,N);C.textContent=ne?.total?`${ae} ${Math.round(ne.loaded/1048576)} / ${Math.round(ne.total/1048576)} ${s.mo}`:ae},{speculative:r.speculative})).then(()=>{C.remove(),n.emit("ready")}).catch($=>{C.textContent=s.erreur+go(s,$),A=!1,n.emit("error",$ instanceof Error?$:new Error(String($)))})}return Ct()},O=async C=>{k=!0,_.disabled=!0,x.push({role:"user",content:C}),B("user",C),n.emit("message",{role:"user",content:C});let $=B("assistant","\u2026");try{await M();let N=await Nr(c,C,a);for(let T of N)n.emit("tool",T);let{text:ne,sources:ae,conversationnel:ie}=e.userTurn(C,Et(N,a)),ue=[...x.slice(0,-1),{role:"user",content:ne}],j={url:S,history:ue,system:e.system(C),maxTokens:o,temperature:t?.25:.55,pinned:e.pinned,speculative:r.speculative},I=await(await Ct()).turn(j,T=>{$.textContent=T||"\u2026",w.scrollTop=w.scrollHeight},P.signal);return U?"":(I?ie&&Hr(I,a)&&(I=s.aide):I=s.vide,$.textContent=I,x.push({role:"assistant",content:I}),F(ae),n.emit("message",{role:"assistant",content:I,sources:ae}),I)}catch(N){throw $.textContent=s.erreur+go(s,N),n.emit("error",N instanceof Error?N:new Error(String(N))),N}finally{k=!1,_.disabled=!1,U||y.focus()}},R=()=>{let C=y.value.trim();!C||k||U||(y.value="",O(C).catch(()=>{}))},D=C=>{U||d.classList.contains("bk-open")!==C&&(d.classList.toggle("bk-open",C),C&&(y.focus(),M()),n.emit(C?"open":"close"))};return l.onclick=()=>D(!d.classList.contains("bk-open")),G.onclick=()=>D(!1),_.onclick=R,y.onkeydown=C=>{C.key==="Enter"&&!C.shiftKey&&(C.preventDefault(),R())},{open:()=>D(!0),close:()=>D(!1),toggle:()=>D(!d.classList.contains("bk-open")),ask(C){if(U)return Promise.reject(new Error("brimkern: widget d\xE9mont\xE9"));let $=String(C??"").trim();return $?k?Promise.reject(new Error("g\xE9n\xE9ration d\xE9j\xE0 en cours sur ce widget")):(D(!0),O($)):Promise.reject(new Error("brimkern: ask() attend une question non vide"))},destroy(){U||(U=!0,P.abort(),b&&v&&b.removeEventListener("change",v),l.onclick=null,G.onclick=null,_.onclick=null,y.onkeydown=null,l.remove(),d.remove(),x=[])},setKnowledge(C){t=C,e=Ot({...r,knowledge:C})},setHistory(C){if(k)throw new Error("brimkern: setHistory impossible pendant une g\xE9n\xE9ration");x=Xt(C),q()},history:()=>x.slice(),el:d}}function Lr(r){return r.replace(/[&<>"']/g,n=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[n])}var od=(r={})=>{let n=bo(),t=null,e=!1,a=!1,s=[],i=o=>{t?o(t):!e&&!a&&s.push(o)},u=()=>{if(!(a||t)){t=sd(r,n);for(let o of s.splice(0))o(t)}};return typeof window>"u"||typeof document>"u"?(e=!0,console.warn("[brimkern] embed() ignor\xE9 : aucun DOM (rendu serveur ?). Appelez-le dans un effet client.")):(Qn(r),document.body?u():window.addEventListener("DOMContentLoaded",u,{once:!0})),{open:()=>i(o=>o.open()),close:()=>i(o=>o.close()),toggle:()=>i(o=>o.toggle()),ask(o){return e?Promise.reject(new Error("brimkern: ask() sans DOM (rendu serveur ?)")):a?Promise.reject(new Error("brimkern: widget d\xE9mont\xE9")):new Promise((c,l)=>i(d=>d.ask(o).then(c,l)))},destroy(){a=!0,s.length=0,t?.destroy(),t=null,n.clear()},setKnowledge:o=>i(c=>c.setKnowledge(o)),setHistory:o=>i(c=>c.setHistory(o)),get history(){return t?t.history():Xt(r.history)},get el(){return t?t.el:null},on:n.on}};var ud=async r=>{if(typeof r!="object"||r===null||typeof r.prompt!="string"||!r.schema)throw new TypeError("Brimkern.generateJson expects { prompt: string, schema: JsonSchema, ... }.");let n=r.lang??(ht(r)?"fr":"en"),t=Jt({...r,system:co(r.schema,r.system,n),temperature:r.temperature??0,repeatPenalty:r.repeatPenalty??1});try{return await lo(e=>t.ask(e,{signal:r.signal}),r.prompt,r.schema,{retries:r.retries,lang:n})}finally{t.destroy()}},cd=(r={})=>po(Jt,r),ld=(r={})=>mo(Jt,r),fd=async r=>{if(typeof r!="object"||r===null||typeof r.prompt!="string")throw new TypeError(`Brimkern.generate expects a single object: generate({ prompt: "\u2026", model?, system? }). Received ${typeof r}${typeof r=="object"&&r?" without a `prompt` string":""}.`);return Jt(r).ask(r.prompt,{onToken:r.onToken,signal:r.signal,onSources:r.onSources})},dd=(r={})=>(Qn(r),typeof navigator<"u"&&"gpu"in navigator?Ct().then(n=>n.preload(Mt(r.model),r.onProgress,{speculative:r.speculative})).then(()=>!0).catch(()=>!1):Promise.resolve(!1)),pd=r=>{if(typeof navigator>"u"||!("gpu"in navigator))return"unavailable";let n;try{n=Mt(r)}catch{return"error"}return Yt?.state(n)??"idle"},md=async r=>Yt?Yt.unload(Mt(r)):!1;typeof window<"u"&&(window.Brimkern={embed:od,createSession:Jt,generate:fd,generateJson:ud,createOpenAICompatible:cd,createLanguageModel:ld,preload:dd,status:pd,unload:md,runtime:td});})();
