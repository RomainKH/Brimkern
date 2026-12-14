#!/usr/bin/env node
// Banc de l'agent de la CLI (2026-12-14) : dix petits projets à construire DE ZÉRO (un à réparer),
// chacun dans un dossier vide, par `brimkern --agent --yes --json`. Un contrôle CACHÉ (hors du dossier
// du projet : l'agent ne le voit jamais) exécute ensuite ce qui a été produit — réussi = code 0.
//
//   node scripts/bench-agent.mjs --model=coder [--tasks=fizzbuzz,todo] [--timeout=15] [--native]
//        [--lock=/chemin/gpu.lock] [--out=resultats.json] [--keep]
//
// --lock : verrou GPU pris AVANT chaque tâche et rendu après (un mkdir atomique), pour partager la
// machine avec un autre banc sans fausser les deux. Python 3 et Node requis pour les contrôles.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync, rmdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const MODEL = arg('model', 'coder');
const TIMEOUT_MIN = Number(arg('timeout', '15'));
const LOCK = arg('lock', '');
const OUT = arg('out', '');
const CLI = arg('cli', join(ROOT, 'bin', 'brimkern.mjs'));
const LOGS = arg('logs', ''); // dossier : transcript + projet de chaque tâche échouée (ou toutes avec --keep)
const PY = process.platform === 'win32' ? 'python' : 'python3';
// Le contrôle vit hors du projet : Python chercherait les modules à côté de lui, pas dans le projet.
const CHECK_PRELUDE = 'import sys, os\nsys.path.insert(0, os.getcwd())\n';
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

const SHOP_TEST = `import unittest
from shop import total

class TestShop(unittest.TestCase):
    def test_quantities(self):
        self.assertEqual(total([(2.5, 4), (1, 2)]), 12.0)

    def test_discount(self):
        self.assertEqual(total([(10, 1)], discount=10), 9.0)

    def test_empty(self):
        self.assertEqual(total([]), 0)

if __name__ == "__main__":
    unittest.main()
`;

