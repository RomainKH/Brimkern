// Rejoue les routes relevées par routes.mjs contre des caches d'experts PAR COUCHE (capacité C sur
// E) et rend le taux de réussite au DÉCODAGE (le prefill passe de toute façon par presque tous les
// experts). Politiques : liste figée (fréquences des AUTRES prompts), liste figée idéale (fréquences
// du prompt lui-même), LRU, LFU, et Belady (oracle) ; les dynamiques partent des C experts les plus
// utilisés par le prefill du même prompt (information gratuite au moment du décodage).
//   node scripts/moe/cache-sim.mjs routes.json [--selftest]
import { readFileSync } from 'node:fs';

function load(file) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const { E, K, L } = j;
  const un = (b) => new Uint8Array(Buffer.from(b, 'base64'));
  // routes[p].dec[l] = tableau de jetons, chacun = K ids ; idem pre
  const per = (u8, T) => Array.from({ length: L }, (_, l) => Array.from({ length: T }, (_, t) => Array.from(u8.subarray((t * L + l) * K, (t * L + l) * K + K))));
  const R = { E, K, L, model: j.model, prompts: j.prompts.map((p) => ({ name: p.name, pre: per(un(p.prefill), p.prefillLen), dec: per(un(p.decode), p.decodeLen) })) };
  // Garde-fou de la capture : les K experts d'un jeton sont DISTINCTS (un top-K) ; des doublons
  // voudraient dire qu'on a lu le mauvais tampon ou le mauvais décalage.
  for (const P of R.prompts) for (const ph of [P.pre, P.dec]) for (const layer of ph) for (const t of layer) if (new Set(t).size !== K) throw new Error(`${P.name} : experts en double ${t}`);
  return R;
}
const counts = (E, toks) => { const c = new Float64Array(E); for (const t of toks) for (const e of t) c[e]++; return c; };
const topC = (c, C) => [...c.keys()].sort((a, b) => c[b] - c[a] || a - b).slice(0, C);

// Chaque fonction rend le nombre de réussites sur la séquence seq (jetons de K ids) pour une couche.
function staticHits(seq, set) { let h = 0; for (const t of seq) for (const e of t) if (set.has(e)) h++; return h; }
function lru(seq, C, init) {
  const last = new Map(init.map((e, i) => [e, -init.length + i])); let h = 0, clock = 0;
  for (const t of seq) { for (const e of t) { if (last.has(e)) h++; else if (last.size >= C) { let v = -1, m = Infinity; for (const [k, s] of last) if (!t.includes(k) && s < m) { m = s; v = k; } last.delete(v); } last.set(e, clock); } clock++; }
  return h;
}
function lfu(seq, C, init, prior) {
  const set = new Set(init); const f = Float64Array.from(prior); let h = 0;
  for (const t of seq) { for (const e of t) { f[e]++; if (set.has(e)) { h++; continue; } if (set.size >= C) { let v = -1, m = Infinity; for (const k of set) if (!t.includes(k) && f[k] < m) { m = f[k]; v = k; } set.delete(v); } set.add(e); } }
  return h;
}
function belady(seq, C, init) {
  // prochaine utilisation de chaque expert après le jeton i
  const set = new Set(init); let h = 0;
  const nextUse = (e, i) => { for (let j = i + 1; j < seq.length; j++) if (seq[j].includes(e)) return j; return Infinity; };
  for (let i = 0; i < seq.length; i++) { const t = seq[i];
    for (const e of t) { if (set.has(e)) { h++; continue; } if (set.size >= C) { let v = -1, far = -1; for (const k of set) { if (t.includes(k)) continue; const n = nextUse(k, i); if (n > far) { far = n; v = k; } } set.delete(v); } set.add(e); } }
  return h;
}

function simulate(R, fracs) {
  const { E, K, L, prompts } = R;
  const rows = [];
  for (const f of fracs) {
    const C = Math.max(K, Math.round(f * E));
    const acc = { figee: 0, figeeIdeale: 0, lru: 0, lfu: 0, belady: 0, total: 0 };
    for (let p = 0; p < prompts.length; p++) {
      const P = prompts[p];
      for (let l = 0; l < L; l++) {
        const seq = P.dec[l]; if (!seq.length) continue;
        const others = counts(E, prompts.filter((_, q) => q !== p).flatMap((Q) => Q.dec[l]));
        const preC = counts(E, P.pre[l]);
        const init = topC(preC, C);
        acc.figee += staticHits(seq, new Set(topC(others, C)));
        acc.figeeIdeale += staticHits(seq, new Set(topC(counts(E, seq), C)));
        acc.lru += lru(seq, C, init);
        acc.lfu += lfu(seq, C, init, preC);
        acc.belady += belady(seq, C, init);
        acc.total += seq.length * K;
      }
    }
    rows.push({ frac: f, C, ...Object.fromEntries(Object.entries(acc).filter(([k]) => k !== 'total').map(([k, v]) => [k, v / acc.total])) });
  }
  return rows;
}

