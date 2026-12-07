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

import { dequantizeQ4, unpackQ4 } from '../brik/q4web';
import { dequantizeQ8, unpackQ8 } from '../brik/q8web';
import { dequantizeQ3, unpackQ3 } from '../brik/q3web';
import { SHADERS, MATMUL_T_F16W } from "./shaders";
import { GpuProfiler } from "./gpuProfile";
import { urlFlag } from "./urlFlags";
import { f16ToF32, f32ToF16, dequantQ3KCpu, dequantQ4_1Cpu } from './cpuRef';
// Ré-exportées : graphModel, gemma4Model et qwen35Model les importent depuis ./kernels.
import { dequantQ4KCpu, dequantQ6KCpu, fwhtInPlace, hadamardRowsCpu, hadamardInverseRowCpu, bf16ToF32, dequantPQ2_0Cpu } from './cpuRef';
export { dequantQ4KCpu, dequantQ6KCpu, fwhtInPlace, hadamardRowsCpu, hadamardInverseRowCpu, bf16ToF32, dequantPQ2_0Cpu };
import { WG, MAX_WG_DIM } from './limits';
import * as Validation from './selfValidate';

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
interface KvEntry { k: GPUAny; v: GPUAny; cap: number; kScale?: GPUAny; vScale?: GPUAny; }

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
	private static readonly MAX_WG_DIM = MAX_WG_DIM;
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
		const bind = this.device.createBindGroup({
			layout: pipeline.getBindGroupLayout(0),
			entries: buffers.map((buffer, i) => ({ binding: i, resource: { buffer } }))
		});
		// Le SEUL point d'accroche du profileur : toutes les passes du chemin résident passent ici, et
		// `name` est déjà le nom du kernel. `?.` quand c'est éteint — cf. ./gpuProfile.ts.
		const ts = this.profiler?.slot(name);
		const pass = enc.beginComputePass(ts ? { timestampWrites: ts } : undefined);
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, bind);
		pass.dispatchWorkgroups(...workgroups);
		pass.end();
	}

	// Records + submits a compute pass (no readback). Used both by `run` (which then reads
	// back) and by the GPU-persistent dequant (which keeps the output buffer on the GPU).
	// Public (sans `private`) : selfValidate.ts l'appelle.
	dispatch(name: string, buffers: GPUAny[], workgroups: [number, number, number]): void {
		const enc = this.device.createCommandEncoder();
		this.recordPass(enc, name, buffers, workgroups);
		this.device.queue.submit([enc.finish()]);
	}

	private async run(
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
	private isF32(w: Float32Array | GPUAny): w is Float32Array {
		return w instanceof Float32Array;
	}

	// matmul/matmulT accept the weight either as a Float32Array (uploaded each call) OR as a
	// persistent GPUBuffer (uploaded ONCE, reused across tokens — the big decode-speed win).
	async matmul(a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const bufB = this.isF32(b) ? this.buf(b, ST) : b;
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul', [dims, this.buf(a, ST), bufB, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// y = a[m,k] · wᵀ where w is [n,k] (GGUF [out,in] layout). out is [m,n].
	async matmulT(a: Float32Array, w: Float32Array | GPUAny, m: number, k: number, n: number, wF16 = false): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const bufW = this.isF32(w) ? this.buf(w, ST) : w;
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		const plan = this.matmulTPlan(m, k, n, wF16);
		return this.run(plan.shader, [dims, this.buf(a, ST), bufW, out], plan.grid, out, m * n * 4);
	}

	// Pick the matmul_t variant AND its grid. Poids f16 (chemin BRIK/desktop) : au prefill (m ≥ 16) le
	// GEMM tuilé en mémoire partagée et bloqué en registres — tuiles de sortie 32 lignes × 64 colonnes,
	// chaque poids lu une fois pour 32 lignes de tokens ; sinon (décodage m = 1, ou gate/kill-switch) le
	// kernel f16 vectorisé une-ligne-par-thread. Le tuilé lit les poids par paires (un mot u32 = 2 f16),
	// d'où k % 4 == 0 (toujours vrai sur ce chemin — BRIK le garantit, comme pour matmul_t_f16w).
	// Poids f32 : kernel vec4 quand k%4==0 (128-bit loads), repli scalaire sinon.
	private matmulTPlan(m: number, k: number, n: number, wF16: boolean): { shader: string; grid: [number, number, number] } {
		if (wF16 && this.hasF16) {
			if (this.f16SharedOk && m >= 32 && k % 4 === 0) {
				return { shader: 'matmul_t_f16w_shared', grid: [Math.ceil(n / 64), Math.ceil(m / 32), 1] };
			}
			return { shader: 'matmul_t_f16w', grid: [Math.ceil(m / 8), Math.ceil(n / 8), 1] };
		}
		return { shader: k % 4 === 0 ? 'matmul_t_vec4' : 'matmul_t', grid: [Math.ceil(m / 8), Math.ceil(n / 8), 1] };
	}

	async rmsnorm(x: Float32Array, w: Float32Array, rows: number, dim: number, eps = 1e-5, onePlus = false): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
		this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
		this.device.queue.writeBuffer(p, 12, new Uint32Array([onePlus ? 1 : 0]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('rmsnorm', [p, this.buf(x, ST), this.buf(w, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// Top-K avec readback, sur le kernel DEMANDÉ — pour selfValidate, qui compare les deux variantes
	// sur les mêmes logits. Rend le tampon brut [K ids u32 | K valeurs f32-bits], tel que le
	// sampling le consomme, pour que la comparaison porte sur les OCTETS et pas sur une relecture
	// interprétée (une permutation d'ex æquo doit sauter aux yeux).
	async topKReadback(logits: Float32Array, k: number, shader: 'top_k' | 'top_k_par'): Promise<Uint32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([logits.length, k]));
		const out = this.device.createBuffer({ size: k * 2 * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		const read = this.device.createBuffer({ size: k * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		const enc = this.device.createCommandEncoder();
		const lbuf = this.buf(logits, ST);
		this.recordPass(enc, shader, [p, lbuf, out], [1, 1, 1]);
		enc.copyBufferToBuffer(out, 0, read, 0, k * 2 * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); out.destroy?.(); p.destroy?.(); lbuf.destroy?.();
		return raw;
	}

	// RMSNorm parallèle par ligne avec readback — pour selfValidate (le chemin chaud passe par
	// recRmsnorm, qui enregistre la passe sans readback).
	// `shader` : 'rmsnorm_vec' (référence, réduction en mémoire partagée) ou 'rmsnorm_vec_subgroup'
	// — selfValidate compare les deux sur CE GPU, la taille de sous-groupe n'étant connue qu'à
	// l'exécution.
	async rmsnormVec(x: Float32Array, w: Float32Array, rows: number, dim: number, eps = 1e-5, onePlus = false, shader = 'rmsnorm_vec'): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
		this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
		this.device.queue.writeBuffer(p, 12, new Uint32Array([onePlus ? 1 : 0]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run(shader, [p, this.buf(x, ST), this.buf(w, ST), out], [rows, 1, 1], out, x.byteLength);
	}

	private async binary(name: string, a: Float32Array, b: Float32Array): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const out = this.device.createBuffer({ size: a.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run(name, [this.buf(a, ST), this.buf(b, ST), out], this.grid1D(a.length), out, a.byteLength);
	}
	swiglu(gate: Float32Array, up: Float32Array) { return this.binary('swiglu', gate, up); }
	geglu(gate: Float32Array, up: Float32Array) { return this.binary('geglu', gate, up); }
	add(a: Float32Array, b: Float32Array) { return this.binary('add', a, b); }

	// ── Image-generation primitives (diffusion). See docs/image-gen-feasibility.md. ──

	// o = silu(x), element-wise. (Diffusion ResBlocks; the LLM path uses fused swiglu/geglu instead.)
	async silu(x: Float32Array): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('silu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
	}

	// GroupNorm over one image x=[C,HW] with `groups` groups + per-channel affine (gamma,beta length C).
	async groupNorm(x: Float32Array, gamma: Float32Array, beta: Float32Array, C: number, HW: number, groups: number, eps = 1e-5, shader = 'group_norm'): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([C, HW, groups]));
		this.device.queue.writeBuffer(p, 12, new Float32Array([eps]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run(shader, [p, this.buf(x, ST), this.buf(gamma, ST), this.buf(beta, ST), out], [groups, 1, 1], out, x.byteLength);
	}

	// conv2d on ONE image (NCHW): input [Cin,H,W], weight [Cout,Cin,kh,kw] row-major, optional bias
	// [Cout]. Returns [Cout,OH,OW] flattened. Implemented as im2col (GPU) → GEMM (reuses matmul). f32
	// for now — quantif viendra avec le packaging BRIK image (jalon 6).
	async conv2d(input: Float32Array, weight: Float32Array, bias: Float32Array | null, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride = 1, pad = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const OH = Math.floor((H + 2 * pad - kh) / stride) + 1;
		const OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
		const K = Cin * kh * kw, np = OH * OW;
		// im2col needs a [K·np] f32 column buffer; at high resolution that exceeds the storage-binding
		// cap (e.g. 64ch·3×3 at 512² ≈ 600 MB). Fall back to the memory-safe direct conv there.
		if (K * np * 4 > this.maxStorageBufferBindingSize * 0.9) {
			return this.conv2dDirect(input, weight, bias, Cin, H, W, Cout, kh, kw, stride, pad);
		}
		const p = this.device.createBuffer({ size: 48, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, kh, kw, stride, pad, OH, OW]));
		const col = this.device.createBuffer({ size: K * np * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('im2col', [p, this.buf(input, ST), col], this.grid1D(K * np));
		// GEMM: weight[Cout,K] · col[K,np] → out[Cout,np]
		const out = await this.matmul(weight, col, Cout, K, np);
		col.destroy?.(); p.destroy?.();
		if (bias) for (let co = 0; co < Cout; co++) { const b = bias[co]; for (let i = 0; i < np; i++) out[co * np + i] += b; }
		return out;
	}

	// Direct conv2d (no im2col column buffer) — memory-safe at full resolution. Same result as conv2d.
	async conv2dDirect(input: Float32Array, weight: Float32Array, bias: Float32Array | null, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride = 1, pad = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const OH = Math.floor((H + 2 * pad - kh) / stride) + 1;
		const OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
		const n = Cout * OH * OW;
		const p = this.device.createBuffer({ size: 48, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
		const biasArr = bias ?? new Float32Array(Cout); // shader always reads bias[co]; zeros if none
		const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('conv2d_direct', [p, this.buf(input, ST), this.buf(weight, ST), this.buf(biasArr, ST), out], this.grid1D(n), out, n * 4);
	}

	// LayerNorm over [rows, dim] with affine gamma/beta (length dim). CLIP text encoder.
	async layernorm(x: Float32Array, gamma: Float32Array, beta: Float32Array, rows: number, dim: number, eps = 1e-5): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, dim]));
		this.device.queue.writeBuffer(p, 8, new Float32Array([eps]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('layernorm', [p, this.buf(x, ST), this.buf(gamma, ST), this.buf(beta, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// o = quick_gelu(x) = x·sigmoid(1.702x), element-wise. CLIP MLP activation.
	async quickGelu(x: Float32Array): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('quick_gelu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
	}

	// gelu (tanh-approx). OpenCLIP ViT-H text encoder activation.
	async gelu(x: Float32Array): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('gelu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
	}

	// o = relu(x), element-wise. (TAESD decoder activation.)
	async relu(x: Float32Array): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('relu', [this.buf(x, ST), out], this.grid1D(x.length), out, x.byteLength);
	}

	// Nearest-neighbour upsample of x=[C,H,W] by `scale` → [C, H·scale, W·scale].
	async upsampleNearest(x: Float32Array, C: number, H: number, W: number, scale = 2): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const OH = H * scale, OW = W * scale, n = C * OH * OW;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([C, H, W, scale]));
		const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('upsample_nearest', [p, this.buf(x, ST), out], this.grid1D(n), out, n * 4);
	}

	// Upscale 2× haute fidélité résidente sur GPU avec rehaussement de netteté adaptatif.
	async upscale2x(imgF32: Float32Array, C: number, H: number, W: number, sharpness = 0.5): Promise<Float32Array> {
		const outH = H * 2, outW = W * 2;
		const s = this.recordingSession();
		const inBuf = this.uploadGpu(imgF32);
		const outBuf = s.upscale2x(inBuf, C, H, W, sharpness);
		const res = await s.finish(outBuf, C * outH * outW);
		this.releaseGpu([inBuf]);
		return res;
	}

	// RoPE over x viewed as [rows, headDim], rows = seq * nHeads.
	async rope(x: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000, interleaved = false): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, pastLen]));
		this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
		return this.run('rope', [p, this.buf(x, ST), out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// RoPE à facteurs avec readback — pour le gate selfValidate ; le chemin résident passe par
	// recRopeFactors. ff = [headDim/2] diviseurs de fréquence (rope_freqs.weight).
	async ropeFactors(x: Float32Array, ff: Float32Array, rows: number, headDim: number, nHeads: number, pastLen = 0, base = 10000, interleaved = false): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, pastLen]));
		this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
		const ffB = this.device.createBuffer({ size: ff.byteLength, usage: ST });
		this.device.queue.writeBuffer(ffB, 0, ff);
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
		return this.run('rope_factors', [p, this.buf(x, ST), ffB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// M-RoPE (LLM Qwen2-VL) avec readback — pour le gate selfValidate ; le chemin résident passe
	// par recRopeMrope. `pos` = triplets u32 (t, h, w) par token.
	async ropeMrope(x: Float32Array, pos: Uint32Array, rows: number, headDim: number, nHeads: number, sections: number[], base = 10000): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, sections[0], sections[0] + sections[1]]));
		this.device.queue.writeBuffer(p, 20, new Float32Array([base]));
		const posB = this.device.createBuffer({ size: pos.byteLength, usage: ST });
		this.device.queue.writeBuffer(posB, 0, pos);
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('rope_mrope', [p, this.buf(x, ST), posB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// RoPE 2D (ViT Qwen2-VL) avec readback — pour les self-tests ; le chemin résident passe par la
	// session (`s.rope2d`). `pos` = paires u32 (h, w) par patch, x = [rows=nPatch·nHeads, headDim].
	async rope2d(x: Float32Array, pos: Uint32Array, rows: number, headDim: number, nHeads: number, base = 10000): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, headDim, nHeads, 0]));
		this.device.queue.writeBuffer(p, 16, new Float32Array([base]));
		const posB = this.device.createBuffer({ size: pos.byteLength, usage: ST });
		this.device.queue.writeBuffer(posB, 0, pos);
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('rope_2d', [p, this.buf(x, ST), posB, out], [Math.ceil(rows / WG), 1, 1], out, x.byteLength);
	}

	// Causal attention with KV cache + GQA. q: [nTokens,nHeads,headDim]; k,v:
	// [kvLen,nKvHeads,headDim], kvLen = pastLen + nTokens. Returns [nTokens,nHeads,headDim].
	async attention(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
	}

	// Variante « décodage » (un workgroup de 64 lanes par (token, tête), softmax en ligne) —
	// readback exposé pour selfValidate ; le chemin résident passe par recAttention.
	async attentionDecode(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_decode', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
	}

	// Variante « prefill » (un workgroup de 64 lanes par tuile de 4 requêtes, softmax en ligne, K/V
	// amortis sur les 4) — readback exposé pour selfValidate ; le chemin résident passe par
	// recAttention. Le dispatch est en ⌈nTokens/4⌉ tuiles : la dernière est partielle.
	async attentionPrefill(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_prefill', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil(nTokens / 4) * nHeads, 1, 1], out, outBytes);
	}

	// Non-causal full attention (UNet self/cross-attention). q:[nTokens,nHeads,headDim], k/v:[kvLen,
	// nKvHeads,headDim]; kvLen is independent of nTokens (cross-attn: kvLen = text length). Every query
	// attends to all kvLen keys. Default scale 1/√headDim.
	async attentionFull(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number, softcap = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, 0]));
		this.device.queue.writeBuffer(p, 24, new Float32Array([scale ?? 1 / Math.sqrt(headDim), softcap]));
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_full', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
	}

	// Variante « workgroup par (token, tête) » de attentionFull (softmax en ligne, une passe sur K) —
	// readback exposé pour le gate de validateDiffusion ; le chemin résident passe par recAttentionFull.
	async attentionFullWg(q: Float32Array, k: Float32Array, v: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number, softcap = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 32, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, 0]));
		this.device.queue.writeBuffer(p, 24, new Float32Array([scale ?? 1 / Math.sqrt(headDim), softcap]));
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_full_wg', [p, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
	}

	// Quantize K/V rows to the int8 layout and read back {codes, scales} — for tests / gating.
	async quantizeKvReadback(src: Float32Array, rows: number, nKvHeads: number, headDim: number): Promise<{ codes: Uint32Array; scales: Float32Array }> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.COPY_SRC;
		const kvDim = nKvHeads * headDim;
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, nKvHeads, headDim, 0]));
		const codes = this.device.createBuffer({ size: rows * kvDim, usage: ST });
		const scales = this.device.createBuffer({ size: rows * nKvHeads * 4, usage: ST });
		this.dispatch('quantize_kv', [p, this.buf(src, ST), codes, scales], this.grid1D(rows * nKvHeads));
		const codesF = await this.readBack(codes, rows * kvDim);   // bytes read as f32 view length
		const codesU32 = new Uint32Array(codesF.buffer, 0, (rows * kvDim) / 4);
		const scalesF = await this.readBack(scales, rows * nKvHeads * 4);
		codes.destroy?.(); scales.destroy?.();
		return { codes: codesU32, scales: scalesF };
	}

	// Attention over an int8 KV cache (codes + f32 scales), read back — for tests / gating.
	async attentionQ8Kv(q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [Math.ceil((nTokens * nHeads) / WG), 1, 1], out, outBytes);
	}

	// Variante « décodage » de attentionQ8Kv (workgroup par tête) — readback pour selfValidate.
	async attentionQ8KvDecode(q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_decode_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [nTokens * nHeads, 1, 1], out, outBytes);
	}

	// Variante « prefill » de attentionQ8Kv (workgroup par tuile de 4 requêtes) — readback pour
	// selfValidate ; le chemin résident passe par recAttentionQ8.
	async attentionQ8KvPrefill(q: Float32Array, kc: Uint32Array, ks: Float32Array, vc: Uint32Array, vs: Float32Array, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, pastLen = 0, scale?: number, softcap = 0, window = 0): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const kvLen = pastLen + nTokens;
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const outBytes = nTokens * nHeads * headDim * 4;
		const out = this.device.createBuffer({ size: outBytes, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('attention_prefill_q8kv', [p, this.buf(q, ST), this.bufU32(kc, ST), this.buf(ks, ST), this.bufU32(vc, ST), this.buf(vs, ST), out], [Math.ceil(nTokens / 4) * nHeads, 1, 1], out, outBytes);
	}

	// o[r, c] = x[r, c] + bias[c]. Used for Qwen2's q/k/v projection biases.
	async addBias(x: Float32Array, bias: Float32Array, rows: number, cols: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const p = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([rows, cols]));
		const out = this.device.createBuffer({ size: x.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('addbias', [p, this.buf(x, ST), this.buf(bias, ST), out], this.grid1D(x.length), out, x.byteLength);
	}

	// Number of weights per quant block, by GGML type. F32/F16 are "1 per block".
	private static BLOCK_ELEMS: Record<string, number> = {
		Q4_K: 256, Q5_K: 256, Q6_K: 256, Q8_0: 32, Q5_0: 32, Q4_0: 32, Q3_K: 256, Q4_1: 32, PQ2_0: 128, F32: 1, F16: 1
	};
	private static DEQUANT_SHADER: Record<string, string> = {
		Q4_K: 'dequant_q4k', Q8_0: 'dequant_q8_0', Q5_0: 'dequant_q5_0', Q6_K: 'dequant_q6k',
		Q4_0: 'dequant_q4_0', Q5_K: 'dequant_q5k', Q3_K: 'dequant_q3k', Q4_1: 'dequant_q4_1', PQ2_0: 'dequant_pq2_0'
	};

	// Generic GPU dequant: upload the raw GGUF tensor bytes as u32, run the per-type kernel
	// (one invocation per quant block), read back the f32 weights. `blockElems` is how many
	// weights one block expands to. This is the bridge from streamed quantized model
	// weights to real WebGPU compute.
	private async dequantBlocked(shader: string, data: Uint8Array, nElems: number, blockElems: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const nBlocks = nElems / blockElems;
		if (!Number.isInteger(nBlocks)) throw new Error(`${shader}: nElems ${nElems} not a multiple of ${blockElems}`);
		// View bytes as u32 (pad to a 4-byte multiple; block sizes aren't all 4-aligned).
		const padded = data.byteLength % 4 === 0 ? data : (() => {
			const t = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
			t.set(data);
			return t;
		})();
		const u32 = new Uint32Array(padded.buffer, padded.byteOffset, padded.byteLength / 4);
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nBlocks]));
		const out = this.device.createBuffer({ size: nElems * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run(shader, [p, this.bufU32(u32, ST), out], this.grid1D(nBlocks), out, nElems * 4);
	}

	async dequantizeQ4K(data: Uint8Array, nElems: number) { return this.dequantBlocked('dequant_q4k', data, nElems, 256); }

	// Dequantize a tensor of any supported GGML type to f32, given the manifest's `type`
	// string. F32 is returned as-is; F16 is decoded on the CPU (cheap, only norms/biases).
	async dequantizeByType(type: string, data: Uint8Array, nElems: number): Promise<Float32Array> {
		if (type === 'F32') return new Float32Array(data.buffer, data.byteOffset, nElems);
		if (type === 'BF16') return bf16ToF32(data, nElems);
		if (type === 'F16') {
			const dv = new DataView(data.buffer, data.byteOffset);
			const o = new Float32Array(nElems);
			for (let i = 0; i < nElems; i++) o[i] = f16ToF32(dv.getUint16(i * 2, true));
			return o;
		}
		// BRIK-native quants (Q4W/Q8W) decode on the CPU. The fused matmuls consume the packed bytes
		// directly (dequantizeToGpu* below), so this is only hit by the f16/f32 precision toggles.
		if (type === 'Q4W') return dequantizeQ4(unpackQ4(data, nElems));
		if (type === 'Q8W') return dequantizeQ8(unpackQ8(data, nElems));
		if (type === 'Q3W') return dequantizeQ3(unpackQ3(data, nElems));
		if (type === 'Q3_K' && !this.dequantQ3kOk) return dequantQ3KCpu(data, Math.floor(nElems / 256));
		if (type === 'Q4_1' && !this.dequantQ41Ok) return dequantQ4_1Cpu(data, Math.floor(nElems / 32));
		if (type === 'PQ2_0' && !this.dequantPq2Ok) return dequantPQ2_0Cpu(data, Math.floor(nElems / 128));
		const shader = WebGpuEngine.DEQUANT_SHADER[type];
		const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
		if (!shader || !blockElems) throw new Error(`dequant: unsupported GGML type ${type}`);
		return this.dequantBlocked(shader, data, nElems, blockElems);
	}

	// Like dequantBlocked but KEEPS the f32 output on the GPU (no readback) and returns the
	// buffer — a persistent weight matmul/matmulT can reuse across every decode step.
	private dequantBlockedGpu(shader: string, data: Uint8Array, nElems: number, blockElems: number, into?: GPUAny): GPUAny {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const nBlocks = nElems / blockElems;
		if (!Number.isInteger(nBlocks)) throw new Error(`${shader}: nElems ${nElems} not a multiple of ${blockElems}`);
		const padded = data.byteLength % 4 === 0 ? data : (() => {
			const t = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
			t.set(data);
			return t;
		})();
		const u32 = new Uint32Array(padded.buffer, padded.byteOffset, padded.byteLength / 4);
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nBlocks]));
		const out = into ?? this.device.createBuffer({ size: nElems * 4, usage: ST });
		const raw = this.bufU32(u32, ST);
		this.dispatch(shader, [p, raw, out], this.grid1D(nBlocks));
		// Détruits TOUT DE SUITE (WebGPU attend la fin du travail en file pour libérer). Ils étaient
		// laissés au ramasse-miettes : un chargement GGUF empilait l'équivalent du FICHIER ENTIER en
		// tampons d'octets bruts par-dessus les poids déjà en VRAM — mesuré sur Qwen 3.5 9B (5,9 Go) :
		// pic de 14,4 Go pour 7,9 Go en régime. Même chemin pour tous les GGUF (CustomWebModel compris).
		raw.destroy(); p.destroy();
		return out;
	}

	// Dequantize a tensor straight into a PERSISTENT GPU buffer (no CPU round-trip) — used to
	// upload each model weight ONCE and reuse it as a matmul operand across all decode steps.
	dequantizeToGpu(type: string, data: Uint8Array, nElems: number): GPUAny {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		if (type === 'F32') {
			return this.buf(new Float32Array(data.buffer, data.byteOffset, nElems), ST);
		}
		if (type === 'F16') {
			const dv = new DataView(data.buffer, data.byteOffset);
			const o = new Float32Array(nElems);
			for (let i = 0; i < nElems; i++) o[i] = f16ToF32(dv.getUint16(i * 2, true));
			return this.buf(o, ST);
		}
		if (type === 'BF16') return this.buf(bf16ToF32(data, nElems), ST);
		// BRIK-native quants: no GPU dequant shader; decode on the CPU (cheap, sync) then upload f32.
		// Only hit when a natively-quantized model is forced to the f32 tier.
		if (type === 'Q4W') return this.buf(dequantizeQ4(unpackQ4(data, nElems)), ST);
		if (type === 'Q8W') return this.buf(dequantizeQ8(unpackQ8(data, nElems)), ST);
		if (type === 'Q3W') return this.buf(dequantizeQ3(unpackQ3(data, nElems)), ST);
		if (type === 'Q3_K' && !this.dequantQ3kOk) return this.buf(dequantQ3KCpu(data, Math.floor(nElems / 256)), ST);
		if (type === 'Q4_1' && !this.dequantQ41Ok) return this.buf(dequantQ4_1Cpu(data, Math.floor(nElems / 32)), ST);
		if (type === 'PQ2_0' && !this.dequantPq2Ok) return this.buf(dequantPQ2_0Cpu(data, Math.floor(nElems / 128)), ST);
		const shader = WebGpuEngine.DEQUANT_SHADER[type];
		const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
		if (!shader || !blockElems) throw new Error(`dequant: unsupported GGML type ${type}`);
		return this.dequantBlockedGpu(shader, data, nElems, blockElems);
	}

	// Déquantification K-quant/Q*_0 DANS un tampon f32 fourni (≥ nElems·4 o) : pour enchaîner des
	// tuiles sans allouer puis détruire un intermédiaire à chaque fois — Dawn natif ne libère les
	// tampons détruits qu'à ses « ticks », et la tête de Qwen 3.5 9B (15 tuiles de 256 Mo) faisait
	// ainsi monter l'empreinte de 5,8 à 12 Go en fin de chargement.
	dequantizeIntoGpu(type: string, data: Uint8Array, nElems: number, into: GPUAny): void {
		if (type === 'PQ2_0' && !this.dequantPq2Ok) {
			this.device.queue.writeBuffer(into, 0, dequantPQ2_0Cpu(data, Math.floor(nElems / 128)));
			return;
		}
		const shader = WebGpuEngine.DEQUANT_SHADER[type];
		const blockElems = WebGpuEngine.BLOCK_ELEMS[type];
		if (!shader || !blockElems) throw new Error(`dequantizeIntoGpu : type ${type} non géré`);
		this.dequantBlockedGpu(shader, data, nElems, blockElems, into);
	}

	// Full pre-norm transformer layer forward (prefill, no KV cache) using the GPU kernels.
	// Supports GQA (nKvHeads ≤ nHeads), optional q/k/v biases, configurable RoPE base + eps —
	// i.e. both Llama and Qwen2. d = nHeads * headDim; k/v project to kvDim = nKvHeads*headDim.
	// `transposed` selects the weight layout: false ⇒ row-major [in, out] (used by the
	// self-test); true ⇒ GGUF [out, in] consumed directly via matmulT (real model weights).
	async layerForward(x: Float32Array, cfg: LayerCfg, w: LayerWeights, transposed = false): Promise<Float32Array> {
		const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const mm = transposed
			? (a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number) => this.matmulT(a, b, m, k, n)
			: (a: Float32Array, b: Float32Array | GPUAny, m: number, k: number, n: number) => this.matmul(a, b, m, k, n);
		const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2
		const onePlus = cfg.rmsGainOnePlus === true;
		const softcap = cfg.attnLogitSoftcap ?? 0;
		const gateAct = (g: Float32Array, u: Float32Array) => cfg.act === 'gelu' ? this.geglu(g, u) : this.swiglu(g, u);
		const n1 = await this.rmsnorm(x, w.attnNorm, seq, d, eps, onePlus);
		let qP = await mm(n1, w.wq, seq, d, qDim);
		let kP = await mm(n1, w.wk, seq, d, kvDim);
		let vP = await mm(n1, w.wv, seq, d, kvDim);
		if (w.bq) qP = await this.addBias(qP, w.bq, seq, qDim);
		if (w.bk) kP = await this.addBias(kP, w.bk, seq, kvDim);
		if (w.bv) vP = await this.addBias(vP, w.bv, seq, kvDim);
		if (w.qNorm) qP = await this.rmsnorm(qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
		if (w.kNorm) kP = await this.rmsnorm(kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
		const q = await this.rope(qP, seq * nHeads, headDim, nHeads, 0, ropeTheta);
		const k = await this.rope(kP, seq * nKvHeads, headDim, nKvHeads, 0, ropeTheta);
		const attn = await this.attention(q, k, vP, seq, nHeads, nKvHeads, headDim, 0, cfg.attnScale, softcap);
		let proj = await mm(attn, w.wo, seq, qDim, d);
		if (w.postAttnNorm) proj = await this.rmsnorm(proj, w.postAttnNorm, seq, d, eps, onePlus);
		const h = await this.add(x, proj);
		const n2 = await this.rmsnorm(h, w.ffnNorm, seq, d, eps, onePlus);
		const gate = await mm(n2, w.wgate, seq, d, ffn);
		const up = await mm(n2, w.wup, seq, d, ffn);
		const g = await gateAct(gate, up);
		let down = await mm(g, w.wdown, seq, ffn, d);
		if (w.postFfnNorm) down = await this.rmsnorm(down, w.postFfnNorm, seq, d, eps, onePlus);
		return this.add(h, down);
	}

	// Same as layerForward but with a KV cache: processes `seq` NEW tokens at absolute
	// positions [pastLen, pastLen+seq), attends over the past K/V (`pastK`/`pastV`, laid out
	// [pastLen, nKvHeads, headDim]) plus the new ones, and returns the OUTPUT hidden state
	// together with the GROWN cache {k, v} to persist for the next decode step. This turns a
	// distributed slice into an incremental decoder — no O(n²) re-prefill each token.
	async layerForwardKV(
		x: Float32Array, cfg: LayerCfg, w: LayerWeights,
		pastLen: number, pastK: Float32Array, pastV: Float32Array, transposed = false
	): Promise<{ out: Float32Array; k: Float32Array; v: Float32Array }> {
		const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const mm = transposed
			? (a: Float32Array, b: Float32Array | GPUAny, mm_: number, kk: number, nn: number) => this.matmulT(a, b, mm_, kk, nn)
			: (a: Float32Array, b: Float32Array | GPUAny, mm_: number, kk: number, nn: number) => this.matmul(a, b, mm_, kk, nn);
		const cat = (a: Float32Array, b: Float32Array) => { const c = new Float32Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
		const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2
		const onePlus = cfg.rmsGainOnePlus === true;
		const softcap = cfg.attnLogitSoftcap ?? 0;
		const gateAct = (g: Float32Array, u: Float32Array) => cfg.act === 'gelu' ? this.geglu(g, u) : this.swiglu(g, u);
		const n1 = await this.rmsnorm(x, w.attnNorm, seq, d, eps, onePlus);
		let qP = await mm(n1, w.wq, seq, d, qDim);
		let kP = await mm(n1, w.wk, seq, d, kvDim);
		let vP = await mm(n1, w.wv, seq, d, kvDim);
		if (w.bq) qP = await this.addBias(qP, w.bq, seq, qDim);
		if (w.bk) kP = await this.addBias(kP, w.bk, seq, kvDim);
		if (w.bv) vP = await this.addBias(vP, w.bv, seq, kvDim);
		if (w.qNorm) qP = await this.rmsnorm(qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
		if (w.kNorm) kP = await this.rmsnorm(kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
		const q = await this.rope(qP, seq * nHeads, headDim, nHeads, pastLen, ropeTheta);
		const newK = await this.rope(kP, seq * nKvHeads, headDim, nKvHeads, pastLen, ropeTheta);
		// Append the new tokens' K/V to the cache (token axis), then attend over all of it.
		const fullK = cat(pastK, newK);
		const fullV = cat(pastV, vP);
		const attn = await this.attention(q, fullK, fullV, seq, nHeads, nKvHeads, headDim, pastLen, cfg.attnScale, softcap);
		let proj = await mm(attn, w.wo, seq, qDim, d);
		if (w.postAttnNorm) proj = await this.rmsnorm(proj, w.postAttnNorm, seq, d, eps, onePlus);
		const h = await this.add(x, proj);
		const n2 = await this.rmsnorm(h, w.ffnNorm, seq, d, eps, onePlus);
		const gate = await mm(n2, w.wgate, seq, d, ffn);
		const up = await mm(n2, w.wup, seq, d, ffn);
		const g = await gateAct(gate, up);
		let down = await mm(g, w.wdown, seq, ffn, d);
		if (w.postFfnNorm) down = await this.rmsnorm(down, w.postFfnNorm, seq, d, eps, onePlus);
		const out = await this.add(h, down);
		return { out, k: fullK, v: fullV };
	}

	// ── GPU-resident decode path ──────────────────────────────────────────────
	// The methods above read every intermediate back to the CPU between kernels (one mapAsync
	// per op). For real inference that is ~13 GPU↔CPU round-trips per layer × N layers per
	// token — latency-bound, and the true bottleneck. The path below keeps every activation in
	// GPU buffers, records the entire token forward (all layers + final norm) into ONE command
	// encoder, submits ONCE, and reads back ONLY the last token's hidden state.

	private static readonly STORAGE_USAGE = 0x80 | 0x4 | 0x8; // STORAGE | COPY_DST | COPY_SRC

	// Scratch-buffer pool: per-token forwards allocate ~hundreds of storage buffers and free them
	// right after; recreating them every token is pure overhead. Pool them by byte size and reuse
	// across tokens. Safe because buffers only return to the pool AFTER the submit's readback
	// completes (GPU is done with them). `poolSize` records each buffer's size for release.
	private bufferPool = new Map<number, GPUAny[]>();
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
		for (const b of buffers) {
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

	// Upload an f32 array to a PERSISTENT buffer as packed f16 (for the f16-weight matmul).
	uploadGpuF16(data: Float32Array): GPUAny {
		const u16 = new Uint16Array(data.length);
		for (let i = 0; i < data.length; i++) u16[i] = f32ToF16(data[i]);
		return this.bufU16(u16);
	}

	// Pack an f32 GPU buffer into a PERSISTENT packed-f16 GPU buffer entirely on the GPU (no CPU
	// f32→f16 loop, no readback — the build stays off the main thread). nElems must be even (true for
	// weight matrices: k % 4 == 0). Caller owns/frees `src`.
	f32ToF16Gpu(src: GPUAny, nElems: number): GPUAny {
		const G = globalThis as any;
		const pairs = Math.ceil(nElems / 2);
		const out = this.device.createBuffer({ size: pairs * 4, usage: WebGpuEngine.STORAGE_USAGE });
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([pairs]));
		this.dispatch('packf16', [p, src, out], this.grid1D(pairs));
		return out;
	}

	// Quantize an f32 GPU buffer to q8web (int8 codes + f16 scales) entirely on the GPU — no CPU
	// quantize loop. nElems must be a multiple of 32. Returns the {codes, sc} buffers the fused q8
	// matmul reads (and the same byte layout packQ8 produces, for serializing to a .brik).
	f32ToQ8Gpu(src: GPUAny, nElems: number): { codes: GPUAny; sc: GPUAny } {
		const G = globalThis as any;
		const nGroups = nElems / 32;
		const codes = this.device.createBuffer({ size: nElems, usage: WebGpuEngine.STORAGE_USAGE });          // nElems int8
		const sc = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE }); // f16/group, zero-init for atomicOr
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nGroups]));
		this.dispatch('quantize_q8', [p, src, codes, sc], this.grid1D(nGroups));
		p.destroy(); // cf. dequantBlockedGpu : rien n'est laissé au ramasse-miettes
		return { codes, sc };
	}

	// Quantize an f32 GPU buffer to q4web (int4 nibbles + f16 scale + f16 min) entirely on the GPU.
	// nElems must be a multiple of 32. Returns the {nib, sc, mn} buffers the fused q4 matmul reads.
	f32ToQ4Gpu(src: GPUAny, nElems: number): { nib: GPUAny; sc: GPUAny; mn: GPUAny } {
		const G = globalThis as any;
		const nGroups = nElems / 32;
		const nib = this.device.createBuffer({ size: nElems / 2, usage: WebGpuEngine.STORAGE_USAGE });          // n/2 nibble bytes
		const sc = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE }); // f16/group, zero-init
		const mn = this.device.createBuffer({ size: Math.ceil(nGroups / 2) * 4, usage: WebGpuEngine.STORAGE_USAGE });
		const p = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nGroups]));
		this.dispatch('quantize_q4', [p, src, nib, sc, mn], this.grid1D(nGroups));
		p.destroy();
		return { nib, sc, mn };
	}

	// Upload raw f16 bytes (e.g. straight from a BRIK shard) to a PERSISTENT buffer, no conversion.
	uploadGpuRawF16(bytes: Uint8Array): GPUAny {
		// writeBuffer needs a 4-byte-multiple length; pad the buffer if necessary.
		const size = Math.ceil(bytes.byteLength / 4) * 4;
		const b = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
		this.device.queue.writeBuffer(b, 0, bytes, 0, bytes.byteLength - (bytes.byteLength % 4));
		if (bytes.byteLength % 4) {
			const tail = new Uint8Array(4); tail.set(bytes.subarray(bytes.byteLength - (bytes.byteLength % 4)));
			this.device.queue.writeBuffer(b, bytes.byteLength - (bytes.byteLength % 4), tail);
		}
		return b;
	}

	private bufU16(data: Uint16Array): GPUAny {
		const b = this.device.createBuffer({ size: data.byteLength, usage: WebGpuEngine.STORAGE_USAGE });
		this.device.queue.writeBuffer(b, 0, data);
		return b;
	}

	// Upload arbitrary raw bytes (BRIK q4 nibbles/scales/mins) to a PERSISTENT storage buffer,
	// padded to a 4-byte multiple so it can be read as array<u32> in a shader.
	uploadGpuRaw(bytes: Uint8Array): GPUAny {
		const size = Math.ceil(bytes.byteLength / 4) * 4;
		const b = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
		const whole = bytes.byteLength - (bytes.byteLength % 4);
		this.device.queue.writeBuffer(b, 0, bytes, 0, whole);
		if (bytes.byteLength % 4) {
			const tail = new Uint8Array(4); tail.set(bytes.subarray(whole));
			this.device.queue.writeBuffer(b, whole, tail);
		}
		return b;
	}

	// C = A · Wᵀ where W is BRIK int4 (q4web). nib/sc/mn are persistent GPU buffers holding the raw
	// q4 bytes (nibbles, f16 scales, f16 mins). Requires k % 32 == 0. Weights stay 4-bit in VRAM.
	async matmulQ4(a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q4', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// Prefill-optimized q4 matmul (matmul_t_q4_tiled): 4 token rows per invocation. Same output as
	// matmulQ4 — used by selfValidate and the decode path's prefill branch.
	async matmulQ4Tiled(a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q4_tiled', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// Shared-memory tiled q4 matmul (matmul_t_q4_shared): 16×16 output tiles. Used at prefill (m ≥ 16);
	// same output as matmulQ4.
	async matmulQ4Shared(a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q4_shared', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1], out, m * n * 4);
	}

	// C = A · Wᵀ where W is BRIK int3 (q3web). lo/hi/sc/mn are persistent GPU buffers holding the raw
	// q3 bytes (2-bit plane, 1-bit plane, f16 scales, f16 mins). Requires k % 32 == 0. Weights stay
	// 3-bit in VRAM. One kernel handles any m (row-guarded).
	async matmulQ3(a: Float32Array, lo: GPUAny, hi: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q3', [dims, this.buf(a, ST), lo, hi, sc, mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// RWKV-7 WKV (moteur v2) — UN pas de récurrence sur l'état S (H·N·N). Uploade S + les 6 vecteurs
	// d'entrée du token, dispatch rwkv_wkv7, relit l'état MIS À JOUR + la sortie y. Utilisé par
	// selfValidate (le chemin résident enregistrera le pass sans readback). Voir docs/engine-v2-*.md.
	async rwkvWkv7(S: Float32Array, r: Float32Array, w: Float32Array, k: Float32Array, v: Float32Array, a: Float32Array, b: Float32Array, H: number, N: number): Promise<{ S: Float32Array; y: Float32Array }> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 8, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([H, N]));
		const sBuf = this.device.createBuffer({ size: S.byteLength, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.device.queue.writeBuffer(sBuf, 0, S);
		const yBuf = this.device.createBuffer({ size: H * N * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('rwkv_wkv7', [dims, this.buf(r, ST), this.buf(w, ST), this.buf(k, ST), this.buf(v, ST), this.buf(a, ST), this.buf(b, ST), sBuf, yBuf], this.grid1D(H * N));
		const newS = await this.readBack(sBuf, S.byteLength);
		const y = await this.readBack(yBuf, H * N * 4);
		sBuf.destroy?.(); yBuf.destroy?.();
		return { S: newS, y };
	}

	// RWKV-7 token-shift (moteur v2) : ln[D] + prev[D] + lerp[6D] → 6 vecteurs lerpés [6D]
	// (xr,xw,xk,xv,xa,xg). Utilisé par selfValidate ; le chemin résident enregistrera le pass.
	async rwkvTokenShift(ln: Float32Array, prev: Float32Array, lerp: Float32Array, D: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([D]));
		const out = this.device.createBuffer({ size: 6 * D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('rwkv_token_shift', [dims, this.buf(ln, ST), this.buf(prev, ST), this.buf(lerp, ST), out], this.grid1D(D * 6));
		const r = await this.readBack(out, 6 * D * 4);
		out.destroy?.();
		return r;
	}

	// LFM2 shortconv (moteur v2) : bcx[3D] (=in_proj·h) + état[(LC-1)·D] + conv w[D·LC] → sortie
	// gatée [D] et état décalé. Un token (décodage). Utilisé par selfValidate et le chemin glu du
	// POC Lfm2Model ; le chemin résident enregistrera le pass sans readback.
	async lfm2ShortConv(bcx: Float32Array, state: Float32Array, w: Float32Array, D: number, LC: number): Promise<{ out: Float32Array; state: Float32Array }> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([D, LC]));
		const stBuf = this.buf(state, ST | G.GPUBufferUsage.COPY_SRC);
		const out = this.device.createBuffer({ size: D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('lfm2_shortconv', [dims, this.buf(bcx, ST), this.buf(w, ST), stBuf, out], this.grid1D(D));
		const o = await this.readBack(out, D * 4);
		const s = await this.readBack(stBuf, (LC - 1) * D * 4);
		out.destroy?.(); stBuf.destroy?.();
		return { out: o, state: s };
	}

	// Qwen 3.5 SSM 1D Causal Convolution (moteur v2) : x[D] + convState[3D] + w[4D] → out[D] (SiLU)
	async qwen35Conv1d(x: Float32Array, state: Float32Array, w: Float32Array, D: number, kernelSize = 4): Promise<{ out: Float32Array; state: Float32Array }> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([D, kernelSize]));
		const stBuf = this.buf(state, ST | G.GPUBufferUsage.COPY_SRC);
		const out = this.device.createBuffer({ size: D * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('qwen35_ssm_conv', [dims, this.buf(x, ST), this.buf(w, ST), stBuf, out], this.grid1D(D));
		const o = await this.readBack(out, D * 4);
		const s = await this.readBack(stBuf, (kernelSize - 1) * D * 4);
		out.destroy?.(); stBuf.destroy?.(); dims.destroy?.();
		return { out: o, state: s };
	}

	// Qwen 3.5 Gated DeltaNet SSM recurrent step : q, k, v + decay + beta + S (état persistant) → out
	async qwen35DeltaNetStep(q: Float32Array, k: Float32Array, v: Float32Array, decay: Float32Array, beta: Float32Array, S: Float32Array, Sk: number, Sv: number, numHeads: number): Promise<{ out: Float32Array; S: Float32Array }> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([Sk, Sv, numHeads]));
		const sBuf = this.buf(S, ST | G.GPUBufferUsage.COPY_SRC);
		const out = this.device.createBuffer({ size: numHeads * Sv * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		this.dispatch('qwen35_deltanet_step', [dims, this.buf(q, ST), this.buf(k, ST), this.buf(v, ST), this.buf(decay, ST), this.buf(beta, ST), sBuf, out], [Math.ceil(Sv / 64), numHeads, 1]);
		const o = await this.readBack(out, numHeads * Sv * 4);
		const sOut = await this.readBack(sBuf, numHeads * Sk * Sv * 4);
		out.destroy?.(); sBuf.destroy?.(); dims.destroy?.();
		return { out: o, S: sOut };
	}

	// C = A · Wᵀ where W is BRIK int8 (q8web). codes/sc are persistent GPU buffers holding the raw q8
	// bytes (signed int8 codes, f16 scales). Requires k % 32 == 0. Weights stay 8-bit in VRAM.
	async matmulQ8(a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q8', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// Prefill-optimized q8 matmul (matmul_t_q8_tiled): each invocation does 4 token rows. Same output
	// as matmulQ8 — used by selfValidate and the decode path's prefill branch.
	async matmulQ8Tiled(a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q8_tiled', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1], out, m * n * 4);
	}

	// Shared-memory tiled q8 matmul (matmul_t_q8_shared): 16×16 output tiles. Used at prefill (m ≥ 16);
	// same output as matmulQ8. Grid is (cols/16, rows/16) — the kernel reads workgroup_id directly.
	async matmulQ8Shared(a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q8_shared', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1], out, m * n * 4);
	}

	// GEMM q8 v2 (matmul_t_q8_shared2, bloc 4×8 vec4, tuile 64×128) avec readback — pour selfValidate
	// et __gemmBench, qui comparent explicitement ce kernel à v1 et à la référence CPU.
	async matmulQ8Shared2(a: Float32Array, codes: GPUAny, sc: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q8_shared2', [dims, this.buf(a, ST), codes, sc, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1], out, m * n * 4);
	}

	// Idem q4 v2 (matmul_t_q4_shared2).
	async matmulQ4Shared2(a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([m, k, n]));
		const out = this.device.createBuffer({ size: m * n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q4_shared2', [dims, this.buf(a, ST), nib, sc, mn, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1], out, m * n * 4);
	}

	// A small uniform buffer holding the given u32 values, then optional f32 tail value(s) written
	// consecutively from `offset` (one or several — e.g. attention's scale + softcap).
	// Uniform buffers are POOLED by size (release() returns them instead of destroying): the decode
	// loop and the resident diffusion path record dozens of ops per submit, and a createBuffer per
	// op-uniform per token/block was pure allocator churn. writeBuffer is queue-ordered, so reusing
	// a returned uniform for the next submit is safe.
	private uniformPool = new Map<number, GPUAny[]>();
	private uniformSize = new WeakMap<object, number>();
	private uniformOf(size: number): GPUAny {
		const G = globalThis as any;
		const free = this.uniformPool.get(size);
		if (free && free.length) { const b = free.pop(); this.pooled.delete(b); return b; }
		const b = this.device.createBuffer({ size, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.uniformSize.set(b, size);
		return b;
	}
	uniform(u32: number[], floatTail?: { offset: number; value: number | number[] }): GPUAny {
		const b = this.uniformOf(32);
		this.device.queue.writeBuffer(b, 0, new Uint32Array(u32));
		if (floatTail) {
			const vals = Array.isArray(floatTail.value) ? floatTail.value : [floatTail.value];
			this.device.queue.writeBuffer(b, floatTail.offset, new Float32Array(vals));
		}
		return b;
	}

	// Uniform des 4 kernels d'attention CAUSALE (struct AP) : 6 u32, 2 f32 (scale, softcap), puis
	// `window` en u32 — 36 o arrondis à 48 par la règle d'alignement WGSL des structs uniformes.
	private attnUniform(nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale: number, softcap: number, window: number): GPUAny {
		const b = this.uniformOf(48);
		this.device.queue.writeBuffer(b, 0, new Uint32Array([nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen]));
		this.device.queue.writeBuffer(b, 24, new Float32Array([scale, softcap]));
		this.device.queue.writeBuffer(b, 32, new Uint32Array([window]));
		return b;
	}

	// Recording variants of each kernel: allocate the output (and any uniform), record the pass
	// into `enc`, push transient buffers onto `trash` for post-submit cleanup, return the output
	// buffer. They mirror the public (readback) kernels' parameter packing exactly.
	private recMatmulT(enc: GPUAny, trash: GPUAny[], a: GPUAny, w: GPUAny, m: number, k: number, n: number, wF16 = false): GPUAny {
		const dims = this.uniform([m, k, n]);
		const out = this.storage(m * n * 4);
		const plan = this.matmulTPlan(m, k, n, wF16);
		this.recordPass(enc, plan.shader, [dims, a, w, out], plan.grid);
		trash.push(dims, out);
		return out;
	}

	// ── Recorded (GPU-resident, no readback) diffusion ops — the foundation of the fast UNet path.
	//    Each records ONE pass into `enc`, returns its output buffer (kept on the GPU), and pushes
	//    scratch onto `trash`. Chaining these in one encoder turns a UNet forward's ~hundreds of
	//    submit+readback round-trips into a single submit. See docs/image-gen-feasibility.md (chemin B).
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
	private recConv2dDirect(enc: GPUAny, trash: GPUAny[], inp: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
		const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
		const n = Cout * OH * OW;
		const p = this.uniformOf(48);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
		// The dominant image-decode shape (3×3 stride 1 pad 1) takes the tiled kernel: each input
		// pixel read once per workgroup (not 9×), each weight once (not 256×). z-dim = Cout ≤ 65535 ✓.
		if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledOk) {
			const out = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_3x3_tiled', [p, inp, w, bias, out], [Math.ceil(OW / 16), Math.ceil(OH / 16), Cout]);
			trash.push(p, out);
			return out;
		}
		const out = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_direct', [p, inp, w, bias, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	// conv2d_direct with a q8web weight (a {codes,sc} pair, e.g. from quantizeQ8Gpu) — fused dequant,
	// weights stay int8 in VRAM. Mirrors recConv2dDirect's parameter packing.
	private recConv2dDirectQ8(enc: GPUAny, trash: GPUAny[], inp: GPUAny, q8: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
		const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
		const n = Cout * OH * OW;
		const p = this.uniformOf(48);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
		if (this.convGemmOk && (Cin * kh * kw) % 4 === 0) {
			const outG = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_igemm_q8', [p, inp, q8.codes, q8.sc, bias, outG], [Math.ceil(Cout / 128), Math.ceil((OH * OW) / 64), 1]);
			trash.push(p, outG);
			return outG;
		}
		// La forme DOMINANTE de l'UNet (3×3, stride 1, pad 1) prend le kernel tuilé : chaque pixel
		// d'entrée lu une fois par workgroup au lieu de 9, chaque poids déquantifié une fois au lieu
		// de 256. Mesuré sur une génération 256px : conv2d_direct_q8 pesait 70,2 % du GPU.
		if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledQOk) {
			const outT = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_3x3_tiled_q8', [p, inp, q8.codes, q8.sc, bias, outT], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
			trash.push(p, outT);
			return outT;
		}
		// Raccourcis de resnet (1×1) : même blocage par canaux de sortie, sans patch partagé.
		if (kh === 1 && kw === 1 && stride === 1 && pad === 0 && this.convTiledQOk) {
			const out1 = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_1x1_q8', [p, inp, q8.codes, q8.sc, bias, out1], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
			trash.push(p, out1);
			return out1;
		}
		// Descentes du UNet (3×3, stride 2, pad 1) : kernel tuilé stride-2 avec blocage 8 canaux
		if (kh === 3 && kw === 3 && stride === 2 && pad === 1 && this.convTiledQOk && this.convS2Ok) {
			const outS2 = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_3x3_s2_tiled_q8', [p, inp, q8.codes, q8.sc, bias, outS2], [Math.ceil(OW / 16), Math.ceil(OH / 8), Math.ceil(Cout / 8)]);
			trash.push(p, outS2);
			return outS2;
		}
		const out = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_direct_q8', [p, inp, q8.codes, q8.sc, bias, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	// conv2d_direct avec un poids q4web ({nib, sc, mn}) — déquant fusionnée, poids int4 résidents.
	// Sert le tier « light » des BRIK image. Même packing de paramètres que la variante q8.
	private recConv2dDirectQ4(enc: GPUAny, trash: GPUAny[], inp: GPUAny, q4: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, stride: number, pad: number): GPUAny {
		const OH = Math.floor((H + 2 * pad - kh) / stride) + 1, OW = Math.floor((W + 2 * pad - kw) / stride) + 1;
		const n = Cout * OH * OW;
		const p = this.uniformOf(48);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, kh, kw, stride, pad, OH, OW]));
		if (kh === 3 && kw === 3 && stride === 1 && pad === 1 && this.convTiledQOk) {
			const outT = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_3x3_tiled_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, outT], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
			trash.push(p, outT);
			return outT;
		}
		if (kh === 1 && kw === 1 && stride === 1 && pad === 0 && this.convTiledQOk) {
			const out1 = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_1x1_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, out1], [Math.ceil(OW / 16), Math.ceil(OH / 16), Math.ceil(Cout / 8)]);
			trash.push(p, out1);
			return out1;
		}
		if (kh === 3 && kw === 3 && stride === 2 && pad === 1 && this.convTiledQOk && this.convS2Ok) {
			const outS2 = this.storage(n * 4);
			this.recordPass(enc, 'conv2d_3x3_s2_tiled_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, outS2], [Math.ceil(OW / 16), Math.ceil(OH / 8), Math.ceil(Cout / 8)]);
			trash.push(p, outS2);
			return outS2;
		}
		const out = this.storage(n * 4);
		this.recordPass(enc, 'conv2d_direct_q4', [p, inp, q4.nib, q4.sc, q4.mn, bias, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	private recGroupNorm(enc: GPUAny, trash: GPUAny[], x: GPUAny, gamma: GPUAny, beta: GPUAny, C: number, HW: number, groups: number, eps: number): GPUAny {
		const p = this.uniform([C, HW, groups], { offset: 12, value: eps });
		const out = this.storage(C * HW * 4);
		const shader = (this.hasSubgroups && this.subgroupsOk) ? 'group_norm_subgroup' : 'group_norm';
		this.recordPass(enc, shader, [p, x, gamma, beta, out], [groups, 1, 1]);
		trash.push(p, out);
		return out;
	}
	private recUnary(enc: GPUAny, trash: GPUAny[], name: string, x: GPUAny, len: number): GPUAny {
		const out = this.storage(len * 4);
		this.recordPass(enc, name, [x, out], this.grid1D(len));
		trash.push(out);
		return out;
	}
	private recLayernorm(enc: GPUAny, trash: GPUAny[], x: GPUAny, gamma: GPUAny, beta: GPUAny, rows: number, dim: number, eps: number): GPUAny {
		const p = this.uniform([rows, dim], { offset: 8, value: eps });
		const out = this.storage(rows * dim * 4);
		this.recordPass(enc, 'layernorm', [p, x, gamma, beta, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	private recAttentionFull(enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, scale?: number): GPUAny {
		const p = this.uniform([nTokens, nHeads, nKvHeads, headDim, kvLen, 0], { offset: 24, value: [scale ?? 1 / Math.sqrt(headDim), 0] });
		const out = this.storage(nTokens * nHeads * headDim * 4);
		// Kernel workgroup-par-tête (softmax en ligne, une passe sur K) quand il est sain et que la
		// forme rentre : headDim ≤ 192 (3 scalaires/lane) et nTokens·nHeads ≤ 65535 (une dimension de
		// grille, un workgroup par (token, tête) — 512px SD-Turbo culmine à 20480). Repli sinon.
		const n = nTokens * nHeads;
		// Flash : un workgroup par bloc de 64 requêtes et par tête — dès 64 jetons (en dessous, le bloc
		// serait presque vide et attention_full_wg suffit), headDim 64 (SD-Turbo, LTX), grille y ≤ 65535.
		if (this.attnFlashOk && headDim === 64 && nTokens >= 64 && nHeads <= 65535) {
			this.recordPass(enc, 'attention_flash64', [p, q, k, v, out], [Math.ceil(nTokens / 64), nHeads, 1]);
		} else if (this.attnFullWgOk && headDim <= 192 && n <= 65535) {
			this.recordPass(enc, 'attention_full_wg', [p, q, k, v, out], [n, 1, 1]);
		} else {
			this.recordPass(enc, 'attention_full', [p, q, k, v, out], [Math.ceil(n / WG), 1, 1]);
		}
		trash.push(p, out);
		return out;
	}
	// ── Encodeur T5 : attention avec biais additif (shader attention_bias).
	private recAttentionBias(enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, bias: GPUAny, L: number, H: number, DK: number): GPUAny {
		if (L > 256) throw new Error(`attention_bias : L = ${L} > 256`);
		const p = this.uniform([L, H, DK]);
		const out = this.storage(L * H * DK * 4);
		this.recordPass(enc, 'attention_bias', [p, q, k, v, bias, out], this.grid1D(L * H));
		trash.push(p, out);
		return out;
	}
	// ── Briques du transformeur LTX (shaders rope_ltx / ltx_modulate / ltx_gated_add).
	private recRopeLtx(enc: GPUAny, trash: GPUAny[], x: GPUAny, cs: GPUAny, sn: GPUAny, rows: number, dim: number): GPUAny {
		const half = dim / 2, p = this.uniform([rows, half]);
		const out = this.storage(rows * dim * 4);
		this.recordPass(enc, 'rope_ltx', [p, x, cs, sn, out], this.grid1D(rows * half));
		trash.push(p, out);
		return out;
	}
	private recLtxModulate(enc: GPUAny, trash: GPUAny[], x: GPUAny, ada: GPUAny, rows: number, dim: number, shiftOff: number, scaleOff: number): GPUAny {
		const p = this.uniform([rows, dim, shiftOff, scaleOff]);
		const out = this.storage(rows * dim * 4);
		this.recordPass(enc, 'ltx_modulate', [p, x, ada, out], this.grid1D(rows * dim));
		trash.push(p, out);
		return out;
	}
	private recLtxGatedAdd(enc: GPUAny, trash: GPUAny[], x: GPUAny, y: GPUAny, ada: GPUAny, rows: number, dim: number, gateOff: number): GPUAny {
		const p = this.uniform([rows, dim, gateOff]);
		const out = this.storage(rows * dim * 4);
		this.recordPass(enc, 'ltx_gated_add', [p, x, y, ada, out], this.grid1D(rows * dim));
		trash.push(p, out);
		return out;
	}
	// ── Briques du décodeur LTX (shaders conv3d_igemm_q8 / ltx_norm_act / ltx_d2s / ltx_unpatchify).
	private recConv3dQ8(enc: GPUAny, trash: GPUAny[], inp: GPUAny, q8: GPUAny, bias: GPUAny, Cin: number, T: number, H: number, W: number, Cout: number): GPUAny {
		const m = T * H * W;
		const p = this.uniform([Cin, T, H, W, Cout]);
		const out = this.storage(Cout * m * 4);
		this.recordPass(enc, 'conv3d_igemm_q8', [p, inp, q8.codes, q8.sc, bias, out], [Math.ceil(Cout / 128), Math.ceil(m / 64), 1]);
		trash.push(p, out);
		return out;
	}
	private recLtxNormAct(enc: GPUAny, trash: GPUAny[], x: GPUAny, ada: GPUAny, C: number, S: number, shiftOff: number, scaleOff: number, eps: number): GPUAny {
		const p = this.uniform([C, S, shiftOff, scaleOff], { offset: 16, value: eps });
		const out = this.storage(C * S * 4);
		this.recordPass(enc, 'ltx_norm_act', [p, x, ada, out], this.grid1D(S));
		trash.push(p, out);
		return out;
	}
	private recLtxD2s(enc: GPUAny, trash: GPUAny[], cv: GPUAny, res: GPUAny | null, C: number, T: number, H: number, W: number, Cres: number): GPUAny {
		const n = C * (2 * T - 1) * 4 * H * W;
		const p = this.uniform([C, T, H, W, Cres, res ? 1 : 0]);
		const out = this.storage(n * 4);
		this.recordPass(enc, 'ltx_d2s', [p, cv, res ?? cv, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	private recLtxUnpatchify(enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, T: number, H: number, W: number): GPUAny {
		const n = C * T * 16 * H * W;
		const p = this.uniform([C, T, H, W]);
		const out = this.storage(n * 4);
		this.recordPass(enc, 'ltx_unpatchify', [p, x, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	// ── Briques RIFE (shaders rife_* / conv_transpose2d / pixel_shuffle2 / resize_bilinear / warp_bilinear).
	private recRifeAct(enc: GPUAny, trash: GPUAny[], x: GPUAny, n: number, mul: number, leaky: boolean): GPUAny {
		const p = this.uniform([n, leaky ? 1 : 0], { offset: 8, value: [mul, 0.2] });
		const out = this.storage(n * 4);
		this.recordPass(enc, 'rife_act', [p, x, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	private recRifeResconv(enc: GPUAny, trash: GPUAny[], cv: GPUAny, x: GPUAny, beta: GPUAny, C: number, HW: number): GPUAny {
		const p = this.uniform([C, HW]);
		const out = this.storage(C * HW * 4);
		this.recordPass(enc, 'rife_resconv', [p, cv, x, beta, out], this.grid1D(C * HW));
		trash.push(p, out);
		return out;
	}
	private recConvTranspose2d(enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, k: number, st: number, pad: number): GPUAny {
		const OH = (H - 1) * st - 2 * pad + k, OW = (W - 1) * st - 2 * pad + k;
		const p = this.uniformOf(48);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([Cin, H, W, Cout, k, st, pad, OH, OW]));
		const out = this.storage(Cout * OH * OW * 4);
		this.recordPass(enc, 'conv_transpose2d', [p, x, w, bias, out], this.grid1D(Cout * OH * OW));
		trash.push(p, out);
		return out;
	}
	private recPixelShuffle2(enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number): GPUAny {
		const p = this.uniform([C, H, W]);
		const out = this.storage(C * 4 * H * W * 4);
		this.recordPass(enc, 'pixel_shuffle2', [p, x, out], this.grid1D(C * 4 * H * W));
		trash.push(p, out);
		return out;
	}
	private recResizeBilinear(enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, OH: number, OW: number): GPUAny {
		const p = this.uniform([C, H, W, OH, OW], { offset: 20, value: [H / OH, W / OW] });
		const out = this.storage(C * OH * OW * 4);
		this.recordPass(enc, 'resize_bilinear', [p, x, out], this.grid1D(C * OH * OW));
		trash.push(p, out);
		return out;
	}
	private recWarp(enc: GPUAny, trash: GPUAny[], x: GPUAny, flow: GPUAny, C: number, H: number, W: number, fc: number): GPUAny {
		const p = this.uniform([C, H, W, fc]);
		const out = this.storage(C * H * W * 4);
		this.recordPass(enc, 'warp_bilinear', [p, x, flow, out], this.grid1D(C * H * W));
		trash.push(p, out);
		return out;
	}
	private recRifeBlend(enc: GPUAny, trash: GPUAny[], w0: GPUAny, w1: GPUAny, m: GPUAny, C: number, HW: number): GPUAny {
		const p = this.uniform([C, HW]);
		const out = this.storage(C * HW * 4);
		this.recordPass(enc, 'rife_blend', [p, w0, w1, m, out], this.grid1D(C * HW));
		trash.push(p, out);
		return out;
	}
	private recUpsample(enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, scale: number): GPUAny {
		const p = this.uniform([C, H, W, scale]);
		const n = C * (H * scale) * (W * scale);
		const out = this.storage(n * 4);
		this.recordPass(enc, 'upsample_nearest', [p, x, out], this.grid1D(n));
		trash.push(p, out);
		return out;
	}
	private recConcat(enc: GPUAny, trash: GPUAny[], a: GPUAny, b: GPUAny, Ca: number, Cb: number, HW: number): GPUAny {
		const out = this.storage((Ca + Cb) * HW * 4);
		enc.copyBufferToBuffer(a, 0, out, 0, Ca * HW * 4);
		enc.copyBufferToBuffer(b, 0, out, Ca * HW * 4, Cb * HW * 4);
		trash.push(out);
		return out;
	}
	private recAddChannelBias(enc: GPUAny, trash: GPUAny[], x: GPUAny, bias: GPUAny, C: number, HW: number): GPUAny {
		const p = this.uniform([C, HW]);
		const out = this.storage(C * HW * 4);
		this.recordPass(enc, 'add_channel_bias', [p, x, bias, out], this.grid1D(C * HW));
		trash.push(p, out);
		return out;
	}
	private recTranspose(enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, cols: number): GPUAny {
		const p = this.uniform([rows, cols]);
		const out = this.storage(rows * cols * 4);
		this.recordPass(enc, 'transpose2d', [p, x, out], this.grid1D(rows * cols));
		trash.push(p, out);
		return out;
	}
	private recGegluSplit(enc: GPUAny, trash: GPUAny[], proj: GPUAny, rows: number, F: number): GPUAny {
		const p = this.uniform([rows, F]);
		const out = this.storage(rows * F * 4);
		this.recordPass(enc, 'geglu_split', [p, proj, out], this.grid1D(rows * F));
		trash.push(p, out);
		return out;
	}
	private recUpscale2x(enc: GPUAny, trash: GPUAny[], x: GPUAny, C: number, H: number, W: number, sharpness = 0.5): GPUAny {
		const p = this.uniform([C, H, W], { offset: 12, value: sharpness });
		const outW = W * 2, outH = H * 2;
		const out = this.storage(C * outH * outW * 4);
		this.recordPass(enc, 'upscale2x_enhanced', [p, x, out], [Math.ceil(outW / 16), Math.ceil(outH / 16), C]);
		trash.push(p, out);
		return out;
	}
	// ── VIDÉO motion résident : reshapes (F,C,S)↔(S·F,C), PE temporel, attention temporelle. ──
	private recVideoGather(enc: GPUAny, trash: GPUAny[], inp: GPUAny, F: number, C: number, S: number): GPUAny {
		const p = this.uniform([F, C, S]);
		const out = this.storage(S * F * C * 4);
		this.recordPass(enc, 'video_motion_gather', [p, inp, out], this.grid1D(S * F * C));
		trash.push(p, out);
		return out;
	}
	private recVideoScatter(enc: GPUAny, trash: GPUAny[], h: GPUAny, res: GPUAny, F: number, C: number, S: number): GPUAny {
		const p = this.uniform([F, C, S]);
		const out = this.storage(F * C * S * 4);
		this.recordPass(enc, 'video_motion_scatter', [p, h, res, out], this.grid1D(F * C * S));
		trash.push(p, out);
		return out;
	}
	private recVideoAddPe(enc: GPUAny, trash: GPUAny[], x: GPUAny, pe: GPUAny, F: number, C: number, S: number): GPUAny {
		const p = this.uniform([F, C, S]);
		const out = this.storage(S * F * C * 4);
		this.recordPass(enc, 'video_add_pe', [p, x, pe, out], this.grid1D(S * F * C));
		trash.push(p, out);
		return out;
	}
	private recAttnTemporal(enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, S: number, F: number, heads: number, hd: number): GPUAny {
		const p = this.uniform([S, F, heads, hd], { offset: 16, value: 1 / Math.sqrt(hd) });
		const out = this.storage(S * F * heads * hd * 4);
		this.recordPass(enc, 'attn_temporal', [p, q, k, v, out], this.grid1D(S * F * heads));
		trash.push(p, out);
		return out;
	}

	// Public recording session: a fluent set of ops that record into ONE command encoder (no per-op
	// readback), plus finish() which submits once and reads back a chosen output. Lets a whole UNet
	// block run as a single GPU submit instead of one-submit-per-op. Float32Array inputs (weights/
	// activations from CPU) are uploaded to GPU buffers on the fly; everything is freed after finish().
	recordingSession() {
		const enc = this.device.createCommandEncoder();
		const trash: GPUAny[] = [];
		const up = (x: GPUAny): GPUAny => { if (x instanceof Float32Array) { const b = this.uploadGpu(x); trash.push(b); return b; } return x; };
		return {
			// conv2d / matmulT accept an f32 weight (Float32Array or GPU buffer), a q8web {codes,sc}
			// pair, OR a q4web {nib,sc,mn} triple — the fused-dequant kernel is picked automatically.
			conv2d: (inp: GPUAny, w: GPUAny, bias: GPUAny, Cin: number, H: number, W: number, Cout: number, kh: number, kw: number, st: number, pd: number) =>
				(w && w.nib)
					? this.recConv2dDirectQ4(enc, trash, up(inp), w, up(bias), Cin, H, W, Cout, kh, kw, st, pd)
					: (w && w.codes)
						? this.recConv2dDirectQ8(enc, trash, up(inp), w, up(bias), Cin, H, W, Cout, kh, kw, st, pd)
						: this.recConv2dDirect(enc, trash, up(inp), up(w), up(bias), Cin, H, W, Cout, kh, kw, st, pd),
			groupNorm: (x: GPUAny, g: GPUAny, b: GPUAny, C: number, HW: number, groups: number, eps: number) => this.recGroupNorm(enc, trash, up(x), up(g), up(b), C, HW, groups, eps),
			silu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'silu', up(x), len),
			quickGelu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'quick_gelu', up(x), len),
			gelu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'gelu', up(x), len),
			relu: (x: GPUAny, len: number) => this.recUnary(enc, trash, 'relu', up(x), len),
			add: (a: GPUAny, b: GPUAny, len: number) => this.recBinary(enc, trash, 'add', up(a), up(b), len),
			geglu: (gate: GPUAny, hidden: GPUAny, len: number) => this.recBinary(enc, trash, 'geglu', up(gate), up(hidden), len),
			matmulT: (a: GPUAny, w: GPUAny, m: number, k: number, n: number) => this.recMM(enc, trash, up(a), (w instanceof Float32Array) ? up(w) : w, m, k, n, false),
			addBias: (x: GPUAny, bias: GPUAny, rows: number, cols: number) => this.recAddBias(enc, trash, up(x), up(bias), rows, cols),
			addChannelBias: (x: GPUAny, bias: GPUAny, C: number, HW: number) => this.recAddChannelBias(enc, trash, up(x), up(bias), C, HW),
			attentionFull: (q: GPUAny, k: GPUAny, v: GPUAny, nT: number, nH: number, nKv: number, hd: number, kvLen: number) => this.recAttentionFull(enc, trash, up(q), up(k), up(v), nT, nH, nKv, hd, kvLen),
			// RoPE 2D du ViT (positions (h,w) par patch — Uint32Array plate [h0,w0,h1,w1,…] ou buffer GPU).
			rope2d: (x: GPUAny, pos: GPUAny, rows: number, hd: number, nH: number, base: number) => {
				const posBuf = pos instanceof Uint32Array ? (() => { const b = this.uploadGpuRaw(new Uint8Array(pos.buffer, pos.byteOffset, pos.byteLength)); trash.push(b); return b; })() : pos;
				return this.recRope2d(enc, trash, up(x), posBuf, rows, hd, nH, base);
			},
			// CAUSAL attention (mask j ≤ pastLen+t) — CLIP's text encoder recorded in-session.
			attention: (q: GPUAny, k: GPUAny, v: GPUAny, nT: number, nH: number, nKv: number, hd: number, kvLen: number, pastLen: number) => this.recAttention(enc, trash, up(q), up(k), up(v), nT, nH, nKv, hd, kvLen, pastLen),
			upsample: (x: GPUAny, C: number, H: number, W: number, s: number) => this.recUpsample(enc, trash, up(x), C, H, W, s),
			// Encodeur T5 (video/ltxT5.ts).
			attentionBias: (q: GPUAny, k: GPUAny, v: GPUAny, bias: GPUAny, L: number, H: number, DK: number) => this.recAttentionBias(enc, trash, up(q), up(k), up(v), up(bias), L, H, DK),
			// Transformeur LTX (video/ltxTransformer.ts) : données [rows, dim].
			ropeLtx: (x: GPUAny, cs: GPUAny, sn: GPUAny, rows: number, dim: number) => this.recRopeLtx(enc, trash, up(x), up(cs), up(sn), rows, dim),
			ltxModulate: (x: GPUAny, ada: GPUAny, rows: number, dim: number, shiftOff: number, scaleOff: number) => this.recLtxModulate(enc, trash, up(x), up(ada), rows, dim, shiftOff, scaleOff),
			ltxGatedAdd: (x: GPUAny, y: GPUAny, ada: GPUAny, rows: number, dim: number, gateOff: number) => this.recLtxGatedAdd(enc, trash, up(x), up(y), up(ada), rows, dim, gateOff),
			rmsnorm: (x: GPUAny, w: GPUAny, rows: number, dim: number, eps: number) => this.recRmsnorm(enc, trash, up(x), up(w), rows, dim, eps),
			// Décodeur LTX (video/ltxDecoder.ts) : poids q8 {codes, sc}, biais f32, données [C, T, H, W].
			conv3d: (x: GPUAny, q8: GPUAny, b: GPUAny, Cin: number, T: number, H: number, W: number, Cout: number) => this.recConv3dQ8(enc, trash, up(x), q8, up(b), Cin, T, H, W, Cout),
			ltxNormAct: (x: GPUAny, ada: GPUAny, C: number, S: number, shiftOff: number, scaleOff: number, eps = 1e-8) => this.recLtxNormAct(enc, trash, up(x), up(ada), C, S, shiftOff, scaleOff, eps),
			ltxD2s: (cv: GPUAny, res: GPUAny | null, C: number, T: number, H: number, W: number, Cres: number) => this.recLtxD2s(enc, trash, up(cv), res ? up(res) : null, C, T, H, W, Cres),
			ltxUnpatchify: (x: GPUAny, C: number, T: number, H: number, W: number) => this.recLtxUnpatchify(enc, trash, up(x), C, T, H, W),
			// RIFE (video/rife.ts).
			rifeAct: (x: GPUAny, n: number, mul: number, leaky: boolean) => this.recRifeAct(enc, trash, up(x), n, mul, leaky),
			rifeResconv: (cv: GPUAny, x: GPUAny, beta: GPUAny, C: number, HW: number) => this.recRifeResconv(enc, trash, up(cv), up(x), up(beta), C, HW),
			convTranspose2d: (x: GPUAny, w: GPUAny, b: GPUAny, Cin: number, H: number, W: number, Cout: number, k: number, st: number, pad: number) => this.recConvTranspose2d(enc, trash, up(x), up(w), up(b), Cin, H, W, Cout, k, st, pad),
			pixelShuffle2: (x: GPUAny, C: number, H: number, W: number) => this.recPixelShuffle2(enc, trash, up(x), C, H, W),
			resizeBilinear: (x: GPUAny, C: number, H: number, W: number, OH: number, OW: number) => this.recResizeBilinear(enc, trash, up(x), C, H, W, OH, OW),
			warp: (x: GPUAny, flow: GPUAny, C: number, H: number, W: number, fc: number) => this.recWarp(enc, trash, up(x), up(flow), C, H, W, fc),
			rifeBlend: (w0: GPUAny, w1: GPUAny, m: GPUAny, C: number, HW: number) => this.recRifeBlend(enc, trash, up(w0), up(w1), up(m), C, HW),
			upscale2x: (x: GPUAny, C: number, H: number, W: number, sharpness = 0.5) => this.recUpscale2x(enc, trash, up(x), C, H, W, sharpness),
			layernorm: (x: GPUAny, g: GPUAny, b: GPUAny, rows: number, dim: number, eps: number) => this.recLayernorm(enc, trash, up(x), up(g), up(b), rows, dim, eps),
			concat: (a: GPUAny, b: GPUAny, Ca: number, Cb: number, HW: number) => this.recConcat(enc, trash, up(a), up(b), Ca, Cb, HW),
			transpose: (x: GPUAny, rows: number, cols: number) => this.recTranspose(enc, trash, up(x), rows, cols),
			gegluSplit: (proj: GPUAny, rows: number, F: number) => this.recGegluSplit(enc, trash, up(proj), rows, F),
			// VIDÉO motion résident (voir shaders video_*). gather/scatter/addPe/attnTemporal.
			videoGather: (inp: GPUAny, F: number, C: number, S: number) => this.recVideoGather(enc, trash, up(inp), F, C, S),
			videoScatter: (h: GPUAny, res: GPUAny, F: number, C: number, S: number) => this.recVideoScatter(enc, trash, up(h), up(res), F, C, S),
			videoAddPe: (x: GPUAny, pe: GPUAny, F: number, C: number, S: number) => this.recVideoAddPe(enc, trash, up(x), up(pe), F, C, S),
			attnTemporal: (q: GPUAny, k: GPUAny, v: GPUAny, S: number, F: number, heads: number, hd: number) => this.recAttnTemporal(enc, trash, up(q), up(k), up(v), S, F, heads, hd),
			// Buffer scratch alloué dans la session (poolé, libéré à finish sauf s'il est gardé).
			alloc: (bytes: number): GPUAny => { const b = this.storage(bytes); trash.push(b); return b; },
			// Copie GPU→GPU (concat/split des F frames) : dst[dstOff..] ← src[srcOff..], en octets.
			copy: (dst: GPUAny, dstOffBytes: number, src: GPUAny, srcOffBytes: number, bytes: number): void => {
				enc.copyBufferToBuffer(src, srcOffBytes, dst, dstOffBytes, bytes);
			},
			finish: async (outBuf: GPUAny, outLen: number): Promise<Float32Array> => {
				this.device.queue.submit([enc.finish()]);
				const out = await this.readBack(outBuf, outLen * 4);
				this.release(trash);
				return out;
			},
			// Submit WITHOUT reading back: ownership of `outBuf` transfers to the caller (it is pulled
			// out of the trash), everything else is released. The GPU-resident chaining primitive —
			// the returned buffer feeds the next session as an input, and the caller must eventually
			// releaseGpu() it (or read it with readGpu()). Queue ordering makes the pool reuse safe.
			finishKeep: (outBuf: GPUAny): GPUAny => {
				this.device.queue.submit([enc.finish()]);
				const i = trash.indexOf(outBuf);
				if (i >= 0) trash.splice(i, 1);
				this.release(trash);
				return outBuf;
			},
			// Comme finishKeep mais garde PLUSIEURS buffers (les F frames de sortie du module motion) —
			// tous retirés du trash avant libération du reste ; le caller les possède (releaseGpu ensuite).
			finishKeepMany: (bufs: GPUAny[]): GPUAny[] => {
				this.device.queue.submit([enc.finish()]);
				for (const b of bufs) { const i = trash.indexOf(b); if (i >= 0) trash.splice(i, 1); }
				this.release(trash);
				return bufs;
			},
		};
	}

	// Attention pleine avec readback, en forçant (ou non) le chemin flash — pour selfValidate uniquement.
	// Public (sans `private`) : selfValidate.ts l'appelle.
	async attentionFullDirect(q: Float32Array, k: Float32Array, v: Float32Array, nT: number, nH: number, nKv: number, hd: number, kvLen: number, softcap: number, flash: boolean): Promise<Float32Array> {
		const saved = this.attnFlashOk; this.attnFlashOk = flash;
		try {
			const enc = this.device.createCommandEncoder(); const trash: GPUAny[] = [];
			const qb = this.uploadGpu(q), kb = this.uploadGpu(k), vb = this.uploadGpu(v);
			const p = this.uniform([nT, nH, nKv, hd, kvLen, 0], { offset: 24, value: [1 / Math.sqrt(hd), softcap] });
			const out = this.storage(nT * nH * hd * 4);
			const n = nT * nH;
			if (this.attnFlashOk && hd === 64 && nT >= 64) this.recordPass(enc, 'attention_flash64', [p, qb, kb, vb, out], [Math.ceil(nT / 64), nH, 1]);
			else this.recordPass(enc, 'attention_full_wg', [p, qb, kb, vb, out], [n, 1, 1]);
			trash.push(p, out);
			this.device.queue.submit([enc.finish()]);
			const res = await this.readBack(out, nT * nH * hd * 4);
			this.release(trash); this.releaseGpu([qb, kb, vb]);
			return res;
		} finally { this.attnFlashOk = saved; }
	}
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
	// Raw IEEE-f16 bytes → persistent f32 GPU buffer, converted ON the GPU (f16_to_f32 kernel).
	// The f16 staging is transient. No 4-byte f32 copy ever exists in JS.
	f16ToF32Gpu(bytes: Uint8Array, nElems: number): GPUAny {
		const staging = this.uploadGpuRawF16(bytes);
		const out = this.device.createBuffer({ size: nElems * 4, usage: WebGpuEngine.STORAGE_USAGE });
		const p = this.uniformOf(16);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([nElems]));
		this.dispatch('f16_to_f32', [p, staging, out], this.grid1D(Math.ceil(nElems / 2)));
		staging.destroy?.();
		this.release([p]);
		return out;
	}
	// Quantize a weight to a GPU-resident q8web {codes,sc} pair (GPU quantize kernel; staging is
	// transient). Accepts an f32 CPU array OR raw f16 bytes ({f16, n} — converted on the GPU, no JS
	// loop). Falls back to a plain f32 buffer when n % 32 ≠ 0.
	quantizeQ8Gpu(data: Float32Array | F16Bytes): GPUAny {
		const n = data instanceof Float32Array ? data.length : data.n;
		if (n % 32 !== 0) return this.uploadGpu(data);
		const staging = data instanceof Float32Array ? this.buf(data, WebGpuEngine.STORAGE_USAGE) : this.f16ToF32Gpu(data.f16, n);
		const q8 = this.f32ToQ8Gpu(staging, n);
		staging.destroy?.();
		return q8;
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
	// Fused int4 matmul recorded into the encoder (weight is a {nib,sc,mn} q4web triple).
	private recMatmulQ4(enc: GPUAny, trash: GPUAny[], a: GPUAny, q4: GPUAny, m: number, k: number, n: number): GPUAny {
		const dims = this.uniform([m, k, n]);
		const out = this.storage(m * n * 4);
		// Prefill : m ≥ 32 → GEMM tuilé 32×64 bloqué en registres (chaque poids déquantifié une fois
		// pour 32 lignes) ; 2 ≤ m < 32 → kernel 4 lignes par invocation ; décodage (m==1) → 1 ligne.
		if (m === 1 && this.gemvOk) {
			// Décodage : un workgroup de 64 threads PAR ligne de sortie (cf. matmul_t_q4_vec).
			const g = this.gemvGrid(n);
			this.recordPass(enc, 'matmul_t_q4_vec', [this.uniform([m, k, n, g.stride]), a, q4.nib, q4.sc, q4.mn, out], g.grid);
		} else if (m <= 8 && this.gemvMOk && k % 32 === 0) {
			// Petits lots : GEMV « 4 colonnes » (cf. matmul_t_q4_vecm).
			const g = this.gemv4Grid(n);
			this.recordPass(enc, 'matmul_t_q4_vecm', [this.uniform([m, k, n, g.stride]), a, q4.nib, q4.sc, q4.mn, out], g.grid);
		} else if (m >= 64 && this.qSharedOk && this.qShared2Ok) {
			// v2 dès m ≥ 64 : en dessous, la moitié de la tuile de 64 lignes serait du travail perdu.
			this.recordPass(enc, 'matmul_t_q4_shared2', [dims, a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
		} else if (m >= 32 && this.qSharedOk) {
			this.recordPass(enc, 'matmul_t_q4_shared', [dims, a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
		} else if (m >= 2) {
			this.recordPass(enc, 'matmul_t_q4_tiled', [dims, a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1]);
		} else {
			this.recordPass(enc, 'matmul_t_q4', [dims, a, q4.nib, q4.sc, q4.mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
		}
		trash.push(dims, out);
		return out;
	}
	// Fused int8 matmul recorded into the encoder (weight is a {codes,sc} q8web pair).
	private recMatmulQ8(enc: GPUAny, trash: GPUAny[], a: GPUAny, q8: GPUAny, m: number, k: number, n: number): GPUAny {
		const dims = this.uniform([m, k, n]);
		const out = this.storage(m * n * 4);
		// Prefill : m ≥ 32 → GEMM tuilé 32×64 bloqué en registres (chaque poids déquantifié une fois
		// pour 32 lignes) ; 2 ≤ m < 32 → kernel 4 lignes par invocation ; décodage (m==1) → 1 ligne.
		if (m === 1 && this.gemvOk) {
			const g = this.gemvGrid(n);
			this.recordPass(enc, 'matmul_t_q8_vec', [this.uniform([m, k, n, g.stride]), a, q8.codes, q8.sc, out], g.grid);
		} else if (m === 2 && this.gemvMOk && k % 32 === 0) {
			const g = this.gemvGrid(n);
			this.recordPass(enc, 'matmul_t_q8_vec2', [this.uniform([m, k, n, g.stride]), a, q8.codes, q8.sc, out], g.grid);
		} else if (m <= 8 && this.gemvMOk && k % 32 === 0) {
			// Petits lots (vérification spéculative, appels groupés) : GEMV « 4 colonnes ». À m = 1 il
			// perdait en situation (cf. matmul_t_q8_vecm) : le GEMV par colonne reste le chemin du décodage.
			const g = this.gemv4Grid(n);
			this.recordPass(enc, 'matmul_t_q8_vecm', [this.uniform([m, k, n, g.stride]), a, q8.codes, q8.sc, out], g.grid);
		} else if (m >= 64 && this.qSharedOk && this.qShared2Ok) {
			// v2 dès m ≥ 64 : en dessous, la moitié de la tuile de 64 lignes serait du travail perdu.
			this.recordPass(enc, 'matmul_t_q8_shared2', [dims, a, q8.codes, q8.sc, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
		} else if (m >= 32 && this.qSharedOk) {
			this.recordPass(enc, 'matmul_t_q8_shared', [dims, a, q8.codes, q8.sc, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
		} else if (m >= 2) {
			this.recordPass(enc, 'matmul_t_q8_tiled', [dims, a, q8.codes, q8.sc, out], [Math.ceil(Math.ceil(m / 4) / 8), Math.ceil(n / 8), 1]);
		} else {
			this.recordPass(enc, 'matmul_t_q8', [dims, a, q8.codes, q8.sc, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
		}
		trash.push(dims, out);
		return out;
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

	// a·Wᵀ avec relecture, pour N'IMPORTE QUEL handle de poids recMM (q8, q4, K-quant natif, PQ2_0) :
	// l'équivalent de matmulQ8 / matmulQ4 pour les formats natifs.
	async matmulHandle(a: Float32Array, w: GPUAny, m: number, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ab = this.storage(a.byteLength); this.device.queue.writeBuffer(ab, 0, a);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const out = this.recMM(enc, trash, ab, w, m, k, n, false);
		const read = this.device.createBuffer({ size: m * n * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, m * n * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const got = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		this.release([...trash, ab]);
		return got;
	}

	// Contrôle d'une matrice PQ2_0 NATIVE sur ses vrais poids : un GEMV contre la déquantification CPU
	// de lignes échantillonnées — la première, la dernière, celles autour de 65 535 (la grille passe en
	// 2-D au-delà) et 44 au hasard. Sert à la tête du Bonsai (n = 151 669 × k = 2 560), une forme que
	// le gate pq2NativeOk ne couvre pas. Rend null si conforme, sinon la première ligne fautive.
	async checkPq2Matrix(w: { kq: 'PQ2_0'; buf: GPUAny }, blocks: Uint8Array, k: number, n: number): Promise<string | null> {
		const a = Float32Array.from({ length: k }, () => Math.random() * 2 - 1);
		const got = await this.matmulHandle(a, w, 1, k, n);
		const rowBytes = (k / 128) * 34;
		const rows = new Set<number>([0, n - 1, Math.min(n - 1, 65535), Math.min(n - 1, 65536)]);
		for (let i = 0; i < 44; i++) rows.add(Math.floor(Math.random() * n));
		const refs = new Map<number, number>();
		let mx = 0;
		for (const r of rows) {
			const wf = dequantPQ2_0Cpu(blocks.subarray(r * rowBytes, (r + 1) * rowBytes), k / 128);
			let acc = 0;
			for (let i = 0; i < k; i++) acc += a[i] * wf[i];
			refs.set(r, acc);
			mx = Math.max(mx, Math.abs(acc));
		}
		for (const [r, ref] of refs) if (!(Math.abs(got[r] - ref) <= 2e-3 * (mx + 1))) return `ligne ${r} : ${got[r]} au lieu de ${ref}`;
		return null;
	}

	uploadKq<T extends 'Q4_K' | 'Q6_K' | 'PQ2_0'>(type: T, bytes: Uint8Array): { kq: T; buf: GPUAny } {
		const size = Math.ceil(bytes.byteLength / 4) * 4;
		const buf = this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
		if (size === bytes.byteLength) this.device.queue.writeBuffer(buf, 0, bytes);
		else { const t = new Uint8Array(size); t.set(bytes); this.device.queue.writeBuffer(buf, 0, t); }
		return { kq: type, buf };
	}
	// Décodage (m = 1) : GEMV natif. Prefill (m ≥ 2) : la matrice est déquantifiée PUIS requantifiée
	// en int8 dans des tampons de travail (le pool les recycle d'une couche à l'autre) et part dans
	// le GEMM int8 tuilé — le prefill est borné par le calcul, pas par la lecture des poids, et un
	// GEMM K-quant tuilé propre reste à écrire (ROADMAP).
	private recMatmulKq(enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K' | 'PQ2_0'; buf: GPUAny }, m: number, k: number, n: number): GPUAny {
		if (m === 1) {
			const g = this.gemvGrid(n);
			const out = this.storage(n * 4);
			const dims = this.uniform([1, k, n, g.stride]);
			this.recordPass(enc, w.kq === 'Q4_K' ? 'matmul_t_q4k_vec' : w.kq === 'Q6_K' ? 'matmul_t_q6k_vec' : 'matmul_t_pq2_vec', [dims, a, w.buf, out], g.grid);
			trash.push(dims, out);
			return out;
		}
		if (m === 2 && w.kq === 'Q4_K' && this.gemvMOk) {
			const g = this.gemvGrid(n);
			const out = this.storage(2 * n * 4);
			const dims = this.uniform([2, k, n, g.stride]);
			this.recordPass(enc, 'matmul_t_q4k_vec2', [dims, a, w.buf, out], g.grid);
			trash.push(dims, out);
			return out;
		}
		if (m <= 8 && w.kq === 'Q4_K' && this.gemvMOk) {
			const g = this.gemv4Grid(n);
			const out = this.storage(m * n * 4);
			const dims = this.uniform([m, k, n, g.stride]);
			this.recordPass(enc, 'matmul_t_q4k_vecm', [dims, a, w.buf, out], g.grid);
			trash.push(dims, out);
			return out;
		}
		if (w.kq === 'PQ2_0' && this.pq2GemmOk && k % 128 === 0) {
			const out = this.storage(m * n * 4);
			const dims = this.uniform([m, k, n]);
			if (m >= 64 && this.pq2Gemm2Ok) this.recordPass(enc, 'matmul_t_pq2_shared2', [dims, a, w.buf, out], [Math.ceil(n / 128), Math.ceil(m / 64), 1]);
			else this.recordPass(enc, 'matmul_t_pq2_shared', [dims, a, w.buf, out], [Math.ceil(n / 64), Math.ceil(m / 32), 1]);
			trash.push(dims, out);
			return out;
		}
		const nElems = k * n, nBlocks = nElems / WebGpuEngine.BLOCK_ELEMS[w.kq], nGroups = nElems / 32;
		const { f32, codes, sc } = this.kqScratchFor(nElems, trash);
		const pd = this.uniform([nBlocks]);
		this.recordPass(enc, WebGpuEngine.DEQUANT_SHADER[w.kq], [pd, w.buf, f32], this.grid1D(nBlocks));
		enc.clearBuffer(sc, 0, Math.ceil(nGroups / 2) * 4); // quantize_q8 pose les échelles par atomicOr : repartir de zéro
		const pq = this.uniform([nGroups]);
		this.recordPass(enc, 'quantize_q8', [pq, f32, codes, sc], this.grid1D(nGroups));
		trash.push(pd, pq);
		return this.recMatmulQ8(enc, trash, a, { codes, sc }, m, k, n);
	}
	// UN jeu de tampons de travail pour toutes les conversions K-quant → int8 d'un enregistrement :
	// les passes d'un encodeur s'exécutent dans l'ordre, donc le GEMM qui lit la conversion N est
	// terminé avant que la conversion N+1 n'écrive. Allouer par matrice aurait gardé TOUS les
	// intermédiaires jusqu'à la soumission (42 couches × 7 matrices, jusqu'à 105 Mo de f32 chacune).
	// Un tampon trop petit n'est pas détruit tout de suite (des passes enregistrées le lisent) : il
	// part dans `trash`, que release() détruit après la soumission.
	private kqScratch: { f32: GPUAny; codes: GPUAny; sc: GPUAny; cap: number } | null = null;
	private kqScratchFor(nElems: number, trash: GPUAny[]): { f32: GPUAny; codes: GPUAny; sc: GPUAny } {
		if (this.kqScratch && this.kqScratch.cap >= nElems) return this.kqScratch;
		if (this.kqScratch) trash.push(this.kqScratch.f32, this.kqScratch.codes, this.kqScratch.sc);
		const mk = (size: number) => this.device.createBuffer({ size, usage: WebGpuEngine.STORAGE_USAGE });
		this.kqScratch = { f32: mk(nElems * 4), codes: mk(nElems), sc: mk(Math.ceil(nElems / 64) * 4), cap: nElems };
		return this.kqScratch;
	}

	// Grid du GEMV : une ligne de sortie par workgroup, réparti sur DEUX dimensions car `n` atteint
	// 152 064 sur une tête logits — au-delà de maxComputeWorkgroupsPerDimension (65 535). `stride` est
	// passé au shader pour reconstruire la colonne (col = wid.y * stride + wid.x).
	// Grille des GEMV « 4 colonnes » (matmul_t_*_vecm) : ⌈n / 4⌉ workgroups, même foulée 2D.
	private gemv4Grid(n: number): { grid: [number, number, number]; stride: number } {
		return this.gemvGrid(Math.ceil(n / 4));
	}
	private gemvGrid(n: number): { grid: [number, number, number]; stride: number } {
		const stride = 32768;
		return n <= stride
			? { grid: [n, 1, 1], stride }
			: { grid: [stride, Math.ceil(n / stride), 1], stride };
	}

	// GEMV q4/q8 avec readback — pour selfValidate (le chemin chaud passe par recMatmulQ4/Q8).
	async matmulQ4Vec(a: Float32Array, nib: GPUAny, sc: GPUAny, mn: GPUAny, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const g = this.gemvGrid(n);
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([1, k, n, g.stride]));
		const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q4_vec', [dims, this.buf(a, ST), nib, sc, mn, out], g.grid, out, n * 4);
	}
	async matmulQ8Vec(a: Float32Array, codes: GPUAny, sc: GPUAny, k: number, n: number): Promise<Float32Array> {
		const G = globalThis as any;
		const ST = G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST;
		const g = this.gemvGrid(n);
		const dims = this.device.createBuffer({ size: 16, usage: G.GPUBufferUsage.UNIFORM | G.GPUBufferUsage.COPY_DST });
		this.device.queue.writeBuffer(dims, 0, new Uint32Array([1, k, n, g.stride]));
		const out = this.device.createBuffer({ size: n * 4, usage: ST | G.GPUBufferUsage.COPY_SRC });
		return this.run('matmul_t_q8_vec', [dims, this.buf(a, ST), codes, sc, out], g.grid, out, n * 4);
	}

	// Fused int3 matmul recorded into the encoder (weight is a {lo,hi,sc,mn} q3web quad). One kernel
	// for all m (row-guarded) — no tiled/shared variant yet; decode is already bandwidth-bound.
	private recMatmulQ3(enc: GPUAny, trash: GPUAny[], a: GPUAny, q3: GPUAny, m: number, k: number, n: number): GPUAny {
		const dims = this.uniform([m, k, n]);
		const out = this.storage(m * n * 4);
		this.recordPass(enc, 'matmul_t_q3', [dims, a, q3.lo, q3.hi, q3.sc, q3.mn, out], [Math.ceil(m / 8), Math.ceil(n / 8), 1]);
		trash.push(dims, out);
		return out;
	}
	// Dispatch the right matmul for a weight: q3 quad → fused int3; q4 triple → fused int4; q8 pair →
	// fused int8; else f32/f16 buffer. The weight's shape (q3 flag / nib / codes / plain) selects the kernel.
	recMM(enc: GPUAny, trash: GPUAny[], a: GPUAny, w: GPUAny, m: number, k: number, n: number, wF16: boolean): GPUAny {
		if (w && w.kq) return this.recMatmulKq(enc, trash, a, w, m, k, n);
		if (w && w.q3) return this.recMatmulQ3(enc, trash, a, w, m, k, n);
		if (w && w.nib) return this.recMatmulQ4(enc, trash, a, w, m, k, n);
		if (w && w.codes) return this.recMatmulQ8(enc, trash, a, w, m, k, n);
		return this.recMatmulT(enc, trash, a, w, m, k, n, wF16);
	}
	recRmsnorm(enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, rows: number, dim: number, eps: number, onePlus = false): GPUAny {
		// u32[2]=onePlus placeholder at offset 8 is overwritten by the eps float tail; onePlus sits at 12.
		const p = this.uniform([rows, dim, 0, onePlus ? 1 : 0], { offset: 8, value: eps });
		const out = this.storage(rows * dim * 4);
		// Un workgroup PAR LIGNE (rmsnorm_vec) : en décodage il n'y a qu'une ligne, et le kernel
		// une-ligne-par-thread y laissait 63 threads sur 64 inutilisés. La grid vaut `rows`, d'où la
		// garde à 65 535 (limite de workgroups par dimension) — au-delà, retour au kernel par lignes,
		// qui est justement bon dans ce régime (beaucoup de lignes, donc beaucoup de threads utiles).
		if (this.rmsVecOk && rows <= 65535) {
			const shader = (this.hasSubgroups && this.subgroupsOk) ? 'rmsnorm_vec_subgroup' : 'rmsnorm_vec';
			this.recordPass(enc, shader, [p, x, w, out], [rows, 1, 1]);
		} else {
			this.recordPass(enc, 'rmsnorm', [p, x, w, out], [Math.ceil(rows / WG), 1, 1]);
		}
		trash.push(p, out);
		return out;
	}
	// `interleaved` : convention d'appariement des dimensions (0 = rotate_half/HF, 1 = adjacentes/ggml
	// NORM pour les archs llama/mistral/smollm3). Écrit à l'offset 20, juste après le `base` f32.
	recRope(enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, interleaved = false): GPUAny {
		const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
		this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
		const out = this.storage(rows * headDim * 4);
		this.recordPass(enc, 'rope', [p, x, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	// M-RoPE (LLM Qwen2-VL) : `pos` = buffer GPU de triplets u32 (t, h, w) par token, `sections` =
	// tailles [t, h, w] → bornes cumulées c0/c1 dans l'uniform.
	private recRopeMrope(enc: GPUAny, trash: GPUAny[], x: GPUAny, pos: GPUAny, rows: number, headDim: number, nHeads: number, base: number, sections: number[]): GPUAny {
		const c0 = sections[0], c1 = sections[0] + sections[1];
		const p = this.uniform([rows, headDim, nHeads, c0, c1], { offset: 20, value: base });
		const out = this.storage(rows * headDim * 4);
		this.recordPass(enc, 'rope_mrope', [p, x, pos, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	// Upload (une fois par forward) des buffers annexes du RoPE si le cfg en porte — positions 3D
	// M-RoPE (qwen2vl) et/ou facteurs de fréquence (llama3). Appelé par les trois forwards
	// résidents avant la boucle de couches ; no-op pour les archs qui n'en portent pas.
	private preparePositions(cfg: LayerCfg, trash: GPUAny[]): void {
		if (cfg.positions && cfg.mropeSections) {
			const b = this.storage(cfg.positions.byteLength);
			this.device.queue.writeBuffer(b, 0, cfg.positions);
			trash.push(b);
			cfg._posGpu = b;
		}
		if (cfg.ropeFactors) {
			const b = this.storage(cfg.ropeFactors.byteLength);
			this.device.queue.writeBuffer(b, 0, cfg.ropeFactors);
			trash.push(b);
			cfg._ffGpu = b;
		}
	}
	// RoPE 2D (ViT Qwen2-VL) : `pos` = paires u32 (h, w) par patch (CPU Uint32Array ou buffer GPU).
	private recRope2d(enc: GPUAny, trash: GPUAny[], x: GPUAny, pos: GPUAny, rows: number, headDim: number, nHeads: number, base: number): GPUAny {
		const p = this.uniform([rows, headDim, nHeads, 0], { offset: 16, value: base });
		const out = this.storage(rows * headDim * 4);
		this.recordPass(enc, 'rope_2d', [p, x, pos, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	// RoPE à facteurs de fréquence (buffer GPU ff [headDim/2]) — même packing que recRope.
	recRopeFactors(enc: GPUAny, trash: GPUAny[], x: GPUAny, ff: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, interleaved = false): GPUAny {
		const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
		this.device.queue.writeBuffer(p, 20, new Uint32Array([interleaved ? 1 : 0]));
		const out = this.storage(rows * headDim * 4);
		this.recordPass(enc, 'rope_factors', [p, x, ff, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	recAttention(enc: GPUAny, trash: GPUAny[], q: GPUAny, k: GPUAny, v: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale?: number, softcap = 0, window = 0): GPUAny {
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const out = this.storage(nTokens * nHeads * headDim * 4);
		// Trois kernels, une seule math. Décodage (peu de (token, tête) → l'ancien kernel n'occupait
		// que nTokens·nHeads lanes) : un workgroup PAR (token, tête), softmax en ligne — le coût par
		// token restait linéaire en contexte mais tournait sur ~1 % du GPU (1 t/s mobile à contexte
		// long). Prefill : un workgroup par TUILE DE 4 REQUÊTES, qui amortit le balayage de K/V sur
		// les 4 — là l'occupation n'a jamais manqué, c'est la réutilisation (attention mesurée à
		// 60,5 % du prefill le 16/08). Repli commun sur le kernel thread-par-tête, correct partout.
		// attnDecodeOk / attnPrefillOk : repli automatique si le gate à forme réelle a échoué sur ce
		// GPU (?attndecode=0 et ?attnprefill=0 forcent, pour départager en A/B).
		if (this.attnDecodeOk && nTokens * nHeads < 256 && headDim <= 128) {
			this.recordPass(enc, 'attention_decode', [p, q, k, v, out], [nTokens * nHeads, 1, 1]);
		} else if (this.attnPrefillOk && headDim <= 128) {
			this.recordPass(enc, 'attention_prefill', [p, q, k, v, out], [Math.ceil(nTokens / 4) * nHeads, 1, 1]);
		} else if (this.attnWideOk && headDim > 128 && headDim <= 512 && headDim % 4 === 0 && nTokens * nHeads <= WebGpuEngine.MAX_WG_DIM) {
			this.recordPass(enc, 'attention_wide', [p, q, k, v, out], [nTokens * nHeads, 1, 1]);
		} else {
			this.recordPass(enc, 'attention', [p, q, k, v, out], [Math.ceil((nTokens * nHeads) / WG), 1, 1]);
		}
		trash.push(p, out);
		return out;
	}
	// Quantize `rows` new K/V rows (f32 src) into the persistent int8 cache + f32 scales at row
	// offset. Writes into the PERSISTENT buffers (not trash) — only the uniform is transient.
	private recQuantizeKv(enc: GPUAny, trash: GPUAny[], src: GPUAny, codes: GPUAny, scales: GPUAny, rows: number, nKvHeads: number, headDim: number, rowOffset: number): void {
		const p = this.uniform([rows, nKvHeads, headDim, rowOffset]);
		this.recordPass(enc, 'quantize_kv', [p, src, codes, scales], this.grid1D(rows * nKvHeads));
		trash.push(p);
	}
	// Attention over the int8 KV cache (codes + scales), fused dequant. Mirrors recAttention's packing.
	private recAttentionQ8(enc: GPUAny, trash: GPUAny[], q: GPUAny, kc: GPUAny, ks: GPUAny, vc: GPUAny, vs: GPUAny, nTokens: number, nHeads: number, nKvHeads: number, headDim: number, kvLen: number, pastLen: number, scale?: number, softcap = 0, window = 0): GPUAny {
		const p = this.attnUniform(nTokens, nHeads, nKvHeads, headDim, kvLen, pastLen, scale ?? 1 / Math.sqrt(headDim), softcap, window);
		const out = this.storage(nTokens * nHeads * headDim * 4);
		// Même bascule décodage/prefill (+ replis attnDecodeOk / attnPrefillOk) que recAttention —
		// voir là-bas. Le tuilage compte encore plus ici : le cache int8 est le chemin des contextes
		// LONGS, où le balayage de K/V est justement le poste dominant.
		if (this.attnDecodeOk && nTokens * nHeads < 256 && headDim <= 128) {
			this.recordPass(enc, 'attention_decode_q8kv', [p, q, kc, ks, vc, vs, out], [nTokens * nHeads, 1, 1]);
		} else if (this.attnPrefillOk && headDim <= 128) {
			this.recordPass(enc, 'attention_prefill_q8kv', [p, q, kc, ks, vc, vs, out], [Math.ceil(nTokens / 4) * nHeads, 1, 1]);
		} else {
			this.recordPass(enc, 'attention_q8kv', [p, q, kc, ks, vc, vs, out], [Math.ceil((nTokens * nHeads) / WG), 1, 1]);
		}
		trash.push(p, out);
		return out;
	}
	private recAddBias(enc: GPUAny, trash: GPUAny[], x: GPUAny, bias: GPUAny, rows: number, cols: number): GPUAny {
		const p = this.uniform([rows, cols]);
		const out = this.storage(rows * cols * 4);
		this.recordPass(enc, 'addbias', [p, x, bias, out], this.grid1D(rows * cols));
		trash.push(p, out);
		return out;
	}
	recBinary(enc: GPUAny, trash: GPUAny[], name: string, a: GPUAny, b: GPUAny, len: number): GPUAny {
		const out = this.storage(len * 4);
		this.recordPass(enc, name, [a, b, out], this.grid1D(len));
		trash.push(out);
		return out;
	}
	// NB : recMM, recRmsnorm, recRope*, recAttention, recBinary, recScale, storage, uniform,
	// recordPass, release, grid1D et readBack sont PUBLICS : les modèles à graphe propre
	// (gemma4Model.ts) composent leur forward avec ces briques au lieu de grossir recordLayerKV.
	// Qwen 3.5 (qwen35Model.ts) : conv causale k=4 + SiLU sur T tokens, état [3, C] mis à jour en place.
	// `snap` + `snapT` : instantané de l'état après le token snapT (décodage spéculatif) ; sans
	// instantané, snapT = 0xFFFFFFFF et `snap` est un tampon factice (la liaison est obligatoire).
	private dummySnap: GPUAny = null;
	private snapOrDummy(snap?: GPUAny): GPUAny {
		if (snap) return snap;
		if (!this.dummySnap) this.dummySnap = this.device.createBuffer({ size: 16, usage: WebGpuEngine.STORAGE_USAGE });
		return this.dummySnap;
	}
	recQwen35Conv(enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, state: GPUAny, T: number, C: number, snap?: GPUAny, snapT = 0xFFFFFFFF): GPUAny {
		const p = this.uniform([T, C, snap ? snapT : 0xFFFFFFFF]);
		const out = this.storage(T * C * 4);
		this.recordPass(enc, 'qwen35_conv_batch', [p, x, w, state, out, this.snapOrDummy(snap)], this.grid1D(C));
		trash.push(p, out);
		return out;
	}
	// Gated DeltaNet sur T tokens : état S [Hv, S, S] mis à jour en place ; sortie [T, Hv, S].
	recQwen35Gdn(enc: GPUAny, trash: GPUAny[], conv: GPUAny, alpha: GPUAny, beta: GPUAny, dt: GPUAny, A: GPUAny, state: GPUAny, T: number, Hv: number, Hk: number, S: number, convStride: number, kOff: number, vOff: number, eps: number, snap?: GPUAny, snapT = 0xFFFFFFFF): GPUAny {
		// 9 champs (36 o) : l'uniforme de 32 o d'uniform() ne suffit plus → tampon de 48 o.
		const p = this.uniformOf(48);
		this.device.queue.writeBuffer(p, 0, new Uint32Array([T, Hv, Hk, S, convStride, kOff, vOff]));
		this.device.queue.writeBuffer(p, 28, new Float32Array([eps]));
		this.device.queue.writeBuffer(p, 32, new Uint32Array([snap ? snapT : 0xFFFFFFFF]));
		const out = this.storage(T * Hv * S * 4);
		this.recordPass(enc, 'qwen35_gdn_batch', [p, conv, alpha, beta, dt, A, state, out, this.snapOrDummy(snap)], [Hv, 1, 1]);
		trash.push(p, out);
		return out;
	}
	// Rotation de Hadamard d'entrée d'un poids replié (cf. wgsl/quant.ts hadamard_rows) : [T, W] → [T, W].
	// perm : réordonnancement « gdn_v_grouped » de ssm_out ({ hd, nk, rep }), sinon identité.
	recHadamard(enc: GPUAny, trash: GPUAny[], x: GPUAny, T: number, W: number, signs: GPUAny, perm?: { hd: number; nk: number; rep: number }): GPUAny {
		if (W % 1024 !== 0) throw new Error(`Hadamard : largeur ${W} non multiple de 1 024`);
		const p = this.uniform([T, W, perm?.hd ?? 1, perm?.nk ?? 1, perm?.rep ?? 1]);
		const out = this.storage(T * W * 4);
		if (this.fwhtOk) this.recordPass(enc, 'hadamard_rows', [p, x, signs, out], [W / 1024, T, 1]);
		else this.recordPass(enc, 'hadamard_rows_naive', [p, x, signs, out], this.grid1D(T * W));
		trash.push(p, out);
		return out;
	}
	recRopePartial(enc: GPUAny, trash: GPUAny[], x: GPUAny, rows: number, headDim: number, nHeads: number, pastLen: number, base: number, nRot: number): GPUAny {
		const p = this.uniform([rows, headDim, nHeads, pastLen], { offset: 16, value: base });
		this.device.queue.writeBuffer(p, 20, new Uint32Array([nRot]));
		const out = this.storage(rows * headDim * 4);
		this.recordPass(enc, 'rope_partial', [p, x, out], [Math.ceil(rows / WG), 1, 1]);
		trash.push(p, out);
		return out;
	}
	// RMSNorm groupée : x [rows, dim] normé par segments de dim/groups, poids complet [dim].
	recRmsnormGrouped(enc: GPUAny, trash: GPUAny[], x: GPUAny, w: GPUAny, rows: number, dim: number, groups: number, eps: number): GPUAny {
		const p = this.uniform([rows, dim, groups], { offset: 12, value: eps });
		const out = this.storage(rows * dim * 4);
		this.recordPass(enc, 'rmsnorm_grouped', [p, x, w, out], [rows * groups, 1, 1]);
		trash.push(p, out);
		return out;
	}

	// ── MoE ───────────────────────────────────────────────────────────────────────────────────
	// Routage : logits [T, E] → ids u32 [T, K] et poids f32 [T, K] (softmax sur les K retenus × scale).
	recMoeRoute(enc: GPUAny, trash: GPUAny[], logits: GPUAny, T: number, E: number, K: number, scale = 1): { ids: GPUAny; w: GPUAny } {
		if (K > 16) throw new Error(`MoE : K = ${K} > 16 non géré par moe_route`);
		const p = this.uniform([T, E, K], { offset: 12, value: scale });
		const ids = this.storage(T * K * 4), w = this.storage(T * K * 4);
		this.recordPass(enc, 'moe_route', [p, logits, ids, w], [Math.ceil(T / 64), 1, 1]);
		trash.push(p, ids, w);
		return { ids, w };
	}
	// GEMV d'experts : pour chaque case (T·K), y[case] = W[ids[case]] · a[case / aDiv]. W = tenseur
	// K-quant natif [E][n][k] ; aDiv = K quand toutes les cases d'un token lisent x[t] (gate/up), 1
	// quand chaque case a sa propre entrée (down). Rend [slots, n].
	recMoeGemv(enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K'; buf: GPUAny }, ids: GPUAny, slots: number, aDiv: number, k: number, n: number): GPUAny {
		const g = this.gemvGrid(n);
		const out = this.storage(slots * n * 4);
		const dims = this.uniform([aDiv, k, n, g.stride]);
		this.recordPass(enc, w.kq === 'Q4_K' ? 'moe_q4k_vec' : 'moe_q6k_vec', [dims, a, w.buf, out, ids], [g.grid[0], g.grid[1], slots]);
		trash.push(dims, out);
		return out;
	}
	// Cases triées par expert : perm [S] (ordre stable) et off [E+1].
	recMoeGroup(enc: GPUAny, trash: GPUAny[], ids: GPUAny, S: number, E: number): { perm: GPUAny; off: GPUAny } {
		if (E > 512) throw new Error(`MoE : E = ${E} > 512 non géré par moe_group`);
		const p = this.uniform([S, E]);
		const perm = this.storage(S * 4), off = this.storage((E + 1) * 4);
		this.recordPass(enc, 'moe_group', [p, ids, perm, off], [1, 1, 1]);
		trash.push(p, perm, off);
		return { perm, off };
	}
	// GEMM groupé : même contrat que recMoeGemv (rend [S, n]), une tuile de poids pour 32 cases d'un
	// même expert. maxRows = plafond de cases par expert (T : un token ne choisit un expert qu'une fois).
	recMoeGemm(enc: GPUAny, trash: GPUAny[], a: GPUAny, w: { kq: 'Q4_K' | 'Q6_K'; buf: GPUAny }, grp: { perm: GPUAny; off: GPUAny }, S: number, E: number, maxRows: number, aDiv: number, k: number, n: number): GPUAny {
		const out = this.storage(S * n * 4);
		const dims = this.uniform([S, k, n, aDiv]);
		this.recordPass(enc, w.kq === 'Q4_K' ? 'moe_q4k_grouped' : 'moe_q6k_grouped', [dims, a, w.buf, out, grp.perm, grp.off], [Math.ceil(n / 64), Math.ceil(maxRows / 32), E]);
		trash.push(dims, out);
		return out;
	}
	recMoeSum(enc: GPUAny, trash: GPUAny[], y: GPUAny, w: GPUAny, T: number, K: number, d: number): GPUAny {
		const p = this.uniform([T, K, d]);
		const out = this.storage(T * d * 4);
		this.recordPass(enc, 'moe_sum', [p, y, w, out], this.grid1D(T * d));
		trash.push(p, out);
		return out;
	}

	// Shortconv LFM sur T jetons pour les modèles à graphe propre (lfm3Model.ts) : batchée dès que
	// T ≥ LC-1 (gate lfm2BatchOk), sinon déroulée jeton par jeton — le kernel mono-jeton lit SA
	// ligne en tête de tampon, chaque ligne de bcx [T][3D] est donc recopiée à part. L'état
	// stateBuf [(LC-1)·D] persiste (mis à jour en place, jamais mis au trash).
	recShortConv(enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number, T: number): GPUAny {
		if (T >= LC - 1 && this.lfm2BatchOk) return this.recLfm2ShortConvBatch(enc, trash, bcx, stateBuf, wConv, D, LC, T);
		if (T === 1) return this.recLfm2ShortConv(enc, trash, bcx, stateBuf, wConv, D, LC);
		const out = this.storage(T * D * 4); trash.push(out);
		for (let t = 0; t < T; t++) {
			const row = this.storage(3 * D * 4); trash.push(row);
			enc.copyBufferToBuffer(bcx, t * 3 * D * 4, row, 0, 3 * D * 4);
			const o = this.recLfm2ShortConv(enc, trash, row, stateBuf, wConv, D, LC);
			enc.copyBufferToBuffer(o, 0, out, t * D * 4, D * 4);
		}
		return out;
	}

	// o = x · sigmoid(g[i / hd]) — porte scalaire par (token, tête), Spark-X2.5. g [T·H].
	recHeadGate(enc: GPUAny, trash: GPUAny[], x: GPUAny, g: GPUAny, len: number, hd: number): GPUAny {
		const p = this.uniform([len, hd]);
		const out = this.storage(len * 4);
		this.recordPass(enc, 'head_gate', [p, x, g, out], this.grid1D(len));
		trash.push(p, out);
		return out;
	}
	recScale(enc: GPUAny, trash: GPUAny[], x: GPUAny, s: number, len: number): GPUAny {
		const p = this.uniform([len], { offset: 4, value: s });
		const out = this.storage(len * 4);
		this.recordPass(enc, 'scale', [p, x, out], this.grid1D(len));
		trash.push(p, out);
		return out;
	}
	// LFM2 shortconv ENREGISTRÉE (chemin résident) : même shader que lfm2ShortConv mais l'état
	// `stateBuf` reste sur le GPU (mis à jour in-place par le shader) et n'est PAS mis au trash.
	private recLfm2ShortConv(enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number): GPUAny {
		const p = this.uniform([D, LC]);
		const out = this.storage(D * 4);
		this.recordPass(enc, 'lfm2_shortconv', [p, bcx, wConv, stateBuf, out], this.grid1D(D));
		trash.push(p, out); // stateBuf persiste
		return out;
	}

	// Records one full pre-norm transformer layer (with KV cache + GQA) into `enc`, all on the
	// GPU. `kBuf`/`vBuf` are this layer's PERSISTENT cache (capacity ≥ pastLen+seq rows of
	// kvDim): the freshly-projected, RoPE'd K and V for the new tokens are copied in at row
	// offset `pastLen`, then attention reads the whole [0, pastLen+seq) range. Returns the
	// output hidden-state buffer (the next layer's input).
	private recordLayerKV(enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: LayerCfg, w: LayerWeightsGpu, pastLen: number, kv: KvEntry): GPUAny {
		const kBuf = kv.k, vBuf = kv.v;
		const { seq, d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const kvLen = pastLen + seq;
		const f16 = w.matF16 === true; // f16 projection matrices → f16 matmul (q4 triples auto-detected)
		const qDim = nHeads * headDim; // == d for Qwen/Llama; differs for Gemma2 (key_length ≠ d/nHeads)
		const onePlus = cfg.rmsGainOnePlus === true;
		const softcap = cfg.attnLogitSoftcap ?? 0;
		const actName = cfg.act === 'gelu' ? 'geglu' : 'swiglu';
		const n1 = this.recRmsnorm(enc, trash, x, w.attnNorm, seq, d, eps, onePlus);
		let qP = this.recMM(enc, trash, n1, w.wq, seq, d, qDim, f16);
		let kP = this.recMM(enc, trash, n1, w.wk, seq, d, kvDim, f16);
		let vP = this.recMM(enc, trash, n1, w.wv, seq, d, kvDim, f16);
		if (w.bq) qP = this.recAddBias(enc, trash, qP, w.bq, seq, qDim);
		if (w.bk) kP = this.recAddBias(enc, trash, kP, w.bk, seq, kvDim);
		if (w.bv) vP = this.recAddBias(enc, trash, vP, w.bv, seq, kvDim);
		// QK-Norm (Qwen3/Gemma3) : RMSNorm par tête avant le RoPE.
		if (w.qNorm) qP = this.recRmsnorm(enc, trash, qP, w.qNorm, seq * nHeads, headDim, eps, onePlus);
		if (w.kNorm) kP = this.recRmsnorm(enc, trash, kP, w.kNorm, seq * nKvHeads, headDim, eps, onePlus);
		// M-RoPE (qwen2vl) si positions 3D ; RoPE à facteurs (llama3) si rope_freqs ; sinon RoPE 1D
		// standard — le chemin chaud des archs existantes est inchangé.
		const posGpu = cfg._posGpu, ffGpu = cfg._ffGpu;
		// NoPE (SmolLM3) : la couche saute le RoPE — q/k passent tels quels (c'est ce qui donne au
		// modèle son extrapolation en contexte long). Toutes les autres archis : skipRope absent.
		// `cfg.ropeInterleaved` : convention d'appariement (paires adjacentes de ggml vs rotate_half).
		// Elle n'était PAS transmise ici — le commutateur `?ropenorm=1`, censé lire les poids llama
		// tels quels avec le kernel à paires adjacentes, laissait donc le kernel rotate_half tourner
		// des poids non dé-permutés : un opt-in qui ne commutait rien et produisait silencieusement
		// des sorties fausses (corrélation 0,83 contre 1,00 en défaut, mesuré). Transmise, la voie
		// devient réellement équivalente — c'est aussi elle qui rendra les BRIK quantifiés de la
		// famille llama chargeables (leur layout SoA interdit la réécriture par lignes).
		const inter = cfg.ropeInterleaved === true;
		const doRope = (x: GPUAny, rows: number, nH: number): GPUAny =>
			cfg.skipRope ? x
			: posGpu ? this.recRopeMrope(enc, trash, x, posGpu, rows, headDim, nH, ropeTheta, cfg.mropeSections!)
			: ffGpu ? this.recRopeFactors(enc, trash, x, ffGpu, rows, headDim, nH, pastLen, ropeTheta, inter)
			: this.recRope(enc, trash, x, rows, headDim, nH, pastLen, ropeTheta, inter);
		const q = doRope(qP, seq * nHeads, nHeads);
		const newK = doRope(kP, seq * nKvHeads, nKvHeads);
		// Append the new tokens' K/V into the persistent cache at row offset pastLen, then attend.
		let attn: GPUAny;
		if (kv.kScale) {
			// q8 KV: quantize the new rows into the int8 cache (+ per-(row,head) scale), attend in place.
			this.recQuantizeKv(enc, trash, newK, kBuf, kv.kScale, seq, nKvHeads, headDim, pastLen);
			this.recQuantizeKv(enc, trash, vP, vBuf, kv.vScale, seq, nKvHeads, headDim, pastLen);
			attn = this.recAttentionQ8(enc, trash, q, kBuf, kv.kScale, vBuf, kv.vScale, seq, nHeads, nKvHeads, headDim, kvLen, pastLen, cfg.attnScale, softcap, cfg.window ?? 0);
		} else {
			// f32 KV: raw copy (kvDim*4 is 4-aligned), attend f32. Capacity ensured ≥ kvLen by caller.
			const rowBytes = kvDim * 4;
			enc.copyBufferToBuffer(newK, 0, kBuf, pastLen * rowBytes, seq * rowBytes);
			enc.copyBufferToBuffer(vP, 0, vBuf, pastLen * rowBytes, seq * rowBytes);
			attn = this.recAttention(enc, trash, q, kBuf, vBuf, seq, nHeads, nKvHeads, headDim, kvLen, pastLen, cfg.attnScale, softcap, cfg.window ?? 0);
		}
		let proj = this.recMM(enc, trash, attn, w.wo, seq, qDim, d, f16);
		// Gemma2 sandwich: RMSNorm the attn sub-block output before the residual add.
		if (w.postAttnNorm) proj = this.recRmsnorm(enc, trash, proj, w.postAttnNorm, seq, d, eps, onePlus);
		const h = this.recBinary(enc, trash, 'add', x, proj, seq * d);
		const n2 = this.recRmsnorm(enc, trash, h, w.ffnNorm, seq, d, eps, onePlus);
		const gate = this.recMM(enc, trash, n2, w.wgate, seq, d, ffn, f16);
		const up = this.recMM(enc, trash, n2, w.wup, seq, d, ffn, f16);
		const g = this.recBinary(enc, trash, actName, gate, up, seq * ffn);
		let down = this.recMM(enc, trash, g, w.wdown, seq, ffn, d, f16);
		if (w.postFfnNorm) down = this.recRmsnorm(enc, trash, down, w.postFfnNorm, seq, d, eps, onePlus);
		return this.recBinary(enc, trash, 'add', h, down, seq * d);
	}

	// ── Persistent per-layer KV cache (GPU) for the resident path ───────────────
	// When kvQuant is true the cache is int8 (k/v) + per-(row,head) f32 scales (kScale/vScale) —
	// ÷~4 the VRAM of f32 → ~4× more context fits. Else f32 (no scales). Switching mode resets it.
	private kvGpu = new Map<number, KvEntry>();
	// GPU top-k sampling health (set by selfValidate at load): false → the chat loop uses the CPU
	// full-vocab sampling fallback instead of decodeTopKQ8. Never blocks a model from loading.
	topKOk = true;

	private kvSession = '';
	// Off by default (f32 KV, unchanged behaviour). Opt-in via setKvQuant → int8 KV, ÷~4 VRAM,
	// ~4× more context, near-f16 quality. Gated by the q8-KV selfValidate check below.
	kvQuant = false;

	// Switch the KV cache precision (q8 ⇄ f32). Resets the cache (layouts differ); weights stay.
	setKvQuant(q8: boolean): void {
		if (this.kvQuant === q8) return;
		this.kvQuant = q8;
		this.resetKvGpu();
	}

	// Public (sans `private`) : selfValidate.ts l'appelle.
	resetKvGpu(): void {
		for (const e of this.kvGpu.values()) { e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.(); }
		this.kvGpu.clear();
		this.kvSession = '';
		// Free the scratch pool too — it's reused within a generation's decode loop, but bounded
		// per generation so a long prompt's big prefill buffers don't linger across messages.
		for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
		this.bufferPool.clear();
	}

	// Public: drop the GPU KV cache (called between generations; weights stay resident).
	clearKvCache(): void { this.resetKvGpu(); }

	// Ensure layer `layer`'s KV buffers hold at least `rows` rows of `kvDim`. Grows (alloc +
	// GPU-side copy of the old contents) in ≥1024-row steps so growth is rare and never touches
	// the CPU. Returns the (possibly new) buffers.
	private ensureKv(layer: number, rows: number, kvDim: number, nKvHeads: number): KvEntry {
		const e = this.kvGpu.get(layer);
		if (e && e.cap >= rows) return e;
		const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
		const q8 = this.kvQuant;
		// q8: int8 codes (1 byte/elem) + f32 scale per (row, head). f32: 4 bytes/elem, no scales.
		const k = this.storage(cap * kvDim * (q8 ? 1 : 4));
		const v = this.storage(cap * kvDim * (q8 ? 1 : 4));
		const kScale = q8 ? this.storage(cap * nKvHeads * 4) : undefined;
		const vScale = q8 ? this.storage(cap * nKvHeads * 4) : undefined;
		if (e) {
			const enc = this.device.createCommandEncoder();
			enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * (q8 ? 1 : 4));
			enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * (q8 ? 1 : 4));
			if (q8 && e.kScale) {
				enc.copyBufferToBuffer(e.kScale, 0, kScale, 0, e.cap * nKvHeads * 4);
				enc.copyBufferToBuffer(e.vScale, 0, vScale, 0, e.cap * nKvHeads * 4);
			}
			this.device.queue.submit([enc.finish()]);
			e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.();
		}
		const ne: KvEntry = { k, v, cap, kScale, vScale };
		this.kvGpu.set(layer, ne);
		return ne;
	}

	// GPU-resident forward over the token sequence: embed buffer → every layer → final norm,
	// recorded into a single command encoder, ONE submit, ONE readback of the last token's
	// hidden state ([d] f32). Handles both prefill (pastLen 0, seq = promptLen) and decode
	// (seq 1) — the KV cache persists per layer keyed by `sessionId`, reset when the session
	// changes or pastLen is 0.
	async runDecodeGpu(embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string): Promise<Float32Array> {
		const { seq, d, nKvHeads, headDim, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const kvLen = pastLen + seq;
		if (sessionId !== this.kvSession || pastLen === 0) {
			// pastLen > 0 sur une session que l'engine ne connaît pas = le caller croit réutiliser un
			// cache qui n'existe plus (reset intervenu ?) → l'attention lirait des K/V vides. On
			// continue (sortie fausse mais non fatale) en le disant très fort.
			if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
			this.resetKvGpu();
			this.kvSession = sessionId;
		}
		for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

		const trash: GPUAny[] = [];
		this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
		const enc = this.device.createCommandEncoder();
		let x = this.storage(embeds.byteLength);
		this.device.queue.writeBuffer(x, 0, embeds);
		trash.push(x);
		for (let i = 0; i < layers.length; i++) {
			const kv = this.kvGpu.get(i)!;
			x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		}
		const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
		const lastRow = this.storage(d * 4);
		enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
		this.device.queue.submit([enc.finish()]);
		const out = await this.readBack(lastRow, d * 4);
		trash.push(lastRow);
		this.release(trash); // scratch back to the pool (GPU done after the readback above)
		return out;
	}

	// Fused decode + logit projection: the layer stack + final norm + the Q8 lm_head over the whole
	// vocab, ALL recorded into ONE command encoder → ONE submit → ONE readback (the logits). This
	// replaces runDecodeGpu (reads the hidden state back) + a separate projection submit for the chat
	// decode path: 2 GPU↔CPU syncs/token become 1. On a mobile tiler the per-token cost is the flush
	// each sync forces, NOT the bytes — so collapsing two syncs into one is the real win. The hidden
	// state never leaves the GPU. Same numbers as the two-step path.
	// projTiles : tuiles de la projection logits — `w` est un handle recMM ({codes,sc} q8 OU
	// {nib,sc,mn} q4 : les embeddings int4 du tier q4 projettent en q4 natif, ½ VRAM).
	async decodeLogitsQ8(embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number): Promise<Float32Array> {
		const G = globalThis as any;
		const { seq, d, nKvHeads, headDim, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const kvLen = pastLen + seq;
		if (sessionId !== this.kvSession || pastLen === 0) {
			// pastLen > 0 sur une session que l'engine ne connaît pas = le caller croit réutiliser un
			// cache qui n'existe plus (reset intervenu ?) → l'attention lirait des K/V vides. On
			// continue (sortie fausse mais non fatale) en le disant très fort.
			if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
			this.resetKvGpu();
			this.kvSession = sessionId;
		}
		for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

		const trash: GPUAny[] = [];
		this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
		const enc = this.device.createCommandEncoder();
		let x = this.storage(embeds.byteLength);
		this.device.queue.writeBuffer(x, 0, embeds);
		trash.push(x);
		for (let i = 0; i < layers.length; i++) {
			const kv = this.kvGpu.get(i)!;
			x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		}
		const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
		// Last token's hidden row stays on the GPU and feeds the projection directly (no readback).
		const lastRow = this.storage(d * 4);
		enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
		trash.push(lastRow);
		const logits = this.storage(vocab * 4);
		trash.push(logits);
		for (const t of projTiles) {
			const tileLogits = this.recMM(enc, trash, lastRow, t.w, 1, d, t.rows, false);
			enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
		}
		const read = this.device.createBuffer({ size: vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(logits, 0, read, 0, vocab * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Float32Array(read.getMappedRange().slice(0));
		read.unmap();
		read.destroy();
		this.release(trash);
		return out;
	}

	// Same forward+projection as decodeLogitsQ8, but the sampling PRE-work happens on the GPU:
	// softcap (Gemma, cap>0) → repetition penalty (deduped recent ids) → top-K selection. Only
	// K ids + K values are read back (~512 o vs ~600 Ko for the full vocab — the per-token
	// readback was the decode floor on mobile). Values come back sorted descending; the CPU then
	// finishes with temperature/top-p over these candidates (sampleFromTopK), which is EXACTLY
	// what it did over the full vector (top-K here ⊇ sampling top-k).
	async decodeTopKQ8(embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], pastLen: number, finalNorm: GPUAny, sessionId: string, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number, recent: number[], penalty: number, softcap: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
		const G = globalThis as any;
		const { seq, d, nKvHeads, headDim, eps } = cfg;
		const kvDim = nKvHeads * headDim;
		const kvLen = pastLen + seq;
		if (sessionId !== this.kvSession || pastLen === 0) {
			if (pastLen > 0) console.error(`[kv] session "${sessionId}" inconnue avec pastLen=${pastLen} : cache perdu, sortie invalide. Le caller doit repartir de pastLen 0.`);
			this.resetKvGpu();
			this.kvSession = sessionId;
		}
		for (let i = 0; i < layers.length; i++) this.ensureKv(i, kvLen, kvDim, nKvHeads);

		// Chronométrage interne (?timing=1) : le PREMIER appel d'une session coûtait 12,8 s sur un 7B
		// contre ~96 ms ensuite, poids déjà en VRAM. On sépare l'ENREGISTREMENT des passes (où le
		// driver compile les pipelines WGSL au premier usage) de l'exécution GPU (submit → readback).
		const TT = WebGpuEngine.timingOn ? (label: string, t0: number) => console.info(`[timing:gpu] ${label} ${(performance.now() - t0).toFixed(0)} ms`) : null;
		let tt = performance.now();
		const trash: GPUAny[] = [];
		this.preparePositions(cfg, trash); // M-RoPE (qwen2vl) : positions 3D uploadées une fois
		const enc = this.device.createCommandEncoder();
		let x = this.storage(embeds.byteLength);
		this.device.queue.writeBuffer(x, 0, embeds);
		trash.push(x);
		for (let i = 0; i < layers.length; i++) {
			const kv = this.kvGpu.get(i)!;
			x = this.recordLayerKV(enc, trash, x, layerCfg(cfg, seq, i, this.swaOk), layers[i], pastLen, kv);
		}
		const normed = this.recRmsnorm(enc, trash, x, finalNorm, seq, d, eps, cfg.rmsGainOnePlus === true);
		const lastRow = this.storage(d * 4);
		enc.copyBufferToBuffer(normed, (seq - 1) * d * 4, lastRow, 0, d * 4);
		trash.push(lastRow);
		const logits = this.storage(vocab * 4);
		trash.push(logits);
		for (const t of projTiles) {
			const tileLogits = this.recMM(enc, trash, lastRow, t.w, 1, d, t.rows, false);
			enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
		}
		// Sampling pre-work, recorded in the SAME submit — mirrors the CPU order exactly.
		if (softcap && softcap > 0) {
			const p = this.uniform([vocab], { offset: 4, value: softcap });
			this.recordPass(enc, 'softcap_logits', [p, logits], this.grid1D(vocab));
			trash.push(p);
		}
		if (penalty && penalty !== 1 && recent.length) {
			const ids = Uint32Array.from(recent);
			const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
			const p = this.uniform([ids.length], { offset: 4, value: penalty });
			this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
			trash.push(p, idsBuf);
		}
		const out = this.storage(K * 2 * 4); // [K ids u32 | K vals f32-bits]
		trash.push(out);
		{
			const p = this.uniform([vocab, K]);
			this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]);
			trash.push(p);
		}
		const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
		TT?.('enregistrement des passes (compilation des pipelines incluse)', tt); tt = performance.now();
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		TT?.('execution GPU (submit + readback)', tt);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap();
		read.destroy();
		this.release(trash);
		return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
	}

	// ── APPELS PAR LOTS : plusieurs séquences décodées dans la MÊME passe ─────────────────────────
	// Chaque séquence a son propre cache KV (un « contexte ») ; le préremplissage d'une séquence
	// réutilise le chemin habituel après useKvContext(id). Le décodage groupé fait ensuite UNE passe
	// pour B séquences : matmuls, normes, FFN et tête sur B lignes (GEMV multi-lignes : les poids sont
	// lus une fois), RoPE et attention séquence par séquence (position et cache propres à chacune).
	private kvStore = new Map<string, Map<number, KvEntry>>();
	private kvCtxId = '';
	// Bascule le cache KV courant sur le contexte `id` (créé vide au besoin), sans détruire les autres.
	useKvContext(id: string): void {
		if (id === this.kvCtxId) return;
		this.kvStore.set(this.kvCtxId, this.kvGpu);
		this.kvGpu = this.kvStore.get(id) ?? new Map();
		this.kvStore.delete(id);
		this.kvCtxId = id;
		this.kvSession = id;
	}
	// Libère tous les contextes de lot et revient au contexte par défaut.
	dropKvContexts(): void {
		this.useKvContext('');
		for (const m of this.kvStore.values()) for (const e of m.values()) { e.k.destroy?.(); e.v.destroy?.(); e.kScale?.destroy?.(); e.vScale?.destroy?.(); }
		this.kvStore.clear();
	}
	private kvMapFor(id: string): Map<number, KvEntry> {
		if (id === this.kvCtxId) return this.kvGpu;
		let m = this.kvStore.get(id);
		if (!m) { m = new Map(); this.kvStore.set(id, m); }
		return m;
	}
	private ensureKvIn(map: Map<number, KvEntry>, layer: number, rows: number, kvDim: number): KvEntry {
		const e = map.get(layer);
		if (e && e.cap >= rows) return e;
		const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
		const k = this.storage(cap * kvDim * 4), v = this.storage(cap * kvDim * 4);
		if (e) {
			const enc = this.device.createCommandEncoder();
			enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * 4);
			enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * 4);
			this.device.queue.submit([enc.finish()]);
			e.k.destroy?.(); e.v.destroy?.();
		}
		const ne: KvEntry = { k, v, cap };
		map.set(layer, ne);
		return ne;
	}

	// Une couche pour B séquences (une ligne chacune). `seqs[b]` : cache KV et position de la séquence b.
	private recordLayerBatch(enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: LayerCfg, w: LayerWeightsGpu, idx: number, seqs: { kv: Map<number, KvEntry>; pastLen: number }[]): GPUAny {
		const B = seqs.length;
		const { d, nHeads, nKvHeads, headDim, ffn, ropeTheta, eps } = cfg;
		const kvDim = nKvHeads * headDim, qDim = nHeads * headDim;
		const f16 = w.matF16 === true, onePlus = cfg.rmsGainOnePlus === true, softcap = cfg.attnLogitSoftcap ?? 0;
		const actName = cfg.act === 'gelu' ? 'geglu' : 'swiglu';
		const n1 = this.recRmsnorm(enc, trash, x, w.attnNorm, B, d, eps, onePlus);
		let qP = this.recMM(enc, trash, n1, w.wq, B, d, qDim, f16);
		let kP = this.recMM(enc, trash, n1, w.wk, B, d, kvDim, f16);
		let vP = this.recMM(enc, trash, n1, w.wv, B, d, kvDim, f16);
		if (w.bq) qP = this.recAddBias(enc, trash, qP, w.bq, B, qDim);
		if (w.bk) kP = this.recAddBias(enc, trash, kP, w.bk, B, kvDim);
		if (w.bv) vP = this.recAddBias(enc, trash, vP, w.bv, B, kvDim);
		if (w.qNorm) qP = this.recRmsnorm(enc, trash, qP, w.qNorm, B * nHeads, headDim, eps, onePlus);
		if (w.kNorm) kP = this.recRmsnorm(enc, trash, kP, w.kNorm, B * nKvHeads, headDim, eps, onePlus);
		const ffGpu = cfg._ffGpu, inter = cfg.ropeInterleaved === true;
		const rope = (v: GPUAny, nH: number, past: number) => cfg.skipRope ? v
			: ffGpu ? this.recRopeFactors(enc, trash, v, ffGpu, nH, headDim, nH, past, ropeTheta, inter)
			: this.recRope(enc, trash, v, nH, headDim, nH, past, ropeTheta, inter);
		const attAll = this.storage(B * qDim * 4); trash.push(attAll);
		for (let b = 0; b < B; b++) {
			const past = seqs[b].pastLen;
			const kv = this.ensureKvIn(seqs[b].kv, idx, past + 1, kvDim);
			const qb = this.storage(qDim * 4), kb = this.storage(kvDim * 4); trash.push(qb, kb);
			enc.copyBufferToBuffer(qP, b * qDim * 4, qb, 0, qDim * 4);
			enc.copyBufferToBuffer(kP, b * kvDim * 4, kb, 0, kvDim * 4);
			const q = rope(qb, nHeads, past);
			enc.copyBufferToBuffer(rope(kb, nKvHeads, past), 0, kv.k, past * kvDim * 4, kvDim * 4);
			enc.copyBufferToBuffer(vP, b * kvDim * 4, kv.v, past * kvDim * 4, kvDim * 4);
			const att = this.recAttention(enc, trash, q, kv.k, kv.v, 1, nHeads, nKvHeads, headDim, past + 1, past, cfg.attnScale, softcap, cfg.window ?? 0);
			enc.copyBufferToBuffer(att, 0, attAll, b * qDim * 4, qDim * 4);
		}
		let proj = this.recMM(enc, trash, attAll, w.wo, B, qDim, d, f16);
		if (w.postAttnNorm) proj = this.recRmsnorm(enc, trash, proj, w.postAttnNorm, B, d, eps, onePlus);
		const h = this.recBinary(enc, trash, 'add', x, proj, B * d);
		const n2 = this.recRmsnorm(enc, trash, h, w.ffnNorm, B, d, eps, onePlus);
		const g = this.recBinary(enc, trash, actName, this.recMM(enc, trash, n2, w.wgate, B, d, ffn, f16), this.recMM(enc, trash, n2, w.wup, B, d, ffn, f16), B * ffn);
		let down = this.recMM(enc, trash, g, w.wdown, B, ffn, d, f16);
		if (w.postFfnNorm) down = this.recRmsnorm(enc, trash, down, w.postFfnNorm, B, d, eps, onePlus);
		return this.recBinary(enc, trash, 'add', h, down, B * d);
	}

	// Décodage GROUPÉ : B séquences, un token chacune (`embeds` [B, d]), une soumission, B top-K.
	// `ctx[b]` : contexte KV de la séquence b (cf. useKvContext), `pastLen[b]` sa position.
	async decodeTopKBatch(embeds: Float32Array, cfg: LayerCfg, layers: LayerWeightsGpu[], ctx: string[], pastLen: number[], finalNorm: GPUAny, projTiles: { w: GPUAny; rows: number; r0: number }[], vocab: number, recents: number[][], penalty: number, softcap: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }[]> {
		const G = globalThis as any;
		const B = ctx.length, { d, eps } = cfg;
		if (cfg.mropeSections) throw new Error('decodeTopKBatch : M-RoPE non géré (vision)');
		const seqs = ctx.map((id, b) => ({ kv: this.kvMapFor(id), pastLen: pastLen[b] }));
		const trash: GPUAny[] = [];
		this.preparePositions(cfg, trash);
		const enc = this.device.createCommandEncoder();
		let x = this.storage(embeds.byteLength); trash.push(x);
		this.device.queue.writeBuffer(x, 0, embeds);
		for (let i = 0; i < layers.length; i++) x = this.recordLayerBatch(enc, trash, x, layerCfg(cfg, B, i, this.swaOk), layers[i], i, seqs);
		const normed = this.recRmsnorm(enc, trash, x, finalNorm, B, d, eps, cfg.rmsGainOnePlus === true);
		const logits = this.storage(B * vocab * 4); trash.push(logits);
		for (const t of projTiles) {
			const tl = this.recMM(enc, trash, normed, t.w, B, d, t.rows, false);
			for (let b = 0; b < B; b++) enc.copyBufferToBuffer(tl, b * t.rows * 4, logits, (b * vocab + t.r0) * 4, t.rows * 4);
		}
		const outs: GPUAny[] = [];
		for (let b = 0; b < B; b++) {
			const row = this.storage(vocab * 4); trash.push(row);
			enc.copyBufferToBuffer(logits, b * vocab * 4, row, 0, vocab * 4);
			if (softcap && softcap > 0) { const p = this.uniform([vocab], { offset: 4, value: softcap }); this.recordPass(enc, 'softcap_logits', [p, row], this.grid1D(vocab)); trash.push(p); }
			if (penalty && penalty !== 1 && recents[b]?.length) {
				const ids = Uint32Array.from(recents[b]);
				const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
				const p = this.uniform([ids.length], { offset: 4, value: penalty });
				this.recordPass(enc, 'penalize_logits', [p, idsBuf, row], this.grid1D(ids.length));
				trash.push(p, idsBuf);
			}
			const out = this.storage(K * 8); trash.push(out);
			const pk = this.uniform([vocab, K]); trash.push(pk);
			this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [pk, row, out], [1, 1, 1]);
			outs.push(out);
		}
		const read = this.device.createBuffer({ size: B * K * 8, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		outs.forEach((o, b) => enc.copyBufferToBuffer(o, 0, read, b * K * 8, K * 8));
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy();
		this.release(trash);
		return outs.map((_, b) => ({ ids: raw.slice(b * 2 * K, b * 2 * K + K), vals: new Float32Array(raw.buffer, (b * 2 * K + K) * 4, K) }));
	}

	// ── LFM2 (hybride conv+attention) 100 % RÉSIDENT ────────────────────────────
	// Même recette que le décodage transformer (rec* chaînés, une soumission, un readback), mais graphe
	// HYBRIDE et état conv persistant. On enregistre les T tokens (prefill ou décodage) dans UN encoder :
	// l'état conv et le cache K/V (f32) sont mis à jour in-place, l'ordre des passes garantit que le token
	// t+1 voit l'état du token t. État keyé par sessionId (reset si change ou pastLen 0), comme kvGpu.
	private lfm2KvGpu = new Map<number, { k: GPUAny; v: GPUAny; cap: number }>();
	private lfm2ConvGpu = new Map<number, GPUAny>();
	private lfm2Session = '';

	private resetLfm2State(): void {
		for (const e of this.lfm2KvGpu.values()) { e.k.destroy?.(); e.v.destroy?.(); }
		for (const b of this.lfm2ConvGpu.values()) b.destroy?.();
		this.lfm2KvGpu.clear(); this.lfm2ConvGpu.clear(); this.lfm2Session = '';
		for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
		this.bufferPool.clear();
	}
	clearLfm2State(): void { this.resetLfm2State(); }

	// Cache K/V f32 d'une couche d'attention (croît par pas de 1024 lignes, copie GPU→GPU).
	private ensureLfm2Kv(layer: number, rows: number, kvDim: number): { k: GPUAny; v: GPUAny; cap: number } {
		const e = this.lfm2KvGpu.get(layer);
		if (e && e.cap >= rows) return e;
		const cap = Math.max(rows, (e?.cap ?? 0) + 1024, 1024);
		const k = this.storage(cap * kvDim * 4), v = this.storage(cap * kvDim * 4);
		if (e) {
			const enc = this.device.createCommandEncoder();
			enc.copyBufferToBuffer(e.k, 0, k, 0, e.cap * kvDim * 4);
			enc.copyBufferToBuffer(e.v, 0, v, 0, e.cap * kvDim * 4);
			this.device.queue.submit([enc.finish()]);
			e.k.destroy?.(); e.v.destroy?.();
		}
		const ne = { k, v, cap }; this.lfm2KvGpu.set(layer, ne); return ne;
	}
	// État conv (LC-1)·D d'une couche conv (persistant, initialisé à zéro à la création).
	private ensureLfm2Conv(layer: number, elems: number): GPUAny {
		let b = this.lfm2ConvGpu.get(layer);
		if (!b) { b = this.storage(elems * 4); this.device.queue.writeBuffer(b, 0, new Float32Array(elems)); this.lfm2ConvGpu.set(layer, b); }
		return b;
	}

	// Shortconv BATCHÉE : y pour les T tokens en une passe (état entrant lu read-only), puis nouvel
	// état dans une passe séparée (voir les shaders : lire l'ancien état et écrire le nouveau dans la
	// même invocation serait une course). Exige T ≥ lc-1.
	private recLfm2ShortConvBatch(enc: GPUAny, trash: GPUAny[], bcx: GPUAny, stateBuf: GPUAny, wConv: GPUAny, D: number, LC: number, T: number): GPUAny {
		const p = this.uniform([D, LC, T]);
		const out = this.storage(T * D * 4);
		this.recordPass(enc, 'lfm2_shortconv_batch', [p, bcx, wConv, stateBuf, out], this.grid1D(T * D));
		const p2 = this.uniform([D, LC, T]);
		this.recordPass(enc, 'lfm2_shortconv_state', [p2, bcx, stateBuf], this.grid1D((LC - 1) * D));
		trash.push(p, p2, out); // stateBuf persiste
		return out;
	}

	// Enregistre le stack LFM2 pour les T tokens dans `enc`. Retourne le buffer [D] du dernier token
	// APRÈS la norme finale (token_embd_norm) — prêt pour la tête liée.
	//
	// Deux régimes :
	//  - BATCHÉ (T ≥ lc-1, gate lfm2BatchOk) : une passe par opérateur pour les T tokens — matmuls
	//    (T,IN)×(IN,OUT) qui tapent les kernels tuilés/shared, rmsnorm/rope par lignes, attention
	//    causale via pastLen, shortconv batchée. Le NOMBRE de passes devient indépendant de T
	//    (~10·NL) : c'est ce qui rend le prefill d'un prompt long tenable (avant, T·NL·~10 passes
	//    figeaient le main thread et dépassaient le watchdog GPU → device lost).
	//  - SÉQUENTIEL (T < lc-1, ou gate coupé) : la boucle token par token d'origine, conservée comme
	//    référence de correction (?lfm2batch=0 → sortie token-exacte identique en greedy).
	private recordLfm2(enc: GPUAny, trash: GPUAny[], embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], tokEmbdNorm: GPUAny, pastLen: number): GPUAny {
		const { D, nHeads, nKvHeads, headDim, ffn, eps, theta, lc } = cfg;
		const kvDim = nKvHeads * headDim, qDim = nHeads * headDim, rowBytes = kvDim * 4;
		for (let L = 0; L < layers.length; L++) {
			if (layers[L].conv) this.ensureLfm2Conv(L, (lc - 1) * D);
			else this.ensureLfm2Kv(L, pastLen + T, kvDim);
		}

		if (T >= lc - 1 && this.lfm2BatchOk) {
			let x = this.storage(T * D * 4);
			this.device.queue.writeBuffer(x, 0, embeds);
			trash.push(x);
			for (let L = 0; L < layers.length; L++) {
				const w = layers[L];
				const h = this.recRmsnorm(enc, trash, x, w.attnNorm, T, D, eps);
				let out: GPUAny;
				if (w.conv) {
					const bcx = this.recMM(enc, trash, h, w.inProj, T, D, 3 * D, false);
					const conv = this.recLfm2ShortConvBatch(enc, trash, bcx, this.lfm2ConvGpu.get(L)!, w.convW, D, lc, T);
					out = this.recMM(enc, trash, conv, w.outProj, T, D, D, false);
				} else {
					let q = this.recMM(enc, trash, h, w.wq, T, D, qDim, false);
					let k = this.recMM(enc, trash, h, w.wk, T, D, kvDim, false);
					const v = this.recMM(enc, trash, h, w.wv, T, D, kvDim, false);
					q = this.recRmsnorm(enc, trash, q, w.qNorm, T * nHeads, headDim, eps);   // qk-norm par tête
					k = this.recRmsnorm(enc, trash, k, w.kNorm, T * nKvHeads, headDim, eps);
					q = this.recRope(enc, trash, q, T * nHeads, headDim, nHeads, pastLen, theta);
					k = this.recRope(enc, trash, k, T * nKvHeads, headDim, nKvHeads, pastLen, theta);
					const kv = this.lfm2KvGpu.get(L)!;
					enc.copyBufferToBuffer(k, 0, kv.k, pastLen * rowBytes, T * rowBytes);
					enc.copyBufferToBuffer(v, 0, kv.v, pastLen * rowBytes, T * rowBytes);
					const attn = this.recAttention(enc, trash, q, kv.k, kv.v, T, nHeads, nKvHeads, headDim, pastLen + T, pastLen);
					out = this.recMM(enc, trash, attn, w.wo, T, qDim, D, false);
				}
				x = this.recBinary(enc, trash, 'add', x, out, T * D);
				const h2 = this.recRmsnorm(enc, trash, x, w.ffnNorm, T, D, eps);
				const gate = this.recMM(enc, trash, h2, w.wgate, T, D, ffn, false);
				const up = this.recMM(enc, trash, h2, w.wup, T, D, ffn, false);
				const g = this.recBinary(enc, trash, 'swiglu', gate, up, T * ffn);
				const down = this.recMM(enc, trash, g, w.wdown, T, ffn, D, false);
				x = this.recBinary(enc, trash, 'add', x, down, T * D);
			}
			// Seul le DERNIER token porte les logits utiles : on n'extrait qu'une ligne avant la norme
			// finale (la tête D×vocab est de loin la plus chère — inutile de la payer T fois).
			const lastRow = this.storage(D * 4);
			trash.push(lastRow);
			enc.copyBufferToBuffer(x, (T - 1) * D * 4, lastRow, 0, D * 4);
			return this.recRmsnorm(enc, trash, lastRow, tokEmbdNorm, 1, D, eps);
		}

		let lastNormed: GPUAny = null;
		for (let t = 0; t < T; t++) {
			const pos = pastLen + t;
			let x = this.storage(D * 4);
			this.device.queue.writeBuffer(x, 0, embeds.subarray(t * D, (t + 1) * D));
			trash.push(x);
			for (let L = 0; L < layers.length; L++) {
				const w = layers[L];
				const h = this.recRmsnorm(enc, trash, x, w.attnNorm, 1, D, eps);
				let out: GPUAny;
				if (w.conv) {
					const bcx = this.recMM(enc, trash, h, w.inProj, 1, D, 3 * D, false);
					const conv = this.recLfm2ShortConv(enc, trash, bcx, this.lfm2ConvGpu.get(L)!, w.convW, D, lc);
					out = this.recMM(enc, trash, conv, w.outProj, 1, D, D, false);
				} else {
					let q = this.recMM(enc, trash, h, w.wq, 1, D, qDim, false);
					let k = this.recMM(enc, trash, h, w.wk, 1, D, kvDim, false);
					const v = this.recMM(enc, trash, h, w.wv, 1, D, kvDim, false);
					q = this.recRmsnorm(enc, trash, q, w.qNorm, nHeads, headDim, eps);   // qk-norm par tête
					k = this.recRmsnorm(enc, trash, k, w.kNorm, nKvHeads, headDim, eps);
					q = this.recRope(enc, trash, q, nHeads, headDim, nHeads, pos, theta);
					k = this.recRope(enc, trash, k, nKvHeads, headDim, nKvHeads, pos, theta);
					const kv = this.lfm2KvGpu.get(L)!;
					enc.copyBufferToBuffer(k, 0, kv.k, pos * rowBytes, rowBytes);
					enc.copyBufferToBuffer(v, 0, kv.v, pos * rowBytes, rowBytes);
					const attn = this.recAttention(enc, trash, q, kv.k, kv.v, 1, nHeads, nKvHeads, headDim, pos + 1, pos);
					out = this.recMM(enc, trash, attn, w.wo, 1, qDim, D, false);
				}
				x = this.recBinary(enc, trash, 'add', x, out, D);
				const h2 = this.recRmsnorm(enc, trash, x, w.ffnNorm, 1, D, eps);
				const gate = this.recMM(enc, trash, h2, w.wgate, 1, D, ffn, false);
				const up = this.recMM(enc, trash, h2, w.wup, 1, D, ffn, false);
				const g = this.recBinary(enc, trash, 'swiglu', gate, up, ffn);
				const down = this.recMM(enc, trash, g, w.wdown, 1, ffn, D, false);
				x = this.recBinary(enc, trash, 'add', x, down, D);
			}
			if (t === T - 1) lastNormed = this.recRmsnorm(enc, trash, x, tokEmbdNorm, 1, D, eps);
		}
		return lastNormed;
	}

	private lfm2SessionReset(sessionId: string, pastLen: number): void {
		if (sessionId !== this.lfm2Session || pastLen === 0) {
			if (pastLen > 0) console.error(`[lfm2] session "${sessionId}" inconnue avec pastLen=${pastLen} : état perdu, sortie invalide. Repartir de pastLen 0.`);
			this.resetLfm2State();
			this.lfm2Session = sessionId;
		}
	}

	// Prefill PUR (pas de tête, pas de logits) : avance l'état K/V + conv de T tokens, une soumission,
	// synchronisée par onSubmittedWorkDone (pas de readback). Utilisé par le prefill par tranches de
	// generateResident — la projection de tête (D×vocab) ne se paye que sur la DERNIÈRE tranche.
	async lfm2PrefillGpu(embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], tokEmbdNorm: GPUAny, pastLen: number, sessionId: string): Promise<void> {
		this.lfm2SessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
		this.device.queue.submit([enc.finish()]);
		await this.device.queue.onSubmittedWorkDone();
		this.release(trash);
	}

	// Logits complets du dernier token (classify / bench). UN submit, UN readback.
	async lfm2LogitsGpu(embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], head: GPUAny, tokEmbdNorm: GPUAny, pastLen: number, sessionId: string): Promise<Float32Array> {
		const G = globalThis as any;
		this.lfm2SessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const last = this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
		const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
		const read = this.device.createBuffer({ size: cfg.vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(logits, 0, read, 0, cfg.vocab * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); this.release(trash);
		return out;
	}

	// Top-K GPU du dernier token (chat) : projection tête + pénalité de répétition + top_k, UN readback
	// (~512 o). Pas de softcap (LFM2). Miroir de decodeTopKQ8.
	async lfm2TopKGpu(embeds: Float32Array, T: number, cfg: Lfm2Cfg, layers: Lfm2LayerGpu[], head: GPUAny, tokEmbdNorm: GPUAny, pastLen: number, sessionId: string, recent: number[], penalty: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
		const G = globalThis as any;
		this.lfm2SessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const last = this.recordLfm2(enc, trash, embeds, T, cfg, layers, tokEmbdNorm, pastLen);
		const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
		if (penalty && penalty !== 1 && recent.length) {
			const ids = Uint32Array.from(recent);
			const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
			const p = this.uniform([ids.length], { offset: 4, value: penalty });
			this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
			trash.push(p, idsBuf);
		}
		const out = this.storage(K * 2 * 4);
		trash.push(out);
		{ const p = this.uniform([cfg.vocab, K]); this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]); trash.push(p); }
		const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); this.release(trash);
		return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
	}

	// ── RWKV-7 (récurrent pur) 100 % RÉSIDENT ────────────────────────────────────
	// Même recette que LFM2 : les T tokens d'un appel sont enregistrés dans UN encoder (une soumission,
	// un readback pour le dernier token). L'état PAR COUCHE (S = NH·H·H de la récurrence WKV,
	// tm/cm = D des token-shifts) vit sur le GPU, mis à jour in-place — l'ordre des passes garantit
	// que le token t+1 voit l'état du token t. vFirst (résidu de valeur, posé couche 0, lu ensuite)
	// est un buffer partagé réécrit à chaque token. Keyé par sessionId comme lfm2. Pas de régime
	// batché : la récurrence est séquentielle par nature (le chunk-scan parallèle est le chantier
	// suivant du moteur v2) — l'appelant borne T par tranche pour garder l'encodeur raisonnable.
	private rwkvStateGpu = new Map<number, { S: GPUAny; tm: GPUAny; cm: GPUAny }>();
	private rwkvVFirst: GPUAny = null;
	private rwkvSession = '';

	private resetRwkvState(): void {
		for (const e of this.rwkvStateGpu.values()) { e.S.destroy?.(); e.tm.destroy?.(); e.cm.destroy?.(); }
		this.rwkvStateGpu.clear();
		this.rwkvVFirst?.destroy?.(); this.rwkvVFirst = null;
		this.rwkvSession = '';
		for (const list of this.bufferPool.values()) for (const b of list) b.destroy?.();
		this.bufferPool.clear();
	}
	clearRwkvState(): void { this.resetRwkvState(); }

	private ensureRwkvState(layer: number, D: number, NH: number, H: number): { S: GPUAny; tm: GPUAny; cm: GPUAny } {
		let e = this.rwkvStateGpu.get(layer);
		if (!e) {
			const S = this.storage(NH * H * H * 4), tm = this.storage(D * 4), cm = this.storage(D * 4);
			this.device.queue.writeBuffer(S, 0, new Float32Array(NH * H * H));
			this.device.queue.writeBuffer(tm, 0, new Float32Array(D));
			this.device.queue.writeBuffer(cm, 0, new Float32Array(D));
			e = { S, tm, cm };
			this.rwkvStateGpu.set(layer, e);
		}
		return e;
	}

	private rwkvSessionReset(sessionId: string, pastLen: number): void {
		if (sessionId !== this.rwkvSession || pastLen === 0) {
			if (pastLen > 0) console.error(`[rwkv] session "${sessionId}" inconnue avec pastLen=${pastLen} : état perdu, sortie invalide. Repartir de pastLen 0.`);
			this.resetRwkvState();
			this.rwkvSession = sessionId;
		}
	}

	// Enregistre le forward d'UN token (x = [D] déjà passé par la norme d'embedding) dans `enc`.
	// Sémantique = RwkvModel.timeMix/channelMix (elle-même byte-identique à scripts/rwkv-cpuref.cjs).
	private recRwkvToken(enc: GPUAny, trash: GPUAny[], x: GPUAny, cfg: RwkvCfg, layers: RwkvLayerGpu[], vFirst: GPUAny): GPUAny {
		const { D, H, NH } = cfg;
		const EPS_LN = 1e-5, EPS_GN = 64e-5; // GroupNorm têtes : constante GGUF (= 6.4e-4)
		for (let L = 0; L < layers.length; L++) {
			const w = layers[L];
			const st = this.rwkvStateGpu.get(L)!;
			// ── time-mix ──
			const h = this.recLayernorm(enc, trash, x, w.attnNormW, w.attnNormB, 1, D, EPS_LN);
			const six = this.storage(6 * D * 4);
			{ const p = this.uniform([D]); this.recordPass(enc, 'rwkv_token_shift', [p, h, st.tm, w.lerpFused, six], this.grid1D(6 * D)); trash.push(p, six); }
			enc.copyBufferToBuffer(h, 0, st.tm, 0, D * 4); // prev ← ln (APRÈS la lecture par le pass)
			const slice = (k: number): GPUAny => { const b = this.storage(D * 4); enc.copyBufferToBuffer(six, k * D * 4, b, 0, D * 4); trash.push(b); return b; };
			const xr = slice(0), xw = slice(1), xk = slice(2), xv = slice(3), xa = slice(4), xg = slice(5);
			const r = this.recMM(enc, trash, xr, w.R, 1, D, D, false);
			const k = this.recMM(enc, trash, xk, w.K, 1, D, D, false);
			const v = this.recMM(enc, trash, xv, w.V, 1, D, D, false);
			// décroissance w = exp(-0.606531·σ(w0 + w2·tanh(w1·xw)))
			const wt = this.recUnary(enc, trash, 'tanh_act', this.recMM(enc, trash, xw, w.w1, 1, D, w.rw, false), w.rw);
			const wpre = this.recMM(enc, trash, wt, w.w2, 1, w.rw, D, false);
			const wd = this.storage(D * 4);
			{ this.recordPass(enc, 'rwkv_decay', [w.w0, wpre, wd], this.grid1D(D)); trash.push(wd); }
			// a (taux d'apprentissage en contexte) = σ(a0 + a2·(a1·xa))
			const apre = this.recMM(enc, trash, this.recMM(enc, trash, xa, w.a1, 1, D, w.ra, false), w.a2, 1, w.ra, D, false);
			const av = this.storage(D * 4);
			{ this.recordPass(enc, 'rwkv_bias_sigmoid', [w.a0, apre, av], this.grid1D(D)); trash.push(av); }
			// gate g = g2·σ(g1·xg)
			const gt = this.recUnary(enc, trash, 'sigmoid', this.recMM(enc, trash, xg, w.g1, 1, D, w.rg, false), w.rg);
			const g = this.recMM(enc, trash, gt, w.g2, 1, w.rg, D, false);
			// résidu de valeur : couche 0 POSE vFirst ; ensuite v ← v + (vFirst−v)·σ(v0 + v2·(v1·xv))
			if (L === 0) {
				enc.copyBufferToBuffer(v, 0, vFirst, 0, D * 4);
			} else {
				const vpre = this.recMM(enc, trash, this.recMM(enc, trash, xv, w.v1!, 1, D, w.rv!, false), w.v2!, 1, w.rv!, D, false);
				this.recordPass(enc, 'rwkv_vresid', [v, vFirst, w.v0!, vpre], this.grid1D(D)); // v in-place
			}
			// clés WKV : kk L2/tête, kmod, ±
			const kmod = this.storage(D * 4), negkk = this.storage(D * 4), kka = this.storage(D * 4);
			{ const p = this.uniform([NH, H]); this.recordPass(enc, 'rwkv_kprep', [p, k, av, w.kk, w.ka, kmod, negkk, kka], this.grid1D(NH)); trash.push(p, kmod, negkk, kka); }
			// récurrence WKV (état S in-place)
			const y = this.storage(D * 4);
			{ const p = this.uniform([NH, H]); this.recordPass(enc, 'rwkv_wkv7', [p, r, wd, kmod, v, negkk, kka, st.S, y], this.grid1D(NH * H)); trash.push(p, y); }
			// GroupNorm/tête + bonus r·k, puis gate g, puis projection de sortie
			const gn = this.storage(D * 4);
			{ const p = this.uniform([NH, H], { offset: 8, value: EPS_GN }); this.recordPass(enc, 'rwkv_out_gn', [p, y, r, kmod, w.rk, v, w.lnWB, gn], this.grid1D(NH)); trash.push(p, gn); }
			const og = this.recBinary(enc, trash, 'mul', gn, g, D);
			const tmOut = this.recMM(enc, trash, og, w.O, 1, D, D, false);
			x = this.recBinary(enc, trash, 'add', x, tmOut, D);
			// ── channel-mix ──
			const h2 = this.recLayernorm(enc, trash, x, w.attnNorm2W, w.attnNorm2B, 1, D, EPS_LN);
			const xk2 = this.storage(D * 4);
			{ this.recordPass(enc, 'rwkv_lerp', [h2, st.cm, w.lerpK, xk2], this.grid1D(D)); trash.push(xk2); }
			enc.copyBufferToBuffer(h2, 0, st.cm, 0, D * 4);
			const kc = this.recUnary(enc, trash, 'sqrelu', this.recMM(enc, trash, xk2, w.cmK, 1, D, w.ffn, false), w.ffn);
			const cmOut = this.recMM(enc, trash, kc, w.cmV, 1, w.ffn, D, false);
			x = this.recBinary(enc, trash, 'add', x, cmOut, D);
		}
		return x;
	}

	// Enregistre le stack pour T tokens : embed LN par token, boucle recRwkvToken. Retourne le buffer
	// [D] du dernier token APRÈS la norme finale (output_norm) — prêt pour la tête.
	private recordRwkv(enc: GPUAny, trash: GPUAny[], embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], norms: RwkvNorms): GPUAny {
		const { D, H, NH } = cfg;
		for (let L = 0; L < layers.length; L++) this.ensureRwkvState(L, D, NH, H);
		if (!this.rwkvVFirst) this.rwkvVFirst = this.storage(D * 4);
		let last: GPUAny = null;
		for (let t = 0; t < T; t++) {
			const e = this.storage(D * 4);
			this.device.queue.writeBuffer(e, 0, embeds.subarray(t * D, (t + 1) * D));
			trash.push(e);
			const x0 = this.recLayernorm(enc, trash, e, norms.tokW, norms.tokB, 1, D, 1e-5);
			const xN = this.recRwkvToken(enc, trash, x0, cfg, layers, this.rwkvVFirst);
			if (t === T - 1) last = this.recLayernorm(enc, trash, xN, norms.outW, norms.outB, 1, D, 1e-5);
		}
		return last;
	}

	// Prefill pur : avance l'état de T tokens, une soumission, pas de readback (tranches non finales).
	async rwkvPrefillGpu(embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], norms: RwkvNorms, pastLen: number, sessionId: string): Promise<void> {
		this.rwkvSessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
		this.device.queue.submit([enc.finish()]);
		await this.device.queue.onSubmittedWorkDone();
		this.release(trash);
	}

	// Logits complets du dernier token (classify / bench). UN submit, UN readback.
	async rwkvLogitsGpu(embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], head: GPUAny, norms: RwkvNorms, pastLen: number, sessionId: string): Promise<Float32Array> {
		const G = globalThis as any;
		this.rwkvSessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const last = this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
		const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
		const read = this.device.createBuffer({ size: cfg.vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(logits, 0, read, 0, cfg.vocab * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Float32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); this.release(trash);
		return out;
	}

	// Top-K GPU du dernier token (chat) : tête + pénalité + top_k, UN readback (~512 o). Miroir lfm2TopKGpu.
	async rwkvTopKGpu(embeds: Float32Array, T: number, cfg: RwkvCfg, layers: RwkvLayerGpu[], head: GPUAny, norms: RwkvNorms, pastLen: number, sessionId: string, recent: number[], penalty: number, K = 64): Promise<{ ids: Uint32Array; vals: Float32Array }> {
		const G = globalThis as any;
		this.rwkvSessionReset(sessionId, pastLen);
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const last = this.recordRwkv(enc, trash, embeds, T, cfg, layers, norms);
		const logits = this.recMM(enc, trash, last, head, 1, cfg.D, cfg.vocab, false);
		if (penalty && penalty !== 1 && recent.length) {
			const ids = Uint32Array.from(recent);
			const idsBuf = this.bufU32(ids, G.GPUBufferUsage.STORAGE | G.GPUBufferUsage.COPY_DST);
			const p = this.uniform([ids.length], { offset: 4, value: penalty });
			this.recordPass(enc, 'penalize_logits', [p, idsBuf, logits], this.grid1D(ids.length));
			trash.push(p, idsBuf);
		}
		const out = this.storage(K * 2 * 4);
		trash.push(out);
		{ const p = this.uniform([cfg.vocab, K]); this.recordPass(enc, this.topKParOk ? 'top_k_par' : 'top_k', [p, logits, out], [1, 1, 1]); trash.push(p); }
		const read = this.device.createBuffer({ size: K * 2 * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(out, 0, read, 0, K * 2 * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const raw = new Uint32Array(read.getMappedRange().slice(0));
		read.unmap(); read.destroy(); this.release(trash);
		return { ids: raw.slice(0, K), vals: new Float32Array(raw.buffer, K * 4, K) };
	}

	// GPU greedy logit projection + argmax. Given the last hidden state and the cached projection
	// tiles ([n_vocab tile] each), it matmuls every tile into one logits buffer and reduces to the
	// winning token id ON the GPU — so only ONE u32 is read back per token (vs the whole ~152k
	// logits vector). One submit per call. wF16 picks the f16 matmul when the tiles are f16.
	async argmaxProjection(hidden: Float32Array, tiles: { buf: GPUAny; rows: number; r0: number }[], d: number, vocab: number, wF16 = false): Promise<number> {
		const G = globalThis as any;
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const hBuf = this.storage(hidden.byteLength);
		this.device.queue.writeBuffer(hBuf, 0, hidden);
		trash.push(hBuf);
		const logits = this.storage(vocab * 4);
		trash.push(logits);
		for (const t of tiles) {
			const tileLogits = this.recMatmulT(enc, trash, hBuf, t.buf, 1, d, t.rows, wF16);
			enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
		}
		const idx = this.storage(4); // u32 winner
		const p = this.uniform([vocab]);
		trash.push(idx, p);
		this.recordPass(enc, 'argmax', [p, logits, idx], [1, 1, 1]);
		// read back the single u32 index
		const read = this.device.createBuffer({ size: 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(idx, 0, read, 0, 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const bestIdx = new Uint32Array(read.getMappedRange().slice(0))[0];
		read.unmap();
		read.destroy();
		this.release(trash); // scratch back to the pool (GPU done after the readback above)
		return bestIdx;
	}

	// Same projection as argmaxProjection, but reads back the FULL logits vector (vocab floats)
	// instead of reducing to the argmax on the GPU. Costs one ~vocab·4-byte readback per token
	// (negligible at decode speed) and lets the caller apply a repetition penalty + sampling on the
	// CPU. Use argmaxProjection when plain greedy is enough (e.g. the benchmark).
	async projectLogits(hidden: Float32Array, tiles: { buf: GPUAny; rows: number; r0: number }[], d: number, vocab: number, wF16 = false): Promise<Float32Array> {
		const G = globalThis as any;
		const trash: GPUAny[] = [];
		const enc = this.device.createCommandEncoder();
		const hBuf = this.storage(hidden.byteLength);
		this.device.queue.writeBuffer(hBuf, 0, hidden);
		trash.push(hBuf);
		const logits = this.storage(vocab * 4);
		trash.push(logits);
		for (const t of tiles) {
			const tileLogits = this.recMatmulT(enc, trash, hBuf, t.buf, 1, d, t.rows, wF16);
			enc.copyBufferToBuffer(tileLogits, 0, logits, t.r0 * 4, t.rows * 4);
		}
		const read = this.device.createBuffer({ size: vocab * 4, usage: G.GPUBufferUsage.COPY_DST | G.GPUBufferUsage.MAP_READ });
		enc.copyBufferToBuffer(logits, 0, read, 0, vocab * 4);
		this.device.queue.submit([enc.finish()]);
		await read.mapAsync(G.GPUMapMode.READ);
		const out = new Float32Array(read.getMappedRange().slice(0));
		read.unmap();
		read.destroy();
		this.release(trash);
		return out;
	}

	/// Runs each kernel on random inputs and checks it against a CPU reference.
	/// Returns true only if ALL kernels match — the gate for `can_compute`. Corps : selfValidate.ts.
	async selfValidate(): Promise<boolean> { return Validation.selfValidate(this); }
	// Gates NON bloquants des chemins vidéo résident et diffusion, appelés par selfValidate.
	async validateVideoResident(): Promise<string | null> { return Validation.validateVideoResident(this); }
	async validateDiffusion(): Promise<string | null> { return Validation.validateDiffusion(this); }
}

// ── Utilitaires hors classe ──────────────────────────────────────────────────


// Config d'UNE couche : la fenêtre et la base RoPE peuvent varier par couche (Gemma 3 alterne
// 5 couches locales fenêtrées θ=10k et 1 globale pleine θ=1M). Absents → comportement historique.
function layerCfg(cfg: LayerCfg, seq: number, idx: number, swaOk = true): LayerCfg {
	const window = swaOk ? (cfg.windowPerLayer?.[idx] ?? cfg.window ?? 0) : 0;
	const ropeTheta = cfg.ropeThetaPerLayer?.[idx] ?? cfg.ropeTheta;
	const skipRope = cfg.skipRopePerLayer?.[idx] ?? cfg.skipRope ?? false;
	return { ...cfg, seq, window, ropeTheta, skipRope };
}
