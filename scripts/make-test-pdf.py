#!/usr/bin/env python3
"""生成一个用于验证 PDF 导入链路的最小 PDF（无第三方依赖）。

用法: python3 scripts/make-test-pdf.py [输出路径]
"""
import sys

out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/test.pdf"

objs = [
    b"<</Type/Catalog/Pages 2 0 R>>",
    b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
    b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]"
    b"/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>",
]
stream = b"""BT /F1 26 Tf 60 730 Td (InkBoard PDF Import Test) Tj ET
BT /F1 14 Tf 60 690 Td (Annotation layer should sit on top of this page.) Tj ET
0 0 1 RG 3 w 60 120 320 460 re S
1 0 0 rg 60 120 120 90 re f
0.2 0.7 0.3 rg 200 160 150 120 re f
BT /F1 12 Tf 70 100 Td (page 1 / 1 - generated for pipeline verification) Tj ET"""
objs.append(b"<</Length " + str(len(stream)).encode() + b">>\nstream\n" + stream + b"\nendstream")
objs.append(b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")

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
    b"trailer\n<</Size "
    + str(len(objs) + 1).encode()
    + b"/Root 1 0 R>>\nstartxref\n"
    + str(xref).encode()
    + b"\n%%EOF\n"
)

with open(out_path, "wb") as f:
    f.write(bytes(out))
print("wrote %s (%d bytes)" % (out_path, len(out)))