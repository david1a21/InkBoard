#!/usr/bin/env python3
"""生成一本「很占体积」的 PDF，用来量内存：页数多、内容也真的多。

每页既有正常文字（pdf.js 要真解析），也有一大段随机十六进制注释
（PDF 允许 % 注释，解析器直接跳过，但文件体积会实打实地涨）。
这样既能模拟 600 页扫描件的体量，又不需要真的塞图片。

用法: python3 scripts/make-big-pdf.py [页数] [输出路径]
"""
import os
import sys

pages = int(sys.argv[1]) if len(sys.argv) > 1 else 500
out_path = sys.argv[2] if len(sys.argv) > 2 else "/tmp/big.pdf"
PER_PAGE_BYTES = 48 * 1024          # 每页约 48KB 的填充

objs = []
# 1 Catalog, 2 Pages, 3 Font, 之后每页两个对象（Page + Contents）
objs.append(b"<</Type/Catalog/Pages 2 0 R>>")
kids = " ".join("%d 0 R" % (4 + i * 2) for i in range(pages))
objs.append(("<</Type/Pages/Kids[" + kids + "]/Count %d>>" % pages).encode())
objs.append(b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")

for i in range(pages):
    page_obj = 4 + i * 2
    content_obj = page_obj + 1
    objs.append((
        "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]"
        "/Resources<</Font<</F1 3 0 R>>>>/Contents %d 0 R>>" % content_obj
    ).encode())
    head = ("BT /F1 20 Tf 72 760 Td (InkBoard performance page %d) Tj ET\n"
            "BT /F1 12 Tf 72 720 Td (Scrolling, zooming, writing on top of a heavy PDF.) Tj ET\n" % (i + 1)).encode()
    filler = b"%" + os.urandom(PER_PAGE_BYTES).hex().encode() + b"\n"
    body = head + filler
    objs.append(b"<</Length " + str(len(body)).encode() + b">>\nstream\n" + body + b"endstream")

out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
offsets = []
for i, o in enumerate(objs, start=1):
    offsets.append(len(out))
    out += str(i).encode() + b" 0 obj\n" + o + b"\nendobj\n"

xref = len(out)
out += b"xref\n0 " + str(len(objs) + 1).encode() + b"\n0000000000 65535 f \n"
for off in offsets:
    out += ("%010d 00000 n \n" % off).encode()
out += (
    b"trailer\n<</Size " + str(len(objs) + 1).encode() + b"/Root 1 0 R>>\nstartxref\n"
    + str(xref).encode() + b"\n%%EOF\n"
)

with open(out_path, "wb") as f:
    f.write(out)
print(out_path, len(out), "bytes", pages, "pages")