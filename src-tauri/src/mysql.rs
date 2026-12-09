//! MySQL / MariaDB：连接、执行 SQL、取消、元数据与表数据浏览。
//!
//! 和 PostgreSQL 共用前端界面：结果写进 ResultStore，元数据返回 pg_meta 里的同一组结构。
//! MySQL 没有 “数据库 → schema” 两层，对象树里把 MySQL 的数据库当作 schema 显示。
//!
//! 执行走文本协议（query_iter），服务端直接给文本，显示和 mysql 命令行一致。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, OptsBuilder, Row as MyRow, SslOpts, Value};
use tokio::sync::Mutex;

use crate::config::{ConnectionConfig, SslMode};
use crate::error::{AppError, AppResult, DbErrorInfo, Reason};
use crate::pg::{QueryEvent, QuerySummary};
use crate::pg_meta::{
    BrowseRequest, ColumnDef, Filter, ForeignKey, IndexDef, SchemaInfo, TableInfo, TableStats, TableStructure,
};
use crate::results::{Column, ColumnKind, ResultSet, Row};

pub struct Session {
    conn: Mutex<Conn>,
    opts: Opts,
    /// 服务端连接号，取消查询时用 KILL QUERY
    thread_id: u32,
    closed: AtomicBool,
    /// sql_mode 不含 NO_BACKSLASH_ESCAPES 时，字符串里的反斜杠是转义符
    backslash_escapes: bool,
    pub server_version: String,
    pub config: ConnectionConfig,
    /// 执行过 USE：当前库可能不是这条会话对应的库了，下次执行前切回来
    db_moved: AtomicBool,
}

impl From<mysql_async::Error> for AppError {
    fn from(e: mysql_async::Error) -> Self {
        match e {
            mysql_async::Error::Server(s) => AppError::Db(DbErrorInfo {
                code: s.code.to_string(),
                message: s.message,
                detail: None,
                hint: None,
                position: None,
            }),
            other => AppError::Connection(other.to_string()),
        }
    }
}

fn opts(cfg: &ConnectionConfig, password: Option<&str>) -> Opts {
    let mut b = OptsBuilder::default()
        .ip_or_hostname(cfg.host.trim())
        .tcp_port(cfg.port)
        .user(Some(cfg.user.trim()))
        .pass(password)
        .prefer_socket(false)
        // 每条连接都执行：只读和查询超时
        .init({
            let mut init = vec!["SET NAMES utf8mb4".to_string()];
            if cfg.read_only {
                init.push("SET SESSION TRANSACTION READ ONLY".into());
            }
            if cfg.query_timeout > 0 {
                // 只对 SELECT 生效（MySQL 5.7.8+）；MariaDB 没有这个变量，失败时忽略见 connect()
                init.push(format!("SET SESSION max_execution_time = {}", u64::from(cfg.query_timeout) * 1000));
            }
            init
        });
    if !cfg.database.trim().is_empty() {
        b = b.db_name(Some(cfg.database.trim()));
    }
    match cfg.ssl_mode {
        SslMode::Disable => {}
        SslMode::Prefer | SslMode::Require => {
            b = b.ssl_opts(Some(
                SslOpts::default()
                    .with_danger_accept_invalid_certs(true)
                    .with_danger_skip_domain_validation(true),
            ));
        }
        SslMode::VerifyFull => b = b.ssl_opts(Some(SslOpts::default())),
    }
    b.into()
}

pub async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> AppResult<Session> {
    let timeout = Duration::from_secs(u64::from(cfg.connect_timeout.max(1)));
    let o = opts(cfg, password);
    let conn = match tokio::time::timeout(timeout, Conn::new(o.clone())).await {
        Ok(r) => r,
        // MariaDB 不认识 max_execution_time：去掉超时设置重试一次
        Err(_) => return Err(AppError::Connection(format!("connect timed out after {}s", timeout.as_secs()))),
    };
    let (mut conn, o) = match conn {
        Ok(c) => (c, o),
        Err(mysql_async::Error::Server(s)) if s.message.contains("max_execution_time") => {
            let mut c2 = cfg.clone();
            c2.query_timeout = 0;
            let o = opts(&c2, password);
            (Conn::new(o.clone()).await?, o)
        }
        Err(e) => return Err(e.into()),
    };
    let version: Option<String> = conn.query_first("SELECT VERSION()").await?;
    let sql_mode: Option<String> = conn.query_first("SELECT @@SESSION.sql_mode").await?;
    Ok(Session {
        thread_id: conn.id(),
        conn: Mutex::new(conn),
        opts: o,
        closed: AtomicBool::new(false),
        backslash_escapes: !sql_mode.unwrap_or_default().contains("NO_BACKSLASH_ESCAPES"),
        server_version: version.unwrap_or_default(),
        config: cfg.clone(),
        db_moved: AtomicBool::new(false),
    })
}

impl Session {
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    /// 连接层错误（断线、协议错误）后这条会话作废，下次重新连接
    fn track<T>(&self, r: Result<T, mysql_async::Error>) -> AppResult<T> {
        if let Err(e) = &r
            && !matches!(e, mysql_async::Error::Server(_))
        {
            self.closed.store(true, Ordering::Relaxed);
        }
        Ok(r?)
    }

    /// 探活；连接正被别的请求占用时说明它在工作，不用等
    pub async fn ping(&self) -> AppResult<()> {
        let Ok(mut c) = self.conn.try_lock() else { return Ok(()) };
        let r = c.ping().await;
        self.track(r)
    }

    /// 另开一条连接执行 KILL QUERY，只停当前语句，不断开会话
    pub async fn cancel(&self) -> AppResult<()> {
        let mut c = Conn::new(self.opts.clone()).await?;
        c.query_drop(format!("KILL QUERY {}", self.thread_id)).await?;
        let _ = c.disconnect().await;
        Ok(())
    }

