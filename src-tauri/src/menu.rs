//! macOS 应用菜单：在默认菜单的应用名子菜单里加「Settings…」(⌘,)，位置和系统惯例一致；
//! 「Check for Updates…」放在 About 下面；View 菜单里加「Query History」(⌘Y)。
//! 默认菜单里的「Close Window」(⌘W) 换成「Close Tab」：⌘W 关当前标签页，不关整个窗口。
//! 菜单文字和系统自带的菜单项一样跟随系统语言（不跟应用内语言），所以这里用英文。

use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{AppHandle, Emitter};

const SETTINGS_ID: &str = "settings";
/// 菜单点了「Settings…」后发给前端的事件
pub const OPEN_SETTINGS_EVENT: &str = "open-settings";
const HISTORY_ID: &str = "history";
pub const TOGGLE_HISTORY_EVENT: &str = "toggle-history";
const UPDATE_ID: &str = "check-update";
pub const CHECK_UPDATE_EVENT: &str = "check-update";
const CLOSE_TAB_ID: &str = "close-tab";
pub const CLOSE_TAB_EVENT: &str = "close-tab";

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
        // 开发模式下默认菜单用的是 crate 名（小写），统一成产品名
        for it in app_menu.items()? {
            if let MenuItemKind::Predefined(p) = it
                && let Ok(text) = p.text()
                && text.contains("mooring")
            {
                p.set_text(text.replace("mooring", "Mooring"))?;
            }
        }
        // 默认顺序是：About / 分隔线 / Services …；检查更新紧跟 About，Settings 放在下面，自成一组
        let update = MenuItem::with_id(app, UPDATE_ID, "Check for Updates…", true, None::<&str>)?;
        app_menu.insert(&update, 1)?;
        let item = MenuItem::with_id(app, SETTINGS_ID, "Settings…", true, Some("CmdOrCtrl+,"))?;
        app_menu.insert(&item, 3)?;
        app_menu.insert(&PredefinedMenuItem::separator(app)?, 4)?;
    }
    // 默认菜单的 View 子菜单只有「Enter Full Screen」，历史放在它前面
    for it in menu.items()? {
        if let MenuItemKind::Submenu(sub) = it
            && sub.text()? == "View"
        {
            let item = MenuItem::with_id(app, HISTORY_ID, "Query History", true, Some("CmdOrCtrl+Y"))?;
            sub.insert(&item, 0)?;
            sub.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        }
    }
    // File 和 Window 子菜单里都有系统的「Close Window」(⌘W)：File 里的换成「Close Tab」，Window 里的去掉，
    // 免得两个菜单项抢同一个快捷键
    for it in menu.items()? {
        let MenuItemKind::Submenu(sub) = it else { continue };
        let is_file = sub.text()? == "File";
        for (pos, item) in sub.items()?.into_iter().enumerate() {
            if let MenuItemKind::Predefined(p) = &item
                && p.text()? == "Close Window"
            {
                sub.remove(p)?;
                if is_file {
                    let close = MenuItem::with_id(app, CLOSE_TAB_ID, "Close Tab", true, Some("CmdOrCtrl+W"))?;
                    sub.insert(&close, pos)?;
                }
            }
        }
    }
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        let ev = match event.id().as_ref() {
            SETTINGS_ID => OPEN_SETTINGS_EVENT,
            HISTORY_ID => TOGGLE_HISTORY_EVENT,
            UPDATE_ID => CHECK_UPDATE_EVENT,
            CLOSE_TAB_ID => CLOSE_TAB_EVENT,
            _ => return,
        };
        let _ = app.emit(ev, ());
    });
    Ok(())
}
