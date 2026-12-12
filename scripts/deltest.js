/* 删除笔记本回归测试（在渲染进程里跑）
   验的是真实代码路径：UI.deleteBookNow（界面点「删除」走的也是它）
   1) 删当前这本 → 文件真没了，且不会被自动保存/切本写回
   2) 删除记录（墓碑）落盘，供云同步把远端那份一起删掉
   3) 墓碑里的 id 会被「远端独有 → 下载」这一步跳过
*/
(async function () {
  const rows = [];
  const fails = [];
  const ok = function (name, cond, extra) {
    rows.push({ name: name, ok: !!cond, extra: extra === undefined ? null : extra });
    if (!cond) fails.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
  };
  const wait = (ms) => new Promise(function (r) { setTimeout(r, ms); });

  /* ---- 1. 造两本，回到甲本，留一个马上要落盘的定时器 ---- */
  IB.doc.create({ title: '甲本' });
  await IB.doc.saveNow('t');
  const idA = IB.doc.doc.id;
  IB.doc.create({ title: '乙本' });
  await IB.doc.saveNow('t');
  const idB = IB.doc.doc.id;
  const list0 = await IB.storage.list();
  ok('两本笔记本已建好', list0.length >= 2, { n: list0.length });

  const da = await IB.storage.load(idA);
  IB.doc.hydrate(da);
  IB.doc.touch();
  IB.doc.scheduleSave(60);                // 造一个「60ms 后自己落盘」的定时器
  ok('甲本是当前这本且处于脏状态', IB.doc.doc.id === idA && IB.doc.dirty === true);

  /* ---- 2. 删除当前这本（UI 的真实入口）---- */
  await IB.ui.deleteBookNow({ id: idA, title: '甲本' });
  await wait(900);                        // 足够让那个 60ms 的定时器触发
  const list1 = await IB.storage.list();
  const ghost = await IB.storage.load(idA);
  ok('删除后清单少一本', list1.length === list0.length - 1, { before: list0.length, after: list1.length });
  ok('被删的笔记本没有被写回（核心）', !ghost, { ghost: !!ghost });
  ok('删完自动切到了另一本', IB.doc.doc.id !== idA, { now: IB.doc.doc.id, was: idA });

  /* ---- 3. 墓碑 ---- */
  let tomb = [];
  try { tomb = await window.inkboard.deletedList(); } catch (_) { tomb = []; }
  const ids = (tomb || []).map(function (t) { return String(t.id); });
  ok('删除记录已落盘', ids.indexOf(String(idA)) >= 0, { tomb: ids });

  /* ---- 4. 同步下载环节会跳过它 ----
     这里等价模拟：给同步模块喂「远端还有甲本」的清单，看它会不会把甲本下载回来 */
  let pulled = null;
  try {
    pulled = await window.inkboard.syncDryRun({
      tomb: tomb,
      remote: [{ id: idA, title: '甲本', mtime: Date.now() }]
    });
  } catch (e) { pulled = { err: String((e && e.message) || e) }; }
  ok('同步不会把已删的笔记本再拉回来', pulled && pulled.wouldDownload === false, pulled);

  /* ---- 5. 不误删：乙本还在 ---- */
  const stillB = await IB.storage.load(idB);
  ok('另一本丝毫没受影响', !!(stillB && stillB.pages && stillB.pages.length));

  return { summary: (rows.length - fails.length) + '/' + rows.length + ' 通过', rows: rows, fails: fails };
})()