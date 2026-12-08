//! DDL 分段：把完整的建表语句拆成行和片段，片段或整行可以挂一个规则标签。
//!
//! 前端的「完整（数据库原样）」模式原样显示，并给会被去掉的部分加底色；
//! 「初始化用」模式按勾选的规则去掉这些部分（`add` 片段相反：勾选时才加上，比如 IF NOT EXISTS）。
//!
//! 规则标签：
//! - 通用：fk 外键、cm 注释、ine 加 IF NOT EXISTS
//! - MySQL：ai AUTO_INCREMENT 计数、cs 跟库默认一样的字符集 / 排序规则、eng ENGINE / ROW_FORMAT
//! - PostgreSQL：set 会话参数和导出头、own OWNER / GRANT、seq 序列当前值、sch public. 前缀

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DdlPart {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<&'static str>,
    /// 只在勾选规则时出现
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub add: bool,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DdlLine {
    /// 整行属于这条规则
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drop: Option<&'static str>,
    pub parts: Vec<DdlPart>,
}

impl DdlLine {
    pub fn new() -> Self {
        Self::default()
    }

    /// 整行属于某条规则
    pub fn dropped(tag: &'static str, text: impl Into<String>) -> Self {
        let mut l = Self { drop: Some(tag), parts: Vec::new() };
        l.push(text);
        l
    }

    pub fn plain(text: impl Into<String>) -> Self {
        let mut l = Self::new();
        l.push(text);
        l
    }

    /// 普通文本，和前一个普通片段合并
    pub fn push(&mut self, text: impl Into<String>) -> &mut Self {
        let text = text.into();
        if text.is_empty() {
            return self;
        }
        match self.parts.last_mut() {
            Some(p) if p.tag.is_none() => p.text.push_str(&text),
            _ => self.parts.push(DdlPart { text, tag: None, add: false }),
        }
        self
    }

    /// 勾选规则时去掉的片段
    pub fn tagged(&mut self, tag: &'static str, text: impl Into<String>) -> &mut Self {
        let text = text.into();
        if !text.is_empty() {
            self.parts.push(DdlPart { text, tag: Some(tag), add: false });
        }
        self
    }

    /// 勾选规则时才加上的片段
    pub fn added(&mut self, tag: &'static str, text: impl Into<String>) -> &mut Self {
        self.parts.push(DdlPart { text: text.into(), tag: Some(tag), add: true });
        self
    }

    /// 普通文本里出现的 `public.` 前缀单独标成 sch
    pub fn push_sch(&mut self, text: &str) -> &mut Self {
        for (seg, is_prefix) in split_public(text) {
            if is_prefix {
                self.tagged("sch", seg);
            } else {
                self.push(seg);
            }
        }
        self
    }

    /// 原样文本（不含 add 片段）
    pub fn full_text(&self) -> String {
        self.parts.iter().filter(|p| !p.add).map(|p| p.text.as_str()).collect()
    }
}

/// 完整模式的文本
pub fn full_text(lines: &[DdlLine]) -> String {
    lines.iter().map(DdlLine::full_text).collect::<Vec<_>>().join("\n")
}

/// 找出作为 schema 前缀的 `public.`：前面不是标识符字符；在字符串里只认紧跟开引号的
/// （`nextval('public.orders_id_seq'::regclass)` 这种），普通字符串内容不动。
fn split_public(s: &str) -> Vec<(&str, bool)> {
    const P: &str = "public.";
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut last = 0;
    let mut in_str = false;
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'\'' {
            in_str = !in_str;
            i += 1;
            continue;
        }
        let prev_ok = i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_' || b[i - 1] == b'"' || b[i - 1] == b'.');
        let at_str_start = in_str && i > 0 && b[i - 1] == b'\'';
        // 按字节比较：i 可能落在中文等多字节字符中间，不能按 &str 切片
        if b[i..].starts_with(P.as_bytes()) && prev_ok && (!in_str || at_str_start) {
            if i > last {
                out.push((&s[last..i], false));
            }
            out.push((&s[i..i + P.len()], true));
            i += P.len();
            last = i;
            continue;
        }
        i += 1;
    }
    if last < s.len() {
        out.push((&s[last..], false));
    }
    out
}

// ---------------- MySQL ----------------

/// 表和库的默认字符集 / 排序规则，用来判断哪些设置「跟库默认一样」
pub struct MyDefaults<'a> {
    pub table_charset: Option<&'a str>,
    pub table_collation: Option<&'a str>,
    pub schema_charset: Option<&'a str>,
    pub schema_collation: Option<&'a str>,
}

