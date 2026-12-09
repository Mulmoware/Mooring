//! PostgreSQL：建立连接、执行 SQL、取消查询。
//!
//! 执行流程：
//! 1. 先 `prepare` 拿列名和列类型（用于对齐和着色；语法错误也在这一步带位置返回）。
//! 2. 再用简单查询协议流式读取：服务端直接给文本格式，numeric / jsonb / timestamptz / 数组等
//!    的显示与 psql 完全一致，不需要逐类型转换。
//! 3. 行写进 ResultStore，前端按可视范围用 fetch_rows 拉取。
//! 4. 读满 max_rows 后停止读取并发送取消请求。

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{StreamExt, pin_mut};
use native_tls::TlsConnector;
use postgres_native_tls::MakeTlsConnector;
use serde::Serialize;
use tokio_postgres::{CancelToken, Client, SimpleQueryMessage, config::SslMode as PgSslMode};

use crate::config::{ConnectionConfig, SslMode};
use crate::error::{AppError, AppResult, Reason};
use crate::results::{Column, ColumnKind, ResultSet, Row};

pub struct Session {
    pub client: Client,
    cancel: CancelToken,
    tls: MakeTlsConnector,
    pub server_version: String,
    pub config: ConnectionConfig,
    /// 这条会话现在的 search_path：外层 None 是不知道（执行过改它的语句），Some(None) 是连接默认值
    search_path: parking_lot::Mutex<Option<Option<String>>>,
}

fn tls_connector(mode: SslMode) -> AppResult<MakeTlsConnector> {
    let mut b = TlsConnector::builder();
    // 与 libpq 语义一致：prefer / require 只加密不校验证书，verify-full 校验证书和主机名。
    if mode != SslMode::VerifyFull {
        b.danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true);
    }
    let c = b.build().map_err(|e| AppError::TlsInit(e.to_string()))?;
    Ok(MakeTlsConnector::new(c))
}

fn pg_config(cfg: &ConnectionConfig, password: Option<&str>) -> tokio_postgres::Config {
    let mut c = tokio_postgres::Config::new();
    c.host(cfg.host.trim())
        .port(cfg.port)
        .user(cfg.user.trim())
        .connect_timeout(Duration::from_secs(u64::from(cfg.connect_timeout.max(1))))
        .application_name("mooring")
        .ssl_mode(match cfg.ssl_mode {
            SslMode::Disable => PgSslMode::Disable,
            SslMode::Prefer => PgSslMode::Prefer,
            SslMode::Require | SslMode::VerifyFull => PgSslMode::Require,
        });
    if !cfg.database.trim().is_empty() {
        c.dbname(cfg.database.trim());
    }
    if let Some(p) = password {
        c.password(p);
    }
    for (k, v) in &cfg.params {
        if k == "application_name" {
            c.application_name(v);
        }
    }
    // 只读和查询超时放在启动参数里，对这个会话的每条语句都生效。
    let mut opts = Vec::new();
    if cfg.read_only {
        opts.push("-c default_transaction_read_only=on".to_string());
    }
    if cfg.query_timeout > 0 {
        opts.push(format!(
            "-c statement_timeout={}",
            u64::from(cfg.query_timeout) * 1000
        ));
    }
    if !opts.is_empty() {
        c.options(opts.join(" "));
    }
    c
}

pub async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> AppResult<Session> {
    let tls = tls_connector(cfg.ssl_mode)?;
    let (client, connection) = pg_config(cfg, password).connect(tls.clone()).await?;
    tokio::spawn(async move {
        if let Err(e) = connection.await {
            eprintln!("postgres connection closed: {e}");
        }
    });
    let server_version = match client
        .simple_query("SHOW server_version")
        .await?
        .into_iter()
        .find_map(|m| match m {
            SimpleQueryMessage::Row(r) => r.get(0).map(str::to_string),
            _ => None,
        }) {
        Some(v) => v.split_whitespace().next().unwrap_or(&v).to_string(),
        None => String::new(),
    };
    Ok(Session {
        cancel: client.cancel_token(),
        client,
        tls,
        server_version,
        config: cfg.clone(),
        search_path: parking_lot::Mutex::new(Some(None)),
    })
}

