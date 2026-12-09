#!/usr/bin/env python3
"""La boucle d'apprentissage : le modèle apprend de CHAQUE partie qu'il joue.

    python scripts/chess/learn.py --base <run>/best.pt --data <prepare.py> --work <dossier> --generations 5
    python scripts/chess/learn.py ... --pgn mes-parties.pgn       # + les parties jouées sur /chess

Une génération :
  1. JOUER — N parties contre un barreau de l'ÉCHELLE (--ladder : Stockfish bridé, UCI_Elo 1320 →
     3190) ; le barreau s'ajuste pour que les parties restent SERRÉES (score > 60 % → barreau
     suivant, < 40 % → précédent, ±2 au-delà de 85 % / en deçà de 15 %), plus les parties PGN
     fournies (celles jouées sur la page). L'objectif est de BATTRE Stockfish : le score de ces
     parties est la courbe qui compte, la ressemblance aux coups de Stockfish n'est qu'un moyen.
     Plusieurs échelles séparées par « ; » (ex. Stockfish puis Leela Chess Zero) : une génération
     chacune à tour de rôle, chaque échelle garde son propre barreau (--rung 0,3).
     OUVERTURES (--openings, openings.py) : chaque PAIRE de parties (Kern 0 Blancs puis Noirs) part
     d'une même ouverture du livre des grands joueurs, vérifié par Stockfish, ou du début d'une partie
     célèbre (--iconic-pairs). Sans livre, les 4 premiers demi-coups sont tirés de la politique.
  2. ANNOTER — chaque position atteinte est analysée par Stockfish à pleine force (profondeur
     --depth, multi-PV 5) et encodée comme les données de pré-entraînement (prepare.record). Le
     résultat d'une partie seule est un signal trop pauvre ; ce sont les positions où le modèle se
     trompe, corrigées par le moteur, qui le font progresser (DAgger). Chaque coup JOUÉ par brimkern
     est noté : une ERREUR (perte de probabilité de gain ≥ --mistake) est écrite --mistake-weight
     fois dans le tampon — ce sont ces coups-là qui perdent les parties. Erreurs par partie et perte
     moyenne par coup sont journalisées : la qualité de jeu face à Stockfish, génération après
     génération.
  3. RÉENTRAÎNER — depuis le champion, sur un mélange (--extra-frac) des positions annotées de TOUTES
     les générations et des données de base (pour ne pas oublier le reste).
  4. DÉPARTAGER — match candidat contre champion ; le candidat ne remplace le champion que s'il marque
     au moins --gate (55 % par défaut, comme AlphaZero).
PARTIES LICHESS du robot (--lichess) : avec --lichess-ready, elles arrivent DÉJÀ annotées par
lichess-annotate.py, qui tourne à côté (mêmes règles d'annotation, dès que la partie est finie) ;
chaque génération en verse au plus --lichess-max-games, les plus récentes d'abord. L'ancien mode
(--lichess-pgn/--lichess-pull) les annotait dans la génération, 36 à 83 min de plus par génération.
Chaque génération est journalisée dans <work>/history.jsonl : c'est la courbe de progression MESURÉE.
Doux pour la machine : modèle sur 2 fils CPU, Stockfish sur 1 fil, entraînement en arrière-plan
(taskpolicy -b, mémoire bornée, rapport cyclique — cf. train.py).
"""
import argparse
import collections
import json
import math
import os
import random
import shutil
import subprocess
import sys
import time

import chess
import chess.engine
import chess.pgn
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from play import Net, elo_from_score, make_opponent, model_move, sample_move  # noqa: E402
from prepare import record, winprob  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
PLAYER = "Kern 0"  # le nom du modèle d'échecs de brimkern dans les parties (choisi par Romain le 2026-11-26)


def play_game(white, black, net_for_opening, max_ply=400, on_move=None, start=None):
    """white / black : board → coup. `start` : coups imposés aux deux camps (une ouverture du livre ou
    le début d'une partie célèbre, --openings) ; sans livre, les 2 premiers coups de chaque camp sont
    tirés de la politique (température 1) pour varier les ouvertures. Rend (résultat, FEN atteintes,
    échiquier). on_move(board) : appelé après chaque coup (suivi en direct, live.json)."""
    board = chess.Board()
    fens = []
    if on_move:
        on_move(board)
    for mv in start or []:
        fens.append(board.fen())
        board.push(mv)
        if on_move:
            on_move(board)
    while not board.is_game_over(claim_draw=True) and board.ply() < max_ply:
        fens.append(board.fen())
        if start is None and board.ply() < 4:
            mv = sample_move(net_for_opening, board)
        else:
            mv = (white if board.turn == chess.WHITE else black)(board)
        board.push(mv)
        if on_move:
            on_move(board)
    return board.result(claim_draw=True), fens, board


