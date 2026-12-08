//! 1Password 连接：把 1Password 里「数据库」类型的条目当作连接来源。
//!
//! 连接配置里只记条目引用（账户 / 保险库 / 条目 id）；主机、端口、用户名、数据库、密码
//! 每次建立连接时通过 1Password CLI（`op`）从条目读取，以 1Password 为准。
//! connections.json 里的主机等字段只是显示用的副本，读到新值时顺便更新。
//! 密码默认只留在本进程内存里（缓存）；用户勾选「在本机钥匙串保存」时另存一份到钥匙串。
//! 条目「连接选项」里像密码、令牌的参数一律丢掉，不进 connections.json。
//!
//! 需要用户装好 1Password CLI，并在 1Password 桌面 App 里打开「与 1Password CLI 集成」：
//! 这样 `op` 取数据时由 1Password 弹 Touch ID 授权，Mooring 不经手 1Password 的账户密码。

use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::{ConnectionConfig, Engine, Env, SslMode};
use crate::error::{AppError, AppResult, Reason};

/// 连接对应的 1Password 条目
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpRef {
    /// 账户 id（`op account list` 的 account_uuid），传给 `--account`
    pub account: String,
    pub vault: String,
    pub item: String,
    /// 下面两项只用于显示
    pub title: String,
    pub vault_name: String,
    /// 用户选择在本机钥匙串保存一份密码：启动后连接不用再找 1Password 授权。
    /// 代价是在 1Password 里撤销权限后，本机副本仍然能连
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub persist: bool,
    /// 通过「关联整个保险库」自动加入的连接：同步时条目没了就移除
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub linked_vault: bool,
}

impl OpRef {
    pub fn same_item(&self, other: &Self) -> bool {
        self.account == other.account && self.vault == other.vault && self.item == other.item
    }
}

/// 关联的整个保险库：里面的数据库条目自动成为连接（见 commands.rs 的同步）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkedVault {
    pub account: String,
    pub vault: String,
    pub vault_name: String,
    /// 自动加入的连接放进这个分组
    pub group: String,
    /// 自动加入的连接是否在本机钥匙串保存密码
    #[serde(default)]
    pub persist: bool,
    /// 分组是关联时新建的（不是用户原有的分组）：取消关联后空了可以删掉
    #[serde(default)]
    pub created_group: bool,
    /// 清理尚未完成。保留关联供重试，同步期间不要重新导入这些连接。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_unlink: Option<UnlinkMode>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UnlinkMode {
    /// 保留地址，删除密码和 1Password 引用。
    Detach,
    /// 改为单独关联各个条目。
    LinkItems,
    /// 删除连接和本机密码。
    Delete,
}

/// 条目里和连接有关的字段
#[derive(Debug, Clone, Default)]
pub struct Creds {
    db_type: String,
    host: String,
    port: Option<u16>,
    user: String,
    database: String,
    options: String,
    pub password: Option<String>,
}

// ---------------- 调用 op ----------------

/// 从程序坞打开的 App 拿不到终端里的 PATH，先找常见的安装位置
fn op_path() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "op.exe" } else { "op" };
    let fixed = ["/opt/homebrew/bin/op", "/usr/local/bin/op", "/usr/bin/op"].map(PathBuf::from);
    let from_path = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).map(|d| d.join(exe)).collect::<Vec<_>>())
        .unwrap_or_default();
    fixed.into_iter().chain(from_path).find(|p| p.is_file())
}

/// 1Password 弹 Touch ID 时要等用户操作，给足时间
const OP_TIMEOUT: Duration = Duration::from_secs(120);

async fn run(args: &[&str]) -> AppResult<Vec<u8>> {
    run_with_input(args, None).await
}

/// 跑 op；input 给了就写进它的标准输入（`op item get -` 批量读取用）
async fn run_with_input(args: &[&str], input: Option<Vec<u8>>) -> AppResult<Vec<u8>> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    let path = op_path().ok_or(AppError::Invalid(Reason::OpNotInstalled))?;
    let mut child = tokio::process::Command::new(path)
        .args(args)
        .args(["--format", "json"])
        // macOS 不让别的 App（这里是 Mooring 调起的 op）读 1Password 的数据文件夹，op 读不到它的设置文件，
        // 就当作没开「与 1Password CLI 集成」、报没有账户。直接告诉它集成已开，它会去连 1Password 申请授权
        .env("OP_BIOMETRIC_UNLOCK_ENABLED", "true")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        // 写完关掉，op 才知道输入结束
        tokio::spawn(async move {
            let _ = stdin.write_all(&data).await;
        });
    }
    let out = match tokio::time::timeout(OP_TIMEOUT, child.wait_with_output()).await {
        Ok(r) => r?,
        Err(_) => return Err(AppError::OnePassword("timed out waiting for 1Password".into())),
    };
    if !out.status.success() {
        return Err(AppError::OnePassword(clean_stderr(&String::from_utf8_lossy(&out.stderr))));
    }
    Ok(out.stdout)
}

