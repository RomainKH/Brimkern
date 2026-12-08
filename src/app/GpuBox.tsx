"use client";

// L'encadré GPU du chat (ROADMAP § 34, étape 6) : le GPU qui calcule, et sa charge EN DIRECT.
// Règle de Romain : rien d'inventé. WebGPU ne donne ni la VRAM ni la charge globale du GPU ; on
// n'affiche donc que des mesures prises dans cet onglet :
//   • occupation = part du temps où du travail envoyé par ce site tourne sur le GPU (gpuBusy.ts) ;
//   • mémoire = tampons GPU que le moteur tient (createBuffer instrumenté, kernels.ts gpuMem) ;
//   • débit = celui de la dernière réponse, déjà mesuré par le tour de chat.
// Le reste (f16, subgroups, nom) est ce que l'adapter déclare. Bureau seulement ; `?gpumeter=0`
// coupe la mesure (bras témoin du banc), l'encadré garde alors les infos statiques.

import { useEffect, useRef, useState } from 'react';
import { Cpu } from 'lucide-react';
import { useT, useLocale } from '@/lib/i18n';
import type { WebGpuEngine } from '@/lib/webgpu/kernels';

const N = 60;          // échantillons gardés
const TICK_MS = 500;   // un échantillon par demi-seconde → 30 s de courbe

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

