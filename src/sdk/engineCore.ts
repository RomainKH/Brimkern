// Le MOTEUR du SDK, sans aucun DOM — et c'est tout l'intérêt : ce fichier est le seul que charge le
// Web Worker (cf. ./engineWorker.ts). Il vivait dans index.ts, mélangé au widget ; l'en sortir est
// ce qui rend l'inférence déportable hors du thread principal.
//
// Rien ici ne touche `window`, `document` ni le DOM. Vérifié aussi côté moteur : src/lib/webgpu/**
// et src/lib/brik/** n'utilisent que `caches` et `location.search` (tous deux disponibles dans un
// worker) — le moteur était donc DÉJÀ compatible worker, ce qui manquait n'était qu'une frontière.

import { WebGpuEngine } from '../lib/webgpu/kernels';
import { urlFlag } from '../lib/webgpu/urlFlags';
import { formatProfile } from '../lib/webgpu/gpuProfile';
import { Lfm2Model } from '../lib/webgpu/lfm2Model';
import { RwkvModel } from '../lib/webgpu/rwkvModel';
import { CustomWebModel, type TensorSource } from '../lib/webgpu/model';
import { Gemma4Model } from '../lib/webgpu/gemma4Model';
import { SparkModel } from '../lib/webgpu/sparkModel';
import { K2hModel } from '../lib/webgpu/k2hModel';
import { Qwen35Model } from '../lib/webgpu/qwen35Model';
import { Lfm3Model } from '../lib/webgpu/lfm3Model';
import { dsparkDrafterUrl, loadDspark } from '../lib/webgpu/dsparkAttach';
import type { DsparkSpec, SpecRow } from '../lib/webgpu/dsparkSpec';
import { gemma4TokenizerFromGguf } from '../lib/gemma4Tokenizer';
import { loadBrikStream, loadGgufStream, prefetchBrik, prefetchGguf, fetchFullCached, fetchRange } from '../lib/webgpu/source';
import { spanRawTensor } from '../lib/webgpu/layerSpans';
import { formatPrompt, declaredStopIds, TURN_MARKERS, sansReflexion, masquerReflexion, finDirecteSurThink } from '../lib/chatFormat';
import { BpeTokenizer } from '../lib/bpeTokenizer';
import { tokenizerFromGguf } from '../lib/ggufTokenizer';
import { sampleFromTopK } from '../lib/webgpu/sampling';
import { parseGguf, type Manifest } from '../lib/webgpu/ggufParser';
import { isValidTokenizerId } from '../lib/brik/format';
import type { ArchType } from '../lib/presets';
import { ggufArchFamilyFor, SDK_DEFAULT_BRIK_URL } from '../lib/modelCatalog';

// Dédit de prompt selon l'architecture
function inferArchType(manifest: { arch?: string; metadata?: Record<string, unknown>; tensors?: Record<string, any>; config?: any }): ArchType {
  const arch = manifest.arch || '';
  if (arch === 'lfm3') return 'lfm3'; // graphe propre (lfm3Model.ts), pas le moteur LFM2
  if (arch === 'lfm2' || manifest.config?.lfm2) return 'lfm2';
  if (arch === 'rwkv7' || manifest.config?.rwkv) return 'rwkv7';
  if (arch === 'qwen2' || arch.includes('qwen2')) return 'qwen';
  // qwen35 AVANT la règle qwen3 (« qwen35 ».includes(« qwen3 ») l'avalait, d'où le chemin transformer).
  if (arch === 'qwen35' || arch === 'qwen3_5' || arch === 'qwen35moe') return 'qwen35'; // qwen35moe : même graphe, FFN à experts
  if (arch === 'qwen3' || arch.includes('qwen3')) return 'qwen3';
  if (arch === 'smollm3' || arch.includes('smollm')) return 'smollm3';
  if (arch === 'mistral3' || arch.includes('mistral')) return 'mistral3';
  if (arch === 'gemma4') return 'gemma4';
  if (arch === 'spark2_5') return 'spark';
  if (arch === 'k2-horizon') return 'k2h';
  if (arch === 'gemma3') return 'gemma3';
  if (arch === 'gemma' || arch === 'gemma2') return 'gemma';
  if (arch === 'deepseek') return 'deepseek';
  if (arch === 'llama') {
    // MiniCPM5 : GGUF « llama » (mêmes tenseurs, lignes Q/K permutées comme llama) mais gabarit
    // ChatML — le gabarit llama2/llama3 choisi à la taille du vocab lui donnait des tours faux.
    const tpl = manifest.metadata?.['tokenizer.chat_template'];
    if (typeof tpl === 'string' && tpl.includes('<|im_start|>')) return 'minicpm';
    const emb = manifest.tensors?.['token_embd.weight'];
    const d = manifest.config?.d;
    const vocab = emb && d ? emb.nElems / d : null;
    return vocab && vocab < 100000 ? 'llama2' : 'llama3';
  }
  return 'qwen';
}

// Réutilisation du préfixe KV entre générations (cf. TransformerWebModel.planKvReuse).
const KV_REUSE_ON = urlFlag('kvreuse') !== '0';
let kvSessionSeq = 0;

// ── Modèle Transformer WebGPU (Qwen 2.5, Qwen Coder, Llama, Gemma, etc.) ─────────
export class TransformerWebModel {
  readonly arch: ArchType;
  private stops: Set<number>;

  constructor(
    private engine: WebGpuEngine,
    private model: CustomWebModel,
    private tok: { encode(s: string): number[]; decode(ids: number[]): string },
    arch: ArchType,
    stops?: number[],
    // Drafter DSpark de ce modèle (dsparkAttach.ts), ou null. Monté seulement sur demande : option
    // `speculative` de la session, du widget ou de preload() — 176 Mo de plus à télécharger.
    private drafterUrl: string | null = null,
  ) {
    this.arch = arch;
    this.stops = new Set(stops || []);
  }

  private dsparkLoad: Promise<DsparkSpec | null> | null = null;
  dspark: DsparkSpec | null = null;

  // ── Réutilisation du cache KV entre deux générations (2026-12-13) ──────────────────────────
  // Même règle que le chat du site (src/app/chatTurn.ts, planKvReuse) : au tour N, le prompt =
  // tours précédents (déjà en cache) + nouveau tour, et seul ce qui suit le PRÉFIXE COMMUN est
  // prérempli. Sans elle, chaque tour repartait de zéro : la CLI payait 49 s puis 219 s de prefill
  // au 2e et au 3e message d'une session à fichiers (Qwen3 4B, M4). `fed` = les tokens écrits dans
  // le cache, dans l'ordre (prompt puis tokens décodés) ; ≥ 1 token reste à préremplir pour les
  // logits. État récurrent (Qwen 3.5) : il a absorbé TOUT `fed` et ne se rembobine pas — seule une
  // continuation exacte se reprend. `?kvreuse=0` coupe (le bras témoin), comme sur le site.
  private kvFed: { sid: string; fed: number[] } | null = null;