/// op 的错误输出形如 "[ERROR] 2026/12/08 10:00:00 could not ..."，去掉前缀
fn clean_stderr(s: &str) -> String {
    let line = s.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    let line = line.strip_prefix("[ERROR]").map(str::trim_start).unwrap_or(line);
    // 日期和时间两段
    let mut rest = line;
    for _ in 0..2 {
        if let Some((head, tail)) = rest.split_once(' ')
            && head.chars().all(|c| c.is_ascii_digit() || c == '/' || c == ':')
        {
            rest = tail;
        }
    }
    if rest.is_empty() { "1Password CLI failed".into() } else { rest.to_string() }
}

/// 1Password CLI 的安装位置和版本，设置页显示用
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpStatus {
    pub path: Option<String>,
    pub version: Option<String>,
}

pub async fn status() -> OpStatus {
    let Some(path) = op_path() else { return OpStatus { path: None, version: None } };
    let out = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(&path).arg("--version").stdin(std::process::Stdio::null()).kill_on_drop(true).output(),
    )
    .await;
    let version = match out {
        Ok(Ok(o)) if o.status.success() => Some(String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|v| !v.is_empty()),
        _ => None,
    };
    OpStatus { path: Some(path.to_string_lossy().into_owned()), version }
}

/// 1Password CLI 的安装说明，界面上「安装说明」打开这个页面
pub const CLI_DOCS: &str = "https://developer.1password.com/docs/cli/get-started/";

// ---------------- 账户与条目列表 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpAccount {
    pub id: String,
    pub url: String,
    pub email: String,
}

#[derive(Deserialize)]
struct RawAccount {
    #[serde(default)]
    url: String,
    #[serde(default)]
    email: String,
    #[serde(default)]
    account_uuid: String,
}

