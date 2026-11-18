from PIL import Image, ImageChops

base = r"D:\sgames\fast-tree\.shots"
a = Image.open(base + r"\curltest-0.png").convert("RGB")
b = Image.open(base + r"\curltest-1.png").convert("RGB")
c = Image.open(base + r"\curltest-0b.png").convert("RGB")
print("sizes", a.size, b.size, c.size)

def diff(p, q, name):
    d = ImageChops.difference(p, q)
    bbox = d.getbbox()
    # 统计差超过 12 灰阶的像素比例
    gray = d.convert("L")
    hist = gray.histogram()
    total = p.size[0] * p.size[1]
    changed = sum(hist[13:])
    print(name, "bbox=", bbox, "changed%=", round(changed * 100.0 / total, 2))

diff(a, c, "0 vs 0b (应几乎为 0)")
diff(a, b, "0 vs 1 (卷曲开启)")

# 都裁树冠区再存对比图, 便于肉眼确认
for name, im in (("0", a), ("1", b)):
    box = (600, 130, 1250, 560)
    im.crop(box).resize(((box[2]-box[0])*2, (box[3]-box[1])*2), Image.LANCZOS).save(base + r"\curltest-%s-crop.png" % name)
print("crops saved")