  private planKvReuse(promptTokens: number[]): { sid: string; pastLen: number; fed: number[] } {
    const prev = this.kvFed;
    this.kvFed = null;
    if (KV_REUSE_ON && prev && prev.fed.length > 0 && this.model.kvLiveSession() === prev.sid) {
      const nMax = Math.min(prev.fed.length, promptTokens.length - 1);
      let L = 0;
      while (L < nMax && prev.fed[L] === promptTokens[L]) L++;
      const rewindable = !(this.model as unknown as { recurrentState?: boolean }).recurrentState;
      if (L > 0 && (rewindable || L === prev.fed.length)) {
        const fed = prev.fed.slice(0, L);
        this.kvFed = { sid: prev.sid, fed };
        console.info(`[kv] préfixe réutilisé : ${L}/${promptTokens.length} tokens déjà en cache`);
        return { sid: prev.sid, pastLen: L, fed };
      }
    }
    // Un tour qui aurait dû reprendre le cache dit où son prompt s'écarte de ce qui a été lu.
    let why = '';
    if (KV_REUSE_ON && prev?.fed.length) {
      let L = 0;
      while (L < prev.fed.length && L < promptTokens.length && prev.fed[L] === promptTokens[L]) L++;
      const around = (t: number[]) => JSON.stringify(this.tok.decode(t.slice(Math.max(0, L - 6), L + 10)));
      why = ` — préfixe commun ${L}/${prev.fed.length}, lu ${around(prev.fed)} ≠ nouveau ${around(promptTokens)}`;
    }
    console.info(`[kv] prefill complet (${promptTokens.length} tokens)${KV_REUSE_ON ? '' : ' [?kvreuse=0]'}${why}`);
    this.model.reset();
    const sid = `sdk-gen-${++kvSessionSeq}`;
    const fed: number[] = [];
    this.kvFed = { sid, fed };
    return { sid, pastLen: 0, fed };
  }

  /** Monte le drafter DSpark (une seule fois par modèle chargé). null : ce modèle n'en a pas, le GPU
   *  l'a refusé (selfValidate, `?dspark=0`) ou le chargement a échoué — le décodage reste alors
   *  jeton par jeton, sans erreur. La progression du téléchargement repasse par la phase 'download'. */
  ensureDspark(onProgress?: (s: LoadPhase, p?: LoadProgress) => void): Promise<DsparkSpec | null> {
    const url = this.drafterUrl;
    if (!url || !this.engine.dsparkOk || !(this.model instanceof Lfm3Model)) return Promise.resolve(null);
    const target = this.model;
    this.dsparkLoad ??= (async () => {
      try {
        await prefetchGguf(url, (p) => {
          if (p.doneBytes < p.totalBytes) onProgress?.('download', { loaded: p.doneBytes, total: p.totalBytes });
        }).catch(() => { /* plages lues à la demande par loadDspark */ });
        const spec = await loadDspark(this.engine, target, url);
        if (target.unloaded) { spec.unload(); return null; }
        target.dspark = spec; // libéré avec le modèle (Lfm3Model.unload)
        this.dspark = spec;
        console.info('[brimkern] drafter DSpark prêt : décodage spéculatif actif');
        return spec;
      } catch (e) {
        console.warn('[brimkern] drafter DSpark indisponible, décodage jeton par jeton :', e);
        return null;
      }
    })();
    return this.dsparkLoad;
  }

  residentAvailable(): boolean {
    return true;
  }

  reset(): void {
    this.model.reset();
  }

  unload(): void {
    this.model.unload();
  }

  async generate(
    prompt: string,
    maxTokens: number,
    onToken?: (text: string) => void,
    stop?: () => boolean,
    opts?: { temperature?: number; topK?: number; repeatPenalty?: number; sample?: boolean },
  ): Promise<string> {
    return this.generateResident(prompt, maxTokens, onToken, stop, opts);
  }

  async generateResident(
    prompt: string,
    maxTokens: number,
    onToken?: (text: string) => void,
    stop?: () => boolean,
    opts?: { temperature?: number; topK?: number; repeatPenalty?: number; sample?: boolean; speculative?: boolean },
  ): Promise<string> {
    const sid = 'sdk-gen';
    const penalty = opts?.repeatPenalty ?? (opts?.sample ? 1.3 : 1.0);
    const temp = opts?.temperature ?? 0.55;
    const topK = opts?.topK ?? 40;
    const REPEAT_WINDOW = 64;
    if (opts?.speculative && this.dspark) {
      return this.generateDspark(this.dspark, prompt, maxTokens, onToken, stop, { sid, penalty, temp, topK, sample: opts.sample !== false, window: REPEAT_WINDOW });
    }
    const spec = this.model as unknown as SpeculativeModel;
    if (typeof spec.speculativeReady === 'function' && spec.speculativeReady()) {
      return this.generateSpeculative(spec, prompt, maxTokens, onToken, stop, { sid, penalty, temp, topK, sample: opts?.sample !== false, window: REPEAT_WINDOW });
    }

    const promptTokens = this.tok.encode(prompt);
    if (!promptTokens.length) return '';
    // Préfixe déjà en cache KV (tour précédent) : seuls les tokens qui suivent sont préremplis.
    const { sid: kvSid, pastLen, fed } = this.planKvReuse(promptTokens);

    // 1. Prefill par tranches bornées (256 tokens max par batch)
    const PREFILL_CHUNK = 256;
    let feedPos = pastLen;
    let currentToken = 0;

    for (let i = pastLen; i < promptTokens.length; i += PREFILL_CHUNK) {
      if (stop?.()) return '';
      const chunk = promptTokens.slice(i, i + PREFILL_CHUNK);
      const isLast = i + PREFILL_CHUNK >= promptTokens.length;
      if (isLast) {
        const pre = await this.model.topKKV(chunk, feedPos, kvSid, promptTokens.slice(-REPEAT_WINDOW), penalty);
        currentToken = sampleFromTopK(pre.ids, pre.vals, { temperature: opts?.sample === false ? 0 : temp, topK });
      } else {
        await this.model.topKKV(chunk, feedPos, kvSid, [], 1.0);
      }
      feedPos += chunk.length;
      for (const id of chunk) fed.push(id);
    }

    if (!Number.isInteger(currentToken) || currentToken < 0) {
      return '';
    }

    if (this.stops.has(currentToken)) {
      return '';
    }

    // 2. Décodage autorégressif
    const generatedTokens: number[] = [currentToken];
    const penaltyWindow: number[] = [...promptTokens.slice(-REPEAT_WINDOW), currentToken].slice(-REPEAT_WINDOW);
    const penaltyCounts = new Map<number, number>();
    for (const id of penaltyWindow) penaltyCounts.set(id, (penaltyCounts.get(id) ?? 0) + 1);

    const pushPenalty = (id: number) => {
      penaltyWindow.push(id);
      penaltyCounts.set(id, (penaltyCounts.get(id) ?? 0) + 1);
      if (penaltyWindow.length > REPEAT_WINDOW) {
        const old = penaltyWindow.shift()!;
        const c = penaltyCounts.get(old)! - 1;
        if (c === 0) penaltyCounts.delete(old); else penaltyCounts.set(old, c);
      }
    };

    if (onToken) onToken(this.tok.decode(generatedTokens));

    for (let step = 1; step < maxTokens; step++) {
      if (stop?.()) break;

      const pos = promptTokens.length + step - 1;
      const stepOut = await this.model.topKKV([currentToken], pos, kvSid, [...penaltyCounts.keys()], penalty);
      fed.push(currentToken); // écrit dans le cache KV à `pos`, réutilisable au tour suivant
      if (!stepOut.ids || !stepOut.ids.length) break;
      const nextToken = sampleFromTopK(stepOut.ids, stepOut.vals, { temperature: opts?.sample === false ? 0 : temp, topK });
      if (!Number.isInteger(nextToken) || nextToken < 0) break;

      if (this.stops.has(nextToken)) break;

      currentToken = nextToken;
      generatedTokens.push(currentToken);
      pushPenalty(currentToken);

      if (onToken) onToken(this.tok.decode(generatedTokens));
    }

    return this.tok.decode(generatedTokens);
  }