pub async fn accounts() -> AppResult<Vec<OpAccount>> {
    let raw: Vec<RawAccount> = serde_json::from_slice(&run(&["account", "list"]).await?)?;
    Ok(raw
        .into_iter()
        .filter(|a| !a.account_uuid.is_empty())
        .map(|a| OpAccount { id: a.account_uuid, url: a.url, email: a.email })
        .collect())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpItemSummary {
    pub id: String,
    pub title: String,
    pub vault: String,
    pub vault_name: String,
    /// 数据库条目的附加信息就是服务器地址，列表里显示用
    pub host: String,
}

#[derive(Deserialize)]
struct RawVault {
    id: String,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct RawSummary {
    id: String,
    #[serde(default)]
    title: String,
    vault: RawVault,
    #[serde(default)]
    additional_information: String,
}

/// 账户里所有「数据库」类型的条目
pub async fn items(account: &str) -> AppResult<Vec<OpItemSummary>> {
    list_items(&["item", "list", "--categories", "Database", "--account", account]).await
}

/// 列表接口不给数据库类型：批量读几个不敏感的字段（类型、地址、端口、连接选项，不含密码）来认类型，
/// 只为在列表里显示图标。条目多时要好几秒，所以和列表分开取。返回 条目 ID → 类型（认不出的不在里面）
pub async fn item_engines(account: &str) -> AppResult<std::collections::HashMap<String, Engine>> {
    let args = ["item", "list", "--categories", "Database", "--account", account];
    let raw = run(&args).await?;
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(Default::default());
    }
    let list: Vec<RawSummary> = serde_json::from_slice(&raw)?;
    let out = run_with_input(&["item", "get", "-", "--account", account, "--fields", "database_type,hostname,port,options"], Some(raw)).await?;
    let by_ref = engines_by_ref(&out);
    Ok(list
        .into_iter()
        .filter_map(|r| by_ref.get(&(r.vault.name, r.title)).copied().flatten().map(|e| (r.id, e)))
        .collect())
}

/// 解析 `op item get - --fields …` 的输出：每个条目一个字段数组，前后相接（不是一个 JSON 数组），
/// 而且不带条目 ID、顺序也不保证，只能按引用里的「保险库名/条目名」对回去；重名的对不上，算认不出
fn engines_by_ref(out: &[u8]) -> std::collections::HashMap<(String, String), Option<Engine>> {
    use std::collections::HashMap;
    let mut map: HashMap<(String, String), Option<Engine>> = HashMap::new();
    let mut dupes = std::collections::HashSet::new();
    for value in serde_json::Deserializer::from_slice(out).into_iter::<serde_json::Value>().map_while(Result::ok) {
        let fields: Vec<RawRefField> = match value {
            serde_json::Value::Array(_) => serde_json::from_value(value).unwrap_or_default(),
            other => serde_json::from_value(other).map(|f| vec![f]).unwrap_or_default(),
        };
        let Some(key) = fields.first().and_then(|f| parse_ref(&f.reference)) else { continue };
        let get = |id: &str| fields.iter().find(|f| f.id == id).and_then(|f| f.value.clone()).unwrap_or_default();
        let host = get("hostname");
        let a = parse_address(host.trim());
        let port = get("port").trim().parse().ok().or(a.port);
        let engine = detect_engine(&get("database_type").to_lowercase(), a.scheme, &get("options"), port);
        if map.insert(key.clone(), engine).is_some() {
            dupes.insert(key);
        }
    }
    for k in dupes {
        map.insert(k, None);
    }
    map
}

#[derive(Deserialize, Default)]
struct RawRefField {
    #[serde(default)]
    id: String,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    reference: String,
}

/// "op://保险库/条目/字段" → (保险库, 条目)
fn parse_ref(r: &str) -> Option<(String, String)> {
    let rest = r.strip_prefix("op://")?;
    let (rest, _field) = rest.rsplit_once('/')?;
    let (vault, title) = rest.split_once('/')?;
    Some((vault.to_string(), title.to_string()))
}

/// 一个保险库里的「数据库」条目
pub async fn vault_items(account: &str, vault: &str) -> AppResult<Vec<OpItemSummary>> {
    list_items(&["item", "list", "--categories", "Database", "--vault", vault, "--account", account]).await
}

/// 保险库不存在或已经没有访问权限（被移出共享保险库）时 op 的报错
/// 官方文档没给出原文，按常见说法匹配；认不出来时同步只报错、不删连接，不会误删
pub fn is_vault_gone(e: &AppError) -> bool {
    let AppError::OnePassword(m) = e else { return false };
    let m = m.to_lowercase();
    m.contains("isn't a vault")
        || (m.contains("vault")
            && ["not found", "doesn't exist", "does not exist", "no vault", "no access", "don't have access", "doesn't have access"]
                .iter()
                .any(|p| m.contains(p)))
}

async fn list_items(args: &[&str]) -> AppResult<Vec<OpItemSummary>> {
    let out = run(args).await?;
    // 一个条目都没有时 op 输出空串
    if out.iter().all(u8::is_ascii_whitespace) {
        return Ok(vec![]);
    }
    let raw: Vec<RawSummary> = serde_json::from_slice(&out)?;
    let mut list: Vec<OpItemSummary> = raw
        .into_iter()
        .map(|r| OpItemSummary {
            id: r.id,
            title: r.title,
            vault: r.vault.id,
            vault_name: r.vault.name,
            host: r.additional_information,
        })
        .collect();
    list.sort_by(|a, b| a.vault_name.cmp(&b.vault_name).then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase())));
    Ok(list)
}

// ---------------- 读取条目 ----------------

