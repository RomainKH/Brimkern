"use client";

// L'extension Chrome (/extension) — page de DOCUMENTATION (DocsShell), même direction artistique que
// /agents. C'est une BÊTA : l'extension n'est pas publiée sur le Chrome Web Store, la page le dit
// en tête, sert le zip du build (public/brimkern-extension-<version>.zip, copié par
// scripts/build-extension.mjs) et n'annonce que ce qui existe et a été mesuré (règle 4 du dépôt). Pas d'allégation
// écologique générique : uniquement des faits précis et les mesures matérielles rejouables
// (scripts/e2e/bench-extension-energy.mjs, ROADMAP § 30).
//
// Les tailles de modèle viennent de packages/extension/src/tier.ts — la même source que le
// consentement affiché par l'extension.

import Link from 'next/link';
import { ArrowRight, Download } from 'lucide-react';
import { useT, useHref, useLocale } from '@/lib/i18n';
import { fmtModelSize } from '@/lib/modelCatalog';
import { TIER_MODELS, LIGHT_MEMORY_GB } from '../../../packages/extension/src/tier';
import manifest from '../../../packages/extension/manifest.json';
import DocsShell, { Code, P } from '../docs/DocsShell';
import s from '../cli/cli.module.css';

function Screen({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className={s.screen}>
      <div className={s.bar}>
        <span><span className={s.barDot} aria-hidden="true" />{title}</span>
      </div>
      {/* tabIndex : sur téléphone le contenu défile horizontalement (axe scrollable-region-focusable). */}
      <div className={s.body} tabIndex={0}>{children}</div>
    </div>
  );
}

