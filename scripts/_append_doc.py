import io
import os

docs = r"D:\sgames\fast-tree\docs"
target = os.path.join(docs, "WebGPU-渲染后端-技术文档.md")
tmp = os.path.join(docs, "_tmp_section8.md")

with io.open(tmp, "r", encoding="utf-8") as f:
    section = f.read()

with io.open(target, "r", encoding="utf-8") as f:
    body = f.read()

body = body.rstrip("\r\n") + "\n\n" + section.strip() + "\n"
with io.open(target, "w", encoding="utf-8", newline="\n") as f:
    f.write(body)

os.remove(tmp)
print("appended", len(section), "chars; total", len(body))
