// Banc d'énergie d'une réponse locale de l'extension Chrome sur Apple Silicon (macOS, sans sudo).
//
// Règle 1 & 4 (AGENTS.md) :
//   - vrai Chrome, bundle de production de l'extension (packages/extension/dist) ;
//   - bras ALTERNÉS (repos sur la SERP sans clic ↔ clic « Répondre sur cet appareil ») sur la même
//     durée, pour isoler le surcoût net d'une réponse locale du bruit de fond de la machine ;
//   - capteurs matériels Apple Silicon lus via libIOReport.dylib ("Energy Model" : CPU Energy,
//     GPU Energy, DRAM, AMCC/DCS, ANE — mêmes compteurs matériels que powermetrics).
//
// Conversion exacte : 1 Wh = 3 600 J  ⇔  1 mWh = 3,6 J.
//
// Usage :
//   node scripts/build-extension.mjs
//   node scripts/e2e/bench-extension-energy.mjs [--pairs=6] [--tier=standard|light]
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CHROME, nettoyerVerrous } from './chrome.mjs';

const argVal = (k, def) => {
  const f = process.argv.find((a) => a.startsWith(`--${k}=`));
  return f ? f.split('=')[1] : def;
};
const PAIRS = Number(argVal('pairs', '6'));
const TIER = argVal('tier', 'standard');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'packages/extension/dist');
if (!existsSync(path.join(DIST, 'manifest.json'))) throw new Error('lancer d’abord : node scripts/build-extension.mjs');

const PROFIL = fileURLToPath(new URL('./chrome-profile-ext', import.meta.url));
nettoyerVerrous(PROFIL);
const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/google-serp-fr.html', import.meta.url)), 'utf8');