impl Session {
    /// 查询标签选了 schema：执行前把 search_path 设成它（None 为连接默认值）。会话由多个标签共用，每次都核对
    pub async fn use_schema(&self, schema: Option<&str>) -> AppResult<()> {
        let want = schema.map(str::to_string);
        if self.search_path.lock().as_ref() == Some(&want) {
            return Ok(());
        }
        let sql = match &want {
            Some(s) => format!("SET search_path TO {}", crate::pg_meta::quote_ident(s)),
            None => "RESET search_path".to_string(),
        };
        self.client.batch_execute(&sql).await?;
        *self.search_path.lock() = Some(want);
        Ok(())
    }

    /// 执行过的语句可能改了 search_path：下次执行前重新设
    pub fn note_sql(&self, sql: &str) {
        if may_change_search_path(sql) {
            *self.search_path.lock() = None;
        }
    }

    pub async fn cancel(&self) -> AppResult<()> {
        self.cancel.cancel_query(self.tls.clone()).await?;
        Ok(())
    }
}

/// 语句可能让 search_path 变得和缓存不一样：直接改它，或结束事务（事务里 SET 的值在回滚时恢复，
/// 包括 Mooring 自己切 schema 时发的 SET；出错的事务 COMMIT 也是回滚），或 DISCARD / RESET 全部。
/// 宁可多设一次，不能让不带 schema 的写操作落到同名的别的表上
pub(crate) fn may_change_search_path(sql: &str) -> bool {
    sql.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).any(|w| {
        // SET SCHEMA 'x' 是 SET search_path 的别名
        ["search_path", "schema", "rollback", "abort", "commit", "end", "discard", "reset", "savepoint", "release"]
            .iter()
            .any(|k| w.eq_ignore_ascii_case(k))
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum QueryEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        result_id: String,
        columns: Vec<Column>,
    },
    #[serde(rename_all = "camelCase")]
    Progress { rows: usize },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuerySummary {
    pub result_id: String,
    pub columns: Vec<Column>,
    pub rows: usize,
    /// 读满上限后提前停止
    pub truncated: bool,
    pub elapsed_ms: u64,
    /// 非查询语句（UPDATE / INSERT …）的受影响行数
    pub affected: Option<u64>,
    pub returns_rows: bool,
    /// 执行完后这个会话还在事务里（BEGIN 之后、MySQL autocommit = 0），修改要提交后才生效
    pub in_tx: bool,
}

fn column_kind(ty: &tokio_postgres::types::Type) -> ColumnKind {
    use tokio_postgres::types::Type;
    match *ty {
        Type::INT2
        | Type::INT4
        | Type::INT8
        | Type::FLOAT4
        | Type::FLOAT8
        | Type::NUMERIC
        | Type::OID
        | Type::MONEY => ColumnKind::Number,
        Type::BOOL => ColumnKind::Bool,
        Type::JSON | Type::JSONB => ColumnKind::Json,
        Type::DATE
        | Type::TIME
        | Type::TIMETZ
        | Type::TIMESTAMP
        | Type::TIMESTAMPTZ
        | Type::INTERVAL => ColumnKind::Time,
        Type::BYTEA => ColumnKind::Binary,
        _ => ColumnKind::Text,
    }
}

/// 进度事件最少间隔，避免每批几百行都触发一次前端渲染。
const PROGRESS_EVERY: Duration = Duration::from_millis(120);
const FLUSH_ROWS: usize = 2000;

/// 只读连接每条语句前都重新设一次只读。启动参数只是会话默认值，用户可以用
/// `SET default_transaction_read_only = off`、`set_config(...)`、`BEGIN READ WRITE` 改掉；
/// 这里把会话默认和当前事务（在 BEGIN 开的事务里时）都设回只读。
/// 事务里一旦执行过语句就不能再从只读改成读写，所以一条语句自己改不了自己。
/// 这只是防误操作，生产库还是应该用数据库里的只读账号。
async fn enforce_read_only(session: &Session) {
    if session.config.read_only {
        // 失败只会是事务已出错（只剩 ROLLBACK 能用）或连接断了，用户的语句同样执行不了写入
        let _ = session
            .client
            .simple_query("SELECT set_config('default_transaction_read_only', 'on', false), set_config('transaction_read_only', 'on', true)")
            .await;
    }
}

pub async fn run_query(
    session: &Session,
    sql: &str,
    result: Arc<ResultSet>,
    mut emit: impl FnMut(QueryEvent),
) -> AppResult<QuerySummary> {
    let started = Instant::now();
    enforce_read_only(session).await;
    let max_rows = session.config.max_rows as usize;

    let stmt = session.client.prepare(sql).await.map_err(|e| {
        if e.code() == Some(&tokio_postgres::error::SqlState::SYNTAX_ERROR)
            && e.as_db_error()
                .is_some_and(|d| d.message().contains("multiple commands"))
        {
            AppError::Invalid(Reason::MultipleStatements)
        } else {
            e.into()
        }
    })?;
    let columns: Vec<Column> = stmt
        .columns()
        .iter()
        .map(|c| Column {
            name: c.name().to_string(),
            type_name: c.type_().name().to_string(),
            kind: column_kind(c.type_()),
        })
        .collect();
    let returns_rows = !columns.is_empty();
    result.set_columns(columns.clone());
    emit(QueryEvent::Started {
        result_id: result.id.clone(),
        columns: columns.clone(),
    });

    let stream = session.client.simple_query_raw(sql).await?;
    pin_mut!(stream);

    let mut buf: Vec<Row> = Vec::with_capacity(FLUSH_ROWS);
    let mut total = 0usize;
    let mut affected = None;
    let mut truncated = false;
    let mut last_emit = Instant::now();

    while let Some(msg) = stream.next().await {
        match msg? {
            SimpleQueryMessage::Row(row) => {
                let vals: Row = (0..row.len())
                    .map(|i| row.get(i).map(Box::<str>::from))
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
            SimpleQueryMessage::CommandComplete(n) => affected = Some(n),
            _ => {}
        }
    }
    result.append(buf);

    if truncated {
        // 停止读取后让服务端也停下，剩余数据由连接任务丢弃。
        let _ = session.cancel().await;
    }

    Ok(QuerySummary {
        result_id: result.id.clone(),
        columns,
        rows: total,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
        affected: if returns_rows { None } else { affected },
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
    let stmt = session.client.prepare(sql).await?;
    on_columns(
        stmt.columns()
            .iter()
            .map(|c| Column {
                name: c.name().to_string(),
                type_name: c.type_().name().to_string(),
                kind: column_kind(c.type_()),
            })
            .collect(),
    )?;
    let stream = session.client.simple_query_raw(sql).await?;
    pin_mut!(stream);
    let mut n = 0u64;
    while let Some(msg) = stream.next().await {
        if let SimpleQueryMessage::Row(row) = msg? {
            let cells: Vec<Option<&str>> = (0..row.len()).map(|i| row.get(i)).collect();
            n += 1;
            if !on_row(&cells)? {
                let _ = session.cancel().await;
                break;
            }
        }
    }
    Ok(n)
}

/// 集成测试：需要一个可连接的 PostgreSQL，设置 MOORING_TEST_PG="host:port:user:password:db" 后运行。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spots_search_path_resets() {
        assert!(may_change_search_path("ROLLBACK"));
        assert!(may_change_search_path("rollback to savepoint a"));
        assert!(may_change_search_path("COMMIT;"));
        assert!(may_change_search_path("set search_path to x"));
        assert!(may_change_search_path("END"));
        assert!(may_change_search_path("SET SCHEMA 'billing'"));
        assert!(!may_change_search_path("select * from appendix where spend > 0"));
    }
    use crate::config::Env;

    fn cfg(max_rows: u32, read_only: bool) -> Option<(ConnectionConfig, String)> {
        let spec = std::env::var("MOORING_TEST_PG").ok()?;
        let p: Vec<&str> = spec.splitn(5, ':').collect();
        Some((
            ConnectionConfig {
                id: "test".into(),
                engine: crate::config::Engine::Postgres,
                name: "test".into(),
                group: "t".into(),
                env: Env::Local,
                host: p[0].into(),
                port: p[1].parse().unwrap(),
                user: p[2].into(),
                database: p[4].into(),
                ssl_mode: SslMode::Disable,
                connect_timeout: 5,
                query_timeout: 30,
                max_rows,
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
    async fn reads_metadata_and_structure() {
        let Some((c, pw)) = cfg(1000, true) else {
            return;
        };
        let s = connect(&c, Some(&pw)).await.unwrap();
        let dbs = crate::pg_meta::list_databases(&s.client).await.unwrap();
        assert!(dbs.contains(&c.database));
        let schemas = crate::pg_meta::list_schemas(&s.client).await.unwrap();
        assert_eq!(schemas[0].name, "public");
        let tables = crate::pg_meta::list_tables(&s.client, "public").await.unwrap();
        assert!(tables.iter().any(|t| t.name == "orders"));
        let st = crate::pg_meta::table_structure(&s.client, "public", "orders").await.unwrap();
        assert!(st.columns.iter().any(|c| c.name == "id"));
        assert!(st.ddl.starts_with("-- Dumped from database version"), "{}", st.ddl);
        assert!(st.ddl.contains("\nCREATE TABLE public.orders (\n"), "{}", st.ddl);
        assert!(st.ddl.contains("nextval('public.orders_id_seq'::regclass)"), "{}", st.ddl);
        assert!(st.ddl.contains("REFERENCES public.users("), "{}", st.ddl);
        println!("{}", st.ddl);
        println!("{:?}", st.indexes);
    }

    #[tokio::test]
    async fn streams_text_values_and_truncates() {
        let Some((c, pw)) = cfg(1000, true) else {
            return;
        };
        let s = connect(&c, Some(&pw)).await.unwrap();
        assert!(!s.server_version.is_empty());
        let rs = Arc::new(ResultSet::new());
        let mut progress = 0;
        let sum = run_query(
            &s,
            "SELECT id, amount, meta, created_at, note FROM orders ORDER BY id",
            rs.clone(),
            |e| {
                if matches!(e, QueryEvent::Progress { .. }) {
                    progress += 1;
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(sum.rows, 1000);
        assert!(sum.truncated);
        assert_eq!(rs.len(), 1000);
        assert_eq!(sum.columns[1].kind, ColumnKind::Number);
        assert_eq!(sum.columns[2].type_name, "jsonb");
        // 截断后连接仍可继续使用
        let rs2 = Arc::new(ResultSet::new());
        let sum2 = run_query(
            &s,
            "SELECT 1::numeric(5,2) AS x, NULL::text AS n",
            rs2.clone(),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(sum2.rows, 1);
        assert_eq!(
            rs2.slice(0, 1, 100),
            vec![vec![Some("1.00".to_string()), None]]
        );
        let _ = progress;
    }

    #[tokio::test]
    async fn reports_position_and_read_only() {
        let Some((c, pw)) = cfg(1000, true) else {
            return;
        };
        let s = connect(&c, Some(&pw)).await.unwrap();
        let err = run_query(
            &s,
            "SELECT o.id, o.amout FROM orders o",
            Arc::new(ResultSet::new()),
            |_| {},
        )
        .await
        .unwrap_err();
        match err {
            AppError::Db(d) => {
                assert_eq!(d.code, "42703");
                assert_eq!(d.position, Some(14));
            }
            e => panic!("unexpected {e:?}"),
        }
        let err = run_query(
            &s,
            "UPDATE orders SET note = 'x' WHERE id = 1",
            Arc::new(ResultSet::new()),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, AppError::Db(ref d) if d.code == "25006"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn cancels_running_query() {
        let Some((c, pw)) = cfg(1000, false) else {
            return;
        };
        let s = Arc::new(connect(&c, Some(&pw)).await.unwrap());
        let s2 = s.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            s2.cancel().await.unwrap();
        });
        let err = run_query(
            &s,
            "SELECT pg_sleep(10)",
            Arc::new(ResultSet::new()),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, AppError::Db(ref d) if d.code == "57014"),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn read_only_cannot_be_switched_off() {
        let Some((c, pw)) = cfg(1000, true) else {
            return;
        };
        let s = connect(&c, Some(&pw)).await.unwrap();
        let run = |sql: &'static str| run_query(&s, sql, Arc::new(ResultSet::new()), |_| {});
        run("SET default_transaction_read_only = off").await.unwrap();
        assert!(run("CREATE TEMP TABLE ro_probe (x int)").await.is_err());
        run("BEGIN READ WRITE").await.unwrap();
        assert!(run("CREATE TEMP TABLE ro_probe (x int)").await.is_err());
        let _ = run("ROLLBACK").await;
    }

    #[tokio::test]
    async fn rejects_multiple_statements() {
        let Some((c, pw)) = cfg(1000, false) else {
            return;
        };
        let s = connect(&c, Some(&pw)).await.unwrap();
        let err = run_query(&s, "SELECT 1; SELECT 2", Arc::new(ResultSet::new()), |_| {})
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Invalid(_)), "{err:?}");
    }
}
