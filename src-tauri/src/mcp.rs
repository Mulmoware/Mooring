//! MCP（Model Context Protocol）：让 Claude Code、Claude Desktop、Cursor 等 AI 客户端经 Mooring 查数据库。
//!
//! 结构：AI 客户端启动 `Mooring --mcp`（同一个可执行文件，见 main.rs），它只做转发：
//! 标准输入输出 ⇄ 本机 Unix socket ⇄ 正在运行的 Mooring。真正的处理（连库、规则、遮蔽）都在 App 里，
//! 所以连接列表、密码、规则只有一份，密码不离开 Mooring。
//!
//! 安全：
//! - 设置里的总开关默认关；每个连接单独允许，默认不允许
//! - AI 的会话总是只读（见 commands::Purpose::Ai），每次只能执行一条查询
//! - 表可以设为「只给结构」或「隐藏」；敏感字段的值换成代号，并且不能用来筛选、排序、计算
//! - AI 执行的每条查询都记进查询历史，标上客户端名字

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Instant;

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::ai::{self, Kind, Level, Source, TableRef};
use crate::commands::{AI_MAX_ROWS, AppState, Purpose, Session};
use crate::config::{ConnectionConfig, Engine};
use crate::error::{AppError, AppResult, Reason};
use crate::history::{HistoryInput, RunStatus};
use crate::{mongo, mysql, pg, pg_meta, redis_kv};

const IDENTIFIER: &str = "com.mulmoware.mooring";
/// 每个单元格最多给 AI 这么多字符
const MAX_CELL: usize = 2000;
const DEFAULT_ROWS: u32 = 100;

/// 和 Tauri 的 app_data_dir 一致（macOS：~/Library/Application Support/<identifier>）。
/// 转发程序不启动 Tauri，所以自己算
pub fn data_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    return home.map(|h| h.join("Library/Application Support").join(IDENTIFIER));
    #[cfg(not(target_os = "macos"))]
    {
        let base = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| home.map(|h| h.join(".local/share")));
        base.map(|b| b.join(IDENTIFIER))
    }
}

pub fn socket_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("mcp.sock"))
}

// ---------------- 转发程序（AI 客户端启动的那一端） ----------------

/// `Mooring --mcp`：把标准输入输出转到运行中的 Mooring。Mooring 没开时先在后台打开它
pub fn bridge() -> i32 {
    #[cfg(unix)]
    {
        unix_bridge()
    }
    #[cfg(not(unix))]
    {
        eprintln!("Mooring MCP is not supported on this platform yet");
        1
    }
}

#[cfg(unix)]
fn unix_bridge() -> i32 {
    use std::io::{BufRead, Write};
    use std::os::unix::net::UnixStream;

    let Some(path) = socket_path() else {
        return refuse("Mooring could not find its data folder (HOME is not set).");
    };
    let connect = || UnixStream::connect(&path).ok();
    let mut stream = connect();
    if stream.is_none() && launch_app() {
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(300));
            stream = connect();
            if stream.is_some() {
                break;
            }
        }
    }
    let Some(stream) = stream else {
        return refuse("Mooring is not running. Open Mooring, then reconnect this MCP server.");
    };
    let Ok(mut to_app) = stream.try_clone() else { return 1 };
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            if to_app.write_all(line.as_bytes()).and_then(|_| to_app.write_all(b"\n")).is_err() {
                break;
            }
        }
        let _ = to_app.shutdown(std::net::Shutdown::Write);
    });
    let mut out = std::io::stdout();
    for line in std::io::BufReader::new(stream).lines() {
        let Ok(line) = line else { break };
        if out.write_all(line.as_bytes()).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush()).is_err() {
            break;
        }
    }
    0
}

/// 在 .app 里运行时，后台打开这个 App（不抢焦点）
#[cfg(unix)]
fn launch_app() -> bool {
    #[cfg(target_os = "macos")]
    {
        let Ok(exe) = std::env::current_exe() else { return false };
        let Some(bundle) = exe.ancestors().nth(3).filter(|p| p.extension().is_some_and(|e| e == "app")) else { return false };
        std::process::Command::new("/usr/bin/open").arg("-g").arg("-a").arg(bundle).status().is_ok_and(|s| s.success())
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// 连不上 Mooring：每个请求都回一个错误，客户端会把原因显示给用户
#[cfg(unix)]
fn refuse(message: &str) -> i32 {
    use std::io::{BufRead, Write};
    let mut out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(id) = msg.get("id").cloned() else { continue };
        let resp = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": message } });
        let _ = writeln!(out, "{resp}");
        let _ = out.flush();
    }
    1
}

// ---------------- App 里的服务端 ----------------

pub fn start(app: AppHandle) {
    #[cfg(unix)]
    tauri::async_runtime::spawn(async move {
        if let Err(e) = serve(app).await {
            eprintln!("mcp server: {e}");
        }
    });
    #[cfg(not(unix))]
    let _ = app;
}

#[cfg(unix)]
async fn serve(app: AppHandle) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::{UnixListener, UnixStream};

    let path = socket_path().ok_or_else(|| std::io::Error::other("no data dir"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // 已经有一个 Mooring 在服务（开了两个实例）：这个就不接了
    if UnixStream::connect(&path).await.is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    // 只有当前用户能连
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    loop {
        let (stream, _) = listener.accept().await?;
        let app = app.clone();
        tauri::async_runtime::spawn(async move { client_loop(app, stream).await });
    }
}

#[cfg(unix)]
async fn client_loop(app: AppHandle, stream: tokio::net::UnixStream) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let (r, mut w) = stream.into_split();
    let mut lines = BufReader::new(r).lines();
    let mut client = String::from("AI");
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&app, &mut client, msg).await,
            Err(e) => Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": e.to_string() } })),
        };
        if let Some(resp) = resp {
            let mut bytes = resp.to_string().into_bytes();
            bytes.push(b'\n');
            if w.write_all(&bytes).await.is_err() {
                break;
            }
        }
    }
}

/// 支持的 MCP 协议版本，新的在前。只用到 tools（含 structuredContent、title、annotations；旧版客户端会忽略不认识的字段）
const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "\
Mooring is the user's database client. Through it you can read the databases the user has allowed for AI access \
(PostgreSQL, MySQL, Redis, MongoDB). Passwords never leave Mooring, every session is read-only, and the queries you run \
are recorded in the user's query history unless the user turned that off.

Workflow: list_connections → list_databases / list_tables → describe_table (columns, types, comments) → query \
(or mongo_find / mongo_aggregate / redis_command). Always say which connection and database you are querying. \
Prefer small LIMITs and only select the columns you need. For performance work: slow_queries finds the costly statements, \
then describe_table (indexes) and query with EXPLAIN / EXPLAIN ANALYZE show why.

Organizing: move_to_group and rename_group change the sidebar groups (the user can undo in Mooring). \
To add connections from 1Password: onepassword_vaults lists vaults with database items; ask the user which vaults to import, \
then import_onepassword opens Mooring's import dialog with those vaults marked. The user checks the vaults and confirms there.

Sensitive data: secrets (passwords, keys, tokens) come back as `[hidden]`. Other sensitive values come back as stable tokens \
prefixed by their kind, such as `phone_3f9a1c2b4d5e` or `email_8d02c41a9b7f` (the same value always gives the same token, \
so you can still count, group and join on the masked output; the original cannot be recovered). \
You cannot filter, sort, group or compute on those columns; Mooring rejects such queries with an explanation. \
Some tables may be structure-only or hidden.

Results may include a `notice` listing unmasked columns whose values look like personal data. \
IMPORTANT: if you see such a notice, or notice yourself that results contain personal or secret data that is NOT masked (phone numbers, emails, \
ID or passport numbers, bank cards, addresses, real names, passwords, tokens, keys), stop and tell the user. \
Explain that Mooring can mask such columns before they reach the AI, name the columns, and ask whether to mask them. \
Only call mark_sensitive after the user agrees (or if the user already asked you to protect sensitive data). \
Unmarking can only be done by the user in Mooring (Settings → AI, or the table's Columns view).";

async fn handle(app: &AppHandle, client: &mut String, msg: Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    // 通知（没有 id）不用回复
    let id = id?;
    let result = match method {
        "initialize" => {
            if let Some(name) = params.pointer("/clientInfo/title").or_else(|| params.pointer("/clientInfo/name")).and_then(Value::as_str) {
                *client = name.chars().take(40).collect();
            }
            // 版本协商：客户端要的版本我们支持就用它，否则回我们支持的最新版本，由客户端决定是否继续
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let version = PROTOCOL_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOL_VERSIONS[0]);
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "mooring", "title": "Mooring", "version": app.package_info().version.to_string() },
                "instructions": INSTRUCTIONS,
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let state: State<'_, AppState> = app.state();
            let out = call(app, &state, client, &name, args).await;
            Ok(match out {
                Ok(v) => json!({ "content": [{ "type": "text", "text": text_of(&v) }], "structuredContent": v, "isError": false }),
                Err(e) => json!({ "content": [{ "type": "text", "text": error_text(&e) }], "isError": true }),
            })
        }
        _ => Err((-32601, format!("method not found: {method}"))),
    };
    Some(match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    })
}

