// Encodeur de commandes FRACTIONNABLE : la soumission d'un forward en plusieurs morceaux.
//
// POURQUOI. Un jeton de décodage était UNE soumission : le CPU enregistre toutes les passes, PUIS le
// GPU les exécute. Pendant l'enregistrement (9 ms sur 41 pour Qwen3 4B en natif, 3,4 ms sur 46 dans
// Chrome — ROADMAP « moins de passes »), le GPU n'a rien à faire. En soumettant les premières
// couches dès qu'elles sont enregistrées, le GPU les exécute pendant que le CPU enregistre la suite :
// seul l'enregistrement du premier morceau reste à découvert.
//
// COMMENT. Les modèles passent `enc` de main en main et n'appellent que quelques méthodes
// (beginComputePass via recordPass, copyBufferToBuffer, clearBuffer, resolveQuerySet, finish) :
// cette classe les délègue à l'encodeur natif COURANT, et `submitPart()` soumet ce qui est enregistré
// puis repart sur un encodeur neuf. L'appelant final fait `queue.submit([enc.finish()])` comme avant.
//
// Pourquoi c'est sûr : la file exécute les soumissions dans l'ordre, et queue.writeBuffer s'intercale
// entre deux soumissions à sa place. Un tampon recyclé en cours d'enregistrement (recycleStorage) puis
// réécrit par writeBuffer pendant un morceau ultérieur l'est APRÈS que les morceaux déjà soumis l'ont
// lu — l'ordre est même plus strict qu'avec une seule soumission. Kill-switch : ?chunksubmit=0.

// Même convention que kernels.ts : les types WebGPU ne sont pas dans la lib TS du projet.
type GPUAny = ReturnType<typeof Object.create>;

export class SplitEncoder {
	private inner: GPUAny;
	parts = 0; // soumissions anticipées (pour les bancs)
	constructor(private device: GPUAny) { this.inner = device.createCommandEncoder(); }
	beginComputePass(d?: GPUAny): GPUAny { return this.inner.beginComputePass(d); }
	copyBufferToBuffer(...a: GPUAny[]): void { this.inner.copyBufferToBuffer(...a); }
	clearBuffer(...a: GPUAny[]): void { this.inner.clearBuffer(...a); }
	resolveQuerySet(...a: GPUAny[]): void { this.inner.resolveQuerySet(...a); }
	finish(d?: GPUAny): GPUAny { return this.inner.finish(d); }
	// Soumet ce qui est enregistré ; la suite part dans un encodeur neuf. `this.finish` et non
	// `this.inner.finish` : recordPass (onePassOk) enveloppe finish sur CET objet pour fermer d'abord
	// la passe de calcul ouverte.
	submitPart(): void {
		this.device.queue.submit([this.finish()]);
		this.inner = this.device.createCommandEncoder();
		this.parts++;
	}
}