#[derive(Deserialize)]
struct RawField {
    #[serde(default)]
    id: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    value: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct RawItem {
    #[serde(default)]
    title: String,
    vault: RawVault,
    #[serde(default)]
    fields: Vec<RawField>,
}

fn parse_item(raw: RawItem) -> (Creds, String, String) {
    // 先按内置字段 id 找，再按标签找（自定义的条目）
    let get = |id: &str, labels: &[&str]| -> String {
        let by_id = raw.fields.iter().find(|f| f.id == id);
        let by_label = || raw.fields.iter().find(|f| labels.iter().any(|l| f.label.eq_ignore_ascii_case(l)));
        let v = by_id.or_else(by_label).and_then(|f| f.value.as_ref());
        match v {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(serde_json::Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        }
    };
    // 密码首尾的空格也可能是密码的一部分，原样保留；其余字段去掉首尾空白
    let password = get("password", &["password"]);
    let get = |id: &str, labels: &[&str]| get(id, labels).trim().to_string();
    let creds = Creds {
        db_type: get("database_type", &["type"]).to_lowercase(),
        host: get("hostname", &["server", "host", "hostname"]),
        port: get("port", &["port"]).parse().ok(),
        user: get("username", &["username", "user"]),
        database: get("database", &["database"]),
        options: get("options", &["connection options", "options"]),
        password: (!password.is_empty()).then_some(password),
    };
    (creds, raw.title, raw.vault.name)
}

async fn fetch(r: &OpRef) -> AppResult<(Creds, String, String)> {
    let out = run(&["item", "get", &r.item, "--vault", &r.vault, "--account", &r.account, "--reveal"]).await?;
    Ok(parse_item(serde_json::from_slice(&out)?))
}

// ---------------- 导入预览 ----------------

/// 选中一个条目后填进新建连接表单的内容；不含密码，只告诉界面有没有
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpPreview {
    pub source: OpRef,
    /// 认不出来时为 None，由用户在表单里选
    pub engine: Option<Engine>,
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub database: String,
    pub ssl_mode: Option<SslMode>,
    pub params: Vec<(String, String)>,
    pub srv: bool,
    pub has_password: bool,
    /// 按条目名、保险库名和主机猜的环境；导入时预先选上，用户可以改
    pub env: Env,
    /// 建议默认只读：生产环境，或者认不出环境的远程库（宁可多点一下开关，也不误写生产库）
    pub read_only: bool,
}

pub async fn preview(account: &str, vault: &str, item: &str) -> AppResult<OpPreview> {
    let mut source = OpRef {
        account: account.into(),
        vault: vault.into(),
        item: item.into(),
        title: String::new(),
        vault_name: String::new(),
        persist: false,
        linked_vault: false,
    };
    let (c, title, vault_name) = fetch(&source).await?;
    let t = Target::of(&c);
    let named = named_env(&title, &vault_name, &t.host);
    let env = named.unwrap_or(Env::Dev);
    source.title = title;
    source.vault_name = vault_name;
    let engine = detect_engine(&c.db_type, t.scheme.as_deref(), &c.options, t.port);
    Ok(OpPreview {
        source,
        engine,
        host: t.host,
        port: t.port,
        user: c.user,
        database: t.database,
        ssl_mode: t.ssl,
        // 认不出类型时先不带参数，用户选了类型再自己填
        params: engine.map(|e| safe_params(e, &t.params)).unwrap_or_default(),
        srv: t.srv,
        has_password: c.password.is_some(),
        env,
        read_only: matches!(named, None | Some(Env::Prod)),
    })
}

/// 能从条目名、保险库名或本机地址认出的环境；认不出时为 None（导入时当开发环境，默认只读）
pub fn named_env(title: &str, vault_name: &str, host: &str) -> Option<Env> {
    let t = format!("{title} {vault_name}").to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| t.contains(w));
    if has(&["prod", "生产", "正式", "線上", "线上"]) {
        Some(Env::Prod)
    } else if has(&["staging", "stage", "pre", "预发", "預發", "uat"]) {
        Some(Env::Pre)
    } else if has(&["test", "qa", "测试", "測試"]) {
        Some(Env::Test)
    } else if matches!(host, "localhost" | "127.0.0.1" | "::1") {
        Some(Env::Local)
    } else {
        None
    }
}

/// 条目里的地址和传输设置，整理成连接配置要用的样子。
/// 「服务器」里可能填的是完整地址（mongodb+srv://u@h/db?x=1）：协议决定加密和 SRV，
/// 地址里的端口、库名、参数在条目没单独填时用上；单独填的字段优先
struct Target {
    scheme: Option<String>,
    host: String,
    port: Option<u16>,
    database: String,
    /// 条目明确要求的加密方式（选项里写了，或地址协议要求加密）；None 表示条目没说
    ssl: Option<SslMode>,
    srv: bool,
    params: Vec<(String, String)>,
}

impl Target {
    fn of(c: &Creds) -> Self {
        let a = parse_address(&c.host);
        // 地址里的参数在前，「连接选项」在后：同名的以连接选项为准
        let options = [a.query.as_str(), c.options.as_str()].join("&");
        let (ssl, params) = parse_options(&options);
        let scheme = a.scheme.map(str::to_lowercase);
        // 地址协议要求加密时默认校验证书；只有条目里明确写了 sslmode 等才按它来
        let tls_scheme = matches!(scheme.as_deref(), Some("rediss" | "mongodb+srv"));
        Self {
            srv: scheme.as_deref() == Some("mongodb+srv"),
            ssl: ssl.or(tls_scheme.then_some(SslMode::VerifyFull)),
            scheme,
            host: a.host,
            port: c.port.or(a.port),
            database: if c.database.is_empty() { a.database } else { c.database.clone() },
            params,
        }
    }
}

struct Address<'a> {
    scheme: Option<&'a str>,
    host: String,
    port: Option<u16>,
    database: String,
    query: String,
}

