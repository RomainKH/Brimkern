// NON-RÉGRESSION DE LA BOUCLE DU CHAT (src/app/chatTurn.ts, handleSendMessage) : des conversations
// rejouées avec Math.random à GRAINE FIXE, réinitialisée avant chaque envoi → l'échantillonnage est
// déterministe, et deux builds se comparent au caractère près (texte, bandeau, coupure). C'est la
// preuve d'une refonte de la boucle : « les réponses sont plausibles » ne dit rien, « identiques
// token pour token à HEAD » dit tout.
//
//   npm run build && npx next start -p 3618
//   node scripts/e2e/chat-replay.mjs ref.jsonl            # sur le build de référence (HEAD)
//   node scripts/e2e/chat-replay.mjs ref2.jsonl           # 2e passe : vérifier le déterminisme
//   node scripts/e2e/chat-replay.mjs new.jsonl            # sur le build modifié
//   node scripts/e2e/chat-replay.mjs --compare ref.jsonl,ref2.jsonl new.jsonl
//   node scripts/e2e/chat-replay.mjs out.jsonl A,F        # sous-ensemble de scénarios
//   REPLAY_QUERY=embedcpu=0 node scripts/e2e/chat-replay.mjs ref.jsonl   # bras témoin d'un kill-switch
//
// ⚠️ La graine change aussi les entrées ALÉATOIRES de selfValidate au chargement : avec la graine 1,
// le gate non bloquant « GEMV 4 colonnes » tombe à chaque chargement (q4 m=1 k=2560 n=33) — la
// reproduction déterministe du KO intermittent de la ROADMAP § 34.4, pas un défaut du banc.
// Le scénario D (arrêt minuté) ne se compare qu'en forme : l'arrêt tombe à un token variable.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { CHROME as EXE } from './chrome.mjs';

if (process.argv[2] === '--compare') {
  const load = (fs) => { const d = new Map(); for (const f of fs.split(',')) for (const l of readFileSync(f, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(l); const k = `${r.sc}/${r.id}`; d.set(k, [...(d.get(k) ?? []), r]); } return d; };
  const ref = load(process.argv[3]), cur = load(process.argv[4]);
  let ok = 0, ko = 0;
  for (const [k, rs] of [...cur].sort()) {
    if (k.endsWith('/X')) { console.log(`KO ${k} ${rs[0].text}`); ko++; continue; }
    for (const r of rs) {
      let good;
      if (k.startsWith('D/')) good = r.ok !== false && !r.error && (k !== 'D/1' || r.truncated);
      else good = r.ok !== false && (ref.get(k) ?? []).some((b) => b.text === r.text && b.info === r.info && b.truncated === r.truncated);
      if (/<\/?think>/.test(r.text ?? '')) good = false; // balise de réflexion rendue en clair : jamais conforme
      console.log(`${good ? 'OK' : 'KO'} ${k}${k.startsWith('D/') ? ' (forme seule)' : ''} ${good ? '' : `\n   nouveau : ${(r.text ?? '').slice(0, 160)}\n   réf.    : ${(ref.get(k)?.[0]?.text ?? '∅').slice(0, 160)}`}`);
      good ? ok++ : ko++;
    }
  }
  console.log(`\n${ok} tours conformes, ${ko} écarts`);
  process.exit(ko ? 1 : 0);
}

const PORT = process.env.PORT || 3618;
const OUT = process.argv[2];
const ONLY = process.argv[3] ? process.argv[3].split(',') : null;
if (!OUT) { console.error('usage : chat-replay.mjs <sortie.jsonl> [A,B,…] | --compare <réf.jsonl[,réf2]> <nouveau.jsonl>'); process.exit(2); }
writeFileSync(OUT, '');
const QWEN = 'model=Qwen%2FQwen3-0.6B-GGUF&file=Qwen3-0.6B-Q8_0.gguf';
const LFM3 = 'model=LiquidAI%2FLFM3-1.7B-GGUF&file=LFM3-1.7B-Q4_K_M.gguf';
const Q35 = 'model=unsloth%2FQwen3.5-0.8B-GGUF&file=Qwen3.5-0.8B-Q4_K_M.gguf';
const ctx = await chromium.launchPersistentContext(new URL('./chrome-profile', import.meta.url).pathname,
  { executablePath: EXE, headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=metal'], viewport: { width: 1400, height: 900 } });
await ctx.addInitScript(() => {
  let s = 1;
  window.__seed = (n) => { s = n >>> 0; };
  Math.random = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const q = location.search;
  try {
    if (q.includes('mt40')) localStorage.setItem('brimkern-maxtokens', '512'); else localStorage.removeItem('brimkern-maxtokens');
    localStorage.setItem('brimkern-websearch', q.includes('web1') ? '1' : '0');
    localStorage.setItem('brimkern-localtools', '1');
    localStorage.setItem('brimkern-urlread', '0');
  } catch {}
});
const page = ctx.pages()[0] ?? await ctx.newPage();
let errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !/404|Failed to load resource/.test(m.text())) errors.push(m.text().slice(0, 200)); });