function inequality(R) {
  const { E, L, prompts } = R;
  let top25 = 0, top50 = 0, unused = 0, n = 0, overlap = 0, no = 0;
  for (let l = 0; l < L; l++) {
    const all = counts(E, prompts.flatMap((P) => P.dec[l])); const tot = all.reduce((a, b) => a + b, 0);
    const s = [...all].sort((a, b) => b - a);
    top25 += s.slice(0, Math.round(E / 4)).reduce((a, b) => a + b, 0) / tot;
    top50 += s.slice(0, Math.round(E / 2)).reduce((a, b) => a + b, 0) / tot;
    unused += s.filter((v) => v === 0).length / E; n++;
    // recouvrement des top-25 % de deux prompts différents (stabilité d'une liste figée)
    const tops = prompts.map((P) => new Set(topC(counts(E, P.dec[l]), Math.round(E / 4))));
    for (let a = 0; a < tops.length; a++) for (let b = a + 1; b < tops.length; b++) { let c = 0; for (const e of tops[a]) if (tops[b].has(e)) c++; overlap += c / tops[a].size; no++; }
  }
  return { top25: top25 / n, top50: top50 / n, unused: unused / n, overlapTop25: overlap / no };
}

if (process.argv.includes('--selftest')) {
  // Routage synthétique : 4 experts « chauds » toujours choisis + 4 tirés au hasard parmi 60.
  const E = 64, K = 8, L = 2; let s = 1; const r = () => (s = (s * 48271) % 2147483647) / 2147483647;
  const tokSet = () => { const t = [0, 1, 2, 3]; while (t.length < K) { const e = 4 + Math.floor(r() * 60); if (!t.includes(e)) t.push(e); } return t; };
  const mk = (T) => Array.from({ length: L }, () => Array.from({ length: T }, tokSet));
  const R = { E, K, L, prompts: Array.from({ length: 3 }, (_, i) => ({ name: 'p' + i, pre: mk(50), dec: mk(200) })) };
  const [row] = simulate(R, [8 / 64]);
  // C = 8 : les 4 chauds toujours là (50 %) ; le reste ≈ 4 places pour 60 → ~3 % de plus au mieux.
  console.log('autotest C=8/64 :', JSON.stringify(row, (k, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v));
  // C = K : tout cache à la demande finit chaque jeton avec exactement ses K experts → LRU = Belady.
  // (Une liste figée n'insère pas ses défauts : elle PEUT battre Belady à la demande, pas d'assertion là.)
  if (row.figeeIdeale < 0.5 || row.figeeIdeale > 0.56 || Math.abs(row.belady - row.lru) > 1e-9 || row.belady < row.lfu - 1e-9) throw new Error('autotest KO');
  const [r2] = simulate(R, [24 / 64]);
  if (r2.belady < r2.lru - 1e-9 || r2.belady < r2.lfu - 1e-9) throw new Error('autotest KO : Belady battu à C=24');
  console.log('autotest C=24/64 :', JSON.stringify(r2, (k, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v));
  console.log('autotest OK : figée idéale ≈ 50 %, LRU = Belady à C = K, Belady ≥ LRU/LFU à C = 24');
  process.exit(0);
}

const R = load(process.argv[2]);
const pct = (v) => (v * 100).toFixed(1).padStart(5) + ' %';
console.log(`${R.model} · E=${R.E} K=${R.K} couches=${R.L} · ${R.prompts.length} prompts · ${R.prompts.reduce((a, p) => a + p.dec[0].length, 0)} jetons décodés`);
const iq = inequality(R);
console.log(`Inégalité (décodage, moyenne des couches) : top 25 % des experts = ${pct(iq.top25)} des choix · top 50 % = ${pct(iq.top50)} · jamais choisis = ${pct(iq.unused)} · recouvrement des top-25 % entre deux prompts = ${pct(iq.overlapTop25)}`);
console.log('\ncache/couche   figée   figée idéale    LRU      LFU     Belady');
for (const r of simulate(R, [1 / 8, 1 / 4, 3 / 8, 1 / 2, 3 / 4])) console.log(`${(r.frac * 100).toFixed(1).padStart(5)} % (${String(r.C).padStart(3)}) ${pct(r.figee)} ${pct(r.figeeIdeale)} ${pct(r.lru)} ${pct(r.lfu)} ${pct(r.belady)}`);
