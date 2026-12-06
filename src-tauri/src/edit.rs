//! 表数据编辑：前端提交结构化的修改（改哪些格、新增哪些行、删除哪些行），
//! 这里拼成 SQL。预览和执行用同一份语句，在一个事务里执行，任一条失败整体回滚。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, Reason};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum EditValue {
    Null,
    Default,
    Text { value: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColValue {
    pub column: String,
    pub value: EditValue,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdate {
    /// 定位这一行的键值，和 TableEdit.key 一一对应
    pub key: Vec<Option<String>>,
    pub set: Vec<ColValue>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableEdit {
    pub schema: String,
    pub table: String,
    /// 定位行用的列：主键，没有主键时用非空唯一键
    pub key: Vec<String>,
    /// 数值列：值长得像数字时不加引号，SQL 更好读
    #[serde(default)]
    pub numeric: Vec<String>,
    #[serde(default)]
    pub updates: Vec<RowUpdate>,
    /// 每行只列出不用默认值的列
    #[serde(default)]
    pub inserts: Vec<Vec<ColValue>>,
    #[serde(default)]
    pub deletes: Vec<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Copy)]
pub enum Dialect {
    Pg,
    /// backslash：服务器没开 NO_BACKSLASH_ESCAPES，字符串里的反斜杠要转义
    My { backslash: bool },
}

/// PostgreSQL 的保留字：用作标识符时必须加引号
const PG_RESERVED: &[&str] = &[
    "all", "analyse", "analyze", "and", "any", "array", "as", "asc", "asymmetric", "authorization", "binary", "both",
    "case", "cast", "check", "collate", "collation", "column", "concurrently", "constraint", "create", "cross",
    "current_catalog", "current_date", "current_role", "current_schema", "current_time", "current_timestamp",
    "current_user", "default", "deferrable", "desc", "distinct", "do", "else", "end", "except", "false", "fetch", "for",
    "foreign", "freeze", "from", "full", "grant", "group", "having", "ilike", "in", "initially", "inner", "intersect",
    "into", "is", "isnull", "join", "lateral", "leading", "left", "like", "limit", "localtime", "localtimestamp",
    "natural", "not", "notnull", "null", "offset", "on", "only", "or", "order", "outer", "overlaps", "placing",
    "primary", "references", "returning", "right", "select", "session_user", "similar", "some", "symmetric",
    "system_user", "table", "tablesample", "then", "to", "trailing", "true", "union", "unique", "user", "using",
    "variadic", "verbose", "when", "where", "window", "with",
];

impl Dialect {
    /// PG：只在需要时加引号（大写、特殊字符、保留字）；MySQL：一律加反引号
    pub fn ident(self, s: &str) -> String {
        match self {
            Dialect::Pg => {
                let plain = s.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c == '_')
                    && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '$')
                    && !PG_RESERVED.contains(&s);
                if plain { s.to_string() } else { crate::pg_meta::quote_ident(s) }
            }
            Dialect::My { .. } => crate::mysql::quote_ident(s),
        }
    }

    /// 字符串字面量（按方言转义）
    pub fn text_literal(self, s: &str) -> String {
        match self {
            Dialect::Pg => crate::pg_meta::quote_literal(s),
            Dialect::My { backslash } => crate::mysql::quote_literal(s, backslash),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Statement {
    pub sql: String,
    /// UPDATE / DELETE：必须正好命中一行，否则说明这行已被别人改掉或删除
    pub one_row: bool,
}

fn is_number(s: &str) -> bool {
    let t = s.strip_prefix('-').unwrap_or(s);
    let mut parts = t.splitn(2, '.');
    let int = parts.next().unwrap_or("");
    let frac = parts.next();
    !int.is_empty() && int.bytes().all(|b| b.is_ascii_digit()) && frac.is_none_or(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()))
}

struct Ctx<'a> {
    e: &'a TableEdit,
    d: Dialect,
}

impl Ctx<'_> {
    fn literal(&self, column: &str, v: &str) -> String {
        if is_number(v) && self.e.numeric.iter().any(|c| c == column) {
            v.to_string()
        } else {
            self.d.text_literal(v)
        }
    }

    fn value(&self, c: &ColValue) -> String {
        match &c.value {
            EditValue::Null => "NULL".into(),
            EditValue::Default => "DEFAULT".into(),
            EditValue::Text { value } => self.literal(&c.column, value),
        }
    }

    fn table(&self) -> String {
        format!("{}.{}", self.d.ident(&self.e.schema), self.d.ident(&self.e.table))
    }

    fn where_key(&self, key: &[Option<String>]) -> Result<String, AppError> {
        if key.len() != self.e.key.len() || key.is_empty() {
            return Err(AppError::Invalid(Reason::NoRowKey));
        }
        Ok(self
            .e
            .key
            .iter()
            .zip(key)
            .map(|(c, v)| match v {
                Some(v) => format!("{} = {}", self.d.ident(c), self.literal(c, v)),
                None => format!("{} IS NULL", self.d.ident(c)),
            })
            .collect::<Vec<_>>()
            .join(" AND "))
    }
}

