#!/usr/bin/env python3
"""Balayage de bits SANS réentraînement : que coûte un fichier plus léger ?

    python scripts/chess/bits.py --ckpt <champion.pt> --data <prepare.py> [--n 10000]

Les 7 matrices du bloc (87 % des paramètres) sont quantifiées comme les formats Q*_0 de GGUF : blocs
de 32 poids, une échelle f16 par bloc (max |w| du bloc), entiers symétriques sur `bits` bits — donc
bits + 0,5 bit par poids. Le reste (plongements, têtes) en f16 ou en 8 bits de la même façon. Chaque
variante rejoue la validation (coup de Stockfish trouvé, « bon coup » à 2 %, erreur de valeur).
Ce banc dit si une quantification CASSE le réseau ; il ne mesure pas la force en partie.
"""
import argparse
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from export import MATRICES, engine_tensors, load_back  # noqa: E402
from model import ChessNet  # noqa: E402
from train import evaluate, load  # noqa: E402

REST = {"embed.piece": "piece.weight", "embed.square": "square", "embed.ep": "ep", "embed.castle": "castle.weight",
        "attn.rel": "rel", "attn.meta": "meta", "policy.q": "pq.weight", "policy.k": "pk.weight"}


def quant(w, bits, block=32):
    """Aller-retour : blocs de 32, échelle = max |w| / (2^(bits-1) − 1) arrondie en f16."""
    flat = w.reshape(-1)
    pad = (-len(flat)) % block
    x = np.concatenate([flat, np.zeros(pad, np.float32)]).reshape(-1, block)
    q = 2 ** (bits - 1) - 1
    scale = (np.abs(x).max(1, keepdims=True) / q).astype(np.float16).astype(np.float32)
    scale[scale == 0] = 1.0
    return (np.clip(np.round(x / scale), -q, q) * scale).reshape(-1)[:len(flat)].reshape(w.shape).astype(np.float32)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--n", type=int, default=10000)
    ap.add_argument("--loops", type=int)
    a = ap.parse_args()
    ck = torch.load(a.ckpt, map_location="cpu")
    loops = a.loops or int(ck.get("loops", 6))
    base = ChessNet(**ck["cfg"])
    base.load_state_dict(ck["state"])
    base.set_ternary(bool(ck.get("ternary")))
    t = engine_tensors(base)
    val = load(os.path.join(a.data, "val.bin"))
    n_mat = sum(t[k].size for k in MATRICES)
    n_rest = sum(v.size for k, v in t.items() if k not in MATRICES)
    print(json.dumps({"cfg": ck["cfg"], "loops": loops, "matrices": n_mat, "rest": n_rest, "positions": a.n}), flush=True)

    def run(label, mat_bits, rest_bits):
        tq = dict(t)
        if mat_bits:
            for k in MATRICES:
                tq[k] = quant(t[k], mat_bits)
        if rest_bits:
            for k in REST:
                tq[k] = quant(t[k], rest_bits)
        m = ChessNet(**ck["cfg"])
        m.load_state_dict(ck["state"])
        load_back(m, tq)
        sd = m.state_dict()
        for k, name in REST.items():
            sd[name] = torch.from_numpy(tq[k]).reshape(sd[name].shape)
        m.load_state_dict(sd)
        r = evaluate(m, val, "cpu", loops, n=a.n)
        kb = (n_mat * ((mat_bits or 32) + (0.5 if mat_bits else 0)) + n_rest * ((rest_bits + 0.5) if rest_bits else 16)) / 8 / 1024
        print(f"{label:22s} top-1 {r['top1'] * 100:5.2f} % · bon coup {r['good'] * 100:5.2f} % · erreur de valeur {r['value_mae']:.4f} · poids ≈ {kb:5.0f} Ko", flush=True)

    run("référence (f32 / f16)", None, None)
    for b in (8, 6, 5, 4, 3):
        run(f"bloc {b} bits, reste f16", b, None)
    for b in (8, 6):
        run(f"bloc 4 bits, reste {b} bits", 4, b)
    run("bloc 5 bits, reste 8 bits", 5, 8)


if __name__ == "__main__":
    main()
