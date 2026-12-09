//! MongoDB：库和集合列表、文档查询与编辑、聚合预览、索引、结构分析。
//!
//! 一个连接一个 mongodb::Client：驱动自己维护连接池和副本集拓扑，不需要按库或用途分会话。
//! 文档在前后端之间用 Canonical Extended JSON 传递，类型（ObjectId、Date、Decimal128、Int32 / Int64 / Double）不会丢；
//! 前端负责把 mongosh 写法（ObjectId("…")、ISODate("…")、不带引号的键）转成 Extended JSON。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use futures_util::TryStreamExt;
use futures_util::future::join_all;
use mongodb::bson::{Bson, Document, doc};
use mongodb::error::{ErrorKind, WriteFailure};
use mongodb::options::ClientOptions;
use mongodb::{Client, Collection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{ConnectionConfig, SslMode};
use crate::error::{AppError, AppResult, DbErrorInfo, Reason};

pub struct Session {
    client: Client,
    pub server_version: String,
    pub topology: Topology,
    pub config: ConnectionConfig,
}

/// 部署形态，界面上显示成“副本集 3 节点”“Atlas 副本集”这样
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Topology {
    /// standalone / replicaSet / sharded
    pub kind: &'static str,
    pub set_name: Option<String>,
    pub members: u32,
    pub atlas: bool,
    pub read_preference: String,
}

impl From<mongodb::error::Error> for AppError {
    fn from(e: mongodb::error::Error) -> Self {
        let db = |code: String, message: String| {
            AppError::Db(DbErrorInfo { code, message, detail: None, hint: None, position: None })
        };
        match e.kind.as_ref() {
            ErrorKind::Command(c) => {
                db(if c.code_name.is_empty() { c.code.to_string() } else { c.code_name.clone() }, c.message.clone())
            }
            ErrorKind::Write(WriteFailure::WriteError(w)) => {
                db(w.code_name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| w.code.to_string()), w.message.clone())
            }
            ErrorKind::Write(WriteFailure::WriteConcernError(w)) => db(w.code_name.clone(), w.message.clone()),
            ErrorKind::InvalidArgument { message, .. } => db("InvalidArgument".into(), message.clone()),
            _ => AppError::Connection(e.to_string()),
        }
    }
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::Db(DbErrorInfo {
        code: "BadValue".into(),
        message: message.into(),
        detail: None,
        hint: None,
        position: None,
    })
}

/// URL 里的用户名、密码、库名按 RFC 3986 转义（只留非保留字符）
fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 加密方式由 ssl_mode 决定，URI 参数里同类的项不再重复
const TLS_PARAMS: [&str; 5] = ["tls", "ssl", "tlsAllowInvalidCertificates", "tlsInsecure", "tlsAllowInvalidHostnames"];

/// 按配置拼出连接串（密码单独传入，不落盘）
pub fn build_uri(cfg: &ConnectionConfig, password: Option<&str>) -> String {
    let scheme = if cfg.srv { "mongodb+srv" } else { "mongodb" };
    let mut auth = String::new();
    if !cfg.user.trim().is_empty() {
        auth.push_str(&enc(cfg.user.trim()));
        if let Some(p) = password.filter(|p| !p.is_empty()) {
            auth.push(':');
            auth.push_str(&enc(p));
        }
        auth.push('@');
    }
    // 标准地址可以写多个节点：h1:27017,h2:27017；没写端口的用配置里的端口
    let hosts = if cfg.srv {
        cfg.host.trim().to_string()
    } else {
        cfg.host
            .split(',')
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(|h| if h.rsplit_once(':').is_some_and(|(_, p)| p.parse::<u16>().is_ok()) { h.to_string() } else { format!("{h}:{}", cfg.port) })
            .collect::<Vec<_>>()
            .join(",")
    };
    let mut q: Vec<String> = Vec::new();
    match cfg.ssl_mode {
        SslMode::Disable => q.push("tls=false".into()),
        SslMode::Require => q.push("tls=true&tlsAllowInvalidCertificates=true".into()),
        SslMode::VerifyFull => q.push("tls=true".into()),
        // 不指定：SRV 地址默认加密并校验证书，标准地址默认不加密
        SslMode::Prefer => {}
    }
    for (k, v) in &cfg.params {
        if !TLS_PARAMS.contains(&k.as_str()) {
            q.push(format!("{}={}", enc(k), enc(v)));
        }
    }
    let db = enc(cfg.database.trim());
    let qs = if q.is_empty() { String::new() } else { format!("?{}", q.join("&")) };
    format!("{scheme}://{auth}{hosts}/{db}{qs}")
}