export default function GpuBox({ engine, decodeTps }: { engine: WebGpuEngine; decodeTps: number | null }) {
  const t = useT();
  const { locale } = useLocale();
  const loc = locale === 'fr' ? 'fr-FR' : 'en-US';
  const pct = (v: number) => new Intl.NumberFormat(loc, { style: 'percent', maximumFractionDigits: 0 }).format(v);
  const [hist, setHist] = useState<number[]>([]);
  const [mem, setMem] = useState(0);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [metered, setMetered] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const meter = engine.busyMeter();
    const id = window.setInterval(() => {
      setMem(engine.gpuMem.live);
      if (!meter) { setMetered(false); return; }
      const v = meter.sample(); // onglet caché : l'échantillon couvre l'absence, on le jette
      if (!document.hidden) setHist((h) => [...h.slice(-(N - 1)), v]);
    }, TICK_MS);
    return () => clearInterval(id);
  }, [engine]);

  // Fermeture au clic dehors et à Échap.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const ai = engine.adapterInfo;
  const arch = ai ? [cap(ai.vendor), ai.architecture].filter(Boolean).join(' ') : '';
  const name = ai?.description || arch || 'WebGPU';
  const cur = hist.length ? hist[hist.length - 1] : 0;
  const fmtGB = (b: number) => `${(b / 1e9).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${locale === 'fr' ? 'Go' : 'GB'}`;
  const sub = engine.hasSubgroups
    ? (ai?.subgroupMinSize && ai?.subgroupMaxSize
      ? `${t('yes', 'oui')} (${ai.subgroupMinSize === ai.subgroupMaxSize ? ai.subgroupMinSize : `${ai.subgroupMinSize}–${ai.subgroupMaxSize}`})`
      : t('yes', 'oui'))
    : t('no', 'non');
  const chartLabel = t('GPU busy with this site’s work, last 30 seconds', 'GPU occupé par le travail de ce site, 30 dernières secondes');

  // Courbe : valeurs alignées à droite (la plus récente au bord droit), y de 0 à 100 %.
  const path = (w: number, h: number, pad = 1) => {
    if (hist.length < 2) return '';
    const x = (i: number) => w - (hist.length - 1 - i) * (w / (N - 1));
    const y = (v: number) => pad + (1 - v) * (h - 2 * pad);
    return hist.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  };

  const W = 268, H = 64;
  const hv = hover !== null && hist.length ? hist[Math.max(0, Math.min(hist.length - 1, hover))] : null;
  const hoverX = hover !== null ? W - (hist.length - 1 - hover) * (W / (N - 1)) : 0;

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`${name} · ${metered ? `${t('busy', 'occupé')} ${pct(cur)}` : ''}`}
        title={chartLabel}
        style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 9px', border: '1px solid var(--border-color)', borderRadius: 8, background: 'transparent', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 11, lineHeight: 1 }}
      >
        <Cpu size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} aria-hidden />
        <span style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
        {metered && (
          <>
            {/* Sparkline : teinte effacée, point courant à l'accent. */}
            <svg width={64} height={18} aria-hidden style={{ display: 'block', flexShrink: 0 }}>
              <path d={path(64, 18)} fill="none" stroke="var(--text-muted)" strokeWidth={1.5} strokeLinejoin="round" />
              {hist.length > 0 && <circle cx={63} cy={1 + (1 - cur) * 16} r={2} fill="var(--accent)" />}
            </svg>
            {/* La barre qui oscille de 0 à 100 % : piste = même teinte, plus claire. */}
            <span aria-hidden style={{ width: 40, height: 6, borderRadius: 999, background: 'color-mix(in srgb, var(--accent) 18%, transparent)', overflow: 'hidden', flexShrink: 0 }}>
              <span style={{ display: 'block', height: '100%', width: `${(cur * 100).toFixed(1)}%`, background: 'var(--accent)', borderRadius: 999, transition: `width ${TICK_MS}ms linear` }} />
            </span>
            <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', minWidth: 30, textAlign: 'right' }}>{pct(cur)}</span>
          </>
        )}
      </button>

      {open && (
        <div
          className="card"
          role="dialog"
          aria-label={t('GPU', 'GPU')}
          style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 40, width: 300, padding: 14, fontSize: 12, boxShadow: '0 8px 30px rgba(0,0,0,0.25)' }}
        >
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 2 }}>{name}</div>
          {ai?.description && arch && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{arch}</div>}

          {metered && (
            <figure style={{ margin: '12px 0 4px' }}>
              <figcaption style={{ fontSize: 11, color: 'var(--text-secondary)', marginBottom: 6 }}>{chartLabel}</figcaption>
              <svg
                width={W} height={H} role="img"
                aria-label={`${chartLabel} : ${pct(cur)}`}
                style={{ display: 'block', overflow: 'visible', touchAction: 'none' }}
                onPointerMove={(e) => {
                  const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
                  const i = hist.length - 1 - Math.round((W - (e.clientX - r.left)) / (W / (N - 1)));
                  setHover(i >= 0 && i < hist.length ? i : null);
                }}
                onPointerLeave={() => setHover(null)}
              >
                {/* grille effacée : 0, 50 et 100 % */}
                {[0, 0.5, 1].map((g) => (
                  <line key={g} x1={0} x2={W} y1={1 + (1 - g) * (H - 2)} y2={1 + (1 - g) * (H - 2)} stroke="var(--border-color)" strokeWidth={1} />
                ))}
                <path d={path(W, H)} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {hv !== null && (
                  <>
                    <line x1={hoverX} x2={hoverX} y1={0} y2={H} stroke="var(--text-muted)" strokeWidth={1} />
                    <circle cx={hoverX} cy={1 + (1 - hv) * (H - 2)} r={4} fill="var(--accent)" stroke="var(--bg-card, #fff)" strokeWidth={2} />
                  </>
                )}
              </svg>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-muted)', marginTop: 4, fontFamily: 'var(--font-mono)' }}>
                <span>−30 s</span>
                <span>{hv !== null && hover !== null
                  ? `${((hist.length - 1 - hover) * TICK_MS / 1000).toLocaleString(loc, { maximumFractionDigits: 1 })} s · ${pct(hv)}`
                  : `${t('now', 'maintenant')} · ${pct(cur)}`}</span>
              </div>
            </figure>
          )}

          <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '5px 12px', margin: '10px 0 0' }}>
            <dt style={{ color: 'var(--text-muted)' }}>Shader f16</dt>
            <dd style={{ margin: 0, color: 'var(--text-primary)' }}>{engine.hasF16 ? t('yes', 'oui') : t('no', 'non')}</dd>
            <dt style={{ color: 'var(--text-muted)' }}>Subgroups</dt>
            <dd style={{ margin: 0, color: 'var(--text-primary)' }}>{sub}</dd>
            <dt style={{ color: 'var(--text-muted)' }}>{t('GPU memory held', 'Mémoire GPU tenue')}</dt>
            <dd style={{ margin: 0, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>{fmtGB(mem)}</dd>
            {decodeTps !== null && (
              <>
                <dt style={{ color: 'var(--text-muted)' }}>{t('Last reply', 'Dernière réponse')}</dt>
                <dd style={{ margin: 0, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                  {decodeTps.toLocaleString(loc, { maximumFractionDigits: 1 })} tok/s
                </dd>
              </>
            )}
          </dl>
          <p style={{ margin: '10px 0 0', fontSize: 10.5, lineHeight: 1.45, color: 'var(--text-muted)' }}>
            {t('Measured in this tab: “busy” is the share of time the GPU runs work sent by this site, the memory is the GPU buffers this site holds. WebGPU gives neither the overall GPU load nor the VRAM size, so neither is shown.',
               'Mesuré dans cet onglet : « occupé » est la part du temps où le GPU exécute du travail envoyé par ce site, la mémoire est celle des tampons GPU que ce site tient. WebGPU ne donne ni la charge globale du GPU ni la taille de la VRAM : aucune des deux n’est affichée.')}
          </p>
        </div>
      )}
    </div>
  );
}
