// L'ÉTAT COMPLET de selfValidate en Dawn natif (paquet `webgpu`), pour un arbre `src/` donné : retour,
// chaque gate `…Ok`, chaque ligne de verdict OK/KO (nombres retirés : les erreurs max changent d'un
// tirage à l'autre). Deux usages :
//   - preuve qu'un déplacement de code ne change rien : sortie identique entre HEAD et l'arbre
//     modifié, sur des paires ALTERNÉES (HEAD, modifié, HEAD, modifié…) ;
//   - chasse aux gates intermittents : lancer N fois et compter les KO.
//
//   node scripts/selfvalidate-dump.mjs                   # l'arbre courant
//   git archive HEAD src | tar -x -C /tmp/head && node scripts/selfvalidate-dump.mjs /tmp/head
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { create, globals } from 'webgpu';

const root = process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'selfvalidate-'));
await build({ entryPoints: [join(root, 'src/lib/webgpu/kernels.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'k.mjs'), logLevel: 'error' });
globalThis.location = { search: '' };
const M = await import(pathToFileURL(join(dir, 'k.mjs')).href);
Object.assign(globalThis, globals);
const gpu = create([]);
try { Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true }); } catch { globalThis.navigator = { gpu }; }
const logs = [];
const keep = (...a) => logs.push(a.map(String).join(' '));
const orig = { log: console.log, warn: console.warn, error: console.error };
console.log = keep; console.warn = keep; console.error = keep;
const e = new M.WebGpuEngine();
await e.init();
const ok = await e.selfValidate();
Object.assign(console, orig);
const gates = Object.keys(e).filter((k) => /Ok$/.test(k)).sort().map((k) => `${k}=${e[k]}`);
const verdicts = logs.filter((l) => /selfValidate|KO|OK\b/.test(l)).map((l) => l.replace(/[-+]?\d[\d.e+-]*/g, '#').slice(0, 140));
console.log(`retour=${ok} validationFailure=${e.validationFailure}`);
console.log(gates.join(' '));
console.log(verdicts.join('\n'));
process.exit(0);
