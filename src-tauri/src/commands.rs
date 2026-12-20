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
use crate::{export, mongo, mysql, onepass, pg_meta, redis_kv, secret};
use onepass::UnlinkMode;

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

    pub(crate) fn pg(&self) -> AppResult<&pg::Session> {
        match self {
            Session::Pg(s) => Ok(s),
            _ => Err(AppError::Invalid(Reason::WrongEngine)),
        }
    }

    pub(crate) fn mongo(&self) -> AppResult<&mongo::Session> {
        match self {
            Session::Mongo(s) => Ok(s),
            _ => Err(AppError::Invalid(Reason::WrongEngine)),
        }
    }

    pub(crate) fn redis(&self) -> AppResult<&redis_kv::Session> {
        match self {
            Session::Redis(s) => Ok(s),
            _ => Err(AppError::Invalid(Reason::WrongEngine)),
        }
    }
}

struct SessionEntry<S = Session> {
    session: Arc<S>,
    /// 上次取用的时间；闲置超过 IDLE_CHECK 再用时先探活
    used: Instant,
}

#[derive(Default)]
struct ConnectionLifecycle {
    // 每次断开或保存后换一把锁。旧请求即使返回，也不能再登记会话或写入凭据。
    open_lock: Arc<tokio::sync::Mutex<()>>,
    credentials: Option<onepass::Cached>,
}

/// 会话闲置这么久之后再用，先 ping 一下确认连接还在
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// 探活最多等这么久（不超过连接超时）
const PING_TIMEOUT: Duration = Duration::from_secs(5);
/// 会话闲置这么久就关掉（每个连接留最近用过的一条），下次用到时再连
const IDLE_CLOSE: Duration = Duration::from_secs(10 * 60);

/// 挑出闲置太久的会话移出表，返回给调用方在锁外释放。
/// 每个连接最近用过的那条不动：连接仍算已连接，侧边栏状态不变。busy 的（在执行、被标签占着）也不动
fn reap_idle<S>(sessions: &mut HashMap<String, SessionEntry<S>>, busy: impl Fn(&str) -> bool, now: Instant) -> Vec<Arc<S>> {
    let conn_of = |k: &str| k.split(SEP).next().unwrap_or_default().to_string();
    let mut newest: HashMap<String, (Instant, &str)> = HashMap::new();
    for (k, e) in sessions.iter() {
        let slot = newest.entry(conn_of(k)).or_insert((e.used, k));
        if e.used > slot.0 {
            *slot = (e.used, k);
        }
    }
    let keep: HashSet<String> = newest.into_values().map(|(_, k)| k.to_string()).collect();
    let stale: Vec<String> = sessions
        .iter()
        .filter(|(k, e)| !keep.contains(*k) && now.saturating_duration_since(e.used) >= IDLE_CLOSE && !busy(k))
        .map(|(k, _)| k.clone())
        .collect();
    stale.into_iter().filter_map(|k| sessions.remove(&k)).map(|e| e.session).collect()
}

pub struct AppState {
    pub configs: ConfigStore,
    /// 会话按 连接 / 数据库 / 用途 区分，见 session_key
    sessions: Mutex<HashMap<String, SessionEntry>>,
    /// 查询准入、执行收尾和标签关闭使用同一把锁。需要同时读写会话缓存时，先锁 queries，再锁 sessions。
    queries: Mutex<QueryState<Session>>,
    pub results: ResultStore,
    pub history: HistoryStore,
    /// AI（MCP）访问规则
    pub ai: crate::ai::AiStore,
    /// 正在进行的导出：任务 id → 取消标记
    pub exports: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// 配置和会话登记共用这把锁；只做内存和配置文件的短操作，不在里面等钥匙串、CLI 或数据库。
    connections: Mutex<HashMap<String, ConnectionLifecycle>>,
    /// 每个连接一把钥匙串锁，读、写、删钥匙串时持有，和 connections 不同，不会随断开或保存更换。
    /// 先拿这把再拿 connections，反过来会死锁。
    keychain: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// 会话用途：查询（编辑器、表数据浏览）与元数据（对象树、表结构）分开，
/// 这样长查询执行时侧边栏和表结构仍然能打开。
#[derive(Clone, Copy)]
pub(crate) enum Purpose {
    Query,
    Meta,
    /// 表数据编辑的事务单独一条连接，别的标签的查询不会混进事务里
    Edit,
    /// 导出整张表：边读边写，可能读很久，不占用查询会话
    Export,
    /// AI 经 MCP 访问：单独的会话，总是只读，最多读 AI_MAX_ROWS 行
    Ai,
}

pub const AI_MAX_ROWS: u32 = 1000;

const SEP: char = '\u{1f}';

fn session_key(id: &str, db: &str, purpose: Purpose) -> String {
    let p = match purpose {
        Purpose::Query => "q",
        Purpose::Meta => "m",
        Purpose::Edit => "e",
        Purpose::Export => "x",
        Purpose::Ai => "a",
    };
    format!("{id}{SEP}{db}{SEP}{p}")
}

impl AppState {
    pub fn new(configs: ConfigStore, history: HistoryStore, ai: crate::ai::AiStore) -> Self {
        Self {
            configs,
            sessions: Mutex::default(),
            queries: Mutex::default(),
            results: ResultStore::default(),
            history,
            ai,
            exports: Mutex::default(),
            connections: Mutex::default(),
            keychain: Mutex::default(),
        }
    }

