// Neural Communia — WebGPU compute kernels for transformer layers (browser worker).
//
// These are the building blocks of a transformer layer forward pass, written as
// WGSL compute shaders. Each kernel ships with a tiny CPU reference; `selfValidate`
// runs every kernel on random inputs in the REAL browser and checks it against the
// reference. The worker only reports `can_compute` after this passes — so even if a
// shader is subtly wrong, it never feeds bad results into the swarm.
//
// Implemented: matmul (the dominant op), rmsnorm, swiglu, residual add, RoPE,
// causal attention (online softmax + KV cache). `layerForward` chains them into a
// full pre-norm transformer layer, also checked against a CPU reference.

import { SHADERS, MATMUL_T_F16W } from "./shaders";
import { generatedShader } from "./wgsl/gemv";
import { GpuProfiler } from "./gpuProfile";
import { installEncStat } from "./encStat";
import { GpuBusyMeter } from "./gpuBusy";
import { urlFlag } from "./urlFlags";
import { SplitEncoder } from "./engine/splitEncoder";
// Ré-exportées : graphModel, gemma4Model et qwen35Model les importent depuis ./kernels.
import { dequantQ4KCpu, dequantQ6KCpu, fwhtInPlace, hadamardRowsCpu, hadamardInverseRowCpu, bf16ToF32, dequantPQ2_0Cpu } from './cpuRef';
export { dequantQ4KCpu, dequantQ6KCpu, fwhtInPlace, hadamardRowsCpu, hadamardInverseRowCpu, bf16ToF32, dequantPQ2_0Cpu };
import { WG, MAX_WG_DIM } from './limits';
import * as Validation from './selfValidate';
import * as ReadbackOps from './engine/readback';
import * as WeightsOps from './engine/weights';
import * as GraphRecOps from './engine/graphRec';
import * as DecodeOps from './engine/decode';
import * as RecurrentOps from './engine/recurrent';
import * as MediaOps from './engine/media';

type GPUAny = any;

// Raw IEEE-f16 tensor bytes + element count — the lazy form safetensors hands us so the f16→f32
// conversion happens ON the GPU (uploadGpu / quantizeQ8Gpu accept it alongside Float32Array).
export interface F16Bytes { f16: Uint8Array; n: number }

export interface LayerCfg {
	seq: number;
	d: number;
	nHeads: number;
	// Grouped-query attention: number of key/value heads (== nHeads for plain MHA).
	nKvHeads: number;
	headDim: number;
	ffn: number;
	// RoPE base (Llama 3.2: 500000, Qwen2: 10000) and RMSNorm epsilon (Qwen2: 1e-6).
	ropeTheta: number;
	eps: number;
	// ── Sliding window attention (Gemma 3, Mistral 7B…) ──
	// `window` : nombre de positions visibles par une requête, ELLE COMPRISE (0/absent = causal plein).
	// Résolu PAR COUCHE par les appelants depuis `windowPerLayer` — Gemma 3 alterne 5 couches locales
	// (fenêtre 512, RoPE θ=10k) pour 1 globale (pleine, θ=1M), d'où aussi `ropeThetaPerLayer`.
	// V1 : le cache KV reste PLEIN (correct, aucune économie mémoire) ; le ring buffer viendra après.
	window?: number;
	windowPerLayer?: number[];
	ropeThetaPerLayer?: number[];
	// NoPE (SmolLM3) : couche sans RoPE. `skipRope` est résolu par couche depuis `skipRopePerLayer`.
	skipRope?: boolean;
	skipRopePerLayer?: boolean[];
	// ── Arch-portability knobs. All optional; omitting them reproduces Qwen2/Llama exactly. ──
	// Attention score scale (q·k multiplier). Default 1/sqrt(headDim); Gemma2 uses
	// 1/sqrt(query_pre_attn_scalar), which differs from headDim on the 9B/27B variants.
	attnScale?: number;
	// tanh logit softcap on attention scores: s = c·tanh(s/c). Gemma2 ≈ 50. 0/undefined = off.
	attnLogitSoftcap?: number;
	// FFN gate activation: 'silu' (Qwen2/Llama, default) or 'gelu' (Gemma2, tanh-approx GELU).
	act?: 'silu' | 'gelu';
	// RMSNorm weight convention: false → x̂·w (default); true → x̂·(1+w) (Gemma uses 1+w).
	rmsGainOnePlus?: boolean;
	// ── M-RoPE (Qwen2-VL uniquement — les deux ensemble, sinon RoPE 1D standard inchangé). ──
	// Tailles des sections de fréquences [t, h, w] (2B : [16,24,24], somme = headDim/2).
	mropeSections?: number[];
	// Positions 3D (t, h, w) par token DU FORWARD COURANT, triplets u32 aplatis [seq·3].
	positions?: Uint32Array;
	// Interne : buffer GPU des positions, uploadé une fois par forward (pas par couche).
	_posGpu?: unknown;
	// ── RoPE à facteurs par fréquence (Llama 3.1/3.2 : tenseur rope_freqs.weight ; YaRN/LongRoPE
	// ensuite). [headDim/2] diviseurs ; absent → rope standard inchangé. ──
	ropeFactors?: Float32Array;
	_ffGpu?: unknown; // interne : buffer GPU des facteurs, uploadé une fois par forward
	// Convention d'appariement des dimensions du RoPE : true = paires ADJACENTES (2i, 2i+1), ce que
	// ggml applique aux archs llama / mistral / smollm3 (LLAMA_ROPE_TYPE_NORM) ; absent/false =
	// rotate_half (i, i+headDim/2), la convention Hugging Face de Qwen, Gemma, Phi…
	ropeInterleaved?: boolean;
}
export interface LayerWeights {
	// Norms/biases stay f32 (small, consumed by rmsnorm/addBias). The big projection matrices
	// may be a Float32Array (uploaded per call) OR a persistent GPUBuffer (uploaded once and
	// reused across decode steps — the GPU-buffer weight-persistence fast path).
	attnNorm: Float32Array;
	wq: Float32Array | GPUAny; wk: Float32Array | GPUAny; wv: Float32Array | GPUAny; wo: Float32Array | GPUAny;
	ffnNorm: Float32Array;
	wgate: Float32Array | GPUAny; wup: Float32Array | GPUAny; wdown: Float32Array | GPUAny;
	// Optional additive biases on the q/k/v projections (Qwen2 has them; Llama doesn't).
	bq?: Float32Array; bk?: Float32Array; bv?: Float32Array;
	// Optional Gemma2 "sandwich" norms: an RMSNorm on the attn/ffn sub-block OUTPUT, applied
	// before its residual add (in addition to the pre-norms above). Absent ⇒ plain pre-norm arch.
	postAttnNorm?: Float32Array; postFfnNorm?: Float32Array;
	// QK-Norm (Qwen3, Gemma3) : RMSNorm PAR TÊTE ([headDim]) sur q et k, APRÈS la projection et
	// AVANT le RoPE — appliquée en vue [seq·nHeads, headDim] avec le kernel rmsnorm existant.
	qNorm?: Float32Array; kNorm?: Float32Array;
}

// WG (workgroup des kernels 1D) et MAX_WG_DIM : limits.ts, partagés avec selfValidate.ts.

export interface LayerWeightsGpu {
	// Same weights as LayerWeights, but EVERY tensor is a persistent GPU buffer (uploaded once).
	// Consumed by the GPU-resident decode path, which never copies activations back to the CPU.
	attnNorm: GPUAny; wq: GPUAny; wk: GPUAny; wv: GPUAny; wo: GPUAny;
	ffnNorm: GPUAny; wgate: GPUAny; wup: GPUAny; wdown: GPUAny;
	bq?: GPUAny; bk?: GPUAny; bv?: GPUAny;
	// Optional Gemma2 sandwich norms (RMSNorm on the attn/ffn sub-block output, pre-residual).
	postAttnNorm?: GPUAny; postFfnNorm?: GPUAny;
	qNorm?: GPUAny; kNorm?: GPUAny; // QK-Norm (Qwen3/Gemma3) — cf. LayerWeights
	// True when the projection matrices (wq…wdown) are stored as f16 (BRIK) → use the f16 matmul.
	matF16?: boolean;
}

// One layer's persistent GPU KV cache. k/v hold `cap` rows of kvDim: f32 (4 B/elem) when not
// quantized, or int8 codes (1 B/elem) + per-(row,head) f32 scales (kScale/vScale) when quantized.
export interface KvEntry { k: GPUAny; v: GPUAny; cap: number; kScale?: GPUAny; vScale?: GPUAny; }

// LFM2 (hybride) chemin résident : une couche = conv OU attention (+ FFN SwiGLU commun). Les grosses
// projections sont des handles recMM ({codes,sc} q8 | {nib,sc,mn} q4) ; les normes/conv sont des buffers
// f32 GPU. Construits une fois par Lfm2Model.load, passés au driver moteur lfm2*Gpu.
export interface Lfm2LayerGpu {
	conv: boolean;
	attnNorm: GPUAny; ffnNorm: GPUAny;
	wgate: GPUAny; wup: GPUAny; wdown: GPUAny;   // FFN (toutes couches)
	inProj?: GPUAny; outProj?: GPUAny; convW?: GPUAny;                 // couche conv
	wq?: GPUAny; wk?: GPUAny; wv?: GPUAny; wo?: GPUAny; qNorm?: GPUAny; kNorm?: GPUAny; // couche attention
}
export interface Lfm2Cfg { D: number; nHeads: number; nKvHeads: number; headDim: number; ffn: number; eps: number; theta: number; lc: number; vocab: number; }

