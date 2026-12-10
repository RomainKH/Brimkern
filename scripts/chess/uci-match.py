#!/usr/bin/env python3
"""Match CHRONOMÉTRÉ entre deux moteurs UCI (deux lignes de commande) — le juge d'un changement du
moteur du robot Lichess (uci.py), qui joue à la pendule et non à nœuds fixes comme match.py.

    python scripts/chess/uci-match.py \\
        --a "python scripts/chess/uci.py --weights champion.pt" \\
        --b "python scripts/chess/uci.py --weights champion.pt --no-reuse" \\
        --openings openings.json --tc 15+0.15 --option Nodes=4000 --games 600 --workers 4 --sprt 0,30 --log match.jsonl

- Ouvertures du livre par PAIRES (même ligne, couleurs inversées : learn.pair_openings), envoyées
  comme coups depuis la position initiale (`position startpos moves …`, comme lichess-bot).
- Pendules tenues ICI (python-chess ne les applique pas) : le temps d'un coup est mesuré autour de
  l'appel, l'incrément ajouté ensuite ; une pendule négative perd la partie (« temps »).
- Les deux moteurs d'une partie ne pensent jamais en même temps (pas de ponder) ; les parties
  parallèles chargent la machine de la même façon pour les deux bras.
- SPRT sur les scores de paires (learn.sprt_llr), plancher 16 paires ; sans --sprt, tout est joué.
Relevé du 2026-12-09 (réutilisation de l'arbre contre arbre neuf, 15+0,15, Nodes=4000, 4 parties en
parallèle sur un Mac M, boucle d'échecs active) : 402 parties, +37 Elo [+3, +72], SPRT [0, 30] accepté.
Échelle : la VM du robot cherche ~80 nœuds/s, un Mac ~1 300 (Python, 1 fil) : 15+0,15 ici ≈ 4+2,5
là-bas, le milieu des cadences du robot (3+2, 5+3, 5+2).
"""
import argparse
import json
import math
import os
import random
import shlex
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed

import chess
import chess.engine

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from learn import pair_openings, sprt_llr  # noqa: E402
from play import elo_from_score  # noqa: E402