/// 解析「服务器」字段；不带协议时原样当主机
fn parse_address(s: &str) -> Address<'_> {
    let plain = Address { scheme: None, host: s.to_string(), port: None, database: String::new(), query: String::new() };
    let Some((scheme, rest)) = s.split_once("://") else { return plain };
    let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    // 去掉用户信息（user:pass@），密码以条目的密码字段为准
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    // 多主机（MongoDB 副本集 h1:27017,h2:27018）整串当主机，端口在里面
    let (host, port) = if hostport.contains(',') {
        (hostport, None)
    } else if let Some(v6) = hostport.strip_prefix('[') {
        let (h, tail) = v6.split_once(']').unwrap_or((v6, ""));
        (h, tail.strip_prefix(':').and_then(|p| p.parse().ok()))
    } else {
        match hostport.rsplit_once(':') {
            Some((h, p)) if p.parse::<u16>().is_ok() => (h, p.parse().ok()),
            _ => (hostport, None),
        }
    };
    Address {
        scheme: Some(scheme),
        host: host.to_string(),
        port,
        database: percent_decode(path.trim_end_matches('/')),
        query: query.to_string(),
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}


/// 1Password 的数据库类型里没有 Redis 和 MongoDB（只有 PostgreSQL、MySQL、Oracle… 和「其他」），
/// 这些情况按地址协议、连接选项里的关键字、端口猜
fn detect_engine(db_type: &str, scheme: Option<&str>, options: &str, port: Option<u16>) -> Option<Engine> {
    match db_type {
        "postgresql" => return Some(Engine::Postgres),
        "mysql" => return Some(Engine::Mysql),
        _ => {}
    }
    let by_word = |s: &str| {
        let s = s.to_lowercase();
        if s.contains("mongo") {
            Some(Engine::Mongo)
        } else if s.contains("redis") || s.contains("valkey") {
            Some(Engine::Redis)
        } else if s.contains("postgres") {
            Some(Engine::Postgres)
        } else if s.contains("mysql") || s.contains("mariadb") {
            Some(Engine::Mysql)
        } else {
            None
        }
    };
    scheme
        .and_then(by_word)
        .or_else(|| by_word(options))
        .or_else(|| by_word(db_type))
        .or(match port {
            Some(5432) => Some(Engine::Postgres),
            Some(3306) => Some(Engine::Mysql),
            Some(6379 | 6380) => Some(Engine::Redis),
            Some(27017) => Some(Engine::Mongo),
            _ => None,
        })
}

/// 「连接选项」按 key=value 解析（& ; 空白分隔）；SSL 相关的转成加密模式，其余当作连接参数
fn parse_options(options: &str) -> (Option<SslMode>, Vec<(String, String)>) {
    let mut ssl = None;
    let mut params = Vec::new();
    for pair in options.split(['&', ';', '\n', ' ', '\t']).filter(|s| !s.is_empty()) {
        let Some((k, v)) = pair.split_once('=') else { continue };
        let (k, v) = (k.trim(), v.trim());
        match k.to_lowercase().replace('_', "-").as_str() {
            "sslmode" | "ssl-mode" => {
                ssl = match v.to_lowercase().replace('_', "-").as_str() {
                    "disable" | "disabled" => Some(SslMode::Disable),
                    "prefer" | "preferred" | "allow" => Some(SslMode::Prefer),
                    "require" | "required" => Some(SslMode::Require),
                    "verify-full" | "verify-ca" | "verify-identity" => Some(SslMode::VerifyFull),
                    _ => ssl,
                }
            }
            "ssl" | "tls" => {
                // 只说「开加密」时按校验证书处理；不校验要明确写 sslmode=require
                ssl = match v.to_lowercase().as_str() {
                    "true" | "1" | "on" => Some(SslMode::VerifyFull),
                    "false" | "0" | "off" => Some(SslMode::Disable),
                    _ => ssl,
                }
            }
            // 只用来认数据库类型
            "" | "engine" | "type" => {}
            // 证书校验相关的由加密方式决定，不当普通参数带过去（以免悄悄关掉校验）
            "tlsallowinvalidcertificates" | "tlsallowinvalidhostnames" | "tlsinsecure" => {}
            // 像密码、令牌的参数会明文写进 connections.json，不要
            key if is_secret_param(key) => {}
            _ => {
                params.retain(|(old, _): &(String, String)| !old.eq_ignore_ascii_case(k));
                params.push((k.to_string(), v.to_string()));
            }
        }
    }
    (ssl, params)
}