// Démon Python persistant qui garde l'abonnement IOReport ouvert et renvoie le delta exact entre
// "start" et "stop" sur stdin/stdout (évite tout coût de création de processus pendant la mesure).
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const PY_METER = `
import ctypes, json, sys, time

cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
ior = ctypes.CDLL("/usr/lib/libIOReport.dylib")

CFTypeRef = ctypes.c_void_p
CFIndex = ctypes.c_long
kUTF8 = 0x08000100

cf.CFStringCreateWithCString.argtypes = [CFTypeRef, ctypes.c_char_p, ctypes.c_uint32]
cf.CFStringCreateWithCString.restype = CFTypeRef
cf.CFRelease.argtypes = [CFTypeRef]
cf.CFDictionaryCreateMutableCopy.argtypes = [CFTypeRef, CFIndex, CFTypeRef]
cf.CFDictionaryCreateMutableCopy.restype = CFTypeRef
cf.CFDictionaryGetValue.argtypes = [CFTypeRef, CFTypeRef]
cf.CFDictionaryGetValue.restype = CFTypeRef
cf.CFArrayGetCount.argtypes = [CFTypeRef]
cf.CFArrayGetCount.restype = CFIndex
cf.CFArrayGetValueAtIndex.argtypes = [CFTypeRef, CFIndex]
cf.CFArrayGetValueAtIndex.restype = CFTypeRef
cf.CFStringGetCString.argtypes = [CFTypeRef, ctypes.c_char_p, CFIndex, ctypes.c_uint32]
cf.CFStringGetCString.restype = ctypes.c_bool

ior.IOReportCopyChannelsInGroup.argtypes = [CFTypeRef, CFTypeRef, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64]
ior.IOReportCopyChannelsInGroup.restype = CFTypeRef
ior.IOReportCreateSubscription.argtypes = [CFTypeRef, CFTypeRef, ctypes.POINTER(CFTypeRef), ctypes.c_uint64, CFTypeRef]
ior.IOReportCreateSubscription.restype = CFTypeRef
ior.IOReportCreateSamples.argtypes = [CFTypeRef, CFTypeRef, CFTypeRef]
ior.IOReportCreateSamples.restype = CFTypeRef
ior.IOReportCreateSamplesDelta.argtypes = [CFTypeRef, CFTypeRef, CFTypeRef]
ior.IOReportCreateSamplesDelta.restype = CFTypeRef
ior.IOReportChannelGetChannelName.argtypes = [CFTypeRef]
ior.IOReportChannelGetChannelName.restype = CFTypeRef
ior.IOReportChannelGetUnitLabel.argtypes = [CFTypeRef]
ior.IOReportChannelGetUnitLabel.restype = CFTypeRef
ior.IOReportSimpleGetIntegerValue.argtypes = [CFTypeRef, ctypes.c_int32]
ior.IOReportSimpleGetIntegerValue.restype = ctypes.c_int64

def cfstr(s):
    return cf.CFStringCreateWithCString(None, s.encode("utf-8"), kUTF8)

def pystr(s):
    if not s: return ""
    b = ctypes.create_string_buffer(256)
    return b.value.decode("utf-8", "replace").strip() if cf.CFStringGetCString(s, b, 256, kUTF8) else ""

g = cfstr("Energy Model")
ch = ior.IOReportCopyChannelsInGroup(g, None, 0, 0, 0)
cf.CFRelease(g)
subbed = CFTypeRef()
mch = cf.CFDictionaryCreateMutableCopy(None, 0, ch)
cf.CFRelease(ch)
sub = ior.IOReportCreateSubscription(None, mch, ctypes.byref(subbed), 0, None)
cf.CFRelease(mch)

k_arr = cfstr("IOReportChannels")
s_start = None
t_start = 0.0

print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    cmd = line.strip()
    if cmd == "start":
        if s_start: cf.CFRelease(s_start)
        s_start = ior.IOReportCreateSamples(sub, subbed, None)
        t_start = time.perf_counter()
        print(json.dumps({"ok": True}), flush=True)
    elif cmd == "stop":
        s_end = ior.IOReportCreateSamples(sub, subbed, None)
        dt = time.perf_counter() - t_start
        delta = ior.IOReportCreateSamplesDelta(s_start, s_end, None)
        cf.CFRelease(s_start); s_start = None
        cf.CFRelease(s_end)
        arr = cf.CFDictionaryGetValue(delta, k_arr)
        n = cf.CFArrayGetCount(arr) if arr else 0
        vals = {}
        for i in range(n):
            it = cf.CFArrayGetValueAtIndex(arr, i)
            nm = pystr(ior.IOReportChannelGetChannelName(it))
            un = pystr(ior.IOReportChannelGetUnitLabel(it))
            raw = ior.IOReportSimpleGetIntegerValue(it, 0)
            scale = {"J": 1.0, "mJ": 1e-3, "uJ": 1e-6, "nJ": 1e-9}.get(un)
            if scale is not None:
                vals[nm] = vals.get(nm, 0.0) + raw * scale
        cf.CFRelease(delta)
        cpu_j = vals.get("CPU Energy", 0.0)
        # Sur M4, "GPU Energy" (nJ) est le compteur précis du GPU ; repli sur "GPU" (mJ) si absent.
        gpu_j = vals.get("GPU Energy", 0.0) if "GPU Energy" in vals and vals["GPU Energy"] > 0 else vals.get("GPU", 0.0)
        gpu_sram_j = vals.get("GPU SRAM", 0.0)
        dram_j = vals.get("DRAM", 0.0) + vals.get("AMCC", 0.0) + vals.get("DCS", 0.0)
        ane_j = vals.get("ANE", 0.0)
        disp_j = vals.get("DISP", 0.0) + vals.get("DISPEXT", 0.0)
        soc_j = cpu_j + gpu_j + gpu_sram_j + dram_j + ane_j
        print(json.dumps({
            "dt_s": round(dt, 4),
            "cpu_j": round(cpu_j, 4),
            "gpu_j": round(gpu_j + gpu_sram_j, 4),
            "dram_j": round(dram_j, 4),
            "ane_j": round(ane_j, 4),
            "disp_j": round(disp_j, 4),
            "soc_j": round(soc_j, 4),
            "soc_mwh": round(soc_j / 3.6, 4),
            "soc_w": round(soc_j / dt, 3) if dt > 0 else 0,
        }), flush=True)
    elif cmd == "quit":
        break
`;

