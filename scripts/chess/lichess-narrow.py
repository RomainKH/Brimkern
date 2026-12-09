#!/usr/bin/env python3
"""Qui craque dans les positions ÉTROITES : Kern 0 ou ses adversaires Lichess ?

Pour chaque position de ses parties Lichess déjà annotées par Stockfish (profondeur 12, 5 candidats :
tampon de la boucle + parties de lichess-annotate.py), on compte les BONS coups (candidats à moins de
10 points de probabilité de gain du meilleur) et on regarde si le coup JOUÉ est une faute (perte
≥ 10 points, la règle de learn.py). Valeur du coup joué : celle du candidat s'il est parmi les 5,
sinon 1 − valeur de la position d'après (annotée elle aussi), sinon la position est ignorée.

    python scripts/chess/lichess-narrow.py --pgn <games-vm> --bin <work>/buffer/train.bin \
        --bin <work>/lichess-ready [--user kern-0]

Seules comptent les parties annotées à 80 % au moins (--min-coverage) : sinon les ouvertures communes
font entrer des centaines de parties par leurs seuls premiers coups.

Lecture du 2026-12-09 (247 parties, 19 514 coups, adversaires tous robots, champion d'avant la gen 14) :
dans une position à UN seul bon coup, Kern 0 fait une faute 18 % du temps [16-21], ses adversaires
9 % [7-11] ; face aux robots mieux classés (> +100) : Kern 0 21 %, eux 5 %. Seuls les robots moins
bien classés (< −100, ~1 partie sur 6) craquent plus que lui : 22 % [14-32] contre 8 % [4-12].
Chercher la complexité en général coûterait : pas de mode « pièges » (ROADMAP § 31).
"""
import argparse
import collections
import glob
import json
import os
import random

import chess
import chess.pgn

MIST = 0.10


def key(board):
    white = board.turn == chess.WHITE
    flip = 0 if white else 56
    rec = bytearray(66)
    for s, p in board.piece_map().items():
        rec[s ^ flip] = p.piece_type + (0 if p.color == board.turn else 6)
    me, opp = board.turn, not board.turn
    rec[64] = (board.has_kingside_castling_rights(me) | board.has_queenside_castling_rights(me) << 1
               | board.has_kingside_castling_rights(opp) << 2 | board.has_queenside_castling_rights(opp) << 3)
    rec[65] = (board.ep_square ^ flip) if (board.ep_square is not None and board.has_legal_en_passant()) else 64
    return bytes(rec)


def load(paths):
    d = {}
    files = []
    for p in paths:
        files += sorted(glob.glob(os.path.join(p, "**", "*.bin"), recursive=True)) if os.path.isdir(p) else [p]
    for f in files:
        data = open(f, "rb").read()
        for i in range(0, len(data) - len(data) % 82, 82):
            r = data[i:i + 82]
            d.setdefault(r[:66], r)
    return d, len(files)


def cands(r):
    out = []
    for i in range(5):
        o = 67 + 3 * i
        if r[o] == 255:
            break
        f, t, v = r[o], r[o + 1], r[o + 2]
        out.append(((f & 63), t, 1.0 if f & 64 else v / 255))
    return out