/// 按引号和括号切出顶层的词：反引号、单引号（'' 和 \' 转义）、双引号内不切，括号内不切
fn top_level_tokens(s: &str) -> Vec<(usize, usize)> {
    let b = s.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0;
    while i < b.len() {
        while i < b.len() && b[i] == b' ' {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        let start = i;
        let mut depth = 0i32;
        while i < b.len() {
            match b[i] {
                b' ' if depth == 0 => break,
                b'(' => depth += 1,
                b')' => depth -= 1,
                q @ (b'\'' | b'`' | b'"') => {
                    i += 1;
                    while i < b.len() {
                        if b[i] == b'\\' && q != b'`' {
                            i += 2;
                            continue;
                        }
                        if b[i] == q {
                            if i + 1 < b.len() && b[i + 1] == q {
                                i += 2;
                                continue;
                            }
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        spans.push((start, i.min(b.len())));
    }
    spans
}

fn eq_ci(a: &str, b: Option<&str>) -> bool {
    b.is_some_and(|b| a.eq_ignore_ascii_case(b))
}

/// 字段或索引定义行：标出 COMMENT（cm）和跟表默认一样的 CHARACTER SET / COLLATE（cs）
fn my_body_line(body: &str, d: &MyDefaults, line: &mut DdlLine) {
    let spans = top_level_tokens(body);
    let tok = |k: usize| spans.get(k).map(|&(a, b)| &body[a..b]);
    // 片段从前一个词的结尾开始（带上前导空格），这样去掉后不会留下双空格
    let seg_start = |k: usize| if k == 0 { 0 } else { spans[k - 1].1 };
    let mut cursor = 0;
    let mut k = 0;
    while k < spans.len() {
        let word = tok(k).unwrap_or_default();
        let (tag, n) = if word.eq_ignore_ascii_case("COMMENT") && k + 1 < spans.len() {
            (Some("cm"), 2)
        } else if word.eq_ignore_ascii_case("CHARACTER")
            && tok(k + 1).is_some_and(|w| w.eq_ignore_ascii_case("SET"))
            && tok(k + 2).is_some_and(|w| eq_ci(w, d.table_charset))
        {
            (Some("cs"), 3)
        } else if word.eq_ignore_ascii_case("COLLATE") && tok(k + 1).is_some_and(|w| eq_ci(w, d.table_collation)) {
            (Some("cs"), 2)
        } else {
            (None, 1)
        };
        if let Some(tag) = tag {
            let a = seg_start(k);
            let b = spans[k + n - 1].1;
            line.push(&body[cursor..a]);
            line.tagged(tag, &body[a..b]);
            cursor = b;
        }
        k += n;
    }
    line.push(&body[cursor..]);
}

/// 表选项行 `) ENGINE=InnoDB AUTO_INCREMENT=101 DEFAULT CHARSET=… COLLATE=… COMMENT='…'`
fn my_options_line(text: &str, d: &MyDefaults, line: &mut DdlLine) {
    let spans = top_level_tokens(text);
    let mut cursor = 0;
    let mut k = 0;
    while k < spans.len() {
        let w = &text[spans[k].0..spans[k].1];
        let upper = w.to_ascii_uppercase();
        let val = |p: &str| w.split_once('=').map(|(_, v)| v).filter(|_| upper.starts_with(p));
        let mut n = 1;
        let tag = if upper.starts_with("ENGINE=") || upper.starts_with("ROW_FORMAT=") {
            Some("eng")
        } else if upper.starts_with("AUTO_INCREMENT=") {
            Some("ai")
        } else if upper.starts_with("COMMENT=") {
            Some("cm")
        } else if let Some(v) = val("COLLATE=") {
            eq_ci(v, d.schema_collation).then_some("cs")
        } else if upper == "DEFAULT"
            && spans.get(k + 1).is_some_and(|&(a, b)| {
                let w2 = &text[a..b];
                let u2 = w2.to_ascii_uppercase();
                (u2.starts_with("CHARSET=") || u2.starts_with("CHARACTER")) && w2.split_once('=').is_some_and(|(_, v)| eq_ci(v, d.schema_charset))
            })
        {
            n = 2;
            Some("cs")
        } else if let Some(v) = val("CHARSET=") {
            eq_ci(v, d.schema_charset).then_some("cs")
        } else {
            None
        };
        if let Some(tag) = tag {
            // 带上前导空格一起去掉
            let a = if k == 0 { 0 } else { spans[k - 1].1 };
            let b = spans[k + n - 1].1;
            line.push(&text[cursor..a]);
            line.tagged(tag, &text[a..b]);
            cursor = b;
        }
        k += n;
    }
    line.push(&text[cursor..]);
}

/// 把 SHOW CREATE TABLE 的输出拆成带规则标签的行；末尾补上分号
pub fn mysql_lines(ddl: &str, d: &MyDefaults) -> Vec<DdlLine> {
    let src: Vec<&str> = ddl.lines().collect();
    let mut out = Vec::with_capacity(src.len());
    for (i, raw) in src.iter().enumerate() {
        let last = i + 1 == src.len();
        let mut line = DdlLine::new();
        if i == 0 {
            if let Some(rest) = raw.strip_prefix("CREATE TABLE ") {
                line.push("CREATE TABLE ").added("ine", "IF NOT EXISTS ").push(rest);
            } else {
                line.push(*raw);
            }
        } else if raw.starts_with("  CONSTRAINT ") && raw.contains(" FOREIGN KEY ") {
            line = DdlLine::dropped("fk", *raw);
        } else if raw.starts_with("  ") {
            let (body, comma) = match raw.strip_suffix(',') {
                Some(b) => (b, ","),
                None => (*raw, ""),
            };
            my_body_line(body, d, &mut line);
            line.push(comma);
        } else if let Some(opts) = raw.strip_prefix(')') {
            line.push(")");
            my_options_line(opts, d, &mut line);
        } else {
            line.push(*raw);
        }
        if last {
            line.push(";");
        }
        out.push(line);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render(lines: &[DdlLine], on: &[&str]) -> String {
        // 跟前端一致：去掉勾选的部分，并修正右括号前一行多出来的逗号
        let mut kept: Vec<String> = lines
            .iter()
            .filter(|l| !l.drop.is_some_and(|t| on.contains(&t)))
            .map(|l| {
                l.parts
                    .iter()
                    .filter(|p| match p.tag {
                        None => true,
                        Some(t) => p.add == on.contains(&t),
                    })
                    .map(|p| p.text.as_str())
                    .collect::<String>()
            })
            .collect();
        for i in 0..kept.len().saturating_sub(1) {
            if kept[i + 1].starts_with(')') && kept[i].ends_with(',') {
                kept[i].pop();
            }
        }
        kept.join("\n")
    }

    #[test]
    fn public_prefix() {
        let parts = split_public("nextval('public.s'::regclass) x.public.y 'a public.b' public.t");
        assert_eq!(parts.iter().filter(|p| p.1).count(), 2);
        let mut l = DdlLine::new();
        l.push_sch("CREATE INDEX i ON public.orders USING btree (id)");
        assert_eq!(l.parts.len(), 3);
        assert_eq!(l.full_text(), "CREATE INDEX i ON public.orders USING btree (id)");
        // 中文注释：不能在多字节字符中间切
        let parts = split_public("COMMENT ON TABLE public.t IS '联盟管理员 public.x'");
        assert_eq!(parts.iter().filter(|p| p.1).count(), 1);
        assert_eq!(parts.iter().map(|p| p.0).collect::<String>(), "COMMENT ON TABLE public.t IS '联盟管理员 public.x'");
    }

    #[test]
    fn mysql_rules() {
        let ddl = "CREATE TABLE `bot_user` (\n  `id` bigint NOT NULL AUTO_INCREMENT COMMENT '主键',\n  `bot_name` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'it''s \\'x\\'',\n  `e` enum('a b','c') CHARACTER SET latin1 COLLATE latin1_bin DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  KEY `idx_x` (`bot_name`) COMMENT 'idx',\n  CONSTRAINT `fk_u` FOREIGN KEY (`id`) REFERENCES `u` (`id`)\n) ENGINE=InnoDB AUTO_INCREMENT=101 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT='Bot 账号池'";
        let d = MyDefaults {
            table_charset: Some("utf8mb4"),
            table_collation: Some("utf8mb4_unicode_ci"),
            schema_charset: Some("utf8mb4"),
            schema_collation: Some("utf8mb4_unicode_ci"),
        };
        let lines = mysql_lines(ddl, &d);
        assert_eq!(full_text(&lines), format!("{ddl};"));
        assert_eq!(
            render(&lines, &["ai", "cs", "eng", "fk", "cm", "ine"]),
            "CREATE TABLE IF NOT EXISTS `bot_user` (\n  `id` bigint NOT NULL AUTO_INCREMENT,\n  `bot_name` varchar(64) DEFAULT NULL,\n  `e` enum('a b','c') CHARACTER SET latin1 COLLATE latin1_bin DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  KEY `idx_x` (`bot_name`)\n);"
        );
        // 只去掉 AUTO_INCREMENT 计数：字段上的 AUTO_INCREMENT 属性保留
        assert!(render(&lines, &["ai"]).contains("`id` bigint NOT NULL AUTO_INCREMENT COMMENT '主键',"));
        assert!(render(&lines, &["ai"]).ends_with(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT='Bot 账号池';"));
    }

    #[test]
    fn mysql_keeps_non_default_charset() {
        let ddl = "CREATE TABLE `t` (\n  `a` int\n) ENGINE=InnoDB DEFAULT CHARSET=latin1";
        let d = MyDefaults { table_charset: Some("latin1"), table_collation: None, schema_charset: Some("utf8mb4"), schema_collation: None };
        assert_eq!(render(&mysql_lines(ddl, &d), &["cs", "eng"]), "CREATE TABLE `t` (\n  `a` int\n) DEFAULT CHARSET=latin1;");
    }
}
