#!/usr/bin/env python3
"""Analyse CONTINUE des parties Lichess du robot, hors de la boucle d'apprentissage.

    python scripts/chess/lichess-annotate.py --user kern-0 --pgn <games-vm> --out <work>/lichess-ready \\
        --pull "scripts/chess/server/pull-games-gcp.sh <games-vm>" --since-file <work>/lichess.since

Toutes les --every secondes : rapatrie les nouvelles parties de la VM (--pull), puis annote chaque
partie TERMINÉE (standard, depuis la position initiale) dès qu'elle est là, avec les règles de
learn.annotate : Stockfish profondeur --depth, multi-PV 5, et un coup de Kern 0 qui perd au moins
--mistake de probabilité de gain écrit --mistake-weight fois. Chaque partie annotée est posée dans
<out>/ready/ : <début en ms>-<id>.json (coups de Kern 0, erreurs) puis <début en ms>-<id>.bin
(enregistrements de 82 o, renommé depuis .tmp : learn.py ne voit jamais une partie à moitié écrite).
learn.py --lichess-ready <out> en prend à chaque génération, les plus récentes d'abord, et les range
dans <out>/used/. L'annotation n'est plus sur le chemin de la génération ; l'arriéré se vide en
tâche de fond.

- Départ : seules les parties commencées APRÈS --since-file (le curseur de l'ancien mode de
  learn.py) sont prises — celles d'avant sont déjà dans le tampon.
- Une position déjà annotée par cet analyseur (ouvertures communes) ne l'est pas une 2e fois
  (<out>/seen-fens.txt).
- Doux pour la machine : un Stockfish sur --threads fils (1 par défaut), à lancer sous `taskpolicy -b`.
"""
import argparse
import calendar
import json
import os
import subprocess
import sys
import time

import chess
import chess.pgn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from learn import annotate  # noqa: E402

REC = 82  # octets par enregistrement (prepare.record)


def start_ms(h):
    try:
        return calendar.timegm(time.strptime(f'{h["UTCDate"]} {h["UTCTime"]}', "%Y.%m.%d %H:%M:%S")) * 1000
    except (KeyError, ValueError):
        return None


