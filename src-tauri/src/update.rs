//! 应用自动更新：检查版本清单（latest.json），在后台下载签名过的更新包，由用户决定立即重启还是下次启动时更新。
//! 更新包用 tauri.conf.json 里的公钥验签：下载完先校验一次，安装前再校验一次，对不上就拒绝。

use parking_lot::Mutex;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{AppError, AppResult};

/// 稳定版：GitHub 上最新的正式 Release（不含预发布）
const STABLE: &str = "https://github.com/Mulmoware/Mooring/releases/latest/download/latest.json";
/// 测试版：仓库里的清单，正式版发布时也会更新到这里，所以测试版用户也会收到正式版
const BETA: &str = "https://raw.githubusercontent.com/Mulmoware/Mooring/main/updates/beta.json";
/// 只允许打开这个仓库下的链接（更新日志、反馈、许可）
const REPO: &str = "https://github.com/Mulmoware/Mooring";

#[derive(Default)]
pub struct Pending {
    /// 检查到的更新
    update: Mutex<Option<Update>>,
    /// 下载好、校验过签名的更新包已经存进 package_path（不放内存：十几 MB，可能好几天才安装）
    ready: Mutex<bool>,
    download: Mutex<Option<tokio::task::AbortHandle>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current: String,
    pub notes: Option<String>,
    /// 发布时间（毫秒）
    pub date: Option<i64>,
    /// 更新包大小（字节），清单里没写时为空
    pub size: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DownloadEvent {
    Progress { got: u64, total: Option<u64> },
}

fn err(e: impl std::fmt::Display) -> AppError {
    AppError::Io(e.to_string())
}

/// 下载好的更新包存在这里；安装时插件会再验一次签名，文件被改过也装不上
fn package_path(app: &AppHandle) -> AppResult<std::path::PathBuf> {
    Ok(app.path().app_cache_dir().map_err(err)?.join("pending-update.bin"))
}

fn drop_package(app: &AppHandle, pending: &Pending) {
    *pending.ready.lock() = false;
    if let Ok(p) = package_path(app) {
        let _ = std::fs::remove_file(p);
    }
}

/// channel：stable / beta。有新版本时返回版本信息，已是最新时返回 None
#[tauri::command]
pub async fn update_check(app: AppHandle, pending: State<'_, Pending>, channel: String) -> AppResult<Option<UpdateInfo>> {
    let url = Url::parse(if channel == "beta" { BETA } else { STABLE }).map_err(err)?;
    let updater = app.updater_builder().endpoints(vec![url]).map_err(err)?.build().map_err(err)?;
    let update = updater.check().await.map_err(err)?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current: u.current_version.clone(),
        notes: u.body.clone().filter(|b| !b.trim().is_empty()),
        date: u.date.map(|d| (d.unix_timestamp_nanos() / 1_000_000) as i64),
        size: u.raw_json.pointer("/mooring/size").and_then(|v| v.as_u64()),
    });
    // 版本变了，之前下载好的包作废（也清掉上次运行留下、没装的包）
    let same = matches!((&*pending.update.lock(), &update), (Some(a), Some(b)) if a.version == b.version);
    if !same || !*pending.ready.lock() {
        drop_package(&app, &pending);
    }
    *pending.update.lock() = update;
    Ok(info)
}

/// 在后台下载更新包（下载时已校验签名）。被 update_cancel 取消时返回错误 "cancelled"
#[tauri::command]
pub async fn update_download(app: AppHandle, pending: State<'_, Pending>, on_event: Channel<DownloadEvent>) -> AppResult<()> {
    if *pending.ready.lock() {
        return Ok(());
    }
    let update = pending.update.lock().clone().ok_or_else(|| err("no pending update"))?;
    let task = tokio::spawn(async move {
        let mut got = 0u64;
        update
            .download(
                |n, total| {
                    got += n as u64;
                    let _ = on_event.send(DownloadEvent::Progress { got, total });
                },
                || {},
            )
            .await
    });
    *pending.download.lock() = Some(task.abort_handle());
    let result = task.await;
    *pending.download.lock() = None;
    match result {
        Ok(Ok(bytes)) => {
            let path = package_path(&app)?;
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(err)?;
            }
            std::fs::write(&path, bytes).map_err(err)?;
            *pending.ready.lock() = true;
            Ok(())
        }
        Ok(Err(e)) => Err(err(e)),
        Err(e) if e.is_cancelled() => Err(err("cancelled")),
        Err(e) => Err(err(e)),
    }
}

#[tauri::command]
pub fn update_cancel(pending: State<'_, Pending>) {
    if let Some(h) = pending.download.lock().take() {
        h.abort();
    }
}

/// 安装下载好的更新。restart 为 true 时立即重启；否则替换好应用，下次启动时就是新版本
#[tauri::command]
pub fn update_install(app: AppHandle, restart: bool) -> AppResult<()> {
    let pending = app.state::<Pending>();
    let update = pending.update.lock().clone().ok_or_else(|| err("no pending update"))?;
    if !*pending.ready.lock() {
        return Err(err("update not downloaded"));
    }
    let bytes = std::fs::read(package_path(&app)?).map_err(err)?;
    let installed = update.install(&bytes);
    drop(bytes);
    // 装好了，或者包有问题（验签失败、读坏了）：都删掉，后者重新下载
    drop_package(&app, &pending);
    installed.map_err(err)?;
    *pending.update.lock() = None;
    if restart {
        app.restart();
    }
    Ok(())
}

/// 更新装好后「立即重启」
#[tauri::command]
pub fn app_restart(app: AppHandle) {
    app.restart();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    /// 打包日期 YYYY.MM.DD
    pub built: String,
    pub os: String,
    pub arch: String,
}

/// 关于页的版本信息：0.1.1 (2026.12.07) · macOS 15.2 · Apple Silicon
#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    let os_version = sysinfo::System::os_version().unwrap_or_default();
    let os = match std::env::consts::OS {
        "macos" => format!("macOS {os_version}"),
        "windows" => format!("Windows {os_version}"),
        other => sysinfo::System::long_os_version().unwrap_or_else(|_| other.to_string()),
    };
    let arch = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "Apple Silicon".to_string(),
        ("macos", "x86_64") => "Intel".to_string(),
        (_, a) => a.to_string(),
    };
    AppInfo { version: app.package_info().version.to_string(), built: env!("MOORING_BUILD_DATE").to_string(), os, arch }
}

/// 用系统浏览器打开本仓库的页面
#[tauri::command]
pub fn open_repo_url(url: String) -> AppResult<()> {
    if !(url == REPO || url.starts_with(&format!("{REPO}/")) || url == crate::onepass::CLI_DOCS) {
        return Err(err("url not allowed"));
    }
    #[cfg(target_os = "macos")]
    let cmd = ("open", vec![url]);
    #[cfg(target_os = "windows")]
    let cmd = ("explorer", vec![url]);
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let cmd = ("xdg-open", vec![url]);
    std::process::Command::new(cmd.0).args(cmd.1).spawn().map_err(err)?;
    Ok(())
}
