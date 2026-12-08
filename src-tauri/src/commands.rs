use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::ipc::Channel;

use crate::config::{ConfigStore, ConnectionConfig, Engine};
use crate::error::{AppError, AppResult, Reason};
use crate::history::{HistoryEntry, HistoryInput, HistoryPage, HistoryQuery, HistoryStore};
use crate::pg::{self, QueryEvent, QuerySummary};
use crate::results::ResultStore;
use crate::edit::{self, ApplyFailure, Dialect, Statement, TableEdit};
use crate::{export, mongo, mysql, pg_meta, redis_kv, secret};

/// 一条已建立的会话，按连接的数据库类型分开
#[allow(clippy::large_enum_variant)] // 会话都放在 Arc 里，大小差异无所谓
pub enum Session {
    Pg(pg::Session),
    My(mysql::Session),
    Redis(redis_kv::Session),
    Mongo(mongo::Session),
}

impl Session {
    async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> AppResult<Self> {
        Ok(match cfg.engine {
            Engine::Postgres => Session::Pg(pg::connect(cfg, password).await?),
            Engine::Mysql => Session::My(mysql::connect(cfg, password).await?),
            Engine::Redis => Session::Redis(redis_kv::connect(cfg, password).await?),
            Engine::Mongo => Session::Mongo(mongo::connect(cfg, password).await?),
        })
    }

    fn is_closed(&self) -> bool {
        match self {
            Session::Pg(s) => s.client.is_closed(),
            Session::My(s) => s.is_closed(),
            Session::Redis(s) => s.is_closed(),
            // 驱动自己断线重连
            Session::Mongo(_) => false,
        }
    }

    fn server_version(&self) -> &str {
        match self {
            Session::Pg(s) => &s.server_version,
            Session::My(s) => &s.server_version,
            Session::Redis(s) => &s.server_version,
            Session::Mongo(s) => &s.server_version,
        }
    }

    /// 轻量探活：网络断过（VPN 断开重连、睡眠唤醒）后旧 TCP 连接可能已经失效，
    /// 但本地还没察觉，直接用会一直卡住或报错
    async fn ping(&self) -> AppResult<()> {
        match self {
            Session::Pg(s) => s.client.simple_query("SELECT 1").await.map(drop).map_err(Into::into),
            Session::My(s) => s.ping().await,
            Session::Redis(s) => s.ping().await,
            // 驱动自己监控服务器、断线重连
            Session::Mongo(_) => Ok(()),
        }
    }

    fn connect_timeout(&self) -> u32 {
        match self {
            Session::Pg(s) => s.config.connect_timeout,
            Session::My(s) => s.config.connect_timeout,
            Session::Redis(s) => s.config.connect_timeout,
            Session::Mongo(s) => s.config.connect_timeout,
        }
    }

    async fn cancel(&self) -> AppResult<()> {
        match self {
            Session::Pg(s) => s.cancel().await,
            Session::My(s) => s.cancel().await,
            Session::Redis(_) | Session::Mongo(_) => Ok(()),
        }
    }

    fn mongo(&self) -> AppResult<&mongo::Session> {
        match self {
            Session::Mongo(s) => Ok(s),
            _ => Err(AppError::Invalid(Reason::WrongEngine)),
        }
    }

    fn redis(&self) -> AppResult<&redis_kv::Session> {
        match self {
            Session::Redis(s) => Ok(s),
            _ => Err(AppError::Invalid(Reason::WrongEngine)),
        }
    }
}

pub struct SessionEntry {
    session: Arc<Session>,
    /// 上次取用的时间；闲置超过 IDLE_CHECK 再用时先探活
    used: Instant,
}

/// 会话闲置这么久之后再用，先 ping 一下确认连接还在
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// 探活最多等这么久（不超过连接超时）
const PING_TIMEOUT: Duration = Duration::from_secs(5);

pub struct AppState {
    pub configs: ConfigStore,
    /// 会话按 连接 / 数据库 / 用途 区分，见 session_key
    pub sessions: Mutex<HashMap<String, SessionEntry>>,
    /// 正在执行查询的会话；同一会话同时只跑一条，取消才不会误伤别的语句。
    pub running: Mutex<HashSet<String>>,
    pub results: ResultStore,
    pub history: HistoryStore,
    /// 正在进行的导出：任务 id → 取消标记
    pub exports: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
}

/// 会话用途：查询（编辑器、表数据浏览）与元数据（对象树、表结构）分开，
/// 这样长查询执行时侧边栏和表结构仍然能打开。
#[derive(Clone, Copy)]
enum Purpose {
    Query,
    Meta,
    /// 表数据编辑的事务单独一条连接，别的标签的查询不会混进事务里
    Edit,
    /// 导出整张表：边读边写，可能读很久，不占用查询会话
    Export,
}

const SEP: char = '\u{1f}';

fn session_key(id: &str, db: &str, purpose: Purpose) -> String {
    let p = match purpose {
        Purpose::Query => "q",
        Purpose::Meta => "m",
        Purpose::Edit => "e",
        Purpose::Export => "x",
    };
    format!("{id}{SEP}{db}{SEP}{p}")
}