    /// 还没断开的会话和它的闲置时长；顺便把取用时间更新为现在
    fn live_entry(&self, key: &str, max_idle: Option<Duration>) -> Option<(Arc<Session>, Duration)> {
        let mut sessions = self.sessions.lock();
        match sessions.get_mut(key) {
            Some(e) if !e.session.is_closed() => {
                let idle = e.used.elapsed();
                if max_idle.is_some_and(|max| idle >= max) {
                    return None;
                }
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

    /// 关掉闲置太久的会话（后台每分钟调一次）。会话在锁外释放：断开连接可能要等网络
    pub fn reap_idle_sessions(&self) {
        let reaped = {
            let queries = self.queries.lock();
            let mut sessions = self.sessions.lock();
            reap_idle(&mut sessions, |k| queries.running.contains_key(k) || queries.leases.contains_key(k), Instant::now())
        };
        drop(reaped);
    }

    fn evict(&self, key: &str, s: &Arc<Session>) {
        evict_session(&mut self.sessions.lock(), key, s);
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

    fn clear_sessions(&self, id: &str) {
        let prefix = format!("{id}{SEP}");
        // 标签的占用也放掉，不然它攥着旧连接：服务端的事务和锁要等那个标签再运行或关掉才释放。
        // 和连接被换掉时一样记下「事务已丢失」，那个标签下次运行时照样提示
        let mut queries = self.queries.lock();
        let leased: Vec<String> = queries.leases.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        for key in leased {
            if let Some(lease) = queries.leases.remove(&key) {
                queries.tx_lost.insert((lease.owner, key));
            }
        }
        self.sessions.lock().retain(|k, _| !k.starts_with(&prefix));
    }

    /// 这个连接的钥匙串锁。钥匙串可能弹授权框，等待期间只挡住同一连接的钥匙串操作。
    async fn keychain_lock(&self, id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self.keychain.lock().entry(id.to_string()).or_default().clone();
        lock.lock_owned().await
    }

    fn connection_for_open<'a>(
        connections: &'a mut HashMap<String, ConnectionLifecycle>,
        id: &str,
        open_lock: &Arc<tokio::sync::Mutex<()>>,
    ) -> AppResult<&'a mut ConnectionLifecycle> {
        connections
            .get_mut(id)
            .filter(|entry| Arc::ptr_eq(&entry.open_lock, open_lock))
            .ok_or(AppError::Invalid(Reason::ConnectionChanged))
    }

    /// db 为 None 或等于配置里的默认库时用默认库
    fn resolve_db(cfg: &ConnectionConfig, db: Option<&str>) -> String {
        match db {
            Some(d) if !d.is_empty() && d != cfg.database => d.to_string(),
            _ => String::new(),
        }
    }

    /// 建立一条新会话。db 非空时连到这个库而不是配置里的默认库。
    /// 1Password 连接从条目取主机、账号和密码；用的是缓存而认证失败时，重新从 1Password 取一次再试
    async fn open(
        &self,
        cfg: &ConnectionConfig,
        db: &str,
        password: Option<&str>,
        mut cached: Option<onepass::Cached>,
        open_lock: &Arc<tokio::sync::Mutex<()>>,
    ) -> AppResult<(Session, Option<(ConnectionConfig, onepass::Cached)>)> {
        if cfg.op.is_none() || password.is_some() {
            let mut target = cfg.clone();
            if !db.is_empty() {
                target.database = db.to_string();
            }
            match Session::connect(&target, password).await {
                Err(e) if cfg.op.is_some() && onepass::is_auth_error(&e) => cached = None,
                result => return result.map(|session| (session, None)),
            }
        }
        let source = cfg.op.as_ref().expect("1Password connection");
        let mut cached = cached.filter(|entry| entry.usable_for(source));
        loop {
            let from_cache = cached.is_some();
            let credentials = match cached.take() {
                Some(credentials) => credentials,
                None => onepass::creds(source).await?,
            };
            Self::connection_for_open(&mut self.connections.lock(), &cfg.id, open_lock)?;
            let mut target = cfg.clone();
            onepass::apply(&mut target, &credentials.creds)?;
            let mut c = target.clone();
            if !db.is_empty() {
                c.database = db.to_string();
            }
            match Session::connect(&c, credentials.creds.password.as_deref()).await {
                Err(e) if from_cache && onepass::is_auth_error(&e) => continue,
                Err(e) => return Err(e),
                Ok(s) => return Ok((s, Some((target, credentials)))),
            }
        }
    }

    /// 改连接配置（分组等）时持有连接表的锁，和打开、保存、删除连接互斥
    pub(crate) fn config_change<R>(&self, f: impl FnOnce() -> R) -> R {
        let _changes = self.connections.lock();
        f()
    }

    pub(crate) async fn session(&self, id: &str, db: Option<&str>, purpose: Purpose) -> AppResult<(Arc<Session>, String)> {
        let open_lock = {
            let mut connections = self.connections.lock();
            let cfg = self.configs.get(id)?;
            if cfg.op.as_ref().is_some_and(|source| self.configs.vault_unlink_pending(source)) {
                return Err(AppError::Invalid(Reason::VaultUnlinkPending));
            }
            let key = session_key(id, &Self::resolve_db(&cfg, db), purpose);
            let max_idle = (!self.queries.lock().running.contains_key(&key)).then_some(IDLE_CHECK);
            if let Some((s, _)) = self.live_entry(&key, max_idle) {
                return Ok((s, key));
            }
            connections.entry(id.to_string()).or_default().open_lock.clone()
        };
        let _opening = open_lock.lock().await;
        let (cfg, db, key, live) = {
            let mut connections = self.connections.lock();
            Self::connection_for_open(&mut connections, id, &open_lock)?;
            let mut cfg = self.configs.get(id)?;
            if matches!(purpose, Purpose::Ai) {
                // AI 的会话不管连接怎么设都只读；会话按用途区分，不会和界面的会话混用
                cfg.read_only = true;
                cfg.max_rows = cfg.max_rows.min(AI_MAX_ROWS);
            }
            let db = Self::resolve_db(&cfg, db);
            let key = session_key(id, &db, purpose);
            let live = self.live_entry(&key, None);
            (cfg, db, key, live)
        };
        if let Some((s, idle)) = live {
            // 正在执行查询的会话不探活：MySQL 的 ping 要等查询结束，而且它正在用说明连接是好的
            let limit = PING_TIMEOUT.min(Duration::from_secs(u64::from(s.connect_timeout().max(1))));
            let running = self.queries.lock().running.contains_key(&key);
            let alive = idle < IDLE_CHECK || running || matches!(tokio::time::timeout(limit, s.ping()).await, Ok(Ok(())));
            let mut connections = self.connections.lock();
            Self::connection_for_open(&mut connections, id, &open_lock)?;
            if alive {
                return Ok((s, key));
            }
            self.evict(&key, &s);
        }
        let password = {
            // 保存、删除、取消关联改钥匙串时也拿这把锁，拿到后再确认连接没变，读到的就是当前配置对应的密码
            let _keychain = self.keychain_lock(id).await;
            Self::connection_for_open(&mut self.connections.lock(), id, &open_lock)?;
            match &cfg.op {
                None => secret::get_password(id)?,
                Some(source) if source.persist => secret::get_password(id).ok().flatten(),
                Some(_) => None,
            }
        };
        let cached = Self::connection_for_open(&mut self.connections.lock(), id, &open_lock)?.credentials.take();
        let (session, verified) = self.open(&cfg, &db, password.as_deref(), cached, &open_lock).await?;
        let s = Arc::new(session);
        let Some((target, credentials)) = verified else {
            Self::connection_for_open(&mut self.connections.lock(), id, &open_lock)?;
            self.sessions.lock().insert(key.clone(), SessionEntry { session: s.clone(), used: Instant::now() });
            return Ok((s, key));
        };
        let persist = cfg.op.as_ref().is_some_and(|source| source.persist);
        let moved = cfg.target() != target.target();
        // 持有钥匙串锁期间，保存、删除、取消关联都改不了这个连接，钥匙串的几步不会和它们交错
        let _keychain = self.keychain_lock(id).await;
        Self::connection_for_open(&mut self.connections.lock(), id, &open_lock)?;
        if moved && persist {
            // 先移除旧密码，再更新目标。中途出错时也不会把旧密码用于新目标。
            secret::delete_password(id)?;
        }
        let password = credentials.creds.password.clone();
        {
            let mut connections = self.connections.lock();
            let connection = Self::connection_for_open(&mut connections, id, &open_lock)?;
            if moved {
                self.configs.sync_endpoint(&target)?;
                self.clear_sessions(id);
            }
            connection.credentials = Some(credentials);
            self.sessions.lock().insert(key.clone(), SessionEntry { session: s.clone(), used: Instant::now() });
        }
        // 目标已经更新，再写入新密码
        if persist {
            let _ = match &password {
                Some(password) => secret::set_password(id, password),
                None => secret::delete_password(id),
            };
        }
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
    let _changes = state.connections.lock();
    state.configs.add_group(&name)?;
    Ok(state.configs.groups())
}

#[tauri::command]
pub fn remove_group(state: State<'_, AppState>, name: String) -> AppResult<Vec<String>> {
    let _changes = state.connections.lock();
    state.configs.remove_group(&name)?;
    Ok(state.configs.groups())
}

#[tauri::command]
pub fn rename_group(state: State<'_, AppState>, from: String, to: String) -> AppResult<Vec<String>> {
    let _changes = state.connections.lock();
    state.configs.rename_group(&from, &to)?;
    Ok(state.configs.groups())
}

#[tauri::command]
pub fn move_connection(
    state: State<'_, AppState>,
    id: String,
    group: String,
) -> AppResult<Vec<String>> {
    let _changes = state.connections.lock();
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
    let mut cfg = input.config.clone();
    // 1Password 连接：总是取条目的最新内容来测试
    let password = match &cfg.op {
        Some(source) => {
            let credentials = onepass::creds(source).await?;
            onepass::apply(&mut cfg, &credentials.creds)?;
            credentials.creds.password
        }
        None => resolve_password(&input)?,
    };
    cfg.validate()?;
    let t = Instant::now();
    let s = Session::connect(&cfg, password.as_deref()).await?;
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
    if cfg.op.is_some() {
        cfg.params = onepass::safe_params(cfg.engine, &cfg.params);
    }
    let _keychain = state.keychain_lock(&cfg.id).await;
    let prev = state.configs.get(&cfg.id).ok();
    // 只有条目和目标都没变时，才能保留钥匙串里的副本。
    let keep_copy = prev.as_ref().is_some_and(|prev| {
        matches!((&prev.op, &cfg.op), (Some(a), Some(b)) if a.persist && b.persist && a.same_item(b))
            && prev.target() == cfg.target()
    });
    // 密码或配置写入只完成一部分时，也让旧会话失效。
    state.forget(&cfg.id);
    match &input.password {
        // 1Password 连接：选了本机保存且条目没换时保留钥匙串里的密码，其余情况删掉
        // （包括从手动连接改过来的：原来存的密码不再用）。保存的副本在下次连接时从 1Password 取来写入
        _ if keep_copy => {}
        _ if cfg.op.is_some() => secret::delete_password(&cfg.id)?,
        Some(p) if p.is_empty() => secret::delete_password(&cfg.id)?,
        Some(p) => secret::set_password(&cfg.id, p)?,
        None if prev.as_ref().is_some_and(|c| c.op.is_some()) => secret::delete_password(&cfg.id)?,
        None => {}
    }
    // 再换一次连接状态：等钥匙串期间开始的建连读的是旧配置
    let mut connections = state.connections.lock();
    connections.remove(&cfg.id);
    state.clear_sessions(&cfg.id);
    state.configs.upsert(cfg.clone())?;
    Ok(cfg)
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.remove_connection(&id).await
}

impl AppState {
    /// AI 用的只读会话
    pub async fn ai_session(&self, id: &str, db: Option<&str>) -> AppResult<Arc<Session>> {
        // MongoDB 一个 Client 管所有库（库名作为参数传给每个命令）：不按库另建 Client，
        // 每个 Client 自带连接池和监控任务，按库建会一直攒到断开
        let db = if self.configs.get(id)?.engine == Engine::Mongo { None } else { db };
        Ok(self.session(id, db, Purpose::Ai).await?.0)
    }

    /// 断开会话并换掉连接状态：进行中的建连回来后不能再登记会话或写入凭据
    fn forget(&self, id: &str) {
        self.connections.lock().remove(id);
        self.clear_sessions(id);
    }

    /// 删除连接：断开会话，删掉配置、内存里的 1Password 内容和钥匙串里的密码
    async fn remove_connection(&self, id: &str) -> AppResult<()> {
        let _keychain = self.keychain_lock(id).await;
        self.forget(id);
        // 先删密码：删不掉时配置还在，用户可以再删一次
        secret::delete_password(id)?;
        let mut connections = self.connections.lock();
        connections.remove(id);
        self.clear_sessions(id);
        self.configs.remove(id)?;
        let _ = self.ai.remove_connection(id);
        secret::forget(id);
        // 钥匙串锁这一项也不再需要（持有的 guard 仍然有效，id 不会再用）
        self.keychain.lock().remove(id);
        Ok(())
    }
}

// ---------------- 1Password ----------------

#[tauri::command]
pub async fn op_accounts() -> AppResult<Vec<onepass::OpAccount>> {
    onepass::accounts().await
}

#[tauri::command]
pub async fn op_items(account: String) -> AppResult<Vec<onepass::OpItemSummary>> {
    onepass::items(&account).await
}

#[tauri::command]
pub async fn op_item_engines(account: String) -> AppResult<std::collections::HashMap<String, crate::config::Engine>> {
    onepass::item_engines(&account).await
}

// ---------------- 1Password：关联整个保险库 ----------------

/// 同步时跳过的条目
#[derive(Debug, Serialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum SkipReason {
    /// 认不出数据库类型（1Password 里没有 Redis / MongoDB 类型，又没有其他线索）
    UnknownEngine,
    /// 条目缺必填项，比如没有主机或用户名
    Invalid { detail: Reason },
    /// 读取条目失败
    Failed { error: AppError },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub title: String,
    #[serde(flatten)]
    pub reason: SkipReason,
}

#[derive(Debug, Serialize)]
pub struct AddedConn {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSync {
    pub account: String,
    pub vault: String,
    pub vault_name: String,
    /// 新加入的连接
    pub added: Vec<AddedConn>,
    /// 条目没了而移除的连接名
    pub removed: Vec<String>,
    pub skipped: Vec<Skipped>,
    /// 保险库已经不存在或没有访问权限：它的连接都已移除
    pub lost_access: bool,
    /// 读取保险库失败（没有改动任何连接）
    pub error: Option<AppError>,
}

/// 由条目生成连接配置；认不出类型或缺必填项时返回跳过原因
fn config_from_item(p: onepass::OpPreview, v: &onepass::LinkedVault) -> Result<ConnectionConfig, SkipReason> {
    let engine = p.engine.ok_or(SkipReason::UnknownEngine)?;
    let env = p.env;
    let cfg = ConnectionConfig {
        id: uuid::Uuid::new_v4().to_string(),
        engine,
        name: p.source.title.clone(),
        group: v.group.clone(),
        env,
        host: p.host,
        port: p.port.unwrap_or_else(|| engine.default_port()),
        user: p.user,
        database: p.database,
        ssl_mode: p.ssl_mode.unwrap_or(onepass::default_ssl(engine)),
        connect_timeout: 10,
        query_timeout: 30,
        max_rows: 1000,
        // 生产环境和认不出环境的远程库默认只读
        read_only: p.read_only,
        params: p.params,
        srv: p.srv,
        confirm_writes: None,
        op: Some(onepass::OpRef { persist: v.persist, linked_vault: true, ..p.source }),
    };
    match cfg.validate() {
        Ok(()) => Ok(cfg),
        Err(AppError::Invalid(detail)) => Err(SkipReason::Invalid { detail }),
        Err(error) => Err(SkipReason::Failed { error }),
    }
}

/// 同步排队进行：启动时的自动同步和手动同步撞在一起时，不会把同一个条目加两次
static VAULT_SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl AppState {
    /// 同步一个关联的保险库：新条目加成连接，条目没了的移除，改了名的跟着改
    async fn sync_vault(&self, v: &onepass::LinkedVault) -> AppResult<VaultSync> {
        let _turn = VAULT_SYNC.lock().await;
        let mut out = VaultSync {
            account: v.account.clone(),
            vault: v.vault.clone(),
            vault_name: v.vault_name.clone(),
            added: vec![],
            removed: vec![],
            skipped: vec![],
            lost_access: false,
            error: None,
        };
        // 排队期间可能已经取消关联了
        let Some(v) = self.configs.linked_vaults().into_iter()
            .find(|x| x.account == v.account && x.vault == v.vault && x.pending_unlink.is_none())
        else {
            return Ok(out);
        };
        let items = match onepass::vault_items(&v.account, &v.vault).await {
            Ok(list) => list,
            // 被移出共享保险库或保险库删了：当作里面没有条目，连接全部移除
            Err(e) if onepass::is_vault_gone(&e) => {
                out.lost_access = true;
                vec![]
            }
            // 没装 op、1Password 没授权等：这次不动任何连接
            Err(e) => {
                out.error = Some(e);
                return Ok(out);
            }
        };
        let in_vault = |o: &onepass::OpRef| o.account == v.account && o.vault == v.vault;
        let mut gone = vec![];
        {
            let _changes = self.connections.lock();
            for mut c in self.configs.list() {
                let Some(o) = c.op.as_mut().filter(|o| o.linked_vault && in_vault(o)) else { continue };
                match items.iter().find(|i| i.id == o.item) {
                    None => gone.push(c),
                    Some(i) if i.title != o.title || i.vault_name != o.vault_name => {
                        if c.name == o.title {
                            c.name.clone_from(&i.title);
                        }
                        o.title.clone_from(&i.title);
                        o.vault_name.clone_from(&i.vault_name);
                        self.configs.upsert(c)?;
                    }
                    Some(_) => {}
                }
            }
        }
        // 删除要等钥匙串，放在全局锁外面
        for c in gone {
            self.remove_connection(&c.id).await?;
            out.removed.push(c.name);
        }
        let has_item = |id: &str| self.configs.list().iter().any(|c| {
            c.op.as_ref().is_some_and(|o| in_vault(o) && o.item == id)
        });
        for item in &items {
            // 已经有连接对应这个条目（包括用户单独关联的）就不再加
            if has_item(&item.id) {
                continue;
            }
            let cfg = match onepass::preview(&v.account, &v.vault, &item.id).await {
                Ok(p) => config_from_item(p, &v),
                Err(error) => Err(SkipReason::Failed { error }),
            };
            match cfg {
                Ok(cfg) => {
                    let _changes = self.connections.lock();
                    if has_item(&item.id) {
                        continue;
                    }
                    out.added.push(AddedConn { id: cfg.id.clone(), name: cfg.name.clone() });
                    self.configs.upsert(cfg)?;
                }
                Err(reason) => out.skipped.push(Skipped { title: item.title.clone(), reason }),
            }
        }
        Ok(out)
    }
}

#[tauri::command]
pub fn op_linked_vaults(state: State<'_, AppState>) -> Vec<onepass::LinkedVault> {
    state.configs.linked_vaults()
}

/// 关联整个保险库并立即同步一次；已经关联过的更新设置后同步
#[tauri::command]
pub async fn op_link_vault(state: State<'_, AppState>, vault: onepass::LinkedVault) -> AppResult<VaultSync> {
    let mut vault = vault;
    if vault.group.trim().is_empty() {
        vault.group.clone_from(&vault.vault_name);
    }
    {
        let _turn = VAULT_SYNC.lock().await;
        let _changes = state.connections.lock();
        let linked = state.configs.linked_vaults();
        let previous = linked.iter().find(|v| v.account == vault.account && v.vault == vault.vault);
        if previous.is_some_and(|v| v.pending_unlink.is_some()) {
            return Err(AppError::Invalid(Reason::VaultUnlinkPending));
        }
        vault.pending_unlink = None;
        vault.created_group = previous.is_some_and(|v| v.group == vault.group && v.created_group)
            || !state.configs.groups().contains(&vault.group);
        state.configs.link_vault(vault.clone())?;
    }
    state.sync_vault(&vault).await
}

#[tauri::command]
pub async fn op_unlink_vault(state: State<'_, AppState>, account: String, vault: String, mode: UnlinkMode) -> AppResult<()> {
    // 和同步排同一个队：同步等 1Password 返回时取消关联的话，同步回来会把连接又加回去
    let _turn = VAULT_SYNC.lock().await;
    let linked = |c: &ConnectionConfig| c.op.as_ref().is_some_and(|o| o.linked_vault && o.account == account && o.vault == vault);
    // 只有关联时新建的分组才可能删，用户原有的同名分组不动
    let (group, affected) = {
        let mut connections = state.connections.lock();
        let group = state.configs.linked_vaults().into_iter().find(|v| v.account == account && v.vault == vault && v.created_group).map(|v| v.group);
        // 先标记进行中：之后这些连接都连不上，中途失败可以重试
        state.configs.begin_unlink_vault(&account, &vault, mode)?;
        let affected: Vec<String> = state.configs.list().into_iter().filter(|c| linked(c)).map(|c| c.id).collect();
        for id in &affected {
            connections.remove(id);
            state.clear_sessions(id);
        }
        (group, affected)
    };
    // 钥匙串操作不占全局锁，每个连接只拿自己的钥匙串锁
    for id in affected {
        match mode {
            UnlinkMode::Delete => state.remove_connection(&id).await?,
            UnlinkMode::LinkItems => {
                let _changes = state.connections.lock();
                let Some(mut c) = state.configs.get(&id).ok().filter(|c| linked(c)) else { continue };
                if let Some(source) = c.op.as_mut() {
                    source.linked_vault = false;
                }
                state.configs.upsert(c)?;
            }
            UnlinkMode::Detach => {
                // 配置里本来就存着最近一次从 1Password 取到的主机等信息，直接留用
                // 先删掉钥匙串里的密码，成了才改配置：
                // 钥匙串删不掉时连接还保持关联状态，重试取消关联时还会处理它，普通连接也读不到旧密码
                let _keychain = state.keychain_lock(&id).await;
                secret::delete_password(&id)?;
                let mut connections = state.connections.lock();
                let Some(mut c) = state.configs.get(&id).ok().filter(|c| linked(c)) else { continue };
                connections.remove(&id);
                state.clear_sessions(&id);
                c.op = None;
                state.configs.upsert(c)?;
            }
        }
    }
    let _changes = state.connections.lock();
    state.configs.unlink_vault(&account, &vault)?;
    // 关联时新建的分组空了（连接删了或被挪去别的分组）就一并删掉；里面还有连接则保留
    if let Some(g) = group.filter(|g| !g.is_empty())
        && !state.configs.list().iter().any(|c| c.group == g)
    {
        let _ = state.configs.remove_group(&g);
    }
    Ok(())
}

/// 同步一个关联的保险库（分组上的同步按钮）
#[tauri::command]
pub async fn op_sync_vault(state: State<'_, AppState>, account: String, vault: String) -> AppResult<VaultSync> {
    let v = state
        .configs
        .linked_vaults()
        .into_iter()
        .find(|v| v.account == account && v.vault == vault)
        .ok_or_else(|| AppError::UnknownConnection(vault.clone()))?;
    state.sync_vault(&v).await
}

#[tauri::command]
pub async fn op_status() -> onepass::OpStatus {
    onepass::status().await
}

/// 同步所有关联的保险库（手动点同步，或设置里打开了启动时同步）
#[tauri::command]
pub async fn op_sync_vaults(state: State<'_, AppState>) -> AppResult<Vec<VaultSync>> {
    let mut out = vec![];
    for v in state.configs.linked_vaults().into_iter().filter(|v| v.pending_unlink.is_none()) {
        out.push(state.sync_vault(&v).await?);
    }
    Ok(out)
}

#[tauri::command]
pub async fn op_preview(account: String, vault: String, item: String) -> AppResult<onepass::OpPreview> {
    onepass::preview(&account, &vault, &item).await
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
    let mut connections = state.connections.lock();
    connections.remove(&id);
    state.clear_sessions(&id);
}

/// 从等待建连到执行结束都登记标签，关闭标签时也能识别尚未开始的查询。
struct QueryRun<'a> {
    state: &'a AppState,
    owner: Option<&'a str>,
    epoch: u64,
    key: Option<String>,
}

impl<'a> QueryRun<'a> {
    fn start(state: &'a AppState, owner: Option<&'a str>) -> AppResult<Self> {
        let mut queries = state.queries.lock();
        if let Some(owner) = owner {
            if queries.owners.closed.contains(owner) {
                return Err(AppError::Invalid(Reason::TransactionLost));
            }
            *queries.owners.running.entry(owner.to_string()).or_default() += 1;
        }
        Ok(Self { state, owner, epoch: queries.owners.epoch, key: None })
    }

    fn admit(&mut self, key: &str, session: &Arc<Session>, tag: Option<&str>, continuing: bool) -> AppResult<Option<TxState>> {
        let mut queries = self.state.queries.lock();
        if self.owner.is_some_and(|o| queries.owners.closed.contains(o) || queries.owners.epoch != self.epoch) {
            return Err(AppError::Invalid(Reason::TransactionLost));
        }
        let sessions = self.state.sessions.lock();
        let previous = queries.admit(&sessions, key, session, self.owner, tag, continuing)?;
        if previous.is_some() {
            self.key = Some(key.to_string());
        }
        Ok(previous)
    }

    fn finish(&mut self, outcome: Option<(TxState, bool)>) {
        if self.owner.is_none() && self.key.is_none() {
            return;
        }
        let mut queries = self.state.queries.lock();
        let gone = self.owner.take().is_some_and(|owner| queries.owners.finish(owner, self.epoch));
        if let Some(key) = self.key.take() {
            queries.finish(&mut self.state.sessions.lock(), &key, outcome, gone);
        }
    }
}

impl Drop for QueryRun<'_> {
    fn drop(&mut self) {
        self.finish(None);
    }
}

fn current_session<S>(sessions: &HashMap<String, SessionEntry<S>>, key: &str, session: &Arc<S>) -> bool {
    sessions.get(key).is_some_and(|entry| Arc::ptr_eq(&entry.session, session))
}

fn evict_session<S>(sessions: &mut HashMap<String, SessionEntry<S>>, key: &str, session: &Arc<S>) {
    if current_session(sessions, key, session) {
        sessions.remove(key);
    }
}

/// 查询标签对共用会话的占用：标签开了事务、或一批语句还没执行完时，会话归它，别的标签不能插进来
/// （不然会混进它的事务）。没有超时：由标签结束事务、关闭标签或界面重新加载时放开
struct Lease<S> {
    /// 标签 id
    owner: String,
    /// 占用时的那条连接；连接换了说明事务已经没了
    session: Arc<S>,
    /// 按执行过的语句推断的状态，见 track_session
    state: TxState,
    /// 一批语句还没执行完
    hold: bool,
}

struct RunningQuery<S> {
    owner: Option<String>,
    tag: Option<String>,
    session: Arc<S>,
    cancel_requested: bool,
}

struct QueryState<S> {
    running: HashMap<String, RunningQuery<S>>,
    leases: HashMap<String, Lease<S>>,
    // 事务随连接丢失后，只由对应标签在同一个会话键上取走提示。
    tx_lost: HashSet<(String, String)>,
    owners: Owners,
}

impl<S> Default for QueryState<S> {
    fn default() -> Self {
        Self { running: HashMap::new(), leases: HashMap::new(), tx_lost: HashSet::new(), owners: Owners::default() }
    }
}

impl<S> QueryState<S> {
    fn admit(
        &mut self,
        sessions: &HashMap<String, SessionEntry<S>>,
        key: &str,
        session: &Arc<S>,
        owner: Option<&str>,
        tag: Option<&str>,
        continuing: bool,
    ) -> AppResult<Option<TxState>> {
        // 会话在等待准入时可能已被换掉，调用方需要重新取用。
        if !current_session(sessions, key, session) {
            return Ok(None);
        }
        if let Some(owner) = owner
            && self.tx_lost.remove(&(owner.to_string(), key.to_string()))
        {
            return Err(AppError::Invalid(Reason::TransactionLost));
        }
        if self.running.contains_key(key) {
            return Err(AppError::Invalid(Reason::QueryRunning));
        }
        if let Some(lease) = self.leases.get(key)
            && !Arc::ptr_eq(&lease.session, session)
        {
            let previous_owner = lease.owner.clone();
            self.leases.remove(key);
            if Some(previous_owner.as_str()) == owner {
                return Err(AppError::Invalid(Reason::TransactionLost));
            }
            self.tx_lost.insert((previous_owner, key.to_string()));
        }
        let previous = match self.leases.get(key) {
            Some(lease) if Some(lease.owner.as_str()) == owner => lease.state,
            Some(_) => return Err(AppError::Invalid(Reason::SessionBusy)),
            None if continuing => return Err(AppError::Invalid(Reason::TransactionLost)),
            None => TxState::default(),
        };
        self.running.insert(key.to_string(), RunningQuery {
            owner: owner.map(str::to_string),
            tag: tag.or(owner).map(str::to_string),
            session: session.clone(),
            cancel_requested: false,
        });
        Ok(Some(previous))
    }

