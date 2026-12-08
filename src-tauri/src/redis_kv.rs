//! Redis / Valkey：键浏览（SCAN 渐进加载）、按类型读取值、命令行、字符串与哈希编辑、TTL。
//!
//! 每个数据库编号一条多路复用连接（会话按 连接 / 库号 区分，见 commands.rs），
//! 这样不需要 SELECT 切库，多个请求可以并发。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use redis::aio::MultiplexedConnection;
use redis::{
    AsyncConnectionConfig, Client, ConnectionAddr, IntoConnectionInfo, RedisConnectionInfo, Value,
};
use serde::Serialize;

use crate::config::{ConnectionConfig, SslMode};
use crate::error::{AppError, AppResult, DbErrorInfo, Reason};

pub struct Session {
    conn: MultiplexedConnection,
    closed: AtomicBool,
    pub server_version: String,
    pub config: ConnectionConfig,
}

impl From<redis::RedisError> for AppError {
    fn from(e: redis::RedisError) -> Self {
        if e.is_io_error() || e.is_connection_dropped() || e.is_connection_refusal() || e.is_timeout() {
            return AppError::Connection(e.to_string());
        }
        AppError::Db(DbErrorInfo {
            code: e.code().unwrap_or("ERR").to_string(),
            message: e.detail().map(str::to_string).unwrap_or_else(|| e.to_string()),
            detail: None,
            hint: None,
            position: None,
        })
    }
}

/// 配置里的“数据库”就是库号，空或非数字按 0
pub fn db_index(cfg: &ConnectionConfig) -> i64 {
    cfg.database.trim().parse().unwrap_or(0)
}

pub async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> AppResult<Session> {
    let host = cfg.host.trim().to_string();
    let addr = match cfg.ssl_mode {
        SslMode::Disable => ConnectionAddr::Tcp(host, cfg.port),
        mode => ConnectionAddr::TcpTls {
            host,
            port: cfg.port,
            insecure: mode != SslMode::VerifyFull,
            tls_params: None,
        },
    };
    let mut settings = RedisConnectionInfo::default().set_db(db_index(cfg));
    if !cfg.user.trim().is_empty() {
        settings = settings.set_username(cfg.user.trim());
    }
    if let Some(p) = password.filter(|p| !p.is_empty()) {
        settings = settings.set_password(p);
    }
    let info = addr.into_connection_info()?.set_redis_settings(settings);
    let client = Client::open(info)?;
    let timeout = Duration::from_secs(u64::from(cfg.connect_timeout.max(1)));
    let response = if cfg.query_timeout > 0 { Some(Duration::from_secs(u64::from(cfg.query_timeout))) } else { None };
    let conf = AsyncConnectionConfig::new()
        .set_connection_timeout(Some(timeout))
        .set_response_timeout(response);
    let mut conn = client.get_multiplexed_async_connection_with_config(&conf).await?;
    let info: String = redis::cmd("INFO").arg("server").query_async(&mut conn).await?;
    Ok(Session {
        conn,
        closed: AtomicBool::new(false),
        server_version: server_version(&info),
        config: cfg.clone(),
    })
}

/// “Redis 7.2.4” 或 “Valkey 8.0.1”：Valkey 的 INFO 带 server_name:valkey 和 valkey_version
fn server_version(info: &str) -> String {
    let field = |k: &str| {
        info.lines()
            .find_map(|l| l.strip_prefix(k).map(|v| v.trim().to_string()))
    };
    if field("server_name:").as_deref() == Some("valkey") {
        format!("Valkey {}", field("valkey_version:").or_else(|| field("redis_version:")).unwrap_or_default())
    } else {
        format!("Redis {}", field("redis_version:").unwrap_or_default())
    }
}

impl Session {
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    async fn query<T: redis::FromRedisValue>(&self, cmd: &redis::Cmd) -> AppResult<T> {
        let mut c = self.conn.clone();
        let r = cmd.query_async(&mut c).await;
        self.track(r)
    }

    async fn pipe<T: redis::FromRedisValue>(&self, p: &redis::Pipeline) -> AppResult<T> {
        let mut c = self.conn.clone();
        let r = p.query_async(&mut c).await;
        self.track(r)
    }