  // APPELS PAR LOTS : B prompts générés ENSEMBLE. Chacun est prérempli dans son propre contexte KV,
  // puis toutes les séquences actives décodent dans la même passe (les poids ne sont lus qu'une fois
  // pour B lignes) ; une séquence sort du lot à son token d'arrêt ou à maxTokens. Même échantillonnage
  // que generateResident (pénalité de répétition par séquence, température, top-K). Modèle sans
  // décodage groupé (hybride, vision, KV int8) : les prompts passent l'un après l'autre.
  batchAvailable(): boolean {
    const m = this.model as unknown as { batchAvailable?: boolean };
    return m.batchAvailable === true && typeof (this.model as unknown as { topKBatch?: unknown }).topKBatch === 'function';
  }

  async generateBatch(
    prompts: string[],
    maxTokens: number,
    opts?: { temperature?: number; topK?: number; repeatPenalty?: number; sample?: boolean },
    onToken?: (i: number, text: string) => void,
  ): Promise<string[]> {
    if (!this.batchAvailable() || prompts.length < 2) {
      const out: string[] = [];
      for (let i = 0; i < prompts.length; i++) out.push(await this.generateResident(prompts[i], maxTokens, (t) => onToken?.(i, t), undefined, opts));
      return out;
    }
    const engine = this.engine as unknown as { useKvContext(id: string): void; dropKvContexts(): void };
    const model = this.model as unknown as { topKBatch(tokens: number[], ctx: string[], pastLen: number[], recents: number[][], penalty: number): Promise<{ ids: Uint32Array; vals: Float32Array }[]> };
    const penalty = opts?.repeatPenalty ?? (opts?.sample ? 1.3 : 1.0);
    const temp = opts?.sample === false ? 0 : (opts?.temperature ?? 0.55);
    const topK = opts?.topK ?? 40;
    const WINDOW = 64, CHUNK = 256;
    type Seq = { i: number; ctx: string; pos: number; last: number; out: number[]; win: number[]; done: boolean };
    const seqs: Seq[] = [];
    try {
      this.model.reset();
      for (let i = 0; i < prompts.length; i++) {
        const ctx = `batch-${i}`;
        engine.useKvContext(ctx);
        const toks = this.tok.encode(prompts[i]);
        let r: { ids: Uint32Array; vals: Float32Array } | null = null;
        for (let p = 0; p < toks.length; p += CHUNK) {
          const chunk = toks.slice(p, p + CHUNK), last = p + CHUNK >= toks.length;
          r = await this.model.topKKV(chunk, p, ctx, last ? toks.slice(-WINDOW) : [], last ? penalty : 1.0);
        }
        const first = r ? sampleFromTopK(r.ids, r.vals, { temperature: temp, topK }) : -1;
        const done = !toks.length || !Number.isInteger(first) || first < 0 || this.stops.has(first);
        seqs.push({ i, ctx, pos: toks.length, last: first, out: done ? [] : [first], win: [...toks.slice(-WINDOW), first].slice(-WINDOW), done });
        if (!done) onToken?.(i, this.tok.decode([first]));
      }
      for (let step = 1; step < maxTokens; step++) {
        const act = seqs.filter((q) => !q.done);
        if (!act.length) break;
        const rs = await model.topKBatch(act.map((q) => q.last), act.map((q) => q.ctx), act.map((q) => q.pos), act.map((q) => [...new Set(q.win)]), penalty);
        act.forEach((q, j) => {
          q.pos++;
          const next = sampleFromTopK(rs[j].ids, rs[j].vals, { temperature: temp, topK });
          if (!Number.isInteger(next) || next < 0 || this.stops.has(next)) { q.done = true; return; }
          q.out.push(next); q.last = next;
          q.win.push(next); if (q.win.length > WINDOW) q.win.shift();
          onToken?.(q.i, this.tok.decode(q.out));
        });
      }
    } finally {
      engine.dropKvContexts();
    }
    return seqs.map((q) => this.tok.decode(q.out));
  }

  // Dernière génération spéculative : propositions faites / acceptées (banc, diagnostic).
  lastSpecStats: { drafts: number; accepted: number } | null = null;

  // DSpark (ROADMAP § 34.8) : le drafter propose DSPARK_DRAFTS jetons, la cible les vérifie en une
  // passe et on tire CHAQUE ligne dans sa propre loi (mêmes pénalité, température, top-K que
  // generateResident) ; un brouillon n'est gardé que s'il est le jeton tiré. La sortie suit donc la
  // loi du décodage jeton par jeton (identique au glouton) ; seul le nombre de passes change.
  private async generateDspark(
    spec: DsparkSpec,
    prompt: string,
    maxTokens: number,
    onToken: ((text: string) => void) | undefined,
    stop: (() => boolean) | undefined,
    o: { sid: string; penalty: number; temp: number; topK: number; sample: boolean; window: number },
  ): Promise<string> {
    this.model.reset();
    const promptTokens = this.tok.encode(prompt);
    if (!promptTokens.length) return '';
    const draw = (r: SpecRow) => sampleFromTopK(r.ids, r.vals, { temperature: o.sample ? o.temp : 0, topK: o.topK });
    const K = Math.max(64, o.topK); // lignes lues par jeton : de quoi échantillonner dans le top-K
    const CHUNK = 256;
    let row: SpecRow | null = null;
    for (let i = 0; i < promptTokens.length; i += CHUNK) {
      if (stop?.()) return '';
      const last = i + CHUNK >= promptTokens.length;
      // même fenêtre de pénalité que generateResident sur le premier jeton
      row = await spec.prefill(promptTokens.slice(i, i + CHUNK), i, o.sid, last, last ? promptTokens.slice(-o.window) : [], last ? o.penalty : 1.0, K);
    }
    const first = draw(row!);
    if (!Number.isInteger(first) || first < 0 || this.stops.has(first)) return '';
    const out = [first];
    let hist = [...promptTokens.slice(-o.window), first];
    onToken?.(this.tok.decode(out));
    const s0 = { ...spec.stats };
    let y = first, n = promptTokens.length;
    try {
      decode: while (out.length < maxTokens && !stop?.()) {
        const batch = await spec.step(y, n, o.sid, { B: DSPARK_DRAFTS, K, penalty: o.penalty, window: hist.slice(-o.window), W: o.window, pick: (r) => draw(r) });
        // keep(k) : la cible ne garde que y et les k-1 premiers jetons rendus (le k-ième, s'il est
        // un arrêt, n'est jamais écrit).
        let kept = 0;
        for (const z of batch) {
          kept++;
          if (!Number.isInteger(z) || z < 0 || this.stops.has(z)) { spec.keep(kept); break decode; }
          out.push(z);
          hist.push(z);
          onToken?.(this.tok.decode(out));
          if (out.length >= maxTokens || stop?.()) { spec.keep(kept); break decode; }
        }
        spec.keep(kept);
        if (hist.length > 4 * o.window) hist = hist.slice(-o.window);
        n += kept;
        y = out[out.length - 1];
      }
    } finally {
      spec.finish();
    }
    this.lastSpecStats = { drafts: spec.stats.drafted - s0.drafted, accepted: spec.stats.accepted - s0.accepted };
    return this.tok.decode(out);
  }

