//! 查询历史：只存在本机 app_data_dir/history.jsonl，一行一条，旧的在前。
//! 保留最近 KEEP 条；标记为「已保存」的不受数量限制。

use std::io::Write;
use std::path::PathBuf;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::config::{ConnectionConfig, Engine, Env};
use crate::error::AppResult;

pub const KEEP: usize = 10_000;
/// 超出这么多条才整理一次文件，免得每条都重写
const SLACK: usize = 500;
/// 列表一次最多返回的条数
const PAGE: usize = 500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Ok,
    Err,
    Cancel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    /// 执行时间，Unix 毫秒
    pub at: i64,
    pub conn_id: String,
    /// 执行时的连接名；连接删除或改名后仍能显示
    pub conn_name: String,
    pub engine: Engine,
    pub env: Env,
    pub database: String,
    pub sql: String,
    pub status: RunStatus,
    pub elapsed_ms: f64,
    /// 返回行的语句：行数
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u64>,
    /// 写语句：受影响行数
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub saved: bool,
    /// 谁执行的：空是用户自己，"AI · Claude Code" 之类是经 MCP 的 AI
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// SQL 太长，只存了开头（MAX_SQL）。界面上不让再打开或插入，免得执行半截语句
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// 历史里一条 SQL 最多存这么多字节：粘贴执行的大脚本不常驻内存、不撑大历史文件
const MAX_SQL: usize = 64 * 1024;
/// 报错原文最多存这么多字节
const MAX_ERROR: usize = 8 * 1024;

/// 截到 max 字节以内（按字符边界）；截了返回 true
fn clip(s: &mut String, max: usize) -> bool {
    if s.len() <= max {
        return false;
    }
    let mut at = max;
    while !s.is_char_boundary(at) {
        at -= 1;
    }
    s.truncate(at);
    true
}

fn clip_entry(e: &mut HistoryEntry) {
    e.truncated |= clip(&mut e.sql, MAX_SQL);
    if let Some(err) = &mut e.error
        && clip(err, MAX_ERROR)
    {
        err.push('…');
    }
}

/// 前端在一次执行结束后提交的内容；连接名、类型、环境由后端按配置补上
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryInput {
    pub conn_id: String,
    /// 空：连接配置里的默认库
    #[serde(default)]
    pub database: Option<String>,
    pub sql: String,
    pub status: RunStatus,
    pub elapsed_ms: f64,
    #[serde(default)]
    pub rows: Option<u64>,
    #[serde(default)]
    pub affected: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    /// 前端提交时不填
    #[serde(default, skip)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StatusFilter {
    #[default]
    All,
    Ok,
    /// 失败或取消
    Fail,
    Saved,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub status: StatusFilter,
    #[serde(default)]
    pub conn_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    /// 全部历史条数
    pub total: usize,
    /// 符合条件的条数（items 最多 PAGE 条）
    pub matched: usize,
    /// 新的在前
    pub items: Vec<HistoryEntry>,
}

pub struct HistoryStore {
    path: PathBuf,
    items: Mutex<Vec<HistoryEntry>>,
}

impl HistoryStore {
    /// 读不了的行直接跳过，历史文件坏了不影响启动
    pub fn load(dir: PathBuf) -> AppResult<Self> {
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("history.jsonl");
        let items = match std::fs::read_to_string(&path) {
            // 早先版本存下的超长 SQL 也截掉
            Ok(text) => text
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .map(|mut e| {
                    clip_entry(&mut e);
                    e
                })
                .collect(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            items: Mutex::new(items),
        })
    }

    pub fn add(&self, cfg: &ConnectionConfig, input: HistoryInput, at: i64) -> AppResult<HistoryEntry> {
        let mut entry = HistoryEntry {
            id: uuid::Uuid::new_v4().to_string(),
            at,
            conn_id: cfg.id.clone(),
            conn_name: cfg.name.clone(),
            engine: cfg.engine,
            env: cfg.env,
            database: input.database.filter(|d| !d.is_empty()).unwrap_or_else(|| cfg.database.clone()),
            sql: input.sql,
            status: input.status,
            elapsed_ms: input.elapsed_ms,
            rows: input.rows,
            affected: input.affected,
            error: input.error,
            saved: false,
            source: input.source,
            truncated: false,
        };
        clip_entry(&mut entry);
        let mut items = self.items.lock();
        items.push(entry.clone());
        if items.len() > KEEP + SLACK {
            trim(&mut items, KEEP);
            self.rewrite(&items)?;
        } else {
            let mut line = serde_json::to_vec(&entry)?;
            line.push(b'\n');
            std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?.write_all(&line)?;
        }
        Ok(entry)
    }

    pub fn list(&self, q: &HistoryQuery) -> HistoryPage {
        let items = self.items.lock();
        let needle = q.q.trim().to_lowercase();
        let mut matched = 0;
        let mut out = Vec::new();
        for e in items.iter().rev() {
            let ok = match q.status {
                StatusFilter::All => true,
                StatusFilter::Ok => e.status == RunStatus::Ok,
                StatusFilter::Fail => e.status != RunStatus::Ok,
                StatusFilter::Saved => e.saved,
            } && q.conn_id.as_ref().is_none_or(|c| *c == e.conn_id)
                && (needle.is_empty() || e.sql.to_lowercase().contains(&needle));
            if ok {
                matched += 1;
                if out.len() < PAGE {
                    out.push(e.clone());
                }
            }
        }
        HistoryPage {
            total: items.len(),
            matched,
            items: out,
        }
    }

