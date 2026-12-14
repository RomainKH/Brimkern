// ── Agent de la CLI (2026-12-14) ──────────────────────────────────────────────────────
// Le modèle construit ou modifie un projet en appelant des outils (lister, lire, écrire, modifier un
// fichier, lancer une commande) ; la CLI les exécute dans le dossier courant — jamais hors de lui —
// et lui renvoie le résultat, jusqu'à une réponse sans appel : c'est la fin de la tâche.
//
// Format d'appel : celui que le modèle a APPRIS (gabarit de son GGUF). Qwen 3.5 / 3.6 / 3.8 (Bonsai) :
// le XML de Qwen3-Coder (<tool_call><function=…><parameter=…>) ; Qwen 3 : le JSON Hermes
// (<tool_call>{"name":…,"arguments":…}</tool_call>). Le lecteur accepte les deux, quel que soit celui
// demandé. Les résultats repartent en <tool_response> dans le tour utilisateur, comme dans les deux
// gabarits. Le XML a un avantage net pour écrire du code : aucun échappement de guillemets.
//
// Contexte : le moteur reprend TOUT le prompt à chaque tour (pas de réutilisation du cache KV) et la
// session ne garde que 12 messages. On garde donc la demande et les KEEP_ROUNDS derniers échanges
// tels quels ; les plus anciens deviennent une ligne de journal dans la demande — jamais réécrits en
// syntaxe d'appel, qu'un petit modèle recopierait (un contenu « […] élidé » dans un write_file).

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative, dirname, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';

const IGNORED_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.env', 'dist', 'build', '.next', 'target', '.pytest_cache', '.mypy_cache', '.idea', '.vscode', 'coverage', '.cache']);
// Échanges gardés tels quels. Le cache KV n'est réutilisé que sur un préfixe IDENTIQUE au token près
// (SDK, 64e9f28) : on ajoute sans réécrire, et on replie par paquets (au-delà de MAX_ROUNDS, il en
// reste KEEP_ROUNDS) — un repli à chaque pas réécrivait le début du prompt et forçait un prefill complet.
export const MAX_ROUNDS = 5;
export const KEEP_ROUNDS = 2;
export const MAX_STEPS = 40;
export const STEP_MAX_TOKENS = 4096;
const CMD_TIMEOUT_MS = 120_000;
const READ_MAX_CHARS = 40_000;
const OUT_HEAD = 1200;
const OUT_TAIL = 2800;
const SNAPSHOT_MAX = 60;

