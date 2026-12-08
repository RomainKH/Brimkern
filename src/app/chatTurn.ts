// Un tour du chat TEXTE, sans React : ce que handleSendMessage faisait en un bloc de 556 lignes,
// découpé en étapes nommées (2026-12-07). ChatApp garde l'aiguillage (file d'attente, modes
// image / vidéo / vision, chargement automatique), l'état React et les erreurs ; il appelle ici :
//
//   augmentTurn      → les outils opt-in du tour (recherche web, lien, calculatrice)
//   buildTurnPrompt  → l'historique + le gabarit de l'architecture + le budget de réflexion
//   tokenizePrompt   → la tokenisation, avec le cache inter-tours
//   planKvReuse      → la part du cache KV du tour précédent qui reste valable
//   runInfoLabel     → le bandeau « ce qui a réellement tourné » sous la réponse
//   generateReply    → prefill tuilé, décodage, arrêts, rendu final
//
// Les étapes rendent la main à l'interface par deux rappels : `show` (le contenu seul de la bulle :
// progression, premier token) et `update` (contenu + coupure + statistiques). L'ordre des appels au
// modèle, au tokenizer et à Math.random est celui de l'ancien bloc : le banc de non-régression
// rejoue des conversations à graine fixe et compare les réponses au token près.

import { formatPrompt, isStopToken, stripTurnMarkers, templateWritesBos, THINK_BUDGETS, finDirecteSurThink, type ReflectionLevel } from '@/lib/chatFormat';
import { PREC_LABEL } from '@/lib/modelCatalog';
import { detectCalcs, formatCalc } from '@/lib/localTools';
import type { ArchType } from '@/lib/presets';
import { sampleNextToken, sampleFromTopK } from '@/lib/webgpu/sampling';
import type { DsparkSpec } from '@/lib/webgpu/dsparkSpec';
import type { Message } from './types';
import type { useModelEngine } from './useModelEngine';

type Engine = ReturnType<typeof useModelEngine>;
export type ChatModel = NonNullable<Engine['activeModel']>;
type Tokenizer = Engine['activeTokenizer'];
type T = (en: string, fr: string) => string;
type Ref<V> = { current: V };
export type Timings = NonNullable<Message['timings']>;

// Decoding params for the chat loop. Greedy argmax loops on small quantized models; a repetition
// penalty + light sampling keeps replies varied and breaks the "same sentence forever" failure.
// Tightened from (0.7 / 40 / 0.9): a 0.5B Qwen is heavily Chinese-trained, so at higher temp/top-p a
// stray CJK token occasionally survives the tail and lands mid-answer in a Latin-script reply. Lower
// temp + tighter top-k/top-p cut that tail. Won't fully vanish (it's model capacity), but far rarer.
const SAMPLING = { temperature: 0.6, topK: 30, topP: 0.85, repetitionPenalty: 1.15 } as const;
const REPEAT_WINDOW = 64; // how many recent tokens the repetition penalty looks back over

// ── Outils du tour ──────────────────────────────────────────────────────────

export interface TurnTools { webSearch: boolean; urlRead: boolean; localTools: boolean }

