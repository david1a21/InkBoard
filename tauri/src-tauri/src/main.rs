// InkBoard — Tauri 实验壳
// 目标：不修改 Electron 版本（main.js / preload.js / electron-builder 全部保留），
// 用系统 WebView 承载同一份 src/ 界面，验证体积、启动与桥接的可行性。
//
// 已接入：应用信息、笔记存储（原子写 + 历史备份 + 墓碑）、PDF 原字节外置、
//         文件导入导出对话框、窗口控制、退出握手、app:// 协议（含热更新覆盖目录）、
//         与 Electron 同协议的界面热更新、macOS 原生压感桥。
// 暂未接入：云同步（WebDAV/CF）、LibreOffice 转换、剪贴板图片。

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::Digest;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// macOS 原生压感桥：WKWebView 拿不到数位板压力，改由 AppKit 本地事件监听读 NSEvent.pressure，
/// 再通过 Tauri 事件推给页面。其他平台这几行完全不参与编译。
#[cfg(target_os = "macos")]
mod pressure_mac {
    use serde_json::json;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Emitter};

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static LAST_EMIT: AtomicI64 = AtomicI64::new(0);

    extern "C" {
        fn inkboard_install_pressure_monitor();
        fn inkboard_pressure_available() -> i32;
    }

    #[no_mangle]
    pub extern "C" fn inkboard_pressure_cb(value: f32, x: f64, y: f64) {
        // 笔事件可能达到 200Hz+。JS 只在 pointer 采样时读最新压力，
        // 8ms 推送上限（约 120Hz）足够跟手，也避免高频 IPC 本身抢占 WebView 主线程。
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let last = LAST_EMIT.load(Ordering::Relaxed);
        if now_ms - last < 8 {
            return;
        }
        LAST_EMIT.store(now_ms, Ordering::Relaxed);
        if let Some(app) = APP.get() {
            let _ = app.emit(
                "pressure",
                json!({ "value": value as f64, "x": x, "y": y, "t": now_ms }),
            );
        }
    }

    #[no_mangle]
    pub extern "C" fn inkboard_pen_proximity_cb(active: i32) {
        if let Some(app) = APP.get() {
            let _ = app.emit("pen-proximity", json!({ "active": active != 0 }));
        }
    }

    pub fn start(app: AppHandle) {
        let _ = APP.set(app);
        unsafe { inkboard_install_pressure_monitor(); }
    }

    pub fn available() -> bool {
        unsafe { inkboard_pressure_available() != 0 }
    }
}

const MAX_BACKUPS: usize = 40;
const MAX_BACKUP_BYTES: u64 = 200 * 1024 * 1024;
const TOMB_DAYS: i64 = 30;

