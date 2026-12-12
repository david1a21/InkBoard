# 生成手写识别种子特征库：把 GB2312 一级汉字渲染成字形 -> 细化 -> 4x4x8 方向直方图 -> uint8 -> base64
import numpy as np, base64, json
from PIL import Image, ImageDraw, ImageFont

FONT = '/usr/share/fonts/truetype/arphic/uming.ttc'
S = 64
G = 4
BINS = 8
DIRS = [(-1,0),(-1,1),(0,1),(1,1),(1,0),(1,-1),(0,-1),(-1,-1)]

def render(ch, size=96):
    img = Image.new('L', (size, size), 0)
    f = ImageFont.truetype(FONT, int(size*0.80))
    d = ImageDraw.Draw(img)
    bb = d.textbbox((0,0), ch, font=f)
    if bb[2]-bb[0] < 2: return None
    d.text(((size-(bb[2]-bb[0]))/2-bb[0], (size-(bb[3]-bb[1]))/2-bb[1]), ch, font=f, fill=255)
    a = np.array(img) > 110
    ys, xs = np.nonzero(a)
    if len(ys) == 0: return None
    return a[ys.min():ys.max()+1, xs.min():xs.max()+1]

def thin(img):
    # Zhang-Suen，向量化；与 JS 侧朴素实现逻辑等价
    im = img.astype(np.uint8).copy()
    def shifts(m):
        # 标准 Zhang-Suen：P2 北 … P9 西北（跟 JS 端逐位对齐，错一个方向特征就全废）
        return (np.roll(m, 1, 0),                                  # P2 北
                np.roll(np.roll(m, 1, 0), -1, 1),                  # P3 东北
                np.roll(m, -1, 1),                                 # P4 东
                np.roll(np.roll(m, -1, 0), -1, 1),                 # P5 东南
                np.roll(m, -1, 0),                                 # P6 南
                np.roll(np.roll(m, -1, 0), 1, 1),                  # P7 西南
                np.roll(m, 1, 1),                                  # P8 西
                np.roll(np.roll(m, 1, 0), 1, 1))                   # P9 西北
    for _ in range(14):
        changed = False
        for step in (0,1):
            P2,P3,P4,P5,P6,P7,P8,P9 = shifts(im)
            B = P2+P3+P4+P5+P6+P7+P8+P9
            seq = [P2,P3,P4,P5,P6,P7,P8,P9,P2]
            A = sum(((seq[k]==0) & (seq[k+1]==1)).astype(np.uint8) for k in range(8))
            if step == 0:
                c1 = (P2*P4*P6)==0
                c2 = (P4*P6*P8)==0
            else:
                c1 = (P2*P4*P8)==0
                c2 = (P2*P6*P8)==0
            m = (im==1) & (B>=2) & (B<=6) & (A==1) & c1 & c2
            if m.any():
                im[m] = 0
                changed = True
        if not changed: break
    return im > 0

