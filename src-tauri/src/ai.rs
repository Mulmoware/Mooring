//! AI（经 MCP）访问数据库的规则：总开关、每个连接是否允许、表的可见级别、敏感字段，
//! 以及交给 AI 之前怎么遮蔽结果、哪些 SQL 不让执行。
//!
//! 保存在 app_config_dir/ai.json。原则：
//! - AI 只能把规则变严（标敏感字段），不能放宽；放宽只能在 Mooring 界面里做
//! - 用户的决定优先：用户取消过的字段，规则和 AI 都不再自动标回来
//! - 拿不准就拦：SQL 分析不出来、用到了敏感字段做计算或筛选，都整条拒绝

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};

use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use sqlparser::ast::{
    Expr, FunctionArg, FunctionArgExpr, FunctionArguments, GroupByExpr, ObjectName, ObjectNamePart, OrderByExpr, Query, SelectItem,
    SetExpr, Statement, TableFactor, Visit, Visitor,
};

use crate::config::Engine;
use crate::error::{AppError, AppResult};

/// 表对 AI 的可见级别
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    /// 能看结构、能查数据（敏感字段遮蔽）
    #[default]
    Query,
    /// 只能看结构（字段、类型、注释），不能查数据
    Schema,
    /// 完全看不到
    Hidden,
}

/// 敏感字段是谁标的
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// 按字段名和注释自动识别
    Rule,
    /// AI 通过 MCP 标的
    Ai,
    /// 用户在界面里设的
    User,
}

/// 一张表（MongoDB 是集合）。PostgreSQL：database 为实际库名；MySQL：database 为空，schema 是库名；
/// MongoDB：schema 为空
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct TableRef {
    pub database: String,
    pub schema: String,
    pub table: String,
}

/// 敏感数据的类别，决定遮蔽方式：密钥类整个隐藏；其他换成带类别前缀的固定代号
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// 密码、密钥、token、盐、验证码：只给 [hidden]，连代号也不给（代号会暴露「谁和谁的密码一样」）
    Secret,
    Phone,
    Email,
    Name,
    /// 身份证、护照等证件号
    IdNumber,
    /// 银行卡、信用卡、IBAN
    BankCard,
    Address,
    Birthday,
    #[default]
    Other,
}

impl Kind {
    fn prefix(self) -> &'static str {
        match self {
            Kind::Secret => "",
            Kind::Phone => "phone",
            Kind::Email => "email",
            Kind::Name => "name",
            Kind::IdNumber => "id",
            Kind::BankCard => "card",
            Kind::Address => "addr",
            Kind::Birthday => "date",
            Kind::Other => "masked",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Kind::Secret => "secret",
            Kind::Phone => "phone number",
            Kind::Email => "email",
            Kind::Name => "personal name",
            Kind::IdNumber => "ID / passport number",
            Kind::BankCard => "bank card number",
            Kind::Address => "address",
            Kind::Birthday => "birth date",
            Kind::Other => "sensitive value",
        }
    }
}

/// 密钥类遮蔽后的样子
pub const HIDDEN: &str = "[hidden]";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRule {
    #[serde(flatten)]
    pub table: TableRef,
    /// 字段名；MongoDB 是点号分隔的路径
    pub column: String,
    /// false：用户取消过，规则和 AI 不再自动标回来
    pub sensitive: bool,
    pub source: Source,
    /// 类别；早期记录没有，按字段名推断
    #[serde(default)]
    pub kind: Option<Kind>,
}

impl FieldRule {
    pub fn kind(&self) -> Kind {
        self.kind.or_else(|| classify(&self.column, "", None)).unwrap_or_default()
    }
}