export const AGENT_TOOLS = [
  {
    name: 'list_files',
    description: 'List the files of the project, recursively (node_modules, .git and build folders are skipped).',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder relative to the project root. Default: "."' } }, required: [] },
  },
  {
    name: 'read_file',
    description: 'Read a text file of the project.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'File path relative to the project root' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: 'Create a file, or replace it entirely, with the complete content given. Missing folders are created.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the project root' },
        content: { type: 'string', description: 'The complete content of the file' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace one exact piece of text in an existing file. old_text must appear exactly once in the file: copy it exactly, with enough surrounding lines to be unique.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the project root' },
        old_text: { type: 'string', description: 'The exact text to replace' },
        new_text: { type: 'string', description: 'The text to put in its place' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command in the project root and return its exit code and output (stdout and stderr, shortened when long). Use it to install dependencies, run the program and run the tests. The command must not wait for input; it is stopped after 120 seconds.',
    parameters: { type: 'object', properties: { command: { type: 'string', description: 'The shell command' } }, required: ['command'] },
  },
];

const TOOL_NAMES = new Set(AGENT_TOOLS.map((f) => f.name));

// Le format qu'un modèle a appris. Préréglage d'abord (champ toolFormat), sinon le nom : Qwen 3.5 et
// suivants (et Bonsai, bâti sur Qwen 3.8) parlent XML ; tout le reste reçoit le JSON Hermes, le plus
// répandu (Qwen 2.5, Qwen 3, la plupart des modèles affinés pour les outils).
// Gabarit de la famille Qwen 3.5 (Qwen 3.5/3.6, Bonsai) : le « /no_think » final est RETIRÉ du
// message et traduit en bloc de réflexion vide prérempli après « assistant\n » (chatFormat.ts) ;
// Qwen 3 garde « /no_think » dans le texte et écrit lui-même « <think>\n\n</think>\n\n ».
// Pour rejouer un pas à l'identique (cache KV), l'historique doit reproduire ce que le gabarit a
// réellement tokenisé : c'est ce que décrit l'écho.
export function echoFor(modelKey, preset, suffix) {
  const q35 = preset?.toolFormat === 'xml' || /qwen[-_]?3\.[5-9]|qwen3[5-9](?!\d)|bonsai/i.test(`${modelKey} ${preset?.url || ''}`);
  if (!q35) return { keepSuffix: true, assistantPrefix: '' };
  return { keepSuffix: false, assistantPrefix: /\/no_think\s*$/.test(suffix) ? '<think>\n\n</think>\n\n' : '<think>\n' };
}

export function toolFormatFor(modelKey, preset) {
  const forced = process.env.BRIMKERN_TOOL_FORMAT;
  if (forced === 'xml' || forced === 'json') return forced;
  if (preset?.toolFormat) return preset.toolFormat;
  return /qwen[-_]?3\.[5-9]|qwen3[5-9](?!\d)|bonsai/i.test(String(modelKey)) ? 'xml' : 'json';
}

const toolsJsonLines = () => AGENT_TOOLS.map((f) => JSON.stringify({ type: 'function', function: f })).join('\n');

// Bloc d'outils RECOPIÉ des gabarits (Qwen 3.5 pour le XML, Qwen 3 pour le JSON) : le modèle reconnaît
// mot pour mot ce qu'il a vu à l'entraînement. Qwen 3.5 le place AVANT la consigne, Qwen 3 APRÈS.
function xmlToolsBlock() {
  return '# Tools\n\nYou have access to the following functions:\n\n<tools>\n' + toolsJsonLines() + '\n</tools>' +
    '\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n- Required parameters MUST be specified\n- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n</IMPORTANT>';
}
function jsonToolsBlock() {
  return '# Tools\n\nYou may call one or more functions to assist with the user query.\n\nYou are provided with function signatures within <tools></tools> XML tags:\n<tools>\n' + toolsJsonLines() + '\n</tools>' +
    '\n\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\n<tool_call>\n{"name": <function-name>, "arguments": <args-json-object>}\n</tool_call>';
}

export function agentSystemPrompt({ format = 'json', cwd = process.cwd(), platform = process.platform } = {}) {
  const shell = platform === 'win32' ? 'cmd.exe on Windows' : platform === 'darwin' ? 'sh on macOS' : 'sh on Linux';
  const python = platform === 'win32' ? 'python' : 'python3';
  const rules = [
    "You are Brimkern Code, a coding agent running locally in the user's terminal. You create and change software projects by calling the functions you are given.",
    '',
    `Project root (current directory): ${cwd}`,
    `run_command uses ${shell}. Python is \`${python}\`.`,
    '',
    'How to work:',
    '- Do the whole task: write every file it needs, then run the program or its tests with run_command, read the output, and fix what fails.',
    '- You may call several functions in one reply (for example to write several files): they run in order and you get all their results together.',
    '- Paths are relative to the project root. Never write outside it.',
    '- write_file takes the COMPLETE content of the file. To change part of an existing file, use edit_file.',
    '- Prefer the standard library. A command must not wait for input, and never start a server or a program that does not stop on its own.',
    "- When the task is done, reply WITHOUT any function call: a short summary of what you built and how to run it, in the language of the user's request.",
  ].join('\n');
  return format === 'xml' ? `${xmlToolsBlock()}\n\n${rules}` : `${rules}\n\n${jsonToolsBlock()}`;
}

// ── Lecture des appels ────────────────────────────────────────────────────────────────

// Réflexion retirée avant lecture : « <think>…</think> » complet, ou la fin d'un bloc que le gabarit
// a ouvert lui-même (« </think> » sans « <think> » avant : tout ce qui précède était réflexion).
export function stripThinking(s) {
  let out = String(s || '');
  const close = out.indexOf('</think>');
  const open = out.indexOf('<think>');
  if (close !== -1 && (open === -1 || open > close)) out = out.slice(close + '</think>'.length);
  return out.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '');
}

const CALL_MARKERS = ['<tool_call>', '<function='];
function firstMarker(text) {
  let best = -1;
  for (const m of CALL_MARKERS) {
    const i = text.indexOf(m);
    if (i !== -1 && (best === -1 || i < best)) best = i;
  }
  return best;
}

// Vue d'écran d'une sortie en cours : la prose avant le premier appel, rien d'une réflexion encore
// ouverte, et un début de marqueur (« <tool_ ») retenu tant qu'il n'est pas tranché.
export function streamView(acc, { opensThink = false } = {}) {
  let s = String(acc || '');
  const openI = s.indexOf('<think>');
  const closeI = s.indexOf('</think>');
  if ((openI !== -1 && closeI === -1) || (opensThink && closeI === -1)) return { prose: '', inCall: false, thinking: true };
  s = stripThinking(s).replace(/^\s+/, '');
  const i = firstMarker(s);
  if (i !== -1) return { prose: s.slice(0, i).trimEnd(), inCall: true, thinking: false };
  const lt = s.lastIndexOf('<');
  if (lt !== -1 && CALL_MARKERS.some((m) => m.startsWith(s.slice(lt)))) s = s.slice(0, lt);
  return { prose: s, inCall: false, thinking: false };
}

// JSON d'un petit modèle : des retours à la ligne et tabulations BRUTS dans les chaînes (le contenu
// d'un fichier) font échouer JSON.parse. On les échappe à l'intérieur des chaînes seulement.
function repairJson(s) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

// Fautes de frappe vues au banc (coder, Qwen3 4B) : « "content:"def … » — guillemet fermant de la
// clé oublié. Réparées seulement en position de clé (après « { » ou « , »), jamais dans une valeur.
function repairKeys(s) {
  return s.replace(/([{,]\s*)"([A-Za-z_]\w*):\s*"/g, '$1"$2": "');
}

// Ce qu'on peut encore lire d'un appel illisible, pour un message d'erreur qui dit QUOI a échoué.
function describeBrokenCall(body) {
  const name = body.match(/"name"\s*:\s*"([\w.-]+)"/)?.[1] || body.match(/<function=([\w.-]+)>/)?.[1];
  const path = body.match(/"path"\s*:\s*"([^"\n]+)"/)?.[1] || body.match(/<parameter=path>\n?([^\n<]+)/)?.[1];
  const what = name ? `${name}${path ? `(${path})` : ''}` : 'a function';
  const effect = name === 'write_file' || name === 'edit_file' ? ` ${path || 'the file'} was NOT changed.` : name === 'run_command' ? ' The command was NOT run.' : '';
  return { what, effect };
}

// Lecture TOLÉRANTE d'un appel JSON illisible, pour NOTRE schéma (arguments = chaînes aux noms
// connus). Le 4B échappe mal les guillemets du code (« print(f'{task["text"]}') » dans une chaîne
// JSON, banc 2026-12-14 : la tâche entière a échoué là-dessus). Une valeur se termine sur un « " »
// suivi soit de « , "clé connue": », soit de la fermeture « } } » de l'appel : un « " » de code
// suivi d'autre chose reste dans la valeur.
const PARAM_NAMES = new Set(['path', 'content', 'old_text', 'new_text', 'command']);
function decodeLoose(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') {
      const n = raw[i + 1];
      if (n !== undefined && '"\\/bfnrt'.includes(n)) { out += c + n; i++; continue; }
      if (n === "'") { out += "'"; i++; continue; } // « \' » : apostrophe sur-échappée (banc, passgen : « return \'\'.join »)
      if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) { out += raw.slice(i, i + 6); i += 5; continue; }
      out += '\\\\'; continue; // « \d » de regex, etc. : antislash littéral
    }
    if (c === '"') { out += '\\"'; continue; }
    if (c === '\n') { out += '\\n'; continue; }
    if (c === '\r') { out += '\\r'; continue; }
    if (c === '\t') { out += '\\t'; continue; }
    out += c < ' ' ? '' : c;
  }
  return JSON.parse(`"${out}"`);
}
function parseLooseCall(src) {
  const name = src.match(/^\s*\{\s*"name"\s*:\s*"([\w.-]+)"/)?.[1];
  const a = src.match(/"arguments"\s*:\s*\{/);
  if (!name || !a) return null;
  let pos = a.index + a[0].length;
  const args = {};
  for (;;) {
    const k = /^\s*"?(\w+)"\s*:\s*"/.exec(src.slice(pos));
    if (!k) break;
    const start = pos + k[0].length;
    let end = -1;
    let next = null;
    for (let i = start; i < src.length; i++) {
      if (src[i] !== '"') continue;
      let bs = 0;
      for (let j = i - 1; j >= start && src[j] === '\\'; j--) bs++;
      if (bs % 2) continue;
      const rest = src.slice(i + 1);
      // « "}}\n, "new_text": » : accolades fermées trop tôt puis l'argument suivant (banc, bugfix).
      // … ou sans virgule ni guillemet ouvrant : « "}}\n new_text": » (banc, calc).
      const more = /^\s*(?:\}\s*)*,?\s*(?="?(\w+)"\s*:\s*")/.exec(rest);
      if (more && PARAM_NAMES.has(more[1])) { end = i; next = i + 1 + more[0].length; break; }
      if (/^\s*\}\s*\}\s*$/.test(rest)) { end = i; break; }
    }
    if (end === -1) return null;
    try { args[k[1]] = decodeLoose(src.slice(start, end)); } catch { return null; }
    if (next === null) break;
    pos = next;
  }
  return Object.keys(args).length ? { name, arguments: args } : null;
}