class Live:
    """État du direct, réécrit atomiquement dans <work>/live.json (lu par live.py / live.html)."""

    def __init__(self, work):
        self.path = os.path.join(work, "live.json")
        self.state = {}

    def set(self, **kw):
        self.state.update(kw, updated=time.time())
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.state, f)
        os.replace(tmp, self.path)

    def board(self, board, **kw):
        last = board.move_stack[-1].uci() if board.move_stack else None
        self.set(fen=board.fen(), moves=san_list(board), last=last, check=board.is_check(), **kw)


def san_list(board):
    san, b = [], chess.Board()
    for mv in board.move_stack:
        san.append(b.san(mv))
        b.push(mv)
    return san


def game_record(gen, i, kind, opp, as_white, res, board, date, opening=None):
    """Une partie en une ligne JSON (games.jsonl, publié par publish.py) : coups en SAN sans numéros,
    un quart plus léger qu'un PGN. `color` / `pts` : le camp et les points de brimkern (du
    candidat pendant le départage). `open` : d'où vient l'ouverture imposée (cf. opening_line)."""
    r = dict(gen=gen, i=i, kind=kind, opp=opp, color="w" if as_white else "b", res=res,
             pts=score_for(res, as_white), moves=" ".join(san_list(board)), date=date)
    if opening:
        r["open"] = opening
    return r


def opening_line(op, rng, lo, hi):
    """Une ouverture du livre des grands joueurs (openings.py) : à chaque position, un coup tiré selon
    le nombre de fois où il a été joué, jusqu'à lo..hi demi-coups ou la sortie du livre."""
    b, line, stars = chess.Board(), [], collections.Counter()
    target = rng.randint(lo, hi)
    while len(line) < target:
        moves = op["book"].get(b.epd())
        if not moves:
            break
        u, _, by = rng.choices(moves, weights=[m[1] for m in moves])[0]
        stars.update(by)
        line.append(chess.Move.from_uci(u))
        b.push(line[-1])
    return line, dict(src="book", n=len(line), by=[p for p, _ in stars.most_common(2)])


def iconic_line(op, rng, plies):
    """Le début d'une partie célèbre (l'Immortelle, la partie du siècle…) : les deux camps le rejouent."""
    g = rng.choice(op["iconic"])
    line = [chess.Move.from_uci(u) for u in g["uci"][:plies]]
    return line, dict(src="iconic", id=g["id"], n=len(line), game=f"{g['white']}–{g['black']}, {g['site']} {g['year']}",
                      name=dict(en=g["en"], fr=g["fr"]))


def pair_openings(op, rng, games, iconic_pairs, lo, hi, iconic_plies):
    """Une ouverture par PAIRE de parties (Kern 0 a les Blancs puis les Noirs dans la même) : l'ouverture
    ne favorise personne et le score mesure le jeu, pas le tirage. Sans livre : None (tirage historique)."""
    if not op:
        return [(None, None)] * games
    pairs = (games + 1) // 2
    famous = set(rng.sample(range(pairs), min(iconic_pairs, pairs))) if op.get("iconic") else set()
    out = []
    for p in range(pairs):
        line = iconic_line(op, rng, iconic_plies) if p in famous else opening_line(op, rng, lo, hi)
        out += [line, line]
    return out[:games]


def write_jsonl(path, rows):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, path)


def score_for(result, as_white):
    if result in ("1/2-1/2", "*"):
        return 0.5
    return 1.0 if (result == "1-0") == as_white else 0.0


def annotate(fens, depth, out_path, played=None, mistake=0.10, weight=3, threads=1, progress=None, held=None, held_path=None):
    """FEN → enregistrements annotés par Stockfish (pleine force), ajoutés à out_path.
    played : {fen: coup joué par brimkern}. Un coup qui perd ≥ `mistake` de probabilité de gain
    (point de vue du trait, formule de Lichess) est une erreur : son enregistrement est écrit
    `weight` fois. Rend (enregistrements écrits, {FEN : perte de probabilité du coup de brimkern}).
    held / held_path : ces FEN-là vont, UNE fois, dans le jeu FIGÉ (held_path) et jamais dans le tampon.
    progress(k) : appelé toutes les 50 positions (le suivi en direct montre l'avancement au lieu d'un
    échiquier figé pendant 30 à 60 min)."""
    played = played or {}
    sf = chess.engine.SimpleEngine.popen_uci("stockfish")
    sf.configure({"Threads": threads, "Hash": 64})
    n, losses = 0, {}
    with open(out_path, "ab") as f:
        for k, fen in enumerate(fens):
            if progress and k % 50 == 0:
                progress(k)
            board = chess.Board(fen)
            if board.is_game_over():
                continue
            infos = sf.analyse(board, chess.engine.Limit(depth=depth), multipv=5)
            moves = []
            for info in infos:
                if "pv" not in info or not info["pv"]:
                    continue
                cp = info["score"].white().score(mate_score=100000)
                mv = info["pv"][0]
                moves.append((float(cp), mv.from_square, mv.to_square, mv))
            rec = record(board, [m[:3] for m in moves])
            if not rec:
                continue
            copies = 1
            mine = played.get(fen)
            if mine is not None and moves:
                white = board.turn == chess.WHITE
                cp_mine = next((cp for cp, _, _, mv in moves if mv == mine), None)
                if cp_mine is None:  # hors des 5 meilleurs : sa propre note, même profondeur
                    info = sf.analyse(board, chess.engine.Limit(depth=depth), root_moves=[mine])
                    cp_mine = float(info["score"].white().score(mate_score=100000))
                loss = max(0.0, winprob(moves[0][0], white) - winprob(cp_mine, white))
                losses[fen] = loss
                if loss >= mistake:
                    copies = weight
            if held and fen in held:
                with open(held_path, "ab") as hf:
                    hf.write(rec)
                continue
            for _ in range(copies):
                f.write(rec)
            n += copies
    sf.quit()
    return n, losses


