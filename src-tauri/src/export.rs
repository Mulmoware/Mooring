//! 导出数据：当前结果 / 选中的行 / 整张表，写成 CSV、JSON、Excel、SQL INSERT、Markdown。
//! 整张表边读边写，不把全部数据放进内存。

use std::fs::File;
use std::io::{BufWriter, Write};

use serde::{Deserialize, Serialize};

use crate::edit::Dialect;
use crate::error::{AppError, AppResult};
use crate::results::{Column, ColumnKind};

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Csv,
    Json,
    Xlsx,
    Sql,
    Md,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum TextEncoding {
    /// 带 BOM：Excel 直接打开中文不乱码
    #[default]
    Utf8Bom,
    Utf8,
    Gbk,
}

/// 各格式的选项放在一起，前端只改当前格式用得到的
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportSpec {
    pub format: Format,
    // CSV
    pub sep: String,
    pub encoding: TextEncoding,
    pub null_as: String,
    pub header: bool,
    /// 降低表格软件把导出的数据当作公式执行的风险（CWE-1236）。
    pub safe_formulas: bool,
    // JSON
    pub ndjson: bool,
    pub indent: bool,
    /// 金额（numeric / decimal）和超过 2^53 的整数写成字符串，JavaScript 读取不丢精度
    pub big_as_string: bool,
    pub keep_nulls: bool,
    // Excel
    pub sheet: String,
    /// 时间保持原样文本，不转成 Excel 日期
    pub keep_time_text: bool,
    pub freeze: bool,
    pub numbers: bool,
    // SQL INSERT
    pub table: String,
    pub batch: usize,
    /// 写在最前面的建表语句（由前端按 DDL 页的规则生成）
    pub ddl: Option<String>,
    pub on_conflict: bool,
    pub mysql: bool,
    pub backslash: bool,
    // Markdown
    pub align: bool,
}

impl Default for ExportSpec {
    fn default() -> Self {
        Self {
            format: Format::Csv,
            sep: ",".into(),
            encoding: TextEncoding::Utf8Bom,
            null_as: String::new(),
            header: true,
            safe_formulas: true,
            ndjson: false,
            indent: true,
            big_as_string: true,
            keep_nulls: true,
            sheet: "Sheet1".into(),
            keep_time_text: false,
            freeze: true,
            numbers: true,
            table: "t".into(),
            batch: 500,
            ddl: None,
            on_conflict: false,
            mysql: false,
            backslash: true,
            align: true,
        }
    }
}

/// 写到文件，或写进内存（复制到剪贴板、预览）
pub enum Out {
    File(File),
    Memory,
}

pub struct Done {
    pub bytes: u64,
    /// 写进内存时的文本
    pub text: Option<String>,
}

pub trait Sink: Send {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()>;
    fn finish(self: Box<Self>) -> AppResult<Done>;
    /// 已写出的字节数（Excel 在保存前不知道，返回 0）
    fn bytes(&self) -> u64;
}

// ---------------- 文本输出 ----------------

enum Target {
    File(BufWriter<File>),
    Mem(Vec<u8>),
}

struct TextOut {
    t: Target,
    gbk: bool,
    bytes: u64,
}

impl TextOut {
    fn new(out: Out, encoding: TextEncoding) -> AppResult<Self> {
        let mut o = match out {
            Out::File(file) => TextOut { t: Target::File(BufWriter::with_capacity(1 << 16, file)), gbk: encoding == TextEncoding::Gbk, bytes: 0 },
            // 剪贴板和预览都是 UTF-8 文本，编码选项只对文件有效
            Out::Memory => TextOut { t: Target::Mem(Vec::new()), gbk: false, bytes: 0 },
        };
        if encoding == TextEncoding::Utf8Bom && matches!(o.t, Target::File(_)) {
            o.raw(b"\xEF\xBB\xBF")?;
        }
        Ok(o)
    }

    fn raw(&mut self, b: &[u8]) -> AppResult<()> {
        match &mut self.t {
            Target::File(w) => w.write_all(b)?,
            Target::Mem(v) => v.extend_from_slice(b),
        }
        self.bytes += b.len() as u64;
        Ok(())
    }