def cat(good):
    return "1" if good == 1 else "2" if good == 2 else "3-4" if good <= 4 else "5+"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pgn", required=True)
    ap.add_argument("--bin", action="append", required=True)
    ap.add_argument("--user", default="kern-0")
    ap.add_argument("--min-best", type=float, default=0.15, help="positions où une faute est possible")
    ap.add_argument("--boot", type=int, default=2000)
    ap.add_argument("--min-coverage", type=float, default=0.8, help="part des positions de la partie qui doit être annotée")
    ap.add_argument("--json")
    a = ap.parse_args()
    recs, nfiles = load(a.bin)
    print(f"{len(recs)} positions annotées ({nfiles} fichiers)")

    games = []  # par partie : liste de (camp, catégorie, faute, groupe adverse)
    seen_ids, skipped = set(), collections.Counter()
    for name in sorted(os.listdir(a.pgn)):
        if not name.endswith(".pgn"):
            continue
        with open(os.path.join(a.pgn, name), encoding="utf-8", errors="replace") as f:
            g = chess.pgn.read_game(f)
        if g is None:
            continue
        h = g.headers
        gid = h.get("GameId") or name
        if gid in seen_ids or h.get("Result", "*") == "*" or h.get("Variant", "Standard") != "Standard" or "FEN" in h:
            continue
        seen_ids.add(gid)
        me = chess.WHITE if h.get("White", "").lower() == a.user.lower() else chess.BLACK
        opp_side = "Black" if me == chess.WHITE else "White"
        try:
            diff = int(h.get(opp_side + "Elo")) - int(h.get(("White" if me == chess.WHITE else "Black") + "Elo"))
        except (TypeError, ValueError):
            diff = None
        strength = None if diff is None else "plus fort (> +100)" if diff > 100 else "plus faible (< −100)" if diff < -100 else "comparable (±100)"
        kind = "robot" if h.get(opp_side + "Title") == "BOT" else "humain"
        rows = []
        b = g.board()
        total = annotated = 0
        for mv in g.mainline_moves():
            total += 1
            annotated += key(b) in recs
            b.push(mv)
        if not total or annotated / total < a.min_coverage:
            skipped["parties peu annotées"] += 1
            continue
        b = g.board()
        for mv in g.mainline_moves():
            r = recs.get(key(b))
            if r is None or b.legal_moves.count() < 2:
                skipped["non annotée ou coup forcé"] += 1
                b.push(mv)
                continue
            white = b.turn == chess.WHITE
            flip = 0 if white else 56
            cs = cands(r)
            best = max(v for _, _, v in cs)
            f, t = mv.from_square ^ flip, mv.to_square ^ flip
            val = next((v for cf, ct, v in cs if (cf, ct) == (f, t)), None)
            side = "Kern 0" if b.turn == me else "adversaire"
            b.push(mv)
            if val is None:
                if b.is_checkmate():
                    val = 1.0
                elif b.is_game_over():
                    val = 0.5
                else:
                    rn = recs.get(key(b))
                    if rn is None:
                        skipped["coup hors des 5, position suivante non annotée"] += 1
                        continue
                    val = 1.0 - max(v for _, _, v in cands(rn))
            if best < a.min_best:
                skipped["déjà perdue"] += 1
                continue
            good = sum(1 for _, _, v in cs if best - v < MIST)
            rows.append((side, cat(good), best - val >= MIST, strength, kind))
        if rows:
            games.append(rows)

    cats = ["1", "2", "3-4", "5+"]
    groups = {"Kern 0": lambda r: r[0] == "Kern 0", "adversaires": lambda r: r[0] == "adversaire"}
    for s in ["plus fort (> +100)", "comparable (±100)", "plus faible (< −100)"]:
        groups[f"adv. {s}"] = (lambda s: lambda r: r[0] == "adversaire" and r[3] == s)(s)
    for s in ["plus fort (> +100)", "comparable (±100)", "plus faible (< −100)"]:
        groups[f"Kern 0 face à adv. {s.split(' (')[0]}"] = (lambda s: lambda r: r[0] == "Kern 0" and r[3] == s)(s)
    print("adversaires humains :", sum(r[4] == "humain" for x in games for r in x if r[0] == "adversaire"), "coups")

    def table(gs):
        out = {}
        for gname, sel in groups.items():
            for c in cats:
                n = e = 0
                for rows in gs:
                    for r in rows:
                        if sel(r) and r[1] == c:
                            n += 1
                            e += r[2]
                out[(gname, c)] = (e, n)
        return out

    base = table(games)
    rnd = random.Random(1)
    boots = collections.defaultdict(list)
    for _ in range(a.boot):
        t = table([games[rnd.randrange(len(games))] for _ in games])
        for gname in groups:
            for c in cats:
                e, n = t[(gname, c)]
                boots[(gname, c)].append(e / n if n else float("nan"))
            e1, n1 = t[(gname, "1")]
            e5, n5 = t[(gname, "5+")]
            if n1 and n5 and e5:
                boots[(gname, "ratio")].append((e1 / n1) / (e5 / n5))

    def ci(xs):
        xs = sorted(x for x in xs if x == x)
        return (xs[int(0.025 * len(xs))], xs[int(0.975 * len(xs)) - 1]) if xs else (float("nan"),) * 2

    nb = sum(len(x) for x in games)
    print(f"{len(games)} parties, {nb} coups mesurés · ignorés : {dict(skipped)}")
    print(f"taux de FAUTES (perte ≥ {MIST:.0%}) selon le nombre de bons coups disponibles, IC 95 % par rééchantillonnage des parties")
    hdr = f"{'':26}" + "".join(f"{('bons coups : ' + c):>24}" for c in cats) + f"{'étroite / large':>20}"
    print(hdr)
    res = {}
    for gname in groups:
        line = f"{gname:26}"
        for c in cats:
            e, n = base[(gname, c)]
            lo, hi = ci(boots[(gname, c)])
            line += f"{(f'{e / n:5.1%} [{lo:.0%}-{hi:.0%}] n={n}' if n else '—'):>24}"
            res[f"{gname}|{c}"] = dict(errors=e, n=n, rate=e / n if n else None, ci=[lo, hi])
        e1, n1 = base[(gname, "1")]
        e5, n5 = base[(gname, "5+")]
        if n1 and n5 and e5:
            lo, hi = ci(boots[(gname, "ratio")])
            line += f"{f'×{(e1 / n1) / (e5 / n5):.1f} [{lo:.1f}-{hi:.1f}]':>20}"
            res[f"{gname}|ratio"] = dict(ratio=(e1 / n1) / (e5 / n5), ci=[lo, hi])
        print(line)
    print("part des positions étroites (1 bon coup) rencontrées :",
          {s: f"{sum(r[1] == '1' for x in games for r in x if r[0] == s) / max(1, sum(r[0] == s for x in games for r in x)):.1%}"
           for s in ["Kern 0", "adversaire"]})
    if a.json:
        json.dump(dict(games=len(games), moves=nb, skipped=dict(skipped), table=res), open(a.json, "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