// RWKV-7 chemin résident : une couche = time-mix (récurrence WKV) + channel-mix. Les grosses
// projections (R/K/V/O, cmK/cmV) sont des handles recMM ({q3,lo,hi,sc,mn} | {nib,sc,mn} | {codes,sc}) ;
// les LoRA (w1/w2, a1/a2, g1/g2, v1/v2), normes et lerps sont des buffers f32 GPU. lnWB = [gamma|beta]
// concaténés (2·D — le kernel rwkv_out_gn fusionne pour tenir dans 8 storage bindings).
export interface RwkvLayerGpu {
	attnNormW: GPUAny; attnNormB: GPUAny; attnNorm2W: GPUAny; attnNorm2B: GPUAny;
	lerpFused: GPUAny; lerpK: GPUAny;
	w0: GPUAny; w1: GPUAny; w2: GPUAny; rw: number;
	a0: GPUAny; a1: GPUAny; a2: GPUAny; ra: number;
	g1: GPUAny; g2: GPUAny; rg: number;
	v0?: GPUAny; v1?: GPUAny; v2?: GPUAny; rv?: number; // absents couche 0 (elle POSE vFirst)
	kk: GPUAny; ka: GPUAny; rk: GPUAny; lnWB: GPUAny;
	R: GPUAny; K: GPUAny; V: GPUAny; O: GPUAny;
	cmK: GPUAny; cmV: GPUAny; ffn: number;
}
export interface RwkvCfg { D: number; H: number; NH: number; vocab: number; }
// Normes hors couche (LayerNorm avec biais) : embedding (token_embd_norm) et finale (output_norm).
export interface RwkvNorms { tokW: GPUAny; tokB: GPUAny; outW: GPUAny; outB: GPUAny; }

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- voir l'installation des familles en fin de fichier
export class WebGpuEngine {
	device: GPUAny = null;
	private modules: Record<string, GPUAny> = {};
	// Compute pipelines are expensive to create; cache one per shader and reuse it everywhere.
	private pipelines: Record<string, GPUAny> = {};
	// Largest single storage-buffer binding this device allows (bytes). Caps the biggest
	// weight tensor a layer slice can hold → reported to the master to size the model.
	maxStorageBufferBindingSize = 0;
	// Whether the device supports `shader-f16` (enables the f16-weight matmul for BRIK models).
	hasF16 = false;
	// Ce que l'adapter dit de lui-même (GPUAdapterInfo) — affiché dans l'encadré GPU du chat. Chrome
	// laisse souvent `description` vide (vie privée) ; vendor + architecture restent.
	adapterInfo: { vendor: string; architecture: string; description: string; subgroupMinSize?: number; subgroupMaxSize?: number } | null = null;
	private busy: GpuBusyMeter | null = null;
	/** Mesure d'occupation du GPU par ce moteur (gpuBusy.ts), installée au premier appel ; null sous
	 *  `?gpumeter=0` (bras témoin) ou sans device. */
	busyMeter(): GpuBusyMeter | null {
		if (!this.busy && this.device && !this.lost) {
			try { if (urlFlag('gpumeter') === '0') return null; } catch { /* hors navigateur */ }
			this.busy = new GpuBusyMeter(this.device.queue);
		}
		return this.busy;
	}
	// Set to the name of the selfValidate stage that failed (surfaced in the UI error), else null.
	validationFailure: string | null = null;
	// Device perdu (TDR, mémoire reprise par l'OS — fréquent sur mobile en contexte long) : tout
	// submit ultérieur échouerait. L'UI s'abonne via onLost pour basculer en erreur récupérable.
	lost = false;
	onLost: ((info: { reason?: string; message?: string }) => void) | null = null;
	// Santé des kernels d'attention « décodage » (workgroup par tête) : false → repli automatique
	// sur les kernels thread-par-tête (lents à contexte long mais corrects partout). Posé par
	// selfValidate si un driver rate le gate à forme réelle (les miscompiles mobiles existent —
	// cf. top_k), ou forcé par ?attndecode=0 pour diagnostiquer sur appareil. Jamais bloquant.
	attnDecodeOk = true;
	// Santé du kernel attention_prefill (workgroup par tuile de 4 requêtes) : false → repli sur le
	// kernel `attention` thread-par-tête, correct partout. Même contrat non bloquant que
	// attnDecodeOk : posé par selfValidate sur formes réelles, ou forcé par ?attnprefill=0.
	attnPrefillOk = true;
	// Santé du kernel attention_full « workgroup par tête » (UNet/ViT, non causal) : false → repli
	// sur le kernel thread-par-tête historique. Posé par validateDiffusion (gate non bloquant, motif
	// convTiledOk), ou forcé par ?attnfullwg=0. Jamais bloquant.
	attnFullWgOk = true;
	// Attention tuilée « flash » (headDim = 64, ≥ 64 jetons) : gate NON BLOQUANT posé par selfValidate
	// (contre attention_full_wg), ou forcé par ?attnflash=0 → attention_full_wg.
	attnFlashOk = true;
	// Santé du kernel M-RoPE (qwen2vl) : false → la vision refuse de charger (le chat texte n'est
	// jamais affecté — le kernel n'est dispatché que pour l'arch qwen2vl). Posé par selfValidate.
	mropeOk = true;
	// Santé du kernel RWKV-7 WKV (récurrence à état fixe, moteur v2) : false → une archi RWKV
	// refuserait de charger (aucune archi actuelle ne l'utilise → jamais bloquant pour le chat texte).
	// Posé par selfValidate (gate non bloquant), ou forcé par ?rwkv=0. Voir docs/engine-v2-linear-attention.md.
	rwkvWkv7Ok = true;
	// Santé du kernel shortconv LFM2 (bloc hybride, moteur v2) : false → une archi lfm2 refuserait de
	// charger (jamais bloquant pour les autres archis). Posé par selfValidate, ou forcé par ?lfm2=0.
	lfm2ShortConvOk = true;
	// Santé des kernels Qwen 3.5 SSM (Gated DeltaNet, moteur v2) : false → une archi qwen35 refuserait de
	// charger (jamais bloquant pour les autres archis). Posé par selfValidate, ou forcé par ?qwen35ssm=0.
	qwen35SsmOk = true;
	// Rotation de Hadamard des Bonsai PrismML (shaders hadamard_rows) : fwhtOk = la FWHT en mémoire
	// partagée, sinon repli sur le kernel naïf (hadamardOk) ; les deux KO → un modèle à poids
	// « repliés » refuse de charger (il produirait du charabia sans planter). ?fwht=0 → naïf.
	fwhtOk = true;
	hadamardOk = true;
	// Gemma 4 (gemma4Model.ts) : kernel `scale` + attention générique aux formes réelles (têtes de 256
	// ET 512, fenêtre 512, échelle 1). false → une archi gemma4 refuse de charger avec un message
	// clair (jamais bloquant pour les autres). Posé par selfValidate, ou forcé par ?gemma4=0.
	gemma4Ok = true;
	// Spark-X2.5 (sparkModel.ts) : porte par tête + RoPE partiel 64/256 des couches globales.
	sparkOk = true;
	// LFM3 (lfm3Model.ts) : shortconv à noyau 7 (mono-jeton, déroulée et batchée, avec son état),
	// porte par tête 16×128, RoPE NEOX à facteurs hd 128 — aux formes du 1.7B. false → une archi
	// lfm3 refuse de charger avec un message clair. Posé par selfValidate, ou forcé par ?lfm3=0.
	lfm3Ok = true;
	// LFM2/LFM2.5 en GGUF (lfm3Model.ts, profil lfm2 : le même graphe sans porte ni fenêtre) : shortconv
	// à noyau 3 enregistrée, mono-jeton et batchée, avec son état. false → un GGUF lfm2 refuse de
	// charger (les .brik LFM2 gardent lfm2Model.ts). Posé par selfValidate, ou forcé par ?lfm2gguf=0.
	lfm2GraphOk = true;
	// Décodage spéculatif DSpark (§ 34.8) : la tête de Markov du drafter (dspark_markov, Q4_K natif,
	// w1[prev] lu sur le GPU). false → pas de drafter, décodage jeton par jeton. Posé par selfValidate
	// (checkDsparkMarkov, contre le CPU), ou forcé par ?dspark=0 — le bras témoin du banc.
	dsparkOk = true;
	// MoE (qwen35moe) : routage top-K, GEMV K-quant indexés par expert, somme pondérée.
	moeOk = true;
	// Prefill MoE : GEMM groupé par expert (repli : le GEMV par case, correct mais relit les poids).
	moeGemmOk = true;
	// K2-Horizon (k2hModel.ts) : RMSNorm groupée.
	k2hOk = true;
	// Attention LARGE (têtes de 129 à 512 : Gemma 4, Gemma 3, Qwen 3.5) : un workgroup par (token,
	// tête) au lieu d'un thread (kernel `attention`). Gate NON BLOQUANT posé par selfValidate, ou forcé
	// par ?attnwide=0 → repli sur `attention` (correct partout, 0,4 tok/s à 1,7k de contexte sur le E4B).
	attnWideOk = true;
	// SPLIT-K du décodage (ROADMAP § 34.7) : le contexte découpé en tranches de 64 positions, un
	// workgroup par (token, tête, tranche), puis une passe de recombinaison — au lieu d'un workgroup
	// par (token, tête) qui balaie seul tout le contexte (12 Go/s sur M4). Couvre les trois kernels de
	// décodage : f32 (attention_decode), cache int8 (attention_decode_q8kv), têtes larges
	// (attention_wide). Gate NON BLOQUANT posé par selfValidate (checkAttentionSplit, contre le CPU et
	// contre les kernels d'un seul tenant), ou forcé par ?attnsplit=0 → kernels d'un seul tenant.
	attnSplitOk = true;
	// Poids K-quant NATIFS (Q4_K, Q6_K gardés tels quels en VRAM, GEMV matmul_t_q4k_vec/q6k_vec) :
	// gate posé par selfValidate, ou forcé par ?kq=0 → les modèles qui en profitent (gemma4Model)
	// requantifient en int8 comme avant (juste, mais ~1,7× plus d'octets relus par token).
	kqOk = true;
	// Poids ternaires PQ2_0 NATIFS (même handle { kq, buf }, GEMV matmul_t_pq2_vec au décodage) : gate
	// posé par selfValidate, ou forcé par ?pq2native=0 → requantification int8 (~4× la VRAM du 2 bits).
	pq2NativeOk = true;
	// Tête (projection logits) PQ2_0 gardée native elle aussi. Pas de gate global : la tête est
	// contrôlée sur SES poids au chargement (checkPq2Matrix — n = vocab, au-delà de ce que le gate
	// pq2NativeOk couvre). Kill-switch ?pq2head=0 → tête int8 (bras témoin).
	pq2HeadOk = true;
	// GEMM PQ2_0 tuilé (matmul_t_pq2_shared, prefill m ≥ 2) : lit les codes 2 bits dans la tuile au
	// lieu de déquantifier PUIS requantifier en int8 la matrice entière à chaque appel. Gate posé par
	// selfValidate contre le CPU, repli = l'ancien chemin int8, kill-switch ?pq2gemm=0 (bras témoin).
	pq2GemmOk = true;
	// Sa version v2 (matmul_t_pq2_shared2, tuile 64×128 de matmul_t_q8_shared2) dès m ≥ 64 : gate
	// propre, kill-switch ?pq2gemm2=0 → la tuile 32×64 ci-dessus.
	pq2Gemm2Ok = true;
	// GEMV PQ2_0 à deux lignes (matmul_t_pq2_vec2, vérification MTP de Bonsai) : gate selfValidate
	// contre le CPU, repli = le GEMM tuilé (ou l'int8), kill-switch ?pq2vec2=0 (bras témoin).
	pq2Vec2Ok = true;
	// GEMV PQ2_0 tuilé en registres (matmul_t_pq2_rt1x8, décodage de Bonsai : 8 lignes par workgroup,
	// activations lues une fois) : gate selfValidate contre le CPU, repli = matmul_t_pq2_vec,
	// kill-switch ?pq2rt=0 (bras témoin).
	pq2RtOk = true;
	// Sa version à deux lignes d'activations (matmul_t_pq2_rt2x4, vérification MTP) : gate propre,
	// repli = matmul_t_pq2_vec2, kill-switch ?pq2rt2=0.
	pq2Rt2Ok = true;
	// Coût CPU de l'enregistrement (ROADMAP « moins de passes ») : en natif (Dawn), enregistrer un
	// jeton de Qwen3 4B prenait 9 ms sur 41 — le GPU attend pendant ce temps. Deux leviers sans
	// kernel neuf, chacun avec son kill-switch (bras témoin du banc) :
	// - bgCacheOk (?bgcache=0) : bind groups mis en cache par (pipeline, tampons). Le pool rend les
	//   mêmes tampons dans le même ordre à chaque jeton (release() les empile à l'envers), donc les
	//   passes d'un jeton retrouvent les bind groups du précédent.
	// - onePassOk (?onepass=0) : les dispatchs consécutifs d'un encodeur partagent UNE passe de calcul
	//   (chaque dispatch reste sa propre portée d'usage : WebGPU synchronise entre eux). La passe se
	//   ferme avant toute autre commande de l'encodeur (copie, finish…), cf. passOf().
	bgCacheOk = true;
	onePassOk = true;
	// - chunkSubmitOk (?chunksubmit=0) : le forward d'un jeton part en plusieurs soumissions (après
	//   1, 2, 4, 8, 16, 32 couches) pour que le GPU exécute le début pendant que le CPU enregistre la
	//   suite. Cf. engine/splitEncoder.ts. Gate selfValidate (checkDecodePath) : bit à bit égal à la
	//   soumission unique.
	chunkSubmitOk = true;
	// Interpolation d'images RIFE (video/rife.ts) : gate posé par selfValidate (chaque brique contre sa
	// référence CPU), ou forcé par ?rife=0 → clips sans interpolation (16 frames, comme avant).
	rifeOk = true;
	// Décodeur vidéo LTX (video/ltxDecoder.ts) : conv3d en GEMM implicite, norme fusionnée, depth-to-
	// space, dépatchification — gate posé par selfValidate (chaque brique contre sa référence CPU), ou
	// forcé par ?ltx=0 → le décodeur refuse de charger (pas de repli : aucun autre chemin ne le calcule).
	ltxOk = true;
	// GEMV MULTI-LIGNES (m = 2 à 8, int8 et Q4_K natif) : les poids lus une fois pour m lignes, au lieu
	// des kernels de prefill (un forward de 2 tokens coûtait 5× celui d'un token sur Qwen 3.5 4B).
	// Brique du décodage spéculatif et des appels par lots. Gate selfValidate, ou ?gemvm=0 → repli.
	gemvMOk = true;
	// GEMV TUILÉ EN REGISTRES (m = 2 à 16, int8 et Q4_K natif, § 34.8) : M lignes × C colonnes par
	// voie, chaque vec4 d'activations sert C colonnes. Prend la place des GEMV « 4 colonnes » et du
	// GEMM Q4_K de prefill (déquantifié puis requantifié À CHAQUE APPEL dès m ≥ 9). Gate posé par
	// selfValidate (checkGemvTiled, contre le CPU), ou ?gemvrt=0 → les chemins précédents.
	gemvRtOk = true;
	// Même GEMV tuilé AU DÉCODAGE (m = 1, int4 BRIK, int8 et Q4_K natif) : GEMV_RT1_COLS lignes par
	// workgroup au lieu d'une (cf. wgsl/gemv.ts — 77,6 % du temps GPU d'une RTX 3060 dans q4_vec).
	// Gate posé par selfValidate (checkGemvRt1, contre le CPU), ou ?gemvrt1=0 → *_vec.
	gemvRt1Ok = true;
	// Chemin LFM2 100 % RÉSIDENT (forwardToken → une soumission/un readback, état conv + K/V GPU) :
	// true par défaut ; false → repli sur le forwardToken JS (correct, lent). Forcé par ?lfm2resident=0.
	lfm2ResidentOk = true;
	// Prefill LFM2 BATCHÉ (les T tokens d'une tranche en une passe par opérateur, cf. recordLfm2) :
	// true par défaut ; false → prefill token par token dans le même encodeur (correct, ~10× plus lent).
	// Forcé par ?lfm2batch=0 — sert à valider l'équivalence batché/séquentiel (greedy → token-exact).
	lfm2BatchOk = true;
	// Attention à FENÊTRE GLISSANTE (Gemma 3 : 5 couches locales / 1 globale) : true par défaut ;
	// false → toutes les couches en causal PLEIN (sortie différente mais cohérente : c'est le A/B
	// qui prouve que la fenêtre agit). Posé par selfValidate si le kernel fenêtré échoue, ou forcé
	// par ?swa=0. Les archis sans windowPerLayer ne sont pas concernées.
	swaOk = true;
	// Chemin RWKV 100 % RÉSIDENT (glu WGSL, état S/tm/cm GPU, une soumission/un readback — fin du
	// POC ~100 submits/token) : gate NON bloquant posé par selfValidate (kernels glu vs réfs JS),
	// ou forcé par ?rwkvresident=0 → repli sur le forwardToken JS+readback (correct, lent).
	rwkvResidentOk = true;
	// Chemin VIDÉO (module motion AnimateDiff) : coupé par ?video=0. Pas de kernel WGSL propre —
	// le module réutilise matmul q8/attention existants ; la validation se fait vs le dump de
	// l'oracle diffusers (page /video-test). false → le mode vidéo refuse de charger.
	videoOk = true;
	// Chemin motion 100 % RÉSIDENT (kernels video_motion_gather/scatter, video_add_pe, attn_temporal) :
	// gate NON BLOQUANT posé par validateVideoResident (motif convTiledOk/attnFullWg). false → le module
	// motion retombe sur le chemin JS+readback (correct, lent). Forcé par ?videoresident=0.
	videoResidentOk = true;
	// GEMM f16 TUILÉ en mémoire partagée (matmul_t_f16w_shared) au prefill (m ≥ 16) : gate NON BLOQUANT
	// posé par selfValidate (motif convTiledOk/attnFullWgOk), ou forcé par ?f16shared=0 → repli sur
	// matmul_t_f16w (correct partout, mais ~16× plus de trafic poids). Le f16 est le défaut desktop.
	f16SharedOk = true;
	// Mêmes GEMM tuilés + bloqués en registres pour les poids QUANTIFIÉS (matmul_t_q8_shared /
	// matmul_t_q4_shared — le chemin des presets BRIK) : gate NON BLOQUANT posé par selfValidate, ou
	// forcé par ?qshared=0 → repli sur les kernels à 4 lignes par invocation (corrects, plus lents).
	qSharedOk = true;
	// GEMM q8/q4 v2 — bloc 4×8 en vec4, tuile 64×128 (matmul_t_q8_shared2 / matmul_t_q4_shared2),
	// dispatché au prefill dès m ≥ 64. Le banc de plafond (scripts/e2e/flops.mjs) a montré que la
	// boucle interne v1 plafonne à 973 GFLOP/s (= le GEMM réel) pour un plafond FMA machine de 2825 ;
	// la boucle 4×8 vec4 en rend 1683 en maquette. Gate NON BLOQUANT posé par selfValidate, ou forcé
	// par ?qshared2=0 → repli sur les kernels v1 (tuile 32×64, corrects partout).
	qShared2Ok = true;
	// GEMV dédié au DÉCODAGE (m = 1, kernels matmul_t_q4_vec / q8_vec) : gate NON BLOQUANT posé par
	// selfValidate, ou forcé par ?gemv=0 → retour aux kernels par lignes (corrects, mais qui laissent
	// 7 threads sur 8 inutilisés à m = 1 : 15 Go/s effectifs mesurés contre ~56 chez WebLLM).
	gemvOk = true;
	// RMSNorm PARALLÈLE par ligne (kernel rmsnorm_vec) : gate NON BLOQUANT posé par selfValidate, ou
	// forcé par ?rmsvec=0 → retour au kernel une-ligne-par-thread (correct, mais qui laisse 63 threads
	// sur 64 inutilisés en décodage — 51,9 % du temps GPU relevé au profileur pour une normalisation).
	rmsVecOk = true;
	// Convolutions 3×3 stride-2 TUILÉES (descentes du UNet) : gate NON BLOQUANT posé par selfValidate,
	// ou forcé par ?convs2=0 → repli sur direct.
	convS2Ok = true;
	// WebGPU Subgroups (réductions intra-warp sans shared memory) : activé si disponible sur le device.
	hasSubgroups = false;
	subgroupsOk = true;
	// Sélection top-K à réduction PARALLÈLE (kernel top_k_par) : gate NON BLOQUANT posé par
	// selfValidate, ou forcé par ?topkpar=0 → retour au kernel dont la phase finale tient sur un seul
	// thread (correct, mais 866 µs par token relevés au profileur — 14 fois un GEMV).
	topKParOk = true;
	// Déquantification GPU Q3_K (K-quant 3-bit, 110 octets/bloc) : gate NON BLOQUANT posé par
	// selfValidate, ou forcé par ?dequantq3k=0 → repli CPU (dequantQ3KCpu).
	dequantQ3kOk = true;
	// Déquantification GPU Q4_1 (20 octets/bloc) : gate NON BLOQUANT posé par
	// selfValidate, ou forcé par ?dequantq41=0 → repli CPU (dequantQ4_1Cpu).
	dequantQ41Ok = true;
	// Déquantification GPU Q5_0 (22 octets/bloc) : gate NON BLOQUANT posé par selfValidate, ou forcé
	// par ?dequantq50=0 → repli CPU (dequantQ5_0Cpu). Bloquant jusqu'au 2026-12-13 : il tombait sous
	// D3D12 (RTX 3060 de Romain, WARP de la CI ; passe sur Metal même f16/subgroups cachés), et son
	// échec arrêtait selfValidate AVANT Qwen 3.5, PQ2_0 et le chemin de décodage — que la CLI
	// utilisait alors sans les avoir testés sur cette carte.
	dequantQ50Ok = true;
	// Déquantification GPU de Q4_K, Q8_0, Q6_K, Q4_0 et Q5_K : un type dans ce set passe par le CPU.
	// Posé par selfValidate quand le GPU diverge de la référence, ou par ?dequantcpu=Q6_K,Q4_0. Ces
	// tests étaient BLOQUANTS jusqu'au 2026-12-13 : sous D3D12 (FXC), Q6_K tombe juste après Q5_0, et
	// chaque échec arrêtait selfValidate avant les archis, que la CLI utilisait alors sans test.
	dequantGpuOff = new Set<string>();
	// Déquantification GPU PQ2_0 (ternaire PrismML/Bonsai, 34 octets pour 128 poids) : gate NON
	// BLOQUANT posé par selfValidate, ou forcé par ?dequantpq2=0 → repli CPU (dequantPQ2_0Cpu).
	dequantPq2Ok = true;
	// ?timing=1 → chronométrage interne du forward (diagnostic ; cf. decodeTopKQ8).
	static timingOn = (() => { try { return urlFlag('timing') === '1'; } catch { return false; } })();
	// ?gpuprofile=1 → budget GPU PAR PASSE via timestamp-query (cf. ./gpuProfile.ts pour le pourquoi :
	// ?timing=1 mesure l'enveloppe d'UNE soumission et ne peut rien répartir à l'intérieur).
	// Strictement opt-in : sans le drapeau la feature n'est même pas demandée au device, donc une
	// session normale est bit à bit celle d'avant.
	static profileOn = (() => { try { return urlFlag('gpuprofile') === '1'; } catch { return false; } })();
	profiler: GpuProfiler | null = null;
	// ?encstat=1 → part CPU de l'encodage par jeton, trame par trame (cf. ./encStat.ts). Même règle
	// que ?gpuprofile=1 : sans le drapeau, rien n'est enveloppé ni demandé au device.
	static encStatOn = (() => { try { return urlFlag('encstat') === '1'; } catch { return false; } })();