/// 按内容检测到、可能含敏感数据但还没标的字段，等用户决定（遮蔽，或者确认不用遮）。不存任何值
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    #[serde(flatten)]
    pub table: TableRef,
    pub column: String,
    pub kind: Kind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRule {
    #[serde(flatten)]
    pub table: TableRef,
    pub level: Level,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnPolicy {
    #[serde(default)]
    pub access: bool,
    #[serde(default)]
    pub tables: Vec<TableRule>,
    #[serde(default)]
    pub fields: Vec<FieldRule>,
    /// 已经按规则扫描过的范围（库或集合），见 scan_key
    #[serde(default)]
    pub scanned: Vec<String>,
    /// 按内容检测到的疑似敏感字段（只提醒，不自动遮蔽）
    #[serde(default)]
    pub suggestions: Vec<Suggestion>,
}

impl ConnPolicy {
    pub fn level(&self, t: &TableRef) -> Level {
        self.tables.iter().find(|r| &r.table == t).map(|r| r.level).unwrap_or_default()
    }

    pub fn sensitive_columns(&self, t: &TableRef) -> Vec<String> {
        self.fields.iter().filter(|f| f.sensitive && &f.table == t).map(|f| f.column.clone()).collect()
    }

    /// 敏感字段和它们的类别
    pub fn sensitive_kinds(&self, t: &TableRef) -> Vec<(String, Kind)> {
        self.fields.iter().filter(|f| f.sensitive && &f.table == t).map(|f| (f.column.clone(), f.kind())).collect()
    }

    /// 这个字段用户或规则已经有过决定（标了或取消了）
    pub fn decided(&self, t: &TableRef, column: &str) -> bool {
        self.fields.iter().any(|f| &f.table == t && f.column == column)
    }

    /// 有没有任何限制（敏感字段或非默认级别）；没有时 SQL 不用分析
    pub fn restricted(&self) -> bool {
        self.fields.iter().any(|f| f.sensitive) || self.tables.iter().any(|t| t.level != Level::Query)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    #[serde(default)]
    enabled: bool,
    /// AI 的查询记进查询历史（审计用，和通用设置里的历史开关分开）；默认开
    #[serde(default = "yes")]
    record_history: bool,
    /// 允许 AI 列出 1Password 保险库、发起导入（导入仍要用户在界面上确认）；默认关
    #[serde(default)]
    onepassword: bool,
    /// 允许 AI 整理侧边栏分组（移动连接、改分组名）；默认关
    #[serde(default)]
    organize: bool,
    #[serde(default)]
    connections: HashMap<String, ConnPolicy>,
}

fn yes() -> bool {
    true
}

impl Default for Data {
    fn default() -> Self {
        Self { enabled: false, record_history: true, onepassword: false, organize: false, connections: HashMap::new() }
    }
}

pub struct AiStore {
    path: PathBuf,
    data: Mutex<Data>,
    /// 遮蔽用的密钥：同一个值总得到同一个代号，AI 能分组、关联，但没有密钥就无法从代号反推原值
    key: Vec<u8>,
}

pub fn scan_key(database: &str, collection: Option<&str>) -> String {
    match collection {
        Some(c) => format!("{database}\u{1f}{c}"),
        None => database.to_string(),
    }
}

impl AiStore {
    pub fn load(dir: &Path) -> AppResult<Self> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join("ai.json");
        let data = match std::fs::read(&path) {
            Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
            Err(_) => Data::default(),
        };
        let key = load_key(&dir.join("ai-mask.key"))?;
        Ok(Self { path, data: Mutex::new(data), key })
    }

    fn update<R>(&self, f: impl FnOnce(&mut Data) -> R) -> AppResult<R> {
        let mut data = self.data.lock();
        let r = f(&mut data);
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&*data)?)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(r)
    }

    pub fn enabled(&self) -> bool {
        self.data.lock().enabled
    }

    pub fn set_enabled(&self, on: bool) -> AppResult<()> {
        self.update(|d| d.enabled = on)
    }

    pub fn record_history(&self) -> bool {
        self.data.lock().record_history
    }

    pub fn set_record_history(&self, on: bool) -> AppResult<()> {
        self.update(|d| d.record_history = on)
    }

    pub fn onepassword(&self) -> bool {
        self.data.lock().onepassword
    }

    pub fn set_onepassword(&self, on: bool) -> AppResult<()> {
        self.update(|d| d.onepassword = on)
    }

    pub fn organize(&self) -> bool {
        self.data.lock().organize
    }

    pub fn set_organize(&self, on: bool) -> AppResult<()> {
        self.update(|d| d.organize = on)
    }

    pub fn policy(&self, id: &str) -> ConnPolicy {
        self.data.lock().connections.get(id).cloned().unwrap_or_default()
    }

    pub fn set_access(&self, id: &str, on: bool) -> AppResult<()> {
        self.update(|d| d.connections.entry(id.to_string()).or_default().access = on)
    }

    pub fn set_level(&self, id: &str, t: TableRef, level: Level) -> AppResult<()> {
        self.update(|d| {
            let p = d.connections.entry(id.to_string()).or_default();
            p.tables.retain(|r| r.table != t);
            if level != Level::Query {
                p.tables.push(TableRule { table: t, level });
            }
        })
    }

    /// 用户在界面里设置（可以放宽）。kind 不给时沿用原来的，或按名字和检测结果推断
    pub fn set_field_by_user(&self, id: &str, t: TableRef, column: &str, sensitive: bool, kind: Option<Kind>) -> AppResult<()> {
        self.update(|d| {
            let p = d.connections.entry(id.to_string()).or_default();
            let old = p.fields.iter().find(|f| f.table == t && f.column == column).and_then(|f| f.kind);
            let suggested = p.suggestions.iter().find(|x| x.table == t && x.column == column).map(|x| x.kind);
            let kind = kind.or(old).or(suggested).or_else(|| classify(column, "", None)).unwrap_or_default();
            p.fields.retain(|f| !(f.table == t && f.column == column));
            p.suggestions.retain(|x| !(x.table == t && x.column == column));
            p.fields.push(FieldRule { table: t, column: column.to_string(), sensitive, source: Source::User, kind: Some(kind) });
        })
    }

    /// 规则或 AI 标记：只加不减；这个字段已经有记录（包括用户取消过的）就不动。返回实际新标的个数
    pub fn mark(&self, id: &str, items: Vec<(TableRef, String, Kind)>, source: Source) -> AppResult<usize> {
        self.update(|d| {
            let p = d.connections.entry(id.to_string()).or_default();
            let mut n = 0;
            for (t, column, kind) in items {
                if p.fields.iter().any(|f| f.table == t && f.column == column) {
                    continue;
                }
                p.suggestions.retain(|x| !(x.table == t && x.column == column));
                p.fields.push(FieldRule { table: t, column, sensitive: true, source, kind: Some(kind) });
                n += 1;
            }
            n
        })
    }

    /// 记下按内容检测到的疑似敏感字段；已经有决定的、已经提醒过的跳过。返回新增的个数
    pub fn suggest(&self, id: &str, items: Vec<(TableRef, String, Kind)>) -> AppResult<usize> {
        {
            let data = self.data.lock();
            let p = data.connections.get(id);
            let fresh = items.iter().any(|(t, c, _)| {
                p.is_none_or(|p| !p.decided(t, c) && !p.suggestions.iter().any(|x| &x.table == t && &x.column == c))
            });
            if !fresh {
                return Ok(0);
            }
        }
        self.update(|d| {
            let p = d.connections.entry(id.to_string()).or_default();
            let mut n = 0;
            for (t, column, kind) in items {
                if p.decided(&t, &column) || p.suggestions.iter().any(|x| x.table == t && x.column == column) {
                    continue;
                }
                p.suggestions.push(Suggestion { table: t, column, kind });
                n += 1;
            }
            n
        })
    }

    pub fn is_scanned(&self, id: &str, key: &str) -> bool {
        self.data.lock().connections.get(id).is_some_and(|p| p.scanned.iter().any(|k| k == key))
    }

    pub fn mark_scanned(&self, id: &str, key: String) -> AppResult<()> {
        self.update(|d| {
            let p = d.connections.entry(id.to_string()).or_default();
            if !p.scanned.contains(&key) {
                p.scanned.push(key);
            }
        })
    }

    pub fn remove_connection(&self, id: &str) -> AppResult<()> {
        if !self.data.lock().connections.contains_key(id) {
            return Ok(());
        }
        self.update(|d| {
            d.connections.remove(id);
        })
    }

    /// 遮蔽：密钥类给 [hidden]；其他类别换成「类别_12 位十六进制」的固定代号。
    /// 代号是带本机密钥的 HMAC：没有密钥就无法从代号反推原值（不像 MD5，短的手机号、证件号可以被穷举）。
    /// 算之前只做肯定不会出错的格式统一，让同一个值的不同写法得到同一个代号；不认识的格式原样整体计算
    pub fn mask(&self, value: &str, kind: Kind) -> String {
        if kind == Kind::Secret {
            return HIDDEN.to_string();
        }
        let norm = normalize(value, kind);
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).expect("hmac accepts any key length");
        mac.update(norm.as_bytes());
        let out = mac.finalize().into_bytes();
        let hex: String = out.iter().take(6).map(|b| format!("{b:02x}")).collect();
        format!("{}_{hex}", kind.prefix())
    }
}

