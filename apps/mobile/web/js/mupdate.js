/* InkBoard 手机端 - 检查更新
 *
 * 手机端没有桌面那套热更新：桌面是 Electron，主进程能把 Cloudflare 上的
 * code/*.js 拉下来覆盖本地；手机端的页面被打进 APK 的 assets 里，
 * 想换代码只能重新打包。所以这里做的是「知道自己旧了，并把新包送到手上」。
 *
 * 流程：fetch 线上 latest.json → 跟包里的 INKBOARD_VERSION 比 → 面板里给下载入口。
 */
(function () {
  const M = (window.MUPD = {});
  const DEFAULT_ENDPOINT = 'https://inkboard-8f9.pages.dev/mobile/latest.json';

  M.endpoint = DEFAULT_ENDPOINT;
  M.current = String(window.INKBOARD_VERSION || '').trim();
  M.built = String(window.INKBOARD_BUILT || '').trim();
  M.state = { checked: false, checking: false, hasNew: false, latest: '', url: '', notes: '', size: 0, err: '' };
  M.listeners = [];

  M.onChange = function (fn) { M.listeners.push(fn); };
  function emit() { M.listeners.forEach(function (f) { try { f(M.state); } catch (_) { } }); }

  /* 1.10.2 比 1.9.9 新：逐段按数字比，别用字符串比 */
  M.compare = function (a, b) {
    const pa = String(a || '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
    const pb = String(b || '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const x = pa[i] || 0, y = pb[i] || 0;
      if (x > y) return 1;
      if (x < y) return -1;
    }
    return 0;
  };

  M.check = async function (opts) {
    if (M.state.checking) return M.state;
    M.state.checking = true;
    emit();
    try {
      /* 只有 http(s) 需要防缓存；data:/blob: 加参数会把内容本身弄坏 */
      const needBust = /^https?:/i.test(M.endpoint);
      const url = needBust
        ? M.endpoint + (M.endpoint.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now()
        : M.endpoint;
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const latest = String(j.version || '').trim();
      if (!latest) throw new Error('清单里没有版本号');
      M.state = {
        checked: true, checking: false,
        hasNew: M.compare(latest, M.current) > 0,
        latest: latest,
        url: String(j.apk || ''),
        notes: String(j.notes || ''),
        size: Number(j.size) || 0,
        at: String(j.at || ''),
        err: ''
      };
    } catch (e) {
      M.state.checked = true;
      M.state.checking = false;
      M.state.err = String((e && e.message) || e);
      /* 离线是常态，别把网络错误当失败吓人 */
      if (/Failed to fetch|NetworkError|Load failed/i.test(M.state.err)) M.state.err = 'offline';
    }
    emit();
    return M.state;
  };

  /* 点下载：Capacitor 里 _system 会交给系统浏览器，那里才下得动 APK */
  M.openDownload = function () {
    const u = M.state.url;
    if (!u) return false;
    try {
      const native = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();
      const w = window.open(u, native ? '_system' : '_blank');
      if (!native && w) w.opener = null;
      return true;
    } catch (_) {
      return false;
    }
  };

  /* 万一系统浏览器没被唤起，至少有地址可复制 */
  M.copyDownload = async function () {
    const u = M.state.url;
    if (!u) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(u);
        return true;
      }
    } catch (_) { }
    const ta = document.createElement('textarea');
    ta.value = u;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { }
    document.body.removeChild(ta);
    return ok;
  };
})();