import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CanvasGrid, DEFAULT_VALUE, blockSize, type CellBlock, type GridEdit, type GridFind, type GridPick } from "@/grid/CanvasGrid";
import { useLocale, useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { formatInt, qualifiedName } from "@/lib/format";
import { quoteIdent } from "@/lib/engine";
import type { AppError, Cell, Column, EditStatement, Filter, FilterOp, TableStructure } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import { ErrorCard } from "@/features/results/ResultPanel";
import { actions, engineOf, getState, useStore, type Tab, type TableTab } from "@/store";
import { guardWrite, needsWriteConfirm } from "@/features/confirm/confirm";
import { CopyButton } from "./StructureViews";
import { setSelectedRows } from "@/features/export/model";
import { buildEdit, clearPending, editInfo, isDirty, newRowValues, updatePending, usePending, type Pending } from "./edits";
import { CellMenu, EditBar, SqlPreview, Toast, shownValue, summaryText, useToast, type Failure, type MenuItem } from "./EditParts";
import { FindBar, modKey } from "./FindBar";
import { compile, findAll, type FindOpts } from "./find";

/** 筛选表单里能选的条件（anycontains 只由查找栏「在整张表里搜」生成） */
type FormOp = Exclude<FilterOp, "anycontains">;
const OPS: FormOp[] = ["eq", "ne", "gt", "ge", "lt", "le", "contains", "isnull", "notnull"];
const SYMBOL: Record<FilterOp, string> = {
  eq: "=", ne: "<>", gt: ">", ge: ">=", lt: "<", le: "<=", contains: "", isnull: "IS NULL", notnull: "IS NOT NULL", anycontains: "",
};
const PAGE_SIZES = [100, 500, 1000];
const BTN = "h-7 shrink-0 rounded-[7px] border border-bd bg-transparent px-2.5 text-xs whitespace-nowrap text-tx hover:bg-sel/60";
const SELECT = "h-7 rounded-md border border-bd bg-surf px-1.5 text-xs text-tx outline-none focus:border-ac";

const needsValue = (op: FilterOp) => op !== "isnull" && op !== "notnull";

function chipLabel(f: Filter, t: T) {
  if (f.op === "anycontains") return t("filter.chip.any", { v: `'${f.value}'` });
  if (f.op === "contains") return t("filter.chip.contains", { col: f.column, v: `'${f.value}'` });
  if (!needsValue(f.op)) return `${f.column} ${SYMBOL[f.op]}`;
  return `${f.column} ${SYMBOL[f.op]} '${f.value}'`;
}

/** WHERE 子句（从实际执行的 SQL 里截出来，和后端拼的完全一致） */
function whereOf(sql: string) {
  const m = / WHERE (.*?)(?: ORDER BY | LIMIT )/.exec(sql);
  return m ? `WHERE ${m[1]}` : null;
}

function FilterForm({ columns, onAdd, onCancel }: { columns: string[]; onAdd: (f: Filter) => void; onCancel: () => void }) {
  const t = useT();
  const [column, setColumn] = useState(columns[0] ?? "");
  const [op, setOp] = useState<FormOp>("eq");
  const [value, setValue] = useState("");
  const submit = () => {
    if (!column) return;
    onAdd({ column, op, value: needsValue(op) ? value : "" });
  };
  return (
    <form
      className="flex items-center gap-1.5 rounded-[14px] border border-ac bg-surf py-0.5 pr-1 pl-2"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onKeyDown={(e) => !isImeKey(e) && e.key === "Escape" && onCancel()}
    >
      <select aria-label={t("filter.column")} value={column} onChange={(e) => setColumn(e.target.value)} className={cn(SELECT, "font-mono")}>
        {columns.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      <select aria-label={t("filter.op")} value={op} onChange={(e) => setOp(e.target.value as FormOp)} className={SELECT}>
        {OPS.map((o) => (
          <option key={o} value={o}>
            {SYMBOL[o] && needsValue(o) ? `${SYMBOL[o]}  ` : ""}
            {t(`filter.op.${o}`)}
          </option>
        ))}
      </select>
      {needsValue(op) && (
        <input
          autoFocus
          aria-label={t("filter.value")}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="h-7 w-40 rounded-md border border-bd bg-surf px-2 font-mono text-xs text-tx outline-none focus:border-ac"
        />
      )}
      <button type="submit" className="h-6 rounded-xl bg-ac px-2.5 text-xs font-semibold text-on-ac">
        {t("filter.apply")}
      </button>
      <button type="button" onClick={onCancel} className="h-6 rounded-xl px-2 text-xs text-mu hover:bg-sel/60">
        {t("filter.cancel")}
      </button>
    </form>
  );
}

function FilterBar({
  tab,
  tt,
  columns,
  locked,
  hint,
  onAddRow,
  onFind,
  hidden,
  onShowHidden,
}: {
  tab: Tab;
  tt: TableTab;
  columns: string[];
  locked: boolean;
  hint: boolean;
  onAddRow?: () => void;
  onFind?: () => void;
  hidden: number;
  onShowHidden: () => void;
}) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const where = whereOf(tt.sql);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-bd px-4 py-2">
      <span className="text-xs text-mu">{t("filter.label")}</span>
      {tt.filters.map((f, i) => (
        <span key={i} className="flex h-7 items-center gap-1.5 rounded-[14px] bg-ac-soft pr-1 pl-2.5 font-mono text-xs text-ac-text">
          {chipLabel(f, t)}
          <button
            type="button"
            aria-label={t("filter.remove")}
            disabled={locked}
            title={locked ? t("edit.locked") : undefined}
            onClick={() => void actions.browse(tab.id, { filters: tt.filters.filter((_, j) => j !== i) })}
            className="flex size-[22px] items-center justify-center rounded-full text-ac-text hover:bg-ac/15"
          >
            ×
          </button>
        </span>
      ))}
      {adding ? (
        <FilterForm
          columns={columns}
          onCancel={() => setAdding(false)}
          onAdd={(f) => {
            setAdding(false);
            void actions.browse(tab.id, { filters: [...tt.filters, f] });
          }}
        />
      ) : (
        <button
          type="button"
          disabled={columns.length === 0 || locked}
          title={locked ? t("edit.locked") : undefined}
          onClick={() => setAdding(true)}
          className="h-7 rounded-[14px] border border-dashed border-bd bg-transparent px-2.5 text-xs text-mu hover:text-tx"
        >
          {t("filter.add")}
        </button>
      )}
      {hidden > 0 && (
        <button
          type="button"
          onClick={onShowHidden}
          title={t("pick.showHiddenTip")}
          className="h-7 rounded-[14px] border border-bd bg-transparent px-2.5 text-xs text-mu hover:text-tx"
        >
          {t("pick.hidden", { n: hidden })}
        </button>
      )}
      <div className="flex-1" />
      {hint && <span className="shrink-0 text-xs text-mu">{t("edit.hint")}</span>}
      {onAddRow && (
        <button type="button" onClick={onAddRow} className={BTN}>
          {t("edit.addRow")}
        </button>
      )}
      <span className="max-w-[460px] truncate font-mono text-xs text-mu" title={where ?? undefined}>
        {where ?? t("filter.none")}
      </span>
      {onFind && (
        <button type="button" onClick={onFind} title={t("find.openTip")} className={BTN}>
          {t("find.open")} <span className="font-mono text-mu">{modKey("F")}</span>
        </button>
      )}
      <button
        type="button"
        disabled={!tt.sql}
        onClick={() => actions.openSqlTab(tab.connId, tt.sql + ";", tt.database)}
        className={BTN}
      >
        {t("filter.openInQuery")}
      </button>
    </div>
  );
}