/* ---------------- 存储路径（与 Electron 版保持一致，方便直接读到旧笔记） ---------------- */
fn data_root() -> PathBuf {
    if let Ok(p) = std::env::var("INKBOARD_DATA_ROOT") {
        return PathBuf::from(p);
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("InkBoard")
        .join("InkBoard")
}
fn docs_dir() -> PathBuf { data_root().join("documents") }
fn backups_dir() -> PathBuf { data_root().join("backups") }
fn pdfs_dir() -> PathBuf { data_root().join("pdfs") }
fn meta_dir() -> PathBuf { data_root().join("meta") }
fn office_root() -> PathBuf { data_root().join("office") }

fn ensure_dirs() -> std::io::Result<()> {
    fs::create_dir_all(docs_dir())?;
    fs::create_dir_all(backups_dir())?;
    fs::create_dir_all(meta_dir())?;
    Ok(())
}

fn safe_id(id: &str) -> String {
    let raw = if id.is_empty() { "doc" } else { id };
    raw.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' { c } else { '_' })
        .take(80)
        .collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/* ---------------- 墓碑（删除记录） ---------------- */
fn tomb_file() -> PathBuf { data_root().join("deleted.json") }

fn read_tomb() -> Vec<Value> {
    fs::read_to_string(tomb_file())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

fn write_tomb(arr: Vec<Value>) -> Vec<Value> {
    let cut = now_ms() - TOMB_DAYS * 86400 * 1000;
    let keep: Vec<Value> = arr
        .into_iter()
        .filter(|t| {
            t.get("at").and_then(|a| a.as_i64()).map(|a| a > cut).unwrap_or(false)
                && t.get("id").and_then(|i| i.as_str()).is_some()
        })
        .collect();
    let _ = fs::create_dir_all(data_root());
    let _ = fs::write(tomb_file(), serde_json::to_string(&keep).unwrap_or_else(|_| "[]".into()));
    keep
}

fn tomb_add(id: &str) {
    let mut arr = read_tomb();
    let rec = json!({ "id": id, "at": now_ms() });
    if let Some(pos) = arr.iter().position(|t| t.get("id").and_then(|i| i.as_str()) == Some(id)) {
        arr[pos] = rec;
    } else {
        arr.push(rec);
    }
    write_tomb(arr);
}

/* ---------------- 序列化结构 ---------------- */
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    platform: String,
    version: String,
    data_dir: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    path: String,
    size: usize,
    backup: String,
    at: i64,
}

/* ---------------- 笔记存储 ---------------- */
fn write_meta(id: &str, meta: &Value, size: u64) {
    let _ = fs::create_dir_all(meta_dir());
    let m = json!({
        "id": id,
        "title": meta.get("title").and_then(|v| v.as_str()).unwrap_or(""),
        "updatedAt": meta.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or_else(now_ms),
        "pages": meta.get("pages").and_then(|v| v.as_u64()).unwrap_or(0),
        "size": size,
    });
    let _ = fs::write(meta_dir().join(format!("{}.json", id)), m.to_string());
}

fn backup_dir_for(id: &str) -> PathBuf { backups_dir().join(id) }

fn prune_backups(dir: &Path) {
    let mut files: Vec<(String, u64)> = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") { continue; }
            let size = ent.metadata().map(|m| m.len()).unwrap_or(0);
            files.push((name, size));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut total: u64 = files.iter().map(|(_, s)| *s).sum();
    for (i, (name, size)) in files.iter().enumerate() {
        if i >= MAX_BACKUPS || total > MAX_BACKUP_BYTES {
            let _ = fs::remove_file(dir.join(name));
            total = total.saturating_sub(*size);
        }
    }
}

fn write_backup(id: &str, json: &str) -> String {
    let dir = backup_dir_for(id);
    if fs::create_dir_all(&dir).is_err() { return String::new(); }
    let name = format!("{:013}.json", now_ms());
    let _ = fs::write(dir.join(&name), json);
    prune_backups(&dir);
    name
}

fn write_doc(id: &str, json: &str, meta: &Value) -> Result<SaveResult, String> {
    ensure_dirs().map_err(|e| e.to_string())?;
    let file = docs_dir().join(format!("{}.json", id));
    let tmp = docs_dir().join(format!(
        "{}.{}.{}.tmp",
        id,
        std::process::id(),
        now_ms()
    ));
    fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    let size = json.as_bytes().len();
    write_meta(id, meta, size as u64);
    let backup = write_backup(id, json);
    Ok(SaveResult {
        path: file.to_string_lossy().to_string(),
        size,
        backup,
        at: now_ms(),
    })
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    AppInfo {
        platform: std::env::consts::OS.to_string(),
        version: app.package_info().version.to_string(),
        data_dir: data_root().to_string_lossy().to_string(),
    }
}

#[tauri::command]
fn storage_save_json(meta: Value, json: String) -> Result<SaveResult, String> {
    let id = safe_id(meta.get("id").and_then(|v| v.as_str()).unwrap_or("doc"));
    write_doc(&id, &json, &meta)
}

#[tauri::command]
fn storage_save(data: Value) -> Result<SaveResult, String> {
    let id = safe_id(data.get("id").and_then(|v| v.as_str()).unwrap_or("doc"));
    let json = serde_json::to_string(&data).map_err(|e| e.to_string())?;
    write_doc(&id, &json, &data)
}

#[tauri::command]
fn storage_list() -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    if let Ok(rd) = fs::read_dir(docs_dir()) {
        for ent in rd.flatten() {
            let f = ent.file_name().to_string_lossy().to_string();
            if !f.ends_with(".json") { continue; }
            let id = f.trim_end_matches(".json").to_string();
            if let Ok(txt) = fs::read_to_string(meta_dir().join(format!("{}.json", id))) {
                if let Ok(m) = serde_json::from_str::<Value>(&txt) {
                    if m.get("id").is_some() { out.push(m); continue; }
                }
            }
            // 老数据没有索引卡：读一次全文补上
            if let Ok(txt) = fs::read_to_string(docs_dir().join(&f)) {
                if let Ok(d) = serde_json::from_str::<Value>(&txt) {
                    let size = txt.len();
                    let m = json!({
                        "id": d.get("id").and_then(|v| v.as_str()).unwrap_or(&id),
                        "title": d.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                        "updatedAt": d.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0),
                        "size": size,
                        "pages": d.get("pages").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                    });
                    write_meta(&id, &m, size as u64);
                    out.push(m);
                }
            }
        }
    }
    out.sort_by(|a, b| {
        let ta = a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let tb = b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        tb.cmp(&ta)
    });
    out
}

