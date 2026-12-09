//! PostgreSQL 元数据：数据库 / schema / 表列表，表结构（字段、索引、外键、统计）和 DDL 生成，
//! 以及表数据浏览用的 SQL 构造。元数据查询一律把结果转成文本再解析，避免逐类型映射。

use crate::ddl::DdlLine;
use serde::{Deserialize, Serialize};
use tokio_postgres::Client;

use crate::error::AppResult;

/// 标识符加双引号，内部的双引号写两遍
pub fn quote_ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// 字符串字面量（standard_conforming_strings = on，PG 9.1 起的默认值）
pub fn quote_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    pub tables: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub name: String,
    /// table / partitioned / view / matview / foreign
    pub kind: String,
    /// 估算行数；从未 ANALYZE 时为 None
    pub rows: Option<i64>,
    pub comment: Option<String>,
}

pub async fn current_database(c: &Client) -> AppResult<String> {
    Ok(c.query_one("SELECT current_database()::text", &[]).await?.get(0))
}

pub async fn list_databases(c: &Client) -> AppResult<Vec<String>> {
    let rows = c
        .query(
            "SELECT datname::text FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname",
            &[],
        )
        .await?;
    Ok(rows.iter().map(|r| r.get(0)).collect())
}

pub async fn list_schemas(c: &Client) -> AppResult<Vec<SchemaInfo>> {
    let rows = c
        .query(
            "SELECT n.nspname::text,
                    (SELECT count(*) FROM pg_class c
                      WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition)
               FROM pg_namespace n
              WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
              ORDER BY n.nspname = 'public' DESC, n.nspname",
            &[],
        )
        .await?;
    Ok(rows.iter().map(|r| SchemaInfo { name: r.get(0), tables: r.get(1) }).collect())
}

/// 编辑器补全用：一个库里所有表（和视图）的列名
#[derive(Debug, Clone, Serialize)]
pub struct CompletionTable {
    pub schema: String,
    pub name: String,
    pub columns: Vec<String>,
}

/// 补全最多取这么多列，再大的库只补前面的
pub const COMPLETION_LIMIT: i64 = 100_000;

/// 按 (schema, 表, 列) 排好序的行合成每张表一条
pub fn group_columns(rows: impl IntoIterator<Item = (String, String, String)>) -> Vec<CompletionTable> {
    let mut out: Vec<CompletionTable> = Vec::new();
    for (schema, name, col) in rows {
        match out.last_mut() {
            Some(t) if t.schema == schema && t.name == name => t.columns.push(col),
            _ => out.push(CompletionTable { schema, name, columns: vec![col] }),
        }
    }
    out
}

pub async fn completion_schema(c: &Client) -> AppResult<Vec<CompletionTable>> {
    let rows = c
        .query(
            "SELECT n.nspname::text, c.relname::text, a.attname::text
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
                AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
              ORDER BY n.nspname, c.relname, a.attnum
              LIMIT $1",
            &[&COMPLETION_LIMIT],
        )
        .await?;
    Ok(group_columns(rows.iter().map(|r| (r.get(0), r.get(1), r.get(2)))))
}

