/**
 * 把一段 SQL 按顶层分号拆成多条语句。字符串、引号标识符、注释和 PostgreSQL 的
 * $tag$ 字符串里的分号不算。只有注释或空白的片段不算一条语句。
 * from / to 是语句在原文里的位置（UTF-16 下标），用来在编辑器里定位报错。
 */
export interface SqlPart {
  text: string;
  from: number;
}

export function splitSql(sql: string, engine: "postgres" | "mysql"): SqlPart[] {
  const parts: SqlPart[] = [];
  const mysql = engine === "mysql";
  let start = 0;
  let code = false; // 当前片段里有注释以外的内容
  let i = 0;
  const n = sql.length;

  const push = (end: number) => {
    if (code) {
      const raw = sql.slice(start, end);
      const lead = raw.length - raw.trimStart().length;
      parts.push({ text: raw.trim(), from: start + lead });
    }
    start = end + 1;
    code = false;
  };

  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    // 行注释：--，MySQL 还有 #
    if ((c === "-" && next === "-") || (mysql && c === "#")) {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    // 块注释（PostgreSQL 可以嵌套）
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (!mysql && sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    if (c === ";") {
      push(i);
      i++;
      continue;
    }
    if (!/\s/.test(c)) code = true;
    // 字符串和引号标识符
    if (c === "'" || c === '"' || (mysql && c === "`")) {
      // MySQL 的字符串里反斜杠转义；PostgreSQL 只有 E'...' 才转义
      const backslash = c !== "`" && (mysql || (c === "'" && /[eE]/.test(sql[i - 1] ?? "") && !/\w/.test(sql[i - 2] ?? "")));
      i++;
      while (i < n) {
        if (backslash && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      continue;
    }
    // PostgreSQL 的 $tag$ ... $tag$（函数体里常有分号）
    if (!mysql && c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const m = /^\$([A-Za-z_][\w]*)?\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        i = end < 0 ? n : end + m[0].length;
        continue;
      }
    }
    i++;
  }
  push(n);
  return parts;
}
