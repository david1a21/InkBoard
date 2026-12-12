/* InkBoard - docx.js
 * Word 导出：不引第三方库，直接手写 OOXML（WordprocessingML），
 * 再用 pptx 里那套 ZIP 打包器封成 .docx（Word 对 stored/无压缩的包同样认）。
 *
 * 两种模式，覆盖两种真实用途：
 *   text  —— 只导文字，交给老师在 Word 里继续编辑（真·文档）
 *   pages —— 每页整页截图，手写笔迹原样保留（打印、交作业）
 */
window.IB = window.IB || {};
(function (IB) {
  'use strict';
  const D = (IB.docx = {});

  /* 中文字体：Word 里只认系统字体名，这里把画布上的字体族映射过去 */
  const FONT = {
    system: 'Microsoft YaHei', sans: 'Microsoft YaHei',
    serif: 'SimSun', kai: 'KaiTi', mono: 'Consolas'
  };

  /* A4：页宽 11906 twip、页高 16838 twip、四边距各 1440 twip（2.54cm）
     1 twip = 635 EMU。图片要按「内容区」宽度等比缩放，不能撑破版心。 */
  const PAGE_W_TW = 11906, PAGE_H_TW = 16838, MARGIN_TW = 1440;
  const EMU_PER_TWIP = 635;
  const CONTENT_W_EMU = (PAGE_W_TW - MARGIN_TW * 2) * EMU_PER_TWIP;
  const CONTENT_H_EMU = (PAGE_H_TW - MARGIN_TW * 2) * EMU_PER_TWIP;
  /* 文档像素 → 磅：纸宽 1240px 对应版心 15.9cm，1px ≈ 0.363pt；Word 的 sz 是半磅 */
  const PX_TO_HALFPT = 0.727;

  const NS_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

  function utf8(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        const c2 = str.charCodeAt(++i);
        const cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
        out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function hexColor(c) {
    const m = /^#?([0-9a-fA-F]{6})$/.exec(String(c || '').trim());
    return m ? m[1].toUpperCase() : '22252C';
  }

  function dataUrlToBytes(url) {
    const b64 = String(url).split(',')[1] || '';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function jcOf(align) {
    return align === 'center' ? '<w:jc w:val="center"/>'
      : align === 'right' ? '<w:jc w:val="right"/>' : '';
  }

  /* 一个文字段落。文字元素里的换行拆成多个段落（Word 里更自然） */
  function textPara(line, t, opts) {
    const o = opts || {};
    const sz = Math.max(12, Math.round((t.size || 34) * PX_TO_HALFPT));
    const font = FONT[t.font] || FONT.system;
    return '<w:p><w:pPr>' +
      '<w:spacing w:before="0" w:after="' + (o.after || 60) + '" w:line="' + Math.round(240 * (t.lh || 1.35)) + '" w:lineRule="auto"/>' +
      jcOf(t.align) +
      '</w:pPr><w:r><w:rPr>' +
      '<w:rFonts w:ascii="' + font + '" w:hAnsi="' + font + '" w:eastAsia="' + font + '"/>' +
      (t.bold ? '<w:b/>' : '') + (t.italic ? '<w:i/>' : '') +
      '<w:color w:val="' + hexColor(t.color) + '"/>' +
      '<w:sz w:val="' + sz + '"/><w:szCs w:val="' + sz + '"/>' +
      '</w:rPr><w:t xml:space="preserve">' + esc(line) + '</w:t></w:r></w:p>';
  }

  function imagePara(rid, cx, cy, id) {
    return '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="180"/></w:pPr>' +
      '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
      '<wp:extent cx="' + cx + '" cy="' + cy + '"/>' +
      '<wp:docPr id="' + id + '" name="Picture ' + id + '"/>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic><pic:nvPicPr><pic:cNvPr id="' + id + '" name="page' + id + '.jpg"/><pic:cNvPicPr/></pic:nvPicPr>' +
      '<pic:blipFill><a:blip r:embed="' + rid + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
      '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
      '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  }

  function pageBreak() {
    return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  }

  function stylesXml() {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<w:styles ' + NS_W + '>' +
      '<w:docDefaults><w:rPrDefault><w:rPr>' +
      '<w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/>' +
      '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
      '</w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:after="60" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
      '</w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/><w:qFormat/></w:style>' +
      '</w:styles>';
  }

  /* 主入口。
     indices：要导出的页序号
     opts.mode：'text' | 'pages'
     opts.onStep(i, n)：每处理完一页回调一次（用于进度条） */
  D.buildDocx = async function (indices, opts, onStep) {
    opts = opts || {};
    const doc = IB.doc.doc;
    const mode = opts.mode === 'text' ? 'text' : 'pages';
    const title = doc.title || 'InkBoard 笔记';

    const bodyParts = [];
    const media = [];
    const rels = [];

    /* 文档标题 */
    bodyParts.push(textPara(title, { size: 48, bold: true, color: '#1C1916', font: 'sans', align: 'left' }, { after: 200 }));
    if (opts.stamp !== false) {
      bodyParts.push(textPara('导出于 ' + new Date().toLocaleString('zh-CN'), { size: 20, color: '#8A8073', font: 'sans' }, { after: 220 }));
    }

    let rid = 10;
    let picId = 1;

    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      const page = doc.pages[idx];
      if (!page) continue;
      if (i > 0) bodyParts.push(pageBreak());

      if (mode === 'text') {
        const items = [];
        doc.layers.forEach(function (l) {
          if (l.visible === false) return;
          (page.texts && page.texts[l.id] ? page.texts[l.id] : []).forEach(function (t) { items.push(t); });
        });
        items.sort(function (a, b) { return (a.y || 0) - (b.y || 0); });
        if (!items.length) {
          bodyParts.push(textPara('（第 ' + (idx + 1) + ' 页没有文字）', { size: 24, color: '#8A8073', font: 'sans' }));
        }
        items.forEach(function (t) {
          const lines = String(t.text == null ? '' : t.text).split('\n');
          lines.forEach(function (line) { bodyParts.push(textPara(line || ' ', t)); });
        });
      } else {
        await IB.pdf.ensurePage(page, opts.scale || 1.7);
        const cv = IB.render.renderPageCanvas(idx, opts.scale || 1.7);
        const bytes = dataUrlToBytes(cv.toDataURL('image/jpeg', 0.9));
        const name = 'page' + (i + 1) + '.jpg';
        media.push({ name: 'word/media/' + name, data: bytes });

        let cx = CONTENT_W_EMU;
        let cy = Math.round(cx * (page.h / page.w));
        if (cy > CONTENT_H_EMU) { cy = CONTENT_H_EMU; cx = Math.round(cy * (page.w / page.h)); }
        bodyParts.push(imagePara('rId' + rid, cx, cy, picId));
        rels.push({
          id: 'rId' + rid,
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
          target: 'media/' + name
        });
        rid++;
        picId++;
      }

      if (onStep) onStep(i + 1, indices.length);
      // 每页让出一帧，进度条才会动
      await new Promise(function (r) { setTimeout(r, 0); });
    }

    const sectPr = '<w:sectPr>' +
      '<w:pgSz w:w="' + PAGE_W_TW + '" w:h="' + PAGE_H_TW + '"/>' +
      '<w:pgMar w:top="' + MARGIN_TW + '" w:right="' + MARGIN_TW + '" w:bottom="' + MARGIN_TW + '" w:left="' + MARGIN_TW +
      '" w:header="851" w:footer="992" w:gutter="0"/>' +
      '</w:sectPr>';

    const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<w:document ' + NS_W + '><w:body>' + bodyParts.join('') + sectPr + '</w:body></w:document>';

    const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="jpg" ContentType="image/jpeg"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      '</Types>';

    const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
      '</Relationships>';

    let docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>';
    rels.forEach(function (r) {
      docRels += '<Relationship Id="' + r.id + '" Type="' + r.type + '" Target="' + r.target + '"/>';
    });
    docRels += '</Relationships>';

    const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const core = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      '<dc:title>' + esc(title) + '</dc:title>' +
      '<dc:creator>InkBoard</dc:creator>' +
      '<cp:lastModifiedBy>InkBoard</cp:lastModifiedBy>' +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + nowIso + '</dcterms:created>' +
      '<dcterms:modified xsi:type="dcterms:W3CDTF">' + nowIso + '</dcterms:modified>' +
      '</cp:coreProperties>';

    const app = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
      'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      '<Application>InkBoard</Application><AppVersion>1.6</AppVersion></Properties>';

    const files = [
      { name: '[Content_Types].xml', data: utf8(contentTypes) },
      { name: '_rels/.rels', data: utf8(rootRels) },
      { name: 'word/document.xml', data: utf8(documentXml) },
      { name: 'word/_rels/document.xml.rels', data: utf8(docRels) },
      { name: 'word/styles.xml', data: utf8(stylesXml()) },
      { name: 'docProps/core.xml', data: utf8(core) },
      { name: 'docProps/app.xml', data: utf8(app) }
    ].concat(media);

    return { bytes: IB.pptx.buildZip(files), pages: indices.length, images: media.length, mode: mode };
  };

  /* ============================================================
   *  读 Word（.docx → 笔记页）
   *  浏览器/Electron 都没有现成的 zip 解压 API 能直接给到某个成员，
   *  所以这里手写一遍中央目录遍历，只取自己需要的两个成员。
   *  inflate 交给原生 DecompressionStream('deflate-raw')，不引第三方库。
   * ============================================================ */
  const NSW = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0); }
  function utf8Dec(b) { return new TextDecoder('utf-8').decode(b); }

  function findEocd(b) {
    const stop = Math.max(0, b.length - 66000);
    for (let i = b.length - 22; i >= stop; i--) if (u32(b, i) === 0x06054b50) return i;
    return -1;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持解压（需要 DecompressionStream）');
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  /* 从 zip 里取一个成员；找不到返回 null */
  async function zipRead(bytes, want) {
    const eocd = findEocd(bytes);
    if (eocd < 0) throw new Error('不是有效的 docx（找不到 zip 结尾）');
    const count = u16(bytes, eocd + 10);
    let off = u32(bytes, eocd + 16);
    for (let i = 0; i < count; i++) {
      if (u32(bytes, off) !== 0x02014b50) break;
      const method = u16(bytes, off + 10);
      const csize = u32(bytes, off + 20);
      const nlen = u16(bytes, off + 28);
      const elen = u16(bytes, off + 30);
      const clen = u16(bytes, off + 32);
      const lho = u32(bytes, off + 42);
      const name = utf8Dec(bytes.subarray(off + 46, off + 46 + nlen));
      if (name === want) {
        const lname = u16(bytes, lho + 26);
        const lextra = u16(bytes, lho + 28);
        const start = lho + 30 + lname + lextra;
        const raw = bytes.subarray(start, start + csize);
        if (method === 0) return raw;
        if (method === 8) return await inflateRaw(raw);
        throw new Error('不支持的压缩方式 ' + method);
      }
      off += 46 + nlen + elen + clen;
    }
    return null;
  }

  function txtOf(el) {
    let s = '';
    const kids = el.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (n.nodeType !== 1) continue;
      const ln = n.localName;
      if (ln === 't') s += n.textContent;
      else if (ln === 'tab') s += '    ';
      else if (ln === 'br' || ln === 'cr') s += '\n';
      else if (ln === 'noBreakHyphen') s += '-';
      else if (ln === 'delText' || ln === 'instrText') continue;
      else s += txtOf(n);   // w:t 在 w:r 里，得往下钻
    }
    return s;
  }

  function firstChild(el, localName) {
    if (!el) return null;
    for (let i = 0; i < el.childNodes.length; i++) {
      const n = el.childNodes[i];
      if (n.nodeType === 1 && n.localName === localName) return n;
    }
    return null;
  }

  function attr(el, name) {
    if (!el) return null;
    return el.getAttributeNS(NSW, name) || el.getAttribute('w:' + name) || el.getAttribute(name);
  }

  const FONT_BACK = { 'SimSun': 'serif', 'Songti SC': 'serif', 'STSong': 'serif', 'KaiTi': 'kai', 'Kaiti SC': 'kai', 'STKaiti': 'kai', 'Consolas': 'mono', 'Courier New': 'mono', 'Microsoft YaHei': 'sans', 'PingFang SC': 'sans', 'SimHei': 'sans' };
  function fontId(name) { return FONT_BACK[String(name || '').trim()] || 'system'; }

  const ALIGN = { center: 'center', right: 'right', end: 'right', both: 'left', left: 'left', start: 'left', distribute: 'left' };

  /* 半磅 → 文档像素。0.727 是导出时的 px→halfpt 系数，这里取倒数，保证「导出再导入」字号不变 */
  function halfPtToPx(v) { return Math.round(v / 0.727 * 100) / 100; }

  function parseParagraph(p) {
    const text = txtOf(p).replace(/\u00a0/g, ' ');
    const pPr = firstChild(p, 'pPr');
    const jc = pPr ? firstChild(pPr, 'jc') : null;
    const styleEl = pPr ? firstChild(pPr, 'pStyle') : null;
    const styleName = styleEl ? String(attr(styleEl, 'val') || '') : '';
    const heading = /^(Heading|Title|标题)/i.test(styleName);
    const out = { text: text, align: ALIGN[attr(jc, 'val')] || 'left', size: 0, bold: false, italic: false, font: 'system', heading: heading };
    // 样式取自第一个有内容的 run（Word 里一段内混排的情况笔记里没法一一对应，取首段样式即可）
    const runs = p.getElementsByTagNameNS(NSW, 'r');
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (!txtOf(r)) continue;
      const rPr = firstChild(r, 'rPr');
      if (!rPr) break;
      const sz = firstChild(rPr, 'sz');
      if (sz && attr(sz, 'val')) out.size = halfPtToPx(parseFloat(attr(sz, 'val')));
      out.bold = !!firstChild(rPr, 'b') && attr(firstChild(rPr, 'b'), 'val') !== '0';
      out.italic = !!firstChild(rPr, 'i') && attr(firstChild(rPr, 'i'), 'val') !== '0';
      const rf = firstChild(rPr, 'rFonts');
      if (rf) out.font = fontId(attr(rf, 'eastAsia') || attr(rf, 'ascii') || attr(rf, 'hAnsi'));
      const col = firstChild(rPr, 'color');
      if (col && attr(col, 'val') && attr(col, 'val') !== 'auto') out.color = '#' + String(attr(col, 'val')).slice(-6);
      break;
    }
    if (!out.size) out.size = heading ? 44 : 33;
    if (out.size < 16) out.size = 16;
    if (out.size > 90) out.size = 90;
    return out;
  }

  /* 返回 [{ w, h, texts: [...] }]，由 UI 负责塞进文档 */
  D.readDocx = async function (bytes, paper, onStep) {
    const xmlBytes = await zipRead(bytes, 'word/document.xml');
    if (!xmlBytes) throw new Error('docx 里没有 word/document.xml');
    if (onStep) onStep(0.45, '读取正文');
    const dom = new DOMParser().parseFromString(utf8Dec(xmlBytes), 'application/xml');
    const err = dom.getElementsByTagName('parsererror')[0];
    if (err) throw new Error('document.xml 解析失败');
    const body = dom.getElementsByTagNameNS(NSW, 'body')[0];
    if (!body) throw new Error('docx 正文为空');

    const paras = [];
    for (let i = 0; i < body.childNodes.length; i++) {
      const n = body.childNodes[i];
      if (n.nodeType !== 1) continue;
      if (n.localName === 'p') paras.push(parseParagraph(n));
      else if (n.localName === 'tbl') {
        // 表格先按「一行行文字」平铺，保住内容不丢；不做表格还原
        const rows = n.getElementsByTagNameNS(NSW, 'tr');
        for (let r = 0; r < rows.length; r++) {
          const cells = rows[r].getElementsByTagNameNS(NSW, 'tc');
          const parts = [];
          for (let c = 0; c < cells.length; c++) {
            const cellsPs = cells[c].getElementsByTagNameNS(NSW, 'p');
            let cellText = '';
            for (let k = 0; k < cellsPs.length; k++) {
              const t = txtOf(cellsPs[k]).trim();
              if (t) cellText += (cellText ? ' ' : '') + t;
            }
            if (cellText) parts.push(cellText);
          }
          if (parts.length) paras.push({ text: parts.join('   |   '), align: 'left', size: 30, bold: false, italic: false, font: 'system', heading: false });
        }
      }
    }
    if (onStep) onStep(0.7, '排版 ' + paras.length + ' 段');

    // 笔记里的文字对象只认 \n（编辑时手动回车），不认 w 自动折行，
    // 所以导入的段落得先按版心宽度逐字量好再插换行，否则会直直跑出纸外。
    const mctx = document.createElement('canvas').getContext('2d');
    function wrapToWidth(text, cssFont, maxW) {
      mctx.font = cssFont;
      const out = [];
      String(text).split('\n').forEach(function (para) {
        let line = '';
        Array.from(para).forEach(function (ch) {
          const next = line + ch;
          if (line && mctx.measureText(next).width > maxW) { out.push(line); line = ch; }
          else line = next;
        });
        out.push(line);
      });
      return out.join('\n');
    }

    const pw = (paper && paper.w) || 1240;
    const ph = (paper && paper.h) || 1754;
    const margin = Math.round((paper && paper.margin) || 96);
    const boxW = pw - margin * 2;
    const pages = [];
    let page = { w: pw, h: ph, texts: [] };
    pages.push(page);
    let y = margin;

    for (let i = 0; i < paras.length; i++) {
      const para = paras[i];
      const block = {
        x: margin, y: y, w: boxW,
        text: para.text,
        size: para.size,
        color: para.color || '#22252C',
        font: para.font,
        bold: para.bold,
        italic: para.italic,
        align: para.align
      };
      block.text = wrapToWidth(block.text, IB.text.fontCss(block), boxW);
      const probe = IB.text.create(block);
      const lh = IB.text.lineHeight(probe);
      const lines = Math.max(1, IB.text.lines(probe).length);
      const hh = lh * lines;
      if (y + hh > ph - margin && y > margin) {
        page = { w: pw, h: ph, texts: [] };
        pages.push(page);
        y = margin;
        block.y = y;
      }
      if (para.text.trim()) page.texts.push(Object.assign(block, { id: undefined }));
      y += hh + Math.round((para.size || 33) * 0.28);
    }

    // 去掉尾部空页
    while (pages.length > 1 && !pages[pages.length - 1].texts.length) pages.pop();
    return pages;
  };

  /* 把读出来的页塞进当前文档：append = 追加到末尾；replace = 用第一页替换当前页的文字 */
  D.applyToDoc = function (pages, mode) {
    const doc = IB.doc.doc;
    const layerId = IB.doc.activeLayerId;
    function mkPage(pg) {
      const page = {
        id: IB.util.uid('pg'), title: '', w: pg.w, h: pg.h,
        template: (doc.paper && doc.paper.template) || 'blank',
        bg: null, ink: {}, texts: {}
      };
      doc.layers.forEach(function (l) { page.ink[l.id] = []; page.texts[l.id] = []; });
      if (!page.texts[layerId]) page.texts[layerId] = [];
      pg.texts.forEach(function (t) { page.texts[layerId].push(IB.text.create(t)); });
      return page;
    }
    const firstIndex = mode === 'replace' ? IB.doc.pageIndex : doc.pages.length;
    const idxBefore = IB.doc.pageIndex;
    const pagesBefore = doc.pages.slice();
    const replacedPage = mode === 'replace' ? doc.pages[IB.doc.pageIndex] : null;
    const replacedTexts = replacedPage ? JSON.parse(JSON.stringify(replacedPage.texts || {})) : null;
    if (mode === 'replace') {
      const cur = doc.pages[IB.doc.pageIndex];
      if (cur) {
        if (!cur.texts) cur.texts = {};
        doc.layers.forEach(function (l) { cur.texts[l.id] = []; });
        cur.texts[layerId] = [];
        pages[0].texts.forEach(function (t) { cur.texts[layerId].push(IB.text.create(t)); });
        pages.slice(1).forEach(function (pg) { doc.pages.push(mkPage(pg)); });
      } else {
        pages.forEach(function (pg) { doc.pages.push(mkPage(pg)); });
      }
    } else {
      pages.forEach(function (pg) { doc.pages.push(mkPage(pg)); });
    }
    /* 和 PDF 导入一样：给「导入」本身留一条撤销，而不是把历史整个清掉 */
    const beforePages = pagesBefore;
    const afterPages = doc.pages.slice();
    IB.doc.history.push({
      label: '导入 Word',
      undo: function () {
        if (replacedPage) {
          replacedPage.texts = JSON.parse(JSON.stringify(replacedTexts || {}));
          doc.layers.forEach(function (l) { if (!replacedPage.texts[l.id]) replacedPage.texts[l.id] = []; });
        }
        doc.pages.length = 0;
        beforePages.forEach(function (p) { doc.pages.push(p); });
        IB.doc.pageIndex = Math.min(idxBefore, doc.pages.length - 1);
        IB.doc.emit('pages'); IB.doc.emit('invalidate');
      },
      redo: function () {
        doc.pages.length = 0;
        afterPages.forEach(function (p) { doc.pages.push(p); });
        IB.doc.emit('pages'); IB.doc.emit('invalidate');
      }
    });
    IB.doc.touch();
    IB.doc.emit('pages');
    IB.doc.emit('invalidate');
    IB.doc.emit('change', { reason: 'docx-import' });
    IB.doc.saveNow('docx');
    return { firstIndex: firstIndex };
  };

  D.mimeExt = 'docx';
})(window.IB);