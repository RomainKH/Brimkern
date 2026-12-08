// OPTION `speculative` DU SDK (0.8.6) : même texte, combien plus vite ? — banc DSpark côté SDK.
//
// Le chat du site a son A/B (bench-decode.mjs --flag=dspark --ready="drafter prêt", ROADMAP § 34.8) ;
// le SDK a sa propre boucle (engineCore.ts, generateDspark) : elle se mesure à part. Une session par
// tir, GLOUTON (temperature 0, repeatPenalty 1) : le texte doit être IDENTIQUE entre les deux bras,
// et comme il l'est, le rapport des durées est le rapport des débits. Bras ALTERNÉS par prompt.
//
// Prérequis : le site sur le port 3618 (build de prod, sous superviseur) et `npm run build:sdk`.
// Usage : node scripts/e2e/sdk-speculative.mjs [tirs=3] [--model=lfm2.5-1.2b] [--max=300]
import { chromium } from 'playwright-core';
import { CHROME as EXE } from './chrome.mjs';

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const TIRS = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 3);
const MODELE = arg('model') || 'lfm2.5-1.2b';
const MAX = Number(arg('max') || 300);
const PROMPTS = {
  code: 'Write a Python function is_prime(n) that returns True if n is prime, with a docstring and three asserts.',
  prose: 'Explain in about 150 words how a graphics card differs from a central processor.',
  recette: 'Give me a short recipe for a French omelette, as a numbered list.',
};

const ctx = await chromium.launchPersistentContext(
  new URL('./chrome-profile', import.meta.url).pathname,
  { executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'], viewport: { width: 1280, height: 900 } },
);
const page = ctx.pages()[0] ?? await ctx.newPage();
const logs = [];
page.on('console', (m) => logs.push(m.text()));
await page.goto(`http://localhost:3618/sdk-demo?v=${Date.now()}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => typeof window.Brimkern?.createSession === 'function', null, { timeout: 60_000 });

const t0 = Date.now();
const ok = await page.evaluate((model) => window.Brimkern.preload({ model, speculative: true }), MODELE);
const pret = logs.some((l) => l.includes('drafter DSpark prêt'));
console.log(`modèle ${MODELE} · preload ${ok ? 'OK' : 'ÉCHEC'} en ${((Date.now() - t0) / 1000).toFixed(0)} s · drafter ${pret ? 'prêt' : 'ABSENT'} · ${TIRS} tirs par bras, ${MAX} jetons max`);
if (!ok || !pret) { console.log(logs.filter((l) => /brimkern|dspark|DSpark/i.test(l)).join('\n')); await ctx.close(); process.exit(1); }

const tir = (q, speculative) => page.evaluate(async ({ q, speculative, model, max }) => {
  const s = window.Brimkern.createSession({ model, temperature: 0, repeatPenalty: 1, maxTokens: max, speculative, lang: 'en' });
  try {
    const t = performance.now();
    const text = await s.ask(q);
    return { text, ms: performance.now() - t };
  } finally { s.destroy(); }
}, { q, speculative, model: MODELE, max: MAX });

const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
let identiques = true;
for (const [nom, q] of Object.entries(PROMPTS)) {
  await tir(q, false); await tir(q, true); // chauffe des deux chemins
  const ms = { false: [], true: [] }, textes = new Set();
  for (let i = 0; i < TIRS; i++) {
    for (const spec of [false, true]) {
      const r = await tir(q, spec);
      ms[spec].push(r.ms); textes.add(r.text);
    }
  }
  const a = med(ms.false), b = med(ms.true);
  if (textes.size !== 1) identiques = false;
  console.log(`${nom.padEnd(8)} sans ${(a / 1000).toFixed(2)} s · speculative ${(b / 1000).toFixed(2)} s · ×${(a / b).toFixed(2)} · texte ${textes.size === 1 ? 'identique' : `DIFFÉRENT (${textes.size} variantes)`} · ${[...textes][0].length} car.`
    + `  [sans : ${ms.false.map((x) => (x / 1000).toFixed(2)).join(' ')} | spec : ${ms.true.map((x) => (x / 1000).toFixed(2)).join(' ')}]`);
}
console.log(identiques ? 'textes identiques sur tous les prompts' : '⚠️ un texte diffère entre les bras');
await ctx.close();