impl AppState {
    pub fn new(configs: ConfigStore, history: HistoryStore) -> Self {
        Self {
            configs,
            sessions: Mutex::default(),
            running: Mutex::default(),
            results: ResultStore::default(),
            history,
            exports: Mutex::default(),
        }
    }

    fn live(&self, key: &str) -> Option<Arc<Session>> {
        self.live_entry(key).map(|(s, _)| s)
    }

    /// 还没断开的会话和它的闲置时长；顺便把取用时间更新为现在
    fn live_entry(&self, key: &str) -> Option<(Arc<Session>, Duration)> {
        let mut sessions = self.sessions.lock();
        match sessions.get_mut(key) {
            Some(e) if !e.session.is_closed() => {
                let idle = e.used.elapsed();
                e.used = Instant::now();
                Some((e.session.clone(), idle))
            }
            Some(_) => {
                sessions.remove(key);
                None
            }
            None => None,
        }
    }

    /// 只移除仍是这一条的会话（期间可能已有别的请求重连换上了新的）
    fn evict(&self, key: &str, s: &Arc<Session>) {
        let mut sessions = self.sessions.lock();
        if sessions.get(key).is_some_and(|e| Arc::ptr_eq(&e.session, s)) {
            sessions.remove(key);
        }
    }

    /// 连接的任一会话还活着就算已连接，返回其服务端版本
    fn any_live(&self, id: &str) -> Option<String> {
        let prefix = format!("{id}{SEP}");
        let sessions = self.sessions.lock();
        sessions
            .iter()
            .find(|(k, e)| k.starts_with(&prefix) && !e.session.is_closed())
            .map(|(_, e)| e.session.server_version().to_string())
    }

    fn drop_sessions(&self, id: &str) {
        let prefix = format!("{id}{SEP}");
        self.sessions.lock().retain(|k, _| !k.starts_with(&prefix));
    }

    /// db 为 None 或等于配置里的默认库时用默认库
    fn resolve_db(cfg: &ConnectionConfig, db: Option<&str>) -> String {
        match db {
            Some(d) if !d.is_empty() && d != cfg.database => d.to_string(),
            _ => String::new(),
        }
    }

    async fn session(&self, id: &str, db: Option<&str>, purpose: Purpose) -> AppResult<(Arc<Session>, String)> {
        let mut cfg = self.configs.get(id)?;
        let db = Self::resolve_db(&cfg, db);
        let key = session_key(id, &db, purpose);
        if let Some((s, idle)) = self.live_entry(&key) {
            // 正在执行查询的会话不探活：MySQL 的 ping 要等查询结束，而且它正在用说明连接是好的
            if idle < IDLE_CHECK || self.running.lock().contains(&key) {
                return Ok((s, key));
            }
            let limit = PING_TIMEOUT.min(Duration::from_secs(u64::from(s.connect_timeout().max(1))));
            if matches!(tokio::time::timeout(limit, s.ping()).await, Ok(Ok(()))) {
                return Ok((s, key));
            }
            // 探活失败或超时：丢掉旧会话，下面重新连接
            self.evict(&key, &s);
        }
        if !db.is_empty() {
            cfg.database = db;
        }
        let password = secret::get_password(id)?;
        let s = Arc::new(Session::connect(&cfg, password.as_deref()).await?);
        self.sessions
            .lock()
            .insert(key.clone(), SessionEntry { session: s.clone(), used: Instant::now() });
        Ok((s, key))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    #[serde(flatten)]
    pub config: ConnectionConfig,
    pub connected: bool,
    pub server_version: Option<String>,
}

#[tauri::command]
pub fn list_connections(state: State<'_, AppState>) -> Vec<ConnectionInfo> {
    state
        .configs
        .list()
        .into_iter()
        .map(|config| {
            let v = state.any_live(&config.id);
            ConnectionInfo { connected: v.is_some(), server_version: v, config }
        })
        .collect()
}

#[tauri::command]
pub fn list_groups(state: State<'_, AppState>) -> Vec<String> {
    state.configs.groups()
}

#[tauri::command]
pub fn add_group(state: State<'_, AppState>, name: String) -> AppResult<Vec<String>> {
    state.configs.add_group(&name)?;
    Ok(state.configs.groups())
}

#[tauri::command]
pub fn remove_group(state: State<'_, AppState>, name: String) -> AppResult<Vec<String>> {
    state.configs.remove_group(&name)?;
    Ok(state.configs.groups())
}

#[tauri::command]
pub fn move_connection(
    state: State<'_, AppState>,
    id: String,
    group: String,
) -> AppResult<Vec<String>> {
    state.configs.set_group(&id, &group)?;
    Ok(state.configs.groups())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    pub config: ConnectionConfig,
    /// None：沿用钥匙串里已有的密码（编辑已有连接时）；Some("")：清除密码
    pub password: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub elapsed_ms: u64,
    pub server_version: String,
    /// MongoDB 的部署形态（副本集几个节点、是否 Atlas）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topology: Option<mongo::Topology>,
}

fn resolve_password(input: &ConnectionInput) -> AppResult<Option<String>> {
    match &input.password {
        Some(p) if p.is_empty() => Ok(None),
        Some(p) => Ok(Some(p.clone())),
        None if input.config.id.is_empty() => Ok(None),
        None => secret::get_password(&input.config.id),
    }
}

#[tauri::command]
pub async fn test_connection(input: ConnectionInput) -> AppResult<TestResult> {
    input.config.validate()?;
    let password = resolve_password(&input)?;
    let t = Instant::now();
    let s = Session::connect(&input.config, password.as_deref()).await?;
    let elapsed_ms = t.elapsed().as_millis() as u64;
    Ok(TestResult {
        elapsed_ms,
        server_version: s.server_version().to_string(),
        topology: match &s {
            Session::Mongo(m) => Some(m.topology.clone()),
            _ => None,
        },
    })
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    input: ConnectionInput,
) -> AppResult<ConnectionConfig> {
    let mut cfg = input.config.clone();
    if cfg.id.is_empty() {
        cfg.id = uuid::Uuid::new_v4().to_string();
    }
    cfg.validate()?;
    match &input.password {
        Some(p) if p.is_empty() => secret::delete_password(&cfg.id)?,
        Some(p) => secret::set_password(&cfg.id, p)?,
        None => {}
    }
    state.configs.upsert(cfg.clone())?;
    // 配置变了，旧会话作废，下次使用时按新配置重连。
    state.drop_sessions(&cfg.id);
    Ok(cfg)
}

#[tauri::command]
pub fn delete_connection(state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.drop_sessions(&id);
    state.configs.remove(&id)?;
    secret::delete_password(&id)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    pub server_version: String,
}

#[tauri::command]
pub async fn connect(state: State<'_, AppState>, id: String) -> AppResult<ConnectResult> {
    let (s, _) = state.session(&id, None, Purpose::Query).await?;
    Ok(ConnectResult {
        server_version: s.server_version().to_string(),
    })
}

#[tauri::command]
pub fn disconnect(state: State<'_, AppState>, id: String) {
    state.drop_sessions(&id);
}

struct RunningGuard<'a> {
    state: &'a AppState,
    id: String,
}

impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        self.state.running.lock().remove(&self.id);
    }
}

/// 在查询会话上执行；同一会话同时只允许一条
async fn run_on(
    state: &AppState,
    conn_id: &str,
    database: Option<&str>,
    sql: &str,
    on_event: &Channel<QueryEvent>,
) -> AppResult<QuerySummary> {
    if sql.trim().is_empty() {
        return Err(AppError::Invalid(Reason::EmptySql));
    }
    let (session, key) = state.session(conn_id, database, Purpose::Query).await?;
    if !state.running.lock().insert(key.clone()) {
        return Err(AppError::Invalid(Reason::QueryRunning));
    }
    let _guard = RunningGuard { state, id: key };
    let result = state.results.create();
    let id = result.id.clone();
    let emit = |ev| {
        let _ = on_event.send(ev);
    };
    let out = match &*session {
        Session::Pg(s) => pg::run_query(s, sql, result, emit).await,
        Session::My(s) => mysql::run_query(s, sql, result, emit).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    };
    if out.is_err() {
        state.results.remove(&id);
    }
    out
}

#[tauri::command]
pub async fn run_query(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    sql: String,
    on_event: Channel<QueryEvent>,
) -> AppResult<QuerySummary> {
    run_on(&state, &conn_id, database.as_deref(), &sql, &on_event).await
}

#[tauri::command]
pub async fn cancel_query(state: State<'_, AppState>, conn_id: String, database: Option<String>) -> AppResult<()> {
    let cfg = state.configs.get(&conn_id)?;
    let db = AppState::resolve_db(&cfg, database.as_deref());
    if let Some(s) = state.live(&session_key(&conn_id, &db, Purpose::Query)) {
        s.cancel().await?;
    }
    Ok(())
}

// ---------------- 对象树与表结构 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseList {
    pub current: String,
    pub databases: Vec<String>,
}

#[tauri::command]
pub async fn list_databases(state: State<'_, AppState>, conn_id: String) -> AppResult<DatabaseList> {
    let (s, _) = state.session(&conn_id, None, Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => Ok(DatabaseList {
            current: pg_meta::current_database(&s.client).await?,
            databases: pg_meta::list_databases(&s.client).await?,
        }),
        // MySQL 的数据库在对象树里放在 schema 层，这里不分库
        Session::My(s) => Ok(DatabaseList { current: s.config.database.clone(), databases: vec![] }),
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

#[tauri::command]
pub async fn list_schemas(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
) -> AppResult<Vec<pg_meta::SchemaInfo>> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => pg_meta::list_schemas(&s.client).await,
        Session::My(s) => mysql::list_schemas(s).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

#[tauri::command]
pub async fn list_tables(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
) -> AppResult<Vec<pg_meta::TableInfo>> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => pg_meta::list_tables(&s.client, &schema).await,
        Session::My(s) => mysql::list_tables(s, &schema).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

#[tauri::command]
pub async fn table_structure(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
    table: String,
) -> AppResult<pg_meta::TableStructure> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => pg_meta::table_structure(&s.client, &schema, &table).await,
        Session::My(s) => mysql::table_structure(s, &schema, &table).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseResult {
    pub summary: QuerySummary,
    /// 实际执行的 SQL，界面上显示 WHERE 条件、“在查询里打开”用
    pub sql: String,
}

#[tauri::command]
pub async fn browse_table(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    request: pg_meta::BrowseRequest,
    on_event: Channel<QueryEvent>,
) -> AppResult<BrowseResult> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Query).await?;
    let sql = match &*s {
        Session::Pg(_) => pg_meta::browse_sql(&request),
        Session::My(s) => mysql::browse_sql(&request, s.backslash_escapes()),
        Session::Redis(_) | Session::Mongo(_) => return Err(AppError::Invalid(Reason::WrongEngine)),
    };
    let summary = run_on(&state, &conn_id, database.as_deref(), &sql, &on_event).await?;
    Ok(BrowseResult { summary, sql })
}

