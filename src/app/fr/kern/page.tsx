import type { Metadata } from 'next';
import { SITE_URL } from '@/lib/site';
import KernClient from '../../kern/KernClient';

export const metadata: Metadata = {
  title: 'Kern 0 : un modèle d’échecs de 290 Ko qui joue sur Lichess | Brimkern',
  description:
    'Kern 0 est le modèle d’échecs de brimkern : 244 000 paramètres dans 290 Ko, un seul bloc de transformeur bouclé six fois, qui tourne dans votre onglet sur WebGPU. Il a appris sur 30 millions de positions analysées par Stockfish et affronte humains et robots sur Lichess.',
  keywords: ['Kern 0', 'modèle d’échecs', 'petit moteur d’échecs', 'échecs dans le navigateur', 'WebGPU', 'transformeur bouclé', 'Stockfish', 'Leela Chess Zero', 'poids ouverts', 'GGUF'],
  alternates: {
    canonical: `${SITE_URL}/fr/kern`,
    languages: { en: `${SITE_URL}/kern`, fr: `${SITE_URL}/fr/kern`, 'x-default': `${SITE_URL}/kern` },
  },
  openGraph: {
    title: 'Kern 0 : un modèle d’échecs de 290 Ko qui joue sur Lichess',
    description: 'Un seul bloc de transformeur bouclé six fois, sur votre GPU. Il a appris sur 30 millions de positions analysées par Stockfish et joue sur Lichess.',
    url: `${SITE_URL}/fr/kern`,
    type: 'website',
  },
};

export default function Page() {
  return <KernClient />;
}