  // DÉCODAGE SPÉCULATIF : le MTP propose le token suivant, le modèle principal vérifie DEUX positions
  // par passe (y et la proposition d). On échantillonne TOUJOURS dans la distribution du modèle
  // principal (mêmes pénalités, même température) : si le token tiré à la position de d est d, la
  // passe a produit deux tokens, sinon un seul et les couches récurrentes reviennent à l'instantané.
  // La sortie a donc la loi de la génération classique — seul le nombre de passes change.
  private async generateSpeculative(
    m: SpeculativeModel,
    prompt: string,
    maxTokens: number,
    onToken: ((text: string) => void) | undefined,
    stop: (() => boolean) | undefined,
    o: { sid: string; penalty: number; temp: number; topK: number; sample: boolean; window: number },
  ): Promise<string> {
    const promptTokens = this.tok.encode(prompt);
    if (!promptTokens.length) return '';
    // Réutilisation du cache KV, comme generateResident (2026-12-14) : sans elle, chaque étape de
    // l'agent sur Bonsai 27B repréremplissait tout l'historique (premier token de l'étape 2 : 229 s
    // pour 7,5 k caractères). Le tronc est récurrent : planKvReuse n'accepte que la continuation
    // exacte de `fed`, d'où le suivi des tokens réellement passés dans le tronc ci-dessous (y et d
    // à chaque vérification, d annulé par specRollback quand il est refusé), et specSettle à la fin
    // (hLast = l'état caché du dernier d'entre eux, l'entrée du MTP quand le prefill reprendra).
    const { sid, pastLen, fed } = this.planKvReuse(promptTokens);
    const draw = (r: { ids: Uint32Array; vals: Float32Array }) => sampleFromTopK(r.ids, r.vals, { temperature: o.sample ? o.temp : 0, topK: o.topK });
    const PREFILL_CHUNK = 256;
    let pre: { ids: Uint32Array; vals: Float32Array } | null = null;
    for (let i = pastLen; i < promptTokens.length; i += PREFILL_CHUNK) {
      if (stop?.()) return '';
      const chunk = promptTokens.slice(i, i + PREFILL_CHUNK);
      const isLast = i + PREFILL_CHUNK >= promptTokens.length;
      pre = await m.specPrefill(chunk, i, sid, isLast ? promptTokens.slice(-o.window) : [], isLast ? o.penalty : 1.0);
      for (const id of chunk) fed.push(id);
    }
    let y = draw(pre!);
    if (!Number.isInteger(y) || y < 0 || this.stops.has(y)) return '';
    const out: number[] = [y];
    const win: number[] = [...promptTokens.slice(-o.window), y].slice(-o.window);
    const counts = new Map<number, number>();
    for (const id of win) counts.set(id, (counts.get(id) ?? 0) + 1);
    const push = (id: number) => {
      out.push(id);
      win.push(id); counts.set(id, (counts.get(id) ?? 0) + 1);
      if (win.length > o.window) { const old = win.shift()!; const c = counts.get(old)! - 1; if (c === 0) counts.delete(old); else counts.set(old, c); }
      onToken?.(this.tok.decode(out));
    };
    onToken?.(this.tok.decode(out));
    let P = promptTokens.length;
    let d = await m.specDraft([y], P, 'last');
    const stats = { drafts: 0, accepted: 0 };
    let settle = -1; // ligne de la dernière vérification qui porte l'état du dernier token passé au tronc
    while (out.length < maxTokens && !stop?.()) {
      const recent0 = [...counts.keys()];
      const recent1 = counts.has(d) ? recent0 : [...recent0, d];
      const [r0, r1] = await m.specVerify(y, d, P, sid, recent0, recent1, o.penalty);
      stats.drafts++;
      const z1 = draw(r0);
      if (!Number.isInteger(z1) || z1 < 0 || this.stops.has(z1)) {
        // Fin dès la 1re position : d n'est pas gardé, le tronc repart de l'état d'après y.
        m.specRollback(); fed.push(y); settle = 0;
        break;
      }
      if (z1 === d) {
        stats.accepted++;
        fed.push(y, d); settle = 1;
        push(d);
        if (out.length >= maxTokens || stop?.()) break;
        const z2 = draw(r1);
        if (!Number.isInteger(z2) || z2 < 0 || this.stops.has(z2)) break;
        push(z2);
        d = await m.specDraft([z1, z2], P + 1, 'verify');
        y = z2; P += 2;
      } else {
        m.specRollback(); fed.push(y); settle = 0;
        push(z1);
        d = await m.specDraft([z1], P + 1, 'verify0');
        y = z1; P += 1;
      }
    }
    if (settle >= 0) m.specSettle(settle);
    this.lastSpecStats = stats;
    return this.tok.decode(out);
  }
}

// Brouillons par tour DSpark : 5, le réglage mesuré dans le chat (chatTurn.ts, SPEC_DRAFTS).
const DSPARK_DRAFTS = 5;

// Modèle capable de décodage spéculatif (Qwen35Model : couche MTP). Cf. qwen35Model.ts.
interface SpeculativeModel {
  speculativeReady(): boolean;
  specPrefill(tokens: number[], pastLen: number, sid: string, recent: number[], penalty: number): Promise<{ ids: Uint32Array; vals: Float32Array }>;
  specDraft(tokens: number[], pos0: number, from: 'last' | 'verify0' | 'verify'): Promise<number>;
  specVerify(y: number, draft: number, P: number, sid: string, recent0: number[], recent1: number[], penalty: number): Promise<[{ ids: Uint32Array; vals: Float32Array }, { ids: Uint32Array; vals: Float32Array }]>;
  specRollback(): void;
  specSettle(row: number): void;
}

// Les classes pures partagent le même contrat (load/residentAvailable/generate/generateResident).
export type PureModel = Lfm2Model | RwkvModel | TransformerWebModel;

const TRANSFORMERS_CDN = 'https://esm.sh/@huggingface/transformers@4.2.0';
export const MODELS: Record<string, string> = {
  // Défaut depuis la 0.8.0 : Qwen3-0.6B taillé EN/FR + LoRA entraîné au format exact du SDK
  // (scripts/train, ROADMAP § 22) — 290 Mo, ~92 % au banc multi-domaines contre ~77 % pour le 230M.
  'qwen3-0.6b-shop': SDK_DEFAULT_BRIK_URL,
  'lfm2.5-230m': 'https://huggingface.co/romainkh14/LFM2.5-230M_BRIK/resolve/main/lfm25-230m-q4.brik',
  'qwen-0.5b': 'https://huggingface.co/romainkh14/Qwen2.5-0.5B-Instruct_BRIK/resolve/main/qwen2.5-0.5b-instruct-mixed.brik',
  'coder-0.5b': 'https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/ebb2015119c907b064c512bf053e945850b5875f/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf',
  'coder-1.5b': 'https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
  // 731 Mo, le seul modèle à drafter DSpark aujourd'hui (option `speculative`, cf. dsparkAttach.ts).
  'lfm2.5-1.2b': 'https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF/resolve/8ed288026e23958ad9dfa92d53ed773a8eee7125/LFM2.5-1.2B-Instruct-Q4_K_M.gguf',
  'rwkv-0.4b': 'https://huggingface.co/romainkh14/RWKV-7-G1a-0.4B_BRIK/resolve/main/rwkv7-g1a-0.4b-q4.brik',
  'rwkv-0.1b': 'https://huggingface.co/romainkh14/RWKV-7-G1-0.1B_BRIK/resolve/main/rwkv7-g1-0.1b-q4.brik',
};
const GG: Record<string, string> = { F16: 'f16', F32: 'f32', Q4W: 'q4', Q8W: 'q8', Q3W: 'q3' };

// Fenêtre glissante d'historique : le prefill retraite tout le prompt à chaque tour — sans borne,
// une conversation longue devient linéairement plus lente et gonfle le KV en VRAM. Le 230M n'exploite
// de toute façon pas un contexte profond : on ne formate que les N derniers messages (le system reste).
const HISTORY_WINDOW = 12;

export type Msg = { role: 'user' | 'assistant'; content: string };

export interface LoadProgress { loaded: number; total: number }