    /// 会话按库区分（多个标签共用）：执行过 USE 的话先切回这条会话对应的库
    pub async fn restore_db(&self) -> AppResult<()> {
        if !self.db_moved.load(Ordering::Relaxed) || self.config.database.is_empty() {
            return Ok(());
        }
        let mut c = self.conn.lock().await;
        let r = c.query_drop(format!("USE {}", quote_ident(&self.config.database))).await;
        self.track(r)?;
        self.db_moved.store(false, Ordering::Relaxed);
        Ok(())
    }

    /// 执行的语句里有 USE：记下来，下次执行前切回
    pub fn note_sql(&self, sql: &str) {
        if crate::commands::leading_words(sql, 1).first().is_some_and(|w| w == "USE") {
            self.db_moved.store(true, Ordering::Relaxed);
        }
    }

    pub fn backslash_escapes(&self) -> bool {
        self.backslash_escapes
    }

    /// 表结构修改：MySQL 的 DDL 会隐式提交、不能回滚，逐条执行，出错时停在那一条
    pub async fn apply_ddl(&self, stmts: &[String]) -> Result<(), crate::edit::ApplyFailure> {
        let mut c = self.conn.lock().await;
        for (index, sql) in stmts.iter().enumerate() {
            let r = c.query_drop(sql.as_str()).await;
            if let Err(e) = self.track(r) {
                return Err(crate::edit::ApplyFailure { index, error: e });
            }
        }
        Ok(())
    }

    /// 表数据编辑：在一个事务里执行，返回每条语句命中的行数
    pub async fn apply_edits(&self, stmts: &[crate::edit::Statement]) -> Result<Vec<u64>, crate::edit::ApplyFailure> {
        use crate::edit::{ApplyFailure, rows_matched};
        let mut c = self.conn.lock().await;
        let r = c.query_drop("START TRANSACTION").await;
        self.track(r).map_err(|error| ApplyFailure { index: 0, error })?;
        let mut counts = Vec::with_capacity(stmts.len());
        for (i, st) in stmts.iter().enumerate() {
            let r = c.query_drop(st.sql.as_str()).await;
            let r = self.track(r).and_then(|()| {
                let n = rows_matched(&c.info()).unwrap_or_else(|| c.affected_rows());
                if st.one_row && n != 1 { Err(AppError::Invalid(Reason::RowNotMatched)) } else { Ok(n) }
            });
            match r {
                Ok(n) => counts.push(n),
                Err(error) => {
                    let _ = c.query_drop("ROLLBACK").await;
                    return Err(ApplyFailure { index: i, error });
                }
            }
        }
        let r = c.query_drop("COMMIT").await;
        if let Err(error) = self.track(r) {
            let _ = c.query_drop("ROLLBACK").await;
            return Err(ApplyFailure { index: stmts.len(), error });
        }
        Ok(counts)
    }

    async fn rows(&self, sql: &str, params: Vec<Value>) -> AppResult<Vec<MyRow>> {
        let mut c = self.conn.lock().await;
        let r = c.exec(sql, params).await;
        self.track(r)
    }

    /// 元数据查询，各列按文本返回（AI 访问规则用）
    pub async fn text_rows(&self, sql: &str, params: Vec<String>) -> AppResult<Vec<Vec<Option<String>>>> {
        let rows = self.rows(sql, params.into_iter().map(Value::from).collect()).await?;
        Ok(rows.iter().map(|r| (0..r.len()).map(|i| opt_s(r, i)).collect()).collect())
    }

    /// 结果各列的来源：(列名, Some((库, 表, 字段)))；表达式算出来的列没有来源。只准备语句，不执行
    #[allow(clippy::type_complexity)]
    pub async fn column_origins(&self, sql: &str) -> AppResult<Vec<(String, Option<(String, String, String)>)>> {
        let mut c = self.conn.lock().await;
        let stmt = c.prep(sql).await;
        let stmt = self.track(stmt)?;
        let out = stmt
            .columns()
            .iter()
            .map(|col| {
                let table = col.org_table_str().into_owned();
                let origin = (!table.is_empty()).then(|| (col.schema_str().into_owned(), table, col.org_name_str().into_owned()));
                (col.name_str().into_owned(), origin)
            })
            .collect();
        let _ = c.close(stmt).await;
        Ok(out)
    }
}

pub fn quote_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

pub fn quote_literal(s: &str, backslash_escapes: bool) -> String {
    let mut v = s.replace('\'', "''");
    if backslash_escapes {
        v = v.replace('\\', "\\\\");
    }
    format!("'{v}'")
}

fn column_kind(c: &mysql_async::Column) -> ColumnKind {
    use ColumnType::*;
    match c.column_type() {
        MYSQL_TYPE_TINY if c.column_length() == 1 => ColumnKind::Bool,
        MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_LONG | MYSQL_TYPE_INT24 | MYSQL_TYPE_LONGLONG
        | MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE | MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL | MYSQL_TYPE_YEAR => {
            ColumnKind::Number
        }
        MYSQL_TYPE_JSON => ColumnKind::Json,
        MYSQL_TYPE_DATE | MYSQL_TYPE_TIME | MYSQL_TYPE_DATETIME | MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_NEWDATE
        | MYSQL_TYPE_TIME2 | MYSQL_TYPE_DATETIME2 | MYSQL_TYPE_TIMESTAMP2 => ColumnKind::Time,
        _ if is_binary(c) => ColumnKind::Binary,
        _ => ColumnKind::Text,
    }
}

/// 字符集 63 = binary：BLOB / BINARY / VARBINARY
fn is_binary(c: &mysql_async::Column) -> bool {
    use ColumnType::*;
    c.character_set() == 63
        && matches!(
            c.column_type(),
            MYSQL_TYPE_TINY_BLOB
                | MYSQL_TYPE_MEDIUM_BLOB
                | MYSQL_TYPE_LONG_BLOB
                | MYSQL_TYPE_BLOB
                | MYSQL_TYPE_VAR_STRING
                | MYSQL_TYPE_STRING
                | MYSQL_TYPE_VARCHAR
                | MYSQL_TYPE_BIT
                | MYSQL_TYPE_GEOMETRY
        )
}