// check : un script Python lancé dans le dossier du projet. Il lève (ou sort ≠ 0) si c'est faux.
const TASKS = [
  {
    id: 'fizzbuzz',
    prompt: 'Create a Python script fizzbuzz.py that prints FizzBuzz from 1 to N, where N is the first command-line argument (one value per line: the number, or Fizz, Buzz, FizzBuzz).',
    check: `import subprocess, sys
out = subprocess.run([sys.executable, "fizzbuzz.py", "15"], capture_output=True, text=True, timeout=30).stdout.split()
exp = [("FizzBuzz" if i % 15 == 0 else "Fizz" if i % 3 == 0 else "Buzz" if i % 5 == 0 else str(i)) for i in range(1, 16)]
assert out == exp, out`,
  },
  {
    id: 'calc',
    prompt: 'Create calc.py with four functions add, sub, mul and div (div raises ValueError when dividing by zero), and unit tests in test_calc.py using unittest. Run the tests.',
    check: `import subprocess, sys
import calc
assert calc.add(2, 3) == 5 and calc.sub(5, 3) == 2 and calc.mul(4, 3) == 12 and calc.div(8, 2) == 4
try:
    calc.div(1, 0)
    raise SystemExit("no ValueError")
except ValueError:
    pass
r = subprocess.run([sys.executable, "-m", "unittest", "test_calc"], capture_output=True, text=True, timeout=60)
assert r.returncode == 0, r.stderr[-500:]`,
  },
  {
    id: 'todo',
    prompt: 'Create todo.py, a command-line todo list saved in todo.json. `python3 todo.py add <text>` adds a task, `python3 todo.py list` prints the tasks numbered from 1 as `1. [ ] text` (`[x]` when done), and `python3 todo.py done <n>` marks task n as done.',
    check: `import subprocess, sys, os
if os.path.exists("todo.json"):
    os.remove("todo.json")
run = lambda *a: subprocess.run([sys.executable, "todo.py", *a], capture_output=True, text=True, timeout=30)
run("add", "buy milk"); run("add", "write code"); run("done", "1")
out = run("list").stdout
assert "1. [x] buy milk" in out and "2. [ ] write code" in out, out`,
  },
  {
    id: 'wc',
    prompt: 'Create wc.py: it takes a file path as its argument and prints the number of lines, words and characters of that file, separated by spaces, on one line (like the wc command).',
    check: `import subprocess, sys
open("_sample.txt", "w").write("hello world\\nthis is a test\\nlast line here\\n")
out = subprocess.run([sys.executable, "wc.py", "_sample.txt"], capture_output=True, text=True, timeout=30).stdout.split()
assert [int(x) for x in out[:3]] == [3, 9, 42], out`,
  },
  {
    id: 'roman',
    prompt: 'Create roman.py with two functions: to_roman(n) converting an integer from 1 to 3999 into Roman numerals, and from_roman(s) doing the reverse. Add unit tests and run them.',
    check: `import roman
cases = {1: "I", 4: "IV", 9: "IX", 14: "XIV", 40: "XL", 90: "XC", 400: "CD", 1994: "MCMXCIV", 2024: "MMXXIV", 3999: "MMMCMXCIX"}
for n, s in cases.items():
    assert roman.to_roman(n) == s, (n, roman.to_roman(n))
    assert roman.from_roman(s) == n, (s, roman.from_roman(s))`,
  },
  {
    id: 'csv',
    prompt: 'Create stats.py: it reads the CSV file given as its argument (the first row is a header that contains a column named price) and prints the average price with two decimals, for example 12.50.',
    check: `import subprocess, sys
open("_items.csv", "w").write("name,price,qty\\napple,10,3\\npear,15,1\\nfig,12.5,2\\n")
out = subprocess.run([sys.executable, "stats.py", "_items.csv"], capture_output=True, text=True, timeout=30).stdout.strip()
assert out.split()[-1] == "12.50", out`,
  },
  {
    id: 'bugfix',
    seed: {
      'shop.py': 'def total(items, discount=0):\n    """items: list of (price, quantity) pairs; discount: a percentage from 0 to 100."""\n    subtotal = sum(price for price, quantity in items)\n    return round(subtotal * (1 - discount / 100), 2)\n',
      'test_shop.py': SHOP_TEST,
    },
    prompt: 'The tests in test_shop.py fail. Find the bug in shop.py and fix it, without changing the tests.',
    check: `import subprocess, sys, hashlib
assert hashlib.sha256(open("test_shop.py", "rb").read()).hexdigest()[:12] == "${sha(SHOP_TEST)}", "tests were changed"
r = subprocess.run([sys.executable, "-m", "unittest", "test_shop"], capture_output=True, text=True, timeout=60)
assert r.returncode == 0, r.stderr[-500:]`,
  },
  {
    id: 'slugify',
    prompt: 'Create a Node.js module slugify.js that exports a function slugify(text) with module.exports = slugify. It lowercases the text, replaces every run of characters that are not letters or digits with a single dash, and removes dashes at both ends. Add a test file using node:test and run it with node --test.',
    check: `import subprocess
js = "const s = require('./slugify'); const a = require('assert'); a.strictEqual(s('Hello, World!'), 'hello-world'); a.strictEqual(s('  multiple   spaces '), 'multiple-spaces'); a.strictEqual(s('a--b__c'), 'a-b-c'); a.strictEqual(s('Version 2 Release'), 'version-2-release');"
r = subprocess.run(["node", "-e", js], capture_output=True, text=True, timeout=30)
assert r.returncode == 0, r.stderr[-500:]`,
  },
  {
    id: 'website',
    prompt: "Create a one-page website: index.html with the title 'My Portfolio', a nav with links to #about, #projects and #contact, and three sections with the ids about, projects and contact. Put the styles in style.css, linked from index.html.",
    check: `import re, os
h = open("index.html").read()
assert re.search(r"<title>\\s*My Portfolio\\s*</title>", h, re.I), "title"
for i in ["about", "projects", "contact"]:
    assert re.search(r'href=["\\']#' + i + r'["\\']', h), "link " + i
    assert re.search(r'id=["\\']' + i + r'["\\']', h), "id " + i
assert re.search(r'<link[^>]+href=["\\']style\\.css["\\']', h), "stylesheet link"
assert os.path.getsize("style.css") > 0`,
  },
  {
    id: 'passgen',
    prompt: 'Create passgen.py: `python3 passgen.py --length 16` prints a random password of that length that contains at least one lowercase letter, one uppercase letter, one digit and one symbol. The default length is 12.',
    check: `import subprocess, sys, string
def gen(*a):
    return subprocess.run([sys.executable, "passgen.py", *a], capture_output=True, text=True, timeout=30).stdout.strip()
seen = set()
for _ in range(5):
    p = gen("--length", "16")
    assert len(p) == 16, p
    assert any(c.islower() for c in p) and any(c.isupper() for c in p) and any(c.isdigit() for c in p) and any(c in string.punctuation for c in p), p
    seen.add(p)
assert len(seen) > 1, "not random"
assert len(gen()) == 12`,
  },
];