pub async fn list_tables(c: &Client, schema: &str) -> AppResult<Vec<TableInfo>> {
    let rows = c
        .query(
            "SELECT c.relname::text,
                    CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view'
                                   WHEN 'm' THEN 'matview' ELSE 'foreign' END,
                    CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END,
                    obj_description(c.oid, 'pg_class')
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
              ORDER BY c.relname",
            &[&schema],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| TableInfo { name: r.get(0), kind: r.get(1), rows: r.get(2), comment: r.get(3) })
        .collect())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDef {
    pub name: String,
    pub type_name: String,
    pub not_null: bool,
    pub default: Option<String>,
    pub comment: Option<String>,
    pub pk: bool,
    pub fk: bool,
    pub indexed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDef {
    pub name: String,
    /// primary / unique / partial / normal
    pub kind: String,
    pub columns: String,
    pub predicate: Option<String>,
    /// 拿不到时为空（MySQL 没权限读 innodb_index_stats 等）
    pub size_bytes: Option<i64>,
    /// 自统计重置以来的索引扫描次数
    pub scans: Option<i64>,
    pub definition: String,
    /// 由主键 / 唯一约束创建的索引（DDL 里用约束表达，不单独 CREATE INDEX）
    pub constraint: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub from_table: String,
    pub from_schema: String,
    pub from_columns: Vec<String>,
    pub to_table: String,
    pub to_schema: String,
    pub to_columns: Vec<String>,
    /// a = NO ACTION, r = RESTRICT, c = CASCADE, n = SET NULL, d = SET DEFAULT
    pub on_delete: String,
    pub definition: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableStats {
    pub rows: Option<i64>,
    pub table_bytes: i64,
    pub index_bytes: i64,
    pub live_tuples: Option<i64>,
    pub dead_tuples: Option<i64>,
    pub last_vacuum: Option<String>,
    pub last_analyze: Option<String>,
    pub seq_scans: Option<i64>,
    pub idx_scans: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableStructure {
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub comment: Option<String>,
    pub columns: Vec<ColumnDef>,
    pub indexes: Vec<IndexDef>,
    pub references: Vec<ForeignKey>,
    pub referenced_by: Vec<ForeignKey>,
    pub stats: TableStats,
    /// 完整（数据库原样）的 DDL 文本
    pub ddl: String,
    /// 同一份 DDL 拆成带规则标签的行，前端据此生成「初始化用」版本
    pub ddl_lines: Vec<crate::ddl::DdlLine>,
}

fn parse_fk(r: &tokio_postgres::Row) -> ForeignKey {
    ForeignKey {
        name: r.get(0),
        from_schema: r.get(1),
        from_table: r.get(2),
        from_columns: r.get(3),
        to_schema: r.get(4),
        to_table: r.get(5),
        to_columns: r.get(6),
        on_delete: r.get(7),
        definition: r.get(8),
    }
}

const FK_SELECT: &str = "SELECT con.conname::text,
        fn.nspname::text, fc.relname::text,
        ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i)
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i),
        tn.nspname::text, tc.relname::text,
        ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i)
              JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i),
        con.confdeltype::text,
        pg_get_constraintdef(con.oid)
   FROM pg_constraint con
   JOIN pg_class fc ON fc.oid = con.conrelid JOIN pg_namespace fn ON fn.oid = fc.relnamespace
   JOIN pg_class tc ON tc.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
  WHERE con.contype = 'f' AND ";

/// 表设计器要的信息；table 为 None 时是新建表，只取数据库的编码和排序规则
pub async fn table_design(c: &Client, schema: &str, table: Option<&str>) -> AppResult<crate::design::TableDesign> {
    use crate::design::{DesignColumn, TableDesign};
    let db = c
        .query_one("SELECT pg_encoding_to_char(encoding)::text, datcollate::text FROM pg_database WHERE datname = current_database()", &[])
        .await?;
    let mut d = TableDesign { db_charset: db.get(0), db_collation: db.get(1), ..Default::default() };
    let Some(table) = table else { return Ok(d) };
    let rel = format!("{}.{}", quote_ident(schema), quote_ident(table));
    let head = c
        .query_one(
            "SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END,
                    (SELECT conname::text FROM pg_constraint WHERE conrelid = c.oid AND contype = 'p')
               FROM pg_class c WHERE c.oid = $1::text::regclass",
            &[&rel],
        )
        .await?;
    d.rows = head.get(0);
    d.pk_name = head.get(1);
    let rows = c
        .query(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                    pg_get_expr(ad.adbin, ad.adrelid), coalesce(col_description(a.attrelid, a.attnum), ''),
                    EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid = a.attrelid AND p.contype = 'p' AND a.attnum = ANY(p.conkey)),
                    a.attidentity::text, a.attgenerated::text,
                    CASE WHEN a.attcollation <> 0 AND a.attcollation <> ty.typcollation
                         THEN (SELECT quote_ident(co.collname) FROM pg_collation co WHERE co.oid = a.attcollation) END
               FROM pg_attribute a
               LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
               JOIN pg_type ty ON ty.oid = a.atttypid
              WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attnum",
            &[&rel],
        )
        .await?;
    d.columns = rows
        .iter()
        .map(|r| {
            let identity: String = r.get(6);
            let generated: String = r.get(7);
            let default: Option<String> = r.get(3);
            let collation: Option<String> = r.get(8);
            let type_name: String = r.get(1);
            let is_generated = generated == "s";
            DesignColumn {
                name: r.get(0),
                type_sql: match collation {
                    Some(co) => format!("{type_name} COLLATE {co}"),
                    None => type_name,
                },
                nullable: r.get(2),
                default_sql: match identity.as_str() {
                    "a" => Some("GENERATED ALWAYS AS IDENTITY".into()),
                    "d" => Some("GENERATED BY DEFAULT AS IDENTITY".into()),
                    _ if is_generated => None,
                    _ => default.clone(),
                },
                comment: r.get(4),
                pk: r.get(5),
                extra: if is_generated { default.map(|e| format!("GENERATED ALWAYS AS ({e}) STORED")) } else { None },
                generated: is_generated,
            }
        })
        .collect();
    Ok(d)
}