fn type_name(c: &mysql_async::Column) -> String {
    use ColumnType::*;
    let unsigned = c.flags().contains(ColumnFlags::UNSIGNED_FLAG);
    let base = match c.column_type() {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => {
            if is_binary(c) { "blob" } else { "text" }
        }
        MYSQL_TYPE_VAR_STRING | MYSQL_TYPE_VARCHAR => {
            if is_binary(c) { "varbinary" } else { "varchar" }
        }
        MYSQL_TYPE_STRING => {
            if c.flags().contains(ColumnFlags::ENUM_FLAG) {
                "enum"
            } else if c.flags().contains(ColumnFlags::SET_FLAG) {
                "set"
            } else if is_binary(c) {
                "binary"
            } else {
                "char"
            }
        }
        _ => "unknown",
    };
    if unsigned { format!("{base} unsigned") } else { base.to_string() }
}

/// 文本协议下值基本都是 Bytes；二进制列显示成 0x 十六进制
fn cell(v: Value, binary: bool) -> Option<Box<str>> {
    match v {
        Value::NULL => None,
        Value::Bytes(b) if binary => {
            let mut s = String::with_capacity(2 + b.len() * 2);
            s.push_str("0x");
            for x in &b {
                s.push_str(&format!("{x:02X}"));
            }
            Some(s.into())
        }
        Value::Bytes(b) => Some(String::from_utf8_lossy(&b).into()),
        other => Some(other.as_sql(true).trim_matches('\'').into()),
    }
}

/// MySQL 的语法错误只说 “near '…' at line N”，在原 SQL 里找到这段，算出字符位置给编辑器标波浪线
fn error_position(sql: &str, message: &str) -> Option<u32> {
    let start = message.find("near '")? + 6;
    let rest = &message[start..];
    let end = rest.rfind("' at line")?;
    let near = &rest[..end];
    if near.is_empty() {
        // 语句在末尾意外结束
        return Some(sql.trim_end().chars().count() as u32);
    }
    let byte = sql.find(near)?;
    Some(sql[..byte].chars().count() as u32 + 1)
}

/// MySQL 的 READ ONLY 事务拦不住 DDL，只读连接只放行这些读语句
fn is_read_statement(sql: &str) -> bool {
    let mut rest = sql.trim_start();
    // 跳过开头的注释
    loop {
        if let Some(r) = rest.strip_prefix("--").or_else(|| rest.strip_prefix('#')) {
            rest = r.split_once('\n').map(|x| x.1).unwrap_or("").trim_start();
        } else if let Some(r) = rest.strip_prefix("/*") {
            rest = r.split_once("*/").map(|x| x.1).unwrap_or("").trim_start();
        } else {
            break;
        }
    }
    let rest = rest.trim_start_matches('(');
    let word: String = rest.chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>().to_ascii_uppercase();
    matches!(word.as_str(), "SELECT" | "SHOW" | "DESCRIBE" | "DESC" | "EXPLAIN" | "WITH" | "USE" | "HELP" | "TABLE" | "VALUES")
        && !sql.to_ascii_uppercase().contains("INTO OUTFILE")
}

const PROGRESS_EVERY: Duration = Duration::from_millis(120);
const FLUSH_ROWS: usize = 2000;

pub async fn run_query(
    session: &Session,
    sql: &str,
    result: Arc<ResultSet>,
    mut emit: impl FnMut(QueryEvent),
) -> AppResult<QuerySummary> {
    let started = Instant::now();
    let max_rows = session.config.max_rows as usize;
    if session.config.read_only && !is_read_statement(sql) {
        return Err(AppError::Invalid(crate::error::Reason::ReadOnly));
    }
    let mut conn = session.conn.lock().await;

    let mut res = match conn.query_iter(sql).await {
        Ok(r) => r,
        Err(e) => {
            let mut err = session.track::<()>(Err(e)).unwrap_err();
            if let AppError::Db(d) = &mut err {
                d.position = error_position(sql, &d.message);
            }
            return Err(err);
        }
    };

    let my_cols = res.columns().map(|c| c.to_vec()).unwrap_or_default();
    let columns: Vec<Column> = my_cols
        .iter()
        .map(|c| Column {
            name: c.name_str().into_owned(),
            type_name: type_name(c),
            kind: column_kind(c),
        })
        .collect();
    let binary: Vec<bool> = my_cols.iter().map(is_binary).collect();
    let returns_rows = !columns.is_empty();
    result.set_columns(columns.clone());
    emit(QueryEvent::Started {
        result_id: result.id.clone(),
        columns: columns.clone(),
    });

    let mut buf: Vec<Row> = Vec::with_capacity(FLUSH_ROWS);
    let mut total = 0usize;
    let mut truncated = false;
    let mut last_emit = Instant::now();
    loop {
        let next = res.next().await;
        let Some(row) = session.track(next)? else { break };
        let vals: Row = row
            .unwrap()
            .into_iter()
            .enumerate()
            .map(|(i, v)| cell(v, binary.get(i).copied().unwrap_or(false)))
            .collect();
        buf.push(vals);
        total += 1;
        if buf.len() >= FLUSH_ROWS || last_emit.elapsed() >= PROGRESS_EVERY {
            result.append(std::mem::take(&mut buf));
            emit(QueryEvent::Progress { rows: total });
            last_emit = Instant::now();
        }
        if total >= max_rows {
            truncated = true;
            break;
        }
    }
    result.append(buf);
    let affected = res.affected_rows();

    if truncated {
        // 读满上限：让服务端停下，再把剩余结果丢掉，连接才能继续用
        let _ = session.cancel().await;
    }
    // 丢掉剩余行和后续结果集（多语句时）；取消导致的错误忽略
    let drained = res.drop_result().await;
    if !truncated {
        session.track(drained)?;
    }

    Ok(QuerySummary {
        result_id: result.id.clone(),
        columns,
        rows: total,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
        affected: if returns_rows { None } else { Some(affected) },
        returns_rows,
        in_tx: false,
    })
}