    fn request_cancel(&mut self, key: &str, tag: Option<&str>) -> Option<Arc<S>> {
        let query = self.running.get_mut(key)?;
        if tag.is_some() && query.tag.as_deref() != tag {
            return None;
        }
        query.cancel_requested = true;
        Some(query.session.clone())
    }

    fn finish(&mut self, sessions: &mut HashMap<String, SessionEntry<S>>, key: &str, outcome: Option<(TxState, bool)>, gone: bool) {
        let Some(query) = self.running.remove(key) else { return };
        self.leases.remove(key);
        let needs_lease = outcome.is_none_or(|(state, hold)| state.busy() || hold);
        // 取消针对物理连接，错误码无法确认是本次请求造成的。收到取消或执行中断后，旧连接不再准入。
        if query.cancel_requested || outcome.is_none() || (gone && needs_lease) {
            evict_session(sessions, key, &query.session);
        }
        if let Some(owner) = query.owner
            && needs_lease
            && !gone
        {
            if let Some((state, hold)) = outcome
                && current_session(sessions, key, &query.session)
            {
                self.leases.insert(key.to_string(), Lease { owner, session: query.session, state, hold });
            } else {
                self.tx_lost.insert((owner, key.to_string()));
            }
        }
    }
}

/// 标签执行登记：执行前登记，结束时才知道它中途有没有被关掉
#[derive(Default)]
struct Owners {
    /// 标签 → 正在执行的语句数
    running: HashMap<String, u32>,
    /// 有语句在执行时被关掉的标签
    closed: HashSet<String>,
    /// 界面重新加载一次加一：之前的标签全部作废
    epoch: u64,
}

impl Owners {
    /// 一条语句结束：返回标签是否已经关了（或界面已重新加载）
    fn finish(&mut self, owner: &str, epoch: u64) -> bool {
        let gone = self.closed.contains(owner) || epoch != self.epoch;
        if let Some(n) = self.running.get_mut(owner) {
            *n -= 1;
            if *n == 0 {
                self.running.remove(owner);
                self.closed.remove(owner);
            }
        }
        gone
    }
}

/// 按执行成功的语句推断会话状态。只认开头的关键字，推断不准时偏向「还在事务里」：
/// 多占一会儿只是让别的标签等一下，少占会让别的标签的语句跑进这个事务
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub(crate) struct TxState {
    /// BEGIN / START TRANSACTION 之后，COMMIT / ROLLBACK 之前
    pub in_tx: bool,
    /// MySQL SET autocommit = 0：每条语句都开事务，直到改回 1
    pub manual: bool,
    /// MySQL LOCK TABLES：表锁属于会话，直到 UNLOCK TABLES
    pub locked: bool,
}

impl TxState {
    fn busy(self) -> bool {
        self.in_tx || self.manual || self.locked
    }
}

/// 去掉开头的空白和注释，取前几个词（大写）
pub(crate) fn leading_words(sql: &str, n: usize) -> Vec<String> {
    let mut rest = sql;
    loop {
        rest = rest.trim_start();
        if let Some(r) = rest.strip_prefix("--").or_else(|| rest.strip_prefix('#')) {
            rest = r.find('\n').map_or("", |i| &r[i + 1..]);
        } else if let Some(r) = rest.strip_prefix("/*") {
            rest = r.find("*/").map_or("", |i| &r[i + 2..]);
        } else {
            break;
        }
    }
    rest.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '@'))
        .filter(|w| !w.is_empty())
        .take(n)
        .map(str::to_ascii_uppercase)
        .collect()
}

