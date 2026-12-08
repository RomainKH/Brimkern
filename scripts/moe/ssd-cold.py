# Lecture FROIDE (F_NOCACHE : hors cache de pages) de tranches de la taille d'un expert de coder-max,
# à des endroits éloignés du fichier : le défaut de cache le plus cher, SSD nu, hors navigateur.
#   python3 -I scripts/moe/ssd-cold.py <gros fichier, p. ex. le GGUF>
import os, fcntl, random, time, statistics as st, sys
from concurrent.futures import ThreadPoolExecutor
P = sys.argv[1]; SL = [589824, 589824, 860160]; EX = sum(SL)
fd = os.open(P, os.O_RDONLY); fcntl.fcntl(fd, 48, 1)  # F_NOCACHE
size = os.fstat(fd).st_size; random.seed(7)
def expert():  # 3 tranches à 3 endroits éloignés du fichier, comme 3 tenseurs
    for n in SL:
        o = random.randrange(0, size - n) // 4096 * 4096
        b = os.pread(fd, n, o); assert len(b) == n
def run(k, layers, threads):
    per = []
    with ThreadPoolExecutor(threads) as ex:
        for _ in range(layers):
            t = time.perf_counter(); list(ex.map(lambda _: expert(), range(k))); per.append((time.perf_counter() - t) * 1000)
    m = st.median(per); per.sort()
    print(f"k={k} fils={threads} : {m:.2f} ms/couche (p90 {per[int(len(per)*0.9)]:.2f}) · {m/k:.2f} ms/expert · {k*EX/1e6/m:.2f} Go/s")
for k, th in [(1, 1), (8, 1), (8, 8), (16, 16)]: run(k, 60, th)
