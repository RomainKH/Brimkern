"use client";

// L'APPLICATION de chat. Elle était `src/app/page.tsx`, donc servie à la racine : le produit et sa
// présentation partageaient une URL, et l'accueil du chat devait faire les deux métiers (vendre le
// moteur ET charger un modèle). Depuis le 2026-08-13 la racine est une landing et ce composant est
// monté par /chat et /fr/chat — un seul rendu, deux URLs, la langue venant du LocaleProvider.
// L'écran d'accueil ci-dessous reste : il est ce qu'on voit en arrivant dans l'app sans modèle.

import { useState, useEffect, useLayoutEffect, useRef, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Zap, Trash2, CheckCircle, AlertCircle,
  Menu, X, Sparkles,
  Info, ShieldCheck, Database, ArrowRight,
  Plus, MessageSquare, ChevronDown, HardDrive, Settings, RefreshCw, Image as ImageIcon
} from 'lucide-react';
import { cachedModelUrls, pruneRedundantRanges } from '@/lib/storage';
import { TOKENIZER_PRESETS, findPresetByUrl, type ArchType } from '@/lib/presets';
import { cacheUrl } from '@/lib/hfCacheKey';
import { stripTurnMarkers, formatPrompt, isStopToken, declaredStopIds, templateWritesBos, THINK_BUDGETS, type ReflectionLevel, finDirecteSurThink } from '@/lib/chatFormat';
import { MOBILE_BRIK_URL, QWEN_MOBILE_BRIK_URL, IMAGE_BRIK, VIDEO_BRIK, VIDEO_MOTION, VIDEO_STEPS_DEFAULT, VIDEO_INTERP_DEFAULT, LTX_BRIK, TAESD_DECODER, SD_TURBO_REV, pickAutoPrecision, PREC_LABEL } from '@/lib/modelCatalog';
import { sampleNextToken, sampleFromTopK } from '@/lib/webgpu/sampling';
import { detectCalcs, formatCalc, currentDateLine } from '@/lib/localTools';
import { listConversations, type Conversation } from '@/lib/chatStore';
import StoragePanel from './StoragePanel';
import OptionsPanel from './OptionsPanel';
import SkillsPanel from './SkillsPanel';
import { listCustomSkills, builtinSkills, type Skill } from '@/lib/skillStore';
import { useT, useLocale, useHref } from '@/lib/i18n';
import { useGpuCapability } from '@/lib/useGpuCapability';
import { metric, metricOnce } from '@/lib/metrics';
import { sampleRate, type RateWindow, type TransferRate } from '@/lib/transferRate';
import { parseDeeplink, parseModelInput, resolveHfModel } from '@/lib/deeplink';
import HfModelInput from './HfModelInput';
import { markModelUsed, evictStaleModels } from '@/lib/modelUsage';
import ByLine from './ByLine';
import GithubMark from './GithubMark';
import ThemeToggle from './ThemeToggle';
import Link from 'next/link';
import BrandMark from './BrandMark';
import { useModelEngine } from './useModelEngine';
import { ModelBrowserModal } from './ModelBrowserModal';
import { Composer } from './Composer';
import type { QuickModelOption } from './QuickModelPicker';
import { ChatMessages } from './ChatMessages';
import { useConversations } from './useConversations';
import { planImage, isNativeHighRes, type ImageGenerator, type ImageRatio, type ImageQuality } from '@/lib/webgpu/diffusion/imageGen';
import type { VideoGenerator } from '@/lib/webgpu/video/videoGen';
import type { WebGpuEngine as WebGpuEngineT } from '@/lib/webgpu/kernels';
import type { VisionSession as VisionSessionT } from '@/lib/webgpu/vision/qwen2vl';
import { nextMsgId } from './ids';
import { CONTEXT_SOFT_CAP, approxTokens, type PastedAttachment, type QueuedMessage } from './composer-shared';
import type { Message } from './types';

// Decoding params for the chat loop. Greedy argmax loops on small quantized models; a repetition
// penalty + light sampling keeps replies varied and breaks the "same sentence forever" failure.
// Tightened from (0.7 / 40 / 0.9): a 0.5B Qwen is heavily Chinese-trained, so at higher temp/top-p a
// stray CJK token occasionally survives the tail and lands mid-answer in a Latin-script reply. Lower
// temp + tighter top-k/top-p cut that tail. Won't fully vanish (it's model capacity), but far rarer.
const SAMPLING = { temperature: 0.6, topK: 30, topP: 0.85, repetitionPenalty: 1.15 } as const;
const REPEAT_WINDOW = 64; // how many recent tokens the repetition penalty looks back over

// Sentinel "model URL" marking a conversation as an image (text→image) session, so auto-resume loads
// the image model instead of trying to fetch it as an LLM (no real URL — PRESET_MODELS won't match it).
const IMAGE_MODEL_URL = 'sdturbo://image';
// Sentinel des conversations VISION (Qwen2-VL) : pas d'auto-rechargement (~2,3 Go), la conv se
// rouvre en lecture et un nouveau tour repart d'un contexte neuf (les pixels ne sont pas persistés).
const VISION_MODEL_URL = 'qwen2vl://vision';
// Sentinel des conversations VIDÉO (AnimateDiff) : comme l'image, la conv se rouvre en LECTURE
// (posters persistés) sans recharger le pipeline (~1,5 Go) — le mode se relance à la demande.
const VIDEO_MODEL_URL = 'animatediff://video';


// Advisory context budget (CONTEXT_SOFT_CAP) + the cheap ~4 chars/token estimate (approxTokens) and
// the PastedAttachment shape live in ./composer-shared so <Composer> and the page agree on them.
// Not a hard model limit (Qwen2.5 trains to 32k, Llama3.2 to 128k) — it's the point past which a
// small in-browser model loses coherence and prefill gets slow (attention is O(seq²)); we warn,
// never block.

// A paste longer than this collapses into an attachment chip instead of flooding the composer
// (à la Claude Code's "pasted text"). Purely a composer-UX convenience: the full content is still
// concatenated into the message and sent to the model on submit — it does NOT reduce context.
const PASTE_COLLAPSE_CHARS = 800;

// Suggested starter prompts — built through t() so the card AND the prompt sent to the model follow
// the active locale. Adapted to the loaded model's MODALITY: an image generator gets image prompts,
// a vision model gets "describe the attached image" prompts, a chat LLM gets the text defaults.
type PromptMode = 'text' | 'image' | 'video' | 'vision';
const SUGGESTED_PROMPTS = (t: (en: string, fr: string) => string, mode: PromptMode = 'text') => {
  if (mode === 'image') return [
    { title: t('Cozy landscape', 'Paysage cosy'), text: t('A cozy wooden cabin by a lake at sunset, warm golden light, digital painting, highly detailed.', "Une cabane en bois cosy au bord d'un lac au coucher du soleil, lumière dorée chaude, peinture numérique, très détaillé.") },
    { title: t('Cute character', 'Personnage mignon'), text: t('A cute red fox wearing a wool scarf, soft studio lighting, adorable, highly detailed illustration.', "Un adorable renard roux portant une écharpe en laine, éclairage studio doux, illustration très détaillée.") },
    { title: t('Abstract art', 'Art abstrait'), text: t('Abstract flowing shapes in red and cream, minimalist elegant composition, smooth gradients.', 'Formes fluides abstraites en rouge et crème, composition minimaliste et élégante, dégradés doux.') },
  ];
  if (mode === 'video') return [
    { title: t('Running fox', 'Renard qui court'), text: t('A red fox running through a snowy forest, cinematic, soft light.', 'Un renard roux qui court dans une forêt enneigée, cinématique, lumière douce.') },
    { title: t('Ocean waves', 'Vagues océanes'), text: t('Ocean waves rolling onto a beach at golden hour, gentle motion.', "Des vagues qui roulent sur une plage à l'heure dorée, mouvement doux.") },
    { title: t('City rain', 'Pluie en ville'), text: t('Rain falling on a neon-lit city street at night, reflections on wet asphalt.', 'La pluie sur une rue éclairée au néon la nuit, reflets sur l’asphalte mouillé.') },
  ];
  if (mode === 'vision') return [
    // Cliquer REMPLIT le champ (au lieu d'envoyer) : un modèle vision a besoin d'une image jointe
    // d'abord — cf. le call-site qui bascule sur setUserInput en mode vision.
    { title: t('Describe the image', "Décrire l'image"), text: t('Describe this image in detail.', 'Décris cette image en détail.') },
    { title: t('Extract the text', 'Extraire le texte'), text: t('Read and transcribe all the text visible in this image.', 'Lis et retranscris tout le texte visible dans cette image.') },
    { title: t('Ask about it', 'Poser une question'), text: t('What is happening in this image?', "Que se passe-t-il dans cette image ?") },
  ];
  return [
    { title: t('Explain WebGPU', 'Expliquer le WebGPU'), text: t("Explain what WebGPU is and why running matrix computations directly in WGSL in the browser is revolutionary.", "Explique-moi ce qu'est WebGPU et en quoi le fait d'exécuter des calculs matriciels directement en WGSL dans le navigateur est révolutionnaire.") },
    { title: t('Write Python code', 'Écrire du code Python'), text: t('Write a simple Python script that sorts a list of users by descending score.', "Rédige un script Python simple qui trie une liste d'utilisateurs par score décroissant.") },
    { title: t('Creative ideas', 'Idées créatives'), text: t('Suggest 3 innovative project concepts using local AI in the browser.', "Propose-moi 3 concepts de projets innovants utilisant l'IA locale dans le navigateur.") },
  ];
};


// Exemples cliquables du champ « n'importe quel modèle » de l'accueil : des dépôts VÉRIFIÉS en ligne
// (un exemple mort serait la pire première impression pour un visiteur venu de Hugging Face).
const HOME_HF_EXAMPLES = [
  { label: 'Qwen3 0.6B (GGUF)', value: 'Qwen/Qwen3-0.6B-GGUF' },
  { label: 'Gemma 3 270M (GGUF)', value: 'unsloth/gemma-3-270m-it-GGUF' },
  { label: 'LFM2.5 230M (.brik)', value: 'romainkh14/LFM2.5-230M_BRIK' },
];

// Débit + temps restant d'un transfert — « 120 Mo / 359 Mo » ou « 63 % » sans vitesse ni ETA est
// anxiogène sur un fichier de centaines de Mo, et illisible sur plusieurs Go : un 7B q4 met des
// minutes, et rien à l'écran ne dit lesquelles. Fenêtre glissante de 8 s, parce que le débit
// instantané d'un CDN fluctue trop pour une ETA qui ne saute pas. La fenêtre est remise à zéro
// quand la progression RECULE : c'est le signe d'une nouvelle phase (ou d'un autre transfert qui
// réutilise le même affichage), et garder les échantillons d'avant donnerait un débit négatif.
// Rendu `null` tant que deux échantillons ne couvrent pas 0,5 s — mieux vaut pas d'estimation
// qu'une estimation absurde sur le premier paquet.
// Partagé par les DEUX surfaces qui affichent une progression : l'écran de chargement et la ligne
// de préchargement d'arrière-plan.
// A fenced code block with its own "copy code" button (copies just this block, not the whole
// message). Local copied-state so each block's button is independent.