def play_pair(job):
    """Deux parties sur la même ouverture : A Blancs puis A Noirs. Rend une liste de dicts."""
    cmd_a, cmd_b, line, tc, inc, max_ply, idx, options, lag, overhead = job
    engines = {"A": chess.engine.SimpleEngine.popen_uci(shlex.split(cmd_a)),
               "B": chess.engine.SimpleEngine.popen_uci(shlex.split(cmd_b))}
    for e in engines.values():
        if options:
            e.configure(options)
    out = []
    try:
        for a_white in (True, False):
            board = chess.Board()
            for mv in line:
                board.push(mv)
            side = {chess.WHITE: "A" if a_white else "B", chess.BLACK: "B" if a_white else "A"}
            clock = {chess.WHITE: tc, chess.BLACK: tc}
            game = object()  # nouvel objet = ucinewgame envoyé à chaque moteur
            result, why, reused, moves_by = None, None, {"A": [], "B": []}, {"A": 0, "B": 0}
            while result is None:
                if board.is_game_over(claim_draw=True):
                    result, why = board.result(claim_draw=True), "règles"
                    break
                if board.ply() >= max_ply:
                    result, why = "1/2-1/2", "plafond"
                    break
                who = side[board.turn]
                lim = chess.engine.Limit(white_clock=max(clock[chess.WHITE] - overhead, 0.01), black_clock=max(clock[chess.BLACK] - overhead, 0.01),
                                         white_inc=inc, black_inc=inc)
                t = time.perf_counter()
                r = engines[who].play(board, lim, game=game, info=chess.engine.INFO_ALL)
                clock[board.turn] -= time.perf_counter() - t + lag
                if clock[board.turn] < 0:
                    result, why = ("0-1" if board.turn == chess.WHITE else "1-0"), "temps"
                    break
                clock[board.turn] += inc
                s = r.info.get("string", "")
                if s.startswith("reused "):
                    reused[who].append(int(s.split()[1]))
                moves_by[who] += 1
                board.push(r.move)
            a_score = 0.5 if result == "1/2-1/2" else float((result == "1-0") == a_white)
            out.append(dict(pair=idx, a_white=a_white, result=result, why=why, a_score=a_score, plies=board.ply(),
                            a_reused_mean=round(sum(reused["A"]) / len(reused["A"]), 1) if reused["A"] else None,
                            a_reused_share=round(sum(x > 0 for x in reused["A"]) / max(moves_by["A"], 1), 3),
                            clock_left=dict(white=round(clock[chess.WHITE], 2), black=round(clock[chess.BLACK], 2))))
    finally:
        for e in engines.values():
            try:
                e.quit()
            except Exception:
                pass
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--a", required=True)
    ap.add_argument("--b", required=True)
    ap.add_argument("--openings", required=True)
    ap.add_argument("--book-plies", default="8,16")
    ap.add_argument("--tc", default="15+0.15", help="secondes+incrément")
    ap.add_argument("--games", type=int, default=400)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--sprt", help="« elo0,elo1 » pour A : arrêt dès que la preuve suffit (plancher 16 paires)")
    ap.add_argument("--max-ply", type=int, default=300)
    ap.add_argument("--option", action="append", default=[], help="option UCI des deux moteurs, « Nom=valeur » (le robot : Nodes=4000)")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--lag", type=float, default=0.0, help="secondes ajoutées au coût de CHAQUE coup (le transport que paie le robot sur Lichess, ~0,7 s sur la VM, à diviser par l'écart de vitesse VM/Mac ~16)")
    ap.add_argument("--overhead", type=float, default=0.0, help="secondes retirées des pendules envoyées aux moteurs (move_overhead de lichess-bot : 2 s, même échelle que --lag)")
    ap.add_argument("--log", help="une ligne JSON par partie")
    a = ap.parse_args()
    tc, inc = (float(x) for x in a.tc.split("+"))
    rng = random.Random(a.seed)
    op = json.load(open(a.openings))
    lo, hi = (int(x) for x in a.book_plies.split(","))
    starts = pair_openings(op, rng, a.games, 0, lo, hi, 12)
    lines = [starts[i][0] for i in range(0, len(starts), 2)]
    sprt = [float(x) for x in a.sprt.split(",")] if a.sprt else None
    bound = math.log(0.95 / 0.05)
    log = open(a.log, "a") if a.log else None
    opts = {k: int(v) if v.lstrip("-").isdigit() else v for k, v in (o.split("=", 1) for o in a.option)}
    score, played, pairs, wdl, why, verdict, llr = 0.0, 0, [], [0, 0, 0], {}, None, 0.0
    with ProcessPoolExecutor(a.workers) as ex:
        futs = [ex.submit(play_pair, (a.a, a.b, line, tc, inc, a.max_ply, i, opts, a.lag, a.overhead)) for i, line in enumerate(lines)]
        for f in as_completed(futs):
            games = f.result()
            for g in games:
                played += 1
                score += g["a_score"]
                wdl[0 if g["a_score"] == 1 else 1 if g["a_score"] == 0.5 else 2] += 1
                why[g["why"]] = why.get(g["why"], 0) + 1
                if log:
                    log.write(json.dumps(g, ensure_ascii=False) + "\n")
                    log.flush()
            pairs.append(sum(g["a_score"] for g in games) / len(games))
            llr = sprt_llr(pairs, *sprt) if sprt else 0.0
            d, dlo, dhi = elo_from_score(score / played, played)
            print(f"{played} parties · A {score}/{played} (V/N/D {wdl[0]}/{wdl[1]}/{wdl[2]}) · Elo A−B {d:+.0f} [{dlo:+.0f}, {dhi:+.0f}]"
                  + (f" · LLR {llr:+.2f}/±{bound:.2f}" if sprt else "") + f" · fins {why}", flush=True)
            if sprt and len(pairs) >= 16 and abs(llr) >= bound:
                verdict = "H1 (A meilleur)" if llr > 0 else "H0 (pas de gain prouvé)"
                for x in futs:
                    x.cancel()
                break
    d, dlo, dhi = elo_from_score(score / played, played)
    print("final", json.dumps(dict(games=played, score_a=score, wdl=wdl, elo_diff=d, elo_ci95=[dlo, dhi], tc=a.tc,
                                   llr=round(llr, 2) if sprt else None, verdict=verdict, ends=why), ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