    fn put(&mut self, s: &str) -> AppResult<()> {
        if self.gbk {
            let (b, _, _) = encoding_rs::GBK.encode(s);
            self.raw(&b)
        } else {
            self.raw(s.as_bytes())
        }
    }

    fn done(self) -> AppResult<Done> {
        let bytes = self.bytes;
        match self.t {
            Target::File(mut w) => {
                w.flush()?;
                Ok(Done { bytes, text: None })
            }
            Target::Mem(v) => Ok(Done { bytes, text: Some(String::from_utf8(v).map_err(|e| AppError::Io(e.to_string()))?) }),
        }
    }
}

// ---------------- 值的判断 ----------------

/// JSON 合法的数字文本（排除 NaN、Infinity 之类）
fn json_number(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = usize::from(b.first() == Some(&b'-'));
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == start || (b[start] == b'0' && i - start > 1) {
        return false;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let f = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == f {
            return false;
        }
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let e = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == e {
            return false;
        }
    }
    i == b.len()
}

/// 金额类型（定点小数）
fn is_decimal_type(type_name: &str) -> bool {
    let t = type_name.to_ascii_lowercase();
    t.contains("numeric") || t.contains("decimal") || t.contains("money")
}

/// 整数位数超过 15 位：JavaScript 和 Excel 都会丢精度
fn too_long(s: &str) -> bool {
    s.trim_start_matches('-').split(['.', 'e', 'E']).next().is_some_and(|d| d.len() > 15)
}

fn truthy(s: &str) -> bool {
    matches!(s, "t" | "true" | "1" | "TRUE" | "True")
}

// ---------------- CSV ----------------

struct Csv {
    out: TextOut,
    sep: String,
    null_as: String,
    line: String,
    safe_formulas: bool,
}

/// 表格软件会当公式执行的开头（OWASP CSV Injection）：= + - @ 及其全角形式，
/// 前面有空白、换行也算（有的软件会先去掉开头空白）；纯数字（如 -5）不算
fn looks_like_formula(s: &str) -> bool {
    s.trim_start().starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠']) && !json_number(s)
}

impl Csv {
    fn field(&mut self, s: &str) {
        let guard = self.safe_formulas && looks_like_formula(s);
        if guard || s.contains(self.sep.as_str()) || s.contains('"') || s.contains('\n') || s.contains('\r') {
            self.line.push('"');
            if guard {
                // Excel 将加在引号内的制表符保留为文本前缀。
                self.line.push('\t');
            }
            self.line.push_str(&s.replace('"', "\"\""));
            self.line.push('"');
        } else {
            self.line.push_str(s);
        }
    }
}

impl Sink for Csv {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()> {
        self.line.clear();
        for (i, c) in row.iter().enumerate() {
            if i > 0 {
                self.line.push_str(&self.sep.clone());
            }
            match c {
                Some(s) => self.field(s),
                None => {
                    let n = self.null_as.clone();
                    self.field(&n);
                }
            }
        }
        self.line.push('\n');
        let line = std::mem::take(&mut self.line);
        self.out.put(&line)?;
        self.line = line;
        Ok(())
    }
    fn finish(self: Box<Self>) -> AppResult<Done> {
        self.out.done()
    }
    fn bytes(&self) -> u64 {
        self.out.bytes
    }
}

// ---------------- JSON ----------------

struct Json {
    out: TextOut,
    cols: Vec<Column>,
    keys: Vec<String>,
    ndjson: bool,
    indent: bool,
    big_as_string: bool,
    keep_nulls: bool,
    first: bool,
}