def lichess_games(user, since_ms, out_dir):
    """Parties TERMINÉES du robot Lichess `user` depuis since_ms (API publique, sans jeton).
    Rend (fens, {fen : coup de Kern 0}, nombre de parties, since suivant). Le brut est gardé dans out_dir."""
    import urllib.request
    url = f"https://lichess.org/api/games/user/{user}?since={since_ms + 1}&moves=true&clocks=false&evals=false&opening=false"
    req = urllib.request.Request(url, headers={"Accept": "application/x-ndjson", "User-Agent": "brimkern-learn"})
    with urllib.request.urlopen(req, timeout=60) as r:
        rows = [json.loads(l) for l in r.read().decode().splitlines() if l.strip()]
    rows = [g for g in rows if g.get("variant") == "standard" and g.get("status") not in ("created", "started", "aborted")
            and g.get("moves") and not g.get("initialFen")]
    fens, played, last = [], {}, since_ms
    for g in rows:
        last = max(last, g.get("lastMoveAt") or g.get("createdAt") or since_ms)
        me = chess.WHITE if g["players"]["white"].get("user", {}).get("id") == user else chess.BLACK
        b = chess.Board()
        for san in g["moves"].split():
            fen = b.fen()
            fens.append(fen)
            mv = b.parse_san(san)
            if b.turn == me:
                played[fen] = mv
            b.push(mv)
    if rows:
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, f"{time.strftime('%Y%m%d-%H%M%S')}.ndjson"), "w") as f:
            f.writelines(json.dumps(g) + "\n" for g in rows)
    return fens, played, len(rows), last


def pgn_dir_games(user, since_ms, pgn_dir, max_games):
    """Même rendu que lichess_games, depuis les PGN que lichess-bot écrit sur la VM (rapatriés par
    server/pull-games-gcp.sh) : l'export public par compte répond 404 depuis début décembre 2026.
    Parties TERMINÉES, standard, commencées après since_ms (UTCDate/UTCTime), les plus anciennes
    d'abord et au plus max_games : un arriéré (dix jours de boucle arrêtée, ~800 parties) se vide sur
    plusieurs générations au lieu de noyer un seul tampon et une seule annotation."""
    import calendar
    rows = []
    for name in os.listdir(pgn_dir):
        if not name.endswith(".pgn"):
            continue
        with open(os.path.join(pgn_dir, name), encoding="utf-8", errors="replace") as f:
            g = chess.pgn.read_game(f)
        if g is None:
            continue
        h = g.headers
        if h.get("Result", "*") == "*" or h.get("Variant", "Standard") != "Standard" or "FEN" in h:
            continue
        try:
            start = calendar.timegm(time.strptime(f'{h["UTCDate"]} {h["UTCTime"]}', "%Y.%m.%d %H:%M:%S")) * 1000
        except (KeyError, ValueError):
            continue
        if start > since_ms:
            rows.append((start, g))
    rows.sort(key=lambda r: r[0])
    rows = rows[:max_games]
    fens, played, last = [], {}, since_ms
    for start, g in rows:
        last = max(last, start)
        me = chess.WHITE if g.headers.get("White", "").lower() == user.lower() else chess.BLACK
        b = g.board()
        for mv in g.mainline_moves():
            fen = b.fen()
            fens.append(fen)
            if b.turn == me:
                played[fen] = mv
            b.push(mv)
    return fens, played, len(rows), last