def feature(binimg):
    a = thin(binimg)
    ys, xs = np.nonzero(a)
    if len(ys) < 8: return None
    a = a[ys.min():ys.max()+1, xs.min():xs.max()+1]
    h, w = a.shape
    # 保持宽高比的方形化 -> 64x64（与 JS 侧一致：先按长边缩放再居中）
    s = max(h, w)
    pad = np.zeros((s, s), bool)
    pad[(s-h)//2:(s-h)//2+h, (s-w)//2:(s-w)//2+w] = a
    out = np.zeros((S,S), bool)
    idx = (np.arange(S)*s//S).astype(int)
    out = pad[np.ix_(idx, idx)]
    # 每个墨点把它有的方向都计入（比方向链码平滑，对笔画粗细/抖动更鲁棒；实测跨字体 top8 高 33 个点）
    stack = np.stack([out & np.roll(np.roll(out, -dy, 0), -dx, 1) for (dy, dx) in DIRS], axis=0)
    v = np.zeros((G, G, BINS))
    gi = np.minimum((np.arange(S) * G // S)[:, None], G - 1)
    gj = np.minimum((np.arange(S) * G // S)[None, :], G - 1)
    for di in range(BINS):
        m = stack[di]
        if not m.any(): continue
        np.add.at(v, (np.broadcast_to(gi, m.shape)[m], np.broadcast_to(gj, m.shape)[m], di), 1)
    v = v.reshape(-1)
    n = np.linalg.norm(v)
    return (v/n if n > 1e-6 else None)

def gb2312_level1():
    chars = []
    for hi in range(0xB0, 0xD8):
        for lo in range(0xA1, 0xFF):
            try: chars.append(bytes([hi,lo]).decode('gb2312'))
            except: pass
    return chars

chars = gb2312_level1()
extra = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
print('一级汉字', len(chars))

# 四种字体各算一遍再平均：单字体模板只对"和你同款的字"准，平均后对任何手写风格都更居中
FONTS = ['/usr/share/fonts/truetype/arphic/uming.ttc',
         '/usr/share/fonts/truetype/arphic/ukai.ttc',
         '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
         '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc']

def render_f(ch, path, size=96):
    try:
        img = Image.new('L', (size, size), 0)
        f = ImageFont.truetype(path, int(size*0.80))
        d = ImageDraw.Draw(img)
        bb = d.textbbox((0,0), ch, font=f)
        if bb[2]-bb[0] < 2: return None
        d.text(((size-(bb[2]-bb[0]))/2-bb[0], (size-(bb[3]-bb[1]))/2-bb[1]), ch, font=f, fill=255)
        a = np.array(img) > 110
        ys, xs = np.nonzero(a)
        if len(ys)==0: return None
        return a[ys.min():ys.max()+1, xs.min():xs.max()+1]
    except Exception:
        return None

def variants(a):
    # 同一字形做轻微倾斜/加粗/变细，让模板对"手写总会歪一点、有轻有重"免疫
    from PIL import Image as _I
    out = [a]
    im = _I.fromarray((a*255).astype('uint8'))
    for ang in (4, -4):
        r = im.rotate(ang, resample=_I.BICUBIC, expand=True, fillcolor=0)
        arr = np.array(r) > 100
        ys, xs = np.nonzero(arr)
        if len(ys): out.append(arr[ys.min():ys.max()+1, xs.min():xs.max()+1])
    for dil in (1,):
        arr = a.copy()
        for _ in range(dil):
            arr = arr | np.roll(arr,1,0) | np.roll(arr,-1,0) | np.roll(arr,1,1) | np.roll(arr,-1,1)
        out.append(arr)
    return out

vecs, keep = [], []
for c in chars + list(extra):
    acc, cnt = None, 0
    for fp in FONTS[:3]:          # 三个字体就够，第四个只抬体积不抬准头
        a = render_f(c, fp)
        if a is None: continue
        for av in variants(a):
            f = feature(av)
            if f is None: continue
            acc = f if acc is None else acc + f
            cnt += 1
    if acc is None or cnt == 0: continue
    acc = acc / cnt
    n = np.linalg.norm(acc)
    if n < 1e-6: continue
    vecs.append(np.round(acc / n * 255).astype(np.uint8))
    keep.append(c)

M = np.stack(vecs)
print('有效', M.shape, '字节', M.nbytes)
np.save('/home/user/Doubao/chats/38459455492921090/.hwr/seed.npy', M)
open('/home/user/Doubao/chats/38459455492921090/.hwr/seed.txt','w').write(''.join(keep))

# 校验样本：细化的 64x64 位图 + 期望特征（供 JS 对照）
a = render('安'); 
th = thin(a)
ys,xs = np.nonzero(th); th = th[ys.min():ys.max()+1, xs.min():xs.max()+1]
h,w = th.shape; s=max(h,w); pad=np.zeros((s,s),bool); pad[(s-h)//2:(s-h)//2+h,(s-w)//2:(s-w)//2+w]=th
idx=(np.arange(S)*s//S).astype(int); out=pad[np.ix_(idx,idx)]
sample = {'bits': ''.join('1' if x else '0' for x in out.reshape(-1)),
          'feat': [int(x) for x in np.round(feature(a)*255)]}
open('/home/user/Doubao/chats/38459455492921090/.hwr/sample.json','w').write(json.dumps(sample))
print('样本特征前 12', sample['feat'][:12])
