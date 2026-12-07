#!/usr/bin/env python3
"""Kern 0 en moteur UCI, pour une interface d'échecs (Arena, Cute Chess, BanksiaGUI…) ou un compte BOT
Lichess (lichess-bot). Tout tournoi de moteurs (Computer Chess Championship de Chess.com, TCEC, listes
CCRL) demande un programme qui parle UCI : c'est la première marche.

    python scripts/chess/uci.py --weights <champion.pt>              # Kern 0
    python scripts/chess/uci.py --weights <nano.pt> --loops 4        # Kern 0 Nano

Recherche : la MCTS de play.py, réglée comme la boucle d'apprentissage (style agressif, contempt 0,2).
Nœuds par coup : `go nodes N` tel quel ; avec une pendule (`movetime`, `wtime`/`btime`…), vitesse mesurée
au démarrage puis remesurée à chaque coup × temps alloué (1/30 du temps restant + 3/4 de l'incrément)
× 0,8, bornée par l'option Nodes.
Sous une pendule, la recherche s'arrête aussi à l'échéance du temps alloué (le CPU du robot varie de ×8) ;
`stop` reste ignoré.
"""
import argparse
import os
import sys
import time

import chess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from play import Net, model_move  # noqa: E402


def nodes_for(args, board, speed, max_nodes):
    """Budget de nœuds d'un `go` UCI, et le temps alloué (None sans pendule) : (nœuds, secondes, restant)."""
    kv = {}
    it = iter(args)
    for k in it:
        if k in ("nodes", "movetime", "wtime", "btime", "winc", "binc", "movestogo", "depth"):
            kv[k] = int(next(it, "0"))
    left = None
    if "nodes" in kv:
        return max(1, kv["nodes"]), None, None
    if "movetime" in kv:
        secs = kv["movetime"] / 1000
    elif "wtime" in kv or "btime" in kv:
        side = "w" if board.turn == chess.WHITE else "b"
        left, inc = kv.get(f"{side}time", 0) / 1000, kv.get(f"{side}inc", 0) / 1000
        secs = left / max(kv.get("movestogo", 30), 1) + 0.75 * inc
        secs = min(secs, left * 0.5)
    else:
        return max_nodes, None, None
    return int(max(1, min(max_nodes, speed * secs * 0.8))), secs, left


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--weights", required=True)
    ap.add_argument("--loops", type=int, help="boucles du bloc (Nano : 4) ; par défaut celles du checkpoint")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--name", default="Kern 0")
    a = ap.parse_args()
    net = Net(a.weights, loops=a.loops, threads=a.threads, aggression=1.0)
    t = time.perf_counter()
    model_move(net, chess.Board(), 64, 0.2)  # vitesse mesurée sur une vraie recherche
    speed = 64 / (time.perf_counter() - t)
    board, max_nodes = chess.Board(), 800

    def out(line):
        sys.stdout.write(line + "\n")
        sys.stdout.flush()

    for raw in sys.stdin:
        tok = raw.split()
        if not tok:
            continue
        cmd = tok[0]
        if cmd == "uci":
            out(f"id name {a.name}")
            out("id author brimkern")
            out(f"option name Nodes type spin default {max_nodes} min 1 max 1000000")
            out("uciok")
        elif cmd == "isready":
            out("readyok")
        elif cmd == "setoption" and len(tok) >= 5 and tok[2].lower() == "nodes":
            max_nodes = max(1, int(tok[4]))
        elif cmd == "ucinewgame":
            board = chess.Board()
        elif cmd == "position":
            moves_at = tok.index("moves") if "moves" in tok else len(tok)
            board = chess.Board() if tok[1] == "startpos" else chess.Board(" ".join(tok[2:moves_at]))
            for u in tok[moves_at + 1:]:
                board.push_uci(u)
        elif cmd == "go":
            if board.is_game_over():
                out("bestmove 0000")
                continue
            n, secs, left = nodes_for(tok[1:], board, speed, max_nodes)
            t = time.perf_counter()
            # Sous une pendule, le TEMPS borne la recherche, pas seulement les nœuds : sur la e2-micro du
            # robot, la vitesse va de 19 à 161 nœuds/s (p10-p90, 7 712 coups) et chute de > 40 % d'un coup
            # au suivant une fois sur quatre ; un budget de nœuds tiré du coup précédent faisait déborder
            # 1 coup sur 10, qui mangeait un tiers du temps de la partie (806 parties, ROADMAP § 31).
            # Reprise des moments critiques (think) : jusqu'à 3 × l'allocation, sans passer 10 % du restant.
            deadline = think_deadline = None
            if secs is not None:
                deadline = t + secs
                think_deadline = t + max(secs, min(3 * secs, 0.1 * left)) if left is not None else deadline
            stats = {}
            mv = model_move(net, board, n, 0.2, think=4 if n * 4 <= max_nodes else 1,
                            deadline=deadline, think_deadline=think_deadline, stats=stats)
            dt = time.perf_counter() - t
            done = stats.get("nodes", 0)  # 0 : mat trouvé sans recherche — ne gonfle pas la vitesse
            out(f"info nodes {done} time {int(dt * 1000)} nps {int(done / max(dt, 1e-6))}")
            if done >= 64:  # la vitesse réelle (machine chargée, gros arbres) remplace peu à peu celle du démarrage
                speed = 0.5 * speed + 0.5 * done / max(dt, 1e-6)
            out(f"bestmove {mv.uci()}")
        elif cmd == "quit":
            return


if __name__ == "__main__":
    main()