	async init(): Promise<boolean> {
		const gpu = (navigator as any).gpu;
		if (!gpu) return false;
		const adapter = await gpu.requestAdapter();
		if (!adapter) return false;
		// Request the adapter's MAX limits so capable GPUs can hold larger weight tensors
		// (the default cap is only 128 MiB, too small for a 7B FFN matrix).
		const lim = adapter.limits;
		const want = {
			maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
			maxBufferSize: lim.maxBufferSize
		};
		// Opt into shader-f16 when the adapter offers it (BRIK's f16-weight matmul needs it).
		const features: string[] = [];
		try { if (adapter.features?.has('shader-f16')) features.push('shader-f16'); } catch { /* older impls */ }
		// WebGPU Subgroups (réductions intra-warp sans barrière) : opt-in si disponible
		try { if (adapter.features?.has('subgroups')) features.push('subgroups'); } catch { /* older impls */ }
		// timestamp-query UNIQUEMENT sous ?gpuprofile=1 : la demander toujours changerait la création
		// du device de toutes les sessions pour un outil de diagnostic. Elle reste optionnelle — un
		// adapter qui ne l'offre pas laisse simplement `profiler` à null (message explicite plus bas).
		try { if (WebGpuEngine.profileOn && adapter.features?.has('timestamp-query')) features.push('timestamp-query'); } catch { /* older impls */ }
		try {
			this.device = await adapter.requestDevice({ requiredLimits: want, requiredFeatures: features });
		} catch {
			try { this.device = await adapter.requestDevice({ requiredLimits: want }); }
			catch { this.device = await adapter.requestDevice(); }
		}
		this.instrumentMemory();
		try {
			const ai = adapter.info;
			if (ai) this.adapterInfo = { vendor: ai.vendor || '', architecture: ai.architecture || '', description: ai.description || '', subgroupMinSize: ai.subgroupMinSize, subgroupMaxSize: ai.subgroupMaxSize };
		} catch { /* navigateur sans GPUAdapterInfo */ }
		if (WebGpuEngine.encStatOn) installEncStat(this.device);
		this.maxStorageBufferBindingSize = this.device.limits?.maxStorageBufferBindingSize ?? 134217728;
		this.hasF16 = !!this.device.features?.has?.('shader-f16');
		this.hasSubgroups = !!this.device.features?.has?.('subgroups');
		if (WebGpuEngine.profileOn) {
			if (this.device.features?.has?.('timestamp-query')) {
				this.profiler = new GpuProfiler(this.device);
				console.info('[webgpu] profilage par passe ACTIF (?gpuprofile=1) : __gpuProfile() pour le rapport');
			} else {
				// Le dire, et fort : un profileur silencieusement inactif rendrait un rapport vide qu'on
				// lirait comme « rien à optimiser » (le piège du commutateur qui ne commute rien).
				console.warn('[webgpu] ?gpuprofile=1 demandé mais la feature timestamp-query est ABSENTE de cet adapter : aucune mesure ne sera prise.');
			}
		}
		// Kill-switch diagnostic : ?attndecode=0 → kernels d'attention classiques uniquement.
		try {
			if (urlFlag('attndecode') === '0') {
				this.attnDecodeOk = false;
				console.warn('[webgpu] attention décodage COUPÉE par ?attndecode=0 : kernels classiques');
			}
			if (urlFlag('attnfullwg') === '0') {
				this.attnFullWgOk = false;
				console.warn('[webgpu] attention_full workgroup COUPÉE par ?attnfullwg=0 : kernel classique');
			}
			if (urlFlag('attnprefill') === '0') {
				this.attnPrefillOk = false;
				console.warn('[webgpu] attention prefill tuilée COUPÉE par ?attnprefill=0 : kernel classique');
			}
			if (urlFlag('rmsvec') === '0') {
				this.rmsVecOk = false;
				console.warn('[webgpu] RMSNorm parallèle COUPÉE par ?rmsvec=0 : kernel une-ligne-par-thread');
			}
			if (urlFlag('topkpar') === '0') {
				this.topKParOk = false;
				console.warn('[webgpu] top-K parallèle COUPÉE par ?topkpar=0 : sélection finale sur un seul thread');
			}
			if (urlFlag('rwkv') === '0') {
				this.rwkvWkv7Ok = false;
				console.warn('[webgpu] kernel RWKV-7 WKV COUPÉ par ?rwkv=0');
			}
			if (urlFlag('lfm2') === '0') {
				this.lfm2ShortConvOk = false;
				console.warn('[webgpu] kernel shortconv LFM2 COUPÉ par ?lfm2=0');
			}
			if (urlFlag('lfm3') === '0') {
				this.lfm3Ok = false;
				console.warn('[webgpu] chemin LFM3 COUPÉ par ?lfm3=0 : un modèle lfm3 refusera de charger');
			}
			if (urlFlag('gemvrt') === '0') {
				this.gemvRtOk = false;
				console.warn('[webgpu] GEMV tuilé (m = 2 à 16) COUPÉ par ?gemvrt=0 : GEMV 4 colonnes / prefill');
			}
			if (urlFlag('gemvrt1') === '0') {
				this.gemvRt1Ok = false;
				console.warn('[webgpu] GEMV tuilé du décodage COUPÉ par ?gemvrt1=0 : matmul_t_*_vec');
			}
			if (urlFlag('dspark') === '0') {
				this.dsparkOk = false;
				console.warn('[webgpu] drafter DSpark COUPÉ par ?dspark=0 : décodage jeton par jeton');
			}
			if (urlFlag('lfm2gguf') === '0') {
				this.lfm2GraphOk = false;
				console.warn('[webgpu] chemin LFM2 GGUF COUPÉ par ?lfm2gguf=0 : un GGUF lfm2 refusera de charger');
			}
			if (urlFlag('lfm2resident') === '0') {
				this.lfm2ResidentOk = false;
				console.warn('[webgpu] LFM2 résident COUPÉ par ?lfm2resident=0 : forwardToken JS+readback');
			}
			if (urlFlag('lfm2batch') === '0') {
				this.lfm2BatchOk = false;
				console.warn('[webgpu] prefill LFM2 batché COUPÉ par ?lfm2batch=0 : token par token');
			}
			if (urlFlag('convs2') === '0') {
				this.convS2Ok = false;
				console.warn('[webgpu] conv2d 3×3 stride-2 tuilé COUPÉ par ?convs2=0 : repli sur direct');
			}
			if (urlFlag('subgroups') === '0') {
				this.subgroupsOk = false;
				console.warn('[webgpu] subgroups COUPÉ par ?subgroups=0 : repli sur shared memory');
			}
			if (urlFlag('swa') === '0') {
				this.swaOk = false;
				console.warn('[webgpu] fenêtre glissante COUPÉE par ?swa=0 : attention causale pleine sur toutes les couches');
			}
			if (urlFlag('rwkvresident') === '0') {
				this.rwkvResidentOk = false;
				console.warn('[webgpu] RWKV résident COUPÉ par ?rwkvresident=0 : forwardToken JS+readback');
			}
			if (urlFlag('video') === '0') {
				this.videoOk = false;
				console.warn('[webgpu] chemin vidéo (module motion) COUPÉ par ?video=0');
			}
			if (urlFlag('qwen35ssm') === '0') {
				this.qwen35SsmOk = false;
				console.warn('[webgpu] kernel Qwen 3.5 SSM COUPÉ par ?qwen35ssm=0');
			}
			if (urlFlag('attnflash') === '0') {
				this.attnFlashOk = false;
				console.warn('[webgpu] attention tuilée flash COUPÉE par ?attnflash=0 : attention_full_wg (K/V relus par jeton)');
			}
			if (urlFlag('attnsplit') === '0') {
				this.attnSplitOk = false;
				console.warn('[webgpu] attention de décodage découpée (split-K) COUPÉE par ?attnsplit=0 : un workgroup par tête');
			}
			if (urlFlag('attnwide') === '0') {
				this.attnWideOk = false;
				console.warn('[webgpu] attention large COUPÉE par ?attnwide=0 : têtes > 128 sur le kernel un-thread-par-tête');
			}
			if (urlFlag('gemvm') === '0') {
				this.gemvMOk = false;
				console.warn('[webgpu] GEMV multi-lignes COUPÉ par ?gemvm=0 : kernels de prefill dès m ≥ 2');
			}
			if (urlFlag('kq') === '0') {
				this.kqOk = false;
				console.warn('[webgpu] poids K-quant natifs COUPÉS par ?kq=0 : requantification int8');
			}
			if (urlFlag('ltx') === '0') {
				this.ltxOk = false;
				console.warn('[webgpu] briques du décodeur LTX COUPÉES par ?ltx=0');
			}
			if (urlFlag('rife') === '0') {
				this.rifeOk = false;
				console.warn('[webgpu] interpolation RIFE COUPÉE par ?rife=0 : clips sans images intermédiaires');
			}
			if (urlFlag('pq2native') === '0') {
				this.pq2NativeOk = false;
				console.warn('[webgpu] poids PQ2_0 natifs COUPÉS par ?pq2native=0 : requantification int8');
			}
			if (urlFlag('fwht') === '0') {
				this.fwhtOk = false;
				console.warn('[webgpu] FWHT COUPÉE par ?fwht=0 : rotation de Hadamard par le kernel naïf');
			}
			if (urlFlag('pq2gemm') === '0') {
				this.pq2GemmOk = false;
				console.warn('[webgpu] GEMM PQ2_0 tuilé COUPÉ par ?pq2gemm=0 : prefill par requantification int8');
			}
			if (urlFlag('pq2gemm2') === '0') {
				this.pq2Gemm2Ok = false;
				console.warn('[webgpu] GEMM PQ2_0 v2 COUPÉ par ?pq2gemm2=0 : tuile 32×64 au prefill');
			}
			if (urlFlag('pq2rt') === '0') {
				this.pq2RtOk = false;
				console.warn('[webgpu] GEMV PQ2_0 tuilé COUPÉ par ?pq2rt=0 : décodage par matmul_t_pq2_vec');
			}
			if (urlFlag('pq2rt2') === '0') {
				this.pq2Rt2Ok = false;
				console.warn('[webgpu] GEMV PQ2_0 tuilé à deux lignes COUPÉ par ?pq2rt2=0 : vérification MTP par matmul_t_pq2_vec2');
			}
			if (urlFlag('pq2vec2') === '0') {
				this.pq2Vec2Ok = false;
				console.warn('[webgpu] GEMV PQ2_0 à deux lignes COUPÉ par ?pq2vec2=0 : m = 2 par le GEMM tuilé');
			}
			if (urlFlag('bgcache') === '0') {
				this.bgCacheOk = false;
				console.warn('[webgpu] cache de bind groups COUPÉ par ?bgcache=0 : un bind group neuf par passe');
			}
			if (urlFlag('chunksubmit') === '0' || urlFlag('splitsubmit') === '0') {
				this.chunkSubmitOk = false;
				console.warn('[webgpu] soumission fractionnée COUPÉE par ?chunksubmit=0 (ou ?splitsubmit=0) : une soumission par forward');
			}
			if (urlFlag('onepass') === '0') {
				this.onePassOk = false;
				console.warn('[webgpu] passe partagée COUPÉE par ?onepass=0 : une passe de calcul par dispatch');
			}
			if (urlFlag('pq2head') === '0') {
				this.pq2HeadOk = false;
				console.warn('[webgpu] tête PQ2_0 native COUPÉE par ?pq2head=0 : tête requantifiée en int8');
			}
			if (urlFlag('gemma4') === '0') {
				this.gemma4Ok = false;
				console.warn('[webgpu] chemin Gemma 4 COUPÉ par ?gemma4=0 : un modèle gemma4 refusera de charger');
			}
			if (urlFlag('moe') === '0') {
				this.moeOk = false;
				console.warn('[webgpu] chemin MoE COUPÉ par ?moe=0 : un modèle à experts refusera de charger');
			}
			if (urlFlag('moegemm') === '0') {
				this.moeGemmOk = false;
				console.warn('[webgpu] GEMM MoE groupé COUPÉ par ?moegemm=0 : prefill MoE par GEMV par case');
			}
			if (urlFlag('k2h') === '0') {
				this.k2hOk = false;
				console.warn('[webgpu] chemin K2-Horizon COUPÉ par ?k2h=0 : un modèle k2-horizon refusera de charger');
			}
			if (urlFlag('spark') === '0') {
				this.sparkOk = false;
				console.warn('[webgpu] chemin Spark-X2.5 COUPÉ par ?spark=0 : un modèle spark2_5 refusera de charger');
			}
			if (urlFlag('f16shared') === '0') {
				this.f16SharedOk = false;
				console.warn('[webgpu] GEMM f16 tuilé COUPÉ par ?f16shared=0 : matmul_t_f16w pour tous les m');
			}
			if (urlFlag('gemv') === '0') {
				this.gemvOk = false;
				console.warn('[webgpu] GEMV de décodage COUPÉ par ?gemv=0 : kernels par lignes');
			}
			if (urlFlag('qshared') === '0') {
				this.qSharedOk = false;
				console.warn('[webgpu] GEMM q8/q4 tuilés COUPÉS par ?qshared=0 : kernels 4 lignes/invocation');
			}
			if (urlFlag('qshared2') === '0') {
				this.qShared2Ok = false;
				console.warn('[webgpu] GEMM q8/q4 v2 (bloc 4×8 vec4) COUPÉS par ?qshared2=0 : tuile 32×64 v1');
			}
			if (urlFlag('convtq') === '0') {
				this.convTiledQOk = false;
				console.warn('[webgpu] conv 3×3 tuilé q8/q4 COUPÉ par ?convtq=0 : conv2d_direct_q8/q4 (plus lent, même résultat)');
			}
			if (urlFlag('videoresident') === '0') {
				this.videoResidentOk = false;
				console.warn('[webgpu] motion résident COUPÉ par ?videoresident=0 : chemin JS+readback');
			}
			if (urlFlag('dequantq3k') === '0') {
				this.dequantQ3kOk = false;
				console.warn('[webgpu] déquantification GPU Q3_K COUPÉE par ?dequantq3k=0 : repli CPU');
			}
			if (urlFlag('dequantq50') === '0') {
				this.dequantQ50Ok = false;
				console.warn('[webgpu] déquantification GPU Q5_0 COUPÉE par ?dequantq50=0 : repli CPU');
			}
			for (const ty of (urlFlag('dequantcpu') || '').split(',').map((x) => x.trim()).filter(Boolean)) {
				this.dequantGpuOff.add(ty);
				console.warn(`[webgpu] déquantification GPU ${ty} COUPÉE par ?dequantcpu : repli CPU`);
			}
			if (urlFlag('dequantq41') === '0') {
				this.dequantQ41Ok = false;
				console.warn('[webgpu] déquantification GPU Q4_1 COUPÉE par ?dequantq41=0 : repli CPU');
			}
			if (urlFlag('convgemm') === '0') {
				this.convGemmOk = false;
				console.warn('[webgpu] convolution q8 en GEMM implicite COUPÉE par ?convgemm=0 : kernels tuilés par forme');
			}
			if (urlFlag('dequantpq2') === '0') {
				this.dequantPq2Ok = false;
				console.warn('[webgpu] déquantification GPU PQ2_0 COUPÉE par ?dequantpq2=0 : repli CPU');
			}
		} catch { /* hors navigateur (tests Node) */ }
		// device.lost est une promesse : elle résout quand le GPU disparaît (jamais sur un simple
		// unload — on ne détruit pas le device volontairement, sauf reason 'destroyed' filtrée côté UI).
		this.device.lost?.then?.((info: { reason?: string; message?: string }) => {
			this.lost = true;
			console.warn('[webgpu] device GPU perdu :', info?.reason || 'unknown', info?.message || '');
			this.onLost?.(info);
		});
		for (const [name, code] of Object.entries(SHADERS)) {
			// Pas de module pour un shader `enable subgroups;` sur un device sans la feature : il ne
			// compile pas, et Dawn affichait deux erreurs de validation à CHAQUE lancement (D3D12 sans
			// DXC sous Windows). Ses appelants testent déjà hasSubgroups avant de le choisir.
			if (!this.hasSubgroups && /^\s*enable subgroups;/m.test(code)) continue;
			this.modules[name] = this.device.createShaderModule({ code });
		}
		// The f16 module only compiles where `enable f16;` is supported.
		if (this.hasF16) this.modules['matmul_t_f16w'] = this.device.createShaderModule({ code: MATMUL_T_F16W });
		return true;
	}

