use serde::Serialize;

/// 返回给前端的错误。界面文字由前端按当前语言翻译，这里只给出种类和代码；
/// 数据库错误带上 SQLSTATE 和出错位置，前端据此显示错误卡片（代码徽标 + 位置 + 波浪线）。
/// 驱动和服务端给出的原始信息（英文）原样透传。
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Db(DbErrorInfo),
    #[error("{0}")]
    Connection(String),
    #[error("TLS init failed: {0}")]
    TlsInit(String),
    #[error("keychain: {0}")]
    Keychain(String),
    /// 1Password CLI 返回的错误（原文透传）
    #[error("1Password: {0}")]
    OnePassword(String),
    #[error("{0}")]
    Io(String),
    #[error("invalid input: {0:?}")]
    Invalid(Reason),
    #[error("unknown connection {0}")]
    UnknownConnection(String),
    #[error("result released")]
    UnknownResult,
}

/// 输入或状态不合法的原因，前端映射到 error.invalid.<reason>
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    NameRequired,
    HostRequired,
    UserRequired,
    MaxRowsZero,
    MultipleStatements,
    EmptySql,
    QueryRunning,
    GroupNameRequired,
    GroupNotEmpty,
    GroupNotFound,
    GroupExists,
    /// 只读连接上执行了写语句（MySQL / Redis 在应用层拦截）
    ReadOnly,
    /// 这个操作不适用于该连接的数据库类型
    WrongEngine,
    /// 表没有主键或非空唯一键，没法定位要改的行
    NoRowKey,
    /// UPDATE / DELETE 没有命中正好一行：这行可能已被别人修改或删除
    RowNotMatched,
    /// MongoDB：输入的筛选、投影、排序、聚合阶段或文档不是合法的 Extended JSON / 文档
    BadDocument,
    /// MongoDB：聚合预览里有会写数据的阶段（$out / $merge）
    AggWrite,
    /// 没找到 1Password CLI（op）
    OpNotInstalled,
    ConnectionChanged,
    VaultUnlinkPending,
    /// 标签的事务（或一批语句）所在的连接断开换了新的：事务已经没了，这条不执行
    TransactionLost,
    /// 另一个标签在这个会话上有未结束的事务，或一批语句还没执行完
    SessionBusy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbErrorInfo {
    pub code: String,
    pub message: String,
    pub detail: Option<String>,
    pub hint: Option<String>,
    /// 出错位置：SQL 文本中的字符序号（从 1 开始），来自服务端
    pub position: Option<u32>,
}

impl std::fmt::Display for DbErrorInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl From<tokio_postgres::Error> for AppError {
    fn from(e: tokio_postgres::Error) -> Self {
        if let Some(db) = e.as_db_error() {
            let position = match db.position() {
                Some(tokio_postgres::error::ErrorPosition::Original(p)) => Some(*p),
                _ => None,
            };
            return AppError::Db(DbErrorInfo {
                code: db.code().code().to_string(),
                message: db.message().to_string(),
                detail: db.detail().map(str::to_string),
                hint: db.hint().map(str::to_string),
                position,
            });
        }
        AppError::Connection(describe_pg_error(&e))
    }
}

/// tokio-postgres 的非数据库错误信息比较简略，把底层原因拼出来，方便排查连接问题。
fn describe_pg_error(e: &tokio_postgres::Error) -> String {
    use std::error::Error;
    let mut msg = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        let s_str = s.to_string();
        if !msg.contains(&s_str) {
            msg.push_str(": ");
            msg.push_str(&s_str);
        }
        src = s.source();
    }
    msg
}

impl From<keyring::Error> for AppError {
    fn from(e: keyring::Error) -> Self {
        AppError::Keychain(e.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Io(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Io(e.to_string())
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ErrorPayload<'a> {
    Db(&'a DbErrorInfo),
    Connection { message: &'a str },
    TlsInit { message: &'a str },
    Keychain { message: &'a str },
    OnePassword { message: &'a str },
    Io { message: &'a str },
    Invalid { reason: Reason },
    UnknownConnection,
    UnknownResult,
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            AppError::Db(info) => ErrorPayload::Db(info),
            AppError::Connection(m) => ErrorPayload::Connection { message: m },
            AppError::TlsInit(m) => ErrorPayload::TlsInit { message: m },
            AppError::Keychain(m) => ErrorPayload::Keychain { message: m },
            AppError::OnePassword(m) => ErrorPayload::OnePassword { message: m },
            AppError::Io(m) => ErrorPayload::Io { message: m },
            AppError::Invalid(r) => ErrorPayload::Invalid { reason: *r },
            AppError::UnknownConnection(_) => ErrorPayload::UnknownConnection,
            AppError::UnknownResult => ErrorPayload::UnknownResult,
        }
        .serialize(s)
    }
}

pub type AppResult<T> = Result<T, AppError>;