function App() {
  const t = useT();
  // Liens internes préfixés par la locale (voir useHref) : rester dans sa langue en naviguant.
  const href = useHref();
  const { locale, setLocale } = useLocale();
  // Model loader tab (browse vs import). Engine/model/loading/precision/form state lives in useModelEngine.

  // Tokenizer selection
  const [selectedTokenizerId, setSelectedTokenizerId] = useState<string>(TOKENIZER_PRESETS[0].id);
  const [modelArchType, setModelArchType] = useState<ArchType>('qwen');
  
  // Écrans étroits / tactiles — déclaré TÔT : maxTokens et systemPrompt ci-dessous en dépendent.
  const [isMobile, setIsMobile] = useState<boolean>(false);

  // Plafond de tokens de réponse (hors réflexion <think>).
  // Par défaut : 1536 sur bureau (assez pour une réponse structurée/code sans coupure intempestive),
  // 512 sur mobile. Configurable dans Réglages / Options avancées et persisté dans localStorage.
  const [customMaxTokens, setCustomMaxTokens] = useState<number | null>(null);
  const maxTokens = customMaxTokens ?? (isMobile ? 512 : 1536);

  // Skills: reusable system-prompt presets (built-ins + the user's custom ones, persisted). The
  // active skill's content IS the system prompt used for generation.
  const [customSkills, setCustomSkills] = useState<Skill[]>([]);
  const [activeSkillIds, setActiveSkillIds] = useState<string[]>(['default']); // multiple skills can be combined
  const [skillsOpen, setSkillsOpen] = useState<boolean>(false);
  const allSkills = [...builtinSkills(locale), ...customSkills];
  const activeSkills = activeSkillIds.map((id) => allSkills.find((s) => s.id === id)).filter(Boolean) as Skill[];
  // Selected skills' instructions are concatenated into the system prompt (compose several personas).
  // Outils locaux (calcul exact + date du jour injectés dans le prompt) : 100 % hors réseau → ON
  // par défaut. Lecture des liens collés : passe par r.jina.ai (réseau) → OFF par défaut.
  // Déclarés ICI car systemPrompt (ci-dessous) dépend de localToolsOn.
  const [localToolsOn, setLocalToolsOn] = useState<boolean>(true);
  const [urlReadOn, setUrlReadOn] = useState<boolean>(false);
  // Raisonnement des modèles « thinking » : MASQUÉ par défaut (il occupait le haut de chaque réponse
  // alors que c'est la réponse qui compte). Le réglage le rend lisible pour qui veut le voir.
  const [showReasoning, setShowReasoning] = useState<boolean>(false);
  const systemPrompt = (activeSkills.map((s) => s.content).join('\n\n') || 'You are a helpful AI assistant.') +
    // Mobile : concision imposée, dans la langue de la page (2026-10-07 : elle n'existait qu'en
    // français, une consigne qui risquait de tirer les réponses vers le français sur l'UI anglaise —
    // risque non mesuré). ~500 caractères ≈
    // 160 tokens ≈ 25 s à ~6 t/s de décodage — la lecture reste agréable et le téléphone ne chauffe
    // pas une minute par réponse. Stable sur la session → le préfixe KV reste réutilisable.
    (isMobile ? t('\nAnswer concisely: 500 characters at most, get to the point. Only go into detail when explicitly asked.', '\nRéponds de façon concise : 500 caractères maximum, va à l\'essentiel. Ne détaille que si on te le demande explicitement.') : '') +
    // Outil « date » : les petits modèles n'ont aucune notion du jour courant. Stable sur la
    // journée → le préfixe KV du system prompt reste réutilisable entre les tours.
    // Ligne dans la langue de la page, comme dateSystemLine du SDK : « Date du jour » restait en
    // français dans le prompt de l'UI anglaise (relevé le 2026-12-07 dans une réflexion de Qwen 3.5).
    (localToolsOn ? t(`\n(Today's date: ${currentDateLine('en')}.)`, `\n(Date du jour : ${currentDateLine('fr')}.)`) : '');
  const toggleSkill = (id: string) => setActiveSkillIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  
  const [cachedUrls, setCachedUrls] = useState<Set<string>>(new Set()); // model URLs whose bytes are cached locally (→ "dispo" checkmark)
  // Models the user added by URL (custom GGUF / streamed .brik) — shown in the library so they can be
  // reloaded in one click. Persisted to localStorage. (Local file imports have no reloadable URL.)
  const [userModels, setUserModels] = useState<{ url?: string; name: string; kind: 'gguf' | 'brik' | 'local' }[]>([]);
  const [browseOpen, setBrowseOpen] = useState<boolean>(false); // "Parcourir les modèles" modal
  // When set, the chat is in IMAGE mode: prompts go to this generator instead of the LLM token loop.
  // The real SD-Turbo pipeline (CLIP → UNet int8 → TAESD), lazy-loaded by loadImageModel.
  const [imageGen, setImageGen] = useState<ImageGenerator | null>(null);
  // Mode VIDÉO (AnimateDiff-Lightning sur pile SD 1.5, desktop) : prompt → clip WebM. Chargé par
  // loadVideoModel (§ 3 P2 — l'onglet produit du labo /video-test). Exclusif des autres modes.
  const [videoGen, setVideoGen] = useState<VideoGenerator | null>(null);
  // Moteur du mode vidéo : AnimateDiff (SD 1.5, 256 px, ~10 s) ou LTX-Video 2B (384×256 à 25 im/s, ~22 s).
  const [videoEngine, setVideoEngine] = useState<'animatediff' | 'ltx'>('animatediff');
  // Frames uniques du clip, réglées depuis le composer (?vframes= reste prioritaire, pour les bancs).
  // 16 = ~1,3 s de mouvement unique, bouclé à ~10 s au montage.
  const [videoFrames, setVideoFrames] = useState<number>(16);
  // Capacité du GPU : elle décide de la résolution d'image par défaut (cf. loadImageModel).
  const gpuCap = useGpuCapability(isMobile);
  // Annulation d'une génération image/vidéo : levée depuis le callback de progression (cf. plus bas).
  const genCancelRef = useRef(false);
  const CANCEL = '__brimkern_cancel__';
  const [customModelOpen, setCustomModelOpen] = useState<boolean>(false);
  const pendingAutoPromptRef = useRef<string | null>(null);
  const [visionSession, setVisionSession] = useState<VisionSessionT | null>(null);
  // Image jointe au prochain message (data URL) + son aperçu réduit pour la bulle utilisateur.
  // `dataUrl` = pixels PLEINS (ce que le ViT reçoit) ; `preview` = aperçu affiché et persisté.
  // w/h décrivent l'original (utile au ViT), previewW/H l'aperçu — les confondre faisait annoncer
  // 4032×3024 pour une image de 512 px de large.
  const [pendingImage, setPendingImage] = useState<{ dataUrl: string; preview: string; w: number; h: number; previewW: number; previewH: number } | null>(null);
  // État KV de la conversation vision : convId lié, session engine, tokens déjà préfillés, et les
  // ids générés au tour précédent pas encore poussés dans le cache (le stop-token ou le dernier
  // token échantillonné) — re-préfillés en tête du tour suivant.
  const visionKvRef = useRef<{ convId: string | null; sess: string; fed: number; pending: number[] }>({ convId: null, sess: '', fed: 0, pending: [] });
  // Image quality = latent side per generation (16/32/64/128). Default 512px on capable desktop.
  const [imageSize, setImageSize] = useState<number>(32);
  const [imageRatio, setImageRatio] = useState<ImageRatio>('1:1');
  const [imageQuality, setImageQuality] = useState<ImageQuality>('standard');
  // PLAFOND de résolution de la machine. 512² sur téléphone = pic VRAM (activations + TAESD) qui
  // fait reprendre le GPU par l'OS en pleine génération — blocage silencieux constaté, d'où le
  // plafond dur historique à 256px sur mobile. 384px n'a jamais été mesuré sur ce même axe : on ne
  // relève pas ce plafond sans chiffres. Le sélecteur ne propose que les résolutions ≤ plafond, et
  // planImage rabat de toute façon ce qui passerait par une autre porte (URL, réglage persisté).
  const imageCeiling: ImageQuality = isMobile ? 'draft' : 'fhd';
  const [upscalingId, setUpscalingId] = useState<string | null>(null);
  const [advOpen, setAdvOpen] = useState<boolean>(false); // "Options avancées (dév)" accordion — collapsed by default
  // Thinking budget for reasoning models (see THINK_BUDGETS). Only surfaced when a reasoning model
  // (deepseek arch) is loaded; ignored otherwise.
  const [reflectionLevel, setReflectionLevel] = useState<ReflectionLevel>('medium');
  
  // Chat States
  const [messages, setMessages] = useState<Message[]>([]);
  const [userInput, setUserInput] = useState<string>('');
  // Large pastes collapsed into chips (see PASTE_COLLAPSE_CHARS) — kept out of the textarea but
  // concatenated into the outgoing message on send.
  const [attachments, setAttachments] = useState<PastedAttachment[]>([]);
  // File d'attente des messages soumis pendant qu'une réponse est en cours de calcul
  const [messageQueue, setMessageQueue] = useState<QueuedMessage[]>([]);
  const stoppedByUserRef = useRef<boolean>(false);

  const handleRemoveQueued = (id: string) => {
    setMessageQueue(prev => prev.filter(m => m.id !== id));
  };

  const handleEditQueued = (id: string) => {
    const item = messageQueue.find(m => m.id === id);
    if (!item) return;
    setMessageQueue(prev => prev.filter(m => m.id !== id));
    setUserInput(item.text);
    if (item.attachments?.length) setAttachments(item.attachments);
    if (item.pendingImage) setPendingImage(item.pendingImage);
    textareaRef.current?.focus();
  };

  const handleClearQueue = () => {
    setMessageQueue([]);
  };

  // Conversation history. Only currentConvId lives here — the model engine needs it and the on-mount
  // auto-resume needs the engine's loader, so owning it here keeps the two hooks from going circular.
  // The list, persistence, and handlers live in useConversations (created after useModelEngine below).
  const [currentConvId, setCurrentConvId] = useState<string | null>(null);

  // UI states
  // Sidebar : le premier rendu vaut TOUJOURS `true`, comme le HTML prérendu. Lire localStorage ici
  // faisait diverger le premier rendu client du HTML statique quand la sidebar était fermée, et React
  // 19 ne « absorbe » pas ça : il lève #418 et REGÉNÈRE tout l'arbre côté client (suppressHydrationWarning
  // ne fait taire que l'avertissement d'un nœud, il ne réconcilie rien). Mesuré : erreur présente avec
  // brimkern-sidebar='0', absente à '1' ou sans la clé. Invisible en dev, parce que le script pré-paint
  // `beforeInteractive` du layout n'y pose pas la classe.
  // Rien n'est perdu : l'état persisté s'applique juste en dessous, en useLayoutEffect — AVANT le
  // premier paint, donc l'état intermédiaire n'est jamais peint et aucune transition ne se déclenche.
  // Et le tout premier paint (avant même l'hydratation) est couvert par le verrou CSS du layout
  // (html.sb-closed, `transition: none`).
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(true);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  // Accueil « navigateur incompatible » : copie du lien de la page pour le rouvrir dans Chrome/Edge.
  // Les WebView in-app (Reddit, X…) n'exposent pas toujours navigator.clipboard → repli execCommand.
  const [linkCopied, setLinkCopied] = useState<boolean>(false);
  const copyPageLink = async () => {
    const url = window.location.origin + window.location.pathname;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } finally { document.body.removeChild(ta); }
    }
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 2500);
  };
  const [benchRunning, setBenchRunning] = useState<boolean>(false);
  const [showAllModels, setShowAllModels] = useState<boolean>(false); // mobile: reveal the heavy models the picker hides by default
  const [modelQuery, setModelQuery] = useState<string>(''); // search box over the preset model grid
  const [storageOpen, setStorageOpen] = useState<boolean>(false); // storage-management modal
  const [optionsOpen, setOptionsOpen] = useState<boolean>(false); // settings modal (Réglages)
  // Journal des étapes de chargement affiché dans l'overlay (télécharger/quantifier/valider…) : les
  // étapes s'empilent, une progression (« Téléchargement 120/359 Mo ») remplace sa propre ligne.
  const [loadingLog, setLoadingLog] = useState<string[]>([]);
  // GPU power regime (thermal duty cycle of image generation) — set in the Réglages panel, persisted.
  const [gpuDuty, setGpuDuty] = useState<number>(0.6);
  // Recherche web opt-in (Réglages → Web & outils) : OFF par défaut — quand actif, la question de
  // l'utilisateur (elle seule) est envoyée à Wikipédia et les extraits sont injectés dans le prompt.
  const [webSearchOn, setWebSearchOn] = useState<boolean>(false);
  // Le thème vit désormais dans useTheme()/ThemeToggle (partagé avec la landing, cf. src/lib/useTheme.ts).

  // Refs
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  // KV réutilisé entre les tours d'une conversation : `fed` = les token ids EXACTEMENT envoyés au
  // cache KV (positions 1:1). Le prompt du tour suivant partage un long préfixe avec `fed` (template
  // append-only) → on ne re-prefill que le suffixe. `model` garde l'identité du modèle : s'il change,
  // le cache GPU n'existe plus → session neuve obligatoire (sinon attention sur des K/V vides).
  const kvSessRef = useRef<{ model: unknown; sessionId: string; fed: number[] } | null>(null);
  // Cache de tokenisation inter-tours : formatPrompt étant append-only, le prompt du tour N est un
  // préfixe STRICT (string) du prompt du tour N+1 → on ne tokenise que le delta (réponse précédente
  // + nouveau tour), O(nouveau) au lieu de O(historique entier) (~50-200 ms/message sur mobile).
  // `tok` = identité du tokenizer (changement de modèle → cache invalide). Voir handleSendMessage.
  const tokCacheRef = useRef<{ tok: unknown; prompt: string; tokens: number[] } | null>(null);
  // Préchargement du modèle mobile en arrière-plan (voir l'effet dédié) : avancement en cours pour
  // les tuiles, « déjà téléchargé » pour l'étiquette, contrôleur pour l'annulation.
  // On garde les OCTETS et non le pourcentage seul : c'est ce qui permet d'en tirer un débit et un
  // temps restant (useTransferRate). Un « 63 % » qui n'avance pas ne dit pas s'il reste dix
  // secondes ou dix minutes.
  const [prefetchBytes, setPrefetchBytes] = useState<{ loaded: number; total: number; rate: TransferRate | null } | null>(null);
  const prefetchRateWin = useRef<RateWindow>([]);
  const prefetchPct = prefetchBytes ? Math.min(99, Math.round((prefetchBytes.loaded / prefetchBytes.total) * 100)) : null;
  const prefetchRate = prefetchBytes?.rate ?? null;
  const [prefetchDone, setPrefetchDone] = useState(false);
  const prefetchCtl = useRef<AbortController | null>(null);
  const uiRestored = useRef(false);

  // Restore UI flags that should survive a page navigation (this client page unmounts when you go to
  // /convert or /changelog). One-time, ref-guarded read on mount — same pattern as the theme adopt.
  // Sidebar : l'état persisté s'applique en useLayoutEffect — AVANT le premier paint post-montage —
  // sinon elle se peint ouverte puis se ferme sous les yeux de l'utilisateur (retour de /changelog,
  // hydratation). Le tout premier paint (HTML statique, pré-hydratation) est couvert par le script
  // pré-paint du layout (html.sb-closed + verrou CSS), retiré plus bas une fois React synchronisé.
  useLayoutEffect(() => {
    try {
      const sb = localStorage.getItem('brimkern-sidebar');
      if (sb !== null) setIsSidebarOpen(sb === '1');
    } catch { /* localStorage unavailable */ }
  }, []);

  useEffect(() => {
    if (uiRestored.current) return;
    uiRestored.current = true;
    // Le verrou CSS pré-paint n'est plus nécessaire : React affiche maintenant le bon état.
    document.documentElement.classList.remove('sb-closed');
    try {
      const sk = localStorage.getItem('brimkern-skills');
      if (sk) { const arr = JSON.parse(sk); if (Array.isArray(arr) && arr.length) setActiveSkillIds(arr); }
      const um = localStorage.getItem('brimkern-usermodels');
      if (um) { const arr = JSON.parse(um); if (Array.isArray(arr)) setUserModels(arr); }
      const gd = parseFloat(localStorage.getItem('brimkern-gpu-duty') || '');
      if (gd > 0 && gd <= 1) setGpuDuty(gd);
      if (localStorage.getItem('brimkern-websearch') === '1') setWebSearchOn(true);
      if (localStorage.getItem('brimkern-localtools') === '0') setLocalToolsOn(false);
      if (localStorage.getItem('brimkern-urlread') === '1') setUrlReadOn(true);
      if (localStorage.getItem('brimkern-showreasoning') === '1') setShowReasoning(true);
      const mt = parseInt(localStorage.getItem('brimkern-maxtokens') || '', 10);
      if ([512, 1024, 1536, 2048, 4096].includes(mt)) setCustomMaxTokens(mt);
    } catch { /* localStorage unavailable */ }
  }, []);

  // Persist those flags whenever they change (no setState here → safe in an effect).
  useEffect(() => { try { localStorage.setItem('brimkern-sidebar', isSidebarOpen ? '1' : '0'); } catch { /* ignore */ } }, [isSidebarOpen]);
  useEffect(() => { try { localStorage.setItem('brimkern-skills', JSON.stringify(activeSkillIds)); } catch { /* ignore */ } }, [activeSkillIds]);
  useEffect(() => { try { localStorage.setItem('brimkern-usermodels', JSON.stringify(userModels)); } catch { /* ignore */ } }, [userModels]);
  useEffect(() => { try { localStorage.setItem('brimkern-gpu-duty', String(gpuDuty)); } catch { /* ignore */ } }, [gpuDuty]);
  useEffect(() => { try { localStorage.setItem('brimkern-websearch', webSearchOn ? '1' : '0'); } catch { /* ignore */ } }, [webSearchOn]);
  useEffect(() => { try { localStorage.setItem('brimkern-localtools', localToolsOn ? '1' : '0'); } catch { /* ignore */ } }, [localToolsOn]);
  useEffect(() => { try { localStorage.setItem('brimkern-urlread', urlReadOn ? '1' : '0'); } catch { /* ignore */ } }, [urlReadOn]);
  useEffect(() => { try { localStorage.setItem('brimkern-showreasoning', showReasoning ? '1' : '0'); } catch { /* ignore */ } }, [showReasoning]);
  useEffect(() => {
    if (customMaxTokens !== null) {
      try { localStorage.setItem('brimkern-maxtokens', String(customMaxTokens)); } catch { /* ignore */ }
    }
  }, [customMaxTokens]);

  // Record a URL-loaded model (custom GGUF or streamed .brik) into the library, deduped — so it can be
  // reloaded later in one click. Presets already live in the library, so they're skipped.
  const rememberUserModel = (url: string, kind: 'gguf' | 'brik') => {
    const u = url.trim();
    // findPresetByUrl : une conversation d'avant l'épinglage rouvre le preset sous `/resolve/main/`.
    if (!u || findPresetByUrl(u)) return;
    setUserModels((prev) => prev.some((m) => m.url === u) ? prev : [{ url: u, name: u.split('/').pop() || u, kind }, ...prev].slice(0, 20));
  };
  // Record a locally-imported model (no reloadable URL — its tile re-opens the file picker), deduped by name.
  const rememberLocalModel = (name: string) => {
    if (!name) return;
    setUserModels((prev) => prev.some((m) => m.kind === 'local' && m.name === name) ? prev : [{ name, kind: 'local' as const }, ...prev].slice(0, 20));
  };
  // A model URL counts as cached if any cache entry starts with it — streamed .brik are cached per byte
  // RANGE under `url?__brik=…` keys, so an exact Set.has(url) would miss them. Used for the badge,
  // auto-resume, and cache→library pruning so all three agree.
  // `cacheUrl` : un preset épinglé à un SHA le 2026-11-12 garde ses plages sous `/resolve/main/`.
  const isCached = (url?: string) => !!url && [...cachedUrls].some((c) => c.startsWith(cacheUrl(url)));

  // Pipelines IMAGE réellement téléchargés (UNet + CLIP intégraux), pour le badge des cartes image.
  // ⚠️ Le test par PRÉFIXE ci-dessus ne suffit PAS ici, et le banc image-cache.mjs l'a prouvé : lire
  // l'en-tête d'un BRIK laisse deux plages en cache (`?__brik=0-11`, `?__brik=0-102769`), donc un
  // fichier seulement SONDÉ passait pour téléchargé — et c'est justement la sonde de cette
  // vérification qui les écrit. On garde donc le préfixe comme PRÉ-FILTRE gratuit (rien en cache =
  // rien à demander au réseau) et on tranche avec le test exact par plages.
  const [imgPipelineCached, setImgPipelineCached] = useState<Record<'sdturbo' | 'sdxs', boolean>>({ sdturbo: false, sdxs: false });
  // Idem pour la VIDÉO : trois BRIK (UNet + motion + CLIP, 1,53 Go). Pas d'équivalent pour la VISION
  // — son mmproj se charge par spans COALESCÉS calculés à la lecture de l'en-tête GGUF, il n'existe
  // donc aucune notion de « intégralement en cache » pour ce fichier. Sa carte annonce son poids,
  // sans badge : un badge sur une information partielle serait exactement le mensonge qu'on vient de
  // retirer aux cartes image.
  const [videoPipelineCached, setVideoPipelineCached] = useState<boolean>(false);
  const [ltxPipelineCached, setLtxPipelineCached] = useState<boolean>(false);
  const refreshImagePipelineCache = async () => {
    const src = await import('@/lib/webgpu/source');
    const next = { sdturbo: false, sdxs: false };
    for (const k of ['sdturbo', 'sdxs'] as const) {
      const { taesd, brik } = resolveImageModel(k);
      if (!isCached(brik.unet) || !isCached(brik.clip)) continue;   // zéro requête dans le cas courant
      next[k] = (await src.imageModelCacheState({ unet: brik.unet, clip: brik.clip, taesd })).heavy;
    }
    setImgPipelineCached(next);
    const vidPresent = isCached(VIDEO_BRIK.unet) && isCached(VIDEO_BRIK.motion) && isCached(VIDEO_BRIK.clip);
    setVideoPipelineCached(vidPresent ? (await src.videoModelCacheState(VIDEO_BRIK)).heavy : false);
    const ltxPresent = isCached(LTX_BRIK.t5) && isCached(LTX_BRIK.transformer) && isCached(LTX_BRIK.decoder);
    setLtxPipelineCached(ltxPresent ? (await Promise.all([LTX_BRIK.t5, LTX_BRIK.transformer, LTX_BRIK.decoder].map((u) => src.imageBrikCacheComplete(u)))).every(Boolean) : false);
  };
  // Keep the library in sync with the cache: after a Storage-panel clear, drop URL models whose bytes
  // are gone (local entries stay — they were never cached). Re-reads the cache to refresh badges too.
  const handleCacheChanged = async () => {
    const fresh = await cachedModelUrls().catch(() => new Set<string>());
    setCachedUrls(fresh);
    refreshImagePipelineCache().catch(() => { /* cache indisponible : badge au pire absent */ });
    setUserModels((prev) => prev.filter((m) => m.kind === 'local' || (m.url && [...fresh].some((c) => c.startsWith(m.url!)))));
  };

  // Model engine + loading lifecycle (WebGPU engine, model/tokenizer, loading/precision/form state +
  // all loader paths). Returned with the SAME names the component used, so call sites are unchanged.
  const {
    modelState, setModelState, errorMsg, setErrorMsg, webGpuSupported,
    loadingStep, setLoadingStep, loadingProgress, setLoadingProgress,
    activeEngine, activeModel, activeTokenizer,
    loadedModelName, loadedModelUrl,
    modelMetadata, weightPrec, setWeightPrec, kvQuantOn, setKvQuantOn, modelIsBrik, autoPrec, setAutoPrec,
    selectedFile, setSelectedFile,
    autoConvert, setAutoConvert, convertTier, setConvertTier, isDragging,
    handleDragOver, handleDragLeave, handleDrop, handleFileChange,
    handleLoadModelFromUrl: engineLoadFromUrl, handleLoadLocalModel: engineLoadLocal,
    handleStreamBrik: engineStreamBrik, handleUnloadModel, loadLocalBrikFromCache,
  } = useModelEngine({
    isMobile, setIsSidebarOpen, setBrowseOpen, currentConvId, setMessages,
    rememberUserModel, rememberLocalModel, setCachedUrls, selectedTokenizerId, setSelectedTokenizerId,
    modelArchType, setModelArchType,
  });

  // Ids d'arrêt DÉCLARÉS par le modèle chargé (EOS / fin de tour du GGUF). Ils priment sur la table
  // par architecture, qui s'oublie à chaque nouvelle famille — SmolLM3 n'y figurait pas et
  // continuait sa réponse en inventant le tour suivant (« … Paris. user Can you tell me… »).
  const stopIds = declaredStopIds((modelMetadata as { metadata?: Record<string, unknown> } | null)?.metadata);

  // Leaving image mode when an LLM loads: the chat routes on `imageGen` (message → image), so a
  // text model loaded OVER an active image session MUST clear it — otherwise « ça va ? » under Qwen
  // still generates an image (bug du 5 juil.). dispose() destroys the pipeline's GPUDevice (~1 Go
  // de poids résidents) — sinon cette VRAM reste occupée sous le LLM.
  const leaveImageMode = () => {
    imageGen?.dispose?.();
    setImageGen(null);
  };
  // Même exigence pour le mode vidéo : le pipeline (UNet + motion + CLIP + TAESD, ~1,5 Go de VRAM)
  // doit être libéré quand un autre mode se charge par-dessus.
  const leaveVideoMode = () => {
    videoGen?.dispose?.();
    setVideoGen(null);
  };
  // Même exigence pour le mode vision : un LLM/image chargé par-dessus doit libérer ses ~2,6 Go.
  const leaveVisionMode = () => {
    visionSession?.dispose();
    setVisionSession(null);
    setPendingImage(null);
    visionKvRef.current = { convId: null, sess: '', fed: 0, pending: [] };
  };
  // Les presets peuvent pointer un .brik (poids pré-quantifiés streamés) : router vers le streamer.
  const handleLoadModelFromUrl = (url: string) => { leaveImageMode(); leaveVideoMode(); leaveVisionMode(); return url.endsWith('.brik') ? engineStreamBrik(url) : engineLoadFromUrl(url); };
  const handleLoadLocalModel = () => { leaveImageMode(); leaveVideoMode(); leaveVisionMode(); return engineLoadLocal(); };
  const handleStreamBrik = (url: string, source?: string) => { leaveImageMode(); leaveVideoMode(); leaveVisionMode(); return engineStreamBrik(url, source); };

  // Conversation history: list, auto-save, and new/open/delete handlers. Depends on the engine above
  // (activeModel/loadedModel*) so it's created here. The page keeps the bridge mount-effect that wires
  // cache + listConversations + load-model-then-restore, via the hydrate/restore helpers it returns.
  const {
    conversations, setConversations,
    hydrateConversations, restoreConversation, beginConversation,
    handleNewChat, openConversation, handleDeleteConversation,
  } = useConversations({
    currentConvId, setCurrentConvId, messages, setMessages, modelState, setModelState,
    activeModel, loadedModelName, loadedModelUrl, selectedTokenizerId, setSelectedTokenizerId,
    modelArchType, setModelArchType,
    imageModel: visionSession ? { name: 'Qwen2-VL 2B (vision)', url: VISION_MODEL_URL }
      : videoGen ? { name: videoEngine === 'ltx' ? 'LTX-Video 2B (video)' : 'AnimateDiff (video)', url: VIDEO_MODEL_URL }
      : imageGen ? { name: imageGen.name, url: IMAGE_MODEL_URL } : null,
  });

  // Dev: expose a CLIP reference check in the console (window.__clipRef()) — runs the real CLIP via
  // transformers.js and compares to ours. Lazy-imported so it never touches the normal bundle.
  useEffect(() => {
    (window as any).__clipRef = () => import('@/lib/webgpu/diffusion/clipRef').then((m) => m.validateClipVsRef());
    // Vision Qwen2-VL (chantier V1/V2 — pas encore d'UI) :
    // __mmproj(url) inspecte un mmproj GGUF (tableau des tenseurs + config) ;
    // __vitTest() valide l'encodeur ViT complet (RoPE 2D, attention pleine, merger) vs réf CPU.
    (window as any).__mmproj = (url: string) => import('@/lib/webgpu/vision/mmproj').then((m) => m.inspectMmproj(url));
    // __visionChat(imageUrl, question?) : test V3 complet (LLM Q8 + mmproj + injection + décodage).
    (window as any).__visionChat = (img: string, q?: string) => import('@/lib/webgpu/vision/qwen2vl').then((m) => m.visionChatTest(img, q));
    (window as any).__vitTest = async () => {
      const [{ validateVit }, { WebGpuEngine }] = await Promise.all([
        import('@/lib/webgpu/vision/vit'), import('@/lib/webgpu/kernels'),
      ]);
      const e = new WebGpuEngine();
      if (!(await e.init())) return 'WebGPU indisponible';
      const fail = await validateVit(e);
      e.destroy();
      console.log(fail ? `[vit] self-test KO: ${fail}` : '[vit] self-test OK (rope_2d + encodeur + merger)');
      return fail ?? 'OK';
    };
    // __imageCache() : état du cache du pipeline image, PAR PIÈCE, avec les URLs réellement testées.
    // Sert le banc image-cache.mjs — et le diagnostic « pourquoi ça ne me propose pas le modèle que
    // j'ai déjà téléchargé ? », dont la réponse a été pendant dix jours « le test cherchait le TAESD
    // dans le mauvais bucket de Cache API » (source.ts, imageModelCacheState).
    (window as any).__imageCache = async () => {
      const { taesd, brik } = resolveImageModel();
      const src = await import('@/lib/webgpu/source');
      const state = await src.imageModelCacheState({ unet: brik.unet, clip: brik.clip, taesd });
      // Le détail des plages avec l'état : « il en manque » ne se diagnostique pas autrement.
      const [unetR, clipR] = await Promise.all([src.imageBrikRangeStatus(brik.unet), src.imageBrikRangeStatus(brik.clip)]);
      const compte = (r: { keys: string[]; hits: boolean[] }) => ({ total: r.keys.length, present: r.hits.filter(Boolean).length, keys: r.keys });
      return { urls: { unet: brik.unet, clip: brik.clip, taesd }, ...state, ranges: { unet: compte(unetR), clip: compte(clipR) } };
    };
    // __videoCache() : le même diagnostic pour le pipeline vidéo (UNet + motion + CLIP + TAESD).
    (window as any).__videoCache = async () => {
      const src = await import('@/lib/webgpu/source');
      const state = await src.videoModelCacheState(VIDEO_BRIK);
      const parts = await Promise.all((['unet', 'motion', 'clip'] as const).map((k) => src.imageBrikRangeStatus(VIDEO_BRIK[k])));
      return {
        urls: VIDEO_BRIK, ...state,
        ranges: Object.fromEntries((['unet', 'motion', 'clip'] as const).map((k, i) => [k, { total: parts[i].keys.length, present: parts[i].hits.filter(Boolean).length, keys: parts[i].keys }])),
      };
    };
    // __mmprojLoad(url) : CHRONOMÈTRE le chargement des poids du ViT (le vrai coût de la vision —
    // 512 plages en série + une vidange GPU par tenseur avant l'optimisation du 2026-08-12).
    // Retourne les secondes + la config lue, et libère tout. Sert de banc de non-régression.
    (window as any).__mmprojLoad = async (url: string) => {
      const [{ loadMmproj }, { WebGpuEngine }] = await Promise.all([
        import('@/lib/webgpu/vision/mmproj'), import('@/lib/webgpu/kernels'),
      ]);
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      const t0 = performance.now();
      const { cfg, w } = await loadMmproj(e, url, (s) => console.log('[mmproj]', s));
      const seconds = +((performance.now() - t0) / 1000).toFixed(1);
      // Empreinte du patch-embedding (seul tenseur qui reste côté CPU) : elle traverse le même
      // découpage par spans que tout le reste → identique avec et sans ?mmprojspans=0 = preuve
      // que le découpage rend exactement les mêmes octets que le chemin par-tenseur.
      let sum = 0;
      for (let i = 0; i < w.patchW.length; i++) sum += w.patchW[i] * (i % 97 + 1);
      e.destroy();
      console.log(`[mmproj] poids chargés en ${seconds} s`);
      return { seconds, layers: cfg.layers, dim: cfg.dim, outDim: cfg.outDim, patchSum: +sum.toFixed(3) };
    };
    // __selfValidate() : la validation des kernels (celle que subit tout chargement de modèle) sans
    // télécharger un modèle — sert au banc Chrome des changements de kernels. Retourne l'étape en
    // échec ou 'OK', plus l'état des gates NON BLOQUANTS (repli silencieux quand un driver les rate).
    (window as any).__selfValidate = async () => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      const ok = await e.selfValidate();
      const gates = {
        hasF16: e.hasF16, f16SharedOk: e.f16SharedOk, attnDecodeOk: e.attnDecodeOk,
        attnPrefillOk: e.attnPrefillOk, attnFullWgOk: e.attnFullWgOk, swaOk: e.swaOk,
        convTiledOk: e.convTiledOk, qShared2Ok: e.qShared2Ok,
        dequantQ3kOk: e.dequantQ3kOk, dequantQ41Ok: e.dequantQ41Ok,
      };
      const stage = e.validationFailure;
      e.destroy();
      console.log(ok ? '[selfValidate] OK' : `[selfValidate] KO à l'étape ${stage}`, gates);
      return { ok, stage, gates };
    };
    // __rifeOracle(base) : le réseau RIFE ENTIER contre la référence PyTorch (fichiers produits par le
    // script d'oracle du § 27, servis hors git sous /models/rife-oracle/). Rend les écarts max/moyen
    // par sortie et le temps d'une interpolation 256 px — le juge du portage, au-delà des briques.
    (window as any).__rifeOracle = async (base = '/models/rife-oracle/') => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { RifeInterpolator } = await import('@/lib/webgpu/video/rife');
      const { parseSafetensors } = await import('@/lib/safetensors');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      await e.selfValidate();
      if (!e.rifeOk) { e.destroy(); return { error: 'gate rifeOk tombé' }; }
      const f32 = async (n: string) => new Float32Array(await (await fetch(base + n)).arrayBuffer());
      const wbuf = await (await fetch(base + 'rife-4.26-f16.safetensors')).arrayBuffer();
      const rife = new RifeInterpolator(e, parseSafetensors(wbuf, { keepF16: true }));
      const [i0, i1, enc0, o05, o025] = await Promise.all(['in0.f32', 'in1.f32', 'enc0.f32', 'out_t05.f32', 'out_t025.f32'].map(f32));
      const H = 256, W = 256;
      const b0 = e.uploadGpu(i0), b1 = e.uploadGpu(i1);
      const f0 = rife.encode(b0, H, W), f1 = rife.encode(b1, H, W);
      const err = (a: Float32Array, b: Float32Array) => { let mx = 0, sum = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); mx = Math.max(mx, d); sum += d; } return { max: +mx.toFixed(5), mean: +(sum / a.length).toFixed(6) }; };
      const encErr = err(await e.readGpu(f0, 4 * H * W), enc0);
      await rife.interpolate(b0, b1, f0, f1, H, W, 0.5); // chauffe (compilation des pipelines)
      const t0 = performance.now();
      const g05 = await rife.interpolate(b0, b1, f0, f1, H, W, 0.5);
      const ms = performance.now() - t0;
      const g025 = await rife.interpolate(b0, b1, f0, f1, H, W, 0.25);
      const res = { encode: encErr, t05: err(g05, o05), t025: err(g025, o025), msParInterpolation: +ms.toFixed(1) };
      rife.dispose(); e.destroy();
      console.log('[rife] oracle', res);
      return res;
    };
    // __ltxDecoderOracle() : le décodeur vidéo LTX ENTIER contre PyTorch (petite forme 3×4×4 → 17×128×128,
    // fichiers de l'oracle hors git sous /models/ltx-oracle/, BRIK q8 sous /models/). Écarts par prise
    // intermédiaire, puis sur la vidéo. __ltxDecoderBench(T, H, W) : temps d'un décodage à la forme
    // cible (7×10×16 = 49 images 512×320) sur un latent aléatoire — le juge de faisabilité (§ feasibility).
    const ltxLoad = async (brik = '/models/ltx-vae-decoder-q8.brik') => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { LtxDecoder } = await import('@/lib/webgpu/video/ltxDecoder');
      const { brikImageToMap } = await import('@/lib/webgpu/diffusion/sdturbo');
      const e = new WebGpuEngine();
      if (!(await e.init())) throw new Error('WebGPU indisponible');
      await e.selfValidate();
      const t0 = performance.now();
      const { map } = await brikImageToMap(e, brik, (m) => console.log('[ltx]', m), 'LTX decoder');
      console.log(`[ltx] décodeur chargé en ${((performance.now() - t0) / 1000).toFixed(1)} s, ${map.size} tenseurs`);
      return { e, dec: new LtxDecoder(e, map) };
    };
    (window as any).__ltxDecoderOracle = async (base = '/models/ltx-oracle/', brik?: string) => {
      const { e, dec } = await ltxLoad(brik);
      const f32 = async (n: string) => new Float32Array(await (await fetch(base + n + '.f32')).arrayBuffer());
      const [inp, ref] = await Promise.all([f32('dec-in'), f32('dec-out')]);
      const err = (a: Float32Array, b: Float32Array) => { let mx = 0, sum = 0, ref = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); mx = Math.max(mx, d); sum += d; ref = Math.max(ref, Math.abs(b[i])); } return { max: +mx.toFixed(4), mean: +(sum / a.length).toFixed(5), refMax: +ref.toFixed(2) }; };
      const taps: Record<string, any> = {};
      const t0 = performance.now();
      const out = await dec.decode(inp, 3, 4, 4, undefined, (name, data) => { taps[name] = data; });
      const ms = performance.now() - t0;
      const res: Record<string, any> = { video: { ...err(out.data, ref), shape: [3, out.T, out.H, out.W] }, ms: +ms.toFixed(0) };
      // Localisation d'un écart : erreur MAX par position temporelle, ligne, colonne et par canal (données [C, T, H, W]).
      const where = (a: Float32Array, b: Float32Array, C: number, T: number, H: number, W: number) => {
        const byT = new Float32Array(T), byY = new Float32Array(H), byX = new Float32Array(W), byC = new Float32Array(C);
        for (let c = 0; c < C; c++) for (let t = 0; t < T; t++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = ((c * T + t) * H + y) * W + x, d = Math.abs(a[i] - b[i]);
          if (d > byT[t]) byT[t] = d; if (d > byY[y]) byY[y] = d; if (d > byX[x]) byX[x] = d; if (d > byC[c]) byC[c] = d;
        }
        const r = (v: Float32Array) => Array.from(v, (x) => +x.toFixed(3));
        const topC = Array.from(byC, (v, c) => [c, +v.toFixed(3)]).sort((p, q) => (q[1] as number) - (p[1] as number)).slice(0, 5);
        return { parT: r(byT), parY: r(byY), parX: r(byX), topCanaux: topC };
      };
      const dims: Record<string, number[]> = { conv_in: [1024, 3, 4, 4], mid_block: [1024, 3, 4, 4], 'up_blocks.0.upsamplers.0': [512, 5, 8, 8], 'up_blocks.0': [512, 5, 8, 8] };
      for (const n of ['conv_in', 'mid_block', 'up_blocks.0.upsamplers.0', 'up_blocks.0']) {
        try { const r = await f32('dec-tap-' + n.replace(/\./g, '_')); res[n] = { ...err(taps[n], r), ...where(taps[n], r, ...(dims[n] as [number, number, number, number])) }; } catch { res[n] = 'pas de prise'; }
      }
      res.videoWhere = where(out.data, ref, 3, out.T, out.H, out.W);
      dec.dispose(); e.destroy();
      console.log('[ltx] oracle', res);
      return res;
    };
    (window as any).__ltxDecoderBench = async (T = 7, H = 10, W = 16, runs = 2, brik?: string) => {
      const { e, dec } = await ltxLoad(brik);
      const lat = new Float32Array(128 * T * H * W).map(() => (Math.random() * 2 - 1));
      const times: number[] = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        const out = await dec.decode(lat, T, H, W);
        times.push(+((performance.now() - t0) / 1000).toFixed(1));
        if (r === 0) console.log(`[ltx] sortie ${out.T} images ${out.W}×${out.H}`);
      }
      dec.dispose(); e.destroy();
      const res = { latent: [128, T, H, W], secondes: times };
      console.log('[ltx] bench', res);
      return res;
    };
    // __ltxDitOracle() : le transformeur LTX ENTIER contre PyTorch (un forward, latent 2×4×6, texte de
    // l'oracle, t = 1000) — écarts après proj_in, blocs 0/13/27, norm_out et sur la sortie.
    (window as any).__ltxDitOracle = async (base = '/models/ltx-oracle-dit/', brik = '/models/ltx-transformer-light.brik', useRefRope = false) => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { LtxTransformer } = await import('@/lib/webgpu/video/ltxTransformer');
      const { brikImageToMap } = await import('@/lib/webgpu/diffusion/sdturbo');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      await e.selfValidate();
      const t0 = performance.now();
      const { map } = await brikImageToMap(e, brik, (m) => console.log('[ltx]', m), 'LTX transformer', undefined, LtxTransformer.isCpuTensor);
      console.log(`[ltx] transformeur chargé en ${((performance.now() - t0) / 1000).toFixed(1)} s, ${map.size} tenseurs`);
      const tr = new LtxTransformer(e, map);
      const f32 = async (n: string) => new Float32Array(await (await fetch(base + n + '.f32')).arrayBuffer());
      const meta = await (await fetch(base + 'meta.json')).json();
      const [lat, text, ref, tembRef, cosRef] = await Promise.all([f32('in-latent'), f32('in-text'), f32('out'), f32('temb'), f32('rope-cos')]);
      const sh = { T: meta.F, H: meta.H, W: meta.W }, S = sh.T * sh.H * sh.W, L = meta.mask_len;
      const err = (a: Float32Array, b: Float32Array) => { let mx = 0, sum = 0, ref = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); mx = Math.max(mx, d); sum += d; ref = Math.max(ref, Math.abs(b[i])); } return { max: +mx.toFixed(4), mean: +(sum / a.length).toFixed(5), refMax: +ref.toFixed(2) }; };
      const res: Record<string, any> = {};
      // Les deux morceaux CPU d'abord : embedder de temps et tables RoPE (cos complet [S, 2048] dans l'oracle).
      res.temb = err(tr.timeEmbed(meta.timestep).temb, tembRef);
      const tabs = tr.ropeTables(sh); const cosFull = new Float32Array(S * 2048);
      for (let i = 0; i < S * 1024; i++) { cosFull[2 * i] = tabs.cs[i]; cosFull[2 * i + 1] = tabs.cs[i]; }
      res.ropeCos = err(cosFull, cosRef);
      const ctx = tr.encodeText(text.subarray(0, L * 4096), L);
      // useRefRope : tables cos/sin de l'oracle (f32 torch) à la place des nôtres — isole l'arrondi des
      // tables du reste (kernels, ordre d'accumulation).
      if (useRefRope) { const sinRef = await f32('rope-sin'); for (let i = 0; i < S * 1024; i++) { tabs.cs[i] = cosRef[2 * i]; tabs.sn[i] = sinRef[2 * i]; } }
      const rope = { cs: e.uploadGpu(tabs.cs), sn: e.uploadGpu(tabs.sn) };
      const taps: Record<string, Float32Array> = {};
      const t1 = performance.now();
      const out = await tr.forward(lat, S, ctx, rope, meta.timestep, (n, d) => { taps[n] = d; });
      res.ms = +(performance.now() - t1).toFixed(0);
      for (const n of ['proj_in', 'transformer_blocks.0', 'transformer_blocks.13', 'transformer_blocks.27', 'norm_out']) {
        try { res[n] = err(taps[n], await f32('tap-' + n.replace(/\./g, '_'))); } catch { res[n] = 'pas de prise'; }
      }
      res.out = err(out, ref);
      e.releaseGpu([ctx.buf, rope.cs, rope.sn]); tr.dispose(); e.destroy();
      console.log('[ltx] oracle DiT', res);
      return res;
    };
    // __ltxDitBench(T, H, W) : un forward du transformeur à la forme cible (1120 jetons pour 512×320×49),
    // latent et texte aléatoires — le temps d'un pas de débruitage.
    (window as any).__ltxDitBench = async (T = 7, H = 10, W = 16, brik = '/models/ltx-transformer-light.brik') => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { LtxTransformer } = await import('@/lib/webgpu/video/ltxTransformer');
      const { brikImageToMap } = await import('@/lib/webgpu/diffusion/sdturbo');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      await e.selfValidate();
      const { map } = await brikImageToMap(e, brik, undefined, 'LTX transformer', undefined, LtxTransformer.isCpuTensor);
      const tr = new LtxTransformer(e, map), sh = { T, H, W }, S = T * H * W;
      const lat = new Float32Array(S * 128).map(() => Math.random() * 2 - 1), text = new Float32Array(32 * 4096).map(() => Math.random() - 0.5);
      const ctx = tr.encodeText(text, 32), tabs = tr.ropeTables(sh), rope = { cs: e.uploadGpu(tabs.cs), sn: e.uploadGpu(tabs.sn) };
      const times: number[] = [];
      for (let r = 0; r < 3; r++) {
        if (r === 1) e.profiler?.reset(); // la 1re passe paye la compilation des pipelines
        const t0 = performance.now(); await tr.forward(lat, S, ctx, rope, 1000); times.push(+((performance.now() - t0) / 1000).toFixed(2));
      }
      // Sous ?gpuprofile=1 : budget GPU par kernel sur les 2 passes chaudes (cf. gpuProfile.ts : les passes
      // courtes et nombreuses y sont SURESTIMÉES — il désigne quoi regarder, le juge reste le temps mural).
      let profil: any = null;
      if (e.profiler) { const r = await e.profiler.report(); profil = { totalMs: +r.totalMs.toFixed(0), passes: r.passes.slice(0, 12).map((p) => ({ name: p.name, calls: p.calls, ms: +p.totalMs.toFixed(0), part: +(p.share * 100).toFixed(1) })) }; }
      e.releaseGpu([ctx.buf, rope.cs, rope.sn]); tr.dispose(); e.destroy();
      const res = { jetons: S, secondesParPas: times, profil };
      console.log('[ltx] bench DiT', res);
      return res;
    };
    // __ltxGenerate() : la GÉNÉRATION ENTIÈRE dans l'onglet avec le texte de l'oracle (T5 pas encore porté) :
    // bruit → 7 pas du transformeur (calendrier distillé) → dénormalisation → bruit de décodage → décodeur.
    // Rend les temps et une planche de 8 images (data URL) à regarder.
    (window as any).__ltxGenerate = async (opts: { T?: number; H?: number; W?: number; seed?: number; base?: string } = {}) => {
      const { T = 7, H = 10, W = 16, seed = 42, base = '/models/ltx-oracle-dit/' } = opts;
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { LtxTransformer, tokensToLatent } = await import('@/lib/webgpu/video/ltxTransformer');
      const { LtxDecoder } = await import('@/lib/webgpu/video/ltxDecoder');
      const { brikImageToMap } = await import('@/lib/webgpu/diffusion/sdturbo');
      const { randnSeeded } = await import('@/lib/webgpu/diffusion/scheduler');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      await e.selfValidate();
      const t0 = performance.now();
      const { map: mt } = await brikImageToMap(e, '/models/ltx-transformer-light.brik', undefined, 'LTX transformer', undefined, LtxTransformer.isCpuTensor);
      const { map: md } = await brikImageToMap(e, '/models/ltx-vae-decoder-q8-v2.brik', undefined, 'LTX decoder');
      const tLoad = (performance.now() - t0) / 1000;
      const tr = new LtxTransformer(e, mt), dec = new LtxDecoder(e, md);
      const vaeMeta = await (await fetch(base + 'vae-meta.json')).json();
      const text = new Float32Array(await (await fetch(base + 'in-text.f32')).arrayBuffer());
      const L = (await (await fetch(base + 'meta.json')).json()).mask_len;
      const ctx = tr.encodeText(text.subarray(0, L * 4096), L);
      const sh = { T, H, W }, S = T * H * W;
      const SIG = [1.0, 0.9937, 0.9875, 0.9812, 0.975, 0.9094, 0.725];
      const t1 = performance.now();
      const stepTimes: number[] = []; let last = t1;
      const tokens = await tr.sample(randnSeeded(S * 128, seed), sh, ctx, SIG, () => { const n = performance.now(); stepTimes.push(+((n - last) / 1000).toFixed(2)); last = n; });
      const tDit = (performance.now() - t1) / 1000;
      let lat = tokensToLatent(tokens, sh, vaeMeta.latents_mean, vaeMeta.latents_std);
      const noise = randnSeeded(lat.length, seed + 7);
      lat = lat.map((v, i) => 0.975 * v + 0.025 * noise[i]);
      const t2 = performance.now();
      const vid = await dec.decode(lat, T, H, W);
      const tDec = (performance.now() - t2) / 1000;
      const c = document.createElement('canvas'); c.width = vid.W * 4; c.height = vid.H * 2; const g = c.getContext('2d')!;
      const F = vid.T, HW = vid.H * vid.W;
      for (let k = 0; k < 8; k++) {
        const f = Math.round(k * (F - 1) / 7), img = g.createImageData(vid.W, vid.H);
        for (let p = 0; p < HW; p++) { for (let ch = 0; ch < 3; ch++) img.data[p * 4 + ch] = Math.max(0, Math.min(255, (vid.data[(ch * F + f) * HW + p] + 1) * 127.5)); img.data[p * 4 + 3] = 255; }
        g.putImageData(img, (k % 4) * vid.W, Math.floor(k / 4) * vid.H);
      }
      const sheet = c.toDataURL('image/png');
      e.releaseGpu([ctx.buf]); tr.dispose(); dec.dispose(); e.destroy();
      const res = { chargement: +tLoad.toFixed(1), transformeur: +tDit.toFixed(1), pas: stepTimes, decodeur: +tDec.toFixed(1), total: +((performance.now() - t1) / 1000).toFixed(1), images: F, taille: `${vid.W}×${vid.H}`, sheet };
      console.log('[ltx] génération', { ...res, sheet: sheet.length + ' o' });
      return res;
    };
    // __ltxT5Oracle() : l'encodeur T5 ENTIER contre le forward manuel PyTorch (ids du prompt 0 de l'oracle),
    // écarts sur le plongement d'entrée, les blocs 0/11/23 et la sortie ; cosinus par jeton sur la sortie.
    (window as any).__ltxT5Oracle = async (base = '/models/ltx-oracle-t5/', brik = '/models/ltx-t5-light.brik', which = 0) => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const { LtxT5Encoder } = await import('@/lib/webgpu/video/ltxT5');
      const { brikImageToMap } = await import('@/lib/webgpu/diffusion/sdturbo');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      await e.selfValidate();
      const t0 = performance.now();
      const { map } = await brikImageToMap(e, brik, (m) => console.log('[ltx]', m), 'T5', undefined, LtxT5Encoder.isCpuTensor);
      const tLoad = (performance.now() - t0) / 1000;
      const enc = new LtxT5Encoder(e, map);
      const f32 = async (n: string) => new Float32Array(await (await fetch(base + n + '.f32')).arrayBuffer());
      const ids = Array.from(new Int32Array(await (await fetch(base + `ids${which}.i32`)).arrayBuffer()));
      const err = (a: Float32Array, b: Float32Array) => { let mx = 0, sum = 0, ref = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); mx = Math.max(mx, d); sum += d; ref = Math.max(ref, Math.abs(b[i])); } return { max: +mx.toFixed(4), mean: +(sum / a.length).toFixed(5), refMax: +ref.toFixed(2) }; };
      const taps: Record<string, Float32Array> = {};
      const t1 = performance.now();
      const out = await enc.encode(ids, (n, d) => { taps[n] = d; });
      const ms = performance.now() - t1;
      const res: Record<string, any> = { chargement: +tLoad.toFixed(1), ms: +ms.toFixed(0), valid: out.valid };
      for (const n of ['embed', 'block0', 'block11', 'block23']) { try { res[n] = err(taps[n], await f32(`tap${which}-${n}`)); } catch { res[n] = 'pas de prise'; } }
      const ref = await f32(`out${which}`); res.out = err(out.embeds, ref);
      let cmin = 1, csum = 0; for (let i = 0; i < out.valid; i++) { let ab = 0, aa = 0, bb = 0; for (let d = 0; d < 4096; d++) { const x = out.embeds[i * 4096 + d], y = ref[i * 4096 + d]; ab += x * y; aa += x * x; bb += y * y; } const c = ab / Math.sqrt(aa * bb); cmin = Math.min(cmin, c); csum += c; }
      res.cosinus = { moyen: +(csum / out.valid).toFixed(5), min: +cmin.toFixed(5) };
      enc.dispose(); e.destroy();
      console.log('[ltx] oracle T5', res);
      return res;
    };
    // __decodeBench(profil) : PLAFOND de décodage de nos kernels sur les formes d'un vrai modèle,
    // sans télécharger ses poids. Le décodage lit TOUS les poids par token (matmul-vecteur, m=1) :
    // on mesure donc les 7 matmuls d'UNE couche + la tête logits, puis on extrapole × nLayers. C'est
    // exact à la structure près (l'attention à contexte court est négligeable devant les projections)
    // et ça évite d'allouer 4 Go de VRAM pour répondre à « quel débit peut-on espérer ? ».
    // Sert à se situer face à un moteur concurrent : ex. WebLLM sur DeepSeek-R1-Distill-Qwen-7B
    // q4f16_1 mesuré chez Romain à 18,7 t/s de prefill et 14,0 t/s de décodage (2026-08-13).
    (window as any).__decodeBench = async (which: 'qwen7b' | 'qwen05b' | 'llama1b' = 'qwen7b', dtype: 'q4' | 'q8' = 'q4') => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const PROFILES: Record<string, { d: number; ffn: number; kv: number; layers: number; vocab: number; label: string }> = {
        // DeepSeek-R1-Distill-Qwen-7B = Qwen2 7B : 28 couches, GQA 28/4 têtes de 128.
        qwen7b: { d: 3584, ffn: 18944, kv: 512, layers: 28, vocab: 152064, label: 'Qwen2 7B (DeepSeek-R1-Distill)' },
        qwen05b: { d: 896, ffn: 4864, kv: 128, layers: 24, vocab: 151936, label: 'Qwen2.5 0.5B' },
        llama1b: { d: 2048, ffn: 8192, kv: 512, layers: 16, vocab: 128256, label: 'Llama 3.2 1B' },
      };
      const p = PROFILES[which];
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      const fill = (n: number, seed: number) => {
        const x = new Float32Array(n);
        let s = seed;
        for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; x[i] = (s / 4294967296) - 0.5; }
        return x;
      };
      // Les 7 projections d'une couche + la tête logits, en (k → n).
      const shapes = [
        { label: 'attn_q', k: p.d, n: p.d }, { label: 'attn_k', k: p.d, n: p.kv },
        { label: 'attn_v', k: p.d, n: p.kv }, { label: 'attn_o', k: p.d, n: p.d },
        { label: 'ffn_gate', k: p.d, n: p.ffn }, { label: 'ffn_up', k: p.d, n: p.ffn },
        { label: 'ffn_down', k: p.ffn, n: p.d },
      ];
      const a = fill(Math.max(p.d, p.ffn), 7);
      let layerMs = 0, layerParams = 0;
      const detail: any[] = [];
      for (const sh of shapes) {
        const wf32 = e.uploadGpu(fill(sh.k * sh.n, 13));
        const w = dtype === 'q8' ? e.f32ToQ8Gpu(wf32, sh.k * sh.n) : e.f32ToQ4Gpu(wf32, sh.k * sh.n);
        wf32.destroy?.();
        let ms = Infinity;
        for (let i = 0; i < 3; i++) ms = Math.min(ms, await e.benchMatmul(a.subarray(0, sh.k), w, 1, sh.k, sh.n, { iters: 20 }));
        for (const b of Object.values(w)) (b as any).destroy?.();
        layerMs += ms; layerParams += sh.k * sh.n;
        detail.push({ shape: `${sh.label} ${sh.k}→${sh.n}`, ms: +ms.toFixed(3) });
      }
      // Tête logits (vocab × d) : ~8 % des poids d'un 7B, pas négligeable au décodage.
      let headMs = 0;
      {
        const rows = Math.min(p.vocab, 40000); // mesurée sur une tranche, puis mise à l'échelle
        const wf32 = e.uploadGpu(fill(rows * p.d, 21));
        const w = dtype === 'q8' ? e.f32ToQ8Gpu(wf32, rows * p.d) : e.f32ToQ4Gpu(wf32, rows * p.d);
        wf32.destroy?.();
        let ms = Infinity;
        for (let i = 0; i < 3; i++) ms = Math.min(ms, await e.benchMatmul(a.subarray(0, p.d), w, 1, p.d, rows, { iters: 20 }));
        for (const b of Object.values(w)) (b as any).destroy?.();
        headMs = ms * (p.vocab / rows);
      }
      e.destroy();
      const perTokenMs = layerMs * p.layers + headMs;
      const bytesPerParam = dtype === 'q4' ? 0.5 + 4 / 32 : 1 + 2 / 32; // codes + échelles f16 par groupe de 32
      const weightBytes = (layerParams * p.layers + p.vocab * p.d) * bytesPerParam;
      const out = {
        model: p.label, dtype,
        layerMs: +layerMs.toFixed(2), headMs: +headMs.toFixed(2),
        perTokenMs: +perTokenMs.toFixed(1),
        tokensPerSec: +(1000 / perTokenMs).toFixed(1),
        weightsGB: +(weightBytes / 1e9).toFixed(2),
        effectiveGBps: +((weightBytes / 1e9) / (perTokenMs / 1000)).toFixed(1),
        detail,
      };
      console.log(`[decode] ${p.label} ${dtype} : ${out.tokensPerSec} tok/s théoriques (${out.perTokenMs} ms/token, ${out.weightsGB} Go lus → ${out.effectiveGBps} Go/s effectifs)`);
      return out;
    };
    // __prefillBench(profil, dtype, seq) : PLAFOND de PREFILL de nos kernels sur les formes d'un vrai
    // modèle — le pendant exact de __decodeBench, qui manquait. Sans lui on ne pouvait comparer notre
    // prefill 7B à celui d'un concurrent (18,7 tok/s mesurés sur WebLLM) qu'en chargeant réellement
    // 4,7 Go de poids : un banc de 20 minutes pour une question de 30 secondes.
    // Même décomposition qu'au décodage (les 7 projections d'UNE couche × nLayers), mais à m = seq
    // tokens d'un coup — c'est TOUTE la différence entre les deux régimes : ici les poids sont lus
    // une fois pour `seq` lignes, donc on est limité par le CALCUL, pas par la bande passante.
    // La tête logits reste à m=1 (on ne décode que la dernière position).
    // ⚠️ Plafond des MATMULS : attention (O(seq²)), normalisations et RoPE ne sont pas comptées —
    // même convention que __decodeBench, dont le plafond 14,4 t/s se traduisait par 9,6 t/s réels.
    (window as any).__prefillBench = async (which: 'qwen7b' | 'qwen05b' | 'llama1b' = 'qwen7b', dtype: 'q4' | 'q8' = 'q4', seq = 512) => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const PROFILES: Record<string, { d: number; ffn: number; kv: number; layers: number; vocab: number; label: string }> = {
        qwen7b: { d: 3584, ffn: 18944, kv: 512, layers: 28, vocab: 152064, label: 'Qwen2 7B (DeepSeek-R1-Distill)' },
        qwen05b: { d: 896, ffn: 4864, kv: 128, layers: 24, vocab: 151936, label: 'Qwen2.5 0.5B' },
        llama1b: { d: 2048, ffn: 8192, kv: 512, layers: 16, vocab: 128256, label: 'Llama 3.2 1B' },
      };
      const p = PROFILES[which];
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      const fill = (n: number, seed: number) => {
        const x = new Float32Array(n);
        let s = seed;
        for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; x[i] = (s / 4294967296) - 0.5; }
        return x;
      };
      const shapes = [
        { label: 'attn_q', k: p.d, n: p.d }, { label: 'attn_k', k: p.d, n: p.kv },
        { label: 'attn_v', k: p.d, n: p.kv }, { label: 'attn_o', k: p.d, n: p.d },
        { label: 'ffn_gate', k: p.d, n: p.ffn }, { label: 'ffn_up', k: p.d, n: p.ffn },
        { label: 'ffn_down', k: p.ffn, n: p.d },
      ];
      // L'activation d'entrée : seq lignes de k. Allouée une fois au plus grand k rencontré.
      const aBig = fill(seq * Math.max(p.d, p.ffn), 7);
      let layerMs = 0, layerFlops = 0;
      const detail: { shape: string; ms: number; gflops: number }[] = [];
      for (const sh of shapes) {
        const wf32 = e.uploadGpu(fill(sh.k * sh.n, 13));
        const w = dtype === 'q8' ? e.f32ToQ8Gpu(wf32, sh.k * sh.n) : e.f32ToQ4Gpu(wf32, sh.k * sh.n);
        wf32.destroy?.();
        let ms = Infinity;
        // Moins d'itérations qu'au décodage : une GEMM 512×3584×18944 dure des dizaines de ms, et
        // 20 répétitions dans un seul submit déclencheraient le chien de garde du GPU.
        for (let i = 0; i < 3; i++) ms = Math.min(ms, await e.benchMatmul(aBig.subarray(0, seq * sh.k), w, seq, sh.k, sh.n, { iters: 4 }));
        for (const b of Object.values(w)) (b as any).destroy?.();
        const flops = 2 * seq * sh.k * sh.n;
        layerMs += ms; layerFlops += flops;
        detail.push({ shape: `${sh.label} ${sh.k}→${sh.n}`, ms: +ms.toFixed(2), gflops: +((flops / 1e9) / (ms / 1000)).toFixed(1) });
      }
      let headMs = 0;
      {
        const rows = Math.min(p.vocab, 40000);
        const wf32 = e.uploadGpu(fill(rows * p.d, 21));
        const w = dtype === 'q8' ? e.f32ToQ8Gpu(wf32, rows * p.d) : e.f32ToQ4Gpu(wf32, rows * p.d);
        wf32.destroy?.();
        let ms = Infinity;
        for (let i = 0; i < 3; i++) ms = Math.min(ms, await e.benchMatmul(aBig.subarray(0, p.d), w, 1, p.d, rows, { iters: 20 }));
        for (const b of Object.values(w)) (b as any).destroy?.();
        headMs = ms * (p.vocab / rows);
      }
      e.destroy();
      const totalMs = layerMs * p.layers + headMs;
      const totalFlops = layerFlops * p.layers;
      const out = {
        model: p.label, dtype, seq,
        layerMs: +layerMs.toFixed(2), headMs: +headMs.toFixed(2),
        totalMs: +totalMs.toFixed(0),
        tokensPerSec: +(seq / (totalMs / 1000)).toFixed(1),
        gflops: +((totalFlops / 1e9) / (totalMs / 1000)).toFixed(0),
        detail,
      };
      console.log(`[prefill] ${p.label} ${dtype} seq=${seq} : ${out.tokensPerSec} tok/s théoriques (${out.totalMs} ms pour ${seq} tokens, ${out.gflops} GFLOP/s)`);
      return out;
    };
    // __gemmBench(mTokens, dtype) : banc A/B des GEMM du PREFILL sur des formes réelles d'un 0.5B —
    // le kernel tuilé + bloqué en registres (32×64, défaut dès m ≥ 32) contre son repli (f16 :
    // une ligne par thread ; q8/q4 : 4 lignes par invocation). dtype = 'f16' (défaut desktop), 'q8'
    // ou 'q4' (chemin des presets BRIK). Retourne par forme les ms des deux chemins, le rapport, les
    // GFLOP/s et l'écart relatif MAX entre les deux sorties (bruit de sommation attendu, ~1e-5).
    (window as any).__gemmBench = async (mTokens = 512, dtype: 'f16' | 'q8' | 'q4' = 'f16') => {
      const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
      const e = new WebGpuEngine();
      if (!(await e.init())) return { error: 'WebGPU indisponible' };
      if (dtype === 'f16' && !e.hasF16) return { error: 'shader-f16 absent sur ce GPU : chemin f16 inutilisé' };
      const shapes = [
        { label: 'attn qkv/o 1024→1024', k: 1024, n: 1024 },
        { label: 'ffn gate/up 1024→2816', k: 1024, n: 2816 },
        { label: 'ffn down 2816→1024', k: 2816, n: 1024 },
      ];
      const fill = (n: number, seed: number) => {
        const x = new Float32Array(n);
        let s = seed;
        for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; x[i] = (s / 4294967296) - 0.5; }
        return x;
      };
      const results: any[] = [];
      for (const sh of shapes) {
        const a = fill(mTokens * sh.k, 7), wt = fill(sh.n * sh.k, 13);
        // Le poids est quantifié SUR LE GPU (même chemin que la construction d'un modèle).
        const wf32 = e.uploadGpu(wt);
        const w = dtype === 'f16' ? e.uploadGpuF16(wt)
          : dtype === 'q8' ? e.f32ToQ8Gpu(wf32, sh.n * sh.k)
          : e.f32ToQ4Gpu(wf32, sh.n * sh.k);
        wf32.destroy?.();
        const wF16 = dtype === 'f16';
        // Temps du kernel SEUL (benchMatmul : A résident, 10 passes dans un encodeur, une attente),
        // en gardant le minimum sur 3 séries — un hoquet suffit à inverser un A/B de quelques ms.
        // Trois bras pour q8/q4 : v2 (bloc 4×8 vec4, défaut dès m ≥ 64), v1 (tuile 32×64) et le
        // repli 4-lignes ; le f16 n'a pas (encore) de v2, shared2 y est sans effet.
        const time = async (shared: boolean, shared2 = true) => {
          let ms = Infinity;
          for (let i = 0; i < 3; i++) ms = Math.min(ms, await e.benchMatmul(a, w, mTokens, sh.k, sh.n, { shared, shared2, wF16 }));
          return ms;
        };
        const tiled = await time(true), tiledV1 = await time(true, false), fallback = await time(false);
        // Équivalence des sorties sur ces formes réelles (selfValidate couvre les bords partiels).
        const out = async (shared: boolean) => {
          e.f16SharedOk = shared; e.qSharedOk = shared;
          const r = dtype === 'f16' ? await e.matmulT(a, w, mTokens, sh.k, sh.n, true)
            : dtype === 'q8' ? await e.matmulQ8Shared2(a, w.codes, w.sc, mTokens, sh.k, sh.n)
            : await e.matmulQ4Shared2(a, w.nib, w.sc, w.mn, mTokens, sh.k, sh.n);
          e.f16SharedOk = true; e.qSharedOk = true;
          return r;
        };
        // Pour q8/q4 les wrappers de readback ciblent explicitement le kernel v2 : on compare donc
        // au kernel 4-lignes via matmulQ8Tiled / matmulQ4Tiled (le repli le plus éloigné).
        const outTiled = await out(true);
        const outRef = dtype === 'f16' ? await out(false)
          : dtype === 'q8' ? await e.matmulQ8Tiled(a, w.codes, w.sc, mTokens, sh.k, sh.n)
          : await e.matmulQ4Tiled(a, w.nib, w.sc, w.mn, mTokens, sh.k, sh.n);
        for (const b of dtype === 'f16' ? [w] : Object.values(w)) (b as any).destroy?.();
        let maxRel = 0;
        for (let i = 0; i < outTiled.length; i++) {
          maxRel = Math.max(maxRel, Math.abs(outTiled[i] - outRef[i]) / (1 + Math.abs(outRef[i])));
        }
        const gflop = (2 * mTokens * sh.k * sh.n) / 1e9;
        results.push({
          shape: sh.label,
          tiledMs: +tiled.toFixed(2), tiledV1Ms: +tiledV1.toFixed(2), fallbackMs: +fallback.toFixed(2),
          speedupVsV1: +(tiledV1 / tiled).toFixed(2),
          speedup: +(fallback / tiled).toFixed(2),
          tiledGflops: +(gflop / (tiled / 1000)).toFixed(1),
          tiledV1Gflops: +(gflop / (tiledV1 / 1000)).toFixed(1),
          fallbackGflops: +(gflop / (fallback / 1000)).toFixed(1),
          maxRel: +maxRel.toExponential(1),
        });
        console.log(`[gemm ${dtype}] ${sh.label} m=${mTokens} : v2 ${tiled.toFixed(2)} ms vs v1 ${tiledV1.toFixed(2)} ms (×${(tiledV1 / tiled).toFixed(2)}) vs repli ${fallback.toFixed(2)} ms, écart max ${maxRel.toExponential(1)}`);
      }
      e.destroy();
      return { mTokens, dtype, results };
    };
    // Effet de MONTAGE : ces hooks ne sont que des points d'entrée console, ils lisent l'état au
    // moment de l'appel (resolveImageModel inclus) — les relier aux dépendances les réinstallerait à
    // chaque frappe pour rien.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // __gpuProfile() : le BUDGET GPU PAR PASSE du modèle réellement chargé (?gpuprofile=1).
  //
  // C'est le seul banc du repo qui doit lire le moteur VIVANT : les autres (__decodeBench,
  // __gemmBench) fabriquent leur propre moteur sur des formes synthétiques et mesurent un PLAFOND.
  // Ici on veut justement l'écart entre ce plafond et le réel — donc les passes du vrai forward, sur
  // les vrais poids. D'où l'effet dédié qui dépend de `activeEngine` : posé dans l'effet de montage,
  // le hook capturerait `null` pour toujours et rendrait « aucune mesure » quel que soit l'état réel
  // (exactement le piège de __tokIds, cf. ROADMAP § tokenizer).
  //
  // Usage : charger la page avec ?gpuprofile=1, charger un modèle, envoyer quelques messages
  // (quelques centaines de tokens décodés — cf. MIN_SAMPLES), puis __gpuProfile() en console.
  // __gpuProfile(true) remet les compteurs à zéro après lecture, pour mesurer une phase à la fois.
  useEffect(() => {
    (window as any).__gpuProfile = async (reset = false) => {
      // Chaque modalité a SON engine : le LLM, mais aussi les pipelines image, vidéo et vision.
      // Ne lire qu'`activeEngine` rendait « aucun modèle chargé » en mode image alors que le GPU
      // travaillait — c'est ce qui a fait échouer le premier profilage d'une génération (18/08).
      const eng = activeEngine ?? imageGen?.engine ?? videoGen?.engine ?? visionSession?.engine ?? null;
      if (!eng) return { error: 'aucun modèle chargé : le profileur lit le moteur vivant' };
      if (!eng.profiler) {
        const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
        return { error: WebGpuEngine.profileOn
          ? 'timestamp-query absente de cet adapter : rien n’a pu être mesuré'
          : 'profilage éteint : rechargez la page avec ?gpuprofile=1' };
      }
      const { formatProfile } = await import('@/lib/webgpu/gpuProfile');
      const r = await eng.profiler.report();
      console.log(formatProfile(r));
      if (reset) eng.profiler.reset();
      return r;
    };
  }, [activeEngine, imageGen, videoGen, visionSession]);
  // __gpuMem(resetPeak?) : la mémoire GPU que le moteur a réellement allouée (octets vivants et pic,
  // tous tampons du device — cf. WebGpuEngine.gpuMem). L'instrument des chiffres de VRAM publiés.
  useEffect(() => {
    (window as any).__gpuMem = (resetPeak = false) => {
      const engines = { llm: activeEngine, image: imageGen?.engine, video: videoGen?.engine, vision: visionSession?.engine };
      const out: Record<string, { liveMB: number; peakMB: number; buffers: number; instrumented: boolean }> = {};
      for (const [k, e] of Object.entries(engines)) {
        const m = (e as { gpuMem?: { live: number; peak: number; buffers: number; instrumented: boolean } } | null | undefined)?.gpuMem;
        if (!m) continue;
        out[k] = { liveMB: Math.round(m.live / 1e5) / 10, peakMB: Math.round(m.peak / 1e5) / 10, buffers: m.buffers, instrumented: m.instrumented };
        if (resetPeak) (e as { resetGpuMemPeak?: () => void }).resetGpuMemPeak?.();
      }
      return Object.keys(out).length ? out : { error: 'aucun moteur chargé' };
    };
  }, [activeEngine, imageGen, videoGen, visionSession]);
  // Le hook de banc de tokenisation doit voir le modèle COURANT : dans l'effet de montage il
  // capturerait le tokenizer de la première render (null). Effet dédié, re-posé à chaque
  // changement de modèle/tokenizer.
  useEffect(() => {
    // __tokTest(texte?) : ce que le modèle chargé VOIT réellement. Sort le prompt formaté (template
    // de l'arch), les ids produits par le tokenizer actif, leur re-décodage, et la taille de vocab
    // annoncée par le manifeste. C'est le premier test à faire devant une sortie incohérente : un
    // décalage d'ids (mauvais tokenizer pour l'arch) donne exactement le même symptôme que des poids
    // corrompus, et rien dans l'UI ne les distingue.
    (window as any).__tokTest = async (texte = 'Bonjour, comment vas-tu ?') => {
      const tok = activeTokenizer;
      if (!tok) return { error: 'aucun modèle chargé' };
      const prompt = formatPrompt([{ role: 'user', content: texte }] as any, modelArchType, '');
      const enc = await tok(prompt);
      const ids: number[] = Array.from(enc?.input_ids?.data ?? enc?.input_ids ?? []).map(Number);
      const encNoSpecial = await tok(texte, { add_special_tokens: false });
      const idsPlain: number[] = Array.from(encNoSpecial?.input_ids?.data ?? encNoSpecial?.input_ids ?? []).map(Number);
      const emb = (activeModel as any)?.manifest?.tensors?.['token_embd.weight'];
      const d = (activeModel as any)?.manifest?.config?.d;
      return {
        arch: (activeModel as any)?.manifest?.arch, archType: modelArchType, tokenizerId: selectedTokenizerId,
        vocabFromWeights: emb && d ? emb.nElems / d : null,
        prompt: prompt.slice(0, 400),
        promptIds: ids.slice(0, 40), nPromptIds: ids.length, maxId: ids.length ? Math.max(...ids) : null,
        plainIds: idsPlain.slice(0, 20),
      };
    };
    // __tokIds(textes) : les ids produits par le tokenizer ACTIF, quel que soit le chemin qui l'a
    // fourni (lu dans le GGUF, embarqué dans le BRIK, ou téléchargé depuis Hugging Face). Sert à
    // prouver l'ÉQUIVALENCE : le même modèle chargé avec et sans `?ggtok=0` doit produire exactement
    // les mêmes ids, y compris sur les marqueurs de gabarit — un tokenizer qui fragmente
    // « <|im_end|> » ne se voit pas au chargement, il se voit à la première réponse incohérente.
    (window as any).__tokIds = async (texts: string[]) => {
      const tok: any = activeTokenizer;
      if (!tok) return { error: 'aucun tokenizer actif' };
      const out: Record<string, number[]> = {};
      for (const txt of texts) {
        const enc = await tok(txt, { add_special_tokens: false });
        out[txt] = Array.from(enc.input_ids.data as ArrayLike<number | bigint>, (v) => Number(v));
      }
      // Aller-retour : ce que le chat affiche vient de decode(), pas de encode().
      const roundTrip = await tok.decode(out[texts[0]] ?? [], { skip_special_tokens: true });
      return { ids: out, roundTrip };
    };
    // __decodeSplit(n) : LE partage qui manquait pour comprendre le décodage. On mesure trois
    // choses sur le MÊME modèle chargé, dans l'ordre où le coût s'empile :
    //   1. le forward complet du moteur (topKKV : embed → couches → norme → tête → top-k, une seule
    //      soumission GPU, un seul readback) — tout ce qui est GPU, sans une ligne de chat ;
    //   2. le même, plus la détokenisation de chaque token (ce que le chat fait pour afficher) ;
    //   3. le débit AFFICHÉ par le chat, relevé sur la dernière réponse.
    // Le plafond des matmuls seuls est donné par __decodeBench (17,5 t/s sur un 7B q4). Entre ce
    // plafond et le débit affiché, il manquait ~45 % sans adresse : ce hook dit si le coût est dans
    // le GPU (attention, normes, soumission) ou dans la boucle de chat (détokenisation, pénalité de
    // répétition, rendu React).
    (window as any).__decodeSplit = async (n = 32) => {
      const model: any = activeModel;
      const tok: any = activeTokenizer;
      if (!model?.topKKV) return { error: 'aucun modèle à cache KV chargé' };
      const sess = `split-${Date.now()}`;
      // Amorce : un vrai préfixe, pour que l'attention ait un cache à parcourir.
      const amorce = [1, 100, 200, 300, 400, 500, 600, 700];
      await model.topKKV(amorce, 0, sess, [], 1);
      const past = amorce.length;
      // (1) forward pur
      const t1 = performance.now();
      let last = 42;
      for (let i = 0; i < n; i++) { const r = await model.topKKV([last], past + i, sess, [], 1); last = Number(r.ids[0]); }
      const msForward = (performance.now() - t1) / n;
      // (2) forward + détokenisation, comme le chat
      const sess2 = `split2-${Date.now()}`;
      await model.topKKV(amorce, 0, sess2, [], 1);
      const t2 = performance.now();
      let last2 = 42;
      for (let i = 0; i < n; i++) {
        const r = await model.topKKV([last2], past + i, sess2, [], 1);
        last2 = Number(r.ids[0]);
        await tok.decode([last2], { skip_special_tokens: true });
      }
      const msPlusDetok = (performance.now() - t2) / n;
      const affiche = (() => {
        const el = [...document.querySelectorAll('.message-stats')].pop();
        const m = el?.textContent?.match(/Generation:\s*([\d.]+)/);
        return m ? +m[1] : null;
      })();
      const out = {
        modèle: loadedModelName,
        forwardSeulMs: +msForward.toFixed(2), forwardSeulTokS: +(1000 / msForward).toFixed(1),
        avecDetokMs: +msPlusDetok.toFixed(2), avecDetokTokS: +(1000 / msPlusDetok).toFixed(1),
        coutDetokMs: +(msPlusDetok - msForward).toFixed(2),
        chatAfficheTokS: affiche,
      };
      console.log(`[split] forward seul ${out.forwardSeulTokS} t/s · +détok ${out.avecDetokTokS} t/s (détok ${out.coutDetokMs} ms/token) · chat affiché ${out.chatAfficheTokS ?? '?'} t/s`);
      return out;
    };
    // __refForward(nTokens?) : RÉFÉRENCE CPU du forward, écrite d'après l'architecture (et NON d'après
    // notre pipeline), comparée aux logits GPU. Deux régimes :
    //   • 1 token  : l'attention est triviale (une clé ⇒ poids 1) et le RoPE est l'identité (position
    //     0). Valide l'embedding, les RMSNorm, V, la projection de sortie, le SwiGLU, les résiduels,
    //     la norme finale et la tête. Résultat du 2026-08-13 : corrélation 1,0000 sur Llama comme sur
    //     Qwen — ce chemin-là est sain.
    //   • N tokens : exerce EN PLUS Q, K, le RoPE positionnel, le masque causal et la réplication GQA.
    //     C'est là que doit se trouver le charabia de la famille llama (cf. docs/ROADMAP.md §6).
    // Point CRUCIAL : la référence lit les poids BRUTS (`debugTensorF32(name, true)`) et applique la
    // convention de ggml — paires de dimensions ADJACENTES pour llama/mistral/smollm3, rotate_half
    // ailleurs. Utiliser les poids dé-permutés validerait une dé-permutation fautive.
    // `mode` : 'ggml' (défaut) = poids BRUTS + convention de l'arch, la vérité de référence ;
    // 'gpu' = poids dé-permutés + rotate_half, c'est-à-dire ce que notre chemin par défaut fait.
    // Comparer les deux dit si le pipeline est COHÉRENT avec lui-même et laquelle des deux
    // conventions il applique réellement.
    // `layers` : compare EN PLUS l'état caché après CHAQUE couche à celui du GPU (chemin classique,
    // model.debugHiddenPerLayer) et renvoie la PREMIÈRE couche qui décroche. Comparer les logits
    // seuls donnait un verdict sans adresse : un écart né à la couche 3 et un écart né à la
    // couche 15 produisent la même corrélation finale.
    (window as any).__refForward = async (nTokens = 1, mode: 'ggml' | 'gpu' = 'ggml', layers = false) => {
      const model: any = activeModel;
      if (!model?.debugTensorF32) return { error: 'aucun modèle CustomWebModel chargé' };
      const man = model.manifest;
      const { d, nHeads, nKvHeads, headDim, blockCount, rmsEps, ropeTheta } = man.config;
      const bos = man.metadata?.['tokenizer.ggml.bos_token_id'];
      // Une suite de tokens ordinaires (pas de spéciaux) : on veut exercer les positions, pas le template.
      const toks = [Number.isFinite(bos) ? Number(bos) : 1, 100, 200, 300, 400].slice(0, Math.max(1, nTokens));
      const T = async (n: string) => await model.debugTensorF32(n, mode === 'ggml');
      const interleaved = mode === 'ggml' ? !!man.config.ropeInterleaved : false;

      const emb = await T('token_embd.weight');
      const vocab = emb.length / d;
      const embScale = man.config.embedScale ?? 1;
      // x = [seq][d]
      const x = toks.map((tk) => {
        const row = Float32Array.from(emb.subarray(tk * d, (tk + 1) * d));
        if (embScale !== 1) for (let i = 0; i < d; i++) row[i] *= embScale;
        return row;
      });

      const onePlus = man.config.rmsGainOnePlus === true;
      const rms = (v: Float32Array, w: Float32Array) => {
        let ss = 0;
        for (let i = 0; i < v.length; i++) ss += v[i] * v[i];
        const inv = 1 / Math.sqrt(ss / v.length + rmsEps);
        const o = new Float32Array(v.length);
        for (let i = 0; i < v.length; i++) o[i] = v[i] * inv * (onePlus ? 1 + w[i] : w[i]);
        return o;
      };
      const mv = (W: Float32Array, v: Float32Array, out: number, inn: number, bias?: Float32Array) => {
        const o = new Float32Array(out);
        for (let r = 0; r < out; r++) {
          let acc = 0; const base = r * inn;
          for (let i = 0; i < inn; i++) acc += W[base + i] * v[i];
          o[r] = acc + (bias ? bias[r] : 0);
        }
        return o;
      };
      // Facteurs de fréquence (Llama 3.1/3.2 : tenseur rope_freqs.weight, [headDim/2] diviseurs). Les
      // OUBLIER était le défaut de la première version de cette référence : ils n'ont AUCUN effet à la
      // position 0 (le RoPE y est l'identité), d'où une corrélation de 1,0000 à un token et 0,8337 à
      // trois — le profil exact qu'on observait, et qui accusait à tort la dé-permutation Q/K.
      const ff = man.tensors['rope_freqs.weight'] ? await T('rope_freqs.weight') : null;

      // RoPE de ggml : la fréquence i tourne (2i, 2i+1) en convention NORM, (i, i+half) en NEOX.
      const rope = (vec: Float32Array, pos: number, base: number) => {
        const half = headDim / 2;
        for (let h = 0; h < vec.length / headDim; h++) {
          const off = h * headDim;
          for (let i = 0; i < half; i++) {
            const freq = pos / (Math.pow(base, (2 * i) / headDim) * (ff ? ff[i] : 1));
            const c = Math.cos(freq), sn = Math.sin(freq);
            const i0 = interleaved ? off + 2 * i : off + i;
            const i1 = interleaved ? off + 2 * i + 1 : off + i + half;
            const a = vec[i0], b = vec[i1];
            vec[i0] = a * c - b * sn;
            vec[i1] = b * c + a * sn;
          }
        }
        return vec;
      };
      const act = man.config.act === 'gelu'
        ? (u: number) => 0.5 * u * (1 + Math.tanh(Math.sqrt(2 / Math.PI) * (u + 0.044715 * u * u * u)))
        : (u: number) => u / (1 + Math.exp(-u));
      const attnScale = man.config.attnScale ?? 1 / Math.sqrt(headDim);
      const seq = toks.length;
      // État caché de RÉFÉRENCE après chaque couche (copie : `x` est muté en place).
      const refPerLayer: Float32Array[] = [];

      for (let L = 0; L < blockCount; L++) {
        const p = `blk.${L}`;
        const theta = man.config.ropeThetaPerLayer?.[L] ?? ropeTheta;
        const skipRope = man.config.skipRopePerLayer?.[L] ?? false;
        const win = man.config.windowPerLayer?.[L] ?? 0;
        const wq = await T(`${p}.attn_q.weight`), wk = await T(`${p}.attn_k.weight`), wv = await T(`${p}.attn_v.weight`);
        const bq = man.tensors[`${p}.attn_q.bias`] ? await T(`${p}.attn_q.bias`) : undefined;
        const bk = man.tensors[`${p}.attn_k.bias`] ? await T(`${p}.attn_k.bias`) : undefined;
        const bv = man.tensors[`${p}.attn_v.bias`] ? await T(`${p}.attn_v.bias`) : undefined;
        const wo = await T(`${p}.attn_output.weight`);
        const an = await T(`${p}.attn_norm.weight`);
        // QK-Norm (Qwen3, Gemma 3) : une RMSNorm PAR TÊTE sur q et k, avant le RoPE. Elle manquait à
        // cette référence, qui accusait donc Qwen3 0.6B de diverger dès la couche 0 à partir de
        // 2 tokens (à 1 token l'écart est invisible : avec une seule clé, le poids d'attention vaut 1
        // quel que soit q). Une référence incomplète accuse le moteur à sa place.
        const qn = man.tensors[`${p}.attn_q_norm.weight`] ? await T(`${p}.attn_q_norm.weight`) : null;
        const kn = man.tensors[`${p}.attn_k_norm.weight`] ? await T(`${p}.attn_k_norm.weight`) : null;
        const rmsHeads = (vec: Float32Array, w: Float32Array) => {
          const out = new Float32Array(vec.length);
          for (let hh = 0; hh < vec.length / headDim; hh++) {
            out.set(rms(vec.subarray(hh * headDim, (hh + 1) * headDim) as Float32Array, w), hh * headDim);
          }
          return out;
        };
        const qs: Float32Array[] = [], ks: Float32Array[] = [], vs: Float32Array[] = [];
        for (let tPos = 0; tPos < seq; tPos++) {
          const h = rms(x[tPos], an);
          let q = mv(wq, h, nHeads * headDim, d, bq);
          let k = mv(wk, h, nKvHeads * headDim, d, bk);
          const v = mv(wv, h, nKvHeads * headDim, d, bv);
          if (qn) q = rmsHeads(q, qn);
          if (kn) k = rmsHeads(k, kn);
          qs.push(skipRope ? q : rope(q, tPos, theta));
          ks.push(skipRope ? k : rope(k, tPos, theta));
          vs.push(v);
        }
        const group = nHeads / nKvHeads;
        for (let tPos = 0; tPos < seq; tPos++) {
          const attn = new Float32Array(nHeads * headDim);
          for (let hh = 0; hh < nHeads; hh++) {
            const kvh = Math.floor(hh / group);
            // Masque causal (+ fenêtre glissante quand l'arch en déclare une).
            const from = win > 0 ? Math.max(0, tPos - win + 1) : 0;
            const scores: number[] = [];
            for (let j = from; j <= tPos; j++) {
              let dot = 0;
              for (let e = 0; e < headDim; e++) dot += qs[tPos][hh * headDim + e] * ks[j][kvh * headDim + e];
              scores.push(dot * attnScale);
            }
            const mx = Math.max(...scores);
            let sum = 0;
            const w = scores.map((sc) => { const e = Math.exp(sc - mx); sum += e; return e; });
            for (let e = 0; e < headDim; e++) {
              let acc = 0;
              for (let j = from; j <= tPos; j++) acc += (w[j - from] / sum) * vs[j][kvh * headDim + e];
              attn[hh * headDim + e] = acc;
            }
          }
          const attnOut = mv(wo, attn, d, nHeads * headDim);
          for (let i = 0; i < d; i++) x[tPos][i] += attnOut[i];
        }
        const fn = await T(`${p}.ffn_norm.weight`);
        const gate = await T(`${p}.ffn_gate.weight`), up = await T(`${p}.ffn_up.weight`), down = await T(`${p}.ffn_down.weight`);
        const ffn = gate.length / d;
        for (let tPos = 0; tPos < seq; tPos++) {
          const h2 = rms(x[tPos], fn);
          const g = mv(gate, h2, ffn, d), u = mv(up, h2, ffn, d);
          const a1 = new Float32Array(ffn);
          for (let i = 0; i < ffn; i++) a1[i] = act(g[i]) * u[i];
          const dn = mv(down, a1, d, ffn);
          for (let i = 0; i < d; i++) x[tPos][i] += dn[i];
        }
        // Aplati [seq][d] → [seq*d], comme le rend le GPU.
        if (layers) {
          const flat = new Float32Array(seq * d);
          for (let tPos = 0; tPos < seq; tPos++) flat.set(x[tPos], tPos * d);
          refPerLayer.push(flat);
        }
      }
      const normed = rms(x[seq - 1], await T('output_norm.weight'));
      const headW = man.tensors['output.weight'] ? await T('output.weight') : emb;
      const logitsRef = mv(headW, normed, vocab, d);

      const logitsGpu: Float32Array = await model.logitsKV(toks, 0, `ref-${Date.now()}`);
      const topOf = (arr: ArrayLike<number>, k = 5) =>
        Array.from({ length: arr.length }, (_, i) => i).sort((a, b) => arr[b] - arr[a]).slice(0, k)
          .map((i) => ({ id: i, v: +Number(arr[i]).toFixed(2) }));
      // Corrélation de Pearson entre deux vecteurs de même longueur.
      const correlate = (a: ArrayLike<number>, b: ArrayLike<number>) => {
        const n = Math.min(a.length, b.length);
        let ma = 0, mb = 0;
        for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
        ma /= n; mb /= n;
        let num = 0, da = 0, db = 0;
        for (let i = 0; i < n; i++) { const u = a[i] - ma, v = b[i] - mb; num += u * v; da += u * u; db += v * v; }
        return num / Math.sqrt(da * db);
      };
      const corr = correlate(logitsRef, logitsGpu);

      // ── Dichotomie sur les COUCHES ────────────────────────────────────────────────────────────
      // Le GPU repasse ici par le chemin CLASSIQUE (layerForward, poids déquantifiés, sans cache
      // KV) : si celui-ci suit la référence alors que les logits du chat divergent, la cause est
      // dans le chemin résident fusionné, pas dans la composition du forward.
      let perLayer: { layer: number; corr: number; maxAbsDiff: number }[] | undefined;
      let firstBadLayer: number | null | undefined;
      let hiddenResidentCorr: number | undefined;
      let incrementalCorr: number | undefined;
      if (layers) {
        const gpuPerLayer: Float32Array[] = await model.debugHiddenPerLayer(toks);
        perLayer = refPerLayer.map((r, L) => {
          const g = gpuPerLayer[L];
          let mx = 0;
          const n = Math.min(r.length, g.length);
          for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(r[i] - g[i]));
          return { layer: L, corr: +correlate(r, g).toFixed(4), maxAbsDiff: +mx.toFixed(4) };
        });
        // Seuil 0,999 : la déquantification et l'ordre de sommation du GPU laissent un bruit de
        // ~1e-3 en relatif — au-delà, ce n'est plus de l'arithmétique, c'est une divergence.
        firstBadLayer = perLayer.find((p) => p.corr < 0.999)?.layer ?? null;
        console.log(`[ref] couches : première divergence = ${firstBadLayer === null ? 'aucune' : `couche ${firstBadLayer}`}`,
          perLayer.map((p) => `${p.layer}:${p.corr}`).join(' '));
        // Et l'état caché du chemin RÉSIDENT (celui du chat : cache KV + poids quantifiés résidents,
        // après la norme finale), comparé au même vecteur de la référence. C'est le partage qui
        // manquait : « couches saines + logits faux » ne dit pas si le mal est dans la pile de
        // couches résidente ou dans la tête de projection.
        try {
          const hGpu: Float32Array = await model.hiddenKV(toks, 0, `refh-${Date.now()}`);
          hiddenResidentCorr = +correlate(normed, hGpu).toFixed(4);
          console.log(`[ref] état caché résident (après norme finale) : corrélation ${hiddenResidentCorr}`);
        } catch (e) { console.warn('[ref] hiddenKV indisponible', e); }
        // Le MÊME chemin résident, mais token par token (pastLen qui grandit) au lieu d'un lot de N.
        // C'est le partage décisif restant : le lot et l'incrémental empruntent deux branches
        // différentes de l'attention résidente (prefill multi-tokens vs décodage), et le chat
        // n'utilise la première qu'au prefill — exactement là où le charabia apparaît.
        try {
          const sess = `refi-${Date.now()}`;
          let inc: Float32Array | null = null;
          for (let i = 0; i < toks.length; i++) inc = await model.logitsKV([toks[i]], i, sess);
          incrementalCorr = +correlate(logitsRef, inc!).toFixed(4);
          console.log(`[ref] même chemin, token par token : corrélation ${incrementalCorr}`);
        } catch (e) { console.warn('[ref] décodage incrémental indisponible', e); }
      }
      const out = {
        arch: man.arch, mode, tokens: toks, ropeConvention: interleaved ? 'adjacentes (ggml NORM)' : 'rotate_half (NEOX)',
        // Diagnostic de la RÉFÉRENCE elle-même : sans ça, on ne sait pas si un chiffre stable vient du
        // moteur ou d'une référence qui ignore silencieusement un morceau (facteurs RoPE absents,
        // fenêtre, biais…). Trois mesures identiques au millième après trois corrections = suspect.
        // `ffRange` : l'étendue RÉELLE des facteurs de fréquence. Sans elle, on ne sait pas si un
        // tenseur rope_freqs présent CHANGE quelque chose — des facteurs tous à 1 rendent le chemin
        // « à facteurs » et le chemin standard équivalents, et invalident toute conclusion tirée de
        // leur comparaison.
        refUses: {
          ropeFactors: !!ff, interleaved, kvNote: 'GPU KV selon ?kvq', seq: toks.length,
          ffRange: ff ? [+Math.min(...ff).toFixed(4), +Math.max(...ff).toFixed(4)] : null,
          qkNorm: !!man.tensors[`blk.0.attn_q_norm.weight`],
        },
        precision: model.precision, correlation: +corr.toFixed(4),
        topRef: topOf(logitsRef), topGpu: topOf(logitsGpu),
        verdict: corr > 0.99 ? 'CONFORME' : 'DIVERGENCE',
        firstBadLayer, perLayer, hiddenResidentCorr, incrementalCorr,
      };
      console.log(`[ref] ${man.arch} ${toks.length} token(s), mode ${mode}, rope ${out.ropeConvention} : corrélation ${out.correlation}. ${out.verdict}`);
      return out;
    };
  }, [activeTokenizer, activeModel, modelArchType, selectedTokenizerId]);

  // Load the user's custom skills (IndexedDB). setState in the promise callback → safe in an effect.
  useEffect(() => {
    let active = true;
    listCustomSkills().then((s) => { if (active) setCustomSkills(s); }).catch(() => { /* IndexedDB unavailable */ });
    return () => { active = false; };
  }, []);

  // Track small / touch screens (limited GPU + memory → mobile warning, icon-only header).
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth <= 1000);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Wake lock d'écran (mobile) : à ~5 t/s une réponse longue dépasse le délai de mise en veille —
  // l'écran s'éteint pendant que le modèle « mouline », l'onglet est throttlé et l'OS peut reprendre
  // le GPU (device lost). On garde l'écran allumé UNIQUEMENT pendant le chargement et la génération
  // (jamais pour le préchargement, qui est un arrière-plan volontaire), et on relâche sitôt fini.
  // Le lock est libéré d'office quand l'onglet se cache → ré-acquis au retour de visibilité.
  const holdWakeLock = isMobile && (modelState === 'generating' || modelState === 'loading' || modelState === 'initializing');
  useEffect(() => {
    if (!holdWakeLock) return;
    type Sentinel = { release?: () => Promise<void> };
    const wl = (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<Sentinel> } }).wakeLock;
    if (!wl) return; // API absente (vieux navigateur) — l'utilisateur peut toujours toucher l'écran
    let lock: Sentinel | null = null;
    let disposed = false;
    const acquire = async () => {
      try {
        const l = await wl.request('screen');
        if (disposed) { void l.release?.(); return; }
        lock = l;
      } catch { /* refusé (économie d'énergie, batterie faible…) — non bloquant */ }
    };
    const onVis = () => { if (document.visibilityState === 'visible') void acquire(); };
    void acquire();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVis);
      void lock?.release?.().catch(() => { /* déjà libéré */ });
    };
  }, [holdWakeLock]);

  // Préchargement (mobile ET desktop) : le vrai coût de première utilisation est le téléchargement
  // du BRIK du CTA d'accueil (LFM2.5, 149 Mo) — si le cache est incomplet, on le remplit en
  // arrière-plan dès l'arrivée, pendant que l'utilisateur lit l'écran d'accueil (prefetchBrik
  // reprend là où un passage précédent s'est arrêté). Le desktop a plus de bande passante et de
  // quota que le mobile : l'exclure faisait payer l'attente complète au clic sur « Essayer
  // maintenant ». Seul l'auto-CHARGEMENT reste mobile (sur desktop l'utilisateur choisit).
  // Garde-fous : WebGPU confirmé seulement, jamais si l'économiseur de données est
  // actif, VISIBLE (ligne de progression dans les tuiles) et annulable (opt-out de session), et
  // abandonné dès qu'un chargement réel démarre (cleanup sur modelState — le loader resservira les
  // plages déjà en cache, rien n'est perdu).
  // L'effet ne dépend que d'un booléen DÉRIVÉ : l'ancienne version dépendait des 4 états bruts, et
  // n'importe quel changement pendant le délai de lancement exécutait le cleanup (abort) tandis que
  // `prefetchTried` — posé avant le départ — interdisait toute relance : le préchargement mourait en
  // silence. Ici le cleanup ne tire que quand précharger n'a plus de sens (chargement réel démarré,
  // modèle en place), et une redescente à « idle » peut relancer — la reprise est gratuite, les
  // plages déjà en cache sont recensées d'abord.
  const wantPrefetch = webGpuSupported === true && modelState === 'idle' && !loadedModelName;
  useEffect(() => {
    if (!wantPrefetch) return;
    if (sessionStorage.getItem('brimkern-prefetch') === 'off') return;
    if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const ctl = new AbortController();
    prefetchCtl.current = ctl;
    // Première visite (splash affiché) : partir vite, pour que le rideau montre un vrai progrès.
    // Ensuite : laisser la page se poser (rendu, resume de conversation) avant d'occuper le réseau.
    let firstVisit = false;
    try { firstVisit = !localStorage.getItem('brimkern-splash-seen'); } catch { /* stockage bloqué */ }
    const timer = setTimeout(async () => {
      try {
        const { prefetchBrik } = await import('@/lib/webgpu/source');
        const res = await prefetchBrik(
          MOBILE_BRIK_URL,
          (p) => setPrefetchBytes({
            loaded: p.doneBytes,
            total: p.totalBytes,
            rate: sampleRate(prefetchRateWin.current, p.doneBytes, p.totalBytes),
          }),
          ctl.signal,
        );
        if (res === 'done') setPrefetchDone(true);
        else if (res === 'unstorable') console.info('[prefetch] stockage indisponible (pas de Range côté serveur, Cache API absente ou quota refusé) : préchargement abandonné');
      } catch (e) {
        if (!ctl.signal.aborted) console.warn('[prefetch] préchargement interrompu : reprendra à la prochaine visite (les plages déjà en cache sont conservées)', e);
      } finally {
        prefetchRateWin.current.length = 0;
        setPrefetchBytes(null);
      }
    }, firstVisit ? 500 : 2500);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [wantPrefetch]);

  // (Splash d'accueil retiré 2026-07-21 — il promettait un chargement puis se fermait sans modèle.)

  // Chargement AUTOMATIQUE du modèle mobile (demande Romain : « le modèle par défaut quand je me
  // connecte ») : dès que le préchargement conclut 'done' (fichier complet en cache — pour un
  // habitué le recensement prend ~1 s, pour un nouveau ça suit la fin du téléchargement), le
  // modèle se charge sans tap. Une fois par session, et jamais après qu'un modèle a déjà été
  // chargé (un déchargement volontaire ne doit pas déclencher un rechargement surprise).
  const autoLoadedRef = useRef(false);
  useEffect(() => { if (loadedModelName) autoLoadedRef.current = true; }, [loadedModelName]);
  useEffect(() => {
    if (!prefetchDone || autoLoadedRef.current || !isMobile) return;
    if (modelState !== 'idle' || loadedModelName || imageGen || videoGen) return;
    if (urlWantsModel()) return; // un deeplink est en route : ne pas lui passer devant
    autoLoadedRef.current = true;
    handleStreamBrik(MOBILE_BRIK_URL, 'mobile-auto');
  }, [prefetchDone, isMobile, modelState, loadedModelName, imageGen, videoGen]);

  // Deeplink « ouvrir ce modèle dans Le Kern » — la surface consommée par le menu « Use this model »
  // des pages modèles Hugging Face (cf. docs/huggingface-integration.md) et par les bancs :
  //   ?model=auteur/dépôt[&file=chemin]  → résout le meilleur fichier du dépôt (BRIK > GGUF)
  //   ?brik=<url> | ?gguf=<url>          → URL directe
  // Une seule tentative par session, uniquement moteur libre (WebGPU confirmé, rien de chargé) — la
  // reprise de conversation et le préchargement gardent la priorité s'ils ont déjà agi. Les échecs
  // de résolution sont AFFICHÉS (écran d'erreur) : un visiteur qui arrive depuis HF doit comprendre
  // pourquoi son modèle ne se charge pas, pas voir un accueil muet.
  // Chargement d'une CIBLE de deeplink, quelle qu'en soit la provenance : la query string (visiteur
  // venu de Hugging Face) ou le champ « tester n'importe quel modèle » de l'UI. Un seul chemin pour
  // les deux → même résolution du meilleur quant, mêmes messages d'erreur affichés, et le
  // tokenizer/l'arch sont déduits du fichier (rien à régler à la main).
  const loadDeeplinkTarget = async (target: NonNullable<ReturnType<typeof parseDeeplink>>, origin: string) => {
    let url: string, kind: 'brik' | 'gguf';
    if ('url' in target) ({ url, kind } = target);
    else {
      setModelState('initializing');
      setLoadingStep(t(`Resolving ${target.id} on Hugging Face…`, `Résolution de ${target.id} sur Hugging Face…`));
      const r = await resolveHfModel(target.id, target.file);
      url = r.url; kind = r.kind;
      setLoadingStep(t(`Found ${r.path}: loading…`, `Trouvé ${r.path} : chargement…`));
    }
    metric('deeplink_load', { kind, origin });
    if (kind === 'brik') await handleStreamBrik(url, origin);
    else await handleLoadModelFromUrl(url);
  };

  // Saisie LIBRE : ce que l'utilisateur colle dans le champ « tester n'importe quel modèle »
  // (identifiant, page du dépôt, page d'un fichier, lien direct). Rend un message d'erreur à
  // AFFICHER dans le champ, ou null si le chargement est parti.
  const loadModelFromInput = async (raw: string): Promise<string | null> => {
    const target = parseModelInput(raw);
    if (!target) {
      return t(
        'Unrecognized. Paste a Hugging Face model (author/model), the URL of its page, or a direct .gguf / .brik link.',
        'Non reconnu. Collez un modèle Hugging Face (auteur/modèle), l’URL de sa page, ou un lien direct .gguf / .brik.',
      );
    }
    setBrowseOpen(false);
    try {
      await loadDeeplinkTarget(target, 'paste');
      return null;
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      setErrorMsg(msg);
      setModelState('error');
      return msg;
    }
  };

  // L'URL demande-t-elle un modèle PRÉCIS ? (`?model=`, `?file=`, `?gguf=`, `?brik=`, ou le `?start=1`
  // du CTA de la landing.) Deux chargements automatiques doivent alors se taire : la reprise de la
  // dernière conversation et l'auto-chargement mobile. Sans ça, ils gagnent la course — la reprise
  // n'attend qu'IndexedDB, le deeplink attend la sonde WebGPU — et l'utilisateur qui clique
  // « LFM2.5 » sur l'accueil voit démarrer le Qwen de sa session précédente (signalé par Romain).
  // Un choix explicite prime toujours sur « ce que tu avais la dernière fois ».
  const urlWantsModel = () => {
    if (typeof window === 'undefined') return false;
    const q = window.location.search;
    return !!parseDeeplink(q) || new URLSearchParams(q).get('start') === '1';
  };

  const deeplinkTried = useRef(false);
  useEffect(() => {
    if (deeplinkTried.current) return;
    if (webGpuSupported !== true || modelState !== 'idle' || loadedModelName) return;
    const target = parseDeeplink(window.location.search);
    if (!target) {
      deeplinkTried.current = true;
      // `?start=1` : le CTA de la landing. Sans lui, le visiteur qui vient de cliquer « Essayer
      // maintenant » atterrit sur un accueil où il doit re-cliquer un bouton équivalent — deux clics
      // pour un seul choix, exactement l'hésitation que l'accueil anti-rebond avait supprimée.
      if (new URLSearchParams(window.location.search).get('start') === '1') {
        handleStreamBrik(MOBILE_BRIK_URL, 'landing');
      }
      return;
    }
    deeplinkTried.current = true;
    (async () => {
      try {
        await loadDeeplinkTarget(target, 'deeplink');
      } catch (e) {
        console.warn('[deeplink] chargement direct échoué', e);
        setErrorMsg((e as Error)?.message || String(e));
        setModelState('error');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webGpuSupported, modelState, loadedModelName]);

  // ── Éviction des modèles inutilisés ───────────────────────────────────────────────────────────
  // (1) On DATE le modèle à chaque fois qu'il devient réellement actif (pas au téléchargement :
  // c'est l'usage qui décide de ce qu'on garde). (2) Une fois par session, on purge les poids
  // inutilisés depuis N jours (30 par défaut, réglable dans Stockage, « jamais » possible) — sans
  // jamais toucher aux conversations, aux .brik convertis localement, ni au modèle chargé.
  useEffect(() => {
    if (modelState !== 'ready' || !loadedModelUrl) return;
    markModelUsed(loadedModelUrl);
  }, [modelState, loadedModelUrl]);

  const evictRan = useRef(false);
  useEffect(() => {
    if (evictRan.current) return;
    evictRan.current = true;
    // Différé : la purge lit tout le cache (des centaines d'entrées) — hors du chemin critique du
    // premier rendu et du chargement de modèle.
    const id = setTimeout(() => {
      evictStaleModels(loadedModelUrl ? [loadedModelUrl] : [])
        .then((r) => { if (r.models.length) handleCacheChanged(); }) // badges « en cache » + bibliothèque à jour
        .catch(() => { /* stockage indisponible — sans effet */ });
      // Dans la foulée : les PLAGES REDONDANTES, l'autre moitié du problème de quota. L'éviction
      // supprime des modèles entiers devenus inutiles ; celle-ci supprime, DANS un modèle qu'on
      // garde, les plages qu'un ancien plan de découpage a laissées derrière lui (mesuré :
      // 239,4 Mo en cache pour un fichier de 149 Mo). Ne touche que ce qui est strictement inclus
      // dans une plage plus large — donc aucun octet qu'on possède ne peut être perdu.
      pruneRedundantRanges()
        .then((r) => {
          if (!r.removed) return;
          console.info(`[cache] ${r.removed} plage(s) redondante(s) supprimée(s) : ${(r.freed / 1048576).toFixed(1)} Mo libérés`);
          handleCacheChanged();
        })
        .catch(() => { /* stockage indisponible — sans effet */ });
    }, 4000);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Annuler = stopper net + ne pas relancer de la session (sessionStorage : on RE-proposera à la
  // prochaine visite — un refus ponctuel, réseau partagé par ex., n'est pas un refus définitif).
  const cancelPrefetch = () => {
    sessionStorage.setItem('brimkern-prefetch', 'off');
    prefetchCtl.current?.abort();
    prefetchRateWin.current.length = 0;
    setPrefetchBytes(null);
  };

  // Ligne de statut du préchargement, affichée dans les deux tuiles mobiles (sidebar + accueil).
  const prefetchStatus = (center: boolean) =>
    prefetchPct !== null ? (
      // minHeight = deux lignes : avec l'ETA le libellé passe sur deux lignes dans une tuile de
      // 390 px, sans elle sur une seule — et comme l'ETA n'apparaît qu'au bout de ~1 s (deux
      // échantillons), le bloc sautait au démarrage et repoussait les boutons d'en dessous. Même
      // correctif que la barre de chargement : réserver la place plutôt que raccourcir le texte,
      // « en arrière-plan » étant précisément ce qui explique un téléchargement qu'on n'a pas demandé.
      <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 8, justifyContent: center ? 'center' : 'flex-start', marginTop: center ? 8 : 0, minHeight: '26px' }}>
        {/* ETA seule, sans le débit : la ligne vit dans une tuile à 10,5 px, et entre « 12,4 Mo/s »
            et « ~2 min restantes » c'est la seconde qui répond à la question qu'on se pose. L'écran
            de chargement, lui, a la place d'afficher les deux. */}
        <span>⬇ {t('Downloading the model in the background…', 'Téléchargement du modèle en arrière-plan…')} {prefetchPct}%{prefetchRate ? ` · ${formatEta(prefetchRate.etaS)}` : ''}</span>
        <button
          onClick={cancelPrefetch}
          style={{ background: 'none', border: 'none', padding: 0, color: 'var(--text-muted)', textDecoration: 'underline', cursor: 'pointer', fontSize: '10.5px' }}
        >
          {t('Cancel', 'Annuler')}
        </button>
      </div>
    ) : prefetchDone && !loadedModelName ? (
      <div style={{ fontSize: '10.5px', color: 'var(--success)', textAlign: center ? 'center' : 'left', marginTop: center ? 8 : 0 }}>
        ✓ {t('Model already downloaded: loads instantly', 'Modèle déjà téléchargé : chargement instantané')}
      </div>
    ) : null;


  useEffect(() => {
    const selected = TOKENIZER_PRESETS.find(t => t.id === selectedTokenizerId);
    if (selected) {
      setModelArchType(selected.type);
    }
  }, [selectedTokenizerId]);

  // Alimente le journal de chargement depuis loadingStep ; remis à zéro hors chargement.
  useEffect(() => {
    if (modelState !== 'loading' && modelState !== 'initializing') {
      if (loadingLog.length) setLoadingLog([]);
      return;
    }
    if (!loadingStep) return;
    setLoadingLog((prev) => {
      const last = prev[prev.length - 1];
      if (last === loadingStep) return prev;
      // Même famille de message (seuls les chiffres changent) → progression : remplacer la ligne.
      const fam = (x: string) => x.replace(/[\d,./  ]+/g, '');
      if (last && fam(last) === fam(loadingStep)) return [...prev.slice(0, -1), loadingStep];
      return [...prev.slice(-11), loadingStep];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingStep, modelState]);

  // Persistent storage: on mobile, best-effort storage gets EVICTED under pressure — the streamed
  // model's range cache silently vanishes between sessions. persist() asks the browser to protect
  // our origin's storage (Chrome grants silently based on engagement; harmless elsewhere).
  useEffect(() => {
    try { navigator.storage?.persist?.().then((ok) => console.log(`[storage] persistant: ${ok}`)); } catch { /* unsupported */ }
  }, []);

  // Scroll to bottom. During generation the list updates ~8×/s — a 'smooth' scrollIntoView each
  // time stacks scroll animations (10-20 ms of compositing each on mobile). So: throttle to ~4/s
  // and scroll INSTANTLY while streaming; keep the smooth animation for regular updates.
  const lastAutoScrollRef = useRef(0);
  // Stick-to-bottom respectueux : on ne force le scroll QUE si l'utilisateur est déjà en bas
  // (± 90 px). S'il remonte relire pendant que l'IA écrit, on ne le ramène pas de force ; dès
  // qu'il redescend en bas, le suivi reprend. Un nouvel envoi re-colle toujours en bas.
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const onMessagesScroll = () => {
    const el = messagesScrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  };
  useEffect(() => {
    if (!stickToBottomRef.current) return; // l'utilisateur est remonté → pas de forcing
    const streaming = modelState === 'generating';
    const now = performance.now();
    if (streaming && now - lastAutoScrollRef.current < 250) return;
    lastAutoScrollRef.current = now;
    messagesEndRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth' });
  }, [messages, modelState]);

  // Auto-grow the composer to fit its text. When empty we leave height:auto so CSS min-height owns
  // the single-row size — setting an explicit scrollHeight on an unlaid-out/empty textarea is what
  // produced the oversized empty box. We only pin a pixel height once there's actual text to fit.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    if (userInput) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [userInput]);

  // L'état exact des pipelines image se calcule à L'OUVERTURE du navigateur de modèles : c'est le
  // seul endroit où le badge est lu, donc le seul moment où deux lectures d'en-tête se justifient.
  useEffect(() => {
    if (!browseOpen) return;
    refreshImagePipelineCache().catch(() => { /* cache indisponible : badge au pire absent */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseOpen, cachedUrls]);

  // Load saved conversations on mount. This effect bridges the two hooks: it seeds the cache set and
  // the conversation list, then auto-resumes the most recent non-empty chat. If that chat's model is a
  // known preset already cached, load the MODEL FIRST (no network) — its activation paints the welcome
  // message — THEN restore the conversation on top, so you land straight in a ready-to-chat session
  // without the chat flashing and being replaced by the welcome. (Persistence + restore details live
  // in useConversations; here we only orchestrate the order.)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const cached = await cachedModelUrls().catch(() => new Set<string>());
      if (cancelled) return;
      setCachedUrls(cached);
      const cs = await listConversations().catch(() => [] as Conversation[]);
      if (cancelled) return;
      hydrateConversations(cs);
      // L'URL porte une demande explicite → on garde la LISTE des conversations (barre latérale) mais
      // on ne recharge ni modèle ni conversation : le visiteur a demandé autre chose.
      if (urlWantsModel()) return;
      const last = cs.find((c) => c.messages?.length);
      if (!last) return;
      if (last.modelUrl === IMAGE_MODEL_URL) {
        // Conversation IMAGE : auto-rechargement rapide si les POIDS LOURDS sont en cache local. Les
        // URLs testées viennent de resolveImageModel — LE MÊME résolveur que loadImageModel utilisera
        // juste après, sinon la garde ne garde rien (cf. son commentaire).
        // La garde protège d'un GROS téléchargement au premier plan : 1,23 Go de UNet + CLIP. Le
        // décodeur TAESD pèse 4,7 Mo — l'exiger faisait renoncer à 1,23 Go déjà sur le disque pour un
        // fichier qui se retélécharge en une seconde. On l'accepte donc manquant TANT QU'ON EST EN
        // LIGNE ; hors ligne il redevient bloquant, puisque le chargement échouerait sans lui.
        const src = await import('@/lib/webgpu/source');
        const { taesd, brik } = resolveImageModel();
        const imgCache = await src.imageModelCacheState({ unet: brik.unet, clip: brik.clip, taesd });
        if (imgCache.complete || (imgCache.heavy && navigator.onLine)) {
          await loadImageModel();
          if (cancelled) return;
          restoreConversation(last);
          return;
        }
        // Si non en cache : restauration sans bloquer l'utilisateur avec un lourd téléchargement.
        restoreConversation(last);
        return;
      }
      if (last.modelUrl === VIDEO_MODEL_URL) {
        // Conversation VIDÉO : même raccourci que l'image, qui manquait ici — rouvrir laissait la
        // conversation devant un pipeline déchargé alors que ses 1,53 Go étaient sur le disque. Même
        // règle : les POIDS LOURDS suffisent, le TAESD (4,7 Mo) est toléré manquant en ligne.
        const src = await import('@/lib/webgpu/source');
        const vid = await src.videoModelCacheState(VIDEO_BRIK);
        if (vid.complete || (vid.heavy && navigator.onLine)) {
          await loadVideoModel();
          if (cancelled) return;
          restoreConversation(last);
          return;
        }
        restoreConversation(last);
        return;
      }
      // Auto-load à la reprise : preset GGUF en cache (chemin historique desktop) OU .brik streamé
      // (le modèle mobile n'était jamais rechargé — l'URL BRIK n'est pas un preset et passe par le
      // streamer, pas le chargeur GGUF). Pour un .brik, uniquement si le fichier est INTÉGRALEMENT
      // en cache (zéro réseau, chargement quasi instantané) : un cache partiel déclencherait un
      // streaming au premier plan dès l'ouverture — ce téléchargement appartient au préchargement
      // d'arrière-plan (ligne de progression + Annuler), qui chargera le modèle une fois complet.
      const isBrik = !!last.modelUrl?.endsWith('.brik');
      let streamReady = false;
      if (last.modelUrl && [...cached].some((c) => c.startsWith(last.modelUrl!))) {
        const src = await import('@/lib/webgpu/source');
        // Depuis que le GGUF se charge AUSSI par plages, la même règle s'applique aux deux formats :
        // un cache partiel ne doit pas déclencher un streaming au premier plan à l'ouverture. Un GGUF
        // hérité du chemin monolithique (copie plein-fichier) compte comme prêt.
        streamReady = isBrik
          ? await src.brikCacheComplete(last.modelUrl)
          : (await src.ggufCacheComplete(last.modelUrl)) || (await src.ggufFullCached(last.modelUrl));
        if (cancelled) return;
      }
      const canAutoLoad = !!last.modelUrl && [...cached].some((c) => c.startsWith(last.modelUrl!)) && streamReady;
      // Modèle absent du cache → on N'AUTO-RESTAURE PAS : rouvrir la dernière conv sans son modèle
      // laissait l'utilisateur bloqué devant un chat mort (retour de Romain). Accueil neuf à la place ;
      // la conversation reste dans la sidebar et s'ouvre à la demande.
      if (!canAutoLoad) return;
      if (isBrik) await handleStreamBrik(last.modelUrl!, 'resume'); // load model (paints welcome), then…
      else await handleLoadModelFromUrl(last.modelUrl!);
      if (cancelled) return;
      restoreConversation(last);                    // …drop the saved conversation on top
    })().catch(() => { /* IndexedDB unavailable → history just disabled */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const formatBytes = (bytes: number, decimals = 2) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = locale === 'fr' ? ['B', 'Ko', 'Mo', 'Go'] : ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  const loadRate = loadingProgress?.rate ?? null;
  // « téléchargé / total » : l'unité n'est écrite qu'UNE fois quand elle est commune (le cas normal,
  // « 383,2 / 609,8 Mo »), sinon les deux (« 512 Ko / 1,2 Go » reste juste au début d'un gros
  // téléchargement). Un chiffre après la virgule suffit et la largeur ne bouge plus.
  const formatProgressPair = (loaded: number, total: number) => {
    const a = formatBytes(loaded, 1), b = formatBytes(total, 1);
    const ua = a.slice(a.lastIndexOf(' ') + 1), ub = b.slice(b.lastIndexOf(' ') + 1);
    return ua === ub ? `${a.slice(0, a.lastIndexOf(' '))} / ${b}` : `${a} / ${b}`;
  };

  const formatEta = (s: number) => {
    if (s < 60) return t(`~${Math.max(1, Math.round(s))} s left`, `~${Math.max(1, Math.round(s))} s restantes`);
    return t(`~${Math.round(s / 60)} min left`, `~${Math.round(s / 60)} min restantes`);
  };

  const handlePaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text');
    if (text && text.length > PASTE_COLLAPSE_CHARS) {
      e.preventDefault();
      const lines = text.split('\n').length;
      setAttachments((prev) => [...prev, {
        id: `paste-${Date.now()}-${prev.length}`,
        label: `${t('Pasted text', 'Texte collé')} · ${lines.toLocaleString()} ${lines > 1 ? t('lines', 'lignes') : t('line', 'ligne')} · ~${approxTokens(text).toLocaleString()} tok`,
        content: text,
      }]);
    }
  };

  const composeOutgoing = (typed: string, atts: PastedAttachment[]) => {
    const body = atts.map((a) => `\n\n\`\`\`\n${a.content}\n\`\`\``).join('');
    return (typed + body).trim();
  };

  // Modèles image RÉELLEMENT exécutables par ce moteur. Rien d'autre : le pipeline n'a qu'UN
  // encodeur CLIP (ctxDim 1024, cf. SD_TURBO_CLIP) et aucun conditionnement additionnel (pooled +
  // time_ids), donc un UNet SDXL — RealVisXL, SDXL-Turbo — ne peut pas y tourner. Le défaut desktop
  // avait basculé sur 'realvisxl' : ses BRIK répondaient 404 (vérifié le 2026-08-19) et le repli
  // safetensors partait chercher 10,27 Go de fp32 pour une topologie que le moteur ne sait pas lire.
  // Un modèle ne revient ici qu'avec un chemin SDXL implémenté ET ses BRIK hébergés.
  type ImgModel = 'sdturbo' | 'sdxs';
  const IMG_MODEL_NAME: Record<ImgModel, string> = { sdturbo: 'Stable Diffusion Turbo', sdxs: 'SDXS-512' };

  // Modèle image + ses URLs. SOURCE UNIQUE pour le chargement ET pour le test « tout est-il en
  // cache ? » de la reprise de conversation : quand les deux divergeaient, la garde anti-
  // téléchargement vérifiait le cache de sdturbo pendant que le chargeur prenait un autre modèle —
  // donc elle laissait passer exactement le gros téléchargement qu'elle devait empêcher.
  // Tiers par défaut : desktop q8 (équivalence numérique prouvée), mobile light (445 Mo, validé
  // visuellement). ?imgtier=q8|mixed|light remplace le tier du UNet quel que soit le défaut.
  const resolveImageModel = (choice?: ImgModel) => {
    const q = new URLSearchParams(window.location.search);
    const urlModel = q.get('imgmodel');
    const model: ImgModel = choice
      ?? (urlModel === 'sdxs' || urlModel === 'sdturbo' ? urlModel : (isMobile ? 'sdxs' : 'sdturbo'));
    const tier = ['q8', 'mixed', 'light'].includes(q.get('imgtier') || '') ? q.get('imgtier') : null;
    return {
      model,
      name: IMG_MODEL_NAME[model],
      taesd: TAESD_DECODER,
      brik: {
        unet: tier ? IMAGE_BRIK[model].unet.replace(/-(q8|mixed|light)\.brik$/, `-${tier}.brik`) : IMAGE_BRIK[model].unet,
        clip: IMAGE_BRIK[model].clip, // CLIP partagé (encodeur figé identique SD-Turbo/SDXS)
      },
    };
  };

  // Charge le pipeline texte→image (CLIP + UNet + TAESD) et entre en mode image. Libère le LLM. Le
  // sous-système de diffusion est importé paresseusement (il reste hors du bundle principal).
  // ⚠️ Lourd : streame les poids (UNet + encodeur de texte) et calcule en f32.
  const loadImageModel = async (imgModelChoice?: ImgModel) => {
    setBrowseOpen(false);
    if (isMobile) setIsSidebarOpen(false);
    if (activeModel) handleUnloadModel();
    leaveImageMode(); // un pipeline image déjà chargé ? le libérer avant d'en reconstruire un
    leaveVideoMode();
    leaveVisionMode();
    setModelState('loading');
    const q = new URLSearchParams(window.location.search);
    const { model, name: modelDisplayName, taesd, brik } = resolveImageModel(imgModelChoice);
    setLoadingStep(
      model === 'sdxs'
        ? t('Loading SDXS-512 (fast 1-step)…', 'Chargement de SDXS-512 (rapide 1-step)…')
        : t('Loading Stable Diffusion Turbo…', 'Chargement de Stable Diffusion Turbo…')
    );
    try {
      const { loadSdTurbo } = await import('@/lib/webgpu/diffusion/sdturbo');
      // Décodeur VAE COMPLET : opt-in par ?vae=full le temps de le mesurer (qualité, temps, VRAM).
      // Il pèse 160 Mo de plus et fait travailler des activations de 268 Mo à 512² — on ne bascule
      // pas un défaut là-dessus sans chiffres, c'est la règle du dépôt.
      const vaeUrl = q.get('vae') === 'full' ? `${SD_TURBO_REV}/vae/diffusion_pytorch_model.fp16.safetensors` : undefined;
      // Poids : BRIK pré-quantifiés d'abord (téléchargement ÷2-÷3, zéro quantification au
      // chargement) avec repli safetensors fp16 si le BRIK n'est pas (encore) hébergé.
      // Overrides dev : ?imgbrik=0 force les safetensors ; ?imgmodel=sdxs charge le UNet distillé
      // (~330 Mo, 1 step) ; ?imgtier=mixed|light change le tier BRIK.
      const stUrls = {
        unet: `${SD_TURBO_REV}/unet/diffusion_pytorch_model.fp16.safetensors`,
        clip: `${SD_TURBO_REV}/text_encoder/model.fp16.safetensors`,
        taesd,
        vae: vaeUrl,
      };
      const p = q.get('finalLN');
      const finalLN = p === null ? undefined : p === '1' || p === 'true';
      // 512px PAR DÉFAUT sur une machine capable. Ce n'est pas un réglage de confort : SD-Turbo est
      // entraîné en 512, et en dessous il ne compose plus — à 256 le même prompt rend un gros plan
      // tronqué sur un fragment de visage là où 512 rend le portrait entier (comparé à seed égale,
      // 2026-08-19). Le coût est de 1,6× à 3× selon la chauffe, ce que la barre de progression rend
      // désormais supportable. Mobile et petits GPU restent en 256 : la VRAM y décide, pas le goût.
      const grosseMachine = !isMobile && gpuCap.tier === 'high';
      const size = Math.min(64, Math.max(8, parseInt(q.get('size') || '', 10) || (grosseMachine ? 64 : 32)));
      const steps = Math.min(4, Math.max(1, parseInt(q.get('steps') || '1', 10) || 1));
      const dutyRaw = q.get('duty');
      // Régime GPU : réglage utilisateur (panneau Réglages), l'URL ?duty= reste l'override dev.
      const pace = { duty: dutyRaw !== null ? Math.min(1, Math.max(0.1, parseFloat(dutyRaw) || 0.6)) : gpuDuty };
      setImageSize(size);
      // Le sélecteur de résolution suit le budget réel de la machine : sur mobile / petit GPU on
      // n'ouvre pas 512² (pic VRAM → GPU repris par l'OS en pleine génération, blocage silencieux).
      setImageQuality(grosseMachine ? 'standard' : 'draft');
      const brikUrls = { ...brik, taesd, vae: vaeUrl };
      const onLost = () => {
        console.warn('[image] device GPU perdu pendant la génération/le chargement image');
        setImageGen(null);
        setModelState('error');
        setErrorMsg(t(
          'The GPU disconnected during image generation: the system reclaimed graphics memory (image generation is heavy on phones). Reload the page or the model to try again; prefer 256px on mobile.',
          "Le GPU s'est déconnecté pendant la génération d'image : le système a repris la mémoire graphique (la génération est lourde sur téléphone). Rechargez la page ou le modèle pour réessayer ; préférez 256px sur mobile.",
        ));
      };
      let gen;
      if (q.get('imgbrik') === '0') {
        gen = await loadSdTurbo(stUrls, { name: modelDisplayName, steps, size, finalLN, pace, onLost, t }, onLoadProgress);
      } else {
        try {
          gen = await loadSdTurbo(brikUrls, { name: modelDisplayName, steps, size, finalLN, pace, onLost, t }, onLoadProgress);
        } catch (be) {
          console.warn('[image] BRIK indisponible → repli safetensors fp16', be);
          setLoadingProgress(null);
          gen = await loadSdTurbo(stUrls, { name: modelDisplayName, steps, size, finalLN, pace, onLost, t }, onLoadProgress);
        }
      }
      setLoadingProgress(null);
      setImageGen(gen);
      setCurrentConvId(null);
      // La taille annoncée est celle que le sélecteur produira VRAIMENT (ratio × résolution retenue),
      // pas `size` — qui n'est plus que le repli quand aucune dimension n'est passée à generate().
      const dep = planImage(imageRatio, grosseMachine ? 'standard' : 'draft', { nativeHighRes: isNativeHighRes(gen), ceiling: imageCeiling });
      setMessages([{
        id: 'welcome', role: 'assistant',
        content: t(
          `Image mode: **${gen.name}**. Describe an image and I'll generate it.\n\n` +
            `Generating at **${dep.w}×${dep.h}px**${grosseMachine ? ', its native size' : ' (your GPU’s budget)'}. ` +
            `The **ratio** and **resolution** selectors sit above the input box: below 512px the model stops composing properly, so smaller sizes are drafts.`,
          `Mode image : **${gen.name}**. Décris une image, je la génère.\n\n` +
            `Génération en **${dep.w}×${dep.h}px**${grosseMachine ? ', sa taille native' : ' (le budget de ton GPU)'}. ` +
            `Les sélecteurs de **format** et de **résolution** sont au-dessus de la zone de saisie : en dessous de 512px le modèle ne compose plus correctement, les tailles inférieures sont donc des brouillons.`,
        ),
      }]);
      setModelState('ready');
    } catch (e: any) {
      console.error('[image] chargement SD-Turbo échoué', e);
      setLoadingProgress(null);
      setImageGen(null);
      setModelState('idle');
      setMessages([{ id: 'welcome', role: 'assistant', content: t(`Failed to load SD-Turbo: ${e?.message || e}`, `Échec du chargement de SD-Turbo : ${e?.message || e}`), isError: true }]);
    }
  };

  // Rapporteur de progression des pipelines lourds : le libellé va dans l'écran de chargement, et
  // les octets — quand l'étape en a — alimentent la MÊME barre + le même temps restant que le
  // chemin LLM (useTransferRate via setLoadingProgress). Sans lui, une image ou une vidéo se
  // chargeait derrière une simple ligne de texte, sans rien dire du temps restant.
  const onLoadProgress = (s: string, bytes?: { loaded: number; total: number }) => {
    setLoadingStep(s);
    if (bytes?.total) setLoadingProgress({ loaded: bytes.loaded, total: bytes.total, percentage: Math.round((100 * bytes.loaded) / bytes.total) });
  };

  // ── Mode VIDÉO (AnimateDiff-Lightning, desktop) ────────────────────────────────────────────────
  // L'onglet PRODUIT du labo /video-test (§ 3 P2) : CLIP-L → UNet SD 1.5 + 21 modules motion →
  // TAESD par frame, tout en BRIK q8 (~1,5 Go). Desktop uniquement (thermique) ; duty-cycle par
  // défaut hérité du réglage GPU (gpuDuty), ?duty= reste l'override dev comme en image.
  const loadVideoModel = async (engine: 'animatediff' | 'ltx' = 'animatediff') => {
    setBrowseOpen(false);
    if (activeModel) handleUnloadModel();
    leaveImageMode();
    leaveVideoMode();
    leaveVisionMode();
    setModelState('loading');
    const useLtx = engine === 'ltx' || new URLSearchParams(window.location.search).get('vengine') === 'ltx';
    setLoadingStep(useLtx ? t('Loading the video pipeline (LTX-Video)…', 'Chargement du pipeline vidéo (LTX-Video)…') : t('Loading the video pipeline (AnimateDiff)…', 'Chargement du pipeline vidéo (AnimateDiff)…'));
    try {
      const { loadVideoGenerator } = await import('@/lib/webgpu/video/videoGen');
      // LTX-Video (T5 + DiT + décodeur ; le chat demande size 256 → 384×256, 49 images) : la carte
      // « LTX-Video 2B », ou ?vengine=ltx qui le substitue à AnimateDiff. BRIK sur le Hub (LTX_BRIK).
      if (useLtx) {
        const { loadLtxGenerator } = await import('@/lib/webgpu/video/ltxGen');
        const gen = await loadLtxGenerator(LTX_BRIK, onLoadProgress, t);
        gen.engine.onLost = (info) => { if (info?.reason === 'destroyed') return; console.warn('[video] device GPU perdu (LTX)'); setVideoGen(null); setModelState('idle'); };
        setVideoEngine('ltx');
        setVideoGen(gen);
        setCurrentConvId(null);
        setMessages([{ id: 'welcome', role: 'assistant', content: t(
          'Video mode: **LTX-Video 2B** (preview). Describe a scene: 2 seconds in 384×256 at 25 fps, about 22 s of GPU work on an M4 Mac.',
          'Mode vidéo : **LTX-Video 2B** (aperçu). Décris une scène : 2 secondes en 384×256 à 25 im/s, environ 22 s de calcul GPU sur un Mac M4.') }]);
        setModelState('ready');
        return;
      }
      const q = new URLSearchParams(window.location.search);
      const dutyRaw = q.get('duty');
      const pace = { duty: dutyRaw !== null ? Math.min(1, Math.max(0.1, parseFloat(dutyRaw) || 0.6)) : gpuDuty };
      // PAS d'enrichissement de prompt par défaut (retour Romain) : le LFM développait le prompt
      // d'une ligne en direction visuelle, mais un clip demande déjà plusieurs minutes et cette
      // étape s'ajoutait DEVANT, avant la moindre frame. Le levier reste en ?enrich=1, et le labo
      // /video-test le garde par défaut, lui. Sans URL de LFM, enrich() est un no-op.
      const enrichOn = q.get('enrich') === '1';
      // Le libellé ET les octets : le pipeline pèse ~1,5 Go, une ligne de texte sans barre ni
      // temps restant laisse l'utilisateur devant un écran qui semble figé (retour Romain).
      // Module motion = nombre de pas (checkpoint Lightning distillé) : VIDEO_STEPS_DEFAULT, ou
      // ?vsteps=1|2|4 pour comparer. ?vmotion=/chemin : un fichier servi en local avant téléversement
      // (même origine seulement — pas de poids arbitraires depuis l'URL).
      const vs = Number(q.get('vsteps'));
      const steps: 1 | 2 | 4 = vs === 1 || vs === 2 || vs === 4 ? vs : VIDEO_STEPS_DEFAULT;
      const vmotion = q.get('vmotion');
      const motion = vmotion?.startsWith('/') ? vmotion : VIDEO_MOTION[steps];
      // ?vrife=/chemin : poids RIFE servis en local (même origine) avant téléversement.
      const vrife = q.get('vrife');
      const rife = vrife?.startsWith('/') ? vrife : VIDEO_BRIK.rife;
      const gen = await loadVideoGenerator({ ...VIDEO_BRIK, motion, steps, rife, ...(enrichOn ? { lfm: MOBILE_BRIK_URL } : {}) }, onLoadProgress, pace, t);
      // Une génération dure des MINUTES : c'est le mode le plus exposé à une reprise de VRAM par
      // l'OS. Même filet que la vision — erreur récupérable plutôt qu'une attente infinie.
      gen.engine.onLost = (info) => {
        if (info?.reason === 'destroyed') return;
        console.warn('[video] device GPU perdu pendant la génération/le chargement vidéo');
        setVideoGen(null);
        setModelState('error');
        setErrorMsg(t(
          'The GPU disconnected during video generation (it needs ~1.5 GB of VRAM for the whole clip). Reload the model to try again.',
          'Le GPU s’est déconnecté pendant la génération vidéo (elle demande ~1,5 Go de VRAM pendant tout le clip). Recharge le modèle pour réessayer.',
        ));
      };
      setLoadingProgress(null);
      setVideoEngine('animatediff');
      setVideoGen(gen);
      setCurrentConvId(null);
      setMessages([{
        id: 'welcome', role: 'assistant',
        content: t(
          'Video mode: **AnimateDiff** (beta). Describe a scene and I’ll generate a short looping clip in 256px.\n\n' +
            'Set its **length** above the input box: more frames means longer motion, and proportionally longer compute. ' +
            '⏱️ About **10 seconds** of GPU work for a 16-frame clip on an M4 Mac, longer on smaller GPUs: elapsed time and time remaining are shown as it goes.',
          'Mode vidéo : **AnimateDiff** (bêta). Décris une scène, je génère un court clip en boucle en 256px.\n\n' +
            'Sa **longueur** se règle au-dessus de la zone de saisie : plus de frames donne un mouvement plus long, et un calcul proportionnellement plus long. ' +
            '⏱️ Environ **10 secondes** de calcul GPU pour un clip de 16 frames sur un Mac M4, davantage sur un GPU plus modeste : le temps écoulé et le temps restant s’affichent au fur et à mesure.',
        ),
      }]);
      setModelState('ready');
    } catch (e: unknown) {
      console.error('[video] chargement AnimateDiff échoué', e);
      setLoadingProgress(null);
      setVideoGen(null);
      setModelState('idle');
      setMessages([{ id: 'welcome', role: 'assistant', content: t(`Failed to load the video pipeline: ${(e as Error)?.message || e}`, `Échec du chargement du pipeline vidéo : ${(e as Error)?.message || e}`), isError: true }]);
    }
  };

  // ── Mode VISION (Qwen2-VL 2B, desktop) ─────────────────────────────────────────────────────────
  // Charge le LLM Q8_0 (~1 Go) + le mmproj ViT (~1,3 Go, quantifié q8 au chargement) sur un engine
  // partagé. Desktop uniquement (~2,6 Go VRAM) — la tuile n'apparaît pas sur mobile.
  const loadVisionModel = async () => {
    setBrowseOpen(false);
    if (activeModel) handleUnloadModel();
    leaveImageMode();
    leaveVideoMode();
    leaveVisionMode();
    setModelState('loading');
    setLoadingStep(t('Loading Qwen2-VL (vision)…', 'Chargement de Qwen2-VL (vision)…'));
    try {
      const { loadVisionSession } = await import('@/lib/webgpu/vision/qwen2vl');
      const s = await loadVisionSession({ t }, onLoadProgress);
      s.engine.onLost = (info) => {
        if (info?.reason === 'destroyed') return;
        console.warn('[vision] device GPU perdu');
        leaveVisionMode();
        setModelState('error');
        setErrorMsg(t('The GPU disconnected (vision needs ~2.6 GB of VRAM). Reload the model to try again.',
          'Le GPU s’est déconnecté (la vision demande ~2,6 Go de VRAM). Recharge le modèle pour réessayer.'));
      };
      setVisionSession(s);
      setCurrentConvId(null);
      visionKvRef.current = { convId: null, sess: '', fed: 0, pending: [] };
      setMessages([{
        id: 'welcome', role: 'assistant',
        content: t(
          'Vision mode: **Qwen2-VL 2B**. Attach an image (📎 button) and ask a question about it: everything runs locally on your GPU.',
          'Mode vision : **Qwen2-VL 2B**. Joins une image (bouton 📎) et pose une question dessus : tout tourne localement sur ton GPU.',
        ),
      }]);
      setModelState('ready');
    } catch (e: any) {
      console.error('[vision] chargement échoué', e);
      leaveVisionMode();
      setModelState('idle');
      setMessages([{ id: 'welcome', role: 'assistant', content: t(`Failed to load Qwen2-VL: ${e?.message || e}`, `Échec du chargement de Qwen2-VL : ${e?.message || e}`), isError: true }]);
    }
  };

  // Un tour de chat vision : compose le template Qwen2 (+ bloc image injecté s'il y a une pièce
  // jointe), préfille, puis décode token par token (échantillonnage temp 0.7 / top-k 40, affichage
  // throttlé). Multi-tours : le KV persiste tant qu'on reste dans la même conversation ; rouvrir
  // une vieille conv vision repart d'un contexte NEUF (les pixels des images ne sont pas persistés).
  const handleVisionMessage = async (prompt: string) => {
    const s = visionSession;
    if (!s) return;
    const img = pendingImage;
    setPendingImage(null);
    setUserInput('');
    if (!currentConvId) beginConversation();
    const vk = visionKvRef.current;
    const fresh = vk.convId !== currentConvId || vk.sess === '';
    setMessages(prev => [...prev, {
      id: nextMsgId(), role: 'user', content: prompt,
      // L'aperçu est stocké UNE fois. Il l'était trois (url + thumb + full, la même data URL) : le
      // message part tel quel en IndexedDB, donc chaque pièce jointe y pesait le triple. `full` sert
      // aux images GÉNÉRÉES (régénérables depuis prompt+seed sauf en img2img) — une pièce jointe
      // n'est pas régénérable et n'a rien à y faire, et `thumb` ne sert que quand `url` manque.
      // w/h décrivent l'aperçu, pas l'original : c'est `url` qu'ils dimensionnent à l'affichage.
      ...(img ? { image: { url: img.preview, w: img.previewW, h: img.previewH } } : {}),
    }]);
    const aId = nextMsgId();
    setMessages(prev => [...prev, { id: aId, role: 'assistant', content: '' }]);
    setModelState('generating');
    const abort = new AbortController();
    abortControllerRef.current = abort;
    const setA = (content: string) => setMessages(prev => prev.map(m => m.id === aId ? { ...m, content } : m));
    try {
      const { encodeText, encodeImageBlock, IM_END, ENDOFTEXT } = await import('@/lib/webgpu/vision/qwen2vl');
      const { sampleNextToken } = await import('@/lib/webgpu/sampling');
      if (fresh) {
        s.model.reset();
        vk.convId = currentConvId ?? `conv-${Date.now()}`;
        vk.sess = `vision-${Date.now()}`;
        vk.fed = 0;
        vk.pending = [];
      }
      const ids: number[] = [...vk.pending];
      vk.pending = [];
      ids.push(...await encodeText(s, vk.fed === 0 && ids.length === 0
        ? '<|im_start|>system\nYou are a helpful assistant.<|im_end|>\n<|im_start|>user\n'
        : '\n<|im_start|>user\n'));
      const inject: { at: number; rows: Float32Array }[] = [];
      if (img) {
        setA(t('Encoding the image…', 'Encodage de l’image…'));
        const block = await encodeImageBlock(s, img.dataUrl, (p) => setA(p));
        const at = vk.fed + ids.length + block.localAt;
        s.model.visionSegments.push({ at, gh: block.gh, gw: block.gw });
        inject.push({ at, rows: block.rows });
        ids.push(...block.ids);
      }
      ids.push(...await encodeText(s, `${prompt}<|im_end|>\n<|im_start|>assistant\n`));
      setA(t('Prefill…', 'Préfill…'));
      let tokens = ids, past = vk.fed;
      const outIds: number[] = [];
      let lastPaint = 0;
      for (let step = 0; step < 768; step++) {
        if (abort.signal.aborted) break;
        const logits = await s.model.logitsKV(tokens, past, vk.sess, step === 0 ? inject : undefined);
        past += tokens.length;
        const next = sampleNextToken(logits, { temperature: 0.7, topK: 40 });
        if (next === IM_END || next === ENDOFTEXT) { vk.pending = [IM_END]; break; }
        outIds.push(next);
        tokens = [next];
        vk.pending = [next]; // re-préfillé au tour suivant si on s'arrête ici (budget/stop)
        const now = performance.now();
        if (now - lastPaint > 120) { lastPaint = now; setA(s.tokenizer.decode(outIds, { skip_special_tokens: true })); }
      }
      vk.fed = past;
      const text = s.tokenizer.decode(outIds, { skip_special_tokens: true });
      setA(text || t('(empty answer)', '(réponse vide)'));
    } catch (e: any) {
      console.error('[vision] génération échouée', e);
      setMessages(prev => prev.map(m => m.id === aId ? { ...m, content: t(`Vision error: ${e?.message || String(e)}`, `Erreur vision : ${e?.message || String(e)}`), isError: true } : m));
    } finally {
      abortControllerRef.current = null;
      setModelState('ready');
    }
  };

  // Generate an image from a prompt (image mode). Mirrors handleSendMessage's message flow but calls
  // the image generator and stores the result as an image bubble instead of streaming tokens.
  // « Affiner cette image » : reprend le prompt dans le composer et mémorise la SEED de l'image
  // source — le prochain envoi régénère avec le même bruit initial (composition conservée), le
  // texte enrichi fait le raffinement. Consommée une fois puis effacée.
  // Si l'image source est AFFICHÉE (url dispo) et que le générateur sait faire du vrai img2img,
  // on repart de ses PIXELS (TAESD encodeur + re-bruitage partiel) au lieu de la seule seed —
  // fidélité bien meilleure. Force réglable via ?strength= (défaut 0.55).
  const refineSeedRef = useRef<number | null>(null);
  const refineUrlRef = useRef<string | null>(null);
  const handleRefineImage = (prompt: string, seed: number, url?: string) => {
    refineSeedRef.current = seed;
    refineUrlRef.current = url ?? null;
    setUserInput(prompt);
    textareaRef.current?.focus();
  };

  const handleGenerateImage = async (prompt: string) => {
    if (!imageGen) return;
    if (!currentConvId) beginConversation();
    setMessages(prev => [...prev, { id: nextMsgId(), role: 'user', content: prompt }]);
    setUserInput('');
    setAttachments([]);
    const aId = nextMsgId();
    const debut = Date.now();
    genCancelRef.current = false;
    setMessages(prev => [...prev, { id: aId, role: 'assistant', content: t('Generating…', 'Génération…'), gen: { startedAt: debut } }]);
    setModelState('generating');
    try {
      // Le libellé ET la fraction : c'est elle qui donne la barre et le temps restant. Une étape
      // sans fraction garde la dernière connue plutôt que de faire reculer la barre.
      const onProgress = (s: string, _b?: { loaded: number; total: number }, frac?: number) => {
        if (genCancelRef.current) throw new Error(CANCEL);
        setMessages(prev => prev.map(m => m.id === aId ? { ...m, content: s, gen: { startedAt: debut, frac: frac ?? m.gen?.frac } } : m));
      };
      // Plafond mobile : 256px max même si un vieux réglage/URL porte 512 (pic VRAM → GPU repris
      // par l'OS en pleine génération — le sélecteur ne propose plus 512 sur téléphone).
      const refineSeed = refineSeedRef.current ?? undefined;
      const refineUrl = refineUrlRef.current;
      refineSeedRef.current = null;
      refineUrlRef.current = null;
      let img;
      if (refineUrl && imageGen.generateImg2Img) {
        // Affinage par les pixels (vrai img2img) — taille de sortie = taille de la source.
        const strength = (() => { const v = parseFloat(new URLSearchParams(location.search).get('strength') ?? ''); return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.55; })();
        img = await imageGen.generateImg2Img(prompt, refineUrl, strength, onProgress, refineSeed, gpuDuty);
      } else {
        const plan = planImage(imageRatio, imageQuality, { nativeHighRes: isNativeHighRes(imageGen), ceiling: imageCeiling });
        img = await imageGen.generate(prompt, onProgress, refineSeed, { h: plan.latentH, w: plan.latentW }, gpuDuty);

        if (plan.upscale === 2) {
          // Agrandissement ×2 GPU (bicubique + rehaussement d'arêtes) pour servir hd/fhd sur un
          // modèle natif 512. Échec = on garde l'image native : mieux vaut 512 que rien.
          const { upscaleGpu2x } = await import('@/lib/webgpu/diffusion/upscaler');
          const engine = imageGen?.engine ?? activeEngine;
          if (engine) {
            try {
              img = await upscaleGpu2x(engine, img, 0.5);
            } catch (upErr) {
              console.warn('[image] agrandissement ×2 échoué, image native conservée', upErr);
            }
          }
        }
      }
      setMessages(prev => prev.map(m => m.id === aId ? { ...m, content: '', gen: undefined, image: { url: img.url, w: img.w, h: img.h, thumb: img.thumb, prompt, seed: img.seed, full: img.full } } : m));
    } catch (e: any) {
      const annule = (e as Error)?.message === CANCEL;
      setMessages(prev => prev.map(m => m.id === aId ? { ...m, gen: undefined,
        content: annule ? t('Generation cancelled.', 'Génération annulée.') : t(`Generation error: ${e?.message || String(e)}`, `Erreur de génération : ${e?.message || String(e)}`),
        isError: !annule } : m));
    } finally {
      setModelState('ready');
    }
  };

  // Agrandissement ×2 sur GPU (bicubique + rehaussement d'arêtes) d'une image déjà produite.
  const handleUpscaleImage = async (msgId: string, img: NonNullable<Message['image']>) => {
    if (upscalingId) return;
    setUpscalingId(msgId);
    // Moteur EMPRUNTÉ (pipeline image ou LLM actif) ou créé pour l'occasion. Dans le second cas il
    // faut le détruire : sans ça chaque clic sur « Upscale » laissait un device WebGPU vivant — un
    // agrandissement se fait justement quand aucun modèle n'est chargé, donc la fuite était la
    // trajectoire NORMALE, pas le cas limite.
    let jetable: WebGpuEngineT | null = null;
    try {
      const { upscaleGpu2x } = await import('@/lib/webgpu/diffusion/upscaler');
      let engine = imageGen?.engine ?? activeEngine;
      if (!engine) {
        const { WebGpuEngine } = await import('@/lib/webgpu/kernels');
        jetable = new WebGpuEngine();
        await jetable.init();
        engine = jetable;
      }
      const upscaled = await upscaleGpu2x(engine, img, 0.5);
      setMessages(prev => prev.map(m => m.id === msgId ? {
        ...m,
        image: {
          ...m.image!,
          url: upscaled.url,
          full: upscaled.full,
          thumb: upscaled.thumb,
          w: upscaled.w,
          h: upscaled.h,
        }
      } : m));
    } catch (err) {
      console.error('[image] agrandissement ×2 échoué', err);
    } finally {
      jetable?.destroy?.();
      setUpscalingId(null);
    }
  };

  // Poster d'un clip : la 1re frame réduite en data URL JPEG (~96px). C'est la SEULE trace du clip
  // qui persiste (le blob WebM meurt avec la session) — régénérer coûte des minutes, contrairement
  // à une image, donc pas de « révéler » : le poster dit ce que la conversation contenait.
  const frameToPoster = (frame: ImageData): string | undefined => {
    try {
      const c = document.createElement('canvas');
      const w = 96, h = Math.round((frame.height / frame.width) * 96);
      const full = document.createElement('canvas');
      full.width = frame.width; full.height = frame.height;
      full.getContext('2d')!.putImageData(frame, 0, 0);
      c.width = w; c.height = h;
      c.getContext('2d')!.drawImage(full, 0, 0, w, h);
      return c.toDataURL('image/jpeg', 0.6);
    } catch { return undefined; }
  };

  const handleGenerateVideo = async (prompt: string) => {
    if (!videoGen) return;
    if (!currentConvId) beginConversation();
    setMessages(prev => [...prev, { id: nextMsgId(), role: 'user', content: prompt }]);
    setUserInput('');
    setAttachments([]);
    const aId = nextMsgId();
    const debutClip = Date.now();
    genCancelRef.current = false;
    setMessages(prev => [...prev, { id: aId, role: 'assistant', content: t('Generating the clip…', 'Génération du clip…'), gen: { startedAt: debutClip } }]);
    setModelState('generating');
    try {
      const onProgress = (s: string, _b?: { loaded: number; total: number }, frac?: number) => {
        if (genCancelRef.current) throw new Error(CANCEL);
        setMessages(prev => prev.map(m => m.id === aId ? { ...m, content: s, gen: { startedAt: debutClip, frac: frac ?? m.gen?.frac } } : m));
      };
      const q = new URLSearchParams(window.location.search);
      // 16 frames par défaut (≈ 1,3 s de mouvement unique, bouclé au montage) ; ?vframes=8..32 en
      // dev — 32 est le MAXIMUM du modèle (pos_embed temporel [1,32,C]). ?enrich=1 rallume le LFM.
      // ?vframes=8 reste possible pour un banc, mais 8 frames sortent abîmées (module motion entraîné
      // sur 16) : le composer ne le propose plus.
      const frames = Math.min(32, Math.max(8, parseInt(q.get('vframes') || '', 10) || videoFrames));
      let finalPrompt = prompt;
      if (q.get('enrich') === '1') {
        onProgress(t('Enriching the prompt (local LLM)…', 'Enrichissement du prompt (LLM local)…'));
        finalPrompt = await videoGen.enrich(prompt, onProgress);
      }
      // ?vseed=N : graine fixe, pour comparer deux réglages (4 pas / 2 pas) sur le MÊME clip.
      const vseed = parseInt(q.get('vseed') || '', 10);
      // ?vinterp=1|2|4 : images au total par image générée (RIFE) ; 1 = clip brut de 16 frames.
      const vi = Number(q.get('vinterp'));
      const interp = vi === 1 || vi === 2 || vi === 4 ? vi : VIDEO_INTERP_DEFAULT;
      const res = await videoGen.generate(finalPrompt, { frames, size: 256, interp, onProgress, ...(Number.isFinite(vseed) ? { seed: vseed } : {}) });
      onProgress(t('Encoding the video (WebM)…', 'Compilation de la vidéo (WebM)…'));
      const { framesToWebm } = await import('@/lib/webgpu/video/videoGen');
      // UNE passe de la séquence (16 frames à 12 fps = 1,3 s) : MediaRecorder enregistre en TEMPS RÉEL,
      // et la version bouclée de ~10 s faisait attendre ~10 s de plus après la fin du calcul GPU, pour
      // un clip que la bulle lit déjà en boucle (`<video loop>`). La version longue — celle qu'on
      // enregistre — est fabriquée APRÈS, en arrière-plan, et remplace l'URL quand elle est prête.
      // ?vfastwebm=0 : l'ancien chemin (une seule vidéo bouclée de ~10 s) — bras témoin du banc.
      // LTX : JAMAIS de version bouclée. Le modèle n'est pas entraîné à boucler (AnimateDiff l'est) :
      // 49 images à 25 im/s répétées 5× donnaient un fichier de 9,8 s avec un saut toutes les 2 s, là
      // où le composer annonce « 2 s ». Le fichier enregistré est le clip réel ; la bulle boucle seule.
      const slowWebm = q.get('vfastwebm') === '0' && videoEngine !== 'ltx';
      const url = await framesToWebm(res.frames, res.fps, slowWebm ? 10 : 0); // null si non supporté
      if (url && !slowWebm && videoEngine !== 'ltx') {
        void framesToWebm(res.frames, res.fps).then((longUrl) => {
          if (!longUrl) return;
          setMessages(prev => prev.map(m => m.id === aId && m.video?.url === url ? { ...m, video: { ...m.video, url: longUrl } } : m));
          URL.revokeObjectURL(url);
        });
      }
      const first = res.frames[0];
      setMessages(prev => prev.map(m => m.id === aId ? {
        ...m,
        content: url ? '' : t('WebM not supported by this browser: clip lost after generation.', 'WebM non supporté par ce navigateur : clip perdu après génération.'),
        gen: undefined,
        video: { url: url ?? undefined, w: first.width, h: first.height, poster: frameToPoster(first), prompt, seed: res.seed, frames: res.frames.length, ms: res.ms },
      } : m));
    } catch (e: unknown) {
      const annule = (e as Error)?.message === CANCEL;
      setMessages(prev => prev.map(m => m.id === aId ? { ...m, gen: undefined,
        content: annule ? t('Clip cancelled.', 'Clip annulé.') : t(`Generation error: ${(e as Error)?.message || String(e)}`, `Erreur de génération : ${(e as Error)?.message || String(e)}`),
        isError: !annule } : m));
    } finally {
      setModelState('ready');
    }
  };

  // Click-to-reveal a persisted image: regenerate the full PNG from its prompt+seed (only the blurred
  // thumb was stored). Needs the image model loaded. Deterministic → identical to the original.
  const revealImage = async (id: string, prompt?: string, seed?: number) => {
    if (!imageGen || !prompt) return;
    // Regenerate at the ORIGINAL size (w/8, h/8), not the current selector — seed+size must both match
    // for the deterministic regeneration to reproduce the persisted thumbnail's image.
    const orig = messages.find(m => m.id === id)?.image;
    const origLatent = (orig?.w && orig?.h)
      ? { w: Math.max(8, Math.round(orig.w / 8)), h: Math.max(8, Math.round(orig.h / 8)) }
      : (orig?.w ? Math.max(8, Math.round(orig.w / 8)) : undefined);
    setMessages(prev => prev.map(m => (m.id === id && m.image) ? { ...m, image: { ...m.image, revealing: true } as Message['image'] } : m));
    try {
      const img = await imageGen.generate(prompt, undefined, seed, origLatent, gpuDuty);
      setMessages(prev => prev.map(m => (m.id === id && m.image) ? { ...m, image: { ...m.image, url: img.url, revealing: false } } : m));
    } catch (e) {
      console.error('[image] révélation échouée', e);
      setMessages(prev => prev.map(m => (m.id === id && m.image) ? { ...m, image: { ...m.image, revealing: false } } : m));
    }
  };

  const handleSendMessage = async (
    textToSend?: string,
    customAttachments?: PastedAttachment[],
    customPendingImage?: { dataUrl: string; preview: string; w: number; h: number; previewW: number; previewH: number } | null
  ) => {
    // Si l'inférence est déjà en cours, on empile le message dans la file d'attente
    if (modelState === 'generating') {
      const typed = (textToSend ?? userInput).trim();
      const sentAttachments = customAttachments ?? attachments;
      const curPendingImage = customPendingImage ?? pendingImage;
      if (!typed && sentAttachments.length === 0 && !curPendingImage) return;

      const qItem: QueuedMessage = {
        id: nextMsgId(),
        text: typed,
        attachments: [...sentAttachments],
        pendingImage: curPendingImage ? { ...curPendingImage } : null,
        createdAt: Date.now(),
      };
      setMessageQueue(prev => [...prev, qItem]);
      setUserInput('');
      setAttachments([]);
      setPendingImage(null);
      return;
    }

    // Si clic direct sur Envoyer alors que le champ est vide mais qu'il y a une file d'attente
    if (textToSend === undefined && !userInput.trim() && attachments.length === 0 && !pendingImage) {
      if (messageQueue.length > 0) {
        const [nextMsg, ...remaining] = messageQueue;
        setMessageQueue(remaining);
        stoppedByUserRef.current = false;
        void handleSendMessage(nextMsg.text, nextMsg.attachments, nextMsg.pendingImage);
      }
      return;
    }

    // Vision mode: image + texte → texte (Qwen2-VL).
    if (visionSession) {
      const prompt = (textToSend ?? userInput).trim();
      if (customPendingImage) setPendingImage(customPendingImage);
      if (prompt && modelState === 'ready') void handleVisionMessage(prompt);
      return;
    }
    // Video mode: the prompt produces a short clip (AnimateDiff), not an LLM token stream.
    if (videoGen) {
      const prompt = (textToSend ?? userInput).trim();
      if (prompt && modelState === 'ready') void handleGenerateVideo(prompt);
      return;
    }
    // Image mode: a text→image model is loaded → the prompt produces an image, not an LLM token stream.
    if (imageGen) {
      const prompt = (textToSend ?? userInput).trim();
      if (prompt && modelState === 'ready') void handleGenerateImage(prompt);
      return;
    }
    const typed = textToSend ?? userInput;
    const sentAttachments = customAttachments ?? (textToSend ? [] : attachments);
    const text = composeOutgoing(typed, sentAttachments);
    if (!text.trim()) return;

    // Si aucun modèle n'est encore chargé, on lance le modèle léger recommandé et on garde la question
    if (modelState === 'idle') {
      pendingAutoPromptRef.current = text;
      setUserInput('');
      setAttachments([]);
      setPendingImage(null);
      setMessages([{ id: nextMsgId(), role: 'user', content: text }]);
      void handleStreamBrik(MOBILE_BRIK_URL, 'composer-quickstart');
      return;
    }

    if (modelState !== 'ready' || !activeModel || !activeTokenizer) return;
    
    stoppedByUserRef.current = false;
    const activeAbortController = new AbortController();
    abortControllerRef.current = activeAbortController;

    // Start a new saved conversation on the first message of a fresh chat.
    if (!currentConvId) beginConversation();

    stickToBottomRef.current = true; // envoyer = revenir suivre la réponse
    const userMsgId = nextMsgId();
    const newUserMessage: Message = { id: userMsgId, role: 'user', content: text };

    setMessages(prev => {
      if (prev.some(m => m.role === 'user' && m.content === text)) {
        return prev;
      }
      return [...prev, newUserMessage];
    });
    setUserInput('');
    setAttachments([]);
    setModelState('generating');

    const assistantMsgId = nextMsgId();
    setMessages(prev => [...prev, { id: assistantMsgId, role: 'assistant', content: '' }]);
    
    try {
      // NB : pas de activeModel.reset() ici — le cache KV du tour précédent est réutilisé (préfixe
      // commun). L'engine se réinitialise seul quand on démarre une session neuve (pastLen 0).

      // Recherche web opt-in : la question part vers Wikipédia, les extraits sont injectés dans le
      // TOUR COURANT du prompt uniquement (le message affiché et l'historique gardent le texte brut,
      // donc le préfixe KV des tours passés reste réutilisable). RAG minimal, pas de tool-calling —
      // fiable même sur un petit modèle. Échec de recherche → réponse sans contexte, jamais bloquant.
      let modelText = text;
      let webNote = '';
      if (webSearchOn) {
        setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: t('🌐 Searching the web…', '🌐 Recherche web…') } : m));
        const { searchWeb } = await import('@/lib/webSearch');
        const results = await searchWeb(text, locale === 'fr' ? 'fr' : 'en');
        if (results.length) {
          modelText = `${text}\n\n[Contexte issu d'une recherche web (Wikipédia). Appuie-toi sur ces extraits et cite tes sources :]\n` +
            results.map((r, i) => `(${i + 1}) ${r.title} : ${r.extract}\nSource : ${r.url}`).join('\n');
          webNote = ` · 🌐 ${results.length} ${results.length > 1 ? t('Wikipedia sources', 'sources Wikipédia') : t('Wikipedia source', 'source Wikipédia')}`;
        }
        setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: '' } : m));
      }

      // Lecture d'un lien collé (opt-in) : le texte de la page est injecté dans le tour courant.
      if (urlReadOn) {
        const urlMatch = text.match(/https?:\/\/[^\s)>"']+/);
        if (urlMatch) {
          setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: t('🔗 Reading the link…', '🔗 Lecture du lien…') } : m));
          const { readUrl } = await import('@/lib/webSearch');
          const page = await readUrl(urlMatch[0]);
          if (page) {
            modelText += `\n\n[Contenu de la page ${page.url} :]\n${page.content}`;
            webNote += t(' · 🔗 link read', ' · 🔗 lien lu');
          }
          setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: '' } : m));
        }
      }

      // Calculatrice locale : les expressions détectées sont évaluées EXACTEMENT côté CPU et le
      // résultat injecté — les petits modèles se trompent systématiquement en arithmétique.
      if (localToolsOn) {
        const calcs = detectCalcs(text);
        if (calcs.length) {
          modelText += `\n\n[Calculatrice. Résultats exacts, utilise-les tels quels : ${calcs.map((c) => `${c.expr} = ${formatCalc(c.value)}`).join(' ; ')}]`;
          webNote += t(' · 🧮 calc', ' · 🧮 calcul');
        }
      }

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

      // 1. Encode prompt. transformers v4 returns input_ids as a BigInt64Array, so coerce each
      // id to a plain Number — the WebGPU engine indexes with it (BigInt × Number would throw).
      // Cache inter-tours (tokCacheRef) : si le prompt courant étend celui du tour précédent, seul
      // le delta est tokenisé (add_special_tokens:false — les spéciaux éventuels sont déjà dans le
      // préfixe caché). Le token à la couture peut différer de la tokenisation canonique (fusion BPE
      // à travers la frontière) mais décode EXACTEMENT le même texte, et le préfixe KV compare `fed`
      // à nos propres ids → cohérent par construction. Tout mismatch (conv chargée, injection web au
      // tour passé, régénération) retombe sur la tokenisation complète. Kill-switch : ?tokcache=0.
      const toIds = (enc: { input_ids: { data: ArrayLike<number | bigint> } }) =>
        Array.from(enc.input_ids.data, (v) => Number(v));
      const tokCacheOn = new URLSearchParams(window.location.search).get('tokcache') !== '0';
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

      // 2. Prefill phase — incrémental : on ne (re)calcule que les tokens ABSENTS du cache KV.
      // Au tour N, le prompt = préfixe déjà en cache (tours précédents) + nouveau tour → coût
      // O(nouveau message) au lieu de O(historique entier). Sur mobile (~10 t/s de prefill), le
      // re-prefill complet doublait le temps de réponse dès le 2e message.
      // Kill-switches de diagnostic (régression device-specific, surtout mobile) :
      //   ?kvreuse=0  → désactive la réutilisation KV inter-tours (session neuve à chaque message)
      //   ?gputopk=0  → revient au sampling CPU plein-vocab (readback complet des logits)
      const dbg = new URLSearchParams(window.location.search);
      const kvReuseOn = dbg.get('kvreuse') !== '0';
      // GPU top-k désactivable par URL ET auto-désactivé si le self-test l'a jugé cassé sur ce GPU
      // (topKOk=false → repli CPU plein-vocab, plus lent mais toujours correct).
      const gpuTopkOn = dbg.get('gputopk') !== '0' && activeEngine?.topKOk !== false;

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
      const newPromptTokens = promptTokens.slice(pastLen);
      console.log(`[kv] ${pastLen > 0 ? `session réutilisée — préfixe ${pastLen}/${promptTokens.length} tokens déjà en cache` : `session neuve — prefill complet (${promptTokens.length} tokens)`}${kvReuseOn ? '' : ' [réutilisation coupée par ?kvreuse=0]'} · sampling ${gpuTopkOn ? 'GPU top-k' : 'CPU plein-vocab [?gputopk=0]'}`);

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
        if (activeAbortController.signal.aborted) throw new DOMException('aborted', 'AbortError');
        if (showPrefillProgress) {
          const doneToks = Math.min(c + chunk.length, newPromptTokens.length);
          setMessages(prev => prev.map(m => m.id === assistantMsgId
            ? { ...m, content: t(`⏳ Reading the context: ${doneToks}/${newPromptTokens.length} tokens…`, `⏳ Lecture du contexte : ${doneToks}/${newPromptTokens.length} tokens…`) }
            : m));
        }
        if (gpuTopkOn) {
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
      let assistantText = stripTurnMarkers(await activeTokenizer.decode([currentToken], { skip_special_tokens: true }));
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
      
      setMessages(prev => prev.map(m => {
        if (m.id === assistantMsgId) {
          return { ...m, content: assistantText };
        }
        return m;
      }));
      
      // 3. Autoregressive decoding phase.
      // Perf mobile : l'ancien chemin re-détokenisait TOUTE la séquence et re-rendait toute la liste
      // de messages À CHAQUE token (O(n²) cumulé, sur le main thread, ENTRE deux soumissions GPU →
      // tout est sérialisé). Désormais : détection d'arrêt sur la queue seule (8 tokens ≈ 30+ chars,
      // les marqueurs font ≤ ~22), et affichage throttlé à ~8 Hz + rendu final complet.
      const tDecodeStart = performance.now();
      let stepCount = 1;
      let lastUiMs = 0;

      // Bandeau diagnostic sous la réponse : ce qui a RÉELLEMENT tourné (précision, format KV,
      // chemin de sampling, réutilisation du préfixe) — indispensable pour les tests mobiles.
      // Honnêteté du bandeau : si le FICHIER est plus quantifié que la précision demandée (BRIK
      // q4-natif affiché « int8 » via requantification), la qualité réelle est celle de la source.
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
      const runInfo = `${precLabel}${kvQuantOn ? ' · KV int8' : ''} · ${gpuTopkOn ? 'top-k GPU' : 'top-k CPU'} · ${t('prefix', 'préfixe')} ${pastLen}/${promptTokens.length}${webNote}`;
      const pushUi = (text: string, truncated = false) => {
        const decodeElapsedMs = performance.now() - tDecodeStart;
        setMessages(prev => prev.map(m => m.id === assistantMsgId ? {
          ...m,
          content: text,
          truncated,
          timings: {
            info: runInfo,
            prompt_tokens: newPromptTokens.length,
            prompt_time_ms: prefillTimeMs,
            prompt_speed_ts: newPromptTokens.length / (prefillTimeMs / 1000),
            decode_tokens: stepCount,
            decode_time_ms: decodeElapsedMs,
            decode_speed_ts: (stepCount - 1) / (decodeElapsedMs / 1000),
            total_time_ms: prefillTimeMs + decodeElapsedMs,
          },
        } : m));
      };

      // Plafond global absolu de tokens générés (sécurité VRAM / watchdog). Le modèle bénéficie
      // de son budget de réflexion thinkBudget + son budget complet de réponse maxTokens.
      const maxTotalTokens = Math.min(4096, (thinkBudget || 0) + maxTokens + 512);

      while (generatedTokens.length < maxTotalTokens) {
        if (activeAbortController.signal.aborted) break;

        // Single token forward step utilizing the KV cache → GPU-side top-K (forward + softcap +
        // repetition penalty + selection in ONE submit, 512-byte readback), then CPU sampling over
        // the candidates — same math as the old full-logits path (?gputopk=0 falls back to it).
        const pos = promptTokens.length + stepCount - 1;
        let nextToken: number;
        if (gpuTopkOn) {
          const step = await activeModel.topKKV([currentToken], pos, sessionId, penaltyIds(), SAMPLING.repetitionPenalty);
          nextToken = sampleFromTopK(step.ids, step.vals, SAMPLING);
        } else {
          nextToken = sampleNextToken(await activeModel.logitsKV([currentToken], pos, sessionId), {
            ...SAMPLING,
            recentTokens: penaltyWindow.slice(),
          });
        }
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
            const rawText = await activeTokenizer.decode(generatedTokens, { skip_special_tokens: true });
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
              assistantText = stripTurnMarkers(await activeTokenizer.decode(generatedTokens, { skip_special_tokens: true }));
              setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: assistantText } : m));
              continue;
            }
          } else if (generatedTokens.length >= 16) {
            // Si après 16 tokens aucun <think> n'est apparu, le modèle a répondu directement
            const preview = await activeTokenizer.decode(generatedTokens.slice(0, 16), { skip_special_tokens: true });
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
          break;
        }

        // Check for stop tokens — scan the raw tail (markers can be ~22 chars wide). Les ids
        // déclarés par le FICHIER passent en premier : la table par architecture s'oublie (cf.
        // declaredStopIds), le manifeste, lui, est toujours là.
        if (isStopToken(currentToken, tailRaw.slice(-48), modelArchType, stopIds)) {
          stoppedNaturally = true;
          break;
        }

        // Plafond de réponse : une fois la réflexion fermée, le modèle dispose du budget maxTokens.
        if (thinkClosed) {
          const answerTokens = generatedTokens.length - (answerStartIndex >= 0 ? answerStartIndex : 0);
          if (answerTokens >= maxTokens) {
            break; // plafond maxTokens atteint
          }
        }

        // Affichage throttlé (~8 Hz) : décodage complet + re-render seulement à ce rythme.
        const nowMs = performance.now();
        if (nowMs - lastUiMs > 120) {
          lastUiMs = nowMs;
          assistantText = stripTurnMarkers(await activeTokenizer.decode(generatedTokens, { skip_special_tokens: true }));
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
          const soFar = stripTurnMarkers(await activeTokenizer.decode(generatedTokens, { skip_special_tokens: true }));
          const lines = soFar.split('\n').map((l) => l.trim()).filter((l) => l.length > 12);
          if (lines.length >= 3) {
            const counts = new Map<string, number>();
            for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
            const worst = Math.max(...counts.values());
            if (worst >= 3) {
              console.warn(`[chat] boucle détectée (une ligne répétée ${worst}×) : génération coupée`);
              loopCut = true;
              break;
            }
          }
        }
      }

      // Plafond atteint sans que le modèle ait produit sa fin de tour : la réponse est COUPÉE.
      // `stoppedNaturally` est posé par la sortie sur stop token ; sinon on marque le message.
      const hitCap = !stoppedNaturally && !loopCut;

      // Rendu final complet + stats définitives (la boucle s'arrête presque toujours entre deux
      // ticks d'affichage — sans ça, la fin du message manquerait).
      assistantText = stripTurnMarkers(await activeTokenizer.decode(generatedTokens, { skip_special_tokens: true }));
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

      // Funnel : le « wow » a eu lieu — une première réponse complète cette session.
      metricOnce('first_reply', { model: loadedModelName });
      setModelState('ready');
    } catch (e: any) {
      if (e.name === 'AbortError' || e.message?.includes('abort') || activeAbortController.signal.aborted) {
        setModelState('ready');
        setMessages(prev => prev.map(m => {
          // Contenu vide OU ligne de progression du prefill tuilé (⏳) : rien de généré à garder.
          if (m.id === assistantMsgId && (m.content === '' || m.content.startsWith('⏳'))) {
            return { ...m, content: t('*Generation interrupted by the user.*', "*Génération interrompue par l'utilisateur.*") };
          }
          return m;
        }));
      } else {
        console.error("Erreur de calcul WebGPU :", e);
        setMessages(prev => prev.map(m => {
          if (m.id === assistantMsgId) {
            return {
              ...m,
              content: t(`GPU matrix execution error: ${e.message || String(e)}`, `Erreur d'exécution matricielle GPU : ${e.message || String(e)}`),
              isError: true
            };
          }
          return m;
        }));
        // Device GPU perdu : onLost a (ou va) basculer l'app en erreur récupérable — surtout ne pas
        // repasser à « ready » (le moteur est mort, chaque envoi replanterait à l'identique).
        if (!activeEngine?.lost) setModelState('ready');
      }
    } finally {
      abortControllerRef.current = null;
    }
  };

  const handleStopGeneration = () => {
    // Image et vidéo : le drapeau est lu au bloc suivant. Une génération vidéo dure des minutes,
    // le bouton stop ne pouvait pas rester décoratif pour elle.
    genCancelRef.current = true;
    stoppedByUserRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      setModelState('ready');
    }
  };

  // Réinitialise la file d'attente lors d'un changement de conversation
  useEffect(() => {
    setMessageQueue([]);
    stoppedByUserRef.current = false;
  }, [currentConvId]);

  // Dépilement automatique de la file d'attente dès que l'inférence précédente est terminée
  useEffect(() => {
    if (modelState === 'ready' && messageQueue.length > 0 && !stoppedByUserRef.current) {
      const [nextMsg, ...remaining] = messageQueue;
      setMessageQueue(remaining);
      void handleSendMessage(nextMsg.text, nextMsg.attachments, nextMsg.pendingImage);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelState, messageQueue]);

  // Lancement automatique du message utilisateur saisi avant le chargement du modèle
  useEffect(() => {
    if (modelState === 'ready' && pendingAutoPromptRef.current && activeModel && activeTokenizer) {
      const promptToRun = pendingAutoPromptRef.current;
      pendingAutoPromptRef.current = null;
      void handleSendMessage(promptToRun);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelState, activeModel, activeTokenizer]);

  // Benchmark decode throughput with f32 vs f16 layer weights (the core of the BRIK idea).
  // Prefill a fixed prompt (untimed, also warms the weight cache at each precision), then time
  // N greedy decode steps. Results pushed as a chat message.
  const handleBenchmark = async () => {
    if (!activeModel || !activeTokenizer || modelState !== 'ready' || benchRunning) return;
    setBenchRunning(true);
    try {
      const prompt = formatPrompt([{ role: 'user', content: 'Explain quantum computing in one short paragraph.' }], modelArchType, systemPrompt);
      // Même règle que le chat : pas de BOS ajouté quand le template l'écrit (cf. templateWritesBos).
      const encoded = await activeTokenizer(prompt, { add_special_tokens: !templateWritesBos(modelArchType) });
      const promptTokens = Array.from(encoded.input_ids.data as ArrayLike<number | bigint>, (v) => Number(v));
      const N = 24;
      // Empreinte VRAM résidente par précision (octets/param). On NE mesure pas une précision qui
      // dépasserait un budget sûr : sur un 4B, le pass f32 (~16 Go) ou f16 (~8 Go) fait PERDRE le
      // device GPU (mapAsync « external Instance no longer exists ») → bench planté. Budget prudent
      // 4 Go → un gros modèle ne compare que ses tiers quantifiés (ceux qu'on utilise réellement).
      const BPP: Record<string, number> = { f32: 4, f16: 2, q8: 1, q4: 0.5, q3: 0.375 };
      const totalParams = Object.values(modelMetadata?.tensors as Record<string, { nElems?: number }> ?? {}).reduce((a, t) => a + (t.nElems || 0), 0);
      const fits = (p: string) => totalParams === 0 || totalParams * BPP[p] * 1.3 <= 4e9;
      const measure = async (precision: 'f32' | 'f16' | 'q8' | 'q4' | 'q3') => {
        activeModel.setWeightPrecision(precision);
        activeModel.reset();
        const sid = `bench-${precision}-${Date.now()}`;
        let cur = await activeModel.generateNextKV(promptTokens, 0, sid); // prefill: builds+warms weights
        const t0 = performance.now();
        for (let i = 0; i < N; i++) cur = await activeModel.generateNextKV([cur], promptTokens.length + i, sid);
        return N / ((performance.now() - t0) / 1000);
      };
      // Saute une précision trop lourde ; isole une éventuelle perte de device pour ne pas tout planter.
      const safeMeasure = async (p: 'f32' | 'f16' | 'q8' | 'q4' | 'q3') => {
        if (!fits(p)) return null;
        try { return await measure(p); } catch (e) { console.warn(`[bench] précision ${p} ignorée:`, e); return null; }
      };
      kvSessRef.current = null; // le benchmark écrase le cache KV → la session de chat n'est plus réutilisable
      const f32 = await safeMeasure('f32');
      const f16 = await safeMeasure('f16');
      const q8 = activeModel.supportsQ8 ? await safeMeasure('q8') : null;
      const q4 = activeModel.supportsQ4 ? await safeMeasure('q4') : null;
      // q3 n'a pas de requantif à la volée (pas de f32→q3 GPU) : ne le mesurer que si le modèle est
      // DÉJÀ q3 natif, sinon measure('q3') retomberait sur le chemin f32 et afficherait un chiffre faux.
      const q3 = activeModel.nativePrecision === 'q3' ? await safeMeasure('q3') : null;
      const skippedHeavy = (['f32', 'f16'] as const).filter((p) => !fits(p));
      activeModel.setWeightPrecision(activeModel.nativePrecision); // restore the model's default for normal chat
      setWeightPrec(activeModel.nativePrecision);
      activeModel.reset();
      setMessages(prev => [...prev, {
        id: `bench-${Date.now()}`, role: 'assistant',
        content: t(
          `**⚡ Decode benchmark** (${N} tokens, model **${loadedModelName}**)\n\n` +
          (f32 !== null ? `- **f32** weights: \`${f32.toFixed(1)} tok/s\` (VRAM ref. 1×)\n` : '') +
          (f16 !== null ? `- **f16** weights: \`${f16.toFixed(1)} tok/s\` (½ VRAM)\n` : '') +
          (q8 !== null ? `- **BRIK8** (int8) weights: \`${q8.toFixed(1)} tok/s\` (~f16 quality, ½ the VRAM of f16)\n` : '') +
          (q4 !== null ? `- **BRIK4** (int4) weights: \`${q4.toFixed(1)} tok/s\` (¼ VRAM)\n` : '') +
          (q3 !== null ? `- **BRIK3** (int3) weights: \`${q3.toFixed(1)} tok/s\` (~20% less than int4)\n` : '') +
          (skippedHeavy.length ? `\n*${skippedHeavy.join(' / ')} skipped: too large in VRAM for this model (would risk a GPU device loss).*` : '') +
          `\n*All precisions share the same GPU-resident path; BRIK8/BRIK4/BRIK3 keep the quantized weights in VRAM (dequantized on the fly), which lets bigger models fit. embed + logits projection stay in f32.*`,
          `**⚡ Benchmark décodage** (${N} tokens, modèle **${loadedModelName}**)\n\n` +
          (f32 !== null ? `- Poids **f32** : \`${f32.toFixed(1)} tok/s\` (réf. VRAM 1×)\n` : '') +
          (f16 !== null ? `- Poids **f16** : \`${f16.toFixed(1)} tok/s\` (½ VRAM)\n` : '') +
          (q8 !== null ? `- Poids **BRIK8** (int8) : \`${q8.toFixed(1)} tok/s\` (qualité ~f16, ½ VRAM de f16)\n` : '') +
          (q4 !== null ? `- Poids **BRIK4** (int4) : \`${q4.toFixed(1)} tok/s\` (¼ VRAM)\n` : '') +
          (q3 !== null ? `- Poids **BRIK3** (int3) : \`${q3.toFixed(1)} tok/s\` (~20% de moins que l'int4)\n` : '') +
          (skippedHeavy.length ? `\n*${skippedHeavy.join(' / ')} non mesuré(s) : trop lourd(s) en VRAM pour ce modèle (risque de perte du device GPU).*` : '') +
          `\n*Toutes les précisions partagent le même chemin GPU-resident ; BRIK8/BRIK4/BRIK3 gardent les poids quantifiés en VRAM (déquant à la volée), ce qui permet de charger des modèles plus gros. embed + projection logits restent en f32.*`,
        )
      }]);
    } catch (e: any) {
      setMessages(prev => [...prev, { id: `bench-err-${Date.now()}`, role: 'assistant', isError: true, content: t(`Benchmark failed: ${e?.message || e}`, `Benchmark échoué : ${e?.message || e}`) }]);
      try { activeModel.setWeightPrecision(activeModel.nativePrecision); } catch { /* noop */ }
    } finally {
      setBenchRunning(false);
    }
  };

  // Switch layer-weight precision (f32 / f16 = faster + ½ VRAM / q4 = ¼ VRAM, bigger models).
  // Applies on the next message (weights rebuild lazily at the new precision).
  const changePrecision = (p: 'f32' | 'f16' | 'q8' | 'q4' | 'q3') => {
    if (!activeModel || p === weightPrec || modelState === 'generating' || benchRunning) return;
    try {
      activeModel.setWeightPrecision(p);
      activeModel.reset();
      kvSessRef.current = null; // KV vidé → prochaine génération repart d'une session neuve
      setWeightPrec(p);
    } catch (e: any) {
      setMessages(prev => [...prev, { id: `prec-err-${Date.now()}`, role: 'assistant', isError: true, content: t(`Precision ${p} unavailable: ${e?.message || e}`, `Précision ${p} indisponible : ${e?.message || e}`) }]);
    }
  };

  // « Continuer » sous une réponse coupée au plafond : on renvoie une consigne de reprise plutôt que
  // de bricoler la boucle de décodage. Le prompt étant append-only, le préfixe KV des tours passés
  // (dont la réponse partielle) est réutilisé : la reprise ne re-préfille que cette consigne.
  const handleContinue = () => {
    if (modelState !== 'ready') return;
    handleSendMessage(t('Continue exactly where you stopped, without repeating yourself.',
                        'Continue exactement là où tu t’es arrêté, sans te répéter.'));
  };

  // Switch (back) to Auto: recompute the VRAM-driven precision for the current model + device and apply it.
  const applyAutoPrec = () => {
    setAutoPrec(true);
    if (!activeModel || !modelMetadata?.tensors) return;
    const totalParams = Object.values(modelMetadata.tensors as Record<string, { nElems?: number }>).reduce((a, t) => a + (t.nElems || 0), 0);
    const auto = pickAutoPrecision(totalParams, activeModel.supportsQ8, !!activeEngine?.hasF16, isMobile, activeEngine?.maxStorageBufferBindingSize || 0);
    changePrecision(auto);
    // KV int8 seulement quand ça compte (gros modèle / q4) — sinon f32, plus rapide. Le kill-switch
    // ?kvq=0 vit dans useModelEngine (chemin de CHARGEMENT) : ce bouton-ci n'est qu'un retour manuel
    // à l'auto, il doit refléter la même règle.
    const kvCut = new URLSearchParams(window.location.search).get('kvq') === '0';
    changeKvQuant(!kvCut && (auto === 'q4' || totalParams > 1.2e9));
  };

  // Toggle the compact int8 KV cache (longer context for the same VRAM). Applies on the next message.
  const changeKvQuant = (on: boolean) => {
    if (!activeModel || on === kvQuantOn || modelState === 'generating' || benchRunning) return;
    activeModel.setKvQuant(on);
    activeModel.reset();
    kvSessRef.current = null; // format du cache changé (f32↔q8) → session neuve
    setKvQuantOn(on);
  };


  // Copy message
  const copyToClipboard = (text: string, index: number) => {
    navigator.clipboard.writeText(text);
    setCopiedIndex(index);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const handlePresetPromptClick = (text: string) => {
    if (modelState === 'ready') {
      handleSendMessage(text);
    } else if (modelState === 'idle') {
      pendingAutoPromptRef.current = text;
      setUserInput('');
      setMessages([{ id: nextMsgId(), role: 'user', content: text }]);
      void handleStreamBrik(MOBILE_BRIK_URL, 'preset-prompt');
    } else {
      setUserInput(text);
    }
  };

  // What the header/sidebar show as "loaded": the image generator's name in image mode, else the LLM.
  const displayModelName = visionSession ? 'Qwen2-VL 2B (vision)' : videoGen ? (videoEngine === 'ltx' ? 'LTX-Video 2B (video)' : 'AnimateDiff (video)') : imageGen ? imageGen.name : loadedModelName;
  // Unload whichever model is active (LLM, image generator, video pipeline or vision session).
  const unloadActiveModel = () => {
    if (visionSession) { leaveVisionMode(); setMessages([]); setModelState('idle'); }
    else if (videoGen) { leaveVideoMode(); setMessages([]); setModelState('idle'); }
    else if (imageGen) { imageGen.dispose?.(); setImageGen(null); setMessages([]); setModelState('idle'); }
    else handleUnloadModel();
  };

  // Relance le dernier chargement depuis l'écran d'erreur (après une perte du device GPU, le chemin
  // nominal : chaque chargement recrée un moteur neuf, et les plages déjà en cache sont réutilisées).
  const retryLastLoad = () => {
    const url = loadedModelUrl || (isMobile ? MOBILE_BRIK_URL : '');
    if (!url) return;
    if (url.endsWith('.brik')) handleStreamBrik(url);
    else handleLoadModelFromUrl(url);
  };

  // Approximate size of the prompt the next send will build (history + draft + system), used for the
  // composer's token counter + soft-cap warning. Cheap char-based estimate — see CONTEXT_SOFT_CAP.
  const contextTokens =
    messages.filter((m) => !m.isError && m.id !== 'welcome').reduce((a, m) => a + approxTokens(m.content), 0) +
    approxTokens(userInput) + approxTokens(systemPrompt) +
    attachments.reduce((a, at) => a + approxTokens(at.content), 0);
  const contextOver = contextTokens > CONTEXT_SOFT_CAP;

  const handleSelectQuickModel = async (option: QuickModelOption) => {
    if (option.type === 'image') {
      await loadImageModel();
    } else if (option.type === 'vision') {
      await loadVisionModel();
    } else if (option.type === 'brik' && option.url) {
      await handleStreamBrik(option.url, 'quick-picker');
    } else if (option.type === 'gguf' && option.url) {
      await handleLoadModelFromUrl(option.url);
    }
  };

  const composerProps = {
    attachments,
    setAttachments,
    modelArchType,
    modelState,
    reflectionLevel,
    setReflectionLevel,
    benchRunning,
    activeSkills,
    setSkillsOpen,
    textareaRef,
    handlePaste,
    isMobile,
    userInput,
    setUserInput,
    handleSendMessage,
    handleStopGeneration,
    contextOver,
    contextTokens,
    imageMode: !!imageGen,
    videoMode: !!videoGen,
    videoFrames,
    setVideoFrames,
    videoEngine,
    imageSize,
    setImageSize,
    imageRatio,
    setImageRatio,
    imageQuality,
    setImageQuality,
    nativeHighRes: isNativeHighRes(imageGen),
    imageCeiling,
    webSearchOn: webSearchOn || urlReadOn,
    visionMode: !!visionSession,
    pendingImage,
    setPendingImage,
    messageQueue,
    onRemoveQueued: handleRemoveQueued,
    onEditQueued: handleEditQueued,
    onClearQueue: handleClearQueue,
    activeModelName: displayModelName,
    activeModelUrl: loadedModelUrl,
    onSelectQuickModel: handleSelectQuickModel,
    onOpenModelBrowser: () => setBrowseOpen(true),
  };

  // On mobile, only the light models are shown by default (phone GPUs/VRAM choke on the bigger
  // ones). The user can reveal the rest with "afficher tous". Desktop sees everything.

  return (
    <div className="app-container">
      {/* Splash d'accueil retiré (2026-07-21) : il promettait un chargement puis disparaissait sans
          modèle chargé → confusion. L'accueil clair + le préchargement en arrière-plan (auto-load quand
          le cache est complet) suffisent. */}
      {/* Mobile backdrop — tap outside the drawer to close it */}
      {isMobile && isSidebarOpen && (
        <div
          onClick={() => setIsSidebarOpen(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 9 }}
        />
      )}

      {/* LEFT SIDEBAR */}
      <aside className={`sidebar ${isSidebarOpen ? 'open' : ''}`} suppressHydrationWarning>
        <div className="sidebar-header">
          {/* Marque « kern-B » : un B massif entaillé d'un crénage diagonal (brimKERN). SVG inline
              plat — currentColor suit le thème, zéro asset (l'ancien PNG glossy de 200 Ko est retiré). */}
          {/* La marque RAMÈNE à l'accueil. Tant que la racine servait l'application, un lien vers
              elle n'aurait mené nulle part ; depuis qu'elle porte la landing, c'était le seul chemin
              de retour qui manquait — et cliquer le logo pour revenir à l'accueil est ce que tout le
              monde essaie en premier. */}
          <Link
            href={href('/')}
            title={t('Back to home', "Retour à l'accueil")}
            style={{ display: 'flex', alignItems: 'center', gap: 1, textDecoration: 'none', color: 'inherit', minWidth: 0 }}
          >
            <BrandMark size={36} className="logo-image" style={{ flexShrink: 0, color: 'var(--text-primary)', marginRight: 6 }} />
            <div className="logo-text">Brimkern</div>
          </Link>
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 2 }}>
            {/* GitHub en évidence dans l'en-tête : le moteur est open source (MIT) et c'est le
                premier réflexe d'un visiteur technique — il était enterré dans un bouton de
                l'accueil, invisible dès qu'un modèle était chargé. `aria-label` sur les trois
                boutons-icônes : `title` seul ne donne pas de nom accessible fiable (audit axe). */}
            <a
              href="https://github.com/RomainKH/Brimkern"
              target="_blank"
              rel="noopener noreferrer"
              title={t('Source code on GitHub (MIT)', 'Code source sur GitHub (MIT)')}
              aria-label={t('Source code on GitHub (MIT)', 'Code source sur GitHub (MIT)')}
              style={{ display: 'flex', alignItems: 'center', color: 'var(--text-secondary)', padding: '6px' }}
            >
              <GithubMark size={18} />
            </a>
            <button
              onClick={() => setLocale(locale === 'fr' ? 'en' : 'fr')}
              title={locale === 'fr' ? 'Switch to English' : 'Passer en français'}
              aria-label={locale === 'fr' ? 'Switch to English' : 'Passer en français'}
              style={{ display: 'flex', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', padding: '6px', fontSize: '12px', fontWeight: 700, fontFamily: 'var(--font-mono)' }}
            >
              {locale === 'fr' ? 'EN' : 'FR'}
            </button>
            <ThemeToggle variant="header" />
            {isMobile && (
              <button
                onClick={() => setIsSidebarOpen(false)}
                title={t('Close panel', 'Fermer le panneau')}
                aria-label={t('Close panel', 'Fermer le panneau')}
                style={{ display: 'flex', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', padding: '4px' }}
              >
                <X size={20} />
              </button>
            )}
          </div>
        </div>

        <div className="sidebar-content">
          {/* Section: Conversation history */}
          {conversations.length > 0 && (
            <div className="sidebar-section">
              <div className="section-title">
                <MessageSquare size={14} /> Conversations
              </div>
              <div className="card" style={{ padding: '6px', display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '220px', overflowY: 'auto' }}>
                {conversations.map((c) => (
                  <div
                    key={c.id}
                    onClick={() => { openConversation(c); if (isMobile) setIsSidebarOpen(false); }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '6px',
                      padding: '7px 8px', borderRadius: '6px', cursor: 'pointer', fontSize: '12px',
                      background: c.id === currentConvId ? 'var(--accent-bg-rgba)' : 'transparent',
                      color: c.id === currentConvId ? 'var(--accent)' : 'var(--text-secondary)'
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }} title={c.title}>{c.title}</span>
                    <button
                      onClick={(e) => handleDeleteConversation(c.id, e)}
                      title={t('Delete conversation', 'Supprimer la conversation')}
                      style={{ display: 'flex', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '2px', flexShrink: 0 }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Moteur GPU — petite carte de statut (plus de section « compatibilité matérielle » ni de
              dépliable). L'aide détaillée n'apparaît que si WebGPU est absent (erreur bloquante). */}
          <div className="sidebar-section">
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <ShieldCheck size={13} /> {t('GPU engine', 'Moteur GPU')}
                </span>
                {webGpuSupported === null ? (
                  <span className="status-badge unsupported">{t('Checking…', 'Vérification...')}</span>
                ) : webGpuSupported ? (
                  <span className="status-badge supported">{t('Active (WGSL)', 'Actif (WGSL)')}</span>
                ) : (
                  <span className="status-badge unsupported">{t('Unsupported', 'Non supporté')}</span>
                )}
              </div>
              {webGpuSupported === false && (
                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '11px', lineHeight: 1.5, color: 'var(--text-secondary)', borderTop: '1px solid var(--border-color)', paddingTop: '8px' }}>
                  <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 1, color: 'var(--error)' }} />
                  <span>
                    {t('No model can run without WebGPU. Most common cause: ', 'Aucun modèle ne peut tourner sans WebGPU. Cause la plus fréquente : ')}
                    <strong>{t('hardware acceleration is disabled', "l'accélération matérielle est désactivée")}</strong>
                    {t('. Enable it (Chrome: Settings → System → “Use graphics acceleration when available”), restart the browser, then reload. Also requires a recent Chrome/Edge and HTTPS. See chrome://gpu if it persists.',
                      ' . Activez-la (Chrome : Paramètres → Système → « Utiliser l\'accélération graphique si disponible »), redémarrez le navigateur puis rechargez. Exige aussi un Chrome/Edge récent et HTTPS. Voir chrome://gpu si ça persiste.')}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Section: GGUF Loader */}
          <div className="sidebar-section">
            <div className="section-title">
              <Database size={14} /> {t('Model loader', 'Chargeur de modèle')}
            </div>

            {/* Mobile: radically simplified — only the hosted, streamed BRIK model (low VRAM,
                tokenizer embedded). No GGUF tabs / conversion (too heavy for a phone). */}
            {isMobile && (
              <div className="card" style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {loadedModelName ? (
                  // Chargé : on confirme ET on offre « changer de modèle » (bug : avant, cul-de-sac —
                  // impossible d'en reprendre un autre sur mobile). Ouvre le navigateur de modèles.
                  <>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 8, lineHeight: 1.4 }}>
                      <CheckCircle size={14} style={{ color: 'var(--success)', flexShrink: 0 }} />
                      <span>{t('Model loaded:', 'Modèle chargé :')} <strong>{loadedModelName}</strong></span>
                    </div>
                    <button
                      className="btn btn-secondary btn-block"
                      style={{ fontSize: '12px' }}
                      onClick={() => setBrowseOpen(true)}
                      disabled={modelState === 'initializing' || modelState === 'loading' || modelState === 'generating'}
                    >
                      <Database size={13} /> {t('Change model', 'Changer de modèle')}
                    </button>
                  </>
                ) : (
                  <>
                    {/* ÉPURATION mobile (2026-08-13) : ces deux boutons de modèle étaient rendus ICI
                        *et* sur l'écran d'accueil — mêmes libellés, mêmes actions, plus « Parcourir
                        tous les modèles » et « Annuler » en double. Mesuré : 27 éléments cliquables à
                        l'écran sur 390 px, contre 25 au bureau, alors que le mobile devrait en montrer
                        MOINS. Le choix du modèle vit désormais à UN seul endroit (l'accueil, qui porte
                        le CTA anti-rebond) ; la barre latérale ne garde que la porte d'entrée du
                        catalogue, utile si elle est ouverte avant tout chargement. */}
                    {prefetchStatus(false)}
                    <button
                      className="btn btn-primary btn-block"
                      style={{ fontSize: '12px' }}
                      onClick={() => setBrowseOpen(true)}
                      disabled={modelState === 'initializing' || modelState === 'loading' || modelState === 'generating'}
                    >
                      <Database size={13} /> {t('Choose a model', 'Choisir un modèle')}
                    </button>
                  </>
                )}
                {/* Génération d'image mobile (beta) : SDXS-512 distillé (~350 Mo q8 + CLIP 362 Mo,
                    1 step natif) — le tier taillé pour téléphone. Chargé via le même pipeline BRIK. */}
                <button
                  className="btn btn-secondary btn-block"
                  style={{ fontSize: '12px' }}
                  onClick={() => loadImageModel()}
                  disabled={modelState === 'initializing' || modelState === 'loading' || modelState === 'generating'}
                >
                  <ImageIcon size={13} /> {t('Try image generation (beta)', "Essayer la génération d'image (bêta)")}
                </button>
              </div>
            )}

            {!isMobile && (
              <button
                className="btn btn-primary btn-block"
                onClick={() => setBrowseOpen(true)}
                disabled={modelState === 'initializing' || modelState === 'loading' || modelState === 'generating'}
              >
                <Database size={14} /> {t('Browse / load a model', 'Parcourir / charger un modèle')}
              </button>
            )}
            {/* Labo vidéo (desktop) : le banc /video-test?gen=1 — 1,5 Go streamés + ~4 min de GPU,
                assumé expérimental en attendant l'onglet produit (tâche étape 4). */}
            {/* Le labo vidéo occupait ici une ligne + deux lignes d'avertissement dans TOUTES les
                sessions, pour une fonctionnalité expérimentale (audit d'épuration 2026-08-13). Il vit
                désormais dans le navigateur de modèles, avec les autres modalités. */}
            {!isMobile && loadedModelName && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                <CheckCircle size={12} style={{ color: 'var(--success)', flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('Loaded:', 'Chargé :')} {loadedModelName}</span>
              </div>
            )}
            {browseOpen && createPortal((
            <ModelBrowserModal
              setBrowseOpen={setBrowseOpen}
              modelState={modelState}
              autoConvert={autoConvert}
              setAutoConvert={setAutoConvert}
              convertTier={convertTier}
              setConvertTier={setConvertTier}
              modelQuery={modelQuery}
              setModelQuery={setModelQuery}
              isMobile={isMobile}
              showAllModels={showAllModels}
              setShowAllModels={setShowAllModels}
              loadedModelName={displayModelName}
              isCached={isCached}
              imagePipelineCached={imgPipelineCached}
              videoPipelineCached={videoPipelineCached}
              ltxPipelineCached={ltxPipelineCached}
              userModels={userModels}
              setUserModels={setUserModels}
              benchRunning={benchRunning}
              // `unloadActiveModel` et non `handleUnloadModel` : la modale charge aussi l'image, la
              // vidéo et la vision, et le déchargeur du moteur LLM ne sait pas les libérer.
              handleUnloadModel={unloadActiveModel}
              handleLoadModelFromUrl={handleLoadModelFromUrl}
              handleStreamBrik={handleStreamBrik}
              onLoadFromInput={loadModelFromInput}
              loadLocalBrikFromCache={loadLocalBrikFromCache}
              handleLoadLocalModel={handleLoadLocalModel}
              handleDragOver={handleDragOver}
              handleDragLeave={handleDragLeave}
              handleDrop={handleDrop}
              handleFileChange={handleFileChange}
              selectedFile={selectedFile}
              setSelectedFile={setSelectedFile}
              selectedTokenizerId={selectedTokenizerId}
              setSelectedTokenizerId={setSelectedTokenizerId}
              isDragging={isDragging}
              onLoadImageModel={loadImageModel}
              onLoadVideoModel={isMobile ? undefined : loadVideoModel}
              onLoadVisionModel={isMobile ? undefined : loadVisionModel}
            />
            ), document.body)}
          </div>


          {/* Section: advanced / dev options — collapsed by default (most users don't need these). */}
          {loadedModelName && !isMobile && (
            <div className="sidebar-section">
              <button
                onClick={() => setAdvOpen((o) => !o)}
                className="section-title"
                style={{ width: '100%', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
              >
                <Zap size={14} />
                <span style={{ flex: 1, textAlign: 'left' }}>{t('Advanced options (dev)', 'Options avancées (dév)')}</span>
                <ChevronDown size={14} style={{ transform: advOpen ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
              </button>
              {advOpen && (
                <div className="card" style={{ padding: '10px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                    {t('Precision is auto-picked from your GPU. Override it, the KV cache, or benchmark throughput here.', 'La précision est choisie automatiquement selon ton GPU. Force ici un autre choix, le cache KV, ou mesure le débit.')}
                  </div>

                  {(activeModel as { fixedPrecision?: boolean } | null)?.fixedPrecision ? (
                    <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                      {t('This model keeps each matrix in its on-disk format, with a full-precision attention cache: ', 'Ce modèle garde chaque matrice au format du fichier, avec un cache attention pleine précision : ')}
                      <strong style={{ color: 'var(--accent)' }}>{(activeModel as { precisionLabel?: string }).precisionLabel}</strong>
                    </div>
                  ) : (<>
                  {/* Force weight precision (VRAM) */}
                  <div>
                    <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginBottom: 4 }}>{t('Weight precision (VRAM)', 'Précision des poids (VRAM)')}</div>
                    <div className="tabs-container" style={{ gap: '2px' }}>
                      <button className={`tab-btn ${autoPrec ? 'active' : ''}`} onClick={applyAutoPrec} disabled={modelState === 'generating' || benchRunning} title={t('Auto (VRAM-driven)', 'Auto (selon la VRAM)')} style={{ fontSize: '11px', padding: '6px 4px' }}>Auto</button>
                      {([
                        { id: 'f32' as const, label: 'f32', enabled: true },
                        { id: 'f16' as const, label: 'f16', enabled: !!activeEngine?.hasF16 },
                        { id: 'q8' as const, label: 'int8', enabled: !!activeModel?.supportsQ8 },
                        { id: 'q4' as const, label: 'int4', enabled: !!activeModel?.supportsQ4 },
                      ]).map((opt) => (
                        <button
                          key={opt.id}
                          className={`tab-btn ${!autoPrec && weightPrec === opt.id ? 'active' : ''}`}
                          onClick={() => { setAutoPrec(false); changePrecision(opt.id); }}
                          disabled={!opt.enabled || modelState === 'generating' || benchRunning}
                          title={!opt.enabled ? t('Unavailable: d or ffn not a multiple of 32', 'Indisponible : d ou ffn non multiple de 32')
                            : opt.id === 'q4' ? t('⚠️ int4 badly degrades small models (<1B): nonsensical refusals, repetition. Reserve it for big models that don\'t fit in int8.', '⚠️ int4 dégrade fortement les petits modèles (<1B) : refus absurdes, répétitions. Réservé aux gros modèles qui ne tiennent pas en int8.')
                            : undefined}
                          style={{ fontSize: '12px', padding: '6px 4px' }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    {autoPrec && (
                      <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginTop: 4 }}>Auto → <strong style={{ color: 'var(--accent)' }}>{PREC_LABEL[weightPrec] ?? weightPrec}</strong></div>
                    )}
                    {!autoPrec && !modelIsBrik && weightPrec !== 'f32' && weightPrec !== 'f16' && (
                      <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginTop: 4 }}>{t('GGUF: int8/int4 re-quantized on every load. Convert to ', 'GGUF : int8/int4 quantifiés à chaque chargement. Convertir en ')}<strong style={{ color: 'var(--accent)' }}>BRIK</strong>{t(' → instant loading.', ' → chargement instantané.')}</div>
                    )}
                  </div>

                  {/* KV cache */}
                  <div>
                    <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginBottom: 4 }}>{t('Attention cache (context)', 'Cache attention (contexte)')}</div>
                    <div className="tabs-container" style={{ gap: '2px' }}>
                      {([
                        { on: false, label: 'KV f32', hint: t('Full-precision attention cache (ref.)', 'Cache attention pleine précision (réf.)') },
                        { on: true, label: t('✦ KV q8 (long context)', '✦ KV q8 (contexte long)'), hint: t('int8 cache · ¼ KV VRAM → ~4× more context', 'Cache int8 · ¼ VRAM KV → ~4× plus de contexte') },
                      ]).map((opt) => (
                        <button
                          key={String(opt.on)}
                          className={`tab-btn ${kvQuantOn === opt.on ? 'active' : ''}`}
                          onClick={() => changeKvQuant(opt.on)}
                          disabled={modelState === 'generating' || benchRunning}
                          title={opt.hint}
                          style={{ fontSize: '11px', padding: '6px 4px', fontWeight: opt.on ? 700 : 500 }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  </>)}

                  {/* Longueur max de réponse (tokens) */}
                  <div>
                    <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginBottom: 4 }}>{t('Max reply length (tokens)', 'Longueur max de réponse (tokens)')}</div>
                    <div className="tabs-container" style={{ gap: '2px' }}>
                      {[512, 1024, 1536, 2048, 4096].map((tk) => (
                        <button
                          key={tk}
                          className={`tab-btn ${maxTokens === tk ? 'active' : ''}`}
                          onClick={() => setCustomMaxTokens(tk)}
                          disabled={modelState === 'generating' || benchRunning}
                          title={`${tk} tokens`}
                          style={{ fontSize: '11px', padding: '6px 4px', fontWeight: maxTokens === tk ? 700 : 500 }}
                        >
                          {tk}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Decode-throughput benchmark — il compare les précisions : sans objet quand le fichier la fixe */}
                  {!(activeModel as { fixedPrecision?: boolean } | null)?.fixedPrecision && <button
                    className="btn btn-secondary btn-block"
                    onClick={handleBenchmark}
                    disabled={modelState !== 'ready' || benchRunning}
                    style={{ fontSize: '12px', padding: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
                    title={t('Measures decode throughput (f32 / f16 / int4). ⚠️ Compute-heavy: the tab may freeze for a few moments.', "Mesure le débit de décodage (f32 / f16 / int4). ⚠️ Calcul intensif : l'onglet peut se figer quelques instants.")}
                  >
                    {benchRunning ? <BrandMark size={14} busy /> : <Zap size={14} />} {benchRunning ? 'Benchmark…' : t('Benchmark throughput', 'Benchmark débit')}
                  </button>}

                  {/* Spécifications physiques du modèle */}
                  {modelMetadata && (
                    <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 10, marginTop: 4 }}>
                      <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginBottom: 6, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Info size={12} /> {t('Physical specifications', 'Spécifications physiques')}
                      </div>
                      <table className="metadata-table">
                        <tbody>
                          <tr>
                            <th>Architecture</th>
                            <td>{modelMetadata.arch}</td>
                          </tr>
                          <tr>
                            <th>{t('Embd size (d)', "Taille d'embd (d)")}</th>
                            <td>{modelMetadata.config.d}</td>
                          </tr>
                          <tr>
                            <th>{t('Layer blocks', 'Couches Blocks')}</th>
                            <td>{modelMetadata.config.blockCount}</td>
                          </tr>
                          <tr>
                            <th>{t('Q / KV heads', 'Têtes Q / KV')}</th>
                            <td>{modelMetadata.config.nHeads} / {modelMetadata.config.nKvHeads}</td>
                          </tr>
                          <tr>
                            <th>{t('RoPE frequency', 'Fréquence RoPE')}</th>
                            <td>{modelMetadata.config.ropeTheta}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Stockage & Cache OPFS */}
          <div style={{ marginTop: 'auto', paddingTop: '10px' }}>
            <button
              className="btn btn-secondary btn-block"
              style={{ fontSize: '12px', padding: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
              onClick={() => setStorageOpen(true)}
            >
              <HardDrive size={13} /> {t('Storage', 'Stockage')}
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN CHAT AREA */}
      <main className="chat-area">
        {/* Header */}
        <header className="chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <button
              type="button"
              className="chat-header-icon-btn"
              onClick={() => setIsSidebarOpen(!isSidebarOpen)}
              title={isSidebarOpen ? t('Hide panel', 'Masquer le panneau') : t('Show panel', 'Afficher le panneau')}
              aria-label={isSidebarOpen ? t('Hide panel', 'Masquer le panneau') : t('Show panel', 'Afficher le panneau')}
            >
              {isSidebarOpen ? <X size={17} /> : <Menu size={17} />}
            </button>
            <button
              type="button"
              className="chat-header-btn"
              onClick={() => { handleNewChat(); if (isMobile) setIsSidebarOpen(false); }}
              title={t('Start a new chat', 'Démarrer une nouvelle discussion')}
            >
              <Plus size={14} />
              {!isMobile && <span>{t('New chat', 'Nouveau chat')}</span>}
            </button>
            <div className="chat-header-info">
              {displayModelName ? (
                <div className="chat-model-badge">
                  <span className={`pulse-dot ${modelState === 'generating' ? 'anim' : ''}`}></span>
                  <span className="loaded-model-name" title={displayModelName}>
                    {isMobile
                      ? (displayModelName.match(/^[A-Za-z]+/)?.[0] || displayModelName.slice(0, 10))
                      : (displayModelName.length > 26 ? displayModelName.slice(0, 26) + '…' : displayModelName)}
                  </span>
                  {!isMobile && (
                    <button
                      type="button"
                      className="chat-model-unload-btn"
                      onClick={unloadActiveModel}
                      disabled={modelState === 'generating' || benchRunning}
                      title={t('Unload model', 'Décharger le modèle')}
                    >
                      {t('Unload', 'Décharger')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="chat-model-badge idle">
                  <span className="pulse-dot idle"></span>
                  <span className="loaded-model-name" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                    {t('WebGPU Ready', 'WebGPU Prêt')}
                  </span>
                </div>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button
              type="button"
              className="chat-header-icon-btn"
              onClick={() => setOptionsOpen(true)}
              title={t('Settings', 'Réglages')}
              aria-label={t('Settings', 'Réglages')}
            >
              <Settings size={16} />
            </button>
          </div>
        </header>

        {/* Messages / Welcome View */}
        <div className="messages-container" ref={messagesScrollRef} onScroll={onMessagesScroll}>
          {messages.length === 0 && modelState !== 'loading' && modelState !== 'initializing' && modelState !== 'error' && (
            webGpuSupported === false ? (
              <div className="welcome-screen">
                <BrandMark size={64} className="welcome-mark" />
                <h2 className="welcome-title">{t('Brimkern · Local WebGPU inference', 'Brimkern · Inférence WebGPU locale')}</h2>
                <div className="welcome-rule" />
                <p className="welcome-subtitle">
                  {t("This browser has no WebGPU, so no model can run here. Everything Brimkern does: chat, image generation, vision. Runs 100% locally in a compatible browser, with no server.",
                     "Ce navigateur ne prend pas en charge WebGPU : aucun modèle ne peut tourner ici. Tout ce que fait Brimkern : chat, génération d'images, vision. S'exécute pourtant 100 % en local dans un navigateur compatible, sans aucun serveur.")}
                </p>
                <div className="welcome-steps">
                  <div className="welcome-step">
                    <div className="welcome-step-num">{t('the fix', 'la solution')}</div>
                    <div className="welcome-step-title">{t('Open in Chrome or Edge', 'Ouvrez dans Chrome ou Edge')}</div>
                    <div className="welcome-step-desc">
                      {t('A recent Chrome or Edge, on desktop or Android. From the Reddit or X in-app browser, pick “Open in browser”.',
                         'Un Chrome ou Edge récent, sur ordinateur ou Android. Depuis le navigateur intégré de Reddit ou X, choisissez « Ouvrir dans le navigateur ».')}
                    </div>
                  </div>
                  <div className="welcome-step">
                    <div className="welcome-step-num">{t('already on Chrome?', 'déjà sur Chrome ?')}</div>
                    <div className="welcome-step-title">{t('Check the acceleration', "Vérifiez l'accélération")}</div>
                    <div className="welcome-step-desc">
                      {t('Settings → System → “Use graphics acceleration when available”, then restart the browser (chrome://gpu to diagnose).',
                         "Paramètres → Système → « Utiliser l'accélération graphique si disponible », puis redémarrez le navigateur (chrome://gpu pour diagnostiquer).")}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '10px', marginTop: '28px', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button className="btn btn-primary" style={{ fontSize: '13px', padding: '8px 16px' }} onClick={copyPageLink}>
                    {linkCopied ? <><CheckCircle size={14} /> {t('Link copied', 'Lien copié')}</> : t('Copy the link for later', 'Copier le lien pour plus tard')}
                  </button>
                  <a className="btn" style={{ fontSize: '13px', padding: '8px 16px' }} href="https://github.com/RomainKH/Brimkern" target="_blank" rel="noopener noreferrer">
                    {t('View the code on GitHub', 'Voir le code sur GitHub')}
                  </a>
                </div>
              </div>
            ) : (
              /* Accueil épuré façon Claude */
              <div className="claude-hero-wrap">
                <BrandMark size={52} className="welcome-mark" />
                <h2 className="claude-hero-title">
                  {t('What would you like to explore?', 'Que souhaitez-vous explorer ?')}
                </h2>
                <p className="claude-hero-subtitle">
                  {t(
                    'Run open-source AI models directly on your device via WebGPU. Private, offline and free.',
                    'Faites tourner des modèles d’IA directement sur votre machine grâce à WebGPU. Privé, gratuit et sans aucun serveur.'
                  )}
                </p>

                {prefetchStatus(true)}

                {/* Boîte de saisie au centre (mode hero) */}
                <div style={{ width: '100%', marginTop: '10px', marginBottom: '8px' }}>
                  <Composer variant="hero" {...composerProps} />
                </div>

                {/* Suggestions d'inspiration en 1 clic */}
                <div className="claude-hero-prompts">
                  {[
                    { title: t('Explain WebGPU', 'Expliquer le WebGPU'), text: t("Explain what WebGPU is and why running models locally in the browser is revolutionary.", "Explique-moi ce qu'est WebGPU et pourquoi exécuter des modèles en local dans l'onglet est révolutionnaire.") },
                    { title: t('Write Python code', 'Écrire du code Python'), text: t('Write a simple Python script that sorts a list of users by descending score.', "Rédige un script Python simple qui trie une liste d'utilisateurs par score décroissant.") },
                    { title: t('Creative ideas', 'Idées créatives'), text: t('Suggest 3 innovative project concepts using local AI in the browser.', "Propose-moi 3 concepts de projets innovants utilisant l'IA locale dans le navigateur.") },
                  ].map((item, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="claude-prompt-pill"
                      onClick={() => handlePresetPromptClick(item.text)}
                    >
                      <span>💡 {item.title}</span>
                      <ArrowRight size={11} style={{ opacity: 0.7 }} />
                    </button>
                  ))}
                </div>

                {/* Actions secondaires discrètes */}
                <div className="claude-hero-secondary-links">
                  <button
                    type="button"
                    className="claude-hero-secondary-btn"
                    onClick={() => setBrowseOpen(true)}
                  >
                    <Database size={13} /> {t('Browse all models (GGUF, Vision, Images…)', 'Parcourir tous les modèles (GGUF, Vision, Images…)')}
                  </button>
                  <button
                    type="button"
                    className="claude-hero-secondary-btn"
                    onClick={() => setCustomModelOpen((o) => !o)}
                  >
                    <span>{customModelOpen ? '▲' : '▼'} {t('Custom Hugging Face model', 'Modèle Hugging Face personnalisé')}</span>
                  </button>
                </div>

                {customModelOpen && (
                  <div style={{ marginTop: '16px', textAlign: 'left', width: '100%', maxWidth: 540, marginLeft: 'auto', marginRight: 'auto', padding: '14px 16px', borderRadius: 12, border: '1px solid var(--border-color)', background: 'var(--bg-card)' }}>
                    <HfModelInput onLoad={loadModelFromInput} examples={HOME_HF_EXAMPLES} compact />
                  </div>
                )}

                <ByLine />
              </div>
            )
          )}

          {(modelState === 'initializing' || modelState === 'loading') && (
            <div className="model-loading-overlay">
              <h3 style={{ margin: 0, fontFamily: 'var(--font-heading)' }}>{loadingStep}</h3>
              {loadingLog.length > 1 && (
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, lineHeight: 1.7, color: 'var(--text-secondary)', textAlign: 'left', width: '100%', maxWidth: 420 }}>
                  {loadingLog.map((l, i) => (
                    <div key={i} style={{ opacity: i === loadingLog.length - 1 ? 1 : 0.55, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {i === loadingLog.length - 1 ? '▸' : '✓'} {l}
                    </div>
                  ))}
                </div>
              )}
              
              {loadingProgress && (
                <div style={{ width: '100%', maxWidth: '420px' }}>
                  <div className="progress-bar-container">
                    <div
                      className="progress-bar"
                      style={{ width: `${loadingProgress.percentage}%` }}
                    ></div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: '11px', color: 'var(--text-secondary)', marginTop: '6px', whiteSpace: 'nowrap' }}>
                    <span>{loadingProgress.percentage}%</span>
                    {loadRate && <span>{formatBytes(loadRate.bps, 1)}/s · {formatEta(loadRate.etaS)}</span>}
                    <span>{formatProgressPair(loadingProgress.loaded, loadingProgress.total)}</span>
                  </div>
                </div>
              )}
              {/* La marque sous la barre : son anneau tourne pendant les étapes sans mesure
                  (compilation, validation) et se remplit avec le téléchargement. */}
              <BrandMark size={60} busy style={{ color: 'var(--text-primary)', marginTop: 4 }} />
            </div>
          )}

          {modelState === 'error' && (
            <div className="card" style={{ maxWidth: '500px', margin: '40px auto', borderColor: 'var(--error)' }}>
              <div style={{ display: 'flex', gap: '12px', color: 'var(--error)' }}>
                <AlertCircle size={24} style={{ flexShrink: 0 }} />
                <div>
                  <h3 style={{ margin: '0 0 8px 0', fontFamily: 'var(--font-heading)' }}>{t('Hardware or file error', 'Erreur matérielle ou de fichier')}</h3>
                  <p style={{ fontSize: '13px', lineHeight: '1.4', color: 'var(--text-secondary)', whiteSpace: 'pre-line' }}>
                    {errorMsg}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '16px' }}>
                    {(loadedModelUrl || isMobile) && (
                      <button
                        className="btn btn-primary"
                        style={{ fontSize: '12px', padding: '6px 12px' }}
                        onClick={retryLastLoad}
                      >
                        <RefreshCw size={12} /> {t('Reload the model', 'Recharger le modèle')}
                      </button>
                    )}
                    <button
                      className="btn btn-secondary"
                      style={{ fontSize: '12px', padding: '6px 12px' }}
                      onClick={() => setStorageOpen(true)}
                    >
                      <HardDrive size={12} /> {t('Storage / clear cache', 'Stockage / vider le cache')}
                    </button>
                    <button
                      className="btn"
                      style={{ fontSize: '12px', padding: '6px 12px' }}
                      onClick={() => setModelState('idle')}
                    >
                      {t('Back to home', "Retour à l'accueil")}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Fil de discussion */}
          {messages.length > 0 && (
            <ChatMessages
              messages={messages}
              modelState={modelState}
              copiedIndex={copiedIndex}
              copyToClipboard={copyToClipboard}
              messagesEndRef={messagesEndRef}
              onRevealImage={revealImage}
              canReveal={!!imageGen}
              onUpscaleImage={handleUpscaleImage}
              upscalingId={upscalingId}
              onRefineImage={imageGen ? handleRefineImage : undefined}
              onContinue={handleContinue}
              busy={modelState === 'generating'}
              showReasoning={showReasoning}
            />
          )}
        </div>

        {/* Suggestions cards adaptées (au début d'une discussion avec 1 message) */}
        {modelState === 'ready' && messages.length === 1 && (() => {
          const promptMode: PromptMode = videoGen ? 'video' : imageGen ? 'image' : visionSession ? 'vision' : 'text';
          const suggestions = SUGGESTED_PROMPTS(t, promptMode);
          return (
            <div style={{ maxWidth: '840px', width: '100%', margin: '0 auto 12px', padding: '0 20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
                {(isMobile ? suggestions.slice(0, 1) : suggestions).map((item, idx) => (
                  <div
                    key={idx}
                    className="card"
                    style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 14px' }}
                    onClick={() => promptMode === 'vision' ? setUserInput(item.text) : handlePresetPromptClick(item.text)}
                  >
                    <div style={{ fontSize: '12.5px', fontWeight: '600', color: 'var(--text-primary)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      {item.title} <ArrowRight size={12} style={{ color: 'var(--accent)' }} />
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)', lineHeight: '1.4' }}>
                      "{item.text.length > 60 ? item.text.slice(0, 60) + '…' : item.text}"
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        {/* Input bar docked (uniquement en cours de conversation) */}
        {messages.length > 0 && (
          <Composer variant="docked" {...composerProps} />
        )}
      </main>

      {optionsOpen && (
        <OptionsPanel
          onClose={() => setOptionsOpen(false)}
          gpuDuty={gpuDuty} setGpuDuty={setGpuDuty}
          maxTokens={maxTokens} setMaxTokens={setCustomMaxTokens}
          webSearchOn={webSearchOn} setWebSearchOn={setWebSearchOn}
          localToolsOn={localToolsOn} setLocalToolsOn={setLocalToolsOn}
          urlReadOn={urlReadOn} setUrlReadOn={setUrlReadOn}
          showReasoning={showReasoning} setShowReasoning={setShowReasoning}
        />
      )}

      {storageOpen && (
        <StoragePanel
          onClose={() => setStorageOpen(false)}
          onHistoryCleared={() => { setConversations([]); handleNewChat(); }}
          onCacheChanged={handleCacheChanged}
        />
      )}

      {skillsOpen && (
        <SkillsPanel
          onClose={() => setSkillsOpen(false)}
          onChanged={() => { listCustomSkills().then(setCustomSkills).catch(() => {}); }}
          activeIds={activeSkillIds}
          onToggle={toggleSkill}
        />
      )}
    </div>
  );
}

export default App;
