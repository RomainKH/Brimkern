// Occupation du GPU par CET onglet, pour l'encadré GPU du chat (ROADMAP § 34, étape 6).
//
// WebGPU ne donne AUCUNE mesure de charge : ni le taux d'occupation global du GPU, ni la VRAM, ni la
// part des autres applications. Ce qu'on peut mesurer honnêtement, c'est la part du temps mur pendant
// laquelle du travail SOUMIS PAR NOTRE MOTEUR n'est pas encore terminé : de la première soumission
// d'une rafale jusqu'à ce que `onSubmittedWorkDone` dise que la file est vide. C'est ce que l'encadré
// affiche, et il le dit (« ce site », pas « le GPU »).
//
// Coût : un appel de fonction par soumission, et UNE promesse `onSubmittedWorkDone` en vol au plus
// (pas une par soumission) — tant que la file n'est pas vide, on se réabonne seulement si d'autres
// soumissions sont arrivées entre-temps. Installé à la demande (premier abonné), jamais sous
// `?gpumeter=0`, le bras témoin du banc.
// Bornes : une soumission qui attend derrière le travail d'un AUTRE onglet compte comme occupée (le
// GPU l'est, de fait) ; les `writeBuffer` et `mapAsync` ne passent pas par `submit` et ne comptent pas.

type Queue = { submit(cbs: unknown[]): void; onSubmittedWorkDone(): Promise<void> };

export class GpuBusyMeter {
	private seq = 0;
	private watching = false;
	private busySince = 0;    // début de la rafale en cours (0 = file vide)
	private busyMs = 0;       // occupation accumulée depuis le dernier échantillon
	private windowStart = performance.now();
	private dead = false;

	constructor(private readonly queue: Queue) {
		const submit = queue.submit.bind(queue);
		queue.submit = (cbs: unknown[]) => {
			submit(cbs);
			this.onSubmit();
		};
	}

	private onSubmit(): void {
		this.seq++;
		if (this.watching || this.dead) return;
		this.watching = true;
		if (!this.busySince) this.busySince = performance.now();
		void this.watch();
	}

	private async watch(): Promise<void> {
		for (;;) {
			const s = this.seq;
			try {
				await this.queue.onSubmittedWorkDone();
			} catch {
				this.dead = true; // device perdu : plus rien ne s'exécutera sur cette file
			}
			if (this.dead || this.seq === s) break; // rien de neuf soumis pendant l'attente : file vide
		}
		if (this.busySince) this.busyMs += performance.now() - this.busySince;
		this.busySince = 0;
		this.watching = false;
	}

	/** Fraction [0, 1] du temps écoulé depuis l'échantillon précédent où notre travail occupait le GPU. */
	sample(): number {
		const now = performance.now();
		let busy = this.busyMs;
		if (this.busySince) { busy += now - this.busySince; this.busySince = now; }
		const span = now - this.windowStart;
		this.busyMs = 0;
		this.windowStart = now;
		return span > 0 ? Math.max(0, Math.min(1, busy / span)) : 0;
	}
}
