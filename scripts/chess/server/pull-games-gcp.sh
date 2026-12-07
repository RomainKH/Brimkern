#!/bin/zsh
# Rapatrie dans <dossier> les parties que le robot Lichess a enregistrées sur la VM (lichess-bot écrit
# un PGN par partie dans ~/kern0/games). Appelé par learn.py --lichess-pull avant chaque génération.
# Pourquoi pas l'API : l'export public des parties d'un compte (/api/games/user/…) répond 404 pour
# TOUS les comptes depuis début décembre 2026, alors que la VM a déjà chaque partie, pendules comprises.
# Incrémental : seuls les PGN plus récents que le plus récent du dossier local voyagent (la sortie de la
# VM est comptée, cf. egress-guard.sh) ; un premier appel sur un dossier vide rapatrie tout.
set -euo pipefail
DEST=${1:?usage : pull-games-gcp.sh <dossier>}
mkdir -p "$DEST"
G=(--account=romain.khanoyan@gmail.com --project=kern0-lichess-261126 --zone=us-central1-a --tunnel-through-iap --quiet)
# Plus récent PGN local (epoch), moins 1 h de marge : un fichier réécrit en fin de partie reste rattrapé.
NEWEST=$(find "$DEST" -name '*.pgn' -exec stat -f %m {} + 2>/dev/null | sort -n | tail -1)
SINCE=$(( ${NEWEST:-0} > 3600 ? ${NEWEST:-0} - 3600 : 0 ))
gcloud compute ssh kern0 "${G[@]}" --command \
  "cd \$HOME/kern0/games && find . -name '*.pgn' -newermt @$SINCE -print0 | tar czf - --null -T -" 2>/dev/null \
  | tar xzf - -C "$DEST"
echo "$(find "$DEST" -name '*.pgn' | wc -l | tr -d ' ') PGN dans $DEST"
