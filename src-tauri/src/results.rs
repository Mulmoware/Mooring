//! 查询结果留在 Rust 端，前端按可视范围分批拉取（fetch_rows），
//! 这样大结果集不会整份复制进 WebView。

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use serde::Serialize;

use crate::error::{AppError, AppResult};

pub type Row = Box<[Option<Box<str>>]>;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ColumnKind {
    Number,
    Bool,
    Json,
    Time,
    Binary,
    Text,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub type_name: String,
    pub kind: ColumnKind,
}

pub struct ResultSet {
    pub id: String,
    columns: RwLock<Vec<Column>>,
    rows: RwLock<Vec<Row>>,
}

impl ResultSet {
    pub fn new() -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            columns: RwLock::new(Vec::new()),
            rows: RwLock::new(Vec::new()),
        }
    }

    pub fn set_columns(&self, cols: Vec<Column>) {
        *self.columns.write() = cols;
    }

    pub fn append(&self, mut batch: Vec<Row>) {
        if !batch.is_empty() {
            self.rows.write().append(&mut batch);
        }
    }

    pub fn columns(&self) -> Vec<Column> {
        self.columns.read().clone()
    }

    /// 依次处理 [start, end) 行（不截断）；f 返回 false 时停下
    pub fn each(&self, start: usize, end: usize, mut f: impl FnMut(&Row) -> bool) {
        let rows = self.rows.read();
        let end = end.min(rows.len());
        for r in rows.get(start..end).unwrap_or_default() {
            if !f(r) {
                break;
            }
        }
    }

    pub fn len(&self) -> usize {
        self.rows.read().len()
    }

    /// 取 [offset, offset+limit) 行。单元格超过 max_cell 个字符时截断并加 “…”，
    /// 表格只显示一行，没必要把很长的 JSON / 文本整段传过去。
    pub fn slice(&self, offset: usize, limit: usize, max_cell: usize) -> Vec<Vec<Option<String>>> {
        let rows = self.rows.read();
        let end = offset.saturating_add(limit).min(rows.len());
        if offset >= end {
            return Vec::new();
        }
        rows[offset..end]
            .iter()
            .map(|r| {
                r.iter()
                    .map(|c| c.as_deref().map(|s| truncate(s, max_cell)))
                    .collect()
            })
            .collect()
    }
}

fn truncate(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => {
            let mut out = String::with_capacity(idx + 3);
            out.push_str(&s[..idx]);
            out.push('…');
            out
        }
        None => s.to_string(),
    }
}

#[derive(Default)]
pub struct ResultStore {
    map: Mutex<HashMap<String, Arc<ResultSet>>>,
}

impl ResultStore {
    pub fn create(&self) -> Arc<ResultSet> {
        let rs = Arc::new(ResultSet::new());
        self.map.lock().insert(rs.id.clone(), rs.clone());
        rs
    }

    pub fn get(&self, id: &str) -> AppResult<Arc<ResultSet>> {
        self.map
            .lock()
            .get(id)
            .cloned()
            .ok_or(AppError::UnknownResult)
    }

    pub fn remove(&self, id: &str) {
        self.map.lock().remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(vals: &[Option<&str>]) -> Row {
        vals.iter().map(|v| v.map(Box::<str>::from)).collect()
    }

    #[test]
    fn slice_bounds_and_truncation() {
        let rs = ResultSet::new();
        rs.append(vec![
            row(&[Some("1"), None]),
            row(&[Some("2"), Some("一二三四五六")]),
        ]);
        rs.append(vec![row(&[Some("3"), Some("x")])]);
        assert_eq!(rs.len(), 3);
        assert_eq!(
            rs.slice(1, 10, 3),
            vec![
                vec![Some("2".into()), Some("一二三…".into())],
                vec![Some("3".into()), Some("x".into())]
            ]
        );
        assert_eq!(rs.slice(0, 1, 100)[0][1], None);
        assert!(rs.slice(5, 10, 100).is_empty());
    }
}
