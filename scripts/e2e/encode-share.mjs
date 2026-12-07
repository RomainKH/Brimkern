// OÙ PART LE TEMPS D'UN JETON au décodage : JS hors moteur, enregistrement des passes, attente du GPU.
// La question de l'étape 4 du § 34 de la ROADMAP : le travail CPU par passe (un bind group + un
// uniforme écrit par passe) pèse-t-il assez pour justifier les « immediates » de Chrome 149-150 ?
// Ce banc dit combien d'un jeton se passe à ENREGISTRER (CPU) et à ATTENDRE ; pass-overhead.mjs dit
// quelle part de l'attente est de la STRUCTURE (passes, bind groups, uniformes) et pas du calcul.
//
// Instrument : `?encstat=1` (src/lib/webgpu/encStat.ts) — horodate chaque trame (encodeur → submit
// → relecture) avec ses compteurs.
//
// Prérequis : build de PRODUCTION sur le port 3618 (jamais le dev server), sous superviseur.
//   node scripts/e2e/encode-share.mjs --model=romainkh14/LFM2.5-230M_BRIK --shots=3
//   node scripts/e2e/encode-share.mjs --model=Qwen/Qwen3-0.6B-GGUF --think=off
//
// Lecture : un jeton = la trame du FORWARD (la plus grosse en passes) + les petites trames qui la
// suivent jusqu'au forward suivant (Qwen3 GGUF : 2 trames de plus par jeton, vues le 07/12). Les
// 2 premiers jetons de chaque tir (prefill compris) et le dernier sont écartés ; MÉDIANES par jeton.
import { chromium } from 'playwright-core';
import { appendFileSync } from 'node:fs';
import { CHROME as EXE, nettoyerVerrous } from './chrome.mjs';

const LOG = process.env.BENCHLOG;
const say = (m) => { console.log(m); if (LOG) { try { appendFileSync(LOG, m + '\n'); } catch {} } };
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `=${d}`).split('=').slice(1).join('=');
const MODEL = arg('model', 'Qwen/Qwen3-0.6B-GGUF');
const SHOTS = Number(arg('shots', 3));
const THINK = arg('think', '');
const EXTRA = arg('query', ''); // drapeaux en plus, ex. --query=gemv=0
const QUESTION = 'Write about two hundred words on how a graphics card differs from a central processor.';

const profil = new URL('./chrome-profile', import.meta.url).pathname;
nettoyerVerrous(profil);
const ctx = await chromium.launchPersistentContext(profil, {
  executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'], viewport: { width: 1400, height: 900 },
});
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on('console', (m) => { const t = m.text(); if (t.includes('encstat') || m.type() === 'error' || m.type() === 'warning') say('   [console] ' + t.slice(0, 300)); });
page.on('pageerror', (e) => say('   [pageerror] ' + String(e).slice(0, 300)));