function parseJsonCall(body) {
  const src = body.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  let obj = null;
  for (const attempt of [src, repairJson(src), repairJson(repairKeys(src))]) {
    try { obj = JSON.parse(attempt); break; } catch { /* essai suivant */ }
  }
  if (!obj || typeof obj !== 'object') obj = parseLooseCall(src);
  if (!obj || typeof obj !== 'object') {
    const { what, effect } = describeBrokenCall(src);
    return { error: `your call to ${what} is not valid JSON, so it was not executed.${effect} Write it again as valid JSON (escape quotes and newlines inside strings).` };
  }
  const name = obj.name || obj.function?.name;
  let args = obj.arguments ?? obj.parameters ?? obj.function?.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { try { args = JSON.parse(repairJson(args)); } catch { return { error: `the arguments of ${name || 'the call'} are not valid JSON` }; } }
  }
  if (!name) return { error: 'the function call has no "name"' };
  return { call: { name: String(name), args: args && typeof args === 'object' ? args : {} } };
}

function parseXmlFunction(name, body) {
  const args = {};
  // La valeur est encadrée par un saut de ligne de chaque côté (gabarit) : un seul est retiré.
  const re = /<parameter=([\w.-]+)>\n?([\s\S]*?)\n?<\/parameter>/g;
  let m;
  while ((m = re.exec(body))) args[m[1]] = m[2];
  if (/<parameter=[\w.-]+>/.test(body.replace(re, ''))) return { error: `a parameter of ${name} is not closed (the reply was probably cut off)` };
  return { call: { name, args } };
}

// → { prose, items: [{ call } | { error }] dans l'ordre du texte, calls, errors, truncated }
export function parseToolCalls(raw) {
  const text = stripThinking(raw);
  const start = firstMarker(text);
  const prose = (start === -1 ? text : text.slice(0, start)).trim();
  const items = [];
  const calls = { push: (c) => items.push({ call: c }) };
  const errors = { push: (e) => items.push({ error: e }) };
  let truncated = false;
  let truncBody = '';
  const result = () => ({ prose, items, calls: items.filter((i) => i.call).map((i) => i.call), errors: items.filter((i) => i.error).map((i) => i.error), truncated });
  if (start === -1) return result();
  let rest = text.slice(start);
  while (rest.length) {
    const i = firstMarker(rest);
    if (i === -1) break;
    rest = rest.slice(i);
    if (rest.startsWith('<tool_call>')) {
      const end = rest.indexOf('</tool_call>');
      const body = end === -1 ? rest.slice('<tool_call>'.length) : rest.slice('<tool_call>'.length, end);
      if (end === -1) { truncated = true; truncBody = body; }
      const fn = body.match(/<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/);
      const r = fn ? parseXmlFunction(fn[1], fn[2]) : parseJsonCall(body);
      if (fn && !/<\/function>/.test(body)) { truncated = true; truncBody = body; }
      if (r.call) calls.push(r.call); else if (!truncated) errors.push(r.error);
      rest = end === -1 ? '' : rest.slice(end + '</tool_call>'.length);
    } else {
      // <function=…> sans l'enveloppe <tool_call> : accepté tel quel.
      const m = rest.match(/^<function=([\w.-]+)>([\s\S]*?)(<\/function>|$)/);
      if (!m) break;
      if (!m[3]) { truncated = true; truncBody = m[0]; }
      const r = parseXmlFunction(m[1], m[2]);
      if (r.call && m[3]) calls.push(r.call); else if (!truncated) errors.push(r.error);
      rest = rest.slice(m[0].length);
    }
  }
  if (truncated) {
    const { what, effect } = describeBrokenCall(truncBody);
    errors.push(`your reply was cut off before the call to ${what} was complete (too long), so it was not executed.${effect} Write long files in several steps: write_file with a first part, then edit_file to add the rest.`);
  }
  return result();
}