def game_id(name, h):
    site = h.get("Site", "")
    return site.rsplit("/", 1)[-1] if site.startswith("http") else os.path.splitext(name)[0].rsplit(" ", 1)[-1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--user", default="kern-0")
    ap.add_argument("--pgn", required=True, help="dossier des PGN du robot")
    ap.add_argument("--out", required=True)
    ap.add_argument("--pull", help="commande qui rapatrie les nouvelles parties dans --pgn (un échec n'arrête rien)")
    ap.add_argument("--since-file", help="curseur de l'ancien mode de learn.py : les parties d'avant sont ignorées")
    ap.add_argument("--every", type=int, default=900, help="secondes entre deux tours")
    ap.add_argument("--depth", type=int, default=12)
    ap.add_argument("--threads", type=int, default=1, help="fils de Stockfish (2 : ~2× plus vite, toujours sous taskpolicy -b)")
    ap.add_argument("--mistake", type=float, default=0.10)
    ap.add_argument("--mistake-weight", type=int, default=3)
    ap.add_argument("--once", action="store_true", help="un seul tour (essai)")
    a = ap.parse_args()

    ready, used = os.path.join(a.out, "ready"), os.path.join(a.out, "used")
    os.makedirs(ready, exist_ok=True)
    os.makedirs(used, exist_ok=True)
    seen_path, state_path = os.path.join(a.out, "seen-fens.txt"), os.path.join(a.out, "state.json")
    seen = set(open(seen_path).read().split("\n")) if os.path.exists(seen_path) else set()
    state = json.load(open(state_path)) if os.path.exists(state_path) else {}
    if "since" not in state:
        state["since"] = int(open(a.since_file).read()) if a.since_file and os.path.exists(a.since_file) else 0
    final = set(state.get("final", []))  # fichiers traités ou écartés pour de bon

    def save_state():
        state["final"] = sorted(final)
        tmp = state_path + ".tmp"
        json.dump(state, open(tmp, "w"))
        os.replace(tmp, state_path)

    done_stems = {os.path.splitext(n)[0] for d in (ready, used) for n in os.listdir(d) if n.endswith(".bin")}
    print(f"[annot] départ : curseur {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(state['since'] / 1000))}, "
          f"{len(final)} fichiers déjà vus, {len(seen)} positions déjà annotées", flush=True)
    while True:
        if a.pull:
            try:
                r = subprocess.run(a.pull, shell=True, capture_output=True, text=True, timeout=300)
                msg = (r.stdout.strip() or r.stderr.strip())[-160:]
                if msg:
                    print(f"[annot] rapatriement : {msg}", flush=True)
            except Exception as e:  # réseau, VM : on annote ce qui est déjà là
                print(f"[annot] rapatriement impossible : {e}", flush=True)
        todo = []
        for name in os.listdir(a.pgn):
            if not name.endswith(".pgn") or name in final:
                continue
            with open(os.path.join(a.pgn, name), encoding="utf-8", errors="replace") as f:
                g = chess.pgn.read_game(f)
            if g is None:
                continue
            h = g.headers
            if h.get("Result", "*") == "*":
                continue  # pas finie : revue au tour suivant
            st = start_ms(h)
            if h.get("Variant", "Standard") != "Standard" or "FEN" in h or st is None or st <= state["since"]:
                final.add(name)
                continue
            stem = f"{st:014d}-{game_id(name, h)}"
            if stem in done_stems:
                final.add(name)
                continue
            todo.append((st, stem, name, g))
        todo.sort()
        if todo:
            print(f"[annot] {len(todo)} parties à annoter", flush=True)
        for st, stem, name, g in todo:
            if stem in done_stems:  # la même partie sous deux noms de fichier : ne pas l'écraser par un .bin vide
                final.add(name)
                continue
            h = g.headers
            me = chess.WHITE if h.get("White", "").lower() == a.user.lower() else chess.BLACK
            b, fens, played = g.board(), [], {}
            for mv in g.mainline_moves():
                fen = b.fen()
                if fen not in seen and fen not in played and fen not in fens:
                    fens.append(fen)
                if b.turn == me:
                    played.setdefault(fen, mv)
                b.push(mv)
            t = time.time()
            tmp = os.path.join(ready, stem + ".bin.tmp")
            if os.path.exists(tmp):
                os.remove(tmp)
            n, losses = annotate(fens, a.depth, tmp, played, a.mistake, a.mistake_weight, threads=a.threads) if fens else (0, {})
            if not os.path.exists(tmp):
                open(tmp, "wb").close()
            size = os.path.getsize(tmp)
            if size != n * REC:
                raise RuntimeError(f"{stem} : {size} o pour {n} enregistrements")
            meta = dict(id=stem.split("-", 1)[1], start=st, white=h.get("White"), black=h.get("Black"), result=h.get("Result"),
                        time_control=h.get("TimeControl"), plies=b.ply(), positions=len(fens), records=n,
                        kern_moves=len(losses), mistakes=int(sum(v >= a.mistake for v in losses.values())))
            json.dump(meta, open(os.path.join(ready, stem + ".json"), "w"))
            os.replace(tmp, os.path.join(ready, stem + ".bin"))
            with open(seen_path, "a") as f:
                f.write("".join(x + "\n" for x in fens))
            seen.update(fens)
            done_stems.add(stem)
            final.add(name)
            save_state()
            n_ready = sum(1 for x in os.listdir(ready) if x.endswith(".bin"))
            print(f"[annot] {meta['id']} ({time.strftime('%d/%m %H:%M', time.gmtime(st / 1000))}) : {len(fens)} positions, "
                  f"{n} enregistrements, {meta['mistakes']} erreurs sur {meta['kern_moves']} coups de Kern 0, "
                  f"{time.time() - t:.0f} s · prêtes : {n_ready}", flush=True)
        save_state()
        if a.once:
            break
        time.sleep(a.every)


if __name__ == "__main__":
    main()