pub async fn table_structure(c: &Client, schema: &str, table: &str) -> AppResult<TableStructure> {
    let rel = format!("{}.{}", quote_ident(schema), quote_ident(table));
    let head = c
        .query_one(
            "SELECT c.oid::int8,
                    CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view'
                                   WHEN 'm' THEN 'matview' ELSE 'foreign' END,
                    obj_description(c.oid, 'pg_class'),
                    CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END,
                    pg_table_size(c.oid), pg_indexes_size(c.oid)
               FROM pg_class c WHERE c.oid = $1::text::regclass",
            &[&rel],
        )
        .await?;
    let oid: i64 = head.get(0);
    let oid_s = oid.to_string();
    let kind: String = head.get(1);

    let col_rows = c
        .query(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                    pg_get_expr(d.adbin, d.adrelid), col_description(a.attrelid, a.attnum),
                    EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid = a.attrelid AND p.contype = 'p' AND a.attnum = ANY(p.conkey)),
                    EXISTS (SELECT 1 FROM pg_constraint f WHERE f.conrelid = a.attrelid AND f.contype = 'f' AND a.attnum = ANY(f.conkey)),
                    EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND a.attnum = ANY(i.indkey::int2[])),
                    CASE WHEN tn.nspname NOT IN ('pg_catalog', 'information_schema') THEN quote_ident(tn.nspname) END,
                    a.attidentity::text, a.attgenerated::text, quote_ident(a.attname)
               FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
               JOIN pg_type ty ON ty.oid = a.atttypid JOIN pg_namespace tn ON tn.oid = ty.typnamespace
              WHERE a.attrelid = $1::text::oid AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attnum",
            &[&oid_s],
        )
        .await?;
    let columns = col_rows
        .iter()
        .map(|r| ColumnDef {
            name: r.get(0),
            type_name: r.get(1),
            not_null: r.get(2),
            default: r.get(3),
            comment: r.get(4),
            pk: r.get(5),
            fk: r.get(6),
            indexed: r.get(7),
        })
        .collect();

    let idx_rows = c
        .query(
            "SELECT ic.relname::text, i.indisprimary, i.indisunique, i.indpred IS NOT NULL,
                    ARRAY_TO_STRING(ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true)
                                            FROM generate_series(1, i.indnkeyatts::int) k), ', '),
                    pg_get_expr(i.indpred, i.indrelid), pg_relation_size(i.indexrelid),
                    s.idx_scan, pg_get_indexdef(i.indexrelid),
                    EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid AND con.contype IN ('p','u','x'))
               FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
               LEFT JOIN pg_stat_all_indexes s ON s.indexrelid = i.indexrelid
              WHERE i.indrelid = $1::text::oid
              ORDER BY i.indisprimary DESC, ic.relname",
            &[&oid_s],
        )
        .await?;
    let indexes = idx_rows
        .iter()
        .map(|r| {
            let (primary, unique, partial): (bool, bool, bool) = (r.get(1), r.get(2), r.get(3));
            IndexDef {
                name: r.get(0),
                kind: if primary {
                    "primary"
                } else if partial {
                    "partial"
                } else if unique {
                    "unique"
                } else {
                    "normal"
                }
                .into(),
                columns: r.get(4),
                predicate: r.get(5),
                size_bytes: Some(r.get(6)),
                scans: r.get(7),
                definition: r.get(8),
                constraint: r.get(9),
            }
        })
        .collect::<Vec<_>>();

    let references = c
        .query(&format!("{FK_SELECT} con.conrelid = $1::text::oid ORDER BY con.conname"), &[&oid_s])
        .await?
        .iter()
        .map(parse_fk)
        .collect();
    let referenced_by = c
        .query(&format!("{FK_SELECT} con.confrelid = $1::text::oid ORDER BY fc.relname, con.conname"), &[&oid_s])
        .await?
        .iter()
        .map(parse_fk)
        .collect();

    let st = c
        .query_opt(
            "SELECT n_live_tup, n_dead_tup,
                    to_char(greatest(last_vacuum, last_autovacuum), 'YYYY-MM-DD HH24:MI'),
                    to_char(greatest(last_analyze, last_autoanalyze), 'YYYY-MM-DD HH24:MI'),
                    seq_scan, idx_scan
               FROM pg_stat_all_tables WHERE relid = $1::text::oid",
            &[&oid_s],
        )
        .await?;
    let stats = TableStats {
        rows: head.get(3),
        table_bytes: head.get(4),
        index_bytes: head.get(5),
        live_tuples: st.as_ref().and_then(|r| r.get(0)),
        dead_tuples: st.as_ref().and_then(|r| r.get(1)),
        last_vacuum: st.as_ref().and_then(|r| r.get(2)),
        last_analyze: st.as_ref().and_then(|r| r.get(3)),
        seq_scans: st.as_ref().and_then(|r| r.get(4)),
        idx_scans: st.as_ref().and_then(|r| r.get(5)),
    };

    let ddl_lines = build_ddl(c, &oid_s, schema, table, &kind, &col_rows, &indexes, head.get(2)).await?;
    let ddl = crate::ddl::full_text(&ddl_lines);

    Ok(TableStructure {
        schema: schema.into(),
        name: table.into(),
        kind,
        comment: head.get(2),
        columns,
        indexes,
        references,
        referenced_by,
        stats,
        ddl,
        ddl_lines,
    })
}