// ── Exécution des outils ──────────────────────────────────────────────────────────────

function insideRoot(cwd, p) {
  const abs = resolve(cwd, String(p ?? '.'));
  const rel = relative(cwd, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return abs;
}

function walk(root, base = root, out = [], limit = 300) {
  let entries = [];
  try { entries = readdirSync(base, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) break;
    if (e.isDirectory()) {
      if (IGNORED_DIRS.has(e.name)) continue;
      walk(root, join(base, e.name), out, limit);
    } else if (e.isFile()) {
      out.push(relative(root, join(base, e.name)).split('\\').join('/'));
    }
  }
  return out;
}

export function projectFiles(cwd, limit = SNAPSHOT_MAX) {
  return walk(cwd, cwd, [], limit + 1);
}

const lines = (n) => `${n} ${n === 1 ? 'line' : 'lines'}`;
const lineCount = (s) => (s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0);

function shorten(out) {
  const s = String(out || '').replace(/\r\n/g, '\n');
  if (s.length <= OUT_HEAD + OUT_TAIL) return s;
  return `${s.slice(0, OUT_HEAD)}\n[… ${s.length - OUT_HEAD - OUT_TAIL} characters omitted …]\n${s.slice(-OUT_TAIL)}`;
}

// Garde-fou ABSOLU, même quand l'utilisateur a tout autorisé : rien qui sorte du projet ou de la machine.
const BLOCKED_COMMANDS = [
  /\brm\s+-[a-z]*[rf][a-z]*\s+(\/|~|\$HOME|\.\.)(\s|\/?$|\/\*)/i,
  /\bsudo\b|\bsu\s+-/i,
  /\bmkfs|\bdd\s+if=|\bdiskutil\s+erase|\bformat\s+[a-z]:/i,
  /\bshutdown\b|\breboot\b|\bhalt\b/i,
  /:\(\)\s*\{\s*:\|:/,
  /\bgit\s+push\b/i,
  /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i,
  /\bdel\s+\/[sq]|\brd\s+\/s|\brmdir\s+\/s/i,
];

export function runShell(command, cwd, signal) {
  return new Promise((done) => {
    const isWin = process.platform === 'win32';
    let out = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(command, {
        cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: !isWin, windowsHide: true,
        // CI=1 : la plupart des outils renoncent alors à leurs questions interactives.
        env: { ...process.env, CI: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', npm_config_yes: 'true', FORCE_COLOR: '0', NO_COLOR: '1' },
      });
    } catch (e) {
      done({ code: -1, out: String(e?.message || e), timedOut });
      return;
    }
    const add = (d) => {
      out += d.toString();
      if (out.length > 400_000) out = `${out.slice(0, 20_000)}\n…\n${out.slice(-200_000)}`;
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      try {
        if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* déjà terminé */ }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, CMD_TIMEOUT_MS);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { out += String(e?.message || e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done({ code: code ?? -1, out: out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), timedOut });
    });
  });
}

const str = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));

// → { output (pour le modèle), log (ligne de journal), display (pour l'écran : { title, detail[] }) }
// Fenêtre de lignes du fichier égale à old_text quand on ignore les espaces de bord de chaque ligne
// et les lignes vides aux extrémités ; rend le texte exact du fichier, ou null (aucune ou plusieurs).
function looseLineMatch(fileText, oldText) {
  const want = oldText.split(/\r?\n/).map((l) => l.trim());
  while (want.length && !want[0]) want.shift();
  while (want.length && !want[want.length - 1]) want.pop();
  if (!want.length || want.join('').length < 8) return null;
  const lines = fileText.split('\n');
  const norm = lines.map((l) => l.trim());
  const hits = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let k = 0; k < want.length && ok; k++) ok = norm[i + k] === want[k];
    if (ok) hits.push(i);
    if (hits.length > 1) return null;
  }
  if (hits.length !== 1) return null;
  const exact = lines.slice(hits[0], hits[0] + want.length).join('\n');
  return fileText.split(exact).length === 2 ? exact : null;
}