def take_ready(ready_dir, max_games, buf):
    """Mode --lichess-ready : prend au plus max_games parties DÉJÀ annotées par lichess-annotate.py
    (<ready_dir>/ready/*.bin + .json), les plus RÉCENTES d'abord (le jeu du champion actuel avant
    l'arriéré), ajoute leurs enregistrements au tampon et les range dans <ready_dir>/used/.
    Rend (parties, coups de Kern 0, erreurs, enregistrements)."""
    ready, used = os.path.join(ready_dir, "ready"), os.path.join(ready_dir, "used")
    os.makedirs(used, exist_ok=True)
    stems = sorted((n[:-4] for n in os.listdir(ready) if n.endswith(".bin")), reverse=True)[:max_games]
    games = moves = mistakes = recs = 0
    with open(buf, "ab") as out:
        for stem in stems:
            meta = json.load(open(os.path.join(ready, stem + ".json")))
            data = open(os.path.join(ready, stem + ".bin"), "rb").read()
            if len(data) % 82:
                raise RuntimeError(f"{stem}.bin : {len(data)} o, pas un multiple de 82")
            out.write(data)
            games, moves, mistakes, recs = games + 1, moves + meta["kern_moves"], mistakes + meta["mistakes"], recs + len(data) // 82
            for ext in (".bin", ".json"):
                os.replace(os.path.join(ready, stem + ext), os.path.join(used, stem + ext))
    return games, moves, mistakes, recs


def frozen_loss(ckpt, path, n=20000):
    """Jeu FIGÉ (positions de ses propres parties, jamais vues à l'entraînement) : perte moyenne de
    probabilité de gain du coup que le réseau SEUL choisit, d'après les candidats notés par Stockfish.
    Un coup hors des candidats compte comme le pire candidat (borne basse) ; `outside` en donne la part.
    Contrairement au « coup de Stockfish trouvé », cette mesure pèse chaque écart par ce qu'il coûte."""
    import torch
    from model import ChessNet
    from train import load, to_batch
    ck = torch.load(ckpt, map_location="cpu")
    m = ChessNet(**ck["cfg"])
    m.load_state_dict(ck["state"])
    m.set_ternary(bool(ck.get("ternary")))
    m.eval()
    val = load(path)[-n:]
    loss = out = 0.0
    with torch.no_grad():
        for i in range(0, len(val), 512):
            p, c, e, _, idx, wp, valid, _, _ = to_batch(val[i:i + 512], "cpu", False)
            logits, _ = m(p, c, e, int(ck.get("loops", 6)))
            pred = logits.argmax(1, keepdim=True)
            hit = (idx == pred) & valid
            worst = torch.where(valid, wp, torch.ones_like(wp) * 9).min(1).values
            chosen = torch.where(hit.any(1), (wp * hit).sum(1), worst)
            loss += (wp[:, 0] - chosen).clamp(min=0).sum().item()
            out += (~hit.any(1)).sum().item()
    return dict(positions=len(val), wp_loss=round(loss / len(val), 4), outside=round(out / len(val), 3))


def sprt_llr(pairs, elo0, elo1):
    """Rapport de vraisemblance (GSPRT, approximation normale) sur les PAIRES de parties — même
    ouverture, couleurs inversées, score moyen de la paire ∈ {0, ¼, ½, ¾, 1} : c'est la statistique
    « pentanomiale » des tests de moteurs (Fishtest), qui retire le tirage de l'ouverture du bruit.
    H0 : le candidat vaut elo0 de plus que le champion ; H1 : elo1."""
    n = len(pairs)
    if n < 2:
        return 0.0
    s0, s1 = (1 / (1 + 10 ** (-e / 400)) for e in (elo0, elo1))
    mean = sum(pairs) / n
    var = max(sum((x - mean) ** 2 for x in pairs) / n, 1e-4)
    return n * (s1 - s0) * (2 * mean - s0 - s1) / (2 * var)


def spec_of(row):
    """Étiquette d'adversaire d'une ligne d'historique (spec écrite depuis la gen 10, sinon le nom affiché)."""
    o = row["vs_opponent"]
    if o.get("spec"):
        return o["spec"]
    import re
    for pat, kind in ((r"^Stockfish (\d+)$", "sf"), (r"^Maia (\d+)$", "maia"), (r"^Leela LD2 \((\d+) n", "ld2"), (r"^Leela \((\d+) n", "leela")):
        m = re.match(pat, o["opponent"])
        if m:
            return f"{kind}:{m[1]}"
    return None


def resume(history, ladders, rungs):
    """--resume : reprend l'échelle là où l'historique l'a laissée — barreau de chaque échelle après la
    règle de montée/descente appliquée à sa dernière génération, et alternance qui continue (l'échelle
    APRÈS celle de la dernière génération joue la première). Rend (rungs, décalage d'alternance)."""
    rungs = list(rungs)
    last_li = None
    for row in history:
        spec = spec_of(row)
        for li, ladder in enumerate(ladders):
            if spec in ladder:
                rung, s = ladder.index(spec), row["vs_opponent"]["score"] / row["vs_opponent"]["games"]
                step = 2 if s >= 0.85 or s <= 0.15 else 1
                rungs[li] = min(len(ladder) - 1, rung + step) if s > 0.6 else max(0, rung - step) if s < 0.4 else rung
                last_li = li
    return rungs, (last_li + 1) % len(ladders) if last_li is not None else 0


