"""Top-down preview of level-N LOD sections: top run color, shaded by height slope.
Usage: python3 -I preview.py <data dir> <level> <out.png> [max side px]"""
import gzip, os, struct, sys
from PIL import Image

d, L, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
maxside = int(sys.argv[4]) if len(sys.argv) > 4 else 2000
S, B = 64, 66
secs = {}
for f in os.listdir(os.path.join(d, str(L))):
    sx, sz = map(int, f.split(".")[0].split("_"))
    raw = gzip.open(os.path.join(d, str(L), f)).read()
    counts = raw[16:16 + B * B]
    p = 16 + B * B
    tops = {}
    for i, n in enumerate(counts):
        if n:
            t, b, c = struct.unpack_from("<hhI", raw, p)
            tops[i] = (t, c)
        p += 10 * n
    secs[(sx, sz)] = tops
xs = [k[0] for k in secs]; zs = [k[1] for k in secs]
x0, z0 = min(xs), min(zs)
W, H = (max(xs) - x0 + 1) * S, (max(zs) - z0 + 1) * S
img = Image.new("RGB", (W, H), (24, 24, 28))
px = img.load()
for (sx, sz), tops in secs.items():
    for z in range(S):
        for x in range(S):
            i = (z + 1) * B + (x + 1)
            if i not in tops:
                continue
            t, c = tops[i]
            north = tops.get(i - B, (t, 0))[0]
            shade = max(0.7, min(1.25, 1 + (t - north) * 0.06))
            r, g, b = c & 255, (c >> 8) & 255, (c >> 16) & 255
            px[(sx - x0) * S + x, (sz - z0) * S + z] = (min(255, int(r * shade)), min(255, int(g * shade)), min(255, int(b * shade)))
scale = min(1.0, maxside / max(W, H))
if scale < 1:
    img = img.resize((int(W * scale), int(H * scale)), Image.LANCZOS)
img.save(out)
bs = S << L
print(f"{out}: {img.size}, world x {x0*bs}..{(max(xs)+1)*bs}, z {z0*bs}..{(max(zs)+1)*bs}")
