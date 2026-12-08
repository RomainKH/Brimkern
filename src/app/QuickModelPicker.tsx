"use client";

import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Sparkles, Zap, Brain, Code2, Image as ImageIcon, Eye, Database, Check } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { fmtModelSize } from '@/lib/modelCatalog';

export interface QuickModelOption {
  id: string;
  name: string;
  shortName: string;
  sizeBytes: number; // formaté à l'affichage (fmtModelSize) : « 2.53 Go » sortait tel quel dans l'UI anglaise
  badge: { en: string; fr: string };
  desc: { en: string; fr: string };
  type: 'brik' | 'gguf' | 'image' | 'vision';
  url?: string;
  icon: typeof Sparkles;
  desktopOnly?: boolean;
}

export const QUICK_MODELS: QuickModelOption[] = [
  {
    // Avant « lfm2 » : le repli par nom (`includes(m.id)`) prendrait sinon le 230M pour ce modèle.
    id: 'lfm2.5-1.2b',
    name: 'LFM2.5 1.2B',
    shortName: 'LFM2.5 1.2B',
    sizeBytes: 730_895_168,
    badge: { en: 'Fast code', fr: 'Code rapide' },
    desc: { en: 'DSpark drafter: about 2× faster on code', fr: 'Drafter DSpark : environ 2× plus rapide en code' },
    type: 'gguf',
    url: 'https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF/resolve/8ed288026e23958ad9dfa92d53ed773a8eee7125/LFM2.5-1.2B-Instruct-Q4_K_M.gguf',
    icon: Zap,
    desktopOnly: true,
  },
  {
    id: 'lfm2',
    name: 'LFM2.5 230M',
    shortName: 'LFM2.5 230M',
    sizeBytes: 149e6,
    badge: { en: 'Instant', fr: 'Instantané' },
    desc: { en: 'Light & ultra-fast · Ideal for daily queries', fr: 'Léger & ultra-rapide · Idéal pour le quotidien' },
    type: 'brik',
    url: 'https://huggingface.co/romainkh14/LFM2.5-230M_BRIK/resolve/main/lfm2.5-230m-q8.brik',
    icon: Zap,
  },
  {
    id: 'qwen05',
    name: 'Qwen 2.5 0.5B',
    shortName: 'Qwen 0.5B',
    sizeBytes: 378e6,
    badge: { en: 'Fluent', fr: 'Polyvalent' },
    desc: { en: 'Strong in French, coding and logic', fr: 'Très à l\'aise en français, code et logique' },
    type: 'brik',
    url: 'https://huggingface.co/romainkh14/Qwen2.5-0.5B-Instruct_BRIK/resolve/main/qwen2.5-0.5b-instruct-q8.brik',
    icon: Sparkles,
  },
  {
    id: 'qwen3',
    name: 'Qwen 3 4B (int4)',
    shortName: 'Qwen 3 4B',
    sizeBytes: 2.53e9,
    badge: { en: 'High Intellect', fr: 'Haute capacité' },
    desc: { en: 'Next-gen intelligence, reasoning & coding', fr: 'Intelligence supérieure, raisonnement & code' },
    type: 'brik',
    url: 'https://huggingface.co/romainkh14/Qwen3-4B_BRIK/resolve/main/qwen3-4b-q4.brik',
    icon: Code2,
    desktopOnly: true,
  },
  {
    // Poids ternaires (PQ2_0, ROADMAP § 26) : le fichier pèse 1,07 Go pour un 4B. Épinglé à une
    // révision comme tout poids de tiers (cf. modelCatalog).
    id: 'bonsai4b',
    name: 'Ternary Bonsai 4B',
    shortName: 'Bonsai 4B',
    sizeBytes: 1074969344,
    badge: { en: 'Ternary', fr: 'Ternaire' },
    desc: { en: '1.58-bit weights: a 4B model in a 1 GB download', fr: 'Poids 1,58 bit : un modèle 4B en 1 Go à télécharger' },
    type: 'gguf',
    url: 'https://huggingface.co/prism-ml/Ternary-Bonsai-4B-gguf/resolve/a3eb42bafe873f9686bc97486c43b72ef7d75ec8/Ternary-Bonsai-4B-PQ2_0.gguf',
    icon: Sparkles,
    desktopOnly: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek-R1 Distill 1.5B',
    shortName: 'DeepSeek-R1 1.5B',
    sizeBytes: 1.12e9,
    badge: { en: 'Reasoning', fr: 'Raisonnement' },
    desc: { en: 'Step-by-step thinking (<think>) for math & logic', fr: 'Pensée pas à pas (<think>) pour maths & logique' },
    type: 'gguf',
    url: 'https://huggingface.co/bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF/resolve/9cc28b17e86fa2415fcb070f8ee5ec27c965aa61/DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf',
    icon: Brain,
  },
  {
    id: 'coder3b',
    name: 'Qwen 2.5 Coder 3B (Opus)',
    shortName: 'Coder 3B Opus',
    sizeBytes: 1.93e9,
    badge: { en: 'Code & Dev', fr: 'Code & Dev' },
    desc: { en: 'Claude Opus 4.6 distilled · High coding power', fr: 'Distillé Claude Opus 4.6 · Haute précision de code' },
    type: 'gguf',
    url: 'https://huggingface.co/ryzdfm/qwen2.5-coder-3b-claude_opus_4.6-distilled/resolve/d342b33b2ce2f54e9a24cd062bcc9ff37326c4db/qwen2.5-coder-3b-instruct.Q4_K_M.gguf',
    icon: Code2,
    desktopOnly: true,
  },
  {
    id: 'sdturbo',
    name: 'Stable Diffusion Turbo',
    shortName: 'SD-Turbo (Image)',
    sizeBytes: 1.2e9,
    badge: { en: 'Image', fr: 'Image' },
    desc: { en: 'Generate images directly on your GPU', fr: 'Générez des images en local sur votre GPU' },
    type: 'image',
    icon: ImageIcon,
  },
  {
    id: 'qwen2vl',
    name: 'Qwen2-VL 2B (Vision)',
    shortName: 'Qwen2-VL (Vision)',
    sizeBytes: 2.6e9,
    badge: { en: 'Vision', fr: 'Vision' },
    desc: { en: 'Understand and analyze attached images', fr: 'Compréhension et analyse d\'images jointes' },
    type: 'vision',
    icon: Eye,
    desktopOnly: true,
  },
];