/// 1Password 连接只保留各数据库实际用到、且不含凭据的参数（名单制）：
/// 条目里的自定义参数可能是任意内容，靠参数名猜不全，不在名单里的一律不落盘。
/// PostgreSQL 只用 application_name；MySQL、Redis 不用连接参数；MongoDB 拼进连接地址，只放行常用的非敏感选项
pub fn safe_params(engine: Engine, params: &[(String, String)]) -> Vec<(String, String)> {
    const MONGO: [&str; 26] = [
        "authSource", "authMechanism", "replicaSet", "readPreference", "readPreferenceTags", "maxStalenessSeconds",
        "readConcernLevel", "w", "wtimeoutMS", "journal", "retryWrites", "retryReads", "directConnection", "appName",
        "maxPoolSize", "minPoolSize", "maxIdleTimeMS", "connectTimeoutMS", "socketTimeoutMS", "serverSelectionTimeoutMS",
        "heartbeatFrequencyMS", "localThresholdMS", "compressors", "zlibCompressionLevel", "loadBalanced", "srvServiceName",
    ];
    let allowed: &[&str] = match engine {
        Engine::Postgres => &["application_name"],
        Engine::Mongo => &MONGO,
        Engine::Mysql | Engine::Redis => &[],
    };
    params
        .iter()
        .filter_map(|(k, v)| {
            let name = allowed.iter().find(|a| a.eq_ignore_ascii_case(k))?;
            (!is_secret_param(k)).then(|| ((*name).to_string(), v.clone()))
        })
        .collect()
}

/// 参数名看起来是凭据（password、sslpassword、token、secret、私钥…）
fn is_secret_param(key: &str) -> bool {
    let k = key.to_lowercase().replace(['-', '_'], "");
    ["pass", "pwd", "secret", "token", "credential", "apikey", "privatekey", "sslkey", "authmechanismproperties"]
        .iter()
        .any(|w| k.contains(w))
}

// ---------------- 建立连接时取用 ----------------

/// 内存里的密码最多留这么久，和 1Password CLI 授权的最长时间一样；过了就回 1Password 重新取（顺带确认授权还在）
const CACHE_TTL: Duration = Duration::from_secs(12 * 60 * 60);

pub struct Cached {
    pub creds: Creds,
    source: OpRef,
    at: std::time::Instant,
    wall: std::time::SystemTime,
}

impl Cached {
    pub fn usable_for(&self, source: &OpRef) -> bool {
        self.source.same_item(source) && !self.stale()
    }

    /// 过期，或者电脑睡眠过：macOS 上 Instant 睡眠时不走，墙上时间会走，两者差出一截就是睡过
    fn stale(&self) -> bool {
        let up = self.at.elapsed();
        let wall = self.wall.elapsed().unwrap_or_default();
        up >= CACHE_TTL || wall.saturating_sub(up) > Duration::from_secs(60)
    }
}

static FETCHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 凭据由已验证的连接保管。CLI 请求本身不写缓存，过时请求返回后也无法恢复旧缓存。
pub async fn creds(r: &OpRef) -> AppResult<Cached> {
    let _turn = FETCHING.lock().await;
    let (creds, _, _) = fetch(r).await?;
    Ok(Cached {
        creds,
        source: r.clone(),
        at: std::time::Instant::now(),
        wall: std::time::SystemTime::now(),
    })
}

/// 用条目里的值覆盖连接配置，再整体校验一遍。
/// 新导入连接的 TLS 默认值，与新建连接对话框一致
pub fn default_ssl(engine: Engine) -> SslMode {
    match engine {
        Engine::Postgres => SslMode::Prefer,
        _ => SslMode::Disable,
    }
}

pub fn apply(cfg: &mut ConnectionConfig, c: &Creds) -> AppResult<()> {
    let t = Target::of(c);
    let port = t.port.unwrap_or_else(|| cfg.engine.default_port());
    let srv = cfg.engine == Engine::Mongo && t.srv;
    let moved = cfg.host != t.host || cfg.port != port || cfg.srv != srv;
    if moved {
        // 换了目标：TLS 按新导入的默认值，但原来要求加密的不降级（新目标没开 TLS 会报错，而不是悄悄明文连）。
        // 只适用于旧目标的本地参数一并丢弃。条目里写明的 TLS 设置在下面覆盖。
        cfg.ssl_mode = match cfg.ssl_mode {
            keep @ (SslMode::Require | SslMode::VerifyFull) => keep,
            _ => default_ssl(cfg.engine),
        };
        cfg.params.clear();
    }
    cfg.host = t.host;
    cfg.port = port;
    cfg.user = c.user.clone();
    cfg.database = t.database;
    if let Some(ssl) = t.ssl {
        cfg.ssl_mode = ssl;
    }
    cfg.srv = srv;
    for (k, v) in t.params {
        cfg.params.retain(|(old, _)| !old.eq_ignore_ascii_case(&k));
        cfg.params.push((k, v));
    }
    cfg.params = safe_params(cfg.engine, &cfg.params);
    cfg.validate()
}