/// 算代号前的格式统一。只去掉不影响值本身的部分：首尾空白；邮箱不分大小写；
/// 电话、卡号、证件号去掉空格和分隔符（电话保留开头的 +）。去掉后什么都不剩就用原值
fn normalize(value: &str, kind: Kind) -> String {
    let v = value.trim();
    let out: String = match kind {
        Kind::Email => v.to_lowercase(),
        Kind::Phone => {
            let digits: String = v.chars().filter(char::is_ascii_digit).collect();
            let only_phone_chars = v.chars().all(|c| c.is_ascii_digit() || " -.()+/".contains(c));
            if !only_phone_chars || digits.is_empty() {
                // 带分机号、文字说明等：不认识的格式，整体计算
                v.to_string()
            } else if v.starts_with('+') {
                format!("+{digits}")
            } else {
                digits
            }
        }
        Kind::BankCard | Kind::IdNumber => v.chars().filter(|c| !c.is_whitespace() && *c != '-').collect::<String>().to_uppercase(),
        _ => v.to_string(),
    };
    if out.is_empty() { v.to_string() } else { out }
}

fn load_key(path: &Path) -> AppResult<Vec<u8>> {
    if let Ok(s) = std::fs::read_to_string(path)
        && s.trim().len() >= 32
    {
        return Ok(s.trim().as_bytes().to_vec());
    }
    let key = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    std::fs::write(path, &key)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(key.into_bytes())
}

// ---------------- 按字段名和注释识别敏感字段 ----------------

/// 每个类别的识别规则：字段名里的词（按下划线、驼峰拆开后比较）、连写形式、注释里的词。按顺序匹配，先中先算
/// (类别, 字段名里的词, 连写形式, 注释里的词)
type Rule = (Kind, &'static [&'static str], &'static [&'static str], &'static [&'static str]);
const RULES: &[Rule] = &[
    (
        Kind::Secret,
        &["password", "passwd", "pwd", "secret", "token", "salt", "otp", "apikey", "privatekey", "credential", "credentials"],
        &["accesstoken", "refreshtoken", "apikey", "privatekey", "secretkey", "authcode", "verifycode", "smscode"],
        &["密码", "口令", "密钥", "秘钥", "私钥", "令牌", "验证码"],
    ),
    (Kind::IdNumber, &["ssn", "passport", "idcard"], &["idcard", "idnumber", "idno", "identitycard", "nationalid"], &["身份证", "证件号", "护照"]),
    (
        Kind::BankCard,
        &["iban", "cvv", "cvc", "pan"],
        &["bankcard", "cardno", "cardnumber", "creditcard", "bankaccount", "accountno"],
        &["银行卡", "卡号", "银行账号", "信用卡"],
    ),
    (Kind::Email, &["email"], &["emailaddress", "mailaddress"], &["邮箱", "电子邮件"]),
    (
        Kind::Phone,
        &["phone", "mobile", "tel", "telephone", "cellphone", "fax", "whatsapp"],
        &["phonenumber", "mobileno", "phoneno", "contactnumber"],
        &["手机", "电话", "联系方式", "传真"],
    ),
    (Kind::Address, &["address", "addr"], &["streetaddress", "homeaddress"], &["住址", "地址"]),
    (Kind::Name, &["realname", "fullname"], &["realname", "fullname", "firstname", "lastname", "legalname"], &["真实姓名", "姓名"]),
    (Kind::Birthday, &["birthday", "dob"], &["birthdate", "dateofbirth"], &["生日", "出生日期"]),
];
/// 以这些词结尾的是标识、状态或时间，不是敏感值本身：token_id、phone_verified、password_updated_at
const NOT_VALUE: &[&str] = &[
    "id", "ids", "type", "types", "count", "cnt", "status", "state", "flag", "enabled", "verified", "bound", "time", "at", "expire", "expires",
    "expired", "expiry", "ttl", "len", "length", "version", "valid", "set", "changed", "updated", "required", "policy", "level", "strength",
];
const COMMENT_NOT_VALUE: &[&str] = &["是否", "类型", "状态", "次数", "时间"];

