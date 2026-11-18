from PIL import Image

for name in ("curl-off", "curl-on"):
    path = r"D:\sgames\fast-tree\.shots\{0}.png".format(name)
    im = Image.open(path)
    box = (760, 190, 1120, 490)
    crop = im.crop(box).resize(((box[2] - box[0]) * 3, (box[3] - box[1]) * 3), Image.LANCZOS)
    out = r"D:\sgames\fast-tree\.shots\{0}-crop.png".format(name)
    crop.save(out)
    print(out, crop.size)