/// 按 pg_dump --schema-only 的内容拼出 DDL，拆成带规则标签的行（见 ddl.rs）。
/// 导出头把 search_path 清空了，所以名字一律带 schema 前缀；其中的 `public.` 标成 sch。
#[allow(clippy::too_many_arguments)]
async fn build_ddl(
    c: &Client,
    oid: &str,
    schema: &str,
    table: &str,
    kind: &str,
    cols: &[tokio_postgres::Row],
    indexes: &[IndexDef],
    comment: Option<String>,
) -> AppResult<Vec<DdlLine>> {
    // 名字用服务器的 quote_ident（只在需要时加引号，和 pg_dump 一致）
    let rel: String = c.query_one("SELECT quote_ident($1) || '.' || quote_ident($2)", &[&schema, &table]).await?.get(0);
    let version: String = c.query_one("SHOW server_version", &[]).await?.get(0);
    let version = version.split_whitespace().next().unwrap_or_default().to_string();
    let mut out = vec![
        DdlLine::dropped("set", format!("-- Dumped from database version {version}")),
        DdlLine::dropped("set", "SET statement_timeout = 0;"),
        DdlLine::dropped("set", "SET client_encoding = 'UTF8';"),
        DdlLine::dropped("set", "SELECT pg_catalog.set_config('search_path', '', false);"),
        DdlLine::dropped("set", ""),
    ];
    let line = |drop: Option<&'static str>, text: &str| {
        let mut l = DdlLine { drop, ..DdlLine::new() };
        l.push_sch(text);
        l
    };

    let owner: Option<String> = c
        .query_opt("SELECT quote_ident(pg_get_userbyid(relowner)) FROM pg_class WHERE oid = $1::text::oid", &[&oid])
        .await?
        .map(|r| r.get(0));
    let grants = c
        .query(
            "SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
                    string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type), bool_and(a.is_grantable)
               FROM pg_class c, aclexplode(c.relacl) a
              WHERE c.oid = $1::text::oid AND a.grantee <> c.relowner
              GROUP BY a.grantee ORDER BY 1",
            &[&oid],
        )
        .await?;
    // 收尾：OWNER、注释、授权，表和视图共用
    let tail = |out: &mut Vec<DdlLine>| {
        if let Some(cm) = &comment {
            out.push(line(Some("cm"), &format!("COMMENT ON {} {rel} IS {};", if kind == "view" { "VIEW" } else if kind == "matview" { "MATERIALIZED VIEW" } else { "TABLE" }, quote_literal(cm))));
        }
        for r in cols {
            if let Some(cm) = r.get::<_, Option<String>>(4) {
                let col: String = r.get(11);
                out.push(line(Some("cm"), &format!("COMMENT ON COLUMN {rel}.{col} IS {};", quote_literal(&cm))));
            }
        }
        for g in &grants {
            let who: String = g.get(0);
            let privs: String = g.get(1);
            let opt = if g.get::<_, bool>(2) { " WITH GRANT OPTION" } else { "" };
            out.push(line(Some("own"), &format!("GRANT {privs} ON TABLE {rel} TO {who}{opt};")));
        }
    };

    if kind == "view" || kind == "matview" {
        let def: String = c.query_one("SELECT pg_get_viewdef($1::text::oid, true)", &[&oid]).await?.get(0);
        let head = if kind == "view" { "CREATE VIEW" } else { "CREATE MATERIALIZED VIEW" };
        out.push(line(None, &format!("{head} {rel} AS")));
        let body = def.trim_end();
        let body = if body.ends_with(';') { body.to_string() } else { format!("{body};") };
        out.extend(body.lines().map(|l| line(None, l)));
        if let Some(o) = &owner {
            out.push(line(Some("own"), &format!("ALTER {} {rel} OWNER TO {o};", if kind == "view" { "VIEW" } else { "MATERIALIZED VIEW" })));
        }
        for idx in indexes {
            out.push(index_line(&idx.definition));
        }
        tail(&mut out);
        return Ok(out);
    }

    // serial 字段自带的序列（identity 列的序列由 GENERATED … AS IDENTITY 自己建，不在这里）
    let seqs = c
        .query(
            "SELECT quote_ident(n.nspname) || '.' || quote_ident(s.relname), s.oid::regclass::text,
                    format_type(q.seqtypid, NULL), q.seqstart, q.seqincrement, q.seqcache, q.seqcycle,
                    ps.last_value, quote_ident(a.attname)
               FROM pg_depend d
               JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
               JOIN pg_namespace n ON n.oid = s.relnamespace
               JOIN pg_sequence q ON q.seqrelid = s.oid
               JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
               LEFT JOIN pg_sequences ps ON ps.schemaname = n.nspname AND ps.sequencename = s.relname
              WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
                AND d.refobjid = $1::text::oid AND d.deptype = 'a'
              ORDER BY s.relname",
            &[&oid],
        )
        .await?;
    for q in &seqs {
        let name: String = q.get(0);
        let mut l = DdlLine::new();
        l.push("CREATE SEQUENCE ").added("ine", "IF NOT EXISTS ").push_sch(&name);
        let ty: String = q.get(2);
        if ty != "bigint" {
            l.push(format!(" AS {ty}"));
        }
        let (start, inc, cache): (i64, i64, i64) = (q.get(3), q.get(4), q.get(5));
        if inc != 1 {
            l.push(format!(" INCREMENT BY {inc}"));
        }
        if start != 1 {
            l.push(format!(" START WITH {start}"));
        }
        if cache != 1 {
            l.push(format!(" CACHE {cache}"));
        }
        if q.get::<_, bool>(6) {
            l.push(" CYCLE");
        }
        l.push(";");
        out.push(l);
    }

    let mut head = DdlLine::new();
    head.push("CREATE TABLE ").added("ine", "IF NOT EXISTS ").push_sch(&rel).push(" (");
    out.push(head);

    // 字段：名字和类型各自对齐
    let col_name = |r: &tokio_postgres::Row| r.get::<_, String>(11);
    let col_type = |r: &tokio_postgres::Row| {
        let ty: String = r.get(1);
        match r.get::<_, Option<String>>(8) {
            Some(ns) if !ty.starts_with(&format!("{ns}.")) => format!("{ns}.{ty}"),
            _ => ty,
        }
    };
    let name_w = cols.iter().map(|r| col_name(r).chars().count()).max().unwrap_or(0);
    let type_w = cols.iter().map(|r| col_type(r).chars().count()).max().unwrap_or(0);
    let mut body: Vec<DdlLine> = Vec::new();
    for r in cols {
        let ty = col_type(r);
        let mut rest = String::new();
        if r.get::<_, bool>(2) {
            rest.push_str(" NOT NULL");
        }
        let identity: String = r.get(9);
        let generated: String = r.get(10);
        if let Some(mut expr) = r.get::<_, Option<String>>(3) {
            if generated == "s" {
                rest.push_str(&format!(" GENERATED ALWAYS AS ({expr}) STORED"));
            } else {
                // nextval('orders_id_seq'::regclass) → nextval('public.orders_id_seq'::regclass)
                for q in &seqs {
                    let (full, shown): (String, String) = (q.get(0), q.get(1));
                    expr = expr.replace(&format!("'{shown}'::regclass"), &format!("'{full}'::regclass"));
                }
                rest.push_str(" DEFAULT ");
                rest.push_str(&expr);
            }
        }
        match identity.as_str() {
            "a" => rest.push_str(" GENERATED ALWAYS AS IDENTITY"),
            "d" => rest.push_str(" GENERATED BY DEFAULT AS IDENTITY"),
            _ => {}
        }
        let text = if rest.is_empty() {
            format!("  {:name_w$}  {ty}", col_name(r))
        } else {
            format!("  {:name_w$}  {ty:type_w$}{rest}", col_name(r))
        };
        body.push(line(None, text.trim_end()));
    }
    let cons = c
        .query(
            "SELECT conname::text, pg_get_constraintdef(oid), contype::text,
                    CASE WHEN contype = 'f' THEN confrelid::regclass::text END,
                    CASE WHEN contype = 'f' THEN (SELECT quote_ident(n.nspname) || '.' || quote_ident(f.relname)
                      FROM pg_class f JOIN pg_namespace n ON n.oid = f.relnamespace WHERE f.oid = confrelid) END
                     , quote_ident(conname)
              FROM pg_constraint
              WHERE conrelid = $1::text::oid AND contype IN ('p','u','f','c','x')
              ORDER BY CASE contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 WHEN 'x' THEN 3 ELSE 4 END, conname",
            &[&oid],
        )
        .await?;
    for r in &cons {
        let mut def: String = r.get(1);
        let is_fk = r.get::<_, String>(2) == "f";
        if let (Some(shown), Some(full)) = (r.get::<_, Option<String>>(3), r.get::<_, Option<String>>(4)) {
            def = def.replacen(&format!("REFERENCES {shown}("), &format!("REFERENCES {full}("), 1);
        }
        let text = format!("  CONSTRAINT {} {def}", r.get::<_, String>(5));
        body.push(line(is_fk.then_some("fk"), &text));
    }
    let n = body.len();
    for (i, mut l) in body.into_iter().enumerate() {
        if i + 1 < n {
            l.push(",");
        }
        out.push(l);
    }
    out.push(DdlLine::plain(");"));

    for q in &seqs {
        let (full, col): (String, String) = (q.get(0), q.get(8));
        out.push(line(None, &format!("ALTER SEQUENCE {full} OWNED BY {rel}.{col};")));
    }
    if let Some(o) = &owner {
        out.push(line(Some("own"), &format!("ALTER TABLE {rel} OWNER TO {o};")));
    }
    for q in &seqs {
        if let Some(last) = q.get::<_, Option<i64>>(7) {
            let full: String = q.get(0);
            out.push(line(Some("seq"), &format!("SELECT pg_catalog.setval({}, {last}, true);", quote_literal(&full))));
        }
    }
    for idx in indexes.iter().filter(|i| !i.constraint) {
        out.push(index_line(&idx.definition));
    }
    tail(&mut out);
    Ok(out)
}