    pub fn set_saved(&self, id: &str, saved: bool) -> AppResult<()> {
        let mut items = self.items.lock();
        if let Some(e) = items.iter_mut().find(|e| e.id == id) {
            e.saved = saved;
            self.rewrite(&items)?;
        }
        Ok(())
    }

    pub fn delete(&self, id: &str) -> AppResult<()> {
        let mut items = self.items.lock();
        let before = items.len();
        items.retain(|e| e.id != id);
        if items.len() != before {
            self.rewrite(&items)?;
        }
        Ok(())
    }

    /// 清空未保存的历史；已保存的保留
    pub fn clear(&self) -> AppResult<()> {
        let mut items = self.items.lock();
        items.retain(|e| e.saved);
        self.rewrite(&items)
    }

    /// 先写临时文件再改名，写到一半崩溃不会丢掉整个历史
    fn rewrite(&self, items: &[HistoryEntry]) -> AppResult<()> {
        let mut buf = Vec::with_capacity(items.len() * 256);
        for e in items {
            serde_json::to_writer(&mut buf, e)?;
            buf.push(b'\n');
        }
        let tmp = self.path.with_extension("jsonl.tmp");
        std::fs::write(&tmp, buf)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

/// 只保留最近 keep 条未保存的记录，已保存的全部留下，顺序不变
fn trim(items: &mut Vec<HistoryEntry>, keep: usize) {
    let unsaved = items.iter().filter(|e| !e.saved).count();
    let mut drop = unsaved.saturating_sub(keep);
    items.retain(|e| {
        if drop > 0 && !e.saved {
            drop -= 1;
            false
        } else {
            true
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ConnectionConfig {
        serde_json::from_value(serde_json::json!({
            "id": "c1", "engine": "postgres", "name": "local-pg", "group": "", "env": "local",
            "host": "localhost", "port": 5432, "user": "u", "database": "app",
            "sslMode": "disable", "connectTimeout": 5, "queryTimeout": 0, "maxRows": 1000, "readOnly": false
        }))
        .unwrap()
    }

    fn input(sql: &str, status: RunStatus) -> HistoryInput {
        HistoryInput {
            conn_id: "c1".into(),
            database: None,
            sql: sql.into(),
            status,
            elapsed_ms: 1.0,
            rows: None,
            affected: None,
            error: None,
            source: None,
        }
    }

    #[test]
    fn clips_huge_sql_on_char_boundary() {
        let dir = std::env::temp_dir().join(format!("mooring-history-{}", uuid::Uuid::new_v4()));
        let store = HistoryStore::load(dir.clone()).unwrap();
        // 多字节字符跨在截断点上
        let sql = format!("SELECT '{}'", "表".repeat(MAX_SQL));
        let mut big = input(&sql, RunStatus::Err);
        big.error = Some("e".repeat(MAX_ERROR * 2));
        let e = store.add(&cfg(), big, 1).unwrap();
        assert!(e.truncated && e.sql.len() <= MAX_SQL && sql.starts_with(&e.sql));
        assert!(e.error.unwrap().len() <= MAX_ERROR + '…'.len_utf8());
        let small = store.add(&cfg(), input("SELECT 1", RunStatus::Ok), 2).unwrap();
        assert!(!small.truncated);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn persist_filter_trim() {
        let dir = std::env::temp_dir().join(format!("mooring-history-{}", uuid::Uuid::new_v4()));
        let store = HistoryStore::load(dir.clone()).unwrap();
        let c = cfg();
        let a = store.add(&c, input("SELECT 1", RunStatus::Ok), 1).unwrap();
        store.add(&c, input("SELEC 2", RunStatus::Err), 2).unwrap();
        store.add(&c, input("select * from Users", RunStatus::Cancel), 3).unwrap();
        store.set_saved(&a.id, true).unwrap();
        assert_eq!(a.database, "app");

        // 重新读文件，内容一致
        let store = HistoryStore::load(dir.clone()).unwrap();
        let all = store.list(&HistoryQuery::default());
        assert_eq!((all.total, all.matched), (3, 3));
        assert_eq!(all.items[0].sql, "select * from Users", "新的在前");
        assert!(all.items[2].saved);
        let q = |status, text: &str| {
            store
                .list(&HistoryQuery {
                    q: text.into(),
                    status,
                    conn_id: None,
                })
                .matched
        };
        assert_eq!(q(StatusFilter::Fail, ""), 2);
        assert_eq!(q(StatusFilter::Saved, ""), 1);
        assert_eq!(q(StatusFilter::All, "USERS"), 1);

        // 已保存的不被清理
        let mut v = store.items.lock().clone();
        trim(&mut v, 1);
        assert_eq!(v.iter().map(|e| e.at).collect::<Vec<_>>(), vec![1, 3]);

        store.clear().unwrap();
        assert_eq!(HistoryStore::load(dir.clone()).unwrap().list(&HistoryQuery::default()).total, 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
