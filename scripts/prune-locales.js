/* InkBoard 打包后语言包裁剪（afterPack 钩子）。
 *
 * electron-builder 自带的 electronLanguages 是「精确匹配文件名」，但各平台命名不一致：
 *   macOS 是 zh_CN.lproj（下划线、目录），Windows/Linux 是 zh-CN.pak（连字符、文件）。
 * 一份名单没法同时满足，填错还会把 en-US 也整包删掉。这里按语言前缀统一处理，
 * 只保留英语与简/繁中文，其余 Chromium 语言资源全部移除。
 *
 * 注意：只删 locales/*.pak 与 *.lproj，不动 icudtl.dat / *.so / LICENSES，
 * 那些分别是编码数据、图形后端和开源许可，删了会崩或缺归属。
 */
const fs = require('fs');
const path = require('path');

function kept(lang) {
  // en / en-US / en_GB / zh_CN / zh-CN / zh_TW ...
  return /^(en|zh)([-_]|$)/i.test(lang);
}

async function sizeAndRemove(target) {
  let bytes = 0;
  const collect = (p) => {
    let st;
    try { st = fs.statSync(p); } catch (_) { return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) collect(path.join(p, name));
    } else {
      bytes += st.size;
    }
  };
  collect(target);
  await fs.promises.rm(target, { recursive: true, force: true });
  return bytes;
}

module.exports = async function (context) {
  const root = context.appOutDir;
  let freed = 0;
  let removed = 0;

  async function walk(dir, depth) {
    if (depth > 10) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) { return; }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);

      if (ent.name === 'locales') {
        let files = [];
        try { files = fs.readdirSync(full); } catch (_) { continue; }
        for (const f of files) {
          if (!f.endsWith('.pak')) continue;
          const lang = f.slice(0, -'.pak'.length);
          if (!kept(lang)) {
            freed += await sizeAndRemove(path.join(full, f));
            removed++;
          }
        }
        continue; // locales 里没有需要递归的子目录
      }

      if (ent.name.endsWith('.lproj')) {
        const lang = ent.name.slice(0, -'.lproj'.length);
        if (!kept(lang)) {
          freed += await sizeAndRemove(full);
          removed++;
        }
        continue;
      }

      await walk(full, depth + 1);
    }
  }

  await walk(root, 0);
  console.log(`[prune-locales] removed ${removed} non-en/zh language resources, freed ${(freed / 1048576).toFixed(1)} MB`);
};
