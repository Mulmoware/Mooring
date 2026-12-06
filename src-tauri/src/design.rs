//! 表设计器：读出字段的完整定义（改字段时要原样带上的部分不能丢），DDL 由前端按设计稿生成，后端只负责执行。

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesignColumn {
    pub name: String,
    /// 完整类型：MySQL 带上字段单独设置的字符集 / 排序规则，PG 带上 COLLATE
    pub type_sql: String,
    pub nullable: bool,
    /// 默认值的 SQL 写法；MySQL 自增为 AUTO_INCREMENT，PG 标识列为 GENERATED … AS IDENTITY
    pub default_sql: Option<String>,
    pub comment: String,
    pub pk: bool,
    /// MySQL 改字段（MODIFY / CHANGE 会整列重写定义）时要原样带上的部分：ON UPDATE、生成列表达式、INVISIBLE
    pub extra: Option<String>,
    /// 生成列：只改名字和注释
    pub generated: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableDesign {
    /// 新建表时为空
    pub columns: Vec<DesignColumn>,
    /// PG 主键约束名（改主键时先删掉它）
    pub pk_name: Option<String>,
    /// 估算行数；不知道时为 None
    pub rows: Option<i64>,
    /// MySQL：表的存储引擎、字符集、排序规则（新建表时为 None）
    pub engine: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    /// 库的默认字符集和排序规则（PG：数据库编码和 LC_COLLATE）
    pub db_charset: String,
    pub db_collation: String,
    /// MySQL 可用的存储引擎
    pub engines: Vec<String>,
    /// MySQL 的排序规则：(排序规则, 所属字符集, 是否该字符集的默认)
    pub collations: Vec<(String, String, bool)>,
    /// MySQL 字符串里的反斜杠是否是转义符
    pub backslash: bool,
}

/// MySQL 字符串字面量
pub fn my_quote(s: &str, backslash: bool) -> String {
    let mut v = s.replace('\'', "''");
    if backslash {
        v = v.replace('\\', "\\\\");
    }
    format!("'{v}'")
}

fn is_time_fn(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    let base = l.split('(').next().unwrap_or("");
    matches!(base, "current_timestamp" | "now" | "localtime" | "localtimestamp" | "current_date" | "curdate")
        && (!l.contains('(') || l.ends_with(')'))
}

/// information_schema 里的默认值换成 SQL 写法。
/// MySQL 的 COLUMN_DEFAULT 是“值”：字符串不带引号，表达式默认值（8.0.13+）在 EXTRA 里标 DEFAULT_GENERATED；
/// MariaDB 10.2.7+ 已经是 SQL 写法（字符串带引号，没有默认值时是字符串 NULL）。
pub fn my_default_sql(default: Option<&str>, extra: &str, data_type: &str, mariadb: bool, backslash: bool) -> Option<String> {
    let extra_l = extra.to_ascii_lowercase();
    if extra_l.contains("auto_increment") {
        return Some("AUTO_INCREMENT".into());
    }
    let d = default?;
    if mariadb {
        return (d != "NULL").then(|| d.to_string());
    }
    if is_time_fn(d) {
        return Some(d.to_string());
    }
    if extra_l.contains("default_generated") {
        return Some(format!("({d})"));
    }
    let numeric = matches!(
        data_type.to_ascii_lowercase().as_str(),
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal" | "numeric" | "float" | "double" | "real" | "year"
    );
    if (numeric && d.parse::<f64>().is_ok()) || (d.starts_with("b'") && d.ends_with('\'')) {
        return Some(d.to_string());
    }
    Some(my_quote(d, backslash))
}

/// MySQL 改字段时要带上的尾巴：ON UPDATE、生成列、INVISIBLE
pub fn my_extra_tail(extra: &str, generation: Option<&str>) -> Option<String> {
    let l = extra.to_ascii_lowercase();
    let mut parts = Vec::new();
    if let Some(i) = l.find("on update ") {
        let v = extra[i + "on update ".len()..].split_whitespace().next().unwrap_or("");
        if !v.is_empty() {
            parts.push(format!("ON UPDATE {v}"));
        }
    }
    if let Some(g) = generation.filter(|g| !g.is_empty()) {
        let kind = if l.contains("stored generated") { "STORED" } else { "VIRTUAL" };
        parts.push(format!("GENERATED ALWAYS AS ({g}) {kind}"));
    }
    if l.contains("invisible") {
        parts.push("INVISIBLE".into());
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_defaults() {
        assert_eq!(my_default_sql(None, "auto_increment", "bigint", false, true).as_deref(), Some("AUTO_INCREMENT"));
        assert_eq!(my_default_sql(Some("0"), "", "tinyint", false, true).as_deref(), Some("0"));
        assert_eq!(my_default_sql(Some("it's \\ ok"), "", "varchar", false, true).as_deref(), Some("'it''s \\\\ ok'"));
        assert_eq!(my_default_sql(Some("a\\b"), "", "varchar", false, false).as_deref(), Some("'a\\b'"));
        assert_eq!(my_default_sql(Some("CURRENT_TIMESTAMP"), "DEFAULT_GENERATED", "datetime", false, true).as_deref(), Some("CURRENT_TIMESTAMP"));
        assert_eq!(my_default_sql(Some("current_timestamp(3)"), "", "timestamp", false, true).as_deref(), Some("current_timestamp(3)"));
        assert_eq!(my_default_sql(Some("uuid()"), "DEFAULT_GENERATED", "varchar", false, true).as_deref(), Some("(uuid())"));
        assert_eq!(my_default_sql(Some("b'1'"), "", "bit", false, true).as_deref(), Some("b'1'"));
        assert_eq!(my_default_sql(Some("12"), "", "varchar", false, true).as_deref(), Some("'12'"));
        assert_eq!(my_default_sql(None, "", "varchar", false, true), None);
        // MariaDB：已经是 SQL 写法
        assert_eq!(my_default_sql(Some("'x'"), "", "varchar", true, true).as_deref(), Some("'x'"));
        assert_eq!(my_default_sql(Some("NULL"), "", "varchar", true, true), None);
    }

    #[test]
    fn mysql_extra() {
        assert_eq!(
            my_extra_tail("DEFAULT_GENERATED on update CURRENT_TIMESTAMP", None).as_deref(),
            Some("ON UPDATE CURRENT_TIMESTAMP")
        );
        assert_eq!(
            my_extra_tail("STORED GENERATED", Some("(`a` * 2)")).as_deref(),
            Some("GENERATED ALWAYS AS ((`a` * 2)) STORED")
        );
        assert_eq!(my_extra_tail("", None), None);
    }
}

/// 需要真实数据库：MOORING_TEST_PG / MOORING_TEST_MYSQL = host:port:user:password[:database]
#[cfg(test)]
mod db_tests {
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

    #[tokio::test]
    async fn pg_read_and_apply() {
        let Some((c, pw)) = cfg("MOORING_TEST_PG", Engine::Postgres) else { return };
        let s = crate::pg::connect(&c, Some(&pw)).await.unwrap();
        let setup = "CREATE TEMP TABLE mooring_design_t (
            id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            name text COLLATE \"C\" NOT NULL DEFAULT 'x',
            qty int DEFAULT 0,
            price int,
            total int GENERATED ALWAYS AS (qty * 2) STORED);
            COMMENT ON COLUMN mooring_design_t.name IS '名字';
            INSERT INTO mooring_design_t (name, qty) VALUES ('a', 1), ('b', 2)";
        if let Err(e) = s.client.batch_execute(setup).await {
            println!("skip: cannot create temp table: {e}");
            return;
        }
        let schema: String = s.client.query_one("SELECT nspname::text FROM pg_namespace WHERE oid = pg_my_temp_schema()", &[]).await.unwrap().get(0);
        let d = crate::pg_meta::table_design(&s.client, &schema, Some("mooring_design_t")).await.unwrap();
        assert!(d.pk_name.is_some());
        let col = |n: &str| d.columns.iter().find(|c| c.name == n).unwrap().clone();
        assert_eq!(col("id").default_sql.as_deref(), Some("GENERATED BY DEFAULT AS IDENTITY"));
        assert!(col("id").pk && !col("id").nullable);
        assert_eq!(col("name").type_sql, "text COLLATE \"C\"");
        assert_eq!(col("name").default_sql.as_deref(), Some("'x'::text"));
        assert_eq!(col("name").comment, "名字");
        assert!(col("total").generated && col("total").extra.as_deref().unwrap().contains("qty * 2"));
        assert!(!d.db_charset.is_empty());
        let new = crate::pg_meta::table_design(&s.client, &schema, None).await.unwrap();
        assert!(new.columns.is_empty() && !new.db_collation.is_empty());

        // 第二条失败：整体回滚，第一条的改名也不生效
        let t = format!("{schema}.mooring_design_t");
        let st = |v: &[String]| v.iter().map(|sql| crate::edit::Statement { sql: sql.clone(), one_row: false }).collect::<Vec<_>>();
        let bad = vec![format!("ALTER TABLE {t} RENAME COLUMN qty TO amount"), format!("ALTER TABLE {t} ALTER COLUMN name TYPE int USING name::int")];
        let f = crate::edit::apply_pg(&s.client, &st(&bad)).await.unwrap_err();
        assert_eq!(f.index, 1);
        let d2 = crate::pg_meta::table_design(&s.client, &schema, Some("mooring_design_t")).await.unwrap();
        assert!(d2.columns.iter().any(|c| c.name == "qty"), "rolled back");
        let good = vec![
            format!("ALTER TABLE {t} RENAME COLUMN qty TO amount"),
            format!("ALTER TABLE {t} ALTER COLUMN price TYPE numeric(18,2) USING price::numeric(18,2)"),
            format!("COMMENT ON COLUMN {t}.amount IS '金额'"),
        ];
        crate::edit::apply_pg(&s.client, &st(&good)).await.unwrap();
        let d3 = crate::pg_meta::table_design(&s.client, &schema, Some("mooring_design_t")).await.unwrap();
        let a = d3.columns.iter().find(|c| c.name == "amount").unwrap();
        let p = d3.columns.iter().find(|c| c.name == "price").unwrap();
        assert_eq!((a.comment.as_str(), p.type_sql.as_str()), ("金额", "numeric(18,2)"));
    }

    #[tokio::test]
    async fn mysql_options_and_ddl() {
        let Some((mut c, pw)) = cfg("MOORING_TEST_MYSQL", Engine::Mysql) else { return };
        c.database = String::new();
        let s = crate::mysql::connect(&c, Some(&pw)).await.unwrap();
        let schemas = crate::mysql::list_schemas(&s).await.unwrap();
        let Some(schema) = schemas.iter().map(|x| x.name.as_str()).find(|n| !["mysql", "information_schema", "performance_schema", "sys"].contains(n)) else {
            println!("skip: no user schema");
            return;
        };
        let d = crate::mysql::table_design(&s, schema, None).await.unwrap();
        assert!(!d.db_charset.is_empty() && !d.db_collation.is_empty());
        assert!(d.engines.iter().any(|e| e == "InnoDB"), "{:?}", d.engines);
        assert!(d.collations.iter().any(|(co, cs, def)| co == "utf8mb4_bin" && cs == "utf8mb4" && !def));
        assert!(d.collations.iter().any(|(_, cs, def)| cs == "utf8mb4" && *def));

        // 临时表上逐条执行；第二条失败时停下，第一条已经生效（DDL 会隐式提交）
        let t = format!("`{schema}`.mooring_design_t");
        s.apply_ddl(&[format!("CREATE TEMPORARY TABLE {t} (id int PRIMARY KEY, name varchar(20))")]).await.unwrap();
        let f = s
            .apply_ddl(&[format!("ALTER TABLE {t} ADD COLUMN note text"), format!("ALTER TABLE {t} MODIFY COLUMN nope int"), format!("ALTER TABLE {t} ADD COLUMN never int")])
            .await
            .unwrap_err();
        assert_eq!(f.index, 1);
        let mut seen = Vec::new();
        crate::mysql::stream_rows(&s, &format!("SELECT * FROM {t}"), |cols| {
            seen = cols.into_iter().map(|c| c.name).collect();
            Ok(())
        }, |_| Ok(true))
        .await
        .unwrap();
        assert_eq!(seen, vec!["id", "name", "note"]);
    }
}

