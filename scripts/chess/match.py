#!/usr/bin/env python3
"""Match entre deux checkpoints (Kern 0 contre Max, Nano formé par Max contre Nano témoin…).

    python scripts/chess/match.py --a <a.pt> --b <b.pt> --games 200 --nodes-a 48 --nodes-b 48 \
        --openings <openings.json> --sprt 0,40

Mêmes règles que le départage de learn.py : ouvertures du livre par PAIRES (même ligne, couleurs
inversées), réglages de jeu de la boucle (style agressif, contempt 0,2), SPRT sur les scores de paires.
Deux budgets de nœuds séparés : un réseau 4× plus lourd se juge à nœuds égaux (qualité par position) ET
à temps égal (ce qu'un joueur voit) — le temps moyen par coup de chacun est affiché pour régler le second.
Sans --sprt : toutes les parties sont jouées. Sortie : une ligne JSON finale (score de A).
"""
import argparse
import json
import math
import os
import random
import sys
import time

import chess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from play import Net, model_move, elo_from_score  # noqa: E402
from learn import play_game, pair_openings, score_for, sprt_llr  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--a", required=True)
    ap.add_argument("--b", required=True)
    ap.add_argument("--loops-a", type=int)
    ap.add_argument("--loops-b", type=int)
    ap.add_argument("--nodes-a", type=int, default=48)
    ap.add_argument("--nodes-b", type=int, default=48)
    ap.add_argument("--games", type=int, default=200)
    ap.add_argument("--openings", required=True)
    ap.add_argument("--book-plies", default="8,16")
    ap.add_argument("--sprt", help="« elo0,elo1 » pour A : arrêt dès que la preuve suffit (plancher 16 paires)")
    ap.add_argument("--think", type=int, default=1)
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()
    rng = random.Random(a.seed)
    random.seed(a.seed)
    op = json.load(open(a.openings))
    lo, hi = (int(x) for x in a.book_plies.split(","))
    nets = {k: Net(p, loops=l, threads=a.threads, aggression=1.0) for k, p, l in (("a", a.a, a.loops_a), ("b", a.b, a.loops_b))}
    nodes = {"a": a.nodes_a, "b": a.nodes_b}
    spent = {"a": [0.0, 0], "b": [0.0, 0]}

    def mover(k):
        def f(board):
            t = time.perf_counter()
            mv = model_move(nets[k], board, nodes[k], 0.2, a.think)
            spent[k][0] += time.perf_counter() - t
            spent[k][1] += 1
            return mv
        return f

    sprt = [float(x) for x in a.sprt.split(",")] if a.sprt else None
    bound = math.log(0.95 / 0.05)
    starts = pair_openings(op, rng, a.games, 0, lo, hi, 12)
    score, pairs, llr, played, wdl, verdict = 0.0, [], 0.0, 0, [0, 0, 0], None
    for g in range(a.games):
        a_white = g % 2 == 0
        line, _ = starts[g]
        res, _, _ = play_game(mover("a" if a_white else "b"), mover("b" if a_white else "a"), nets["a"], start=line)
        pt = score_for(res, a_white)
        score += pt
        wdl[0 if pt == 1 else 1 if pt == 0.5 else 2] += 1
        played = g + 1
        if g % 2 == 1:
            pairs.append((last + pt) / 2)
            llr = sprt_llr(pairs, *sprt) if sprt else 0.0
            print(f"partie {played}/{a.games} · A {score}/{played} · +{wdl[0]} ={wdl[1]} -{wdl[2]}" + (f" · llr {llr:.2f}/{bound:.2f}" if sprt else ""), flush=True)
            if sprt and len(pairs) >= 16 and abs(llr) >= bound:
                verdict = llr > 0
                break
        last = pt
    d, dlo, dhi = elo_from_score(score / played, played)
    print("final", json.dumps(dict(games=played, score_a=score, wdl=wdl, elo_diff=d, elo_ci95=[dlo, dhi], nodes=nodes,
                                   sec_per_move={k: round(v[0] / max(v[1], 1), 3) for k, v in spent.items()},
                                   sprt=sprt, llr=round(llr, 2), verdict=verdict)), flush=True)


if __name__ == "__main__":
    main()