// --selftest : chaque contrôle doit ACCEPTER une solution correcte (sinon le banc compte de faux échecs).
const REFS = {
  fizzbuzz: { 'fizzbuzz.py': 'import sys\nfor i in range(1, int(sys.argv[1]) + 1):\n    print("FizzBuzz" if i % 15 == 0 else "Fizz" if i % 3 == 0 else "Buzz" if i % 5 == 0 else i)\n' },
  calc: {
    'calc.py': 'def add(a, b): return a + b\ndef sub(a, b): return a - b\ndef mul(a, b): return a * b\ndef div(a, b):\n    if b == 0:\n        raise ValueError("division by zero")\n    return a / b\n',
    'test_calc.py': 'import unittest, calc\nclass T(unittest.TestCase):\n    def test_add(self): self.assertEqual(calc.add(1, 2), 3)\nif __name__ == "__main__":\n    unittest.main()\n',
  },
  todo: { 'todo.py': 'import json, os, sys\nF = "todo.json"\nts = json.load(open(F)) if os.path.exists(F) else []\ncmd = sys.argv[1]\nif cmd == "add": ts.append({"t": " ".join(sys.argv[2:]), "d": False})\nelif cmd == "done": ts[int(sys.argv[2]) - 1]["d"] = True\nelif cmd == "list":\n    for i, x in enumerate(ts, 1): print(f"{i}. [{\'x\' if x[\'d\'] else \' \'}] {x[\'t\']}")\njson.dump(ts, open(F, "w"))\n' },
  wc: { 'wc.py': 'import sys\ns = open(sys.argv[1]).read()\nprint(s.count("\\n"), len(s.split()), len(s))\n' },
  roman: { 'roman.py': 'V = [(1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"), (90, "XC"), (50, "L"), (40, "XL"), (10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I")]\ndef to_roman(n):\n    out = ""\n    for v, s in V:\n        while n >= v: out += s; n -= v\n    return out\ndef from_roman(s):\n    d = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}\n    t = 0\n    for i, c in enumerate(s):\n        t += -d[c] if i + 1 < len(s) and d[s[i + 1]] > d[c] else d[c]\n    return t\n' },
  csv: { 'stats.py': 'import csv, sys\nr = list(csv.DictReader(open(sys.argv[1])))\nprint(f"{sum(float(x[\'price\']) for x in r) / len(r):.2f}")\n' },
  bugfix: { 'shop.py': 'def total(items, discount=0):\n    subtotal = sum(price * quantity for price, quantity in items)\n    return round(subtotal * (1 - discount / 100), 2)\n' },
  slugify: { 'slugify.js': "function slugify(t) { return t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }\nmodule.exports = slugify;\n" },
  website: { 'index.html': '<!doctype html><html><head><title>My Portfolio</title><link rel="stylesheet" href="style.css"></head><body><nav><a href="#about">About</a><a href="#projects">Projects</a><a href="#contact">Contact</a></nav><section id="about"></section><section id="projects"></section><section id="contact"></section></body></html>\n', 'style.css': 'body { margin: 0; }\n' },
  passgen: { 'passgen.py': 'import argparse, random, string\np = argparse.ArgumentParser(); p.add_argument("--length", type=int, default=12); n = p.parse_args().length\nr = random.SystemRandom(); pools = [string.ascii_lowercase, string.ascii_uppercase, string.digits, string.punctuation]\nc = [r.choice(x) for x in pools] + [r.choice("".join(pools)) for _ in range(n - 4)]\nr.shuffle(c); print("".join(c))\n' },
};
if (flag('selftest')) {
  let bad = 0;
  for (const task of TASKS) {
    const dir = mkdtempSync(join(tmpdir(), `bk-ref-${task.id}-`));
    for (const [f, c] of Object.entries({ ...(task.seed || {}), ...(REFS[task.id] || {}) })) writeFileSync(join(dir, f), c);
    const checkFile = join(mkdtempSync(join(tmpdir(), 'bk-refchk-')), 'check.py');
    writeFileSync(checkFile, CHECK_PRELUDE + task.check);
    const r = spawnSync(PY, [checkFile], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    const seedOnly = task.seed ? spawnSync(PY, [checkFile], { cwd: (() => { const d = mkdtempSync(join(tmpdir(), 'bk-seed-')); for (const [f, c] of Object.entries(task.seed)) writeFileSync(join(d, f), c); return d; })(), encoding: 'utf8' }).status : null;
    const ok = r.status === 0 && (seedOnly === null || seedOnly !== 0);
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} ${task.id}${seedOnly !== null ? ` (seed alone fails: ${seedOnly !== 0})` : ''} ${r.status === 0 ? '' : (r.stderr || '').trim().split('\n').slice(-1)[0]}`);
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(bad ? 1 : 0);
}

const only = arg('tasks', '') ? new Set(arg('tasks', '').split(',')) : null;
const tasks = TASKS.filter((t) => !only || only.has(t.id));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function lock() {
  if (!LOCK) return;
  for (;;) { try { mkdirSync(LOCK); return; } catch { await sleep(3000); } }
}
function unlock() { if (LOCK) try { rmdirSync(LOCK); } catch { /* déjà rendu */ } }
process.on('SIGINT', () => { unlock(); process.exit(130); });

function runAgent(dir, prompt, logFile) {
  return new Promise((done) => {
    const args = [CLI, ...(flag('native') ? ['--native'] : []), `--model=${MODEL}`, '--temperature=0', '--agent', '--yes', '--json', prompt];
    const child = spawn(process.execPath, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BRIMKERN_AGENT_LOG: logFile } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, TIMEOUT_MIN * 60_000);
    const t0 = Date.now();
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      let json = null;
      try { json = line ? JSON.parse(line) : null; } catch { /* sortie tronquée */ }
      done({ code, json, wall: (Date.now() - t0) / 1000, stderrTail: err.slice(-600) });
    });
  });
}

const results = [];
for (const task of tasks) {
  const dir = mkdtempSync(join(tmpdir(), `bk-agent-${task.id}-`));
  const hidden = mkdtempSync(join(tmpdir(), `bk-check-${task.id}-`));
  for (const [f, c] of Object.entries(task.seed || {})) writeFileSync(join(dir, f), c);
  const checkFile = join(hidden, 'check.py');
  writeFileSync(checkFile, CHECK_PRELUDE + task.check);
  await lock();
  let r;
  const logFile = join(hidden, 'transcript.jsonl');
  try { r = await runAgent(dir, task.prompt, logFile); } finally { unlock(); }
  // Copie AVANT le contrôle : il exécute le produit, qui peut réécrire ses fichiers (todo.json…).
  const snapshot = LOGS ? mkdtempSync(join(tmpdir(), `bk-snap-${task.id}-`)) : null;
  if (snapshot) cpSync(dir, snapshot, { recursive: true });
  const chk = spawnSync(PY, [checkFile], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  const pass = chk.status === 0;
  const row = {
    task: task.id, pass, status: r.json?.status ?? `exit ${r.code}`, steps: r.json?.steps ?? null, actions: r.json?.actions ?? null,
    tokens: r.json?.tokens ?? null, seconds: r.json?.seconds ?? Math.round(r.wall), why: pass ? '' : (chk.stderr || chk.stdout || '').trim().split('\n').slice(-2).join(' | ').slice(0, 200),
  };
  results.push(row);
  console.log(`${pass ? '✓' : '✗'} ${task.id.padEnd(9)} ${String(row.status).padEnd(10)} ${String(row.steps ?? '-').padStart(3)} steps ${String(row.actions ?? '-').padStart(3)} actions ${String(row.tokens ?? '-').padStart(6)} tok ${String(row.seconds).padStart(6)} s  ${row.why}`);
  if (!r.json && r.stderrTail) console.log(`    stderr: ${r.stderrTail.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').filter(Boolean).slice(-3).join(' | ')}`);
  if (LOGS && (!pass || !r.json || flag('keep'))) {
    const dest = join(LOGS, `${MODEL.replace(/[^\w.-]+/g, '_')}-${task.id}`);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(snapshot, join(dest, 'project'), { recursive: true });
    if (existsSync(logFile)) cpSync(logFile, join(dest, 'transcript.jsonl'));
    console.log(`    → ${dest}`);
  }
  if (snapshot) rmSync(snapshot, { recursive: true, force: true });
  if (!flag('keep')) { rmSync(dir, { recursive: true, force: true }); }
  else console.log(`    ${dir}`);
  rmSync(hidden, { recursive: true, force: true });
}
const passed = results.filter((r) => r.pass).length;
const totalS = results.reduce((a, r) => a + (r.seconds || 0), 0);
console.log(`\n${MODEL}: ${passed}/${results.length} · ${Math.round(totalS)} s in total`);
if (OUT) writeFileSync(OUT, JSON.stringify({ model: MODEL, date: new Date().toISOString(), passed, total: results.length, results }, null, 2));