/// 认证失败：可能是 1Password 里的密码改过了，缓存过期
pub fn is_auth_error(e: &AppError) -> bool {
    match e {
        AppError::Db(d) => matches!(
            d.code.as_str(),
            // PostgreSQL / MySQL / Redis / MongoDB
            "28P01" | "28000" | "1045" | "WRONGPASS" | "NOAUTH" | "AuthenticationFailed" | "18"
        ),
        AppError::Connection(m) => {
            let m = m.to_lowercase();
            m.contains("authentication failed") || m.contains("password authentication") || m.contains("access denied")
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_item_fields() {
        let raw: RawItem = serde_json::from_str(
            r#"{"title":"prod-db","vault":{"id":"v1","name":"Work"},"fields":[
                {"id":"database_type","label":"type","value":"postgresql"},
                {"id":"hostname","label":"server","value":"db.example.com"},
                {"id":"port","label":"port","value":"6543"},
                {"id":"database","label":"database","value":"app"},
                {"id":"username","label":"username","value":"alice"},
                {"id":"password","label":"password","value":"s3cret"},
                {"id":"options","label":"connection options","value":"sslmode=require application_name=x"}
            ]}"#,
        )
        .unwrap();
        let (c, title, vault) = parse_item(raw);
        assert_eq!((title.as_str(), vault.as_str()), ("prod-db", "Work"));
        assert_eq!(c.host, "db.example.com");
        assert_eq!(c.port, Some(6543));
        assert_eq!(c.password.as_deref(), Some("s3cret"));
        assert_eq!(detect_engine(&c.db_type, None, &c.options, c.port), Some(Engine::Postgres));
        let (ssl, params) = parse_options(&c.options);
        assert_eq!(ssl, Some(SslMode::Require));
        assert_eq!(params, vec![("application_name".to_string(), "x".to_string())]);
    }

    #[test]
    fn detects_engines_missing_from_1password() {
        assert_eq!(detect_engine("other", Some("mongodb+srv"), "", None), Some(Engine::Mongo));
        assert_eq!(detect_engine("other", None, "engine=redis", None), Some(Engine::Redis));
        assert_eq!(detect_engine("other", None, "", Some(27017)), Some(Engine::Mongo));
        assert_eq!(detect_engine("oracle", None, "", Some(1521)), None);
    }

    fn creds(host: &str, options: &str) -> Creds {
        Creds { host: host.into(), options: options.into(), ..Default::default() }
    }

    #[test]
    fn parses_full_addresses() {
        let t = Target::of(&creds("mongodb+srv://u:p@cluster0.x.net/my%20db?authSource=admin&tls=true", ""));
        assert_eq!((t.host.as_str(), t.port, t.database.as_str(), t.srv), ("cluster0.x.net", None, "my db", true));
        assert_eq!(t.ssl, Some(SslMode::VerifyFull));
        assert_eq!(t.params, vec![("authSource".to_string(), "admin".to_string())]);
        let t = Target::of(&creds("postgres://db.example.com:6543/app", ""));
        assert_eq!((t.host.as_str(), t.port, t.database.as_str(), t.ssl), ("db.example.com", Some(6543), "app", None));
        let t = Target::of(&creds("mongodb://h1:27017,h2:27018/kp?replicaSet=rs0", ""));
        assert_eq!((t.host.as_str(), t.port), ("h1:27017,h2:27018", None));
        let t = Target::of(&creds("redis://[::1]:6380", ""));
        assert_eq!((t.host.as_str(), t.port), ("::1", Some(6380)));
        assert_eq!(Target::of(&creds("rediss://cache.example.com", "")).ssl, Some(SslMode::VerifyFull));
        // 单独填的字段优先
        let mut c = creds("postgres://h:1111/a", "");
        c.port = Some(2222);
        c.database = "b".into();
        let t = Target::of(&c);
        assert_eq!((t.port, t.database.as_str()), (Some(2222), "b"));
        // 明确写了 sslmode=require 才不校验证书
        assert_eq!(Target::of(&creds("mongodb+srv://c.x.net", "sslmode=require")).ssl, Some(SslMode::Require));
    }

    #[test]
    fn changed_endpoint_keeps_required_tls_and_uses_the_engine_port() {
        let mut cfg: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "test", "name": "Db", "group": "Test", "env": "dev", "engine": "mongo",
            "host": "old.example", "port": 27018, "user": "", "database": "",
            "sslMode": "disable", "connectTimeout": 10, "queryTimeout": 0, "maxRows": 10,
            "readOnly": true, "params": [["authSource", "old"]]
        })).unwrap();
        let c = creds("mongodb://new.example/db", "");
        apply(&mut cfg, &c).unwrap();
        // 原来不加密：按新导入的默认值
        assert_eq!((cfg.host.as_str(), cfg.port, cfg.ssl_mode), ("new.example", 27017, SslMode::Disable));
        assert!(cfg.params.is_empty());
        // 原来要求加密：换主机后仍然要求，不降级
        cfg.ssl_mode = SslMode::VerifyFull;
        apply(&mut cfg, &creds("mongodb://other.example/db", "")).unwrap();
        assert_eq!(cfg.ssl_mode, SslMode::VerifyFull);
        // 条目写明的设置优先
        apply(&mut cfg, &creds("mongodb://third.example/db?tls=false", "")).unwrap();
        assert_eq!(cfg.ssl_mode, SslMode::Disable);
        // PG 原来 prefer，换主机后还是 prefer
        cfg.engine = Engine::Postgres;
        cfg.ssl_mode = SslMode::Prefer;
        let mut c = creds("postgres://pg.example/db", "");
        c.user = "u".into();
        apply(&mut cfg, &c).unwrap();
        assert_eq!((cfg.port, cfg.ssl_mode), (5432, SslMode::Prefer));
    }

    #[test]
    fn drops_secret_options() {
        let (_, params) =
            parse_options("password=x&sslpassword=y&api_token=z&client_secret=s&authMechanismProperties=AWS_SESSION_TOKEN:t&tlsInsecure=true&application_name=a");
        assert_eq!(params, vec![("application_name".to_string(), "a".to_string())]);
        let p = |k: &str, v: &str| (k.to_string(), v.to_string());
        let all = vec![p("authsource", "admin"), p("application_name", "x"), p("sslcert", "/k"), p("whatever", "s3cret")];
        assert_eq!(safe_params(Engine::Mongo, &all), vec![p("authSource", "admin")]);
        assert_eq!(safe_params(Engine::Postgres, &all), vec![p("application_name", "x")]);
        assert!(safe_params(Engine::Mysql, &all).is_empty());
    }

    #[test]
    fn keeps_password_whitespace() {
        let raw: RawItem = serde_json::from_str(
            r#"{"title":"t","vault":{"id":"v","name":"V"},"fields":[{"id":"password","label":"password","value":" p w "},{"id":"hostname","label":"server","value":" h "}]}"#,
        )
        .unwrap();
        let (c, _, _) = parse_item(raw);
        assert_eq!(c.password.as_deref(), Some(" p w "));
        assert_eq!(c.host, "h");
    }

    #[test]
    fn recognizes_lost_vaults() {
        let e = |m: &str| AppError::OnePassword(m.into());
        assert!(is_vault_gone(&e("\"DB-Prod\" isn't a vault in this account. Specify the vault with its UUID or name.")));
        assert!(is_vault_gone(&e("vault not found")));
        assert!(!is_vault_gone(&e("authorization timeout")));
        assert!(!is_vault_gone(&e("item not found")));
    }

    #[test]
    fn engines_from_batch_fields() {
        let out = br#"[{"id":"database_type","value":"other","reference":"op://T/kp-atlas/type"},{"id":"hostname","value":"mongodb+srv://c.example.net","reference":"op://T/kp-atlas/server"}]
[{"id":"database_type","value":"postgresql","reference":"op://T/pg/type"}]
[{"id":"database_type","value":"oracle","reference":"op://T/ora/type"}]
[{"id":"database_type","value":"mysql","reference":"op://T/dup/type"}]
[{"id":"database_type","value":"postgresql","reference":"op://T/dup/type"}]"#;
        let m = engines_by_ref(out);
        let k = |t: &str| ("T".to_string(), t.to_string());
        assert_eq!(m[&k("kp-atlas")], Some(Engine::Mongo));
        assert_eq!(m[&k("pg")], Some(Engine::Postgres));
        assert_eq!(m[&k("ora")], None);
        assert_eq!(m[&k("dup")], None);
    }

    #[test]
    fn cleans_op_errors() {
        assert_eq!(
            clean_stderr("[ERROR] 2026/12/08 10:00:00 \"x\" isn't an item in the \"Work\" vault\n"),
            "\"x\" isn't an item in the \"Work\" vault"
        );
    }
}