pub async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> AppResult<Session> {
    let mut opts = ClientOptions::parse(build_uri(cfg, password)).await?;
    let timeout = Duration::from_secs(u64::from(cfg.connect_timeout.max(1)));
    opts.app_name = Some("Mooring".into());
    opts.connect_timeout = Some(timeout);
    opts.server_selection_timeout = Some(timeout);
    let read_preference = cfg
        .params
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("readPreference"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "primary".into());
    let client = Client::with_options(opts)?;
    // hello 不需要权限：顺便确认网络和认证都没问题
    let admin = client.database("admin");
    let hello = admin.run_command(doc! { "hello": 1 }).await?;
    let build = admin.run_command(doc! { "buildInfo": 1 }).await?;
    let kind = if hello.get_str("msg").is_ok_and(|m| m == "isdbgrid") {
        "sharded"
    } else if hello.contains_key("setName") {
        "replicaSet"
    } else {
        "standalone"
    };
    let members = match hello.get_array("hosts") {
        Ok(h) => h.len() + hello.get_array("passives").map(|p| p.len()).unwrap_or(0),
        Err(_) => 1,
    };
    Ok(Session {
        client,
        server_version: build.get_str("version").unwrap_or_default().to_string(),
        topology: Topology {
            kind,
            set_name: hello.get_str("setName").ok().map(str::to_string),
            members: members as u32,
            atlas: cfg.host.split(',').any(|h| h.trim().split(':').next().unwrap_or("").ends_with(".mongodb.net")),
            read_preference,
        },
        config: cfg.clone(),
    })
}

impl Session {
    pub(crate) fn coll(&self, db: &str, coll: &str) -> Collection<Document> {
        self.client.database(db).collection::<Document>(coll)
    }

    /// 查询超时；0 表示不限
    pub(crate) fn max_time(&self) -> Option<Duration> {
        (self.config.query_timeout > 0).then(|| Duration::from_secs(u64::from(self.config.query_timeout)))
    }
}

// ---------------- Extended JSON ----------------

pub(crate) fn to_json(d: Document) -> Value {
    Bson::Document(d).into_canonical_extjson()
}

pub(crate) fn from_json(v: Value) -> AppResult<Bson> {
    Bson::try_from(v).map_err(|e| bad(e.to_string()))
}

/// 前端传来的筛选 / 投影 / 排序：null 或空对象表示没有
fn opt_doc(v: Option<Value>) -> AppResult<Option<Document>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match from_json(v)? {
            Bson::Document(d) if d.is_empty() => Ok(None),
            Bson::Document(d) => Ok(Some(d)),
            _ => Err(AppError::Invalid(Reason::BadDocument)),
        },
    }
}

/// BSON 里的数字可能是 Int32 / Int64 / Double（不同版本、分片返回的不一样）
fn num(d: &Document, key: &str) -> Option<i64> {
    match d.get(key)? {
        Bson::Int32(n) => Some(i64::from(*n)),
        Bson::Int64(n) => Some(*n),
        Bson::Double(n) => Some(*n as i64),
        _ => None,
    }
}

// ---------------- 库、集合、统计 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub name: String,
    pub size: Option<i64>,
    pub empty: bool,
}