impl Json {
    fn value(&self, i: usize, v: Option<&str>) -> String {
        let Some(s) = v else { return "null".into() };
        let c = &self.cols[i];
        let quoted = || serde_json::to_string(s).unwrap_or_default();
        match c.kind {
            ColumnKind::Number if json_number(s) => {
                if self.big_as_string && (is_decimal_type(&c.type_name) || too_long(s)) { quoted() } else { s.to_string() }
            }
            ColumnKind::Bool => (if truthy(s) { "true" } else { "false" }).into(),
            ColumnKind::Json => match serde_json::from_str::<serde_json::Value>(s) {
                Ok(v) => serde_json::to_string(&v).unwrap_or_else(|_| quoted()),
                Err(_) => quoted(),
            },
            _ => quoted(),
        }
    }
}

impl Sink for Json {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()> {
        let (colon, comma, open, close) = if self.indent && !self.ndjson { (": ", ", ", "{ ", " }") } else { (":", ",", "{", "}") };
        let mut obj = String::from(open);
        let mut any = false;
        for (i, v) in row.iter().enumerate() {
            if v.is_none() && !self.keep_nulls {
                continue;
            }
            if any {
                obj.push_str(comma);
            }
            any = true;
            obj.push_str(&self.keys[i]);
            obj.push_str(colon);
            obj.push_str(&self.value(i, *v));
        }
        obj.push_str(if any { close } else { close.trim() });
        let s = if self.ndjson {
            format!("{obj}\n")
        } else {
            let lead = match (self.first, self.indent) {
                (true, true) => "[\n  ",
                (true, false) => "[",
                (false, true) => ",\n  ",
                (false, false) => ",",
            };
            format!("{lead}{obj}")
        };
        self.first = false;
        self.out.put(&s)
    }
    fn finish(mut self: Box<Self>) -> AppResult<Done> {
        if !self.ndjson {
            let end = match (self.first, self.indent) {
                (true, _) => "[]\n",
                (false, true) => "\n]\n",
                (false, false) => "]\n",
            };
            self.out.put(end)?;
        }
        self.out.done()
    }
    fn bytes(&self) -> u64 {
        self.out.bytes
    }
}

// ---------------- SQL INSERT ----------------

struct Sql {
    out: TextOut,
    cols: Vec<Column>,
    head: String,
    tail: &'static str,
    batch: usize,
    in_batch: usize,
    dialect: Dialect,
    mysql: bool,
}

impl Sql {
    fn literal(&self, i: usize, v: Option<&str>) -> String {
        let Some(s) = v else { return "NULL".into() };
        match self.cols[i].kind {
            ColumnKind::Number if json_number(s) => s.to_string(),
            ColumnKind::Bool if !self.mysql => (if truthy(s) { "TRUE" } else { "FALSE" }).into(),
            _ => self.dialect.text_literal(s),
        }
    }
}

impl Sink for Sql {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()> {
        let vals = row.iter().enumerate().map(|(i, v)| self.literal(i, *v)).collect::<Vec<_>>().join(", ");
        let mut s = String::new();
        if self.in_batch == 0 {
            s.push_str(&self.head);
        } else {
            s.push_str(",\n");
        }
        s.push_str("  (");
        s.push_str(&vals);
        s.push(')');
        self.in_batch += 1;
        if self.in_batch >= self.batch {
            s.push_str(self.tail);
            self.in_batch = 0;
        }
        self.out.put(&s)
    }
    fn finish(mut self: Box<Self>) -> AppResult<Done> {
        if self.in_batch > 0 {
            let tail = self.tail;
            self.out.put(tail)?;
        }
        self.out.done()
    }
    fn bytes(&self) -> u64 {
        self.out.bytes
    }
}

// ---------------- Markdown ----------------

struct Md {
    out: TextOut,
    widths: Vec<usize>,
    right: Vec<bool>,
}

fn md_cell(s: &str) -> String {
    s.replace('|', "\\|").replace("\r\n", "<br>").replace('\n', "<br>")
}

fn pad(s: &str, w: usize, right: bool) -> String {
    let n = s.chars().count();
    if n >= w {
        return s.to_string();
    }
    let fill = " ".repeat(w - n);
    if right { format!("{fill}{s}") } else { format!("{s}{fill}") }
}