function sqlLiteral(v: Cell, col: Column) {
  if (v === null) return "NULL";
  if (col.kind === "number" && /^-?\d+(\.\d+)?$/.test(v)) return v;
  if (col.kind === "bool") return v === "t" || v === "true" || v === "1" ? "TRUE" : "FALSE";
  return `'${v.replace(/'/g, "''")}'`;
}

function jsonValue(v: Cell, col: Column): unknown {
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

function RowDetail({
  tab,
  tt,
  resultId,
  columns,
  row,
  st,
}: {
  tab: Tab;
  tt: TableTab;
  resultId: string;
  columns: Column[];
  row: number;
  st: TableStructure | null;
}) {
  const t = useT();
  const [values, setValues] = useState<Cell[] | null>(null);
  useEffect(() => {
    let alive = true;
    setValues(null);
    api.fetchRow(resultId, row).then((v) => alive && setValues(v)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [resultId, row]);

  const pkCols = st?.columns.filter((c) => c.pk).map((c) => c.name) ?? [];
  const idCol = pkCols.length === 1 ? columns.findIndex((c) => c.name === pkCols[0]) : -1;
  const fkOf = (name: string) => st?.references.find((f) => f.fromColumns.length === 1 && f.fromColumns[0] === name);

  const asJson = values
    ? JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, jsonValue(values[i], c)])), null, 2)
    : "";
  const asInsert = values
    ? `INSERT INTO ${qualifiedName(tt.schema, tt.name, engineOf(tab.connId))} (${columns.map((c) => quoteIdent(engineOf(tab.connId), c.name)).join(", ")})\nVALUES (${columns
        .map((c, i) => sqlLiteral(values[i], c))
        .join(", ")});`
    : "";

  return (
    <aside className="flex w-[320px] shrink-0 flex-col border-l border-bd bg-side">
      <div className="flex items-center gap-2 border-b border-bd px-3.5 py-3">
        <b className="font-semibold">{t("detail.title")}</b>
        {idCol >= 0 && values && (
          <span className="truncate font-mono text-mu">
            {columns[idCol].name} = {values[idCol] ?? "NULL"}
          </span>
        )}
        <div className="flex-1" />
        <button
          type="button"
          aria-label={t("detail.close")}
          onClick={() => actions.setDetailRow(tab.id, null)}
          className="flex size-[26px] items-center justify-center rounded-md text-[15px] text-mu hover:bg-sel/60"
        >
          ×
        </button>
      </div>
      <div className="flex flex-1 flex-col gap-2.5 overflow-auto px-3.5 py-2.5 select-text">
        {values &&
          columns.map((c, i) => {
            const v = values[i];
            const def = st?.columns.find((x) => x.name === c.name);
            const fk = fkOf(c.name);
            const typeText = def?.pk
              ? `${def.typeName} · ${t("detail.pk")}`
              : fk
                ? `${def?.typeName ?? c.typeName} · ${t("detail.fkTo", { target: `${fk.toTable}.${fk.toColumns[0]}` })}`
                : (def?.typeName ?? c.typeName);
            let shown = v ?? "NULL";
            if (v !== null && c.kind === "json") {
              try {
                shown = JSON.stringify(JSON.parse(v), null, 2);
              } catch {
                /* 原样显示 */
              }
            }
            return (
              <div key={c.name} className="flex flex-col gap-[3px]">
                <span className="flex gap-1.5 text-[11.5px] text-mu">
                  <span className="font-mono">{c.name}</span>
                  <span>{typeText}</span>
                </span>
                <span
                  className={cn(
                    "font-mono text-[12.5px] break-all whitespace-pre-wrap",
                    v === null ? "text-nul italic" : c.kind === "number" ? "text-nu" : c.kind === "json" ? "text-st" : "text-tx",
                  )}
                >
                  {shown}
                </span>
                {fk && v !== null && (
                  <button
                    type="button"
                    className="self-start text-xs text-kw hover:underline"
                    onClick={() =>
                      actions.openTableTab(tab.connId, tt.database, fk.toSchema, fk.toTable, "data", [
                        { column: fk.toColumns[0], op: "eq", value: v },
                      ])
                    }
                  >
                    {t("detail.openRef", { table: fk.toTable })}
                  </button>
                )}
              </div>
            );
          })}
      </div>
      <div className="flex gap-2 border-t border-bd px-3.5 py-2.5">
        <CopyButton className={cn(BTN, "h-[30px] flex-1 text-[13px]")} text={asJson} label={t("detail.copyJson")} />
        <CopyButton className={cn(BTN, "h-[30px] flex-1 text-[13px]")} text={asInsert} label={t("detail.copyInsert")} />
      </div>
    </aside>
  );
}

