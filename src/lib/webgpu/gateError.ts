// Un modèle (ou une capacité) REFUSÉ parce que son gate selfValidate est tombé, ou que son
// kill-switch d'URL l'a coupé. Le message est en anglais — la version canonique, celle que voient
// le SDK, la CLI et la console — et le site l'affiche dans la langue de la page grâce à `fr`
// (AGENTS.md règle 3 : une chaîne qui finit à l'écran est bilingue, même quand elle vient du moteur).
// Les refus étaient tous en français seul : sur le site anglais, « LFM3 indisponible sur ce GPU ».

export class GateError extends Error {
	readonly fr: string;
	constructor(en: string, fr: string) {
		super(en);
		this.name = 'GateError';
		this.fr = fr;
	}
}

/** Le texte d'un refus de gate dans la langue de la page, ou null si `e` n'en est pas un. */
export function gateErrorText(e: unknown, t: (en: string, fr: string) => string): string | null {
	// Par le nom plutôt que instanceof : l'erreur peut traverser un worker ou un second bundle.
	if (!e || typeof e !== 'object' || (e as Error).name !== 'GateError') return null;
	const fr = (e as GateError).fr;
	return typeof fr === 'string' ? t((e as Error).message, fr) : (e as Error).message;
}