#[tauri::command]
fn storage_load(id: String) -> Option<Value> {
    let sid = safe_id(&id);
    let txt = fs::read_to_string(docs_dir().join(format!("{}.json", sid))).ok()?;
    serde_json::from_str::<Value>(&txt).ok()
}

#[tauri::command]
fn storage_delete(id: String) -> bool {
    let sid = safe_id(&id);
    let _ = fs::remove_file(docs_dir().join(format!("{}.json", sid)));
    let _ = fs::remove_file(meta_dir().join(format!("{}.json", sid)));
    let _ = fs::remove_dir_all(backup_dir_for(&sid));
    tomb_add(&sid);
    true
}

#[tauri::command]
fn storage_deleted() -> Vec<Value> { read_tomb() }

#[tauri::command]
fn sync_dry(payload: Option<Value>) -> Value {
    let p = payload.unwrap_or_else(|| json!({}));
    let tomb: Vec<String> = match p.get("tomb").and_then(|v| v.as_array()) {
        Some(a) if !a.is_empty() => a.iter().filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(String::from)).collect(),
        _ => read_tomb().iter().filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(String::from)).collect(),
    };
    let mut local: Vec<String> = Vec::new();
    if let Ok(rd) = fs::read_dir(docs_dir()) {
        for ent in rd.flatten() {
            let f = ent.file_name().to_string_lossy().to_string();
            if f.ends_with(".json") { local.push(f.trim_end_matches(".json").to_string()); }
        }
    }
    let remote = p.get("remote").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut picks: Vec<String> = Vec::new();
    let mut blocked: Vec<String> = Vec::new();
    for r in remote {
        let rid = r.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if rid.is_empty() { continue; }
        if tomb.contains(&rid) { blocked.push(rid); }
        else if !local.contains(&rid) { picks.push(rid); }
    }
    json!({ "wouldDownload": !picks.is_empty(), "picks": picks, "blocked": blocked })
}

#[tauri::command]
fn storage_backups(id: String) -> Value {
    let dir = backup_dir_for(&safe_id(&id));
    let mut items: Vec<Value> = Vec::new();
    let mut total: u64 = 0;
    let mut count = 0usize;
    if let Ok(rd) = fs::read_dir(&dir) {
        let mut names: Vec<String> = rd
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".json"))
            .collect();
        names.sort();
        names.reverse();
        for n in &names {
            let p = dir.join(n);
            let st = match fs::metadata(&p) { Ok(s) => s, Err(_) => continue };
            total += st.len();
            count += 1;
            if items.len() < 60 {
                let at = st.modified().ok()
                    .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                items.push(json!({ "name": n, "size": st.len(), "at": at, "path": p.to_string_lossy() }));
            }
        }
    }
    json!({ "items": items, "total": total, "count": count, "dir": dir.to_string_lossy() })
}

#[tauri::command]
fn storage_backups_trim(id: String, keep: Option<usize>) -> Value {
    let dir = backup_dir_for(&safe_id(&id));
    let keep = keep.unwrap_or(10).clamp(1, MAX_BACKUPS);
    let mut names: Vec<String> = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        names = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".json")).collect();
    }
    names.sort();
    names.reverse();
    for n in names.iter().skip(keep) {
        let _ = fs::remove_file(dir.join(n));
    }
    let mut count = 0usize;
    let mut total: u64 = 0;
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().ends_with(".json") {
                count += 1;
                total += e.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    json!({ "count": count, "total": total })
}

#[tauri::command]
fn storage_backups_purge(id: String) -> Value {
    let _ = fs::remove_dir_all(backup_dir_for(&safe_id(&id)));
    json!({ "count": 0, "total": 0 })
}

#[tauri::command]
fn storage_reveal_backups(id: String) -> String {
    let dir = backup_dir_for(&safe_id(&id));
    let _ = fs::create_dir_all(&dir);
    let _ = open::that(&dir);
    dir.to_string_lossy().to_string()
}

#[tauri::command]
fn storage_restore(file: String) -> Result<Value, String> {
    let txt = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    serde_json::from_str(&txt).map_err(|e| e.to_string())
}