// Captures de vraies pages Google (scripts/e2e/extension-shots.mjs, 1280×800) : une par langue,
// la légende ne cite que ce que l'image montre.
function Shot({ src, alt, caption }: { src: string; alt: string; caption: string }) {
  return (
    <figure style={{ margin: '18px 0' }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- PNG statique servi tel quel, sans optimiseur d'images */}
      <img src={src} alt={alt} width={1280} height={800} loading="lazy" decoding="async"
        style={{ display: 'block', width: '100%', height: 'auto', borderRadius: 8, border: '1px solid var(--border-color)' }} />
      <figcaption className={s.caption}>{caption}</figcaption>
    </figure>
  );
}

function H2({ id, n, children }: { id: string; n: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className={s.h2} style={{ scrollMarginTop: 84 }}>
      <span className={s.h2Num} aria-hidden="true">{n}</span>
      {children}
    </h2>
  );
}

const cell = { padding: '8px 12px' } as const;
const ZIP = `/brimkern-extension-${manifest.version}.zip`;

export default function ExtensionClient() {
  const t = useT();
  const href = useHref();
  const { locale } = useLocale();
  const fr = locale === 'fr';
  const light = fmtModelSize(TIER_MODELS.light.bytes, fr);
  const standard = fmtModelSize(TIER_MODELS.standard.bytes, fr);

  const toc = [
    { id: 'what', label: t('What it does', 'Ce qu’elle fait') },
    { id: 'how', label: t('How it works', 'Comment ça marche') },
    { id: 'machine', label: t('Fitted to your machine', 'Adaptée à votre machine') },
    { id: 'measured', label: t('Measured', 'Mesuré') },
    { id: 'privacy', label: t('Privacy and energy', 'Confidentialité et énergie') },
    { id: 'limits', label: t('Limits', 'Limites') },
    { id: 'try', label: t('Install the beta', 'Installer la bêta') },
  ];

  return (
    <DocsShell toc={toc}>
      {/* ── EN-TÊTE ─────────────────────────────────────────────────────────────────────── */}
      <div style={{ marginTop: 12 }}>
        <p className={s.eyebrow}>{t('Chrome, Brave & Chromium extension · beta', 'Extension Chrome, Brave & Chromium · bêta')}</p>
        <h1 className={s.h1}>
          {t('Answers to your web searches, computed on your device', 'Des réponses à vos recherches web, calculées sur votre appareil')}
        </h1>
        <p className={s.lede}>
          {t(
            'Works in Chrome, Brave, Edge, Arc, Vivaldi and any Chromium 116+ browser with WebGPU (plus mobile Chromium browsers that support extensions). It stops asking Google for its AI Overview, answers on your own GPU from the results on the page (Google, DuckDuckGo, Brave Search, Startpage, Ecosia), supports follow-up questions and includes a local page assistant.',
            'Fonctionne dans Chrome, Brave, Edge, Arc, Vivaldi et tout navigateur Chromium 116+ avec WebGPU (ainsi que les navigateurs Chromium mobiles qui acceptent les extensions). Elle cesse de demander l’aperçu IA à Google, répond sur votre propre GPU à partir des résultats affichés (Google, DuckDuckGo, Brave Search, Startpage, Ecosia), gère le suivi de conversation et inclut un assistant local pour vos pages.'
          )}
        </p>
        <p className={s.caption} style={{ marginTop: 0 }}>
          <strong>{t('Status:', 'Statut :')}</strong>{' '}
          {t('beta. Not on the Chrome Web Store yet: ', 'bêta. Pas encore sur le Chrome Web Store : ')}
          <a href="#try" style={{ color: 'var(--text-primary)' }}>{t('install it from this page', 'elle s’installe depuis cette page')}</a>.{''}
        </p>
        <Shot
          src={`/media/extension/extension-google-${fr ? 'fr' : 'en'}-answer.png`}
          alt={t(
            'A Google results page for “why is the sky blue”: above the results, the Brimkern panel shows a two-sentence answer, five numbered sources and the note “Computed on this device in 4.2 s”.',
            'Une page de résultats Google pour « pourquoi le ciel est bleu » : au-dessus des résultats, le panneau Brimkern affiche une réponse d’une phrase, cinq sources numérotées et la mention « Calculée sur cet appareil en 3,9 s ».'
          )}
          caption={t(
            'A real Google results page, 2026-11-19, Chrome on an M-series Mac: the answer, its sources, the time it took.',
            'Une vraie page de résultats Google, le 19/11/2026, Chrome sur un Mac série M : la réponse, ses sources, le temps de calcul.'
          )}
        />
      </div>

      {/* ── CE QU'ELLE FAIT ─────────────────────────────────────────────────────────────── */}
      <H2 id="what" n="01">{t('What it does', 'Ce qu’elle fait')}</H2>
      <div className={s.points}>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('The AI Overview is not requested', 'L’aperçu IA n’est pas demandé')}</p>
          <p className={s.pointText}>{t('On Google, every web search goes out with Google’s own “Web” filter (udm=14), whose results page has no AI Overview (hiding it would not save anything: by the time a page shows, Google has already generated it). The panel also works on DuckDuckGo, Brave Search, Startpage and Ecosia.', 'Sur Google, chaque recherche web part avec le filtre « Web » de Google lui-même (udm=14), dont la page de résultats n’a pas d’aperçu IA (le masquer n’économiserait rien : quand la page s’affiche, Google l’a déjà généré). Le panneau fonctionne aussi sur DuckDuckGo, Brave Search, Startpage et Ecosia.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('An answer only when you ask', 'Une réponse seulement si vous la demandez')}</p>
          <p className={s.pointText}>{t('Until you click, the extension makes no request and does not touch the GPU. Follow-up questions and a local Side Panel (to summarize or query any open tab) share the same on-device model.', 'Tant que vous ne cliquez pas, l’extension ne fait aucune requête et ne touche pas au GPU. Les questions de suivi et le panneau latéral (pour résumer ou questionner l’onglet ouvert) partagent le même modèle local.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('Sources, always', 'Des sources, toujours')}</p>
          <p className={s.pointText}>{t('Each search answer includes clickable [1], [2] inline citations and lists the results it was built from, so you can check it in one click.', 'Chaque réponse de recherche inclut des citations [1], [2] cliquables et liste les résultats dont elle est tirée : on la vérifie en un clic.')}</p>
        </div>
      </div>

      <Shot
        src={`/media/extension/extension-google-${fr ? 'fr' : 'en'}-button.png`}
        alt={t(
          'The same Google results page before the click: the Brimkern panel holds one line of explanation and a button, “Answer on this device”.',
          'La même page de résultats Google avant le clic : le panneau Brimkern contient une ligne d’explication et un bouton, « Répondre sur cet appareil ».'
        )}
        caption={t(
          'Before the click: the “Web” tab, no AI Overview, and a button. Nothing has been computed.',
          'Avant le clic : l’onglet « Web », pas d’aperçu IA, et un bouton. Rien n’a été calculé.'
        )}
      />

      {/* ── COMMENT ÇA MARCHE ───────────────────────────────────────────────────────────── */}
      <H2 id="how" n="02">{t('How it works', 'Comment ça marche')}</H2>
      <P>
        {t(
          'On a search page, the model reads the titles and snippets already shown to you, nothing else. It runs in a hidden page of the extension, so its weights are cached under the extension, not under any website, and it closes itself after ten idle minutes to give the GPU memory back.',
          'Sur une page de recherche, le modèle lit les titres et extraits déjà affichés à l’écran, rien d’autre. Il tourne dans une page cachée de l’extension : ses poids sont mis en cache sous l’extension, pas sous un site web, et elle se ferme d’elle-même après dix minutes d’inactivité pour rendre la mémoire du GPU.'
        )}
      </P>
      <Screen title={t('one search', 'une recherche')}>
        <pre className={s.pre}>
          <span className={s.bold}>google.com/search?q=…</span>{'  '}<span className={s.cyan}>+ udm=14</span>{'\n'}
          <span className={s.dim}>{'   │ '}</span>{t('results page, no AI Overview', 'page de résultats, sans aperçu IA')}{'\n'}
          <span className={s.dim}>{'   ▼'}</span>{'\n'}
          <span className={s.sand}>{t('[ Answer on this device ]', '[ Répondre sur cet appareil ]')}</span>{'  '}<span className={s.dim}>{t('← nothing happens until the click', '← rien ne se passe avant le clic')}</span>{'\n'}
          <span className={s.dim}>{'   │ '}</span>{t('titles + snippets already on the page', 'titres + extraits déjà sur la page')}{'\n'}
          <span className={s.dim}>{'   ▼'}</span>{'\n'}
          <span className={s.boldRed}>Brimkern</span>{t('  (hidden extension page)', '  (page cachée de l’extension)')}{'\n'}
          <span className={s.dim}>{'   │'}</span>{'\n'}
          <span className={s.dim}>{'   ▼'}</span>{'\n'}
          <span className={s.green}>{t('your GPU', 'votre GPU')}</span>{t('  (WebGPU, hand-written WGSL kernels)', '  (WebGPU, kernels WGSL écrits à la main)')}{'\n'}
          <span className={s.dim}>{'   └─▶ '}</span>{t('answer + sources, in the page', 'réponse + sources, dans la page')}
        </pre>
      </Screen>

      {/* ── ADAPTÉE À LA MACHINE ────────────────────────────────────────────────────────── */}
      <H2 id="machine" n="03">{t('Fitted to your machine', 'Adaptée à votre machine')}</H2>
      <P>
        {t(
          'The model is chosen once, at the first download, from what the browser says about the device and the connection. A model already on disk is always reused: no second download because the Wi-Fi got better.',
          'Le modèle est choisi une fois, au premier téléchargement, d’après ce que le navigateur dit de l’appareil et de la connexion. Un modèle déjà sur le disque est toujours réutilisé : pas de second téléchargement parce que le Wi-Fi s’est amélioré.'
        )}
      </P>
      <div style={{ overflowX: 'auto', margin: '14px 0' }} tabIndex={0} role="region" aria-label={t('Model by device', 'Modèle selon l’appareil')}>
        <table style={{ width: '100%', fontSize: 13.5, borderCollapse: 'collapse', textAlign: 'left' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
              <th style={cell}>{t('When', 'Quand')}</th>
              <th style={cell}>{t('Model', 'Modèle')}</th>
              <th style={cell}>{t('Download', 'Téléchargement')}</th>
            </tr>
          </thead>
          <tbody>
            <tr style={{ borderBottom: '1px solid var(--border-color)' }}>
              <td style={cell}>{t(`Data saver on, connection under 1.5 Mbit/s, or ${LIGHT_MEMORY_GB} GB of memory or less`, `Économiseur de données, connexion sous 1,5 Mbit/s, ou ${LIGHT_MEMORY_GB} Go de mémoire ou moins`)}</td>
              <td style={{ ...cell, fontFamily: 'var(--font-mono)' }}>{TIER_MODELS.light.label}</td>
              <td style={cell}>{light}</td>
            </tr>
            <tr style={{ borderBottom: '1px solid var(--border-color)' }}>
              <td style={cell}>{t('Otherwise', 'Sinon')}</td>
              <td style={{ ...cell, fontFamily: 'var(--font-mono)' }}>{TIER_MODELS.standard.label}</td>
              <td style={cell}>{standard}</td>
            </tr>
            <tr>
              <td style={cell}>{t('No WebGPU, or a software-only adapter', 'Pas de WebGPU, ou un adaptateur purement logiciel')}</td>
              <td style={cell} colSpan={2}>{t('No answer, and the panel says why: on the processor it would be very slow.', 'Pas de réponse, et le panneau dit pourquoi : sur le processeur, ce serait très lent.')}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <P>
        {t(
          'The first download is never silent: the panel shows the recommended model, its exact size and where it comes from (Hugging Face), lets you pick either model right away (304 MB for a quick download or 1.28 GB for higher accuracy), and waits for your click. You can also switch models anytime in Options.',
          'Le premier téléchargement n’est jamais silencieux : le panneau affiche le modèle recommandé, sa taille exacte et sa provenance (Hugging Face), permet de choisir l’un ou l’autre modèle dès le premier clic (304 Mo pour télécharger vite ou 1,28 Go pour plus de précision), et attend votre accord. Vous pouvez aussi changer de modèle à tout moment dans les options.'
        )}
      </P>

      {/* ── MESURÉ ──────────────────────────────────────────────────────────────────────── */}
      <H2 id="measured" n="04">{t('Measured', 'Mesuré')}</H2>
      <div className={s.points}>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('44 right answers in 48, none wrong', '44 réponses justes sur 48, aucune fausse')}</p>
          <p className={s.pointText}>{t(`${TIER_MODELS.standard.label}, on 24 real Google results pages (14 in French, 10 in English), each answered twice. The other 4 were partly right: vague, or a detail off.`, `${TIER_MODELS.standard.label}, sur 24 vraies pages de résultats Google (14 en français, 10 en anglais), chacune deux fois. Les 4 autres étaient en partie justes : vagues, ou un détail inexact.`)}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('7.4 to 16.5 mWh per answer', '7,4 à 16,5 mWh par réponse')}</p>
          <p className={s.pointText}>{t(`Net SoC energy above idle on an Apple M4: 7.4 mWh (10.1 mWh gross, 2.8 s) with ${TIER_MODELS.light.label}, 16.5 mWh (18.6 mWh gross, 4.6 s) with ${TIER_MODELS.standard.label} — about 60 to 135 answers per watt-hour, and 0 GPU compute when you do not click.`, `Surcoût net du SoC au-dessus du repos sur Apple M4 : 7,4 mWh (10,1 mWh bruts, 2,8 s) avec ${TIER_MODELS.light.label}, 16,5 mWh (18,6 mWh bruts, 4,6 s) avec ${TIER_MODELS.standard.label} — soit environ 60 à 135 réponses par wattheure, et 0 calcul GPU sans clic.`)}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('After a browser restart: 10 to 22 s', 'Après un redémarrage du navigateur : 10 à 22 s')}</p>
          <p className={s.pointText}>{t(`The first answer of a session moves the cached weights from disk to the GPU (~10 s on ${TIER_MODELS.light.label}, 13 to 22 s on ${TIER_MODELS.standard.label}).`, `La première réponse d’une session fait passer les poids en cache du disque au GPU (~10 s sur ${TIER_MODELS.light.label}, 13 à 22 s sur ${TIER_MODELS.standard.label}).`)}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('Warm GPU: 2.8 to 5.9 s', 'GPU chaud : 2,8 à 5,9 s')}</p>
          <p className={s.pointText}>{t(`Per answer once loaded (${TIER_MODELS.light.label}: ~2.8 s; ${TIER_MODELS.standard.label}: 4.6 to 5.9 s). First-use download time depends on your connection (${light} or ${standard}).`, `Par réponse une fois le modèle chargé (${TIER_MODELS.light.label} : ~2,8 s ; ${TIER_MODELS.standard.label} : 4,6 à 5,9 s). Au tout premier usage, la durée dépend de votre connexion (${light} ou ${standard}).`)}</p>
        </div>
      </div>
      <p className={s.caption}>
        {t(
          'Quality & times measured on 2026-11-15 in Chrome (scripts/e2e/serp-quality.mjs, scripts/e2e/extension-google.mjs). Energy measured on 2026-12-02 on an Apple M4 in Chrome across 6 alternating idle/answer pairs per tier via macOS IOReport hardware counters (scripts/e2e/bench-extension-energy.mjs; covers CPU, GPU and DRAM on the SoC, excluding screen backlight and charger losses).',
          'Qualité et temps mesurés le 15/11/2026 dans Chrome (scripts/e2e/serp-quality.mjs, scripts/e2e/extension-google.mjs). Énergie mesurée le 02/12/2026 sur Apple M4 dans Chrome sur 6 paires alternées repos/réponse par modèle via les compteurs matériels macOS IOReport (scripts/e2e/bench-extension-energy.mjs ; couvre CPU, GPU et DRAM du SoC, hors rétroéclairage d’écran et pertes du chargeur).'
        )}
      </p>

      {/* ── CONFIDENTIALITÉ ET ÉNERGIE ──────────────────────────────────────────────────── */}
      <H2 id="privacy" n="05">{t('Privacy and energy', 'Confidentialité et énergie')}</H2>
      <P>
        {t(
          'The answer is built from what is already on your screen: the extension sends no extra request, except the one-time model download from Hugging Face. Your chosen search engine still receives your search; that is what a web search is.',
          'La réponse est construite à partir de ce qui est déjà à l’écran : l’extension n’envoie aucune requête de plus, hormis le téléchargement unique du modèle depuis Hugging Face. Votre moteur de recherche reçoit toujours votre requête ; c’est ce qu’est une recherche web.'
        )}
      </P>
      {/* Cette liste sert de POLITIQUE DE CONFIDENTIALITÉ de la fiche Chrome Web Store
          (brimkern.com/extension#privacy) : elle doit rester conforme aux déclarations de
          packages/extension/README.md, onglet « Privacy practices ». */}
      <div className={s.points}>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('What it reads', 'Ce qu’elle lit')}</p>
          <p className={s.pointText}>{t('On Google, DuckDuckGo, Brave Search, Startpage and Ecosia results pages: your search and the titles, addresses and snippets of the results. On other pages: nothing unless you open the Side Panel or choose “Ask Brimkern (local)” in the right-click menu to read the active tab.', 'Sur les pages de résultats Google, DuckDuckGo, Brave Search, Startpage et Ecosia : votre recherche et les titres, adresses et extraits des résultats. Sur les autres sites : rien tant que vous n’ouvrez pas le panneau latéral ou le menu clic droit « Demander à Brimkern (local) » sur l’onglet actif.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('Where it is processed', 'Où c’est traité')}</p>
          <p className={s.pointText}>{t('On your device, by the model running on your GPU. It never leaves the browser.', 'Sur votre appareil, par le modèle qui tourne sur votre GPU. Rien ne quitte le navigateur.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('What it stores', 'Ce qu’elle conserve')}</p>
          <p className={s.pointText}>{t('The model weights in the browser cache (so they are not downloaded twice) and your extension toggles in local storage. No search history, no saved answers, no account.', 'Les poids du modèle dans le cache du navigateur (pour ne pas les retélécharger) et vos préférences d’options en stockage local. Aucun historique de recherche, aucune réponse enregistrée, aucun compte.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('What it sends', 'Ce qu’elle envoie')}</p>
          <p className={s.pointText}>{t('Nothing to Brimkern: no analytics, no tracking. One request type only: the model download from Hugging Face, after you agree to it, which like any download reveals your IP address to Hugging Face.', 'Rien à Brimkern : ni mesure d’audience, ni pistage. Un seul type de requête : le téléchargement du modèle depuis Hugging Face, après votre accord, qui comme tout téléchargement révèle votre adresse IP à Hugging Face.')}</p>
        </div>
      </div>
      <p className={s.caption}>
        {t('Questions about this policy: ', 'Questions sur cette politique : ')}
        <a href="https://github.com/RomainKH/Brimkern/issues" style={{ color: 'var(--text-primary)' }}>github.com/RomainKH/Brimkern/issues</a>
      </p>
      <P>
        {t(
          'On energy, three measured facts. Google’s AI Overview is not requested (udm=14), nothing is computed on your machine unless you click (0.00 J on the GPU across idle searches), and when you do click, one warm local answer on an Apple M4 draws 7.4 mWh net above idle with Qwen3 0.6B (26.7 J over 2.8 s) or 16.5 mWh net with Qwen3.5 2B (59.3 J over 4.6 s) on the SoC — roughly 6 seconds of a 10 W LED bulb.',
          'Sur l’énergie, trois faits mesurés. L’aperçu IA de Google n’est pas demandé (udm=14), rien n’est calculé sur votre machine sans clic (0,00 J GPU sur une recherche au repos), et lorsque vous cliquez, une réponse locale à chaud sur Apple M4 consomme 7,4 mWh nets au-dessus du repos avec Qwen3 0.6B (26,7 J sur 2,8 s) ou 16,5 mWh nets avec Qwen3.5 2B (59,3 J sur 4,6 s) sur le SoC — soit l’équivalent d’une ampoule LED de 10 W allumée pendant 6 secondes.'
        )}
      </P>

      {/* ── LIMITES ─────────────────────────────────────────────────────────────────────── */}
      <H2 id="limits" n="06">{t('Limits', 'Limites')}</H2>
      <div className={s.points}>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('A small model can be wrong', 'Un petit modèle peut se tromper')}</p>
          <p className={s.pointText}>{t(`On our benchmark, ${TIER_MODELS.standard.label} gave no wrong answer, but some stay vague (the products to use where steps were asked). The light model got 2 answers in 48 wrong. The panel says so under every answer, next to the sources.`, `Sur notre banc, ${TIER_MODELS.standard.label} n’a donné aucune réponse fausse, mais certaines restent vagues (les produits à utiliser quand on demandait les étapes). Le modèle léger s’est trompé 2 fois sur 48. Le panneau le rappelle sous chaque réponse, à côté des sources.`)}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('Chromium browsers & mobile', 'Navigateurs Chromium & mobile')}</p>
          <p className={s.pointText}>{t('Runs on Chrome, Brave, Edge, Arc, Vivaldi, Opera and any Chromium 116+ browser with WebGPU, across Google, DuckDuckGo, Brave Search, Startpage and Ecosia. The card layout adapts to mobile screens (Android Chromium browsers with extension support such as Kiwi or Mises); standard Chrome on Android/iOS does not load extensions.', 'Fonctionne sur Chrome, Brave, Edge, Arc, Vivaldi, Opera et tout navigateur Chromium 116+ avec WebGPU, sur Google, DuckDuckGo, Brave Search, Startpage et Ecosia. L’interface s’adapte aux écrans mobiles (navigateurs Chromium Android compatibles extensions comme Kiwi ou Mises) ; Chrome standard sur Android/iOS ne charge pas d’extensions.')}</p>
        </div>
        <div className={s.point}>
          <p className={s.pointTitle}>{t('The “Web” results page', 'La page de résultats « Web »')}</p>
          <p className={s.pointText}>{t('Without the AI Overview also comes without the rich panels of the “All” tab (images, maps, knowledge panel). The other tabs stay one click away.', 'Sans aperçu IA, c’est aussi sans les encarts riches de l’onglet « Tous » (images, cartes, fiche de connaissance). Les autres onglets restent à un clic.')}</p>
        </div>
      </div>

      {/* ── ESSAYER ─────────────────────────────────────────────────────────────────────── */}
      <H2 id="try" n="07">{t('Install the beta', 'Installer la bêta')}</H2>
      <P>
        {t(
          'Until the Chrome Web Store release, the extension is installed by hand in Chrome, Brave, Edge, Arc, Vivaldi or any Chromium 116+ browser (including Android Chromium browsers that support unpacked extensions). It takes a minute.',
          'En attendant la sortie sur le Chrome Web Store, l’extension s’installe à la main dans Chrome, Brave, Edge, Arc, Vivaldi ou tout navigateur Chromium 116+ (y compris les navigateurs Chromium Android acceptant les extensions non empaquetées). Cela prend une minute.'
        )}
      </P>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', margin: '4px 0 14px' }}>
        <a href={ZIP} download className="btn btn-primary" style={{ textDecoration: 'none', fontSize: 13.5, padding: '8px 16px' }}>
          <Download size={14} aria-hidden="true" /> {t(`Download the beta (v${manifest.version}, .zip)`, `Télécharger la bêta (v${manifest.version}, .zip)`)}
        </a>
      </div>
      <ol style={{ margin: '0 0 14px', paddingLeft: 22, lineHeight: 1.7, fontSize: 14.5 }}>
        <li>{t('Unzip the file, and put the folder somewhere it can stay: the browser loads the extension from it at every start.', 'Décompressez le fichier, et rangez le dossier là où il pourra rester : le navigateur charge l’extension depuis ce dossier à chaque démarrage.')}</li>
        <li>{t('Open chrome://extensions (or brave://extensions, edge://extensions) and turn on “Developer mode” (top right).', 'Ouvrez chrome://extensions (ou brave://extensions, edge://extensions) et activez le « Mode développeur » (en haut à droite).')}</li>
        <li>{t('Click “Load unpacked” and select the unzipped folder.', 'Cliquez sur « Charger l’extension non empaquetée » et sélectionnez le dossier décompressé.')}</li>
        <li>{t('Search on Google, DuckDuckGo, Brave Search, Startpage or Ecosia: the panel appears above the results.', 'Faites une recherche sur Google, DuckDuckGo, Brave Search, Startpage ou Ecosia : le panneau apparaît au-dessus des résultats.')}</li>
      </ol>
      <P>
        {t(
          'A beta installed this way does not update itself: for a new version, download it again, replace the folder and press the reload arrow in chrome://extensions. To remove it, click “Remove” there.',
          'Une bêta installée ainsi ne se met pas à jour seule : pour une nouvelle version, téléchargez-la de nouveau, remplacez le dossier et cliquez sur la flèche de rechargement dans chrome://extensions. Pour la retirer, cliquez sur « Supprimer » au même endroit.'
        )}
      </P>
      <P>{t('The zip is the output of the public build. To build it yourself:', 'Le zip est la sortie du build public. Pour le construire vous-même :')}</P>
      <Code lang="sh">{'git clone https://github.com/RomainKH/Brimkern && cd Brimkern\nnpm install\nnpm run build:extension'}</Code>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8 }}>
        <Link href={href('/docs/models')} className="btn btn-secondary" style={{ textDecoration: 'none', fontSize: 13.5, padding: '8px 16px' }}>
          {t('The engine and its models', 'Le moteur et ses modèles')} <ArrowRight size={14} />
        </Link>
      </div>
    </DocsShell>
  );
}
