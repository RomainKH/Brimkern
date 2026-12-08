#!/usr/bin/env python3
"""Le modèle contre Stockfish bridé (UCI_Elo), avec ou sans recherche — la mesure de force.

    python scripts/chess/play.py --ckpt <run>/best.pt --sf-elo 1320 --games 20 --nodes 400

  --nodes 0   : politique seule (le coup le plus probable parmi les coups légaux) — le réseau nu.
  --nodes N   : MCTS (PUCT) de N évaluations par coup, politique en a priori, valeur en feuille.
Le modèle tourne sur le CPU (--threads, 2 par défaut) pour ne pas disputer le GPU à un entraînement.
Stockfish : 1 fil, UCI_LimitStrength + UCI_Elo (minimum 1320), --sf-time secondes par coup.
Couleurs alternées ; les 2 premiers coups de chaque camp sont tirés de la politique (température 1)
pour que les parties ne se répètent pas.

Sorties (--out) : games.pgn, positions.fen (toutes les positions atteintes — la matière de la boucle
d'apprentissage, cf. learn.py), summary.json (score, écart Elo estimé et son intervalle à 95 %).
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time

import chess
import chess.engine
import chess.pgn
import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model import ChessNet  # noqa: E402


def encode_board(board: chess.Board):
    """Même encodage que prepare.py : point de vue du trait, échiquier retourné pour les noirs."""
    white = board.turn == chess.WHITE
    flip = 0 if white else 56
    pieces = np.zeros(64, dtype=np.int64)
    for s, p in board.piece_map().items():
        pieces[s ^ flip] = p.piece_type + (0 if p.color == board.turn else 6)
    me, opp = board.turn, not board.turn
    castle = (board.has_kingside_castling_rights(me) | board.has_queenside_castling_rights(me) << 1
              | board.has_kingside_castling_rights(opp) << 2 | board.has_queenside_castling_rights(opp) << 3)
    ep = (board.ep_square ^ flip) if (board.ep_square is not None and board.has_legal_en_passant()) else 64
    return pieces, castle, ep, flip


# ── Finir les parties (ROADMAP § 31) : une partie gagnée, le réseau dit « ~100 % » pour presque tous
# les coups — rien ne lui dit lequel PROGRESSE, il tourne en rond (mats de roi nu en 75 coups,
# nulles par répétition à +8). Trois remèdes de recherche, désactivables (endgame=False) pour le banc. ──

def mating_material(board, color):
    pm = [p for p in board.piece_map().values() if p.color == color]
    types = [p.piece_type for p in pm]
    minors = types.count(chess.BISHOP) + types.count(chess.KNIGHT)
    return chess.QUEEN in types or chess.ROOK in types or (minors >= 2 and chess.BISHOP in types)


VALUES = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9}


def progress_value(board, v):
    """Position GAGNÉE (|v| ≥ 0,9) : la valeur du réseau est saturée (~1 pour presque tous les coups),
    la recherche ne distingue plus « gagner vite » de « gagner lentement ». On la remplace par une
    valeur rangée par le PROGRÈS, dans [0,80 ; 0,95] (un mat, 0,96-1,0, reste au-dessus) :
      rapport de matériel (gagnant − perdant) / total — prendre et simplifier quand on mène ;
      avancée des pions du gagnant vers la promotion ;
      roi adverse vers le bord + NOTRE ROI QUI S'APPROCHE — poids fort dès que l'adversaire n'a plus
      que des pions ou une pièce mineure (partie D+R contre R+P de Romain, 2026-11-25 : 68 coups
      d'échecs à la dame, roi resté loin) ;
      compteur des 50 coups : la valeur baisse quand il monte — une prise ou un coup de pion, qui le
      remettent à zéro, sont recherchés au lieu de tourner en rond.
    Du point de vue du trait ; v inchangé sous le seuil."""
    if abs(v) < 0.9:
        return v
    winner = board.turn if v > 0 else not board.turn
    loser = not winner
    pm = board.piece_map()
    wm = sum(VALUES.get(p.piece_type, 0) for p in pm.values() if p.color == winner)
    lm = sum(VALUES.get(p.piece_type, 0) for p in pm.values() if p.color == loser)
    ratio = (wm - lm) / (wm + lm + 1)
    pawns = [s for s, p in pm.items() if p.color == winner and p.piece_type == chess.PAWN]
    adv = sum((chess.square_rank(s) if winner == chess.WHITE else 7 - chess.square_rank(s)) - 1 for s in pawns) / (5 * len(pawns)) if pawns else 0.0
    lk, wk = board.king(loser), board.king(winner)
    f, r = chess.square_file(lk), chess.square_rank(lk)
    center = max(3 - f, f - 4) + max(3 - r, r - 4)
    kd = abs(chess.square_file(wk) - f) + abs(chess.square_rank(wk) - r)
    king = 0.5 * center / 6 + 0.5 * (14 - kd) / 13
    if lm == 0 and mating_material(board, winner):
        progress = 0.3 * ratio + 0.7 * king                      # roi nu : mener le roi au bord
    elif lm <= 3:
        progress = 0.4 * ratio + 0.2 * adv + 0.4 * king          # pions / une mineure : le roi aide
    else:
        progress = 0.5 * ratio + 0.3 * adv + 0.2 * king
    shaped = 0.80 + 0.15 * max(0.0, min(1.0, progress)) - 0.05 * min(board.halfmove_clock, 100) / 100
    return shaped if v > 0 else -shaped


def mate_in_1(board):
    for m in board.legal_moves:
        board.push(m)
        mate = board.is_checkmate()
        board.pop()
        if mate:
            return m
    return None


def mate_in_2(board):
    """Mat forcé en 2 (recherche exacte). Coûteux au milieu de partie : réservé aux finales."""
    for m in board.legal_moves:
        board.push(m)
        if board.is_checkmate():
            board.pop()
            return m
        replies = list(board.legal_moves)
        ok = bool(replies)
        for rep in replies:
            board.push(rep)
            hit = mate_in_1(board) is not None
            board.pop()
            if not hit:
                ok = False
                break
        board.pop()
        if ok:
            return m
    return None


class Net:
    # aggression : les prises et les échecs voient leur a priori multiplié par (1 + aggression) — la
    # recherche explore d'abord les coups d'attaque (style, cf. ROADMAP § 31). 0 = le réseau tel quel.
    # endgame : remèdes de fin de partie (valeur façonnée contre un roi nu, mats courts préférés).
    # aggr_all : ancien comportement (bonus même en position gagnée) — bras témoin du banc de conversion.
    def __init__(self, ckpt, loops=None, threads=2, aggression=0.0, endgame=True, aggr_all=False):
        self.aggression, self.endgame, self.aggr_all = aggression, endgame, aggr_all
        self._cache = {}  # (loops, fen4) -> (moves, base_pr, raw_value), borné à 4096 entrées
        torch.set_num_threads(threads)
        ck = torch.load(ckpt, map_location="cpu")
        self.model = ChessNet(**ck["cfg"])
        self.model.load_state_dict(ck["state"])
        self.model.set_ternary(bool(ck.get("ternary")))
        self.model.eval()
        self.loops = loops or ck.get("loops", 6)

    @staticmethod
    def _fen_key(board):
        # 4 premiers champs FEN (pièces, trait, roques, en-passant) : détermine la sortie du réseau.
        return " ".join(board.fen().split(" ", 4)[:4])

    def _finish_eval(self, b, moves, base_pr, value):
        pr = base_pr
        if self.aggression > 0 and (self.aggr_all or abs(value) < 0.9):
            pr = base_pr * np.array([1 + self.aggression if (b.is_capture(m) or b.gives_check(m)) else 1.0 for m in moves])
            pr /= pr.sum()
        if self.endgame:
            value = progress_value(b, value)
        return (moves, pr, value)

    @torch.no_grad()
    def evaluate(self, boards):
        """→ [(coups légaux, a priori), valeur ∈ [−1, 1] du point de vue du trait] par position."""
        out = [None] * len(boards)
        miss = []
        for i, b in enumerate(boards):
            k = (self.loops, self._fen_key(b))
            hit = self._cache.get(k)
            if hit is not None:
                moves, base_pr, raw_val = hit
                out[i] = self._finish_eval(b, moves, base_pr, raw_val)
            else:
                miss.append((i, b, k))
        if miss:
            enc = [encode_board(b) for _, b, _ in miss]
            p = torch.from_numpy(np.stack([e[0] for e in enc]))
            c = torch.tensor([e[1] for e in enc])
            e = torch.tensor([x[2] for x in enc])
            logits, v = self.model(p, c, e, self.loops)
            for j, (i, b, k) in enumerate(miss):
                flip = enc[j][3]
                moves = list(b.legal_moves)
                idx = [((m.from_square ^ flip) * 64 + (m.to_square ^ flip)) for m in moves]
                lg = logits[j, idx].numpy().astype(np.float64)
                for m_i, m in enumerate(moves):
                    if m.promotion and m.promotion != chess.QUEEN:
                        lg[m_i] -= 6.0
                base_pr = np.exp(lg - lg.max())
                base_pr /= base_pr.sum()
                raw_val = float(2 * torch.sigmoid(v[j]) - 1)
                if len(self._cache) >= 4096:
                    self._cache.pop(next(iter(self._cache)))
                self._cache[k] = (moves, base_pr, raw_val)
                out[i] = self._finish_eval(b, moves, base_pr, raw_val)
        return out


class Node:
    __slots__ = ("prior", "N", "W", "children", "moves")

    def __init__(self, prior):
        self.prior, self.N, self.W, self.children, self.moves = prior, 0, 0.0, None, None


def terminal_value(board):
    """Valeur pour le trait si la partie est finie dans l'arbre, sinon None."""
    if board.is_checkmate():
        return -1.0
    if board.is_stalemate() or board.is_insufficient_material() or board.halfmove_clock >= 100 or board.is_repetition(2):
        return 0.0
    return None


def mcts(net, board, nodes, batch=8, c_puct=1.5, fpu=0.2, contempt=0.0, mate_discount=0.0, deadline=None, root=None):
    # deadline (time.perf_counter) : la recherche s'arrête là même si `nodes` n'est pas atteint — sous une
    # pendule, le CPU d'une e2-micro varie de ×8 d'un coup à l'autre (crédits de rafale), un budget de
    # nœuds seul y faisait déborder 1 coup sur 10 (ROADMAP § 31, 2026-12-07). Sans deadline : inchangé.
    # contempt : une nulle dans l'arbre vaut −contempt pour le camp qui cherche (et +contempt pour
    # l'adversaire) — le moteur évite les simplifications et les répétitions, il joue pour gagner.
    # root : un sous-arbre déjà cherché POUR CETTE POSITION (réutilisation d'un coup à l'autre, uci.py
    # --reuse) ; `nodes` est alors le TOTAL de visites visé, celles déjà là comprises — un sous-arbre
    # assez gros rend le coup sans chercher, comme un humain qui avait prévu la réponse.
    root_turn = board.turn
    if root is None or root.children is None:
        root = Node(1.0)
        (moves, pr, _), = net.evaluate([board])
        root.moves, root.children = moves, [Node(float(x)) for x in pr]
        root.N = 1
    done = start = root.N - 1
    while done < nodes:
        if deadline is not None and done > start and time.perf_counter() >= deadline:
            break
        pending = []
        for _ in range(min(batch, nodes - done)):
            node, path, pushed, tv = root, [root], 0, None
            while node.children is not None:
                sq = math.sqrt(node.N)
                parent_q = -(node.W / node.N) if node.N else 0.0
                best, bi = -1e9, 0
                for i, ch in enumerate(node.children):
                    q = (ch.W / ch.N) if ch.N else parent_q - fpu
                    u = q + c_puct * ch.prior * sq / (1 + ch.N)
                    if u > best:
                        best, bi = u, i
                board.push(node.moves[bi])
                pushed += 1
                node = node.children[bi]
                path.append(node)
                tv = terminal_value(board)
                if tv is not None:
                    if tv == 0.0 and contempt:
                        tv = -contempt if board.turn == root_turn else contempt
                    elif tv == -1.0 and mate_discount:
                        tv = -(1.0 - mate_discount * pushed)  # un mat plus proche vaut plus (≥ 0,96 à 20 demi-coups)
                    break
            # Perte virtuelle : les autres feuilles du lot évitent ce chemin.
            for n in path:
                n.N += 1
                n.W -= 1.0
            if tv is not None:
                pending.append((path, None, tv))
            else:
                pending.append((path, board.copy(stack=8), None))
            for _ in range(pushed):
                board.pop()
        to_eval = [(i, b) for i, (_, b, _) in enumerate(pending) if b is not None]
        evals = net.evaluate([b for _, b in to_eval]) if to_eval else []
        results = {}
        for (i, _), (moves, pr, v) in zip(to_eval, evals):
            leaf = pending[i][0][-1]
            if leaf.children is None:
                leaf.moves, leaf.children = moves, [Node(float(x)) for x in pr]
            results[i] = v
        for i, (path, _, tv) in enumerate(pending):
            v = results[i] if tv is None and i in results else tv
            # v est du point de vue du trait à la feuille ; le nœud feuille compte pour son parent.
            v = -v
            for n in reversed(path):
                n.N -= 1
                n.W += 1.0
                n.N += 1
                n.W += v
                v = -v
            done += 1
    visits = [ch.N for ch in root.children]
    return root.moves[int(np.argmax(visits))], root


ENGINES = os.path.expanduser("~/Desktop/autres/brimkern-chess/engines")
# storage.lczero.org/files/networks-contrib/ — sha256 bc27a6ca…f563406
LEELA_NET = "t1-256x10-distilled-swa-2432500.pb.gz"


def make_opponent(spec, sf_time=0.1):
    """Adversaire UCI depuis une étiquette — rend (nom, moteur, limite par coup).
      sf:<elo>              Stockfish bridé (UCI_LimitStrength, UCI_Elo ≥ 1320), sf_time s par coup
      maia:<1100..1900>     Maia (réseau lc0 entraîné à jouer comme un humain de ce niveau), 1 nœud
      leela:<nœuds>         Leela Chess Zero, réseau T1-256x10 distillé (transformeur, 37 Mo), N nœuds
                            par coup : ~30 ms le nœud sur 1 fil CPU (1 nœud = son instinct seul)
      ld2:<nœuds>           Leela, petit réseau LD2 (6,4 Mo), N nœuds par coup
      lc0:<poids>:<nœuds>   lc0 avec n'importe quels poids
    lc0 sur le CPU (BLAS, 1 fil) : le GPU reste à l'entraînement."""
    kind, _, rest = spec.partition(":")
    if kind == "sf":
        e = chess.engine.SimpleEngine.popen_uci("stockfish")
        e.configure({"Threads": 1, "Hash": 16, "UCI_LimitStrength": True, "UCI_Elo": int(rest)})
        return f"Stockfish {rest}", e, chess.engine.Limit(time=sf_time)
    if kind == "maia":
        w = os.path.join(ENGINES, f"maia-{rest}.pb.gz")
        e = chess.engine.SimpleEngine.popen_uci(["lc0", f"--weights={w}", "--backend=blas", "--threads=1"], stderr=subprocess.DEVNULL)
        return f"Maia {rest}", e, chess.engine.Limit(nodes=1)
    if kind == "leela":
        w = os.path.join(ENGINES, "leela", LEELA_NET)
        e = chess.engine.SimpleEngine.popen_uci(["lc0", f"--weights={w}", "--backend=blas", "--threads=1"], stderr=subprocess.DEVNULL)
        n = int(rest)
        return f"Leela ({n} nœud{'s' if n > 1 else ''})", e, chess.engine.Limit(nodes=n)
    if kind == "ld2":
        # LD2 (« Little Demon 2 », 6,4 Mo, storage.lczero.org/files/networks-contrib) : un réseau Leela
        # bien plus petit que T1-256x10 — le barreau entre Maia et Leela T1 (gen 6 : 0,5/20 contre T1).
        w = os.path.join(ENGINES, "leela", "LD2.pb.gz")
        e = chess.engine.SimpleEngine.popen_uci(["lc0", f"--weights={w}", "--backend=blas", "--threads=1"], stderr=subprocess.DEVNULL)
        n = int(rest)
        return f"Leela LD2 ({n} nœud{'s' if n > 1 else ''})", e, chess.engine.Limit(nodes=n)
    if kind == "lc0":
        w, _, nodes = rest.rpartition(":")
        e = chess.engine.SimpleEngine.popen_uci(["lc0", f"--weights={w}", "--backend=blas", "--threads=1"], stderr=subprocess.DEVNULL)
        return f"lc0 {os.path.basename(w)} {nodes}n", e, chess.engine.Limit(nodes=int(nodes))
    raise ValueError(f"adversaire inconnu : {spec}")


def model_move(net, board, nodes, contempt=0.0, think=1, think_q=0.2, think_share=0.5, deadline=None, think_deadline=None, stats=None,
               root=None, keep=False):
    """think > 1 : RÉFLÉCHIR PLUS dans les moments critiques — quand la recherche dit « je suis mieux »
    (Q du coup choisi ≥ think_q) mais hésite (ce coup a < think_share des visites), elle est refaite
    avec think × nodes. Mesure (gen 6, 7 coups où Kern 0 a jeté un avantage contre Leela, Stockfish
    prof. 12) : 200 nœuds en sauve 1/7, 800 nœuds 6/7 ; la règle en repère 5/7.
    deadline / think_deadline (pendule, cf. uci.py) bornent la recherche et sa reprise ; une reprise
    coupée avant d'avoir dépassé la première recherche ne la remplace pas. stats["nodes"] : nœuds
    NEUFS réellement cherchés (la vitesse mesurée par uci.py).
    keep (uci.py --reuse) : root = sous-arbre gardé du coup d'avant (ou None) ; la reprise des moments
    critiques PROLONGE le même arbre au lieu de repartir de zéro ; stats["root"] = l'arbre final, d'où
    uci.py garde le sous-arbre du coup joué. Sans keep : comportement d'origine (boucle, échelle)."""
    if net.endgame:
        m = mate_in_1(board)
        if m is None and len(board.piece_map()) <= 10:
            m = mate_in_2(board)
        if m is not None:
            return m
    if nodes <= 0:
        (moves, pr, _), = net.evaluate([board])
        return moves[int(np.argmax(pr))]
    md = 0.002 if net.endgame else 0.0
    n0 = root.N if (keep and root is not None and root.children is not None) else 1
    mv, root = mcts(net, board, nodes, contempt=contempt, mate_discount=md, deadline=deadline, root=root if keep else None)
    searched = root.N - n0
    if stats is not None:
        stats["reused"] = n0 - 1
    if think > 1:
        best = max(root.children, key=lambda c: c.N)
        total = sum(c.N for c in root.children)
        if best.N and best.W / best.N >= think_q and best.N < think_share * total:
            if keep:
                n1 = root.N
                mv, root = mcts(net, board, nodes * think, contempt=contempt, mate_discount=md, deadline=think_deadline, root=root)
                searched += root.N - n1
            else:
                mv2, root2 = mcts(net, board, nodes * think, contempt=contempt, mate_discount=md, deadline=think_deadline)
                searched += root2.N - 1
                if think_deadline is None or root2.N > root.N:
                    mv = mv2
    if stats is not None:
        stats["nodes"] = searched
        if keep:
            stats["root"] = root
    return mv


def sample_move(net, board, temp=1.0):
    (moves, pr, _), = net.evaluate([board])
    p = pr ** (1 / temp)
    p /= p.sum()
    return moves[int(np.random.choice(len(moves), p=p))]


def elo_from_score(score, n):
    s = min(max(score, 0.5 / n), 1 - 0.5 / n)
    diff = -400 * math.log10(1 / s - 1)
    se = math.sqrt(s * (1 - s) / n)
    lo, hi = min(max(s - 1.96 * se, 1e-3), 1 - 1e-3), min(max(s + 1.96 * se, 1e-3), 1 - 1e-3)
    return round(diff), round(-400 * math.log10(1 / lo - 1)), round(-400 * math.log10(1 / hi - 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--games", type=int, default=20)
    ap.add_argument("--nodes", type=int, default=400)
    ap.add_argument("--loops", type=int)
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--sf-elo", type=int, default=1320)
    ap.add_argument("--opponent", help="sf:<elo> | maia:<niveau> | lc0:<poids>:<nœuds> (remplace --sf-elo)")
    ap.add_argument("--aggression", type=float, default=0.0, help="bonus d'a priori des prises et échecs")
    ap.add_argument("--contempt", type=float, default=0.0, help="valeur négative d'une nulle pour brimkern")
    ap.add_argument("--sf-time", type=float, default=0.1)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()
    random.seed(a.seed)
    np.random.seed(a.seed)
    os.makedirs(a.out, exist_ok=True)
    net = Net(a.ckpt, a.loops, a.threads, a.aggression)
    opp_name, sf, opp_limit = make_opponent(a.opponent or f"sf:{a.sf_elo}", a.sf_time)
    pgn_f = open(os.path.join(a.out, "games.pgn"), "a")
    fen_f = open(os.path.join(a.out, "positions.fen"), "a")
    score = 0.0
    t0 = time.time()
    for g in range(a.games):
        model_white = g % 2 == 0
        board = chess.Board()
        while not board.is_game_over(claim_draw=True) and board.ply() < 400:
            fen_f.write(board.fen() + "\n")
            model_turn = (board.turn == chess.WHITE) == model_white
            if board.ply() < 4:
                mv = sample_move(net, board)
            elif model_turn:
                mv = model_move(net, board, a.nodes, a.contempt)
            else:
                mv = sf.play(board, opp_limit).move
            board.push(mv)
        res = board.result(claim_draw=True)
        pts = 0.5 if res in ("1/2-1/2", "*") else (1.0 if (res == "1-0") == model_white else 0.0)
        score += pts
        game = chess.pgn.Game.from_board(board)
        game.headers.update({"White": "brimkern" if model_white else opp_name,
                             "Black": opp_name if model_white else "brimkern",
                             "Event": f"nodes={a.nodes} sf_time={a.sf_time}"})
        print(game, file=pgn_f, end="\n\n")
        pgn_f.flush(); fen_f.flush()
        print(f"partie {g + 1}/{a.games} · {'blancs' if model_white else 'noirs'} · {res} · {board.ply()} demi-coups · "
              f"score {score}/{g + 1} · {time.time() - t0:.0f} s", flush=True)
    sf.quit()
    diff, lo, hi = elo_from_score(score / a.games, a.games)
    summary = dict(ckpt=a.ckpt, nodes=a.nodes, loops=net.loops, opponent=opp_name, sf_time=a.sf_time, games=a.games,
                   score=score, elo_diff=diff, elo_ci95=[lo, hi])
    json.dump(summary, open(os.path.join(a.out, "summary.json"), "w"), indent=1)
    print("résumé", json.dumps(summary), flush=True)


if __name__ == "__main__":
    main()
