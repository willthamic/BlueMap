"""Build a block-name -> RGBA color table from a vanilla client jar.

Follows blockstates -> first model -> parent chain to find a representative texture
(top / end / all / side / particle), averages its opaque pixels, applies a fixed
tint for biome-tinted blocks. Cross-shaped plants are dropped (alpha 0) so they
don't add one-block runs on top of every grass column.

Usage: python3 -I colors.py <client.jar> <out.json>
"""
import io
import json
import sys
import zipfile

from PIL import Image

# Tint kinds resolved per biome by the extractor: 1 grass, 2 foliage, 3 water. Fixed colors are applied here.
TINT_KIND = {
    "grass_block": 1, "short_grass": 1, "tall_grass": 1, "fern": 1, "large_fern": 1, "sugar_cane": 1,
    "oak_leaves": 2, "jungle_leaves": 2, "acacia_leaves": 2, "dark_oak_leaves": 2, "mangrove_leaves": 2, "vine": 2,
    "water": 3, "bubble_column": 3,
}
FIXED_TINT = {"birch_leaves": (0x80, 0xA7, 0x55), "spruce_leaves": (0x61, 0x99, 0x61), "lily_pad": (0x20, 0x80, 0x30)}
DROP_PARENTS = {"block/cross", "block/tinted_cross", "block/flower_pot_cross", "block/crop", "block/stem_growth0"}


def main(jar_path, out_path):
    jar = zipfile.ZipFile(jar_path)
    names = set(jar.namelist())

    def load_json(path):
        return json.loads(jar.read(path)) if path in names else None

    def model_chain(ref):
        textures, parents = {}, []
        while ref:
            ref = ref.split(":")[-1]
            parents.append(ref)
            m = load_json(f"assets/minecraft/models/{ref}.json")
            if m is None:
                break
            for k, v in m.get("textures", {}).items():
                textures.setdefault(k, v)
            ref = m.get("parent")
        return textures, parents

    def resolve(textures, key):
        v = textures.get(key)
        for _ in range(8):
            if isinstance(v, dict):  # newer jars: {"sprite": ..., "force_translucent": ...}
                v = v.get("sprite")
            if v is None or not v.startswith("#"):
                return v
            v = textures.get(v[1:])
        return None

    def avg(tex):
        path = f"assets/minecraft/textures/{tex.split(':')[-1]}.png"
        if path not in names:
            return None
        img = Image.open(io.BytesIO(jar.read(path))).convert("RGBA")
        w = img.width
        img = img.crop((0, 0, w, w))  # animated strips: first frame
        px = list(img.getdata()) if not hasattr(img, 'get_flattened_data') else list(img.get_flattened_data())
        opaque = [p for p in px if p[3] > 127]
        if not opaque:
            return None
        n = len(opaque)
        r = sum(p[0] for p in opaque) / n
        g = sum(p[1] for p in opaque) / n
        b = sum(p[2] for p in opaque) / n
        return r, g, b, n / len(px)

    colors = {}
    for path in sorted(names):
        if not (path.startswith("assets/minecraft/blockstates/") and path.endswith(".json")):
            continue
        name = path.rsplit("/", 1)[1][:-5]
        bs = load_json(path)
        model = None
        if "variants" in bs:
            v = next(iter(bs["variants"].values()))
            model = (v[0] if isinstance(v, list) else v).get("model")
        elif "multipart" in bs:
            a = bs["multipart"][0]["apply"]
            model = (a[0] if isinstance(a, list) else a).get("model")
        if name in ("water", "bubble_column"):
            r, g, b, _ = avg("block/water_still")
            colors[name] = [round(r), round(g), round(b), 180, 3]
            continue
        if name == "lava":
            colors[name] = [0xD0, 0x5A, 0x10, 255]
            continue
        if not model:
            continue
        textures, parents = model_chain(model)
        if any(p in DROP_PARENTS for p in parents):
            continue
        tex = None
        for key in ("top", "end", "all", "texture", "side", "particle"):
            tex = resolve(textures, key)
            if tex:
                break
        if not tex:
            continue
        c = avg(tex)
        if not c:
            continue
        r, g, b, cover = c
        if name in FIXED_TINT:
            t = FIXED_TINT[name]
            r, g, b = r * t[0] / 255, g * t[1] / 255, b * t[2] / 255
        if "glass" in name:
            a = 90
        else:
            a = 255 if cover > 0.5 else int(255 * cover)
        colors[name] = [round(r), round(g), round(b), a] + ([TINT_KIND[name]] if name in TINT_KIND else [])

    # biomes: grass / foliage / water color per biome, vanilla rules
    def cmap(path):
        return Image.open(io.BytesIO(jar.read(path))).convert("RGB")
    grass_map, foliage_map = cmap("assets/minecraft/textures/colormap/grass.png"), cmap("assets/minecraft/textures/colormap/foliage.png")

    def lookup(img, temp, down):
        t = min(1.0, max(0.0, temp))
        d = min(1.0, max(0.0, down)) * t
        x, y = int((1 - t) * 255), int((1 - d) * 255)
        r, g, b = img.getpixel((x, y))
        return (r << 16) | (g << 8) | b

    def rgb(v):
        # newer jars write colors as "#rrggbb" strings
        return int(v[1:], 16) if isinstance(v, str) else v

    biomes = {}
    for path in sorted(names):
        if not (path.startswith("data/minecraft/worldgen/biome/") and path.endswith(".json")):
            continue
        bname = "minecraft:" + path.rsplit("/", 1)[1][:-5]
        bj = json.loads(jar.read(path))
        eff = bj.get("effects", {})
        temp, down = bj.get("temperature", 0.5), bj.get("downfall", 0.5)
        grass = rgb(eff.get("grass_color", lookup(grass_map, temp, down)))
        foliage = rgb(eff.get("foliage_color", lookup(foliage_map, temp, down)))
        mod = eff.get("grass_color_modifier")
        if mod == "dark_forest":
            grass = ((grass & 0xFEFEFE) + 0x28340A) >> 1
        elif mod == "swamp":
            grass = 0x6A7039  # vanilla picks 0x4C763C or 0x6A7039 by noise; take one
        biomes[bname] = [grass, foliage, rgb(eff.get("water_color", 0x3F76E4))]

    json.dump({"blocks": colors, "biomes": biomes}, open(out_path, "w"), separators=(",", ":"))
    print(f"{len(colors)} block colors, {len(biomes)} biomes -> {out_path}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
