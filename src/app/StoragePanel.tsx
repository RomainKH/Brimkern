"use client";

// Storage management modal: shows how much space each persistence bucket uses (every Cache API
// bucket incl. transformers.js's tokenizer cache, converted BRIK packages, chat history), the
// accurate Brimkern total, and the browser's (approximate) overall estimate — with a way to clear
// each. Opened from the sidebar.

import { useState, useEffect, useCallback } from 'react';
import { X, Trash2, HardDrive, Database, Package, MessageSquare, ChevronDown, ShieldCheck, Shield } from 'lucide-react';
import BrandMark from './BrandMark';
import { listBrik, deleteBrik, type BrikCacheMeta } from '@/lib/brikCache';
import { clearAllConversations } from '@/lib/chatStore';
import { allCaches, cacheEntries, clearCache, deleteCacheEntriesFor, groupCacheEntries, historyUsage, storageEstimate, isStoragePersisted, requestPersistentStorage, BRIK_RANGE_CACHE, GGUF_CACHE, type NamedUsage, type Usage, type CacheEntry } from '@/lib/storage';
import { useT, useLocale } from '@/lib/i18n';
import ConfirmDialog from './ConfirmDialog';
import { getEvictDays, setEvictDays, getLastEvictReport, evictStaleModels, getUsageMap, modelKey } from '@/lib/modelUsage';

// Nombre au format de la PAGE (« 20,4 Go » sur /fr), pas du navigateur : « 20.4 Go » sortait en français.
const fmtBytes = (n: number, u: string[], loc: string): string => {
  if (!n) return `0 ${u[0]}`;
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(n) / Math.log(k)), u.length - 1);
  return `${(n / Math.pow(k, i)).toLocaleString(loc, { maximumFractionDigits: 1 })} ${u[i]}`;
};

const tierLabel = (t: string) => (t === 'q4' ? 'int4' : t === 'q8' ? 'int8' : t === 'f16' ? 'f16' : t);