/// `CREATE [UNIQUE] INDEX name ON …`：IF NOT EXISTS 加在 INDEX 后面
fn index_line(def: &str) -> DdlLine {
    let mut l = DdlLine::new();
    match def.split_once("INDEX ") {
        Some((head, rest)) => {
            l.push(format!("{head}INDEX ")).added("ine", "IF NOT EXISTS ").push_sch(rest);
        }
        None => {
            l.push_sch(def);
        }
    }
    l.push(";");
    l
}

// ---------------- 表数据浏览 ----------------

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filter {
    pub column: String,
    /// eq ne gt ge lt le contains isnull notnull anycontains
    pub op: String,
    #[serde(default)]
    pub value: String,
    /// anycontains：在这些列里任意一列包含 value
    #[serde(default)]
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseRequest {
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub filters: Vec<Filter>,
    pub sort_column: Option<String>,
    #[serde(default)]
    pub sort_desc: bool,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: u64,
}

pub fn where_clause(filters: &[Filter]) -> Option<String> {
    let parts: Vec<String> = filters
        .iter()
        .filter_map(|f| {
            let col = quote_ident(&f.column);
            let v = quote_literal(&f.value);
            Some(match f.op.as_str() {
                "eq" => format!("{col} = {v}"),
                "ne" => format!("{col} <> {v}"),
                "gt" => format!("{col} > {v}"),
                "ge" => format!("{col} >= {v}"),
                "lt" => format!("{col} < {v}"),
                "le" => format!("{col} <= {v}"),
                // 包含：转成文本再做不区分大小写的匹配，% 和 _ 按字面处理
                "contains" | "anycontains" => {
                    let esc = f.value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
                    let pat = quote_literal(&format!("%{esc}%"));
                    if f.op == "contains" {
                        format!("{col}::text ILIKE {pat}")
                    } else if f.columns.is_empty() {
                        return None;
                    } else {
                        let any: Vec<String> =
                            f.columns.iter().map(|c| format!("{}::text ILIKE {pat}", quote_ident(c))).collect();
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

pub fn browse_sql(req: &BrowseRequest) -> String {
    let mut sql = format!("SELECT * FROM {}.{}", quote_ident(&req.schema), quote_ident(&req.table));
    if let Some(w) = where_clause(&req.filters) {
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

pub fn count_sql(schema: &str, table: &str, filters: &[Filter]) -> String {
    let mut sql = format!("SELECT count(*) FROM {}.{}", quote_ident(schema), quote_ident(table));
    if let Some(w) = where_clause(filters) {
        sql.push_str(" WHERE ");
        sql.push_str(&w);
    }
    sql
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_completion_columns() {
        let rows = [("public", "a", "id"), ("public", "a", "x"), ("public", "b", "id"), ("s2", "a", "y")]
            .map(|(s, t, c)| (s.to_string(), t.to_string(), c.to_string()));
        let g = group_columns(rows);
        assert_eq!(g.len(), 3);
        assert_eq!(g[0].columns, vec!["id", "x"]);
        assert_eq!((g[2].schema.as_str(), g[2].name.as_str()), ("s2", "a"));
    }

    #[test]
    fn quoting_and_browse_sql() {
        assert_eq!(quote_ident(r#"we"ird"#), r#""we""ird""#);
        assert_eq!(quote_literal("it's"), "'it''s'");
        let req = BrowseRequest {
            schema: "public".into(),
            table: "orders".into(),
            filters: vec![
                Filter { column: "status".into(), op: "eq".into(), value: "paid'; DROP TABLE x; --".into(), ..Default::default() },
                Filter { column: "note".into(), op: "contains".into(), value: "50%_off".into(), ..Default::default() },
                Filter { column: "meta".into(), op: "isnull".into(), value: String::new(), ..Default::default() },
                Filter { column: "x".into(), op: "bogus".into(), value: String::new(), ..Default::default() },
            ],
            sort_column: Some("created_at".into()),
            sort_desc: true,
            limit: Some(100),
            offset: 200,
        };
        assert_eq!(
            browse_sql(&req),
            r#"SELECT * FROM "public"."orders" WHERE "status" = 'paid''; DROP TABLE x; --' AND "note"::text ILIKE '%50\%\_off%' AND "meta" IS NULL ORDER BY "created_at" DESC LIMIT 100 OFFSET 200"#
        );
        // 任意列包含：每列各转成文本比较，OR 起来；没给列时不加条件
        let any = |columns: Vec<String>| Filter { op: "anycontains".into(), value: "a_b".into(), columns, ..Default::default() };
        assert_eq!(
            where_clause(&[any(vec!["id".into(), "no te".into()])]).as_deref(),
            Some(r#"("id"::text ILIKE '%a\_b%' OR "no te"::text ILIKE '%a\_b%')"#)
        );
        assert_eq!(where_clause(&[any(vec![])]), None);
    }
}