function Footer({ tab, tt, rows }: { tab: Tab; tt: TableTab; rows: number | null }) {
  const t = useT();
  const locale = useLocale();
  const [counting, setCounting] = useState(false);
  const busy = tab.run.kind === "running";
  const from = tt.page * tt.pageSize;
  const total = tt.exact ?? tt.estimate;
  const pages = total === null ? null : Math.max(1, Math.ceil(total / tt.pageSize));
  const hasNext = rows !== null && rows >= tt.pageSize;
  const fmt = (n: number) => formatInt(n, locale);
  let text = "";
  if (rows !== null) {
    text = rows === 0 ? t("page.empty") : t("page.range", { from: fmt(from + 1), to: fmt(from + rows) });
    if (tt.exact !== null) text += t("page.exact", { n: fmt(tt.exact) });
    else if (tt.estimate !== null) text += t("page.estimate", { n: fmt(tt.estimate) });
  }
  return (
    <div className="flex h-10 shrink-0 items-center gap-2.5 border-t border-bd bg-side px-4 text-xs text-mu">
      <span>{text}</span>
      {tt.exact === null && (
        <button
          type="button"
          disabled={counting}
          onClick={async () => {
            setCounting(true);
            await actions.countExact(tab.id);
            setCounting(false);
          }}
          className="h-6 rounded-md border border-bd bg-transparent px-2 text-xs text-tx hover:bg-sel/60"
        >
          {counting ? t("tree.loading") : t("page.count")}
        </button>
      )}
      <div className="flex-1" />
      <span>{t("page.size")}</span>
      <select
        aria-label={t("page.sizeLabel")}
        value={tt.pageSize}
        disabled={busy}
        onChange={(e) => void actions.browse(tab.id, { pageSize: Number(e.target.value), page: 0 })}
        className="h-[26px] rounded-md border border-bd bg-surf px-1 text-xs text-tx"
      >
        {PAGE_SIZES.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={t("page.prev")}
        disabled={busy || tt.page === 0}
        onClick={() => void actions.browse(tab.id, { page: tt.page - 1 })}
        className="h-[26px] w-7 rounded-md border border-bd bg-transparent text-tx disabled:text-mu disabled:opacity-50"
      >
        ‹
      </button>
      <span className="font-mono">
        {tt.page + 1}
        {pages !== null ? ` / ${fmt(Math.max(pages, tt.page + 1))}` : ""}
      </span>
      <button
        type="button"
        aria-label={t("page.next")}
        disabled={busy || !hasNext}
        onClick={() => void actions.browse(tab.id, { page: tt.page + 1 })}
        className="h-[26px] w-7 rounded-md border border-bd bg-transparent text-tx disabled:text-mu disabled:opacity-50"
      >
        ›
      </button>
    </div>
  );
}

/** 某行当前的值（已有行叠加未提交的修改；新增行直接取） */
async function rowValues(p: Pending, rowCount: number, row: number): Promise<Cell[]> {
  if (row >= rowCount) return p.added[row - rowCount];
  const orig = await api.fetchRow(p.resultId, row);
  const edits = p.cells[row] ?? {};
  return orig.map((v, i) => (i in edits ? edits[i] : v));
}

interface PickBarProps {
  title: string;
  sub: string;
  actions: { label: string; act: () => void; danger?: boolean }[];
  onClose: () => void;
  closeLabel: string;
}

/** 选中整行 / 整列后，表格底部浮出的操作栏 */
function PickBar({ title, sub, actions: acts, onClose, closeLabel }: PickBarProps) {
  return (
    <div
      role="toolbar"
      aria-label={title}
      className="absolute bottom-3.5 left-1/2 z-[15] flex -translate-x-1/2 items-center gap-1.5 rounded-xl border border-bd bg-menu py-1.5 pr-1.5 pl-3.5 whitespace-nowrap shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]"
    >
      <b className="font-semibold">{title}</b>
      {sub && <span className="mr-1.5 font-mono text-xs text-mu">{sub}</span>}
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

/** block：右键时选中的格子（多于一格时菜单里的操作对整块生效） */
type MenuAt = { row: number; col: number; x: number; y: number; value: Cell | undefined; block: CellBlock };

/** 需要确认时才去生成语句预览，不需要时不多跑一趟后端 */
async function previewIfNeeded(conn: Parameters<typeof needsWriteConfirm>[0], fn: () => Promise<string>) {
  return needsWriteConfirm(conn) ? fn().catch(() => "") : "";
}

export function DataView({ tab, tt, st }: { tab: Tab; tt: TableTab; st: TableStructure | null }) {
  const t = useT();
  const locale = useLocale();
  const run = tab.run;
  const readOnly = useStore((s) => !!s.conns.find((c) => c.id === tab.connId)?.readOnly);
  const info = editInfo(readOnly, st);
  const resultId = run.kind === "done" ? run.summary.resultId : "";
  const pending = usePending(tab.id, resultId);
  const dirty = isDirty(pending);
  const [toast, say] = useToast();
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [reveal, setReveal] = useState<{ row: number; seq: number } | undefined>();
  const [editAt, setEditAt] = useState<{ row: number; col: number; seq: number } | undefined>();
  const [pasteSeq, setPasteSeq] = useState(0);
  const [showSql, setShowSql] = useState(true);
  const [stmts, setStmts] = useState<EditStatement[] | null>(null);
  const [previewError, setPreviewError] = useState<AppError | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // 点行号、列名选中的整行 / 整列；换一页、换结果时清掉
  const [pick, setPick] = useState<GridPick>({ rows: [], cols: [] });
  const [hiddenCols, setHiddenCols] = useState<number[]>([]);

  const columnNames = st?.columns.map((c) => c.name) ?? (run.kind === "done" ? run.summary.columns.map((c) => c.name) : []);
  const columns = run.kind === "done" ? run.summary.columns : [];
  const rowCount = run.kind === "done" ? run.summary.rows : 0;
  const keyCols = info.editable ? info.key.map((k) => columns.findIndex((c) => c.name === k)).filter((i) => i >= 0) : [];
  // ---- 查找（⌘F）：只在已加载的这一页里找，含未提交的修改和新增行 ----
  const [findOpen, setFindOpen] = useState(false);
  const [fo, setFo] = useState<FindOpts>({ q: "", cs: false, whole: false, rx: false, col: null });
  const [onlyHit, setOnlyHit] = useState(false);
  const [mi, setMi] = useState(0);
  const [findSeq, setFindSeq] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  // 表格里显示的值是截断过的，查找要用完整的值，打开查找时一次取完这一页
  const [full, setFull] = useState<{ id: string; rows: Cell[][] } | null>(null);
  const ready = !!resultId && full?.id === resultId;
  useEffect(() => {
    if (!findOpen || !resultId || ready) return;
    let live = true;
    api.fetchRows(resultId, 0, rowCount, 100_000).then(
      (rows) => {
        if (!live) return;
        setFull({ id: resultId, rows });
        setFindSeq((n) => n + 1);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [findOpen, resultId, ready, rowCount]);
  const { re, error: rxError } = useMemo(() => compile(fo), [fo]);
  const added = pending.added.length;
  const hits = useMemo(() => {
    if (!findOpen || !re || !ready) return [];
    const value = (r: number, c: number): Cell | undefined => {
      if (r >= rowCount) return pending.added[r - rowCount]?.[c];
      const e = pending.cells[r];
      return e && c in e ? e[c] : full!.rows[r]?.[c];
    };
    return findAll(re, rowCount + added, columns.length, fo.col, value);
    // pending.rev 变化即内容变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, re, ready, full, pending.rev, rowCount, added, columns.length, fo.col]);
  const cur = hits.length ? hits[Math.min(mi, hits.length - 1)] : null;
  const findActive = findOpen && run.kind === "done";
  const gridFind: GridFind | null = findActive && re ? { re, col: fo.col, current: cur, seq: findSeq } : null;
  // 只看匹配行：有匹配的行，加上新增的行（正在填的行不该突然消失）
  const shownRows = useMemo(() => {
    if (!findActive || !onlyHit || !re || !ready) return null;
    const set = new Set(hits.map((h) => h.row));
    for (let i = 0; i < added; i++) set.add(rowCount + i);
    return [...set].sort((a, b) => a - b);
  }, [findActive, onlyHit, re, ready, hits, added, rowCount]);
  const step = (d: number) => {
    if (!hits.length) return;
    setMi((m) => (Math.min(m, hits.length - 1) + d + hits.length) % hits.length);
    setFindSeq((n) => n + 1);
  };
  const openFind = () => {
    setFindOpen(true);
    setFindSeq((n) => n + 1);
    requestAnimationFrame(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  };
  const closeFind = () => {
    setFindOpen(false);
    root.current?.querySelector<HTMLElement>("[role=grid]")?.focus();
  };
  const loadedText = formatInt(rowCount + added, locale);
  const findState = rxError ? "error" : fo.q && ready && !hits.length ? "none" : "ok";
  const findHint = rxError
    ? t("find.badRegex")
    : fo.q && !ready
      ? t("find.loading")
      : findState === "none"
        ? t("find.none", { n: loadedText })
        : t("find.scopeHint", { n: loadedText });
  const findCount = rxError || !fo.q ? "" : !ready ? "…" : hits.length ? `${Math.min(mi, hits.length - 1) + 1} / ${hits.length}` : "0 / 0";
  const serverBlocked = fo.rx ? t("find.serverNoRegex") : dirty ? t("edit.locked") : !fo.q.trim() ? t("find.serverTip") : null;
  const searchServer = () => {
    if (serverBlocked) return;
    const f: Filter =
      fo.col !== null && columns[fo.col]
        ? { column: columns[fo.col].name, op: "contains", value: fo.q }
        : { column: "", op: "anycontains", value: fo.q, columns: columns.map((c) => c.name) };
    setFindOpen(false);
    void actions.browse(tab.id, { filters: [...tt.filters, f] });
  };
  // ⌘F 打开查找，⌘G / ⇧⌘G 下一个 / 上一个（Windows / Linux 上是 Ctrl）
  const keys = useRef({ openFind, step, findActive });
  keys.current = { openFind, step, findActive };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "f" && !e.shiftKey) {
        e.preventDefault();
        keys.current.openFind();
      } else if (k === "g" && keys.current.findActive) {
        e.preventDefault();
        keys.current.step(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const up = (fn: (p: Pending) => Omit<Pending, "rev" | "resultId">) => {
    setFailure(null);
    updatePending(tab.id, resultId, fn);
  };

  const onSort = (column: string) => {
    if (dirty) return say(t("edit.locked"));
    // 同一列：升序 → 降序 → 取消
    if (tt.sortColumn !== column) void actions.browse(tab.id, { sortColumn: column, sortDesc: false, page: 0 });
    else if (!tt.sortDesc) void actions.browse(tab.id, { sortDesc: true, page: 0 });
    else void actions.browse(tab.id, { sortColumn: null, sortDesc: false, page: 0 });
  };

  // ---- 修改 ----
  const isDeleted = (row: number) => row < rowCount && !!pending.deleted[row];
  // 隐藏的列看不见：所有写入口（编辑、粘贴、填值、⌘0 设为 NULL）都不改它
  const canEdit = (row: number, col: number) =>
    info.editable && !isDeleted(row) && !hiddenCols.includes(col) && (row >= rowCount || !keyCols.includes(col));
  /** 设一格的值；已有行改回原值时去掉这条修改 */
  const setCell = (row: number, col: number, v: Cell, original?: Cell) => {
    up((p) => {
      if (row >= rowCount) {
        const added = p.added.map((r, i) => (i === row - rowCount ? r.map((x, j) => (j === col ? v : x)) : r));
        return { ...p, added };
      }
      const rowEdits = { ...(p.cells[row] ?? {}) };
      if (original !== undefined && v === original) delete rowEdits[col];
      else rowEdits[col] = v;
      const cells = { ...p.cells, [row]: rowEdits };
      if (!Object.keys(rowEdits).length) delete cells[row];
      return { ...p, cells };
    });
  };
  /**
   * 一次改多格（选中多格后输入、粘贴、设为 NULL 等）：改不了的格（主键、待删除的行）跳过；
   * 改回原值的格去掉修改。全部在一次更新里完成。
   */
  const setMany = async (entries: { row: number; col: number; value: Cell }[]) => {
    const ok = entries.filter((e) => canEdit(e.row, e.col));
    const skipped = entries.length - ok.length;
    if (!ok.length) {
      if (skipped) say(t("edit.fillNone"));
      return;
    }
    // 已有行的原值（表格里的是截断过的，要比较完整值）
    const existing = ok.filter((e) => e.row < rowCount).map((e) => e.row);
    const first = existing.length ? Math.min(...existing) : 0;
    const orig = existing.length
      ? await api.fetchRows(resultId, first, Math.max(...existing) - first + 1, 100_000).catch(() => null)
      : [];
    up((p) => {
      const cells = { ...p.cells };
      const added = p.added.map((r) => r.slice());
      for (const { row, col, value } of ok) {
        if (row >= rowCount) {
          const r = added[row - rowCount];
          if (r) r[col] = value;
          continue;
        }
        const rowEdits = { ...(cells[row] ?? {}) };
        const o = orig?.[row - first]?.[col];
        if (orig && o !== undefined && value === o) delete rowEdits[col];
        else rowEdits[col] = value;
        if (Object.keys(rowEdits).length) cells[row] = rowEdits;
        else delete cells[row];
      }
      return { ...p, cells, added };
    });
    if (skipped) say(t("edit.filledSkipped", { n: ok.length, m: skipped }));
    else if (ok.length > 1) say(t("edit.filled", { n: ok.length }));
  };
  const cellsOf = (b: CellBlock) => b.rows.flatMap((row) => b.cols.map((col) => ({ row, col })));
  /** 撤销一块格子里的修改 */
  const undoBlock = (b: CellBlock) =>
    up((p) => {
      const cells = { ...p.cells };
      for (const row of b.rows) {
        if (!cells[row]) continue;
        const rowEdits = { ...cells[row] };
        for (const col of b.cols) delete rowEdits[col];
        if (Object.keys(rowEdits).length) cells[row] = rowEdits;
        else delete cells[row];
      }
      return { ...p, cells };
    });
  /** 删除 / 撤销删除这些行：有没删的就全部标删除，全都删了就全部撤销；新增行直接移除 */
  const toggleDeleteRows = (rows: number[]) => {
    if (!info.editable) return;
    if (rows.length === 1) return toggleDelete(rows[0]);
    up((p) => {
      const old = rows.filter((r) => r < rowCount);
      const allDeleted = old.every((r) => p.deleted[r]);
      const deleted = { ...p.deleted };
      for (const r of old) {
        if (allDeleted) delete deleted[r];
        else deleted[r] = true;
      }
      const drop = new Set(rows.filter((r) => r >= rowCount).map((r) => r - rowCount));
      return { ...p, deleted, added: p.added.filter((_, i) => !drop.has(i)) };
    });
  };
  /** 一块格子的文字（制表符分列、换行分行），带上未提交的修改 */
  const copyBlock = async (b: CellBlock) => {
    const lines: string[] = [];
    for (const row of b.rows) {
      const vals = await rowValues(pending, rowCount, row);
      lines.push(
        b.cols
          .map((c) => {
            const v = vals[c];
            return v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : (v ?? "").replace(/\r?\n/g, " ").replace(/\t/g, " ");
          })
          .join("\t"),
      );
    }
    await api.clipboardWrite(lines.join("\n"));
    say(t("edit.copiedCells", { n: blockSize(b) }));
  };

  const undoCell = (row: number, col: number) =>
    up((p) => {
      const rowEdits = { ...(p.cells[row] ?? {}) };
      delete rowEdits[col];
      const cells = { ...p.cells, [row]: rowEdits };
      if (!Object.keys(rowEdits).length) delete cells[row];
      return { ...p, cells };
    });
  const toggleDelete = (row: number) => {
    if (!info.editable) return;
    up((p) => {
      if (row >= rowCount) return { ...p, added: p.added.filter((_, i) => i !== row - rowCount) };
      const deleted = { ...p.deleted };
      if (deleted[row]) delete deleted[row];
      else deleted[row] = true;
      return { ...p, deleted };
    });
  };
  const addRow = useCallback(
    (values?: Cell[]) => {
      if (!st || !resultId) return;
      const row = values ?? newRowValues(columns, st.columns);
      updatePending(tab.id, resultId, (p) => ({ ...p, added: [...p.added, row] }));
      setReveal((r) => ({ row: rowCount + pending.added.length, seq: (r?.seq ?? 0) + 1 }));
    },
    [st, resultId, columns, tab.id, rowCount, pending.added.length],
  );
  const duplicate = async (row: number) => {
    if (!info.editable || isDeleted(row)) return;
    const vals = await rowValues(pending, rowCount, row);
    const defaults = st ? newRowValues(columns, st.columns) : [];
    // 键列有默认值（自增）时用默认值，避免主键冲突
    addRow(vals.map((v, i) => (keyCols.includes(i) && defaults[i] === DEFAULT_VALUE ? DEFAULT_VALUE : v)));
  };

  const discard = () => {
    clearPending(tab.id);
    setFailure(null);
  };

  const submit = async () => {
    if (!st || !info.editable || submitting || !dirty) return;
    setSubmitting(true);
    setFailure(null);
    try {
      const edit = await buildEdit(pending, columns, st, info.key);
      const conn = getState().conns.find((c) => c.id === tab.connId);
      const preview = async () => (await api.editPreview(tab.connId, tt.database, edit)).map((x) => x.sql).join("\n");
      // 生产 / 预发布：先给用户看要执行的语句
      if (conn && !(await guardWrite(conn, t("confirm.saveEdits", { summary: summaryText(pending, t) }), await previewIfNeeded(conn, preview)))) return;
      const r = await api.editApply(tab.connId, tt.database, edit);
      if (r.status === "ok") {
        const summary = summaryText(pending, t);
        clearPending(tab.id);
        say(t("edit.applied", { summary }));
        void actions.browse(tab.id);
      } else {
        setFailure({ index: r.index, error: r.error });
        setShowSql(true);
      }
    } catch (e) {
      setFailure({ index: -1, error: toAppError(e) });
      setShowSql(true);
    } finally {
      setSubmitting(false);
    }
  };

  // ⌘S 提交
  const submitRef = useCallback(() => void submit(), [submit]);
  useEffect(() => {
    if (!dirty) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        submitRef();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dirty, submitRef]);

  // 预览：和提交时用同一份语句，由后端生成
  useEffect(() => {
    setStmts(null);
    setPreviewError(null);
    if (!dirty || !showSql || !st || !info.editable) return;
    let live = true;
    buildEdit(pending, columns, st, info.key)
      .then((e) => api.editPreview(tab.connId, tt.database, e))
      .then(
        (s) => live && setStmts(s),
        (e) => live && setPreviewError(toAppError(e)),
      );
    return () => {
      live = false;
    };
    // pending.rev 变化即内容变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.rev, showSql, dirty, st, info.editable]);

  const gridEdit: GridEdit | undefined =
    info.editable && run.kind === "done"
      ? {
          rev: pending.rev,
          added: pending.added,
          value: (row, col) => {
            const r = pending.cells[row];
            return r && col in r ? r[col] : undefined;
          },
          deleted: isDeleted,
          canEdit,
          full: (row, col) => api.fetchRow(resultId, row).then((r) => r[col] ?? null),
          commit: (row, col, text, original) => void (canEdit(row, col) && setCell(row, col, text, original)),
          setMany: (entries) => void setMany(entries),
          toggleDelete,
          keyCols,
          labels: {
            empty: t("edit.empty"),
            unfilled: t("edit.unfilled"),
            newRow: t("edit.newRow"),
            deleteRow: t("edit.deleteRow"),
            undoDelete: t("edit.undoDelete"),
            fill: (n) => t("edit.fillHint", { n }),
          },
          onKey: (e, row, col, block) => {
            const mod = e.metaKey || e.ctrlKey;
            if (!mod) return false;
            // 选中了多格：⌘0、⌘Z、⌘⌫ 对整块生效
            if (blockSize(block) > 1) {
              if (e.key === "0") return void setMany(cellsOf(block).map((c) => ({ ...c, value: null }))), true;
              if (e.key.toLowerCase() === "z" && !e.shiftKey) return undoBlock(block), true;
              if (e.key === "Backspace") return toggleDeleteRows(block.rows), true;
            }
            if (e.key === "0" && canEdit(row, col)) return setCell(row, col, null), true;
            if (e.key.toLowerCase() === "z" && !e.shiftKey && row < rowCount && pending.cells[row] && col in pending.cells[row])
              return undoCell(row, col), true;
            if (e.key.toLowerCase() === "d") return void duplicate(row), true;
            if (e.key === "Backspace") return toggleDelete(row), true;
            return false;
          },
          reveal,
          editAt,
          pasteSeq,
        }
      : undefined;

  // ---- 右键菜单 ----
  const menuItems = (m: MenuAt): MenuItem[] => {
    if (blockSize(m.block) > 1) return blockMenuItems(m);
    const col = columns[m.col];
    const isNew = m.row >= rowCount;
    const del = isDeleted(m.row);
    const editableCell = canEdit(m.row, m.col);
    const def = st?.columns.find((c) => c.name === col.name);
    const hasEdit = !isNew && !!pending.cells[m.row] && m.col in pending.cells[m.row];
    const shown = shownValue(m.value, col.kind === "number");
    const filterBy = (exclude: boolean) => {
      const v = m.value ?? null;
      const f: Filter =
        v === null ? { column: col.name, op: exclude ? "notnull" : "isnull", value: "" } : { column: col.name, op: exclude ? "ne" : "eq", value: v };
      void actions.browse(tab.id, { filters: [...tt.filters, f], page: 0 });
    };
    const copyRow = async (asJson: boolean) => {
      const vals = await rowValues(pending, rowCount, m.row);
      const engine = engineOf(tab.connId);
      const text = asJson
        ? JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, vals[i] === DEFAULT_VALUE ? null : jsonValue(vals[i], c)])), null, 2)
        : `INSERT INTO ${qualifiedName(tt.schema, tt.name, engine)} (${columns.map((c) => quoteIdent(engine, c.name)).join(", ")})\nVALUES (${columns
            .map((c, i) => (vals[i] === DEFAULT_VALUE ? "DEFAULT" : sqlLiteral(vals[i], c)))
            .join(", ")});`;
      await api.clipboardWrite(text);
      say(asJson ? t("edit.copiedJson") : t("edit.copiedInsert"));
    };
    return [
      {
        label: t("edit.menu.edit"),
        keys: "Enter",
        disabled: !editableCell,
        act: () => setEditAt((a) => ({ row: m.row, col: m.col, seq: (a?.seq ?? 0) + 1 })),
      },
      { label: t("edit.menu.null"), keys: "⌘0", disabled: !editableCell || !!def?.notNull, act: () => setCell(m.row, m.col, null) },
      { label: t("edit.menu.default"), disabled: !editableCell, act: () => setCell(m.row, m.col, DEFAULT_VALUE) },
      { label: t("edit.menu.empty"), disabled: !editableCell, act: () => setCell(m.row, m.col, "") },
      { label: t("edit.menu.undo"), keys: "⌘Z", disabled: !hasEdit, act: () => undoCell(m.row, m.col) },
      { sep: true },
      {
        label: t("edit.menu.copy"),
        keys: "⌘C",
        disabled: m.value === undefined,
        act: async () => {
          // 表格里的长文本是截断过的，复制完整值
          const v = (await rowValues(pending, rowCount, m.row))[m.col];
          await api.clipboardWrite(v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : (v ?? ""));
          say(t("edit.copied", { v: shown }));
        },
      },
      { label: t("edit.menu.copyInsert"), act: () => void copyRow(false) },
      { label: t("edit.menu.copyJson"), act: () => void copyRow(true) },
      { sep: true },
      { label: t("edit.menu.only", { col: col.name }), disabled: dirty || isNew, act: () => filterBy(false) },
      { label: t("edit.menu.exclude"), disabled: dirty || isNew, act: () => filterBy(true) },
      ...(info.editable
        ? ([
            { sep: true },
            { label: t("edit.menu.dup"), keys: "⌘D", disabled: del, act: () => void duplicate(m.row) },
            { label: del ? t("edit.menu.undoDelete") : t("edit.menu.delete"), keys: "⌘⌫", danger: !del, act: () => toggleDelete(m.row) },
          ] as MenuItem[])
        : []),
    ];
  };
  /** 选中多格时的右键菜单：对整块生效 */
  const blockMenuItems = (m: MenuAt): MenuItem[] => {
    const b = m.block;
    const cells = cellsOf(b);
    const editable = cells.filter((c) => canEdit(c.row, c.col)).length;
    const fill = (value: Cell) => void setMany(cells.map((c) => ({ ...c, value })));
    const hasEdit = cells.some((c) => c.row < rowCount && pending.cells[c.row] && c.col in pending.cells[c.row]);
    const anyNotNull = b.cols.some((c) => !!st?.columns.find((x) => x.name === columns[c]?.name)?.notNull);
    const del = b.rows.every((r) => isDeleted(r));
    return [
      {
        label: t("edit.menu.fillMany", { n: editable }),
        keys: "Enter",
        disabled: !editable,
        act: () => setEditAt((a) => ({ row: m.row, col: m.col, seq: (a?.seq ?? 0) + 1 })),
      },
      { label: t("edit.menu.null"), keys: "⌘0", disabled: !editable || anyNotNull, act: () => fill(null) },
      { label: t("edit.menu.default"), disabled: !editable, act: () => fill(DEFAULT_VALUE) },
      { label: t("edit.menu.empty"), disabled: !editable, act: () => fill("") },
      { label: t("edit.menu.undoMany"), keys: "⌘Z", disabled: !hasEdit, act: () => undoBlock(b) },
      { sep: true },
      { label: t("edit.menu.copyCells"), keys: "⌘C", act: () => void copyBlock(b) },
      { label: t("edit.menu.paste"), keys: "⌘V", disabled: !info.editable, act: () => setPasteSeq((n) => n + 1) },
      ...(info.editable
        ? ([
            { sep: true },
            {
              label: del ? t("edit.menu.undoDeleteRows", { n: b.rows.length }) : t("edit.menu.deleteRows", { n: b.rows.length }),
              keys: "⌘⌫",
              danger: !del,
              act: () => toggleDeleteRows(b.rows),
            },
          ] as MenuItem[])
        : []),
    ];
  };
  const menuTitle = (m: MenuAt) => {
    if (blockSize(m.block) > 1) return t("edit.menu.titleMany", { n: blockSize(m.block), rows: m.block.rows.length, cols: m.block.cols.length });
    const col = columns[m.col];
    const rowLabel = m.row >= rowCount ? t("edit.newRowN", { n: m.row - rowCount + 1 }) : t("edit.rowN", { n: tt.page * tt.pageSize + m.row + 1 });
    return t("edit.menu.title", { col: col.name, row: rowLabel, value: shownValue(m.value, col.kind === "number") });
  };

  // ---- 选中整行 / 整列后的操作栏 ----
  const colKey = columns.map((c) => c.name).join("\u0000");
  useEffect(() => setPick({ rows: [], cols: [] }), [resultId]);
  useEffect(() => setHiddenCols([]), [colKey]);
  /** 这些行当前的值（完整值，叠加未提交的修改；新增行直接取） */
  const valuesOf = async (rows: number[]): Promise<Cell[][]> => {
    const old = rows.filter((r) => r < rowCount);
    const first = old.length ? Math.min(...old) : 0;
    const got = old.length ? await api.fetchRows(resultId, first, Math.max(...old) - first + 1, 100_000) : [];
    return rows.map((r) => {
      if (r >= rowCount) return pending.added[r - rowCount] ?? [];
      const e = pending.cells[r] ?? {};
      return (got[r - first] ?? []).map((v, i) => (i in e ? e[i] : v));
    });
  };
  const keyIdx = keyCols.length === 1 ? keyCols[0] : -1;
  const [pickSub, setPickSub] = useState("");
  const pickRowsKey = pick.rows.join(",");
  useEffect(() => {
    setPickSub("");
    if (!pick.rows.length) return;
    const ends = [pick.rows[0], pick.rows[pick.rows.length - 1]];
    const label = (r: number, v: Cell[] | undefined) =>
      r >= rowCount ? t("edit.newRowN", { n: r - rowCount + 1 }) : keyIdx >= 0 ? (v?.[keyIdx] ?? "NULL") : String(tt.page * tt.pageSize + r + 1);
    let live = true;
    void valuesOf(ends).then((vals) => {
      if (!live) return;
      const a = label(ends[0], vals[0]);
      const b = label(ends[1], vals[1]);
      const name = keyIdx >= 0 ? columns[keyIdx].name : t("pick.rowNo");
      setPickSub(`${name} ${a === b ? a : `${a}–${b}`}`);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickRowsKey, pending.rev]);
  const [colStats, setColStats] = useState<{ n: number; uniq: number; nulls: number } | null>(null);
  useEffect(() => {
    setColStats(null);
    if (pick.cols.length !== 1 || !resultId) return;
    const c = pick.cols[0];
    let live = true;
    const rows: number[] = [];
    for (let r = 0; r < rowCount + pending.added.length; r++) if (!pending.deleted[r]) rows.push(r);
    void valuesOf(rows).then((vals) => {
      if (!live) return;
      const vs = vals.map((v) => v[c]);
      setColStats({ n: vs.length, uniq: new Set(vs.map((v) => (v === null ? "\u0000null" : v))).size, nulls: vs.filter((v) => v === null).length });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick.cols.join(","), resultId, pending.rev]);
  const engine = engineOf(tab.connId);
  const clearPick = () => setPick({ rows: [], cols: [] });
  const insertOf = (vals: Cell[]) =>
    `INSERT INTO ${qualifiedName(tt.schema, tt.name, engine)} (${columns.map((c) => quoteIdent(engine, c.name)).join(", ")})\nVALUES (${columns
      .map((c, i) => (vals[i] === DEFAULT_VALUE ? "DEFAULT" : sqlLiteral(vals[i], c)))
      .join(", ")});`;
  const csvCell = (v: Cell) => {
    if (v === null) return "";
    const x = v === DEFAULT_VALUE ? "DEFAULT" : v;
    // 和导出 CSV 一样防公式注入（OWASP CSV Injection）：像公式的值放进引号，前面加制表符，表格软件当文本
    const formula = /^\s*[=+\-@＝＋－＠]/.test(x) && !/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(x);
    if (formula) return `"\t${x.replace(/"/g, '""')}"`;
    return /[",\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
  };
  const copyRows = async (kind: "insert" | "json" | "csv") => {
    const vals = await valuesOf(pick.rows);
    const text =
      kind === "insert"
        ? vals.map(insertOf).join("\n")
        : kind === "json"
          ? JSON.stringify(
              vals.map((v) => Object.fromEntries(columns.map((c, i) => [c.name, v[i] === DEFAULT_VALUE ? null : jsonValue(v[i], c)]))),
              null,
              2,
            )
          : [columns.map((c) => csvCell(c.name)).join(","), ...vals.map((v) => v.map(csvCell).join(","))].join("\n");
    await api.clipboardWrite(text);
    say(t(`pick.copied.${kind}`, { n: vals.length }));
  };
  const copyColumn = async (asIn: boolean) => {
    const cs = pick.cols;
    if (!cs.length) return;
    const rows: number[] = [];
    for (let r = 0; r < rowCount + pending.added.length; r++) if (!pending.deleted[r]) rows.push(r);
    const all = await valuesOf(rows);
    if (cs.length > 1) {
      // 多列：制表符分列，第一行是列名，可以直接贴进表格软件
      const show = (v: Cell) => (v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : v.replace(/\r?\n/g, " ").replace(/\t/g, " "));
      const text = [cs.map((c) => columns[c].name).join("\t"), ...all.map((v) => cs.map((c) => show(v[c])).join("\t"))].join("\n");
      await api.clipboardWrite(text);
      say(t("pick.copied.cols", { n: cs.length, rows: all.length }));
      return;
    }
    const c = cs[0];
    const vs = all.map((v) => v[c]).filter((v) => v !== DEFAULT_VALUE);
    const col = columns[c];
    const text = asIn
      ? `${quoteIdent(engine, col.name)} IN (${[...new Set(vs.filter((v) => v !== null))].map((v) => sqlLiteral(v, col)).join(", ")})`
      : vs.map((v) => (v === null ? "NULL" : v)).join("\n");
    await api.clipboardWrite(text);
    say(asIn ? t("pick.copied.in", { col: col.name }) : t("pick.copied.col", { n: vs.length }));
  };
  const colEditable = pick.cols.length > 0 && info.editable && pick.cols.every((c) => !keyCols.includes(c));
  const liveCount = rowCount + pending.added.length - Object.keys(pending.deleted).length;
  const pickBar: PickBarProps =
    pick.rows.length > 0
      ? {
          title: t("pick.rows", { n: pick.rows.length }),
          sub: pickSub,
          actions: [
            { label: t("pick.copyInsert"), act: () => void copyRows("insert") },
            { label: t("pick.copyJson"), act: () => void copyRows("json") },
            { label: t("pick.copyCsv"), act: () => void copyRows("csv") },
            ...(info.editable
              ? [
                  {
                    label: t("pick.delete", { n: pick.rows.length }),
                    danger: true,
                    act: () => {
                      toggleDeleteRows(pick.rows.filter((r) => !isDeleted(r)));
                      clearPick();
                    },
                  },
                ]
              : []),
          ],
          onClose: clearPick,
          closeLabel: t("pick.clear"),
        }
      : {
          title: pick.cols.length === 1 ? t("pick.col", { col: columns[pick.cols[0]]?.name ?? "" }) : t("pick.cols", { n: pick.cols.length }),
          sub:
            pick.cols.length === 1
              ? colStats
                ? t("pick.colStats", { n: colStats.n, uniq: colStats.uniq, nulls: colStats.nulls })
                : ""
              : t("pick.colsSub", { names: pick.cols.map((c) => columns[c]?.name).join(", "), n: liveCount }),
          actions: [
            { label: pick.cols.length === 1 ? t("pick.copyCol") : t("pick.copyCols"), act: () => void copyColumn(false) },
            ...(pick.cols.length === 1 ? [{ label: t("pick.copyIn"), act: () => void copyColumn(true) }] : []),
            ...(colEditable
              ? [{ label: pick.cols.length === 1 ? t("pick.setAll") : t("pick.setAllMany"), act: () => setEditAt((a) => ({ row: 0, col: pick.cols[0], seq: (a?.seq ?? 0) + 1 })) }]
              : []),
            {
              label: pick.cols.length === 1 ? t("pick.hide") : t("pick.hideMany"),
              act: () => {
                setHiddenCols((h) => [...h, ...pick.cols]);
                clearPick();
              },
            },
          ],
          onClose: clearPick,
          closeLabel: t("pick.clear"),
        };

  let body: React.ReactNode;
  if (run.kind === "done") {
    body = (
      <CanvasGrid
        resultId={run.summary.resultId}
        columns={run.summary.columns}
        rowCount={run.summary.rows}
        sort={tt.sortColumn ? { column: tt.sortColumn, desc: tt.sortDesc } : null}
        onSort={onSort}
        onSelectRow={(r) => actions.setDetailRow(tab.id, r)}
        onSelectRows={(r) => setSelectedRows(tab.id, run.summary.resultId, r)}
        onCellMenu={(row, col, x, y, value, block) => setMenu({ row, col, x, y, value, block })}
        edit={gridEdit}
        rows={shownRows}
        find={gridFind}
        pick={pick}
        onPick={setPick}
        hidden={hiddenCols}
        rowBase={tt.page * tt.pageSize}
      />
    );
  } else if (run.kind === "error") {
    body = (
      <div className="overflow-auto px-[18px] py-4">
        <ErrorCard error={run.error} sql={run.sql} offset={0} elapsedMs={run.elapsedMs} t={t} />
      </div>
    );
  } else if (run.kind === "running") {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-mu">
        <span>{run.rows ? t("result.streaming", { n: run.rows }) : t("result.running")}</span>
        <button
          type="button"
          onClick={() => void actions.cancel(tab.id)}
          className="h-[30px] rounded-lg border border-prod bg-transparent px-3.5 text-prod"
        >
          {t("toolbar.cancel")}
        </button>
      </div>
    );
  } else if (run.kind === "cancelled") {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-mu">
        <div className="text-[15px] font-semibold text-tx">{t("result.cancelled")}</div>
        <button type="button" onClick={() => void actions.browse(tab.id)} className={BTN}>
          {t("result.rerun")}
        </button>
      </div>
    );
  }

  return (
    <div ref={root} className="relative flex min-h-0 flex-1 flex-col">
      <FilterBar
        tab={tab}
        tt={tt}
        columns={columnNames}
        locked={dirty}
        hint={run.kind === "done"}
        onAddRow={info.editable && run.kind === "done" ? () => addRow() : undefined}
        onFind={run.kind === "done" ? openFind : undefined}
        hidden={hiddenCols.length}
        onShowHidden={() => setHiddenCols([])}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {findActive && (
            <FindBar
              inputRef={findInput}
              opts={fo}
              onOpts={(patch) => {
                setFo((o) => ({ ...o, ...patch }));
                setMi(0);
                setFindSeq((n) => n + 1);
              }}
              onlyHit={onlyHit}
              onOnlyHit={setOnlyHit}
              columns={columns.map((c) => c.name)}
              count={findCount}
              state={findState}
              hint={findHint}
              onPrev={() => step(-1)}
              onNext={() => step(1)}
              onClose={closeFind}
              onServer={searchServer}
              serverBlocked={serverBlocked}
            />
          )}
          <div className="relative flex min-h-0 flex-1 flex-col">
            {body}
            {run.kind === "done" && (pick.rows.length > 0 || pick.cols.length > 0) && <PickBar {...pickBar} />}
          </div>
        </div>
        {run.kind === "done" && tt.detailRow !== null && tt.detailRow < run.summary.rows && (
          <RowDetail
            tab={tab}
            tt={tt}
            resultId={run.summary.resultId}
            columns={run.summary.columns}
            row={tt.detailRow}
            st={st}
          />
        )}
      </div>
      {dirty && showSql && <SqlPreview stmts={stmts} failure={failure} error={previewError} />}
      {dirty ? (
        <EditBar
          pending={pending}
          showSql={showSql}
          submitting={submitting}
          onToggleSql={() => setShowSql((v) => !v)}
          onDiscard={discard}
          onSubmit={() => void submit()}
        />
      ) : (
        <Footer tab={tab} tt={tt} rows={run.kind === "done" ? run.summary.rows : null} />
      )}
      <Toast msg={toast} />
      {menu && run.kind === "done" && menu.col < columns.length && (
        <CellMenu x={menu.x} y={menu.y} title={menuTitle(menu)} items={menuItems(menu)} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}