	// Public (sans `private`) : selfValidate.ts l'appelle.
	buf(data: Float32Array, usage: number): GPUAny {
		const b = this.device.createBuffer({ size: data.byteLength, usage });
		this.device.queue.writeBuffer(b, 0, data);
		return b;
	}

	// Upload raw bytes (e.g. a Q4_K-quantized tensor) as a u32 storage buffer.
	// Public (sans `private`) : selfValidate.ts l'appelle.
	bufU32(data: Uint32Array, usage: number): GPUAny {
		const b = this.device.createBuffer({ size: data.byteLength, usage });
		this.device.queue.writeBuffer(b, 0, data);
		return b;
	}

	async readBack(src: GPUAny, byteLength: number): Promise<Float32Array> {
		const G = globalThis as any;
		const read = this.device.createBuffer({
			size: byteLength,
			usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ
		});
		const enc = this.device.createCommandEncoder();
		enc.copyBufferToBuffer(src, 0, read, 0, byteLength);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Float32Array(read.getMappedRange().slice(0));
		read.unmap();
		read.destroy();
		return out;
	}

	// Read raw bytes back from a GPU buffer (for serializing quantized weights to a .brik). `byteLength`
	// is rounded up to a multiple of 4 for the copy, then sliced to the exact length requested.
	private async readBackBytes(src: GPUAny, byteLength: number): Promise<Uint8Array> {
		const G = globalThis as any;
		const padded = Math.ceil(byteLength / 4) * 4;
		const read = this.device.createBuffer({ size: padded, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		const enc = this.device.createCommandEncoder();
		enc.copyBufferToBuffer(src, 0, read, 0, padded);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Uint8Array(read.getMappedRange().slice(0, byteLength));
		read.unmap();
		read.destroy();
		return out;
	}

	// GGUF tensor bytes → packed q8web/q4web bytes (the on-disk .brik layout), quantized ENTIRELY on
	// the GPU then read back — no per-element CPU quantize loop. Used by the conversion pipeline so
	// GGUF→BRIK doesn't freeze the main thread. nElems % 32 == 0.
	// `chunkOverride` (elements) forces a small chunk size — used ONLY by selfValidate to exercise the
	// multi-chunk stitching on a tiny tensor. Production callers omit it.
	async quantizeToBytes(type: string, data: Uint8Array, nElems: number, dtype: 'q8' | 'q4', chunkOverride?: number): Promise<Uint8Array> {
		const groups = nElems / 32;
		const out = dtype === 'q8'
			? new Uint8Array(nElems + groups * 2)            // [codes | scales]
			: new Uint8Array(nElems / 2 + groups * 4);       // [nibbles | scales | mins]

		// Chunk so no intermediate GPU buffer (notably the nElems·4-byte f32 dequant output) exceeds
		// maxStorageBufferBindingSize. A single token_embd/output tensor on a big vocab is ~1 GB in f32
		// and silently corrupts (WebGPU caps a binding's size with an async error, NOT a throw) — that
		// was the GGUF→BRIK garbage. Chunks align to lcm(blockElems, 32) so every chunk is a whole
		// number of source quant-blocks AND of 32-wide quant groups. One chunk covering the whole tensor
		// is byte-identical to the un-chunked path (small tensors are unaffected).
		const blockElems = WebGpuEngine.BLOCK_ELEMS[type] ?? 1;
		const nBlocks = nElems / blockElems;
		const blockBytes = data.byteLength / nBlocks;
		const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
		const alignUnit = (blockElems * 32) / gcd(blockElems, 32);            // lcm(blockElems, 32)
		const budgetElems = Math.floor((this.maxStorageBufferBindingSize * 0.9) / 4); // f32 bytes → elems
		let chunkElems = chunkOverride ?? budgetElems;
		chunkElems = Math.max(alignUnit, Math.floor(chunkElems / alignUnit) * alignUnit);

		for (let e0 = 0; e0 < nElems; e0 += chunkElems) {
			const ce = Math.min(chunkElems, nElems - e0);
			// .slice (copy) — a subarray's byteOffset may not be 4-aligned, which breaks the u32 view in
			// dequantBlockedGpu. The copy is small relative to the GPU work.
			const chunkBytes = data.slice((e0 / blockElems) * blockBytes, ((e0 + ce) / blockElems) * blockBytes);
			const f32 = this.dequantizeToGpu(type, chunkBytes, ce);
			try {
				if (dtype === 'q8') {
					const { codes, sc } = this.f32ToQ8Gpu(f32, ce);
					const codesB = await this.readBackBytes(codes, ce);
					const scB = await this.readBackBytes(sc, (ce / 32) * 2);
					codes.destroy?.(); sc.destroy?.();
					out.set(codesB, e0);
					out.set(scB, nElems + (e0 / 32) * 2);
				} else {
					const { nib, sc, mn } = this.f32ToQ4Gpu(f32, ce);
					const nibB = await this.readBackBytes(nib, ce / 2);
					const scB = await this.readBackBytes(sc, (ce / 32) * 2);
					const mnB = await this.readBackBytes(mn, (ce / 32) * 2);
					nib.destroy?.(); sc.destroy?.(); mn.destroy?.();
					out.set(nibB, e0 / 2);
					out.set(scB, nElems / 2 + (e0 / 32) * 2);
					out.set(mnB, nElems / 2 + groups * 2 + (e0 / 32) * 2);
				}
			} finally {
				f32.destroy?.();
			}
		}
		return out;
	}

	// Cached compute pipeline for a shader (created lazily, reused across every dispatch).
	private pipeline(name: string): GPUAny {
		let p = this.pipelines[name];
		if (!p) {
			// Variantes générées (GEMV tuilés par m) : compilées au premier usage, pas à l'init.
			if (!this.modules[name]) { const code = generatedShader(name); if (code) this.modules[name] = this.device.createShaderModule({ code }); }
			p = this.device.createComputePipeline({ layout: 'auto', compute: { module: this.modules[name], entryPoint: 'main' } });
			this.pipelines[name] = p;
		}
		return p;
	}

	// WebGPU caps each dispatch dimension at maxComputeWorkgroupsPerDimension (65535 on virtually
	// every device, and not raisable). A 1-D kernel over N elements needs ceil(N/WG) workgroups; once
	// that exceeds 65535 (e.g. swiglu over seq×ffn for a prompt past ~860 tokens) the WHOLE submit is
	// rejected and the output buffers keep garbage → corrupted logits → token salad. grid1D spreads
	// the workgroups over a 2-D grid so no dimension overflows; the matching kernels rebuild the flat
	// index as (wid.y * num_workgroups.x + wid.x) * WG + lid.x.
	static readonly MAX_WG_DIM = MAX_WG_DIM;
	grid1D(count: number): [number, number, number] {
		const wg = Math.ceil(count / WG);
		if (wg <= WebGpuEngine.MAX_WG_DIM) return [wg, 1, 1];
		const x = WebGpuEngine.MAX_WG_DIM;
		return [x, Math.ceil(wg / x), 1];
	}

	// Records ONE compute pass into an existing command encoder — no submit, no readback. The
	// building block of the GPU-resident path: dozens of these chain into a single encoder so a
	// whole forward pass is one queue submit (vs. the per-op submit+mapAsync the readback path pays).
	recordPass(enc: GPUAny, name: string, buffers: GPUAny[], workgroups: [number, number, number]): void {
		const pipeline = this.pipeline(name);
		const bind = this.bgCacheOk ? this.cachedBindGroup(name, pipeline, buffers) : this.device.createBindGroup({
			layout: pipeline.getBindGroupLayout(0),
			entries: buffers.map((buffer, i) => ({ binding: i, resource: { buffer } }))
		});
		// Le SEUL point d'accroche du profileur : toutes les passes du chemin résident passent ici, et
		// `name` est déjà le nom du kernel. `?.` quand c'est éteint — cf. ./gpuProfile.ts.
		const ts = this.profiler?.slot(name);
		if (this.onePassOk && !ts) {
			const pass = this.passOf(enc);
			pass.setPipeline(pipeline);
			pass.setBindGroup(0, bind);
			pass.dispatchWorkgroups(...workgroups);
			return;
		}
		const pass = enc.beginComputePass(ts ? { timestampWrites: ts } : undefined);
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, bind);
		pass.dispatchWorkgroups(...workgroups);
		pass.end();
	}

	// Bind group d'une passe, mis en cache par (kernel, identité des tampons). Un tampon détruit puis
	// recréé est un NOUVEL objet, donc une nouvelle clé : une entrée périmée n'est jamais resservie,
	// elle attend le vidage (plafond, ou resetKvGpu qui détruit le pool). La disposition (layout 0)
	// est mise en cache par pipeline : getBindGroupLayout est un appel natif à chaque passe.
	private bgLayouts = new Map<string, GPUAny>();
	private bgCache = new Map<string, GPUAny>();
	private bufIds = new WeakMap<object, number>();
	private nextBufId = 1;
	private cachedBindGroup(name: string, pipeline: GPUAny, buffers: GPUAny[]): GPUAny {
		let key = name;
		for (const b of buffers) {
			let id = this.bufIds.get(b);
			if (id === undefined) { id = this.nextBufId++; this.bufIds.set(b, id); }
			key += ',' + id;
		}
		let bind = this.bgCache.get(key);
		if (bind) return bind;
		let layout = this.bgLayouts.get(name);
		if (!layout) { layout = pipeline.getBindGroupLayout(0); this.bgLayouts.set(name, layout); }
		bind = this.device.createBindGroup({ layout, entries: buffers.map((buffer, i) => ({ binding: i, resource: { buffer } })) });
		if (this.bgCache.size >= 8192) this.bgCache.clear();
		this.bgCache.set(key, bind);
		return bind;
	}
	clearBindGroupCache(): void { this.bgCache.clear(); }

	// Encodeur d'un forward de décodage : fractionnable (chunkSubmitOk) ou natif. Les boucles de
	// couches appellent flushAt après chaque couche ; c'est un no-op sur un encodeur natif.
	encoder(): GPUAny { return this.chunkSubmitOk ? new SplitEncoder(this.device) : this.device.createCommandEncoder(); }
	// Soumission anticipée après 1, 2, 4, 8, 16, 32… couches (jamais après la dernière : la tête et la
	// relecture suivent dans la soumission finale). Des morceaux qui doublent : le premier, seul à
	// rester à découvert, est court (une couche), et le GPU — plus lent que l'enregistrement — n'est
	// jamais affamé ensuite.
	flushAt(enc: GPUAny, layer: number, nLayers: number): void {
		if (!(enc instanceof SplitEncoder)) return;
		const n = layer + 1;
		if (n >= nLayers || (n & (n - 1)) !== 0) return;
		enc.submitPart();
	}

	// La passe de calcul OUVERTE d'un encodeur (onePassOk). Au premier usage, l'encodeur est enveloppé :
	// toute commande hors passe (copies, clear, nouvelle passe, requêtes, finish) ferme d'abord la passe
	// ouverte, ce qui garde l'ordre d'enregistrement exact sans toucher aux appelants.
	private openPass = new WeakMap<object, GPUAny>();
	private passOf(enc: GPUAny): GPUAny {
		let pass = this.openPass.get(enc);
		if (pass) return pass;
		if (!enc.__brimPassWrapped) {
			enc.__brimPassWrapped = true;
			const close = () => { const p = this.openPass.get(enc); if (p) { this.openPass.delete(enc); p.end(); } };
			for (const m of ['copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'beginComputePass', 'beginRenderPass', 'resolveQuerySet', 'writeTimestamp', 'insertDebugMarker', 'pushDebugGroup', 'popDebugGroup', 'finish']) {
				const orig = enc[m];
				if (typeof orig !== 'function') continue;
				enc[m] = (...a: GPUAny[]) => { close(); return orig.apply(enc, a); };
			}
		}
		pass = enc.beginComputePass();
		this.openPass.set(enc, pass);
		return pass;
	}

	// Records + submits a compute pass (no readback). Used both by `run` (which then reads
	// back) and by the GPU-persistent dequant (which keeps the output buffer on the GPU).
	// Public (sans `private`) : selfValidate.ts l'appelle.
	dispatch(name: string, buffers: GPUAny[], workgroups: [number, number, number]): void {
		const enc = this.device.createCommandEncoder();
		this.recordPass(enc, name, buffers, workgroups);
		this.device.queue.submit([enc.finish()]);
	}

	async run(
		name: string,
		buffers: GPUAny[],
		workgroups: [number, number, number],
		outBuffer: GPUAny,
		outBytes: number
	): Promise<Float32Array> {
		this.dispatch(name, buffers, workgroups);
		return this.readBack(outBuffer, outBytes);
	}

	// True if `w` is a Float32Array (needs uploading) vs an already-on-GPU buffer to reuse.
	isF32(w: Float32Array | GPUAny): w is Float32Array {
		return w instanceof Float32Array;
	}

	// Pick the matmul_t variant AND its grid. Poids f16 (chemin BRIK/desktop) : au prefill (m ≥ 16) le
	// GEMM tuilé en mémoire partagée et bloqué en registres — tuiles de sortie 32 lignes × 64 colonnes,
	// chaque poids lu une fois pour 32 lignes de tokens ; sinon (décodage m = 1, ou gate/kill-switch) le
	// kernel f16 vectorisé une-ligne-par-thread. Le tuilé lit les poids par paires (un mot u32 = 2 f16),
	// d'où k % 4 == 0 (toujours vrai sur ce chemin — BRIK le garantit, comme pour matmul_t_f16w).
	// Poids f32 : kernel vec4 quand k%4==0 (128-bit loads), repli scalaire sinon.
	matmulTPlan(m: number, k: number, n: number, wF16: boolean): { shader: string; grid: [number, number, number] } {
		if (wF16 && this.hasF16) {
			if (this.f16SharedOk && m >= 32 && k % 4 === 0) {
				return { shader: 'matmul_t_f16w_shared', grid: [Math.ceil(n / 64), Math.ceil(m / 32), 1] };
			}
			return { shader: 'matmul_t_f16w', grid: [Math.ceil(m / 8), Math.ceil(n / 8), 1] };
		}
		return { shader: k % 4 === 0 ? 'matmul_t_vec4' : 'matmul_t', grid: [Math.ceil(m / 8), Math.ceil(n / 8), 1] };
	}

	// Number of weights per quant block, by GGML type. F32/F16 are "1 per block".
	static BLOCK_ELEMS: Record<string, number> = {
		Q4_K: 256, Q5_K: 256, Q6_K: 256, Q8_0: 32, Q5_0: 32, Q4_0: 32, Q3_K: 256, Q4_1: 32, PQ2_0: 128, F32: 1, F16: 1
	};
	static DEQUANT_SHADER: Record<string, string> = {
		Q4_K: 'dequant_q4k', Q8_0: 'dequant_q8_0', Q5_0: 'dequant_q5_0', Q6_K: 'dequant_q6k',
		Q4_0: 'dequant_q4_0', Q5_K: 'dequant_q5k', Q3_K: 'dequant_q3k', Q4_1: 'dequant_q4_1', PQ2_0: 'dequant_pq2_0'
	};

	// ── GPU-resident decode path ──────────────────────────────────────────────
	// The readback methods (engine/readback.ts) read every intermediate back to the CPU between kernels (one mapAsync
	// per op). For real inference that is ~13 GPU↔CPU round-trips per layer × N layers per
	// token — latency-bound, and the true bottleneck. The path below keeps every activation in
	// GPU buffers, records the entire token forward (all layers + final norm) into ONE command
	// encoder, submits ONCE, and reads back ONLY the last token's hidden state.

	static readonly STORAGE_USAGE = 0x80 | 0x4 | 0x8; // STORAGE | COPY_DST | COPY_SRC

	// Scratch-buffer pool: per-token forwards allocate ~hundreds of storage buffers and free them
	// right after; recreating them every token is pure overhead. Pool them by byte size and reuse
	// across tokens. Safe because buffers only return to the pool AFTER the submit's readback
	// completes (GPU is done with them). `poolSize` records each buffer's size for release.
	bufferPool = new Map<number, GPUAny[]>();
	private poolSize = new WeakMap<object, number>();

	// A GPU storage buffer of `byteLength` — reused from the pool if one is free, else created.
	storage(byteLength: number): GPUAny {
		const free = this.bufferPool.get(byteLength);
		if (free && free.length) { const b = free.pop(); this.pooled.delete(b); return b; }
		const b = this.device.createBuffer({ size: byteLength, usage: WebGpuEngine.STORAGE_USAGE });
		this.poolSize.set(b, byteLength);
		return b;
	}

	// Return transient buffers: pooled scratch (from storage()) goes back to the pool for reuse;
	// anything else (uniforms, etc.) is destroyed. The `pooled` guard makes a double-release a no-op
	// instead of silent aliasing (the same buffer twice in the pool → handed out to two users) —
	// releaseGpu() is public now, a buggy call site must not corrupt the pool.
	private pooled = new WeakSet<object>();
	release(buffers: GPUAny[]): void {
		// À L'ENVERS : le pool est une pile, rendre le dernier alloué en premier fait ressortir les
		// tampons dans l'ordre de leur allocation au forward suivant — mêmes tampons pour les mêmes
		// passes à chaque jeton, d'où les bind groups en cache (bgCacheOk).
		for (let i = buffers.length - 1; i >= 0; i--) {
			const b = buffers[i];
			if (!b) continue;
			const sz = this.poolSize.get(b);
			if (sz !== undefined) {
				if (this.pooled.has(b)) continue; // already in the pool — double release
				this.pooled.add(b);
				let list = this.bufferPool.get(sz);
				if (!list) { list = []; this.bufferPool.set(sz, list); }
				list.push(b);
				continue;
			}
			const usz = this.uniformSize.get(b);
			if (usz !== undefined) {
				if (this.pooled.has(b)) continue;
				this.pooled.add(b);
				let list = this.uniformPool.get(usz);
				if (!list) { list = []; this.uniformPool.set(usz, list); }
				list.push(b);
				continue;
			}
			b.destroy?.();
		}
	}

	// Recyclage EN COURS D'ENREGISTREMENT : rend au pool les tampons de STOCKAGE de `buffers` (les
	// uniformes et le reste sont ignorés, ils partent avec `trash` à la fin). Sûr parce que les passes
	// d'un encodeur s'exécutent dans l'ordre : une passe enregistrée plus tard qui réécrit le tampon
	// passe après ses lecteurs. JAMAIS pour un tampon rempli par queue.writeBuffer pendant
	// l'enregistrement (l'écriture se fait AVANT la soumission, donc avant ses lecteurs) ni pour un
	// uniforme (même raison). Sans ça, un prefill de 256 tokens gardait les intermédiaires de TOUTES
	// les couches jusqu'à la soumission (~2 Go sur Gemma 4 E4B), que le pool conservait ensuite.
	recycleStorage(buffers: GPUAny[]): void {
		this.release(buffers.filter((b) => b && this.poolSize.has(b)));
	}

	// Upload a weight into a PERSISTENT f32 storage buffer (GPU-resident norms/biases). Accepts an
	// f32 CPU array, or raw f16 bytes ({f16, n}) converted on the GPU — no JS conversion loop.
	uploadGpu(data: Float32Array | F16Bytes): GPUAny {
		if (data instanceof Float32Array) return this.buf(data, WebGpuEngine.STORAGE_USAGE);
		return this.f16ToF32Gpu(data.f16, data.n);
	}

	// A small uniform buffer holding the given u32 values, then optional f32 tail value(s) written
	// consecutively from `offset` (one or several — e.g. attention's scale + softcap).
	// Uniform buffers are POOLED by size (release() returns them instead of destroying): the decode
	// loop and the resident diffusion path record dozens of ops per submit, and a createBuffer per
	// op-uniform per token/block was pure allocator churn. writeBuffer is queue-ordered, so reusing
	// a returned uniform for the next submit is safe.
	private uniformPool = new Map<number, GPUAny[]>();
	private uniformSize = new WeakMap<object, number>();
	uniformOf(size: number): GPUAny {
		const G = globalThis as any;
		const free = this.uniformPool.get(size);
		if (free && free.length) { const b = free.pop(); this.pooled.delete(b); return b; }
		const b = this.device.createBuffer({ size, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.uniformSize.set(b, size);
		return b;
	}
	uniform(u32: number[], floatTail?: { offset: number; value: number | number[] }): GPUAny {
		const b = this.uniformOf(32);
		if (!floatTail) { this.device.queue.writeBuffer(b, 0, new Uint32Array(u32)); return b; }
		// UNE écriture (entiers puis flottants dans le même tableau, les flottants l'emportent en cas de
		// recouvrement, comme l'ordre des deux écritures d'avant) : chaque writeBuffer est un appel natif.
		const vals = Array.isArray(floatTail.value) ? floatTail.value : [floatTail.value];
		const words = Math.max(u32.length, floatTail.offset / 4 + vals.length);
		const raw = new Uint32Array(words);
		raw.set(u32);
		new Float32Array(raw.buffer, floatTail.offset, vals.length).set(vals);
		this.device.queue.writeBuffer(b, 0, raw);
		return b;
	}

	// Uniform des 4 kernels d'attention CAUSALE (struct AP) : 6 u32, 2 f32 (scale, softcap), puis
	// `window` en u32 — 36 o arrondis à 48 par la règle d'alignement WGSL des structs uniformes.
	attnUniform(nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale: number, softcap: number, window: number): GPUAny {
		const b = this.uniformOf(48);
		this.device.queue.writeBuffer(b, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen]));
		this.device.queue.writeBuffer(b, 24, new Float32Array([scale, softcap]));
		this.device.queue.writeBuffer(b, 32, new Uint32Array([window]));
		return b;
	}

	// Tiled 3×3 conv health (set by validateDiffusion): false → recConv2dDirect always uses the
	// per-element kernel. Never blocks anything — pure perf downgrade on failure.
	convTiledOk = true;
	// Même gate pour la version QUANTIFIÉE du conv tuilé (q8/q4). Séparé de convTiledOk : les deux
	// kernels ont des chemins de déquantification distincts, un GPU peut rater l'un sans l'autre, et
	// on veut pouvoir couper le nouveau sans perdre le tuilé f32 déjà éprouvé. Kill-switch ?convtq=0.
	convTiledQOk = true;
	// Convolution q8 en GEMM IMPLICITE (conv2d_igemm_q8, structure du GEMM v2) : prend toutes les formes
	// dont k = Cin·kh·kw est multiple de 4 (3×3, stride 2, 1×1). Gate posé par selfValidate, ou forcé
	// par ?convgemm=0 → kernels tuilés par forme ci-dessous, inchangés.
	convGemmOk = true;

	// Read a GPU f32 buffer back to the CPU (public readback for GPU-resident pipelines).
	readGpu(buf: GPUAny, nElems: number): Promise<Float32Array> { return this.readBack(buf, nElems * 4); }
	// Shrink the scratch pool down to ~keepBytes (largest buffers dropped first). The pool grows to
	// the biggest forward ever run (e.g. a 512² generation leaves hundreds of MB of scratch resident
	// forever) — call this after a heavy one-shot workload to give the memory back.
	trimPool(keepBytes = 64 << 20): void {
		const sizes = [...this.bufferPool.keys()].sort((a, b) => b - a); // biggest first
		let kept = 0;
		for (const list of this.bufferPool.values()) for (const b of list) kept += this.poolSize.get(b) ?? 0;
		for (const size of sizes) {
			const list = this.bufferPool.get(size)!;
			while (list.length && kept > keepBytes) {
				const b = list.pop();
				this.pooled.delete(b);
				this.poolSize.delete(b);
				b.destroy?.();
				kept -= size;
			}
		}
	}
	// Return kept buffers (from finishKeep) to the pool / destroy them.
	releaseGpu(bufs: GPUAny[]): void { this.release(bufs); }
	// Drain the GPU queue (thermal pacing / backpressure between resident blocks).
	waitGpu(): Promise<void> { return this.device.queue.onSubmittedWorkDone(); }
	// File vidée PUIS un tour de boucle d'événements. Dawn natif (CLI) ne libère la mémoire des buffers
	// détruits qu'à ses « ticks », qui n'arrivent que si le JS rend la main : un chargement qui enchaîne
	// les couches sans céder empilait tous les intermédiaires. Mesuré sur Gemma 4 E4B (footprint) :
	// 7,6 Go à la fin du chargement, 4,5 Go une seconde plus tard sans rien faire d'autre.
	async settleGpu(): Promise<void> {
		this.device.queue.submit([]);
		await this.device.queue.onSubmittedWorkDone();
		await new Promise((r) => setTimeout(r, 0));
	}
	// Banc d'UN GEMM, KERNEL ISOLÉ : activations déjà résidentes, `iters` passes enchaînées dans UN
	// SEUL encodeur, une seule attente de file — ni upload ni readback par tir. C'est le régime exact
	// du prefill résident, et c'est la seule mesure stable : chronométrer matmulT() facturait à chaque
	// tir un upload de A (plusieurs Mo) et un readback, de quoi INVERSER l'A/B. `w` est soit un buffer
	// f16 (avec wF16), soit un triple q4 {nib,sc,mn} / une paire q8 {codes,sc} — recMM dispatche comme
	// en production. `shared` choisit le chemin (tuilé ou repli) sans laisser le gate modifié.
	// Banc uniquement (hooks dev __gemmBench / __qgemmBench).
	async benchMatmul(a: Float32Array, w: GPUAny, m: number, k: number, n: number, opts: { iters?: number; shared?: boolean; shared2?: boolean; wF16?: boolean } = {}): Promise<number> {
		const { iters = 10, shared = true, shared2 = true, wF16 = false } = opts;
		const prevF16 = this.f16SharedOk, prevQ = this.qSharedOk, prevQ2 = this.qShared2Ok;
		this.f16SharedOk = shared; this.qSharedOk = shared; this.qShared2Ok = shared && shared2;
		const aBuf = this.uploadGpu(a);
		const trash: GPUAny[] = [];
		const warm = this.device.createCommandEncoder();
		this.recMM(warm, trash, aBuf, w, m, k, n, wF16); // compile le pipeline
		this.device.queue.submit([warm.finish()]);
		await this.device.queue.onSubmittedWorkDone();
		const enc = this.device.createCommandEncoder();
		for (let i = 0; i < iters; i++) this.recMM(enc, trash, aBuf, w, m, k, n, wF16);
		const t0 = performance.now();
		this.device.queue.submit([enc.finish()]);
		await this.device.queue.onSubmittedWorkDone();
		const ms = (performance.now() - t0) / iters;
		this.release(trash);
		aBuf.destroy?.();
		this.f16SharedOk = prevF16; this.qSharedOk = prevQ; this.qShared2Ok = prevQ2;
		return ms;
	}
	// Full teardown: destroys the GPUDevice, which invalidates EVERY buffer/pipeline of this engine
	// at once (the image pipeline holds ~1 GB of resident weights — dropping JS references alone
	// leaves that VRAM to the GC's mercy). The engine is unusable afterwards.
	destroy(): void {
		// Avant le device : les jeux de requêtes et leurs buffers lui appartiennent.
		try { this.profiler?.destroy(); } catch { /* déjà libéré */ }
		this.profiler = null;
		try { this.device?.destroy?.(); } catch { /* already lost */ }
		this.bufferPool.clear();
		this.uniformPool.clear();
	}

	// Self-test the GPU-resident foundation: a recorded conv→group_norm→silu chain (ONE submit, ONE
	// readback) must equal the per-op readback path. Returns null on success or the failing stage.
	async validateResidentOps(): Promise<string | null> {
		const G = globalThis as any;
		const rand = (n: number) => Float32Array.from({ length: n }, () => (Math.random() * 2 - 1) * 0.5);
		const closeRel = (x: Float32Array, y: Float32Array, tol = 5e-3) => x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) <= tol * (1 + Math.abs(y[i])));
		const Cin = 4, H = 4, W = 4, Cout = 4, groups = 2, eps = 1e-5, n = Cout * H * W;
		const x = rand(Cin * H * W), w = rand(Cout * Cin * 9), bias = rand(Cout), g = rand(Cout), b = rand(Cout);
		// per-op reference (readback between each)
		const ref = await this.silu(await this.groupNorm(await this.conv2dDirect(x, w, bias, Cin, H, W, Cout, 3, 3, 1, 1), g, b, Cout, H * W, groups, eps));
		// recorded: one encoder, one submit, one readback
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const xb = this.uploadGpu(x), wb = this.uploadGpu(w), biasb = this.uploadGpu(bias), gb = this.uploadGpu(g), bb = this.uploadGpu(b);
		trash.push(xb, wb, biasb, gb, bb);
		let h = this.recConv2dDirect(enc, trash, xb, wb, biasb, Cin, H, W, Cout, 3, 3, 1, 1);
		h = this.recGroupNorm(enc, trash, h, gb, bb, Cout, H * W, groups, eps);
		h = this.recUnary(enc, trash, 'silu', h, n);
		const read = this.device.createBuffer({ size: n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(h, 0, read, 0, n * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const got = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		this.release(trash);
		return closeRel(got, ref) ? null : 'resident_ops';
	}
	// Poids K-quant natifs : blocs GGUF Q4_K / Q6_K envoyés TELS QUELS (lignes contiguës, k % 256 == 0).
	// Handle { kq, buf } reconnu par recMM. ~4,5 et ~6,6 bits par poids au lieu de 8,5 en int8.
	// Compteur de mémoire GPU : octets VIVANTS (créés, pas encore détruits) et pic, pour TOUT tampon de
	// ce device — poids, cache KV, pools, tampons de travail. WebGPU n'expose pas la VRAM, et l'empreinte
	// du processus GPU de Chrome cumule d'un rechargement à l'autre (ROADMAP § 26) : c'est l'instrument
	// qui permet d'annoncer une mémoire mesurée. ⚠️ Logique, pas physique : Dawn peut rendre la mémoire
	// en différé après destroy() (§ 18), et un tampon jamais détruit compte jusqu'à sa collecte.
	readonly gpuMem = { live: 0, peak: 0, buffers: 0, instrumented: false };
	private instrumentMemory(): void {
		const dev = this.device, m = this.gpuMem;
		try {
			const create = dev.createBuffer.bind(dev);
			dev.createBuffer = (desc: { size: number }) => {
				const b = create(desc);
				const size = Number(desc?.size) || 0;
				m.live += size; m.buffers++;
				if (m.live > m.peak) m.peak = m.live;
				try {
					const destroy = b.destroy.bind(b);
					let freed = false;
					b.destroy = () => { if (!freed) { freed = true; m.live -= size; m.buffers--; } return destroy(); };
				} catch { /* objet non extensible : la création reste comptée, pas la libération */ }
				return b;
			};
			m.instrumented = true;
		} catch { /* device non modifiable (implémentation native) : compteur inactif, dit par `instrumented` */ }
	}
	resetGpuMemPeak(): void { this.gpuMem.peak = this.gpuMem.live; }

	// UN jeu de tampons de travail pour toutes les conversions K-quant → int8 d'un enregistrement :
	// les passes d'un encodeur s'exécutent dans l'ordre, donc le GEMM qui lit la conversion N est
	// terminé avant que la conversion N+1 n'écrive. Allouer par matrice aurait gardé TOUS les
	// intermédiaires jusqu'à la soumission (42 couches × 7 matrices, jusqu'à 105 Mo de f32 chacune).
	// Un tampon trop petit n'est pas détruit tout de suite (des passes enregistrées le lisent) : il
	// part dans `trash`, que release() détruit après la soumission.
	kqScratch: { f32: GPUAny; codes: GPUAny; sc: GPUAny; cap: number } | null = null;

	// NB : recMM, recRmsnorm, recRope*, recAttention, recBinary, recScale, storage, uniform,
	// recordPass, release, grid1D et readBack sont PUBLICS : les modèles à graphe propre
	// (gemma4Model.ts) composent leur forward avec ces briques au lieu de grossir recordLayerKV.
	// Qwen 3.5 (qwen35Model.ts) : conv causale k=4 + SiLU sur T tokens, état [3, C] mis à jour en place.
	// `snap` + `snapT` : instantané de l'état après le token snapT (décodage spéculatif) ; sans
	// instantané, snapT = 0xFFFFFFFF et `snap` est un tampon factice (la liaison est obligatoire).
	dummySnap: GPUAny = null;

	// ── Persistent per-layer KV cache (GPU) for the resident path ───────────────
	// When kvQuant is true the cache is int8 (k/v) + per-(row,head) f32 scales (kScale/vScale) —
	// ÷~4 the VRAM of f32 → ~4× more context fits. Else f32 (no scales). Switching mode resets it.
	kvGpu = new Map<number, KvEntry>();
	// GPU top-k sampling health (set by selfValidate at load): false → the chat loop uses the CPU
	// full-vocab sampling fallback instead of decodeTopKQ8. Never blocks a model from loading.
	topKOk = true;

	kvSession = '';
	// Off by default (f32 KV, unchanged behaviour). Opt-in via setKvQuant → int8 KV, ÷~4 VRAM,
	// ~4× more context, near-f16 quality. Gated by the q8-KV selfValidate check below.
	kvQuant = false;

	// ── APPELS PAR LOTS : plusieurs séquences décodées dans la MÊME passe ─────────────────────────
	// Chaque séquence a son propre cache KV (un « contexte ») ; le préremplissage d'une séquence
	// réutilise le chemin habituel après useKvContext(id). Le décodage groupé fait ensuite UNE passe
	// pour B séquences : matmuls, normes, FFN et tête sur B lignes (GEMV multi-lignes : les poids sont
	// lus une fois), RoPE et attention séquence par séquence (position et cache propres à chacune).
	kvStore = new Map<string, Map<number, KvEntry>>();
	kvCtxId = '';

	// ── LFM2 (hybride conv+attention) 100 % RÉSIDENT ────────────────────────────
	// Même recette que le décodage transformer (rec* chaînés, une soumission, un readback), mais graphe
	// HYBRIDE et état conv persistant. On enregistre les T tokens (prefill ou décodage) dans UN encoder :
	// l'état conv et le cache K/V (f32) sont mis à jour in-place, l'ordre des passes garantit que le token
	// t+1 voit l'état du token t. État keyé par sessionId (reset si change ou pastLen 0), comme kvGpu.
	lfm2KvGpu = new Map<number, { k: GPUAny; v: GPUAny; cap: number }>();
	lfm2ConvGpu = new Map<number, GPUAny>();
	lfm2Session = '';

	// ── RWKV-7 (récurrent pur) 100 % RÉSIDENT ────────────────────────────────────
	// Même recette que LFM2 : les T tokens d'un appel sont enregistrés dans UN encoder (une soumission,
	// un readback pour le dernier token). L'état PAR COUCHE (S = NH·H·H de la récurrence WKV,
	// tm/cm = D des token-shifts) vit sur le GPU, mis à jour in-place — l'ordre des passes garantit
	// que le token t+1 voit l'état du token t. vFirst (résidu de valeur, posé couche 0, lu ensuite)
	// est un buffer partagé réécrit à chaque token. Keyé par sessionId comme lfm2. Pas de régime
	// batché : la récurrence est séquentielle par nature (le chunk-scan parallèle est le chantier
	// suivant du moteur v2) — l'appelant borne T par tranche pour garder l'encodeur raisonnable.
	rwkvStateGpu = new Map<number, { S: GPUAny; tm: GPUAny; cm: GPUAny }>();
	rwkvVFirst: GPUAny = null;
	rwkvSession = '';

	/// Runs each kernel on random inputs and checks it against a CPU reference.
	/// Returns true only if ALL kernels match — the gate for `can_compute`. Corps : selfValidate.ts.
	async selfValidate(): Promise<boolean> { return Validation.selfValidate(this); }
	// Tests de famille reportés par selfValidate (MoE, PQ2_0 + Hadamard) : à attendre avant de lire
	// leurs gates. Sans effet si la famille a déjà été testée, ou si selfValidate ne l'a pas reportée.
	familyPending: Partial<Record<'moe' | 'pq2', () => Promise<void>>> = {};
	async ensureFamily(f: 'moe' | 'pq2'): Promise<void> { await this.familyPending[f]?.(); }
	// Ce que demande un manifeste : ses tenseurs PQ2_0 (et la rotation de Hadamard, testée avec), ses experts.
	async ensureFamiliesFor(tensors: Record<string, { type: string }>, opts: { moe?: boolean; hadamard?: boolean } = {}): Promise<void> {
		if (opts.moe) await this.ensureFamily('moe');
		if (opts.hadamard || Object.values(tensors).some((t) => t.type === 'PQ2_0')) await this.ensureFamily('pq2');
	}
	// Gates NON bloquants des chemins vidéo résident et diffusion, appelés par selfValidate.
	async validateVideoResident(): Promise<string | null> { return Validation.validateVideoResident(this); }
	async validateDiffusion(): Promise<string | null> { return Validation.validateDiffusion(this); }
}

// Les familles de méthodes vivent dans engine/*.ts (fonctions à `this: WebGpuEngine`) et sont posées
// ici sur le prototype : fusion classe + interface, motif « mixins » du manuel TypeScript. Les appels
// `this.x(…)` / `eng.x(…)` sont inchangés. Les membres qu'elles lisent ne sont donc pas `private`.
// La fusion est sûre ici : l'interface est `typeof` des modules et la boucle pose exactement leurs exports.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- même raison
export interface WebGpuEngine extends ReadbackMethods, WeightsMethods, GraphRecMethods, DecodeMethods, RecurrentMethods, MediaMethods {}
type ReadbackMethods = typeof ReadbackOps;
type WeightsMethods = typeof WeightsOps;
type GraphRecMethods = typeof GraphRecOps;
type DecodeMethods = typeof DecodeOps;
type RecurrentMethods = typeof RecurrentOps;
type MediaMethods = typeof MediaOps;
for (const family of [ReadbackOps, WeightsOps, GraphRecOps, DecodeOps, RecurrentOps, MediaOps]) {
	for (const [name, fn] of Object.entries(family)) {
		Object.defineProperty(WebGpuEngine.prototype, name, { value: fn, writable: true, configurable: true });
	}
}
