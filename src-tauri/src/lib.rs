mod ai;
mod commands;
mod config;
mod ddl;
mod design;
mod edit;
mod error;
mod export;
#[cfg(target_os = "macos")]
mod glass;
mod history;
mod mem;
mod mcp;
#[cfg(target_os = "macos")]
mod menu;
mod mysql;
mod onepass;
mod pg;
mod pg_meta;
mod mongo;
mod redis_kv;
mod results;
mod secret;
mod update;

use tauri::Manager;

/// AI 客户端以 `Mooring --mcp` 启动时：只转发，不开界面
pub fn mcp_bridge() -> i32 {
    mcp::bridge()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Pending::default())
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            // 早期版本的数据在 app.mooring 目录里，第一次启动时复制过来
            if let Err(e) = config::migrate_legacy(&dir) {
                eprintln!("migrate legacy config: {e:?}");
            }
            let ai = ai::AiStore::load(&dir)?;
            let configs = config::ConfigStore::load(dir)?;
            let history = history::HistoryStore::load(app.path().app_data_dir()?)?;
            app.manage(commands::AppState::new(configs, history, ai));
            // 闲置太久的会话定时关掉，免得连着好几天、点过很多库后攒下一堆连接
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
                loop {
                    tick.tick().await;
                    handle.state::<commands::AppState>().reap_idle_sessions();
                }
            });
            mcp::start(app.handle().clone());
            #[cfg(target_os = "macos")]
            menu::install(app.handle())?;
            #[cfg(target_os = "macos")]
            if let Some(w) = app.get_webview_window("main") {
                refresh_glass(&w.as_ref().window());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 系统可能在激活状态、外观变化时重建 vibrancy 图层，着色层会回来
            #[cfg(target_os = "macos")]
            if matches!(
                event,
                tauri::WindowEvent::Focused(_) | tauri::WindowEvent::ThemeChanged(_) | tauri::WindowEvent::Resized(_)
            ) {
                refresh_glass(window);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            mcp::ai_overview,
            mcp::ai_set_enabled,
            mcp::ai_set_record_history,
            mcp::ai_set_onepassword,
            mcp::ai_set_organize,
            mcp::ai_set_access,
            mcp::ai_rules,
            mcp::ai_table_rules,
            mcp::ai_set_level,
            mcp::ai_set_field,
            commands::list_connections,
            commands::list_groups,
            commands::add_group,
            commands::remove_group,
            commands::move_connection,
            commands::rename_group,
            commands::test_connection,
            commands::save_connection,
            commands::delete_connection,
            commands::op_accounts,
            commands::op_items,
            commands::op_item_engines,
            commands::op_preview,
            commands::op_linked_vaults,
            commands::op_link_vault,
            commands::op_unlink_vault,
            commands::op_sync_vaults,
            commands::op_sync_vault,
            commands::op_status,
            commands::connect,
            commands::disconnect,
            commands::run_query,
            commands::end_batch,
            commands::release_owner,
            commands::reset_leases,
            commands::cancel_query,
            commands::fetch_rows,
            commands::fetch_row,
            commands::list_databases,
            commands::list_schemas,
            commands::list_tables,
            commands::table_structure,
            commands::browse_table,
            commands::count_rows,
            commands::estimate_rows,
            commands::close_result,
            commands::redis_overview,
            commands::redis_scan,
            commands::redis_read,
            commands::redis_command,
            commands::redis_edit,
            commands::mongo_overview,
            commands::mongo_databases,
            commands::mongo_collections,
            commands::mongo_stats,
            commands::mongo_find,
            commands::mongo_update,
            commands::mongo_aggregate,
            commands::mongo_indexes,
            commands::mongo_schema,
            commands::save_text_file,
            commands::history_add,
            commands::history_list,
            commands::history_set_saved,
            commands::history_delete,
            commands::history_clear,
            commands::edit_preview,
            commands::edit_apply,
            commands::app_memory,
            commands::export_preview,
            commands::export_run,
            commands::export_cancel,
            commands::export_pick_path,
            commands::reveal_path,
            commands::clipboard_write,
            commands::clipboard_read,
            commands::completion_schema,
            commands::table_design,
            commands::ddl_apply,
            update::update_check,
            update::update_download,
            update::update_cancel,
            update::update_install,
            update::app_info,
            update::app_restart,
            update::open_repo_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running mooring");
}

#[cfg(target_os = "macos")]
fn refresh_glass(w: &tauri::Window) {
    let win = w.clone();
    let _ = w.run_on_main_thread(move || {
        if let Ok(ns) = win.ns_window() {
            let log = glass::strip_tint(ns);
            if std::env::var_os("MOORING_GLASS_DEBUG").is_some() {
                eprintln!("[glass] {}", log.join(" | "));
            }
        }
    });
}