fn words(name: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    let mut prev_lower = false;
    for ch in name.chars() {
        if !ch.is_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            prev_lower = false;
            continue;
        }
        if ch.is_uppercase() && prev_lower && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        prev_lower = ch.is_lowercase() || ch.is_ascii_digit();
        cur.extend(ch.to_lowercase());
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 按名字和注释判断一个字段是不是敏感数据、属于哪一类。布尔字段一律不算。
pub fn classify(column: &str, type_name: &str, comment: Option<&str>) -> Option<Kind> {
    let ty = type_name.to_lowercase();
    if ty == "boolean" || ty == "bool" || ty == "tinyint(1)" || ty == "bit(1)" {
        return None;
    }
    // MongoDB 的路径只看最后一段
    let leaf = column.rsplit('.').next().unwrap_or(column);
    let ws = words(leaf);
    if ws.first().is_some_and(|w| w == "is" || w == "has") {
        return None;
    }
    if ws.last().is_some_and(|w| NOT_VALUE.contains(&w.as_str())) {
        return None;
    }
    let joined: String = ws.concat();
    for (kind, names, joins, _) in RULES {
        if ws.iter().any(|w| names.contains(&w.as_str())) || joins.iter().any(|j| joined.contains(j)) {
            return Some(*kind);
        }
    }
    let c = comment?;
    if COMMENT_NOT_VALUE.iter().any(|w| c.contains(w)) {
        return None;
    }
    RULES.iter().find(|(_, _, _, cw)| cw.iter().any(|w| c.contains(w))).map(|r| r.0)
}

#[cfg(test)]
fn looks_sensitive(column: &str, type_name: &str, comment: Option<&str>) -> bool {
    classify(column, type_name, comment).is_some()
}

// ---------------- 按内容检测（只提醒，不自动遮蔽） ----------------

/// 一个值看起来像哪类敏感数据。strong：误判很少（邮箱、带校验位的身份证、中国手机号、+ 开头的电话、JWT、私钥），
/// 一个值命中就算；否则（银行卡号、没有 + 的电话格式）要这一列一半以上的值都命中才算，免得把订单号当卡号
pub fn detect_value(value: &str) -> Option<(Kind, bool)> {
    let v: String = value.chars().take(2000).collect();
    let v = v.trim();
    if v.is_empty() {
        return None;
    }
    if v.contains("-----BEGIN") && v.contains("PRIVATE KEY") || is_jwt(v) {
        return Some((Kind::Secret, true));
    }
    if v.split(|c: char| c.is_whitespace() || ",;<>()[]{}\"'：，；".contains(c)).any(is_email) {
        return Some((Kind::Email, true));
    }
    if digit_runs(v).iter().any(|r| r.len() == 18 && cn_id_ok(r)) || cn_id_in(v) {
        return Some((Kind::IdNumber, true));
    }
    if digit_runs(v).iter().any(|r| r.len() == 11 && r.starts_with('1') && matches!(r.as_bytes()[1], b'3'..=b'9')) {
        return Some((Kind::Phone, true));
    }
    let phone_chars = v.chars().all(|c| c.is_ascii_digit() || " -.()+".contains(c));
    let digits: String = v.chars().filter(char::is_ascii_digit).collect();
    if phone_chars && v.starts_with('+') && (8..=15).contains(&digits.len()) {
        return Some((Kind::Phone, true));
    }
    let compact: String = v.chars().filter(|c| *c != ' ' && *c != '-').collect();
    if (13..=19).contains(&compact.len()) && compact.chars().all(|c| c.is_ascii_digit()) && luhn_ok(&compact) {
        return Some((Kind::BankCard, false));
    }
    // 没有 + 的电话：要有空格、横线或括号分隔（点号会和 IP、版本号混淆），并排除日期
    let groups = digit_runs(v);
    let is_date = groups.len() == 3 && groups[0].len() == 4 && groups[1].len() <= 2 && groups[2].len() <= 2;
    if phone_chars && !v.contains('.') && !is_date && (7..=15).contains(&digits.len()) && v.chars().any(|c| " -()".contains(c)) {
        return Some((Kind::Phone, false));
    }
    None
}

fn is_email(s: &str) -> bool {
    let s = s.trim_matches(|c: char| ".:".contains(c));
    let Some((local, domain)) = s.split_once('@') else { return false };
    if local.is_empty() || local.len() > 64 || !local.chars().all(|c| c.is_ascii_alphanumeric() || "._%+-".contains(c)) {
        return false;
    }
    let labels: Vec<&str> = domain.split('.').collect();
    labels.len() >= 2
        && labels.iter().all(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        && labels.last().is_some_and(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_alphabetic()))
}

fn is_jwt(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 3
        && s.starts_with("eyJ")
        && parts.iter().all(|p| p.len() >= 4 && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
}

/// 连续数字串（前后不是数字）
fn digit_runs(s: &str) -> Vec<&str> {
    s.split(|c: char| !c.is_ascii_digit()).filter(|r| !r.is_empty()).collect()
}

/// 末位是 X 的身份证号（17 位数字 + X）
fn cn_id_in(s: &str) -> bool {
    let b = s.as_bytes();
    (0..b.len().saturating_sub(17)).any(|i| {
        let w = &b[i..i + 18];
        (i == 0 || !b[i - 1].is_ascii_digit())
            && w[..17].iter().all(u8::is_ascii_digit)
            && (w[17] == b'X' || w[17] == b'x')
            && cn_id_ok(std::str::from_utf8(w).unwrap_or(""))
    })
}

/// 中国居民身份证的校验位
fn cn_id_ok(s: &str) -> bool {
    const W: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const C: &[u8; 11] = b"10X98765432";
    let b = s.as_bytes();
    if b.len() != 18 || !b[..17].iter().all(u8::is_ascii_digit) {
        return false;
    }
    let sum: u32 = b[..17].iter().zip(W).map(|(d, w)| u32::from(d - b'0') * w).sum();
    C[(sum % 11) as usize] == b[17].to_ascii_uppercase()
}

fn luhn_ok(s: &str) -> bool {
    let mut sum = 0;
    for (i, c) in s.bytes().rev().enumerate() {
        let mut d = u32::from(c - b'0');
        if i % 2 == 1 {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
    }
    sum % 10 == 0
}

/// 一列的取值里检测敏感数据：返回这一列最可能的类别
pub fn detect_column<'a>(values: impl Iterator<Item = &'a str>) -> Option<Kind> {
    let mut nonempty = 0usize;
    let mut hits: Vec<(Kind, bool)> = vec![];
    for v in values {
        if v.trim().is_empty() {
            continue;
        }
        nonempty += 1;
        if let Some(h) = detect_value(v) {
            hits.push(h);
        }
    }
    if let Some((k, _)) = hits.iter().find(|(_, strong)| *strong) {
        return Some(*k);
    }
    (!hits.is_empty() && hits.len() * 2 >= nonempty).then(|| hits[0].0)
}

// ---------------- SQL 分析 ----------------

/// 解析出来的一条查询：用到的表（含别名）、调用的函数名
/// FROM 里引用的一个名字
pub struct RelName {
    /// 各段（去掉引号后的值）
    pub parts: Vec<String>,
    /// 原文写法（保留引号），交给数据库自己按它的规则解析大小写
    pub text: String,
    pub alias: Option<String>,
    /// 单段名字，和查询里某个 CTE 同名：数据库里找不到同名表时才当作 CTE
    pub maybe_cte: bool,
}

pub struct Analysis {
    stmt: Statement,
    /// FROM 里的表（包括 CTE 引用；是不是 CTE 要等解析时确认）
    pub relations: Vec<RelName>,
    /// 表函数（FROM 里的 generate_series(...) 之类），名字各段
    pub table_functions: Vec<Vec<String>>,
    /// 表达式里调用的函数，名字各段
    pub functions: Vec<Vec<String>>,
    /// `TABLE t` 写法（等于 SELECT * FROM t）出现的次数；只有最外层整条查询就是它时，结果才按来源遮蔽
    table_commands: usize,
    /// EXPLAIN（含 ANALYZE）：结果是执行计划，不含行数据。里面的查询照样按规则检查
    pub explain: bool,
}

fn name_parts(n: &ObjectName) -> Vec<String> {
    n.0.iter()
        .map(|p| match p {
            ObjectNamePart::Identifier(i) => i.value.clone(),
            other => other.to_string(),
        })
        .collect()
}

/// 只接受一条查询语句（SELECT / WITH / VALUES / TABLE）
pub fn analyze(sql: &str, engine: Engine) -> Result<Analysis, String> {
    let stmts = match engine {
        Engine::Mysql => sqlparser::parser::Parser::parse_sql(&sqlparser::dialect::MySqlDialect {}, sql),
        _ => sqlparser::parser::Parser::parse_sql(&sqlparser::dialect::PostgreSqlDialect {}, sql),
    }
    .map_err(|e| format!("Mooring could not parse this SQL, so it cannot check it against the AI access rules: {e}. Rewrite it as a plain SELECT."))?;
    let mut stmts = stmts.into_iter();
    let (Some(stmt), None) = (stmts.next(), stmts.next()) else {
        return Err("Run exactly one statement per call.".into());
    };
    // EXPLAIN 只认里面是一条查询的；检查的是里面那条查询
    let (stmt, explain) = match stmt {
        Statement::Explain { statement, .. } if matches!(*statement, Statement::Query(_)) => (*statement, true),
        Statement::Query(_) => (stmt, false),
        _ => return Err("Only read queries (SELECT / WITH / VALUES / TABLE, or EXPLAIN of one) can be run through Mooring.".into()),
    };
    struct Collect {
        table_commands: usize,
        bad: Option<String>,
        ctes: HashSet<String>,
        relations: Vec<RelName>,
        table_functions: Vec<Vec<String>>,
        functions: Vec<Vec<String>>,
    }
    impl Visitor for Collect {
        type Break = ();
        fn pre_visit_query(&mut self, q: &Query) -> ControlFlow<()> {
            if let Some(w) = &q.with {
                for c in &w.cte_tables {
                    self.ctes.insert(c.alias.name.value.to_lowercase());
                }
            }
            // `TABLE t` 是查询体（不是 FROM 里的表），也要按表规则检查；子查询各自是 Query，会再走到这里
            fn walk(c: &mut Collect, body: &SetExpr) {
                match body {
                    SetExpr::Table(t) => {
                        c.table_commands += 1;
                        let Some(table) = &t.table_name else {
                            c.bad = Some("`TABLE` without a table name cannot be checked.".into());
                            return;
                        };
                        let idents: Vec<&sqlparser::ast::Ident> = t.schema_name.iter().chain(std::iter::once(table)).collect();
                        c.relations.push(RelName {
                            parts: idents.iter().map(|i| i.value.clone()).collect(),
                            text: idents.iter().map(|i| i.to_string()).collect::<Vec<_>>().join("."),
                            alias: None,
                            maybe_cte: false,
                        });
                    }
                    SetExpr::SetOperation { left, right, .. } => {
                        walk(c, left);
                        walk(c, right);
                    }
                    _ => {}
                }
            }
            walk(self, &q.body);
            ControlFlow::Continue(())
        }
        fn pre_visit_table_factor(&mut self, t: &TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table { name, alias, args, .. } = t {
                let parts = name_parts(name);
                if args.is_some() {
                    self.table_functions.push(parts);
                } else {
                    self.relations.push(RelName {
                        parts,
                        text: name.to_string(),
                        alias: alias.as_ref().map(|a| a.name.value.clone()),
                        maybe_cte: false,
                    });
                }
            }
            ControlFlow::Continue(())
        }
        fn pre_visit_expr(&mut self, e: &Expr) -> ControlFlow<()> {
            if let Expr::Function(f) = e {
                self.functions.push(name_parts(&f.name));
            }
            ControlFlow::Continue(())
        }
    }
    let mut c = Collect { table_commands: 0, bad: None, ctes: HashSet::new(), relations: vec![], table_functions: vec![], functions: vec![] };
    let _ = stmt.visit(&mut c);
    if let Some(bad) = c.bad {
        return Err(bad);
    }
    // CTE 有作用域，这里不分析作用域：同名的只标记「可能是 CTE」，由调用方先按真实表检查
    let ctes = c.ctes;
    let mut relations = c.relations;
    for r in &mut relations {
        r.maybe_cte = r.parts.len() == 1 && ctes.contains(&r.parts[0].to_lowercase());
    }
    Ok(Analysis { stmt, relations, table_functions: c.table_functions, functions: c.functions, table_commands: c.table_commands, explain })
}

/// 检查查询怎么用敏感字段。sensitive：查询用到的表里敏感字段的名字；rows_of：这些表的名字和别名（整行引用）。
/// 允许的唯一用法：在最外层 SELECT 里原样列出（结果会被遮蔽）。别的位置（筛选、排序、分组、函数参数、
/// 子查询、集合运算、整行转 JSON）一律拒绝，免得 AI 通过计算或条件反推出原值。
pub fn check_sensitive(a: &Analysis, sensitive: &HashSet<String>, rows_of: &HashSet<String>) -> Result<(), String> {
    if sensitive.is_empty() {
        return Ok(());
    }
    let Statement::Query(q) = &a.stmt else { return Ok(()) };
    // `TABLE t` 只在整条查询就是它时放行（结果按来源遮蔽）；放在子查询、集合运算里会被拿去比较或计算
    let top_table = matches!(q.body.as_ref(), SetExpr::Table(_));
    if a.table_commands > usize::from(top_table) {
        return Err("`TABLE` can only be the whole query on this connection, because it has sensitive fields. Use SELECT with the columns you need.".into());
    }
    // 最外层 SELECT 里原样列出的字段（可以带别名）
    let mut plain: HashSet<*const Expr> = HashSet::new();
    if let SetExpr::Select(sel) = q.body.as_ref() {
        for item in &sel.projection {
            let e = match item {
                SelectItem::UnnamedExpr(e) | SelectItem::ExprWithAlias { expr: e, .. } => e,
                _ => continue,
            };
            if matches!(e, Expr::Identifier(_) | Expr::CompoundIdentifier(_)) {
                plain.insert(e as *const Expr);
            }
        }
    }
    struct Check<'a> {
        plain: HashSet<*const Expr>,
        sensitive: &'a HashSet<String>,
        rows_of: &'a HashSet<String>,
    }
    fn is_position(e: &Expr) -> bool {
        matches!(e, Expr::Value(v) if matches!(v.value, sqlparser::ast::Value::Number(..)))
    }
    impl Visitor for Check<'_> {
        type Break = String;
        fn pre_visit_query(&mut self, q: &Query) -> ControlFlow<String> {
            if matches!(q.body.as_ref(), SetExpr::SetOperation { .. }) {
                return ControlFlow::Break("UNION / INTERSECT / EXCEPT cannot be used on tables that have sensitive columns.".into());
            }
            ControlFlow::Continue(())
        }
        fn pre_visit_order_by_expr(&mut self, o: &OrderByExpr) -> ControlFlow<String> {
            if is_position(&o.expr) {
                return ControlFlow::Break("ORDER BY a column position is not allowed on tables that have sensitive columns; name the column instead.".into());
            }
            ControlFlow::Continue(())
        }
        fn pre_visit_group_by(&mut self, g: &GroupByExpr) -> ControlFlow<String> {
            match g {
                GroupByExpr::All(_) => ControlFlow::Break("GROUP BY ALL is not allowed on tables that have sensitive columns.".into()),
                GroupByExpr::Expressions(es, _) if es.iter().any(is_position) => {
                    ControlFlow::Break("GROUP BY a column position is not allowed on tables that have sensitive columns; name the column instead.".into())
                }
                _ => ControlFlow::Continue(()),
            }
        }
        fn pre_visit_expr(&mut self, e: &Expr) -> ControlFlow<String> {
            let named = |n: &str| self.sensitive.contains(&n.to_lowercase());
            let row = |n: &str| self.rows_of.contains(&n.to_lowercase());
            let is_plain = self.plain.contains(&(e as *const Expr));
            match e {
                Expr::Identifier(i) => {
                    if row(&i.value) && !named(&i.value) {
                        return ControlFlow::Break(format!(
                            "`{}` refers to a whole row of a table with sensitive columns; list the columns you need instead.",
                            i.value
                        ));
                    }
                    if named(&i.value) && !is_plain {
                        return ControlFlow::Break(used_message(&i.value));
                    }
                }
                Expr::CompoundIdentifier(parts) => {
                    let last = parts.last().map(|p| p.value.as_str()).unwrap_or("");
                    if named(last) && !is_plain {
                        return ControlFlow::Break(used_message(last));
                    }
                    if row(last) && !named(last) {
                        return ControlFlow::Break(format!(
                            "`{}` refers to a whole row of a table with sensitive columns; list the columns you need instead.",
                            parts.iter().map(|p| p.value.as_str()).collect::<Vec<_>>().join(".")
                        ));
                    }
                }
                Expr::QualifiedWildcard(..) | Expr::Wildcard(..) => {
                    return ControlFlow::Break("Use `*` only directly in the SELECT list on tables that have sensitive columns.".into());
                }
                Expr::Function(f) => {
                    let is_count = f.name.to_string().eq_ignore_ascii_case("count");
                    if let FunctionArguments::List(list) = &f.args {
                        for arg in &list.args {
                            let a = match arg {
                                FunctionArg::Unnamed(a) => a,
                                FunctionArg::Named { arg, .. } | FunctionArg::ExprNamed { arg, .. } => arg,
                            };
                            match a {
                                FunctionArgExpr::QualifiedWildcard(_) | FunctionArgExpr::WildcardWithOptions(_) => {
                                    return ControlFlow::Break("Functions cannot take a whole row (`t.*`) of a table with sensitive columns.".into());
                                }
                                FunctionArgExpr::Wildcard if !is_count => {
                                    return ControlFlow::Break("Functions cannot take `*` on tables with sensitive columns.".into());
                                }
                                _ => {}
                            }
                        }
                    }
                }
                _ => {}
            }
            ControlFlow::Continue(())
        }
    }
    match a.stmt.visit(&mut Check { plain, sensitive, rows_of }) {
        ControlFlow::Break(msg) => Err(msg),
        ControlFlow::Continue(()) => Ok(()),
    }
}

