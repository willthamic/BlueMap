"""compare.py <before folder> <after folder> <output folder>

Lists how much each view changed between two runs and saves, for every changed view, before | after | changed pixels.
Look at those pictures at full size. The numbers only say where to look, not whether a change is good.
"""
import os
import sys
from PIL import Image, ImageChops

before, after, out = sys.argv[1:4]
os.makedirs(out, exist_ok=True)
for name in sorted(os.listdir(after)):
    if not os.path.exists(os.path.join(before, name)):
        print(f"{name:20} new")
        continue
    a, b = (Image.open(os.path.join(folder, name)).convert("RGB") for folder in (before, after))
    r, g, blue = ImageChops.difference(a, b).split()
    changed = ImageChops.lighter(ImageChops.lighter(r, g), blue).point(lambda v: 255 if v > 24 else 0)
    share = changed.histogram()[255] / (a.width * a.height)
    print(f"{name:20} {share:7.3%} changed")
    if share == 0:
        continue
    marked = Image.composite(Image.new("RGB", a.size, (255, 0, 80)), b.convert("L").convert("RGB"), changed)
    sheet = Image.new("RGB", (a.width * 3, a.height))
    for i, image in enumerate((a, b, marked)):
        sheet.paste(image, (i * a.width, 0))
    sheet.save(os.path.join(out, name))