interface Props {
  activeModelName?: string;
  activeModelUrl?: string;
  imageMode?: boolean;
  videoMode?: boolean;
  videoEngine?: 'animatediff' | 'ltx';
  visionMode?: boolean;
  onSelectModel: (model: QuickModelOption) => void;
  onOpenBrowser: () => void;
  isMobile?: boolean;
  disabled?: boolean;
}

export function QuickModelPicker({
  activeModelName,
  activeModelUrl,
  imageMode,
  videoMode,
  videoEngine,
  visionMode,
  onSelectModel,
  onOpenBrowser,
  isMobile,
  disabled,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  // Close dropdown on outside click
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClick);
    return () => window.removeEventListener('mousedown', handleClick);
  }, [open]);

  // Determine label of current active model
  let label = activeModelName || t('LFM2.5 230M (Auto)', 'LFM2.5 230M (Auto)');
  if (imageMode) label = 'SD-Turbo (Image)';
  else if (videoMode) label = videoEngine === 'ltx' ? t('LTX-Video 2B (Video)', 'LTX-Video 2B (Vidéo)') : t('AnimateDiff (Video)', 'AnimateDiff (Vidéo)');
  else if (visionMode) label = 'Qwen2-VL (Vision)';
  else if (activeModelName) {
    const match = QUICK_MODELS.find((m) => m.url === activeModelUrl || activeModelName.toLowerCase().includes(m.id));
    if (match) label = match.shortName;
    else if (activeModelName.length > 20) label = activeModelName.slice(0, 18) + '…';
  }

  const visibleModels = isMobile
    ? QUICK_MODELS.filter((m) => !m.desktopOnly)
    : QUICK_MODELS;

  return (
    <div className="quick-model-picker-wrap" ref={dropdownRef} style={{ position: 'relative' }}>
      <button
        type="button"
        className="quick-model-pill"
        onClick={() => setOpen((prev) => !prev)}
        disabled={disabled}
        title={t('Switch model', 'Changer de modèle')}
      >
        <span className="quick-model-pill-indicator"></span>
        <span className="quick-model-pill-label">{label}</span>
        <ChevronDown size={13} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease' }} />
      </button>

      {open && (
        <div className="quick-model-menu">
          <div className="quick-model-menu-header">
            <span>{t('Models & Modalities', 'Modèles & Modalités')}</span>
            <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{t('100% WebGPU local', '100% local WebGPU')}</span>
          </div>

          <div className="quick-model-menu-list">
            {visibleModels.map((m) => {
              const Icon = m.icon;
              const isSelected =
                (m.type === 'image' && imageMode) ||
                (m.type === 'vision' && visionMode) ||
                (m.url && activeModelUrl === m.url) ||
                (activeModelName && activeModelName.toLowerCase().includes(m.name.toLowerCase()));

              return (
                <button
                  key={m.id}
                  type="button"
                  className={`quick-model-item ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    setOpen(false);
                    onSelectModel(m);
                  }}
                >
                  <div className="quick-model-item-icon">
                    <Icon size={15} />
                  </div>
                  <div className="quick-model-item-info">
                    <div className="quick-model-item-title-row">
                      <span className="quick-model-item-title">{m.name}</span>
                      <span className="quick-model-item-badge">{t(m.badge.en, m.badge.fr)}</span>
                      <span className="quick-model-item-size">{fmtModelSize(m.sizeBytes, t('en', 'fr') === 'fr')}</span>
                    </div>
                    <div className="quick-model-item-desc">{t(m.desc.en, m.desc.fr)}</div>
                  </div>
                  {isSelected && <Check size={14} className="quick-model-item-check" />}
                </button>
              );
            })}
          </div>

          <div className="quick-model-menu-footer">
            <button
              type="button"
              className="quick-model-browse-btn"
              onClick={() => {
                setOpen(false);
                onOpenBrowser();
              }}
            >
              <Database size={13} />
              <span>{t('Browse all models (GGUF, Hugging Face…)', 'Parcourir tous les modèles (GGUF, Hugging Face…)')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