#[tauri::command]
pub async fn count_rows(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
    table: String,
    filters: Vec<pg_meta::Filter>,
) -> AppResult<i64> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => {
            let sql = pg_meta::count_sql(&schema, &table, &filters);
            Ok(s.client.query_one(sql.as_str(), &[]).await?.get(0))
        }
        Session::My(s) => mysql::count_rows(s, &schema, &table, &filters).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

/// 符合条件的估算行数（EXPLAIN 的计划行数），不扫表
#[tauri::command]
pub async fn estimate_rows(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
    table: String,
    filters: Vec<pg_meta::Filter>,
) -> AppResult<Option<i64>> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    let s = match &*s {
        Session::Pg(s) => s,
        Session::My(s) => return mysql::estimate_rows(s, &schema, &table, &filters).await,
        Session::Redis(_) | Session::Mongo(_) => return Err(AppError::Invalid(Reason::WrongEngine)),
    };
    let sql = pg_meta::count_sql(&schema, &table, &filters).replacen("SELECT count(*)", "EXPLAIN (FORMAT JSON) SELECT 1", 1);
    let rows = s.client.simple_query(&sql).await?;
    let plan = rows.iter().find_map(|m| match m {
        tokio_postgres::SimpleQueryMessage::Row(r) => r.get(0).map(str::to_string),
        _ => None,
    });
    Ok(plan
        .and_then(|p| serde_json::from_str::<serde_json::Value>(&p).ok())
        .and_then(|v| v[0]["Plan"]["Plan Rows"].as_f64())
        .map(|n| n as i64))
}

/// 行详情：取一整行的完整值（表格里的值会截断）
#[tauri::command]
pub fn fetch_row(state: State<'_, AppState>, result_id: String, index: usize) -> AppResult<Vec<Option<String>>> {
    Ok(state.results.get(&result_id)?.slice(index, 1, usize::MAX).pop().unwrap_or_default())
}

#[tauri::command]
pub fn fetch_rows(
    state: State<'_, AppState>,
    result_id: String,
    offset: usize,
    limit: usize,
) -> AppResult<Vec<Vec<Option<String>>>> {
    const MAX_CELL_CHARS: usize = 400;
    Ok(state
        .results
        .get(&result_id)?
        .slice(offset, limit.min(5000), MAX_CELL_CHARS))
}

#[tauri::command]
pub fn close_result(state: State<'_, AppState>, result_id: String) {
    state.results.remove(&result_id);
}

// ---------------- Redis ----------------

async fn redis_session(state: &AppState, conn_id: &str, db: Option<&str>) -> AppResult<Arc<Session>> {
    let (s, _) = state.session(conn_id, db, Purpose::Meta).await?;
    s.redis()?;
    Ok(s)
}

#[tauri::command]
pub async fn redis_overview(state: State<'_, AppState>, conn_id: String) -> AppResult<redis_kv::Overview> {
    let s = redis_session(&state, &conn_id, None).await?;
    redis_kv::overview(s.redis()?).await
}

#[tauri::command]
pub async fn redis_scan(
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
    cursor: String,
    pattern: String,
    count: u32,
    kind: Option<String>,
) -> AppResult<redis_kv::ScanPage> {
    let s = redis_session(&state, &conn_id, db.as_deref()).await?;
    redis_kv::scan(s.redis()?, &cursor, &pattern, count, kind.as_deref()).await
}

#[tauri::command]
pub async fn redis_read(
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
    key: String,
) -> AppResult<redis_kv::KeyDetail> {
    let s = redis_session(&state, &conn_id, db.as_deref()).await?;
    redis_kv::read(s.redis()?, &key).await
}

#[tauri::command]
pub async fn redis_command(
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
    line: String,
) -> AppResult<String> {
    let s = redis_session(&state, &conn_id, db.as_deref()).await?;
    redis_kv::command(s.redis()?, &line).await
}

/// 修改类操作合在一个命令里，前端按 op 区分
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum RedisEdit {
    #[serde(rename_all = "camelCase")]
    SetString { key: String, value: String, keep_ttl: bool },
    HashSet { key: String, field: String, value: String },
    HashDel { key: String, field: String },
    Delete { key: String },
    /// seconds 为 null 时移除过期时间
    SetTtl { key: String, seconds: Option<i64> },
}

