#!/usr/bin/env python3
"""生成一个带「文字 + 链接」的两页 PDF，专门验 PDF 文字层。

第 1 页：两行英文 + 一个外链注释（URI）+ 一个内部跳转注释（GoTo 第 2 页）
第 2 页：一行英文，用来确认内部链接跳过去了

用法: python3 scripts/make-link-pdf.py [输出路径]
"""
import sys

out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/linktest.pdf"

objs = []
# 1 Catalog / 2 Pages / 3 Page1 / 4 Page1 content / 5 Font
# 6 Page2 / 7 Page2 content / 8 URI link / 9 GoTo link
objs.append(b"<</Type/Catalog/Pages 2 0 R>>")
objs.append(b"<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>")
objs.append(
    b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]"
    b"/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R"
    b"/Annots[8 0 R 9 0 R]>>"
)
s1 = b"""BT /F1 24 Tf 72 760 Td (Chapter 3  Derivative and Monotonicity) Tj ET
BT /F1 13 Tf 72 720 Td (If f'(x) > 0 on an interval, f increases there.) Tj ET
BT /F1 13 Tf 72 696 Td (A stationary point is not always an extremum.) Tj ET
BT /F1 13 Tf 72 660 Td (External reference) Tj ET
BT /F1 13 Tf 72 624 Td (Next chapter) Tj ET"""
objs.append(b"<</Length " + str(len(s1)).encode() + b">>\nstream\n" + s1 + b"\nendstream")
objs.append(b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")

objs.append(
    b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]"
    b"/Resources<</Font<</F1 5 0 R>>>>/Contents 7 0 R>>"
)
s2 = b"""BT /F1 24 Tf 72 760 Td (Chapter 4  Applications) Tj ET
BT /F1 13 Tf 72 720 Td (You jumped here through an internal link.) Tj ET"""
objs.append(b"<</Length " + str(len(s2)).encode() + b">>\nstream\n" + s2 + b"\nendstream")

objs.append(
    b"<</Type/Annot/Subtype/Link/Rect[72 652 300 674]/Border[0 0 0]"
    b"/A<</S/URI/URI(https://example.com/inkboard)>>>>"
)
objs.append(
    b"<</Type/Annot/Subtype/Link/Rect[72 616 300 638]/Border[0 0 0]"
    b"/Dest[6 0 R/XYZ 0 842 0]>>"
)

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
print(out_path, len(out), "bytes")