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
export const KEEP_ROUNDS = 3;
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
export function toolFormatFor(modelKey, preset) {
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

function parseJsonCall(body) {
  const src = body.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  let obj = null;
  for (const attempt of [src, repairJson(src)]) {
    try { obj = JSON.parse(attempt); break; } catch { /* essai suivant */ }
  }
  if (!obj || typeof obj !== 'object') return { error: 'the function call is not valid JSON' };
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

// → { prose, calls: [{ name, args }], errors: [string], truncated }
export function parseToolCalls(raw) {
  const text = stripThinking(raw);
  const start = firstMarker(text);
  const prose = (start === -1 ? text : text.slice(0, start)).trim();
  const calls = [];
  const errors = [];
  let truncated = false;
  if (start === -1) return { prose, calls, errors, truncated };
  let rest = text.slice(start);
  while (rest.length) {
    const i = firstMarker(rest);
    if (i === -1) break;
    rest = rest.slice(i);
    if (rest.startsWith('<tool_call>')) {
      const end = rest.indexOf('</tool_call>');
      const body = end === -1 ? rest.slice('<tool_call>'.length) : rest.slice('<tool_call>'.length, end);
      if (end === -1) truncated = true;
      const fn = body.match(/<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/);
      const r = fn ? parseXmlFunction(fn[1], fn[2]) : parseJsonCall(body);
      if (fn && !/<\/function>/.test(body)) truncated = true;
      if (r.call) calls.push(r.call); else if (!truncated) errors.push(r.error);
      rest = end === -1 ? '' : rest.slice(end + '</tool_call>'.length);
    } else {
      // <function=…> sans l'enveloppe <tool_call> : accepté tel quel.
      const m = rest.match(/^<function=([\w.-]+)>([\s\S]*?)(<\/function>|$)/);
      if (!m) break;
      if (!m[3]) truncated = true;
      const r = parseXmlFunction(m[1], m[2]);
      if (r.call && m[3]) calls.push(r.call); else if (!truncated) errors.push(r.error);
      rest = rest.slice(m[0].length);
    }
  }
  if (truncated) {
    errors.push('your reply was cut off before the function call was complete (too long). Write long files in several steps: write_file with a first part, then edit_file to add the rest.');
  }
  return { prose, calls, errors, truncated };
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
    let count = before.split(oldText).length - 1;
    let target = oldText;
    // Fin de ligne CRLF dans le fichier, LF dans l'appel : même texte.
    if (count === 0 && before.includes('\r\n')) {
      target = oldText.replace(/\r?\n/g, '\r\n');
      count = before.split(target).length - 1;
    }
    if (count === 0) return fail(`old_text was not found in ${a.path}. Read the file again and copy the exact text.`, `Edit(${a.path})`);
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

// Sortie qui tourne en boucle (le même bloc de 8 à 160 caractères CINQ fois de suite en fin de
// texte) : un petit modèle peut répéter une ligne jusqu'au plafond de tokens — des minutes perdues.
// Cinq et pas trois : trois lignes identiques se voient dans du code légitime (séparateurs, asserts).
export function looksDegenerate(text, reps = 5) {
  const tail = text.slice(-800);
  for (let p = 8; p <= 160; p++) {
    if (tail.length < reps * p) break;
    const a = tail.slice(-p);
    if (a.trim().length < 4) continue;
    let k = 1;
    while (k < reps && tail.slice(-(k + 1) * p, -k * p) === a) k++;
    if (k === reps) return true;
  }
  return false;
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
 * ui : { stepStart(), stepToken(acc), stepEnd(parsed), toolStart(call), toolEnd(call, result), final(text), note(text) }
 * approve(kind, info) → 'yes' | 'no' | 'stop'
 * memory : { earlier: [] } — gardé d'une tâche à l'autre dans la même session.
 */
export async function runAgentTask({ engine, task, cwd = process.cwd(), approve, ui, signal, suffix = '', memory = { earlier: [] }, maxSteps = MAX_STEPS, maxTokens = STEP_MAX_TOKENS }) {
  const log = [];
  const rounds = [];
  const stats = { steps: 0, tokens: 0, genMs: 0, calls: 0, started: Date.now() };
  let lastSig = '';
  let sameCount = 0;

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) return { status: 'aborted', stats };
    stats.steps = step;
    const first = taskMessage(task, cwd, memory.earlier, log);
    let history;
    let prompt;
    if (!rounds.length) {
      history = [];
      prompt = first;
    } else {
      history = [{ role: 'user', content: first }];
      rounds.forEach((r, i) => {
        history.push({ role: 'assistant', content: r.assistant });
        if (i < rounds.length - 1) history.push({ role: 'user', content: r.user });
      });
      prompt = rounds[rounds.length - 1].user;
    }
    await engine.setHistory(history);

    // Génération du pas, avec arrêt anticipé sur une réponse d'outil inventée.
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
    if (degenerate) parsed.errors.push('your reply started repeating the same text over and over, so it was stopped. Make one short step at a time.');
    ui.stepEnd?.(parsed);
    logStep({ step, promptChars: prompt.length + history.reduce((n, m) => n + m.content.length, 0), genMs: Date.now() - t0, firstTokenMs: res?.firstTokenMs ?? null, degenerate, text, calls: parsed.calls.map((c) => c.name), errors: parsed.errors });

    if (!parsed.calls.length && !parsed.errors.length) {
      const answer = parsed.prose || stripThinking(text).trim();
      memory.earlier.push(`${task.trim().split('\n')[0].slice(0, 160)} → ${answer.split('\n').find((l) => l.trim())?.slice(0, 160) || 'done'}`);
      if (memory.earlier.length > 5) memory.earlier.shift();
      ui.final?.(answer);
      return { status: 'done', answer, stats };
    }

    const outputs = [];
    const summary = [];
    for (const call of parsed.calls) {
      if (signal?.aborted) return { status: 'aborted', stats };
      stats.calls++;
      ui.toolStart?.(call);
      const r = await executeTool(call, { cwd, approve, signal });
      if (r.stop) return { status: 'stopped', stats };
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
    for (const e of parsed.errors) {
      outputs.push(`Error: ${e}`);
      summary.push(`(invalid call: ${e.slice(0, 100)})`);
      ui.note?.(e);
    }
    const user = outputs.map((o) => `<tool_response>\n${o}\n</tool_response>`).join('\n');
    logStep({ step, results: outputs.map((o) => o.slice(0, 600)) });
    rounds.push({ assistant: stripThinking(text).trim(), user, summary });
    while (rounds.length > KEEP_ROUNDS) log.push(...rounds.shift().summary);
  }
  ui.note?.(`stopped after ${maxSteps} steps`);
  return { status: 'max-steps', stats };
}