impl Md {
    fn line(&mut self, cells: &[String]) -> AppResult<()> {
        let mut s = String::from("|");
        for (i, c) in cells.iter().enumerate() {
            s.push(' ');
            s.push_str(&pad(c, self.widths.get(i).copied().unwrap_or(0), self.right[i]));
            s.push_str(" |");
        }
        s.push('\n');
        self.out.put(&s)
    }
}

impl Sink for Md {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()> {
        let cells: Vec<String> = row.iter().map(|v| v.map(md_cell).unwrap_or_else(|| "NULL".into())).collect();
        self.line(&cells)
    }
    fn finish(self: Box<Self>) -> AppResult<Done> {
        self.out.done()
    }
    fn bytes(&self) -> u64 {
        self.out.bytes
    }
}

// ---------------- Excel ----------------

/// 一个工作表最多 1,048,576 行（含表头），超出时续写到新工作表
const XLSX_MAX_ROWS: u32 = 1_048_576;

struct Xlsx {
    wb: rust_xlsxwriter::Workbook,
    file: File,
    cols: Vec<Column>,
    sheet: String,
    sheets: usize,
    row: u32,
    freeze: bool,
    numbers: bool,
    keep_time_text: bool,
    bold: rust_xlsxwriter::Format,
    datetime: rust_xlsxwriter::Format,
    date: rust_xlsxwriter::Format,
}

fn xerr(e: rust_xlsxwriter::XlsxError) -> AppError {
    AppError::Io(e.to_string())
}

impl Xlsx {
    fn new_sheet(&mut self) -> AppResult<()> {
        self.sheets += 1;
        // 工作表名最多 31 个字符，不能含 []:*?/\
        let base: String = self.sheet.chars().filter(|c| !"[]:*?/\\".contains(*c)).take(25).collect();
        let base = if base.trim().is_empty() { "Sheet".to_string() } else { base };
        let name = if self.sheets == 1 { base } else { format!("{base} ({})", self.sheets) };
        let ws = self.wb.add_worksheet_with_constant_memory().map_err(xerr)?;
        ws.set_name(&name).map_err(xerr)?;
        for (i, c) in self.cols.iter().enumerate() {
            ws.write_string_with_format(0, i as u16, &c.name, &self.bold).map_err(xerr)?;
        }
        if self.freeze {
            ws.set_freeze_panes(1, 0).map_err(xerr)?;
        }
        self.row = 1;
        Ok(())
    }
}

impl Sink for Xlsx {
    fn row(&mut self, row: &[Option<&str>]) -> AppResult<()> {
        if self.row >= XLSX_MAX_ROWS {
            self.new_sheet()?;
        }
        let r = self.row;
        let idx = self.wb.worksheets().len() - 1;
        let (numbers, keep_time_text) = (self.numbers, self.keep_time_text);
        let (datetime, date) = (self.datetime.clone(), self.date.clone());
        let kinds: Vec<ColumnKind> = self.cols.iter().map(|c| c.kind).collect();
        let ws = self.wb.worksheet_from_index(idx).map_err(xerr)?;
        for (i, v) in row.iter().enumerate() {
            let Some(s) = v else { continue };
            let c = i as u16;
            match kinds[i] {
                ColumnKind::Number if numbers && json_number(s) && !too_long(s) => {
                    ws.write_number(r, c, s.parse::<f64>().unwrap_or_default()).map_err(xerr)?;
                }
                ColumnKind::Bool => {
                    ws.write_boolean(r, c, truthy(s)).map_err(xerr)?;
                }
                ColumnKind::Time if !keep_time_text => match rust_xlsxwriter::ExcelDateTime::parse_from_str(s) {
                    Ok(d) => {
                        let f = if s.len() <= 10 { &date } else { &datetime };
                        ws.write_datetime_with_format(r, c, &d, f).map_err(xerr)?;
                    }
                    Err(_) => {
                        ws.write_string(r, c, *s).map_err(xerr)?;
                    }
                },
                _ => {
                    // 单元格最多 32767 个字符
                    let t: String = if s.len() > 32_767 { s.chars().take(32_767).collect() } else { s.to_string() };
                    ws.write_string(r, c, t).map_err(xerr)?;
                }
            }
        }
        self.row += 1;
        Ok(())
    }
    fn finish(mut self: Box<Self>) -> AppResult<Done> {
        self.wb.save_to_writer(&mut self.file).map_err(xerr)?;
        let bytes = self.file.metadata()?.len();
        Ok(Done { bytes, text: None })
    }
    fn bytes(&self) -> u64 {
        0
    }
}

