# Bancs de mesure (vrai navigateur, build de production)

Ce dossier existe parce qu'il manquait. Les chiffres publiés — sur la landing, dans `/vs-webllm`,
dans le README, dans la ROADMAP — viennent tous de bancs Playwright qui, jusqu'au 2026-08-15,
vivaient dans des dossiers temporaires de session : réécrits à chaque fois, perdus ensuite, et
impossibles à rejouer par quiconque. `/vs-webllm` affirmait même « le harnais de mesure est dans le
dépôt » ; ce n'était pas vrai. Ça l'est.

## Prérequis

Les bancs pilotent un **vrai Chrome** contre un **build de production** — jamais le dev server, dont
les temps ne veulent rien dire.

```bash
npm run build && npx next start -p 3618     # dans un terminal
npm i -g playwright-core                     # une fois (non listé en dépendance : outil, pas produit)
npx playwright install chromium              # le binaire, si absent
```

`chrome.mjs` retrouve seul le binaire installé : son dossier porte un numéro de build
(`chromium-1223`, `chromium-1228`…) qui change aux mises à jour, et un chemin en dur casse ce
jour-là avec un message qui n'explique rien.

## Les bancs

### `bench-decode.mjs` — le juge d'une optimisation

Compare le débit AVANT/APRÈS un kill-switch, en quatre bras **alternés** (avant/après/avant/après) :
sans l'alternance, le premier bras profite d'un GPU froid et le dernier d'un cache chaud, et l'on
mesure la machine au lieu du code.

```bash
node scripts/e2e/bench-decode.mjs --flag=rmsvec --model=Qwen/Qwen3-0.6B-GGUF --shots=3
node scripts/e2e/bench-decode.mjs --flag=topkpar --model=romainkh14/LFM2.5-230M_BRIK --shots=4
BENCHLOG=res.log node scripts/e2e/bench-decode.mjs --flag=gemv   # suivre l'avancement en direct
```

Ce qui se charge APRÈS le modèle (le drafter DSpark) se mesure avec `--ready` : le bras « après »
attend cette ligne de console avant son premier tir, sinon il mesure l'ancien chemin. `--question`
change la question posée — l'acceptation d'un drafter dépend du texte (code, prose, recette).

```bash
node scripts/e2e/bench-decode.mjs --flag=dspark --model=LiquidAI/LFM2.5-1.2B-Instruct-GGUF --shots=5 \
  --ready='drafter prêt' --question='Write a Python function is_prime(n) that returns True if n is prime.'
```