export default function StoragePanel({ onClose, onHistoryCleared, onCacheChanged }: { onClose: () => void; onHistoryCleared?: () => void; onCacheChanged?: () => void }) {
  const t = useT();
  const { locale } = useLocale();
  const fmt = (n: number) => fmtBytes(n, locale === 'fr' ? ['o', 'Ko', 'Mo', 'Go'] : ['B', 'KB', 'MB', 'GB'], locale === 'fr' ? 'fr-FR' : 'en-US');
  const [loading, setLoading] = useState(true);
  const [estimate, setEstimate] = useState<{ usage: number; quota: number } | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [cacheList, setCacheList] = useState<NamedUsage[]>([]);
  const [packages, setPackages] = useState<BrikCacheMeta[]>([]);
  const [history, setHistory] = useState<Usage>({ count: 0, bytes: 0 });
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null); // which cache bucket is expanded
  // Quelle confirmation est ouverte (null = aucune). Un état, pas deux booléens : les deux dialogues
  // sont mutuellement exclusifs et un seul peut être monté à la fois.
  const [confirming, setConfirming] = useState<'history' | 'all' | 'weights' | null>(null);
  const [entries, setEntries] = useState<Record<string, CacheEntry[]>>({}); // lazily-loaded per-bucket detail
  // Politique d'éviction des POIDS inutilisés + bilan de la dernière purge (lus au montage : ce sont
  // des valeurs localStorage, pas un état serveur).
  const [evictDays, setDays] = useState<number>(30);
  const [evictReport, setEvictReport] = useState<ReturnType<typeof getLastEvictReport>>(null);
  const [usage, setUsage] = useState<Record<string, number>>({});
  // Lecture des valeurs localStorage APRÈS le premier paint : trois setState synchrones dans un effet
  // déclenchent une cascade de rendus (règle react-hooks/set-state-in-effect). Un microtask suffit,
  // et l'état initial (30 j) est le défaut réel — aucun scintillement visible.
  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      setDays(getEvictDays());
      setEvictReport(getLastEvictReport());
      setUsage(getUsageMap());
    });
    return () => { active = false; };
  }, []);

  const toggleExpand = async (name: string) => {
    if (expanded === name) { setExpanded(null); return; }
    setExpanded(name);
    if (!entries[name]) { const e = await cacheEntries(name); setEntries((prev) => ({ ...prev, [name]: e })); }
  };

  // No setState here — callers apply it in a promise callback (effect) or after await (handler), to
  // satisfy the "no synchronous setState in an effect" rule.
  // Dépendance sur `locale`, pas sur `t` : useT() rend une nouvelle fonction à chaque rendu, ce qui
  // relancerait l'effet (et le recensement des caches) en boucle.
  const fetchAll = useCallback(() => Promise.all([
    storageEstimate(),
    allCaches(t),
    listBrik().catch(() => [] as BrikCacheMeta[]),
    historyUsage(),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ]), [locale]);

  useEffect(() => {
    let active = true;
    fetchAll()
      .then((r) => { if (!active) return; setEstimate(r[0]); setCacheList(r[1]); setPackages(r[2]); setHistory(r[3]); setLoading(false); })
      .catch(() => { if (active) setLoading(false); });
    // État de persistance : si le navigateur ne l'a pas encore accordée, on la demande UNE fois en
    // silence (aucun dialogue — Chrome tranche seul selon l'engagement). Le résultat n'est
    // qu'affiché : il n'y a rien à cliquer, cf. requestPersistentStorage.
    isStoragePersisted()
      .then((p) => (p ? p : requestPersistentStorage()))
      .then((p) => { if (active) setPersisted(p); })
      .catch(() => { /* ignore */ });
    return () => { active = false; };
  }, [fetchAll]);

  const refresh = async () => {
    const r = await fetchAll();
    setEstimate(r[0]); setCacheList(r[1]); setPackages(r[2]); setHistory(r[3]); setLoading(false);
    setEntries({}); setExpanded(null); // detail is stale after a delete
  };

  // ⚠️ `navigator.storage.estimate()` ne suit PAS une suppression dans la seconde : nos buckets sont
  // vidés tout de suite (mesuré : 17 plages → 0 à +2 s) mais l'estimation, elle, retombe avec du
  // retard — parfois vers 10 s, parfois pas du tout tant que le navigateur garde son propre cache
  // HTTP pour l'origine. Comme la jauge n'était relue qu'UNE fois, juste après l'action, elle restait
  // figée sur l'ancienne valeur : « Tout supprimer » laissait une barre pleine (signalé par Romain).
  // On re-sonde donc, ce qui rattrape le cas « retard pur ». Le cas « le navigateur compte autre
  // chose », lui, ne peut pas être rattrapé par une sonde — il est EXPLIQUÉ sous la jauge.
  // Les minuteries sont annulées au démontage du panneau.
  // Un COMPTEUR plutôt qu'un ref de minuteries : les actions sont déclenchées depuis le rendu (les
  // boutons de suppression sont fabriqués par une fonction, `clearBtn`), et toucher un ref depuis
  // cette chaîne est refusé par react-hooks/refs — à raison, le linter ne peut pas prouver que le
  // callback ne s'exécutera pas pendant le rendu. Ici l'effet possède ses minuteries et les annule
  // lui-même, au démontage comme à l'action suivante.
  const [settleTick, setSettleTick] = useState(0);
  useEffect(() => {
    if (settleTick === 0) return;
    const ids = [2000, 5000, 10000].map((delay) =>
      window.setTimeout(() => { storageEstimate().then((e) => setEstimate(e)).catch(() => { /* stockage indisponible */ }); }, delay));
    return () => ids.forEach((id) => clearTimeout(id));
  }, [settleTick]);

  const run = async (id: string, fn: () => Promise<void>) => { setBusy(id); try { await fn(); } catch { /* ignore */ } await refresh(); setSettleTick((n) => n + 1); onCacheChanged?.(); setBusy(null); };
  const delCache = (name: string) => run(`c:${name}`, () => clearCache(name));
  const delPackage = (key: string) => run(key, () => deleteBrik(key));
  // Les deux actions destructrices passent par un dialogue du produit (cf. ./ConfirmDialog.tsx) au
  // lieu de `confirm()`. On ne garde donc ici que L'ACTION ; le texte, lui, vit dans le rendu, où il
  // peut enfin être structuré (titre / ce qui part / la nuance) plutôt qu'empilé dans une ligne.
  const doClearHistory = () => run('history', async () => { await clearAllConversations(); onHistoryCleared?.(); });
  // Les POIDS seulement (les deux buckets que purge l'éviction) : conversations, .brik convertis et
  // tokenizers restent. C'est l'action que « Nettoyer maintenant » laissait attendre quand tous les
  // modèles avaient servi dans le délai — la barre ne bougeait pas et rien ne disait pourquoi.
  const doClearWeights = () => run('weights', async () => {
    await Promise.all([BRIK_RANGE_CACHE, GGUF_CACHE].map((n) => clearCache(n)));
    setEvictReport(null);
  });
  const doClearAll = () => run('all', async () => {
    await Promise.all(cacheList.map((c) => clearCache(c.name)));
    await Promise.all(packages.map((p) => deleteBrik(p.key)));
    await clearAllConversations();
    onHistoryCleared?.();
  });

  const packagesBytes = packages.reduce((a, p) => a + p.byteLength, 0);
  const weightsBytes = cacheList.filter((c) => c.name === BRIK_RANGE_CACHE || c.name === GGUF_CACHE).reduce((a, c) => a + c.bytes, 0);
  const cachesBytes = cacheList.reduce((a, c) => a + c.bytes, 0);
  const brikkernTotal = cachesBytes + packagesBytes + history.bytes;

  const clearBtn = (id: string, onClick: () => void, disabled: boolean) => (
    <button className="btn btn-danger" style={{ fontSize: 11, padding: '5px 9px' }} onClick={onClick} disabled={disabled || busy !== null} title={t('Clear', 'Vider')}>
      {busy === id ? <BrandMark size={13} busy /> : <Trash2 size={13} />}
    </button>
  );

  const usageRow = (key: string, icon: React.ReactNode, title: string, sub: string, bytes: number, action: React.ReactNode) => (
    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: '1px solid var(--border-color)' }}>
      <div style={{ color: 'var(--accent)', flexShrink: 0, display: 'flex' }}>{icon}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{sub}</div>
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', flexShrink: 0 }}>{fmt(bytes)}</div>
      <div style={{ flexShrink: 0 }}>{action}</div>
    </div>
  );

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      {/* `role="dialog"` + `aria-modal` : ce panneau EST une fenêtre modale (fond assombri, clic hors
          cadre pour fermer) mais il ne le DISAIT pas — un lecteur d'écran l'annonçait comme du contenu
          de page ordinaire, et axe-core relevait 11 violations `region` (« du contenu hors de tout
          repère »), parce que rien ici n'est dans un landmark. Le rôle règle les deux d'un coup.
          Trouvé le 2026-08-14 : le panneau n'avait jamais été audité, il faut l'ouvrir pour le voir.
          `aria-modal` n'est porté QUE quand aucune confirmation n'est ouverte : deux modales
          imbriquées ne peuvent pas être « la » modale en même temps, et c'est la confirmation qui
          capte quand elle est là. */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="card"
        role="dialog"
        aria-modal={confirming ? undefined : 'true'}
        aria-labelledby="storage-titre"
        style={{ width: '100%', maxWidth: 540, maxHeight: '85vh', overflowY: 'auto', padding: 22 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <HardDrive size={20} style={{ color: 'var(--accent)' }} aria-hidden />
          <h2 id="storage-titre" style={{ margin: 0, fontFamily: 'var(--font-heading)', fontSize: 20, flex: 1 }}>{t('Storage', 'Stockage')}</h2>
          <button onClick={onClose} className="circle-btn" style={{ width: 30, height: 30 }} title={t('Close', 'Fermer')}><X size={16} /></button>
        </div>

        {/* Total Brimkern (somme des rows) + jauge contre le VRAI quota du navigateur
            (navigator.storage.estimate). C'est le navigateur qui fixe ce plafond, pas l'app — on ne
            peut pas le relever depuis le code ; persist() (« Garder sur l'appareil ») évite juste
            l'éviction. On alerte quand on approche du quota (un gros modèle n'y rentrera pas).

            LA BARRE EST EN DEUX SEGMENTS, et c'est le correctif du signalement « j'ai tout supprimé
            et la barre reste pleine à 2,3 Go / 2 Go ». Elle était tirée du SEUL `estimate.usage` :
            le total que le navigateur compte pour l'origine, cache HTTP compris. Elle contredisait
            donc le chiffre écrit juste au-dessus (« Données Brimkern », qui tombait bien à 0) — une
            jauge et un total qui ne mesurent pas la même chose dans le même bloc. Deux segments :
            NOTRE part, et ce que le navigateur compte en plus et que personne ne peut purger depuis
            une page. Tout supprimer vide maintenant la part accentuée, visiblement, et ce qui reste
            est étiqueté comme n'étant pas à nous. */}
        {(() => {
          const quota = estimate?.quota ?? 0;
          const usage = estimate?.usage ?? brikkernTotal;
          // `usage` vient du navigateur, `brikkernTotal` de notre propre somme : les deux peuvent se
          // croiser (estimation arrondie, retard après suppression). On borne pour que les segments
          // restent cohérents plutôt que d'afficher une part « à nous » plus grande que le total.
          const nous = Math.max(0, Math.min(brikkernTotal, usage));
          const autres = Math.max(0, usage - nous);
          const pctNous = quota > 0 ? Math.min(100, Math.max(nous > 0 ? 2 : 0, (nous / quota) * 100)) : 0;
          const pctAutres = quota > 0 ? Math.min(100 - pctNous, (autres / quota) * 100) : 0;
          const near = quota > 0 && usage / quota > 0.85;
          return (
            <>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 600 }}>{t('Brimkern data (local)', 'Données Brimkern (local)')}</span>
                <span style={{ fontSize: 20, fontWeight: 800, fontFamily: 'var(--font-mono)', color: 'var(--accent)' }}>{loading ? '…' : fmt(brikkernTotal)}</span>
              </div>
              {quota > 0 && (
                <>
                  <div style={{ display: 'flex', height: 6, borderRadius: 999, background: 'var(--bg-card-hover, rgba(127,127,127,0.15))', overflow: 'hidden', margin: '6px 0 4px' }}>
                    <div style={{ width: `${pctNous.toFixed(1)}%`, background: near ? 'var(--warning, #f59e0b)' : 'var(--accent)' }} />
                    <div style={{ width: `${pctAutres.toFixed(1)}%`, background: 'var(--text-muted)', opacity: 0.35 }} />
                  </div>
                  {/* La légende n'est pas décorative : sans elle, deux segments valent moins qu'un. */}
                  {autres > 4_000_000 && (
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 10.5, color: 'var(--text-muted)', marginBottom: 3 }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ width: 8, height: 8, borderRadius: 2, background: near ? 'var(--warning, #f59e0b)' : 'var(--accent)' }} />
                        {t('Brimkern', 'Brimkern')} {fmt(nous)}
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--text-muted)', opacity: 0.35 }} />
                        {t('browser’s own cache', 'cache propre du navigateur')} {fmt(autres)}
                      </span>
                    </div>
                  )}
                  <div style={{ fontSize: 10.5, color: near ? 'var(--warning, #f59e0b)' : 'var(--text-muted)', lineHeight: 1.4, marginBottom: 4 }}>
                    {t('Browser quota for this site: ', 'Quota du navigateur pour ce site : ')}<strong>{fmt(usage)} / {fmt(quota)}</strong>{t(': ', '\u00a0: ')}
                    {t('the browser sets this limit (not Brimkern), and it counts everything this site occupies, not only Brimkern data. A model larger than the free space won’t cache.', 'c’est le navigateur qui fixe cette limite (pas Brimkern), et il compte tout ce que ce site occupe, pas seulement les données Brimkern. Un modèle plus gros que l’espace libre ne pourra pas être mis en cache.')}
                    {near ? ' ' + t('Nearly full: clear a few models below.', 'Presque plein : vide quelques modèles ci-dessous.') : ''}
                  </div>
                  {/* Le cas qui faisait croire à un échec de « Tout supprimer » : nos buckets sont
                      VIDES (mesuré : 17 plages → 0 dans la seconde) mais le navigateur continue de
                      compter des dizaines de mégaoctets pour l'origine — son propre cache HTTP,
                      qu'aucune API ne nous laisse purger. La barre restait donc remplie, et on en
                      concluait que rien n'avait été effacé. On le DIT, plutôt que de laisser
                      l'utilisateur en tirer la mauvaise conclusion. Seuil à 4 Mo : en dessous, la
                      différence est du bruit et la phrase serait du bavardage. */}
                  {!loading && brikkernTotal === 0 && usage > 4_000_000 && (
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)', lineHeight: 1.4, marginBottom: 4, fontStyle: 'italic' }}>
                      {t('Brimkern now stores nothing: everything above was deleted. What the browser still counts is its own HTTP cache for this site, which no site can clear itself; it goes away on its own, or via the browser’s “Clear browsing data”.',
                         'Brimkern ne stocke plus rien : tout ce qui précède a bien été supprimé. Ce que le navigateur compte encore, c’est son propre cache HTTP pour ce site, qu’aucun site ne peut vider lui-même ; il part de lui-même, ou via « Effacer les données de navigation ».')}
                    </div>
                  )}
                </>
              )}
            </>
          );
        })()}

        {/* Persistance : sans elle, un cache multi-Go peut être évincé sous pression disque et le
            modèle se re-télécharge. PUREMENT INFORMATIF — il y avait ici un bouton « Garder sur
            l'appareil » (persist()) : Chrome n'affiche aucune demande et décide seul selon
            l'engagement avec le site, donc le bouton ne faisait rien de visible. La demande est
            désormais faite une fois en silence au montage, et on n'affiche que l'état. */}
        {persisted !== null && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', margin: '10px 0 4px', borderRadius: 10, background: persisted ? 'color-mix(in srgb, var(--success) 8%, transparent)' : 'var(--bg-card-hover, rgba(127,127,127,0.08))', border: `1px solid ${persisted ? 'color-mix(in srgb, var(--success) 40%, transparent)' : 'var(--border-color)'}` }}>
            {persisted ? <ShieldCheck size={18} style={{ color: 'var(--success)', flexShrink: 0 }} /> : <Shield size={18} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{persisted ? t('Storage kept on this device', 'Stockage gardé sur cet appareil') : t('Storage not guaranteed', 'Stockage non garanti')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.4 }}>{persisted
                ? t('Downloaded models are protected from automatic eviction.', 'Les modèles téléchargés sont protégés de l’éviction automatique.')
                : t('The browser may evict cached models under disk pressure (they’d re-download). The browser decides this on its own, based on how much you use the site: bookmarking it or installing the app makes it likely.', 'Le navigateur peut évincer les modèles en cache sous pression disque (re-téléchargement). Il en décide seul, selon votre usage du site : le mettre en favori ou installer l’app rend la conservation probable.')}</div>
            </div>
          </div>
        )}

        {/* Éviction automatique : un modèle essayé laisse 150 Mo à 2 Go de plages derrière lui et rien
            ne les libérait. On purge les POIDS inutilisés depuis N jours — jamais les conversations,
            jamais les .brik convertis localement, jamais le modèle chargé. Le réglage et le bilan sont
            AFFICHÉS : effacer des centaines de Mo en silence serait pire que le problème. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', margin: '4px 0 10px', borderRadius: 10, background: 'var(--bg-card-hover, rgba(127,127,127,0.06))', border: '1px solid var(--border-color)' }}>
          <div style={{ flex: 1, minWidth: 180 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>
              {t('Auto-clean unused models', 'Nettoyage auto des modèles inutilisés')}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.4 }}>
              {t('Weights only: conversations and locally converted .brik are never touched.',
                 'Les poids seulement : conversations et .brik convertis en local ne sont jamais touchés.')}
              {' '}
              {/* Le bouton ne veut RIEN dire tout seul : il applique la règle du menu d'à côté, tout
                  de suite au lieu d'attendre. C'était la question posée — « je ne comprends pas le
                  bouton ». On l'écrit, et le libellé du délai choisi entre dans la phrase. */}
              {evictDays > 0
                ? t(`“Clean now” applies that rule immediately: it deletes the weights of models not used for ${evictDays} days.`,
                    `« Nettoyer maintenant » applique cette règle tout de suite : supprime les poids des modèles non utilisés depuis ${evictDays} jours.`)
                : t('Set a delay to enable “Clean now”.', 'Choisissez un délai pour activer « Nettoyer maintenant ».')}
            </div>
          </div>
          <select
            className="input-control"
            aria-label={t('Delete weights unused for', 'Supprimer les poids inutilisés depuis')}
            style={{ fontSize: 12, width: 'auto', flexShrink: 0 }}
            value={evictDays}
            onChange={(e) => { const d = Number(e.target.value); setDays(d); setEvictDays(d); }}
          >
            <option value={0}>{t('Never', 'Jamais')}</option>
            <option value={7}>{t('After 7 days', 'Après 7 jours')}</option>
            <option value={30}>{t('After 30 days', 'Après 30 jours')}</option>
            <option value={90}>{t('After 90 days', 'Après 90 jours')}</option>
          </select>
          <button
            className="btn"
            style={{ fontSize: 11, padding: '5px 10px', flexShrink: 0 }}
            disabled={busy !== null || evictDays === 0}
            onClick={() => run('evict', async () => {
              // On garde le bilan FRAIS, même vide. Avant, un nettoyage sans rien à supprimer
              // retombait sur `getLastEvictReport()` : le panneau réaffichait un ANCIEN nettoyage
              // comme s'il venait d'avoir lieu, ou n'affichait rien du tout — dans les deux cas le
              // clic semblait ne pas marcher. Un bouton qui ne trouve rien doit le dire.
              setEvictReport(await evictStaleModels([]));
              setUsage(getUsageMap());
            })}
          >
            {busy === 'evict' ? <BrandMark size={12} busy /> : t('Clean now', 'Nettoyer maintenant')}
          </button>
          {evictReport && (
            <div style={{ flexBasis: '100%', fontSize: 10.5, color: 'var(--text-muted)', lineHeight: 1.4 }}>
              {evictReport.models.length > 0
                ? `${t('Last clean:', 'Dernier nettoyage :')} ${new Date(evictReport.at).toLocaleDateString(locale === 'fr' ? 'fr-FR' : 'en-US')} — ${fmt(evictReport.freedBytes)} (${evictReport.models.join(', ')})`
                : evictReport.kept && evictReport.kept.models > 0
                  ? t(`Nothing to clean: the ${evictReport.kept.models} cached model(s) (${fmt(evictReport.kept.bytes)}) were all used within ${evictDays} days, so the bar stays as it is.`,
                      `Rien à nettoyer : les ${evictReport.kept.models} modèle(s) en cache (${fmt(evictReport.kept.bytes)}) ont tous servi depuis moins de ${evictDays} jours, la barre ne bouge donc pas.`)
                  : t('Nothing to clean: no cached model has been unused that long.', 'Rien à nettoyer : aucun modèle en cache n’est resté inutilisé aussi longtemps.')}
              {evictReport.models.length > 0 && evictReport.kept && evictReport.kept.models > 0 &&
                t(` Still cached: ${evictReport.kept.models} model(s) used within ${evictDays} days (${fmt(evictReport.kept.bytes)}).`,
                  ` Encore en cache : ${evictReport.kept.models} modèle(s) utilisé(s) depuis moins de ${evictDays} jours (${fmt(evictReport.kept.bytes)}).`)}
            </div>
          )}
          {/* Libérer TOUT de suite, quel que soit le délai : les poids seulement. */}
          {!loading && weightsBytes > 0 && (
            <div style={{ flexBasis: '100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--text-muted)' }}>
              <span style={{ flex: 1, minWidth: 160 }}>
                {t('To free the space now, whatever the delay:', 'Pour libérer la place tout de suite, quel que soit le délai :')}
              </span>
              <button
                className="btn btn-danger"
                style={{ fontSize: 11, padding: '5px 10px', flexShrink: 0, gap: 6 }}
                disabled={busy !== null}
                onClick={() => setConfirming('weights')}
              >
                {busy === 'weights' ? <BrandMark size={12} busy /> : <Trash2 size={12} />}
                {t(`Delete all model weights (${fmt(weightsBytes)})`, `Supprimer tous les poids (${fmt(weightsBytes)})`)}
              </button>
            </div>
          )}
        </div>

        {loading ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '20px 0', color: 'var(--text-muted)', fontSize: 13 }}>
            <BrandMark size={15} busy /> {t('Measuring space…', 'Calcul de l’espace…')}
          </div>
        ) : (
          <div style={{ marginTop: 6 }}>
            {/* Every Cache API bucket (streamed models, GGUFs, transformers.js tokenizer cache, …) */}
            {cacheList.length === 0 && packages.length === 0 && history.count === 0 && (
              <div style={{ padding: '14px 0', fontSize: 12, color: 'var(--text-muted)', borderTop: '1px solid var(--border-color)' }}>{t('No cached data.', 'Aucune donnée en cache.')}</div>
            )}
            {cacheList.map((c) => (
              <div key={c.name} style={{ borderTop: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0' }}>
                  <button
                    onClick={() => c.count > 0 && toggleExpand(c.name)}
                    style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12, background: 'none', border: 'none', cursor: c.count > 0 ? 'pointer' : 'default', padding: 0, textAlign: 'left' }}
                  >
                    <Database size={18} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.label}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{c.count} {t('entry(-ies)', 'entrée(s)')}{c.count > 0 ? t(' · click for details', ' · cliquer pour le détail') : ''}</div>
                    </div>
                    {c.count > 0 && <ChevronDown size={14} style={{ color: 'var(--text-muted)', flexShrink: 0, transform: expanded === c.name ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />}
                  </button>
                  <div style={{ fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', flexShrink: 0 }}>{fmt(c.bytes)}</div>
                  {clearBtn(`c:${c.name}`, () => delCache(c.name), c.count === 0)}
                </div>
                {expanded === c.name && (
                  <div style={{ paddingLeft: 30, paddingBottom: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {!entries[c.name] ? (
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}><BrandMark size={12} busy /> {t('Reading…', 'Lecture…')}</div>
                    ) : entries[c.name].length === 0 ? (
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('Empty.', 'Vide.')}</div>
                    ) : groupCacheEntries(entries[c.name]).map((g) => (
                      // UNE ligne par MODÈLE : les plages d'un même .brik sont sommées (elles
                      // occupaient des centaines de lignes illisibles). Chaque modèle se supprime
                      // seul — auparavant il fallait vider tout le bucket.
                      <div key={g.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5 }}>
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-secondary)' }} title={g.key}>{g.label}</span>
                        {g.parts > 1 && (
                          <span style={{ color: 'var(--text-muted)', fontSize: 10.5, flexShrink: 0 }}>
                            {g.parts} {t('parts', 'morceaux')}
                          </span>
                        )}
                        {/* Dernier usage : c'est ce qui décide de l'éviction, donc ça doit être visible. */}
                        {usage[modelKey(g.key)] && (
                          <span style={{ color: 'var(--text-muted)', fontSize: 10.5, flexShrink: 0 }} title={new Date(usage[modelKey(g.key)]).toLocaleString(locale === 'fr' ? 'fr-FR' : 'en-US')}>
                            {t('used', 'utilisé')} {new Date(usage[modelKey(g.key)]).toLocaleDateString(locale === 'fr' ? 'fr-FR' : 'en-US')}
                          </span>
                        )}
                        <span style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', flexShrink: 0 }}>{fmt(g.bytes)}</span>
                        <button
                          className="btn btn-danger"
                          style={{ fontSize: 10.5, padding: '3px 7px', flexShrink: 0 }}
                          title={t(`Delete ${g.label}`, `Supprimer ${g.label}`)}
                          aria-label={t(`Delete ${g.label}`, `Supprimer ${g.label}`)}
                          disabled={busy === `m:${g.key}`}
                          onClick={() => run(`m:${g.key}`, async () => { await deleteCacheEntriesFor(c.name, g.key); })}
                        >
                          {busy === `m:${g.key}` ? <BrandMark size={11} busy /> : <Trash2 size={11} />}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}

            {/* Converted BRIK packages — itemized */}
            {packages.length > 0 && (
              <div style={{ paddingTop: 12, borderTop: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Package size={18} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{t('Converted BRIKs (cache)', 'BRIK convertis (cache)')}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{packages.length} {t('package(s)', 'paquet(s)')}</div>
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>{fmt(packagesBytes)}</div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10, paddingLeft: 30 }}>
                  {packages.map((p) => (
                    <div key={p.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-secondary)' }} title={p.modelName}>
                        {p.modelName} <span style={{ color: 'var(--text-muted)' }}>· {tierLabel(p.tier)} · {fmt(p.byteLength)}</span>
                      </span>
                      {clearBtn(p.key, () => delPackage(p.key), false)}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {usageRow('history', <MessageSquare size={18} />, t('Conversation history', 'Historique des conversations'), `${history.count} conversation(s)`, history.bytes,
              clearBtn('history', () => setConfirming('history'), history.count === 0))}
          </div>
        )}

        {!loading && brikkernTotal > 0 && (
          <button
            className="btn btn-danger"
            style={{ width: '100%', marginTop: 16, justifyContent: 'center', gap: 8, fontSize: 13, padding: '9px' }}
            onClick={() => setConfirming('all')}
            disabled={busy !== null}
            title={t('Clear all caches, BRIKs and the history', 'Vider tous les caches, BRIK et l’historique')}
          >
            {busy === 'all' ? <BrandMark size={15} busy /> : <Trash2 size={15} />} {t('Delete everything', 'Tout supprimer')}
          </button>
        )}

        <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 16, lineHeight: 1.4 }}>
          {t('Everything is stored ', 'Tout est stocké ')}<strong>{t('locally', 'localement')}</strong>{t(' in your browser. Clearing a cache deletes nothing online: a model just re-downloads on its next load.', ' dans ton navigateur. Vider un cache n’efface rien en ligne : un modèle se re-télécharge au prochain chargement.')}
        </div>
      </div>

      {/* ── Confirmations ─────────────────────────────────────────────────────────────────────────
          Le texte de « Tout supprimer » tenait en UNE phrase parce que `confirm()` n'accepte que ça :
          la liste de ce qui part, l'irréversibilité et la nuance sur le modèle en mémoire y étaient
          empilées. Ici chacune a sa place, et on peut afficher en plus le POIDS RÉEL de ce qu'on
          s'apprête à effacer : on l'a déjà sous la main, et c'est l'information qui fait décider. */}
      {confirming === 'history' && (
        <ConfirmDialog
          title={t('Delete the conversation history?', 'Supprimer l’historique des conversations ?')}
          confirmLabel={t('Delete the history', 'Supprimer l’historique')}
          onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); void doClearHistory(); }}
        >
          <p style={{ margin: 0 }}>
            <strong>{history.count}</strong>{t(' conversation(s), ', ' conversation(s), ')}<strong>{fmt(history.bytes)}</strong>
            {t('. This cannot be undone.', '. Cette action est irréversible.')}
          </p>
          <p style={{ margin: '8px 0 0' }}>
            {t('Your downloaded models are NOT affected.', 'Tes modèles téléchargés ne sont PAS touchés.')}
          </p>
        </ConfirmDialog>
      )}

      {confirming === 'weights' && (
        <ConfirmDialog
          title={t('Delete all model weights?', 'Supprimer tous les poids des modèles ?')}
          confirmLabel={t('Delete the weights', 'Supprimer les poids')}
          onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); void doClearWeights(); }}
        >
          <p style={{ margin: 0 }}>
            {t('About to be deleted: ', 'Va être supprimé : ')}<strong>{fmt(weightsBytes)}</strong>
            {t(' of downloaded weights (streamed models and GGUFs). Each model downloads again the next time you open it.',
               ' de poids téléchargés (modèles streamés et GGUF). Chaque modèle se re-télécharge la prochaine fois que tu l’ouvres.')}
          </p>
          <p style={{ margin: '8px 0 0' }}>
            {t('Conversations, converted .brik packages and tokenizers stay.', 'Les conversations, les paquets .brik convertis et les tokenizers restent.')}
          </p>
        </ConfirmDialog>
      )}

      {confirming === 'all' && (
        <ConfirmDialog
          title={t('Delete everything?', 'Tout supprimer ?')}
          confirmLabel={t('Delete everything', 'Tout supprimer')}
          onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); void doClearAll(); }}
        >
          <p style={{ margin: 0 }}>
            {t('About to be deleted: ', 'Va être supprimé : ')}<strong>{fmt(brikkernTotal)}</strong>{t(' in total:', ' au total :')}
          </p>
          <ul style={{ margin: '8px 0 0', paddingLeft: 18, listStyle: 'disc' }}>
            <li>{t('model caches (streamed, GGUF, tokenizers): ', 'caches modèles (streamés, GGUF, tokenizers) : ')}<strong>{fmt(cachesBytes)}</strong></li>
            <li>{t('converted .brik packages: ', 'paquets .brik convertis: ')}<strong>{fmt(packagesBytes)}</strong></li>
            <li>{history.count} {t('conversation(s): ', 'conversation(s): ')}<strong>{fmt(history.bytes)}</strong></li>
          </ul>
          <p style={{ margin: '10px 0 0', color: 'var(--accent)', fontWeight: 600 }}>
            {t('Irreversible.', 'Irréversible.')}
          </p>
          <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
            {t('The model currently loaded stays in memory until you reload the page, so the answer in progress keeps working.',
               'Le modèle actuellement chargé reste en mémoire jusqu’au rechargement de la page : la réponse en cours continue donc de fonctionner.')}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
