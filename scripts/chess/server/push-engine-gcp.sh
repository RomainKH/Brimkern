#!/bin/zsh
# Pousse le moteur (uci.py, play.py, model.py du dépôt) sur la VM du robot Lichess, sans toucher au
# service : lichess-bot relance le moteur à chaque partie, donc la partie en cours finit sur l'ancien
# code et la suivante prend le nouveau. L'ancien dossier est gardé (chess.bak-<date>) ; revenir en
# arrière = remettre ses trois fichiers. Remplacement par mv (atomique) fichier par fichier.
set -euo pipefail
G=(--account=romain.khanoyan@gmail.com --project=kern0-lichess-261126 --zone=us-central1-a --tunnel-through-iap --quiet)
C=$(cd "$(dirname "$0")/.." && pwd)
STAMP=$(date +%Y%m%d-%H%M)
COPYFILE_DISABLE=1 tar --no-xattrs -C "$C" -czf - uci.py play.py model.py | gcloud compute ssh kern0 "${G[@]}" --command \
  "set -e; cd \$HOME/kern0; cp -a chess chess.bak-$STAMP; mkdir -p chess.new; tar xzf - -C chess.new; \
   for f in uci.py play.py model.py; do mv chess.new/\$f chess/\$f; done; rmdir chess.new; \
   echo \"sauvegarde : ~/kern0/chess.bak-$STAMP\"; sha256sum chess/uci.py chess/play.py chess/model.py | cut -c1-12" 2>/dev/null
echo "attendu (dépôt) :"; (cd "$C" && shasum -a 256 uci.py play.py model.py | cut -c1-12)