pub(crate) fn track_session(sql: &str, st: &mut TxState) {
    let w = leading_words(sql, 4);
    let w: Vec<&str> = w.iter().map(String::as_str).collect();
    // AND CHAIN：结束后马上开新事务
    let chain = w.windows(2).any(|p| p == ["AND", "CHAIN"]);
    match w.as_slice() {
        ["BEGIN", ..] | ["START", "TRANSACTION", ..] | ["XA", "START" | "BEGIN", ..] => st.in_tx = true,
        ["ROLLBACK", "TO", ..] | ["ROLLBACK", "WORK", "TO", ..] | ["ROLLBACK", "TRANSACTION", "TO", ..] => {}
        ["COMMIT" | "END" | "ABORT" | "ROLLBACK", ..] | ["PREPARE", "TRANSACTION", ..] | ["XA", "COMMIT" | "ROLLBACK", ..] => st.in_tx = chain,
        ["LOCK", "TABLES" | "TABLE", ..] if !st.in_tx => st.locked = true,
        ["UNLOCK", "TABLES" | "TABLE", ..] => st.locked = false,
        ["SET", ..] => {
            let flat: String = sql.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase();
            if let Some(i) = flat.find("autocommit=") {
                let v = &flat[i + "autocommit=".len()..];
                if v.starts_with('0') || v.starts_with("off") || v.starts_with("false") {
                    st.manual = true;
                } else if v.starts_with('1') || v.starts_with("on") || v.starts_with("true") {
                    // 改回自动提交会提交当前事务
                    st.manual = false;
                    st.in_tx = false;
                }
            }
        }
        _ => {}
    }
}