/// 边读边处理（导出整张表用）：不进结果集，不受最大行数限制。
/// on_row 返回 false 时停止读取并让服务端停下。返回读到的行数。
pub async fn stream_rows(
    session: &Session,
    sql: &str,
    on_columns: impl FnOnce(Vec<Column>) -> AppResult<()>,
    mut on_row: impl FnMut(&[Option<&str>]) -> AppResult<bool>,
) -> AppResult<u64> {
    if session.config.read_only && !is_read_statement(sql) {
        return Err(AppError::Invalid(Reason::ReadOnly));
    }
    let mut conn = session.conn.lock().await;
    let r = conn.query_iter(sql).await;
    let mut res = session.track(r)?;
    let my_cols = res.columns().map(|c| c.to_vec()).unwrap_or_default();
    let binary: Vec<bool> = my_cols.iter().map(is_binary).collect();
    on_columns(
        my_cols
            .iter()
            .map(|c| Column { name: c.name_str().into_owned(), type_name: type_name(c), kind: column_kind(c) })
            .collect(),
    )?;
    let mut n = 0u64;
    let mut stopped = false;
    loop {
        let next = res.next().await;
        let Some(row) = session.track(next)? else { break };
        let vals: Row = row
            .unwrap()
            .into_iter()
            .enumerate()
            .map(|(i, v)| cell(v, binary.get(i).copied().unwrap_or(false)))
            .collect();
        let refs: Vec<Option<&str>> = vals.iter().map(|c| c.as_deref()).collect();
        n += 1;
        if !on_row(&refs)? {
            stopped = true;
            let _ = session.cancel().await;
            break;
        }
    }
    let drained = res.drop_result().await;
    if !stopped {
        session.track(drained)?;
    }
    Ok(n)
}

// ---------------- 元数据 ----------------

/// 表设计器要的信息；table 为 None 时是新建表，只取库的默认值和可选项
pub async fn table_design(s_: &Session, schema: &str, table: Option<&str>) -> AppResult<crate::design::TableDesign> {
    use crate::design::{DesignColumn, TableDesign, my_default_sql, my_extra_tail};
    let bs = s_.backslash_escapes();
    let mariadb = s_.server_version.to_ascii_lowercase().contains("mariadb");
    let mut d = TableDesign { backslash: bs, ..Default::default() };

    if let Some(r) = s_
        .rows("SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?", vec![schema.into()])
        .await?
        .first()
    {
        d.db_charset = s(r, 0);
        d.db_collation = s(r, 1);
    }
    d.engines = s_
        .rows("SELECT ENGINE FROM information_schema.ENGINES WHERE SUPPORT IN ('YES', 'DEFAULT') ORDER BY ENGINE", vec![])
        .await?
        .iter()
        .map(|r| s(r, 0))
        .collect();
    d.collations = s_
        .rows("SELECT COLLATION_NAME, CHARACTER_SET_NAME, IS_DEFAULT FROM information_schema.COLLATIONS ORDER BY CHARACTER_SET_NAME, COLLATION_NAME", vec![])
        .await?
        .iter()
        .map(|r| (s(r, 0), s(r, 1), s(r, 2).eq_ignore_ascii_case("yes")))
        .collect();
    let charset_of = |coll: &str| d.collations.iter().find(|c| c.0 == coll).map(|c| c.1.clone());

    let Some(table) = table else { return Ok(d) };
    if let Some(r) = s_
        .rows(
            "SELECT ENGINE, TABLE_COLLATION, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
            vec![schema.into(), table.into()],
        )
        .await?
        .first()
    {
        d.engine = opt_s(r, 0);
        d.collation = opt_s(r, 1);
        d.charset = d.collation.as_deref().and_then(charset_of);
        d.rows = opt_i(r, 2);
    }
    let table_coll = d.collation.clone().unwrap_or_default();
    let table_cs = d.charset.clone().unwrap_or_default();
    let rows = s_
        .rows(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT, COLUMN_KEY, EXTRA, \
                    CHARACTER_SET_NAME, COLLATION_NAME, GENERATION_EXPRESSION, DATA_TYPE \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            vec![schema.into(), table.into()],
        )
        .await?;
    d.columns = rows
        .iter()
        .map(|r| {
            let extra = s(r, 6);
            let mut type_sql = s(r, 1);
            if let (Some(cs), Some(coll)) = (opt_s(r, 7), opt_s(r, 8)) {
                if cs != table_cs {
                    type_sql = format!("{type_sql} CHARACTER SET {cs} COLLATE {coll}");
                } else if coll != table_coll {
                    type_sql = format!("{type_sql} COLLATE {coll}");
                }
            }
            let generation = opt_s(r, 9).filter(|g| !g.is_empty());
            DesignColumn {
                name: s(r, 0),
                type_sql,
                nullable: s(r, 2) == "YES",
                default_sql: if generation.is_some() { None } else { my_default_sql(opt_s(r, 3).as_deref(), &extra, &s(r, 10), mariadb, bs) },
                comment: s(r, 4),
                pk: s(r, 5) == "PRI",
                extra: my_extra_tail(&extra, generation.as_deref()),
                generated: generation.is_some(),
            }
        })
        .collect();
    d.pk_name = d.columns.iter().any(|c| c.pk).then(|| "PRIMARY".into());
    Ok(d)
}

const SYSTEM_SCHEMAS: [&str; 4] = ["information_schema", "mysql", "performance_schema", "sys"];