⚠️ Un autre travail GPU sur la machine (la boucle d'apprentissage des échecs) arrive par rafales et
touche les bras inégalement : le 2026-12-08, le bras témoin est passé de 62 à 43 t/s d'une passe à
l'autre. Plus de passes, ou machine au calme.

⚠️ **Lire la variance avant de conclure.** Le banc affiche chaque tir, pas seulement la médiane :
sur un petit modèle ils s'étalent facilement de ±15 %, et un écart de 2 % entre les bras ne veut
alors rien dire. C'est ce qui a évité de publier un faux gain pour `top_k` le 2026-08-15.

### `profile-decode.mjs` — où part le temps GPU

Relève le budget par passe (`?gpuprofile=1`) sur trois générations réelles.

```bash
node scripts/e2e/profile-decode.mjs romainkh14/LFM2.5-230M_BRIK
```

⚠️ Ce rapport classe « ce qui coûte quand on ne peut pas recouvrir » : poser des horodatages autour
d'une passe l'isole, donc les passes **courtes et nombreuses** y sont surestimées. Excellent pour
choisir quoi regarder, trompeur pour annoncer un pourcentage — `top_k` y pesait 10,1 % et n'a rien
rapporté une fois corrigé. Le juge reste `bench-decode.mjs`.

### `encode-share.mjs` + `pass-overhead.mjs` — la part CPU d'un jeton, et ce qu'est l'attente

`encode-share.mjs` charge le chat avec `?encstat=1` (`src/lib/webgpu/encStat.ts` : enveloppe le
device, rien quand c'est éteint) et découpe chaque jeton : JS hors moteur, **enregistrement** des
passes (dont bind groups, `getBindGroupLayout`, `writeBuffer`), appel `submit`, **attente** jusqu'à la
relecture, trames annexes. `pass-overhead.mjs` mesure, sans calcul, ce que coûte la STRUCTURE de
N dispatchs dépendants (une passe chacun ou une seule passe, bind group neuf ou réutilisé, uniforme
écrit ou non) : la part de l'attente qui n'est pas du calcul, et la borne haute des « immediates ».

```bash
node scripts/e2e/encode-share.mjs --model=romainkh14/LFM2.5-230M_BRIK --shots=3
node scripts/e2e/encode-share.mjs --model=Qwen/Qwen3-0.6B-GGUF --think=off
node scripts/e2e/pass-overhead.mjs --n=194,482 --rounds=40
```

⚠️ Pas d'horodatage GPU dans `encStat` : une passe vide ajoutée en fin de trame ne touche aucun
tampon, Metal l'exécute sans attendre les autres (rendait 0,05 ms pour un forward de 7 ms).

### `attn-decode.mjs` — l'attention de décodage seule, selon la longueur du contexte

Fait tourner `attention_decode` (source lue dans `src/lib/webgpu/wgsl/attention.ts`) sur une chaîne
de couches dépendantes, aux formes d'un modèle (`--heads --kv --hd --layers`), pour plusieurs
longueurs (`--L=512,1024,…`), contre des prototypes split-K écrits dans le banc (`--chunks`). Chaque
prototype est d'abord comparé au kernel du moteur (écart relatif). `--load=22` ajoute avant chaque
attention une passe qui lit 22 Mo, pour un GPU chargé comme dans un vrai forward.

```bash
node scripts/e2e/attn-decode.mjs                         # Qwen3 0.6B : 16 têtes, 8 KV, 128, 28 couches
node scripts/e2e/attn-decode.mjs --load=22 --chunks=128,256
```

Relevé du 2026-12-07 (M4) : le kernel d'un seul tenant plafonne à 12 Go/s à toute longueur ;
tranches de 64 : ×1,4 à 96 positions, ×4 à 384-512, ×4,7 à 1 024, ×6,3 à 8 192 — d'où le split-K du
moteur (`?attnsplit=0` = bras témoin, ROADMAP § 34.7). Les prototypes du banc restent la référence de
mesure : ils ne lisent pas les kernels `…_split` du moteur.

### `profile-prefill.mjs` — où part le temps GPU du PREFILL

Même instrument que `profile-decode.mjs`, braqué sur l'autre phase : la « lecture du prompt », celle
qui fait attendre avant le premier mot. Deux précautions le distinguent, parce qu'un chat passe
l'essentiel de son temps à décoder et qu'un rapport brut noie le prefill dedans : compteurs remis à
zéro après un échange de chauffe, et lecture **par nom de kernel** (`attention_prefill` /
`matmul_t_q8_shared` = prefill ; `attention_decode` / `matmul_t_q8_vec` = décodage).

```bash
node scripts/e2e/profile-prefill.mjs Qwen/Qwen3-0.6B-GGUF                  # le défaut
node scripts/e2e/profile-prefill.mjs Qwen/Qwen3-0.6B-GGUF '&attnprefill=0' # le bras témoin
```

Il affiche la **longueur de prompt réellement vue par le moteur** à chaque tour. Ce n'est pas
décoratif : c'est la preuve qu'on mesure bien un prefill long. Un prompt court ne dit rien de cette
phase — l'attention y croît en O(n²) quand le reste croît en O(n).

### `flops.mjs` — le plafond de CALCUL de la machine

Le pendant de `bandwidth.mjs` pour le prefill (compute-bound là où le décodage est memory-bound).
Mesure le plafond FMA pur, puis des MAQUETTES de boucles internes de GEMM (rapport lectures
partagées/FMA) — pour choisir la structure d'un kernel AVANT de l'écrire.

```bash
node scripts/e2e/flops.mjs    # autonome : sert sa propre page, n'exige pas next start
```

Relevé du 2026-08-18 (Apple, metal-3) : plafond FMA **2825 GFLOP/s** ; la boucle interne des
GEMM v1 (6 lectures scalaires / 8 FMA) plafonne à **973** — exactement le débit des kernels réels —
et le bloc 4×8 en vec4 à **1683**. C'est ce relevé qui a dicté `matmul_t_q8/q4_shared2`.
⚠️ Une maquette dit le plafond d'une STRUCTURE, pas le gain d'un kernel : la première v2 écrite sur
la foi de la maquette perdait ses écritures de composantes vec4 à indice dynamique (Metal les jette
en silence), et la seconde (forme dot-produit) rendait ×0,91 — seule la troisième (produit
extérieur + transposition en registres) a tenu la promesse. Le juge reste `bench-decode.mjs`.

### `fruit-fly.mjs` — la page qui publie un chiffre mesuré chez le VISITEUR

`/fruit-fly` compare le GPU du lecteur au connectome de la drosophile (166 000 neurones, 125 M de
synapses — Janelia/Google, *Cell*, 03/09/2026). Le chiffre de la mouche vient d'une publication ;
celui du GPU est mesuré dans l'onglet au clic (`src/lib/webgpu/flyBench.ts`). Ce banc vérifie les
trois choses qui rendraient la page mensongère si elles lâchaient :

```bash
npm run build && npx next start -p 3618
node scripts/e2e/fruit-fly.mjs
```

1. **le gate** — un débit ne s'affiche QUE si le kernel a retrouvé sa référence CPU, et les deux
   chiffres du panneau (GFLOP/s et balayages/s) doivent être le même chiffre vu deux fois ;
2. **le bras témoin** `?flybench=0` — page sans chiffre, et qui dit pourquoi ;
3. **le bilinguisme** — anglais canonique, français sous `/fr`, nombres formatés dans la langue de
   la page, et `<html lang>` correct. C'est ce dernier point qui a fait tomber le bug de langue du
   § 16 de la ROADMAP : **toutes** les pages `/fr` servaient `lang="en"`.

⚠️ Le garde-fou d'ordre de grandeur est LARGE à dessein (5 à 4000 GFLOP/s) : ce banc doit passer du
téléphone au GPU discret. Il attrape un kernel qui rend 0 ou l'infini, pas un GPU lent. Relevé de
référence sur la machine de dev : **~490 GFLOP/s**, à ±0,6 % sur six chargements (cf. la rampe de
fréquence, ROADMAP § 16 — sans elle c'était ±13 %).

### `validate-kernels.mjs` — la boucle courte quand on écrit un kernel

Fait tourner `window.__selfValidate()` : exactement la validation que subit tout chargement de
modèle (chaque kernel contre sa référence CPU), mais **sans télécharger de modèle** — quelques
secondes.

```bash
node scripts/e2e/validate-kernels.mjs
```

Il rend aussi l'état des **gates non bloquants**. C'est le piège à surveiller : un kernel faux ne
fait pas échouer le chargement, il **disparaît** au profit d'un repli plus lent. Un gate à `false`
est donc un échec, même quand la ligne de sortie dit « OK » — le script sort en code 1 dans ce cas.

Hors navigateur, `scripts/selfvalidate-dump.mjs` sort l'état COMPLET de la même validation en
Dawn natif (retour, chaque gate `…Ok`, chaque verdict) pour un arbre `src/` donné. C'est la preuve
d'un déplacement de code (sortie identique entre HEAD et l'arbre modifié, paires alternées) et
l'outil de chasse d'un gate intermittent (le lancer N fois, compter les KO).

```bash
git archive HEAD src | tar -x -C /tmp/head
node scripts/selfvalidate-dump.mjs /tmp/head > head.txt && node scripts/selfvalidate-dump.mjs > now.txt
```

### `rope-family.mjs` — non-régression des familles à RoPE « NORM »

Charge Llama 3.2, Ministral 3 et SmolLM3, pose une question factuelle, et vérifie la réponse. Un
RoPE mal apparié ne se trompe pas « un peu » : il part en charabia fluide. Une réponse juste est
donc un test discriminant.

```bash
node scripts/e2e/rope-family.mjs ''             # le défaut du build
node scripts/e2e/rope-family.mjs '&ropenorm=0'  # l'ancien chemin, pour l'A/B
```

### `chat-smoke.mjs` — une arch tourne-t-elle dans le chat du SITE ?

Charge un modèle par deeplink et pose trois questions à réponse connue ; le 3e tour demande de se
souvenir du 1er. C'est ce tour-là qui attrape un état récurrent (DeltaNet, shortconv) mal repris
entre deux tours : le modèle ne plante pas, il répond faux. Le SDK et la CLI ne passent pas par ce
chemin : une arch validée côté SDK peut très bien mourir dans le chat (Qwen 3.5, jusqu'au 2026-12-07).

```bash
node scripts/e2e/chat-smoke.mjs --model=unsloth/Qwen3.5-0.8B-GGUF --file=Qwen3.5-0.8B-Q4_K_M.gguf
node scripts/e2e/chat-smoke.mjs --model=unsloth/gemma-4-E2B-it-GGUF --file=gemma-4-E2B-it-Q3_K_S.gguf
```

### `chat-replay.mjs` — la boucle du chat a-t-elle changé de comportement ?

Le juge d'une refonte de `handleSendMessage` / `src/app/chatTurn.ts`. Il rejoue 8 scénarios
(multi-tours avec réutilisation KV, calculatrice, réflexion off / low avec fermeture forcée,
`?gputopk=0&kvreuse=0&tokcache=0`, plafond de 512 tokens puis « Continuer », arrêt, file d'attente,
LFM3 puis Qwen 3.5 en direct et en réflexion — leur gabarit ouvre lui-même `<think>` —, recherche
Wikipédia) avec `Math.random` **à graine fixe**, réinitialisée
avant chaque envoi : l'échantillonnage devient déterministe, et deux builds se comparent au
caractère près (texte, bandeau, coupure). Toujours deux passes sur la référence d'abord — si elles
ne s'accordent pas entre elles, la comparaison ne prouve rien.

```bash
node scripts/e2e/chat-replay.mjs /tmp/ref1.jsonl && node scripts/e2e/chat-replay.mjs /tmp/ref2.jsonl   # build HEAD
node scripts/e2e/chat-replay.mjs /tmp/new.jsonl                                                       # build modifié
node scripts/e2e/chat-replay.mjs --compare /tmp/ref1.jsonl,/tmp/ref2.jsonl /tmp/new.jsonl
```

⚠️ La graine fixe vaut aussi pour les entrées aléatoires de `selfValidate` au chargement : avec
elle, le gate non bloquant « GEMV 4 colonnes » tombe à CHAQUE chargement (q4 m=1 k=2560 n=33) —
c'est la reproduction déterministe d'un KO intermittent connu (ROADMAP § 34.4), pas un défaut du
banc. Le scénario D (arrêt minuté) ne se compare qu'en forme. Une balise `<think>` / `</think>`
rendue en clair dans une bulle est un écart, quelle que soit la référence.

### `bench-classify.mjs` — classify()/generate() de la classe pure (résident vs JS)

⚠️ **Sans page depuis le 2026-10-07** : `/local-ai` (et sa démo classer/extraire) a été retirée, l'URL
redirige vers `/docs/sdk`. Le banc échoue donc tel quel ; à rebrancher sur une page de test minimale
(le `git show` du commit de retrait rend `LocalAiDemo.tsx`) le jour où le chemin résident de
`classify()` se re-mesure. Le ×20,6 publié reste celui du 2026-08-25, mesuré sur l'ancienne page.

Le premier banc de perf des API « classe pure » (`Lfm2Model.classify`/`generateResident`), mesuré
sur la démo `/local-ai` : bras ALTERNÉS par rechargement de page, `?lfm2resident=0` en témoin, et la
SORTIE vérifiée à chaque tir (« Positive » au sentiment, l'email exact à l'extraction) — une
accélération qui change la réponse n'est pas une accélération, et le banc échoue sur une sortie
fausse, pas sur un ratio décevant.

```bash
node scripts/e2e/bench-classify.mjs 3 --rounds=2   # 3 tirs mesurés par cas, 2 rounds par bras
```

⚠️ Sa résolution est le pas de sondage (200 ms) : un chemin plus rapide que ça rend « ≤0,2 s », et
le ratio affiché est un MINORANT. Relevé du 2026-08-24 (LFM2.5 230M q4) : classify 4,2 s → ≤0,2 s
(×20,6), extraction 2,8 s → ≤0,2 s (×13,8).

### `sdk-speculative.mjs` — l'option `speculative` du SDK : même texte, combien plus vite ?

Le chat a son A/B DSpark (`bench-decode --flag=dspark --ready='drafter prêt'`) ; le SDK a sa propre
boucle (`generateDspark`), mesurée ici sur `/sdk-demo` (le `/sdk.js` servi : `npm run build:sdk`
d'abord). Une session par tir, GLOUTON, bras alternés par prompt (code, prose, recette) ; le banc
vérifie que le texte est IDENTIQUE entre les bras, donc le rapport des durées est celui des débits.

```bash
node scripts/e2e/sdk-speculative.mjs 3          # 3 tirs par bras, modèle 'lfm2.5-1.2b', 300 jetons max
```

Relevé du 2026-12-08 (boucle d'échecs suspendue) : ask() complet code ×1,64, recette ×1,13, prose
×1,09, textes identiques. Le temps comprend le prefill du prompt système du SDK : le ratio est plus
bas que celui du décodage seul.

### `bench-expert-miss.mjs` — ce que coûte un expert absent de la VRAM (cache d'experts MoE)

Pas de build : le banc sert sa propre page (OPFS exige une origine) et travaille dans un worker,
comme le moteur du SDK. Il écrit un fichier OPFS de 2 Go, puis mesure, à la taille d'un expert de
coder-max (gate + up Q4_K, down Q6_K = 1,95 Mo en 3 tranches éloignées) : la lecture OPFS synchrone,
`writeBuffer`, la lecture directe dans un tampon de transit mappé, `File.slice` asynchrone, et
l'aller-retour GPU → CPU d'un petit relevé (le prix de savoir quels experts une couche veut).

```bash
node scripts/e2e/bench-expert-miss.mjs
python3 -I scripts/moe/ssd-cold.py <gros fichier>     # le même motif, SSD froid (F_NOCACHE)
node scripts/moe/routes.mjs <qwen35moe.gguf> routes.json && node scripts/moe/cache-sim.mjs routes.json
```

Relevé du 2026-12-08 (ROADMAP § 34.10) : 8 défauts d'une couche en 2,5-4,4 ms (0,3-0,55 ms par
expert, fichier en cache de pages), aller-retour 0,2 ms, SSD froid 0,68 ms/expert à 8 lectures
parallèles. ⚠️ Le premier tirage, boucle d'échecs active et swap plein, sortait 1,8× plus lent que
le second : machine au calme, et deux tirages.

## Écrire un banc : ce que ces trois-là ont appris

- **Viser le bon dialogue.** Le panneau Stockage ET la confirmation portent tous deux
  `role="dialog"` : un sélecteur trop large reclique le bouton d'ouverture et l'on conclut qu'une
  action « ne part pas ». Cibler celui qui porte `aria-modal="true"`.
- **Attendre l'état POSÉ pour auditer.** Un audit d'accessibilité lancé pendant qu'un élément finit
  son fondu mesure une couleur mélangée et invente des violations de contraste.
- **Une seule page à la fois.** Deux pages ouvertes = deux devices WebGPU sur le même GPU : la
  génération s'enlise sans erreur.
- **Ne jamais faire dépendre le verdict d'un compteur de messages** sans vérifier qu'il a bougé : une
  conversation restaurée fausse le compte, et le tir passe pour « abandonné ».
- **« Une génération est finie » ne se lit pas sur le dernier message.** Le tour précédent porte déjà
  son « Total : » en pied : guetter ce motif seul rend la main **immédiatement après l'envoi**. Le
  banc file alors avant même le prefill et sort un rapport sans la moindre passe de prefill — qu'on
  lit comme « ce kernel n'est jamais dispatché ». Compter les messages AVANT l'envoi, attendre le
  (n+1)-ième. (Coût de la leçon : 2026-08-16, un faux diagnostic sur `attention_prefill`.)
- **… et « Total : » ne veut pas dire « fini ».** Les stats sont rendues dès le PREMIER rafraîchissement
  du flux (~120 ms après le début du décodage) depuis qu'elles restent dans le DOM (2026-09-23). Un
  banc qui sonde toutes les 2 s lit donc une génération longue à mi-course : débit des premiers
  tokens, texte partiel, et la suite tombe dans la fenêtre du tir suivant. La fin, c'est le bouton
  Stop disparu (`.claude-send-btn.stop`, le critère de `chat-replay`). Vu le 2026-12-07 sur Qwen3
  0.6B (~15 s de génération lues à 2 s) ; corrigé dans les six bancs qui guettaient « Total : ».
- **Adapter le prompt à la phase qu'on mesure.** `--long=1` sur `bench-decode.mjs` substitue un pavé
  de ~500 tokens : sur une question courte, la ligne « PREFILL » ne bouge pas quel que soit le
  kernel, et un banc court aurait classé « sans gain » un kernel qui divise le prefill par dix.
- **Un modèle « thinking » fait expirer les tirs, pas échouer le moteur.** DeepSeek-R1 et Qwen3
  dépensent un budget `<think>` (défaut `medium` = 700 tokens) qui s'AJOUTE à `maxTokens` : sur un 7B
  à ~10 t/s, le tir frôle les 300 s d'attente du banc, et rend « tir abandonné (aucune réponse) » —
  un échec de patience que rien ne distingue d'une panne. `--think=off` sur `bench-decode.mjs`
  préremplit un `<think></think>` vide ; le prefill, lui, est inchangé. (2026-08-16, sur le 7B.)
- **Les verrous `Singleton*` du profil Chrome survivent à un banc interrompu.** Ils pointent alors un
  PID mort, et le lancement suivant s'ouvre sur un profil qui n'est pas celui qu'on croit — donc sans
  le cache du modèle (~1 Go). Le banc meurt sur un `waitForFunction: Timeout` qui accuse le moteur
  alors que le coupable est un fichier de verrou. `chrome.mjs` les nettoie à l'import.

### `image-cache.mjs` — « j'ai le modèle sur le disque et l'app ne me le propose pas »

Le banc des LECTEURS de cache du pipeline image. Il ne télécharge **aucun octet de poids** : il pose
des entrées témoins aux clés exactes que le code interroge (les clés viennent de
`imageBrikRangeStatus`, donc du même code que le lecteur), puis lit ce que l'interface en dit.

```bash
npm run test:imgcache      # build de prod sur 3618 requis
```

Il garde trois choses qui ont chacune été fausses :
1. le décodeur **TAESD** vit dans le bucket `brimkern-model-cache` (fichier entier écrit par
   `cachedBuf`), pas dans `brik-range-v1` (les plages) — le chercher dans le mauvais bucket rendait
   `imageModelCached` toujours faux, donc l'auto-reprise d'une conversation image impossible ;
2. un fichier dont seul l'**en-tête** est en cache ne compte PAS comme téléchargé — et c'est la
   vérification elle-même qui écrit ces deux plages, donc le piège se referme tout seul sur un test
   par préfixe d'URL ;
3. la carte image annonce son **poids** (1,29 Go pour SD-Turbo, 446 Mo pour SDXS) quand elle n'est pas
   en cache, et le badge « Téléchargé » quand elle l'est.

⚠️ L'état exact est ASYNCHRONE (deux lectures d'en-tête + une interrogation par shard) : la carte
s'affiche d'abord « non téléchargée » puis se corrige. Le banc attend que le texte se STABILISE — lire
tout de suite mesure l'état intermédiaire.

### `hf-space.mjs` — le Space vitrine, avant de le publier

Le Space statique de Hugging Face est la « preuve vivante » que citent les deux PR `huggingface.js` :
c'est la première chose qu'un mainteneur du Hub ouvrira. Il ne passe par AUCUN chemin du site — le SDK
y est servi en fichier statique, sans Next, et le modèle vient d'une autre origine — donc aucun autre
banc ne le couvre.

```bash
npm run build:hf-space && npm run test:hfspace       # profil chaud
node scripts/e2e/hf-space.mjs --froid                # re-télécharge les 149 Mo
```

Il sert `.hf-space/` sur un port éphémère (comme `flops.mjs` sert sa propre page), charge vraiment le
modèle depuis le Hub et exige une **vraie réponse**. Il garde aussi trois choses qui ne sont pas de la
correction de code : la page est en **anglais** (la version que le Hub trouve), elle dit **Brimkern**
et pas l'ancien nom, et le chiffre affiché est celui qu'on mesure — la vitrine annonçait **~40 t/s**
pour un modèle qui en fait ~158, soit quatre fois moins que la vérité.

⚠️ Deux pièges de banc payés ici : une **fonction ne traverse pas `page.evaluate`** (elle revient
`undefined`, donc un test de `typeof` fait dehors échoue toujours, même quand tout va bien), et une
génération **streamée** valide sa première bribe si l'on attend « du texte non vide » — le signal de
fin est le bouton d'envoi qui se réactive, pas le premier token.

### `extension-google.mjs` — l'extension Chrome sur une page de résultats Google

```bash
npm run build:extension
node scripts/e2e/extension-google.mjs --fresh --shots=/tmp/x   # --fresh : premier usage (1,28 Go, ~8 min)
```

Pas de `next start` : le banc charge `packages/extension/dist` dans Chrome for Testing
(`--load-extension`) et vérifie la règle `udm=14` (vraie redirection `declarativeNetRequest`), la
lecture des résultats, le consentement, la réponse et ses sources, le second clic (moteur chaud),
les libellés anglais, le thème sombre, et axe-core sur le panneau.

⚠️ Google sert un captcha (`/sorry/`) au Chrome piloté : la page de résultats est
`fixtures/google-serp-fr.html` (structure de Google, textes du banc), servie par interception
Playwright — interception qui passe APRÈS la redirection de l'extension, d'où l'URL servie déjà en
`udm=14`. Profil dédié `chrome-profile-ext` : il garde le modèle d'un tirage à l'autre (même chemin
d'extension = même origine de cache).

Le VRAI Google, lui, se vérifie dans un Chrome **non piloté** : le captcha vient du mode automatisé
de Playwright (`--enable-automation`), pas de Chrome. Lancer Chrome for Testing à la main avec
`--user-data-dir=… --load-extension=packages/extension/dist --remote-debugging-port=9333`, puis
`chromium.connectOverCDP('http://127.0.0.1:9333')` → `navigator.webdriver` = false, vraie page.
C'est ainsi qu'on a trouvé, le 2026-11-14, les liens `/goto?url=<jeton>` que la fixture ignorait.
⚠️ Jamais en même temps que ce banc sur le même profil : deux Chrome sur un profil = délai expiré.

### `serp-capture.mjs` + `serp-quality.mjs` — la QUALITÉ des réponses sur de vraies pages

```bash
node scripts/e2e/serp-capture.mjs          # à lancer par Romain (le mode auto de Claude Code le refuse)
node scripts/e2e/serp-quality.mjs --prompt=search --models=qwen3.5-2b,qwen3-0.6b-shop --passes=2
node scripts/e2e/serp-quality.mjs --prompt=search --penalty=1.3 --models=qwen3-0.6b-shop
```

`serp-capture` enregistre la sortie de `serp.ts` pour les 24 requêtes de `serp-queries.json`
(`serp-captures/`, ignoré par git : contenu de Google). `serp-quality` rejoue la réponse EXACTE de
l'extension (`answer.ts` partagé) et compte ce qui se compte seul : fait attendu, langue, fuite
« boutique », refus, nombres absents des extraits (`nonSources`, un signal, pas un juge). Le
verdict, lui, se fait en LISANT les réponses (juste / partielle / fausse) : un fait présent peut
entourer une explication fausse. `--prompt=sdk|web|search`, `--penalty=` (format `search`).
Profil partagé `chrome-profile` (cache des modèles des autres bancs), page servie par interception.