export async function executeTool(call, ctx) {
  const { cwd, approve, signal } = ctx;
  const a = call.args || {};
  const fail = (msg, title) => ({ output: `Error: ${msg}`, log: `${call.name}(${a.path ?? a.command ?? ''}) → error: ${msg}`, display: { title, detail: [`✗ ${msg}`], error: true } });

  if (!TOOL_NAMES.has(call.name)) {
    return fail(`unknown function "${call.name}". Available: ${[...TOOL_NAMES].join(', ')}.`, call.name);
  }

  if (call.name === 'list_files') {
    const p = a.path || '.';
    const abs = insideRoot(cwd, p);
    if (!abs) return fail(`"${p}" is outside the project root.`, `List(${p})`);
    if (!existsSync(abs)) return fail(`folder "${p}" does not exist.`, `List(${p})`);
    const files = walk(cwd, abs, [], 301);
    const body = files.length ? files.slice(0, 300).join('\n') + (files.length > 300 ? '\n[… more files omitted …]' : '') : '(no files)';
    return { output: body, log: `list_files(${p}) → ${files.length} files`, display: { title: `List(${p})`, detail: [`${files.length} ${files.length === 1 ? 'file' : 'files'}`] } };
  }

  if (call.name === 'read_file') {
    if (!a.path) return fail('missing parameter "path".', 'Read');
    const abs = insideRoot(cwd, a.path);
    if (!abs) return fail(`"${a.path}" is outside the project root.`, `Read(${a.path})`);
    if (!existsSync(abs) || !statSync(abs).isFile()) return fail(`file "${a.path}" does not exist.`, `Read(${a.path})`);
    let content = readFileSync(abs, 'utf8');
    const n = lineCount(content);
    if (content.length > READ_MAX_CHARS) content = `${content.slice(0, READ_MAX_CHARS)}\n[… file shortened: ${content.length} characters in total …]`;
    return { output: content || '(empty file)', log: `read_file(${a.path}) → ${n} lines`, display: { title: `Read(${a.path})`, detail: [lines(n)] } };
  }

  if (call.name === 'write_file') {
    if (!a.path) return fail('missing parameter "path".', 'Write');
    const abs = insideRoot(cwd, a.path);
    if (!abs) return fail(`"${a.path}" is outside the project root.`, `Write(${a.path})`);
    let content = str(a.content);
    if (content && !content.endsWith('\n')) content += '\n';
    const existed = existsSync(abs);
    const before = existed ? readFileSync(abs, 'utf8') : null;
    const verdict = await approve('write', { path: a.path, content, before });
    if (verdict === 'stop') return { stop: true };
    if (verdict === 'no') return { refused: true, output: 'The user refused this change.', log: `write_file(${a.path}) → refused by the user`, display: { title: `Write(${a.path})`, detail: ['✗ refused'], error: true } };
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    const n = lineCount(content);
    return { output: `${existed ? 'Replaced' : 'Created'} ${a.path} (${lines(n)}).`, log: `write_file(${a.path}) → ${existed ? 'replaced' : 'created'}, ${n} lines`, display: { title: `Write(${a.path})`, detail: [`${lines(n)}${existed ? ' (replaced)' : ''}`] } };
  }

  if (call.name === 'edit_file') {
    if (!a.path) return fail('missing parameter "path".', 'Edit');
    const abs = insideRoot(cwd, a.path);
    if (!abs) return fail(`"${a.path}" is outside the project root.`, `Edit(${a.path})`);
    if (!existsSync(abs)) return fail(`file "${a.path}" does not exist (use write_file to create it).`, `Edit(${a.path})`);
    const before = readFileSync(abs, 'utf8');
    const oldText = str(a.old_text);
    const newText = str(a.new_text);
    if (!oldText) return fail('old_text is empty.', `Edit(${a.path})`);
    if (oldText === newText) return fail('new_text is identical to old_text, so this edit would change nothing. Decide what must actually change (read the last error output again), or move on.', `Edit(${a.path})`);
    let count = before.split(oldText).length - 1;
    let target = oldText;
    // Fin de ligne CRLF dans le fichier, LF dans l'appel : même texte.
    if (count === 0 && before.includes('\r\n')) {
      target = oldText.replace(/\r?\n/g, '\r\n');
      count = before.split(target).length - 1;
    }
    // Même lignes aux espaces de bord près (indentation, espaces finaux, lignes vides au bord) :
    // un seul emplacement possible → c'est lui.
    if (count === 0) {
      const loose = looseLineMatch(before, oldText);
      if (loose) { target = loose; count = 1; }
    }
    // Introuvable : le contenu actuel du fichier (s'il est court) part avec l'erreur — le 4B ne
    // relisait pas le fichier de lui-même et renvoyait le même old_text (banc, calc).
    if (count === 0) {
      const show = before.length <= 6000 ? ` Its current content is:\n${before}\n(end of ${a.path}) Copy the exact lines to replace from it, or rewrite the whole file with write_file.` : ' Read the file again with read_file and copy the exact text, or rewrite the whole file with write_file.';
      return fail(`old_text was not found in ${a.path}.${show}`, `Edit(${a.path})`);
    }
    if (count > 1) return fail(`old_text appears ${count} times in ${a.path}: include more surrounding lines so it is unique.`, `Edit(${a.path})`);
    const after = before.replace(target, () => newText);
    const verdict = await approve('edit', { path: a.path, oldText, newText });
    if (verdict === 'stop') return { stop: true };
    if (verdict === 'no') return { refused: true, output: 'The user refused this change.', log: `edit_file(${a.path}) → refused by the user`, display: { title: `Edit(${a.path})`, detail: ['✗ refused'], error: true } };
    writeFileSync(abs, after);
    return { output: `Edited ${a.path}.`, log: `edit_file(${a.path}) → done`, display: { title: `Edit(${a.path})`, detail: [`-${lineCount(oldText)} +${lineCount(newText)} lines`] } };
  }

  // run_command
  const command = str(a.command).trim();
  if (!command) return fail('missing parameter "command".', 'Bash');
  if (BLOCKED_COMMANDS.some((re) => re.test(command))) {
    return { output: 'Blocked: Brimkern never runs this kind of command (it could act outside the project). Do it another way.', log: `run_command(${command}) → blocked`, display: { title: `Bash(${command})`, detail: ['✗ blocked by Brimkern'], error: true } };
  }
  const verdict = await approve('run', { command });
  if (verdict === 'stop') return { stop: true };
  if (verdict === 'no') return { refused: true, output: 'The user refused to run this command.', log: `run_command(${command}) → refused by the user`, display: { title: `Bash(${command})`, detail: ['✗ refused'], error: true } };
  const r = await runShell(command, cwd, signal);
  const body = shorten(r.out).trim();
  const head = r.timedOut ? `Stopped after ${CMD_TIMEOUT_MS / 1000} seconds (timeout). A command must finish on its own.` : `Exit code: ${r.code}`;
  const lastLine = body.split('\n').filter((l) => l.trim()).pop() || '';
  return {
    output: `${head}\n${body || '(no output)'}`,
    log: `run_command(${command}) → ${r.timedOut ? 'timeout' : `exit ${r.code}`}${lastLine ? `, last line: ${JSON.stringify(lastLine.slice(0, 120))}` : ''}`,
    display: { title: `Bash(${command})`, detail: [r.timedOut ? `✗ timeout (${CMD_TIMEOUT_MS / 1000} s)` : `exit ${r.code}${lastLine ? ` · ${lastLine.slice(0, 100)}` : ''}`], error: r.timedOut || r.code !== 0, tail: r.code !== 0 || r.timedOut ? body.split('\n').slice(-8) : [] },
  };
}