// ── PHASES DE CHARGEMENT ────────────────────────────────────────────────────────────────────────
// Des CLÉS stables, pas des phrases : elles s'affichent dans la bulle de statut du widget, qui doit
// pouvoir les rendre dans la langue de la page (elles étaient écrites en français ici, donc un
// widget anglais annonçait « téléchargement du modèle… »). Un intégrateur qui affiche `status` brut
// via preload({ onProgress }) reçoit la clé et la traduit chez lui.
export type LoadPhase = 'init' | 'download' | 'tokenizer' | 'gpu';

// ── Chargement du modèle LFM2, RWKV-7, ou Transformer (GGUF streamé ou BRIK) ──
async function buildModel(url: string, onProgress: (s: LoadPhase, p?: LoadProgress) => void) {
  const engine = new WebGpuEngine();
  // `code` porte la CAUSE, indépendamment de la langue du message : c'est le seul échec que le
  // visiteur peut provoquer sans rien faire de mal (navigateur sans WebGPU), donc le seul que le
  // widget doit pouvoir formuler dans la langue de la page (cf. LIBELLES dans index.ts).
  if (!(await engine.init())) throw Object.assign(new Error('WebGPU is not available in this browser.'), { code: 'no-webgpu' });
  // Perte du device (TDR, mémoire reprise par l'OS, process GPU du navigateur qui tombe) : le
  // singleton est invalidé pour que le PROCHAIN appel reconstruise un moteur neuf. Sans ça, toutes
  // les générations suivantes échouaient définitivement (« WebGPU indisponible » jusqu'au
  // redémarrage du navigateur). Les poids reviennent du cache BRIK : pas de retéléchargement.
  engine.onLost = (info) => {
    console.warn('[brimkern] device GPU perdu (' + (info?.reason || 'unknown') + '): rechargement au prochain appel');
    models.delete(url);
  };
  // Les tests de démarrage tournent PENDANT la sonde du fichier, le manifeste, le préchargement
  // (téléchargement au premier lancement), le tokenizer et l'envoi des couches qui ne dépendent
  // d'aucun gate (CustomWebModel.loadAhead). `ready()` attend les tests avant la première étape qui
  // en dépend (le reste des poids) — l'ordre des phases annoncées ('tokenizer', 'gpu') reste celui
  // d'avant. Mesure du
  // 2026-12-13 : sur une RTX 3060, « moteur + tests » 2,5 s puis « poids → GPU » 2,4 s, en série.
  let validated = false;
  const validating = engine.selfValidate().finally(() => { validated = true; });
  validating.catch(() => { /* rejet relu par ready() ; évite un rejet non géré si la branche parallèle échoue d'abord */ });
  const ready = async (): Promise<void> => {
    await validating;
    // ?gpuprofile=1 : le budget GPU par passe, lisible hors du site (la CLI l'imprime après la
    // réponse) — c'est l'instrument qui manquait pour un GPU qu'on n'a pas sous la main.
    const profiler = engine.profiler;
    profiler?.reset(); // sans ça, les ~200 passes des tests de démarrage noient celles du modèle
    if (profiler) (globalThis as { __brimkernProfile?: (reset?: boolean) => Promise<string> }).__brimkernProfile = async (reset = false) => {
      const r = await profiler.report();
      if (reset) profiler.reset();
      return formatProfile(r);
    };
  };
  // Chargement anticipé (CustomWebModel.loadAhead) : les couches sans gate partent vers le GPU
  // pendant les tests, le reste attend ready().
  const loadAheadThenReady = async (model: CustomWebModel): Promise<void> => {
    await model.loadAhead(() => validated).catch(() => 0);
    await ready();
  };

  // Sonde des premiers octets pour détecter le format du fichier (BRIK vs GGUF)
  const probe = await fetchRange(url, 0, 12).catch(() => null);
  const magic = probe?.bytes && probe.bytes.length >= 4 ? String.fromCharCode(...probe.bytes.subarray(0, 4)) : '';
  const isGguf = magic === 'GGUF' || url.toLowerCase().includes('.gguf');

  if (isGguf) {
    // ── Chemin GGUF streamé (Qwen 2.5 Coder, Llama, etc.) ──────────────────────
    // N'émet la phase 'download' QUE s'il manque réellement des octets en cache : quand toutes les
    // plages sont déjà sur le disque (rechargement VRAM après veille), l'UI ne doit pas afficher
    // « Téléchargement du modèle… ».
    let downloading = false;
    await prefetchGguf(url, (p) => {
      if (p.doneBytes < p.totalBytes) downloading = true;
      if (downloading) onProgress('download', { loaded: p.doneBytes, total: p.totalBytes });
    }).catch((e) => {
      console.warn('[gguf] préchargement par plages indisponible :', e);
    });

    const stream = await loadGgufStream(url).catch((e) => {
      console.warn('[gguf] streaming par plages échoué, repli complet :', e);
      return null;
    });

    let manifest: Manifest;
    let source: TensorSource;
    if (stream) {
      manifest = stream.manifest as unknown as Manifest;
      source = stream.source;
    } else {
      const full = await fetchFullCached(url);
      manifest = await parseGguf(new Blob([full.buffer as ArrayBuffer])) as unknown as Manifest;
      source = { bytes: async (o, l) => full.subarray(o, o + l) };
    }

    const archType = inferArchType(manifest);

    // Gemma 4 : BPE de style SentencePiece, que tokenizerFromGguf (byte-level) segmenterait faux.
    const ggTok = archType === 'gemma4' ? gemma4TokenizerFromGguf(manifest) : tokenizerFromGguf(manifest);
    let tok: { encode(s: string): number[]; decode(ids: number[]): string };
    const stopIds: number[] = declaredStopIds(manifest.metadata);

    if (ggTok) {
      tok = ggTok.tokenizer;
      if (ggTok.eosId != null) stopIds.push(ggTok.eosId);
      if (ggTok.controlIds?.length) stopIds.push(...ggTok.controlIds);
    } else {
      console.warn('[brimkern] tokenizer GGUF non-BPE : repli transformers.js (CDN)');
      const tf: any = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
      // Le tokenizer de repli DOIT être celui de la famille du vocabulaire (même table que le site,
      // ggufArchFamilyFor). Gemma 3 (SentencePiece sans merges) tombe toujours ici, et il recevait
      // celui de Qwen 2.5 par défaut : des ids hors vocabulaire → charabia (« rem(d rem(d »).
      const emb = (manifest as any).tensors?.['token_embd.weight'];
      const vocab = emb && (manifest as any).config?.d ? emb.nElems / (manifest as any).config.d : null;
      const family = ggufArchFamilyFor(String((manifest as any).arch || ''), vocab);
      const rawTokId = (manifest.metadata?.['tokenizer.ggml.id'] as string) || '';
      const fallbackTok = archType === 'llama3' ? 'unsloth/Llama-3.2-1B-Instruct' : 'Qwen/Qwen2.5-Coder-0.5B-Instruct';
      const tokId = family?.tokenizerId || (isValidTokenizerId(rawTokId) ? rawTokId : fallbackTok);
      if (!isValidTokenizerId(tokId)) throw new Error(`[brimkern] identifiant de tokenizer refusé : "${tokId}"`);
      const hf = await tf.AutoTokenizer.from_pretrained(tokId);
      tok = {
        encode: (s: string) => Array.from((hf(s) as any).input_ids.data as ArrayLike<number | bigint>, (v) => Number(v)),
        decode: (ids: number[]) => hf.decode(ids, { skip_special_tokens: true }) as string,
      };
    }

    // Fin de tour propre à Gemma, absente des métadonnées : sans elle la génération enchaîne un
    // faux tour suivant (mêmes ids que isStopToken dans chatFormat).
    if (archType === 'gemma3') stopIds.push(106, 1);
    if (archType === 'gemma4') stopIds.push(106, 1, 50);
    // LFM2 GGUF : mêmes arrêts que le chemin .brik (<|endoftext|> + ouvertures de blocs outil).
    if (archType === 'lfm2') stopIds.push(7, 2, 8, 10, 12);
    if (archType === 'gemma') stopIds.push(107, 1);

    const customModel = archType === 'gemma4' ? new Gemma4Model(engine, source, manifest)
      : archType === 'qwen35' ? new Qwen35Model(engine, source, manifest)
      : archType === 'lfm3' || archType === 'lfm2' ? new Lfm3Model(engine, source, manifest) // lfm2 GGUF : même graphe, profil lfm2
      : archType === 'spark' ? new SparkModel(engine, source, manifest)
      : archType === 'k2h' ? new K2hModel(engine, source, manifest)
      : new CustomWebModel(engine, source, manifest);
    await loadAheadThenReady(customModel);
    onProgress('tokenizer');
    onProgress('gpu');
    await customModel.prewarmGpu((done, total) => {
      onProgress('gpu', { loaded: done, total });
    });

    // Nom de fichier : il départage les GGUF dont general.name ne dit rien (cf. dsparkAttach.ts).
    const fileName = decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || '');
    const drafterUrl = customModel instanceof Lfm3Model ? dsparkDrafterUrl(manifest, fileName) : null;
    const core = new TransformerWebModel(engine, customModel, tok, archType, stopIds, drafterUrl);
    return { core, engine };
  }

  const loadable: any = await loadBrikStream(url);
  const m = loadable.manifest;
  const kind: 'lfm2' | 'rwkv7' | 'transformer' = m?.config?.lfm2 ? 'lfm2' : m?.config?.rwkv ? 'rwkv7' : 'transformer';

  if (kind === 'transformer') {
    if (probe?.ranged) {
      // Préchargement parallèle des plages manquantes (comme GGUF) : donne une vraie progression
      // d'octets au 1er téléchargement, et zéro événement 'download' quand le .brik est déjà en cache.
      let downloading = false;
      await prefetchBrik(url, (p) => {
        if (p.doneBytes < p.totalBytes) downloading = true;
        if (downloading) onProgress('download', { loaded: p.doneBytes, total: p.totalBytes });
      }).catch((e) => {
        console.warn('[brik] préchargement par plages indisponible :', e);
      });
    }
    let tok: { encode(s: string): number[]; decode(ids: number[]): string };
    if (loadable.tokenizer?.json) {
      try {
        const bpe = new BpeTokenizer(loadable.tokenizer.json);
        tok = { encode: (s) => bpe.encode(s), decode: (ids) => bpe.decode(ids) };
      } catch (e) {
        console.warn('[brimkern] tokenizer.json non couvert par le BPE bundlé : repli transformers.js (CDN)', e);
        const tf: any = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
        const hf = new tf.PreTrainedTokenizer(JSON.parse(loadable.tokenizer.json), JSON.parse(loadable.tokenizer.config));
        tok = {
          encode: (s: string) => Array.from((hf(s) as any).input_ids.data as ArrayLike<number | bigint>, (v) => Number(v)),
          decode: (ids: number[]) => hf.decode(ids, { skip_special_tokens: true }) as string,
        };
      }
    } else {
      const tf: any = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
      const tokId = loadable.tokenizerId || 'Qwen/Qwen2.5-0.5B-Instruct';
      if (!isValidTokenizerId(tokId)) throw new Error(`[brimkern] identifiant de tokenizer refusé : "${tokId}"`);
      const hf = await tf.AutoTokenizer.from_pretrained(tokId);
      tok = {
        encode: (s: string) => Array.from((hf(s) as any).input_ids.data as ArrayLike<number | bigint>, (v) => Number(v)),
        decode: (ids: number[]) => hf.decode(ids, { skip_special_tokens: true }) as string,
      };
    }

    const customModel = new CustomWebModel(engine, loadable.source, m);
    await loadAheadThenReady(customModel);
    onProgress('tokenizer');
    onProgress('gpu');
    await customModel.prewarmGpu((done, total) => {
      onProgress('gpu', { loaded: done, total });
    });

    const archType = inferArchType(m);
    // Les ids d'arrêt du PAQUET d'abord (loadable.stopTokenIds, cf. brik/loader.ts) : `m` est le
    // manifeste converti au format GGUF, qui n'a pas de bloc `chat` — `m.chat` était toujours vide.
    // Repli Qwen seulement pour un paquet qui n'en déclare aucun (`[]` est « vrai » en JS : .length).
    const stopIds = loadable.stopTokenIds?.length ? loadable.stopTokenIds : [151645, 151643];
    const core = new TransformerWebModel(engine, customModel, tok, archType, stopIds);
    return { core, engine };
  }
  const emb = m.tensors['token_embd.weight'];
  const bm: any = {
    arch: { ...m.config, arch: kind, vocab: emb ? emb.nElems / m.config.d : 0 },
    tensors: Object.fromEntries(Object.entries(m.tensors).map(([n, tt]: [string, any]) => [n, {
      dtype: GG[tt.type] ?? tt.type, shape: tt.shape, nElems: tt.nElems, shard: 0, offset: tt.offset, byteLength: tt.bytes,
    }])),
    shards: [{ id: 0, file: '', byteLength: 0 }],
    // lfm2 : 7 = <|im_end|>, 2 = <|endoftext|> ; 8/10/12 = ouvertures de blocs outil : LFM2.5
    // hallucine des appels d'outil (et 10 est special=false → s'afficherait brut), le widget n'a
    // pas d'outils. rwkv7 : eos World = 0 ; le manifeste du .brik porte un template VIDE
    // (build-rwkv-brik), c'est donc bien à l'appelant de le poser — comme le fait l'app.
    chat: kind === 'lfm2' ? { template: 'chatml', stopTokenIds: [7, 2, 8, 10, 12] } : { template: 'rwkv', stopTokenIds: [0] },
  };
  // Progression en OCTETS : Lfm2Model.load lit chaque tenseur via rawTensor — on compte au fil de
  // l'eau (le point de rebond n°1 d'un widget qui télécharge ~150 Mo chez un visiteur tiers était
  // une phase muette). Total = somme des tailles du manifeste.
  const totalBytes = Object.values(m.tensors as Record<string, { bytes: number }>).reduce((a, t) => a + t.bytes, 0);
  let loadedBytes = 0;
  // Lecture PAR SPAN DE COUCHE (spanRawTensor), pas tenseur par tenseur : c'est le découpage que le
  // préchargement utilise, donc les mêmes octets sous les mêmes clés de cache. Le widget demandait
  // 148 plages HTTP pour un modèle de 149 Mo là où 18 suffisent — sur le site d'un tiers, chaque
  // aller-retour se paie. (Même défaut corrigé dans l'app le 2026-08-13 : deux découpages pour les
  // mêmes octets, donc un fichier téléchargé deux fois.)
  const readSpan = spanRawTensor(m.tensors, loadable.source);
  const rawTensor = async (name: string) => {
    const tt = m.tensors[name]; if (!tt) throw new Error(`tenseur absent : ${name}`);
    const bytes = await readSpan(name);
    loadedBytes += tt.bytes;
    onProgress('download', { loaded: loadedBytes, total: totalBytes });
    return bytes;
  };
  await ready();
  onProgress('tokenizer');
  if (kind === 'rwkv7') {
    // RWKV : le .brik embarque le VOCAB World ({ tokens, eosId }), pas un tokenizer.json BPE —
    // RwkvModel.load prend le tableau de tokens et tokenise lui-même (RwkvTokenizer interne).
    const world = loadable.tokenizer?.json ? JSON.parse(loadable.tokenizer.json) as { tokens?: string[] } : null;
    if (!world?.tokens) throw new Error('RWKV .brik without its embedded World vocab (rebuild the BRIK).');
    const core = new RwkvModel(engine, bm, rawTensor);
    onProgress('gpu');
    await core.load(world.tokens);
    return { core, engine };
  }
  // Tokenizer BUNDLÉ (BpeTokenizer, token-exact vs transformers.js) ; CDN en repli si la config
  // n'est pas couverte (modèle non-BPE) — jamais sur le chemin nominal LFM2.5.
  let tok: { encode(s: string): number[]; decode(ids: number[]): string };
  try {
    const bpe = new BpeTokenizer(loadable.tokenizer.json);
    tok = { encode: (s) => bpe.encode(s), decode: (ids) => bpe.decode(ids) };
  } catch (e) {
    console.warn('[brimkern] tokenizer.json non couvert par le BPE bundlé : repli transformers.js (CDN)', e);
    const tf: any = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
    const hf = new tf.PreTrainedTokenizer(JSON.parse(loadable.tokenizer.json), JSON.parse(loadable.tokenizer.config));
    tok = {
      encode: (s: string) => Array.from((hf(s) as any).input_ids.data as ArrayLike<number | bigint>, (v) => Number(v)),
      decode: (ids: number[]) => hf.decode(ids, { skip_special_tokens: true }) as string,
    };
  }
  const core = new Lfm2Model(engine, bm, rawTensor);
  onProgress('gpu');
  await core.load(tok);
  return { core, engine };
}