/// 一批语句里的这一条：first 是第一条，more 表示后面还有
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct BatchStep {
    pub first: bool,
    pub more: bool,
}

#[allow(clippy::too_many_arguments)]
async fn run_on(
    state: &AppState,
    conn_id: &str,
    database: Option<&str>,
    // PostgreSQL 的 search_path：外层 None 不动它（表数据浏览，SQL 里写明了 schema），Some(None) 为连接默认值
    schema: Option<Option<&str>>,
    sql: &str,
    on_event: &Channel<QueryEvent>,
    owner: Option<&str>,
    step: Option<BatchStep>,
    // 取消时用来认这条查询的标签；没给时用 owner
    tag: Option<&str>,
) -> AppResult<QuerySummary> {
    if sql.trim().is_empty() {
        return Err(AppError::Invalid(Reason::EmptySql));
    }
    let mut run = QueryRun::start(state, owner)?;
    let continuing = step.is_some_and(|step| !step.first);
    let (session, prev) = loop {
        let (session, key) = state.session(conn_id, database, Purpose::Query).await?;
        if let Some(previous) = run.admit(&key, &session, tag, continuing)? {
            break (session, previous);
        }
    };
    let result = state.results.create(tag.or(owner));
    let id = result.id.clone();
    let emit = |ev| {
        let _ = on_event.send(ev);
    };
    // 会话由多个标签共用：先切到这个标签选的库 / schema。一批语句只在第一条前切，批次里的 USE / SET 对后面的语句生效
    let switch = step.is_none_or(|b| b.first);
    let out = match &*session {
        Session::Pg(s) => match match schema {
            Some(want) if switch => s.use_schema(want).await,
            _ => Ok(()),
        } {
            Ok(()) => {
                let r = pg::run_query(s, sql, result, emit).await;
                s.note_sql(sql);
                r
            }
            Err(e) => Err(e),
        },
        Session::My(s) => match if switch { s.restore_db().await } else { Ok(()) } {
            Ok(()) => {
                let r = mysql::run_query(s, sql, result, emit).await;
                s.note_sql(sql);
                r
            }
            Err(e) => Err(e),
        },
        Session::Redis(_) | Session::Mongo(_) => Err(AppError::Invalid(Reason::WrongEngine)),
    };
    if out.is_err() {
        state.results.remove(&id);
    }
    let mut out = out;
    let mut transaction = prev;
    if owner.is_some() {
        match &out {
            Ok(_) => track_session(sql, &mut transaction),
            // PostgreSQL：事务已经出错，还在事务里（要 ROLLBACK）
            Err(AppError::Db(e)) if e.code == "25P02" => transaction.in_tx = true,
            Err(_) => {}
        }
        if let Ok(summary) = &mut out {
            summary.in_tx = transaction.in_tx || transaction.manual;
        }
    }
    let hold = out.is_ok() && step.is_some_and(|step| step.more);
    run.finish(Some((transaction, hold)));
    out
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_query(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
    schema: Option<String>,
    sql: String,
    on_event: Channel<QueryEvent>,
    owner: Option<String>,
    step: Option<BatchStep>,
) -> AppResult<QuerySummary> {
    run_on(&state, &conn_id, database.as_deref(), Some(schema.as_deref()), &sql, &on_event, owner.as_deref(), step, None).await
}

/// 一批语句执行完（或停下）：不再为批次占着；标签还在事务里的话继续占用
#[tauri::command]
pub fn end_batch(state: State<'_, AppState>, owner: String) {
    state.queries.lock().leases.retain(|_, l| {
        if l.owner == owner {
            l.hold = false;
        }
        l.owner != owner || l.state.busy()
    });
}

/// 标签关闭：放开它的占用。还在事务里（或改了会话状态）的连接直接丢掉，服务端会回滚未提交的事务
#[tauri::command]
pub fn release_owner(state: State<'_, AppState>, owner: String) {
    state.results.remove_tab(&owner);
    let mut queries = state.queries.lock();
    if queries.owners.running.contains_key(&owner) {
        queries.owners.closed.insert(owner.clone());
    }
    queries.tx_lost.retain(|(tab, _)| *tab != owner);
    let mut sessions = state.sessions.lock();
    queries.leases.retain(|key, lease| {
        if lease.owner != owner {
            return true;
        }
        if lease.state.busy() {
            evict_session(&mut sessions, key, &lease.session);
        }
        false
    });
}

/// 界面重新加载：之前标签的占用都作废，同样丢掉还在事务里的连接
#[tauri::command]
pub fn reset_leases(state: State<'_, AppState>) {
    state.results.remove_all_tabs();
    let mut queries = state.queries.lock();
    queries.owners.epoch += 1;
    queries.owners.closed.clear();
    queries.tx_lost.clear();
    let mut sessions = state.sessions.lock();
    for (key, lease) in queries.leases.drain() {
        if lease.state.busy() {
            evict_session(&mut sessions, &key, &lease.session);
        }
    }
}

#[tauri::command]
pub async fn cancel_query(state: State<'_, AppState>, conn_id: String, database: Option<String>, tag: Option<String>) -> AppResult<()> {
    let cfg = state.configs.get(&conn_id)?;
    let db = AppState::resolve_db(&cfg, database.as_deref());
    let key = session_key(&conn_id, &db, Purpose::Query);
    let session = state.queries.lock().request_cancel(&key, tag.as_deref());
    if let Some(session) = session {
        session.cancel().await?;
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

/// 编辑器补全：这个库里所有表的列名
#[tauri::command]
pub async fn completion_schema(
    state: State<'_, AppState>,
    conn_id: String,
    database: Option<String>,
) -> AppResult<Vec<pg_meta::CompletionTable>> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Meta).await?;
    match &*s {
        Session::Pg(s) => pg_meta::completion_schema(&s.client).await,
        Session::My(s) => mysql::completion_schema(s).await,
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
    tag: Option<String>,
) -> AppResult<BrowseResult> {
    let (s, _) = state.session(&conn_id, database.as_deref(), Purpose::Query).await?;
    let sql = match &*s {
        Session::Pg(_) => pg_meta::browse_sql(&request),
        Session::My(s) => mysql::browse_sql(&request, s.backslash_escapes()),
        Session::Redis(_) | Session::Mongo(_) => return Err(AppError::Invalid(Reason::WrongEngine)),
    };
    let summary = run_on(&state, &conn_id, database.as_deref(), None, &sql, &on_event, None, None, tag.as_deref()).await?;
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
    // 表格里查找要用完整的值；不给时按表格显示截断
    max_chars: Option<usize>,
) -> AppResult<Vec<Vec<Option<String>>>> {
    const MAX_CELL_CHARS: usize = 400;
    const MAX_FULL_CHARS: usize = 100_000;
    Ok(state.results.get(&result_id)?.slice(
        offset,
        limit.min(5000),
        max_chars.unwrap_or(MAX_CELL_CHARS).min(MAX_FULL_CHARS),
    ))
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
    let mut out = redis_kv::command(s.redis()?, &line).await?;
    // KEYS *、大 hash 的 HGETALL 这类回复可能几十 MB：界面只显示开头（前端再截短并提示），不整份传过去
    const MAX: usize = 1 << 20;
    if out.len() > MAX {
        let mut at = MAX;
        while !out.is_char_boundary(at) {
            at -= 1;
        }
        out.truncate(at);
    }
    Ok(out)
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

/// 表格里粘贴用：剪贴板里的文字（没有文字时为空）
#[tauri::command]
pub fn clipboard_read() -> AppResult<String> {
    match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
        Ok(s) => Ok(s),
        Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
        Err(e) => Err(AppError::Io(e.to_string())),
    }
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

    if path.is_none() && (spec.format == Format::Xlsx || matches!(source, ExportSource::Table { .. })) {
        return Err(AppError::Io("only in-memory results can be copied to the clipboard".into()));
    }
    // 同目录的临时文件写完再发布。所有格式都写入已打开的文件，不重新按路径打开。
    let tmp = path.as_deref().map(|path| {
        let parent = std::path::Path::new(path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        tempfile::Builder::new().prefix(".mooring-").tempfile_in(parent)
    }).transpose()?;
    let out = || -> AppResult<Out> {
        Ok(match &tmp {
            Some(file) => Out::File(file.as_file().try_clone()?),
            None => Out::Memory,
        })
    };
    let job_id = uuid::Uuid::new_v4().to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    state.exports.lock().insert(job_id.clone(), cancel.clone());
    let _ = on_event.send(ExportEvent::Started { job_id: job_id.clone() });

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
                let mut sink = make_sink(&spec, &cols, out()?, widths)?;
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
                        *sink.lock() = Some(make_sink(&spec, &cols, out()?, None)?);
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
            if let (Some(tmp), Some(path)) = (tmp, path) {
                match std::fs::metadata(&path) {
                    Ok(metadata) => tmp.as_file().set_permissions(metadata.permissions())?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
                tmp.persist(path).map_err(|e| e.error)?;
            }
            Ok(ExportResult { rows, bytes: done.bytes, cancelled: false })
        }
        Err(e) if !cancelled => Err(e),
        _ => Ok(ExportResult { rows, bytes: 0, cancelled: true }),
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

#[cfg(test)]
mod vault_tests {
    use super::*;
    use crate::config::Env;

    fn preview(title: &str, engine: Option<Engine>, user: &str) -> onepass::OpPreview {
        onepass::OpPreview {
            source: onepass::OpRef {
                account: "a".into(),
                vault: "v".into(),
                item: "i".into(),
                title: title.into(),
                vault_name: "Team".into(),
                persist: false,
                linked_vault: false,
            },
            engine,
            host: "db.example.com".into(),
            port: None,
            user: user.into(),
            database: String::new(),
            ssl_mode: None,
            params: vec![],
            srv: false,
            has_password: true,
            env: onepass::named_env(title, "Team", "db.example.com").unwrap_or(Env::Dev),
            read_only: true,
        }
    }

    fn vault(persist: bool) -> onepass::LinkedVault {
        onepass::LinkedVault { account: "a".into(), vault: "v".into(), vault_name: "Team".into(), group: "Team".into(), persist, created_group: true, pending_unlink: None }
    }

    #[test]
    fn retired_open_cannot_register_for_the_replacement() {
        let mut connections: HashMap<String, ConnectionLifecycle> = HashMap::new();
        let before = connections.entry("a".into()).or_default().open_lock.clone();
        connections.remove("a");
        let after = connections.entry("a".into()).or_default().open_lock.clone();
        assert!(matches!(
            AppState::connection_for_open(&mut connections, "a", &before),
            Err(AppError::Invalid(Reason::ConnectionChanged))
        ));
        assert!(AppState::connection_for_open(&mut connections, "a", &after).is_ok());
    }

    #[test]
    fn names_env() {
        assert_eq!(onepass::named_env("orders-prod", "Team", "h"), Some(Env::Prod));
        assert_eq!(onepass::named_env("订单库", "生产数据库", "h"), Some(Env::Prod));
        assert_eq!(onepass::named_env("orders", "Staging", "h"), Some(Env::Pre));
        assert_eq!(onepass::named_env("orders QA", "Team", "h"), Some(Env::Test));
        assert_eq!(onepass::named_env("orders", "Team", "localhost"), Some(Env::Local));
        assert_eq!(onepass::named_env("orders", "Team", "10.0.0.1"), None);
    }

    #[test]
    fn builds_config_from_item() {
        let c = config_from_item(preview("pay-prod", Some(Engine::Postgres), "app"), &vault(true)).unwrap();
        assert_eq!((c.port, c.group.as_str(), c.env, c.read_only), (5432, "Team", Env::Prod, true));
        let o = c.op.unwrap();
        assert!(o.persist && o.linked_vault);
        assert!(matches!(config_from_item(preview("x", None, "u"), &vault(false)), Err(SkipReason::UnknownEngine)));
        // PostgreSQL 必须有用户名
        assert!(matches!(
            config_from_item(preview("x", Some(Engine::Postgres), ""), &vault(false)),
            Err(SkipReason::Invalid { detail: Reason::UserRequired })
        ));
        // Redis 不需要
        assert!(config_from_item(preview("cache", Some(Engine::Redis), ""), &vault(false)).is_ok());
    }
}

#[cfg(test)]
mod lease_tests {
    use super::*;

    #[test]
    fn reaps_idle_sessions_but_keeps_newest_per_connection_and_busy_ones() {
        let now = Instant::now() + IDLE_CLOSE * 2;
        let old = now - IDLE_CLOSE - Duration::from_secs(1);
        let entry = |n: i32, used: Instant| SessionEntry { session: Arc::new(n), used };
        let k = |id: &str, db: &str| session_key(id, db, Purpose::Query);
        let mut sessions = HashMap::from([
            (k("a", "one"), entry(1, old)),
            (k("a", "two"), entry(2, old - Duration::from_secs(5))),
            (k("a", "busy"), entry(3, old - Duration::from_secs(9))),
            (k("a", "fresh"), entry(4, now - Duration::from_secs(1))),
            (k("b", ""), entry(5, old)),
        ]);
        let busy = k("a", "busy");
        let reaped = reap_idle(&mut sessions, |key| key == busy, now);
        let mut gone: Vec<i32> = reaped.iter().map(|s| **s).collect();
        gone.sort();
        // a 最近用过的是 fresh；b 只有一条，留着
        assert_eq!(gone, vec![1, 2]);
        assert!(sessions.contains_key(&k("a", "busy")) && sessions.contains_key(&k("a", "fresh")) && sessions.contains_key(&k("b", "")));
    }

    #[test]
    fn reporting_lost_transaction_preserves_another_tabs_lease() {
        let mut queries = QueryState::default();
        let session = Arc::new(1);
        let mut sessions = HashMap::from([("db".to_string(), SessionEntry { session: session.clone(), used: Instant::now() })]);
        let transaction = TxState { in_tx: true, ..TxState::default() };
        assert_eq!(queries.admit(&sessions, "db", &session, Some("first"), None, false).unwrap(), Some(TxState::default()));
        queries.finish(&mut sessions, "db", Some((transaction, false)), false);

        let replacement = Arc::new(2);
        sessions.insert("db".into(), SessionEntry { session: replacement.clone(), used: Instant::now() });
        assert_eq!(queries.admit(&sessions, "db", &replacement, Some("second"), None, false).unwrap(), Some(TxState::default()));
        queries.finish(&mut sessions, "db", Some((transaction, false)), false);

        assert!(matches!(
            queries.admit(&sessions, "db", &replacement, Some("first"), None, false),
            Err(AppError::Invalid(Reason::TransactionLost))
        ));
        assert!(matches!(
            queries.admit(&sessions, "db", &replacement, Some("third"), None, false),
            Err(AppError::Invalid(Reason::SessionBusy))
        ));
        assert_eq!(queries.admit(&sessions, "db", &replacement, Some("second"), None, false).unwrap(), Some(transaction));
    }

    #[test]
    fn cancellation_keeps_the_original_session_and_prevents_its_reuse() {
        let mut queries = QueryState::default();
        let old = Arc::new(1);
        let mut sessions = HashMap::from([("db".to_string(), SessionEntry { session: old.clone(), used: Instant::now() })]);
        queries.admit(&sessions, "db", &old, Some("first"), None, false).unwrap().unwrap();
        assert!(queries.request_cancel("db", Some("second")).is_none());
        let cancel_target = queries.request_cancel("db", Some("first")).unwrap();
        assert!(Arc::ptr_eq(&cancel_target, &old));
        assert!(matches!(
            queries.admit(&sessions, "db", &old, Some("second"), None, false),
            Err(AppError::Invalid(Reason::QueryRunning))
        ));

        let transaction = TxState { in_tx: true, ..TxState::default() };
        queries.finish(&mut sessions, "db", Some((transaction, false)), false);
        assert!(queries.request_cancel("db", Some("first")).is_none());
        let replacement = Arc::new(2);
        sessions.insert("db".into(), SessionEntry { session: replacement.clone(), used: Instant::now() });
        assert_eq!(queries.admit(&sessions, "db", &old, Some("second"), None, false).unwrap(), None);
        assert!(matches!(
            queries.admit(&sessions, "db", &replacement, Some("first"), None, false),
            Err(AppError::Invalid(Reason::TransactionLost))
        ));
        assert_eq!(queries.admit(&sessions, "db", &replacement, Some("second"), None, false).unwrap(), Some(TxState::default()));
        assert!(Arc::ptr_eq(&cancel_target, &old));
    }

    #[test]
    fn notices_tabs_closed_mid_run() {
        let mut o = Owners::default();
        *o.running.entry("t1".into()).or_default() += 1;
        *o.running.entry("t2".into()).or_default() += 1;
        // t1 执行中被关掉
        o.closed.insert("t1".into());
        assert!(o.finish("t1", 0));
        assert!(!o.finish("t2", 0));
        assert!(o.running.is_empty() && o.closed.is_empty());
        // 界面重新加载后，之前开始的语句也算作废
        *o.running.entry("t3".into()).or_default() += 1;
        o.epoch += 1;
        assert!(o.finish("t3", 0));
    }

    #[test]
    fn tracks_transactions() {
        let run = |stmts: &[&str]| {
            let mut st = TxState::default();
            for q in stmts {
                track_session(q, &mut st);
            }
            st
        };
        assert!(run(&["begin"]).in_tx);
        assert!(run(&["  -- note\n/* x */ START TRANSACTION READ ONLY"]).in_tx);
        assert!(!run(&["begin", "select 1", "commit"]).busy());
        assert!(!run(&["BEGIN", "end"]).busy());
        assert!(run(&["begin", "savepoint a", "rollback to savepoint a"]).in_tx);
        assert!(run(&["begin", "ROLLBACK WORK TO a"]).in_tx);
        assert!(!run(&["begin", "rollback"]).busy());
        assert!(run(&["begin", "commit and chain"]).in_tx);
        assert!(!run(&["begin", "commit and no chain"]).in_tx);
        assert!(run(&["SET autocommit = 0"]).manual);
        assert!(!run(&["set @@session.autocommit=OFF", "set autocommit=1"]).busy());
        assert!(run(&["LOCK TABLES t READ"]).locked);
        assert!(!run(&["LOCK TABLES t READ", "unlock tables"]).busy());
        assert!(!run(&["select 'begin'", "set search_path = x"]).busy());
    }
}