// ── La boucle ─────────────────────────────────────────────────────────────────────────

function taskMessage(task, cwd, earlier, log) {
  const files = projectFiles(cwd);
  const list = files.length
    ? `Files in the project${files.length > SNAPSHOT_MAX ? ` (first ${SNAPSHOT_MAX})` : ''}:\n${files.slice(0, SNAPSHOT_MAX).map((f) => `- ${f}`).join('\n')}`
    : 'The project folder is empty.';
  const parts = [task.trim(), '', '<context>', `Project root: ${cwd}`, list];
  if (earlier.length) parts.push('', 'Earlier requests in this session (already done):', ...earlier.map((e) => `- ${e}`));
  if (log.length) parts.push('', 'Steps already done for this request, oldest first:', ...log.map((l) => `- ${l}`));
  parts.push('</context>');
  return parts.join('\n');
}

// Coupe la sortie à une réponse d'outil INVENTÉE par le modèle (il imite la suite du dialogue).
const HALLUCINATION = ['<tool_response>', '<|im_start|>', '<|im_end|>'];
function cutHallucination(text) {
  let cut = -1;
  for (const m of HALLUCINATION) {
    const i = text.indexOf(m);
    if (i !== -1 && (cut === -1 || i < cut)) cut = i;
  }
  return cut === -1 ? null : text.slice(0, cut);
}