// ── Singleton moteur par URL de modèle : N consommateurs, 1 init, 1 jeu de poids en VRAM ──
type Loaded = { core: PureModel; engine: WebGpuEngine };
type ModelEntry = {
  promise: Promise<Loaded>;
  status: LoadPhase;                    // dernière phase de progression
  progress?: LoadProgress;              // octets téléchargés / total (phase modèle)
  state: 'loading' | 'ready' | 'error';
  listeners: Set<(s: LoadPhase, p?: LoadProgress) => void>;
};
export const models = new Map<string, ModelEntry>();

// https exigé (un modèle servi en clair pourrait être substitué par un MITM et piloter
// toutes les réponses) ; http toléré pour localhost/dev uniquement.
//
// Un modèle ni connu ni URL acceptée est une ERREUR, pas un repli : le repli silencieux sur le modèle
// par défaut servait des réponses absurdes sans un mot — une clé mal tapée, une URL http non
// locale ou un file:// (non géré) donnaient « le SDK marche mal » au lieu de « ce modèle n'est pas
// chargeable ». Constaté en banc : une session « file://…reap50.gguf » répondait avec le LFM2 230M.
export function resolveModelUrl(model?: string): string {
  if (!model) return MODELS['qwen3-0.6b-shop'];
  if (model.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(model)) return model;
  if (MODELS[model]) return MODELS[model];
  const why = /^http:\/\//.test(model) ? 'plain http is only allowed for localhost (use https)'
    : /^file:\/\//.test(model) ? 'file:// URLs are not supported (serve the file over http://localhost)'
    : `unknown model key (known: ${Object.keys(MODELS).join(', ')})`;
  throw new Error(`[brimkern] model "${model}" cannot be loaded: ${why}`);
}