#[tauri::command]
pub async fn redis_edit(
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
    edit: RedisEdit,
) -> AppResult<()> {
    let s = redis_session(&state, &conn_id, db.as_deref()).await?;
    let r = s.redis()?;
    match edit {
        RedisEdit::SetString { key, value, keep_ttl } => redis_kv::set_string(r, &key, &value, keep_ttl).await,
        RedisEdit::HashSet { key, field, value } => redis_kv::hash_set(r, &key, &field, &value).await,
        RedisEdit::HashDel { key, field } => redis_kv::hash_del(r, &key, &field).await,
        RedisEdit::Delete { key } => redis_kv::delete(r, &key).await,
        RedisEdit::SetTtl { key, seconds } => redis_kv::set_ttl(r, &key, seconds).await,
    }
}

/// 弹出系统保存对话框，把文本写到用户选的位置；用户取消时返回 None
#[tauri::command]
pub async fn save_text_file(app: tauri::AppHandle, file_name: String, content: String) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&file_name)
        .add_filter("SQL", &["sql"])
        .save_file(move |p| {
            let _ = tx.send(p);
        });
    let Some(picked) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| AppError::Io(e.to_string()))?;
    tokio::fs::write(&path, content).await?;
    Ok(Some(path.display().to_string()))
}

/// 记一条查询历史；连接已被删除时忽略
#[tauri::command]
pub async fn history_add(state: State<'_, AppState>, input: HistoryInput) -> AppResult<Option<HistoryEntry>> {
    let Ok(cfg) = state.configs.get(&input.conn_id) else {
        return Ok(None);
    };
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default();
    state.history.add(&cfg, input, at).map(Some)
}

#[tauri::command]
pub async fn history_list(state: State<'_, AppState>, query: HistoryQuery) -> AppResult<HistoryPage> {
    Ok(state.history.list(&query))
}

#[tauri::command]
pub async fn history_set_saved(state: State<'_, AppState>, id: String, saved: bool) -> AppResult<()> {
    state.history.set_saved(&id, saved)
}

#[tauri::command]
pub async fn history_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.history.delete(&id)
}

#[tauri::command]
pub async fn history_clear(state: State<'_, AppState>) -> AppResult<()> {
    state.history.clear()
}

fn dialect(s: &Session) -> AppResult<Dialect> {
    match s {
        Session::Pg(_) => Ok(Dialect::Pg),
        Session::My(m) => Ok(Dialect::My { backslash: m.backslash_escapes() }),
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

/// 表数据编辑要执行的 SQL（预览用，和提交时执行的完全一样）
#[tauri::command]
pub async fn edit_preview(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    edit: TableEdit,
) -> AppResult<Vec<Statement>> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Edit).await?;
    edit::build(&edit, dialect(&s)?)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ApplyResult {
    /// 每条语句命中的行数
    Ok { counts: Vec<u64> },
    /// 已整体回滚
    Failed(ApplyFailure),
}

/// 在一个事务里提交表数据编辑；任一条失败整体回滚
#[tauri::command]
pub async fn edit_apply(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    edit: TableEdit,
) -> AppResult<ApplyResult> {
    if state.configs.get(&conn_id)?.read_only {
        return Err(AppError::Invalid(Reason::ReadOnly));
    }
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Edit).await?;
    let stmts = edit::build(&edit, dialect(&s)?)?;
    let r = match &*s {
        Session::Pg(p) => edit::apply_pg(&p.client, &stmts).await,
        Session::My(m) => m.apply_edits(&stmts).await,
        Session::Redis(_) | Session::Mongo(_) => return Err(AppError::Invalid(Reason::WrongEngine)),
    };
    Ok(match r {
        Ok(counts) => ApplyResult::Ok { counts },
        Err(f) => ApplyResult::Failed(f),
    })
}

/// 表设计器：字段的完整定义和表选项；table 为 None 时是新建表
#[tauri::command]
pub async fn table_design(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: String,
    table: Option<String>,
) -> AppResult<crate::design::TableDesign> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(p) => pg_meta::table_design(&p.client, &schema, table.as_deref()).await,
        Session::My(m) => mysql::table_design(m, &schema, table.as_deref()).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