fn text_of(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

fn error_text(e: &AppError) -> String {
    match e {
        AppError::Db(d) => {
            let mut s = format!("Database error {}: {}", d.code, d.message);
            if let Some(x) = &d.detail {
                s.push_str(&format!("\nDETAIL: {x}"));
            }
            if let Some(x) = &d.hint {
                s.push_str(&format!("\nHINT: {x}"));
            }
            s
        }
        AppError::Invalid(r) => match r {
            Reason::ReadOnly => "This statement would change data. Mooring only lets AI run read-only statements.".into(),
            Reason::MultipleStatements => "Run exactly one statement per call.".into(),
            Reason::EmptySql => "The query is empty.".into(),
            Reason::AggWrite => "$out and $merge are not allowed: AI access is read-only.".into(),
            Reason::BadDocument => "Invalid filter, projection, sort or pipeline (expected JSON / MongoDB Extended JSON).".into(),
            Reason::WrongEngine => "This tool does not apply to this connection's database type.".into(),
            Reason::VaultUnlinkPending => "This connection's 1Password vault is being unlinked in Mooring.".into(),
            Reason::GroupNotFound => "No group with that name. list_connections shows each connection's group.".into(),
            Reason::GroupExists => "A group with that name already exists. Use move_to_group to move connections into it.".into(),
            Reason::GroupNameRequired => "The group name is empty.".into(),
            other => format!("Not allowed: {other:?}"),
        },
        AppError::UnknownConnection(_) => "Unknown connection. Call list_connections to see the connections you can use.".into(),
        other => other.to_string(),
    }
}

fn tools() -> Value {
    let conn = json!({ "type": "string", "description": "Connection id or name from list_connections" });
    json!([
        {
            "name": "list_connections",
            "title": "List connections",
            "description": "List the database connections the user allowed for AI access in Mooring (id, name, engine, environment such as dev or prod, default database).",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "list_databases",
            "title": "List databases",
            "description": "List databases on a connection (MySQL: schemas; Redis: logical databases with key counts).",
            "inputSchema": { "type": "object", "properties": { "connection": conn }, "required": ["connection"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "list_tables",
            "title": "List tables",
            "description": "List tables and views (MongoDB: collections) with comments, estimated row counts and AI access level. PostgreSQL: omit schema to list all non-system schemas.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "database": { "type": "string", "description": "PostgreSQL / MongoDB database; default: the connection's database" },
                "schema": { "type": "string", "description": "PostgreSQL schema or MySQL database" }
            }, "required": ["connection"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "describe_table",
            "title": "Describe table",
            "description": "Columns (type, nullability, default, comment, keys, whether sensitive), indexes and foreign keys of a table. MongoDB: field paths and types sampled from the collection.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "table": { "type": "string", "description": "Table or collection name" },
                "schema": { "type": "string", "description": "PostgreSQL schema (default public) or MySQL database" },
                "database": { "type": "string" }
            }, "required": ["connection", "table"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "query",
            "title": "Run a read-only SQL query",
            "description": "Run one read-only SQL statement on a PostgreSQL or MySQL connection and get the rows. Also accepts EXPLAIN / EXPLAIN ANALYZE of a SELECT, to look at query plans. Sensitive columns come back masked and cannot be used in WHERE / ORDER BY / GROUP BY / JOIN or functions.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "sql": { "type": "string", "description": "A single SELECT / WITH statement" },
                "database": { "type": "string", "description": "PostgreSQL database or MySQL schema to run in; default: the connection's database" },
                "max_rows": { "type": "integer", "minimum": 1, "maximum": AI_MAX_ROWS, "description": "Rows to return (default 100)" }
            }, "required": ["connection", "sql"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "mongo_find",
            "title": "Find MongoDB documents",
            "description": "Find documents in a MongoDB collection. filter / projection / sort are JSON (MongoDB Extended JSON accepted). Results are Extended JSON; sensitive fields are masked.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "database": { "type": "string" },
                "collection": { "type": "string" },
                "filter": { "type": "object" },
                "projection": { "type": "object" },
                "sort": { "type": "object" },
                "limit": { "type": "integer", "minimum": 1, "maximum": AI_MAX_ROWS }
            }, "required": ["connection", "database", "collection"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "mongo_aggregate",
            "title": "Run a MongoDB aggregation",
            "description": "Run an aggregation pipeline (array of stages) on a collection. $out and $merge are not allowed.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "database": { "type": "string" },
                "collection": { "type": "string" },
                "pipeline": { "type": "array", "items": { "type": "object" } },
                "limit": { "type": "integer", "minimum": 1, "maximum": AI_MAX_ROWS }
            }, "required": ["connection", "database", "collection", "pipeline"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "redis_command",
            "title": "Run a read-only Redis command",
            "description": "Run one read-only Redis command, e.g. `SCAN 0 MATCH user:* COUNT 100`, `GET key`, `HGETALL key`, `TYPE key`, `TTL key`, `INFO memory`.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "command": { "type": "string" },
                "db": { "type": "string", "description": "Database number; default: the connection's" }
            }, "required": ["connection", "command"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "slow_queries",
            "title": "List slow queries",
            "description": "The statements that took the most time on a PostgreSQL or MySQL connection, from pg_stat_statements / performance_schema: normalized SQL (values replaced by placeholders), number of calls, total and mean time, rows. Use it to find what to optimize, then describe_table and EXPLAIN to see why.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "database": { "type": "string", "description": "PostgreSQL database or MySQL schema; default: the connection's" },
                "order": { "type": "string", "enum": ["total", "mean"], "description": "Sort by total time (default) or mean time per call" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Default 20" }
            }, "required": ["connection"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "mark_sensitive",
            "title": "Mark columns as sensitive",
            "description": "Ask Mooring to mask these columns (MongoDB: field paths) from now on. Call this only after the user agreed, or if the user asked you to protect sensitive data. This can only make access stricter; the user can review and unmark in Mooring.",
            "inputSchema": { "type": "object", "properties": {
                "connection": conn,
                "database": { "type": "string", "description": "PostgreSQL / MongoDB database; default: the connection's" },
                "fields": { "type": "array", "items": { "type": "object", "properties": {
                    "table": { "type": "string", "description": "Table or collection" },
                    "column": { "type": "string", "description": "Column name or MongoDB field path" },
                    "schema": { "type": "string", "description": "PostgreSQL schema (default public) or MySQL database" },
                    "kind": { "type": "string", "enum": ["secret", "phone", "email", "name", "idNumber", "bankCard", "address", "birthday", "other"],
                              "description": "What the column holds. secret (passwords, keys, tokens) is fully hidden; others become stable tokens" }
                }, "required": ["table", "column"] } },
                "reason": { "type": "string" }
            }, "required": ["connection", "fields"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true }
        },
        {
            "name": "onepassword_vaults",
            "title": "List 1Password vaults with databases",
            "description": "List the user's 1Password accounts and the vaults that hold Database items (item titles only, never passwords), and whether each vault is already linked to Mooring. 1Password may ask the user to unlock or approve.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "import_onepassword",
            "title": "Import connections from 1Password",
            "description": "Open Mooring's 1Password import dialog with these vaults. Nothing is imported until the user clicks Import in Mooring. First ask the user which vaults to import. The dialog marks the vaults you pass but checks none of them: the user checks the ones to import. Linked vaults stay in sync: new database items in them are added automatically. New connections are not accessible to AI until the user allows them.",
            "inputSchema": { "type": "object", "properties": {
                "vaults": { "type": "array", "items": { "type": "object", "properties": {
                    "vault": { "type": "string", "description": "Vault id or name from onepassword_vaults" },
                    "account": { "type": "string", "description": "Account id from onepassword_vaults; needed only if several accounts have a vault with this name" }
                }, "required": ["vault"] } },
                "group": { "type": "string", "description": "Group to put the imported connections in; default: the vault's name" }
            }, "required": ["vaults"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false }
        },
        {
            "name": "move_to_group",
            "title": "Move connections to a group",
            "description": "Move connections (from list_connections) into a sidebar group; the group is created if it does not exist. Mooring shows the change with an Undo button.",
            "inputSchema": { "type": "object", "properties": {
                "connections": { "type": "array", "items": { "type": "string" }, "description": "Connection ids or names" },
                "group": { "type": "string" }
            }, "required": ["connections", "group"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true }
        },
        {
            "name": "rename_group",
            "title": "Rename a group",
            "description": "Rename a sidebar group. Fails if a group with the new name already exists (use move_to_group to merge). Mooring shows the change with an Undo button.",
            "inputSchema": { "type": "object", "properties": {
                "from": { "type": "string" },
                "to": { "type": "string" }
            }, "required": ["from", "to"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true }
        }
    ])
}

/// 有数据库条目的 1Password 保险库（不含密码，只有条目标题）
async fn op_vaults(state: &AppState) -> AppResult<Vec<Value>> {
    let linked = state.configs.linked_vaults();
    let mut out = Vec::new();
    for a in crate::onepass::accounts().await? {
        let items = crate::onepass::items(&a.id).await?;
        let mut vaults: Vec<(String, String, Vec<String>)> = Vec::new();
        for i in items {
            match vaults.iter_mut().find(|v| v.0 == i.vault) {
                Some(v) => v.2.push(i.title),
                None => vaults.push((i.vault, i.vault_name, vec![i.title])),
            }
        }
        for (id, name, titles) in vaults {
            let is_linked = linked.iter().any(|l| l.account == a.id && l.vault == id);
            out.push(json!({
                "account": a.id, "vault": id, "vaultName": name, "linked": is_linked,
                "databaseItems": titles.len(), "items": titles.into_iter().take(50).collect::<Vec<_>>(),
            }));
        }
    }
    Ok(out)
}

async fn import_onepassword(app: &AppHandle, state: &AppState, args: &Value) -> AppResult<Value> {
    let all = op_vaults(state).await?;
    let wanted = args.get("vaults").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut picked = Vec::new();
    for w in &wanted {
        let key = arg(w, "vault").ok_or_else(|| ai::invalid("each vault needs a `vault` (id or name)"))?;
        let account = arg(w, "account");
        let hits: Vec<&Value> = all
            .iter()
            .filter(|v| v["vault"] == key || v["vaultName"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(key)))
            .filter(|v| account.is_none_or(|a| v["account"] == a))
            .collect();
        match hits.as_slice() {
            [] => return Err(ai::invalid(format!("No vault `{key}` with database items. Call onepassword_vaults to see them."))),
            [v] => picked.push(json!({ "account": v["account"], "vault": v["vault"] })),
            _ => return Err(ai::invalid(format!("Several accounts have a vault named `{key}`: pass `account`."))),
        }
    }
    let group = arg(args, "group").unwrap_or("").to_string();
    let _ = app.emit("ai-op-import", json!({ "vaults": picked, "group": group }));
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(json!({
        "status": "dialog_shown",
        "message": "Mooring shows the import dialog with these vaults marked and nothing checked. The user checks the vaults to import and clicks Import; nothing is imported otherwise.",
    }))
}

fn move_to_group(app: &AppHandle, state: &AppState, args: &Value) -> AppResult<Value> {
    let group = need(args, "group")?.to_string();
    let names: Vec<&str> = args.get("connections").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if names.is_empty() {
        return Err(ai::invalid("missing argument: connections"));
    }
    // 只能动 AI 看得到的连接；先全部核对，再一起改
    let cfgs = names.iter().map(|n| allowed(state, n).map(|(c, _)| c)).collect::<AppResult<Vec<_>>>()?;
    let mut moves = Vec::new();
    state.config_change(|| -> AppResult<()> {
        for c in &cfgs {
            if c.group == group {
                continue;
            }
            state.configs.set_group(&c.id, &group)?;
            moves.push(json!({ "id": c.id, "name": c.name, "from": c.group, "to": group }));
        }
        Ok(())
    })?;
    if !moves.is_empty() {
        let _ = app.emit("ai-groups-changed", json!({ "kind": "move", "moves": moves }));
    }
    Ok(json!({ "moved": moves.len(), "group": group }))
}

fn rename_group(app: &AppHandle, state: &AppState, args: &Value) -> AppResult<Value> {
    let from = need(args, "from")?.to_string();
    let to = need(args, "to")?.to_string();
    // 只能改组里全是 AI 能访问的连接的分组；关联保险库的目标分组不让 AI 改
    let hidden = state.configs.list().iter().any(|c| c.group == from && !state.ai.policy(&c.id).access);
    if hidden {
        return Err(ai::invalid("This group has connections you can't access. Ask the user to rename it in Mooring."));
    }
    if state.configs.linked_vaults().iter().any(|v| v.group == from) {
        return Err(ai::invalid("This group receives connections from a linked 1Password vault. Ask the user to rename it in Mooring."));
    }
    state.config_change(|| state.configs.rename_group(&from, &to))?;
    let _ = app.emit("ai-groups-changed", json!({ "kind": "rename", "from": from, "to": to }));
    Ok(json!({ "renamed": true, "from": from, "to": to }))
}

// ---------------- 工具 ----------------

fn arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn need<'a>(args: &'a Value, key: &str) -> AppResult<&'a str> {
    arg(args, key).ok_or_else(|| ai::invalid(format!("missing argument: {key}")))
}

fn rows_arg(args: &Value, key: &str) -> u32 {
    args.get(key).and_then(Value::as_u64).map(|n| n.clamp(1, u64::from(AI_MAX_ROWS)) as u32).unwrap_or(DEFAULT_ROWS)
}

/// 按 id 或名字找连接，并确认允许 AI 访问
fn allowed(state: &AppState, key: &str) -> AppResult<(ConnectionConfig, ai::ConnPolicy)> {
    let list = state.configs.list();
    let cfg = list
        .iter()
        .find(|c| c.id == key)
        .or_else(|| list.iter().find(|c| c.name.eq_ignore_ascii_case(key)))
        .cloned()
        .ok_or_else(|| AppError::UnknownConnection(key.to_string()))?;
    let policy = state.ai.policy(&cfg.id);
    if !policy.access {
        return Err(AppError::UnknownConnection(key.to_string()));
    }
    Ok((cfg, policy))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 记进查询历史，界面上标出是哪个 AI 客户端
#[allow(clippy::too_many_arguments)]
fn record(app: &AppHandle, state: &AppState, cfg: &ConnectionConfig, client: &str, database: Option<&str>, text: &str, started: Instant, out: &AppResult<Value>) {
    if !state.ai.record_history() {
        return;
    }
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let (status, rows, error) = match out {
        Ok(v) => (RunStatus::Ok, v.get("rowCount").and_then(Value::as_u64), None),
        Err(e) => (RunStatus::Err, None, Some(error_text(e))),
    };
    let input = HistoryInput {
        conn_id: cfg.id.clone(),
        database: database.map(str::to_string),
        sql: text.to_string(),
        status,
        elapsed_ms,
        rows,
        affected: None,
        error,
        source: Some(format!("AI · {client}")),
    };
    if state.history.add(cfg, input, now_ms()).is_ok() {
        let _ = app.emit("history-changed", ());
    }
}

async fn call(app: &AppHandle, state: &AppState, client: &str, name: &str, args: Value) -> AppResult<Value> {
    if !state.ai.enabled() {
        return Err(ai::invalid("AI access is turned off in Mooring. Ask the user to turn it on in Mooring → Settings → AI."));
    }
    match name {
        "list_connections" => list_connections(state),
        "list_databases" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            list_databases(state, &cfg).await
        }
        "list_tables" => {
            let (cfg, policy) = allowed(state, need(&args, "connection")?)?;
            list_tables(state, &cfg, &policy, arg(&args, "database"), arg(&args, "schema")).await
        }
        "describe_table" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            describe_table(state, &cfg, need(&args, "table")?, arg(&args, "schema"), arg(&args, "database")).await
        }
        "query" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            let sql = need(&args, "sql")?;
            let db = arg(&args, "database");
            let started = Instant::now();
            let out = query(state, &cfg, sql, db, rows_arg(&args, "max_rows")).await;
            record(app, state, &cfg, client, db, sql, started, &out);
            out
        }
        "mongo_find" | "mongo_aggregate" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            let db = need(&args, "database")?;
            let coll = need(&args, "collection")?;
            let started = Instant::now();
            let (text, out) = if name == "mongo_find" {
                let text = format!(
                    "db.{coll}.find({}{}){}",
                    args.get("filter").map(Value::to_string).unwrap_or_else(|| "{}".into()),
                    args.get("projection").map(|p| format!(", {p}")).unwrap_or_default(),
                    args.get("sort").map(|s| format!(".sort({s})")).unwrap_or_default()
                );
                (text, mongo_find(state, &cfg, db, coll, &args).await)
            } else {
                let text = format!("db.{coll}.aggregate({})", args.get("pipeline").map(Value::to_string).unwrap_or_default());
                (text, mongo_aggregate(state, &cfg, db, coll, &args).await)
            };
            record(app, state, &cfg, client, Some(db), &text, started, &out);
            out
        }
        "redis_command" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            let line = need(&args, "command")?;
            let db = arg(&args, "db");
            let started = Instant::now();
            let out = async {
                redis_allowed(line)?;
                let s = state.ai_session(&cfg.id, db).await?;
                let text = redis_kv::command(s.redis()?, line).await?;
                Ok(json!({ "result": truncate(&text, 20_000) }))
            }
            .await;
            record(app, state, &cfg, client, db, line, started, &out);
            out
        }
        "slow_queries" => {
            let (cfg, policy) = allowed(state, need(&args, "connection")?)?;
            let db = arg(&args, "database");
            let by_mean = arg(&args, "order") == Some("mean");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as usize;
            let started = Instant::now();
            let out = slow_queries(state, &cfg, &policy, db, by_mean, limit).await;
            let text = format!("-- slow queries ({} time, top {limit})", if by_mean { "mean" } else { "total" });
            record(app, state, &cfg, client, db, &text, started, &out);
            out
        }
        "mark_sensitive" => {
            let (cfg, _) = allowed(state, need(&args, "connection")?)?;
            mark_sensitive(state, &cfg, &args).await
        }
        "onepassword_vaults" | "import_onepassword" if !state.ai.onepassword() => Err(ai::invalid(
            "1Password access is off for AI. Ask the user to turn on “Let AI import connections from 1Password” in Mooring → Settings → AI.",
        )),
        "move_to_group" | "rename_group" if !state.ai.organize() => Err(ai::invalid(
            "Organizing groups is off for AI. Ask the user to turn on “Let AI organize groups” in Mooring → Settings → AI.",
        )),
        "onepassword_vaults" => Ok(json!({ "vaults": op_vaults(state).await? })),
        "import_onepassword" => import_onepassword(app, state, &args).await,
        "move_to_group" => move_to_group(app, state, &args),
        "rename_group" => rename_group(app, state, &args),
        other => Err(ai::invalid(format!("unknown tool: {other}"))),
    }
}

/// AI 能用的 Redis 命令：只读取键和值、看结构和统计。比桌面只读控制台更窄：
/// 不给 CONFIG（可能有 requirepass、masterauth）、CLIENT、ACL、SLOWLOG / MONITOR（记着别人命令的参数）、DEBUG、脚本、KEYS（会阻塞服务器）
const REDIS_AI_COMMANDS: &[&str] = &[
    "GET", "MGET", "GETRANGE", "STRLEN", "EXISTS", "TYPE", "TTL", "PTTL", "EXPIRETIME", "PEXPIRETIME", "SCAN", "DBSIZE", "PING", "ECHO", "TIME",
    "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSTRLEN", "HSCAN", "HRANDFIELD", "LRANGE", "LLEN", "LINDEX", "LPOS",
    "SMEMBERS", "SCARD", "SISMEMBER", "SMISMEMBER", "SRANDMEMBER", "SSCAN", "SINTER", "SUNION", "SDIFF", "SINTERCARD", "ZRANGE",
    "ZRANGEBYSCORE", "ZREVRANGE", "ZREVRANGEBYSCORE", "ZRANGEBYLEX", "ZREVRANGEBYLEX", "ZCARD", "ZSCORE", "ZMSCORE", "ZRANK", "ZREVRANK",
    "ZCOUNT", "ZLEXCOUNT", "ZRANDMEMBER", "ZSCAN", "XRANGE", "XREVRANGE", "XLEN", "BITCOUNT", "GETBIT", "BITPOS", "PFCOUNT", "GEOPOS",
    "GEODIST", "GEOHASH", "GEOSEARCH", "GEORADIUS_RO", "GEORADIUSBYMEMBER_RO", "JSON.GET", "JSON.TYPE", "JSON.STRLEN", "JSON.OBJKEYS",
    "JSON.OBJLEN", "JSON.ARRLEN",
];
/// 带子命令的：(命令, 允许的子命令)
const REDIS_AI_SUBCOMMANDS: &[(&str, &[&str])] = &[
    ("INFO", &["", "SERVER", "MEMORY", "KEYSPACE", "STATS", "PERSISTENCE", "REPLICATION", "CPU"]),
    ("OBJECT", &["ENCODING", "IDLETIME", "FREQ", "REFCOUNT"]),
    ("MEMORY", &["USAGE", "STATS"]),
    ("XINFO", &["STREAM", "GROUPS", "CONSUMERS"]),
];

fn redis_allowed(line: &str) -> AppResult<()> {
    let args = redis_kv::split_args(line).map_err(|_| ai::invalid("Invalid command: unbalanced quotes"))?;
    let up = |i: usize| args.get(i).map(|a| String::from_utf8_lossy(a).to_ascii_uppercase()).unwrap_or_default();
    let name = up(0);
    let ok = REDIS_AI_COMMANDS.contains(&name.as_str())
        || REDIS_AI_SUBCOMMANDS.iter().any(|(c, subs)| *c == name && subs.contains(&up(1).as_str()) && (name != "INFO" || args.len() <= 2));
    if ok {
        Ok(())
    } else {
        Err(ai::invalid(format!(
            "`{name}` is not available to AI in Mooring. Read-only key commands work, e.g. SCAN, GET, HGETALL, LRANGE, SMEMBERS, ZRANGE, TYPE, TTL, INFO memory."
        )))
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut t: String = s.chars().take(max).collect();
    t.push_str("…[truncated]");
    t
}

fn list_connections(state: &AppState) -> AppResult<Value> {
    let list: Vec<Value> = state
        .configs
        .list()
        .into_iter()
        .filter(|c| state.ai.policy(&c.id).access)
        .map(|c| {
            json!({
                "id": c.id, "name": c.name, "engine": c.engine, "environment": c.env, "group": c.group,
                "defaultDatabase": c.database,
            })
        })
        .collect();
    let mut out = json!({ "connections": list });
    if list.is_empty() {
        out["note"] = json!("No connections are allowed for AI access yet. Ask the user to allow one in Mooring → Settings → AI.");
    }
    Ok(out)
}

/// PostgreSQL 会话实际连着的库名（规则按库名记）
async fn pg_dbname(s: &pg::Session) -> AppResult<String> {
    pg_meta::current_database(&s.client).await
}

/// 按字段名和注释给这个库（MongoDB：这个集合）标敏感字段，每个范围只扫一次
async fn ensure_scanned(state: &AppState, cfg: &ConnectionConfig, s: &Session, database: &str, collection: Option<&str>) -> AppResult<()> {
    let key = ai::scan_key(database, collection);
    if state.ai.is_scanned(&cfg.id, &key) {
        return Ok(());
    }
    let mut found: Vec<(TableRef, String, Kind)> = vec![];
    match s {
        Session::Pg(p) => {
            let rows = p
                .client
                .query(
                    "SELECT n.nspname::text, c.relname::text, a.attname::text, format_type(a.atttypid, a.atttypmod), col_description(c.oid, a.attnum)
                       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped
                        AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'",
                    &[],
                )
                .await?;
            for r in rows {
                let (schema, table, col, ty): (String, String, String, String) = (r.get(0), r.get(1), r.get(2), r.get(3));
                let comment: Option<String> = r.get(4);
                if let Some(kind) = ai::classify(&col, &ty, comment.as_deref()) {
                    found.push((TableRef { database: database.to_string(), schema, table }, col, kind));
                }
            }
        }
        Session::My(m) => {
            let rows = m
                .text_rows(
                    "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLUMN_COMMENT FROM information_schema.COLUMNS \
                     WHERE TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')",
                    vec![],
                )
                .await?;
            for r in rows {
                let get = |i: usize| r.get(i).cloned().flatten().unwrap_or_default();
                let comment = get(4);
                if let Some(kind) = ai::classify(&get(2), &get(3), Some(&comment).filter(|c| !c.is_empty()).map(String::as_str)) {
                    found.push((TableRef { database: String::new(), schema: get(0), table: get(1) }, get(2), kind));
                }
            }
        }
        Session::Mongo(m) => {
            if let Some(coll) = collection {
                let sample = mongo::schema(m, database, coll, 100).await?;
                for f in sample.fields {
                    let ty = f.types.first().map(|t| t.0.clone()).unwrap_or_default();
                    if let Some(kind) = ai::classify(&f.path, &ty, None) {
                        found.push((TableRef { database: database.to_string(), schema: String::new(), table: coll.to_string() }, f.path, kind));
                    }
                }
            }
        }
        Session::Redis(_) => {}
    }
    state.ai.mark(&cfg.id, found, Source::Rule)?;
    state.ai.mark_scanned(&cfg.id, key)
}

async fn list_databases(state: &AppState, cfg: &ConnectionConfig) -> AppResult<Value> {
    let s = state.ai_session(&cfg.id, None).await?;
    Ok(match &*s {
        Session::Pg(p) => json!({ "current": pg_dbname(p).await?, "databases": pg_meta::list_databases(&p.client).await? }),
        Session::My(m) => {
            let list: Vec<String> = mysql::list_schemas(m).await?.into_iter().map(|x| x.name).collect();
            json!({ "current": cfg.database, "databases": list })
        }
        Session::Mongo(m) => {
            let list: Vec<String> = mongo::databases(m).await?.into_iter().map(|d| d.name).collect();
            json!({ "databases": list })
        }
        Session::Redis(r) => serde_json::to_value(redis_kv::overview(r).await?)?,
    })
}

async fn list_tables(state: &AppState, cfg: &ConnectionConfig, _: &ai::ConnPolicy, database: Option<&str>, schema: Option<&str>) -> AppResult<Value> {
    let s = state.ai_session(&cfg.id, database).await?;
    let mut out = vec![];
    match &*s {
        Session::Pg(p) => {
            let db = pg_dbname(p).await?;
            ensure_scanned(state, cfg, &s, &db, None).await?;
            let policy = state.ai.policy(&cfg.id);
            let schemas: Vec<String> = match schema {
                Some(x) => vec![x.to_string()],
                None => pg_meta::list_schemas(&p.client)
                    .await?
                    .into_iter()
                    .map(|x| x.name)
                    .filter(|n| n != "information_schema" && !n.starts_with("pg_"))
                    .collect(),
            };
            for sc in schemas {
                for t in pg_meta::list_tables(&p.client, &sc).await? {
                    let r = TableRef { database: db.clone(), schema: sc.clone(), table: t.name.clone() };
                    push_table(&mut out, &policy, &r, Some(&sc), &t.name, &t.kind, t.rows, t.comment.as_deref());
                }
            }
            Ok(json!({ "database": db, "tables": out }))
        }
        Session::My(m) => {
            ensure_scanned(state, cfg, &s, "", None).await?;
            let policy = state.ai.policy(&cfg.id);
            let sc = schema.or(database).map(str::to_string).unwrap_or_else(|| cfg.database.clone());
            if sc.is_empty() {
                return Err(ai::invalid("Pass schema (the MySQL database). Call list_databases to see them."));
            }
            for t in mysql::list_tables(m, &sc).await? {
                let r = TableRef { database: String::new(), schema: sc.clone(), table: t.name.clone() };
                push_table(&mut out, &policy, &r, Some(&sc), &t.name, &t.kind, t.rows, t.comment.as_deref());
            }
            Ok(json!({ "schema": sc, "tables": out }))
        }
        Session::Mongo(m) => {
            let db = database.ok_or_else(|| ai::invalid("Pass database. Call list_databases to see them."))?;
            let policy = state.ai.policy(&cfg.id);
            for c in mongo::collections(m, db).await? {
                let r = TableRef { database: db.to_string(), schema: String::new(), table: c.name.clone() };
                push_table(&mut out, &policy, &r, None, &c.name, c.kind, c.count, None);
            }
            Ok(json!({ "database": db, "collections": out }))
        }
        Session::Redis(_) => Err(ai::invalid("Redis has no tables. Use redis_command with SCAN to list keys.")),
    }
}

#[allow(clippy::too_many_arguments)]
fn push_table(out: &mut Vec<Value>, policy: &ai::ConnPolicy, r: &TableRef, schema: Option<&str>, name: &str, kind: &str, rows: Option<i64>, comment: Option<&str>) {
    let level = policy.level(r);
    if level == Level::Hidden {
        return;
    }
    let mut v = json!({ "name": name, "kind": kind });
    if let Some(s) = schema {
        v["schema"] = json!(s);
    }
    if let Some(n) = rows {
        v["estimatedRows"] = json!(n);
    }
    if let Some(c) = comment.filter(|c| !c.is_empty()) {
        v["comment"] = json!(c);
    }
    if level == Level::Schema {
        v["access"] = json!("structure only");
    }
    let n = policy.sensitive_columns(r).len();
    if n > 0 {
        v["sensitiveColumns"] = json!(n);
    }
    out.push(v);
}

/// 表不存在、或者隐藏：给 AI 一样的回答，不暴露隐藏的表
fn not_found(table: &str) -> AppError {
    ai::invalid(format!("Table `{table}` was not found or is not available to AI."))
}

async fn describe_table(state: &AppState, cfg: &ConnectionConfig, table: &str, schema: Option<&str>, database: Option<&str>) -> AppResult<Value> {
    let s = state.ai_session(&cfg.id, if cfg.engine == Engine::Mysql { None } else { database }).await?;
    let (r, st) = match &*s {
        Session::Pg(p) => {
            let db = pg_dbname(p).await?;
            ensure_scanned(state, cfg, &s, &db, None).await?;
            let sc = schema.unwrap_or("public");
            let r = TableRef { database: db, schema: sc.to_string(), table: table.to_string() };
            if state.ai.policy(&cfg.id).level(&r) == Level::Hidden {
                return Err(not_found(table));
            }
            (r, pg_meta::table_structure(&p.client, sc, table).await.map_err(|_| not_found(table))?)
        }
        Session::My(m) => {
            ensure_scanned(state, cfg, &s, "", None).await?;
            let sc = schema.or(database).map(str::to_string).unwrap_or_else(|| cfg.database.clone());
            let r = TableRef { database: String::new(), schema: sc.clone(), table: table.to_string() };
            if state.ai.policy(&cfg.id).level(&r) == Level::Hidden {
                return Err(not_found(table));
            }
            (r, mysql::table_structure(m, &sc, table).await.map_err(|_| not_found(table))?)
        }
        Session::Mongo(m) => {
            let db = database.ok_or_else(|| ai::invalid("Pass database."))?;
            ensure_scanned(state, cfg, &s, db, Some(table)).await?;
            let r = TableRef { database: db.to_string(), schema: String::new(), table: table.to_string() };
            let policy = state.ai.policy(&cfg.id);
            let level = policy.level(&r);
            if level == Level::Hidden {
                return Err(not_found(table));
            }
            mongo_source_ok(&s, &policy, db, table).await?;
            let sensitive = policy.sensitive_kinds(&r);
            let sample = mongo::schema(m, db, table, 100).await?;
            let fields: Vec<Value> = sample
                .fields
                .iter()
                .map(|f| {
                    let kind = sensitive.iter().find(|(x, _)| x == &f.path || f.path.starts_with(&format!("{x}."))).map(|(_, k)| *k);
                    let mut v = json!({ "path": f.path, "types": f.types, "present": f.present });
                    // 取值分布是真实数据：敏感字段、「只给结构」的集合、内容看起来敏感的字段都不给
                    let looks = ai::detect_column(f.values.iter().map(|(x, _)| x.as_str())).is_some();
                    if kind.is_none() && !looks && level == Level::Query && !f.values.is_empty() {
                        v["commonValues"] = json!(f.values);
                    }
                    if let Some(k) = kind {
                        v["sensitive"] = json!(k.label());
                    }
                    v
                })
                .collect();
            let indexes = mongo::indexes(m, db, table).await.ok();
            let mut out = json!({ "collection": table, "sampledDocuments": sample.sampled, "fields": fields, "indexes": indexes });
            if level == Level::Schema {
                out["access"] = json!("structure only: documents cannot be read");
            }
            return Ok(out);
        }
        Session::Redis(_) => return Err(ai::invalid("Redis has no tables.")),
    };
    let policy = state.ai.policy(&cfg.id);
    let sensitive = policy.sensitive_kinds(&r);
    let columns: Vec<Value> = st
        .columns
        .iter()
        .map(|c| {
            let mut v = json!({ "name": c.name, "type": c.type_name, "nullable": !c.not_null });
            if let Some(d) = &c.default {
                v["default"] = json!(d);
            }
            if let Some(cm) = c.comment.as_ref().filter(|x| !x.is_empty()) {
                v["comment"] = json!(cm);
            }
            if c.pk {
                v["primaryKey"] = json!(true);
            }
            if let Some((_, k)) = sensitive.iter().find(|(x, _)| x == &c.name) {
                // 遮蔽方式：密钥类整个隐藏，其他是固定代号
                v["sensitive"] = json!(k.label());
                v["masking"] = json!(if *k == Kind::Secret { "hidden" } else { "stable token" });
            }
            v
        })
        .collect();
    let mut out = json!({
        "schema": st.schema, "table": st.name, "kind": st.kind, "comment": st.comment,
        "estimatedRows": st.stats.rows,
        "columns": columns,
        "indexes": st.indexes.iter().map(|i| json!({ "name": i.name, "definition": i.definition })).collect::<Vec<_>>(),
        "foreignKeys": st.references,
        "referencedBy": st.referenced_by,
    });
    if !r.database.is_empty() {
        out["database"] = json!(r.database);
    }
    if policy.level(&r) == Level::Schema {
        out["access"] = json!("structure only: rows cannot be queried");
    }
    Ok(out)
}

/// 不管连接有没有规则都不给 AI 的内置函数：执行传进去的 SQL 文本、读服务器文件、
/// 连别的库（dblink），或返回别的会话的原始 SQL（带参数值）
const OPAQUE_FUNCTIONS: &[&str] = &[
    "pg_stat_get_activity", "pg_stat_get_backend_activity", "pg_stat_statements", "pg_stat_statements_info", "pg_ls_logdir", "pg_ls_waldir",
    "pg_current_logfile", "dblink", "dblink_exec", "dblink_connect", "dblink_connect_u", "dblink_open", "dblink_fetch", "dblink_send_query",
    "dblink_get_result",
    "query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema", "table_to_xml", "table_to_xmlschema", "table_to_xml_and_xmlschema",
    "cursor_to_xml", "cursor_to_xmlschema", "schema_to_xml", "schema_to_xmlschema", "schema_to_xml_and_xmlschema", "database_to_xml",
    "database_to_xmlschema", "database_to_xml_and_xmlschema", "ts_stat", "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "lo_get",
    "lo_export", "lo_import", "load_file",
];

/// 不管连接有没有规则都不给 AI 的系统表（按名字认，不看 search_path，宁可多拦）：
/// 存着凭据（密码哈希、带密码的连接串），或记着别的会话的原始 SQL（带参数值）。慢查询用 slow_queries 看（只给归一化后的 SQL）
const PG_SECRET_RELATIONS: &[&str] = &[
    "pg_authid", "pg_shadow", "pg_user_mapping", "pg_user_mappings", "pg_subscription", "pg_stat_activity", "pg_stat_statements",
    "pg_stat_statements_info", "pg_file_settings", "pg_hba_file_rules", "pg_ident_file_mappings", "pg_largeobject",
];
/// MySQL：这几个库整个不给（mysql.user、slow_log、general_log；performance_schema 和 sys 里有带参数的原始 SQL）
const MY_SECRET_SCHEMAS: &[&str] = &["mysql", "performance_schema", "sys"];

fn secret_relations(engine: Engine, a: &ai::Analysis, current_schema: &str) -> AppResult<()> {
    let deny = |name: &str| {
        Err(ai::invalid(format!(
            "`{name}` is not available to AI in Mooring: it holds credentials or other sessions' raw SQL. For slow queries use slow_queries."
        )))
    };
    for rel in &a.relations {
        match engine {
            Engine::Mysql => {
                let (schema, table) = match rel.parts.as_slice() {
                    [t] => (current_schema, t.as_str()),
                    [sch, t] => (sch.as_str(), t.as_str()),
                    _ => return deny(&rel.text),
                };
                if MY_SECRET_SCHEMAS.iter().any(|x| x.eq_ignore_ascii_case(schema))
                    || (schema.eq_ignore_ascii_case("information_schema") && table.eq_ignore_ascii_case("processlist"))
                {
                    return deny(&rel.text);
                }
            }
            _ => {
                if rel.parts.last().is_some_and(|t| PG_SECRET_RELATIONS.contains(&t.to_lowercase().as_str())) {
                    return deny(&rel.text);
                }
            }
        }
    }
    if let Some(f) = a.functions.iter().chain(a.table_functions.iter()).filter_map(|p| p.last()).map(|n| n.to_lowercase()).find(|n| OPAQUE_FUNCTIONS.contains(&n.as_str()))
    {
        return Err(ai::invalid(format!("`{f}` is not available to AI in Mooring: Mooring cannot check what it reads.")));
    }
    Ok(())
}

fn system_schema(engine: Engine, schema: &str) -> bool {
    match engine {
        Engine::Mysql => ["mysql", "information_schema", "performance_schema", "sys"].iter().any(|x| x.eq_ignore_ascii_case(schema)),
        _ => schema == "pg_catalog" || schema == "information_schema" || schema.starts_with("pg_toast"),
    }
}

/// 解析出的表：(TableRef, 名字, 别名, 是否视图)
struct Rel {
    r: TableRef,
    alias: Option<String>,
    view: bool,
}

/// 来源不明的名字：有规则的连接上不执行，免得规则被绕过
fn unresolved(name: &str) -> AppError {
    ai::invalid(format!("Mooring could not resolve `{name}` to a table it can check against the AI access rules, so the query was not run."))
}

async fn resolve_pg(p: &pg::Session, db: &str, a: &ai::Analysis) -> AppResult<Vec<Rel>> {
    let mut out = vec![];
    for rel in &a.relations {
        // 用原文（保留引号）交给 PostgreSQL 解析：不带引号的按 PG 规则转小写，带引号的区分大小写，和执行时一致
        let row = p
            .client
            .query_opt(
                "SELECT n.nspname::text, c.relname::text, c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE c.oid = to_regclass($1)",
                &[&rel.text],
            )
            .await?;
        let Some(row) = row else {
            // 数据库里没有这个表：是 CTE 就放行，否则拒绝
            if rel.maybe_cte {
                continue;
            }
            return Err(unresolved(&rel.text));
        };
        let kind: String = row.get(2);
        out.push(Rel {
            r: TableRef { database: db.to_string(), schema: row.get(0), table: row.get(1) },
            alias: rel.alias.clone(),
            view: kind == "v" || kind == "m",
        });
    }
    Ok(out)
}

async fn resolve_my(m: &mysql::Session, current: &str, a: &ai::Analysis) -> AppResult<Vec<Rel>> {
    let mut out = vec![];
    for rel in &a.relations {
        let alias = &rel.alias;
        let (schema, table) = match rel.parts.as_slice() {
            [t] => (current.to_string(), t.clone()),
            [s, t] => (s.clone(), t.clone()),
            _ => return Err(unresolved(&rel.text)),
        };
        let rows = m
            .text_rows(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                vec![schema.clone(), table.clone()],
            )
            .await?;
        let Some(r) = rows.first() else {
            if rel.maybe_cte {
                continue;
            }
            return Err(unresolved(&rel.text));
        };
        let get = |i: usize| r.get(i).cloned().flatten().unwrap_or_default();
        out.push(Rel { r: TableRef { database: String::new(), schema: get(0), table: get(1) }, alias: alias.clone(), view: get(2) != "BASE TABLE" });
    }
    Ok(out)
}

/// 用户自己定义的函数可能在内部读受限的表，Mooring 看不到，有限制时一律不让调用
async fn user_functions(s: &Session, a: &ai::Analysis) -> AppResult<Vec<String>> {
    let names: Vec<String> = a.functions.iter().chain(a.table_functions.iter()).filter_map(|p| p.last()).map(|n| n.to_lowercase()).collect();
    if names.is_empty() {
        return Ok(vec![]);
    }
    match s {
        Session::Pg(p) => {
            let rows = p
                .client
                .query(
                    "SELECT DISTINCT lower(p.proname::text) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND lower(p.proname::text) = ANY($1)",
                    &[&names],
                )
                .await?;
            Ok(rows.iter().map(|r| r.get(0)).collect())
        }
        Session::My(m) => {
            let mut hits = vec![];
            for n in names {
                let rows = m
                    .text_rows(
                        "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_TYPE = 'FUNCTION' AND LOWER(ROUTINE_NAME) = ?",
                        vec![n.clone()],
                    )
                    .await?;
                if !rows.is_empty() {
                    hits.push(n);
                }
            }
            Ok(hits)
        }
        _ => Ok(vec![]),
    }
}

async fn query(state: &AppState, cfg: &ConnectionConfig, sql: &str, database: Option<&str>, max_rows: u32) -> AppResult<Value> {
    if !matches!(cfg.engine, Engine::Postgres | Engine::Mysql) {
        return Err(ai::invalid("query is for PostgreSQL and MySQL. Use mongo_find / mongo_aggregate or redis_command."));
    }
    let s = state.ai_session(&cfg.id, database).await?;
    let (db, current_schema) = match &*s {
        Session::Pg(p) => (pg_dbname(p).await?, String::new()),
        _ => (String::new(), database.map(str::to_string).unwrap_or_else(|| cfg.database.clone())),
    };
    ensure_scanned(state, cfg, &s, &db, None).await?;
    let policy = state.ai.policy(&cfg.id);

    // 总要分析：只接受一条查询语句（BEGIN、SET、VACUUM 这类不是查询的语句即使只读会话下也不让跑）
    let analysis = Some(ai::analyze(sql, cfg.engine).map_err(ai::invalid)?);
    let explain = analysis.as_ref().is_some_and(|a| a.explain);
    if let Some(a) = &analysis {
        secret_relations(cfg.engine, a, &current_schema)?;
    }
    // 查询涉及的表里的敏感字段（结果按来源遮蔽，名字也用于兜底）
    let mut sensitive_names: HashSet<String> = HashSet::new();
    let mut name_kinds: HashMap<String, Kind> = HashMap::new();
    if let (Some(a), true) = (&analysis, policy.restricted()) {
        let rels = match &*s {
            Session::Pg(p) => resolve_pg(p, &db, a).await?,
            Session::My(m) => resolve_my(m, &current_schema, a).await?,
            _ => vec![],
        };
        let mut rows_of: HashSet<String> = HashSet::new();
        for rel in &rels {
            // 系统表会透露隐藏表的名字，统计视图（pg_stats、COLUMN_STATISTICS）里还有各列的常见值样本
            if system_schema(cfg.engine, &rel.r.schema) {
                return Err(ai::invalid(
                    "System catalogs cannot be queried on this connection because it has AI access rules. Use list_tables and describe_table instead.",
                ));
            }
            match policy.level(&rel.r) {
                Level::Hidden => return Err(not_found(&rel.r.table)),
                Level::Schema => {
                    return Err(ai::invalid(format!(
                        "Table `{}` is structure-only for AI in Mooring: you can describe it but not read its rows.",
                        rel.r.table
                    )));
                }
                Level::Query => {}
            }
            if rel.view {
                return Err(ai::invalid(format!(
                    "`{}` is a view. On this connection Mooring has access rules, and a view may read restricted data, so query the underlying tables instead.",
                    rel.r.table
                )));
            }
            let cols = policy.sensitive_columns(&rel.r);
            if !cols.is_empty() {
                rows_of.insert(rel.r.table.to_lowercase());
                if let Some(al) = &rel.alias {
                    rows_of.insert(al.to_lowercase());
                }
                sensitive_names.extend(cols.into_iter().map(|c| c.to_lowercase()));
                for (c, k) in policy.sensitive_kinds(&rel.r) {
                    name_kinds.entry(c.to_lowercase()).or_insert(k);
                }
            }
        }
        let udf = user_functions(&s, a).await?;
        if !udf.is_empty() {
            return Err(ai::invalid(format!(
                "Calling user-defined functions ({}) is not allowed on this connection: Mooring cannot see what they read.",
                udf.join(", ")
            )));
        }
        ai::check_sensitive(a, &sensitive_names, &rows_of).map_err(ai::invalid)?;
    }

    // 结果各列来自哪张表的哪个字段：只准备语句，不执行
    // EXPLAIN 的结果是执行计划，不是行数据：不用找来源
    let origins: Vec<(String, Option<TableRef>, Option<String>)> = match &*s {
        _ if explain => vec![],
        Session::Pg(p) => {
            let stmt = p.client.prepare(sql).await?;
            let mut out = vec![];
            for c in stmt.columns() {
                let origin = match (c.table_oid(), c.column_id()) {
                    (Some(oid), Some(att)) if oid != 0 && att > 0 => p
                        .client
                        .query_opt(
                            "SELECT n.nspname::text, c.relname::text, a.attname::text FROM pg_class c
                               JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
                              WHERE c.oid = $1::int8::oid AND a.attnum = $2::int4",
                            &[&i64::from(oid), &i32::from(att)],
                        )
                        .await?
                        .map(|r| (TableRef { database: db.clone(), schema: r.get(0), table: r.get(1) }, r.get::<_, String>(2))),
                    _ => None,
                };
                let (r, col) = origin.map(|(r, c)| (Some(r), Some(c))).unwrap_or((None, None));
                out.push((c.name().to_string(), r, col));
            }
            out
        }
        Session::My(m) => m
            .column_origins(sql)
            .await?
            .into_iter()
            .map(|(name, o)| match o {
                Some((schema, table, col)) => (name, Some(TableRef { database: String::new(), schema, table }), Some(col)),
                None => (name, None, None),
            })
            .collect(),
        _ => vec![],
    };
    // 每列怎么遮：None 不遮
    let masked: Vec<Option<Kind>> = origins
        .iter()
        .map(|(name, r, col)| match (r, col) {
            (Some(r), Some(col)) => policy
                .sensitive_kinds(r)
                .into_iter()
                .find(|(c, _)| if cfg.engine == Engine::Mysql { c.eq_ignore_ascii_case(col) } else { c == col })
                .map(|(_, k)| k),
            // 来源不明（表达式）但名字和敏感字段一样：保守起见也遮
            _ => name_kinds.get(&name.to_lowercase()).copied(),
        })
        .collect();

    let result = state.results.create(None);
    let rid = result.id.clone();
    let summary = match &*s {
        Session::Pg(p) => pg::run_query(p, sql, result.clone(), |_| {}).await,
        Session::My(m) => mysql::run_query(m, sql, result.clone(), |_| {}).await,
        _ => unreachable!(),
    };
    let summary = match summary {
        Ok(x) => x,
        Err(e) => {
            state.results.remove(&rid);
            return Err(e);
        }
    };
    let mut rows = result.slice(0, max_rows as usize, MAX_CELL);
    state.results.remove(&rid);
    let columns: Vec<&str> = summary.columns.iter().map(|c| c.name.as_str()).collect();
    // 没遮的列按内容检测：只提醒（给 AI，也记进设置页等用户决定），不自动遮
    let mut suspicious: Vec<String> = vec![];
    let mut suggest: Vec<(TableRef, String, Kind)> = vec![];
    for (i, name) in columns.iter().enumerate() {
        if explain || masked.get(i).copied().flatten().is_some() {
            continue;
        }
        let origin = origins.get(i).and_then(|(_, r, c)| r.clone().zip(c.clone()));
        // 来源明确、用户已经决定过的列（包括确认不用遮的）不再提醒
        if let Some((r, c)) = &origin
            && policy.decided(r, c)
        {
            continue;
        }
        let by_content = ai::detect_column(rows.iter().filter_map(|row| row.get(i).and_then(|v| v.as_deref())));
        // 来源不明的列（表达式、别名）也看名字
        let kind = by_content.or_else(|| if origin.is_none() { ai::classify(name, "", None) } else { None });
        if let Some(kind) = kind {
            suspicious.push(format!("{name} ({})", kind.label()));
            if let Some((r, c)) = origin {
                suggest.push((r, c, kind));
            }
        }
    }
    if !suggest.is_empty() {
        let _ = state.ai.suggest(&cfg.id, suggest);
    }
    for row in &mut rows {
        for (i, cell) in row.iter_mut().enumerate() {
            if let Some(kind) = masked.get(i).copied().flatten()
                && let Some(v) = cell
            {
                *v = state.ai.mask(v, kind);
            }
        }
    }
    let masked_cols: Vec<String> =
        columns.iter().zip(&masked).filter_map(|(c, m)| m.map(|k| if k == Kind::Secret { format!("{c} (hidden)") } else { c.to_string() })).collect();
    let mut out = json!({
        "columns": columns,
        "rows": rows,
        "rowCount": rows.len(),
        "truncated": summary.truncated || summary.rows > rows.len(),
    });
    if !summary.returns_rows {
        out["affected"] = json!(summary.affected);
    }
    if !masked_cols.is_empty() {
        out["maskedColumns"] = json!(masked_cols);
    }
    if !suspicious.is_empty() {
        out["notice"] = json!(notice("Columns", &suspicious));
    }
    Ok(out)
}

fn notice(what: &str, items: &[String]) -> String {
    format!(
        "{what} {} may hold personal or secret data and are not masked. Tell the user what you noticed and ask whether Mooring should mask them; \
         call mark_sensitive only if they agree.",
        items.join(", ")
    )
}

/// MongoDB 的读操作：先看集合级别，再拦截对敏感字段的筛选和计算，结果按路径遮蔽
#[allow(clippy::type_complexity)]
async fn mongo_guard(state: &AppState, cfg: &ConnectionConfig, s: &Session, db: &str, coll: &str) -> AppResult<(ai::ConnPolicy, Vec<(String, Kind)>, Vec<String>)> {
    ensure_scanned(state, cfg, s, db, Some(coll)).await?;
    let policy = state.ai.policy(&cfg.id);
    let r = TableRef { database: db.to_string(), schema: String::new(), table: coll.to_string() };
    match policy.level(&r) {
        Level::Hidden => return Err(not_found(coll)),
        Level::Schema => {
            return Err(ai::invalid(format!("Collection `{coll}` is structure-only for AI in Mooring: use describe_table.")));
        }
        Level::Query => {}
    }
    mongo_source_ok(s, &policy, db, coll).await?;
    let kinds = policy.sensitive_kinds(&r);
    let names = kinds.iter().map(|(c, _)| c.clone()).collect();
    Ok((policy, kinds, names))
}

/// 有规则的连接上，不读来源查不清的集合：视图可能从被隐藏或有敏感字段的集合取数；
/// system.* 集合（system.profile 记着查询参数，system.views 是视图定义）
async fn mongo_source_ok(s: &Session, policy: &ai::ConnPolicy, db: &str, coll: &str) -> AppResult<()> {
    if !policy.restricted() {
        return Ok(());
    }
    if coll.starts_with("system.") {
        return Err(not_found(coll));
    }
    if mongo::is_view(s.mongo()?, db, coll).await? {
        return Err(ai::invalid(format!(
            "`{coll}` is a view. On this connection Mooring has access rules, and a view may read restricted collections, so query the underlying collections instead."
        )));
    }
    Ok(())
}

/// 文档里每个叶子路径的字符串值（数组元素归到同一路径），用来按内容检测
fn leaf_strings(v: &Value, prefix: &str, out: &mut HashMap<String, Vec<String>>) {
    match v {
        Value::Object(m) if !m.keys().next().is_some_and(|k| k.starts_with('$')) => {
            for (k, child) in m {
                let path = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                leaf_strings(child, &path, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|x| leaf_strings(x, prefix, out)),
        Value::String(s) if !prefix.is_empty() => out.entry(prefix.to_string()).or_default().push(s.clone()),
        _ => {}
    }
}

/// 遮蔽文档；没遮的字段按名字和内容检测，疑似敏感的提醒 AI、记进设置页。
/// aggregate 的输出字段可能是算出来的（不对应集合里的字段），只提醒不记录
fn mongo_out(state: &AppState, cfg: &ConnectionConfig, r: &TableRef, policy: &ai::ConnPolicy, mut docs: Vec<Value>, sensitive: &[(String, Kind)], record: bool) -> Value {
    let mut leaves: HashMap<String, Vec<String>> = HashMap::new();
    for d in &docs {
        leaf_strings(d, "", &mut leaves);
    }
    let covered = |p: &str| sensitive.iter().any(|(s, _)| s == p || p.starts_with(&format!("{s}.")));
    let mut suspicious: Vec<String> = vec![];
    let mut suggest: Vec<(TableRef, String, Kind)> = vec![];
    let mut paths: Vec<&String> = leaves.keys().collect();
    paths.sort();
    for path in paths {
        if covered(path) || policy.decided(r, path) {
            continue;
        }
        let kind = ai::detect_column(leaves[path].iter().map(String::as_str)).or_else(|| ai::classify(path, "", None));
        if let Some(kind) = kind {
            suspicious.push(format!("{path} ({})", kind.label()));
            suggest.push((r.clone(), path.clone(), kind));
        }
    }
    if record && !suggest.is_empty() {
        let _ = state.ai.suggest(&cfg.id, suggest);
    }
    let mask = |v: &str, k: Kind| state.ai.mask(v, k);
    for d in &mut docs {
        ai::mask_doc(d, sensitive, &mask);
    }
    let mut out = json!({ "documents": docs, "rowCount": docs.len() });
    if !sensitive.is_empty() {
        out["maskedFields"] = json!(sensitive.iter().map(|(s, _)| s).collect::<Vec<_>>());
    }
    if !suspicious.is_empty() {
        out["notice"] = json!(notice("Fields", &suspicious));
    }
    out
}

async fn mongo_find(state: &AppState, cfg: &ConnectionConfig, db: &str, coll: &str, args: &Value) -> AppResult<Value> {
    let s = state.ai_session(&cfg.id, None).await?;
    let m = s.mongo()?;
    let (policy, kinds, sensitive) = mongo_guard(state, cfg, &s, db, coll).await?;
    for key in ["filter", "sort"] {
        if let Some(v) = args.get(key)
            && let Some(hit) = ai::mongo_mentions(v, &sensitive)
        {
            return Err(ai::invalid(if hit.starts_with('$') {
                format!("`{hit}` cannot be used in {key} on a collection with sensitive fields: Mooring cannot tell which fields it reads.")
            } else {
                format!("`{hit}` is marked sensitive in Mooring and cannot be used in {key}.")
            }));
        }
    }
    if let Some(Value::Object(p)) = args.get("projection") {
        // 投影只能是 0 / 1；表达式（"$字段"、$concat 之类）可能把敏感值换个名字带出来
        for (k, v) in p {
            let plain = matches!(v, Value::Bool(_)) || v.as_i64().is_some_and(|n| n == 0 || n == 1);
            if !plain && ai::mongo_mentions(&json!({ k: v }), &sensitive).is_some() {
                return Err(ai::invalid(format!("Projection `{k}` computes on a sensitive field; project fields with 1 / 0 only.")));
            }
        }
    }
    let req: mongo::FindRequest = serde_json::from_value(json!({
        "filter": args.get("filter"), "projection": args.get("projection"), "sort": args.get("sort"),
        "limit": rows_arg(args, "limit"), "skip": 0,
    }))?;
    let r = mongo::find(m, db, coll, req).await?;
    let tref = TableRef { database: db.to_string(), schema: String::new(), table: coll.to_string() };
    let mut out = mongo_out(state, cfg, &tref, &policy, r.docs, &kinds, true);
    if let Some(t) = r.total {
        out["matched"] = json!(t);
    }
    Ok(out)
}

async fn mongo_aggregate(state: &AppState, cfg: &ConnectionConfig, db: &str, coll: &str, args: &Value) -> AppResult<Value> {
    let s = state.ai_session(&cfg.id, None).await?;
    let m = s.mongo()?;
    let (policy, kinds, sensitive) = mongo_guard(state, cfg, &s, db, coll).await?;
    let pipeline = match args.get("pipeline") {
        Some(Value::Array(a)) => a.clone(),
        _ => return Err(ai::invalid("pipeline must be an array of stages")),
    };
    if policy.restricted() {
        let text = Value::Array(pipeline.clone()).to_string();
        for op in ["$lookup", "$graphLookup", "$unionWith"] {
            if text.contains(&format!("\"{op}\"")) {
                return Err(ai::invalid(format!(
                    "{op} is not allowed on this connection: it could read collections that have access rules. Query each collection separately."
                )));
            }
        }
    }
    if let Some(hit) = ai::mongo_mentions(&Value::Array(pipeline.clone()), &sensitive) {
        return Err(ai::invalid(format!(
            "`{hit}` is a sensitive field, a whole-document reference or an operator Mooring cannot check, so it cannot be used in an aggregation on this collection. Use mongo_find to read sensitive fields masked."
        )));
    }
    let docs = mongo::aggregate_all(m, db, coll, pipeline, rows_arg(args, "limit")).await?;
    let tref = TableRef { database: db.to_string(), schema: String::new(), table: coll.to_string() };
    Ok(mongo_out(state, cfg, &tref, &policy, docs, &kinds, false))
}

#[derive(Deserialize)]
struct MarkField {
    table: String,
    column: String,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    kind: Option<Kind>,
}

async fn mark_sensitive(state: &AppState, cfg: &ConnectionConfig, args: &Value) -> AppResult<Value> {
    let fields: Vec<MarkField> = serde_json::from_value(args.get("fields").cloned().unwrap_or(json!([])))?;
    if fields.is_empty() {
        return Err(ai::invalid("fields is empty"));
    }
    let database = arg(args, "database");
    let kind_of = |f: &MarkField| f.kind.or_else(|| ai::classify(&f.column, "", None)).unwrap_or_default();
    let items: Vec<(TableRef, String, Kind)> = match cfg.engine {
        Engine::Postgres => {
            let s = state.ai_session(&cfg.id, database).await?;
            let db = pg_dbname(s.pg()?).await?;
            fields
                .into_iter()
                .map(|f| {
                    let k = kind_of(&f);
                    (TableRef { database: db.clone(), schema: f.schema.unwrap_or_else(|| "public".into()), table: f.table }, f.column, k)
                })
                .collect()
        }
        Engine::Mysql => fields
            .into_iter()
            .map(|f| {
                let k = kind_of(&f);
                let schema = f.schema.or(database.map(str::to_string)).unwrap_or_else(|| cfg.database.clone());
                (TableRef { database: String::new(), schema, table: f.table }, f.column, k)
            })
            .collect(),
        Engine::Mongo => {
            let db = database.ok_or_else(|| ai::invalid("Pass database."))?;
            fields
                .into_iter()
                .map(|f| {
                    let k = kind_of(&f);
                    (TableRef { database: db.to_string(), schema: String::new(), table: f.table }, f.column, k)
                })
                .collect()
        }
        Engine::Redis => return Err(ai::invalid("Redis has no columns to mark.")),
    };
    let n = state.ai.mark(&cfg.id, items, Source::Ai)?;
    Ok(json!({
        "marked": n,
        "note": "These columns are masked from now on. Columns the user had explicitly unmarked stay unmarked. The user can review them in Mooring → Settings → AI.",
    }))
}

// ---------------- 界面用的命令 ----------------

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiOverview {
    enabled: bool,
    /// 这个平台上 MCP 能不能用：supported（macOS，AI 客户端会自动打开 Mooring）、
    /// needsApp（其他类 Unix：要先开着 Mooring）、unsupported（Windows：还没实现）
    platform: &'static str,
    record_history: bool,
    onepassword: bool,
    organize: bool,
    /// AI 客户端要启动的程序
    command: String,
    /// 这个路径靠不住时的原因：translocated（macOS 把没移进「应用程序」的 App 放在临时位置运行）、
    /// volume（直接从 dmg 或外接磁盘运行，推出后就没了）
    command_warning: Option<&'static str>,
    args: Vec<String>,
    connections: Vec<AiConnInfo>,
}

/// AI 客户端会一直用配置里的这个路径启动 Mooring：临时位置或会被推出的磁盘上的路径过后就失效
fn command_warning(path: &str) -> Option<&'static str> {
    if path.contains("/AppTranslocation/") {
        Some("translocated")
    } else if path.starts_with("/Volumes/") {
        Some("volume")
    } else {
        None
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConnInfo {
    id: String,
    access: bool,
    sensitive: usize,
    restricted_tables: usize,
    suggestions: usize,
}

#[tauri::command]
pub fn ai_overview(state: State<'_, AppState>) -> AiOverview {
    let command = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
    let connections = state
        .configs
        .list()
        .into_iter()
        .map(|c| {
            let p = state.ai.policy(&c.id);
            AiConnInfo {
                id: c.id,
                access: p.access,
                sensitive: p.fields.iter().filter(|f| f.sensitive).count(),
                restricted_tables: p.tables.iter().filter(|t| t.level != Level::Query).count(),
                suggestions: p.suggestions.len(),
            }
        })
        .collect();
    let platform = if cfg!(target_os = "macos") {
        "supported"
    } else if cfg!(unix) {
        "needsApp"
    } else {
        "unsupported"
    };
    let command_warning = command_warning(&command);
    AiOverview {
        enabled: state.ai.enabled(),
        platform,
        record_history: state.ai.record_history(),
        onepassword: state.ai.onepassword(),
        organize: state.ai.organize(),
        command,
        command_warning,
        args: vec!["--mcp".into()],
        connections,
    }
}

#[tauri::command]
pub fn ai_set_enabled(state: State<'_, AppState>, enabled: bool) -> AppResult<()> {
    state.ai.set_enabled(enabled)
}

#[tauri::command]
pub fn ai_set_onepassword(state: State<'_, AppState>, on: bool) -> AppResult<()> {
    state.ai.set_onepassword(on)
}

#[tauri::command]
pub fn ai_set_organize(state: State<'_, AppState>, on: bool) -> AppResult<()> {
    state.ai.set_organize(on)
}

#[tauri::command]
pub fn ai_set_record_history(state: State<'_, AppState>, on: bool) -> AppResult<()> {
    state.ai.set_record_history(on)
}

#[tauri::command]
pub fn ai_set_access(state: State<'_, AppState>, conn_id: String, access: bool) -> AppResult<()> {
    state.configs.get(&conn_id)?;
    state.ai.set_access(&conn_id, access)
}

#[tauri::command]
pub fn ai_rules(state: State<'_, AppState>, conn_id: String) -> ai::ConnPolicy {
    let mut p = state.ai.policy(&conn_id);
    for f in &mut p.fields {
        f.kind = Some(f.kind());
    }
    p
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRules {
    /// 规则里用的库名（PostgreSQL 的默认库解析成实际库名）
    database: String,
    level: Level,
    fields: Vec<ai::FieldRule>,
    suggestions: Vec<ai::Suggestion>,
}

/// 表结构页用：这张表的级别和字段规则。打开 AI 访问的连接第一次看时，先按规则扫一遍
#[tauri::command]
pub async fn ai_table_rules(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
    table: String,
) -> AppResult<TableRules> {
    let cfg = state.configs.get(&conn_id)?;
    let db = match cfg.engine {
        Engine::Postgres => {
            // 界面用的，走元数据会话，不另开 AI 会话
            let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
            let db = pg_dbname(s.pg()?).await?;
            if state.ai.policy(&conn_id).access {
                ensure_scanned(&state, &cfg, &s, &db, None).await?;
            }
            db
        }
        Engine::Mysql => {
            if state.ai.policy(&conn_id).access {
                let (s, _) = state.session(&conn_id, None, Purpose::Meta).await?;
                ensure_scanned(&state, &cfg, &s, "", None).await?;
            }
            String::new()
        }
        _ => database.unwrap_or_default(),
    };
    let r = TableRef { database: db.clone(), schema, table };
    let p = state.ai.policy(&conn_id);
    Ok(TableRules {
        database: db,
        level: p.level(&r),
        fields: p
            .fields
            .into_iter()
            .filter(|f| f.table == r)
            .map(|mut f| {
                f.kind = Some(f.kind());
                f
            })
            .collect(),
        suggestions: p.suggestions.into_iter().filter(|x| x.table == r).collect(),
    })
}

#[tauri::command]
pub fn ai_set_level(state: State<'_, AppState>, conn_id: String, table: TableRef, level: Level) -> AppResult<()> {
    state.ai.set_level(&conn_id, table, level)
}

#[tauri::command]
pub fn ai_set_field(
    state: State<'_, AppState>,
    conn_id: String,
    table: TableRef,
    column: String,
    sensitive: bool,
    kind: Option<Kind>,
) -> AppResult<()> {
    state.ai.set_field_by_user(&conn_id, table, &column, sensitive, kind)
}

/// slow_queries 只返回这几类语句：它们的 SQL 一定是归一化过的（值换成了占位符）。
/// 别的语句（ALTER USER … PASSWORD 之类）在旧版 PostgreSQL 里可能带原值
const PLANNABLE: &[&str] = &["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE", "VALUES", "TABLE", "REPLACE"];

/// 慢查询：只从归一化的统计里读（pg_stat_statements / performance_schema 的摘要），带参数的原始 SQL 不给
async fn slow_queries(
    state: &AppState,
    cfg: &ConnectionConfig,
    policy: &ai::ConnPolicy,
    database: Option<&str>,
    by_mean: bool,
    limit: usize,
) -> AppResult<Value> {
    if !matches!(cfg.engine, Engine::Postgres | Engine::Mysql) {
        return Err(ai::invalid("slow_queries is for PostgreSQL and MySQL."));
    }
    let s = state.ai_session(&cfg.id, database).await?;
    // 有规则时，提到隐藏表的语句不返回（按名字认，宁可多藏）
    let hidden: HashSet<String> = policy.tables.iter().filter(|t| t.level == Level::Hidden).map(|t| t.table.table.to_lowercase()).collect();
    let fetch = (limit * 5).min(500);
    // (sql, calls, totalMs, meanMs, rows, 额外字段)
    let mut raw: Vec<(String, i64, f64, f64, i64, Value)> = vec![];
    let source;
    match &*s {
        Session::Pg(p) => {
            source = "pg_stat_statements";
            let ext: Option<String> = p
                .client
                .query_opt(
                    "SELECT n.nspname::text FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'",
                    &[],
                )
                .await?
                .map(|r| r.get(0));
            let Some(schema) = ext else {
                return Ok(json!({ "statements": [], "note": "pg_stat_statements is not installed in this database. Tell the user: it needs `shared_preload_libraries = 'pg_stat_statements'` in postgresql.conf (restart) and `CREATE EXTENSION pg_stat_statements;`. Mooring does not change the server." }));
            };
            let v13: bool = p.client.query_one("SELECT current_setting('server_version_num')::int >= 130000", &[]).await?.get(0);
            let (total, mean) = if v13 { ("total_exec_time", "mean_exec_time") } else { ("total_time", "mean_time") };
            let sql = format!(
                "SELECT s.query, s.calls::int8, s.{total}::float8, s.{mean}::float8, s.rows::int8, (s.shared_blks_hit + s.shared_blks_read)::int8
                   FROM \"{}\".pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
                  WHERE d.datname = current_database() AND s.query IS NOT NULL
                  ORDER BY s.{} DESC LIMIT {fetch}",
                schema.replace('"', "\"\""),
                if by_mean { mean } else { total }
            );
            let rows = match p.client.query(&sql, &[]).await {
                Ok(r) => r,
                Err(e) => {
                    return Ok(json!({ "statements": [], "note": format!("pg_stat_statements could not be read: {e}. It may not be in shared_preload_libraries, or the account lacks the pg_read_all_stats role.") }));
                }
            };
            for r in rows {
                raw.push((r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), json!({ "sharedBlocks": r.get::<_, i64>(5) })));
            }
        }
        Session::My(m) => {
            source = "performance_schema.events_statements_summary_by_digest";
            let schema = database.map(str::to_string).or_else(|| (!cfg.database.is_empty()).then(|| cfg.database.clone()));
            let (filter, params) = match &schema {
                Some(sc) => ("AND SCHEMA_NAME = ?", vec![sc.clone()]),
                None => ("AND (SCHEMA_NAME IS NULL OR SCHEMA_NAME NOT IN ('mysql', 'performance_schema', 'sys', 'information_schema'))", vec![]),
            };
            let sql = format!(
                "SELECT DIGEST_TEXT, COUNT_STAR, SUM_TIMER_WAIT / 1000000000, AVG_TIMER_WAIT / 1000000000, SUM_ROWS_SENT, SUM_ROWS_EXAMINED, SUM_NO_INDEX_USED, SCHEMA_NAME
                   FROM performance_schema.events_statements_summary_by_digest
                  WHERE DIGEST_TEXT IS NOT NULL {filter}
                  ORDER BY {} DESC LIMIT {fetch}",
                if by_mean { "AVG_TIMER_WAIT" } else { "SUM_TIMER_WAIT" }
            );
            let rows = match m.text_rows(&sql, params).await {
                Ok(r) => r,
                Err(e) => {
                    return Ok(json!({ "statements": [], "note": format!("performance_schema could not be read: {e}. performance_schema may be off, or the account lacks SELECT on it.") }));
                }
            };
            let cell = |r: &Vec<Option<String>>, i: usize| r.get(i).cloned().flatten().unwrap_or_default();
            for r in &rows {
                let n = |i: usize| cell(r, i).parse::<f64>().unwrap_or(0.0);
                raw.push((
                    cell(r, 0),
                    n(1) as i64,
                    n(2),
                    n(3),
                    n(4) as i64,
                    json!({ "rowsExamined": n(5) as i64, "noIndexUsed": n(6) as i64, "schema": cell(r, 7) }),
                ));
            }
        }
        _ => unreachable!(),
    }
    let mut omitted = 0;
    let mut statements = vec![];
    for (sql, calls, total, mean, rows, extra) in raw {
        let first = crate::commands::leading_words(&sql, 1);
        let words: HashSet<String> =
            sql.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).filter(|w| !w.is_empty()).map(str::to_lowercase).collect();
        if !first.first().is_some_and(|w| PLANNABLE.contains(&w.as_str())) || words.iter().any(|w| hidden.contains(w)) {
            omitted += 1;
            continue;
        }
        if statements.len() >= limit {
            break;
        }
        let mut e = json!({
            "sql": truncate(&sql, 2000),
            "calls": calls,
            "totalMs": (total * 100.0).round() / 100.0,
            "meanMs": (mean * 1000.0).round() / 1000.0,
            "rows": rows,
        });
        if let (Some(o), Some(x)) = (e.as_object_mut(), extra.as_object()) {
            o.extend(x.clone());
        }
        statements.push(e);
    }
    let mut out = json!({
        "source": source,
        "order": if by_mean { "mean time" } else { "total time" },
        "statements": statements,
        "note": "Statistics are cumulative since the server (or the statistics) were last reset. Values in the SQL are replaced by placeholders.",
    });
    if omitted > 0 {
        out["omitted"] = json!(format!("{omitted} statements were left out: utility statements (their text may contain raw values) or statements on tables hidden from AI."));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_allowlist() {
        for ok in ["GET k", "scan 0 match user:* count 100", "HGETALL h", "INFO memory", "INFO", "OBJECT ENCODING k", "XINFO STREAM s"] {
            assert!(redis_allowed(ok).is_ok(), "{ok}");
        }
        for bad in ["CONFIG GET requirepass", "CLIENT LIST", "ACL LIST", "SLOWLOG GET", "KEYS *", "DEBUG OBJECT k", "EVAL 'return 1' 0", "INFO all", "INFO memory server", "SET a b", "OBJECT HELP"] {
            assert!(redis_allowed(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn denies_secret_relations() {
        let check = |sql: &str, engine: Engine, current: &str| secret_relations(engine, &ai::analyze(sql, engine).unwrap(), current);
        for sql in [
            "select * from pg_authid",
            "select rolpassword from pg_catalog.pg_shadow",
            "select query from pg_stat_activity",
            "select * from pg_stat_statements",
            "select * from orders where exists (select 1 from pg_subscription)",
            "select query_to_xml('select 1', true, false, '')",
            "select * from pg_stat_get_activity(null)",
            "select * from dblink('host=x', 'select 1') as t(a int)",
        ] {
            assert!(check(sql, Engine::Postgres, "").is_err(), "{sql}");
        }
        for sql in ["select * from orders", "select * from pg_stats", "explain analyze select * from orders"] {
            assert!(check(sql, Engine::Postgres, "").is_ok(), "{sql}");
        }
        for (sql, current) in [
            ("select * from mysql.user", "shop"),
            ("select * from `MySQL`.`user`", "shop"),
            ("select * from user", "mysql"),
            ("select sql_text from performance_schema.events_statements_history", "shop"),
            ("select * from sys.processlist", "shop"),
            ("select * from information_schema.PROCESSLIST", "shop"),
            ("select load_file('/etc/passwd')", "shop"),
        ] {
            assert!(check(sql, Engine::Mysql, current).is_err(), "{sql}");
        }
        assert!(check("select * from information_schema.tables", Engine::Mysql, "shop").is_ok());
    }

    #[test]
    fn warns_about_unstable_command_paths() {
        assert_eq!(command_warning("/Applications/Mooring.app/Contents/MacOS/mooring"), None);
        assert_eq!(
            command_warning("/private/var/folders/x/T/AppTranslocation/ABC/d/Mooring.app/Contents/MacOS/mooring"),
            Some("translocated")
        );
        assert_eq!(command_warning("/Volumes/Mooring/Mooring.app/Contents/MacOS/mooring"), Some("volume"));
    }

    #[test]
    fn negotiates_protocol_version() {
        let pick = |asked: &str| PROTOCOL_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOL_VERSIONS[0]);
        assert_eq!(pick("2025-03-26"), "2025-03-26");
        assert_eq!(pick("2099-01-01"), PROTOCOL_VERSIONS[0]);
    }
}