fn used_message(col: &str) -> String {
    format!(
        "`{col}` is marked sensitive in Mooring. You can list it directly in the outermost SELECT (its values come back masked), \
         but not filter, sort, group, join or compute on it."
    )
}

// ---------------- MongoDB ----------------

/// 字段路径相互覆盖：a 是 b 本身、b 的上级或下级
fn path_overlaps(a: &str, b: &str) -> bool {
    a == b || a.starts_with(&format!("{b}.")) || b.starts_with(&format!("{a}."))
}

/// 在筛选 / 排序 / 聚合里找对敏感字段的引用：键名（筛选、排序）和 "$字段" 形式的值（聚合表达式）。
/// 找到就返回那个字段。$$ROOT / $$CURRENT 等整文档引用也算。
/// 这些操作符用不带 $ 的字符串指字段（$getField: "email"），或者跑 JS（$where: "this.email…"）、全文检索，
/// 按字段名检查不出它们碰了哪些字段：集合里有敏感字段时一律拒绝
const OPAQUE_OPS: &[&str] = &["$where", "$function", "$accumulator", "$getField", "$setField", "$unsetField", "$text", "$search", "$searchMeta"];

pub fn mongo_mentions(v: &serde_json::Value, sensitive: &[String]) -> Option<String> {
    if sensitive.is_empty() {
        return None;
    }
    fn walk(v: &serde_json::Value, prefix: &str, sensitive: &[String]) -> Option<String> {
        match v {
            serde_json::Value::Object(m) => {
                for (k, child) in m {
                    if OPAQUE_OPS.contains(&k.as_str()) {
                        return Some(k.clone());
                    }
                    let path = if k.starts_with('$') {
                        prefix.to_string()
                    } else if prefix.is_empty() {
                        k.clone()
                    } else {
                        format!("{prefix}.{k}")
                    };
                    if !k.starts_with('$') && sensitive.iter().any(|s| path_overlaps(&path, s) || path_overlaps(k, s)) {
                        return Some(path);
                    }
                    if let Some(hit) = walk(child, if k.starts_with('$') { prefix } else { &path }, sensitive) {
                        return Some(hit);
                    }
                }
                None
            }
            serde_json::Value::Array(a) => a.iter().find_map(|x| walk(x, prefix, sensitive)),
            serde_json::Value::String(s) if s.starts_with("$$") => Some(s.clone()),
            serde_json::Value::String(s) if s.starts_with('$') => {
                let p = s.trim_start_matches('$');
                sensitive.iter().any(|x| path_overlaps(p, x)).then(|| p.to_string())
            }
            _ => None,
        }
    }
    walk(v, "", sensitive)
}