#[tauri::command]
fn storage_reveal(id: String) -> bool {
    let p = docs_dir().join(format!("{}.json", safe_id(&id)));
    let _ = open::that(p);
    true
}

/* ---------------- PDF 原字节外置 ---------------- */
#[tauri::command]
fn pdf_put(id: String, bytes: Vec<u8>) -> Result<Value, String> {
    let _ = fs::create_dir_all(pdfs_dir());
    let sid = safe_id(&id);
    let name = format!("{}.pdf", sid);
    let file = pdfs_dir().join(&name);
    let tmp = pdfs_dir().join(format!("{}.tmp", name));
    let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    f.write_all(&bytes).map_err(|e| e.to_string())?;
    drop(f);
    fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    Ok(json!({ "file": format!("pdfs/{}", name), "size": bytes.len() }))
}

/// 返回 raw ArrayBuffer：渲染层的 bridge 会包成 { ok: true, bytes: Uint8Array }
#[tauri::command]
fn pdf_get(rel: String) -> Result<tauri::ipc::Response, String> {
    let name = Path::new(&rel)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.is_empty() { return Err("bad-path".into()); }
    let data = fs::read(pdfs_dir().join(&name)).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
fn pdf_del(rel: String) -> bool {
    let name = Path::new(&rel).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if name.is_empty() { return false; }
    fs::remove_file(pdfs_dir().join(&name)).is_ok()
}

#[tauri::command]
fn pdf_list() -> Vec<Value> {
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(pdfs_dir()) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            if !n.ends_with(".pdf") { continue; }
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(json!({ "file": format!("pdfs/{}", n), "size": size }));
        }
    }
    out
}