fn s(row: &MyRow, i: usize) -> String {
    opt_s(row, i).unwrap_or_default()
}

fn opt_s(row: &MyRow, i: usize) -> Option<String> {
    match row.as_ref(i)? {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        v => Some(v.as_sql(true).trim_matches('\'').to_string()),
    }
}

fn opt_i(row: &MyRow, i: usize) -> Option<i64> {
    match row.as_ref(i)? {
        Value::Int(n) => Some(*n),
        Value::UInt(n) => i64::try_from(*n).ok(),
        Value::Bytes(b) => std::str::from_utf8(b).ok()?.parse().ok(),
        _ => None,
    }
}

/// MySQL 的“数据库”，对象树里放在 schema 这一层；系统库排在后面
pub async fn list_schemas(s_: &Session) -> AppResult<Vec<SchemaInfo>> {
    let rows = s_
        .rows(
            "SELECT s.SCHEMA_NAME, \
               (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) \
             FROM information_schema.SCHEMATA s ORDER BY s.SCHEMA_NAME",
            vec![],
        )
        .await?;
    let mut out: Vec<SchemaInfo> = rows
        .iter()
        .map(|r| SchemaInfo { name: s(r, 0), tables: opt_i(r, 1).unwrap_or(0) })
        .collect();
    out.sort_by_key(|x| SYSTEM_SCHEMAS.contains(&x.name.as_str()));
    Ok(out)
}

/// 编辑器补全用：各个库（系统库除外）的表和列
pub async fn completion_schema(s_: &Session) -> AppResult<Vec<crate::pg_meta::CompletionTable>> {
    let rows = s_
        .rows(
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA NOT IN ('mysql', 'sys', 'performance_schema', 'information_schema') \
             ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT ?",
            vec![crate::pg_meta::COMPLETION_LIMIT.into()],
        )
        .await?;
    Ok(crate::pg_meta::group_columns(rows.iter().map(|r| (s(r, 0), s(r, 1), s(r, 2)))))
}

pub async fn list_tables(s_: &Session, schema: &str) -> AppResult<Vec<TableInfo>> {
    let rows = s_
        .rows(
            "SELECT TABLE_NAME, TABLE_TYPE, CAST(TABLE_ROWS AS SIGNED), TABLE_COMMENT \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
            vec![schema.into()],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let kind = if s(r, 1).contains("VIEW") { "view" } else { "table" };
            TableInfo {
                name: s(r, 0),
                kind: kind.into(),
                rows: if kind == "table" { opt_i(r, 2) } else { None },
                comment: opt_s(r, 3).filter(|c| !c.is_empty()),
            }
        })
        .collect())
}

fn fk_action(rule: &str) -> String {
    match rule {
        // 与 pg_constraint.confdeltype 的字母一致，前端按字母翻译
        "CASCADE" => "c",
        "SET NULL" => "n",
        "SET DEFAULT" => "d",
        "RESTRICT" => "r",
        _ => "a",
    }
    .into()
}

async fn foreign_keys(s_: &Session, schema: &str, table: &str, incoming: bool) -> AppResult<Vec<ForeignKey>> {
    let cond = if incoming {
        "k.REFERENCED_TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME = ?"
    } else {
        "k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ?"
    };
    let sql = format!(
        "SELECT k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, \
           GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR '\\n'), \
           k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, \
           GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR '\\n'), \
           MAX(r.DELETE_RULE), MAX(r.UPDATE_RULE) \
         FROM information_schema.KEY_COLUMN_USAGE k \
         JOIN information_schema.REFERENTIAL_CONSTRAINTS r \
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME \
              AND r.TABLE_NAME = k.TABLE_NAME \
         WHERE k.REFERENCED_TABLE_NAME IS NOT NULL AND {cond} \
         GROUP BY k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME \
         ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME"
    );
    let rows = s_.rows(&sql, vec![schema.into(), table.into()]).await?;
    Ok(rows
        .iter()
        .map(|r| {
            let from_columns: Vec<String> = s(r, 3).split('\n').map(str::to_string).collect();
            let to_columns: Vec<String> = s(r, 6).split('\n').map(str::to_string).collect();
            let q = |v: &[String]| v.iter().map(|c| quote_ident(c)).collect::<Vec<_>>().join(", ");
            let definition = format!(
                "FOREIGN KEY ({}) REFERENCES {}.{} ({}) ON DELETE {} ON UPDATE {}",
                q(&from_columns),
                quote_ident(&s(r, 4)),
                quote_ident(&s(r, 5)),
                q(&to_columns),
                s(r, 7),
                s(r, 8)
            );
            ForeignKey {
                name: s(r, 0),
                from_schema: s(r, 1),
                from_table: s(r, 2),
                from_columns,
                to_schema: s(r, 4),
                to_table: s(r, 5),
                to_columns,
                on_delete: fk_action(&s(r, 7)),
                definition,
            }
        })
        .collect())
}

