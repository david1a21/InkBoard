/* InkBoard - pptx.js
 * 导出 PPTX（PowerPoint 演示文稿）：一页笔记 = 一张 16:9 或等比画幅的幻灯片。
 *
 * 不依赖任何第三方库：
 *   1) 每页用 render.renderPageCanvas 栅格化成 PNG（笔迹是矢量的，这里只是上屏成图）；
 *   2) 手写 OOXML（presentation / slideMaster / slideLayout / theme / slide + rels）；
 *   3) 手写 ZIP（store 模式，不压缩）把零件打成一个包。
 * 因为 image 是 PNG、结构是明文 XML，PowerPoint / WPS / Keynote / Google Slides 都能直接打开，
 * 而且以后想再编辑，等于每页一张整页图。
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';

  const P = (IB.pptx = {});

  /* ---------------- CRC32 ---------------- */
  let crcTable = null;
  function makeCrcTable() {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  }
  function crc32(bytes) {
    if (!crcTable) crcTable = makeCrcTable();
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /* ---------------- 极简 ZIP（store，无压缩） ---------------- */
  function utf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
  }

  function buildZip(files) {
    // files: [{ name, data: Uint8Array }]
    const chunks = [];
    const central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

    const u16 = function (v) { return [v & 0xFF, (v >>> 8) & 0xFF]; };
    const u32 = function (v) { return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF]; };

    files.forEach(function (f) {
      const name = utf8(f.name);
      const data = f.data;
      const crc = crc32(data);
      const local = [].concat(
        u32(0x04034b50), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
        u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0)
      );
      chunks.push(new Uint8Array(local), name, data);
      central.push({ name: name, crc: crc, size: data.length, offset: offset });
      offset += local.length + name.length + data.length;
    });

    const cdStart = offset;
    let cdSize = 0;
    central.forEach(function (e) {
      const head = [].concat(
        u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
        u32(e.crc), u32(e.size), u32(e.size), u16(e.name.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(e.offset)
      );
      chunks.push(new Uint8Array(head), e.name);
      cdSize += head.length + e.name.length;
    });
    const eocd = [].concat(
      u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length),
      u32(cdSize), u32(cdStart), u16(0)
    );
    chunks.push(new Uint8Array(eocd));

    let total = 0;
    chunks.forEach(function (c) { total += c.length; });
    const out = new Uint8Array(total);
    let p = 0;
    chunks.forEach(function (c) { out.set(c, p); p += c.length; });
    return out;
  }
  P.buildZip = buildZip;

  /* ---------------- 工具 ---------------- */
  function dataUrlToBytes(url) {
    const b64 = String(url).split(',')[1] || '';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

  const EMPTY_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

  function themeXml() {
    const accent = ['4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47'];
    const clr = '<a:clrScheme name="InkBoard">' +
      '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
      '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
      '<a:dk2><a:srgbClr val="22252C"/></a:dk2><a:lt2><a:srgbClr val="F5F3EE"/></a:lt2>' +
      accent.map(function (c, i) { return '<a:accent' + (i + 1) + '><a:srgbClr val="' + c + '"/></a:accent' + (i + 1) + '>'; }).join('') +
      '<a:hlink><a:srgbClr val="5B8CFF"/></a:hlink><a:folHlink><a:srgbClr val="8B6BFF"/></a:folHlink></a:clrScheme>';
    const font = '<a:fontScheme name="InkBoard"><a:majorFont><a:latin typeface="Helvetica Neue"/>' +
      '<a:ea typeface="PingFang SC"/><a:cs typeface=""/></a:majorFont>' +
      '<a:minorFont><a:latin typeface="Helvetica Neue"/><a:ea typeface="PingFang SC"/><a:cs typeface=""/></a:minorFont></a:fontScheme>';
    const line = '<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
      '<a:prstDash val="solid"/></a:ln>';
    const fmt = '<a:fmtScheme name="InkBoard">' +
      '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
      '<a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill>' +
      '<a:solidFill><a:schemeClr val="phClr"><a:shade val="80000"/></a:schemeClr></a:solidFill></a:fillStyleLst>' +
      '<a:lnStyleLst>' + line + line + line + '</a:lnStyleLst>' +
      '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>' +
      '<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
      '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
      '<a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/></a:schemeClr></a:solidFill>' +
      '<a:solidFill><a:schemeClr val="phClr"><a:shade val="90000"/></a:schemeClr></a:solidFill></a:bgFillStyleLst>' +
      '</a:fmtScheme>';
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="InkBoard">' +
      '<a:themeElements>' + clr + font + fmt + '</a:themeElements>' +
      '<a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
  }

  /* ---------------- 主流程 ---------------- */
  /* opts: { scale, aspect: 'fit'|'16:9' } */
  P.buildPptx = async function (indices, opts) {
    opts = opts || {};
    const doc = IB.doc.doc;
    const scale = opts.scale || 1.6;
    const first = doc.pages[indices[0]];

    // 幻灯片尺寸：默认按纸张比例（整页铺满），也可以强制 16:9
    const SLIDE_W = 12192000;                              // 13.333in
    let SLIDE_H;
    if (opts.aspect === '16:9') SLIDE_H = Math.round(SLIDE_W * 9 / 16);
    else SLIDE_H = Math.round(SLIDE_W * (first.h / first.w));

    // 16:9 放映模式下整页等比居中，不拉伸
    let pic = { x: 0, y: 0, cx: SLIDE_W, cy: SLIDE_H };
    if (opts.aspect === '16:9') {
      const ratio = first.w / first.h;
      let cx = SLIDE_W, cy = Math.round(SLIDE_W / ratio);
      if (cy > SLIDE_H) { cy = SLIDE_H; cx = Math.round(SLIDE_H * ratio); }
      pic = { x: Math.round((SLIDE_W - cx) / 2), y: Math.round((SLIDE_H - cy) / 2), cx: cx, cy: cy };
    }

    const files = [];
    const slides = [];

    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      await IB.pdf.ensurePage(IB.doc.doc.pages[idx], scale);
      const cv = IB.render.renderPageCanvas(idx, scale);
      const png = dataUrlToBytes(cv.toDataURL('image/png'));
      slides.push({ n: i + 1, png: png });
      // 每页让出一帧：否则整本导出时进度条会一动不动地卡住
      if (opts.onStep) opts.onStep(i + 1, indices.length);
      await new Promise(function (r) { setTimeout(r, 0); });
    }

    /* [Content_Types].xml */
    let ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>';
    slides.forEach(function (s) {
      ct += '<Override PartName="/ppt/slides/slide' + s.n + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>';
    });
    ct += '</Types>';
    files.push({ name: '[Content_Types].xml', data: utf8(ct) });

    /* _rels/.rels */
    files.push({
      name: '_rels/.rels', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>')
    });

    /* ppt/presentation.xml */
    let sldIds = '';
    slides.forEach(function (s) {
      sldIds += '<p:sldId id="' + (256 + s.n - 1) + '" r:id="rId' + (s.n + 1) + '"/>';
    });
    files.push({
      name: 'ppt/presentation.xml', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<p:presentation ' + NS + ' saveSubsetFonts="1">' +
        '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
        '<p:sldIdLst>' + sldIds + '</p:sldIdLst>' +
        '<p:sldSz cx="' + SLIDE_W + '" cy="' + SLIDE_H + '"/>' +
        '<p:notesSz cx="6858000" cy="9144000"/>' +
        '</p:presentation>')
    });

    /* ppt/_rels/presentation.xml.rels */
    let prels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>';
    slides.forEach(function (s) {
      prels += '<Relationship Id="rId' + (s.n + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + s.n + '.xml"/>';
    });
    prels += '</Relationships>';
    files.push({ name: 'ppt/_rels/presentation.xml.rels', data: utf8(prels) });

    /* slideMaster */
    files.push({
      name: 'ppt/slideMasters/slideMaster1.xml', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<p:sldMaster ' + NS + '><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
        '<p:spTree>' + EMPTY_TREE + '</p:spTree></p:cSld>' +
        '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" ' +
        'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
        '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
        '</p:sldMaster>')
    });
    files.push({
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
        '</Relationships>')
    });

    /* slideLayout */
    files.push({
      name: 'ppt/slideLayouts/slideLayout1.xml', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<p:sldLayout ' + NS + ' type="blank" preserve="1"><p:cSld name="Blank">' +
        '<p:spTree>' + EMPTY_TREE + '</p:spTree></p:cSld>' +
        '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>')
    });
    files.push({
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        '</Relationships>')
    });

    /* theme */
    files.push({ name: 'ppt/theme/theme1.xml', data: utf8(themeXml()) });

    /* 每页 slide + 图片 */
    slides.forEach(function (s) {
      const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<p:sld ' + NS + '><p:cSld><p:spTree>' + EMPTY_TREE +
        '<p:pic><p:nvPicPr><p:cNvPr id="2" name="Page ' + s.n + '"/>' +
        '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
        '<p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
        '<p:spPr><a:xfrm><a:off x="' + pic.x + '" y="' + pic.y + '"/><a:ext cx="' + pic.cx + '" cy="' + pic.cy + '"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
        '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
      files.push({ name: 'ppt/slides/slide' + s.n + '.xml', data: utf8(xml) });
      files.push({
        name: 'ppt/slides/_rels/slide' + s.n + '.xml.rels', data: utf8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image' + s.n + '.png"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
          '</Relationships>')
      });
      files.push({ name: 'ppt/media/image' + s.n + '.png', data: s.png });
    });

    return { bytes: buildZip(files), slideW: SLIDE_W, slideH: SLIDE_H, count: slides.length };
  };
})(window.IB);