async function open(query) {
  errors = [];
  // REPLAY_QUERY=embedcpu=0 : drapeaux ajoutés à chaque URL — le bras témoin d'un kill-switch sur le
  // MÊME build (référence = ancien chemin, nouveau = défaut), sans reconstruire HEAD.
  const extra = process.env.REPLAY_QUERY ? `&${process.env.REPLAY_QUERY}` : '';
  await page.goto(`http://localhost:${PORT}/chat?${query}${extra}&v=${Date.now()}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => { const ta = document.querySelector('textarea'); return ta && !ta.disabled && document.querySelector('.message.assistant') && window.__tokTest; }, null, { timeout: 300_000, polling: 1000 });
  await page.waitForTimeout(1500);
}
async function reflection(v) {
  const sel = page.locator('select').filter({ has: page.locator('option[value="off"]') }).filter({ has: page.locator('option[value="medium"]') });
  if (await sel.count()) await sel.selectOption(v);
}
const generating = () => page.evaluate(() => !!document.querySelector('.claude-send-btn.stop'));
async function waitIdle(nAssist) {
  for (let w = 0; w < 600; w++) {
    await page.waitForTimeout(500);
    const st = await page.evaluate((n) => ({
      n: document.querySelectorAll('.message.assistant').length,
      gen: !!document.querySelector('.claude-send-btn.stop'),
      q: document.querySelectorAll('.composer-queue-item').length,
    }), nAssist);
    if (st.n >= nAssist && !st.gen && st.q === 0) return true;
  }
  return false;
}
const readLast = (k = 1) => page.evaluate((k) => {
  const msgs = [...document.querySelectorAll('.message.assistant')];
  return msgs.slice(-k).map((m) => {
    const c = m.cloneNode(true);
    const info = [...c.querySelectorAll('.message-stats .stat-item')].map((e) => e.textContent).find((x) => /préfixe|prefix/.test(x ?? '')) ?? null;
    c.querySelectorAll('.message-stats-wrap').forEach((e) => e.remove());
    const cont = [...m.querySelectorAll('button')].some((b) => /^(Continue|Continuer)$/.test(b.textContent?.trim() ?? ''));
    return { text: c.textContent.replace(/\s+/g, ' ').trim(), info, truncated: cont, error: m.className.includes('error') };
  });
}, k);
const count = () => page.evaluate(() => document.querySelectorAll('.message.assistant').length);
async function send(text, seed) {
  await page.fill('textarea', text);
  await page.evaluate((s) => window.__seed(s), seed);
  await page.keyboard.press('Enter');
}
async function turn(sc, id, text, seed) {
  const n = await count();
  await send(text, seed);
  const ok = await waitIdle(n + 1);
  const [r] = await readLast(1);
  rec(sc, id, { ...r, ok });
}
function rec(sc, id, r) {
  const line = JSON.stringify({ sc, id, ...r, errors: errors.slice() });
  appendFileSync(OUT, line + '\n');
  console.log(`${sc}/${id} ${r.ok === false ? 'TIMEOUT ' : ''}${r.truncated ? '[coupée] ' : ''}« ${(r.text ?? '').slice(0, 90)} » ${r.info ?? ''}`);
}
const SC = {
  async A() { // réglages par défaut (réflexion medium), multi-tours, calculatrice, off, low
    await open(QWEN);
    await turn('A', 1, 'What is the capital of France? Answer in one short sentence.', 1);
    await turn('A', 2, 'And the capital of Italy? One short sentence.', 2);
    await turn('A', 3, 'What is 1234*5678?', 3);
    await reflection('off'); await turn('A', 4, 'Name three primary colors.', 4);
    await reflection('low'); await turn('A', 5, 'Explain in detail why the sky is blue.', 5);
  },
  async B() { // kill-switches : sampling CPU, pas de réutilisation KV, pas de cache de tokenisation
    await open(QWEN + '&gputopk=0&kvreuse=0&tokcache=0'); await reflection('off');
    await turn('B', 1, 'What is the capital of France? Answer in one short sentence.', 1);
    await turn('B', 2, 'And the capital of Italy? One short sentence.', 2);
  },
  async C() { // plafond de réponse → coupée → Continuer
    await open(QWEN + '&mt40=1'); await reflection('off');
    await turn('C', 1, 'Write a very long and detailed essay, at least 1500 words, about the history of the Roman Empire.', 6);
    const n = await count();
    await page.evaluate((s) => window.__seed(s), 7);
    await page.locator('.message.assistant').last().locator('button', { hasText: /^(Continue|Continuer)$/ }).click();
    const ok = await waitIdle(n + 1); const [r] = await readLast(1); rec('C', 2, { ...r, ok });
  },
  async D() { // arrêt en cours de génération
    await open(QWEN); await reflection('off');
    const n = await count();
    await send('Write a 300-word story about a robot.', 8);
    for (let w = 0; w < 100; w++) { await page.waitForTimeout(100); const [r] = await readLast(1); if ((await count()) > n && (r.text?.length ?? 0) > 60) break; }
    await page.click('.claude-send-btn.stop');
    const ok = await waitIdle(n + 1); const [r] = await readLast(1);
    rec('D', 1, { ok, stoppedLen: r.text.length > 0, truncated: r.truncated, error: r.error, text: '(variable : arrêt minuté)', info: null });
    await turn('D', 2, 'What is 2+2? Answer with the number only.', 9); // l'app repart après un arrêt
  },
  async E() { // file d'attente : 2e message envoyé pendant la génération du 1er
    await open(QWEN); await reflection('off');
    const n = await count();
    await send('List the planets of the solar system.', 10);
    for (let w = 0; w < 100 && !(await generating()); w++) await page.waitForTimeout(50);
    await page.fill('textarea', 'Which one is the largest? One sentence.');
    await page.keyboard.press('Enter');
    const queued = await page.evaluate(() => document.querySelectorAll('.composer-queue-item').length);
    const ok = await waitIdle(n + 2); const rs = await readLast(2);
    rs.forEach((r, i) => rec('E', i + 1, { ...r, ok, queued }));
  },
  async F() { // LFM3 : direct (fin sur </think>) puis réflexion
    await open(LFM3);
    await reflection('off'); await turn('F', 1, 'What is the capital of France? Answer in one short sentence.', 1);
    await reflection('medium'); await turn('F', 2, 'Is 17 a prime number? Answer briefly.', 2);
  },
  async H() { // Qwen 3.5 : le GABARIT ouvre <think> — direct, réflexion (repliée, sans « </think> » en clair), mémoire
    await open(Q35);
    await reflection('off'); await turn('H', 1, 'What is the capital of France? Answer in one short sentence.', 1);
    await reflection('medium'); await turn('H', 2, 'Is 17 a prime number? Answer briefly.', 2);
    await reflection('off'); await turn('H', 3, 'Which number did I ask about? Answer with the number only.', 3);
  },
  async G() { // recherche web (Wikipédia) injectée dans le tour
    await open(QWEN + '&web1=1'); await reflection('off');
    await turn('G', 1, 'Who painted the Mona Lisa? One sentence.', 11);
  },
};
for (const [k, f] of Object.entries(SC)) {
  if (ONLY && !ONLY.includes(k)) continue;
  try { await f(); } catch (e) { rec(k, 'X', { ok: false, text: `EXCEPTION ${e.message.slice(0, 200)}` }); }
}
await page.evaluate(() => { try { localStorage.removeItem('brimkern-maxtokens'); localStorage.setItem('brimkern-websearch', '0'); } catch {} });
await ctx.close();
