import { useState, useSyncExternalStore } from 'react';

// La commande d'installation de la CLI selon la machine du visiteur. Le site ne proposait que
// `curl … | bash` : un visiteur sous Windows le collait dans cmd, ou tapait `irm` dans cmd (« n'est
// pas reconnu en tant que commande interne »), alors que son installeur est un script PowerShell.
export const INSTALL_UNIX = 'curl -fsSL https://brimkern.com/install.sh | bash';
export const INSTALL_WINDOWS = 'irm https://brimkern.com/install.ps1 | iex';

export type InstallOs = 'unix' | 'windows';

const noSubscribe = () => () => {};
const detect = (): InstallOs => {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /windows/i.test(nav.userAgentData?.platform || nav.userAgent) ? 'windows' : 'unix';
};

// Le serveur ne connaît pas la machine : il rend la commande macOS/Linux, et le client passe à
// PowerShell après l'hydratation (useSyncExternalStore, sans écart d'hydratation). Le choix manuel
// l'emporte : on peut lire la page sur un Mac pour installer sur un PC.
export function useInstallOs(): [InstallOs, (os: InstallOs) => void] {
  const detected = useSyncExternalStore(noSubscribe, detect, () => 'unix' as InstallOs);
  const [chosen, setChosen] = useState<InstallOs | null>(null);
  return [chosen ?? detected, setChosen];
}

export const installCommand = (os: InstallOs) => (os === 'windows' ? INSTALL_WINDOWS : INSTALL_UNIX);
