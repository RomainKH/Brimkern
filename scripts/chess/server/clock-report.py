"""Gestion du temps du robot Lichess, lue dans ses PGN (pendules `%clk`), par cadence.

    python clock-report.py <dossier-pgn> [--since "2026-12-07 16:22"] [--until …] [--sf]

Le temps alloué d'un coup est recalculé comme `uci.py` le fait (1/30 du restant + ¾ de l'incrément,
plafonné à la moitié du restant) à partir de la pendule du coup précédent ; le temps passé est la
différence de pendule, incrément rendu. Deux seuils de dépassement : 2,5 × (celui du relevé de
référence du 2026-12-07, 806 parties) et 3,5 × (au-delà de ce que la réflexion sur un coup critique
s'autorise depuis 362b580 : 3 × l'allocation, plafonné à 10 % du restant). `--sf` fait juger par
Stockfish la position finale des défaites au temps (perdue de toute façon, ou pas).
Bornes en UTC, sur les en-têtes UTCDate/UTCTime de début de partie.
"""
import argparse
import collections
import os
import shutil

import chess
import chess.engine
import chess.pgn


def speed(base, inc):
    e = base + 40 * inc  # classement de Lichess
    return "bullet" if e < 180 else "blitz" if e < 480 else "rapid" if e < 1500 else "classical"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--user", default="kern-0")
    ap.add_argument("--since", default="", help='UTC, "AAAA-MM-JJ HH:MM"')
    ap.add_argument("--until", default="", help='UTC, "AAAA-MM-JJ HH:MM"')
    ap.add_argument("--sf", action="store_true", help="juger les défaites au temps avec Stockfish")
    a = ap.parse_args()
    since = a.since.replace("-", ".")
    until = a.until.replace("-", ".")

    sf = None
    if a.sf:
        path = shutil.which("stockfish")
        if not path:
            raise SystemExit("--sf : stockfish introuvable dans le PATH")
        sf = chess.engine.SimpleEngine.popen_uci(path)

    R = collections.defaultdict(lambda: {"games": 0, "score": 0.0, "opp": [], "losses": 0, "tf": [],
                                         "ratio": [], "spent": 0.0, "n": 0,
                                         "n25": 0, "t25": 0.0, "n35": 0, "t35": 0.0})
    first_ts = last_ts = None
    for name in sorted(os.listdir(a.dir)):
        if not name.endswith(".pgn"):
            continue
        with open(os.path.join(a.dir, name)) as f:
            g = chess.pgn.read_game(f)
        if g is None:
            continue
        h = g.headers
        ts = f"{h.get('UTCDate', '')} {h.get('UTCTime', '')[:5]}"
        if (since and ts < since) or (until and ts >= until):
            continue
        res = h.get("Result", "*")
        if res == "*" or "+" not in h.get("TimeControl", "") or h.get("Variant", "Standard") != "Standard":
            continue
        if a.user not in (h.get("White", "").lower(), h.get("Black", "").lower()):
            continue
        first_ts = min(first_ts or ts, ts)
        last_ts = max(last_ts or ts, ts)
        base, inc = map(int, h["TimeControl"].split("+"))
        r = R[speed(base, inc)]
        r["games"] += 1
        me = chess.WHITE if h["White"].lower() == a.user else chess.BLACK
        opp = h.get("BlackElo" if me == chess.WHITE else "WhiteElo", "?")
        if opp.isdigit():
            r["opp"].append(int(opp))
        won = res == ("1-0" if me == chess.WHITE else "0-1")
        lost = res == ("0-1" if me == chess.WHITE else "1-0")
        r["score"] += 1.0 if won else 0.5 if res == "1/2-1/2" else 0.0

        prev, first, board = float(base), True, g.board()
        for node in g.mainline():
            clk = node.clock()
            if board.turn == me and clk is not None:
                if not first:
                    alloc = min(prev / 30 + 0.75 * inc, prev * 0.5)
                    spent = prev + inc - clk
                    if alloc > 0.2:
                        r["ratio"].append(spent / alloc)
                        r["n"] += 1
                        r["spent"] += max(spent, 0.0)
                        if spent > 2.5 * alloc:
                            r["n25"] += 1
                            r["t25"] += spent
                        if spent > 3.5 * alloc:
                            r["n35"] += 1
                            r["t35"] += spent
                first, prev = False, clk
            board.push(node.move)
        if lost:
            r["losses"] += 1
            if "time" in h.get("Termination", "").lower():
                cp = None
                if sf:
                    info = sf.analyse(board, chess.engine.Limit(depth=16))
                    cp = info["score"].pov(me).score(mate_score=10000)
                r["tf"].append(cp)
    if sf:
        sf.quit()

    total = sum(r["games"] for r in R.values())
    print(f"{total} parties de {a.user}, du {first_ts} au {last_ts} UTC")
    for sp in ("bullet", "blitz", "rapid", "classical"):
        r = R.get(sp)
        if not r or not r["games"]:
            continue
        opp = sum(r["opp"]) / len(r["opp"]) if r["opp"] else float("nan")
        print(f"\n{sp} : {r['games']} parties, score {r['score'] / r['games'] * 100:.1f} %, "
              f"adversaire moyen {opp:.0f}, défaites au temps {len(r['tf'])} / {r['losses']} défaites "
              f"({len(r['tf']) / r['games'] * 100:.1f} % des parties)")
        if r["n"]:
            q = sorted(r["ratio"])
            pct = lambda p: q[int(p * (len(q) - 1))]
            print(f"  {r['n']} coups · temps passé / alloué : médiane {pct(.5):.2f}, p90 {pct(.9):.2f}")
            for k, s in (("25", "2,5"), ("35", "3,5")):
                print(f"  coups au-delà de {s} × l'allocation : {r['n' + k] / r['n'] * 100:.1f} %, "
                      f"{r['t' + k] / max(r['spent'], 1e-9) * 100:.0f} % du temps consommé")
        tf = [c for c in r["tf"] if c is not None]
        if tf:
            print(f"  défaites au temps, position finale pour {a.user} (Stockfish, prof. 16) : "
                  f"gagnante ≥ +2 : {sum(c >= 200 for c in tf)}, tenable : {sum(-200 < c < 200 for c in tf)}, "
                  f"perdue ≤ −2 : {sum(c <= -200 for c in tf)}")


if __name__ == "__main__":
    main()
