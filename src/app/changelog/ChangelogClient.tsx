"use client";

// Client half of /changelog: the page shell (metadata) stays a Server Component in page.tsx;
// everything rendered lives here so the FR/EN toggle (useLocale) and t() can run. Every string is
// stored bilingual as { en, fr } and resolved at render time via the current locale.

import { useT } from '@/lib/i18n';
import DocsShell from '../docs/DocsShell';

interface L {
  en: string;
  fr: string;
}

interface Release {
  date: L;
  tagline: L;
  groups: { title: L; items: L[] }[];
}

const RELEASES: Release[] = [
  {
    date: { en: 'December 14, 2026', fr: '14 décembre 2026' },
    tagline: {
      en: 'SDK 0.8.11 can unload a model, the CLI stops stacking models in GPU memory when you switch, and brimkern serve speaks the Ollama API.',
      fr: 'Le SDK 0.8.11 sait décharger un modèle, la CLI cesse d’empiler les modèles en mémoire GPU quand on en change, et brimkern serve parle l’API Ollama.',
    },
    groups: [
      {
        title: { en: 'SDK 0.8.11: unload() and a temperature per question', fr: 'SDK 0.8.11 : unload() et une température par question' },
        items: [
          {
            en: 'A loaded model used to stay in memory until the tab or the process ended, so an application that switched models kept every one of them. unload(model) frees its weights, its cache and its GPU device at once, after any answer in progress; the next question on that model reloads it from the disk cache. Measured with brimkern serve on a Mac M4 (native engine), alternating Qwen 3 4B and Qwen 3.5 4B: before, the process held 12 GB with both loaded; now the previous model is unloaded at each switch, the GPU driver keeps about 2 MB after an unload, and the peak stays at 9.2–9.4 GB over four cycles. Up to about 4 GB of system memory can remain attached to the process after an unload: freed memory that the macOS allocator keeps and reuses at the next load.',
            fr: 'Un modèle chargé restait en mémoire jusqu’à la fin de l’onglet ou du processus : une application qui changeait de modèle les gardait tous. unload(model) libère d’un coup ses poids, son cache et son device GPU, après une éventuelle réponse en cours ; la prochaine question sur ce modèle le recharge depuis le cache disque. Mesuré avec brimkern serve sur un Mac M4 (moteur natif), en alternant Qwen 3 4B et Qwen 3.5 4B : avant, le processus occupait 12 Go avec les deux chargés ; désormais le modèle précédent est déchargé à chaque changement, le pilote GPU garde environ 2 Mo après un déchargement, et le pic reste à 9,2–9,4 Go sur quatre cycles. Jusqu’à environ 4 Go de mémoire système peuvent rester attachés au processus après un déchargement : de la mémoire libérée que l’allocateur de macOS garde et réutilise au chargement suivant.',
          },
          {
            en: 'ask() takes a temperature for one answer, so a server that receives one per request can serve several clients from one session.',
            fr: 'ask() accepte une température pour une seule réponse : un serveur qui en reçoit une par requête peut servir plusieurs clients avec une seule session.',
          },
        ],
      },
      {
        title: { en: 'CLI: a server that speaks Ollama, models that unload', fr: 'CLI : un serveur qui parle Ollama, des modèles qui se déchargent' },
        items: [
          {
            en: 'brimkern serve flattened every request into one user message, with the client’s system prompt pasted in as text: on a two-turn test the system prompt was ignored and “What is my name?” got “My name is Brimkern”. The system prompt and the earlier turns now reach the model as such, a follow-up request reuses the cached prefix, and the empty reasoning block of Qwen 3 no longer leaks into the stream. The server also speaks the Ollama API (/api/chat, /api/generate, /api/tags, /api/show, /api/ps): the official ollama and openai JavaScript clients work against it unchanged.',
            fr: 'brimkern serve aplatissait chaque requête en un seul message utilisateur, le prompt système du client collé dans le texte : sur un test à deux tours, le prompt système était ignoré et « Quel est mon nom ? » obtenait « Mon nom est Brimkern ». Le prompt système et les tours précédents arrivent désormais au modèle comme tels, une requête de suite reprend le préfixe en cache, et le bloc de réflexion vide de Qwen 3 ne fuit plus dans le flux. Le serveur parle aussi l’API Ollama (/api/chat, /api/generate, /api/tags, /api/show, /api/ps) : les clients JavaScript officiels ollama et openai fonctionnent dessus sans modification.',
          },
          {
            en: 'Switching models in serve, in the MCP server or with /model now unloads the previous one (SDK 0.8.11). serve and mcp also unload after 5 minutes without requests, like Ollama: --keep-alive=10m, 1h or -1 for never, keep_alive in an Ollama request, 0 to unload at once. Switching back to a model used to crash the process (each load created a new GPU instance and the previous one was freed under the model still using it); fixed.',
            fr: 'Changer de modèle dans serve, dans le serveur MCP ou avec /model décharge désormais le précédent (SDK 0.8.11). serve et mcp déchargent aussi après 5 minutes sans requête, comme Ollama : --keep-alive=10m, 1h ou -1 pour jamais, keep_alive dans une requête Ollama, 0 pour décharger tout de suite. Revenir à un modèle faisait planter le processus (chaque chargement créait une nouvelle instance GPU et la précédente était libérée sous le modèle qui l’utilisait encore) ; corrigé.',
          },
          {
            en: 'In herdr, a brimkern tab now shows as an agent with its state: working while it answers, blocked while an agent action waits for your OK, idle at the prompt.',
            fr: 'Dans herdr, un onglet brimkern apparaît désormais comme un agent avec son état : au travail pendant qu’il répond, bloqué quand une action de l’agent attend votre accord, au repos à l’invite.',
          },
          {
            en: 'The /model selector stacked its title line at every arrow key when a model path was wider than the terminal; fixed. A local path that does not exist is now reported as missing: it used to be read as a Hugging Face repository and saved as the default model, and such a saved default is now repaired.',
            fr: 'Le sélecteur /model empilait sa ligne de titre à chaque flèche quand le chemin d’un modèle dépassait la largeur du terminal ; corrigé. Un chemin local qui n’existe pas est désormais signalé comme introuvable : il était lu comme un dépôt Hugging Face et enregistré comme modèle par défaut, et un tel défaut enregistré est maintenant réparé.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'December 13, 2026', fr: '13 décembre 2026' },
    tagline: {
      en: 'The CLI installs on Windows (beta) and answers on a real NVIDIA card, the site shows the install command for your system, SDK 0.8.7 and 0.8.9 fix what that card revealed, SDK 0.8.8 makes Bonsai 2.5 27B decode faster with its MTP layer, and SDK 0.8.9 rewrites its main kernel and makes decoding 2.8× faster on that NVIDIA card.',
      fr: 'La CLI s’installe sous Windows (bêta) et répond sur une vraie carte NVIDIA, le site affiche la commande d’installation de votre système, les SDK 0.8.7 et 0.8.9 corrigent ce que cette carte a révélé, le SDK 0.8.8 accélère Bonsai 2.5 27B avec sa couche MTP, et le SDK 0.8.9 réécrit son kernel principal et décode 2,8× plus vite sur cette carte NVIDIA.',
    },
    groups: [
      {
        title: { en: 'CLI on Windows (beta)', fr: 'La CLI sous Windows (bêta)' },
        items: [
          {
            en: 'In PowerShell: irm https://brimkern.com/install.ps1 | iex, with Node.js 24+ and git; the script offers to install the missing ones with winget. On a GeForce RTX 3060 the default model answers correctly. On Windows the engine runs in the system browser (Chrome, else Edge, which every Windows 10 and 11 has): the native WebGPU library compiles shaders with FXC, an older Windows compiler that gets several kernels wrong and offers neither shader-f16 nor subgroups; the browser compiles with DXC and has both. --native keeps the native library. The home page and /cli now detect Windows and show that command instead of the macOS and Linux one. The installers no longer download a browser.',
            fr: 'Dans PowerShell : irm https://brimkern.com/install.ps1 | iex, avec Node.js 24+ et git ; le script propose d’installer ceux qui manquent avec winget. Sur une GeForce RTX 3060, le modèle par défaut répond juste. Sous Windows, le moteur tourne dans le navigateur du système (Chrome, sinon Edge, présent sur tout Windows 10 et 11) : la bibliothèque WebGPU native compile les shaders avec FXC, un ancien compilateur Windows qui fausse plusieurs kernels et n’offre ni shader-f16 ni subgroups ; le navigateur compile avec DXC et a les deux. --native garde la bibliothèque native. L’accueil et /cli détectent désormais Windows et affichent cette commande au lieu de celle de macOS et Linux. Les installeurs ne téléchargent plus de navigateur.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.10: loading overlaps the startup checks, sessions reuse what they have read', fr: 'SDK 0.8.10 : le chargement chevauche les contrôles de démarrage, les sessions réutilisent ce qu’elles ont lu' },
        items: [
          {
            en: 'The startup self-checks now run while the engine probes the file, reads the manifest, builds the tokenizer and uploads the layers whose upload depends on no check: BRIK int4, int8 and 3-bit matrices loaded as they are. Every other layer still waits for the checks. Qwen 3 4B on a Mac M4, alternated arms, identical text: 4.2–4.4 → 4.0–4.1 s in the browser engine, unchanged in the native one (3.2–3.4 s). The gain stays small because both share the GPU queue and the JavaScript thread: the checks slow down by about what the upload saves. Kill-switch ?loadahead=0.',
            fr: 'Les contrôles de démarrage tournent désormais pendant que le moteur sonde le fichier, lit le manifeste, construit le tokenizer et envoie les couches dont l’envoi ne dépend d’aucun contrôle : matrices BRIK int4, int8 et 3 bits chargées telles quelles. Toute autre couche attend toujours les contrôles. Qwen 3 4B sur un Mac M4, bras alternés, texte identique : 4,2–4,4 → 4,0–4,1 s dans le moteur navigateur, inchangé dans le moteur natif (3,2–3,4 s). Le gain reste modeste parce que les deux partagent la file GPU et le fil JavaScript : les contrôles ralentissent à peu près de ce que l’envoi fait gagner. Kill-switch ?loadahead=0.',
          },
          {
            en: 'A session no longer re-reads the whole conversation at every turn: when the new prompt starts like the previous one, only what follows is processed. Third turn of a CLI session with two files attached (Qwen 3 4B, native engine, Mac M4, 11,353-token prompt of which 5,085 reused, two alternated pairs): first token about 1.5× sooner, identical answers. Hybrid models with a recurrent state reuse it only on an exact continuation. Bonsai 27B’s MTP path reuses it too: in a three-step agent task (native engine, Mac M4) the first token of steps 2 and 3 comes after 6.1 and 6.8 s instead of 86.8 and 92.4 s, same text at every step, task 2 min 31 s instead of 5 min 36 s. A plain chat on Qwen 3.5 models (Bonsai, super-coder) now renders past turns as they were generated, so they are reused as well: second turn of a Bonsai chat, first token 1.9 s instead of 9.5 s, identical answers. Kill-switch ?kvreuse=0.',
            fr: 'Une session ne relit plus toute la conversation à chaque tour : quand le nouveau prompt commence comme le précédent, seule la suite est traitée. Troisième tour d’une session CLI avec deux fichiers joints (Qwen 3 4B, moteur natif, Mac M4, prompt de 11 353 tokens dont 5 085 réutilisés, deux paires alternées) : premier token environ 1,5× plus tôt, réponses identiques. Les modèles hybrides à état récurrent ne le réutilisent que sur une continuation exacte. La voie MTP de Bonsai 27B le réutilise aussi : dans une tâche d’agent en trois étapes (moteur natif, Mac M4), le premier token des étapes 2 et 3 arrive après 6,1 et 6,8 s au lieu de 86,8 et 92,4 s, même texte à chaque étape, tâche en 2 min 31 s au lieu de 5 min 36 s. Un chat simple sur les modèles Qwen 3.5 (Bonsai, super-coder) rend désormais les tours passés tels qu’ils ont été générés, donc réutilisés eux aussi : deuxième tour d’un chat Bonsai, premier token en 1,9 s au lieu de 9,5 s, réponses identiques. Kill-switch ?kvreuse=0.',
          },
          {
            en: 'Sessions get setSystem(prompt, { guardrails }) to change instructions without reloading, guardrails: false to leave a system prompt untouched (the default rules say the model has no tools), and a maxTokens option on ask() for one answer.',
            fr: 'Les sessions gagnent setSystem(prompt, { guardrails }) pour changer de consignes sans recharger, guardrails: false pour laisser un prompt système intact (les règles par défaut disent au modèle qu’il n’a pas d’outils), et une option maxTokens sur ask() pour une seule réponse.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.9: NVIDIA decoding, fewer GPU passes, faster startup, Bonsai 2.5 27B kernel, Windows checks', fr: 'SDK 0.8.9 : décodage sur NVIDIA, moins de passes GPU, démarrage plus court, kernel de Bonsai 2.5 27B, contrôles sous Windows' },
        items: [
          {
            en: 'The per-kernel profile of a GeForce RTX 3060 put 77.6 % of the GPU time in the matrix-vector product of decoding: one workgroup per weight row, about 1.26 million tiny workgroups per token, each re-reading the activations. A Mac absorbs that; an NVIDIA card does not. Decoding now handles 8 weight rows per workgroup and reads the activations once, for int4, int8 and Q4_K weights. Qwen 3 4B on that RTX 3060 (Edge, Windows), same answer in both runs: 8.0 → 22.3 tok/s. Unchanged on a Mac M4 (alternated arms, identical text in 10 runs).',
            fr: 'Le profil par kernel d’une GeForce RTX 3060 mettait 77,6 % du temps GPU dans le produit matrice-vecteur du décodage : un groupe de threads par ligne de poids, environ 1,26 million de petits groupes par jeton, chacun relisant les activations. Un Mac l’absorbe, pas une carte NVIDIA. Le décodage traite désormais 8 lignes de poids par groupe et lit les activations une seule fois, pour les poids int4, int8 et Q4_K. Qwen 3 4B sur cette RTX 3060 (Edge, Windows), même réponse dans les deux tirs : 8,0 → 22,3 jetons/s. Inchangé sur un Mac M4 (bras alternés, texte identique sur 10 tirs).',
          },
          {
            en: 'Fewer GPU passes per token: bind groups are reused from one token to the next, consecutive dispatches share one compute pass (651 → 39 passes per token), and the forward is submitted in parts so the GPU runs the first layers while the CPU records the rest. Native engine (the CLI on a Mac M4), alternated arms, identical text: Qwen 3 4B 21.7–22.4 → 26.9–28.0 tok/s, Qwen 3.5 0.8B 48.1 → 81.6 tok/s; in Chrome, Qwen 3.5 0.8B 61.7 → 81.3 tok/s. Kill-switches ?bgcache=0, ?onepass=0, ?chunksubmit=0.',
            fr: 'Moins de passes GPU par jeton : les groupes de liaison sont réutilisés d’un jeton au suivant, les dispatchs consécutifs partagent une seule passe de calcul (651 → 39 passes par jeton), et le forward part en plusieurs soumissions pour que le GPU exécute les premières couches pendant que le CPU enregistre la suite. Moteur natif (la CLI sur un Mac M4), bras alternés, texte identique : Qwen 3 4B 21,7–22,4 → 26,9–28,0 jetons/s, Qwen 3.5 0.8B 48,1 → 81,6 jetons/s ; dans Chrome, Qwen 3.5 0.8B 61,7 → 81,3 jetons/s. Kill-switches ?bgcache=0, ?onepass=0, ?chunksubmit=0.',
          },
          {
            en: 'Faster startup: the self-checks for mixture-of-experts and ternary PQ2_0 weights (1.4 of the 2.5 s of startup checks on a Mac M4) now run when a model that needs them loads, still before its first use, instead of at every start. Qwen 3 4B through the CLI loads in 3.4–3.8 s instead of 4.8–6.0 s. The CLI prints where the load time goes after each one-shot answer.',
            fr: 'Démarrage plus court : les contrôles des modèles à experts et des poids ternaires PQ2_0 (1,4 des 2,5 s de contrôles au démarrage sur un Mac M4) tournent désormais au chargement d’un modèle qui en a besoin, toujours avant le premier usage, au lieu de chaque démarrage. Qwen 3 4B se charge par la CLI en 3,4 à 3,8 s au lieu de 4,8 à 6,0. La CLI affiche où passe le temps de chargement après chaque réponse ponctuelle.',
          },
          {
            en: 'The matrix-vector product on Bonsai’s ternary weights (PQ2_0) re-read the whole activation vector for every weight row and reached under half the memory bandwidth of a Mac M4. It now handles 8 rows per workgroup and reads the activations once. Native engine on the M4, alternated arms, 5 runs each, identical text: 5.8 → 8.3 to 8.5 tok/s without MTP, about 4.7 → 7.7 with it. The 3.7 tok/s quoted for 0.8.8 below was measured on a Mac already hot.',
            fr: 'Le produit matrice-vecteur sur les poids ternaires de Bonsai (PQ2_0) relisait tout le vecteur d’activations pour chaque ligne de poids et n’atteignait pas la moitié de la bande passante mémoire d’un Mac M4. Il traite désormais 8 lignes par groupe de threads et lit les activations une seule fois. Moteur natif sur le M4, bras alternés, 5 tirs chacun, texte identique : 5,8 → 8,3 à 8,5 jetons/s sans MTP, environ 4,7 → 7,7 avec. Les 3,7 jetons/s cités pour la 0.8.8 plus bas ont été mesurés sur un Mac déjà chaud.',
          },
          {
            en: 'No decoder check stops the startup checks any more: a decoder the GPU gets wrong falls back to the CPU on its own. Two matrix-vector checks failed on NVIDIA cards with a correct kernel, because their reference used a different int8 rounding than the GPU; they now judge the codes the GPU wrote. For a GPU you do not have at hand, ?validateall=1 lists every failing check in one run, and ?gpuprofile=1 gives the GPU time per kernel (the CLI prints both through BRIMKERN_FLAGS).',
            fr: 'Plus aucun contrôle de décodeur n’arrête les contrôles de démarrage : un décodeur que le GPU calcule faux se replie de lui-même sur le CPU. Deux contrôles du produit matrice-vecteur échouaient sur les cartes NVIDIA avec un kernel juste, parce que leur référence arrondissait l’int8 autrement que le GPU ; ils jugent désormais les codes écrits par le GPU. Pour un GPU qu’on n’a pas sous la main, ?validateall=1 liste tous les contrôles en échec en un seul lancement, et ?gpuprofile=1 donne le temps GPU par kernel (la CLI imprime les deux via BRIMKERN_FLAGS).',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.8: speculative decoding on Bonsai 2.5 27B', fr: 'SDK 0.8.8 : décodage spéculatif sur Bonsai 2.5 27B' },
        items: [
          {
            en: 'The -mtp GGUF of Ternary Bonsai 2.5 27B (7.49 GB) now decodes with its MTP layer: it proposes the next token and the model checks two positions in one pass, keeping the proposal only if it would have chosen it. Greedy, the text is identical with and without it. Native engine on a Mac M4, 3 prompts × 160 tokens, alternated arms: 3.7 → 4.8 to 5.1 tok/s, 85 % of proposals kept.',
            fr: 'Le GGUF -mtp de Ternary Bonsai 2.5 27B (7,49 Go) décode désormais avec sa couche MTP : elle propose le jeton suivant et le modèle vérifie deux positions en une passe, en ne gardant la proposition que s’il l’aurait choisie. En glouton, le texte est identique avec et sans elle. Moteur natif sur un Mac M4, 3 prompts × 160 jetons, bras alternés : 3,7 → 4,8 à 5,1 jetons/s, 85 % des propositions gardées.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.7: GPUs without shader-f16 or subgroups', fr: 'SDK 0.8.7 : les GPU sans shader-f16 ni subgroups' },
        items: [
          {
            en: 'On such a GPU (D3D12 on Windows, for one), the startup check of the Q5_0 decoder could fail, and it stopped the checks that came after it, so later kernels ran untested on that card. It now falls back to the CPU for Q5_0 and lets the other checks run. Shaders that need subgroups are no longer compiled where the GPU lacks them, which removes two validation errors printed at every start.',
            fr: 'Sur un tel GPU (D3D12 sous Windows, par exemple), le contrôle de démarrage du décodeur Q5_0 pouvait échouer, et il arrêtait les contrôles suivants : les kernels d’après tournaient alors sans avoir été testés sur cette carte. Il se replie désormais sur le CPU pour le Q5_0 et laisse les autres contrôles se faire. Les shaders qui demandent les subgroups ne sont plus compilés là où le GPU ne les a pas, ce qui supprime deux erreurs de validation affichées à chaque lancement.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'December 9, 2026', fr: '9 décembre 2026' },
    tagline: {
      en: 'On Lichess, Kern 0 now remembers what it calculated: it answers the replies it foresaw faster, and plays stronger.',
      fr: 'Sur Lichess, Kern 0 se souvient désormais de ce qu’il a calculé : il répond plus vite aux coups qu’il avait prévus, et joue plus fort.',
    },
    groups: [
      {
        title: { en: 'Kern 0 on Lichess: it keeps its search tree', fr: 'Kern 0 sur Lichess : il garde son arbre de recherche' },
        items: [
          {
            en: 'Kern 0 used to rebuild its whole search on every move. It now keeps the part of its tree under the move it played: when the opponent answers with a reply it had explored (55% of its moves in 12 recent Lichess games), it starts from there, so a foreseen reply goes out faster and the time saved stays on its clock. Against the previous engine, in timed games (15 s + 0.15 s, about its blitz budget on its server), 402 games: +37 Elo, 95% confidence interval +3 to +72. The model is unchanged (290 KB), and the learning loop still searches from a fresh tree, so its results stay comparable.',
            fr: 'Kern 0 reconstruisait toute sa recherche à chaque coup. Il garde maintenant la partie de son arbre sous le coup qu’il a joué : quand l’adversaire répond par un coup qu’il avait exploré (55 % de ses coups sur 12 parties Lichess récentes), il repart de là ; une réponse prévue part plus vite et le temps gagné reste à sa pendule. Contre l’ancien moteur, en parties chronométrées (15 s + 0,15 s, à peu près son budget en blitz sur son serveur), 402 parties : +37 Elo, intervalle de confiance à 95 % de +3 à +72. Le modèle ne change pas (290 Ko), et la boucle d’apprentissage cherche toujours depuis un arbre neuf, pour que ses résultats restent comparables.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'December 8, 2026', fr: '8 décembre 2026' },
    tagline: {
      en: 'LFM2 and LFM2.5 GGUFs open in the chat, LFM2.5 1.2B with a DSpark drafter (about twice as fast on code), SDK 0.8.6 with the same speculative decoding, a live GPU box in the chat, and a storage cleanup that says what it kept.',
      fr: 'Les GGUF LFM2 et LFM2.5 s’ouvrent dans le chat, LFM2.5 1.2B avec un drafter DSpark (environ deux fois plus rapide en code), le SDK 0.8.6 avec le même décodage spéculatif, un encadré GPU en direct dans le chat, et un nettoyage du stockage qui dit ce qu’il garde.',
    },
    groups: [
      {
        title: { en: 'Chat: LFM2.5 1.2B, faster with DSpark', fr: 'Chat : LFM2.5 1.2B, plus rapide avec DSpark' },
        items: [
          {
            en: 'LFM2.5 1.2B Instruct is now in the model picker. On a computer, Liquid AI’s 176 MB DSpark drafter loads alongside it and proposes 5 tokens at a time; the model checks them in one pass and keeps each one only if it would have picked it itself, so the reply does not change, only its speed. Measured in Chrome, alternated arms: code 69.5 → 133.7 tok/s, a recipe 66.6 → 83.0, prose 67.3 → 68.3. ?dspark=0 turns it off.',
            fr: 'LFM2.5 1.2B Instruct est désormais dans le sélecteur de modèles. Sur ordinateur, le drafter DSpark de Liquid AI (176 Mo) se charge à côté et propose 5 jetons à la fois ; le modèle les vérifie en une passe et ne garde chacun que s’il l’aurait choisi lui-même : la réponse ne change pas, seule sa vitesse. Mesuré dans Chrome, bras alternés : code 69,5 → 133,7 jetons/s, une recette 66,6 → 83,0, de la prose 67,3 → 68,3. ?dspark=0 le désactive.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.6: speculative decoding', fr: 'SDK 0.8.6 : décodage spéculatif' },
        items: [
          {
            en: 'New speculative option, off by default because it costs a download: with the new model key \'lfm2.5-1.2b\', it brings the 176 MB DSpark drafter along with the model. Greedy, the text is identical with and without it on code, prose and a recipe; the whole ask() is 1.64× faster on code, 1.13× on a recipe and 1.09× on prose (Chrome, alternated arms). Other models ignore it.',
            fr: 'Nouvelle option speculative, désactivée par défaut parce qu’elle coûte un téléchargement : avec la nouvelle clé de modèle \'lfm2.5-1.2b\', elle apporte le drafter DSpark de 176 Mo avec le modèle. En glouton, le texte est identique avec et sans elle sur du code, de la prose et une recette ; l’appel ask() complet est ×1,64 plus rapide sur le code, ×1,13 sur la recette et ×1,09 sur la prose (Chrome, bras alternés). Les autres modèles l’ignorent.',
          },
        ],
      },
      {
        title: { en: 'Chat: a GPU box', fr: 'Chat : un encadré GPU' },
        items: [
          {
            en: 'The chat header now shows the GPU at work: its name, a live chart of how busy it is with this site’s work over the last 30 seconds, and a bar that moves from 0 to 100 %. Click it for the details: shader-f16, subgroups, the GPU memory the site holds and the last reply’s speed. Measured figures only: WebGPU gives neither the overall GPU load nor the VRAM size, so neither is shown. Measuring costs nothing visible: 48.4 tok/s without it, 47.7 with it, within the spread between runs.',
            fr: 'L’en-tête du chat montre désormais le GPU au travail : son nom, une courbe en direct de son occupation par le travail de ce site sur les 30 dernières secondes, et une barre qui va de 0 à 100 %. Un clic donne le détail : shader-f16, subgroups, la mémoire GPU que tient le site et la vitesse de la dernière réponse. Que des mesures : WebGPU ne donne ni la charge globale du GPU ni la taille de la VRAM, aucune des deux n’est donc affichée. La mesure ne coûte rien de visible : 48,4 jetons/s sans elle, 47,7 avec, dans l’écart entre deux tirs.',
          },
        ],
      },
      {
        title: { en: 'Storage', fr: 'Stockage' },
        items: [
          {
            en: '“Clean now” only deletes models unused for the chosen delay, so when every model had been used recently the bar did not move and nothing said why. It now says how many models it kept and how much they weigh, and a new “Delete all model weights” button frees the space at once; conversations, converted .brik packages and tokenizers stay.',
            fr: '« Nettoyer maintenant » ne supprime que les modèles inutilisés depuis le délai choisi : quand tous avaient servi récemment, la barre ne bougeait pas et rien ne disait pourquoi. Il dit désormais combien de modèles il a gardés et ce qu’ils pèsent, et un nouveau bouton « Supprimer tous les poids » libère la place tout de suite ; conversations, paquets .brik convertis et tokenizers restent.',
          },
          {
            en: 'Checking whether an image or video model was already cached downloaded its header again, so a cleanup refilled a few hundred KB right away. The check now only reads the cache. Sizes in the panel follow the page’s number format.',
            fr: 'Vérifier si un modèle image ou vidéo était déjà en cache retéléchargeait son en-tête : un nettoyage reremplissait aussitôt quelques centaines de Ko. La vérification ne lit plus que le cache. Les tailles du panneau suivent le format de nombres de la page.',
          },
        ],
      },
      {
        title: { en: 'Chat: LFM2 and LFM2.5 as GGUF', fr: 'Chat : LFM2 et LFM2.5 en GGUF' },
        items: [
          {
            en: 'Liquid AI’s LFM2 and LFM2.5 GGUFs (LFM2.5-1.2B-Instruct, for instance) now load in the chat, which used to ask for a conversion to .brik first. They run on the same graph as LFM3. Checked against llama.cpp on the same GGUF: 64/64 identical greedy tokens on a short prompt, and 63/64 forced tokens on a prompt of more than 1,000 tokens, the one difference being a near-tie.',
            fr: 'Les GGUF LFM2 et LFM2.5 de Liquid AI (LFM2.5-1.2B-Instruct, par exemple) se chargent désormais dans le chat, qui demandait jusqu’ici de les convertir d’abord en .brik. Ils passent par le même graphe que LFM3. Vérifié contre llama.cpp sur le même GGUF : 64/64 jetons gloutons identiques sur un prompt court, et 63/64 jetons forcés sur un prompt de plus de 1 000 jetons, le seul écart étant une quasi-égalité.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'December 7, 2026', fr: '7 décembre 2026' },
    tagline: {
      en: 'Qwen 3.5, Gemma 4 and LFM3 in the chat, a faster prefill for ternary Bonsai models, SDK 0.8.4 with fixes to reasoning display and the startup GPU self-check, then SDK 0.8.5: decoding that no longer slows down in long conversations.',
      fr: 'Qwen 3.5, Gemma 4 et LFM3 dans le chat, un prefill plus rapide pour les modèles ternaires Bonsai, le SDK 0.8.4 avec des correctifs sur l’affichage de la réflexion et l’auto-test GPU du démarrage, puis le SDK 0.8.5 : un décodage qui ne ralentit plus dans les longues conversations.',
    },
    groups: [
      {
        title: { en: 'Chat: three more model families', fr: 'Chat : trois familles de modèles de plus' },
        items: [
          {
            en: 'Qwen 3.5 GGUFs (the ternary Bonsai models included) and Gemma 4 now load in the chat, which used to stop on “tensor absent du manifeste”. Qwen 3.5 and LFM3 get the reasoning-level selector.',
            fr: 'Les GGUF Qwen 3.5 (modèles ternaires Bonsai compris) et Gemma 4 se chargent désormais dans le chat, qui s’arrêtait sur « tensor absent du manifeste ». Qwen 3.5 et LFM3 ont le sélecteur de niveau de réflexion.',
          },
          {
            en: 'LFM3 1.7B (Liquid AI), in the chat and the SDK, checked against llama.cpp on the same GGUF: 64/64 identical greedy tokens on a short prompt, and 61/64 forced tokens on a 1,573-token prompt, the 3 differences being near-ties on both sides.',
            fr: 'LFM3 1.7B (Liquid AI), dans le chat et le SDK, vérifié contre llama.cpp sur le même GGUF : 64/64 jetons gloutons identiques sur un prompt court, et 61/64 jetons forcés sur un prompt de 1 573 jetons, les 3 écarts étant des quasi-égalités des deux côtés.',
          },
        ],
      },
      {
        title: { en: 'Engine & SDK 0.8.4', fr: 'Moteur & SDK 0.8.4' },
        items: [
          {
            en: 'Ternary Bonsai (PQ2_0) prefill reads the 2-bit codes inside the matrix-multiply tile instead of expanding the whole matrix to int8 on every call: 1.49× on Bonsai 4B with a ~500-token prompt in Chrome (60–61 → 83–97 tokens/s, alternated runs), 2.1–2.6× on Bonsai 2.5 27B for a 38-token prompt in the CLI.',
            fr: 'Le prefill des Bonsai ternaires (PQ2_0) lit les codes 2 bits dans la tuile du produit matriciel au lieu de développer toute la matrice en int8 à chaque appel : ×1,49 sur Bonsai 4B avec un prompt d’environ 500 jetons dans Chrome (60–61 → 83–97 jetons/s, tirs alternés), ×2,1–2,6 sur Bonsai 2.5 27B pour un prompt de 38 jetons dans la CLI.',
          },
          {
            en: 'Fixed: with reasoning on, Qwen 3.5 and LFM3 showed their reasoning as the answer, followed by a literal </think>, and sent it back in the history. It now folds into the reasoning block, and the next turn’s prompt drops accordingly (782 → 128 tokens in the replay bench).',
            fr: 'Corrigé : réflexion activée, Qwen 3.5 et LFM3 affichaient leur raisonnement comme réponse, suivi d’un </think> en clair, et le renvoyaient dans l’historique. Il se replie désormais dans le bloc de réflexion, et le prompt du tour suivant baisse d’autant (782 → 128 jetons sur le banc de rejeu).',
          },
          {
            en: 'Fixed: two checks of the startup GPU self-test compared the GPU quantizer against the CPU one, which legitimately round near-ties differently. The blocking one could refuse to load the model at random, the other silently fell back to slower kernels (1 of 40 seeded draws each); 0 of 40 now.',
            fr: 'Corrigé : deux contrôles de l’auto-test GPU du démarrage comparaient le quantificateur du GPU à celui du CPU, qui arrondissent légitimement les quasi-égalités différemment. Le contrôle bloquant pouvait refuser de charger le modèle au hasard, l’autre retombait en silence sur des kernels plus lents (1 tirage à graine fixe sur 40 chacun) ; 0 sur 40 désormais.',
          },
          {
            en: 'Fixed: the SDK’s askBatch() crashed on Qwen 3.5, Gemma 4 and LFM3; it now serves their requests one after the other. GPU refusals (“not available on this GPU”) and the web-search instructions given to the model now follow the page language.',
            fr: 'Corrigé : askBatch() du SDK plantait sur Qwen 3.5, Gemma 4 et LFM3 ; il sert désormais leurs requêtes l’une après l’autre. Les refus du GPU (« indisponible sur ce GPU ») et les consignes de recherche web données au modèle suivent désormais la langue de la page.',
          },
        ],
      },
      {
        title: { en: 'Engine & SDK 0.8.5: long conversations', fr: 'Moteur & SDK 0.8.5 : les longues conversations' },
        items: [
          {
            en: 'Decoding no longer slows down as a conversation grows. Attention over the context ran on one GPU workgroup per head, each reading the whole context alone; it is now cut into 64-position slices and recombined. Qwen3 0.6B in Chrome, alternated runs: 37 → 58 tokens/s at about 500 tokens of context, 27 → 50 at 1,000, 14 → 42 at 2,500. Qwen 3.5 0.8B: 26 → 54–57 tokens/s at 2,400. Replayed conversations are identical (19 of 19 turns).',
            fr: 'Le décodage ne ralentit plus quand la conversation s’allonge. L’attention sur le contexte tournait sur un groupe de calcul GPU par tête, chacun relisant seul tout le contexte ; elle est désormais découpée en tranches de 64 positions, puis recombinée. Qwen3 0.6B dans Chrome, tirs alternés : 37 → 58 jetons/s vers 500 jetons de contexte, 27 → 50 vers 1 000, 14 → 42 vers 2 500. Qwen 3.5 0.8B : 26 → 54–57 jetons/s vers 2 400. Les conversations rejouées sont identiques (19 tours sur 19).',
          },
          {
            en: 'GGUF models no longer make one GPU round trip per prompt token to look up its embedding: prompt reading on Qwen3 0.6B goes from 430 to 630 tokens/s for a short prompt, and from 549 to 661 for about 500 tokens (alternated runs).',
            fr: 'Les modèles GGUF ne font plus un aller-retour GPU par jeton du prompt pour lire son embedding : la lecture du prompt de Qwen3 0.6B passe de 430 à 630 jetons/s sur un prompt court, et de 549 à 661 sur environ 500 jetons (tirs alternés).',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'December 2, 2026', fr: '2 décembre 2026' },
    tagline: {
      en: 'Extension 0.1.2 (two-model choice at first consent, Side Panel Markdown rendering, offscreen tier fix, accurate progress bar) and measured hardware energy per local answer.',
      fr: 'Extension 0.1.2 (choix entre les deux modèles dès le consentement, rendu Markdown du panneau latéral, correctif du palier en document offscreen, progression exacte) et mesure matérielle de l’énergie par réponse locale.',
    },
    groups: [
      {
        title: { en: 'Browser extension 0.1.2 & hardware energy benchmark', fr: 'Extension navigateur 0.1.2 & banc d’énergie matériel' },
        items: [
          {
            en: 'First-use consent now offers both models upfront — Qwen3.5 2B (1.28 GB, higher accuracy) and Qwen3 0.6B (304 MB, 4× smaller download) — with the device-recommended tier highlighted, instead of forcing a 1.28 GB download on fast machines.',
            fr: 'L’écran de consentement du premier clic propose désormais les deux modèles d’emblée — Qwen3.5 2B (1,28 Go, plus précis) et Qwen3 0.6B (304 Mo, 4× plus léger à télécharger) — avec le palier recommandé mis en avant.',
          },
          {
            en: 'Fixed model tier selection in Options (`tierPref`): Manifest V3 offscreen documents do not expose `chrome.storage`, which previously left `offscreen.ts` stuck on `auto` whenever another model was already cached.',
            fr: 'Correction du sélecteur de modèle des options (`tierPref`) : les documents offscreen Manifest V3 n’exposent pas `chrome.storage`, ce qui laissait auparavant `offscreen.ts` bloqué sur `auto` dès qu’un autre modèle était en cache.',
          },
          {
            en: 'Safe zero-`innerHTML` Markdown rendering (headings, lists, code blocks, links) and pulsing thinking indicator in the Side Panel; cached reloads onto the GPU no longer flash a misleading “Downloading…” phase.',
            fr: 'Rendu Markdown sûr sans `innerHTML` (titres, listes, blocs de code, liens) et indicateur de réflexion animé dans le panneau latéral ; un rechargement depuis le cache disque n’affiche plus de fausse phase « Téléchargement… ».',
          },
          {
            en: 'Measured on-device energy per search answer on Apple M4 via macOS `IOReport` hardware counters across 6 alternating idle/answer pairs (`scripts/e2e/bench-extension-energy.mjs`): 7.4 mWh net above idle (10.1 mWh gross SoC, 2.8 s) on Qwen3 0.6B, 16.5 mWh net (18.6 mWh gross SoC, 4.6 s) on Qwen3.5 2B, and 0.00 J GPU when you do not click.',
            fr: 'Mesure matérielle de l’énergie d’une réponse locale sur Apple M4 via les compteurs `IOReport` macOS sur 6 paires alternées repos/réponse (`scripts/e2e/bench-extension-energy.mjs`) : 7,4 mWh nets au-dessus du repos (10,1 mWh bruts SoC, 2,8 s) sur Qwen3 0.6B, 16,5 mWh nets (18,6 mWh bruts SoC, 4,6 s) sur Qwen3.5 2B, et 0,00 J GPU sans clic.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'November 23, 2026', fr: '23 novembre 2026' },
    tagline: {
      en: 'Extension 0.1.1 (follow-up chat, full options, clickable citations, 5 search engines, page side panel), SDK 0.8.3 (structured JSON, OpenAI & Vercel AI SDK adapters, live GPU playground), and CLI OpenAI-compatible HTTP server.',
      fr: 'Extension 0.1.1 (suivi de conversation, options complètes, citations cliquables, 5 moteurs de recherche, panneau latéral de page), SDK 0.8.3 (JSON structuré, adaptateurs OpenAI & Vercel AI SDK, bac à sable GPU live) et serveur HTTP compatible OpenAI dans la CLI.',
    },
    groups: [
      {
        title: { en: 'Browser extension 0.1.1 (Chrome, Brave & Chromium)', fr: 'Extension navigateur 0.1.1 (Chrome, Brave & Chromium)' },
        items: [
          {
            en: 'Follow-up conversation right inside the search panel: ask follow-up questions with the original numbered search snippets pinned in context, streaming output, Stop button, and Google `/` shortcut isolation.',
            fr: 'Suivi de conversation directement dans le panneau de recherche : posez des questions de suivi en gardant les 5 extraits numérotés épinglés en contexte, avec streaming, bouton Arrêter et blocage du raccourci `/` de Google.',
          },
          {
            en: 'Full options popup & page: auto-answer toggle (off by default), Google Web filter (udm=14) toggle, model tier picker (Auto / Qwen3 0.6B / Qwen3.5 2B), and one-click model cache clearing with live disk usage.',
            fr: 'Panneau d’options complet : bascule d’auto-réponse (désactivée par défaut), bascule du filtre Google Web (udm=14), choix du modèle (Auto / Qwen3 0.6B / Qwen3.5 2B) et vidage du cache disque en un clic.',
          },
          {
            en: 'Clickable [1], [2] source citations and safe bold rendering; support expanded beyond Google to DuckDuckGo, Brave Search, Startpage, and Ecosia; plus a Side Panel & context menu (“Ask Brimkern (local)”) to summarize or query any open web page on your GPU.',
            fr: 'Citations [1], [2] cliquables et gras sûr ; prise en charge étendue à DuckDuckGo, Brave Search, Startpage et Ecosia ; et panneau latéral + clic droit (« Demander à Brimkern (local) ») pour résumer ou questionner n’importe quelle page ouverte sur votre GPU.',
          },
          {
            en: 'Mobile-friendly responsive layout (verified at 375 px, 0 horizontal overflow, touch targets and mobile Google DOM support) and explicit support for Chrome, Brave, Edge, Arc, Vivaldi, and all Chromium 116+ browsers.',
            fr: 'Interface responsive adaptée au mobile (vérifiée à 375 px, zéro débordement horizontal, cibles tactiles et DOM mobile Google) et prise en charge explicite de Chrome, Brave, Edge, Arc, Vivaldi et de tout navigateur Chromium 116+.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.3, CLI & docs', fr: 'SDK 0.8.3, CLI & documentation' },
        items: [
          {
            en: 'Added generateJson() (schema validation + automatic repair), createOpenAICompatible() (sync & streaming chat.completions.create), createLanguageModel() (Vercel AI SDK v1 provider), three ready-to-clone starters in examples/, and an interactive GPU playground in /docs/sdk.',
            fr: 'Ajout de generateJson() (validation de schéma + réparation automatique), createOpenAICompatible() (chat.completions.create sync & stream), createLanguageModel() (provider Vercel AI SDK v1), trois starters dans examples/ et un bac à sable GPU interactif sur /docs/sdk.',
          },
          {
            en: 'Added `brimkern serve` in the CLI: a localhost OpenAI-compatible HTTP server (/v1/chat/completions, /v1/models, /health) with SSE streaming and lazy model loading.',
            fr: 'Ajout de `brimkern serve` dans la CLI : serveur HTTP local compatible OpenAI (/v1/chat/completions, /v1/models, /health) avec streaming SSE et chargement paresseux du modèle.',
          },
          {
            en: 'Fixed the sticky documentation sidebar & header (overflow-x: clip) and added a filterable verified .brik & SDK model picker in /docs/models.',
            fr: 'Correction du menu latéral et de l’en-tête collants dans la documentation (overflow-x: clip) et ajout d’un sélecteur filtrable de modèles .brik & SDK vérifiés dans /docs/models.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'November 19, 2026', fr: '19 novembre 2026' },
    tagline: {
      en: 'A Chrome extension, in beta: Google’s AI Overview is no longer requested, and an answer is computed on your own GPU when you click, from the results already on the page.',
      fr: 'Une extension Chrome, en bêta : l’aperçu IA de Google n’est plus demandé, et une réponse se calcule sur votre propre GPU au clic, à partir des résultats déjà affichés.',
    },
    groups: [
      {
        title: { en: 'Chrome extension (beta)', fr: 'Extension Chrome (bêta)' },
        items: [
          {
            en: 'Every web search goes out with Google’s own “Web” filter, whose results page has no AI Overview, and a button takes its place. Until you click, nothing is computed. On a click, the engine answers from the titles and snippets on the page and lists its sources.',
            fr: 'Chaque recherche web part avec le filtre « Web » de Google lui-même, dont la page de résultats n’a pas d’aperçu IA, et un bouton prend sa place. Tant que vous ne cliquez pas, rien n’est calculé. Au clic, le moteur répond à partir des titres et extraits de la page et liste ses sources.',
          },
          {
            en: 'The model is Qwen3.5 2B (1.28 GB), or Qwen3 0.6B (304 MB) on a slow connection or a device with 4 GB of memory or less. It is downloaded once from Hugging Face, after you agree, and nothing else is sent anywhere.',
            fr: 'Le modèle est Qwen3.5 2B (1,28 Go), ou Qwen3 0.6B (304 Mo) sur une connexion lente ou un appareil de 4 Go de mémoire ou moins. Il est téléchargé une seule fois depuis Hugging Face, après votre accord, et rien d’autre n’est envoyé.',
          },
          {
            en: 'Measured on 24 real Google results pages, each answered twice: 44 right answers in 48 and none wrong with Qwen3.5 2B. On an M-series Mac, an answer takes 5.3 to 5.9 s once the model is loaded.',
            fr: 'Mesuré sur 24 vraies pages de résultats Google, chacune deux fois : 44 réponses justes sur 48 et aucune fausse avec Qwen3.5 2B. Sur un Mac série M, une réponse prend 5,3 à 5,9 s une fois le modèle chargé.',
          },
          {
            en: 'It is not on the Chrome Web Store yet: the /extension page has the download and the four installation steps. Installed this way, it does not update itself.',
            fr: 'Elle n’est pas encore sur le Chrome Web Store : la page /extension propose le téléchargement et les quatre étapes d’installation. Installée ainsi, elle ne se met pas à jour seule.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'November 12, 2026', fr: '12 novembre 2026' },
    tagline: {
      en: 'LTX-Video 2B arrives in the model browser. SDK 0.8.2: third-party models pinned to a commit, per-shard checksums in .brik files, and a corrupted file is refused instead of loaded.',
      fr: 'LTX-Video 2B arrive dans le navigateur de modèles. SDK 0.8.2 : modèles tiers épinglés à un commit, empreintes par shard dans les .brik, et un fichier corrompu est refusé au lieu d’être chargé.',
    },
    groups: [
      {
        title: { en: 'Text to video: LTX-Video 2B', fr: 'Texte vers vidéo : LTX-Video 2B' },
        items: [
          {
            en: 'LTX-Video 2B by Lightricks now runs in the chat, on desktop: a 2-second clip at 384×256 and 25 fps in about 22 s on an M4 Mac, with nothing sent to a server. AnimateDiff stays the default video model; LTX-Video is a card in the model browser (preview).',
            fr: 'LTX-Video 2B de Lightricks tourne désormais dans le chat, sur ordinateur : un clip de 2 secondes en 384×256 à 25 im/s en 22 s environ sur un Mac M4, sans rien envoyer à un serveur. AnimateDiff reste le modèle vidéo par défaut ; LTX-Video est une carte du navigateur de modèles (aperçu).',
          },
          {
            en: 'The pipeline is 4.85 GB, downloaded once from Hugging Face and then reused offline: on a second visit it is ready in 12 s.',
            fr: 'Le pipeline pèse 4,85 Go, téléchargés une seule fois depuis Hugging Face puis réutilisés hors ligne : à la visite suivante, il est prêt en 12 s.',
          },
          {
            en: 'Its license (LTXV Open Weights License) comes with use restrictions. The card asks you to accept them before anything loads, and the new Terms of use page lists them in full.',
            fr: 'Sa licence (LTXV Open Weights License) impose des restrictions d’usage. La carte demande de les accepter avant tout chargement, et la nouvelle page Conditions d’utilisation les reprend en entier.',
          },
        ],
      },
      {
        title: { en: 'Weights you can trust', fr: 'Des poids dont on est sûr' },
        items: [
          {
            en: 'Third-party GGUF presets (site, SDK and CLI) now load from a fixed Hugging Face commit instead of the moving main branch: a repository can no longer change a file under the app. Models already in your cache are reused as they are, with no new download.',
            fr: 'Les presets GGUF tiers (site, SDK et CLI) se chargent depuis un commit Hugging Face fixe et non plus depuis la branche main, qui bouge : un dépôt ne peut plus changer un fichier sous les pieds de l’app. Les modèles déjà en cache resservent tels quels, sans nouveau téléchargement.',
          },
          {
            en: 'A .brik file can now carry a SHA-256 checksum per shard. Every shard read in full is checked; a file with a single altered byte in a layer is refused with a clear message instead of running with wrong weights. Files built before this version have no checksums and load as before.',
            fr: 'Un .brik peut désormais porter une empreinte SHA-256 par shard. Chaque shard lu en entier est vérifié ; un fichier dont un seul octet d’une couche a changé est refusé avec un message clair au lieu de tourner avec des poids faux. Les fichiers construits avant cette version n’ont pas d’empreintes et se chargent comme avant.',
          },
          {
            en: 'A truncated download range (cut by a proxy, for instance) is no longer stored in the cache, where it corrupted the model on every reload until the storage was cleared.',
            fr: 'Une plage de téléchargement tronquée (coupée par un proxy, par exemple) n’entre plus dans le cache, où elle corrompait le modèle à chaque rechargement jusqu’au vidage du stockage.',
          },
        ],
      },
      {
        title: { en: 'Engine', fr: 'Moteur' },
        items: [
          {
            en: 'Ternary Bonsai 4B keeps its output layer in 2-bit weights on the GPU too, instead of 8-bit: 309 MB less GPU memory, same speed (measured in Chrome on an M4 Mac).',
            fr: 'Ternary Bonsai 4B garde aussi sa couche de sortie en poids 2 bits sur le GPU, au lieu de 8 bits : 309 Mo de mémoire GPU en moins, même vitesse (mesuré dans Chrome sur un Mac M4).',
          },
        ],
      },
      {
        title: { en: 'SDK 0.8.2', fr: 'SDK 0.8.2' },
        items: [
          {
            en: 'Includes all of the above, plus the engine kernels added since 0.8.1.',
            fr: 'Reprend tout ce qui précède, plus les kernels ajoutés au moteur depuis 0.8.1.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'October 7, 2026', fr: '7 octobre 2026' },
    tagline: {
      en: 'SDK 0.8.1 fixes what npm said about the default model, the SDK fits in two pages, and the site waits with one sign: the chip.',
      fr: 'Le SDK 0.8.1 corrige ce que npm disait du modèle par défaut, le SDK tient en deux pages, et le site attend avec un seul signe : la puce.',
    },
    groups: [
      {
        title: { en: 'SDK 0.8.1: metadata only', fr: 'SDK 0.8.1 : métadonnées seulement' },
        items: [
          {
            en: 'The npm page still said the default model was under the LFM 1.0 licence. Since 0.8.0 it is a Qwen3 0.6B fine-tune, under Apache 2.0; LFM 1.0 now only concerns the optional lfm2.5-230m. The package homepage points to /docs/sdk. The bundle is byte-for-byte the 0.8.0 one.',
            fr: 'La page npm disait encore que le modèle par défaut était sous licence LFM 1.0. Depuis 0.8.0 c’est un affinage de Qwen3 0.6B, sous Apache 2.0 ; LFM 1.0 ne concerne plus que lfm2.5-230m, optionnel. La homepage du paquet pointe sur /docs/sdk. Le bundle est celui de 0.8.0 à l’octet près.',
          },
        ],
      },
      {
        title: { en: 'Site', fr: 'Site' },
        items: [
          {
            en: 'The SDK now lives on two pages: the docs (/docs/sdk) and the live demo (/sdk-demo), now a product page whose assistant answers from the notes it shows. /local-ai redirects to the docs.',
            fr: 'Le SDK vit désormais sur deux pages : la doc (/docs/sdk) et la démo live (/sdk-demo), devenue une fiche produit dont l’assistant répond depuis les fiches qu’elle affiche. /local-ai redirige vers la doc.',
          },
          {
            en: 'One waiting sign everywhere: the Brimkern chip sways and its cursor-eye blinks, under the model loading bar, while the first token comes, in busy buttons. It is also the assistant’s avatar. Still under prefers-reduced-motion.',
            fr: 'Un seul signe d’attente partout : la puce Brimkern se balance et son œil-curseur clignote, sous la barre de chargement du modèle, en attendant le premier token, dans les boutons occupés. Elle devient aussi l’avatar de l’assistant. Immobile sous prefers-reduced-motion.',
          },
          {
            en: 'The Skills button no longer shows with an image or video model, and the .brik converter gets a real button on /docs/models.',
            fr: 'Le bouton Skills ne s’affiche plus avec un modèle d’image ou de vidéo, et le convertisseur .brik a un vrai bouton sur /docs/models.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'October 6, 2026', fr: '6 octobre 2026' },
    tagline: {
      en: 'SDK 0.8.0: the widget gets a model trained for its job. Qwen3 0.6B, vocabulary trimmed to English and French, fine-tuned to copy figures from your notes and to say so when they don’t answer: 92 % on five businesses it never saw in training, against 77 % for the previous 230M default.',
      fr: 'SDK 0.8.0 : le widget reçoit un modèle entraîné pour son travail. Qwen3 0.6B, vocabulaire taillé pour l’anglais et le français, affiné pour recopier les chiffres de vos fiches et dire quand elles ne répondent pas : 92 % sur cinq commerces jamais vus à l’entraînement, contre 77 % pour l’ancien défaut de 230M.',
    },
    groups: [
      {
        title: { en: 'SDK 0.8.0: a default model trained on the SDK’s own prompt format', fr: 'SDK 0.8.0 : un modèle par défaut entraîné sur le format exact du SDK' },
        items: [
          {
            en: 'A first fine-tune read the notes WORSE than the base model (1 fact out of 8 against 5), while its validation loss kept dropping: the training answers paraphrased figures, and a 0.6B learns fluency without precision. What fixed it: dialogues that copy the figure verbatim, a second model rejecting every paraphrased fact, and a check for invented figures before any browser bench.',
            fr: 'Un premier affinage lisait les fiches MOINS bien que le modèle de base (1 fait sur 8 contre 5), pendant que sa perte de validation baissait sagement : les réponses d’entraînement paraphrasaient les chiffres, et un 0.6B apprend l’aisance sans la précision. Ce qui l’a réparé : des dialogues qui recopient le chiffre tel quel, un second modèle qui refuse toute paraphrase d’un fait, et un contrôle des chiffres inventés avant tout banc navigateur.',
          },
          {
            en: 'Measured on a new benchmark of five businesses held out of training (phone accessories, hotel, dental practice, SaaS, web hosting; three in English, two in French): 110/120. Out-of-notes questions (“do you have a pool?”) are refused instead of guessed, and the model no longer invents a shop name when the prompt gives none.',
            fr: 'Mesuré sur un nouveau banc de cinq commerces tenus à l’écart de l’entraînement (accessoires de téléphone, hôtel, cabinet dentaire, SaaS, hébergement web ; trois en anglais, deux en français) : 110/120. Les questions hors fiches (« vous avez une piscine ? ») sont refusées au lieu d’être devinées, et le modèle n’invente plus de nom de boutique quand le prompt n’en donne pas.',
          },
          {
            en: 'Trimming the vocabulary from 151,643 to 42,880 tokens costs +0.91 % tokens on unseen text and nothing measurable on the bench; with every weight in 4 bits, the model weighs 290 MB (506 MB for the untouched Qwen3 0.6B .brik). Below 4 bits it collapses: 290 MB is the floor.',
            fr: 'Tailler le vocabulaire de 151 643 à 42 880 tokens coûte +0,91 % de tokens sur un texte jamais vu et rien de mesurable au banc ; avec tous les poids en 4 bits, le modèle pèse 290 Mo (506 Mo pour le .brik du Qwen3 0.6B d’origine). Sous 4 bits il s’effondre : 290 Mo est le plancher.',
          },
          {
            en: 'It is the default: omit model and you get it. The previous 230M (149 MB) stays one key away, model: \'lfm2.5-230m\'. The /sdk-demo page now runs it too, and says so.',
            fr: 'C’est le défaut : sans model, c’est lui. L’ancien 230M (149 Mo) reste à une clé près, model: \'lfm2.5-230m\'. La page /sdk-demo le fait tourner aussi, et le dit.',
          },
        ],
      },
      {
        title: { en: 'SDK 0.7.0: errors instead of silent fallbacks', fr: 'SDK 0.7.0 : des erreurs au lieu de replis silencieux' },
        items: [
          {
            en: 'A model the SDK cannot load is now an error that says why (unknown key, plain http outside localhost, file:// URL). It used to fall back silently to the default model, so a typo looked like “the SDK answers badly”.',
            fr: 'Un modèle que le SDK ne peut pas charger est désormais une erreur qui dit pourquoi (clé inconnue, http en clair hors localhost, URL file://). Il retombait en silence sur le modèle par défaut : une faute de frappe ressemblait à « le SDK répond mal ».',
          },
          {
            en: 'Native reasoning is off by default: a reasoning model no longer opens its answers with “<think> Okay, the user just said…”.',
            fr: 'La réflexion native est coupée par défaut : un modèle à raisonnement n’ouvre plus ses réponses par « <think> Okay, the user just said… ».',
          },
          {
            en: 'The stop tokens declared in a transformer .brik had never been read: the SDK stopped on ids hard-coded per architecture. Fixed — and the converters no longer write an empty list.',
            fr: 'Les tokens d’arrêt déclarés dans un .brik transformer n’avaient jamais été lus : le SDK s’arrêtait sur des ids codés en dur par architecture. Corrigé — et les convertisseurs n’écrivent plus une liste vide.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'September 25, 2026', fr: '25 septembre 2026' },
    tagline: {
      en: 'Mixture-of-experts models in the engine, and a code benchmark of five suites instead of one. The new coder-max preset (Qwen3.6-35B-A3B, pruned) scores 184/202 on it, Claude Sonnet 5 186/202 on the same problems.',
      fr: 'Les modèles à experts (MoE) entrent dans le moteur, et le banc de code passe d’une suite à cinq. Le nouveau preset coder-max (Qwen3.6-35B-A3B élagué) y fait 184/202, Claude Sonnet 5 186/202 sur les mêmes problèmes.',
    },
    groups: [
      {
        title: { en: 'Mixture of experts', fr: 'Mélange d’experts' },
        items: [
          {
            en: 'A MoE stores 19 to 35 B parameters but computes about 3 B per token: a large model’s quality at a small model’s reading cost. Routing, per-expert K-quant matrix-vector kernels and the weighted sum run on the GPU, each with a CPU reference check at startup, a fallback and a kill switch (?moe=0). That check caught a routing bug on its first run: wrong expert weights, plausible output.',
            fr: 'Un MoE stocke 19 à 35 B de paramètres mais n’en calcule qu’environ 3 B par token : la qualité d’un gros modèle au coût de lecture d’un petit. Routage, produits matrice-vecteur K-quant par expert et somme pondérée tournent sur le GPU, chacun avec un contrôle de référence CPU au démarrage, un repli et un interrupteur (?moe=0). Ce contrôle a attrapé un bug de routage au premier tir : poids d’experts faux, sortie plausible.',
          },
          {
            en: 'Qwen3.6-35B-A3B coding-REAP50 (11.4 GB) matches llama.cpp token for token (64/64 greedy over 1,575 tokens of context) and decodes at 14.6 tok/s in 12 GB on a Mac M4. Grouping the prompt’s tokens by expert makes reading a long prompt 1.7 to 2.6× faster.',
            fr: 'Qwen3.6-35B-A3B coding-REAP50 (11,4 Go) suit llama.cpp token pour token (64/64 en glouton sur 1 575 tokens de contexte) et décode à 14,6 tok/s en 12 Go sur un Mac M4. Regrouper les tokens du prompt par expert rend la lecture d’un long prompt 1,7 à 2,6× plus rapide.',
          },
        ],
      },
      {
        title: { en: 'Five suites, and coder-max', fr: 'Cinq suites, et coder-max' },
        items: [
          {
            en: 'HumanEval, HumanEval+, MBPP+, TypeScript and bug repair: 202 problems, every answer executed against its tests, pass rate only (timings depended on the machine’s state). coder-max 184, Claude Sonnet 5 186, coder (Qwen 3 4B) 146. The 4B presets collapse on bug repair (21-26/41), which is exactly what an agent asks for.',
            fr: 'HumanEval, HumanEval+, MBPP+, TypeScript et réparation de bug : 202 problèmes, chaque réponse exécutée contre ses tests, réussite seule (les temps dépendaient de l’état de la machine). coder-max 184, Claude Sonnet 5 186, coder (Qwen 3 4B) 146. Les presets 4B s’effondrent en réparation de bug (21-26/41), précisément ce qu’un agent demande.',
          },
          {
            en: 'coder-max joins the CLI and the MCP server, always without reasoning (that is how it was measured), behind a 20 GB memory guard.',
            fr: 'coder-max rejoint la CLI et le serveur MCP, toujours sans réflexion (c’est ainsi qu’il a été mesuré), derrière une garde mémoire de 20 Go.',
          },
          {
            en: 'Also ported and checked against llama.cpp, but not kept as presets: K2-Horizon 7B (145/202) and Spark-X2.5 4B (32/41 on HumanEval, under coder’s 35). Q4_K GGUF weights now stay native on the classic transformer path: an 8B fits in 6.6 GB instead of being doubled to int8.',
            fr: 'Également portés et vérifiés contre llama.cpp, mais pas retenus en preset : K2-Horizon 7B (145/202) et Spark-X2.5 4B (32/41 sur HumanEval, sous les 35 de coder). Les poids GGUF Q4_K restent natifs sur le chemin transformer classique : un 8B tient en 6,6 Go au lieu d’être doublé en int8.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'September 24, 2026', fr: '24 septembre 2026' },
    tagline: {
      en: 'Gemma 4 and Qwen 3.5 in the engine, validated against llama.cpp — and the discovery that the super-coder preset had never actually run. Plus speculative decoding, an MCP server, batched calls (SDK 0.6.0) and a code benchmark that now decides the presets.',
      fr: 'Gemma 4 et Qwen 3.5 dans le moteur, validés contre llama.cpp — et la découverte que le preset super-coder n’avait jamais tourné. Plus le décodage spéculatif, un serveur MCP, les appels par lots (SDK 0.6.0) et un banc de code qui décide désormais des presets.',
    },
    groups: [
      {
        title: { en: 'Two new architectures, and a preset that never ran', fr: 'Deux nouvelles architectures, et un preset qui n’avait jamais tourné' },
        items: [
          {
            en: 'super-coder (Qwen 3.5) was routed to the plain transformer path, which dies at layer 0 on its DeltaNet layers; the “~14 tok/s” on its card could not have been measured. Qwen 3.5 now runs for real (gated DeltaNet, partial RoPE), and Gemma 4 E2B/E4B joins it (wide attention heads, shared KV, per-layer embeddings read row by row, never in VRAM).',
            fr: 'super-coder (Qwen 3.5) partait sur le chemin transformer classique, qui meurt à la couche 0 sur ses couches DeltaNet ; le « ~14 tok/s » de sa carte n’avait pas pu être mesuré. Qwen 3.5 tourne désormais pour de vrai (DeltaNet à porte, RoPE partiel), et Gemma 4 E2B/E4B le rejoint (têtes d’attention larges, KV partagé, embeddings par couche lus ligne à ligne, jamais en VRAM).',
          },
          {
            en: 'Both match llama.cpp on the same GGUF: tokenizers 10/10, 64/64 forced tokens over 1,600 tokens of context. Getting there found a TextDecoder that swallowed a leading BOM and silently corrupted 33 tokens of a commented code file.',
            fr: 'Les deux suivent llama.cpp sur le même GGUF : tokeniseurs 10/10, 64/64 tokens forcés sur 1 600 tokens de contexte. En chemin : un TextDecoder qui avalait un BOM en tête et faussait en silence 33 tokens d’un fichier de code commenté.',
          },
        ],
      },
      {
        title: { en: 'More tokens per read of the weights', fr: 'Plus de tokens par lecture des poids' },
        items: [
          {
            en: 'Speculative decoding with Qwen 3.5’s built-in draft layer (MTP): the model checks two positions per pass, and the output is identical to the character in greedy mode. super-coder 24.5 against 16.6 tok/s, Qwen 3.5 9B 17.1 against 10.6 (alternating arms). Kill switch ?mtp=0.',
            fr: 'Décodage spéculatif avec la couche de brouillon intégrée de Qwen 3.5 (MTP) : le modèle vérifie deux positions par passe, et la sortie est identique au caractère près en glouton. super-coder 24,5 contre 16,6 tok/s, Qwen 3.5 9B 17,1 contre 10,6 (bras alternés). Interrupteur ?mtp=0.',
          },
          {
            en: 'SDK 0.6.0: session.askBatch() serves several prompts in one decoding pass, with texts identical to one-by-one decoding. The CLI’s MCP server (brimkern mcp) uses it to group up to four calls an agent sends at once.',
            fr: 'SDK 0.6.0 : session.askBatch() sert plusieurs prompts en une seule passe de décodage, avec des textes identiques au décodage un par un. Le serveur MCP de la CLI (brimkern mcp) s’en sert pour regrouper jusqu’à quatre appels envoyés d’un coup par un agent.',
          },
        ],
      },
      {
        title: { en: 'A code benchmark decides the presets', fr: 'Un banc de code décide des presets' },
        items: [
          {
            en: 'HumanEval-41 (one problem in four, every answer executed): coder 35/41, super-coder 33/41, a Qwen 3.5 Opus distill 32/41, a Gemma 4 Opus distill 26/41 — and Gemma 4 solves no problem coder misses. coder stays the default; without reasoning it beats both reasoning models.',
            fr: 'HumanEval-41 (un problème sur quatre, chaque réponse exécutée) : coder 35/41, super-coder 33/41, un distillé Opus de Qwen 3.5 32/41, un distillé Opus de Gemma 4 26/41 — et Gemma 4 ne résout aucun problème que coder rate. coder reste le défaut ; sans réflexion, il bat les deux modèles qui réfléchissent.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'September 23, 2026', fr: '23 septembre 2026' },
    tagline: {
      en: 'Brimkern CLI & Native Dawn Engine: on-device terminal inference with zero browser overhead via Google Dawn WebGPU bindings (25× faster boot measured on Apple Metal: 0.93s vs 23.46s), Claude Code / Gemini-style workflows (@file injection, git shortcuts), and dedicated coding models (Qwen 2.5 Coder 0.5B & 1.5B).',
      fr: 'CLI Brimkern & Moteur Natif Dawn : inférence terminale on-device sans navigateur via les bindings WebGPU Google Dawn (démarrage 25× plus rapide mesuré sur Apple Metal : 0,93s vs 23,46s), flux style Claude Code / Gemini (injection @fichier, raccourcis git) et modèles de code dédiés (Qwen 2.5 Coder 0.5B & 1.5B).',
    },
    groups: [
      {
        title: { en: 'In-process Native Dawn WebGPU Engine', fr: 'Moteur WebGPU Natif Dawn in-process' },
        items: [
          {
            en: 'Replaced headless Chromium requirement with direct Google Dawn N-API bindings. Startup latency drops from 23.46s under Playwright Chromium to 0.93s on Apple Metal (25× speedup), and idle memory footprint falls from ~350 MB to ~45 MB RAM. 100% of WGSL compute shaders run unchanged on physical hardware.',
            fr: 'Remplacement de la dépendance à Chromium headless par des bindings Node N-API directs vers Google Dawn. La latence de démarrage passe de 23,46s sous Playwright Chromium à 0,93s sur Apple Metal (gain de 25×), et la consommation mémoire au repos chute de ~350 Mo à ~45 Mo. 100% des shaders compute WGSL s’exécutent à l’identique sur le GPU physique.'
          },
          {
            en: 'Persistent disk caching for HTTP Range tensor requests in ~/.cache/brimkern/ranges/. The first download warms local disk blocks; subsequent runs achieve 18/18 cache hits in 0ms with zero network requests.',
            fr: 'Cache disque persistant pour les requêtes HTTP Range de tenseurs dans ~/.cache/brimkern/ranges/. Le premier téléchargement préchauffe les blocs locaux ; les exécutions suivantes atteignent 18/18 hits de cache en 0ms avec zéro requête réseau.'
          },
          {
            en: 'Automatic dual-runtime fallback: native Dawn executes in-process by default, with seamless fallback to headless Chromium for arbitrary full-GGUF dequantization or environments without native binaries (--native and --chromium flags).',
            fr: 'Architecture de repli automatique à double runtime : Dawn natif s’exécute in-process par défaut, avec repli transparent sur Chromium headless pour la déquantification GGUF complète arbitraire ou les OS sans binaire natif (drapeaux --native et --chromium).'
          },
        ],
      },
      {
        title: { en: 'New Developer Models & Context Workflows', fr: 'Nouveaux modèles de dev & Contexte @fichier' },
        items: [
          {
            en: 'Added Qwen 2.5 Coder 0.5B Instruct (491 MB GGUF Q4_K_M, marked mobile: true in the catalog presets) and Qwen 2.5 Coder 1.5B Instruct (1.12 GB) alongside our lightweight 149 MB LFM2.5 Coder and RWKV-7 G1a 0.4B RNN.',
            fr: 'Ajout de Qwen 2.5 Coder 0.5B Instruct (491 Mo GGUF Q4_K_M, marqué mobile: true dans les presets du catalogue) et Qwen 2.5 Coder 1.5B Instruct (1,12 Go) aux côtés de notre modèle ultra-léger LFM2.5 Coder 149 Mo et de RWKV-7 G1a 0.4B RNN.'
          },
          {
            en: 'Claude Code and Gemini CLI workflow tools: file context injection (@path/to/file:start-end with sensitive secret guardrails), git shortcuts (/diff, /commit conventional proposals, /review <file>), /copy system clipboard bridge, and /stats token speed & $0.00 cost tracker.',
            fr: 'Outils de travail style Claude Code et Gemini CLI : injection de contexte fichier (@chemin/fichier:début-fin avec garde-fous secrets), raccourcis git (/diff, propositions /commit conventionnelles, revue /review <fichier>), copie presse-papier /copy, et métriques /stats à 0,00 $.'
          },
        ],
      },
    ],
  },
  {
    date: { en: 'August 25, 2026', fr: '25 août 2026' },
    tagline: {
      en: 'SDK 0.3.0: the widget runs RWKV-7 .brik models — the guard that said “LFM2 only” was the last thing missing, the whole RWKV engine was already in the bundle. Built to answer a product question by measurement; the answer closed one path and opened a precise trade-off.',
      fr: 'SDK 0.3.0 : le widget fait tourner les .brik RWKV-7 — la garde qui disait « LFM2 uniquement » était la dernière chose qui manquait, tout le moteur RWKV était déjà dans le bundle. Construit pour répondre à une question produit par la mesure ; la réponse a fermé une piste et ouvert un arbitrage précis.',
    },
    groups: [
      {
        title: { en: 'RWKV-7 in the widget', fr: 'RWKV-7 dans le widget' },
        items: [
          { en: 'model now accepts an RWKV-7 .brik URL alongside LFM2. The dispatch mirrors the app’s: the recurrent engine (WGSL kernels, drivers, World tokenizer path) was already shipped inside sdk.js — only the pure model class and one guard stood between integrators and Apache-licensed models. Prompts switch to RWKV’s plain-text User:/Assistant: format, and generation now also stops on a textual turn marker: the World vocabulary has no special turn tokens, so without that cut a small model happily writes both sides of the conversation. The bundle grows by 15 KB.',
            fr: 'model accepte désormais une URL de .brik RWKV-7 à côté de LFM2. Le dispatch est le miroir de celui de l’app : le moteur récurrent (kernels WGSL, drivers, chemin du tokenizer World) était déjà livré dans sdk.js — seuls la classe pure et une garde séparaient les intégrateurs des modèles sous licence Apache. Les prompts passent au format texte brut User:/Assistant: de RWKV, et la génération s’arrête aussi sur un marqueur de tour TEXTUEL : le vocabulaire World n’a aucun token spécial de tour, sans cette coupe un petit modèle écrit joyeusement les deux côtés de la conversation. Le bundle grossit de 15 Ko.' },
          { en: 'Nothing moved for the default model: RAG 6/6, dialogue 33/33 over three rounds (only 2 caught by the safety net — the model earned 31 alone), API surface 50/50.',
            fr: 'Rien n’a bougé pour le modèle par défaut : RAG 6/6, dialogue 33/33 sur trois tours (2 rattrapages du filet seulement — le modèle en obtient 31 seul), surface d’API 50/50.' },
        ],
      },
      {
        title: { en: 'Two measurements that settle a product question', fr: 'Deux mesures qui tranchent une question produit' },
        items: [
          { en: 'The lightweight-widget question (“can the default model weigh ~100 MB instead of 149?”) had been blocked on a model decision since mid-August. The dispatch made it measurable. RWKV-7 G1 0.1B (128 MB, Apache): 6/24 on the widget’s RAG cases — it serves its canonical refusal while the right document sits selected under its eyes, and when it does read, it copies the whole document, forbidden number included. Reading documents is simply above what a 0.1B can do; that path is closed whatever the file format.',
            fr: 'La question du widget léger (« le modèle par défaut peut-il peser ~100 Mo au lieu de 149 ? ») était bloquée sur un choix de modèle depuis mi-août. Le dispatch l’a rendue mesurable. RWKV-7 G1 0.1B (128 Mo, Apache) : 6/24 sur les cas RAG du widget — il sert son refus canonique alors que la bonne fiche est sélectionnée sous ses yeux, et quand il lit, il recopie la fiche entière, montant interdit compris. Lire des fiches est simplement au-dessus de ce qu’un 0.1B sait faire ; cette piste est fermée quel que soit le format du fichier.' },
          { en: 'RWKV-7 G1a 0.4B (304 MB, Apache): 10/12 — refusals, greetings and same-document number disambiguation all hold; the two failures are the same single case, reading a row out of a size table (it answers 26.0/26.5 cm instead of 27.0). The licence trade-off is now a figure, not a feeling: the Apache option costs twice the download and loses table reading against the 149 MB default (12/12, LFM 1.0 licence).',
            fr: 'RWKV-7 G1a 0.4B (304 Mo, Apache) : 10/12 — refus, salutations et désambiguïsation de deux nombres d’une même fiche tiennent tous ; les deux échecs sont le même cas unique, lire une ligne dans un tableau de tailles (il répond 26,0/26,5 cm au lieu de 27,0). L’arbitrage de licence est désormais un chiffre, pas une impression : l’option Apache coûte deux fois le téléchargement et perd la lecture de tableau face au défaut de 149 Mo (12/12, licence LFM 1.0).' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 24, 2026', fr: '24 août 2026' },
    tagline: {
      en: 'SDK 0.2.1: classification and one-shot generation join the resident GPU path — ×20 measured on the /local-ai demo, and video prompt enrichment rides along. Plus a lock on the shared GPU state: two widgets on one page can no longer silently corrupt each other’s answer.',
      fr: 'SDK 0.2.1 : la classification et la génération one-shot rejoignent le chemin GPU résident — ×20 mesuré sur la démo /local-ai, et l’enrichissement de prompt vidéo en profite au passage. Plus un verrou sur l’état GPU partagé : deux widgets d’une même page ne peuvent plus se corrompre mutuellement la réponse en silence.',
    },
    groups: [
      {
        title: { en: 'The pure class joins the resident path', fr: 'La classe pure rejoint le chemin résident' },
        items: [
          { en: 'The widget’s chat has run on the resident path since 0.1.x — chunked prefill on the GPU, one ~512-byte readback per token. But classify() and the direct callers of generate() (the /local-ai demo, the video prompt enricher) still paid the historical JS forward: about ten GPU submissions and a full-vocabulary readback PER TOKEN OF PROMPT. Classification is 100% prompt reading, which made it the single worst case of the whole engine.',
            fr: 'Le chat du widget tourne sur le chemin résident depuis la 0.1.x — prefill par tranches sur le GPU, un readback de ~512 octets par token. Mais classify() et les appelants directs de generate() (la démo /local-ai, l’enrichissement de prompt vidéo) payaient encore le forward JS historique : une dizaine de soumissions GPU et un readback du vocabulaire entier PAR TOKEN DE PROMPT. La classification est à 100 % de la lecture de prompt : c’était donc le pire cas du moteur entier.' },
          { en: 'Measured with a new benchmark (alternating arms on the same page, the JS path as its own control via a kill-switch, and the OUTPUT checked on every shot — a speedup that changes the answer is not a speedup): classification 4.2 s → under 0.2 s (×20), extraction 2.8 s → under 0.2 s (×14). “Under 0.2 s” is the measurement floor of the harness itself, so both ratios are lower bounds. The answers are identical in both arms.',
            fr: 'Mesuré avec un banc neuf (bras alternés sur la même page, le chemin JS comme témoin via un kill-switch, et la SORTIE vérifiée à chaque tir — une accélération qui change la réponse n’est pas une accélération) : classification 4,2 s → moins de 0,2 s (×20), extraction 2,8 s → moins de 0,2 s (×14). « Moins de 0,2 s » est le plancher de résolution du harnais lui-même : les deux ratios sont des minorants. Les réponses sont identiques dans les deux bras.' },
          { en: 'Nothing changes for integrators: same API, same answers, and the JS path remains as an automatic fallback wherever the resident path is unavailable. The existing benchmarks: RAG 24/24 (two rounds, both languages), dialogue 33/33, API surface 50/50. Tools measured 14/15 with a failure that moves from round to round — and the frozen 0.2.0 bundle, untouched by this change, fails the same case the same way: sampling variance of a 230M that ignores its injected fact one draw out of several, not a regression of the port.',
            fr: 'Rien ne change pour les intégrateurs : même API, mêmes réponses, et le chemin JS reste en repli automatique partout où le résident n’est pas disponible. Les bancs existants : RAG 24/24 (deux tours, deux langues), dialogue 33/33, surface d’API 50/50. Les outils ont mesuré 14/15 avec un échec qui change de tour en tour — et le bundle 0.2.0 figé, étranger à ce changement, échoue le même cas de la même façon : variance d’échantillonnage d’un 230 M qui ignore son fait injecté un tirage sur quelques-uns, pas une régression du portage.' },
        ],
      },
      {
        title: { en: 'A lock on the shared GPU state', fr: 'Un verrou sur l’état GPU partagé' },
        items: [
          { en: 'The recurrent GPU state (attention K/V, conv state) is a single slot per engine — and the engine is a singleton per model URL, shared by every widget and session on the page. Two generations running at once would silently steal that slot from each other and both produce invalid output. Resident entry points are now serialized per model: the second caller waits its turn instead of corrupting the first. Nothing prevented this before; it simply had not happened yet on a page with one widget.',
            fr: 'L’état GPU récurrent (K/V d’attention, état conv) est un slot unique par moteur — et le moteur est un singleton par URL de modèle, partagé par tous les widgets et sessions de la page. Deux générations simultanées se volaient silencieusement ce slot et produisaient toutes deux une sortie invalide. Les entrées résidentes sont désormais sérialisées par modèle : le second appelant attend son tour au lieu de corrompre le premier. Rien ne l’empêchait avant ; ça n’était simplement pas encore arrivé sur une page à un seul widget.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 24, 2026', fr: '24 août 2026' },
    tagline: {
      en: 'SDK 0.2.0: the widget gets tools — arithmetic, today’s date, your own functions — and stops imposing its look: theme (light, dark, or following the visitor’s system), corner, size, and every label can now be yours. The README had been promising “Tools are next” since 0.1.4; here they are, designed the only way that measurably works at this model size.',
      fr: 'SDK 0.2.0 : le widget gagne des outils — l’arithmétique, la date du jour, vos propres fonctions — et cesse d’imposer son aspect : thème (clair, sombre, ou celui du système du visiteur), coin, taille, et chaque libellé peuvent désormais être les vôtres. Le README promettait « Tools are next » depuis la 0.1.4 ; les voici, conçus de la seule façon qui marche de façon mesurable à cette taille de modèle.',
    },
    groups: [
      {
        title: { en: 'Tools: the model never decides, and that is the point', fr: 'Outils : le modèle ne décide jamais, et c’est le principe' },
        items: [
          { en: 'tools: [\'calc\', \'date\', { name, match, run }] on embed() and createSession() alike. The design is the one the app already validated in production: below ~3B parameters, letting the model emit tool calls produces hallucinated calls — so no decision is ever delegated to it. Detection is deterministic (a regex or your predicate), your function runs in your page, and the model receives the result as a bracketed fact in the turn, exactly like a knowledge note. A 230M is notoriously bad at arithmetic; with \'calc\' it answers 127×9 with the exact figure, because the figure is handed to it.',
            fr: 'tools: [\'calc\', \'date\', { name, match, run }] sur embed() comme sur createSession(). La conception est celle que l’app a déjà validée en production : sous ~3B de paramètres, laisser le modèle émettre des appels d’outils produit des appels hallucinés — donc aucune décision ne lui est déléguée. La détection est déterministe (une regex ou votre prédicat), votre fonction tourne dans votre page, et le modèle reçoit le résultat comme un fait entre crochets dans le tour, exactement comme une fiche de connaissance. Un 230 M est notoirement mauvais en arithmétique ; avec \'calc\' il répond à 127×9 le chiffre exact, parce que le chiffre lui est donné.' },
          { en: 'Three findings from the benchmark, each fixed by a lesson this engine already knew. A date line in the system prompt is not enough: asked “What year is it?”, the model served its trained refusal (“my knowledge is based on data up until July 2024”) without reading the line two sentences above — a bracketed note on date questions fixed it (“It is 2026.”). A custom tool got “I don’t have access to real-time inventory data” right next to a note containing precisely the stock asked for: the guardrail sentence literally said “You have no tools”, which became false the moment tools were declared — it is now conditional. And the form has to be SHOWN: two pinned examples demonstrate copying the bracketed fact, fabricated by the same function that builds the real turns, so example and prompt cannot drift apart.',
            fr: 'Trois constats au banc, chacun corrigé par une leçon que ce moteur connaissait déjà. Une ligne de date dans le prompt système ne suffit pas : à « What year is it? », le modèle servait son refus appris (« my knowledge is based on data up until July 2024 ») sans lire la ligne posée deux phrases plus haut — une note entre crochets sur les questions de date l’a corrigé (« It is 2026. »). Un outil custom recevait « I don’t have access to real-time inventory data » juste à côté d’une note qui contenait précisément le stock demandé : la phrase de cadrage disait littéralement « You have no tools », devenue fausse dès qu’un outil est déclaré — elle est maintenant conditionnelle. Et la forme doit être MONTRÉE : deux exemples épinglés démontrent la recopie du fait entre crochets, fabriqués par la fonction même qui construit les vrais tours — l’exemple et le prompt ne peuvent pas diverger.' },
          { en: 'The contract protects the visitor: a tool that throws, hangs (10-second cap) or returns nothing is simply absent from the turn — the turn itself never fails because of a tool, the same rule as event listeners. Results are capped at 600 characters: a result is a fact, not a report. A tool event announces each result before generation, the traceability twin of onSources. And everything is opt-in: without a tools field, not one byte of the measured prompts changes.',
            fr: 'Le contrat protège le visiteur : un outil qui lève, qui traîne (plafond de 10 secondes) ou qui ne rend rien est simplement absent du tour — le tour, lui, n’échoue jamais à cause d’un outil, la même règle que les écouteurs d’événements. Les résultats sont bornés à 600 caractères : un résultat est un fait, pas un rapport. Un événement tool annonce chaque résultat avant la génération — le jumeau de traçabilité d’onSources. Et tout est opt-in : sans champ tools, pas un octet des prompts mesurés ne change.' },
          { en: 'Measured on the real model, three rounds: 15/15 — the exact figure for arithmetic, the current year, a page-provided stock count reaching the answer, and the two interactions with knowledge documents that had to hold: the off-notes refusal stays intact when no tool triggers, and a calculation wins over the refusal instruction when one does. The existing benchmarks did not move: RAG 12/12 in both languages, dialogue 33/33, API surface 50/50, plus 24 unit assertions on detection and guardrails that run without a browser.',
            fr: 'Mesuré sur le vrai modèle, trois tours : 15/15 — le chiffre exact en arithmétique, l’année en cours, un stock fourni par la page qui atteint la réponse, et les deux interactions avec les fiches qui devaient tenir : le refus hors fiches reste intact quand aucun outil ne se déclenche, et un calcul gagne sur la consigne de refus quand un outil répond. Les bancs existants n’ont pas bougé : RAG 12/12 dans les deux langues, dialogue 33/33, surface d’API 50/50, plus 24 assertions unitaires sur la détection et les garde-fous, sans navigateur.' },
        ],
      },
      {
        title: { en: 'The widget stops imposing its look', fr: 'Le widget cesse d’imposer son aspect' },
        items: [
          { en: 'theme: \'light\' | \'dark\' | \'auto\' — auto follows the visitor’s prefers-color-scheme, live: switch the OS and the widget follows. The default stays light, the exact look every current integrator validated on their page. position anchors it bottom-right or bottom-left; width and height are clamped numbers (300–480 × 380–720), and small screens still cap to the viewport. Everything lands as per-element custom properties — the rule learned with the accent color: a shared stylesheet must contain nothing widget-specific, or the second widget silently inherits from the first. Two widgets on one page can now differ in theme, corner and colour, and it is checked in a real browser.',
            fr: 'theme: \'light\' | \'dark\' | \'auto\' — auto suit le prefers-color-scheme du visiteur, en direct : changez l’OS et le widget suit. Le défaut reste le clair, l’aspect exact que chaque intégrateur actuel a validé sur sa page. position l’ancre en bas à droite ou en bas à gauche ; width et height sont des nombres bornés (300–480 × 380–720), et les petits écrans plafonnent toujours au viewport. Tout se pose en propriétés personnalisées par élément — la règle apprise avec la couleur d’accent : une feuille de style partagée ne doit rien contenir de propre à un widget, sinon le second hérite en silence du premier. Deux widgets d’une même page peuvent désormais différer de thème, de coin et de couleur, et c’est vérifié dans un vrai navigateur.' },
          { en: 'labels overrides any of the widget’s strings — launcher and close button, placeholder, the “Local AI” note, error prefix, the fallback and help phrases, the sources label, the loading phases. lang covers English and French out of the box; labels is the door to every other language, or simply to your own tone. Labels are rendered as text, never as markup, and theme takes a keyword, not CSS: nothing an integrator passes can inject styles or markup into the host page — the safeAccent rule, extended to every new option.',
            fr: 'labels surcharge n’importe quelle chaîne du widget — bouton et croix, placeholder, la mention « IA locale », le préfixe d’erreur, les phrases de repli et d’aide, l’étiquette des sources, les phases de chargement. lang couvre l’anglais et le français d’origine ; labels est la porte vers toutes les autres langues, ou simplement vers votre propre ton. Les libellés sont rendus comme du texte, jamais comme du balisage, et theme prend un mot-clé, pas du CSS : rien de ce qu’un intégrateur passe ne peut injecter du style ou du balisage dans la page hôte — la règle de safeAccent, étendue à chaque nouvelle option.' },
          { en: 'And one gap closed on the way: an embed() with neither lang nor system fell silently into English — on a French site, a French-speaking visitor got an English widget. When there is nothing to guess from in the config, the page now decides (html lang, then the browser’s language). The system prompt’s verdict remains sovereign when there is one: instructions must follow the declared behaviour’s language, not the hosting page’s.',
            fr: 'Et un trou refermé au passage : un embed() sans lang ni system tombait silencieusement en anglais — sur un site français, un visiteur francophone recevait un widget anglais. Quand la config n’offre rien à deviner, la page décide désormais (lang du html, puis langue du navigateur). Le verdict du prompt système reste souverain quand il existe : les consignes doivent suivre la langue du comportement déclaré, pas celle de la page qui l’héberge.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 21, 2026', fr: '21 août 2026' },
    tagline: {
      en: 'The embeddable assistant stopped answering “I do not have that information” to everything outside its notes — measured from 3/11 to 33/33. And four things reported the same day: a storage gauge that contradicted its own figure, a button nobody could interpret, downloaded models buried at the bottom of the list, and documentation pages that scrolled into 583 px of nothing.',
      fr: 'L’assistant embarquable a cessé de répondre « je n’ai pas cette information » à tout ce qui sort de ses fiches — mesuré de 3/11 à 33/33. Et quatre choses signalées le même jour : une jauge de stockage qui contredisait son propre chiffre, un bouton que personne ne pouvait interpréter, les modèles déjà téléchargés enterrés en bas de liste, et des pages de doc qui défilaient sur 583 px de vide.',
    },
    groups: [
      {
        title: { en: 'SDK 0.1.4: the widget can hold a conversation again', fr: 'SDK 0.1.4 : le widget sait de nouveau tenir une conversation' },
        items: [
          { en: 'Reported with a transcript: after one good sourced answer, every following message got the same wall. “are you for real?” → I do not have that information. “are you ok?” → I do not have that information. “hello”, “PLEASE”, “HELP ME”, “I DIE” — all of them. The cause: as soon as the ranking retained no passage, the injected instruction was a refusal, and only a whitelist of greetings escaped it. That refusal is right for “Who won the 1998 World Cup?” — it is the promise of the product — and absurd for “are you ok?”. Worse, a 230M model copies what it has just written: three refusals in the history and the conversation never recovered.',
            fr: 'Signalé avec une transcription : après une bonne réponse sourcée, chaque message suivant recevait le même mur. « are you for real ? » → I do not have that information. « are you ok ? » → I do not have that information. « hello », « PLEASE », « HELP ME », « I DIE » — tous. La cause : dès que le tri ne retenait aucun passage, la consigne injectée était un refus, et seule une liste blanche de salutations y échappait. Ce refus est juste pour « Qui a gagné la Coupe du monde 1998 ? » — c’est la promesse du produit — et absurde pour « ça va ? ». Pire, un modèle de 230 M recopie ce qu’il vient d’écrire : trois refus dans l’historique et la conversation ne s’en relevait plus.' },
          { en: 'The two situations are now told apart in code, not left to the model: a message asking for information (at least two content words and an interrogative form) gets the honest refusal; anything else gets one short instruction to reply briefly and kindly. The sorting is deterministic and was checked word by word against the reported transcript — at this model size, an instruction saying “refuse if it is a factual question, otherwise chat” is two rules, and two rules blur into each other.',
            fr: 'Les deux situations sont maintenant distinguées EN CODE, pas confiées au modèle : un message qui demande une information (au moins deux termes de contenu et une forme interrogative) reçoit le refus honnête ; tout le reste reçoit une consigne courte, répondre brièvement et aimablement. Le tri est déterministe et a été vérifié terme par terme sur la transcription signalée — à cette taille de modèle, une consigne qui dit « refuse si c’est une question de fait, sinon bavarde » fait deux règles, et deux règles se brouillent.' },
          { en: 'Two more things were needed, and both come from a lesson this engine already knew. A pinned example shows the missing behaviour — without it the model had only ONE way of answering without notes under its eyes, the refusal, and copied it. And a deterministic net catches what the instruction does not: on a message we ourselves classified as conversational, a refusal to inform is certainly wrong, so it never reaches the visitor. Same mechanism as the reflex re-greeting stripped in the engine: at 230M, what an instruction fails to get, a deterministic pass gets.',
            fr: 'Deux choses de plus étaient nécessaires, et les deux viennent d’une leçon que ce moteur connaissait déjà. Un exemple épinglé MONTRE le comportement qui manquait — sans lui le modèle n’avait qu’UNE façon de répondre sans fiche sous les yeux, le refus, et il la recopiait. Et un filet déterministe rattrape ce que la consigne n’obtient pas : sur un message que nous avons nous-mêmes classé conversationnel, un refus de renseigner est certainement faux, donc il n’atteint pas le visiteur. Même mécanisme que la re-salutation réflexe retirée dans le moteur : à 230 M, ce qu’une consigne n’obtient pas, un traitement déterministe l’obtient.' },
          { en: 'Measured, with a new benchmark that replays the reported transcript in order on a single conversation — the broken-record effect only shows in sequence. 3/11 before. 25/33 over three rounds with the instruction alone (the record was broken: “hello”, “are you ok?”, “ALLO?” at 3/3, and only one-word interjections and the turn right after a legitimate refusal still fell through). 33/33 with the net, of which only 4 catches: the model gets 29 of them on its own. The benchmark counts the catches separately on purpose — a harness that hides its own safety net measures nothing. The RAG benchmark stays at 12/12 in both languages: the added example degraded nothing.',
            fr: 'Mesuré, avec un banc qui rejoue la transcription signalée dans l’ordre sur une seule conversation — l’effet de disque rayé ne se voit qu’en séquence. 3/11 avant. 25/33 sur trois tours avec la seule consigne (le disque était cassé : « hello », « ça va ? », « ALLO ? » à 3/3, et seules les interjections d’un mot et le tour suivant un refus légitime passaient encore à travers). 33/33 avec le filet, dont 4 rattrapages seulement : le modèle en obtient 29 tout seul. Le banc compte les rattrapages à part volontairement — un harnais qui cache son propre filet ne mesure rien. Le banc RAG reste à 12/12 dans les deux langues : l’exemple ajouté n’a rien dégradé.' },
          { en: 'A guardrail on the build, after it bit: a plain `npm run build:sdk` silently rewrote `public/sdk-0.1.3.js`, one hour after that version was published on npm. That file must stay byte-identical to the npm package of the same number — it is what an integrator pins so their widget never changes under their feet. The build now refuses to overwrite a frozen file whose content would differ, and says to bump the version instead. It had already happened once, on 0.1.1, which had to be restored from the published tarball.',
            fr: 'Un garde-fou sur le build, après qu’il a mordu : un simple `npm run build:sdk` a réécrit en silence `public/sdk-0.1.3.js`, une heure après la publication de cette version sur npm. Ce fichier doit rester identique à l’octet au paquet npm du même numéro — c’est ce qu’un intégrateur épingle pour que son widget ne change pas sous ses pieds. Le build refuse désormais d’écraser un fichier figé dont le contenu différerait, et dit de bumper la version. C’était déjà arrivé une fois, sur 0.1.1, qu’il avait fallu restaurer depuis le tarball publié.' },
        ],
      },
      {
        title: { en: 'Four reports, four fixes', fr: 'Quatre signalements, quatre correctifs' },
        items: [
          { en: '“I deleted everything and the bar stays full, 2.3 GB / 2 GB.” The storage gauge was drawn from the browser’s total for the origin — its own HTTP cache included, which no page can purge — so it contradicted the figure written right above it, “Brimkern data”, which did fall to zero. The bar now has two segments: our share in accent, and in grey what the browser counts on top, with a figure for each as soon as the gap exceeds 4 MB. Delete everything and the accent segment disappears: what fills the bar is visibly labelled as not ours.',
            fr: '« J’ai tout supprimé et la barre reste pleine, 2,3 Go / 2 Go. » La jauge de stockage était tirée du total que le navigateur compte pour l’origine — son propre cache HTTP compris, qu’aucune page ne peut purger — donc elle contredisait le chiffre écrit juste au-dessus, « Données Brimkern », qui tombait bien à zéro. La barre a maintenant deux segments : notre part en accent, et en gris ce que le navigateur compte en plus, chiffres à l’appui dès que l’écart dépasse 4 Mo. Tout supprimer fait disparaître le segment accent : ce qui remplit la barre est visiblement étiqueté comme n’étant pas à nous.' },
          { en: '“I do not understand the Clean now button.” It meant nothing on its own: it applies the rule of the dropdown next to it, immediately instead of waiting. That is now written, with the chosen delay inside the sentence. And a click that found nothing to delete used to fall back on the previous report — so the panel re-displayed an old clean as if it had just happened, or displayed nothing at all. Either way the button looked broken. It now says: nothing to clean.',
            fr: '« Je ne comprends pas le bouton Nettoyer maintenant. » Il ne voulait rien dire tout seul : il applique la règle du menu déroulant d’à côté, tout de suite au lieu d’attendre. C’est écrit, avec le délai choisi dans la phrase. Et un clic qui ne trouvait rien à supprimer retombait sur le bilan précédent — le panneau réaffichait donc un ancien nettoyage comme s’il venait d’avoir lieu, ou n’affichait rien du tout. Dans les deux cas le bouton semblait cassé. Il dit maintenant : rien à nettoyer.' },
          { en: 'Model selection: what is already downloaded now comes first. The grid was shown in catalogue order, so a model already on disk — the only one that starts with no network and no wait — could sit in seventh place under six models to download. The sort is stable: inside each group the catalogue order is kept, and nothing moves at all until at least one model is cached.',
            fr: 'Sélection de modèles : ce qui est déjà téléchargé passe devant. La grille s’affichait dans l’ordre du catalogue, donc un modèle déjà sur le disque — le seul qui démarre sans réseau et sans attente — pouvait se trouver en septième position sous six modèles à télécharger. Le tri est stable : à l’intérieur de chaque groupe l’ordre du catalogue est conservé, et rien ne bouge tant qu’aucun modèle n’est en cache.' },
          { en: 'The documentation scrolled 583 px past the end of its content. Highlighting the current chapter requires a section title to cross a reading line in the upper third of the screen, and the last sections never reach it — there is no scrolling left to give them. The fix had been a shim reserving exactly the missing space; it worked, and it cost that emptiness. End-of-document is now handled inside the rule, and a table-of-contents click pins its chapter for as long as the scroll takes to settle: on a page that scrolls only 181 px, clicking a chapter used to highlight another one. Four assertions per page now guard it.',
            fr: 'La doc faisait défiler 583 px après la fin de son contenu. Surligner le chapitre courant demande qu’un titre de section franchisse une ligne de lecture au tiers haut de l’écran, et les dernières sections n’y arrivent jamais : il n’y a plus de défilement à leur donner. Le correctif était une cale réservant exactement l’espace manquant ; elle marchait, et elle coûtait ce vide. La fin de document est maintenant traitée dans la règle, et un clic de sommaire épingle son chapitre le temps que le défilement retombe : sur une page qui ne défile que de 181 px, cliquer un chapitre en surlignait un autre. Quatre assertions par page le gardent désormais.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 20, 2026', fr: '20 août 2026' },
    tagline: {
      en: 'embed() now returns a handle, so a widget can be unmounted, driven and observed — and an answer says which of your notes produced it. The SDK demo is bilingual too, with English as its default, and the widget’s own labels follow the page instead of always speaking French. Elsewhere, a GGUF this engine cannot read now says so as it loads.',
      fr: 'embed() rend désormais une poignée : un widget se démonte, se pilote et s’observe — et une réponse dit laquelle de vos fiches l’a produite. La démo du SDK est bilingue par ailleurs, avec l’anglais en défaut, et les libellés du widget suivent la page au lieu de parler français en toutes circonstances. Ailleurs, un GGUF que ce moteur ne sait pas lire le dit désormais au chargement.',
    },
    groups: [
      {
        title: { en: 'SDK 0.1.3: a widget you can drive, unmount and observe', fr: 'SDK 0.1.3 : un widget qu’on pilote, qu’on démonte et qu’on observe' },
        items: [
          { en: 'embed() returned nothing, so a mounted widget was mounted forever: in an app with client-side routing it survived every route change, and a second embed() stacked a second launcher on the page — a React effect’s cleanup had nothing to call. It now returns a handle: open/close/toggle, ask() to send a question as if the visitor had typed it, destroy() to remove the DOM and cancel any generation in flight. The engine stays loaded, because the weights are shared by the page: unmounting a widget never makes the next one download the model again.',
            fr: 'embed() ne rendait rien : un widget monté était monté pour toujours. Dans une application à navigation côté client, il survivait à chaque changement de route, et un second embed() empilait un second bouton sur la page — le nettoyage d’un effet React n’avait rien à appeler. Il rend maintenant une poignée : open/close/toggle, ask() pour envoyer une question comme si le visiteur l’avait tapée, destroy() pour retirer le DOM et annuler une génération en cours. Le moteur reste chargé, parce que les poids sont partagés par la page : démonter un widget ne fait jamais retélécharger le modèle au suivant.' },
          { en: 'The widget was a black box: an integrator could not log a conversation, measure engagement, or even learn that a visitor’s browser had no WebGPU — that failure died inside a chat bubble, which is the single most useful thing the widget could tell you. Both the handle and a session now expose on(event, callback), returning its own unsubscribe function: ready, progress (stable phase key plus bytes), open, close, message (the question as it is sent, the answer when complete), error — which carries code "no-webgpu" for that one failure a visitor can trigger without doing anything wrong. A listener that throws is caught and logged: the host’s analytics code is not our code, and it cannot interrupt a generation.',
            fr: 'Le widget était une boîte noire : un intégrateur ne pouvait ni journaliser une conversation, ni mesurer l’engagement, ni même apprendre qu’un navigateur de visiteur n’avait pas WebGPU — cet échec mourait dans une bulle de chat, alors que c’est la statistique la plus utile du widget. La poignée comme les sessions exposent maintenant on(event, callback), qui rend sa propre fonction de désabonnement : ready, progress (clé de phase stable et octets), open, close, message (la question dès l’envoi, la réponse quand elle est complète), error — qui porte le code « no-webgpu » pour ce seul échec qu’un visiteur peut déclencher sans rien faire de mal. Un écouteur qui lève est intercepté et journalisé : le code d’analytics de l’hôte n’est pas le nôtre, il ne peut pas interrompre une génération.' },
          { en: 'A session now preloads before its first turn instead of loading implicitly inside it. That first ask() used to download 149 MB with no callback able to say so — progress had nowhere to come from. Same result, same idempotent load shared by the page; it is simply observable now.',
            fr: 'Une session précharge désormais avant son premier tour, au lieu de charger implicitement à l’intérieur. Ce premier ask() téléchargeait 149 Mo sans qu’aucun callback ne puisse le dire — progress n’avait nulle part d’où venir. Même résultat, même chargement idempotent partagé par la page ; il est simplement observable.' },
          { en: 'An answer can now name its sources. The passages chosen from your notes were selected, injected into the prompt and then thrown away: when the assistant answered oddly, nothing said whether the wrong note had been picked or the right one misread. session.ask() takes an onSources callback, sessions expose lastSources, the message event carries the same, and showSources: true prints them under each answer in the widget. On a 230M model an answer a visitor can check is worth more than one merely asserted.',
            fr: 'Une réponse peut désormais nommer ses sources. Les passages retenus dans vos fiches étaient sélectionnés, injectés dans le prompt, puis jetés : quand l’assistant répondait de travers, rien ne disait si la mauvaise fiche avait été choisie ou la bonne mal lue. session.ask() prend un callback onSources, les sessions exposent lastSources, l’événement message porte la même chose, et showSources: true les affiche sous chaque réponse dans le widget. Sur un modèle de 230 M, une réponse que le visiteur peut vérifier vaut mieux qu’une réponse simplement affirmée.' },
          { en: 'A conversation can be resumed and a knowledge base swapped without losing it. history is accepted at creation and setHistory() replaces it later, so storing widget.history and handing it back gives a visitor their thread after a reload — the Msg type is exported for exactly that. A greeting is then skipped rather than stacked on top: an extra assistant turn in a short window pushes the real context out, and it measurably degrades which notes get picked. Invalid turns are dropped in silence, because what arrives there comes from persistent storage, and failing to mount a widget over a month-old record with one field too many would be a punishment unrelated to the fault. setKnowledge() re-chunks your documents in place: updating a catalogue used to mean destroying the session and creating another one, which meant throwing the conversation away to change a price. Both throw during a generation — the running turn relies on the last history entry to retract itself.',
            fr: 'Une conversation se reprend, et une base de connaissance se remplace sans la perdre. history est accepté à la création et setHistory() la remplace ensuite : ranger widget.history et le redonner rend son fil au visiteur après un rechargement — le type Msg est exporté pour exactement cela. L’accueil est alors ignoré au lieu de s’empiler par-dessus : un tour d’assistant de plus dans une fenêtre courte pousse le vrai contexte dehors, et cela dégrade de façon mesurable le choix des fiches. Les tours invalides sont jetés en silence, parce que ce qui arrive là vient d’un stockage persistant, et faire échouer le montage d’un widget pour un enregistrement du mois dernier qui a un champ de trop serait une punition sans rapport avec la faute. setKnowledge() redécoupe vos documents sur place : mettre un catalogue à jour imposait de détruire la session et d’en créer une autre — donc de jeter la conversation pour changer un prix. Les deux lèvent pendant une génération : la boucle en cours se rétracte sur la dernière entrée de l’historique.' },
          { en: 'Two defects found while measuring the above. A page with two widgets showed them in the same colour: the stylesheet is shared and injected once, so the accent interpolated into it belonged to whichever widget mounted first — it now travels on the element, and no integrator value enters CSS text at all. And the model sometimes copied our own closing marker into its reply (“… within 5 working days. --- END OF NOTES”); that marker delimits the knowledge block in the prompt and has no business in a chat bubble.',
            fr: 'Deux défauts trouvés en mesurant ce qui précède. Une page portant deux widgets les affichait de la même couleur : la feuille de style est partagée et injectée une seule fois, donc l’accent qu’on y interpolait était celui du premier widget monté — il voyage maintenant sur l’élément, et plus aucune valeur d’intégrateur n’entre dans du texte CSS. Et le modèle recopiait parfois notre propre marqueur de fin dans sa réponse (« … sous 5 jours ouvrés. --- END OF NOTES ») : ce marqueur délimite le bloc de connaissance dans le prompt, il n’a rien à faire dans une bulle de chat.' },
          { en: 'Our own demo page had been working around the missing API, which is the best argument that one was needed. To ask a question from the page, its suggestion chips had to guess the widget’s internal classes, click the launcher, wait 80 ms at random and write into the field — and even then it only FILLED it, the visitor still had to press send. It is now widget.ask(text): one line, and the question actually goes. The demo also turns showSources on, so each answer shows the notes it came from.',
            fr: 'Notre propre page de démo contournait l’absence d’API, ce qui est le meilleur argument qu’il en fallait une. Pour poser une question depuis la page, ses puces de suggestion devaient deviner les classes internes du widget, cliquer sur le bouton, attendre 80 ms au hasard puis écrire dans le champ — et encore, elles ne faisaient que le REMPLIR, le visiteur devait valider lui-même. C’est maintenant widget.ask(text) : une ligne, et la question part vraiment. La démo active aussi showSources, pour que chaque réponse montre les fiches dont elle vient.' },
          { en: 'Two benchmarks back this. The RAG benchmark gained an English case set — the demo was bilingual but only its French half was measured, and the two languages do not behave alike — and it now reads the sources of each answer, so a failure says which link broke: the wrong note selected, or the right one misread. 12/12 in both languages. A second harness checks the public surface itself in a real browser without downloading a single byte of weights: 33 checks, including that two widgets keep their own colours and that a destroyed widget really leaves the page.',
            fr: 'Deux bancs étayent tout ceci. Le banc RAG gagne un jeu de cas anglais — la démo était bilingue mais seule sa moitié française était mesurée, et les deux langues ne se comportent pas pareil — et il lit maintenant les sources de chaque réponse : un échec dit lequel des deux maillons a lâché, la mauvaise fiche sélectionnée ou la bonne mal lue. 12/12 dans les deux langues. Un second harnais vérifie la surface publique elle-même dans un vrai navigateur sans télécharger un octet de poids : 33 vérifications, dont le fait que deux widgets gardent chacun leur couleur et qu’un widget détruit quitte réellement la page.' },
          { en: 'One behaviour changed: a programmatic session with knowledge documents now samples at 0.25 like the widget, instead of 0.55. The widget was measured — at 0.55, reading a row out of a table went to the wrong column once in three — and the session had quietly kept the higher value. Same prompt, same behaviour on both surfaces; an explicit temperature still wins.',
            fr: 'Un comportement change : une session programmatique avec des documents de connaissance échantillonne désormais à 0,25 comme le widget, et non plus à 0,55. Le widget avait été mesuré — à 0,55, la lecture d’une ligne de tableau partait une fois sur trois sur la mauvaise colonne — et la session avait conservé la valeur haute en silence. Même prompt, même comportement des deux côtés ; une température déclarée explicitement continue de primer.' },
        ],
      },
      {
        title: { en: 'Loading a GGUF: an unsupported type says so, instead of failing later', fr: 'Chargement d’un GGUF : un type non supporté se dit, au lieu d’échouer plus loin' },
        items: [
          { en: 'A GGML type the engine cannot dequantize used to fall back to “1 element, 4 bytes”, which made every tensor size in the file wrong: the model loaded, then died much further down on an out-of-bounds read with no apparent connection to the cause. Pasting one of the IQ-quantized files that exist in the wild — LFM2.5’s unsloth repo publishes IQ4_XS, IQ4_NL, UD-IQ2_M and UD-IQ3_XXS next to the K-quants — is exactly how you hit it. The parser now names the full GGML enumeration and throws at the one place where the information is still readable: “unsupported GGML type: IQ4_XS”, with the list of the ones it does read.',
            fr: 'Un type GGML que le moteur ne sait pas déquantifier retombait sur « 1 élément, 4 octets », ce qui rendait FAUSSES toutes les tailles de tenseurs du fichier : le modèle se chargeait, puis mourait beaucoup plus loin sur une lecture hors bornes sans rapport apparent avec la cause. Coller un des fichiers quantifiés IQ qui existent en vrai — le dépôt unsloth de LFM2.5 publie IQ4_XS, IQ4_NL, UD-IQ2_M et UD-IQ3_XXS à côté des K-quants — est exactement la façon de tomber dessus. Le parseur nomme désormais l’énumération GGML complète et lève à la seule place où l’information est encore lisible : « Type GGML non supporté : IQ4_XS », avec la liste de ceux qu’il lit.' },
          { en: 'This came out of asking whether the widget’s model could go below 149 MB. The answer was measured and it is no — removing one bit per weight loses the task, not a little quality — and the tooling that answered it is kept: a Node-side dequantizer for the K-quants (tested), a per-tensor dtype hook in the .brik converter, and build tiers that can replay the bit allocation of an imatrix-calibrated GGUF tensor by tensor. Whatever the next candidate model is, it gets measured with the same instruments rather than with an intuition.',
            fr: 'Tout ceci sort de la question « peut-on descendre sous 149 Mo pour le modèle du widget ? ». La réponse est mesurée et c’est non — retirer un bit par poids fait perdre la tâche, pas un peu de qualité — et l’outillage qui l’a établie est conservé : un déquantificateur des K-quants côté Node (testé), un hook de dtype par tenseur dans le convertisseur .brik, et des tiers de build capables de rejouer tenseur par tenseur l’allocation de bits d’un GGUF calibré par imatrix. Quel que soit le prochain modèle candidat, il se mesurera avec les mêmes instruments plutôt qu’avec une intuition.' },
        ],
      },
      {
        title: { en: 'The same release: the widget speaks your page’s language', fr: 'La même version : le widget parle la langue de votre page' },
        items: [
          { en: 'The widget’s own labels were French, in the code: an English site that added the script tag got a French placeholder (“Écris un message…”), a French privacy line and French loading bubbles under English content. They now follow the same lang option as the instructions — declared, or guessed from your system prompt as before — so one option makes the whole widget match the page.',
            fr: 'Les libellés du widget étaient écrits en français dans le code : un site anglais qui posait la balise script recevait un placeholder français (« Écris un message… »), une mention de confidentialité française et des bulles de chargement françaises sous un contenu anglais. Ils suivent maintenant la même option lang que les consignes — déclarée, ou devinée depuis votre prompt système comme avant : une seule option et tout le widget s’accorde à la page.' },
          { en: 'Loading phases stopped being French sentences and became stable keys (init, download, tokenizer, gpu): the widget renders them in its language, and an integrator who displays preload()’s status can label them in theirs. The one failure a visitor can trigger without doing anything wrong — a browser without WebGPU — now carries a cause code, so it is stated in the page’s language rather than in the engine’s.',
            fr: 'Les phases de chargement ne sont plus des phrases françaises mais des clés stables (init, download, tokenizer, gpu) : le widget les rend dans sa langue, et un intégrateur qui affiche le status de preload() les libelle dans la sienne. Le seul échec qu’un visiteur peut déclencher sans rien faire de mal — un navigateur sans WebGPU — porte désormais un code de cause, donc il est formulé dans la langue de la page et non dans celle du moteur.' },
          { en: 'The live demo is bilingual: /sdk-demo serves English (the canonical version, as everywhere else on this site) and /fr/sdk-demo serves French, with a switch between the two. Both stores hold the same rules and the same figures in two languages; the French set is unchanged to the character, because it is the one the RAG benchmark scores 6/6.',
            fr: 'La démo live est bilingue : /sdk-demo sert l’anglais (la version canonique, comme partout ailleurs sur ce site) et /fr/sdk-demo le français, avec une bascule entre les deux. Les deux boutiques portent les mêmes règles et les mêmes chiffres en deux langues ; le jeu français est inchangé au caractère près, parce que c’est celui que le banc RAG note 6/6.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 19, 2026', fr: '19 août 2026' },
    tagline: {
      en: 'Image generation is 3.6× faster and leaves beta. Then a same-day audit found what the speed was hiding: a desktop default pointing at a model this engine cannot run, eight ratio×resolution combinations that degraded the image in silence, and GPU reductions that were plain wrong on Intel and Mali chips. All fixed — and the models we publish are now checked against a fingerprint before they load.',
      fr: 'La génération d’image est 3,6× plus rapide et sort de bêta. Puis un audit du même jour a trouvé ce que la vitesse cachait : un défaut desktop qui pointait un modèle que ce moteur ne sait pas exécuter, huit combinaisons format×résolution qui dégradaient l’image en silence, et des réductions GPU carrément fausses sur les puces Intel et Mali. Tout est corrigé — et les modèles que nous publions sont désormais vérifiés par empreinte avant d’être chargés.',
    },
    groups: [
      {
        title: { en: 'Image generation: ×3.6, and out of beta', fr: 'Génération d’image : ×3,6, et hors bêta' },
        items: [
          { en: 'The 3×3 convolutions now compute 8 output channels per workgroup, sharing one weight load instead of re-reading it per channel: ×3.05 on a full generation (17.0 s → 5.6 s). The 1×1 convolutions got the same treatment two hours later: 4.80 s, ×3.58 against the starting point.',
            fr: 'Les convolutions 3×3 calculent maintenant 8 canaux de sortie par workgroup, en partageant un seul chargement de poids au lieu de le relire par canal : ×3,05 sur une génération complète (17,0 s → 5,6 s). Les convolutions 1×1 ont reçu le même traitement deux heures plus tard : 4,80 s, ×3,58 contre le point de départ.' },
          { en: 'Image generation leaves beta: 512 px by default on a capable GPU (the model is trained at 512 — below that it stops composing, it crops), cancellation, save, and a progress bar that shows real work with a time remaining.',
            fr: 'La génération d’image sort de bêta : 512 px par défaut sur un GPU capable (le modèle est entraîné en 512 — en dessous il ne compose plus, il recadre), annulation, enregistrement, et une barre de progression qui montre du travail réel avec un temps restant.' },
          { en: 'Ratio and resolution are now two separate choices: 7 ratios (1:1 to 9:16) × 5 resolutions. Every label announces the size you will actually get — on a 512-native model, asking for HD renders at 512 then upscales 2× on the GPU (bicubic Catmull-Rom plus edge-aware sharpening), and the option says so instead of promising a native render.',
            fr: 'Le format et la résolution sont désormais deux choix distincts : 7 formats (du 1:1 au 9:16) × 5 résolutions. Chaque libellé annonce la taille que vous obtiendrez vraiment — sur un modèle natif 512, demander du HD rend en 512 puis agrandit ×2 sur le GPU (bicubique Catmull-Rom et rehaussement d’arêtes), et l’option le dit au lieu de promettre un rendu natif.' },
          { en: 'The full Stable Diffusion VAE decoder was written, quantized to int8 and measured: 3.4× slower than TAESD (25.5 s vs 7.4 s) and memory-bound rather than compute-bound at 512². Shelved as a default, and it is what pointed at the convolutions as the real bottleneck.',
            fr: 'Le décodeur VAE complet de Stable Diffusion a été écrit, quantifié en int8 et mesuré : 3,4× plus lent que TAESD (25,5 s contre 7,4 s) et limité par la mémoire, pas par le calcul, en 512². Écarté comme défaut — et c’est lui qui a désigné les convolutions comme le vrai goulot.' },
        ],
      },
      {
        title: { en: 'What the audit caught', fr: 'Ce que l’audit a trouvé' },
        items: [
          { en: 'The desktop default had switched to an SDXL model. Two problems: its weights answered 404, and this engine has no SDXL path at all (one text encoder, no additional conditioning) — so the fallback was about to fetch 10.27 GB of fp32 for a topology it cannot read. Back to SD-Turbo, and the resume-a-conversation guard now resolves its URLs through the same function as the loader, because the two had drifted apart and the guard was letting through exactly the heavy download it existed to prevent.',
            fr: 'Le défaut desktop avait basculé sur un modèle SDXL. Deux problèmes : ses poids répondaient 404, et ce moteur n’a aucun chemin SDXL (un seul encodeur de texte, pas de conditionnement additionnel) — le repli partait donc chercher 10,27 Go de fp32 pour une topologie qu’il ne sait pas lire. Retour à SD-Turbo, et la garde de reprise de conversation résout maintenant ses URLs par la même fonction que le chargeur : les deux avaient divergé, et la garde laissait passer exactement le gros téléchargement qu’elle devait empêcher.' },
          { en: 'Eight of the 42 ratio×resolution combinations produced latents whose sides were not multiples of 8. The UNet halves three times then doubles back: on an odd side, the upward path lands one pixel beside its skip connection, and the concatenation reads past the buffer. WebGPU clamps out-of-range reads, so there was no error and no log — just a silently degraded image. Two of the eight were reachable from the interface. Fixed, plus a test that replays the forward pass dimension by dimension on all 42; it also caught 16:9 “balanced”, which was rendering an exact 3:2.',
            fr: 'Huit des 42 combinaisons format×résolution produisaient des latents dont les côtés n’étaient pas multiples de 8. Le UNet divise trois fois par deux puis redouble : sur un côté impair, la remontée retombe un pixel à côté de son skip, et la concaténation lit au-delà du tampon. WebGPU borne les lectures hors plage, donc aucune erreur et aucun log — juste une image silencieusement dégradée. Deux des huit étaient atteignables depuis l’interface. Corrigé, avec un test qui rejoue le forward dimension par dimension sur les 42 ; il a aussi attrapé le 16:9 « équilibré », qui rendait un 3:2 exact.' },
          { en: 'The new subgroup-accelerated normalisations assumed a 32-lane subgroup. That holds on Apple, NVIDIA and AMD; on Intel integrated graphics (8 or 16) and Mali (4 or 16), most of the partial sums were silently discarded, so every normalisation in the model came out wrong. They are now sized for the smallest possible subgroup and, like every other kernel here, validated against the reference implementation when the engine loads, with an automatic fallback.',
            fr: 'Les nouvelles normalisations accélérées par subgroups supposaient un sous-groupe de 32 voies. C’est vrai sur Apple, NVIDIA et AMD ; sur les GPU intégrés Intel (8 ou 16) et Mali (4 ou 16), la plupart des sommes partielles étaient jetées en silence, donc toutes les normalisations du modèle sortaient fausses. Elles sont maintenant dimensionnées pour le plus petit sous-groupe possible et, comme tous les autres kernels ici, validées contre l’implémentation de référence au chargement du moteur, avec repli automatique.' },
          { en: 'Mobile had gone back to generating at 512 px — precisely the memory spike that makes the operating system reclaim the GPU mid-generation, which is why the ceiling existed. The ceiling is back, and the selector only offers what the machine can hold.',
            fr: 'Le mobile était repassé à 512 px — précisément le pic mémoire qui fait reprendre le GPU par le système en pleine génération, la raison même de ce plafond. Le plafond est rétabli, et le sélecteur ne propose que ce que la machine encaisse.' },
        ],
      },
      {
        title: { en: 'The models you load are now verified', fr: 'Les modèles que vous chargez sont vérifiés' },
        items: [
          { en: 'Every model Brimkern chooses on its own now carries a SHA-256 fingerprint of its manifest, checked before the first tensor is requested; a mismatch refuses the load rather than running an unknown model under our name. The manifest describes the whole package — architecture, tokenizer (for language models it embeds the vocabulary, 5 to 12 MB, so that is covered too), tensor map, shard sizes. It does not cover the tensor bytes themselves, and we would rather say so than imply more.',
            fr: 'Chaque modèle que Brimkern choisit lui-même porte désormais une empreinte SHA-256 de son manifeste, vérifiée avant que le premier tenseur soit demandé ; un écart refuse le chargement plutôt que de faire tourner un modèle inconnu sous notre nom. Le manifeste décrit tout le paquet — architecture, tokenizer (sur un modèle de langage il embarque le vocabulaire, 5 à 12 Mo, donc c’est couvert aussi), table des tenseurs, tailles de shards. Il ne couvre pas les octets des tenseurs eux-mêmes, et nous préférons le dire que laisser croire l’inverse.' },
          { en: 'Third-party weights (the SD-Turbo files, the TAESD decoder, the vision model) are pinned to a specific commit instead of a branch. A branch is a moving pointer: whoever controls that repository can change the file under our visitors. We never update those files, so the moving pointer bought nothing and cost that exposure.',
            fr: 'Les poids de tiers (les fichiers SD-Turbo, le décodeur TAESD, le modèle de vision) sont épinglés à un commit précis au lieu d’une branche. Une branche est un pointeur mouvant : qui contrôle ce dépôt peut changer le fichier sous nos visiteurs. Nous ne mettons jamais ces fichiers à jour, donc le pointeur mouvant n’apportait rien et coûtait cette exposition.' },
          { en: 'A manifest arriving over the network is now validated before its numbers size a single GPU buffer: plausible bounds on every field, and above all every tensor must fit inside its own shard, so no planned read can leave the declared data area. A tokenizer identifier is restricted to the “author/repository” shape — it becomes a network request, and a forged one could have loaded a stranger’s tokenizer.',
            fr: 'Un manifeste arrivé par le réseau est désormais validé avant que ses nombres dimensionnent le moindre tampon GPU : bornes plausibles sur chaque champ, et surtout chaque tenseur doit tenir dans son propre shard, donc aucune lecture planifiée ne peut sortir de la zone de données annoncée. Un identifiant de tokenizer est restreint à la forme « auteur/dépôt » — il devient une requête réseau, et un identifiant forgé pouvait charger le tokenizer d’un inconnu.' },
        ],
      },
      {
        title: { en: 'Vision: 4.6× faster, reading just as well', fr: 'Vision : 4,6× plus rapide, et lit aussi bien' },
        items: [
          { en: 'The image sent to the visual encoder had been enlarged from 448 to 896 px “for text and interfaces”, without a measurement. The cost is quadratic. Measured on a test card of four lines from 72 down to 13 px: 448 px reads all four lines in 11.4 s (256 visual tokens); 896 px reads the same four in 52.8 s (729 tokens). ×4.6 on the answer for zero extra line — 896 gets the capitalisation more faithfully, which does not buy 40 seconds. Back to 448, and the benchmark ships in the repo so the next change to that number comes with figures.',
            fr: 'L’image envoyée à l’encodeur visuel avait été agrandie de 448 à 896 px « pour le texte et les interfaces », sans mesure. Le coût est quadratique. Mesuré sur une mire de quatre lignes de 72 à 13 px : 448 px lit les quatre lignes en 11,4 s (256 tokens visuels) ; 896 px lit les mêmes quatre en 52,8 s (729 tokens). ×4,6 sur la réponse pour zéro ligne de plus — 896 rend la casse plus fidèlement, ce qui ne vaut pas 40 secondes. Retour à 448, et le banc est dans le dépôt pour que le prochain changement de ce nombre arrive avec des chiffres.' },
        ],
      },
      {
        title: { en: 'SDK 0.1.2: the widget answers from your notes', fr: 'SDK 0.1.2 : le widget répond depuis vos fiches' },
        items: [
          { en: 'Knowledge-base selection is 9.4× faster (1.58 → 0.17 ms per question on 120 passages): the per-passage word analysis was being redone for every passage and every query term. It is now computed once per passage. The rewrite was proved equivalent, not assumed: 48 000 score comparisons against the previous implementation, zero divergence.',
            fr: 'La sélection dans la base de connaissances est 9,4× plus rapide (1,58 → 0,17 ms par question sur 120 passages) : l’analyse des mots d’un passage était refaite pour chaque passage et chaque terme de la question. Elle est calculée une fois par passage. La réécriture a été prouvée équivalente, pas supposée : 48 000 comparaisons de scores contre l’implémentation précédente, zéro écart.' },
          { en: 'The widget was receiving the right note and answering beside it: asked “I wear a 42, what is that in cm?” with “EU 42: 27.0 cm” in front of it, it replied “42 is a size in cm”, and it answered two French questions in English. A browser benchmark now scores six cases on the demo shop (table lookup, two numbers in one note, out-of-scope refusal, small talk): it went from 2/6 to 6/6, stable over ten separate sessions. Four things were wrong, all measured one at a time. The instruction wrapping the notes was always in English, so the model followed its language rather than the question’s. The demonstration turns were written by hand and had drifted from the real ones — they showed notes without the instruction line that precedes them, and at this model size an undemonstrated shape is an unfollowed shape; they are now built by the same function as the real turns, so they cannot drift again. Two operations were never demonstrated at all: reading one row out of a table, and picking the right number when a note holds two. And generation ran at temperature 0.55 — fine for small talk, wrong for copying a figure out of a note; knowledge sessions now run at 0.25.',
            fr: 'Le widget recevait la bonne fiche et répondait à côté : interrogé « je fais du 42, quelle taille en cm ? » avec « EU 42 : 27.0 cm » sous les yeux, il répondait « le 42 est une taille en cm », et il répondait en anglais à deux questions françaises. Un banc navigateur note maintenant six cas sur la boutique de démonstration (lecture d’une ligne de tableau, deux nombres dans une même fiche, refus hors sujet, bavardage) : on est passé de 2/6 à 6/6, stable sur dix sessions séparées. Quatre choses étaient fausses, mesurées une par une. La consigne qui encadre les fiches était toujours en anglais, et le modèle suivait sa langue plutôt que celle de la question. Les tours de démonstration étaient écrits à la main et avaient dérivé des vrais — ils montraient les notes sans la ligne de consigne qui les précède, et à cette taille de modèle une forme non démontrée est une forme non suivie ; ils sont désormais fabriqués par la même fonction que les vrais tours, donc la dérive est impossible. Deux opérations n’étaient jamais démontrées : lire une ligne dans un tableau, et choisir le bon nombre quand une fiche en contient deux. Enfin la génération tournait à 0,55 de température — bon pour du bavardage, mauvais pour recopier un chiffre ; une session avec fiches tourne maintenant à 0,25.' },
          { en: 'A note that merely shares a word with the question no longer gets injected. Asked where free shipping starts, the selection was returning the shipping note (score 0.695) and the returns note (0.228, for the single word “free”) — and the model answered from the second one. A passage scoring a third of the best is noise whatever the absolute threshold, so selection now keeps only what is comparable to its best match.',
            fr: 'Une fiche qui partage un simple mot avec la question n’est plus injectée. À « la livraison est gratuite à partir de combien ? », la sélection renvoyait la fiche Livraison (score 0,695) et la fiche Retours (0,228, pour le seul mot « gratuits ») — et le modèle répondait depuis la seconde. Un passage à un tiers du score du meilleur est du bruit quel que soit le seuil absolu : la sélection ne garde plus que ce qui est comparable à son meilleur.' },
          { en: 'The instruction language can now be declared outright (lang: \'fr\' | \'en\') instead of being guessed from the system prompt. The guess remains as a fallback, with tighter word boundaries — “aide” used to match inside English words.',
            fr: 'La langue des consignes peut désormais être déclarée (lang: \'fr\' | \'en\') au lieu d’être devinée depuis le prompt système. La devinette reste en repli, avec des frontières de mots plus strictes — « aide » matchait à l’intérieur de mots anglais.' },
          { en: 'A pinned SDK version is now frozen for real. sdk-0.1.0.js on the site had drifted from brimkern@0.1.0 on npm — same name, different bytes — and the freshness test was in fact demanding that pinned files be rebuilt, which is the opposite of what pinning promises. From 0.1.1 on, the self-hosted file and the npm package are byte-identical — verified against the published tarball at each bump.',
            fr: 'Une version épinglée du SDK est maintenant vraiment figée. Le sdk-0.1.0.js du site avait divergé du brimkern@0.1.0 de npm — même nom, octets différents — et le test de fraîcheur exigeait en fait de reconstruire les fichiers épinglés, soit l’inverse de ce que l’épinglage promet. À partir de 0.1.1, le fichier auto-hébergé et le paquet npm sont identiques à l’octet — vérifié contre le tarball publié à chaque incrément.' },
          { en: 'Also: dragging a .gguf or .brik onto the model browser works again, and models can be unloaded from their card again — including image, video and vision, which is where a gigabyte of VRAM actually sits. Thumbnails keep their aspect ratio instead of being squashed square. An attached image is stored once instead of three times (about 750 kB down to 40 kB each). Opening the app with the sidebar closed made React discard the prerendered page and re-render everything client-side; that is fixed. And the documentation menu highlights the right section on short pages.',
            fr: 'Aussi : glisser un .gguf ou un .brik sur le navigateur de modèles fonctionne à nouveau, et un modèle se décharge à nouveau depuis sa carte — image, vidéo et vision comprises, là où se trouve précisément un gigaoctet de VRAM. Les vignettes gardent leur format au lieu d’être écrasées en carré. Une image jointe est stockée une fois au lieu de trois (environ 750 ko ramenés à 40 ko chacune). Ouvrir l’application avec la sidebar fermée faisait jeter à React la page prérendue pour tout refaire côté client ; c’est corrigé. Et le menu de la documentation surligne la bonne section sur les pages courtes.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 18, 2026', fr: '18 août 2026' },
    tagline: {
      en: 'The machine’s compute ceiling is finally measured, and it showed our matrix multiplies were capped by their own inner loop, not by the hardware. Rewritten, they read your prompt up to 1.5× faster at the kernel level on 7B-class models.',
      fr: 'Le plafond de calcul de la machine est enfin mesuré, et il a montré que nos multiplications matricielles étaient bridées par leur propre boucle interne, pas par le matériel. Réécrites, elles lisent votre prompt jusqu’à 1,5× plus vite au niveau kernel sur les modèles de classe 7B.',
    },
    groups: [
      {
        title: { en: 'Prompt reading: the multiplies catch up', fr: 'Lecture du prompt : les multiplications rattrapent leur retard' },
        items: [
          { en: 'A new benchmark measures what this GPU can actually compute: 2 825 GFLOP/s. Our prompt-phase matrix multiplies were running at 973, and a mock-up of their inner loop capped at exactly that number: the bottleneck was the kernel’s structure (too many shared-memory reads per multiply), not the machine. The benchmark ships in the repo (scripts/e2e/flops.mjs).',
            fr: 'Un nouveau banc mesure ce que ce GPU sait vraiment calculer : 2 825 GFLOP/s. Nos multiplications matricielles de lecture de prompt tournaient à 973, et une maquette de leur boucle interne plafonnait exactement à ce chiffre : le goulot était la structure du kernel (trop de lectures de mémoire partagée par multiplication), pas la machine. Le banc est dans le dépôt (scripts/e2e/flops.mjs).' },
          { en: 'The int8 and int4 kernels were rewritten with wider register blocks (each thread now computes 4×8 outputs, fed by vectorized reads). Measured kernel-isolated on the exact shapes of a 7B: ×1.4 to ×1.5, lifting the theoretical prompt-reading ceiling of that model from 74 to 113 tok/s. As always: validated against the CPU reference on every load, with a kill-switch (?qshared2=0) and an automatic fallback.',
            fr: 'Les kernels int8 et int4 sont réécrits avec des blocs de registres plus larges (chaque thread calcule désormais 4×8 sorties, nourries par des lectures vectorisées). Mesuré kernel isolé sur les formes exactes d’un 7B : ×1,4 à ×1,5, ce qui monte le plafond théorique de lecture de prompt de ce modèle de 74 à 113 tok/s. Comme toujours : validé contre la référence CPU à chaque chargement, avec un kill-switch (?qshared2=0) et un repli automatique.' },
          { en: 'Measured end to end on a small model (Qwen3 0.6B, ~480-token prompt): prompt reading goes from 506 to 556 tok/s (×1.10). On small models the multiplies are only a quarter of the prompt phase since the August 16 attention fix, so the biggest wins land on the largest models, where they dominate.',
            fr: 'Mesuré de bout en bout sur un petit modèle (Qwen3 0.6B, prompt d’environ 480 tokens) : la lecture passe de 506 à 556 tok/s (×1,10). Sur les petits modèles les multiplications ne pèsent plus qu’un quart de la phase de prompt depuis le correctif d’attention du 16 août, donc les plus gros gains vont aux plus gros modèles, où elles dominent.' },
          { en: 'Confirmed the same evening on a mid-size model (Qwen3 4B, in the full app): the prompt-phase multiplies drop from 3.3 to 2.4 ms per dispatch. ×1.48 at equal shapes, right where the kernel benchmark predicted. At that size they are 8× the cost of attention during prompt reading, which is exactly why this was the right kernel to rewrite.',
            fr: 'Confirmé le soir même sur un modèle intermédiaire (Qwen3 4B, dans l’application complète) : les multiplications de la phase de prompt passent de 3,3 à 2,4 ms par tir. ×1,48 à formes égales, exactement où le banc kernel le prédisait. À cette taille elles coûtent 8× l’attention pendant la lecture du prompt : c’était précisément le bon kernel à réécrire.' },
        ],
      },
      {
        title: { en: 'Images generate three times faster', fr: 'Les images se génèrent trois fois plus vite' },
        items: [
          { en: 'The convolutions, which carry two thirds of a generation, were computing one output channel per group of GPU threads. The input patch was therefore re-read from memory once per output channel, and each thread did nine multiplications for eighteen reads. Computing eight channels at once from the same patch turns that into seventy-two multiplications for the same eighteen reads.',
            fr: 'Les convolutions, qui portent deux tiers d’une génération, calculaient un canal de sortie par groupe de threads GPU. Le morceau d’image en entrée était donc relu depuis la mémoire une fois par canal de sortie, et chaque thread faisait neuf multiplications pour dix-huit lectures. En calculant huit canaux d’un coup depuis le même morceau, cela devient soixante-douze multiplications pour les mêmes dix-huit lectures.',
          },
          { en: 'The same treatment was then applied to the 1×1 convolutions of the residual shortcuts, which the first fix had promoted to second place in the budget. Measured end to end at 512px: a generation drops from 17.2 to 4.8 seconds, ×3.58. Generating at full native resolution now costs what half resolution used to. Video generation shares the same network and benefits too. The structure was chosen by measurement before a line of the kernel was written: one channel per group reached 300 GFLOP/s, four reached ×2.3, eight ×2.8, and beyond that the returns fade.',
            fr: 'Le même traitement a ensuite été appliqué aux convolutions 1×1 des raccourcis, que le premier correctif avait propulsées à la deuxième place du budget. Mesuré de bout en bout en 512px : une génération passe de 17,2 à 4,8 secondes, ×3,58. Générer en pleine résolution native coûte désormais ce que coûtait la demi-résolution. La génération vidéo partage le même réseau et en profite aussi. La structure a été choisie par la mesure avant d’écrire une ligne du kernel : un canal par groupe atteignait 300 GFLOP/s, quatre canaux ×2,3, huit ×2,8, et au-delà le rendement s’efface.',
          },
        ],
      },
      {
        title: { en: 'Image generation grows up', fr: 'La génération d’image passe à l’âge adulte' },
        items: [
          { en: 'Images are now generated at 512px by default on a capable GPU. This is not a comfort setting: the model is trained at 512, and below that it stops composing. On the same prompt and the same seed, 256px returned a cropped fragment of a face where 512px returned the whole portrait. Phones and smaller GPUs stay at 256px, where memory decides rather than taste.',
            fr: 'Les images sont désormais générées en 512px par défaut sur un GPU capable. Ce n’est pas un réglage de confort : le modèle est entraîné en 512, et en dessous il ne compose plus. Sur le même prompt et la même seed, le 256px rendait un fragment de visage recadré là où le 512px rendait le portrait entier. Les téléphones et les petits GPU restent en 256px, où c’est la mémoire qui décide et non le goût.' },
          { en: 'A running generation can be cancelled. The stop button only interrupted the language model before, so an image or a clip had to be waited out to the end. It now stops at the next block, and frees the GPU memory it was holding.',
            fr: 'Une génération en cours peut être annulée. Le bouton stop n’interrompait que le modèle de langage : il fallait attendre la fin d’une image ou d’un clip. Il s’arrête maintenant au bloc suivant, et libère la mémoire GPU qu’il occupait.' },
          { en: 'Generated images and clips can be saved. A clip in particular only lived for the session, so minutes of computation disappeared when the tab closed.',
            fr: 'Les images et les clips générés peuvent être enregistrés. Un clip, en particulier, ne vivait que le temps de la session : des minutes de calcul disparaissaient à la fermeture de l’onglet.' },
        ],
      },
      {
        title: { en: 'Waiting for a generation, made legible', fr: 'L’attente d’une génération, rendue lisible' },
        items: [
          { en: 'A generation now shows a running clock, a progress bar that tracks the actual computation, and an estimate of the time remaining, instead of a line of text that changed every few seconds. The bar comes from the pipeline itself, so it advances at the real pace rather than pretending.',
            fr: 'Une génération affiche désormais un chronomètre, une barre qui suit le calcul réel et une estimation du temps restant, au lieu d’une ligne de texte qui changeait toutes les quelques secondes. La barre vient du pipeline lui-même : elle avance au vrai rythme plutôt que de faire semblant.' },
          { en: 'Video clips are still shown as 0:00 by no more: browsers record WebM as a live stream whose length never reaches the file header, and the player now measures it on load. Clip length is also yours to choose, from 8 to 32 frames, with the compute cost stated next to each option.',
            fr: 'Les clips ne s’affichent plus en 0:00 : les navigateurs enregistrent le WebM comme un flux live dont la longueur n’arrive jamais dans l’en-tête du fichier, et le lecteur la mesure maintenant au chargement. La longueur du clip se choisit aussi, de 8 à 32 frames, avec le coût de calcul annoncé en face de chaque option.' },
          { en: 'The separate video lab page is gone: video generation lives in the chat now, next to the other modalities, so the lab was a second door to the same room.',
            fr: 'La page de labo vidéo disparaît : la génération vidéo vit dans le chat, à côté des autres modalités, et le labo était une seconde porte vers la même pièce.' },
        ],
      },
      {
        title: { en: 'Image and video generation, 1.67× faster', fr: 'Génération d’image et de vidéo, 1,67× plus rapide' },
        items: [
          { en: 'A new benchmark profiles a whole generation kernel by kernel, and it found the culprit immediately: the convolutions ate 73.8 % of the GPU, and one of them alone (the 3×3 convolution on quantized weights) took 70 % at 35 ms per call. The plain-precision path had a fast tiled version of that convolution; the quantized path, the one the app actually runs, never got one.',
            fr: 'Un nouveau banc profile une génération entière kernel par kernel, et il a trouvé le coupable immédiatement : les convolutions mangeaient 73,8 % du GPU, et l’une d’elles à elle seule (la convolution 3×3 sur poids quantifiés) en prenait 70 %, à 35 ms l’appel. Le chemin en pleine précision avait une version tuilée rapide de cette convolution ; le chemin quantifié, celui que l’application exécute vraiment, n’en avait jamais eu.' },
          { en: 'Written, it reads each input pixel once per workgroup instead of nine times, and unpacks each weight once instead of 256 times. Measured on a 256px image: the whole generation drops from 5.0 to 3.0 seconds (×1.67), and that convolution from 35 to 19 ms. Video generation shares the same network, so it benefits too. As always: checked against the CPU reference at every load, with a kill-switch (?convtq=0) and an automatic fallback.',
            fr: 'Écrite, elle lit chaque pixel d’entrée une fois par groupe de travail au lieu de neuf, et déballe chaque poids une fois au lieu de 256. Mesuré sur une image 256px : la génération entière passe de 5,0 à 3,0 secondes (×1,67), et cette convolution de 35 à 19 ms. La génération vidéo partage le même réseau, elle en profite donc aussi. Comme toujours : vérifiée contre la référence CPU à chaque chargement, avec un kill-switch (?convtq=0) et un repli automatique.' },
          { en: 'A generated clip showed a duration of 0:00 in the player: browsers record WebM as a live stream whose length is never written into the file header. The player now measures it on load, so the timeline and the seek bar work.',
            fr: 'Un clip généré affichait une durée de 0:00 dans le lecteur : les navigateurs enregistrent le WebM comme un flux live dont la longueur n’est jamais inscrite dans l’en-tête du fichier. Le lecteur la mesure désormais au chargement, la timeline et la barre de lecture fonctionnent.' },
        ],
      },
      {
        title: { en: 'Video generation joins the chat (beta)', fr: 'La génération vidéo entre dans le chat (bêta)' },
        items: [
          { en: 'The video lab becomes a real mode: pick “Generate in the chat” on the video card (desktop), describe a scene, and a short looping clip is generated on your GPU. With step-by-step progress, since a clip takes minutes, not seconds. Your one-line prompt is first expanded by a small local language model into a fuller visual direction (short prompts make static clips).',
            fr: 'Le labo vidéo devient un vrai mode : choisissez « Générer dans le chat » sur la carte vidéo (bureau), décrivez une scène, et un court clip en boucle est généré sur votre GPU. Avec la progression étape par étape, car un clip prend des minutes, pas des secondes. Votre prompt d’une ligne est d’abord développé par un petit modèle de langage local en vraie direction visuelle (les prompts courts font des clips statiques).' },
          { en: 'Reopening a video conversation shows each clip’s first frame rather than silently losing it: a generated clip lives only for the session (unlike images, regenerating one costs minutes, so there is no click-to-reveal).',
            fr: 'Rouvrir une conversation vidéo montre la première frame de chaque clip plutôt que de le perdre en silence : un clip généré ne vit que la session (contrairement aux images, en régénérer un coûte des minutes, donc pas de « cliquer pour révéler »).' },
        ],
      },
      {
        title: { en: 'Waiting, and reading, in your own language', fr: 'Attendre, et lire, dans sa langue' },
        items: [
          { en: 'Loading an image or video pipeline downloads up to 1.5 GB, and showed a single line of text while it happened. It now has the same progress bar and time-remaining estimate as the language models, so you can tell a slow download from a stuck one.',
            fr: 'Charger un pipeline image ou vidéo télécharge jusqu’à 1,5 Go, et n’affichait qu’une ligne de texte pendant ce temps. Il a désormais la même barre de progression et la même estimation du temps restant que les modèles de langage : un téléchargement lent ne se confond plus avec un téléchargement bloqué.' },
          { en: 'The image, video and vision pipelines wrote their loading steps in French only, so an English page could suddenly display “Téléchargement du module motion…”. Every step of those pipelines now follows the language of the page.',
            fr: 'Les pipelines image, vidéo et vision écrivaient leurs étapes de chargement en français uniquement : une page anglaise pouvait donc afficher « Téléchargement du module motion… ». Chaque étape suit maintenant la langue de la page.' },
          { en: 'The changelog and the WebLLM comparison now sit inside the documentation shell, with the same side menu, and the changelog gains one anchor per release, so a given version can be linked to directly.',
            fr: 'Le changelog et la comparaison WebLLM rejoignent la coquille de la documentation, avec le même menu latéral, et le changelog gagne une ancre par version : on peut désormais pointer un lien vers une version précise.' },
        ],
      },
      {
        title: { en: 'The SDK lands on npm, and the docs get a spine', fr: 'Le SDK arrive sur npm, et la doc gagne une colonne vertébrale' },
        items: [
          { en: 'The embeddable SDK is now published as the brimkern package on npm. TypeScript types included, safe to import on a server (Next.js, Remix, Astro), same API as the script tag: embed, createSession, generate, preload, status.',
            fr: 'Le SDK embarquable est désormais publié sur npm sous le nom brimkern. Types TypeScript inclus, importable côté serveur sans risque (Next.js, Remix, Astro), même API que la balise script : embed, createSession, generate, preload, status.' },
          { en: 'A full API reference page ships with it at /docs/sdk: every option of every call, documented from the published type definitions.',
            fr: 'Une page de référence API complète l’accompagne sur /docs/sdk : chaque option de chaque appel, documentée depuis les définitions de types publiées.' },
          { en: 'The documentation now has a sticky side menu: the doc pages, plus the sections of the current page highlighted as you scroll. On narrow screens it folds back into the pill row.',
            fr: 'La documentation a maintenant un menu latéral collant : les pages de la doc, plus les sections de la page courante surlignées au défilement. Sur écran étroit il se replie en rangée de pastilles.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 14, 2026', fr: '14 août 2026' },
    tagline: {
      en: 'Answers arrive about 40 % faster: the normalization step of every layer was running on a single GPU thread. Reasoning models no longer get stuck on “Thinking…”, the storage panel stops hoarding ranges that will never be read again, and a measured comparison with WebLLM is now online.',
      fr: 'Les réponses arrivent environ 40 % plus vite : l’étape de normalisation de chaque couche tournait sur un seul thread du GPU. Les modèles à raisonnement ne restent plus bloqués sur « Réflexion… », le stockage cesse de garder des morceaux qui ne seront jamais relus, et une comparaison mesurée avec WebLLM est en ligne.',
    },
    groups: [
      {
        title: { en: 'Faster answers', fr: 'Des réponses plus rapides' },
        items: [
          { en: 'Every layer normalizes its values twice per token, and that step was written one row per thread: fine when reading your prompt (hundreds of rows at once), wasteful when writing the answer (one row, so 63 threads out of 64 idle). Rewritten to split the row across the whole workgroup: decoding goes from 36.0 to 49.5 tok/s (×1.38) on a Qwen3 0.6B, prompt reading unchanged.',
            fr: 'Chaque couche normalise ses valeurs deux fois par token, et cette étape était écrite une ligne par thread : correct pour lire votre question (des centaines de lignes d’un coup), gâché pour écrire la réponse (une seule ligne, donc 63 threads sur 64 inutilisés). Réécrite pour répartir la ligne sur tout le groupe : le décodage passe de 36,0 à 49,5 tok/s (×1,38) sur un Qwen3 0.6B, la lecture du prompt est inchangée.' },
          { en: 'The measurement that found it: a per-pass GPU profiler (?gpuprofile=1) added the same day, which showed normalization eating 51.9 % of decode time. Twice the cost of the matrix multiplies it feeds.',
            fr: 'La mesure qui l’a trouvé : un profileur GPU par passe (?gpuprofile=1) ajouté le même jour, qui montrait la normalisation à 51,9 % du temps de décodage. Deux fois le coût des multiplications matricielles qu’elle alimente.' },
          { en: 'On a 7B the same fix is worth ×1.27 (8.1 → 10.2 tok/s): the bigger the model, the more the matrix multiplies dominate, so normalization weighs less. That 7B is now in the catalogue: it is the model our published figures are measured on, and you can run it yourself.',
            fr: 'Sur un 7B le même correctif vaut ×1,27 (8,1 → 10,2 tok/s) : plus le modèle est gros, plus les multiplications matricielles dominent, donc moins la normalisation pèse. Ce 7B est désormais dans le catalogue : c’est le modèle sur lequel nos chiffres publiés sont mesurés, vous pouvez le lancer vous-même.' },
        ],
      },
      {
        title: { en: 'Reasoning models: no more dead end', fr: 'Modèles à raisonnement : plus de cul-de-sac' },
        items: [
          { en: 'When a model stopped in the middle of its reasoning, the bubble stayed on “Thinking…” forever: no answer, no explanation, no way out. That state is now shown as a collapsible “Reasoning (interrupted)” block, the reply is marked as cut off, and a Continue button picks it back up.',
            fr: 'Quand un modèle s’arrêtait au milieu de sa réflexion, la bulle restait sur « Réflexion… » pour toujours : sans réponse, sans explication, sans issue. Cet état s’affiche désormais en bloc repliable « Raisonnement (interrompu) », la réponse est marquée comme coupée, et un bouton Continuer la reprend.' },
          { en: 'Past reasoning is no longer sent back to the model on the next turn (the official Qwen3/R1 templates drop it too): the second-turn prompt shrank from ~240 to 68 tokens, leaving more room for the conversation itself.',
            fr: 'Le raisonnement des tours passés n’est plus renvoyé au modèle (les gabarits officiels Qwen3/R1 le retirent aussi) : le prompt du 2e tour passe de ~240 à 68 tokens, ce qui laisse plus de place à la conversation elle-même.' },
        ],
      },
      {
        title: { en: 'Storage that stops growing for nothing', fr: 'Un stockage qui ne gonfle plus pour rien' },
        items: [
          { en: 'A model could occupy 239 MB of cache for a 149 MB file: pieces left behind by an older download plan, never read again but still counted against the browser quota that decides whether a model can be kept at all. They are now cleaned up automatically: only pieces fully contained in a larger one, so nothing you already have is lost.',
            fr: 'Un modèle pouvait occuper 239 Mo de cache pour un fichier de 149 Mo : des morceaux laissés par un ancien plan de téléchargement, jamais relus mais toujours comptés dans le quota du navigateur. Celui-là même qui décide si un modèle peut être gardé. Ils sont nettoyés automatiquement, et uniquement ceux entièrement contenus dans un plus grand : rien de ce que vous avez déjà n’est perdu.' },
          { en: 'Models whose download link carries a query string (a common Hugging Face form) were invisible to the storage panel, to “delete this model”, and to automatic cleanup. They are recognized again.',
            fr: 'Les modèles dont le lien de téléchargement porte une query (une forme courante chez Hugging Face) étaient invisibles pour le panneau Stockage, pour « supprimer ce modèle » et pour le nettoyage automatique. Ils sont de nouveau reconnus.' },
        ],
      },
      {
        title: { en: 'Llama, Mistral and SmolLM3 load differently', fr: 'Llama, Mistral et SmolLM3 se chargent autrement' },
        items: [
          { en: 'These three families order two of their attention matrices differently from the rest. Until now we rewrote those matrices at load time to match our kernel; the kernel now handles their convention directly. Llama 3.2, Ministral 3 and SmolLM3 were all re-checked and answer correctly either way (?ropenorm=0 restores the old path).',
            fr: 'Ces trois familles rangent deux de leurs matrices d’attention autrement que les autres. Jusqu’ici nous réécrivions ces matrices au chargement pour coller à notre kernel ; le kernel gère désormais leur convention directement. Llama 3.2, Ministral 3 et SmolLM3 ont été revérifiés et répondent juste dans les deux cas (?ropenorm=0 rétablit l’ancien chemin).' },
          { en: 'Consequence: these models can now be packaged as .brik. That rewrite was impossible on a quantized layout, which is why converting a Llama GGUF to .brik was refused.',
            fr: 'Conséquence : ces modèles peuvent désormais être empaquetés en .brik. Cette réécriture était impossible sur un layout quantifié : c’est ce qui faisait refuser la conversion d’un GGUF Llama en .brik.' },
        ],
      },
      {
        title: { en: 'The site', fr: 'Le site' },
        items: [
          { en: 'A measured comparison with WebLLM at /vs-webllm: same GPU, same 7B int4 model, prefill and decode side by side. Including where WebLLM is ahead.',
            fr: 'Une comparaison mesurée avec WebLLM sur /vs-webllm : même GPU, même modèle 7B int4, prefill et décodage côte à côte. Y compris là où WebLLM est devant.' },
          { en: 'Accessibility: the four secondary pages carried contrast violations in dark mode that no audit had ever covered (the red used for solid buttons was also being used for small text). Eight pages × two themes now pass with zero violations.',
            fr: 'Accessibilité : les quatre pages secondaires portaient des défauts de contraste en thème sombre qu’aucun audit n’avait couverts (le rouge des aplats servait aussi aux petits textes). Huit pages × deux thèmes passent désormais à zéro violation.' },
          { en: 'On the French home page, the terminal panel stayed permanently faded because longer French sentences pushed it below the fold, where its scroll-driven appearance never completed. It now fades in with the rest of the hero.',
            fr: 'Sur l’accueil français, le panneau terminal restait délavé en permanence : les phrases françaises, plus longues, le repoussaient sous la ligne de flottaison où son apparition liée au défilement ne se terminait jamais. Il apparaît maintenant avec le reste du hero.' },
          { en: 'The layer diagram now draws itself piece by piece as you scroll, and the measured figures count up when they come into view.',
            fr: 'Le schéma des couches se dessine morceau par morceau au défilement, et les chiffres mesurés se comptent en arrivant à l’écran.' },
          { en: 'The SDK demo asked for “a short story” under a 100-token budget and stopped mid-sentence. It now asks for three sentences, and has the budget for them.',
            fr: 'La démo du SDK demandait « une petite histoire » sous un budget de 100 tokens et s’arrêtait au milieu d’une phrase. Elle demande trois phrases, et a le budget pour.' },
        ],
      },
    ],
  },
  {
    date: { en: 'August 13, 2026', fr: '13 août 2026' },
    tagline: {
      en: 'Any single-file GGUF from Hugging Face now runs here: paste an author/model and go. Decoding is 4× faster on large models, the first reply no longer costs ten seconds, the Llama family answers correctly again, and the site finally has a front door separate from the app.',
      fr: 'N’importe quel GGUF mono-fichier de Hugging Face tourne désormais ici : collez auteur/modèle et c’est parti. Le décodage est 4× plus rapide sur les gros modèles, la première réponse ne coûte plus dix secondes, la famille Llama répond de nouveau juste, et le site a enfin une porte d’entrée distincte de l’application.',
    },
    groups: [
      {
        title: { en: 'A front door, and the app on its own address', fr: 'Une porte d’entrée, et l’app à son adresse' },
        items: [
          { en: 'The home page is now a real landing page explaining what the engine does; the chat lives at /chat. Links published earlier (?model=…) still land in the app.', fr: 'L’accueil est désormais une vraie landing qui explique ce que fait le moteur ; le chat vit sur /chat. Les liens déjà publiés (?model=…) atterrissent toujours dans l’application.' },
          { en: 'A documentation hub at /docs gathers everything: loading a model, instant test links, the .brik format and its converter, the SDK, storage, diagnostics.', fr: 'Un hub de documentation sur /docs rassemble tout : charger un modèle, liens de test instantané, format .brik et convertisseur, SDK, stockage, diagnostics.' },
          { en: 'English is now the canonical version of the site (French at /fr), each language on its own indexable URL.', fr: 'L’anglais devient la version canonique du site (français sur /fr), chaque langue sur son URL indexable.' },
        ],
      },
      {
        title: { en: 'Any model from the Hub, in one paste', fr: 'N’importe quel modèle du Hub, en un collage' },
        items: [
          { en: 'Paste author/model, a Hugging Face URL, or a direct .gguf / .brik link: the best quantization is picked for you and the tokenizer is read from the file itself. Nothing to configure.', fr: 'Collez auteur/modèle, une URL Hugging Face, ou un lien direct .gguf / .brik : la meilleure quantification est choisie et le tokenizer est lu dans le fichier. Rien à régler.' },
          { en: 'Large GGUFs stream by HTTP range instead of downloading whole: a 4.7 GB model reloads from cache in 15.8 s.', fr: 'Les gros GGUF arrivent par plages HTTP au lieu d’un téléchargement complet : un modèle de 4,7 Go recharge depuis le cache en 15,8 s.' },
        ],
      },
      {
        title: { en: 'Speed', fr: 'Vitesse' },
        items: [
          { en: 'Decoding was reusing a kernel built for many tokens at once, leaving seven threads out of eight idle. A dedicated one: ×4.2 on 7B shapes (3.4 → 14.4 tok/s), ×2.4 on a 0.5B.', fr: 'Le décodage réutilisait un kernel taillé pour plusieurs tokens à la fois, laissant sept threads sur huit inutilisés. Un kernel dédié : ×4,2 sur les formes 7B (3,4 → 14,4 tok/s), ×2,4 sur un 0.5B.' },
          { en: 'The first message of a session paid for moving the weights into VRAM (10.9 s on a 7B). A throwaway warm-up pass moves that cost off your first prompt: 1.1 s.', fr: 'Le premier message d’une session payait la mise en VRAM des poids (10,9 s sur un 7B). Une préchauffe jetable déplace ce coût hors de votre première question : 1,1 s.' },
          { en: 'Prefill GEMMs are tiled and register-blocked in all three precisions: ×2–2.7 at kernel level, and ~1 TFLOP/s sustained on 7B shapes.', fr: 'Les GEMM du prefill sont tuilés et bloqués en registres dans les trois précisions : ×2–2,7 au niveau kernel, et ~1 TFLOP/s tenus sur les formes 7B.' },
        ],
      },
      {
        title: { en: 'The Llama family answers correctly again', fr: 'La famille Llama répond de nouveau juste' },
        items: [
          { en: 'Llama 3.2 produced fluent nonsense. Cause: a load-time optimization (one HTTP range per layer) filled the weight cache directly, bypassing the row fix these models need on their Q/K matrices, so the chat path read mis-ordered weights. Fixed; Llama now answers correctly, and a CPU reference validates the engine layer by layer.', fr: 'Llama 3.2 produisait du charabia fluide. Cause : une optimisation de chargement (une plage HTTP par couche) remplissait le cache de poids directement, en sautant la correction de lignes que ces modèles exigent sur leurs matrices Q/K. Le chat lisait donc des poids mal ordonnés. Corrigé ; Llama répond juste, et une référence CPU valide le moteur couche par couche.' },
        ],
      },
      {
        title: { en: 'Everyday things', fr: 'Le quotidien' },
        items: [
          { en: 'Models unused for 30 days are cleaned up automatically (adjustable, or off). The Storage panel now groups by model instead of listing hundreds of HTTP ranges.', fr: 'Les modèles inutilisés depuis 30 jours sont nettoyés automatiquement (réglable, ou désactivable). Le panneau Stockage regroupe par modèle au lieu de lister des centaines de plages HTTP.' },
          { en: 'Web search no longer fires on small talk, a truncated reply says so and offers Continue, and reasoning blocks are hidden by default.', fr: 'La recherche web ne se déclenche plus sur du bavardage, une réponse coupée le dit et propose Continuer, et les blocs de raisonnement sont masqués par défaut.' },
          { en: 'Accessibility: 7 violations → 0 (contrast, form labels, landmarks, heading order), light and dark.', fr: 'Accessibilité : 7 violations → 0 (contrastes, libellés de champs, points de repère, ordre des titres), en clair comme en sombre.' },
        ],
      },
    ],
  },
  {
    date: { en: 'July 22, 2026', fr: '22 juillet 2026' },
    tagline: {
      en: 'Brimkern goes open source (MIT), and becomes embeddable: one <script> tag puts a local AI on your own site. The ultra-light chat no longer freezes, and video generation gets a resident engine plus a real WebM export.',
      fr: 'Brimkern passe open source (MIT), et devient embarquable : une balise <script> suffit pour poser une IA locale sur votre propre site. Le chat ultra-léger ne gèle plus, et la génération vidéo gagne un moteur résident et un vrai export WebM.',
    },
    groups: [
      {
        title: { en: 'Open source: the code is public', fr: 'Open source : le code est public' },
        items: [
          { en: 'The entire engine is now on GitHub under the MIT license: WGSL kernels, the .brik format, the loaders, the app. New home: brimkern.romainkhanoyan.fr.', fr: 'Tout le moteur est désormais sur GitHub sous licence MIT : kernels WGSL, format .brik, chargeurs, application. Nouvelle adresse : brimkern.romainkhanoyan.fr.' },
          { en: 'A product README with screenshots, and proper SEO plumbing (robots, sitemap, canonical domain).', fr: 'Un README produit avec captures d’écran, et la plomberie SEO qui va avec (robots, sitemap, domaine canonique).' },
        ],
      },
      {
        title: { en: 'Embeddable SDK (v0): your site, your visitors’ GPU', fr: 'SDK embarquable (v0) : votre site, le GPU de vos visiteurs' },
        items: [
          { en: 'One <script src="/sdk.js"> + Brimkern.embed({ system: … }) mounts a chat widget that runs a .brik model entirely on the visitor’s GPU: zero server, zero per-token cost, private, offline after the first load. Live example on /sdk-demo.html.', fr: 'Une balise <script src="/sdk.js"> + Brimkern.embed({ system: … }) monte un widget de chat qui exécute un modèle .brik entièrement sur le GPU du visiteur : zéro serveur, zéro coût par token, privé, hors-ligne après le premier chargement. Exemple live sur /sdk-demo.html.' },
          { en: 'Configurable with a plain object: model (a hosted .brik URL), system prompt, title, greeting, accent color, token budget. The model only downloads when the visitor engages the widget: your PageSpeed is untouched.', fr: 'Configurable avec un simple objet : modèle (URL d’un .brik hébergé), prompt système, titre, message d’accueil, couleur d’accent, budget de tokens. Le modèle ne se télécharge que quand le visiteur ouvre le widget : votre PageSpeed reste intact.' },
          { en: 'It reuses the app’s fast path (resident GPU decode) and never interprets model output as HTML: plain text only, styles scoped to the widget.', fr: 'Il réutilise le chemin rapide de l’app (décodage GPU résident) et n’interprète jamais la sortie du modèle comme du HTML : texte brut uniquement, styles cantonnés au widget.' },
        ],
      },
      {
        title: { en: 'LFM2.5 chat unfrozen, and 2.3× faster', fr: 'Le chat LFM2.5 dégelé, et 2,3× plus rapide' },
        items: [
          { en: 'Switching to LFM2.5 mid-conversation could freeze the tab: every token triggered ~100 GPU round-trips, and replaying the whole history multiplied them by thousands. The forward pass is now fully GPU-resident: one submission per token, one for the whole prefill.', fr: 'Basculer sur LFM2.5 en cours de conversation pouvait geler l’onglet : chaque token déclenchait ~100 allers-retours GPU, et rejouer tout l’historique les multipliait par milliers. Le calcul est désormais 100 % résident GPU : une soumission par token, une seule pour tout le prefill.' },
          { en: 'Verified token-identical to the previous path before shipping, with an automatic fallback and a ?lfm2resident=0 switch. Measured: 13.5 → 31 tok/s on the same machine.', fr: 'Vérifié token-identique à l’ancien chemin avant livraison, avec repli automatique et interrupteur ?lfm2resident=0. Mesuré : 13,5 → 31 tok/s sur la même machine.' },
        ],
      },
      {
        title: { en: 'Video (lab): resident engine, prompt enrichment, WebM export', fr: 'Vidéo (labo) : moteur résident, enrichissement de prompt, export WebM' },
        items: [
          { en: 'The temporal (motion) modules now run entirely on the GPU in a single submission: 5× faster per module, with a CPU-verified fallback and ?videoresident=0.', fr: 'Les modules temporels (motion) tournent désormais entièrement sur le GPU en une seule soumission : 5× plus vite par module, avec repli vérifié contre la référence CPU et ?videoresident=0.' },
          { en: 'Your short prompt is enriched by the local LFM2.5 model into a proper cinematic description before generation: better motion, still 100% on-device.', fr: 'Votre prompt court est enrichi par le modèle local LFM2.5 en vraie description cinématographique avant la génération : un meilleur mouvement, toujours 100 % on-device.' },
          { en: 'The result exports as a looping WebM clip of bounded duration (~10 s) instead of raw frames.', fr: 'Le résultat s’exporte en clip WebM bouclé à durée bornée (~10 s) au lieu de frames brutes.' },
        ],
      },
      {
        title: { en: 'RWKV-7 joins the catalog: linear attention, constant memory', fr: 'RWKV-7 rejoint le catalogue : attention linéaire, mémoire constante' },
        items: [
          { en: 'RWKV-7 G1 0.1B is loadable from the model browser: a 100% recurrent architecture where a fixed ~1 MB state replaces the KV cache. Memory does not grow with the conversation. 128 MB, Apache-2.0, embedded World tokenizer, naive-but-honest replies (it is a 0.1B).', fr: 'RWKV-7 G1 0.1B se charge depuis le navigateur de modèles : une architecture 100 % récurrente où un état fixe d’environ 1 Mo remplace le cache KV. La mémoire ne grandit pas avec la conversation. 128 Mo, Apache-2.0, tokenizer World embarqué, réponses simples mais honnêtes (c’est un 0.1B).' },
        ],
      },
      {
        title: { en: 'Mobile & housekeeping', fr: 'Mobile & entretien' },
        items: [
          { en: 'The full model browser is now reachable on mobile with a “Change model” action: Qwen 3 0.6B and friends are one tap away, no longer desktop-only.', fr: 'Le navigateur de modèles complet est désormais accessible sur mobile avec une action « Changer de modèle » : Qwen 3 0.6B et compagnie sont à un tap, plus réservés au desktop.' },
          { en: 'The storage gauge now shows the browser’s real quota (it depends on your free disk space) instead of an optimistic estimate, the misleading first-visit splash is gone, and the “GPU engine” card is more compact.', fr: 'La jauge de stockage affiche désormais le vrai quota du navigateur (il dépend de l’espace disque libre) au lieu d’une estimation optimiste, le splash de première visite trompeur a disparu, et la carte « Moteur GPU » est plus compacte.' },
        ],
      },
    ],
  },
  {
    date: { en: 'July 21, 2026', fr: '21 juillet 2026' },
    tagline: {
      en: 'A second engine is born: linear-attention and hybrid models run in your browser. A 149 MB model that chats in French, a live demo on /local-ai, and the first video ever generated by Brimkern, entirely on your GPU.',
      fr: 'Un second moteur est né : les modèles à attention linéaire et hybrides tournent dans ton navigateur. Un modèle de 149 Mo qui discute en français, une démo live sur /local-ai, et la première vidéo jamais générée par Brimkern, entièrement sur ton GPU.',
    },
    groups: [
      {
        title: { en: 'LFM2.5 230M: the ultra-light that actually chats (mobile too)', fr: 'LFM2.5 230M : l’ultra-léger qui discute vraiment (mobile aussi)' },
        items: [
          { en: 'New engine path for hybrid architectures (short-convolution + attention): LFM2.5-230M runs end-to-end on our WGSL kernels. 149 MB, replies in clean French, ~24 tok/s.', fr: 'Nouveau chemin moteur pour les architectures hybrides (convolution courte + attention) : LFM2.5-230M tourne de bout en bout sur nos kernels WGSL. 149 Mo, répond en français propre, ~24 tok/s.' },
          { en: 'Available in the main chat as a preset, and on mobile, where you now pick between LFM2.5 (149 MB, recommended) and Qwen 0.5B (378 MB).', fr: 'Disponible dans le chat en preset, et sur mobile, où tu choisis désormais entre LFM2.5 (149 Mo, recommandé) et Qwen 0.5B (378 Mo).' },
          { en: 'Every kernel validated against a CPU oracle, token-for-token vs llama.cpp before shipping.', fr: 'Chaque kernel validé contre un oracle CPU, token par token face à llama.cpp avant livraison.' },
        ],
      },
      {
        title: { en: 'Live demo on /local-ai: classify, extract & chat', fr: 'Démo live sur /local-ai : classer, extraire & discuter' },
        items: [
          { en: 'Sentiment (12/12 on our benches), email extraction with an anti-hallucination guard (an email absent from your text is never invented), and a small French-speaking chat: all in your browser, cached after the first 149 MB download.', fr: 'Sentiment (12/12 sur nos bancs), extraction d’email avec garde-fou anti-hallucination (un email absent de ton texte n’est jamais inventé), et un petit chat francophone : le tout dans ton navigateur, en cache après le premier téléchargement de 149 Mo.' },
          { en: 'Constrained classification under the hood: the model can only answer within the allowed label set. The technique that makes tiny models reliable.', fr: 'Classification contrainte sous le capot : le modèle ne peut répondre que dans le jeu d’étiquettes autorisé. La technique qui rend les petits modèles fiables.' },
        ],
      },
      {
        title: { en: 'First video generated in the browser (lab)', fr: 'Première vidéo générée dans le navigateur (labo)' },
        items: [
          { en: '16 temporally-coherent frames (a fox walking through snow) in ~3.5 minutes, 100% local: AnimateDiff-Lightning motion modules grafted onto our existing image pipeline. Zero new GPU kernels needed.', fr: '16 frames temporellement cohérentes (un renard qui marche dans la neige) en ~3,5 minutes, 100 % local : les modules motion AnimateDiff-Lightning greffés sur notre pipeline image existant. Zéro nouveau kernel GPU nécessaire.' },
          { en: 'Still lab-only (dev bench): the product UI, thermal pacing and WebM export are next.', fr: 'Encore en labo (banc dev) : l’UI produit, le pacing thermique et l’export WebM arrivent ensuite.' },
        ],
      },
      {
        title: { en: 'Fixes & housekeeping', fr: 'Correctifs & entretien' },
        items: [
          { en: 'Reopening a conversation that contains images no longer auto-downloads the image model: only text models auto-load, your saved images display as-is.', fr: 'Rouvrir une conversation contenant des images ne re-télécharge plus le modèle image : seuls les modèles texte se chargent automatiquement, tes images sauvegardées s’affichent telles quelles.' },
          { en: '“Cached” badge renamed “Downloaded” with a distinct solid style: no more confusion with the “Runs well” GPU verdict.', fr: 'Badge « En cache » renommé « Téléchargé » avec un style plein distinct : fini la confusion avec le verdict GPU « Tourne bien ».' },
        ],
      },
    ],
  },
  {
    date: { en: 'July 18, 2026', fr: '18 juillet 2026' },
    tagline: {
      en: 'Brimkern learns to see: show it a photo and ask questions. Entirely on your GPU. Refining an image now starts from its real pixels, and the last deferred kernel lands.',
      fr: 'Brimkern apprend à voir : montre-lui une photo et pose tes questions. Entièrement sur ton GPU. Affiner une image repart désormais de ses vrais pixels, et le dernier kernel différé est livré.',
    },
    groups: [
      {
        title: { en: 'Vision (beta, desktop): image + text → text', fr: 'Vision (bêta, desktop) : image + texte → texte' },
        items: [
          {
            en: 'Qwen2-VL 2B runs fully in the browser: a 675M-parameter vision encoder (32 transformer layers, 2D rotary positions) reads your image as patches, a merger projects them into the language model, and the LLM answers your questions about it. Both weight files stream from Hugging Face and stay cached (~2.3 GB, desktop GPUs only).',
            fr: 'Qwen2-VL 2B tourne entièrement dans le navigateur : un encodeur visuel de 675 M de paramètres (32 couches transformer, positions rotatives 2D) lit l’image en patches, un « merger » les projette dans le modèle de langage, et le LLM répond à tes questions dessus. Les deux fichiers de poids streament depuis Hugging Face et restent en cache (~2,3 Go, GPU de bureau uniquement).',
          },
          {
            en: 'Under the hood: two new position kernels (2D RoPE for the vision tower, M-RoPE for the language model). The second one touches the chat hot path, so it only ever dispatches for this architecture and self-tests at load with a fallback that disables vision, never text.',
            fr: 'Sous le capot : deux nouveaux kernels de position (RoPE 2D pour la tour visuelle, M-RoPE pour le modèle de langage). Le second touche le chemin chaud du chat, donc il ne se déclenche QUE pour cette architecture et s’auto-teste au chargement, avec un repli qui coupe la vision, jamais le texte.',
          },
          {
            en: 'In the model browser, the Qwen2-VL card is now loadable (desktop). Attach an image with the 📎 button and ask away: multi-turn works, everything stays local.',
            fr: 'Dans le catalogue, la carte Qwen2-VL est désormais chargeable (desktop). Joins une image avec le bouton 📎 et pose tes questions : le multi-tours fonctionne, tout reste local.',
          },
        ],
      },
      {
        title: { en: 'Two new brains in the catalog: Qwen 3, and Llama is back', fr: 'Deux nouveaux cerveaux au catalogue : Qwen 3, et Llama est de retour' },
        items: [
          {
            en: 'Qwen 3 (4B and 0.6B): the next generation, clearly stronger than Qwen 2.5 at equal size, with native step-by-step reasoning. The thinking budget selector applies to it. Its QK-Norm architecture is self-tested at load like every kernel change.',
            fr: 'Qwen 3 (4B et 0.6B) : la génération suivante, nettement plus forte que Qwen 2.5 à taille égale, avec le raisonnement pas-à-pas natif. Le sélecteur de budget de réflexion s’y applique. Son architecture QK-Norm est auto-testée au chargement comme chaque évolution de kernel.',
          },
          {
            en: 'Llama 3.2 is repaired and back in the catalog: llama.cpp permutes attention weights at GGUF conversion in a way our kernels didn’t expect. They are now un-permuted at load (all quantizations), and the llama3 long-context frequency scaling is applied. Measured: 178 t/s prefill, 19.5 t/s generation.',
            fr: 'Llama 3.2 est réparé et de retour au catalogue : llama.cpp permute les poids d’attention à la conversion GGUF d’une façon que nos kernels n’attendaient pas. Ils sont désormais dé-permutés au chargement (toutes quantifications), et le scaling de fréquences longue-contexte « llama3 » est appliqué. Mesuré : 178 t/s de prefill, 19,5 t/s de génération.',
          },
        ],
      },
      {
        title: { en: 'Real img2img: refine from the pixels', fr: 'Vrai img2img : affiner depuis les pixels' },
        items: [
          {
            en: '“Refine this image” used to replay the same starting noise; it now encodes the displayed image back into latent space (tiny 5 MB VAE encoder, fetched on first use), re-noises it partially and regenerates: composition is preserved from the actual pixels. Tune with ?strength= (default 0.55).',
            fr: '« Affiner cette image » rejouait le même bruit initial ; désormais l’image affichée est ré-encodée en espace latent (petit encodeur VAE de 5 Mo, téléchargé à la première utilisation), re-bruitée partiellement et régénérée : la composition est conservée depuis les vrais pixels. Réglable via ?strength= (défaut 0.55).',
          },
          {
            en: 'A refined image depends on its source pixels, so it can’t be regenerated from prompt+seed like the others: it is saved whole with the conversation.',
            fr: 'Une image affinée dépend de ses pixels source, donc elle n’est pas régénérable depuis prompt+seed comme les autres : elle est sauvegardée entière avec la conversation.',
          },
        ],
      },
      {
        title: { en: 'Under the hood', fr: 'Sous le capot' },
        items: [
          {
            en: 'The last deferred kernel is in: full (non-causal) attention now gives each (token, head) a 64-lane workgroup with online softmax. One pass over keys instead of two. Self-tested at real UNet shapes at load, silent fallback, ?attnfullwg=0 to force the old kernel.',
            fr: 'Le dernier kernel différé est livré : l’attention pleine (non causale) donne désormais à chaque (token, tête) un workgroup de 64 lanes avec softmax en ligne. Une passe sur les clés au lieu de deux. Auto-testé aux formes réelles du UNet au chargement, repli silencieux, ?attnfullwg=0 pour forcer l’ancien kernel.',
          },
          {
            en: 'Clearing the conversation history now really clears the screen (fresh chat), and the app no longer auto-reopens a conversation whose model isn’t cached: you land on a fresh home instead of a dead chat.',
            fr: 'Vider l’historique des conversations vide maintenant vraiment l’écran (chat neuf), et l’app ne rouvre plus automatiquement une conversation dont le modèle n’est pas en cache : tu arrives sur un accueil neuf au lieu d’un chat mort.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'July 16, 2026', fr: '16 juillet 2026' },
    tagline: {
      en: 'Long conversations get their speed back (up to ×26 on attention), the GPU can disconnect without killing the app, the model loads itself, and the interface adopts its print identity for good.',
      fr: 'Les longues conversations retrouvent leur vitesse (jusqu’à ×26 sur l’attention), le GPU peut se déconnecter sans tuer l’app, le modèle se charge tout seul, et l’interface assume pour de bon son identité d’imprimeur.',
    },
    groups: [
      {
        title: { en: 'Attention rebuilt for decoding: the end of 1 t/s on long context', fr: 'L’attention refaite pour le décodage : fin du 1 t/s en contexte long' },
        items: [
          {
            en: 'The attention kernel used a single GPU thread per head: 14 threads total while decoding. On hardware built for thousands. Past ~1,000 tokens of context it became the wall (~680 ms per token). New kernels give each head a full 64-lane workgroup with online softmax: ×14 to ×26 measured, identical results to 1e-7.',
            fr: 'Le kernel d’attention n’utilisait qu’un thread GPU par tête : 14 threads en tout au décodage. Sur du matériel taillé pour des milliers. Au-delà de ~1 000 tokens de contexte, il devenait le mur (~680 ms par token). Les nouveaux kernels donnent à chaque tête un workgroup complet de 64 lanes avec softmax en ligne : ×14 à ×26 mesurés, résultats identiques à 1e-7 près.',
          },
          {
            en: 'Belt and braces: at load time the engine self-tests the new kernels at real-world shapes; a GPU driver that miscompiles them falls back silently to the classic kernels (slower on long context, correct everywhere). ?attndecode=0 forces the fallback for diagnosis.',
            fr: 'Ceinture et bretelles : au chargement, le moteur auto-teste les nouveaux kernels aux formes réelles ; un driver GPU qui les miscompile bascule en silence sur les kernels classiques (plus lents en contexte long, corrects partout). ?attndecode=0 force le repli pour diagnostiquer.',
          },
          {
            en: 'On mobile, answers are now deliberately concise (the phone shouldn’t heat up for a minute per reply), and the screen stays awake while the model works.',
            fr: 'Sur mobile, les réponses sont désormais volontairement concises (le téléphone n’a pas à chauffer une minute par réponse), et l’écran reste allumé pendant que le modèle travaille.',
          },
        ],
      },
      {
        title: { en: 'A GPU crash is no longer the end', fr: 'Un crash GPU n’est plus une fin' },
        items: [
          {
            en: 'When the system reclaims the GPU (long conversation, backgrounded tab, thermal pressure), the app used to keep running on a dead device: “ready” status, sends allowed, every compute failing. It now detects the loss, keeps your conversation, and offers real exits: reload the model, inspect/clear storage.',
            fr: 'Quand le système reprend le GPU (longue conversation, onglet en arrière-plan, chauffe), l’app continuait sur un device mort : statut « prêt », envois permis, chaque calcul en échec. Elle détecte désormais la perte, conserve votre conversation, et propose de vraies sorties : recharger le modèle, inspecter/vider le stockage.',
          },
          {
            en: 'WebGPU detection retries before giving up, and “Unsupported” now explains the #1 cause: hardware acceleration disabled in the browser. With the exact setting to flip.',
            fr: 'La détection WebGPU réessaie avant d’abandonner, et « Non supporté » explique désormais la cause n°1 : l’accélération matérielle désactivée dans le navigateur. Avec le réglage exact à activer.',
          },
        ],
      },
      {
        title: { en: 'The model loads itself', fr: 'Le modèle se charge tout seul' },
        items: [
          {
            en: 'Reopening the app resumes your last conversation AND its model when it’s fully cached (streamed BRIKs included: desktop and mobile alike, zero network). Partially downloaded? The background prefetch finishes the job: with real progress shown on the first-visit splash. Then loads the model on its own.',
            fr: 'Rouvrir l’app reprend votre dernière conversation ET son modèle quand il est intégralement en cache (BRIK streamés compris : desktop comme mobile, zéro réseau). Téléchargement partiel ? Le préchargement d’arrière-plan finit le travail : avec le vrai progrès affiché sur le splash de première visite, puis charge le modèle tout seul.',
          },
          {
            en: 'Fixed along the way: the background prefetch could silently die before ever starting, and an auto-load at startup mistook the phone for a desktop (loading f16 instead of the mixed format).',
            fr: 'Corrigé au passage : le préchargement d’arrière-plan pouvait mourir en silence avant même de démarrer, et un chargement auto au démarrage prenait le téléphone pour un desktop (f16 chargé au lieu du format mixte).',
          },
        ],
      },
      {
        title: { en: 'Image generation slims down, and lands on mobile', fr: 'La génération d’image maigrit, et arrive sur mobile' },
        items: [
          {
            en: 'The image pipeline downloaded 2.4 GB of fp16 weights, then quantized them to int8 on your GPU at every load. The weights now ship pre-quantized and range-streamed (resumable, cached): 1.28 GB on desktop, identical output. Verified numerically AND visually against the old path.',
            fr: 'Le pipeline image téléchargeait 2,4 Go de poids fp16, puis les quantifiait en int8 sur votre GPU à chaque chargement. Les poids arrivent désormais pré-quantifiés et streamés par plages (repris, mis en cache) : 1,28 Go sur desktop, sortie identique. Vérifiée numériquement ET visuellement contre l’ancien chemin.',
          },
          {
            en: 'New on mobile (beta): “Try image generation” loads SDXS-512, a distilled 1-step UNet, in an int4 “light” build with a lightened text encoder. ~445 MB all-in for a native 512px image. Judged side-by-side against the heavy build: near-identical.',
            fr: 'Nouveau sur mobile (bêta) : « Essayer la génération d’image » charge SDXS-512, un UNet distillé à 1 étape, en build int4 « light » avec un encodeur de texte allégé. ~445 Mo tout compris pour une image 512px native. Jugé côte à côte contre le build lourd : quasi identique.',
          },
        ],
      },
      {
        title: { en: '“Le Kern”, fully inked', fr: '« Le Kern », encré jusqu’au bout' },
        items: [
          {
            en: 'The display face becomes Fraunces (a printer’s serif: the kern-B mark, titles and splash carry it), a red printer’s rule crowns the app, the caret and text selection turn Kern red, and the welcome screen reads like a type specimen. The last purple remnants and gradients are gone.',
            fr: 'La police de titre devient Fraunces (une serif d’imprimeur : la marque kern-B, les titres et le splash la portent), un filet rouge d’imprimeur coiffe l’app, le curseur de saisie et la sélection passent au rouge Kern, et l’écran d’accueil se lit comme une page de spécimen. Les derniers reliquats violets et dégradés ont disparu.',
          },
          {
            en: 'Mobile decluttered: the BRIK-conversion banner is gone (the mixed model is served automatically), and a single starter suggestion leaves room for the model’s welcome message.',
            fr: 'Mobile désencombré : la bannière de conversion BRIK disparaît (le modèle mixte est servi automatiquement), et une seule suggestion de départ laisse la place au message d’accueil du modèle.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'July 15, 2026', fr: '15 juillet 2026' },
    tagline: {
      en: 'The mobile model gets int8 quality at nearly the int4 size (new “mixed” format), downloads itself in the background while you read the home screen, and greets first-time visitors properly.',
      fr: 'Le modèle mobile gagne la qualité int8 pour presque la taille int4 (nouveau format « mixte »), se télécharge tout seul en arrière-plan pendant que vous lisez l’accueil, et accueille dignement les nouveaux venus.',
    },
    groups: [
      {
        title: { en: 'Mixed quantization: int8 quality, (almost) int4 size', fr: 'Quantification mixte : la qualité int8 pour (presque) la taille int4' },
        items: [
          {
            en: 'A tensor-by-tensor A/B study showed WHERE int4 breaks a small model: full-int4 produces nonsense, but keeping just the attention matrices in int8 restores int8-grade quality. The new “mixed” format stores exactly that: int4 body + int8 attention.',
            fr: 'Une étude A/B tenseur par tenseur a montré OÙ l’int4 casse un petit modèle : le tout-int4 produit du charabia, mais garder les seules matrices d’attention en int8 restaure une qualité digne de l’int8. Le nouveau format « mixte » stocke exactement ça : corps int4 + attention int8.',
          },
          {
            en: 'The mobile model is served in mixed format: 377 MB instead of 508 (full int8). For +18 MB over the old int4 file that degraded it. The diagnostics strip shows “mixed int8+int4” honestly.',
            fr: 'Le modèle mobile est servi au format mixte : 377 Mo au lieu de 508 (int8 plein). Pour +18 Mo par rapport à l’ancien fichier int4 qui le dégradait. Le bandeau de diagnostic affiche honnêtement « mixte int8+int4 ».',
          },
          {
            en: 'The “Mixed” profile is also available in both BRIK converters (recommended for small models: int4 stays for the big ones).',
            fr: 'Le profil « Mixte » est aussi proposé dans les deux convertisseurs BRIK (recommandé pour les petits modèles : l’int4 reste pour les gros).',
          },
        ],
      },
      {
        title: { en: 'The download disappears into the background', fr: 'Le téléchargement s’efface en arrière-plan' },
        items: [
          {
            en: 'On mobile, if the model isn’t (fully) cached yet, its download now starts by itself shortly after you arrive: by the time you tap “Load the model”, most of it is already local. Resumable: a closed tab only re-downloads what’s missing.',
            fr: 'Sur mobile, si le modèle n’est pas (entièrement) en cache, son téléchargement démarre désormais tout seul peu après votre arrivée : au moment de taper « Charger le modèle », l’essentiel est déjà local. Reprise incluse : un onglet fermé ne re-télécharge que ce qui manque.',
          },
          {
            en: 'Visible and polite: a progress line with a Cancel link, nothing starts if your phone’s Data Saver is on, and any real load takes over instantly.',
            fr: 'Visible et poli : une ligne de progression avec « Annuler », rien ne démarre si l’économiseur de données du téléphone est actif, et tout chargement réel reprend la main instantanément.',
          },
          {
            en: 'First visit on mobile: a short welcome screen (“Preparing your AI space…”) covers the kickoff. Tap to skip, never shown again.',
            fr: 'Première visite sur mobile : un court écran d’accueil (« Préparation de votre espace IA… ») couvre le démarrage. Tap pour passer, plus jamais montré ensuite.',
          },
        ],
      },
      {
        title: { en: 'Under the hood', fr: 'Sous le capot' },
        items: [
          {
            en: 'Prompts are no longer re-tokenized from scratch on every message: only the new turn is tokenized (~×90 faster on long histories).',
            fr: 'Le prompt n’est plus re-tokenisé de zéro à chaque message : seul le nouveau tour l’est (~×90 plus rapide sur les longs historiques).',
          },
          {
            en: 'Generated images no longer freeze the page for ~100 ms after rendering (async PNG encoding).',
            fr: 'Les images générées ne gèlent plus la page ~100 ms après le rendu (encodage PNG asynchrone).',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'July 6, 2026', fr: '6 juillet 2026' },
    tagline: {
      en: 'Mobile finally smooth and reliable: ~4× faster conversations (KV cache reused across turns, GPU-side sampling), int8 by default, and a Settings panel.',
      fr: 'Mobile enfin fluide et fiable : conversations ~4× plus rapides (cache KV réutilisé entre les tours, échantillonnage sur GPU), int8 par défaut, et un panneau Réglages.',
    },
    groups: [
      {
        title: { en: 'Faster conversations: especially on mobile', fr: 'Conversations plus rapides : surtout sur mobile' },
        items: [
          {
            en: 'The attention (KV) cache is now reused from one message to the next: only your new message is processed, never the full history again. Previously every turn re-read the entire conversation: response time doubled from the 2nd message on; it is now constant.',
            fr: 'Le cache d’attention (KV) est réutilisé d’un message à l’autre : seul votre nouveau message est analysé, plus jamais tout l’historique. Avant, chaque tour relisait toute la conversation : le temps de réponse doublait dès le 2e message ; il est maintenant constant.',
          },
          {
            en: 'Next-token sampling now runs on the GPU (softcap, repetition penalty and top-K fused into the same pass as the forward computation): ~600 KB read back per token → 512 bytes. Self-tested at load time, with automatic fallback to the CPU path if the device’s GPU fails the test.',
            fr: 'Échantillonnage du prochain token calculé sur le GPU (softcap, pénalité de répétition et top-K dans la même passe que le calcul) : ~600 Ko relus par token → 512 octets. Auto-testé au chargement, avec repli automatique sur le chemin CPU si le GPU de l’appareil échoue au test.',
          },
          {
            en: 'Leaner generation loop: end-of-text detection on the last few tokens only, and the display refreshes ~8×/s (instead of a full re-detokenization and re-render on EVERY token, which choked phones). Only the bubble being typed re-renders.',
            fr: 'Boucle de génération allégée : détection de fin sur les derniers tokens seulement et affichage rafraîchi ~8×/s (au lieu d’une re-détokenisation et d’un re-rendu complets à CHAQUE token, qui asphyxiaient les téléphones). Seule la bulle en cours de frappe se re-rend.',
          },
          {
            en: 'Measured on a phone (Qwen 0.5B): full response in ~10 s instead of 20–38 s, generation at ~5 t/s instead of 2.7.',
            fr: 'Résultat mesuré sur téléphone (Qwen 0.5B) : réponse complète en ~10 s au lieu de 20–38 s, génération à ~5 t/s au lieu de 2,7.',
          },
        ],
      },
      {
        title: { en: 'Mobile quality: int8 by default', fr: 'Qualité mobile : int8 par défaut' },
        items: [
          {
            en: 'Small models (≤ ~1.2B parameters) now load in int8 on mobile instead of int4: int4 severely degraded a 0.5B (nonsensical answers, repetition loops) while it easily fits in int8. int4 stays reserved for large models that would not fit otherwise.',
            fr: 'Les petits modèles (≤ ~1,2 Md de paramètres) se chargent désormais en int8 sur mobile, plus en int4 : l’int4 dégradait fortement un 0.5B (réponses absurdes, répétitions en boucle) alors qu’il tient largement en int8. L’int4 reste réservé aux gros modèles qui ne rentreraient pas.',
          },
          {
            en: 'And the attention cache stays in f32 by default (faster): its int8 variant. Which adds work on every token: is only enabled where its VRAM savings really matter (large models, int4).',
            fr: 'Et le cache d’attention reste en f32 par défaut (plus rapide) : sa version int8. Qui ajoute du travail à chaque token : n’est activée que là où sa VRAM compte vraiment (gros modèles, int4).',
          },
          {
            en: 'New diagnostics strip under every response: actual precision, KV cache format, sampling path and context reuse, so you can see what actually ran, even without a console. And it tells the truth: when the model file is more quantized than the requested precision, it shows e.g. “int8 (source int4)”.',
            fr: 'Nouveau bandeau de diagnostic sous chaque réponse : précision réelle, format du cache KV, chemin d’échantillonnage et réutilisation du contexte. Pour comprendre ce qui a tourné, même sans console. Et il dit la vérité : quand le fichier du modèle est plus quantifié que la précision demandée, il affiche par ex. « int8 (source int4) ».',
          },
          {
            en: 'Persistent storage is now requested from the browser: the cached streamed model should no longer be evicted between sessions on mobile.',
            fr: 'Stockage persistant demandé au navigateur : le modèle streamé mis en cache ne devrait plus être effacé entre deux sessions sur mobile.',
          },
        ],
      },
      {
        title: { en: 'Image pipeline: even leaner', fr: 'Pipeline image : encore plus léger' },
        items: [
          {
            en: 'The text encoder (CLIP) joins the UNet: int8-quantized, GPU-resident, executed in a single submission. No more ~280 round trips and ~500 MB of weights re-uploaded to the GPU for every image.',
            fr: 'L’encodeur de texte (CLIP) rejoint le UNet : quantifié int8, résident sur le GPU, exécuté en une seule soumission. Fini les ~280 allers-retours et les ~500 Mo de poids renvoyés au GPU à chaque image.',
          },
          {
            en: 'The image model now loads without freezing: fp16 weight conversion happens on the GPU (the tab used to lock up for ~10 s on every load).',
            fr: 'Chargement du modèle image sans blocage : la conversion des poids fp16 se fait désormais sur le GPU (l’onglet gelait ~10 s à chaque chargement).',
          },
          {
            en: 'GPU memory is released after each image (the scratch buffer used to hold on to hundreds of MB), and the image pipeline is fully freed (~1 GB) when a text model is loaded.',
            fr: 'Mémoire GPU rendue après chaque image (le tampon de travail conservait des centaines de Mo), et le pipeline image est entièrement libéré (~1 Go) quand on charge un modèle de texte.',
          },
          {
            en: 'Faster 512px decode: the dominant 3×3 convolutions now run as a tiled kernel with shared memory (each pixel read once instead of 9×, each weight once instead of 256×), and group normalization uses 4× more threads. Both self-tested at load with automatic fallback.',
            fr: 'Décodage 512px plus rapide : les convolutions 3×3 dominantes passent en kernel tuilé à mémoire partagée (chaque pixel lu 1× au lieu de 9×, chaque poids 1× au lieu de 256×), et la normalisation de groupe utilise 4× plus de threads. Les deux auto-testés au chargement avec repli automatique.',
          },
        ],
      },
      {
        title: { en: 'Web & tools (MCP): first steps, fully transparent', fr: 'Web & outils (MCP) : premiers pas, en toute transparence' },
        items: [
          {
            en: 'Optional web search (OFF by default): the model draws on Wikipedia excerpts and cites its sources. Only your question is sent: never the conversation. Flagged under every affected response and in the input bar.',
            fr: 'Recherche web optionnelle (OFF par défaut) : le modèle s’appuie sur des extraits Wikipédia et cite ses sources. Seule votre question est envoyée : jamais la conversation. Signalé sous chaque réponse concernée et dans la barre de saisie.',
          },
          {
            en: 'Local calculator (ON by default, no network): arithmetic in your messages is evaluated exactly on-device and the result handed to the model. Small models systematically get arithmetic wrong. The model also knows today’s date.',
            fr: 'Calculatrice locale (ON par défaut, aucun réseau) : les calculs de vos messages sont évalués exactement côté machine et le résultat fourni au modèle. Les petits modèles se trompent systématiquement en arithmétique. Le modèle connaît aussi la date du jour.',
          },
          {
            en: 'Pasted-link reading (OFF by default): paste a URL and the model reads the page (via the r.jina.ai reader. Noted on the option).',
            fr: 'Lecture des liens collés (OFF par défaut) : collez une URL, le modèle lit la page (via le lecteur r.jina.ai. Indiqué sur l’option).',
          },
        ],
      },
      {
        title: { en: 'Settings & fixes', fr: 'Réglages & correctifs' },
        items: [
          {
            en: 'New “Settings” panel in the sidebar: GPU power (Eco / Balanced / Max. Keeps heat in check during image generation) and the Web & tools options above.',
            fr: 'Nouveau panneau « Réglages » dans la barre latérale : puissance GPU (Éco / Équilibré / Max. Régule la chauffe pendant la génération d’images) et les options Web & outils ci-dessus.',
          },
          {
            en: 'Fully bilingual interface: the FR/EN toggle now covers the entire application (panels, errors, loading steps, tooltips…). Including this changelog.',
            fr: 'Interface entièrement bilingue : la bascule FR/EN couvre désormais toute l’application (panneaux, erreurs, étapes de chargement, info-bulles…). Y compris ce changelog.',
          },
          {
            en: 'Snappier streamed model loading: a layer’s weights are fetched in a single request instead of 9–12 (~25 requests instead of ~220 for a whole model).',
            fr: 'Chargement des modèles streamés plus vif : les poids d’une couche sont récupérés en une seule requête au lieu de 9-12 (~25 requêtes au lieu de ~220 pour un modèle entier).',
          },
          {
            en: 'The loading screen is now a real log: opaque background and a list of the actual steps (download, quantization, validation) with their progress.',
            fr: 'L’écran de chargement devient un vrai journal : fond opaque et liste des étapes réelles (téléchargement, quantification, validation) avec leur progression.',
          },
          {
            en: 'Auto-scroll respects your reading: if you scroll up while the AI is writing, you are never yanked back to the bottom. It resumes once you scroll back down.',
            fr: 'Le défilement automatique respecte votre lecture : si vous remontez pendant que l’IA écrit, plus aucun retour forcé en bas. Il reprend quand vous y redescendez.',
          },
          {
            en: 'Fixed: loading a text model on top of image mode did not switch over. Messages were still sent to image generation (and the image pipeline stayed in memory).',
            fr: 'Corrigé : charger un modèle de texte par-dessus le mode image ne basculait pas. Les messages partaient en génération d’image (et le pipeline image restait en mémoire).',
          },
          {
            en: 'Diagnostic switches in the URL (?gputopk=0, ?kvreuse=0) to isolate device-specific issues.',
            fr: 'Interrupteurs de diagnostic dans l’URL (?gputopk=0, ?kvreuse=0) pour isoler un souci propre à un appareil.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'July 2, 2026', fr: '2 juillet 2026' },
    tagline: {
      en: '100% in-browser image generation (SD-Turbo on hand-written WGSL), int8-quantized GPU-resident UNet, thermal throttling, and a new visual identity.',
      fr: 'Génération d’images 100 % navigateur (SD-Turbo en WGSL maison), UNet quantifié int8 résident GPU, régulation thermique, et une nouvelle identité visuelle.',
    },
    groups: [
      {
        title: { en: 'Image generation: Stable Diffusion Turbo, 100% local', fr: 'Génération d’images : Stable Diffusion Turbo, 100 % local' },
        items: [
          {
            en: 'New image mode in the chat: describe an image and it is generated entirely in the browser. CLIP (prompt encoding), UNet (denoising) and the TAESD decoder all run on our own WGSL kernels, with no server involved.',
            fr: 'Nouveau mode image dans le chat : décris une image, elle est générée entièrement dans le navigateur. CLIP (encodage du prompt), UNet (débruitage) et décodeur TAESD tournent sur nos propres kernels WGSL, sans aucun serveur.',
          },
          {
            en: 'Prompt fidelity fixed against the diffusers reference: tokenizer padding (“!”, not <|endoftext|>. With no attention mask, all 77 positions count) and CLIP’s final LayerNorm now applied. Result: images that actually match the request.',
            fr: 'Fidélité au prompt corrigée face à la référence diffusers : padding du tokenizer (« ! », pas <|endoftext|> : sans masque d’attention, les 77 positions comptent) et LayerNorm final du CLIP appliqué. Résultat : des images cohérentes avec la demande.',
          },
          {
            en: 'Per-generation quality selector above the input area: 128px (fast), 256px (recommended) or 512px (SD-Turbo’s native resolution).',
            fr: 'Qualité réglable par génération au-dessus de la zone de saisie : 128px (rapide), 256px (conseillé) ou 512px (résolution native de SD-Turbo).',
          },
          {
            en: 'Lightweight conversations: only a blurred thumbnail + the prompt + the seed are persisted; “click to reveal” regenerates the exact same image (deterministic generation) without ever storing the pixels.',
            fr: 'Conversations légères : seule une vignette floue + le prompt + la graine sont persistés ; « cliquer pour révéler » régénère l’image à l’identique (génération déterministe) sans jamais stocker les pixels.',
          },
          {
            en: 'Weights (UNet + CLIP fp16, TAESD) are cached by the browser on first load → no download on subsequent runs.',
            fr: 'Poids (UNet + CLIP fp16, TAESD) mis en cache navigateur au premier chargement → les fois suivantes, aucun téléchargement.',
          },
        ],
      },
      {
        title: { en: 'Performance & thermals: resident int8 + throttling', fr: 'Performance & thermique : int8 résident + régulation' },
        items: [
          {
            en: 'UNet quantized to int8 (BRIK8) directly on the GPU at load time: ~0.9 GB of VRAM instead of ~3.4 GB in f32, and no more weight re-uploads per image (previously: ~3.4 GB re-transferred per generation). New int8 conv2d kernel with fused dequantization, covered by the self-test.',
            fr: 'UNet quantifié int8 (BRIK8) directement sur le GPU au chargement : ~0,9 Go de VRAM au lieu de ~3,4 Go en f32, et plus aucun ré-envoi de poids à chaque image (avant : ~3,4 Go re-transférés par génération). Nouveau kernel conv2d int8 à déquantification fusionnée, couvert par le self-test.',
          },
          {
            en: 'End-to-end GPU-resident execution: activations stay on the GPU across all blocks (UNet and decoder), with a single CPU readback per denoising step → far fewer round trips, more efficient generation.',
            fr: 'Exécution GPU-résidente de bout en bout : les activations restent sur le GPU entre tous les blocs (UNet et décodeur), une seule lecture CPU par étape de débruitage → beaucoup moins d’allers-retours, génération plus efficace.',
          },
          {
            en: 'Built-in thermal throttling: the pipeline measures the GPU time actually consumed and inserts proportional pauses (~60% target load). Generation smooths out its power draw instead of heating up the machine in one continuous burst.',
            fr: 'Régulation thermique intégrée : le pipeline mesure le temps GPU réellement consommé et intercale des pauses proportionnelles (~60 % de charge cible). La génération lisse sa consommation au lieu de faire chauffer la machine en rafale continue.',
          },
          {
            en: 'Detailed progress during generation (current denoising step + UNet block).',
            fr: 'Progression détaillée pendant la génération (étape de débruitage + bloc UNet en cours).',
          },
        ],
      },
      {
        title: { en: 'New identity : “Le Kern”', fr: 'Nouvelle identité : « Le Kern »' },
        items: [
          {
            en: 'Goodbye purple and gradient logo: enter a paper / ink / printer’s-red identity, a nod to the typographic kerning in brimKERN. Matching “ink” dark mode.',
            fr: 'Exit le violet et le logo dégradé : place à une identité papier / encre / rouge imprimeur, en clin d’œil au crénage typographique de brimKERN. Mode sombre « encre » assorti.',
          },
          {
            en: 'Logo redrawn as flat SVG (a massive B notched by a diagonal kern): crisp at every size, follows the light/dark theme, and replaces 700 KB of PNG.',
            fr: 'Logo redessiné en SVG plat (un B massif entaillé d’un kern diagonal) : net à toutes les tailles, suit le thème clair/sombre, et remplace 700 Ko de PNG.',
          },
          {
            en: 'Favicon and share card (OpenGraph) updated to the new identity.',
            fr: 'Favicon et carte de partage (OpenGraph) mis à jour dans la nouvelle identité.',
          },
        ],
      },
      {
        title: { en: 'Cleanup', fr: 'Nettoyage' },
        items: [
          {
            en: 'Removed the “preview” placeholder image generator, the Llama 2/3 prompt templates unreachable since Llama was pulled, and unused assets: lighter bundle.',
            fr: 'Suppression du générateur d’image « aperçu » (placeholder), des gabarits de prompt Llama 2/3 inaccessibles depuis le retrait de Llama, et des assets inutilisés : bundle plus léger.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'June 25, 2026', fr: '25 juin 2026' },
    tagline: {
      en: 'Gemma 2 fully working, automatic tokenizer matching, conversation resume, prefill performance (tiled matmul), Skills, a richer storage panel and a bilingual FR/EN interface.',
      fr: 'Gemma 2 pleinement fonctionnel, appariement tokenizer auto, reprise de conversation, perf prefill (matmul tilé), Skills, stockage enrichi et interface bilingue FR/EN.',
    },
    groups: [
      {
        title: { en: 'Gemma 2: fully working', fr: 'Gemma 2: pleinement fonctionnel' },
        items: [
          {
            en: 'Coherent generation on Gemma 2 (2B): fixed a numeric overflow in the GELU activation (which produced NaNs) and the double application of the (1+w) RMSNorm. The cause of the garbled text.',
            fr: 'Génération cohérente sur Gemma 2 (2B) : correction d’un débordement numérique de l’activation GELU (qui produisait des NaN), et de la double application de la normalisation RMSNorm (1+w). La cause du texte incohérent.',
          },
          {
            en: 'Automatic tokenizer + architecture matching from the GGUF file: loading a model can no longer mistakenly use another model’s tokenizer (a vocabulary mismatch produced gibberish even though the math was correct).',
            fr: 'Appariement automatique tokenizer + architecture depuis le fichier GGUF : charger un modèle n’utilise plus par erreur le tokenizer d’un autre (un mismatch de vocabulaire donnait du charabia malgré un calcul correct).',
          },
          {
            en: 'Reusable foundation for adding more local model families (next target: Microsoft Phi-3.5-mini).',
            fr: 'Socle réutilisable pour ajouter d’autres familles de modèles locaux (prochaine cible : Microsoft Phi-3.5-mini).',
          },
        ],
      },
      {
        title: { en: 'Model selection & storage', fr: 'Sélection de modèle & stockage' },
        items: [
          {
            en: 'Full resume on open: the last conversation is reloaded and, if the model it used is already cached, it is reloaded automatically (no network) → you land straight back in a ready-to-chat session.',
            fr: 'Reprise complète à l’ouverture : la dernière conversation est rechargée et, si le modèle qu’elle utilisait est déjà en cache, il est rechargé automatiquement (sans réseau) → on retombe directement sur une session prête à discuter.',
          },
          {
            en: 'New wide-format “Browse models” picker with search (name, use case, tag) and a grid: far more readable than the cramped list as the catalog grows.',
            fr: 'Nouveau sélecteur « Parcourir les modèles » en fenêtre large avec recherche (nom, usage, tag) et grille : plus lisible que la liste étriquée à mesure que le catalogue grandit.',
          },
          {
            en: 'Badges on every model: “● cached” (already downloaded locally), “BRIK recommended” (≥ ~1.5B: 2–4× less VRAM + instant reopens), and an indicator on the currently loaded model.',
            fr: 'Badges sur chaque modèle : « ● en cache » (déjà téléchargé localement), « BRIK conseillé » (≥ ~1.5B : ÷2–4 la VRAM + réouvertures instantanées), et indicateur du modèle actuellement chargé.',
          },
          {
            en: 'Storage panel: the active model is highlighted, a “loaded” badge marks the matching BRIK, and a “Delete all” button clears everything (caches + BRIK + history).',
            fr: 'Panneau Stockage : modèle actif mis en évidence, badge « chargé » sur le BRIK correspondant, et bouton « Tout supprimer » (caches + BRIK + historique).',
          },
          {
            en: 'Roadmap: preview of the next architecture to be ported to our kernels (Microsoft Phi-3.5-mini).',
            fr: 'Roadmap : aperçu de la prochaine architecture portée sur nos kernels (Microsoft Phi-3.5-mini).',
          },
        ],
      },
      {
        title: { en: 'Interface: unified model picker', fr: 'Interface : sélecteur de modèle unifié' },
        items: [
          {
            en: 'All model selection now goes through a single fixed-size “Choose a model” window (internal scroll): a Models tab (grid + search + creator/modality per tile) and an Import tab (local file, GGUF URL, .brik stream), with the “Convert to BRIK” checkbox.',
            fr: 'Toute la sélection de modèle passe par une seule fenêtre « Choisir un modèle » à taille fixe (scroll interne) : onglet Modèles (grille + recherche + créateur/modalité par tuile) et onglet Importer (fichier local, URL GGUF, stream .brik), avec la case « Convertir en BRIK ».',
          },
          {
            en: 'Leaner chat header: shortened model name (tooltip on hover), language/theme toggle moved next to the logo, and dev options (precision/VRAM, KV cache, benchmark) folded into an accordion closed by default.',
            fr: 'En-tête de chat allégé : nom du modèle raccourci (info-bulle au survol), bascule langue/thème déplacée près du logo, et options dev (précision/VRAM, cache KV, benchmark) repliées dans un accordéon fermé par défaut.',
          },
          {
            en: 'Multimodal roadmap preview (Microsoft Phi-3.5, Mistral, Stable Diffusion, Qwen2-VL) as “coming soon” cards.',
            fr: 'Aperçu roadmap multimodale (Microsoft Phi-3.5, Mistral, Stable Diffusion, Qwen2-VL) en cartes « bientôt ».',
          },
        ],
      },
      {
        title: { en: 'Performance & conversion', fr: 'Performance & conversion' },
        items: [
          {
            en: 'Tiled q8/q4 matmul for prefill: each invocation computes 4 tokens at once, dequantizing each weight only once → ~4× less weight memory traffic during prompt processing.',
            fr: 'Matmul q8/q4 « tilé » au prefill : chaque invocation calcule 4 tokens d’un coup en déquantifiant chaque poids une seule fois → ~4× moins de trafic mémoire poids sur le traitement du prompt.',
          },
          {
            en: 'Streaming GGUF → BRIK conversion (shard by shard): peak memory ≈ one layer instead of the whole model → large models convert in the browser without exhausting RAM.',
            fr: 'Conversion GGUF → BRIK en flux (shard par shard) : pic mémoire ≈ une couche au lieu du modèle entier → de gros modèles se convertissent dans le navigateur sans saturer la RAM.',
          },
          {
            en: 'Llama temporarily removed from the offered architectures (RoPE incompatibility with weights permuted by llama.cpp → incoherent output); it will return with a suitable RoPE mode. Active architectures: Qwen 2/2.5, Gemma 2, DeepSeek-R1 (Qwen distill).',
            fr: 'Llama temporairement retiré des architectures proposées (incompatibilité RoPE / poids permutés par llama.cpp → sorties incohérentes) ; il reviendra avec un mode RoPE adapté. Architectures actives : Qwen 2/2.5, Gemma 2, DeepSeek-R1 (distill Qwen).',
          },
        ],
      },
      {
        title: { en: 'Skills: reusable instructions', fr: 'Skills : consignes réutilisables' },
        items: [
          {
            en: 'A library of “skills” (personas / system instructions): built-ins + your own skills, persisted locally.',
            fr: 'Bibliothèque de « skills » (personas / instructions système) : intégrés + tes propres skills, persistés localement.',
          },
          {
            en: 'Multi-select (skills combine), import from a GitHub URL, and a popup reachable via a button to the left of the chat bar.',
            fr: 'Multi-sélection (les skills se combinent), import depuis une URL GitHub, et popup accessible via un bouton à gauche de la barre de chat.',
          },
        ],
      },
      {
        title: { en: 'Storage management', fr: 'Gestion du stockage' },
        items: [
          {
            en: '“Storage” panel: see the space taken by streamed models, downloaded GGUFs, converted BRIKs and chat history. With per-item deletion.',
            fr: 'Panneau « Stockage » : voir l’espace pris par les modèles streamés, GGUF téléchargés, BRIK convertis et l’historique. Avec suppression individuelle.',
          },
        ],
      },
      {
        title: { en: 'Mobile & bilingual', fr: 'Mobile & bilingue' },
        items: [
          {
            en: 'Simplified mobile: a single ready-to-use model (streamed Qwen 0.5B BRIK), a download progress bar, and the chat area shows while loading.',
            fr: 'Mobile simplifié : un seul modèle prêt à l’emploi (Qwen 0.5B BRIK streamé), barre de progression de téléchargement, et la zone de chat s’affiche pendant le chargement.',
          },
          {
            en: 'Bilingual interface: French (default) / English, toggle in the header, remembered.',
            fr: 'Interface bilingue : français (défaut) / anglais, bascule dans l’en-tête, mémorisée.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'June 24, 2026', fr: '24 juin 2026' },
    tagline: {
      en: 'Self-contained BRIK: hosted models, embedded tokenizer, lighter files, and optimized mobile loading.',
      fr: 'BRIK autonome : modèles hébergés, tokenizer embarqué, fichiers plus légers, et chargement mobile optimisé.',
    },
    groups: [
      {
        title: { en: 'Self-contained BRIK, hosted & mobile-optimized', fr: 'BRIK autonome, hébergé & optimisé mobile' },
        items: [
          {
            en: 'Tokenizer embedded in the .brik → 100% offline loading, no external fetch and no manual tokenizer selection.',
            fr: 'Tokenizer embarqué dans le .brik → chargement 100 % hors-ligne, sans fetch externe ni choix manuel de tokenizer.',
          },
          {
            en: 'Tied embeddings deduplicated (output = token_embd) → file ~⅓ smaller, with no quality loss.',
            fr: 'Embeddings « tied » dédupliquées (output = token_embd) → fichier ~⅓ plus léger, sans perte de qualité.',
          },
          {
            en: 'Pre-converted Qwen 2.5 0.5B model, hosted and streamed via HTTP Range (low VRAM) → optimized direct loading, on mobile and desktop alike.',
            fr: 'Modèle Qwen 2.5 0.5B pré-converti, hébergé et streamé par HTTP Range (faible VRAM) → chargement direct optimisé, mobile comme desktop.',
          },
          {
            en: 'More reliable GGUF → BRIK conversion: very large tensors are processed in slices so they no longer exceed the GPU buffer limit (which silently corrupted weights).',
            fr: 'Conversion GGUF → BRIK fiabilisée : les très gros tenseurs sont traités par tranches pour ne plus dépasser la limite de buffer GPU (qui corrompait silencieusement les poids).',
          },
          {
            en: 'Adjustable thinking level (off / low / medium / high) for reasoning models; catalog narrowed to fully supported architectures (Qwen, Gemma, DeepSeek).',
            fr: 'Niveau de réflexion réglable (off / low / medium / high) pour les modèles de raisonnement ; catalogue resserré sur les architectures pleinement supportées (Qwen, Gemma, DeepSeek).',
          },
        ],
      },
      {
        title: { en: 'BRIK v2 format: lighter & streamable', fr: 'Format BRIK v2 : plus léger & streamable' },
        items: [
          {
            en: 'Web-native BRIK8 (int8) and BRIK4 (int4) quants: dequantization fused into the GPU matmul (weights kept quantized in VRAM), small download AND fast inference.',
            fr: 'Quants web-natifs BRIK8 (int8) et BRIK4 (int4) : déquantification fusionnée dans le matmul GPU (poids gardés quantifiés en VRAM), petit téléchargement ET inférence rapide.',
          },
          {
            en: 'Single self-contained .brik file (header + manifest + 16-byte-aligned data) replacing .brik.zip: one file to host/load.',
            fr: 'Fichier unique .brik auto-contenu (en-tête + manifeste + données alignées 16 octets) à la place du .brik.zip : un seul fichier à héberger/charger.',
          },
          {
            en: 'HTTP Range streaming: only the header (manifest) is fetched first, then each tensor on demand, cached (Cache API) → instant, offline reloads.',
            fr: 'Chargement par streaming HTTP Range : seul l’en-tête (manifeste) est récupéré d’abord, puis chaque tenseur à la demande, mis en cache (Cache API) → re-chargements instantanés et hors-ligne.',
          },
          {
            en: 'Embeddings stored in int8 (often the largest tensor) → markedly smaller download and VRAM, with near-identical quality.',
            fr: 'Embeddings stockés en int8 (souvent le plus gros tenseur) → téléchargement et VRAM nettement réduits, qualité quasi inchangée.',
          },
        ],
      },
      {
        title: { en: 'Longer context: q8 KV cache', fr: 'Contexte plus long: cache KV q8' },
        items: [
          {
            en: 'Optional int8 attention (K/V) cache: ~4× less cache VRAM → up to ~4× more context at equal VRAM, near-f16 quality.',
            fr: 'Cache attention (K/V) optionnel en int8 : ÷~4 la VRAM du cache → jusqu’à ~4× plus de contexte à VRAM égale, qualité quasi-f16.',
          },
          {
            en: '“KV f32 / KV q8” toggle in the precision setting (dequantization fused into attention, with no f32 expansion).',
            fr: 'Bascule « KV f32 / KV q8 » dans le réglage de précision (déquant fusionnée dans l’attention, sans expansion f32).',
          },
        ],
      },
      {
        title: { en: 'New architectures', fr: 'Nouvelles architectures' },
        items: [
          {
            en: 'Gemma 2 supported by the optimized kernels: attention + logit softcapping, GELU activation, dual “sandwich” norms, (1+w) RMSNorm, embedding scaling, head_dim ≠ d/heads.',
            fr: 'Support de Gemma 2 par les kernels optimisés : softcap d’attention + des logits, activation GELU, doubles normes « sandwich », RMSNorm (1+w), scaling des embeddings, head_dim ≠ d/têtes.',
          },
          {
            en: 'Kernels made parameterizable (attention scale, activation, norms): a reusable foundation for other model families.',
            fr: 'Kernels rendus paramétrables (scale d’attention, activation, normes) : fondation réutilisable pour d’autres familles.',
          },
        ],
      },
      {
        title: { en: 'Loading & caching', fr: 'Chargement & cache' },
        items: [
          {
            en: 'Automatic GGUF → BRIK conversion at load time (optional): done once, then the converted .brik is cached (IndexedDB) for instant opens.',
            fr: 'Conversion automatique GGUF → BRIK au chargement (optionnelle) : faite une seule fois, puis le .brik converti est mis en cache (IndexedDB) pour des ouvertures instantanées.',
          },
          {
            en: 'Dedicated conversion page with converted-model cache management (list / delete).',
            fr: 'Page de conversion dédiée avec gestion du cache des modèles convertis (lister / supprimer).',
          },
          {
            en: 'Weight precision clarified: GGUF in f16/f32, BRIK8/BRIK4 tiers reserved for BRIK models.',
            fr: 'Précision des poids clarifiée : GGUF en f16/f32, tiers BRIK8/BRIK4 réservés aux modèles BRIK.',
          },
        ],
      },
      {
        title: { en: 'Robustness & fixes', fr: 'Robustesse & correctifs' },
        items: [
          {
            en: 'Fixed a GPU dispatch overflow on long prompts (> ~860 tokens) that produced incoherent output: now spread across a 2D grid.',
            fr: 'Correction d’un débordement de dispatch GPU sur les longs prompts (> ~860 tokens) qui produisait une sortie incohérente : désormais réparti sur une grille 2D.',
          },
          {
            en: 'Token counter + context warning in the composer.',
            fr: 'Compteur de tokens + avertissement de contexte dans le composer.',
          },
          {
            en: 'Large pastes collapse to a “snippet” in the input field (the full text is still sent to the model).',
            fr: 'Gros collage replié en « extrait » dans le champ de saisie (le texte complet reste envoyé au modèle).',
          },
          {
            en: 'UI fixes: no more lingering focus ring on click, message bubbles no longer break short words.',
            fr: 'Correctifs d’interface : plus d’anneau de focus résiduel au clic, bulles de message qui ne coupent plus les mots courts.',
          },
        ],
      },
    ],
  },
  {
    date: { en: 'June 23, 2026', fr: '23 juin 2026' },
    tagline: {
      en: 'First release: an LLM inference engine written from scratch, 100% in the browser.',
      fr: "Première version : un moteur d'inférence LLM écrit de zéro, 100 % dans le navigateur.",
    },
    groups: [
      {
        title: { en: 'Custom WebGPU engine', fr: 'Moteur WebGPU custom' },
        items: [
          {
            en: 'Hand-written WGSL compute kernels: vectorized matmul (128-bit vec4), RMSNorm, RoPE, causal GQA attention with KV cache, SwiGLU.',
            fr: "Kernels de calcul WGSL maison : matmul vectorisé (vec4 128-bit), RMSNorm, RoPE, attention causale GQA avec cache KV, SwiGLU.",
          },
          {
            en: 'GGUF parsing directly in JavaScript and weight dequantization on the GPU.',
            fr: "Parsing GGUF directement en JavaScript et déquantification des poids sur le GPU.",
          },
          {
            en: 'GPU-resident decode path: a token’s entire forward pass chained into a single GPU submission.',
            fr: "Chemin de décodage « GPU-resident » : tout le passage avant d'un token enchaîné en une seule soumission GPU.",
          },
          {
            en: 'Kernel self-validation at load time (selfValidate): the model only loads if the math checks out.',
            fr: "Auto-validation des kernels au chargement (selfValidate) : le modèle ne se charge que si les calculs sont corrects.",
          },
        ],
      },
      {
        title: { en: 'Performance', fr: 'Performances' },
        items: [
          {
            en: 'Logit projection cached on the GPU instead of being recomputed for every token.',
            fr: "Projection des logits mise en cache sur le GPU au lieu d'être recalculée à chaque token.",
          },
          {
            en: 'Next-token argmax computed on the GPU (a single integer read back per token instead of ~152k logits).',
            fr: "Argmax du token suivant calculé sur le GPU (un seul entier relu par token au lieu de ~152k logits).",
          },
          {
            en: 'Buffer pool reused across tokens. Overall result: ~2.5× faster decoding.',
            fr: "Pool de buffers réutilisés entre les tokens. Résultat global : décodage ~2,5× plus rapide.",
          },
        ],
      },
      {
        title: { en: 'Weight precision (switchable)', fr: 'Précision des poids (commutable)' },
        items: [
          {
            en: 'f32: full precision (quality reference).',
            fr: "f32 : pleine précision (référence qualité).",
          },
          {
            en: 'f16. Half precision: ~1.25× faster, half the VRAM (GPU-dependent).',
            fr: "f16. Demi-précision : ~1,25× plus rapide, ½ de la VRAM (selon le GPU).",
          },
          {
            en: 'int4 (BRIK “q4web” format): on-the-fly dequantization, ¼ of the VRAM → lets you load larger models in the browser.',
            fr: "int4 (format BRIK « q4web ») : déquantification à la volée, ¼ de la VRAM → permet de charger des modèles plus gros dans le navigateur.",
          },
        ],
      },
      {
        title: { en: 'Models & quantizations', fr: 'Modèles & quantifications' },
        items: [
          {
            en: 'Models: Qwen 2.5 (0.5B, Coder 1.5B), Llama 3.2 1B, DeepSeek-R1 Distill Qwen 1.5B (<think> reasoning).',
            fr: "Modèles : Qwen 2.5 (0.5B, Coder 1.5B), Llama 3.2 1B, DeepSeek-R1 Distill Qwen 1.5B (raisonnement <think>).",
          },
          {
            en: 'GGUF quantizations supported: Q4_0, Q4_K, Q5_0, Q5_K, Q6_K, Q8_0, F16, F32.',
            fr: "Quantifications GGUF lues : Q4_0, Q4_K, Q5_0, Q5_K, Q6_K, Q8_0, F16, F32.",
          },
          {
            en: 'Import any compatible GGUF (local file or Hugging Face URL).',
            fr: "Import de n'importe quel GGUF compatible (fichier local ou URL Hugging Face).",
          },
        ],
      },
      {
        title: { en: 'Interface', fr: 'Interface' },
        items: [
          {
            en: 'Chat with Markdown rendering (bold, italics, lists, headings) plus syntax highlighting and copy on code blocks.',
            fr: "Chat avec rendu Markdown (gras, italique, listes, titres) et coloration + copie des blocs de code.",
          },
          {
            en: 'Persistent conversation history (IndexedDB), independent of the loaded model.',
            fr: "Historique des conversations persistant (IndexedDB), indépendant du modèle chargé.",
          },
          {
            en: 'Built-in benchmark comparing f32 / f16 / int4, plus a precision selector.',
            fr: "Benchmark intégré comparant f32 / f16 / int4, et sélecteur de précision.",
          },
          {
            en: 'Collapsible sidebar, mobile-friendly interface.',
            fr: "Panneau latéral repliable, interface adaptée mobile.",
          },
        ],
      },
      {
        title: { en: 'Privacy', fr: 'Confidentialité' },
        items: [
          {
            en: 'No data ever sent to a server: the model and all computation run entirely on your GPU, offline once the model is downloaded.',
            fr: "Aucune donnée envoyée à un serveur : modèle et calculs s'exécutent entièrement sur votre GPU, hors-ligne après le téléchargement du modèle.",
          },
        ],
      },
    ],
  },
];

// L'ancre d'une version vient de sa date ANGLAISE (« August 18, 2026 » → « august-18-2026 ») :
// stable d'une locale à l'autre — un lien partagé depuis la page française doit ouvrir la bonne
// section en anglais — et stable dans le temps, puisqu'une date publiée ne change plus.
const slugDate = (en: string) => en.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
// Deux versions le même jour (0.2.0 et 0.2.1, le 24 août 2026) donnaient deux fois la même ancre :
// clé React dupliquée dans le sommaire, et un lien vers la seconde qui ouvrait la première. La
// PREMIÈRE de la date (la plus récente, la liste va du plus récent au plus ancien) garde l'ancre
// nue, pour ne casser aucun lien déjà partagé ; les suivantes prennent -2, -3…
const ANCHORS: string[] = (() => {
  const seen = new Map<string, number>();
  return RELEASES.map((r) => {
    const base = slugDate(r.date.en);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
})();

export default function ChangelogClient() {
  const t = useT();
  // Resolve a bilingual data string for the current locale (same semantics as t(en, fr)).
  const tr = (s: L) => t(s.en, s.fr);
  // Le sommaire du latéral : une entrée par version, libellée dans la langue courante.
  const toc = RELEASES.map((r, i) => ({ id: ANCHORS[i], label: tr(r.date) }));

  return (
    <DocsShell toc={toc}>
      <h1
        style={{
          fontFamily: 'var(--font-heading)', fontSize: 38, fontWeight: 800, margin: '20px 0 8px',
          color: 'var(--text-primary)',
          letterSpacing: '-0.5px',
        }}
      >
        Brimkern · Changelog
      </h1>
      <p style={{ color: 'var(--text-secondary)', fontSize: 15, margin: '0 0 36px' }}>
        {t('WebGPU-accelerated LLM inference, 100% in your browser.', 'Inférence LLM accélérée par WebGPU, 100 % dans votre navigateur.')}
      </p>

      {RELEASES.map((r, i) => (
        <section key={i} id={ANCHORS[i]} style={{ marginBottom: 40, scrollMarginTop: 84 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6, flexWrap: 'wrap' }}>
            <span className="status-badge gpu" style={{ fontSize: 13, fontWeight: 700, fontFamily: 'var(--font-mono)' }}>{tr(r.date)}</span>
          </div>
          <p style={{ color: 'var(--text-primary)', fontSize: 15, fontWeight: 500, margin: '0 0 20px' }}>{tr(r.tagline)}</p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {r.groups.map((g) => (
              <div key={g.title.fr} className="card" style={{ padding: 18 }}>
                <h2
                  className="section-title"
                  style={{ fontSize: 12, margin: '0 0 10px', color: 'var(--accent-text)' }}
                >
                  {tr(g.title)}
                </h2>
                <ul style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {g.items.map((it, j) => (
                    <li key={j} style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--text-secondary)' }}>{tr(it)}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ))}
    </DocsShell>
  );
}