/* ---------------- 文件导入导出 ---------------- */
fn b64_decode(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(s.trim())
        .unwrap_or_default()
}
fn b64_encode(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

fn apply_filters(mut dlg: rfd::FileDialog, filters: &Option<Value>) -> rfd::FileDialog {
    if let Some(arr) = filters.as_ref().and_then(|f| f.as_array()) {
        for f in arr {
            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("文件");
            let exts: Vec<String> = f.get("extensions").and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            if !exts.is_empty() {
                let refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
                dlg = dlg.add_filter(name, &refs);
            }
        }
    }
    dlg
}

#[tauri::command]
fn file_export(payload: Value) -> Value {
    let data = payload.get("data").cloned().unwrap_or_else(|| json!(""));
    let suggested = payload.get("suggestedName").and_then(|v| v.as_str()).unwrap_or("InkBoard导出");
    let dlg = apply_filters(rfd::FileDialog::new().set_file_name(suggested), &payload.get("filters").cloned());
    let Some(path) = dlg.save_file() else { return json!({ "canceled": true }); };
    let res = match data {
        Value::String(s) => fs::write(&path, s.as_bytes()),
        other => fs::write(&path, other.to_string().as_bytes()),
    };
    match res {
        Ok(_) => json!({ "canceled": false, "path": path.to_string_lossy() }),
        Err(e) => json!({ "canceled": true, "error": e.to_string() }),
    }
}

#[tauri::command]
fn file_open(opts: Option<Value>) -> Value {
    let opts = opts.unwrap_or_else(|| json!({}));
    let dlg = apply_filters(rfd::FileDialog::new(), &opts.get("filters").cloned());
    let Some(path) = dlg.pick_file() else { return json!({ "canceled": true }); };
    let buf = match fs::read(&path) { Ok(b) => b, Err(e) => return json!({ "canceled": true, "error": e.to_string() }) };
    let name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if opts.get("raw").and_then(|v| v.as_bool()).unwrap_or(false) {
        json!({ "canceled": false, "path": path.to_string_lossy(), "name": name, "bytes": buf })
    } else {
        json!({ "canceled": false, "path": path.to_string_lossy(), "name": name, "data": b64_encode(&buf) })
    }
}

#[tauri::command]
fn file_save_bytes(payload: Value) -> Value {
    let name = payload.get("name").and_then(|v| v.as_str()).unwrap_or("InkBoard导出.pdf");
    let dlg = apply_filters(rfd::FileDialog::new().set_file_name(name), &payload.get("filters").cloned());
    let Some(path) = dlg.save_file() else { return json!({ "canceled": true }); };
    let b64 = payload.get("b64").and_then(|v| v.as_str()).unwrap_or("");
    match fs::write(&path, b64_decode(b64)) {
        Ok(_) => json!({ "canceled": false, "path": path.to_string_lossy() }),
        Err(e) => json!({ "canceled": true, "error": e.to_string() }),
    }
}

#[tauri::command]
fn file_save_image(payload: Value) -> Value {
    let name = payload.get("name").and_then(|v| v.as_str()).unwrap_or("InkBoard-page.png");
    let dlg = rfd::FileDialog::new()
        .set_file_name(name)
        .add_filter("PNG 图片", &["png"]);
    let Some(path) = dlg.save_file() else { return json!({ "canceled": true }); };
    let data_url = payload.get("dataUrl").and_then(|v| v.as_str()).unwrap_or("");
    let b64 = data_url.split(',').nth(1).unwrap_or("");
    match fs::write(&path, b64_decode(b64)) {
        Ok(_) => json!({ "canceled": false, "path": path.to_string_lossy() }),
        Err(e) => json!({ "canceled": true, "error": e.to_string() }),
    }
}

#[tauri::command]
fn file_choose_dir() -> Value {
    match rfd::FileDialog::new().pick_folder() {
        Some(dir) => json!({ "canceled": false, "dir": dir.to_string_lossy() }),
        None => json!({ "canceled": true }),
    }
}

#[tauri::command]
fn file_write_into(payload: Value) -> Value {
    let dir = payload.get("dir").and_then(|v| v.as_str()).unwrap_or("");
    let raw_name = payload.get("name").and_then(|v| v.as_str()).unwrap_or("page.png");
    let name: String = raw_name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let b64 = payload.get("b64").and_then(|v| v.as_str()).unwrap_or("");
    let dirp = PathBuf::from(dir);
    if fs::create_dir_all(&dirp).is_err() { return json!({ "ok": false }); }
    let file = dirp.join(&name);
    match fs::write(&file, b64_decode(b64)) {
        Ok(_) => json!({ "ok": true, "path": file.to_string_lossy() }),
        Err(_) => json!({ "ok": false }),
    }
}

#[tauri::command]
fn link_open(url: String) -> Value {
    let u = url.trim().to_string();
    if !(u.starts_with("http://") || u.starts_with("https://") || u.starts_with("mailto:")) {
        return json!({ "ok": false, "error": "blocked" });
    }
    match open::that(&u) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn clip_image() -> String {
    // 待接：arboard 读系统剪贴板图片（含文件 URL 文本）
    String::new()
}

/* ---------------- LibreOffice / 云同步 / 更新：实验版先给出诚实的“未接入” ---------------- */
#[tauri::command]
fn office_status() -> Value {
    json!({ "ok": false, "bin": "", "platform": std::env::consts::OS })
}
#[tauri::command]
fn office_convert(_payload: Value) -> Value {
    json!({ "ok": false, "error": "no-libreoffice" })
}
#[tauri::command]
fn office_open(path: String) -> Value {
    let p = PathBuf::from(&path);
    if !p.exists() { return json!({ "ok": false, "error": "missing" }); }
    match open::that(&p) {
        Ok(_) => json!({ "ok": true, "error": "" }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}
#[tauri::command]
fn office_read_path(path: String) -> Value {
    let p = PathBuf::from(&path);
    if !p.starts_with(office_root()) {
        return json!({ "ok": false, "error": "denied" });
    }
    match fs::read(&p) {
        Ok(b) if b.len() <= 200 * 1024 * 1024 => json!({ "ok": true, "b64": b64_encode(&b) }),
        Ok(_) => json!({ "ok": false, "error": "too-large" }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}
#[tauri::command]
fn office_reveal(path: String) -> bool {
    let _ = open::that(PathBuf::from(path));
    true
}
#[tauri::command]
fn office_clean(dir: String) -> bool {
    let p = PathBuf::from(&dir);
    if p.starts_with(office_root()) {
        let _ = fs::remove_dir_all(p);
    }
    true
}
#[tauri::command]
fn sync_test(_cfg: Value) -> Result<Value, String> {
    Err("Tauri 实验版暂未接入云同步".into())
}
#[tauri::command]
fn sync_run(_cfg: Value) -> Result<Value, String> {
    Err("Tauri 实验版暂未接入云同步".into())
}

/* ---------------- 界面热更新（与 Electron updater.js 完全同协议） ----------------
 * 只覆盖 src/ 下的 HTML/CSS/JS；下载后落到 data_root/code，app:// 协议逐文件优先读取。
 * 哈希算法也保持一致：sha256 完整摘要的前 32 个十六进制字符。
 */
const UPDATE_DEFAULT_BASE: &str = "https://inkboard-8f9.pages.dev/code";

fn code_dir() -> PathBuf { data_root().join("code") }
fn code_state_file() -> PathBuf { code_dir().join(".state.json") }

fn update_sha32(buf: &[u8]) -> String {
    let mut hasher = sha2::Sha256::new();
    hasher.update(buf);
    let digest = hasher.finalize();
    let mut full = String::with_capacity(64);
    for b in digest.iter() {
        full.push_str(&format!("{:02x}", b));
    }
    full.chars().take(32).collect()
}

fn update_safe_rel(rel: &str) -> Option<String> {
    let s = rel.replace('\\', "/");
    if !s.starts_with("src/") || s.split('/').any(|seg| seg == "..") {
        return None;
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/'))
    {
        return None;
    }
    Some(s)
}

fn read_code_state() -> Value {
    fs::read_to_string(code_state_file())
        .ok()
        .and_then(|txt| serde_json::from_str::<Value>(&txt).ok())
        .unwrap_or_else(|| json!({ "version": "", "at": 0, "count": 0 }))
}

fn update_base(arg: Option<&Value>) -> String {
    if let Some(base) = arg.and_then(|a| a.get("base")).and_then(|v| v.as_str()) {
        let base = base.trim().trim_end_matches('/');
        if !base.is_empty() {
            return base.to_string();
        }
    }
    if let Ok(base) = std::env::var("INKBOARD_UPDATE_BASE") {
        let base = base.trim().trim_end_matches('/').to_string();
        if !base.is_empty() {
            return base;
        }
    }
    UPDATE_DEFAULT_BASE.trim_end_matches('/').to_string()
}

fn update_read_current(app: &tauri::AppHandle, rel: &str) -> Option<Vec<u8>> {
    let over = code_dir().join(rel);
    if let Ok(buf) = fs::read(&over) {
        return Some(buf);
    }
    let root = app_base_root(app)?;
    fs::read(root.join(rel)).ok()
}

fn http_get(url: &str) -> Result<Vec<u8>, String> {
    let resp = ureq::get(url)
        .timeout(Duration::from_secs(60))
        .set("Cache-Control", "no-cache")
        .call()
        .map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    let mut buf = Vec::new();
    reader.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

struct UpdateChange {
    rel: String,
    url: String,
}

struct UpdatePlan {
    version: String,
    shell: String,
    built_at: String,
    total: usize,
    bytes: u64,
    applied: String,
    up_to_date: bool,
    manifest: Value,
    changes: Vec<UpdateChange>,
}

fn build_update_plan(app: &tauri::AppHandle, base: &str) -> Result<UpdatePlan, String> {
    let manifest_bytes = http_get(&format!("{}/manifest.json", base))?;
    let manifest: Value =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "更新清单不是合法 JSON".to_string())?;
    let files = manifest
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "更新清单格式不对".to_string())?;
    let urls = manifest.get("urls").and_then(|v| v.as_object());
    let sizes = manifest.get("sizes").and_then(|v| v.as_object());

    let applied = read_code_state()
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut changes = Vec::new();
    let mut bytes = 0u64;
    let mut total = 0usize;

    for (key, want_hash) in files {
        let Some(rel) = update_safe_rel(key) else { continue };
        total += 1;
        let want = want_hash.as_str().unwrap_or("");
        let current_hash = update_read_current(app, &rel)
            .map(|b| update_sha32(&b))
            .unwrap_or_default();
        if current_hash == want {
            continue;
        }
        let wire = urls
            .and_then(|m| m.get(&rel))
            .and_then(|v| v.as_str())
            .unwrap_or(&rel)
            .to_string();
        let size = sizes
            .and_then(|m| m.get(&rel))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        changes.push(UpdateChange {
            url: format!("{}/{}", base, wire),
            rel,
        });
        bytes += size;
    }

    let version = manifest
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let up_to_date = changes.is_empty() && applied == version;

    Ok(UpdatePlan {
        version,
        shell: manifest
            .get("shell")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        built_at: manifest
            .get("builtAt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        total,
        bytes,
        applied,
        up_to_date,
        manifest,
        changes,
    })
}

fn update_check_json(p: &UpdatePlan) -> Value {
    json!({
        "ok": true,
        "version": p.version,
        "shell": p.shell,
        "builtAt": p.built_at,
        "total": p.total,
        "changed": p.changes.iter().map(|c| c.rel.clone()).collect::<Vec<_>>(),
        "bytes": p.bytes,
        "applied": p.applied,
        "upToDate": p.up_to_date
    })
}

fn apply_update_plan(p: &UpdatePlan) -> Result<Value, String> {
    let dir = code_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    if p.changes.is_empty() {
        let state = json!({ "version": p.version, "at": now_ms(), "count": 0 });
        fs::write(code_state_file(), state.to_string()).map_err(|e| e.to_string())?;
        return Ok(json!({
            "ok": true, "written": 0, "bytes": 0, "version": p.version,
            "msg": "已经是最新代码"
        }));
    }

    let mut done = Vec::new();
    let mut bytes = 0u64;

    for change in &p.changes {
        let buf = http_get(&change.url)
            .map_err(|e| format!("下载 {} 失败：{}", change.rel, e))?;
        let want = p
            .manifest
            .get("files")
            .and_then(|f| f.get(&change.rel))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !want.is_empty() && update_sha32(&buf) != want {
            return Err(format!("下载到的 {} 校验对不上，已放弃", change.rel));
        }

        let dest = dir.join(&change.rel);
        if !dest.starts_with(&dir) {
            return Err(format!("路径不合法：{}", change.rel));
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = PathBuf::from(format!("{}.tmp", dest.to_string_lossy()));
        fs::write(&tmp, &buf).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&dest);
        fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;

        bytes += buf.len() as u64;
        done.push(change.rel.clone());
    }

    let state = json!({
        "version": p.version,
        "at": now_ms(),
        "count": done.len(),
        "files": done
    });
    fs::write(code_state_file(), state.to_string()).map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "written": done.len(),
        "bytes": bytes,
        "version": p.version
    }))
}

#[tauri::command]
fn update_state(app: tauri::AppHandle) -> Value {
    let st = read_code_state();
    let code = st.get("version").and_then(|v| v.as_str()).unwrap_or("");
    let at = st.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
    let count = st.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
    json!({
        "shell": app.package_info().version.to_string(),
        "code": code,
        "codeAt": at,
        "codeCount": count,
        "active": !code.is_empty() && code_dir().exists(),
        "base": UPDATE_DEFAULT_BASE
    })
}

#[tauri::command]
fn update_check(app: tauri::AppHandle, arg: Option<Value>) -> Value {
    let base = update_base(arg.as_ref());
    match build_update_plan(&app, &base) {
        Ok(plan) => update_check_json(&plan),
        Err(msg) => json!({ "ok": false, "msg": msg }),
    }
}

#[tauri::command]
fn update_apply(app: tauri::AppHandle, arg: Option<Value>) -> Value {
    let base = update_base(arg.as_ref());
    let plan = match build_update_plan(&app, &base) {
        Ok(plan) => plan,
        Err(msg) => return json!({ "ok": false, "msg": msg }),
    };
    match apply_update_plan(&plan) {
        Ok(v) => v,
        Err(msg) => json!({ "ok": false, "msg": msg }),
    }
}

#[tauri::command]
fn update_reset() -> Value {
    match fs::remove_dir_all(code_dir()) {
        Ok(_) => json!({ "ok": true }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "msg": e.to_string() }),
    }
}

#[tauri::command]
fn update_restart(app: tauri::AppHandle) -> Value {
    // 与 Electron 一致：先通知渲染层 flush，再由原生壳重启。
    let _ = app.emit("app:flush", json!({}));
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        app.restart();
    });
    json!({ "ok": true })
}

/* ---------------- 窗口 / 压感 ---------------- */
#[tauri::command]
fn window_set_title(window: tauri::WebviewWindow, title: String) -> bool {
    let _ = window.set_title(&title);
    true
}

#[tauri::command]
fn window_fullscreen(window: tauri::WebviewWindow, on: Option<bool>) -> bool {
    let cur = window.is_fullscreen().unwrap_or(false);
    let next = on.unwrap_or(!cur);
    let _ = window.set_fullscreen(next);
    next
}

#[tauri::command]
fn window_close(window: tauri::WebviewWindow) -> bool {
    let _ = window.close();
    true
}
#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) -> bool {
    let _ = window.minimize();
    true
}
#[tauri::command]
fn window_maximize(window: tauri::WebviewWindow) -> bool {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
    true
}