const q = MODEL.includes('=') ? MODEL : `model=${encodeURIComponent(MODEL)}`;
await page.goto(`http://localhost:${process.env.PORT || 3618}/chat?${q}&encstat=1${EXTRA ? '&' + EXTRA : ''}&v=${Date.now()}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => { const ta = document.querySelector('textarea'); return ta && !ta.disabled; }, null, { timeout: 900_000, polling: 1000 });
if (THINK) {
  const sel = page.locator('select').filter({ has: page.locator('option[value="off"]') }).filter({ has: page.locator('option[value="medium"]') });
  if (await sel.count()) { await sel.selectOption(THINK); say(`   réflexion : ${await sel.inputValue()}`); }
}

const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const all = [];
// Le moteur peut n'être créé qu'au premier envoi : un tir d'amorce (non compté) l'instancie, chauffe
// les pipelines, et permet de vérifier que l'instrument est bien là.
for (let i = -1; i < SHOTS; i++) {
  if (i === 0 && !(await page.evaluate(() => !!window.__encStat))) {
    say('✗ __encStat absent après un tir : build sans encStat, ou drapeau non lu'); await ctx.close(); process.exit(1);
  }
  await page.evaluate(() => window.__encStat?.reset());
  const before = await page.evaluate(() => document.querySelectorAll('.message.assistant').length);
  const ready = await page.waitForFunction(() => { const ta = document.querySelector('textarea'); return ta && !ta.disabled; }, null, { timeout: 120_000, polling: 500 }).then(() => true, () => false);
  if (!ready) {
    const etat = await page.evaluate(() => ({ ta: !!document.querySelector('textarea'), disabled: document.querySelector('textarea')?.disabled, corps: document.body.innerText.slice(-400) }));
    say(`   ✗ zone de saisie indisponible avant le tir ${i} : ${JSON.stringify(etat)}`); break;
  }
  await page.fill('textarea', QUESTION + ' (' + i + ')');
  await page.keyboard.press('Enter');
  let done = false;
  for (let w = 0; w < 150 && !done; w++) {
    await page.waitForTimeout(2000);
    // Fin = plus de bouton Stop. « Total : » ne suffit PAS : les stats sont rendues dès le premier
    // rafraîchissement du flux (~120 ms après le début du décodage) — vu le 07/12, le tir était lu
    // à mi-génération et la suite tombait dans la fenêtre du tir suivant.
    done = await page.evaluate((n) => {
      const msgs = document.querySelectorAll('.message.assistant');
      return msgs.length > n && !document.querySelector('.claude-send-btn.stop') && /Total\s?:/.test(msgs[msgs.length - 1]?.textContent ?? '');
    }, before);
  }
  if (!done) { say(`   ✗ tir ${i} abandonné`); continue; }
  await page.waitForTimeout(500);
  const ui = await page.evaluate(() => {
    const msgs = document.querySelectorAll('.message.assistant');
    const txt = msgs[msgs.length - 1].textContent ?? '';
    const gen = /(?:Generation|Génération)\s?:\s?([\d.,]+)\s?t\/s\s?\(([\d]+) t\)/.exec(txt);
    return gen ? { tps: parseFloat(gen[1].replace(',', '.')), tokens: Number(gen[2]) } : null;
  });
  const frames = (await page.evaluate(() => window.__encStat?.frames() ?? [])).filter((f) => f.tSubmit > 0);
  const maxP = Math.max(0, ...frames.map((f) => f.passes));
  const fwd = frames.map((f, k) => (f.passes >= maxP / 2 ? k : -1)).filter((k) => k >= 0);
  const rows = [];
  for (let j = 2; j < fwd.length - 2; j++) {
    const grp = frames.slice(fwd[j], fwd[j + 1]);
    const sum = (fn) => grp.reduce((acc, f) => acc + fn(f), 0);
    const waitOf = (f) => (f.tDone ? f.tDone - f.tSubmit - f.submitMs : 0);
    // Attente = UNION des intervalles [submit rendu, relecture] : deux trames soumises avant la même
    // relecture (embed() : déquantification + copie) la partagent — la sommer la compterait deux fois.
    const iv = grp.filter((f) => f.tDone).map((f) => [f.tSubmit + f.submitMs, f.tDone]).sort((x, y) => x[0] - y[0]);
    let wait = 0, end = -Infinity;
    for (const [a0, a1] of iv) { if (a1 > end) { wait += a1 - Math.max(a0, end); end = a1; } }
    const rec = sum((f) => f.tSubmit - f.t0), submit = sum((f) => f.submitMs);
    const token = frames[fwd[j + 1]].t0 - frames[fwd[j]].t0;
    const aux = grp.slice(1);
    rows.push({
      token, rec, submit, wait, js: token - rec - submit - wait,
      fwdWait: waitOf(grp[0]), aux: aux.reduce((acc, f) => acc + (f.tSubmit - f.t0) + f.submitMs + waitOf(f), 0), auxN: aux.length,
      bind: sum((f) => f.bindMs), layout: sum((f) => f.layoutMs), write: sum((f) => f.writeMs),
      passes: sum((f) => f.passes), binds: sum((f) => f.binds), writes: sum((f) => f.writes), bytes: sum((f) => f.writeBytes),
    });
  }
  if (i < 0) continue; // amorce
  all.push(...rows);
  const m = (k) => med(rows.map((r) => r[k]));
  say(`tir ${i} : ${frames.length} trames, ${rows.length} jetons retenus · UI ${ui ? `${ui.tps} t/s, ${ui.tokens} t → ${(1000 / ui.tps).toFixed(2)} ms/jeton` : '?'} · médiane ${m('token').toFixed(2)} ms/jeton`);
}

if (!all.length) { say('✗ aucun jeton retenu'); await ctx.close(); process.exit(1); }
const m = (k) => med(all.map((r) => r[k]));
const tok = m('token');
const pct = (v) => `${(v / tok * 100).toFixed(1)} %`;
const line = (label, v, extra = '') => say(`  ${label.padEnd(36)}${v.toFixed(3)} ms  ${pct(v).padStart(7)}${extra}`);
say(`\n${MODEL} — médianes sur ${all.length} jetons de décodage (${SHOTS} tirs)`);
say(`  ${'jeton (forward → forward suivant)'.padEnd(36)}${tok.toFixed(3)} ms`);
line('JS hors moteur', m('js'));
line('enregistrement des passes', m('rec'), `   (${m('passes')} passes)`);
line('  dont createBindGroup', m('bind'), `   (${m('binds')})`);
line('  dont getBindGroupLayout', m('layout'));
line('  dont writeBuffer', m('write'), `   (${m('writes')}, ${m('bytes')} o)`);
line('appels submit', m('submit'));
line('attente (submit → relecture)', m('wait'));
line('  dont forward', m('fwdWait'));
if (m('auxN') > 0) line(`trames annexes (${m('auxN')} par jeton), total`, m('aux'));
// Fermeture BORNÉE : vu le 07/12, ctx.close() peut ne jamais rendre après un tir (Chrome garde le
// device du chat) — le superviseur, et donc le serveur, restaient vivants sans fin.
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 10_000))]);
process.exit(0);