def pgn_positions(path):
    fens = []
    with open(path) as f:
        while True:
            g = chess.pgn.read_game(f)
            if g is None:
                break
            b = g.board()
            for mv in g.mainline_moves():
                fens.append(b.fen())
                b.push(mv)
    return fens


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True, help="checkpoint de départ (le premier champion)")
    ap.add_argument("--data", required=True, help="données de base (prepare.py)")
    ap.add_argument("--work", required=True)
    ap.add_argument("--generations", type=int, default=3)
    ap.add_argument("--games", type=int, default=20, help="parties contre l'adversaire par génération")
    ap.add_argument("--nodes", type=int, default=200)
    ap.add_argument("--ladder", default="sf:1320,sf:1500,sf:1700,sf:1900,sf:2100,sf:2300,sf:2500,sf:2700,sf:2900,sf:3190",
                    help="adversaires du plus faible au plus fort (cf. play.make_opponent : sf:<elo>, leela:<nœuds>, "
                         "maia:<elo>) ; plusieurs échelles séparées par « ; » alternent d'une génération à l'autre")
    ap.add_argument("--mistake", type=float, default=0.10, help="perte de probabilité de gain qui fait d'un coup de brimkern une erreur")
    ap.add_argument("--mistake-weight", type=int, default=3, help="nombre de copies d'une erreur dans le tampon")
    ap.add_argument("--rung", default="0", help="barreau de départ (un par échelle, séparés par des virgules)")
    ap.add_argument("--sf-time", type=float, default=0.1)
    ap.add_argument("--pgn", help="parties supplémentaires (ex. jouées sur /chess)")
    ap.add_argument("--depth", type=int, default=12, help="profondeur d'annotation Stockfish")
    ap.add_argument("--steps", type=int, default=2000, help="pas de réentraînement par génération")
    ap.add_argument("--lr", type=float, default=5e-4)
    ap.add_argument("--extra-frac", type=float, default=0.5)
    ap.add_argument("--gate-games", type=int, default=20)
    ap.add_argument("--gate", type=float, default=0.55)
    ap.add_argument("--frozen", action="store_true", help="met de côté la dernière paire de parties de chaque génération "
                                                          "(<work>/frozen.bin) et y note champion et candidat (cf. frozen_loss)")
    ap.add_argument("--gate-sprt", help="« elo0,elo1 » : départage SÉQUENTIEL (SPRT, α = β = 0,05) au lieu d'un seuil fixe — "
                                        "20 parties à 55 %% laissent passer un candidat égal une fois sur trois ; arrêt dès que "
                                        "la preuve suffit, --gate-games devient le plafond (rejet s'il est atteint)")
    ap.add_argument("--gate-nodes", type=int, help="nœuds par coup au départage (peu de nœuds = beaucoup plus de parties) ; défaut --nodes")
    ap.add_argument("--duty", type=float, default=0.7)
    ap.add_argument("--aggression", type=float, default=0.0, help="style agressif dans les cibles de réentraînement (train.py)")
    ap.add_argument("--play-aggression", type=float, default=0.0, help="bonus d'a priori des prises/échecs en recherche")
    ap.add_argument("--contempt", type=float, default=0.0, help="valeur négative d'une nulle pour brimkern en recherche")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--resume", action="store_true", help="barreaux et alternance repris de history.jsonl (relances sans réglage à la main)")
    ap.add_argument("--lichess", help="compte BOT Lichess dont les parties terminées entrent dans la boucle à chaque génération")
    ap.add_argument("--lichess-pgn", help="dossier de PGN du robot (lichess-bot) lu À LA PLACE de l'export public, mort depuis début décembre 2026")
    ap.add_argument("--lichess-pull", help="commande lancée avant de lire --lichess-pgn (rapatrie les nouvelles parties de la VM) ; un échec n'arrête rien")
    ap.add_argument("--lichess-max-games", type=int, default=30, help="parties Lichess versées au plus par génération (--lichess-pgn : les plus anciennes d'abord ; --lichess-ready : les plus récentes)")
    ap.add_argument("--lichess-ready", help="dossier de lichess-annotate.py : parties DÉJÀ annotées en tâche de fond (remplace --lichess-pgn/--lichess-pull)")
    ap.add_argument("--think", type=int, default=1, help="moments critiques : recherche refaite avec think × nodes (cf. play.model_move)")
    ap.add_argument("--think-q", type=float, default=0.2)
    ap.add_argument("--think-share", type=float, default=0.5)
    ap.add_argument("--openings", help="livre des grands joueurs et parties célèbres (openings.py) : départs des parties")
    ap.add_argument("--book-plies", default="8,16", help="longueur des ouvertures du livre, en demi-coups (min,max)")
    ap.add_argument("--iconic-pairs", type=int, default=2, help="paires de parties par génération qui partent d'une partie célèbre")
    ap.add_argument("--iconic-plies", type=int, default=12, help="demi-coups rejoués d'une partie célèbre")
    a = ap.parse_args()
    op = None
    if a.openings:
        with open(a.openings) as f:
            op = json.load(f)
    book_lo, book_hi = (int(x) for x in a.book_plies.split(","))
    random.seed(a.seed)
    np.random.seed(a.seed)
    os.makedirs(a.work, exist_ok=True)
    buf_dir = os.path.join(a.work, "buffer")
    os.makedirs(buf_dir, exist_ok=True)
    buf = os.path.join(buf_dir, "train.bin")
    champ = os.path.join(a.work, "champion.pt")
    if not os.path.exists(champ):
        shutil.copy(a.base, champ)
    hist = open(os.path.join(a.work, "history.jsonl"), "a")
    live = Live(a.work)

    def history_rows():
        with open(os.path.join(a.work, "history.jsonl")) as f:
            return [json.loads(l) for l in f if l.strip()]
    ladders = [l.split(",") for l in a.ladder.split(";")]
    rungs = [int(r) for r in a.rung.split(",")]
    rungs += [0] * (len(ladders) - len(rungs))
    start_gen = sum(1 for _ in open(os.path.join(a.work, "history.jsonl")))
    offset = 0
    if a.resume:
        rungs, offset = resume(history_rows(), ladders, rungs)
        print(f"reprise : barreaux {[l[r] for l, r in zip(ladders, rungs)]}, première échelle {offset}", flush=True)
    since_path = os.path.join(a.work, "lichess.since")

    for gen in range(start_gen, start_gen + a.generations):
        t0 = time.time()
        gdir = os.path.join(a.work, f"gen_{gen:03d}")
        os.makedirs(gdir, exist_ok=True)
        net = Net(champ, aggression=a.play_aggression)
        li = (gen - start_gen + offset) % len(ladders)
        ladder, rung = ladders[li], rungs[li]
        results, records, mine_fens, game_fens = [], [], [], []
        date = time.strftime("%Y-%m-%d")
        rng = random.Random(a.seed * 100_003 + gen)  # ouvertures différentes à chaque génération, rejouables
        starts = pair_openings(op, rng, a.games, a.iconic_pairs, book_lo, book_hi, a.iconic_plies)
        live.set(gen=gen, phase="play", ladder=ladder, rung=rung, spec=ladder[rung], results=results, games=a.games,
                 history=history_rows())

        # 1. Jouer contre le barreau courant de l'échelle.
        opp_name, sf, opp_limit = make_opponent(ladder[rung], a.sf_time)
        me = lambda b: model_move(net, b, a.nodes, a.contempt, a.think, a.think_q, a.think_share)  # noqa: E731
        them = lambda b: sf.play(b, opp_limit).move  # noqa: E731
        score, fens, played = 0.0, [], {}
        with open(os.path.join(gdir, "games.pgn"), "w") as pgn:
            for g in range(a.games):
                w = g % 2 == 0
                names = (PLAYER if w else opp_name, opp_name if w else PLAYER)
                line, opening = starts[g]
                live.set(game=g + 1, white=names[0], black=names[1], opponent=opp_name, score=score, opening=opening)
                res, f, board = play_game(me if w else them, them if w else me, net, on_move=lambda b: live.board(b), start=line)
                score += score_for(res, w)
                results.append({"white": names[0], "black": names[1], "result": res, "points": score_for(res, w)})
                live.set(results=results, score=score)
                fens += f
                game_fens.append(f)
                # Coups de Kern 0 hors ouverture imposée (ou tirée au sort : 4 demi-coups) : ceux qu'on note.
                n_open = len(line) if line is not None else 4
                mine = []
                for i, (fen, mv) in enumerate(zip(f, board.move_stack)):
                    if i >= n_open and (i % 2 == 0) == w:
                        played[fen] = mv
                        mine.append(fen)
                mine_fens.append(mine)
                records.append(game_record(gen, g + 1, "ladder", ladder[rung], w, res, board, date, opening))
                # Les parties de la génération EN COURS, une par une (publish.py → page « Cette génération »).
                write_jsonl(os.path.join(gdir, "games.partial.jsonl"), records)
                game = chess.pgn.Game.from_board(board)
                game.headers.update({"Event": "brimkern learning loop", "Site": "brimkern.com", "Date": date.replace("-", "."),
                                     "Round": f"{gen}.{g + 1}", "White": names[0], "Black": names[1]})
                if opening:
                    game.headers["Opening"] = (f"Start of {opening['name']['en']} ({opening['game']})" if opening["src"] == "iconic"
                                               else "Book of " + ", ".join(opening["by"]))
                print(game, file=pgn, end="\n\n")
                print(f"[gen {gen}] partie {g + 1}/{a.games} contre {opp_name} : {res} · score {score}/{g + 1}", flush=True)
        sf.quit()
        vs_sf = dict(opponent=opp_name, spec=ladder[rung], games=a.games, score=score, nodes=a.nodes)
        if a.think > 1:
            vs_sf["think"] = a.think
        if op:
            vs_sf["openings"] = True
        if ladder[rung].startswith("sf:"):
            vs_sf["sf_time"] = a.sf_time
        diff, lo, hi = elo_from_score(score / a.games, a.games)
        vs_sf.update(elo_diff=diff, elo_ci95=[lo, hi])
        if a.pgn and gen == start_gen:
            fens += pgn_positions(a.pgn)
        li_fens = set()
        li_added = 0
        if a.lichess_ready:
            n_li, li_moves, li_err, li_added = take_ready(a.lichess_ready, a.lichess_max_games, buf)
            vs_sf.update(lichess_games=n_li, lichess_moves=li_moves, lichess_mistakes=li_err)
            left = sum(1 for x in os.listdir(os.path.join(a.lichess_ready, "ready")) if x.endswith(".bin"))
            print(f"[gen {gen}] Lichess : {n_li} parties déjà annotées versées ({li_added} enregistrements, "
                  f"{li_err} erreurs sur {li_moves} coups de Kern 0) · {left} en attente", flush=True)
        elif a.lichess:
            try:
                since = int(open(since_path).read()) if os.path.exists(since_path) else 0
                if a.lichess_pgn:
                    if a.lichess_pull:
                        r = subprocess.run(a.lichess_pull, shell=True, capture_output=True, text=True, timeout=300)
                        print(f"[gen {gen}] rapatriement : {(r.stdout.strip() or r.stderr.strip())[-200:]}", flush=True)
                    lf, lp, n_li, since = pgn_dir_games(a.lichess, since, a.lichess_pgn, a.lichess_max_games)
                else:
                    lf, lp, n_li, since = lichess_games(a.lichess, since, os.path.join(a.work, "lichess"))
                fens += lf
                for fen, mv in lp.items():
                    played.setdefault(fen, mv)
                li_fens = set(lp) - {x for m in mine_fens for x in m}
                with open(since_path, "w") as f:
                    f.write(str(since))
                vs_sf["lichess_games"] = n_li
                print(f"[gen {gen}] Lichess : {n_li} parties de {a.lichess} ajoutées ({len(lp)} coups de Kern 0)", flush=True)
            except Exception as e:  # réseau : la génération continue sans elles, elles viendront à la suivante
                print(f"[gen {gen}] Lichess indisponible : {e}", flush=True)

        # 2. Annoter (positions uniques).
        uniq = list(dict.fromkeys(fens))
        t1 = time.time()
        live.set(phase="annotate", positions=len(uniq), analysed=0, opening=None)
        # Jeu figé : les positions de la DERNIÈRE paire de parties de l'échelle (hors celles vues ailleurs,
        # ouvertures communes) ne vont pas au tampon — c'est sur elles qu'on note champion et candidat.
        frozen = os.path.join(a.work, "frozen.bin")
        held = set()
        if a.frozen and len(mine_fens) >= 4:
            tail = set(game_fens[-1]) | set(game_fens[-2])
            held = tail - {x for g in game_fens[:-2] for x in g}
        added, losses = annotate(uniq, a.depth, buf, played, a.mistake, a.mistake_weight,
                                 progress=lambda k: live.set(analysed=k), held=held, held_path=frozen)
        added += li_added
        buffer_size = os.path.getsize(buf) // 82
        # Statistiques de l'ÉCHELLE sur ses seuls coups (les parties Lichess à part : autres adversaires, autre cadence).
        lad = [l for fen, l in losses.items() if fen not in li_fens]
        mistakes = sum(l >= a.mistake for l in lad)
        vs_sf.update(brimkern_moves=len(lad), mistakes=int(mistakes), mistakes_per_game=round(mistakes / a.games, 2),
                     mean_wp_loss=round(float(np.mean(lad)), 4) if lad else None)
        if li_fens:
            lil = [losses[f] for f in li_fens if f in losses]
            vs_sf.update(lichess_moves=len(lil), lichess_mistakes=int(sum(l >= a.mistake for l in lil)))
        # Qualité de chaque partie : ses erreurs et sa perte moyenne (le classement des meilleures parties).
        for r, mine in zip(records, mine_fens):
            ls = [losses[x] for x in mine if x in losses]
            r.update(err=int(sum(l >= a.mistake for l in ls)), loss=round(float(np.mean(ls)), 4) if ls else None)
        print(f"[gen {gen}] {added} enregistrements en {time.time() - t1:.0f} s · tampon {buffer_size} · "
              f"{mistakes} erreurs de Kern 0 sur {len(lad)} coups ({mistakes / a.games:.1f}/partie)", flush=True)

        # 3. Réentraîner depuis le champion.
        cmd = ["taskpolicy", "-b", sys.executable, "-u", os.path.join(HERE, "train.py"), "--data", a.data, "--out", os.path.join(gdir, "train"),
               "--init", champ, "--extra", buf_dir, "--extra-frac", str(a.extra_frac), "--steps", str(a.steps), "--hours", "3",
               "--lr", str(a.lr), "--warmup", "100", "--eval-every", str(a.steps), "--duty", str(a.duty), "--tag", f"gen{gen}",
               "--aggression", str(a.aggression)]
        live.set(phase="train", steps=a.steps)
        # Battement de cœur : sans lui, le suivi en direct croit la boucle arrêtée pendant l'entraînement.
        proc = subprocess.Popen(cmd)
        while proc.poll() is None:
            time.sleep(30)
            live.set(phase="train")
        if proc.returncode:
            raise subprocess.CalledProcessError(proc.returncode, cmd)
        cand = os.path.join(gdir, "train", "last.pt")

        # 4. Départager : candidat contre champion.
        cnet = Net(cand, aggression=a.play_aggression)
        gn = a.gate_nodes or a.nodes
        gthink = a.think if gn >= a.nodes else 1
        cm = lambda b: model_move(cnet, b, gn, a.contempt, gthink, a.think_q, a.think_share)  # noqa: E731
        pm = lambda b: model_move(net, b, gn, a.contempt, gthink, a.think_q, a.think_share)  # noqa: E731
        gscore = 0.0
        gresults = []
        sprt = [float(x) for x in a.gate_sprt.split(",")] if a.gate_sprt else None
        bound = math.log(0.95 / 0.05)
        pairs, llr, played_gate, verdict = [], 0.0, 0, None
        gstarts = pair_openings(op, rng, a.gate_games, 0, book_lo, book_hi, a.iconic_plies)
        live.set(phase="gate", results=gresults, games=a.gate_games, score=0.0, opponent=f"champion gen {gen}")
        for g in range(a.gate_games):
            w = g % 2 == 0
            names = (f"candidate gen {gen}" if w else "champion", "champion" if w else f"candidate gen {gen}")
            gline, gopen = gstarts[g]
            live.set(game=g + 1, white=names[0], black=names[1], opening=gopen)
            res, _, gboard = play_game(cm if w else pm, pm if w else cm, net, on_move=lambda b: live.board(b), start=gline)
            records.append(game_record(gen, g + 1, "gate", "champion", w, res, gboard, date, gopen))
            write_jsonl(os.path.join(gdir, "games.partial.jsonl"), records)
            gscore += score_for(res, w)
            gresults.append({"white": names[0], "black": names[1], "result": res, "points": score_for(res, w)})
            played_gate = g + 1
            if sprt and g % 2 == 1:  # une paire complète : même ouverture, couleurs inversées
                pairs.append((gresults[-2]["points"] + gresults[-1]["points"]) / 2)
                llr = sprt_llr(pairs, *sprt)
                # Pas de verdict avant 16 paires : sur quelques paires la variance estimée est trop petite
                # (simulé : un candidat ÉGAL passait 12 % du temps sans ce plancher).
                verdict = None if len(pairs) < 16 else True if llr >= bound else False if llr <= -bound else None
            live.set(results=gresults[-60:], score=gscore, games=a.gate_games, llr=round(llr, 2) if sprt else None)
            if verdict is not None:
                break
        gate = gscore / played_gate
        accepted = bool(verdict) if sprt else gate >= a.gate
        fz = None  # avant le remplacement : `champ` est encore le champion de cette génération
        if a.frozen and os.path.exists(frozen) and os.path.getsize(frozen) >= 82 * 50:
            try:
                fc, fk = frozen_loss(champ, frozen), frozen_loss(cand, frozen)
                fz = dict(positions=fk["positions"], champion=fc["wp_loss"], candidate=fk["wp_loss"],
                          champion_outside=fc["outside"], candidate_outside=fk["outside"])
                print(f"[gen {gen}] jeu figé ({fk['positions']} positions) : champion {fc['wp_loss']} · candidat {fk['wp_loss']}", flush=True)
            except Exception as e:
                print(f"[gen {gen}] jeu figé : {e}", flush=True)
        if accepted:
            shutil.copy(cand, champ)
        gd, glo, ghi = elo_from_score(gate, played_gate)
        ginfo = dict(games=played_gate, score=gscore, elo_diff=gd, elo_ci95=[glo, ghi], nodes=gn)
        if sprt:
            ginfo.update(sprt=sprt, llr=round(llr, 2), bound=round(bound, 2))
        rec = dict(gen=gen, vs_opponent=vs_sf, positions_added=added, buffer=buffer_size, gate=ginfo, accepted=accepted, frozen=fz,
                   minutes=round((time.time() - t0) / 60, 1))
        # Les parties AVANT la ligne d'historique : publish.py publie une génération quand sa ligne apparaît.
        write_jsonl(os.path.join(gdir, "games.jsonl"), records)
        hist.write(json.dumps(rec) + "\n"); hist.flush()
        live.set(history=history_rows())
        print(f"[gen {gen}] " + json.dumps(rec), flush=True)

        # Barreau de la prochaine génération : là où les parties restent serrées.
        s = score / a.games
        step = 2 if s >= 0.85 or s <= 0.15 else 1
        if s > 0.6:
            rungs[li] = min(len(ladder) - 1, rung + step)
        elif s < 0.4:
            rungs[li] = max(0, rung - step)


if __name__ == "__main__":
    main()