/// 顺序：先改、再新增、最后删除
pub fn build(e: &TableEdit, d: Dialect) -> Result<Vec<Statement>, AppError> {
    let cx = Ctx { e, d };
    let table = cx.table();
    let mut out = Vec::new();
    for u in &e.updates {
        if u.set.is_empty() {
            continue;
        }
        let set = u.set.iter().map(|c| format!("{} = {}", d.ident(&c.column), cx.value(c))).collect::<Vec<_>>().join(", ");
        out.push(Statement {
            sql: format!("UPDATE {table} SET {set} WHERE {};", cx.where_key(&u.key)?),
            one_row: true,
        });
    }
    for row in &e.inserts {
        let cols: Vec<&ColValue> = row.iter().filter(|c| !matches!(c.value, EditValue::Default)).collect();
        let sql = if cols.is_empty() {
            match d {
                Dialect::Pg => format!("INSERT INTO {table} DEFAULT VALUES;"),
                Dialect::My { .. } => format!("INSERT INTO {table} () VALUES ();"),
            }
        } else {
            format!(
                "INSERT INTO {table} ({}) VALUES ({});",
                cols.iter().map(|c| d.ident(&c.column)).collect::<Vec<_>>().join(", "),
                cols.iter().map(|c| cx.value(c)).collect::<Vec<_>>().join(", ")
            )
        };
        out.push(Statement { sql, one_row: false });
    }
    for key in &e.deletes {
        out.push(Statement {
            sql: format!("DELETE FROM {table} WHERE {};", cx.where_key(key)?),
            one_row: true,
        });
    }
    Ok(out)
}

/// 执行失败：第几条语句（等于语句数时是 COMMIT 失败）和错误
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyFailure {
    pub index: usize,
    pub error: AppError,
}

/// 在一个事务里执行；返回每条语句影响的行数
pub async fn apply_pg(client: &tokio_postgres::Client, stmts: &[Statement]) -> Result<Vec<u64>, ApplyFailure> {
    let fail = |index, error| ApplyFailure { index, error };
    client.batch_execute("BEGIN").await.map_err(|e| fail(0, e.into()))?;
    let mut counts = Vec::with_capacity(stmts.len());
    for (i, st) in stmts.iter().enumerate() {
        let r = match client.execute(st.sql.as_str(), &[]).await {
            Ok(n) if st.one_row && n != 1 => Err(AppError::Invalid(Reason::RowNotMatched)),
            Ok(n) => Ok(n),
            Err(e) => Err(e.into()),
        };
        match r {
            Ok(n) => counts.push(n),
            Err(e) => {
                let _ = client.batch_execute("ROLLBACK").await;
                return Err(fail(i, e));
            }
        }
    }
    if let Err(e) = client.batch_execute("COMMIT").await {
        let _ = client.batch_execute("ROLLBACK").await;
        return Err(fail(stmts.len(), e.into()));
    }
    Ok(counts)
}