/** Monte le drafter DSpark du modèle s'il en a un (option `speculative`). Sans drafter : rien. */
export async function ensureSpeculative(url: string, onProgress?: (s: LoadPhase, p?: LoadProgress) => void): Promise<boolean> {
  const { core } = await getModel(url);
  return core instanceof TransformerWebModel && (await core.ensureDspark(onProgress)) !== null;
}

export function getModel(url: string, onProgress?: (s: LoadPhase, p?: LoadProgress) => void): Promise<Loaded> {
  let e = models.get(url);
  if (!e) {
    const entry: ModelEntry = { status: 'init', state: 'loading', listeners: new Set(), promise: null! };
    entry.promise = buildModel(url, (s, p) => { entry.status = s; entry.progress = p; entry.listeners.forEach((f) => f(s, p)); })
      .then((c) => { entry.state = 'ready'; return c; })
      .catch((err) => { entry.state = 'error'; models.delete(url); throw err; });
    models.set(url, entry);
    e = entry;
  }
  if (onProgress) {
    if (e.state !== 'ready') {
      onProgress(e.status, e.progress);
    }
    e.listeners.add(onProgress);
    void e.promise.finally(() => e!.listeners.delete(onProgress)).catch(() => { /* signalé à l'appelant */ });
  }
  return e.promise;
}

// Modèle GARANTI vivant : si le device a été perdu entre-temps (onLost a déjà retiré l'entrée, ou
// la perte n'a pas encore été notifiée), on reconstruit avant de rendre la main.
async function getLiveModel(url: string, onProgress?: (s: string) => void): Promise<PureModel> {
  const first = await getModel(url, onProgress);
  if (!first.engine.lost) return first.core;
  models.delete(url);
  return (await getModel(url, onProgress)).core;
}

// Les tours en cours, par modèle : unloadModel les laisse finir avant de détruire le device (un
// device détruit sous une génération fait tomber Dawn natif en SIGSEGV, pas en erreur JS).
const inflight = new Map<string, Set<Promise<unknown>>>();

// Exécute une génération en encaissant UNE perte de device : on reconstruit le moteur et on rejoue
// le tour (les poids reviennent du cache BRIK). Au-delà, l'erreur remonte à l'appelant.
export function withDeviceRetry<T>(url: string, fn: (core: PureModel) => Promise<T>): Promise<T> {
  const p = runWithDeviceRetry(url, fn);
  let set = inflight.get(url);
  if (!set) inflight.set(url, (set = new Set()));
  set.add(p);
  const done = () => { set!.delete(p); };
  p.then(done, done);
  return p;
}

/**
 * Décharge un modèle : poids, cache KV et device GPU libérés d'un coup (engine.destroy). Jusqu'ici
 * un modèle chargé restait en mémoire jusqu'à la fin du processus ou de l'onglet : une CLI ou un
 * serveur qui passait d'un modèle à l'autre les EMPILAIT en mémoire GPU. Attend la fin des tours
 * en cours ; la prochaine demande sur ce modèle le recharge (depuis le cache disque). false : il
 * n'était pas chargé.
 */
export async function unloadModel(url: string): Promise<boolean> {
  const entry = models.get(url);
  if (!entry) return false;
  models.delete(url);
  const running = inflight.get(url);
  if (running?.size) await Promise.allSettled([...running]);
  const loaded = await entry.promise.catch(() => null);
  if (!loaded) return false;
  loaded.engine.onLost = null; // une destruction voulue n'est pas une perte de device
  try { loaded.core.unload(); } catch { /* déjà libéré */ }
  try { loaded.engine.destroy(); } catch { /* déjà perdu */ }
  console.info(`[brimkern] modèle déchargé : ${url.split('/').pop()}`);
  return true;
}

async function runWithDeviceRetry<T>(url: string, fn: (core: PureModel) => Promise<T>): Promise<T> {
  const core = await getLiveModel(url);
  try {
    return await fn(core);
  } catch (err) {
    const entry = models.get(url);
    const lost = !entry || (await entry.promise.then((l) => l.engine.lost).catch(() => true));
    if (!lost) throw err;
    console.warn('[brimkern] génération interrompue par une perte de device : nouvelle tentative');
    models.delete(url);
    return fn(await getLiveModel(url));
  }
}

