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
Réutilisation de l'arbre (par défaut ; --no-reuse = l'ancien moteur, bras témoin) : l'arbre survit d'un
coup à l'autre. Si l'adversaire joue une réponse que la recherche avait explorée, on repart de son
sous-arbre, et le budget de nœuds compte ce qui y est déjà : un coup prévu part vite, le temps gagné
revient à la pendule ; la reprise des moments critiques prolonge l'arbre au lieu de repartir de zéro.
Mesuré (uci-match.py, 15+0,15, 402 parties, SPRT [0, 30] accepté) : +37 Elo [+3, +72] (ROADMAP § 31).
"""
import argparse
import os
import sys
import time

import chess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from play import Net, model_move  # noqa: E402


def nodes_for(args, board, speed, max_nodes):
    """Budget de nœuds d'un `go` UCI, et le temps alloué (None sans pendule) : (nœuds, secondes, restant, incrément)."""
    kv = {}
    it = iter(args)
    for k in it:
        if k in ("nodes", "movetime", "wtime", "btime", "winc", "binc", "movestogo", "depth"):
            kv[k] = int(next(it, "0"))
    left = inc = None
    if "nodes" in kv:
        return max(1, kv["nodes"]), None, None, None
    if "movetime" in kv:
        secs = kv["movetime"] / 1000
    elif "wtime" in kv or "btime" in kv:
        side = "w" if board.turn == chess.WHITE else "b"
        left, inc = kv.get(f"{side}time", 0) / 1000, kv.get(f"{side}inc", 0) / 1000
        # Mort subite (sans incrément) : 1/40 du restant au lieu de 1/30 — rien ne rend le temps, et sur Lichess
        # chaque coup coûte en plus ~0,7 s de transport que le moteur ne voit pas (cf. main, reprise).
        secs = left / max(kv.get("movestogo", 30 if inc else 40), 1) + 0.75 * inc
        secs = min(secs, left * 0.5)
    else:
        return max_nodes, None, None, None
    return int(max(1, min(max_nodes, speed * secs * 0.8))), secs, left, inc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--weights", required=True)
    ap.add_argument("--loops", type=int, help="boucles du bloc (Nano : 4) ; par défaut celles du checkpoint")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--name", default="Kern 0")
    ap.add_argument("--reuse", dest="reuse", action="store_true", default=True, help="garder le sous-arbre du coup joué (défaut)")
    ap.add_argument("--no-reuse", dest="reuse", action="store_false", help="repartir d'un arbre neuf à chaque coup (bras témoin)")
    # Reprise ×4 dès que la recherche HÉSITE, quelle que soit l'évaluation (ROADMAP « Moins tomber dans les pièges ») :
    # 54 % des fautes en position étroite tombaient quand Kern 0 n'était pas mieux, là où l'ancienne règle
    # (Q ≥ 0,2 et part < 0,5, encore celle de model_move pour la boucle) ne reprenait jamais. Match
    # chronométré 15+0,15 contre elle : +80 Elo [+19, +146], SPRT [0, 30] accepté en 124 parties.
    ap.add_argument("--think-q", type=float, default=-1.0, help="reprise ×4 seulement si le Q du coup préféré ≥ cette valeur (−1 : quelle que soit l'évaluation ; ancienne règle : 0.2)")
    ap.add_argument("--think-share", type=float, default=0.6, help="… et si ce coup a moins de cette part des visites, l'hésitation (ancienne règle : 0.5)")
    a = ap.parse_args()
    net = Net(a.weights, loops=a.loops, threads=a.threads, aggression=1.0)
    t = time.perf_counter()
    model_move(net, chess.Board(), 64, 0.2)  # vitesse mesurée sur une vraie recherche
    speed = 64 / (time.perf_counter() - t)
    board, max_nodes = chess.Board(), 800
    # Sous-arbre du coup qu'on vient de jouer, et la partie (position de départ + coups) où il vaut.
    tree, tree_key = None, None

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
            tree, tree_key = None, None
        elif cmd == "position":
            moves_at = tok.index("moves") if "moves" in tok else len(tok)
            board = chess.Board() if tok[1] == "startpos" else chess.Board(" ".join(tok[2:moves_at]))
            for u in tok[moves_at + 1:]:
                board.push_uci(u)
        elif cmd == "go":
            if board.is_game_over():
                out("bestmove 0000")
                continue
            n, secs, left, inc = nodes_for(tok[1:], board, speed, max_nodes)
            t = time.perf_counter()
            # Sous une pendule, le TEMPS borne la recherche, pas seulement les nœuds : sur la e2-micro du
            # robot, la vitesse va de 19 à 161 nœuds/s (p10-p90, 7 712 coups) et chute de > 40 % d'un coup
            # au suivant une fois sur quatre ; un budget de nœuds tiré du coup précédent faisait déborder
            # 1 coup sur 10, qui mangeait un tiers du temps de la partie (806 parties, ROADMAP § 31).
            # Reprise des moments critiques (think) : jusqu'à 3 × l'allocation, sans passer 10 % du restant.
            deadline = think_deadline = None
            if secs is not None:
                deadline = t + secs
                # Sans incrément, la reprise (3 coups sur 4 depuis 2eca372) est bornée à 2 × l'allocation et 5 % du
                # restant : à 10 %, la pendule fondait de ~8 % par coup (600+0 du 09/12 perdu au temps au 65e coup,
                # position tenable).
                if left is None:
                    think_deadline = deadline
                elif not inc:
                    think_deadline = t + max(secs, min(2 * secs, 0.05 * left))
                else:
                    think_deadline = t + max(secs, min(3 * secs, 0.1 * left))
            stats = {}
            reuse_root = None
            if a.reuse and tree is not None and tree.children is not None:
                ms = board.move_stack
                if (board.root().fen(), ms[:-1]) == tree_key and ms and ms[-1] in tree.moves:
                    reuse_root = tree.children[tree.moves.index(ms[-1])]
            tree, tree_key = None, None
            mv = model_move(net, board, n, 0.2, think=4 if n * 4 <= max_nodes else 1,
                            think_q=a.think_q, think_share=a.think_share, deadline=deadline, think_deadline=think_deadline, stats=stats,
                            root=reuse_root, keep=a.reuse)
            r = stats.get("root")
            if r is not None and r.children is not None and mv in r.moves:
                tree, tree_key = r.children[r.moves.index(mv)], (board.root().fen(), list(board.move_stack) + [mv])
            dt = time.perf_counter() - t
            done = stats.get("nodes", 0)  # 0 : mat trouvé sans recherche — ne gonfle pas la vitesse
            out(f"info nodes {done} time {int(dt * 1000)} nps {int(done / max(dt, 1e-6))}")
            if a.reuse:
                out(f"info string reused {stats.get('reused', 0)}")
            if done >= 64:  # la vitesse réelle (machine chargée, gros arbres) remplace peu à peu celle du démarrage
                speed = 0.5 * speed + 0.5 * done / max(dt, 1e-6)
            out(f"bestmove {mv.uci()}")
        elif cmd == "quit":
            return


if __name__ == "__main__":
    main()