    pub async fn ping(&self) -> AppResult<()> {
        self.query::<String>(&redis::cmd("PING")).await.map(drop)
    }

    fn track<T>(&self, r: redis::RedisResult<T>) -> AppResult<T> {
        if let Err(e) = &r
            && (e.is_io_error() || e.is_connection_dropped())
        {
            self.closed.store(true, Ordering::Relaxed);
        }
        Ok(r?)
    }

    fn guard_write(&self) -> AppResult<()> {
        if self.config.read_only { Err(AppError::Invalid(Reason::ReadOnly)) } else { Ok(()) }
    }
}

// ---------------- 概览 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub index: i64,
    pub keys: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub server_version: String,
    /// 库数量（CONFIG GET databases，没权限时按 16）
    pub databases: i64,
    /// 有键的库
    pub keyspace: Vec<DbInfo>,
    /// INFO memory 的 used_memory（字节）；没权限时为 None
    pub used_memory: Option<u64>,
    /// 一次 PING 的往返时间（毫秒）
    pub latency_ms: f64,
}

pub async fn overview(s: &Session) -> AppResult<Overview> {
    let info: String = s.query(redis::cmd("INFO").arg("keyspace")).await?;
    let keyspace = info
        .lines()
        .filter_map(|l| {
            let (db, rest) = l.split_once(':')?;
            let index = db.strip_prefix("db")?.parse().ok()?;
            let keys = rest.split(',').find_map(|kv| kv.strip_prefix("keys="))?.parse().ok()?;
            Some(DbInfo { index, keys })
        })
        .collect();
    let databases = s
        .query::<Vec<String>>(redis::cmd("CONFIG").arg("GET").arg("databases"))
        .await
        .ok()
        .and_then(|v| v.get(1).and_then(|n| n.parse().ok()))
        .unwrap_or(16);
    let used_memory = s
        .query::<String>(redis::cmd("INFO").arg("memory"))
        .await
        .ok()
        .and_then(|m| m.lines().find_map(|l| l.strip_prefix("used_memory:")?.trim().parse().ok()));
    let t = std::time::Instant::now();
    let _: String = s.query(&redis::cmd("PING")).await?;
    let latency_ms = t.elapsed().as_secs_f64() * 1000.0;
    Ok(Overview { server_version: s.server_version.clone(), databases, keyspace, used_memory, latency_ms })
}

// ---------------- 键浏览 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEntry {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// 毫秒；-1 永久，-2 已不存在
    pub ttl_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanPage {
    /// "0" 表示扫描结束
    pub cursor: String,
    pub keys: Vec<KeyEntry>,
    /// 当前库的键总数（DBSIZE）
    pub total: i64,
}

/// 一次 SCAN（可带 TYPE 过滤），再用流水线批量取类型和 TTL
pub async fn scan(s: &Session, cursor: &str, pattern: &str, count: u32, kind: Option<&str>) -> AppResult<ScanPage> {
    let mut cmd = redis::cmd("SCAN");
    cmd.arg(cursor).arg("MATCH").arg(if pattern.is_empty() { "*" } else { pattern }).arg("COUNT").arg(count.clamp(10, 5000));
    if let Some(k) = kind {
        cmd.arg("TYPE").arg(k);
    }
    let (next, keys): (String, Vec<Vec<u8>>) = s.query(&cmd).await?;
    let mut p = redis::pipe();
    for k in &keys {
        p.cmd("TYPE").arg(k).cmd("PTTL").arg(k);
    }
    p.cmd("DBSIZE");
    let mut meta: Vec<Value> = s.pipe(&p).await?;
    let total = match meta.pop() {
        Some(Value::Int(n)) => n,
        _ => 0,
    };
    let mut it = meta.into_iter();
    let entries = keys
        .into_iter()
        .map(|k| {
            let kind = it.next().map(|v| text(&v)).unwrap_or_default();
            let ttl_ms = match it.next() {
                Some(Value::Int(n)) => n,
                _ => -1,
            };
            KeyEntry { key: String::from_utf8_lossy(&k).into_owned(), kind, ttl_ms }
        })
        .filter(|e| e.kind != "none")
        .collect();
    Ok(ScanPage { cursor: next, keys: entries, total })
}