/// 把文档里敏感路径上的值换成代号（数组里的子文档也处理）
pub fn mask_doc(v: &mut serde_json::Value, sensitive: &[(String, Kind)], mask: &dyn Fn(&str, Kind) -> String) {
    fn walk(v: &mut serde_json::Value, prefix: &str, sensitive: &[(String, Kind)], mask: &dyn Fn(&str, Kind) -> String) {
        match v {
            serde_json::Value::Object(m) => {
                // Extended JSON 的类型包装（{"$numberLong": "1"}）当作一个值
                if m.keys().next().is_some_and(|k| k.starts_with('$')) {
                    return;
                }
                for (k, child) in m.iter_mut() {
                    let path = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                    if let Some((_, kind)) = sensitive.iter().find(|(s, _)| s == &path || path.starts_with(&format!("{s}."))) {
                        if !child.is_null() {
                            // 字符串按原文算代号（和 SQL 一致），其他类型按 JSON 文本
                            let text = child.as_str().map(str::to_string).unwrap_or_else(|| child.to_string());
                            *child = serde_json::Value::String(mask(&text, *kind));
                        }
                    } else {
                        walk(child, &path, sensitive, mask);
                    }
                }
            }
            serde_json::Value::Array(a) => {
                for x in a {
                    walk(x, prefix, sensitive, mask);
                }
            }
            _ => {}
        }
    }
    walk(v, "", sensitive, mask)
}

