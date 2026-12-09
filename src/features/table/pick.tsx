import { DEFAULT_VALUE } from "@/grid/CanvasGrid";
import { quoteIdent } from "@/lib/engine";
import type { Cell, Column, Engine } from "@/lib/types";
import { cn } from "@/lib/utils";

// 选中整行 / 整列后的复制和底部操作栏：看表和查询结果共用

export function sqlLiteral(v: Cell, col: Column) {
  if (v === null) return "NULL";
  if (col.kind === "number" && /^-?\d+(\.\d+)?$/.test(v)) return v;
  if (col.kind === "bool") return v === "t" || v === "true" || v === "1" ? "TRUE" : "FALSE";
  return `'${v.replace(/'/g, "''")}'`;
}

export function jsonValue(v: Cell, col: Column): unknown {
  if (v === null) return null;
  if (col.kind === "number" && /^-?\d+(\.\d+)?$/.test(v) && Number.isSafeInteger(Math.trunc(Number(v)))) return Number(v);
  if (col.kind === "bool") return v === "t" || v === "true" || v === "1";
  if (col.kind === "json") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

export function csvCell(v: Cell) {
  if (v === null) return "";
  const x = v === DEFAULT_VALUE ? "DEFAULT" : v;
  // 和导出 CSV 一样防公式注入（OWASP CSV Injection）：像公式的值放进引号，前面加制表符，表格软件当文本
  const formula = /^\s*[=+\-@＝＋－＠]/.test(x) && !/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(x);
  if (formula) return `"\t${x.replace(/"/g, '""')}"`;
  return /[",\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
}

export const rowsJson = (columns: Column[], vals: Cell[][]) =>
  JSON.stringify(
    vals.map((v) => Object.fromEntries(columns.map((c, i) => [c.name, v[i] === DEFAULT_VALUE ? null : jsonValue(v[i], c)]))),
    null,
    2,
  );

export const rowsCsv = (columns: Column[], vals: Cell[][]) =>
  [columns.map((c) => csvCell(c.name)).join(","), ...vals.map((v) => v.map(csvCell).join(","))].join("\n");

/** target 是已经写好（必要时加了引号）的表名 */
export const insertSql = (target: string, engine: Engine, columns: Column[], vals: Cell[]) =>
  `INSERT INTO ${target} (${columns.map((c) => quoteIdent(engine, c.name)).join(", ")})\nVALUES (${columns
    .map((c, i) => (vals[i] === DEFAULT_VALUE ? "DEFAULT" : sqlLiteral(vals[i], c)))
    .join(", ")});`;

/** 多列：制表符分列，第一行是列名，可以直接贴进表格软件 */
export function colsTsv(columns: Column[], cols: number[], vals: Cell[][]) {
  const show = (v: Cell) => (v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : v.replace(/\r?\n/g, " ").replace(/\t/g, " "));
  return [cols.map((c) => columns[c].name).join("\t"), ...vals.map((v) => cols.map((c) => show(v[c])).join("\t"))].join("\n");
}

/** 一列的值：每行一个；asIn 时拼成去重的 col IN (…) */
export function colText(engine: Engine, col: Column, vs: Cell[], asIn: boolean) {
  return asIn
    ? `${quoteIdent(engine, col.name)} IN (${[...new Set(vs.filter((v) => v !== null))].map((v) => sqlLiteral(v, col)).join(", ")})`
    : vs.map((v) => (v === null ? "NULL" : v)).join("\n");
}

export function colStats(vs: Cell[]) {
  return { n: vs.length, uniq: new Set(vs.map((v) => (v === null ? "\u0000null" : v))).size, nulls: vs.filter((v) => v === null).length };
}

export interface PickBarProps {
  title: string;
  sub: string;
  /** 快捷键提示和它的说明 */
  hint?: { label: string; tip: string };
  actions: { label: string; act: () => void; danger?: boolean }[];
  onClose: () => void;
  closeLabel: string;
}

const BAR =
  "absolute bottom-3.5 left-1/2 z-[15] flex -translate-x-1/2 items-center gap-1.5 rounded-xl border border-bd bg-menu whitespace-nowrap shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]";

/** 选中整行 / 整列后，表格底部浮出的操作栏 */
export function PickBar({ title, sub, hint, actions: acts, onClose, closeLabel }: PickBarProps) {
  return (
    <div role="toolbar" aria-label={title} className={cn(BAR, "py-1.5 pr-1.5 pl-3.5")}>
      <b className="font-semibold">{title}</b>
      {sub && <span className="mr-1.5 font-mono text-xs text-mu">{sub}</span>}
      {hint && (
        <span title={hint.tip} className="mr-1.5 cursor-help text-xs text-mu">
          {hint.label}
        </span>
      )}
      {acts.map((a) => (
        <button
          key={a.label}
          type="button"
          onClick={a.act}
          className={cn(
            "h-7 rounded-[7px] border px-2.5 text-[12.5px]",
            a.danger ? "border-prod font-semibold text-prod hover:bg-prod-soft" : "border-bd text-tx hover:bg-sel/60",
          )}
        >
          {a.label}
        </button>
      ))}
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        title={`${closeLabel} Esc`}
        className="flex size-7 items-center justify-center rounded-[7px] text-mu hover:bg-sel/60"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}

/** 没选中东西、但有隐藏的列时，底部的小按钮：点了全部显示 */
export function HiddenPill({ label, title, onClick }: { label: string; title: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} title={title} className={cn(BAR, "h-8 px-3.5 text-xs text-mu hover:text-tx")}>
      {label}
    </button>
  );
}