// ---------------- 组装 ----------------

/// widths：Markdown 按内容对齐的列宽（数据都在内存里时才算得出来）
pub fn make_sink(spec: &ExportSpec, cols: &[Column], out: Out, widths: Option<Vec<usize>>) -> AppResult<Box<dyn Sink>> {
    let names: Vec<&str> = cols.iter().map(|c| c.name.as_str()).collect();
    Ok(match spec.format {
        Format::Csv => {
            let mut s = Csv {
                out: TextOut::new(out, spec.encoding)?,
                sep: spec.sep.clone(),
                null_as: spec.null_as.clone(),
                line: String::new(),
                safe_formulas: spec.safe_formulas,
            };
            if spec.header {
                let head: Vec<Option<&str>> = names.iter().map(|n| Some(*n)).collect();
                s.row(&head)?;
            }
            Box::new(s)
        }
        Format::Json => Box::new(Json {
            out: TextOut::new(out, TextEncoding::Utf8)?,
            keys: names.iter().map(|n| serde_json::to_string(n).unwrap_or_default()).collect(),
            cols: cols.to_vec(),
            ndjson: spec.ndjson,
            indent: spec.indent,
            big_as_string: spec.big_as_string,
            keep_nulls: spec.keep_nulls,
            first: true,
        }),
        Format::Sql => {
            let dialect = if spec.mysql { Dialect::My { backslash: spec.backslash } } else { Dialect::Pg };
            let mut o = TextOut::new(out, TextEncoding::Utf8)?;
            if let Some(ddl) = spec.ddl.as_deref().filter(|d| !d.trim().is_empty()) {
                o.put(ddl.trim_end())?;
                o.put("\n\n")?;
            }
            let verb = if spec.mysql && spec.on_conflict { "INSERT IGNORE INTO" } else { "INSERT INTO" };
            let head = format!(
                "{verb} {} ({}) VALUES\n",
                spec.table.trim(),
                names.iter().map(|n| dialect.ident(n)).collect::<Vec<_>>().join(", ")
            );
            let tail = if spec.on_conflict && !spec.mysql { "\nON CONFLICT DO NOTHING;\n" } else { ";\n" };
            Box::new(Sql { out: o, cols: cols.to_vec(), head, tail, batch: spec.batch.max(1), in_batch: 0, dialect, mysql: spec.mysql })
        }
        Format::Md => {
            let right: Vec<bool> = cols.iter().map(|c| spec.align && c.kind == ColumnKind::Number).collect();
            let widths = widths.unwrap_or_default();
            let mut s = Md { out: TextOut::new(out, TextEncoding::Utf8)?, widths, right };
            if spec.header {
                let head: Vec<String> = names.iter().map(|n| md_cell(n)).collect();
                s.line(&head)?;
                let mut sep = String::from("|");
                for i in 0..cols.len() {
                    let w = s.widths.get(i).copied().unwrap_or(3).max(3);
                    sep.push_str(&"-".repeat(if s.right[i] { w + 1 } else { w + 2 }));
                    if s.right[i] {
                        sep.push(':');
                    }
                    sep.push('|');
                }
                sep.push('\n');
                s.out.put(&sep)?;
            }
            Box::new(s)
        }
        Format::Xlsx => {
            let Out::File(file) = out else {
                return Err(AppError::Io("Excel can only be saved to a file".into()));
            };
            let mut x = Xlsx {
                wb: rust_xlsxwriter::Workbook::new(),
                file,
                cols: cols.to_vec(),
                sheet: spec.sheet.clone(),
                sheets: 0,
                row: 0,
                freeze: spec.freeze,
                numbers: spec.numbers,
                keep_time_text: spec.keep_time_text,
                bold: rust_xlsxwriter::Format::new().set_bold(),
                datetime: rust_xlsxwriter::Format::new().set_num_format("yyyy-mm-dd hh:mm:ss"),
                date: rust_xlsxwriter::Format::new().set_num_format("yyyy-mm-dd"),
            };
            x.new_sheet()?;
            Box::new(x)
        }
    })
}