function startMeter() {
  const py = existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3';
  const proc = spawn(py, ['-c', PY_METER], { stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = readline.createInterface({ input: proc.stdout });
  const queue = [];
  rl.on('line', (l) => {
    const resolve = queue.shift();
    if (resolve) resolve(JSON.parse(l));
  });
  const ask = (cmd) => new Promise((res) => {
    queue.push(res);
    proc.stdin.write(cmd + '\n');
  });
  return {
    ready: () => new Promise((res) => queue.push(res)),
    start: () => ask('start'),
    stop: () => ask('stop'),
    close: () => { proc.stdin.write('quit\n'); proc.kill(); },
  };
}

const QUERIES = [
  'quelle est la hauteur de la tour eiffel',
  'pourquoi la tour eiffel a grandi en 2022',
  'quel est le poids de la charpente métallique de la tour eiffel',
];

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

const cpuBrand = execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim();
const meter = startMeter();
await meter.ready();

const ctx = await chromium.launchPersistentContext(PROFIL, {
  executablePath: CHROME,
  headless: true,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--enable-unsafe-webgpu', '--use-angle=metal'],
  viewport: { width: 1280, height: 900 },
});

try {
  await ctx.route(/^https:\/\/www\.google\.[a-z.]+\/search/, (route) => {
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FIXTURE });
  });

  const page = ctx.pages()[0] || await ctx.newPage();
  const panneau = page.locator('#brimkern-answer');
  const bouton = (nom) => panneau.getByRole('button', { name: nom });
  const foot = panneau.locator('.foot');

  // Ouvrir la page de recherche d'abord : le content script monte le panneau, et un clic sur Options
  // réveille le Service Worker MV3 s'il était endormi au démarrage du profil persistant.
  await page.goto(`https://www.google.fr/search?q=${encodeURIComponent(QUERIES[0])}&hl=fr`);
  await bouton('Répondre sur cet appareil').waitFor({ timeout: 10_000 });
  if (!ctx.serviceWorkers().length) {
    await panneau.locator('.hd-opt').click();
  }
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 10_000 });
  const extId = new URL(sw.url()).host;
  for (const p of ctx.pages()) {
    if (p !== page) await p.close();
  }
  const optPage = await ctx.newPage();
  await optPage.goto(`chrome-extension://${extId}/options.html`);
  await optPage.evaluate(async (t) => {
    localStorage.setItem('tierPref', t);
    await chrome.storage.local.set({ tierPref: t });
  }, TIER);
  console.log(`Palier fixé : ${TIER}`);
  await optPage.close();

  // ── 0. Premier clic de la session (disque → GPU, ou téléchargement si absent) ───────────────
  await page.bringToFront();
  await pause(1000);
  await meter.start();
  await bouton('Répondre sur cet appareil').click();
  const consent = bouton('Télécharger et répondre');
  const firstStep = await Promise.race([
    consent.waitFor({ timeout: 60_000 }).then(() => 'consent'),
    foot.filter({ hasText: 'Calculée sur cet appareil' }).waitFor({ timeout: 600_000 }).then(() => 'done'),
  ]);
  let downloadedOnCold = false;
  if (firstStep === 'consent') {
    downloadedOnCold = true;
    await consent.click();
    await foot.filter({ hasText: 'Calculée sur cet appareil' }).waitFor({ timeout: 900_000 });
  }
  const coldLoad = await meter.stop();
  console.log(`0. démarrage session (${TIER}${downloadedOnCold ? ', téléchargement inclus' : ', disque → GPU'}) : ${coldLoad.dt_s} s · SoC ${coldLoad.soc_j} J (${coldLoad.soc_mwh} mWh, GPU ${coldLoad.gpu_j} J)`);

  // Si le 1er tir incluait le téléchargement, refaire une vraie ouverture disque → GPU en fermant le document offscreen
  let diskToGpu = coldLoad;
  if (downloadedOnCold) {
    const bgPage = await ctx.newPage();
    await bgPage.goto(`chrome-extension://${extId}/options.html`);
    await bgPage.evaluate(() => chrome.runtime.sendMessage({ type: 'bk:idle' }));
    await bgPage.close();
    await pause(1500);
    await page.reload();
    await bouton('Répondre sur cet appareil').waitFor({ timeout: 10_000 });
    await pause(1000);
    await meter.start();
    await bouton('Répondre sur cet appareil').click();
    await foot.filter({ hasText: 'Calculée sur cet appareil' }).waitFor({ timeout: 120_000 });
    diskToGpu = await meter.stop();
    console.log(`0b. disque → GPU (${TIER}) : ${diskToGpu.dt_s} s · SoC ${diskToGpu.soc_j} J (${diskToGpu.soc_mwh} mWh, GPU ${diskToGpu.gpu_j} J)`);
  }

  // ── 1. Bras alternés : REPOS (SERP affichée, sans clic) ↔ RÉPONSE LOCALE (clic → fin) ───────
  const idleRuns = [];
  const answerRuns = [];
  let lastDurMs = 4500;

  for (let i = 0; i < PAIRS; i++) {
    const q = QUERIES[i % QUERIES.length];
    // Alterner l'ordre pair/impair (repos→réponse puis réponse→repos) pour éliminer toute dérive monotone
    const order = i % 2 === 0 ? ['idle', 'answer'] : ['answer', 'idle'];
    for (const arm of order) {
      await page.goto(`https://www.google.fr/search?q=${encodeURIComponent(q)}&hl=fr`);
      await bouton('Répondre sur cet appareil').waitFor({ timeout: 10_000 });
      await pause(800); // laisser la page se stabiliser après le rendu DOM
      if (arm === 'idle') {
        await meter.start();
        await pause(lastDurMs);
        const m = await meter.stop();
        idleRuns.push(m);
        console.log(`  [paire ${i + 1} · sans clic] ${m.dt_s.toFixed(2)} s · SoC ${m.soc_j.toFixed(2)} J (${m.soc_mwh.toFixed(3)} mWh, ${m.soc_w.toFixed(2)} W · GPU ${m.gpu_j.toFixed(2)} J)`);
      } else {
        await meter.start();
        const tClick = Date.now();
        await bouton('Répondre sur cet appareil').click();
        await foot.filter({ hasText: 'Calculée sur cet appareil' }).waitFor({ timeout: 120_000 });
        const wallMs = Date.now() - tClick;
        const m = await meter.stop();
        const footTxt = await foot.innerText();
        const ansTxt = await panneau.locator('.answer').innerText();
        const computeMatch = footTxt.match(/(\d+[.,]\d+)\s*s/);
        const computeS = computeMatch ? Number(computeMatch[1].replace(',', '.')) : null;
        lastDurMs = Math.max(1500, Math.min(10000, wallMs));
        answerRuns.push({ ...m, wallMs, computeS, chars: ansTxt.length });
        console.log(`  [paire ${i + 1} · réponse ] ${m.dt_s.toFixed(2)} s (calcul ${computeS} s) · SoC ${m.soc_j.toFixed(2)} J (${m.soc_mwh.toFixed(3)} mWh, ${m.soc_w.toFixed(2)} W · GPU ${m.gpu_j.toFixed(2)} J, CPU ${m.cpu_j.toFixed(2)} J, DRAM ${m.dram_j.toFixed(2)} J)`);
      }
    }
  }

  // Remettre tierPref sur 'auto'
  const cleanOpt = await ctx.newPage();
  await cleanOpt.goto(`chrome-extension://${extId}/options.html`);
  await cleanOpt.evaluate(async () => {
    localStorage.setItem('tierPref', 'auto');
    await chrome.storage.local.set({ tierPref: 'auto' });
  });
  await cleanOpt.close();

  const idleWattsMed = median(idleRuns.map((r) => r.soc_w));
  const netJoules = answerRuns.map((r, idx) => {
    // Surcoût net au-dessus de la puissance de repos de la MÊME paire (durée exacte du tir)
    const pairedIdleW = idleRuns[idx].soc_w;
    return Math.max(0, r.soc_j - pairedIdleW * r.dt_s);
  });

  const summary = {
    date: new Date().toISOString().slice(0, 10),
    machine: cpuBrand,
    tier: TIER,
    pairs: PAIRS,
    diskToGpu: {
      dt_s: diskToGpu.dt_s,
      soc_j: diskToGpu.soc_j,
      soc_mwh: diskToGpu.soc_mwh,
      gpu_j: diskToGpu.gpu_j,
    },
    idleSerpNoClick: {
      median_w: Number(idleWattsMed.toFixed(3)),
      mean_w: Number(mean(idleRuns.map((r) => r.soc_w)).toFixed(3)),
      gpu_j_median: Number(median(idleRuns.map((r) => r.gpu_j)).toFixed(4)),
    },
    warmAnswerGross: {
      median_s: Number(median(answerRuns.map((r) => r.dt_s)).toFixed(2)),
      compute_median_s: Number(median(answerRuns.map((r) => r.computeS)).toFixed(2)),
      median_j: Number(median(answerRuns.map((r) => r.soc_j)).toFixed(2)),
      median_mwh: Number(median(answerRuns.map((r) => r.soc_mwh)).toFixed(3)),
      min_mwh: Number(Math.min(...answerRuns.map((r) => r.soc_mwh)).toFixed(3)),
      max_mwh: Number(Math.max(...answerRuns.map((r) => r.soc_mwh)).toFixed(3)),
      gpu_median_j: Number(median(answerRuns.map((r) => r.gpu_j)).toFixed(2)),
      cpu_median_j: Number(median(answerRuns.map((r) => r.cpu_j)).toFixed(2)),
      dram_median_j: Number(median(answerRuns.map((r) => r.dram_j)).toFixed(2)),
      median_w: Number(median(answerRuns.map((r) => r.soc_w)).toFixed(2)),
    },
    warmAnswerNetAboveIdle: {
      median_j: Number(median(netJoules).toFixed(2)),
      median_mwh: Number((median(netJoules) / 3.6).toFixed(3)),
      min_mwh: Number((Math.min(...netJoules) / 3.6).toFixed(3)),
      max_mwh: Number((Math.max(...netJoules) / 3.6).toFixed(3)),
    },
    raw: { idleRuns, answerRuns },
  };

  console.log('\n══ SYNTHÈSE ══');
  console.log(JSON.stringify({ ...summary, raw: undefined }, null, 2));
  const outFile = argVal('out', '');
  if (outFile) writeFileSync(outFile, JSON.stringify(summary, null, 2));
} finally {
  meter.close();
  await ctx.close();
}