/// 执行表设计器生成的 DDL。PG 在一个事务里执行，任一条失败整体回滚；
/// MySQL 的 DDL 会隐式提交，逐条执行，失败时停在那一条（前面的已经生效）
#[tauri::command]
pub async fn ddl_apply(state: State<'_, AppState>, conn_id: String, database: Option<String>, statements: Vec<String>) -> AppResult<ApplyResult> {
    if state.configs.get(&conn_id)?.read_only {
        return Err(AppError::Invalid(Reason::ReadOnly));
    }
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Edit).await?;
    let stmts: Vec<String> = statements.iter().map(|x| x.trim().trim_end_matches(';').trim().to_string()).filter(|x| !x.is_empty()).collect();
    let r = match &*s {
        Session::Pg(p) => {
            let st: Vec<edit::Statement> = stmts.into_iter().map(|sql| edit::Statement { sql, one_row: false }).collect();
            edit::apply_pg(&p.client, &st).await.map(|counts| counts.iter().map(|_| 0).collect())
        }
        Session::My(m) => m.apply_ddl(&stmts).await.map(|()| vec![0; stmts.len()]),
        Session::Redis(_) | Session::Mongo(_) => return Err(AppError::Invalid(Reason::WrongEngine)),
    };
    Ok(match r {
        Ok(counts) => ApplyResult::Ok { counts },
        Err(f) => ApplyResult::Failed(f),
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReport {
    #[serde(flatten)]
    pub process: crate::mem::AppMemory,
    /// 缓存的查询结果（估算，算在主进程里）
    pub results: u64,
    pub result_sets: u32,
    /// 有活动会话的连接个数
    pub connections: u32,
}

/// 客户端内存占用：主进程加 WebView 进程，状态栏右下角显示
#[tauri::command]
pub async fn app_memory(state: State<'_, AppState>) -> AppResult<MemoryReport> {
    let process = tokio::task::spawn_blocking(crate::mem::read).await.map_err(|e| AppError::Io(e.to_string()))?;
    let (result_sets, results) = state.results.usage();
    let connections = {
        let sessions = state.sessions.lock();
        let mut ids: Vec<&str> = sessions.keys().filter_map(|k| k.split(SEP).next()).collect();
        ids.sort_unstable();
        ids.dedup();
        ids.len() as u32
    };
    Ok(MemoryReport { process, results, result_sets, connections })
}

// ---------------- 导出 ----------------

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportSource {
    /// 已在内存里的结果；range：只导出 [start, end) 行（选中的行）
    #[serde(rename_all = "camelCase")]
    Result { result_id: String, #[serde(default)] range: Option<(usize, usize)> },
    /// 整张表（按当前筛选和排序），边读边写
    #[serde(rename_all = "camelCase")]
    Table {
        conn_id: String,
        database: Option<String>,
        schema: String,
        table: String,
        #[serde(default)]
        filters: Vec<pg_meta::Filter>,
        #[serde(default)]
        sort_column: Option<String>,
        #[serde(default)]
        sort_desc: bool,
    },
}

fn table_sql(s: &Session, schema: &str, table: &str, filters: &[pg_meta::Filter], sort_column: Option<String>, sort_desc: bool, limit: Option<u32>) -> AppResult<String> {
    let req = pg_meta::BrowseRequest {
        schema: schema.to_string(),
        table: table.to_string(),
        filters: filters.to_vec(),
        sort_column,
        sort_desc,
        limit,
        offset: 0,
    };
    match s {
        Session::Pg(_) => Ok(pg_meta::browse_sql(&req)),
        Session::My(m) => Ok(mysql::browse_sql(&req, m.backslash_escapes())),
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

/// 整张表：边读边交给 on_row，返回列和行数
async fn stream_table(
    s: &Session,
    sql: &str,
    on_columns: impl FnOnce(Vec<crate::results::Column>) -> AppResult<()>,
    on_row: impl FnMut(&[Option<&str>]) -> AppResult<bool>,
) -> AppResult<u64> {
    match s {
        Session::Pg(p) => pg::stream_rows(p, sql, on_columns, on_row).await,
        Session::My(m) => mysql::stream_rows(m, sql, on_columns, on_row).await,
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview {
    pub columns: Vec<crate::results::Column>,
    /// 前 3 行按所选格式写出的样子；Excel 为 None（由前端描述）
    pub text: Option<String>,
    /// 估算每行写出的字节数，前端乘以行数估算文件大小
    pub bytes_per_row: f64,
    /// 结果来源时要导出的行数
    pub rows: Option<u64>,
}

/// 取样（最多 200 行）算预览和每行大小
fn preview_of(spec: &export::ExportSpec, cols: &[crate::results::Column], sample: &[crate::results::Row]) -> AppResult<(Option<String>, f64)> {
    use export::{Format, Out, make_sink, md_widths};
    let widths = (spec.format == Format::Md).then(|| md_widths(cols, sample.iter().map(|r| &r[..])));
    // Excel 没有文本形式，按 CSV 估算大小（压缩后大约四成）
    let (measure_spec, factor) = if spec.format == Format::Xlsx {
        (export::ExportSpec { format: Format::Csv, ..spec.clone() }, 0.4)
    } else {
        (spec.clone(), 1.0)
    };
    let mut m = make_sink(&measure_spec, cols, Out::Memory, widths.clone())?;
    let head = m.bytes();
    for r in sample {
        let refs: Vec<Option<&str>> = r.iter().map(|c| c.as_deref()).collect();
        m.row(&refs)?;
    }
    let per_row = if sample.is_empty() { 0.0 } else { (m.bytes() - head) as f64 / sample.len() as f64 * factor };
    drop(m);
    let text = if spec.format == Format::Xlsx {
        None
    } else {
        let mut p = make_sink(spec, cols, Out::Memory, widths)?;
        for r in sample.iter().take(3) {
            let refs: Vec<Option<&str>> = r.iter().map(|c| c.as_deref()).collect();
            p.row(&refs)?;
        }
        p.finish()?.text
    };
    Ok((text, per_row))
}

#[tauri::command]
pub async fn export_preview(state: State<'_, AppState>, source: ExportSource, spec: export::ExportSpec) -> AppResult<ExportPreview> {
    const SAMPLE: usize = 200;
    match source {
        ExportSource::Result { result_id, range } => {
            let rs = state.results.get(&result_id)?;
            let cols = rs.columns();
            let (start, end) = range.unwrap_or((0, rs.len()));
            let end = end.min(rs.len());
            let mut sample = Vec::new();
            rs.each(start, end, |r| {
                sample.push(r.clone());
                sample.len() < SAMPLE
            });
            let (text, bytes_per_row) = preview_of(&spec, &cols, &sample)?;
            Ok(ExportPreview { columns: cols, text, bytes_per_row, rows: Some(end.saturating_sub(start) as u64) })
        }
        ExportSource::Table { conn_id, database, schema, table, filters, sort_column, sort_desc } => {
            let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
            let sql = table_sql(&s, &schema, &table, &filters, sort_column, sort_desc, Some(SAMPLE as u32))?;
            let cols = Mutex::new(Vec::new());
            let sample = Mutex::new(Vec::<crate::results::Row>::new());
            stream_table(
                &s,
                &sql,
                |c| {
                    *cols.lock() = c;
                    Ok(())
                },
                |r| {
                    sample.lock().push(r.iter().map(|c| c.map(Box::<str>::from)).collect());
                    Ok(true)
                },
            )
            .await?;
            let cols = cols.into_inner();
            let (text, bytes_per_row) = preview_of(&spec, &cols, &sample.into_inner())?;
            Ok(ExportPreview { columns: cols, text, bytes_per_row, rows: None })
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum ExportEvent {
    Started { job_id: String },
    Progress { rows: u64, bytes: u64 },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub rows: u64,
    pub bytes: u64,
    pub cancelled: bool,
}

/// 写系统剪贴板。WebView 里异步拿到数据后再写剪贴板会被拒绝（要求在用户手势里同步调用），所以由后端写
fn set_clipboard(text: String) -> AppResult<()> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text))
        .map_err(|e| AppError::Io(e.to_string()))
}

#[tauri::command]
pub fn clipboard_write(text: String) -> AppResult<()> {
    set_clipboard(text)
}

/// 导出到文件（path），或复制到剪贴板（path 为 None）。取消或失败时删除写了一半的文件。
#[tauri::command]
pub async fn export_run(
    state: State<'_, AppState>,
    source: ExportSource,
    mut spec: export::ExportSpec,
    path: Option<String>,
    on_event: Channel<ExportEvent>,
) -> AppResult<ExportResult> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use export::{Format, Out, make_sink, md_widths};

    let job_id = uuid::Uuid::new_v4().to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    state.exports.lock().insert(job_id.clone(), cancel.clone());
    let _ = on_event.send(ExportEvent::Started { job_id: job_id.clone() });
    let out = || match &path {
        Some(p) => Out::File(std::path::PathBuf::from(p)),
        None => Out::Memory,
    };
    if path.is_none() && (spec.format == Format::Xlsx || matches!(source, ExportSource::Table { .. })) {
        state.exports.lock().remove(&job_id);
        return Err(AppError::Io("only in-memory results can be copied to the clipboard".into()));
    }

    let mut rows = 0u64;
    let mut last = Instant::now();
    let mut progress = |rows: u64, bytes: u64| {
        if last.elapsed().as_millis() >= 200 {
            last = Instant::now();
            let _ = on_event.send(ExportEvent::Progress { rows, bytes });
        }
    };

    let r: AppResult<export::Done> = async {
        match source {
            ExportSource::Result { result_id, range } => {
                let rs = state.results.get(&result_id)?;
                let cols = rs.columns();
                let (start, end) = range.unwrap_or((0, rs.len()));
                let widths = (spec.format == Format::Md).then(|| {
                    let mut v = Vec::new();
                    rs.each(start, end, |r| {
                        v.push(r.clone());
                        v.len() < 5000
                    });
                    md_widths(&cols, v.iter().map(|r| &r[..]))
                });
                let mut sink = make_sink(&spec, &cols, out(), widths)?;
                let mut err = None;
                rs.each(start, end, |r| {
                    if cancel.load(Ordering::Relaxed) {
                        return false;
                    }
                    let refs: Vec<Option<&str>> = r.iter().map(|c| c.as_deref()).collect();
                    if let Err(e) = sink.row(&refs) {
                        err = Some(e);
                        return false;
                    }
                    rows += 1;
                    progress(rows, sink.bytes());
                    true
                });
                if let Some(e) = err {
                    return Err(e);
                }
                sink.finish()
            }
            ExportSource::Table { conn_id, database, schema, table, filters, sort_column, sort_desc } => {
                let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Export).await?;
                if let Session::My(m) = &*s {
                    spec.backslash = m.backslash_escapes();
                }
                let sql = table_sql(&s, &schema, &table, &filters, sort_column, sort_desc, None)?;
                let sink: Mutex<Option<Box<dyn export::Sink>>> = Mutex::new(None);
                let n = Mutex::new(0u64);
                stream_table(
                    &s,
                    &sql,
                    |cols| {
                        *sink.lock() = Some(make_sink(&spec, &cols, out(), None)?);
                        Ok(())
                    },
                    |r| {
                        if cancel.load(Ordering::Relaxed) {
                            return Ok(false);
                        }
                        let mut g = sink.lock();
                        let k = g.as_mut().expect("columns arrive first");
                        k.row(r)?;
                        let mut n = n.lock();
                        *n += 1;
                        progress(*n, k.bytes());
                        Ok(true)
                    },
                )
                .await?;
                rows = n.into_inner();
                match sink.into_inner() {
                    Some(k) => k.finish(),
                    None => Err(AppError::Io("no columns".into())),
                }
            }
        }
    }
    .await;

    state.exports.lock().remove(&job_id);
    let cancelled = cancel.load(Ordering::Relaxed);
    match r {
        Ok(done) if !cancelled => {
            if let Some(text) = done.text {
                set_clipboard(text)?;
            }
            Ok(ExportResult { rows, bytes: done.bytes, cancelled: false })
        }
        other => {
            if let Some(p) = &path {
                let _ = std::fs::remove_file(p);
            }
            match other {
                Err(e) if !cancelled => Err(e),
                _ => Ok(ExportResult { rows, bytes: 0, cancelled: true }),
            }
        }
    }
}

#[tauri::command]
pub fn export_cancel(state: State<'_, AppState>, job_id: String) {
    if let Some(f) = state.exports.lock().get(&job_id) {
        f.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// 弹出保存对话框（默认在「下载」文件夹），返回选中的路径；取消时为 None
#[tauri::command]
pub async fn export_pick_path(app: tauri::AppHandle, file_name: String, ext: String) -> AppResult<Option<String>> {
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut d = app.dialog().file().set_file_name(&file_name).add_filter(ext.to_uppercase(), &[ext.as_str()]);
    if let Ok(dir) = app.path().download_dir() {
        d = d.set_directory(dir);
    }
    d.save_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(picked) = rx.await.ok().flatten() else { return Ok(None) };
    Ok(Some(picked.into_path().map_err(|e| AppError::Io(e.to_string()))?.display().to_string()))
}

/// 在访达 / 资源管理器里显示文件
#[tauri::command]
pub fn reveal_path(path: String) -> AppResult<()> {
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg("-R").arg(&path).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("explorer").arg(format!("/select,{path}")).spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let r = std::process::Command::new("xdg-open")
        .arg(std::path::Path::new(&path).parent().unwrap_or(std::path::Path::new("/")))
        .spawn();
    r.map(|_| ()).map_err(|e| AppError::Io(e.to_string()))
}

// ---------------- MongoDB ----------------
// 一个连接只有一个 Client（驱动内部是连接池），所以都用元数据会话，库名作为参数传给每个命令。

async fn mongo_session(state: &AppState, conn_id: &str) -> AppResult<Arc<Session>> {
    let (s, _) = state.session(conn_id, None, Purpose::Meta).await?;
    s.mongo()?;
    Ok(s)
}

#[tauri::command]
pub async fn mongo_overview(state: State<'_, AppState>, conn_id: String) -> AppResult<mongo::Topology> {
    let s = mongo_session(&state, &conn_id).await?;
    Ok(s.mongo()?.topology.clone())
}

#[tauri::command]
pub async fn mongo_databases(state: State<'_, AppState>, conn_id: String) -> AppResult<Vec<mongo::DbInfo>> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::databases(s.mongo()?).await
}

#[tauri::command]
pub async fn mongo_collections(state: State<'_, AppState>, conn_id: String, database: String) -> AppResult<Vec<mongo::CollInfo>> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::collections(s.mongo()?, &database).await
}

#[tauri::command]
pub async fn mongo_stats(state: State<'_, AppState>, conn_id: String, database: String, collection: String) -> AppResult<mongo::CollStats> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::stats(s.mongo()?, &database, &collection).await
}

#[tauri::command]
pub async fn mongo_find(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    collection: String,
    request: mongo::FindRequest,
) -> AppResult<mongo::FindResult> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::find(s.mongo()?, &database, &collection, request).await
}

#[tauri::command]
pub async fn mongo_update(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    collection: String,
    id: serde_json::Value,
    update: serde_json::Value,
) -> AppResult<mongo::UpdateOutcome> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::update_one(s.mongo()?, &database, &collection, id, update).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_aggregate(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    collection: String,
    stages: Vec<mongo::AggStage>,
    selected: usize,
    sample: u32,
    limit: u32,
) -> AppResult<mongo::AggPreview> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::aggregate(s.mongo()?, &database, &collection, stages, selected, sample, limit).await
}

#[tauri::command]
pub async fn mongo_indexes(state: State<'_, AppState>, conn_id: String, database: String, collection: String) -> AppResult<Vec<mongo::IndexInfo>> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::indexes(s.mongo()?, &database, &collection).await
}

#[tauri::command]
pub async fn mongo_schema(state: State<'_, AppState>, conn_id: String, database: String, collection: String, sample: u32) -> AppResult<mongo::SchemaResult> {
    let s = mongo_session(&state, &conn_id).await?;
    mongo::schema(s.mongo()?, &database, &collection, sample).await
}
