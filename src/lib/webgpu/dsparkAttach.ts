// Drafters DSpark connus (ROADMAP § 34.8) et leur branchement sur un modèle chargé.
// Le GGUF de LFM2.5-1.2B-Instruct se reconnaît mal (general.name y est une empreinte) : on croise
// l'arch, la forme et le nom du fichier. Se tromper de cible ne coûte que de la vitesse, jamais la
// justesse : la vérification ne garde que les jetons que la cible aurait tirés elle-même.

import type { Manifest } from './ggufParser';
import type { WebGpuEngine } from './kernels';
import type { Lfm3Model } from './lfm3Model';
import { DsparkDrafter } from './dsparkDrafter';
import { DsparkSpec } from './dsparkSpec';
import { loadGgufStream } from './source';

const DRAFTERS: { match: (m: Manifest, fileName: string) => boolean; url: string }[] = [
	{
		// LiquidAI, Q4_K_M, 175 848 992 octets. Le Markov du drafter n'est câblé qu'en Q4_K
		// (DsparkDrafter.unsupported). Épinglé à une révision comme tout poids de tiers (modelCatalog.ts) ;
		// Range + CORS vérifiés le 2026-12-08.
		match: (m, f) => m.arch === 'lfm2' && m.config.blockCount === 16 && m.config.d === 2048 && /lfm2\.5-1\.2b-instruct/i.test(f),
		url: 'https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-DSpark-GGUF/resolve/9235d674d3bbda8a775ca42a4275d11a8c0ab008/LFM2.5-1.2B-Instruct-DSpark-Q4_K_M.gguf',
	},
];

/** URL du drafter de ce modèle, ou null s'il n'en a pas. */
export function dsparkDrafterUrl(m: Manifest, fileName: string): string | null {
	return DRAFTERS.find((d) => d.match(m, fileName))?.url ?? null;
}

/** Télécharge le drafter (par plages, en cache) et le monte sur le GPU, à côté de la cible. */
export async function loadDspark(engine: WebGpuEngine, target: Lfm3Model, url: string): Promise<DsparkSpec> {
	const s = await loadGgufStream(url);
	if (!s) throw new Error('drafter DSpark : lecture par plages indisponible');
	const drafter = new DsparkDrafter(engine, s.source, s.manifest as unknown as Manifest, target);
	try {
		await drafter.prewarmGpu();
	} catch (e) {
		drafter.unload();
		throw e;
	}
	return new DsparkSpec(target, drafter, engine);
}