pub async fn table_structure(s_: &Session, schema: &str, table: &str) -> AppResult<TableStructure> {
    let info = s_
        .rows(
            "SELECT t.TABLE_TYPE, t.TABLE_COMMENT, CAST(t.TABLE_ROWS AS SIGNED), CAST(t.DATA_LENGTH AS SIGNED), \
               CAST(t.INDEX_LENGTH AS SIGNED), CAST(t.UPDATE_TIME AS CHAR), CAST(t.CHECK_TIME AS CHAR), \
               t.TABLE_COLLATION, c.CHARACTER_SET_NAME, s.DEFAULT_CHARACTER_SET_NAME, s.DEFAULT_COLLATION_NAME \
             FROM information_schema.TABLES t \
             JOIN information_schema.SCHEMATA s ON s.SCHEMA_NAME = t.TABLE_SCHEMA \
             LEFT JOIN information_schema.COLLATIONS c ON c.COLLATION_NAME = t.TABLE_COLLATION \
             WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?",
            vec![schema.into(), table.into()],
        )
        .await?;
    let info = info.first().ok_or_else(|| {
        AppError::Db(DbErrorInfo {
            code: "1146".into(),
            message: format!("Table '{schema}.{table}' doesn't exist"),
            detail: None,
            hint: None,
            position: None,
        })
    })?;
    let is_view = s(info, 0).contains("VIEW");

    let idx_rows = s_
        .rows(
            "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX, SUB_PART, INDEX_TYPE \
             FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX",
            vec![schema.into(), table.into()],
        )
        .await?;
    // 合并成每个索引一行；列名分别保留显示用（不加引号）和 DDL 用（加反引号）两份
    struct Idx {
        name: String,
        unique: bool,
        shown: Vec<String>,
        quoted: Vec<String>,
        method: String,
    }
    let mut indexes: Vec<Idx> = Vec::new();
    for r in &idx_rows {
        let name = s(r, 0);
        let prefix = opt_i(r, 4).map(|n| format!("({n})")).unwrap_or_default();
        let (shown, quoted) = match opt_s(r, 2) {
            Some(c) => (format!("{c}{prefix}"), format!("{}{prefix}", quote_ident(&c))),
            None => ("(expr)".to_string(), "(expr)".to_string()),
        };
        match indexes.last_mut() {
            Some(last) if last.name == name => {
                last.shown.push(shown);
                last.quoted.push(quoted);
            }
            _ => indexes.push(Idx { unique: opt_i(r, 1) == Some(0), shown: vec![shown], quoted: vec![quoted], method: s(r, 5), name }),
        }
    }
    // 索引大小（页数 × 页大小）和使用次数都是尽力而为：没权限或没开 performance_schema 就留空
    let sizes: std::collections::HashMap<String, i64> = s_
        .rows(
            "SELECT index_name, CAST(stat_value * @@innodb_page_size AS SIGNED) FROM mysql.innodb_index_stats \
             WHERE database_name = ? AND table_name = ? AND stat_name = 'size'",
            vec![schema.into(), table.into()],
        )
        .await
        .map(|rows| rows.iter().filter_map(|r| Some((s(r, 0), opt_i(r, 1)?))).collect())
        .unwrap_or_default();
    let usage: std::collections::HashMap<String, i64> = s_
        .rows(
            "SELECT INDEX_NAME, CAST(COUNT_STAR AS SIGNED) FROM performance_schema.table_io_waits_summary_by_index_usage \
             WHERE OBJECT_SCHEMA = ? AND OBJECT_NAME = ? AND INDEX_NAME IS NOT NULL",
            vec![schema.into(), table.into()],
        )
        .await
        .map(|rows| rows.iter().filter_map(|r| Some((s(r, 0), opt_i(r, 1)?))).collect())
        .unwrap_or_default();

    let references = foreign_keys(s_, schema, table, false).await?;
    let referenced_by = foreign_keys(s_, schema, table, true).await?;
    let fk_cols: Vec<&String> = references.iter().flat_map(|f| f.from_columns.iter()).collect();

    let col_rows = s_
        .rows(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT, COLUMN_KEY, EXTRA \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            vec![schema.into(), table.into()],
        )
        .await?;
    let columns = col_rows
        .iter()
        .map(|r| {
            let name = s(r, 0);
            let key = s(r, 5);
            let extra = s(r, 6);
            let mut default = opt_s(r, 3);
            if default.is_none() && extra.contains("auto_increment") {
                default = Some("AUTO_INCREMENT".into());
            }
            ColumnDef {
                pk: key == "PRI",
                fk: fk_cols.contains(&&name),
                indexed: !key.is_empty(),
                type_name: s(r, 1),
                not_null: s(r, 2) == "NO",
                default,
                comment: opt_s(r, 4).filter(|c| !c.is_empty()),
                name,
            }
        })
        .collect();

    let raw_ddl = if is_view {
        let r = s_.rows(&format!("SHOW CREATE VIEW {}.{}", quote_ident(schema), quote_ident(table)), vec![]).await?;
        r.first().map(|r| s(r, 1)).unwrap_or_default()
    } else {
        let r = s_.rows(&format!("SHOW CREATE TABLE {}.{}", quote_ident(schema), quote_ident(table)), vec![]).await?;
        r.first().map(|r| s(r, 1)).unwrap_or_default()
    };
    let (tc, tcs, scs, sc) = (opt_s(info, 7), opt_s(info, 8), opt_s(info, 9), opt_s(info, 10));
    let ddl_lines = crate::ddl::mysql_lines(
        &raw_ddl,
        &crate::ddl::MyDefaults {
            table_charset: tcs.as_deref(),
            table_collation: tc.as_deref(),
            schema_charset: scs.as_deref(),
            schema_collation: sc.as_deref(),
        },
    );
    let ddl = crate::ddl::full_text(&ddl_lines);

    let index_defs = indexes
        .into_iter()
        .map(|Idx { name, unique, shown, quoted, method }| {
            let primary = name == "PRIMARY";
            let cols_s = quoted.join(", ");
            let definition = if primary {
                format!("PRIMARY KEY ({cols_s})")
            } else {
                format!(
                    "CREATE {}INDEX {} ON {}.{} ({cols_s}) USING {method}",
                    if unique { "UNIQUE " } else { "" },
                    quote_ident(&name),
                    quote_ident(schema),
                    quote_ident(table)
                )
            };
            IndexDef {
                kind: if primary { "primary" } else if unique { "unique" } else { "normal" }.into(),
                columns: shown.join(", "),
                predicate: None,
                size_bytes: sizes.get(&name).copied(),
                scans: usage.get(&name).copied(),
                definition,
                constraint: primary || unique,
                name,
            }
        })
        .collect();

    Ok(TableStructure {
        schema: schema.into(),
        name: table.into(),
        kind: if is_view { "view" } else { "table" }.into(),
        comment: opt_s(info, 1).filter(|c| !c.is_empty()),
        columns,
        indexes: index_defs,
        references,
        referenced_by,
        stats: TableStats {
            rows: if is_view { None } else { opt_i(info, 2) },
            table_bytes: opt_i(info, 3).unwrap_or(0),
            index_bytes: opt_i(info, 4).unwrap_or(0),
            live_tuples: None,
            dead_tuples: None,
            last_vacuum: None,
            last_analyze: opt_s(info, 6),
            seq_scans: None,
            idx_scans: None,
        },
        ddl,
        ddl_lines,
    })
}

