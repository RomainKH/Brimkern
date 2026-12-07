// ?encstat=1 — OÙ PART LE TEMPS D'UN JETON, côté CPU (ROADMAP § 34, étape 4).
//
// POURQUOI. Chrome 149-150 a apporté les « immediates » (`var<immediate>` + `setImmediates`) : des
// constantes poussées dans l'encodeur, sans tampon uniforme ni bind group. Le moteur, lui, crée un
// uniforme (pool) ET un bind group PAR passe. Avant d'écrire quoi que ce soit, la question est de
// savoir si ce travail CPU pèse dans le temps d'un jeton — sur les PETITS modèles surtout, où le GPU
// finit vite et où un coût fixe par passe se voit le plus.
//
// CE QUE ÇA MESURE. Les chemins de décodage du chat font, par jeton, une ou plusieurs « trames » :
// createCommandEncoder → [ENREGISTREMENT des passes : bind groups, writeBuffer des uniformes] →
// queue.submit → [ATTENTE : le processus GPU de Chrome décode/valide les commandes, Metal exécute, la
// relecture revient] → mapAsync résolu. L'instrument enveloppe le device et horodate ces frontières,
// trame par trame, avec les compteurs (passes, bind groups, écritures). Ce qui sépare deux trames
// est le JS hors moteur (échantillonnage, détokenisation, UI). Banc : scripts/e2e/encode-share.mjs.
//
// ⚠️ Pas d'horodatage GPU ici, et c'est voulu. Essayé : début de la 1re passe → fin d'une passe vide
// ajoutée en dernier. Rendait 0,05 ms pour un forward de 7 ms : la passe vide ne touche aucun
// tampon, Metal l'exécute sans attendre les autres. La part « structure » (passes, bind groups,
// uniformes) de l'attente se mesure à part, sans calcul : scripts/e2e/pass-overhead.mjs.
// ⚠️ Éteint (cas normal), rien n'est enveloppé : une session normale est bit à bit celle d'avant.

// Même convention que kernels.ts : les types WebGPU ne sont pas dans la lib TS du projet.
type GPUAny = ReturnType<typeof Object.create>;

export interface EncFrame {
	t0: number;          // createCommandEncoder (performance.now, ms)
	tSubmit: number;     // entrée dans queue.submit
	submitMs: number;    // durée de l'appel submit lui-même (JS)
	tDone: number;       // résolution du premier mapAsync lancé après ce submit (0 : aucun)
	passes: number;
	binds: number;       // createBindGroup pendant l'enregistrement
	bindMs: number;
	layouts: number;     // getBindGroupLayout pendant l'enregistrement (un par passe dans recordPass)
	layoutMs: number;
	writes: number;      // queue.writeBuffer pendant l'enregistrement
	writeBytes: number;
	writeMs: number;
}

export function installEncStat(device: GPUAny): void {
	const G = globalThis as GPUAny;
	const now = () => performance.now();
	let frames: EncFrame[] = [];
	let cur: EncFrame | null = null;      // encodeur en cours d'enregistrement
	let awaiting: EncFrame[] = [];       // soumis, en attente d'une relecture
	const cbFrame = new WeakMap<object, EncFrame>();

	const origCE = device.createCommandEncoder.bind(device);
	device.createCommandEncoder = (desc?: GPUAny) => {
		const enc = origCE(desc);
		const f: EncFrame = { t0: now(), tSubmit: 0, submitMs: 0, tDone: 0, passes: 0, binds: 0, bindMs: 0, layouts: 0, layoutMs: 0, writes: 0, writeBytes: 0, writeMs: 0 };
		cur = f;
		const origBCP = enc.beginComputePass.bind(enc);
		enc.beginComputePass = (d?: GPUAny) => { f.passes++; return origBCP(d); };
		const origFinish = enc.finish.bind(enc);
		enc.finish = (d?: GPUAny) => { const cb = origFinish(d); cbFrame.set(cb, f); return cb; };
		return enc;
	};

	const origBG = device.createBindGroup.bind(device);
	device.createBindGroup = (d: GPUAny) => {
		const t = now();
		const g = origBG(d);
		if (cur) { cur.binds++; cur.bindMs += now() - t; }
		return g;
	};

	const origPipe = device.createComputePipeline.bind(device);
	device.createComputePipeline = (d: GPUAny) => {
		const p = origPipe(d);
		const origLayout = p.getBindGroupLayout.bind(p);
		p.getBindGroupLayout = (i: number) => {
			const t = now();
			const l = origLayout(i);
			if (cur) { cur.layouts++; cur.layoutMs += now() - t; }
			return l;
		};
		return p;
	};

	const q = device.queue;
	const origWB = q.writeBuffer.bind(q);
	q.writeBuffer = (...a: GPUAny[]) => {
		const t = now();
		origWB(...a);
		if (cur) { cur.writes++; cur.writeBytes += a[4] !== undefined ? a[4] * (a[2]?.BYTES_PER_ELEMENT ?? 1) : (a[2]?.byteLength ?? 0); cur.writeMs += now() - t; }
	};

	const origSubmit = q.submit.bind(q);
	q.submit = (cbs: GPUAny[]) => {
		const t = now();
		origSubmit(cbs);
		const dt = now() - t;
		for (const cb of cbs) {
			const f = cbFrame.get(cb);
			if (!f) continue;
			f.tSubmit = t;
			f.submitMs = dt;
			frames.push(f);
			awaiting.push(f);
			if (f === cur) cur = null;
		}
		if (frames.length > 50000) frames = frames.slice(-25000);
	};

	const origCB = device.createBuffer.bind(device);
	device.createBuffer = (d: GPUAny) => {
		const b = origCB(d);
		if (d && (d.usage & G.GPUBufferUsage.MAP_READ)) {
			const origMap = b.mapAsync.bind(b);
			b.mapAsync = (...a: GPUAny[]) => {
				const waiting = awaiting;
				awaiting = [];
				return origMap(...a).then((r: unknown) => {
					const t = now();
					for (const f of waiting) if (!f.tDone) f.tDone = t;
					return r;
				});
			};
		}
		return b;
	};

	G.__encStat = {
		reset(): void { frames = []; awaiting = []; cur = null; },
		frames(): EncFrame[] { return frames.map((f) => ({ ...f })); },
	};
	console.info('[webgpu] ?encstat=1 : chronométrage CPU par trame ACTIF — __encStat.frames()');
}