pub async fn databases(s: &Session) -> AppResult<Vec<DbInfo>> {
    match s.client.list_databases().authorized_databases(true).await {
        Ok(list) => Ok(list
            .into_iter()
            .map(|d| DbInfo { name: d.name, size: i64::try_from(d.size_on_disk).ok(), empty: d.empty })
            .collect()),
        // 没有 listDatabases 权限时至少列出配置里的默认库
        Err(_) if !s.config.database.trim().is_empty() => {
            Ok(vec![DbInfo { name: s.config.database.trim().to_string(), size: None, empty: false }])
        }
        Err(e) => Err(e.into()),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollInfo {
    pub name: String,
    /// collection / view / timeseries
    pub kind: &'static str,
    /// 估计的文档数（读元数据，不扫描）；视图没有
    pub count: Option<i64>,
}

/// 是不是视图（AI 访问规则用：视图可能从别的集合取数）
pub async fn is_view(s: &Session, db: &str, coll: &str) -> AppResult<bool> {
    let specs: Vec<_> = s.client.database(db).list_collections().filter(doc! { "name": coll }).await?.try_collect().await?;
    Ok(specs.first().is_some_and(|c| matches!(c.collection_type, mongodb::results::CollectionType::View)))
}

pub async fn collections(s: &Session, db: &str) -> AppResult<Vec<CollInfo>> {
    let database = s.client.database(db);
    let specs: Vec<_> = database.list_collections().await?.try_collect().await?;
    let mut out: Vec<CollInfo> = specs
        .into_iter()
        .filter(|c| !c.name.starts_with("system."))
        .map(|c| CollInfo {
            kind: match c.collection_type {
                mongodb::results::CollectionType::View => "view",
                mongodb::results::CollectionType::Timeseries => "timeseries",
                _ => "collection",
            },
            name: c.name,
            count: None,
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    let counts = join_all(out.iter().map(|c| async {
        if c.kind == "view" {
            return None;
        }
        s.coll(db, &c.name).estimated_document_count().await.ok().and_then(|n| i64::try_from(n).ok())
    }))
    .await;
    for (c, n) in out.iter_mut().zip(counts) {
        c.count = n;
    }
    Ok(out)
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollStats {
    pub count: Option<i64>,
    pub size: Option<i64>,
    pub avg_obj_size: Option<i64>,
    pub storage_size: Option<i64>,
    pub nindexes: Option<i64>,
    #[serde(skip)]
    pub index_sizes: HashMap<String, i64>,
}

/// $collStats 的存储统计；分片集合每个分片一条，加起来。视图或没有权限时各项为空
pub async fn stats(s: &Session, db: &str, coll: &str) -> AppResult<CollStats> {
    let rows: Vec<Document> = match s.coll(db, coll).aggregate(vec![doc! { "$collStats": { "storageStats": {} } }]).await {
        Ok(c) => c.try_collect().await.unwrap_or_default(),
        Err(_) => return Ok(CollStats::default()),
    };
    let mut st = CollStats::default();
    for r in rows {
        let Ok(ss) = r.get_document("storageStats") else { continue };
        let add = |a: Option<i64>, b: Option<i64>| match (a, b) {
            (None, None) => None,
            (a, b) => Some(a.unwrap_or(0) + b.unwrap_or(0)),
        };
        st.count = add(st.count, num(ss, "count"));
        st.size = add(st.size, num(ss, "size"));
        st.storage_size = add(st.storage_size, num(ss, "storageSize"));
        st.nindexes = st.nindexes.max(num(ss, "nindexes"));
        if let Ok(sizes) = ss.get_document("indexSizes") {
            for (k, v) in sizes {
                let n = match v {
                    Bson::Int32(n) => i64::from(*n),
                    Bson::Int64(n) => *n,
                    Bson::Double(n) => *n as i64,
                    _ => 0,
                };
                *st.index_sizes.entry(k.clone()).or_default() += n;
            }
        }
    }
    st.avg_obj_size = match (st.size, st.count) {
        (Some(size), Some(n)) if n > 0 => Some(size / n),
        _ => None,
    };
    Ok(st)
}

// ---------------- 查询 ----------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindRequest {
    pub filter: Option<Value>,
    pub projection: Option<Value>,
    pub sort: Option<Value>,
    pub limit: u32,
    #[serde(default)]
    pub skip: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// 用到的索引名（可能多个：$or 的各分支）
    pub indexes: Vec<String>,
    /// 有全集合扫描
    pub collscan: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindResult {
    pub docs: Vec<Value>,
    /// 匹配的文档总数；没有筛选条件时是估计值
    pub total: Option<i64>,
    pub estimated: bool,
    pub elapsed_ms: u64,
    pub plan: Option<Plan>,
}

pub async fn find(s: &Session, db: &str, coll: &str, req: FindRequest) -> AppResult<FindResult> {
    let c = s.coll(db, coll);
    let filter = opt_doc(req.filter)?.unwrap_or_default();
    let projection = opt_doc(req.projection)?;
    let sort = opt_doc(req.sort)?;
    let limit = i64::from(req.limit.clamp(1, s.config.max_rows.max(1)));
    let t = Instant::now();
    let mut find = c.find(filter.clone()).limit(limit).skip(u64::from(req.skip));
    if let Some(p) = &projection {
        find = find.projection(p.clone());
    }
    if let Some(so) = &sort {
        find = find.sort(so.clone());
    }
    if let Some(mt) = s.max_time() {
        find = find.max_time(mt);
    }
    let docs: Vec<Document> = find.await?.try_collect().await?;
    let elapsed_ms = t.elapsed().as_millis() as u64;
    // 总数：没有条件时读估计值（不扫描）；有条件时精确计数，最多算 3 秒，超时就不显示
    let estimated = filter.is_empty();
    let total = if estimated {
        c.estimated_document_count().await.ok()
    } else {
        c.count_documents(filter.clone()).max_time(Duration::from_secs(3)).await.ok()
    }
    .and_then(|n| i64::try_from(n).ok());
    let plan = explain(s, db, coll, filter, sort, limit).await.ok();
    Ok(FindResult { docs: docs.into_iter().map(to_json).collect(), total, estimated, elapsed_ms, plan })
}

/// 只要查询计划（queryPlanner），不真的执行
async fn explain(s: &Session, db: &str, coll: &str, filter: Document, sort: Option<Document>, limit: i64) -> AppResult<Plan> {
    let mut find = doc! { "find": coll, "filter": filter, "limit": limit };
    if let Some(so) = sort {
        find.insert("sort", so);
    }
    let r = s.client.database(db).run_command(doc! { "explain": find, "verbosity": "queryPlanner" }).await?;
    let winning = r.get_document("queryPlanner").and_then(|q| q.get_document("winningPlan")).cloned().unwrap_or_default();
    let mut plan = Plan { indexes: Vec::new(), collscan: false };
    walk_plan(&Bson::Document(winning), &mut plan);
    Ok(plan)
}

fn walk_plan(b: &Bson, plan: &mut Plan) {
    match b {
        Bson::Document(d) => {
            let stage = d.get_str("stage").unwrap_or("");
            if stage == "COLLSCAN" {
                plan.collscan = true;
            }
            let name = if stage == "IDHACK" { Some("_id_") } else if stage.contains("IXSCAN") { d.get_str("indexName").ok() } else { None };
            if let Some(n) = name
                && !plan.indexes.iter().any(|x| x == n)
            {
                plan.indexes.push(n.to_string());
            }
            for v in d.values() {
                walk_plan(v, plan);
            }
        }
        Bson::Array(a) => a.iter().for_each(|x| walk_plan(x, plan)),
        _ => {}
    }
}

// ---------------- 修改 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOutcome {
    pub matched: u64,
    pub modified: u64,
}

/// 按 _id 改一个文档。界面只会生成 $set / $unset（只改动过的字段），别的写法一律拒绝，
/// 防止把整份文档当成替换、或误改 _id。
pub async fn update_one(s: &Session, db: &str, coll: &str, id: Value, update: Value) -> AppResult<UpdateOutcome> {
    if s.config.read_only {
        return Err(AppError::Invalid(Reason::ReadOnly));
    }
    let id = from_json(id)?;
    let Bson::Document(update) = from_json(update)? else { return Err(AppError::Invalid(Reason::BadDocument)) };
    let ok_ops = update.iter().all(|(k, v)| (k == "$set" || k == "$unset") && matches!(v, Bson::Document(d) if !d.is_empty() && !d.contains_key("_id")));
    if update.is_empty() || !ok_ops {
        return Err(AppError::Invalid(Reason::BadDocument));
    }
    let r = s.coll(db, coll).update_one(doc! { "_id": id }, update).await?;
    if r.matched_count == 0 {
        // 文档已经被删除，或者 _id 变了
        return Err(AppError::Invalid(Reason::RowNotMatched));
    }
    Ok(UpdateOutcome { matched: r.matched_count, modified: r.modified_count })
}

// ---------------- 聚合预览 ----------------

#[derive(Debug, Deserialize)]
pub struct AggStage {
    pub stage: Value,
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggPreview {
    /// 每一步之后的文档数（只在预览样本上算）；停用的步骤为 null
    pub counts: Vec<Option<i64>>,
    /// 每一步单独的错误（比如写错了操作符），没有错误为 null
    pub errors: Vec<Option<String>>,
    /// 选中那一步之后的前几个文档
    pub docs: Vec<Value>,
    pub elapsed_ms: u64,
}

/// 只能放在管道第一步的阶段：预览的 $limit 加在它们后面
const FIRST_ONLY: [&str; 13] = [
    "$geoNear", "$search", "$searchMeta", "$vectorSearch", "$collStats", "$indexStats", "$changeStream",
    "$documents", "$currentOp", "$listSessions", "$listLocalSessions", "$planCacheStats", "$queryStats",
];

/// 预览：先取前 sample 个文档，再跑到选中的那一步，避免在大集合上整表聚合。
/// $out / $merge 会写数据，预览里一律拒绝。
pub async fn aggregate(s: &Session, db: &str, coll: &str, stages: Vec<AggStage>, selected: usize, sample: u32, limit: u32) -> AppResult<AggPreview> {
    let mut parsed: Vec<Option<Document>> = Vec::with_capacity(stages.len());
    for st in stages {
        if !st.enabled {
            parsed.push(None);
            continue;
        }
        let Bson::Document(d) = from_json(st.stage)? else { return Err(AppError::Invalid(Reason::BadDocument)) };
        let op = d.keys().next().cloned().unwrap_or_default();
        if d.len() != 1 || !op.starts_with('$') {
            return Err(AppError::Invalid(Reason::BadDocument));
        }
        if op == "$out" || op == "$merge" {
            return Err(AppError::Invalid(Reason::AggWrite));
        }
        parsed.push(Some(d));
    }
    let pipeline = |upto: usize| -> Vec<Document> {
        let mut p: Vec<Document> = parsed.iter().take(upto + 1).flatten().cloned().collect();
        let at = usize::from(p.first().and_then(|d| d.keys().next()).is_some_and(|k| FIRST_ONLY.contains(&k.as_str())));
        p.insert(at, doc! { "$limit": i64::from(sample.max(1)) });
        p
    };
    let c = s.coll(db, coll);
    let run = |p: Vec<Document>| {
        let c = c.clone();
        let mt = s.max_time();
        async move {
            let mut a = c.aggregate(p);
            if let Some(mt) = mt {
                a = a.max_time(mt);
            }
            let docs: Vec<Document> = a.await?.try_collect().await?;
            AppResult::Ok(docs)
        }
    };
    let t = Instant::now();
    let selected = selected.min(parsed.len().saturating_sub(1));
    let mut sel = pipeline(selected);
    sel.push(doc! { "$limit": i64::from(limit.max(1)) });
    let docs = if parsed.is_empty() { Vec::new() } else { run(sel).await? };
    let elapsed_ms = t.elapsed().as_millis() as u64;
    let results = join_all(parsed.iter().enumerate().map(|(i, st)| {
        let enabled = st.is_some();
        let mut p = pipeline(i);
        p.push(doc! { "$count": "n" });
        let fut = run(p);
        async move {
            if !enabled {
                return (None, None);
            }
            match fut.await {
                Ok(rows) => (Some(rows.first().and_then(|d| num(d, "n")).unwrap_or(0)), None),
                Err(AppError::Db(e)) => (None, Some(e.message)),
                Err(e) => (None, Some(e.to_string())),
            }
        }
    }))
    .await;
    let (counts, errors) = results.into_iter().unzip();
    Ok(AggPreview { counts, errors, docs: docs.into_iter().map(to_json).collect(), elapsed_ms })
}

// ---------------- 索引 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    /// 键定义，Extended JSON
    pub keys: Value,
    pub unique: bool,
    pub sparse: bool,
    pub hidden: bool,
    /// TTL：多少秒后自动删除
    pub ttl_seconds: Option<i64>,
    pub partial: Option<Value>,
    pub size: Option<i64>,
    /// $indexStats：自 since 以来被查询用到的次数（mongod 重启后清零）
    pub ops: Option<i64>,
    pub since: Option<i64>,
}

/// 执行整条聚合管道（AI 访问用），最多取 limit 条。会写数据的阶段（$out / $merge）一律拒绝
pub async fn aggregate_all(s: &Session, db: &str, coll: &str, pipeline: Vec<Value>, limit: u32) -> AppResult<Vec<Value>> {
    let mut stages = Vec::with_capacity(pipeline.len() + 1);
    for st in pipeline {
        let Bson::Document(d) = from_json(st)? else { return Err(AppError::Invalid(Reason::BadDocument)) };
        let op = d.keys().next().cloned().unwrap_or_default();
        if d.len() != 1 || !op.starts_with('$') {
            return Err(AppError::Invalid(Reason::BadDocument));
        }
        if op == "$out" || op == "$merge" {
            return Err(AppError::Invalid(Reason::AggWrite));
        }
        stages.push(d);
    }
    stages.push(doc! { "$limit": i64::from(limit.max(1)) });
    let c = s.coll(db, coll);
    let mut a = c.aggregate(stages);
    if let Some(mt) = s.max_time() {
        a = a.max_time(mt);
    }
    let docs: Vec<Document> = a.await?.try_collect().await?;
    Ok(docs.into_iter().map(to_json).collect())
}

pub async fn indexes(s: &Session, db: &str, coll: &str) -> AppResult<Vec<IndexInfo>> {
    let r = s.client.database(db).run_command(doc! { "listIndexes": coll }).await?;
    let batch = r.get_document("cursor").and_then(|c| c.get_array("firstBatch")).cloned().unwrap_or_default();
    let st = stats(s, db, coll).await.unwrap_or_default();
    // 用量统计需要 indexStats 权限，拿不到就不显示
    let mut usage: HashMap<String, (i64, Option<i64>)> = HashMap::new();
    if let Ok(cur) = s.coll(db, coll).aggregate(vec![doc! { "$indexStats": {} }]).await {
        let rows: Vec<Document> = cur.try_collect().await.unwrap_or_default();
        for r in rows {
            let (Ok(name), Ok(acc)) = (r.get_str("name"), r.get_document("accesses")) else { continue };
            let since = acc.get_datetime("since").ok().map(|d| d.timestamp_millis());
            let e = usage.entry(name.to_string()).or_insert((0, since));
            e.0 += num(acc, "ops").unwrap_or(0);
            e.1 = e.1.min(since).or(since);
        }
    }
    Ok(batch
        .into_iter()
        .filter_map(|b| match b {
            Bson::Document(d) => Some(d),
            _ => None,
        })
        .map(|d| {
            let name = d.get_str("name").unwrap_or_default().to_string();
            let u = usage.get(&name);
            IndexInfo {
                keys: to_json(d.get_document("key").cloned().unwrap_or_default()),
                unique: d.get_bool("unique").unwrap_or(false),
                sparse: d.get_bool("sparse").unwrap_or(false),
                hidden: d.get_bool("hidden").unwrap_or(false),
                ttl_seconds: num(&d, "expireAfterSeconds"),
                partial: d.get_document("partialFilterExpression").ok().cloned().map(to_json),
                size: st.index_sizes.get(&name).copied(),
                ops: u.map(|x| x.0),
                since: u.and_then(|x| x.1),
                name,
            }
        })
        .collect())
}

// ---------------- 结构分析 ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaField {
    /// 字段路径，嵌套用点号：location.city
    pub path: String,
    /// 有这个字段的文档数
    pub present: u32,
    /// 各类型出现次数，按次数从多到少
    pub types: Vec<(String, u32)>,
    /// 字符串取值少（不超过 8 种）时的分布，否则为空
    pub values: Vec<(String, u32)>,
    /// 数组的平均元素个数
    pub array_avg: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaResult {
    pub sampled: u32,
    pub fields: Vec<SchemaField>,
}

pub fn type_name(b: &Bson) -> &'static str {
    match b {
        Bson::Double(_) => "Double",
        Bson::String(_) => "String",
        Bson::Array(_) => "Array",
        Bson::Document(_) => "Object",
        Bson::Boolean(_) => "Boolean",
        Bson::Null => "Null",
        Bson::RegularExpression(_) => "Regex",
        Bson::JavaScriptCode(_) | Bson::JavaScriptCodeWithScope(_) => "JavaScript",
        Bson::Int32(_) => "Int32",
        Bson::Int64(_) => "Int64",
        Bson::Timestamp(_) => "Timestamp",
        Bson::Binary(b) if matches!(b.subtype, mongodb::bson::spec::BinarySubtype::Uuid) => "UUID",
        Bson::Binary(_) => "Binary",
        Bson::ObjectId(_) => "ObjectId",
        Bson::DateTime(_) => "Date",
        Bson::Symbol(_) => "Symbol",
        Bson::Decimal128(_) => "Decimal128",
        Bson::Undefined => "Undefined",
        Bson::MaxKey => "MaxKey",
        Bson::MinKey => "MinKey",
        Bson::DbPointer(_) => "DBPointer",
    }
}

const MAX_VALUES: usize = 8;
/// 嵌套对象最多看几层（location.city 是第二层）
const MAX_DEPTH: usize = 3;

#[derive(Default)]
struct Acc {
    present: u32,
    types: Vec<(&'static str, u32)>,
    values: Vec<(String, u32)>,
    too_many: bool,
    arr_items: u64,
    arr_n: u32,
}

/// 字段按第一次出现的顺序排；嵌套字段紧跟在父字段后面
fn analyze(docs: &[Document]) -> Vec<SchemaField> {
    let mut order: Vec<String> = Vec::new();
    let mut acc: HashMap<String, Acc> = HashMap::new();
    fn walk(d: &Document, prefix: &str, depth: usize, order: &mut Vec<String>, acc: &mut HashMap<String, Acc>, parent_at: Option<usize>) {
        let mut insert_at = parent_at.map(|i| i + 1);
        for (k, v) in d {
            let path = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
            let pos = match order.iter().position(|p| *p == path) {
                Some(i) => i,
                None => {
                    // 新字段放在同级已有字段之后（父字段的子树末尾），保持嵌套字段挨着父字段
                    let i = match insert_at {
                        Some(i) => {
                            let mut j = i;
                            while j < order.len() && order[j].starts_with(&format!("{prefix}.")) {
                                j += 1;
                            }
                            j
                        }
                        None => order.len(),
                    };
                    order.insert(i, path.clone());
                    i
                }
            };
            if parent_at.is_some() {
                insert_at = Some(pos + 1);
            }
            let a = acc.entry(path.clone()).or_default();
            a.present += 1;
            let t = type_name(v);
            match a.types.iter_mut().find(|(n, _)| *n == t) {
                Some(x) => x.1 += 1,
                None => a.types.push((t, 1)),
            }
            match v {
                Bson::String(sv) if !a.too_many => {
                    if let Some(x) = a.values.iter_mut().find(|(x, _)| x == sv) {
                        x.1 += 1;
                    } else if a.values.len() < MAX_VALUES {
                        a.values.push((sv.clone(), 1));
                    } else {
                        a.too_many = true;
                        a.values.clear();
                    }
                }
                Bson::Array(items) => {
                    a.arr_items += items.len() as u64;
                    a.arr_n += 1;
                }
                Bson::Document(sub) if depth + 1 < MAX_DEPTH => {
                    walk(sub, &path, depth + 1, order, acc, Some(pos));
                }
                _ => {}
            }
        }
    }
    for d in docs {
        walk(d, "", 0, &mut order, &mut acc, None);
    }
    order
        .into_iter()
        .map(|path| {
            let a = acc.remove(&path).unwrap_or_default();
            let mut types: Vec<(String, u32)> = a.types.into_iter().map(|(n, c)| (n.to_string(), c)).collect();
            types.sort_by_key(|x| std::cmp::Reverse(x.1));
            // 只有字符串、而且取值种类少的时候才列分布（status、type 这类字段）
            let only_strings = types.len() == 1 && types[0].0 == "String";
            let mut values = if only_strings && !a.too_many && a.values.len() > 1 { a.values } else { Vec::new() };
            values.sort_by_key(|x| std::cmp::Reverse(x.1));
            SchemaField {
                path,
                present: a.present,
                types,
                values,
                array_avg: (a.arr_n > 0).then(|| a.arr_items as f64 / f64::from(a.arr_n)),
            }
        })
        .collect()
}

pub async fn schema(s: &Session, db: &str, coll: &str, sample: u32) -> AppResult<SchemaResult> {
    let c = s.coll(db, coll);
    let mut a = c.aggregate(vec![doc! { "$sample": { "size": i64::from(sample.clamp(1, 10_000)) } }]);
    if let Some(mt) = s.max_time() {
        a = a.max_time(mt);
    }
    let docs: Vec<Document> = a.await?.try_collect().await?;
    Ok(SchemaResult { sampled: docs.len() as u32, fields: analyze(&docs) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(srv: bool, host: &str, ssl: SslMode, params: Vec<(&str, &str)>) -> ConnectionConfig {
        let mut c: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "t", "engine": "mongo", "name": "t", "group": "", "env": "local",
            "host": host, "port": 27017, "user": "kp reader", "database": "kp",
            "sslMode": ssl, "connectTimeout": 5, "queryTimeout": 30, "maxRows": 100, "readOnly": false
        }))
        .unwrap();
        c.srv = srv;
        c.params = params.into_iter().map(|(k, v)| (k.into(), v.into())).collect();
        c
    }

    #[test]
    fn uri() {
        let c = cfg(true, "kp.example.mongodb.net", SslMode::Prefer, vec![("authSource", "admin"), ("tls", "true")]);
        assert_eq!(build_uri(&c, Some("p@ss/w")), "mongodb+srv://kp%20reader:p%40ss%2Fw@kp.example.mongodb.net/kp?authSource=admin");
        let c = cfg(false, "h1, h2:27018", SslMode::Require, vec![("replicaSet", "rs0")]);
        assert_eq!(
            build_uri(&c, None),
            "mongodb://kp%20reader@h1:27017,h2:27018/kp?tls=true&tlsAllowInvalidCertificates=true&replicaSet=rs0"
        );
    }

    #[test]
    fn plan_walk() {
        let mut p = Plan { indexes: vec![], collscan: false };
        let b = Bson::Document(doc! { "stage": "FETCH", "inputStage": { "stage": "OR", "inputStages": [
            { "stage": "IXSCAN", "indexName": "a_1" }, { "stage": "COLLSCAN" }, { "stage": "EXPRESS_IXSCAN", "indexName": "a_1" } ] } });
        walk_plan(&b, &mut p);
        assert_eq!(p.indexes, vec!["a_1"]);
        assert!(p.collscan);
    }

    #[test]
    fn schema_analysis() {
        let docs = vec![
            doc! { "_id": 1, "status": "online", "loc": { "city": "SG" }, "tags": ["a", "b"] },
            doc! { "_id": 2, "status": "offline", "loc": { "city": "KL", "lat": 1.0 }, "tags": [] , "n": Bson::Null },
            doc! { "_id": 3, "status": "online", "extra": "x" },
        ];
        let f = analyze(&docs);
        let paths: Vec<&str> = f.iter().map(|x| x.path.as_str()).collect();
        assert_eq!(paths, ["_id", "status", "loc", "loc.city", "loc.lat", "tags", "n", "extra"]);
        let status = &f[1];
        assert_eq!(status.values, vec![("online".to_string(), 2), ("offline".to_string(), 1)]);
        assert_eq!(f[2].present, 2);
        assert_eq!(f[5].array_avg, Some(1.0));
        assert_eq!(f[0].types, vec![("Int32".to_string(), 3)]);
    }

    /// 需要 MOORING_TEST_MONGO（连接串），只读 kp 库，并在临时集合里改一个文档
    #[tokio::test]
    async fn live() {
        let Ok(uri) = std::env::var("MOORING_TEST_MONGO") else { return };
        let opts = ClientOptions::parse(&uri).await.unwrap();
        let host = opts.hosts[0].to_string();
        let (h, p) = host.rsplit_once(':').unwrap();
        let cred = opts.credential.clone().unwrap();
        let mut c = cfg(false, h, SslMode::Disable, vec![("authSource", "admin"), ("directConnection", "true")]);
        c.port = p.parse().unwrap();
        c.user = cred.username.clone().unwrap();
        let s = connect(&c, cred.password.as_deref()).await.unwrap();
        assert!(!s.server_version.is_empty());
        let dbs = databases(&s).await.unwrap();
        assert!(dbs.iter().any(|d| d.name == "kp"));
        let colls = collections(&s, "kp").await.unwrap();
        assert!(colls.iter().any(|c| c.name == "devices" && c.count.unwrap_or(0) > 0));
        assert!(colls.iter().any(|c| c.kind == "view"));

        let r = find(&s, "kp", "devices", FindRequest {
            filter: Some(serde_json::json!({ "status": "online", "location.city": "Singapore" })),
            projection: Some(serde_json::json!({ "tags": 0 })),
            sort: None,
            limit: 5,
            skip: 0,
        })
        .await
        .unwrap();
        assert_eq!(r.docs.len(), 5);
        assert!(r.total.unwrap() > 5 && !r.estimated);
        assert_eq!(r.plan.unwrap().indexes, vec!["status_1_location.city_1"]);
        assert!(r.docs[0].get("tags").is_none());
        assert!(r.docs[0]["_id"].get("$oid").is_some());

        let st = stats(&s, "kp", "devices").await.unwrap();
        assert!(st.count.unwrap() > 0 && st.nindexes.unwrap() >= 4);
        let ix = indexes(&s, "kp", "devices").await.unwrap();
        assert!(ix.iter().any(|i| i.unique && i.name == "device_id_1"));
        assert!(ix.iter().any(|i| i.ttl_seconds == Some(30 * 86400)));

        let agg = aggregate(&s, "kp", "devices", vec![
            AggStage { stage: serde_json::json!({ "$match": { "status": "online" } }), enabled: true },
            AggStage { stage: serde_json::json!({ "$group": { "_id": "$location.city", "n": { "$sum": 1 } } }), enabled: true },
            AggStage { stage: serde_json::json!({ "$sort": { "n": -1 } }), enabled: false },
            AggStage { stage: serde_json::json!({ "$bogus": 1 }), enabled: true },
        ], 1, 1000, 5).await.unwrap();
        assert!(agg.counts[0].unwrap() > 0 && agg.counts[0].unwrap() <= 1000);
        assert!(agg.counts[1].unwrap() <= 6);
        assert_eq!(agg.counts[2], None);
        assert!(agg.errors[3].is_some());
        assert!(!agg.docs.is_empty());
        let w = aggregate(&s, "kp", "devices", vec![AggStage { stage: serde_json::json!({ "$out": "x" }), enabled: true }], 0, 10, 5).await;
        assert!(matches!(w, Err(AppError::Invalid(Reason::AggWrite))));

        let sc = schema(&s, "kp", "devices", 500).await.unwrap();
        let battery = sc.fields.iter().find(|f| f.path == "battery").unwrap();
        assert!(battery.types.len() >= 2);

        // 改文档：在临时集合里做，做完删掉
        let tmp = format!("mooring_tmp_{}", std::process::id());
        let tc = s.coll("kp", &tmp);
        let id = tc.insert_one(doc! { "a": 1, "b": "x" }).await.unwrap().inserted_id;
        let idj = id.clone().into_canonical_extjson();
        let u = update_one(&s, "kp", &tmp, idj.clone(), serde_json::json!({ "$set": { "a": { "$numberInt": "2" } }, "$unset": { "b": "" } })).await.unwrap();
        assert_eq!((u.matched, u.modified), (1, 1));
        let d = tc.find_one(doc! { "_id": id }).await.unwrap().unwrap();
        assert_eq!(d.get_i32("a").unwrap(), 2);
        assert!(!d.contains_key("b"));
        assert!(update_one(&s, "kp", &tmp, idj.clone(), serde_json::json!({ "a": 3 })).await.is_err());
        assert!(update_one(&s, "kp", &tmp, idj, serde_json::json!({ "$set": { "_id": 3 } })).await.is_err());
        tc.drop().await.unwrap();
    }
}