// « I'll update test_calc.py and run the tests again. » puis plus rien : le 4B annonce l'action
// suivante et s'arrête sans l'appeler (banc, calc, 2026-12-14). Regardé sur la fin de la réponse
// seulement : un résumé final qui dit « To run it: python3 wc.py » ne déclenche rien.
const INTENT_RE = /\b(?:I'll|I will|I'm going to|I am going to|let me|let's|now,? i(?:'ll| will)|next,? i(?:'ll| will)|je vais|laissez-moi|corrigeons|lançons|mettons)\b[^.\n]{0,80}\b(?:update|fix|run|create|write|modify|change|add|edit|correct|rewrite|re-?run|test|try|install|make|implement|corriger|lancer|créer|écrire|modifier|ajouter|relancer|mettre)/i;
export function announcesAction(answer) {
  return INTENT_RE.test(String(answer || '').slice(-400));
}
const NUDGE_MAX = { code: 1, failed: 1, intent: 3, untested: 1 };

// Un appel d'exemple, au format du modèle, pour les relances : dire « appelle write_file » ne
// suffisait pas au 4B qui avait commencé en prose (banc, csv : 5 réponses sans un seul appel).
export function callExample(format, name, args) {
  if (format === 'xml') {
    const params = Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>`).join('\n');
    return `<tool_call>\n<function=${name}>\n${params}\n</function>\n</tool_call>`;
  }
  return `<tool_call>\n${JSON.stringify({ name, arguments: args })}\n</tool_call>`;
}
const FILE_RE = /[`'"]?([\w./-]+\.(?:py|js|mjs|ts|html|css|json|md|txt|sh|csv))\b/;

// Sortie qui tourne en boucle : un petit modèle peut répéter une ligne jusqu'au plafond de tokens
// — des minutes perdues. Même bloc de 8 à 160 caractères répété en fin de texte (au moins 5 fois et
// 160 caractères), ou lignes qui se répètent / grandissent d'un caractère (looksDegenerateLines).
// Zéro déclenchement sur les 11 745 fenêtres de 3 000 caractères du code du dépôt (2026-12-14) ;
// la première version, sans le seuil de caractères distincts, coupait « // ── Titre ──────── ».
export function looksDegenerate(text, minReps = 5) {
  const tail = text.slice(-1600);
  for (let p = 8; p <= 160; p++) {
    // Au moins 160 caractères de répétition, et un motif d'au moins 4 caractères distincts : une
    // ligne de séparation « ──────── » ou un tableau « 0.0, 0.0, … » n'est pas une boucle.
    const reps = Math.max(minReps, Math.ceil(160 / p));
    if (tail.length < reps * p) break;
    const a = tail.slice(-p);
    if (new Set(a.replace(/\s/g, '')).size < 4) continue;
    let k = 1;
    while (k < reps && tail.slice(-(k + 1) * p, -k * p) === a) k++;
    if (k === reps) return true;
  }
  return looksDegenerateLines(text);
}

// Boucle « qui grandit » : chaque ligne reprend la précédente avec un ou deux caractères de plus
// (banc, slugify : « expect(slugify('Hello-World-!-!-!-…')) » ×40, 117 à 234 s de génération par
// pas avant la coupe exacte). Lignes réelles ET « \n » échappés d'une chaîne JSON.
function looksDegenerateLines(text) {
  const lines = text.slice(-3000).split(/\n|\\n/).map((l) => l.trim()).filter((l) => l.length >= 12);
  lines.pop(); // la dernière ligne est en cours d'écriture
  if (lines.length < 8) return false;
  let same = 0;
  let grow = 0;
  for (let i = lines.length - 1; i > 0; i--) {
    const a = lines[i - 1];
    const b = lines[i];
    if (a === b) same++;
    else break;
  }
  if (same >= 6) return true;
  for (let i = lines.length - 1; i > 0; i--) {
    const a = lines[i - 1];
    const b = lines[i];
    const d = b.length - a.length;
    if (d < 1 || d > 4) break;
    let pre = 0;
    while (pre < a.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < a.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    if (pre + suf < a.length) break; // b n'est pas a + une insertion
    grow++;
  }
  return grow >= 8;
}

// BRIMKERN_AGENT_LOG=fichier.jsonl : une ligne par pas (prompt, durée, sortie brute, résultats).
function logStep(entry) {
  const f = process.env.BRIMKERN_AGENT_LOG;
  if (!f) return;
  try { appendFileSync(f, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); } catch { /* journal facultatif */ }
}

/**
 * Une tâche, jusqu'à la réponse finale.
 * engine : { ask(prompt, { onToken, signal, maxTokens }), setHistory(msgs) }
 * ui : { stepStart(step), stepToken(acc), stepEnd(parsed), toolStart(call), toolEnd(call, result), note(text) }
 * approve(kind, info) → 'yes' | 'no' | 'stop'
 * memory : { earlier: [] } — gardé d'une tâche à l'autre dans la même session.
 * echo : comment rejouer un tour à l'identique dans l'historique (réutilisation du cache KV) :
 *   keepSuffix — le suffixe (/no_think) reste dans le message rejoué (Qwen 3 le garde dans le texte) ;
 *   assistantPrefix — ce que le gabarit a mis AVANT la réponse générée (Qwen 3.5 : bloc de réflexion
 *   vide prérempli), à remettre devant la réponse rejouée.
 */
export async function runAgentTask({ engine, task, cwd = process.cwd(), approve, ui, signal, suffix = '', memory = { earlier: [] }, maxSteps = MAX_STEPS, maxTokens = STEP_MAX_TOKENS, echo = { keepSuffix: true, assistantPrefix: '' }, format = 'json' }) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const log = [];
  const rounds = [];
  const stats = { steps: 0, tokens: 0, genMs: 0, calls: 0, started: Date.now() };
  const sent = (content) => content + (echo.keepSuffix ? suffix : '');
  // Premier message FIGÉ pour la tâche (instantané des fichiers pris au départ) : il ne change qu'au
  // repli des anciens échanges.
  let first = taskMessage(task, cwd, memory.earlier, log);
  let lastSig = '';
  let sameCount = 0;
  const nudged = new Map(); // relances déjà envoyées, par motif (plafond NUDGE_MAX)
  let lastRunFailed = null;
  let wrote = false;
  let ran = false;
  let lastText = '';
  let sameText = 0;
  let degenerateSteps = 0;
  const changesSeen = new Map(); // réponse qui écrit un fichier → nombre de fois dans la tâche

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) return { status: 'aborted', stats };
    stats.steps = step;
    if (rounds.length > MAX_ROUNDS) {
      while (rounds.length > KEEP_ROUNDS) log.push(...rounds.shift().summary);
      first = taskMessage(task, cwd, memory.earlier, log);
    }
    let history;
    let prompt;
    if (!rounds.length) {
      history = [];
      prompt = first;
    } else {
      history = [{ role: 'user', content: sent(first) }];
      rounds.forEach((r, i) => {
        history.push({ role: 'assistant', content: r.assistant });
        if (i < rounds.length - 1) history.push({ role: 'user', content: sent(r.user) });
      });
      prompt = rounds[rounds.length - 1].user;
    }
    await engine.setHistory(history);

    // Génération du pas, arrêtée net sur une réponse d'outil inventée ou une boucle.
    const stepCtl = new AbortController();
    const onAbort = () => stepCtl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let acc = '';
    let cutText = null;
    let degenerate = false;
    ui.stepStart?.(step);
    const t0 = Date.now();
    let res;
    try {
      res = await engine.ask(prompt + suffix, {
        signal: stepCtl.signal,
        maxTokens,
        onToken: (d) => {
          acc += d;
          stats.tokens++;
          if (cutText === null) {
            const c = cutHallucination(acc);
            if (c !== null) { cutText = c; stepCtl.abort(); return; }
            if (acc.length > 600 && stats.tokens % 16 === 0 && looksDegenerate(acc)) { degenerate = true; cutText = acc; stepCtl.abort(); return; }
          }
          ui.stepToken?.(acc);
        },
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    stats.genMs += Date.now() - t0;
    if (signal?.aborted) return { status: 'aborted', stats };
    const text = cutText ?? (res?.text || acc);
    const parsed = parseToolCalls(text);
    if (degenerate) parsed.items.push({ error: 'your reply started repeating the same text over and over, so it was stopped. Make one short step at a time.' });
    ui.stepEnd?.(parsed);
    logStep({ step, promptChars: prompt.length + history.reduce((n, m) => n + m.content.length, 0), genMs: Date.now() - t0, firstTokenMs: res?.firstTokenMs ?? null, degenerate, text, calls: parsed.calls.map((c) => c.name), errors: parsed.items.filter((x) => x.error).map((x) => x.error) });
    // Sortie en boucle : rejouée tronquée (le modèle qui relit sa boucle la reprend) ; deux fois
    // dans la même tâche, on s'arrête.
    if (degenerate && ++degenerateSteps >= 2) {
      ui.note?.('the model went into a loop twice', 'stuck:loop');
      return { status: 'stuck', stats };
    }
    const assistant = (echo.assistantPrefix || '') + (degenerate ? `${text.slice(0, 1200)}…` : text);
    // Réponse identique à la précédente : en glouton, le même contexte redonne la même sortie —
    // le banc a vu 27 fois le même appel illisible, jusqu'au délai. Une note à la 2e, arrêt à la 3e.
    const norm = stripThinking(text).trim();
    sameText = norm && norm === lastText ? sameText + 1 : 0;
    lastText = norm;
    if (sameText >= 2) {
      ui.note?.('the model keeps repeating the same reply', 'stuck:same');
      return { status: 'stuck', stats };
    }
    if (sameText === 1) parsed.items.push({ error: 'this reply is exactly the same as your previous one, which already failed. Do NOT repeat it: change your approach (for example write the file with write_file instead of edit_file, or split it in smaller parts).' });
    // Cycle à deux temps : la MÊME modification, puis le même test en échec, puis la même
    // modification… (banc, roman et slugify jusqu'au délai de 12 min). Les relances « run » se
    // répètent légitimement ; une écriture identique, elle, ne change rien la troisième fois.
    if (norm && parsed.calls.some((c) => c.name === 'write_file' || c.name === 'edit_file')) {
      const n = (changesSeen.get(norm) || 0) + 1;
      changesSeen.set(norm, n);
      if (n >= 3) {
        ui.note?.('the model keeps making the same change', 'stuck:change');
        return { status: 'stuck', stats };
      }
      if (n === 2) parsed.items.push({ error: 'you already made exactly this change earlier in this task, and it did not fix the problem. Read the error output again and try a different change.' });
    }

    if (!parsed.items.length) {
      const answer = parsed.prose || stripThinking(text).trim();
      // Relances, chacune au plus une fois par tâche : une « réponse finale » qui montre du code sans
      // rien appeler n'a rien écrit (vu au banc : le 4B recopiait son fichier dans le texte) ; une
      // dernière commande en échec n'est pas un projet fini ; des fichiers jamais lancés non plus
      // (vu au banc : wc.py comptait 0 caractère et le modèle a conclu sans l'avoir exécuté).
      const shownCode = /```[\w-]*\n[\s\S]*?\n[\s\S]*?```/.test(answer) && !wrote;
      const reasons = [
        ['code', shownCode, `Your reply shows code but calls no function, so nothing was written to disk. To create a file, reply with a call like this one (complete content, nothing else around it):\n${callExample(format, 'write_file', { path: answer.match(FILE_RE)?.[1] || 'main.py', content: '...the complete file...' })}\nIf the task is really complete, reply with a short summary without code.`],
        ['failed', !!lastRunFailed, `The last command failed (${lastRunFailed}). Fix the problem and run it again before finishing, or explain why it cannot be fixed.`],
        ['intent', announcesAction(answer), `You said what you will do next but called no function, so nothing happened. Call the function now, in this exact format, for example:\n${/\b(run|test|execute|lancer|relancer)\b/i.test(answer.slice(-400)) ? callExample(format, 'run_command', { command: `${python} ${answer.match(FILE_RE)?.[1] || 'main.py'}` }) : callExample(format, 'write_file', { path: answer.match(FILE_RE)?.[1] || 'main.py', content: '...the complete file...' })}\nIf the task is really complete, reply with a short summary instead.`],
        ['untested', wrote && !ran, 'You wrote files but never ran anything. Run the program or its tests with run_command (with a small example input if it needs one) and check the output before finishing. If there is really nothing to run, reply with your summary again.'],
      ];
      const hit = step < maxSteps ? reasons.find(([id, cond]) => cond && (nudged.get(id) || 0) < (NUDGE_MAX[id] ?? 1)) : null;
      if (hit) {
        nudged.set(hit[0], (nudged.get(hit[0]) || 0) + 1);
        ui.note?.(hit[2].split('.')[0], `nudge:${hit[0]}`);
        rounds.push({ assistant, user: `<tool_response>\nNote: ${hit[2]}\n</tool_response>`, summary: [`(reminder sent: ${hit[0]})`] });
        continue;
      }
      memory.earlier.push(`${task.trim().split('\n')[0].slice(0, 160)} → ${answer.split('\n').find((l) => l.trim())?.slice(0, 160) || 'done'}`);
      if (memory.earlier.length > 5) memory.earlier.shift();
      ui.final?.(answer);
      return { status: 'done', answer, stats };
    }

    const outputs = [];
    const summary = [];
    for (const item of parsed.items) {
      if (signal?.aborted) return { status: 'aborted', stats };
      if (item.error) {
        outputs.push(`Error: ${item.error}`);
        summary.push(`(invalid call: ${item.error.slice(0, 100)})`);
        ui.note?.(item.error);
        continue;
      }
      const call = item.call;
      stats.calls++;
      ui.toolStart?.(call);
      const r = await executeTool(call, { cwd, approve, signal });
      if (r.stop) return { status: 'stopped', stats };
      if (call.name === 'run_command' && !r.output.startsWith('Blocked:')) { ran = true; lastRunFailed = r.display?.error ? (r.display.detail?.[0] || 'error') : null; }
      if ((call.name === 'write_file' || call.name === 'edit_file') && !r.display?.error) wrote = true;
      // Même appel, même résultat, trois fois de suite : le modèle tourne en rond.
      const sig = `${call.name}:${JSON.stringify(call.args)}:${r.output.slice(0, 200)}`;
      sameCount = sig === lastSig ? sameCount + 1 : 0;
      lastSig = sig;
      const out = sameCount >= 2 ? `${r.output}\nNote: you already made this exact call ${sameCount + 1} times with the same result. Do something different, or finish with a reply without function calls.` : r.output;
      outputs.push(out);
      summary.push(r.log);
      ui.toolEnd?.(call, r);
      // Un refus rend la main (comme un agent de code) : l'utilisateur dit quoi faire à la place, et
      // sa prochaine demande voit celle-ci dans « earlier ». Le modèle, lui, reproposait l'action.
      if (r.refused) {
        memory.earlier.push(`${task.trim().split('\n')[0].slice(0, 160)} → paused: ${r.log}`);
        if (memory.earlier.length > 5) memory.earlier.shift();
        return { status: 'refused', stats };
      }
    }
    const user = outputs.map((o) => `<tool_response>\n${o}\n</tool_response>`).join('\n');
    logStep({ step, results: outputs.map((o) => o.slice(0, 600)) });
    rounds.push({ assistant, user, summary });
  }
  ui.note?.(`stopped after ${maxSteps} steps`);
  return { status: 'max-steps', stats };
}