/// MySQL 的 UPDATE 默认返回“实际改变的行数”，值没变时是 0；从 info 里取“匹配的行数”
pub fn rows_matched(info: &str) -> Option<u64> {
    let rest = info.split("Rows matched:").nth(1)?;
    rest.split_whitespace().next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cv(column: &str, value: EditValue) -> ColValue {
        ColValue { column: column.into(), value }
    }
    fn text(s: &str) -> EditValue {
        EditValue::Text { value: s.into() }
    }

    fn edit() -> TableEdit {
        TableEdit {
            schema: "public".into(),
            table: "users".into(),
            key: vec!["id".into()],
            numeric: vec!["id".into(), "kyc_level".into()],
            updates: vec![RowUpdate {
                key: vec![Some("1003".into())],
                set: vec![cv("nickname", text("阿明")), cv("order", EditValue::Null)],
            }],
            inserts: vec![
                vec![cv("id", EditValue::Default), cv("email", text("a'b\\c")), cv("kyc_level", text("0"))],
                vec![cv("id", EditValue::Default)],
            ],
            deletes: vec![vec![Some("1007".into())]],
        }
    }

    #[test]
    fn pg_sql() {
        let s: Vec<String> = build(&edit(), Dialect::Pg).unwrap().into_iter().map(|s| s.sql).collect();
        assert_eq!(
            s,
            vec![
                "UPDATE public.users SET nickname = '阿明', \"order\" = NULL WHERE id = 1003;",
                "INSERT INTO public.users (email, kyc_level) VALUES ('a''b\\c', 0);",
                "INSERT INTO public.users DEFAULT VALUES;",
                "DELETE FROM public.users WHERE id = 1007;",
            ]
        );
    }

    #[test]
    fn mysql_sql() {
        let mut e = edit();
        e.schema = "kp".into();
        let s: Vec<String> = build(&e, Dialect::My { backslash: true }).unwrap().into_iter().map(|s| s.sql).collect();
        assert_eq!(s[1], "INSERT INTO `kp`.`users` (`email`, `kyc_level`) VALUES ('a''b\\\\c', 0);");
        assert_eq!(s[2], "INSERT INTO `kp`.`users` () VALUES ();");
    }

    #[test]
    fn numbers_and_keys() {
        assert!(is_number("12") && is_number("-3.5") && !is_number("1e3") && !is_number("1.") && !is_number("") && !is_number("0x1"));
        let mut e = edit();
        e.updates[0].key = vec![];
        assert!(build(&e, Dialect::Pg).is_err());
        assert_eq!(rows_matched("Rows matched: 1  Changed: 0  Warnings: 0"), Some(1));
    }
}

/// 集成测试：用临时表（会话结束自动消失，不改动库里任何数据）验证提交和整体回滚。
/// 需要 MOORING_TEST_PG / MOORING_TEST_MYSQL，见 pg.rs / mysql.rs。
#[cfg(test)]
mod db_tests {
    use super::*;
    use crate::config::{ConnectionConfig, Engine, Env, SslMode};

    fn cfg(var: &str, engine: Engine) -> Option<(ConnectionConfig, String)> {
        let spec = std::env::var(var).ok()?;
        let p: Vec<&str> = spec.splitn(5, ':').collect();
        let c = serde_json::json!({
            "id": "t", "engine": engine, "name": "t", "group": "", "env": Env::Local,
            "host": p[0], "port": p[1].parse::<u16>().unwrap(), "user": p[2], "database": p.get(4).copied().unwrap_or(""),
            "sslMode": SslMode::Disable, "connectTimeout": 5, "queryTimeout": 30, "maxRows": 100, "readOnly": false
        });
        Some((serde_json::from_value(c).unwrap(), p[3].to_string()))
    }

    fn edit(schema: &str, bad_key: &str) -> TableEdit {
        let t = |s: &str| EditValue::Text { value: s.into() };
        TableEdit {
            schema: schema.into(),
            table: "mooring_edit_t".into(),
            key: vec!["id".into()],
            numeric: vec!["id".into()],
            updates: vec![RowUpdate {
                key: vec![Some("1".into())],
                set: vec![ColValue { column: "name".into(), value: t("it's \\ new") }],
            }],
            inserts: vec![vec![ColValue { column: "id".into(), value: t("3") }, ColValue { column: "name".into(), value: EditValue::Null }]],
            deletes: vec![vec![Some(bad_key.into())]],
        }
    }