pub fn invalid(msg: impl Into<String>) -> AppError {
    AppError::Io(msg.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(sql: &str, sens: &[&str], rows: &[&str]) -> Result<(), String> {
        let a = analyze(sql, Engine::Postgres)?;
        let s = sens.iter().map(|x| x.to_string()).collect();
        let r = rows.iter().map(|x| x.to_string()).collect();
        check_sensitive(&a, &s, &r)
    }

    #[test]
    fn detects_sensitive_names() {
        for (name, ty, comment) in [
            ("password", "varchar", None),
            ("password_hash", "text", None),
            ("phoneNumber", "varchar", None),
            ("id_card_no", "varchar", None),
            ("bank_card", "varchar", None),
            ("email", "text", None),
            ("contact", "varchar", Some("联系方式")),
            ("access_token", "text", None),
            ("profile.mobile", "String", None),
        ] {
            assert!(looks_sensitive(name, ty, comment), "{name}");
        }
        assert_eq!(classify("password_hash", "text", None), Some(Kind::Secret));
        assert_eq!(classify("contact", "varchar", Some("联系方式")), Some(Kind::Phone));
        assert_eq!(classify("email_address", "text", None), Some(Kind::Email));
        assert_eq!(classify("id_card_no", "text", None), Some(Kind::IdNumber));
        for (name, ty, comment) in [
            ("token_id", "bigint", None),
            ("phone_verified", "varchar", None),
            ("is_email_bound", "boolean", None),
            ("user_id", "bigint", Some("用户ID")),
            ("status", "smallint", Some("状态：0=正常")),
            ("bind_phone", "boolean", None),
            ("password_updated_at", "timestamp", None),
            ("creator", "varchar", Some("创建人")),
        ] {
            assert!(!looks_sensitive(name, ty, comment), "{name}");
        }
    }

    #[test]
    fn masks_by_kind() {
        let dir = std::env::temp_dir().join(format!("mooring-ai-{}", uuid::Uuid::new_v4()));
        let st = AiStore::load(&dir).unwrap();
        assert_eq!(st.mask("hunter2", Kind::Secret), HIDDEN);
        let a = st.mask("+86 138-0000-0001", Kind::Phone);
        assert!(a.starts_with("phone_"));
        assert_eq!(a, st.mask("+8613800000001", Kind::Phone));
        // 没有国家码的写法不猜，是另一个代号
        assert_ne!(a, st.mask("13800000001", Kind::Phone));
        assert_eq!(st.mask("(555) 123-4567", Kind::Phone), st.mask("555.123.4567", Kind::Phone));
        assert_eq!(st.mask(" A@X.com ", Kind::Email), st.mask("a@x.com", Kind::Email));
        // 带分机号等不认识的格式：整体计算，不丢信息也不出错
        assert_ne!(st.mask("555-1234 ext 9", Kind::Phone), st.mask("5551234 9", Kind::Phone));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn detects_by_content() {
        assert_eq!(detect_value("请联系 lin.wei@example.com"), Some((Kind::Email, true)));
        assert_eq!(detect_value("客户电话13812345678，下午回电"), Some((Kind::Phone, true)));
        assert_eq!(detect_value("+1 (415) 555-0100"), Some((Kind::Phone, true)));
        assert_eq!(detect_value("11010519491231002X"), Some((Kind::IdNumber, true)));
        assert_eq!(detect_value("4111 1111 1111 1111"), Some((Kind::BankCard, false)));
        assert_eq!(detect_value("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdEFGH"), Some((Kind::Secret, true)));
        for v in ["2024-01-02", "2024/1/2", "192.168.1.100", "ORD20240102000123", "hello world", "12.50", "v1.2.3", "a@b", "100"] {
            assert_eq!(detect_value(v), None, "{v}");
        }
        // 订单号偶尔碰巧通过 Luhn：不到一半就不算
        assert_eq!(detect_column(["4111111111111111", "1234567890123456", "1234567890123457", "1234567890123458"].into_iter()), None);
        assert_eq!(detect_column(["", "x", "备注里有 a@b.com"].into_iter()), Some(Kind::Email));
    }

    #[test]
    fn allows_plain_projection_only() {
        assert!(check("select id, phone, u.email as e from users u", &["phone", "email"], &["users", "u"]).is_ok());
        assert!(check("select * from users", &["phone"], &["users"]).is_ok());
        assert!(check("select count(*) from users where status = 1", &["phone"], &["users"]).is_ok());
        assert!(check("select * from (select * from users) s", &["phone"], &["users"]).is_ok());
        assert!(check("with c as (select 1) table users", &["phone"], &["users"]).is_ok());
        assert!(check("select id from orders where id in (table users)", &["phone"], &["users"]).is_err());
        assert!(check("select 1 union table users", &["phone"], &["users"]).is_err());
        for sql in [
            "select id from users where phone like '138%'",
            "select lower(email) from users",
            "select id from users order by phone",
            "select phone, count(*) from users group by phone",
            "select (select phone from users limit 1)",
            "with t as (select phone as p from users) select p from t",
            "select row_to_json(u) from users u",
            "select json_agg(u.*) from users u",
            "select * from users union all select * from users",
            "select id, phone from users order by 2",
            "select u from users u",
            "select a.id from users a join orders o on o.phone = a.phone",
        ] {
            assert!(check(sql, &["phone", "email"], &["users", "u", "a"]).is_err(), "{sql}");
        }
    }

    #[test]
    fn rejects_non_queries() {
        assert!(analyze("delete from users", Engine::Postgres).is_err());
        assert!(analyze("select 1; select 2", Engine::Postgres).is_err());
        let a = analyze("with x as (select 1) select * from x, public.\"Orders\" o, generate_series(1,3) g", Engine::Postgres).unwrap();
        let rels: Vec<(String, bool)> = a.relations.iter().map(|r| (r.text.clone(), r.maybe_cte)).collect();
        assert_eq!(rels, vec![("x".to_string(), true), ("public.\"Orders\"".to_string(), false)]);
        assert_eq!(a.table_functions.len(), 1);
        // TABLE 写法也算引用了表，包括集合运算和子查询里的
        for (sql, want) in [
            ("with c as (select 1) table secrets_tbl", vec!["secrets_tbl"]),
            ("(table secrets_tbl)", vec!["secrets_tbl"]),
            ("with c as (select 1) TABLE public.\"Secrets\"", vec!["public.\"Secrets\""]),
            ("select 1 union all table secrets_tbl", vec!["secrets_tbl"]),
            ("select * from orders where id in (table secrets_tbl)", vec!["orders", "secrets_tbl"]),
        ] {
            let a = analyze(sql, Engine::Postgres).unwrap();
            let mut got: Vec<String> = a.relations.iter().map(|r| r.text.clone()).collect();
            got.sort();
            assert_eq!(got, want, "{sql}");
        }
        assert!(analyze("select 1 union table secrets_tbl", Engine::Mysql).unwrap().relations.len() == 1);
        // EXPLAIN：里面的查询照样分析；EXPLAIN 别的语句不行
        for (sql, engine) in [
            ("explain select * from secrets_tbl", Engine::Postgres),
            ("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) select * from secrets_tbl", Engine::Postgres),
            ("explain analyze select * from secrets_tbl", Engine::Mysql),
            ("explain format=tree select * from secrets_tbl", Engine::Mysql),
        ] {
            let a = analyze(sql, engine).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert!(a.explain && a.relations.len() == 1, "{sql}");
        }
        assert!(analyze("explain delete from users", Engine::Postgres).is_err());
        assert!(analyze("explain analyze insert into t values (1)", Engine::Mysql).is_err());
        assert!(check("explain select id from users where phone = '1'", &["phone"], &["users"]).is_err());
    }

    #[test]
    fn mongo_rules() {
        let s = vec!["profile.phone".to_string(), "email".to_string()];
        assert!(mongo_mentions(&serde_json::json!({"status": 1}), &s).is_none());
        assert!(mongo_mentions(&serde_json::json!({"profile.phone": {"$regex": "^138"}}), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!({"profile": {"phone": "1"}}), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!([{"$project": {"x": "$email"}}]), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!([{"$replaceRoot": {"newRoot": "$$ROOT"}}]), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!({"$where": "this.email.startsWith('a')"}), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!([{"$project": {"x": {"$getField": "email"}}}]), &s).is_some());
        assert!(mongo_mentions(&serde_json::json!({"$text": {"$search": "a@b.c"}}), &s).is_some());
        // 集合里没有敏感字段时不限制
        assert!(mongo_mentions(&serde_json::json!({"$where": "true"}), &[]).is_none());
        let mut d = serde_json::json!({"email": "a@b.c", "profile": {"phone": "138", "city": "SH"}, "list": [{"email": "x"}]});
        let sk: Vec<(String, Kind)> = s.iter().map(|x| (x.clone(), Kind::Other)).collect();
        mask_doc(&mut d, &sk, &|v, _| format!("M({v})"));
        assert_eq!(d["profile"]["city"], "SH");
        assert!(d["email"].as_str().unwrap().starts_with("M("));
        assert!(d["profile"]["phone"].as_str().unwrap().starts_with("M("));
    }
}
