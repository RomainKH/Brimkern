// Les sondes de la console de dev (window.__decodeBench, __refForward, __gpuProfile, __tokTest…) : des
// points d'entrée pour les bancs et le diagnostic, jamais appelés par l'interface. Sorties de ChatApp.tsx
// le 2026-12-07 telles quelles (quatre effets) ; ChatApp les appelle à un seul endroit, après
// resolveImageModel — l'effet de montage la lit à l'appel, il faut donc qu'elle existe au rendu.

import { useEffect } from 'react';
import { formatPrompt } from '@/lib/chatFormat';
import { VIDEO_BRIK } from '@/lib/modelCatalog';
import type { ArchType } from '@/lib/presets';
import type { ImageGenerator } from '@/lib/webgpu/diffusion/imageGen';
import type { VideoGenerator } from '@/lib/webgpu/video/videoGen';
import type { VisionSession } from '@/lib/webgpu/vision/qwen2vl';
import type { useModelEngine } from './useModelEngine';

type Engine = ReturnType<typeof useModelEngine>;

export interface DevConsoleDeps {
  activeEngine: Engine['activeEngine'];
  activeModel: Engine['activeModel'];
  activeTokenizer: Engine['activeTokenizer'];
  loadedModelName: Engine['loadedModelName'];
  modelArchType: ArchType;
  selectedTokenizerId: string;
  imageGen: ImageGenerator | null;
  videoGen: VideoGenerator | null;
  visionSession: VisionSession | null;
  resolveImageModel: () => { taesd: string; brik: { unet: string; clip: string } };
}

export function useDevConsole({
  activeEngine, activeModel, activeTokenizer, loadedModelName, modelArchType, selectedTokenizerId,
  imageGen, videoGen, visionSession, resolveImageModel,
}: DevConsoleDeps): void {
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
      await e.ensureFamily('moe'); await e.ensureFamily('pq2'); // reportés par selfValidate : le banc les veut tous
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
  }, [activeTokenizer, activeModel, modelArchType, selectedTokenizerId, loadedModelName]);
}
