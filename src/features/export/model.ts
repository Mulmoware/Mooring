import { quoteIdent } from "@/lib/engine";
import { onTabClosed } from "@/store";
import type { Column, Engine, ExportFormat, ExportSpec, Filter, TextEncoding } from "@/lib/types";

export type ExportScope = "result" | "table" | "rows";

/** 打开导出对话框时带的上下文 */
export interface ExportRequest {
  connId: string;
  /** 标题栏里的来源：表名或查询标签名 */
  label: string;
  /** 已在内存里的结果 */
  result?: { resultId: string; rows: number; range: [number, number] | null };
  /** 能导出整张表时（表标签、对象树） */
  table?: {
    database: string | null;
    schema: string;
    name: string;
    filters: Filter[];
    sortColumn: string | null;
    sortDesc: boolean;
    /** 估算行数，未知为 null */
    estimate: number | null;
  };
  /** SQL INSERT / Excel 默认用的表名 */
  baseName: string;
  scope?: ExportScope;
}

// ---------------- 选中的行 ----------------

const selected = new Map<string, { resultId: string; range: [number, number] }>();

export function setSelectedRows(tabId: string, resultId: string, range: [number, number] | null) {
  if (range) selected.set(tabId, { resultId, range });
  else selected.delete(tabId);
}

onTabClosed((tabId) => selected.delete(tabId));

export function selectedRows(tabId: string, resultId: string): [number, number] | null {
  const s = selected.get(tabId);
  return s && s.resultId === resultId ? s.range : null;
}

// ---------------- 记住的选项 ----------------

/** 和表名无关的选项，按上次的选择打开 */
export interface ExportOptions {
  format: ExportFormat;
  sep: "," | ";" | "\t";
  encoding: TextEncoding;
  nullAs: "" | "NULL" | "\\N";
  header: boolean;
  /** CSV：以 = + - @ 开头的文本前加单引号，防止表格软件当公式执行 */
  safeFormulas: boolean;
  ndjson: boolean;
  indent: boolean;
  bigAsString: boolean;
  keepNulls: boolean;
  keepTimeText: boolean;
  freeze: boolean;
  numbers: boolean;
  batch: 500 | 1 | 1000;
  ddl: boolean;
  onConflict: boolean;
  align: boolean;
  mdHeader: boolean;
}

const KEY = "mooring.export";
const DEFAULTS: ExportOptions = {
  format: "csv",
  sep: ",",
  encoding: "utf8-bom",
  nullAs: "",
  header: true,
  safeFormulas: true,
  ndjson: false,
  indent: true,
  bigAsString: true,
  keepNulls: true,
  keepTimeText: false,
  freeze: true,
  numbers: true,
  batch: 500,
  ddl: false,
  onConflict: false,
  align: true,
  mdHeader: true,
};

export function loadOptions(): ExportOptions {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return DEFAULTS;
  }
}

export function saveOptions(o: ExportOptions) {
  localStorage.setItem(KEY, JSON.stringify(o));
}

export const EXT: Record<ExportFormat, string> = { csv: "csv", json: "json", xlsx: "xlsx", sql: "sql", md: "md" };

export function buildSpec(o: ExportOptions, names: { sheet: string; table: string }, engine: Engine, ddl: string | null): ExportSpec {
  return {
    format: o.format,
    sep: o.sep,
    encoding: o.encoding,
    nullAs: o.nullAs,
    header: o.format === "md" ? o.mdHeader : o.header,
    safeFormulas: o.safeFormulas,
    ndjson: o.ndjson,
    indent: o.indent,
    bigAsString: o.bigAsString,
    keepNulls: o.keepNulls,
    sheet: names.sheet,
    keepTimeText: o.keepTimeText,
    freeze: o.freeze,
    numbers: o.numbers,
    table: names.table,
    batch: o.batch,
    ddl: o.format === "sql" && o.ddl ? ddl : null,
    onConflict: o.onConflict,
    mysql: engine === "mysql",
    align: o.align,
  };
}

/** 文件名里不能用的字符换成下划线 */
export function fileBase(name: string) {
  return name.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "") || "export";
}

export function today() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 查询结果没有对应的表：按结果的列类型生成建表语句，去掉没有长度就不合法的类型 */
export function ddlFromColumns(engine: Engine, table: string, cols: Column[]) {
  const type = (c: Column) => {
    const t = c.typeName.toLowerCase();
    if (engine === "mysql") {
      if (/^(varchar|char|enum|set)$/.test(t)) return "text";
      if (/^(varbinary|binary)$/.test(t)) return "blob";
      if (t === "decimal") return "decimal(65,30)";
      if (t === "bit") return "bit(64)";
      return t || "text";
    }
    if (t === "bpchar") return "text";
    if (t.startsWith("_")) return `${t.slice(1)}[]`;
    return t || "text";
  };
  const lines = cols.map((c) => `  ${quoteIdent(engine, c.name)} ${type(c)}`);
  return `CREATE TABLE ${table} (\n${lines.join(",\n")}\n);`;
}

/** 从查询里猜表名（FROM 后的第一个名字），给 SQL INSERT 和工作表名当默认值 */
export function guessTable(sql: string): string | null {
  const m = /\bfrom\s+((?:[`"]?[\w$]+[`"]?\.)?[`"]?[\w$]+[`"]?)/i.exec(sql.replace(/--.*$/gm, ""));
  return m ? m[1].replace(/[`"]/g, "").split(".").pop()! : null;
}