// ---------------- 读取值 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bytes {
    /// UTF-8 文本（非 UTF-8 时按有损转换）
    pub text: String,
    pub utf8: bool,
    /// 非 UTF-8 时给出十六进制，前端 Hex 视图直接用
    pub hex: Option<String>,
}

fn bytes(b: &[u8]) -> Bytes {
    match std::str::from_utf8(b) {
        Ok(t) => Bytes { text: t.to_string(), utf8: true, hex: None },
        Err(_) => Bytes {
            text: String::from_utf8_lossy(b).into_owned(),
            utf8: false,
            hex: Some(b.iter().map(|x| format!("{x:02x}")).collect()),
        },
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum KeyValue {
    String { value: Bytes, size: i64, truncated: bool },
    Hash { fields: Vec<(Bytes, Bytes)> },
    List { items: Vec<Bytes> },
    Set { members: Vec<Bytes> },
    #[serde(rename = "zset")]
    ZSet { members: Vec<(Bytes, f64)> },
    Stream { entries: Vec<(String, Vec<(Bytes, Bytes)>)> },
    Other { kind: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyDetail {
    pub key: String,
    pub ttl_ms: i64,
    pub encoding: Option<String>,
    /// MEMORY USAGE，可能没权限
    pub memory: Option<i64>,
    /// 元素个数（字符串为字节数）
    pub length: i64,
    pub value: KeyValue,
    /// 只取了前 N 个元素
    pub partial: bool,
}

/// 集合类最多取这么多元素；字符串最多取 1 MiB
const MAX_ITEMS: i64 = 1000;
const MAX_STRING: i64 = 1 << 20;

fn pairs(v: Vec<Vec<u8>>) -> Vec<(Bytes, Bytes)> {
    v.chunks(2).filter(|c| c.len() == 2).map(|c| (bytes(&c[0]), bytes(&c[1]))).collect()
}

/// 用 *SCAN 读集合类，避免 HGETALL / SMEMBERS 一次拉回超大键
async fn scan_members(s: &Session, cmd: &str, key: &str) -> AppResult<Vec<Vec<u8>>> {
    let mut cursor = "0".to_string();
    let mut out = Vec::new();
    loop {
        let (next, mut items): (String, Vec<Vec<u8>>) =
            s.query(redis::cmd(cmd).arg(key).arg(&cursor).arg("COUNT").arg(500)).await?;
        out.append(&mut items);
        cursor = next;
        if cursor == "0" || out.len() as i64 >= MAX_ITEMS * if cmd == "SSCAN" { 1 } else { 2 } {
            break;
        }
    }
    Ok(out)
}

pub async fn read(s: &Session, key: &str) -> AppResult<KeyDetail> {
    let mut p = redis::pipe();
    p.cmd("TYPE").arg(key).cmd("PTTL").arg(key);
    let (kind, ttl_ms): (String, i64) = s.pipe(&p).await?;
    let encoding: Option<String> = s.query(redis::cmd("OBJECT").arg("ENCODING").arg(key)).await.ok();
    let memory: Option<i64> = s.query(redis::cmd("MEMORY").arg("USAGE").arg(key)).await.ok();
    let (value, length) = match kind.as_str() {
        "string" => {
            let size: i64 = s.query(redis::cmd("STRLEN").arg(key)).await?;
            let b: Vec<u8> = s.query(redis::cmd("GETRANGE").arg(key).arg(0).arg(MAX_STRING - 1)).await?;
            (KeyValue::String { value: bytes(&b), size, truncated: size > MAX_STRING }, size)
        }
        "hash" => {
            let n: i64 = s.query(redis::cmd("HLEN").arg(key)).await?;
            (KeyValue::Hash { fields: pairs(scan_members(s, "HSCAN", key).await?) }, n)
        }
        "list" => {
            let n: i64 = s.query(redis::cmd("LLEN").arg(key)).await?;
            let v: Vec<Vec<u8>> = s.query(redis::cmd("LRANGE").arg(key).arg(0).arg(MAX_ITEMS - 1)).await?;
            (KeyValue::List { items: v.iter().map(|b| bytes(b)).collect() }, n)
        }
        "set" => {
            let n: i64 = s.query(redis::cmd("SCARD").arg(key)).await?;
            let v = scan_members(s, "SSCAN", key).await?;
            (KeyValue::Set { members: v.iter().map(|b| bytes(b)).collect() }, n)
        }
        "zset" => {
            let n: i64 = s.query(redis::cmd("ZCARD").arg(key)).await?;
            let v: Vec<(Vec<u8>, f64)> =
                s.query(redis::cmd("ZRANGE").arg(key).arg(0).arg(MAX_ITEMS - 1).arg("WITHSCORES")).await?;
            (KeyValue::ZSet { members: v.into_iter().map(|(m, sc)| (bytes(&m), sc)).collect() }, n)
        }
        "stream" => {
            let n: i64 = s.query(redis::cmd("XLEN").arg(key)).await?;
            let v: Vec<(String, Vec<Vec<u8>>)> =
                s.query(redis::cmd("XREVRANGE").arg(key).arg("+").arg("-").arg("COUNT").arg(200)).await?;
            (KeyValue::Stream { entries: v.into_iter().map(|(id, f)| (id, pairs(f))).collect() }, n)
        }
        "none" => {
            return Err(AppError::Db(DbErrorInfo {
                code: "NOKEY".into(),
                message: format!("key '{key}' does not exist"),
                detail: None,
                hint: None,
                position: None,
            }));
        }
        other => (KeyValue::Other { kind: other.to_string() }, 0),
    };
    let shown = match &value {
        KeyValue::Hash { fields } => fields.len() as i64,
        KeyValue::List { items } => items.len() as i64,
        KeyValue::Set { members } => members.len() as i64,
        KeyValue::ZSet { members } => members.len() as i64,
        KeyValue::Stream { entries } => entries.len() as i64,
        KeyValue::String { truncated, .. } => if *truncated { 0 } else { length },
        KeyValue::Other { .. } => length,
    };
    Ok(KeyDetail { key: key.to_string(), ttl_ms, encoding, memory, length, partial: shown < length, value })
}

// ---------------- 修改 ----------------

/// 保存字符串；keep_ttl 时用 KEEPTTL（Redis 6+）
pub async fn set_string(s: &Session, key: &str, value: &str, keep_ttl: bool) -> AppResult<()> {
    s.guard_write()?;
    let mut c = redis::cmd("SET");
    c.arg(key).arg(value);
    if keep_ttl {
        c.arg("KEEPTTL");
    }
    s.query::<()>(&c).await
}

pub async fn hash_set(s: &Session, key: &str, field: &str, value: &str) -> AppResult<()> {
    s.guard_write()?;
    s.query::<()>(redis::cmd("HSET").arg(key).arg(field).arg(value)).await
}

pub async fn hash_del(s: &Session, key: &str, field: &str) -> AppResult<()> {
    s.guard_write()?;
    s.query::<()>(redis::cmd("HDEL").arg(key).arg(field)).await
}

pub async fn delete(s: &Session, key: &str) -> AppResult<()> {
    s.guard_write()?;
    s.query::<()>(redis::cmd("UNLINK").arg(key)).await
}

/// seconds 为 None 时移除过期时间
pub async fn set_ttl(s: &Session, key: &str, seconds: Option<i64>) -> AppResult<()> {
    s.guard_write()?;
    match seconds {
        Some(n) => s.query::<()>(redis::cmd("EXPIRE").arg(key).arg(n)).await,
        None => s.query::<()>(redis::cmd("PERSIST").arg(key)).await,
    }
}

// ---------------- 命令行 ----------------

/// 按 redis-cli 的规则拆参数：空白分隔，支持 "…"（带 \n \" \\ \xHH 转义）和 '…'
pub fn split_args(line: &str) -> Result<Vec<Vec<u8>>, ()> {
    let mut out = Vec::new();
    let mut chars = line.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let Some(&first) = chars.peek() else { break };
        let mut cur: Vec<u8> = Vec::new();
        let push = |cur: &mut Vec<u8>, c: char| {
            let mut b = [0u8; 4];
            cur.extend_from_slice(c.encode_utf8(&mut b).as_bytes());
        };
        if first == '"' || first == '\'' {
            chars.next();
            let mut closed = false;
            while let Some(c) = chars.next() {
                if c == first {
                    closed = true;
                    break;
                }
                if c == '\\' && first == '"' {
                    match chars.next() {
                        Some('n') => cur.push(b'\n'),
                        Some('r') => cur.push(b'\r'),
                        Some('t') => cur.push(b'\t'),
                        Some('x') => {
                            let h: String = chars.by_ref().take(2).collect();
                            cur.push(u8::from_str_radix(&h, 16).map_err(|_| ())?);
                        }
                        Some(o) => push(&mut cur, o),
                        None => return Err(()),
                    }
                } else if c == '\\' && first == '\'' && chars.peek() == Some(&'\'') {
                    chars.next();
                    cur.push(b'\'');
                } else {
                    push(&mut cur, c);
                }
            }
            if !closed {
                return Err(());
            }
        } else {
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                push(&mut cur, c);
                chars.next();
            }
        }
        out.push(cur);
    }
    Ok(out)
}

/// 带子命令的命令（CONFIG GET / CONFIG SET 这种），读写看子命令
const CONTAINERS: [&str; 16] = [
    "ACL", "CLIENT", "CLUSTER", "COMMAND", "CONFIG", "DEBUG", "FUNCTION", "LATENCY", "MEMORY", "MODULE", "OBJECT",
    "PUBSUB", "SCRIPT", "SLOWLOG", "XGROUP", "XINFO",
];

/// 没有 readonly 标记但确定不改数据的命令
const SAFE: [&str; 20] = [
    "PING", "ECHO", "INFO", "TIME", "LASTSAVE", "ROLE", "DBSIZE", "CONFIG|GET", "CLIENT|LIST", "CLIENT|INFO",
    "CLIENT|GETNAME", "CLIENT|ID", "SLOWLOG|GET", "SLOWLOG|LEN", "LATENCY|LATEST", "LATENCY|HISTORY", "COMMAND|INFO",
    "COMMAND|COUNT", "COMMAND|DOCS", "PUBSUB|CHANNELS",
];

/// 拿不到命令信息（服务端不支持、ACL 不让查）时放行的只读命令
const READ: [&str; 52] = [
    "GET", "MGET", "GETRANGE", "STRLEN", "EXISTS", "TYPE", "TTL", "PTTL", "EXPIRETIME", "PEXPIRETIME", "KEYS", "SCAN",
    "RANDOMKEY", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSCAN", "HSTRLEN", "LRANGE", "LLEN",
    "LINDEX", "LPOS", "SMEMBERS", "SISMEMBER", "SMISMEMBER", "SCARD", "SSCAN", "SRANDMEMBER", "ZRANGE", "ZSCORE", "ZCARD",
    "ZCOUNT", "ZRANK", "ZREVRANK", "ZSCAN", "XRANGE", "XREVRANGE", "XLEN", "OBJECT|ENCODING", "OBJECT|IDLETIME",
    "OBJECT|FREQ", "OBJECT|REFCOUNT", "MEMORY|USAGE", "MEMORY|STATS", "XINFO|STREAM", "XINFO|GROUPS", "XINFO|CONSUMERS",
    "PUBSUB|NUMSUB",
];

/// 实际执行的命令名：带子命令的写成 CONFIG|SET
fn full_name(args: &[Vec<u8>]) -> String {
    let name = String::from_utf8_lossy(&args[0]).to_ascii_uppercase();
    match args.get(1) {
        Some(sub) if CONTAINERS.contains(&name.as_str()) => format!("{name}|{}", String::from_utf8_lossy(sub).to_ascii_uppercase()),
        _ => name,
    }
}

/// 只读连接上能不能执行：只放行 COMMAND INFO 标了 readonly（且没标 write）的命令和确定安全的少数命令；
/// 带子命令的按子命令查。拿不到命令信息时只放行名单里的读命令，其余一律拒绝
async fn allowed_read_only(s: &Session, full: &str) -> bool {
    if SAFE.contains(&full) {
        return true;
    }
    let info: Result<Value, _> = s.query(redis::cmd("COMMAND").arg("INFO").arg(full.to_ascii_lowercase())).await;
    if let Ok(Value::Array(items)) = info
        && let Some(Value::Array(spec)) = items.first()
        && let Some(Value::Array(flags) | Value::Set(flags)) = spec.get(2)
    {
        let flags: Vec<String> = flags.iter().map(text).collect();
        return flags.iter().any(|f| f == "readonly") && !flags.iter().any(|f| f == "write");
    }
    READ.contains(&full)
}

pub async fn command(s: &Session, line: &str) -> AppResult<String> {
    let args = split_args(line).map_err(|_| AppError::Db(DbErrorInfo {
        code: "ERR".into(),
        message: "Invalid argument(s): unbalanced quotes".into(),
        detail: None,
        hint: None,
        position: None,
    }))?;
    let Some(name) = args.first() else { return Err(AppError::Invalid(Reason::EmptySql)) };
    let name = String::from_utf8_lossy(name).to_ascii_uppercase();
    if matches!(name.as_str(), "SELECT" | "SUBSCRIBE" | "PSUBSCRIBE" | "SSUBSCRIBE" | "MONITOR" | "QUIT" | "RESET") {
        // 会话按库号固定，切库请用上方的库选择；订阅类命令会占住连接
        return Err(AppError::Db(DbErrorInfo {
            code: "ERR".into(),
            message: format!("{name} is not supported in this console"),
            detail: None,
            hint: None,
            position: None,
        }));
    }
    if s.config.read_only && !allowed_read_only(s, &full_name(&args)).await {
        return Err(AppError::Invalid(Reason::ReadOnly));
    }
    let mut cmd = redis::cmd(&name);
    for a in &args[1..] {
        cmd.arg(a.as_slice());
    }
    let mut c = s.conn.clone();
    let r: redis::RedisResult<Value> = cmd.query_async(&mut c).await;
    match r {
        // INFO、CLIENT LIST 这类多行文本按原样显示，和 redis-cli 一致
        Ok(Value::BulkString(b)) if b.contains(&b'\n') && std::str::from_utf8(&b).is_ok() => {
            Ok(String::from_utf8_lossy(&b).replace("\r\n", "\n").trim_end().to_string())
        }
        Ok(v) => Ok(format_reply(&v, 0)),
        Err(e) if e.is_io_error() || e.is_connection_dropped() || e.is_timeout() => s.track(Err(e)),
        Err(e) => Ok(format!("(error) {}", e.detail().map(|d| format!("{} {d}", e.code().unwrap_or("ERR"))).unwrap_or_else(|| e.to_string()))),
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
        Value::SimpleString(s) => s.clone(),
        Value::Okay => "OK".into(),
        Value::Int(n) => n.to_string(),
        _ => String::new(),
    }
}

/// 字符串按 redis-cli 的样子加引号并转义不可见字符
fn quoted(b: &[u8]) -> String {
    let mut s = String::from("\"");
    match std::str::from_utf8(b) {
        Ok(t) => {
            for c in t.chars() {
                match c {
                    '"' => s.push_str("\\\""),
                    '\\' => s.push_str("\\\\"),
                    '\n' => s.push_str("\\n"),
                    '\r' => s.push_str("\\r"),
                    '\t' => s.push_str("\\t"),
                    c if c.is_control() => s.push_str(&format!("\\x{:02x}", c as u32)),
                    c => s.push(c),
                }
            }
        }
        Err(_) => {
            for &x in b {
                if x.is_ascii_graphic() || x == b' ' {
                    s.push(x as char);
                } else {
                    s.push_str(&format!("\\x{x:02x}"));
                }
            }
        }
    }
    s.push('"');
    s
}

/// 输出格式与 redis-cli 一致：(nil) / (integer) / "…" / 1) 2) 编号的嵌套列表
pub fn format_reply(v: &Value, indent: usize) -> String {
    let list = |items: Vec<String>| -> String {
        if items.is_empty() {
            return "(empty array)".into();
        }
        let w = items.len().to_string().len();
        items
            .iter()
            .enumerate()
            .map(|(i, it)| {
                let prefix = format!("{:>w$}) ", i + 1);
                let pad = " ".repeat(indent + prefix.len());
                let body = it.replace('\n', &format!("\n{pad}"));
                if i == 0 { format!("{prefix}{body}") } else { format!("{}{prefix}{body}", " ".repeat(indent)) }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    match v {
        Value::Nil => "(nil)".into(),
        Value::Int(n) => format!("(integer) {n}"),
        Value::Double(d) => format!("(double) {d}"),
        Value::Boolean(b) => format!("(boolean) {b}"),
        Value::Okay => "OK".into(),
        Value::SimpleString(s) => s.clone(),
        Value::BulkString(b) => quoted(b),
        Value::VerbatimString { text, .. } => text.clone(),
        Value::BigNumber(n) => format!("(big number) {}", String::from_utf8_lossy(n)),
        Value::Array(items) | Value::Set(items) => list(items.iter().map(|x| format_reply(x, 0)).collect()),
        Value::Map(kv) => list(kv.iter().flat_map(|(k, v)| [format_reply(k, 0), format_reply(v, 0)]).collect()),
        Value::ServerError(e) => format!("(error) {}", e.details().unwrap_or_default()),
        other => format!("{other:?}"),
    }
}

/// 集成测试：MOORING_TEST_REDIS="host:port"，只读，不写任何数据
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_subcommands() {
        let a = |v: &[&str]| v.iter().map(|s| s.as_bytes().to_vec()).collect::<Vec<_>>();
        assert_eq!(full_name(&a(&["config", "set", "x", "y"])), "CONFIG|SET");
        assert_eq!(full_name(&a(&["get", "k"])), "GET");
        assert_eq!(full_name(&a(&["CLIENT"])), "CLIENT");
    }
    use crate::config::{Engine, Env};

    #[test]
    fn splits_and_formats() {
        let a = split_args(r#"SET "a b\n" 'it\'s' x"#).unwrap();
        assert_eq!(a, vec![b"SET".to_vec(), b"a b\n".to_vec(), b"it's".to_vec(), b"x".to_vec()]);
        assert!(split_args(r#"GET "x"#).is_err());
        let v = Value::Array(vec![Value::BulkString(b"a".to_vec()), Value::Int(3), Value::Nil]);
        assert_eq!(format_reply(&v, 0), "1) \"a\"\n2) (integer) 3\n3) (nil)");
    }

    #[tokio::test]
    async fn redis_end_to_end() {
        let Ok(spec) = std::env::var("MOORING_TEST_REDIS") else { return };
        let (h, p) = spec.split_once(':').unwrap();
        let cfg = ConnectionConfig {
            id: "t".into(),
            engine: Engine::Redis,
            name: "t".into(),
            group: "t".into(),
            env: Env::Local,
            host: h.into(),
            port: p.parse().unwrap(),
            user: String::new(),
            database: "3".into(),
            ssl_mode: SslMode::Disable,
            connect_timeout: 5,
            query_timeout: 10,
            max_rows: 1000,
            read_only: true,
            params: vec![],
            srv: false,
            confirm_writes: None,
            op: None,
        };
        let s = connect(&cfg, None).await.unwrap();
        println!("{}", s.server_version);
        let o = overview(&s).await.unwrap();
        println!("{o:?}");
        let page = scan(&s, "0", "*", 200, None).await.unwrap();
        println!("cursor {} total {} got {}", page.cursor, page.total, page.keys.len());
        let mut seen = std::collections::HashSet::new();
        for k in &page.keys {
            if seen.insert(k.kind.clone()) {
                let d = read(&s, &k.key).await.unwrap();
                let j = serde_json::to_string(&d).unwrap();
                println!("{} {} ttl={} enc={:?} len={} :: {}", k.kind, k.key, d.ttl_ms, d.encoding, d.length, &j[..j.len().min(300)]);
            }
        }
        println!("{}", command(&s, "DBSIZE").await.unwrap());
        println!("{}", command(&s, "INFO keyspace").await.unwrap());
        println!("{}", command(&s, "SCAN 0 COUNT 3").await.unwrap());
        assert!(matches!(command(&s, "SET mooring_probe 1").await, Err(AppError::Invalid(Reason::ReadOnly))));
        assert!(matches!(set_string(&s, "mooring_probe", "1", true).await, Err(AppError::Invalid(Reason::ReadOnly))));
        println!("{}", command(&s, "NOSUCHCMD").await.unwrap());
    }
}
