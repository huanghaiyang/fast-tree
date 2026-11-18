from PIL import Image

base = r"D:\sgames\fast-tree\.shots"
for name in ("curl2-off", "curl2-on"):
    im = Image.open(base + r"\%s.png" % name).convert("RGB")
    box = (620, 150, 1180, 560)
    crop = im.crop(box)
    crop = crop.resize(((box[2] - box[0]) * 2, (box[3] - box[1]) * 2), Image.LANCZOS)
    out = base + r"\%s-crop.png" % name
    crop.save(out)
    print(out, crop.size)