#[tauri::command]
fn pressure_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        pressure_mac::available()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[tauri::command]
fn app_flush_done() -> bool { true }

#[tauri::command]
fn smoke_log(msg: String) {
    eprintln!("[tauri-smoke] {}", msg);
}

/* ---------------- app:// 协议：读现有 src/ + vendor/，并支持热更新覆盖 ---------------- */
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&input[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn mime_for(rel: &str) -> &'static str {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn app_base_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("INKBOARD_APP_ROOT") {
        let p = PathBuf::from(p);
        if p.join("src").join("index.html").exists() { return Some(p); }
    }
    if let Ok(rd) = app.path().resource_dir() {
        if rd.join("src").join("index.html").exists() { return Some(rd); }
    }
    // 开发时：src-tauri/../.. 就是仓库根目录
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    if dev.join("src").join("index.html").exists() {
        return dev.canonicalize().ok();
    }
    None
}

fn serve_app_protocol(app: &tauri::AppHandle, path: &str) -> tauri::http::Response<Vec<u8>> {
    let path_only = path.split('?').next().unwrap_or(path);
    let mut rel = percent_decode(path_only.trim_start_matches('/'));
    // URL 归一化后可能带 ..，一律拒绝
    if rel.split('/').any(|seg| seg == "..") {
        return tauri::http::Response::builder()
            .status(403)
            .body(b"forbidden".to_vec())
            .unwrap();
    }
    if rel.is_empty() { rel = "src/index.html".into(); }
    // 桥接脚本单独走一个 URL：index.html 里有严格的 CSP（script-src 'self'），内联脚本会被拦；
    // 同源的外部脚本则完全合规，同时不用改磁盘上的 index.html（Electron 版不受影响）。
    if rel == "__inkboard_bridge.js" {
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "text/javascript; charset=utf-8")
            .header("Cache-Control", "no-store")
            .header("Access-Control-Allow-Origin", "*")
            .body(include_str!("../../bridge.js").as_bytes().to_vec())
            .unwrap();
    }

    let Some(root) = app_base_root(app) else {
        return tauri::http::Response::builder()
            .status(404)
            .body(b"app root not found".to_vec())
            .unwrap();
    };

    // 热更新覆盖：userData/InkBoard/code 下有同名 src 文件就优先用它（与 Electron 版一致）
    let mut use_path = root.join(&rel);
    if rel.starts_with("src/") {
        let over = data_root().join("code").join(&rel);
        if over.exists() { use_path = over; }
    }

    let mut data = match fs::read(&use_path) {
        Ok(d) => d,
        Err(_) => {
            return tauri::http::Response::builder()
                .status(404)
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(format!("not found: {}", rel).into_bytes())
                .unwrap();
        }
    };

    // 往 index.html 里注入桥接脚本标签（不修改磁盘上的 src/，Electron 版完全不受影响）
    if rel == "src/index.html" {
        let html = String::from_utf8_lossy(&data).to_string();
        let injected = "<script src=\"/__inkboard_bridge.js\"></script>\n</head>";
        let out = if html.contains("</head>") { html.replace("</head>", injected) } else { format!("{}{}", injected, html) };
        data = out.into_bytes();
    }

    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime_for(&rel))
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .body(data)
        .unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("app", |ctx, request| {
            let app = ctx.app_handle().clone();
            serve_app_protocol(&app, request.uri().path())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            storage_save,
            storage_save_json,
            storage_list,
            storage_load,
            storage_delete,
            storage_deleted,
            sync_dry,
            storage_backups,
            storage_backups_trim,
            storage_backups_purge,
            storage_reveal_backups,
            storage_restore,
            storage_reveal,
            pdf_put,
            pdf_get,
            pdf_del,
            pdf_list,
            file_export,
            file_open,
            file_save_bytes,
            file_save_image,
            file_choose_dir,
            file_write_into,
            link_open,
            clip_image,
            office_status,
            office_convert,
            office_open,
            office_read_path,
            office_reveal,
            office_clean,
            sync_test,
            sync_run,
            update_state,
            update_check,
            update_apply,
            update_reset,
            update_restart,
            window_set_title,
            window_fullscreen,
            window_close,
            window_minimize,
            window_maximize,
            pressure_supported,
            app_flush_done,
            smoke_log
        ])
        .setup(|app| {
            let url: tauri::Url = "app://localhost/src/index.html"
                .parse()
                .expect("invalid app url");
            let mut wb = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
                .title("InkBoard")
                .inner_size(1280.0, 820.0)
                .min_inner_size(900.0, 600.0);
            if std::env::var("INKBOARD_SMOKE").as_deref() == Ok("1") {
                wb = wb.initialization_script("window.__INKBOARD_SMOKE__ = true;");
            }
            wb.build()?;
            #[cfg(target_os = "macos")]
            pressure_mac::start(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running InkBoard Tauri shell");
}

fn main() {
    run();
}