// ---------------- 表数据浏览 ----------------

pub fn where_clause(filters: &[Filter], bs: bool) -> Option<String> {
    let parts: Vec<String> = filters
        .iter()
        .filter_map(|f| {
            let col = quote_ident(&f.column);
            let v = quote_literal(&f.value, bs);
            Some(match f.op.as_str() {
                "eq" => format!("{col} = {v}"),
                "ne" => format!("{col} <> {v}"),
                "gt" => format!("{col} > {v}"),
                "ge" => format!("{col} >= {v}"),
                "lt" => format!("{col} < {v}"),
                "le" => format!("{col} <= {v}"),
                // 用 ! 作转义符，避开反斜杠在不同 sql_mode 下的差异
                "contains" | "anycontains" => {
                    let esc = f.value.replace('!', "!!").replace('%', "!%").replace('_', "!_");
                    let pat = quote_literal(&format!("%{esc}%"), bs);
                    if f.op == "contains" {
                        format!("CAST({col} AS CHAR) LIKE {pat} ESCAPE '!'")
                    } else if f.columns.is_empty() {
                        return None;
                    } else {
                        let any: Vec<String> = f
                            .columns
                            .iter()
                            .map(|c| format!("CAST({} AS CHAR) LIKE {pat} ESCAPE '!'", quote_ident(c)))
                            .collect();
                        format!("({})", any.join(" OR "))
                    }
                }
                "isnull" => format!("{col} IS NULL"),
                "notnull" => format!("{col} IS NOT NULL"),
                _ => return None,
            })
        })
        .collect();
    if parts.is_empty() { None } else { Some(parts.join(" AND ")) }
}

pub fn browse_sql(req: &BrowseRequest, bs: bool) -> String {
    let mut sql = format!("SELECT * FROM {}.{}", quote_ident(&req.schema), quote_ident(&req.table));
    if let Some(w) = where_clause(&req.filters, bs) {
        sql.push_str(" WHERE ");
        sql.push_str(&w);
    }
    if let Some(col) = &req.sort_column {
        sql.push_str(&format!(" ORDER BY {}{}", quote_ident(col), if req.sort_desc { " DESC" } else { "" }));
    }
    // 导出整张表时不带 LIMIT
    if let Some(limit) = req.limit {
        sql.push_str(&format!(" LIMIT {limit}"));
    }
    if req.offset > 0 {
        sql.push_str(&format!(" OFFSET {}", req.offset));
    }
    sql
}

fn from_where(schema: &str, table: &str, filters: &[Filter], bs: bool) -> String {
    let mut sql = format!(" FROM {}.{}", quote_ident(schema), quote_ident(table));
    if let Some(w) = where_clause(filters, bs) {
        sql.push_str(" WHERE ");
        sql.push_str(&w);
    }
    sql
}

pub async fn count_rows(s_: &Session, schema: &str, table: &str, filters: &[Filter]) -> AppResult<i64> {
    let sql = format!("SELECT COUNT(*){}", from_where(schema, table, filters, s_.backslash_escapes));
    let rows = s_.rows(&sql, vec![]).await?;
    Ok(rows.first().and_then(|r| opt_i(r, 0)).unwrap_or(0))
}