// Ceinture d'affichage : gomme tout marqueur spécial résiduel (<|...|>), et après le premier
// tour, la re-salutation réflexe du 230M (« Hello! … » en tête de CHAQUE réponse — mimétisme
// de l'accueil dans l'historique ; une consigne anti-salutation dégradait le modèle, le strip
// mécanique est déterministe). Gated sur la ponctuation : « Hello everyone » etc. intact.
// Le strip ne doit JAMAIS vider la réponse : quand le modèle répond littéralement « Bonjour ! » et
// rien d'autre, le retirer laissait une chaîne vide (bulle « (vide) » côté widget, et un ask() qui
// rend '' côté API). Dans ce cas on garde le texte tel quel.
function cleanOutput(s: string, greeted: boolean): string {
  let out = s.replace(/<\|[a-z_]+\|>/g, '');
  // Le modèle recopie parfois le marqueur de FIN de nos fiches : « … sous 5 jours ouvrés. --- END
  // OF NOTES » (vu sur le banc RAG, cas 2 en français). Ce texte est le NÔTRE, pas le sien — il
  // délimite le bloc de connaissance dans le prompt — et il n'a rien à faire dans une bulle de chat.
  // Le strip est ancré en FIN et borné à nos deux marqueurs : il coupe aussi les formes tronquées
  // (« --- END OF »), ce qui évite au passage de les faire clignoter pendant le streaming.
  out = out.replace(/\s*-{2,}\s*(?:E(?:N(?:D(?:\s*O(?:F(?:\s*N(?:O(?:T(?:E(?:S)?)?)?)?)?)?)?)?)?|N(?:O(?:T(?:E(?:S)?)?)?)?)\s*-*\s*$/i, '');
  if (greeted) {
    const stripped = out.replace(/^\s*(hello|hi|hey|bonjour|salut)\s*[!,.]\s*/i, '');
    if (stripped.trim()) out = stripped;
  }
  return out.trimEnd();
}

// Coupe le texte au PREMIER marqueur de tour rencontré (TURN_MARKERS). Indispensable pour RWKV :
// le vocab World n'a aucun token spécial de tour, un nouveau tour s'écrit en texte brut « \nUser: »
// — sans cette coupe, le 0.1B enchaîne les deux rôles et toute mesure « interdit » est faussée.
// Appliqué aux deux archis (même filet que l'app) : sur LFM2 les marqueurs sont des tokens stops,
// la coupe n'y est qu'une ceinture.
function cutAtTurnMarker(t: string): { text: string; hit: boolean } {
  let best = -1;
  for (const m of TURN_MARKERS) {
    const i = t.indexOf(m);
    if (i !== -1 && (best === -1 || i < best)) best = i;
  }
  return best === -1 ? { text: t, hit: false } : { text: t.slice(0, best), hit: true };
}

// Mode direct de LFM3 : « </think> » orphelin = fin de réponse (cf. finDirecteSurThink).
function cutDirectThink(t: string, arch: string, reasoning: boolean): { text: string; hit: boolean } {
  if (reasoning || !finDirecteSurThink(arch)) return { text: t, hit: false };
  const k = t.indexOf('</think>');
  return k === -1 ? { text: t, hit: false } : { text: t.slice(0, k), hit: true };
}

// ── Génération partagée (widget ET sessions) : fenêtre d'historique + résident + nettoyage ──
export async function runTurn(
  core: PureModel,
  history: Msg[],
  system: string,
  maxTokens: number,
  temperature: number,
  onToken?: (t: string) => void,
  isStopped?: () => boolean,
  pinned: Msg[] = [],
  repeatPenalty = 1.3,
  reasoning = false,
  speculative = false,
): Promise<string> {
  // Les exemples few-shot restent EN TÊTE quoi qu'il arrive ; seule la conversation glisse.
  const arch: ArchType = (core as any).arch || (core instanceof RwkvModel ? 'rwkv7' : 'lfm2');
  const msgs = [...pinned, ...history.slice(-HISTORY_WINDOW)];
  const prompt = formatPrompt((reasoning ? msgs : sansReflexion(msgs, arch)) as any, arch as any, system);
  const greeted = pinned.some((m) => m.role === 'assistant') || history.some((m) => m.role === 'assistant');
  let acc = '';
  let turnHit = false; // marqueur de tour vu → on arrête la génération, pas seulement l'affichage
  // Chemin RÉSIDENT (prefill par tranches + décodage rapide) si dispo, sinon repli forwardToken JS.
  const run = core.residentAvailable?.() ? core.generateResident.bind(core) : core.generate.bind(core);
  // `speculative` n'est lu que par TransformerWebModel (DSpark) ; les autres classes l'ignorent.
  const genOpts = { sample: temperature > 0, temperature, topK: 40, repeatPenalty, speculative };
  // Température modérée : 0.7 divague (small-talk halluciné, banc de Romain), 0.45 s'effondre
  // en écho — 0.55 mesuré comme le bon compromis sur la conv-type de la démo. Température 0 =
  // GLOUTON (le réglage des bancs de code, avec repeatPenalty 1 : la pénalité 1,3 punit les
  // indentations et identifiants qu'un code répète légitimement).
  await run(prompt, maxTokens, (t: string) => {
    const cut = cutAtTurnMarker(t);
    const direct = cutDirectThink(cut.text, arch, reasoning);
    if (cut.hit || direct.hit) turnHit = true;
    acc = cleanOutput(reasoning ? direct.text : masquerReflexion(direct.text), greeted);
    onToken?.(acc);
  }, () => turnHit || !!isStopped?.(), genOpts);
  return acc;
}


// Tours GROUPÉS (appels indépendants servis dans la même passe : serveur MCP de la CLI). Mêmes
// réglages d'échantillonnage que runTurn (température, top-K 40, pénalité 1,3) et même nettoyage ;
// sans décodage groupé (modèle hybride, pur récurrent, KV int8), les tours passent l'un après l'autre.
export async function runTurnBatch(
  core: PureModel,
  reqs: { history: Msg[]; system: string; pinned?: Msg[] }[],
  maxTokens: number,
  temperature: number,
  repeatPenalty = 1.3,
  reasoning = false,
): Promise<string[]> {
  const tr = core as unknown as TransformerWebModel;
  if (!(core instanceof TransformerWebModel) || !tr.batchAvailable() || reqs.length < 2) {
    const out: string[] = [];
    for (const r of reqs) out.push(await runTurn(core, r.history, r.system, maxTokens, temperature, undefined, undefined, r.pinned ?? [], repeatPenalty, reasoning));
    return out;
  }
  const prompts = reqs.map((r) => {
    const msgs = [...(r.pinned ?? []), ...r.history.slice(-HISTORY_WINDOW)];
    return formatPrompt((reasoning ? msgs : sansReflexion(msgs, tr.arch)) as any, tr.arch as any, r.system);
  });
  const raw = await tr.generateBatch(prompts, maxTokens, { sample: temperature > 0, temperature, topK: 40, repeatPenalty });
  return raw.map((t, i) => {
    const txt = cutDirectThink(cutAtTurnMarker(t).text, tr.arch, reasoning).text;
    return cleanOutput(reasoning ? txt : masquerReflexion(txt), reqs[i].history.some((m) => m.role === 'assistant'));
  });
}

// Composition du prompt, au même endroit pour la session programmatique ET pour le widget — il était
// reconstruit dans les deux, ce qui garantissait qu'un ajout (les documents de connaissance)
// n'atterrisse que dans l'un des deux.
//
// Deux sorties, et la seconde est celle qui compte : les passages retenus sont collés JUSTE AVANT
// la question, dans le tour utilisateur — pas dans le prompt système. Mesuré sur le modèle par
// défaut (230M) : avec les notes dans le système, il refusait « je n'ai pas accès à cette
// information » alors que le passage sélectionné contenait la réponse (score 0,935). Un petit
// modèle regarde ce qui est PROCHE du point de génération ; le prompt système, après quelques tours
// d'historique, est déjà loin. Le système ne garde donc que la CONSIGNE, l'utilisateur porte les