/// Markdown 列宽：表头和内容里最长的（最多 60 个字符）
pub fn md_widths<'a>(cols: &[Column], rows: impl Iterator<Item = &'a [Option<Box<str>>]>) -> Vec<usize> {
    let mut w: Vec<usize> = cols.iter().map(|c| md_cell(&c.name).chars().count().max(3)).collect();
    for r in rows {
        for (i, v) in r.iter().enumerate() {
            let n = v.as_deref().map(|s| md_cell(s).chars().count()).unwrap_or(4);
            if let Some(x) = w.get_mut(i) {
                *x = (*x).max(n.min(60));
            }
        }
    }
    w
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cols() -> Vec<Column> {
        let c = |name: &str, type_name: &str, kind| Column { name: name.into(), type_name: type_name.into(), kind };
        vec![
            c("id", "int8", ColumnKind::Number),
            c("email", "text", ColumnKind::Text),
            c("amount", "numeric", ColumnKind::Number),
            c("ok", "bool", ColumnKind::Bool),
        ]
    }
    const ROWS: [[Option<&str>; 4]; 2] = [
        [Some("10482"), Some("a,\"b\""), Some("1280.00"), Some("t")],
        [Some("10481"), None, Some("56.50"), Some("f")],
    ];

    fn render(spec: ExportSpec, widths: Option<Vec<usize>>) -> String {
        let mut s = make_sink(&spec, &cols(), Out::Memory, widths).unwrap();
        for r in ROWS {
            s.row(&r).unwrap();
        }
        s.finish().unwrap().text.unwrap()
    }

    #[test]
    fn csv() {
        let out = render(ExportSpec { null_as: "\\N".into(), ..Default::default() }, None);
        assert_eq!(out, "id,email,amount,ok\n10482,\"a,\"\"b\"\"\",1280.00,t\n10481,\\N,56.50,f\n");
    }

    #[test]
    fn csv_formulas() {
        assert!(looks_like_formula("=HYPERLINK(\"x\")") && looks_like_formula("@SUM(A1)") && looks_like_formula("+1 555"));
        assert!(!looks_like_formula("-5") && !looks_like_formula("-0.5e3") && !looks_like_formula("a=b"));
        assert!(!looks_like_formula("\thello") && !looks_like_formula("\n") && looks_like_formula(" \t=1"));
        let cols = [Column { name: "v".into(), type_name: "text".into(), kind: ColumnKind::Text }];
        let run = |safe: bool| {
            let dir = std::env::temp_dir().join(format!("mooring-csv-{}", uuid::Uuid::new_v4()));
            let spec = ExportSpec { safe_formulas: safe, encoding: TextEncoding::Utf8, ..Default::default() };
            let mut s = make_sink(&spec, &cols, Out::File(File::create(&dir).unwrap()), None).unwrap();
            s.row(&[Some("=1+1")]).unwrap();
            s.row(&[Some("-5")]).unwrap();
            s.row(&[Some("\n＠值")]).unwrap();
            s.row(&[Some("＝值")]).unwrap();
            s.finish().unwrap();
            let out = std::fs::read_to_string(&dir).unwrap();
            let _ = std::fs::remove_file(&dir);
            out
        };
        assert_eq!(run(true), "v\n\"\t=1+1\"\n-5\n\"\t\n＠值\"\n\"\t＝值\"\n");
        assert_eq!(run(false), "v\n=1+1\n-5\n\"\n＠值\"\n＝值\n");
    }

    #[test]
    fn json() {
        let out = render(ExportSpec { format: Format::Json, ..Default::default() }, None);
        assert_eq!(
            out,
            "[\n  { \"id\": 10482, \"email\": \"a,\\\"b\\\"\", \"amount\": \"1280.00\", \"ok\": true },\n  { \"id\": 10481, \"email\": null, \"amount\": \"56.50\", \"ok\": false }\n]\n"
        );
        let nd = render(ExportSpec { format: Format::Json, ndjson: true, keep_nulls: false, big_as_string: false, ..Default::default() }, None);
        assert_eq!(nd.lines().nth(1), Some("{\"id\":10481,\"amount\":56.50,\"ok\":false}"));
        assert!(json_number("-0.5e10") && !json_number("NaN") && !json_number("01") && !json_number("1."));
    }

    #[test]
    fn sql() {
        let spec = ExportSpec { format: Format::Sql, table: "orders".into(), batch: 1, on_conflict: true, ..Default::default() };
        let out = render(spec, None);
        assert_eq!(
            out,
            "INSERT INTO orders (id, email, amount, ok) VALUES\n  (10482, 'a,\"b\"', 1280.00, TRUE)\nON CONFLICT DO NOTHING;\nINSERT INTO orders (id, email, amount, ok) VALUES\n  (10481, NULL, 56.50, FALSE)\nON CONFLICT DO NOTHING;\n"
        );
        let my = render(ExportSpec { format: Format::Sql, table: "orders".into(), mysql: true, ..Default::default() }, None);
        assert!(my.starts_with("INSERT INTO orders (`id`, `email`, `amount`, `ok`) VALUES\n  (10482, 'a,\"b\"', 1280.00, 't'),\n"));
        assert!(my.ends_with(");\n"));
    }

    #[test]
    fn markdown() {
        let widths = md_widths(&cols(), ROWS.iter().map(|r| r.iter().map(|c| c.map(Box::from)).collect::<Vec<_>>()).collect::<Vec<_>>().iter().map(|v| v.as_slice()));
        let out = render(ExportSpec { format: Format::Md, ..Default::default() }, Some(widths));
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "|    id | email |  amount | ok  |");
        assert_eq!(lines[1], "|------:|-------|--------:|-----|");
        assert_eq!(lines[2], "| 10482 | a,\"b\" | 1280.00 | t   |");
        assert_eq!(lines[3], "| 10481 | NULL  |   56.50 | f   |");
    }

    #[test]
    fn xlsx_and_gbk() {
        let dir = std::env::temp_dir().join(format!("mooring-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.xlsx");
        let mut s = make_sink(&ExportSpec { format: Format::Xlsx, sheet: "orders".into(), ..Default::default() }, &cols(), Out::File(File::create(&p).unwrap()), None).unwrap();
        for r in ROWS {
            s.row(&r).unwrap();
        }
        assert!(s.finish().unwrap().bytes > 1000);
        let g = dir.join("t.csv");
        let mut s = make_sink(&ExportSpec { encoding: TextEncoding::Gbk, ..Default::default() }, &cols(), Out::File(File::create(&g).unwrap()), None).unwrap();
        s.row(&[Some("1"), Some("中文"), None, None]).unwrap();
        s.finish().unwrap();
        let bytes = std::fs::read(&g).unwrap();
        assert!(bytes.ends_with(&[b'1', b',', 0xD6, 0xD0, 0xCE, 0xC4, b',', b',', b'\n']));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

/// 需要真实数据库：MOORING_TEST_PG / MOORING_TEST_MYSQL = host:port:user:password[:database]
#[cfg(test)]
mod db_tests {
    use super::*;
    use crate::config::{ConnectionConfig, Engine, Env, SslMode};
    use parking_lot::Mutex;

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
    async fn pg_stream_whole_table_and_stop_early() {
        let Some((c, pw)) = cfg("MOORING_TEST_PG", Engine::Postgres) else { return };
        let s = crate::pg::connect(&c, Some(&pw)).await.unwrap();
        if let Err(e) = s
            .client
            .batch_execute("CREATE TEMP TABLE mooring_export_t AS SELECT g AS id, 'name ' || g AS name, g * 1.5 AS amount FROM generate_series(1, 5000) g")
            .await
        {
            println!("skip: cannot create temp table: {e}");
            return;
        }
        let dir = std::env::temp_dir().join(format!("mooring-export-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.csv");
        let sink: Mutex<Option<Box<dyn Sink>>> = Mutex::new(None);
        let n = crate::pg::stream_rows(
            &s,
            "SELECT * FROM mooring_export_t ORDER BY id",
            |cols| {
                *sink.lock() = Some(make_sink(&ExportSpec { encoding: TextEncoding::Utf8, ..Default::default() }, &cols, Out::File(File::create(&path)?), None)?);
                Ok(())
            },
            |r| {
                sink.lock().as_mut().unwrap().row(r)?;
                Ok(true)
            },
        )
        .await
        .unwrap();
        assert_eq!(n, 5000);
        sink.into_inner().unwrap().finish().unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 5001);
        assert_eq!(lines[0], "id,name,amount");
        assert_eq!(lines[5000], "5000,name 5000,7500.0");

        // 读到一半停下：服务端停止，连接还能继续用
        let mut seen = 0;
        let n = crate::pg::stream_rows(&s, "SELECT * FROM mooring_export_t, generate_series(1, 200)", |_| Ok(()), |_| {
            seen += 1;
            Ok(seen < 10)
        })
        .await
        .unwrap();
        assert_eq!(n, 10);
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let one: i32 = s.client.query_one("SELECT 1", &[]).await.unwrap().get(0);
        assert_eq!(one, 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn mysql_stream_whole_table_and_stop_early() {
        let Some((mut c, pw)) = cfg("MOORING_TEST_MYSQL", Engine::Mysql) else { return };
        c.database = String::new();
        let s = crate::mysql::connect(&c, Some(&pw)).await.unwrap();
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
            "SET SESSION cte_max_recursion_depth = 5000; CREATE TEMPORARY TABLE `{schema}`.mooring_export_t (id int PRIMARY KEY, name varchar(20), amount decimal(10,2)); \
             INSERT INTO `{schema}`.mooring_export_t WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 3000) SELECT n, CONCAT('name ', n), n * 1.5 FROM g"
        );
        if let Err(e) = s.apply_edits(&[crate::edit::Statement { sql: setup, one_row: false }]).await {
            println!("skip: cannot create temp table: {:?}", e.error);
            return;
        }
        let mut sql_out = String::new();
        let sink: Mutex<Option<Box<dyn Sink>>> = Mutex::new(None);
        let n = crate::mysql::stream_rows(
            &s,
            &format!("SELECT * FROM `{schema}`.mooring_export_t ORDER BY id"),
            |cols| {
                let spec = ExportSpec { format: Format::Sql, table: "t".into(), batch: 1000, mysql: true, ..Default::default() };
                *sink.lock() = Some(make_sink(&spec, &cols, Out::Memory, None)?);
                Ok(())
            },
            |r| {
                sink.lock().as_mut().unwrap().row(r)?;
                Ok(true)
            },
        )
        .await
        .unwrap();
        assert_eq!(n, 3000);
        sql_out.push_str(&sink.into_inner().unwrap().finish().unwrap().text.unwrap());
        assert_eq!(sql_out.matches("INSERT INTO t").count(), 3);
        assert!(sql_out.contains("  (3000, 'name 3000', 4500.00);\n"), "{}", &sql_out[sql_out.len() - 200..]);

        let mut seen = 0;
        let n = crate::mysql::stream_rows(
            &s,
            &format!("WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 3000) SELECT a.*, g.n FROM `{schema}`.mooring_export_t a, g"),
            |_| Ok(()),
            |_| {
                seen += 1;
                Ok(seen < 10)
            },
        )
        .await
        .unwrap();
        assert_eq!(n, 10);
        let again = crate::mysql::stream_rows(&s, "SELECT 1", |_| Ok(()), |r| {
            assert_eq!(r[0], Some("1"));
            Ok(true)
        })
        .await
        .unwrap();
        assert_eq!(again, 1);
    }
}