// Le texte que voit le MODÈLE pour ce tour (`modelText`) et la note du bandeau (`webNote`). Le message
// affiché et l'historique gardent le texte brut. `show` affiche l'étape en cours dans la bulle.
export async function augmentTurn(text: string, tools: TurnTools, locale: string, t: T, show: (content: string) => void): Promise<{ modelText: string; webNote: string }> {
  // Recherche web opt-in : la question part vers Wikipédia, les extraits sont injectés dans le
  // TOUR COURANT du prompt uniquement (le message affiché et l'historique gardent le texte brut,
  // donc le préfixe KV des tours passés reste réutilisable). RAG minimal, pas de tool-calling —
  // fiable même sur un petit modèle. Échec de recherche → réponse sans contexte, jamais bloquant.
  let modelText = text;
  let webNote = '';
  if (tools.webSearch) {
    show(t('🌐 Searching the web…', '🌐 Recherche web…'));
    const { searchWeb } = await import('@/lib/webSearch');
    const results = await searchWeb(text, locale === 'fr' ? 'fr' : 'en');
    if (results.length) {
      // Consignes injectées dans la langue de la PAGE (comme la langue de Wikipédia ci-dessus) : en
      // français sur le site anglais, un petit modèle les recopiait dans sa réponse — vu sur le banc
      // chat-replay : « (Reference: Contexte issu d'une recherche web (Wikipédia)) ».
      modelText = `${text}\n\n${t('[Context from a web search (Wikipedia). Rely on these extracts and cite your sources:]', "[Contexte issu d'une recherche web (Wikipédia). Appuie-toi sur ces extraits et cite tes sources :]")}\n` +
        results.map((r, i) => t(`(${i + 1}) ${r.title}: ${r.extract}\nSource: ${r.url}`, `(${i + 1}) ${r.title} : ${r.extract}\nSource : ${r.url}`)).join('\n');
      webNote = ` · 🌐 ${results.length} ${results.length > 1 ? t('Wikipedia sources', 'sources Wikipédia') : t('Wikipedia source', 'source Wikipédia')}`;
    }
    show('');
  }

  // Lecture d'un lien collé (opt-in) : le texte de la page est injecté dans le tour courant.
  if (tools.urlRead) {
    const urlMatch = text.match(/https?:\/\/[^\s)>"']+/);
    if (urlMatch) {
      show(t('🔗 Reading the link…', '🔗 Lecture du lien…'));
      const { readUrl } = await import('@/lib/webSearch');
      const page = await readUrl(urlMatch[0]);
      if (page) {
        modelText += `\n\n${t(`[Content of the page ${page.url}:]`, `[Contenu de la page ${page.url} :]`)}\n${page.content}`;
        webNote += t(' · 🔗 link read', ' · 🔗 lien lu');
      }
      show('');
    }
  }

  // Calculatrice locale : les expressions détectées sont évaluées EXACTEMENT côté CPU et le
  // résultat injecté — les petits modèles se trompent systématiquement en arithmétique.
  if (tools.localTools) {
    const calcs = detectCalcs(text);
    if (calcs.length) {
      // Consigne laissée en français sur les deux sites, contrairement à celles du web : la version
      // anglaise a dégradé le seul tirage mesuré (chat-replay A/3, Qwen3 0.6B : « The product of
      // 12345678 is 7006652* » au lieu de « The product of 1234 and 5678 is 7006652 »). La passer en
      // anglais demande une comparaison sur plusieurs graines (ROADMAP § 34.5).
      modelText += `\n\n[Calculatrice. Résultats exacts, utilise-les tels quels : ${calcs.map((c) => `${c.expr} = ${formatCalc(c.value)}`).join(' ; ')}]`;
      webNote += t(' · 🧮 calc', ' · 🧮 calcul');
    }
  }
  return { modelText, webNote };
}

// ── Prompt ──────────────────────────────────────────────────────────────────

export interface TurnPrompt {
  prompt: string;
  q35Direct: boolean;   // mode direct par la convention « /no_think » (Qwen 3.5, LFM3)
  isReasoning: boolean; // architecture à <think> natif
  thinkBudget: number;  // tokens de réflexion permis avant fermeture forcée (0 = sans objet)
  thinkPrefix: string;  // « <think>\n » quand le GABARIT a ouvert la réflexion (Qwen 3.5, LFM3), sinon ''
}

// `messages` = l'historique AVANT ce tour (l'état React du rendu qui a envoyé le message).
export function buildTurnPrompt(messages: Message[], modelText: string, modelArchType: ArchType, reflectionLevel: ReflectionLevel, systemPrompt: string): TurnPrompt {
  // Filter out errors and welcome message for prompt history
  const prevHistory = messages
    .filter(m => !m.isError && m.id !== 'welcome')
    .map(m => ({ role: m.role, content: m.content }));

  // Qwen 3.5 : son gabarit OUVRE la réflexion (« <think>\n »). « Direct » passe par la convention
  // « /no_think » que formatPrompt traduit en bloc vide — ajouter un 2e bloc derrière, comme pour
  // Qwen 3, laisserait le premier ouvert et la réflexion s'afficherait en clair.
  const q35Direct = (modelArchType === 'qwen35' || modelArchType === 'lfm3') && reflectionLevel === 'off'; // LFM3 : même convention
  const chatHistory = [...prevHistory, { role: 'user' as const, content: q35Direct ? `${modelText} /no_think` : modelText }];
  let prompt = formatPrompt(chatHistory, modelArchType, systemPrompt);

  // Reflection budget (reasoning models only). 'off' prefills an empty <think></think> so the
  // model answers directly; otherwise we allow `thinkBudget` tokens of reasoning, then force a
  // close. Non-reasoning archs ignore all of this (thinkBudget stays 0).
  // Le budget de réponse (maxTokens) est STRICTEMENT DÉCOUPLÉ du budget de réflexion :
  // le modèle dispose de l'intégralité de maxTokens pour sa réponse une fois <think> fermé.
  const isReasoning = modelArchType === 'deepseek' || modelArchType === 'qwen3' || modelArchType === 'qwen35' || modelArchType === 'lfm3'; // <think> natif, même budget
  const thinkBudget = isReasoning ? THINK_BUDGETS[reflectionLevel] : 0;
  if (isReasoning && reflectionLevel === 'off' && !q35Direct) prompt += '<think>\n\n</think>\n\n';
  // Qwen 3.5 et LFM3 : le gabarit OUVRE lui-même la réflexion, le texte généré commence donc DANS le
  // bloc, sans « <think> ». Sans le lui rendre, l'aperçu des 16 premiers tokens concluait « réponse
  // directe » : budget de réflexion jamais appliqué, plafond de réponse décompté dès la réflexion,
  // raisonnement affiché comme réponse avec un « </think> » littéral, et renvoyé tel quel dans
  // l'historique (stripReasoning ne voit pas de bloc).
  const thinkPrefix = isReasoning && reflectionLevel !== 'off' && /<think>\s*$/.test(prompt) ? '<think>\n' : '';
  return { prompt, q35Direct, isReasoning, thinkBudget, thinkPrefix };
}

// ── Kill-switches de diagnostic (régression device-specific, surtout mobile) ─

export interface TurnFlags {
  tokCacheOn: boolean; // ?tokcache=0 → tokenisation complète à chaque tour
  kvReuseOn: boolean;  // ?kvreuse=0  → session neuve à chaque message
  gpuTopkOn: boolean;  // ?gputopk=0  → sampling CPU plein-vocab (readback complet des logits)
}

export function turnFlags(engine: Engine['activeEngine']): TurnFlags {
  const dbg = new URLSearchParams(window.location.search);
  return {
    tokCacheOn: dbg.get('tokcache') !== '0',
    kvReuseOn: dbg.get('kvreuse') !== '0',
    // GPU top-k désactivable par URL ET auto-désactivé si le self-test l'a jugé cassé sur ce GPU
    // (topKOk=false → repli CPU plein-vocab, plus lent mais toujours correct).
    gpuTopkOn: dbg.get('gputopk') !== '0' && engine?.topKOk !== false,
  };
}

// ── Tokenisation ────────────────────────────────────────────────────────────

export type TokCache = { tok: unknown; prompt: string; tokens: number[] } | null;

// 1. Encode prompt. transformers v4 returns input_ids as a BigInt64Array, so coerce each
// id to a plain Number — the WebGPU engine indexes with it (BigInt × Number would throw).
// Cache inter-tours (tokCacheRef) : si le prompt courant étend celui du tour précédent, seul
// le delta est tokenisé (add_special_tokens:false — les spéciaux éventuels sont déjà dans le
// préfixe caché). Le token à la couture peut différer de la tokenisation canonique (fusion BPE
// à travers la frontière) mais décode EXACTEMENT le même texte, et le préfixe KV compare `fed`
// à nos propres ids → cohérent par construction. Tout mismatch (conv chargée, injection web au
// tour passé, régénération) retombe sur la tokenisation complète. Kill-switch : ?tokcache=0.
export async function tokenizePrompt(activeTokenizer: Tokenizer, prompt: string, modelArchType: ArchType, tokCacheRef: Ref<TokCache>, tokCacheOn: boolean): Promise<number[]> {
  const toIds = (enc: { input_ids: { data: ArrayLike<number | bigint> } }) =>
    Array.from(enc.input_ids.data, (v) => Number(v));
  const tokCache = tokCacheRef.current;
  let promptTokens: number[];
  if (tokCacheOn && tokCache && tokCache.tok === activeTokenizer && prompt.length > tokCache.prompt.length && prompt.startsWith(tokCache.prompt)) {
    const delta = await activeTokenizer(prompt.slice(tokCache.prompt.length), { add_special_tokens: false });
    promptTokens = tokCache.tokens.concat(toIds(delta));
  } else {
    // add_special_tokens : FAUX quand le template écrit déjà le début de séquence (llama3
    // « <|begin_of_text|> », mistral3 « <s> ») — sinon le tokenizer en ajoute un SECOND et la
    // sortie part en charabia (cf. templateWritesBos). Vrai partout ailleurs : les templates
    // ChatML/Gemma comptent justement sur le tokenizer pour le poser.
    promptTokens = toIds(await activeTokenizer(prompt, { add_special_tokens: !templateWritesBos(modelArchType) }));
  }
  // Gemma est très sensible au <bos> (id 2) en tête : son template ne l'ajoute pas et le tokenizer
  // ne le fait pas toujours. Sans lui, Gemma part en rambling incohérent. On l'ajoute si absent.
  if (modelArchType === 'gemma' && promptTokens[0] !== 2) {
    promptTokens.unshift(2);
    console.warn('[brimkern] Gemma : <bos> (2) absent du prompt → ajouté en tête.');
  }
  // Mémorise la tokenisation APRÈS l'éventuel <bos> (le préfixe string reste valable : au tour
  // suivant, les tokens cachés commencent déjà par 2 → le check ci-dessus ne double rien).
  tokCacheRef.current = { tok: activeTokenizer, prompt, tokens: promptTokens };
  return promptTokens;
}

// ── Réutilisation du cache KV ───────────────────────────────────────────────

export type KvSession = { model: unknown; sessionId: string; fed: number[] } | null;

// 2. Prefill phase — incrémental : on ne (re)calcule que les tokens ABSENTS du cache KV.
// Au tour N, le prompt = préfixe déjà en cache (tours précédents) + nouveau tour → coût
// O(nouveau message) au lieu de O(historique entier). Sur mobile (~10 t/s de prefill), le
// re-prefill complet doublait le temps de réponse dès le 2e message.
// `kvSessRef.current` reçoit la session du tour, dont `fed` (le MÊME tableau, que generateReply
// complète au fil du prefill et du décodage : même interrompu, ce qui est payé reste réutilisable).
export function planKvReuse(kvSessRef: Ref<KvSession>, activeModel: ChatModel, promptTokens: number[], flags: TurnFlags): { sessionId: string; fed: number[]; pastLen: number } {
  const { kvReuseOn, gpuTopkOn } = flags;
  const prevSess = kvSessRef.current;
  let sessionId = Date.now().toString();
  let fed: number[] = [];
  let pastLen = 0;
  if (kvReuseOn && prevSess && prevSess.model === activeModel && prevSess.fed.length > 0) {
    // Longueur du préfixe commun (≥1 token doit rester à prefill pour produire des logits).
    const nMax = Math.min(prevSess.fed.length, promptTokens.length - 1);
    let L = 0;
    while (L < nMax && prevSess.fed[L] === promptTokens[L]) L++;
    // État récurrent (couches DeltaNet de Qwen 3.5) : il a déjà absorbé TOUT `fed` et ne se
    // rembobine pas. Reprendre à L < fed.length le laisserait contenir des tokens retirés du
    // prompt — réponses fausses sans erreur. Seule une continuation exacte est réutilisable.
    const rewindable = !(activeModel as { recurrentState?: boolean }).recurrentState;
    if (L > 0 && (rewindable || L === prevSess.fed.length)) { sessionId = prevSess.sessionId; fed = prevSess.fed.slice(0, L); pastLen = L; }
  }
  kvSessRef.current = { model: activeModel, sessionId, fed };
  console.log(`[kv] ${pastLen > 0 ? `session réutilisée — préfixe ${pastLen}/${promptTokens.length} tokens déjà en cache` : `session neuve — prefill complet (${promptTokens.length} tokens)`}${kvReuseOn ? '' : ' [réutilisation coupée par ?kvreuse=0]'} · sampling ${gpuTopkOn ? 'GPU top-k' : 'CPU plein-vocab [?gputopk=0]'}`);
  return { sessionId, fed, pastLen };
}

// ── Bandeau sous la réponse ─────────────────────────────────────────────────

// Bandeau diagnostic sous la réponse : ce qui a RÉELLEMENT tourné (précision, format KV,
// chemin de sampling, réutilisation du préfixe) — indispensable pour les tests mobiles.
// Honnêteté du bandeau : si le FICHIER est plus quantifié que la précision demandée (BRIK
// q4-natif affiché « int8 » via requantification), la qualité réelle est celle de la source.
export function runInfoLabel(activeModel: ChatModel, weightPrec: string, kvQuantOn: boolean, gpuTopkOn: boolean, pastLen: number, promptLen: number, webNote: string, t: T): string {
  const native = activeModel.nativePrecision;
  const capped = (native === 'q4' && weightPrec !== 'q4') || (native === 'q8' && (weightPrec === 'f16' || weightPrec === 'f32'));
  // BRIK mixte (attention q8 + corps q4) à sa précision native : « int8 » serait trompeur (le
  // corps est int4) et « int4 » injuste (la qualité mesurée ≈ int8) → étiquette dédiée. Un tier
  // choisi explicitement redevient uniforme et garde l'étiquette classique (source mixte).
  const mixedNative = activeModel.isMixedNative;
  // Modèle à précision fixée par le fichier (Gemma 4, Qwen 3.5) : il dit lui-même ce qui tourne.
  const fixedLabel = (activeModel as { precisionLabel?: string }).precisionLabel;
  const precLabel = fixedLabel ? fixedLabel : mixedNative && weightPrec === native
    ? t('mixed int8+int4', 'mixte int8+int4')
    : `${PREC_LABEL[weightPrec] ?? weightPrec}${capped ? ` (source ${mixedNative ? t('mixed', 'mixte') : PREC_LABEL[native]})` : ''}`;
  return `${precLabel}${kvQuantOn ? ' · KV int8' : ''} · ${gpuTopkOn ? 'top-k GPU' : 'top-k CPU'} · ${t('prefix', 'préfixe')} ${pastLen}/${promptLen}${webNote}`;
}

// ── Génération ──────────────────────────────────────────────────────────────

export interface ReplyArgs {
  activeModel: ChatModel;
  activeTokenizer: Tokenizer;
  modelArchType: ArchType;
  stopIds: Parameters<typeof isStopToken>[3];
  turn: TurnPrompt;
  reflectionLevel: ReflectionLevel;
  maxTokens: number;
  promptTokens: number[];
  sessionId: string;
  fed: number[];
  pastLen: number;
  gpuTopkOn: boolean;
  runInfo: string;
  signal: AbortSignal;
  t: T;
  show: (content: string) => void;
  update: (content: string, truncated: boolean, timings: Timings) => void;
  /** Décodage spéculatif DSpark du modèle, s'il a son drafter (Lfm3Model.dspark). */
  spec?: DsparkSpec | null;
}

// Prefill tuilé puis décodage jusqu'à la fin de tour, au plafond, à l'arrêt ou à la boucle. Lève
// une AbortError si l'arrêt tombe pendant le prefill, une Error sur des logits invalides. Se termine
// par un `update` complet (texte final + statistiques définitives).
export async function generateReply(a: ReplyArgs): Promise<void> {
  const { activeModel, activeTokenizer, modelArchType, stopIds, reflectionLevel, maxTokens, promptTokens, sessionId, fed, gpuTopkOn, t, show } = a;
  const { q35Direct, isReasoning, thinkBudget, thinkPrefix } = a.turn;
  // DSpark (ROADMAP § 34.8) : quand le modèle a son drafter, chaque tour de la boucle rend plusieurs
  // jetons au lieu d'un. Pas pour un modèle à réflexion (son budget force des jetons hors tirage).
  // Le KV du drafter doit couvrir TOUT le contexte : une session qu'il n'a pas suivie depuis le début
  // (drafter arrivé en cours de conversation) se relit donc une fois en entier.
  const spec = a.spec && !isReasoning ? a.spec : null;
  let pastLen = a.pastLen;
  if (spec && !spec.canContinue(sessionId, pastLen)) {
    console.log(`[dspark] session suivie sans le drafter : relecture complète (${promptTokens.length} tokens) au lieu du préfixe ${pastLen}`);
    pastLen = 0;
    fed.length = 0;
  }
  const runInfo = spec ? `${a.runInfo} · DSpark` : a.runInfo;
  const stats0 = spec ? { ...spec.stats } : null;
  const SPEC_K = 64; // candidats par ligne, comme topKKV
  const SPEC_DRAFTS = 5; // brouillons par tour : le meilleur réglage mesuré (§ 34.8, llama.cpp et nous)
  // Texte du tour tel que l'affichage et l'historique le voient : préfixé du « <think> » que le
  // gabarit a ouvert (cf. thinkPrefix). La queue brute de détection d'arrêt (tailRaw) n'en a pas besoin.
  const decodeTurn = async (ids: number[]): Promise<string> => thinkPrefix + await activeTokenizer.decode(ids, { skip_special_tokens: true });
  // Token ids that close the thinking phase (no BOS/specials), tokenized lazily on first use.
  let closeThinkIds: number[] | null = null;
  const getCloseThinkIds = async (): Promise<number[]> => {
    if (!closeThinkIds) {
      const enc = await activeTokenizer('\n</think>\n\n', { add_special_tokens: false });
      closeThinkIds = Array.from(enc.input_ids.data as ArrayLike<number | bigint>, (v) => Number(v));
    }
    return closeThinkIds;
  };
  let thinkClosed = !isReasoning || reflectionLevel === 'off';
  let answerStartIndex = thinkClosed ? 0 : -1;
  const newPromptTokens = promptTokens.slice(pastLen);

  const tPrefill0 = performance.now();

  // Sampling GPU-side (topKKV) : softcap + pénalité + top-K sur le GPU, seuls ~64 candidats
  // reviennent (512 o) au lieu du vocab entier (~600 Ko/token) — le plancher mobile.
  const recentIds = (toks: number[]) => [...new Set(toks.slice(-REPEAT_WINDOW))];
  // Prefill TUILÉ (même approche que LFM2, tranches de 128) : un prompt long en UNE soumission
  // GPU risquait le watchdog/device-lost (constaté en prod sur LFM2 >400 tokens), gonflait les
  // buffers de scratch, et ne permettait ni progression ni Stop. Les tranches intermédiaires ne
  // servent qu'à remplir le KV ; leur petit readback (top-k/logits du dernier token, ignoré)
  // borne chaque soumission. Chaque tranche complétée entre dans `fed` : même interrompu, le
  // prefill déjà payé est réutilisé au tour suivant (préfixe KV).
  const PREFILL_CHUNK = 128;
  const showPrefillProgress = newPromptTokens.length > PREFILL_CHUNK * 2;
  let currentToken = -1;
  for (let c = 0, feedPos = pastLen; ; c += PREFILL_CHUNK) {
    const chunk = newPromptTokens.slice(c, c + PREFILL_CHUNK);
    const isLast = c + PREFILL_CHUNK >= newPromptTokens.length;
    if (a.signal.aborted) throw new DOMException('aborted', 'AbortError');
    if (showPrefillProgress) {
      const doneToks = Math.min(c + chunk.length, newPromptTokens.length);
      show(t(`⏳ Reading the context: ${doneToks}/${newPromptTokens.length} tokens…`, `⏳ Lecture du contexte : ${doneToks}/${newPromptTokens.length} tokens…`));
    }
    if (spec) {
      // même tirage que topKKV, mais la tranche est aussi injectée dans le KV du drafter
      const row = await spec.prefill(chunk, feedPos, sessionId, isLast, recentIds(promptTokens), SAMPLING.repetitionPenalty, SPEC_K);
      if (isLast && row) currentToken = sampleFromTopK(row.ids, row.vals, SAMPLING);
    } else if (gpuTopkOn) {
      const pre = await activeModel.topKKV(chunk, feedPos, sessionId, recentIds(promptTokens), SAMPLING.repetitionPenalty);
      if (isLast) currentToken = sampleFromTopK(pre.ids, pre.vals, SAMPLING);
    } else {
      const logits = await activeModel.logitsKV(chunk, feedPos, sessionId);
      if (isLast) currentToken = sampleNextToken(logits, { ...SAMPLING, recentTokens: promptTokens.slice(-REPEAT_WINDOW) });
    }
    feedPos += chunk.length;
    fed.push(...chunk);
    if (isLast) break;
  }

  // Invalid token = NaN/garbage logits. The usual cause is numeric overflow at low precision —
  // Gemma especially (logit softcaps + large activations) overflows f16 (max 65504) → NaN. Give an
  // actionable message instead of the cryptic "token_ids must be a non-empty array" from decode().
  if (!Number.isInteger(currentToken) || currentToken < 0) {
    throw new Error(t(
      'The model produced invalid output (NaN logits). At f16 some models (e.g. Gemma, precision-sensitive) overflow: try the f32 (Quality) precision, or int8.',
      'Le modèle a produit une sortie invalide (logits NaN). En f16, certains modèles (ex. Gemma, sensible à la précision) débordent : essayez la précision f32 (Qualité), ou int8.',
    ));
  }

  const tPrefill1 = performance.now();
  const prefillTimeMs = tPrefill1 - tPrefill0;

  // Detokenize first token
  let assistantText = stripTurnMarkers(await decodeTurn([currentToken]));
  let loopCut = false; // vrai si la génération a été coupée sur une boucle de lignes répétées
  let stoppedNaturally = false; // vrai si le modèle a produit sa marque de fin de tour
  const generatedTokens = [currentToken];

  // Fenêtre de pénalité de répétition INCRÉMENTALE : l'ancien chemin recopiait
  // [...promptTokens, ...generatedTokens] + new Set À CHAQUE token (O(contexte) par token sur
  // le thread chaud). Ici : fenêtre glissante de REPEAT_WINDOW + comptes par id, O(1) par token.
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
  const penaltyIds = () => [...penaltyCounts.keys()];

  show(assistantText);

  // 3. Autoregressive decoding phase.
  // Perf mobile : l'ancien chemin re-détokenisait TOUTE la séquence et re-rendait toute la liste
  // de messages À CHAQUE token (O(n²) cumulé, sur le main thread, ENTRE deux soumissions GPU →
  // tout est sérialisé). Désormais : détection d'arrêt sur la queue seule (8 tokens ≈ 30+ chars,
  // les marqueurs font ≤ ~22), et affichage throttlé à ~8 Hz + rendu final complet.
  const tDecodeStart = performance.now();
  let stepCount = 1;
  let lastUiMs = 0;

  const pushUi = (text: string, truncated = false) => {
    const decodeElapsedMs = performance.now() - tDecodeStart;
    a.update(text, truncated, {
      info: runInfo,
      prompt_tokens: newPromptTokens.length,
      prompt_time_ms: prefillTimeMs,
      prompt_speed_ts: newPromptTokens.length / (prefillTimeMs / 1000),
      decode_tokens: stepCount,
      decode_time_ms: decodeElapsedMs,
      decode_speed_ts: (stepCount - 1) / (decodeElapsedMs / 1000),
      total_time_ms: prefillTimeMs + decodeElapsedMs,
    });
  };

  // Plafond global absolu de tokens générés (sécurité VRAM / watchdog). Le modèle bénéficie
  // de son budget de réflexion thinkBudget + son budget complet de réponse maxTokens.
  const maxTotalTokens = Math.min(4096, (thinkBudget || 0) + maxTokens + 512);

  // DSpark : jetons du dernier tour réellement gardés — un arrêt au milieu d'un tour (fin de tour,
  // plafond, boucle) rembobine l'état de conv sur eux seuls, pour que `fed` dise vrai au tour suivant.
  let kept = 0;
  decode: while (generatedTokens.length < maxTotalTokens) {
    if (a.signal.aborted) break;

    // Single token forward step utilizing the KV cache → GPU-side top-K (forward + softcap +
    // repetition penalty + selection in ONE submit, 512-byte readback), then CPU sampling over
    // the candidates — same math as the old full-logits path (?gputopk=0 falls back to it).
    // DSpark : un tour rend 1 à 6 jetons, chacun tiré par la cible elle-même (tirer puis comparer
    // au brouillon est exact) ; chacun passe ensuite par le même traitement qu'un jeton seul.
    const pos = promptTokens.length + stepCount - 1;
    let batch: number[];
    if (spec) {
      batch = await spec.step(currentToken, pos, sessionId, {
        B: SPEC_DRAFTS, K: SPEC_K, penalty: SAMPLING.repetitionPenalty, window: penaltyWindow.slice(), W: REPEAT_WINDOW,
        pick: (row) => sampleFromTopK(row.ids, row.vals, SAMPLING),
      });
      kept = 0;
    } else if (gpuTopkOn) {
      const step = await activeModel.topKKV([currentToken], pos, sessionId, penaltyIds(), SAMPLING.repetitionPenalty);
      batch = [sampleFromTopK(step.ids, step.vals, SAMPLING)];
    } else {
      batch = [sampleNextToken(await activeModel.logitsKV([currentToken], pos, sessionId), {
        ...SAMPLING,
        recentTokens: penaltyWindow.slice(),
      })];
    }
    for (const nextToken of batch) {
      kept++;
      fed.push(currentToken);

      currentToken = nextToken;
      generatedTokens.push(currentToken);
      pushPenalty(currentToken);
      stepCount++;

      // Queue brute (marqueurs de tour non filtrés) pour la détection d'arrêt — coût constant.
      const tailRaw: string = await activeTokenizer.decode(generatedTokens.slice(-8), { skip_special_tokens: true });

      // Modèles avec réflexion : suivi de la transition pensée -> réponse.
      if (isReasoning && !thinkClosed) {
        if (tailRaw.includes('</think>')) {
          thinkClosed = true;
          answerStartIndex = generatedTokens.length;
        } else if (thinkBudget > 0 && generatedTokens.length >= thinkBudget) {
          // Budget de réflexion atteint sans fermeture spontanée : on force la fermeture </think>
          const rawText = await decodeTurn(generatedTokens);
          if (rawText.includes('</think>') || !rawText.includes('<think>')) {
            thinkClosed = true; // fermé tout seul (ou jamais ouvert) → plus rien à forcer
            answerStartIndex = generatedTokens.length;
          } else {
            thinkClosed = true;
            await activeModel.logitsKV([currentToken], promptTokens.length + generatedTokens.length - 1, sessionId);
            fed.push(currentToken);
            let closeLogits: Float32Array | null = null;
            for (const tk of await getCloseThinkIds()) {
              const p = promptTokens.length + generatedTokens.length;
              generatedTokens.push(tk);
              pushPenalty(tk);
              closeLogits = await activeModel.logitsKV([tk], p, sessionId);
              fed.push(tk);
            }
            currentToken = sampleNextToken(closeLogits!, {
              ...SAMPLING,
              recentTokens: penaltyWindow.slice(),
            });
            generatedTokens.push(currentToken);
            pushPenalty(currentToken);
            stepCount = generatedTokens.length;
            answerStartIndex = generatedTokens.length;
            assistantText = stripTurnMarkers(await decodeTurn(generatedTokens));
            show(assistantText);
            continue decode;
          }
        } else if (generatedTokens.length >= 16) {
          // Si après 16 tokens aucun <think> n'est apparu, le modèle a répondu directement
          const preview = await decodeTurn(generatedTokens.slice(0, 16));
          if (!preview.includes('<think>')) {
            thinkClosed = true;
            answerStartIndex = 0;
          }
        }
      }

      // Mode direct de LFM3 : son « </think> » orphelin est une fin de réponse (cf. finDirecteSurThink).
      if (q35Direct && finDirecteSurThink(modelArchType) && tailRaw.includes('</think>')) {
        while (generatedTokens.length && (await activeTokenizer.decode(generatedTokens.slice(-8), { skip_special_tokens: true })).includes('</think>')) generatedTokens.pop();
        stoppedNaturally = true;
        break decode;
      }

      // Check for stop tokens — scan the raw tail (markers can be ~22 chars wide). Les ids
      // déclarés par le FICHIER passent en premier : la table par architecture s'oublie (cf.
      // declaredStopIds), le manifeste, lui, est toujours là.
      if (isStopToken(currentToken, tailRaw.slice(-48), modelArchType, stopIds)) {
        stoppedNaturally = true;
        break decode;
      }

      // Plafond de réponse : une fois la réflexion fermée, le modèle dispose du budget maxTokens.
      if (thinkClosed) {
        const answerTokens = generatedTokens.length - (answerStartIndex >= 0 ? answerStartIndex : 0);
        if (answerTokens >= maxTokens) {
          break decode; // plafond maxTokens atteint
        }
      }

      // Affichage throttlé (~8 Hz) : décodage complet + re-render seulement à ce rythme.
      const nowMs = performance.now();
      if (nowMs - lastUiMs > 120) {
        lastUiMs = nowMs;
        assistantText = stripTurnMarkers(await decodeTurn(generatedTokens));
        pushUi(assistantText);
      }

      // Garde-fou anti-BOUCLE. La pénalité de répétition agit token par token : elle n'empêche pas
      // un petit modèle de recopier une LIGNE entière indéfiniment. Vu en vrai (2026-08-13) :
      // « Source : https://fr.wikipedia.org/wiki/Mark_Ruffalo » répétée quinze fois d'affilée après
      // qu'un extrait web avait été injecté dans le prompt. On coupe dès qu'une même ligne non
      // triviale sort 3 fois — mieux vaut une réponse courte qu'un mur de copies (et ça économise
      // des tokens de décodage sur un appareil léger). Vérifié une fois sur 24 tokens, pas à chaque
      // token : le décodage complet coûte, et une boucle se voit largement dans cette fenêtre.
      if (generatedTokens.length % 24 === 0) {
        const soFar = stripTurnMarkers(await decodeTurn(generatedTokens));
        const lines = soFar.split('\n').map((l) => l.trim()).filter((l) => l.length > 12);
        if (lines.length >= 3) {
          const counts = new Map<string, number>();
          for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
          const worst = Math.max(...counts.values());
          if (worst >= 3) {
            console.warn(`[chat] boucle détectée (une ligne répétée ${worst}×) : génération coupée`);
            loopCut = true;
            break decode;
          }
        }
      }
      if (generatedTokens.length >= maxTotalTokens) break decode;
    }
  }

  if (spec) {
    spec.keep(kept);
    spec.finish();
    const st = spec.stats, s0 = stats0!;
    const rounds = st.rounds - s0.rounds, drafted = st.drafted - s0.drafted, acc = st.accepted - s0.accepted;
    if (rounds) console.log(`[dspark] ${rounds} tours · ${acc}/${drafted} brouillons acceptés (${(100 * acc / drafted).toFixed(1)} %) · ${(generatedTokens.length / rounds).toFixed(2)} jetons/tour`);
  }

  // Plafond atteint sans que le modèle ait produit sa fin de tour : la réponse est COUPÉE.
  // `stoppedNaturally` est posé par la sortie sur stop token ; sinon on marque le message.
  const hitCap = !stoppedNaturally && !loopCut;

  // Rendu final complet + stats définitives (la boucle s'arrête presque toujours entre deux
  // ticks d'affichage — sans ça, la fin du message manquerait).
  assistantText = stripTurnMarkers(await decodeTurn(generatedTokens));
  // Boucle coupée : on retire aussi les copies déjà produites (garder « Source : … » quinze fois
  // n'apporte rien) en dédupliquant les lignes consécutives identiques.
  if (loopCut) {
    const seen = new Set<string>();
    assistantText = assistantText.split('\n').filter((l) => {
      const k = l.trim();
      if (k.length <= 12) return true;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).join('\n').trimEnd();
  }
  // <think> jamais refermé sur un message POSÉ : quel que soit ce qui a arrêté la génération
  // (stop token émis en pleine réflexion — vu sur un petit modèle avec un long system prompt —,
  // garde-fou anti-boucle, plafond), il n'y a AUCUNE réponse à afficher. Sans ce marquage, la
  // bulle restait figée sur « Réflexion… » pour toujours, sans note ni issue (2026-08-14).
  // `truncated` déclenche la note « Réponse coupée » + le bouton Continuer, et le rendu affiche
  // le raisonnement interrompu en bloc repliable (cf. renderMessageContent).
  const thinkUnclosed = assistantText.includes('<think>') && !assistantText.includes('</think>');
  pushUi(assistantText, hitCap || thinkUnclosed);
}