/// 估算行数：没有条件时用表统计，有条件时取 EXPLAIN 的 rows × filtered
pub async fn estimate_rows(s_: &Session, schema: &str, table: &str, filters: &[Filter]) -> AppResult<Option<i64>> {
    if filters.is_empty() {
        let rows = s_
            .rows(
                "SELECT CAST(TABLE_ROWS AS SIGNED) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                vec![schema.into(), table.into()],
            )
            .await?;
        return Ok(rows.first().and_then(|r| opt_i(r, 0)));
    }
    let sql = format!("EXPLAIN SELECT 1{}", from_where(schema, table, filters, s_.backslash_escapes));
    let rows = s_.rows(&sql, vec![]).await?;
    let Some(r) = rows.first() else { return Ok(None) };
    let names: Vec<String> = r.columns_ref().iter().map(|c| c.name_str().to_lowercase()).collect();
    let pos = |n: &str| names.iter().position(|x| x == n);
    let est = pos("rows").and_then(|i| opt_i(r, i));
    let filtered = pos("filtered").and_then(|i| opt_s(r, i)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(100.0);
    Ok(est.map(|n| (n as f64 * filtered / 100.0).round() as i64))
}

/// 集成测试：MOORING_TEST_MYSQL="host:port:user:password:db"
#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Engine, Env};

    #[test]
    fn quoting_and_positions() {
        assert_eq!(quote_ident("we`ird"), "`we``ird`");
        assert_eq!(quote_literal(r"it's \n", true), r"'it''s \\n'");
        assert_eq!(quote_literal(r"it's \n", false), r"'it''s \n'");
        let sql = "SELECT * FORM t";
        let msg = "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'FORM t' at line 1";
        assert_eq!(error_position(sql, msg), Some(10));
        let req = BrowseRequest {
            schema: "app".into(),
            table: "orders".into(),
            filters: vec![Filter { column: "note".into(), op: "contains".into(), value: "50%_off!".into(), ..Default::default() }],
            sort_column: Some("id".into()),
            sort_desc: true,
            limit: Some(100),
            offset: 0,
        };
        assert_eq!(
            browse_sql(&req, true),
            "SELECT * FROM `app`.`orders` WHERE CAST(`note` AS CHAR) LIKE '%50!%!_off!!%' ESCAPE '!' ORDER BY `id` DESC LIMIT 100"
        );
        let any = Filter { op: "anycontains".into(), value: "x".into(), columns: vec!["a".into(), "b".into()], ..Default::default() };
        assert_eq!(
            where_clause(&[any], true).as_deref(),
            Some("(CAST(`a` AS CHAR) LIKE '%x%' ESCAPE '!' OR CAST(`b` AS CHAR) LIKE '%x%' ESCAPE '!')")
        );
    }

    fn cfg(read_only: bool) -> Option<(ConnectionConfig, String)> {
        let spec = std::env::var("MOORING_TEST_MYSQL").ok()?;
        let p: Vec<&str> = spec.splitn(5, ':').collect();
        Some((
            ConnectionConfig {
                id: "test".into(),
                engine: Engine::Mysql,
                name: "test".into(),
                group: "t".into(),
                env: Env::Local,
                host: p[0].into(),
                port: p[1].parse().unwrap(),
                user: p[2].into(),
                database: p.get(4).copied().unwrap_or("").into(),
                ssl_mode: SslMode::Disable,
                connect_timeout: 5,
                query_timeout: 30,
                max_rows: 50,
                read_only,
                params: vec![],
                srv: false,
                confirm_writes: None,
                op: None,
            },
            p[3].to_string(),
        ))
    }

    #[tokio::test]
    async fn mysql_end_to_end() {
        let Some((c, pw)) = cfg(true) else { return };
        let s = connect(&c, Some(&pw)).await.unwrap();
        println!("version {}", s.server_version);
        let schemas = list_schemas(&s).await.unwrap();
        println!("{:?}", schemas.iter().map(|x| (&x.name, x.tables)).collect::<Vec<_>>());
        assert!(schemas.iter().any(|x| x.name == "information_schema"));

        let rs = Arc::new(ResultSet::new());
        let sum = run_query(
            &s,
            "SELECT TABLE_SCHEMA, TABLE_NAME, CAST(TABLE_ROWS AS SIGNED) n, CREATE_TIME, NULL x FROM information_schema.TABLES",
            rs.clone(),
            |_| {},
        )
        .await
        .unwrap();
        assert!(sum.truncated && sum.rows == 50, "{sum:?}");
        assert_eq!(sum.columns[2].kind, ColumnKind::Number);
        assert_eq!(sum.columns[3].kind, ColumnKind::Time);
        // 截断后连接还能用
        let rs2 = Arc::new(ResultSet::new());
        run_query(&s, "SELECT 1.50 AS a, 'x' AS b", rs2.clone(), |_| {}).await.unwrap();
        assert_eq!(rs2.slice(0, 1, 100), vec![vec![Some("1.50".to_string()), Some("x".to_string())]]);

        // 语法错误带位置
        let err = run_query(&s, "SELECT * FORM t", Arc::new(ResultSet::new()), |_| {}).await.unwrap_err();
        assert!(matches!(err, AppError::Db(ref d) if d.code == "1064" && d.position == Some(10)), "{err:?}");

        // 只读会话拒绝写
        let err = run_query(&s, "/* x */ DROP TABLE mooring_ro_probe", Arc::new(ResultSet::new()), |_| {})
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Invalid(crate::error::Reason::ReadOnly)), "{err:?}");
        assert!(is_read_statement("-- c\n(SELECT 1)") && is_read_statement("with x as (select 1) select * from x"));
        assert!(!is_read_statement("UPDATE t SET a = 1") && !is_read_statement("SELECT 1 INTO OUTFILE '/tmp/x'"));

        // 找一张用户表看结构和浏览
        let user_schema = schemas.iter().find(|x| !SYSTEM_SCHEMAS.contains(&x.name.as_str()) && x.tables > 0);
        if let Some(sc) = user_schema {
            let tables = list_tables(&s, &sc.name).await.unwrap();
            let t = tables.iter().find(|t| t.kind == "table").unwrap();
            let st = table_structure(&s, &sc.name, &t.name).await.unwrap();
            println!("{}.{}: {} cols, {} idx, ddl:\n{}", sc.name, t.name, st.columns.len(), st.indexes.len(), st.ddl);
            for t in tables.iter().filter(|t| t.kind == "table") {
                for x in table_structure(&s, &sc.name, &t.name).await.unwrap().indexes {
                    println!("  index {}.{} [{}] size={:?} usage={:?}", t.name, x.name, x.columns, x.size_bytes, x.scans);
                    assert!(!x.columns.contains('`'), "显示用列名不带引号");
                }
            }
            let req = BrowseRequest {
                schema: sc.name.clone(),
                table: t.name.clone(),
                filters: vec![],
                sort_column: None,
                sort_desc: false,
                limit: Some(10),
                offset: 0,
            };
            let rs3 = Arc::new(ResultSet::new());
            run_query(&s, &browse_sql(&req, s.backslash_escapes), rs3, |_| {}).await.unwrap();
            println!("count {:?}", count_rows(&s, &sc.name, &t.name, &[]).await.unwrap());
            println!("estimate {:?}", estimate_rows(&s, &sc.name, &t.name, &[]).await.unwrap());
        }

        // 取消
        let s = Arc::new(s);
        let s2 = s.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            s2.cancel().await.unwrap();
        });
        let t = Instant::now();
        let r = run_query(&s, "SELECT SLEEP(5)", Arc::new(ResultSet::new()), |_| {}).await;
        println!("cancel -> {r:?} after {:?}", t.elapsed());
        assert!(t.elapsed() < Duration::from_secs(3));
    }
}
