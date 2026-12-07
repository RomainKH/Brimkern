// FUMÉE du chat du site : une arch tourne-t-elle dans /chat ? Charge un modèle par deeplink
// (?model=…&file=…), pose trois questions à réponse connue et vérifie le texte. Le 2e et le 3e tour
// passent par la réutilisation du cache entre tours — là où un modèle à état récurrent (DeltaNet,
// shortconv) peut se tromper sans rien dire : le 3e tour demande de se souvenir du 1er.
// Ce banc dit « ça marche », pas « c'est rapide » : le débit affiché est relevé pour mémoire, le juge
// d'une optimisation reste bench-decode.mjs.
//
//   npm run build && npx next start -p 3618
//   node scripts/e2e/chat-smoke.mjs --model=unsloth/Qwen3.5-0.8B-GGUF --file=Qwen3.5-0.8B-Q4_K_M.gguf
//   node scripts/e2e/chat-smoke.mjs --model=… --file=… --query='&gputopk=0'   # kill-switch en plus
//
// Sortie : code 0 si les trois réponses contiennent ce qu'on attend, 1 sinon.
import { chromium } from 'playwright-core';
import { CHROME as EXE } from './chrome.mjs';

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `=${d}`).split('=').slice(1).join('=');
const MODEL = arg('model', '');
const FILE = arg('file', '');
const EXTRA = arg('query', '');
const PORT = process.env.PORT || 3618;
if (!MODEL) { console.error('manque --model=<auteur/dépôt> (et --file=<fichier.gguf> pour imposer la quantification)'); process.exit(2); }

const TURNS = [
  { q: 'What is the capital of France? Answer in one short sentence.', expect: /paris/i },
  { q: 'And the capital of Italy? One short sentence.', expect: /rom/i },
  { q: 'Which country did my first question ask about? Answer with the country name only.', expect: /france/i },
];

const ctx = await chromium.launchPersistentContext(
  new URL('./chrome-profile', import.meta.url).pathname,
  { executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'], viewport: { width: 1400, height: 900 } },
);
const page = ctx.pages()[0] ?? await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  const t = m.text();
  if (m.type() === 'error' || /Erreur initialisation|tenseur absent|tensor absent|selfValidate\].*KO/i.test(t)) errors.push(t.slice(0, 300));
  if (/\[kv\]|\[warmup\]|\[gguf-tok\]|\[graph\]/.test(t)) console.log(`   console: ${t.slice(0, 200)}`);
});

const q = `model=${encodeURIComponent(MODEL)}${FILE ? `&file=${encodeURIComponent(FILE)}` : ''}${EXTRA}`;
console.log(`Chargement de ${MODEL}${FILE ? ` (${FILE})` : ''}…`);
const t0 = Date.now();
await page.goto(`http://localhost:${PORT}/chat?${q}&v=${Date.now()}`, { waitUntil: 'domcontentloaded' });

// Prêt (zone de saisie active) OU écran d'erreur : on rend la main dès que l'un des deux arrive,
// plutôt qu'un TimeoutError nu au bout de 15 minutes sur un chargement mort depuis la 1re seconde.
let state = 'pending';
for (let w = 0; w < 450 && state === 'pending'; w++) {
  await page.waitForTimeout(2000);
  state = await page.evaluate(() => {
    const ta = document.querySelector('textarea');
    if (ta && !ta.disabled && document.querySelector('.message.assistant')) return 'ready';
    const h = [...document.querySelectorAll('h3')].find((e) => /Hardware or file error|Erreur matérielle/.test(e.textContent ?? ''));
    return h ? `error: ${(h.parentElement?.textContent ?? '').slice(0, 600)}` : 'pending';
  });
}
console.log(`→ ${state === 'ready' ? 'prêt' : state} en ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (state !== 'ready') {
  if (errors.length) console.log('Erreurs console :\n  ' + errors.slice(0, 8).join('\n  '));
  await ctx.close();
  process.exit(1);
}

// Modèle « à réflexion » : couper le <think> (sinon le budget par défaut s'ajoute à chaque réponse).
const sel = page.locator('select').filter({ has: page.locator('option[value="off"]') }).filter({ has: page.locator('option[value="medium"]') });
if (await sel.count()) { await sel.selectOption('off'); console.log(`   réflexion : ${await sel.inputValue()}`); }

let ok = 0;
for (const [i, turn] of TURNS.entries()) {
  const before = await page.evaluate(() => document.querySelectorAll('.message.assistant').length);
  await page.fill('textarea', turn.q);
  await page.keyboard.press('Enter');
  let s = null;
  for (let w = 0; w < 90; w++) {
    await page.waitForTimeout(2000);
    s = await page.evaluate((n) => {
      const msgs = document.querySelectorAll('.message.assistant');
      const last = msgs[msgs.length - 1];
      const txt = last?.textContent ?? '';
      // Fin = « Total : » ET plus de bouton Stop : les stats s'affichent dès le premier rafraîchissement du flux.
      return { grew: msgs.length > n, done: /Total\s?:/.test(txt) && !document.querySelector('.claude-send-btn.stop'), txt };
    }, before);
    if (s.grew && s.done) break;
  }
  if (!s?.done) { console.log(`✗ tour ${i + 1} : pas de réponse terminée (${(s?.txt ?? '').slice(-120)})`); continue; }
  const gen = /(?:Generation|Génération)\s?:\s?([\d.,]+)\s?t\/s/.exec(s.txt);
  const pre = /(?:prefix|préfixe)\s(\d+)\/(\d+)/.exec(s.txt);
  // Le texte de la réponse précède le bandeau de stats ; on coupe au premier marqueur de stats.
  const answer = s.txt.split(/Prompt\s?:|(?:Generation|Génération)\s?:/)[0].replace(/\s+/g, ' ').trim();
  const pass = turn.expect.test(answer);
  if (pass) ok++;
  console.log(`${pass ? '✓' : '✗'} tour ${i + 1} — « ${answer.slice(0, 160)} »`);
  console.log(`   ${gen ? `décodage ${gen[1]} t/s` : 'débit non lu'} · ${pre ? `préfixe réutilisé ${pre[1]}/${pre[2]}` : 'préfixe non lu'}`);
}
if (errors.length) console.log('Erreurs console :\n  ' + errors.slice(0, 8).join('\n  '));
console.log(`\n${ok}/${TURNS.length} réponses justes`);
await ctx.close();
process.exit(ok === TURNS.length ? 0 : 1);