    #[tokio::test]
    async fn pg_commit_and_rollback() {
        let Some((c, pw)) = cfg("MOORING_TEST_PG", Engine::Postgres) else { return };
        let s = crate::pg::connect(&c, Some(&pw)).await.unwrap();
        if let Err(e) = s.client.batch_execute("CREATE TEMP TABLE mooring_edit_t (id int PRIMARY KEY, name text); INSERT INTO mooring_edit_t VALUES (1, 'a'), (2, 'b');").await {
            println!("skip: cannot create temp table: {e}");
            return;
        }
        let schema: String = s.client.query_one("SELECT nspname::text FROM pg_namespace WHERE oid = pg_my_temp_schema()", &[]).await.unwrap().get(0);
        // 删除一行不存在的：整体回滚
        let stmts = build(&edit(&schema, "99"), Dialect::Pg).unwrap();
        let f = apply_pg(&s.client, &stmts).await.unwrap_err();
        assert_eq!(f.index, 2);
        assert!(matches!(f.error, AppError::Invalid(Reason::RowNotMatched)));
        let n: i64 = s.client.query_one("SELECT count(*) FROM mooring_edit_t WHERE name = 'a'", &[]).await.unwrap().get(0);
        assert_eq!(n, 1, "rolled back");
        // 正常提交
        let stmts = build(&edit(&schema, "2"), Dialect::Pg).unwrap();
        assert_eq!(apply_pg(&s.client, &stmts).await.unwrap(), vec![1, 1, 1]);
        let rows = s.client.query("SELECT id, name FROM mooring_edit_t ORDER BY id", &[]).await.unwrap();
        let got: Vec<(i32, Option<String>)> = rows.iter().map(|r| (r.get(0), r.get(1))).collect();
        assert_eq!(got, vec![(1, Some("it's \\ new".into())), (3, None)]);
    }

    #[tokio::test]
    async fn mysql_commit_and_rollback() {
        let Some((mut c, pw)) = cfg("MOORING_TEST_MYSQL", Engine::Mysql) else { return };
        c.database = String::new();
        let s = crate::mysql::connect(&c, Some(&pw)).await.unwrap();
        // 临时表只在本会话可见；挂在第一个业务库下（MySQL 8 不允许放在系统库）
        let schemas = crate::mysql::list_schemas(&s).await.unwrap();
        let Some(schema) = schemas
            .iter()
            .map(|x| x.name.as_str())
            .find(|n| !["mysql", "information_schema", "performance_schema", "sys"].contains(n))
        else {
            println!("skip: no user schema");
            return;
        };
        let setup = format!(
            "CREATE TEMPORARY TABLE `{schema}`.mooring_edit_t (id int PRIMARY KEY, name text); INSERT INTO `{schema}`.mooring_edit_t VALUES (1, 'a'), (2, 'b');"
        );
        let d = Dialect::My { backslash: s.backslash_escapes() };
        if let Err(e) = s.apply_edits(&[Statement { sql: setup, one_row: false }]).await {
            println!("skip: cannot create temp table: {:?}", e.error);
            return;
        }
        let f = s.apply_edits(&build(&edit(schema, "99"), d).unwrap()).await.unwrap_err();
        assert_eq!(f.index, 2);
        // 第二次：同值 UPDATE 也算命中一行（按 Rows matched 判断）
        let mut e = edit(schema, "2");
        e.updates[0].set[0].value = EditValue::Text { value: "a".into() };
        assert_eq!(s.apply_edits(&build(&e, d).unwrap()).await.unwrap(), vec![1, 1, 1]);
        let n = s
            .apply_edits(&[Statement { sql: format!("UPDATE `{schema}`.mooring_edit_t SET name = name WHERE id IN (1, 3)"), one_row: false }])
            .await
            .unwrap();
        assert_eq!(n, vec![2], "rows 1 and 3 exist, 2 deleted");
    }
}
