import { useEffect, useState } from "react";
import { CanvasGrid, type GridPick } from "@/grid/CanvasGrid";
import { useT, type T } from "@/i18n";
import { api } from "@/lib/api";
import { errorText } from "@/lib/errors";
import type { AppError, Cell, QuerySummary } from "@/lib/types";
import { actions, engineOf, useStore, type BatchItem, type BatchState, type ConnState, type RunState, type Tab } from "@/store";
import { guessTable, selectedRows, setSelectedRows } from "@/features/export/model";
import { Toast, useToast } from "@/features/table/EditParts";
import { HiddenPill, PickBar, colStats, colText, colsTsv, insertSql, rowsCsv, rowsJson, type PickBarProps } from "@/features/table/pick";

/** PostgreSQL 的 position 按字符（码点）计数，转成 JS 字符串的 UTF-16 下标 */
export function errorLocation(sql: string, position: number) {
  const before = Array.from(sql).slice(0, Math.max(0, position - 1)).join("");
  const from = before.length;
  const tok = /^[\p{L}\p{N}_.$"]+/u.exec(sql.slice(from));
  const to = from + (tok ? tok[0].length : 1);
  const lines = before.split("\n");
  return { from, to, line: lines.length, col: lines[lines.length - 1].length + 1 };
}

function useElapsed(startedAt: number | null) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (startedAt === null) return;
    const iv = setInterval(() => tick((x) => x + 1), 100);
    return () => clearInterval(iv);
  }, [startedAt]);
  return startedAt === null ? 0 : (performance.now() - startedAt) / 1000;
}

export function LockIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

/** 结果来自哪个连接、哪个库；和标签现在选的位置不一样时醒目地标出来，免得把预发布的结果当成生产的 */
function RanOn({ tab, t }: { tab: Tab; t: T }) {
  const r = tab.ranOn;
  const name = useStore((s) => s.conns.find((c) => c.id === r?.connId)?.name);
  if (!r || tab.table || !name) return null;
  const where = [r.database, r.schema].filter(Boolean).join(".");
  const label = where ? `${name} · ${where}` : name;
  const moved = r.connId !== tab.connId || (r.database ?? null) !== (tab.database ?? null) || (r.schema ?? null) !== (tab.schema ?? null);
  return moved ? (
    <span title={t("result.fromOtherTip")} className="truncate rounded-[5px] bg-warn-soft px-2 py-0.5 text-[11px] text-warn-text">
      {t("result.fromOther", { where: label })}
    </span>
  ) : (
    <span className="truncate font-mono text-[11.5px] text-mu">{label}</span>
  );
}

function ResultHeader({
  run,
  batch,
  conn,
  t,
  onExport,
  tab,
}: {
  run: RunState;
  batch?: BatchState;
  conn: ConnState | undefined;
  t: T;
  onExport?: () => void;
  tab: Tab;
}) {
  let metaText = "";
  if (batch) {
    const count = (k: string) => batch.items.filter((i) => i.run.kind === k).length;
    const ok = count("done");
    const failed = count("error") + count("cancelled");
    const ms = batch.items.reduce((a, i) => a + (i.run.kind === "done" ? i.run.summary.elapsedMs : i.run.kind === "error" || i.run.kind === "cancelled" ? i.run.elapsedMs : 0), 0);
    metaText = t("batch.summary", { n: batch.items.length, ok, failed, ms });
  }
  if (run.kind === "running") metaText = run.rows ? t("result.streaming", { n: run.rows }) : t("result.running");
  if (run.kind === "done")
    metaText = run.summary.returnsRows
      ? t("result.rows", { n: run.summary.rows, ms: run.summary.elapsedMs })
      : t("result.ms", { ms: run.summary.elapsedMs });
  if (run.kind === "error") metaText = t("result.failed", { ms: run.elapsedMs });
  return (
    <div className="flex h-9 shrink-0 items-center gap-3.5 border-b border-bd px-3.5">
      <span className="font-semibold">{t("result.title")}</span>
      {run.kind === "done" && <StatusMark ok />}
      {run.kind === "error" && <StatusMark ok={false} />}
      {metaText && <span className={run.kind === "error" ? "text-prod" : "text-mu"}>{metaText}</span>}
      {(run.kind !== "idle" || batch) && <RanOn tab={tab} t={t} />}
      {run.kind === "done" && run.summary.truncated && (
        <span className="rounded-[5px] bg-warn-soft px-2 py-0.5 text-[11px] text-warn-text">
          {t("result.truncated", { n: run.summary.rows })}
        </span>
      )}
      {conn?.readOnly && (
        <span className="flex items-center gap-[5px] rounded-[5px] bg-prod-soft px-2 py-0.5 text-[11px] text-prod">
          <LockIcon />
          {t("result.readOnlyBadge")}
        </span>
      )}
      <div className="flex-1" />
      <button type="button" onClick={actions.openHistory} className="text-mu hover:text-tx">
        {t("history.title")} ⌘Y
      </button>
      {onExport && (
        <button type="button" onClick={onExport} className="text-mu hover:text-tx">
          {t("export.open")}
        </button>
      )}
    </div>
  );
}

export function ErrorCard({ error, sql, offset, elapsedMs, t }: { error: AppError; sql: string; offset: number; elapsedMs: number; t: T }) {
  if (error.kind !== "db") {
    return (
      <div className="rounded-[10px] border border-prod bg-prod-soft px-4 py-3.5">
        <b className="font-semibold">{errorText(error, t)}</b>
      </div>
    );
  }
  const loc = error.position ? errorLocation(sql, error.position) : null;
  const lineText = loc ? sql.split("\n")[loc.line - 1] : "";
  return (
    <div className="flex flex-col gap-2 rounded-[10px] border border-prod bg-prod-soft px-4 py-3.5">
      <div className="flex items-center gap-2.5">
        <span className="rounded-[5px] bg-prod px-[7px] py-0.5 font-mono text-[11px] font-semibold text-white">{error.code}</span>
        <b className="font-semibold">{error.message}</b>
        <span className="ml-auto shrink-0 text-xs text-mu">
          {loc ? t("error.location", { line: loc.line, col: loc.col }) : ""}
          {t("error.elapsed", { ms: elapsedMs })}
        </span>
      </div>
      {loc && (
        <div className="overflow-x-auto font-mono text-[12.5px] leading-5 whitespace-pre">
          {lineText}
          {"\n"}
          {" ".repeat(loc.col - 1)}
          <span className="text-prod">{"^".repeat(Math.max(1, Math.min(loc.to - loc.from, lineText.length - loc.col + 1)))}</span>
        </div>
      )}
      {error.detail && <div className="font-mono text-[12.5px] text-mu">DETAIL: {error.detail}</div>}
      {error.hint && <div className="text-[12.5px]">{t("error.hint", { hint: error.hint })}</div>}
      {offset > 0 && <div className="text-xs text-mu">{t("error.selectionNote")}</div>}
    </div>
  );
}

type ItemRun = BatchItem["run"];

/** 一条语句的结果区：表格、成功信息、报错、进度或已取消 */
function RunBody({ run, sql, tab, conn, t, onRerun }: { run: ItemRun; sql: string; tab: Tab; conn: ConnState | undefined; t: T; onRerun: () => void }) {
  const elapsed = useElapsed(run.kind === "running" ? run.startedAt : null);
  switch (run.kind) {
    case "idle":
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 text-mu">
          <span>{t("result.idle1", { key: "⌘↵" })}</span>
          <span className="text-xs">{t("result.idle2")}</span>
        </div>
      );
    case "skipped":
      return <div className="flex flex-1 items-center justify-center text-mu">{t("batch.skippedNote")}</div>;
    case "running":
      return run.resultId && run.columns && run.rows > 0 ? (
        <CanvasGrid resultId={run.resultId} columns={run.columns} rowCount={run.rows} />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3.5">
          <div
            className="h-1.5 w-[360px] animate-[mooring-slide_.8s_linear_infinite] rounded-[3px] bg-side"
            style={{
              backgroundImage: "repeating-linear-gradient(90deg, var(--ac) 0 20px, transparent 20px 40px)",
              backgroundSize: "40px 6px",
            }}
          />
          <div className="font-mono text-[22px] font-semibold">{t("result.seconds", { s: elapsed.toFixed(1) })}</div>
          <div className="text-mu">{t("result.waiting")}</div>
          <button
            type="button"
            onClick={() => void actions.cancel(tab.id)}
            className="h-8 rounded-lg border border-prod bg-transparent px-4 text-prod"
          >
            {t("toolbar.cancel")}
          </button>
          <div className="text-xs text-mu">{t("result.cancelNote")}</div>
        </div>
      );
    case "done":
      return run.summary.returnsRows ? (
        <ResultGrid tab={tab} sql={sql} summary={run.summary} t={t} />
      ) : (
        <div className="flex flex-col gap-2 p-7">
          <b className="flex items-center gap-2 text-[15px] font-semibold">
            <StatusMark ok />
            {t("result.statementOk", { cmd: commandOf(sql) ?? t("result.statement") })}
            {run.summary.affected !== null ? t("result.affected", { n: run.summary.affected }) : ""}
          </b>
          <span className="text-mu">
            {t("result.elapsed", { ms: run.summary.elapsedMs })}
            {conn?.readOnly ? "" : run.summary.inTx ? t("result.inTx") : t("result.autocommit")}
          </span>
        </div>
      );
    case "error":
      return (
        <div className="flex flex-1 flex-col gap-3 overflow-auto px-[18px] py-4">
          <ErrorCard error={run.error} sql={run.sql} offset={tab.batch ? 0 : run.offset} elapsedMs={run.elapsedMs} t={t} />
          {run.error.kind === "db" && (run.error.code === "25006" || run.error.code === "1792") && (
            <div className="text-xs text-mu">{t("result.readOnlyRejected")}</div>
          )}
        </div>
      );
    case "cancelled":
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-mu">
          <div className="text-[15px] font-semibold text-tx">{t("result.cancelled")}</div>
          <div>{t("result.cancelledMeta", { s: (run.elapsedMs / 1000).toFixed(1) })}</div>
          <button type="button" onClick={onRerun} className="h-[30px] rounded-lg border border-bd bg-transparent px-3.5 text-tx">
            {t("result.rerun")}
          </button>
        </div>
      );
  }
}

const NO_PICK: GridPick = { rows: [], cols: [] };
/** 选中一列时统计去重、空值；结果太大时不统计，免得为了一行字把整个结果读一遍 */
const STATS_MAX = 50_000;

/** 只查一张表（SELECT … FROM 表，不连表、不嵌套、不合并）时返回写出来的表名，复制为 INSERT 写回这张表；认不出就不给这个选项 */
function insertTarget(sql: string): string | null {
  const s = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim()
    .replace(/;\s*$/, "");
  if (!/^select\b/i.test(s) || /\b(join|union|intersect|except)\b/i.test(s)) return null;
  if ((s.match(/\bselect\b/gi) ?? []).length !== 1 || (s.match(/\bfrom\b/gi) ?? []).length !== 1) return null;
  const id = String.raw`(?:\`[^\`]+\`|"[^"]+"|[\w$]+)`;
  const m = new RegExp(String.raw`\bfrom\s+(${id}(?:\.${id}){0,2})(?![\w$.]|\s*\()(\s+(?:as\s+)?(?!where\b|group\b|order\b|limit\b|having\b|window\b|for\b|offset\b|fetch\b)[\w$]+)?\s*(,)?`, "i").exec(s);
  return m && !m[3] ? m[1] : null;
}

/** 查询结果的表格：点行号选行、点列名选列，底部浮出复制操作（只读，不能改数据） */
function ResultGrid({ tab, sql, summary, t }: { tab: Tab; sql: string; summary: QuerySummary; t: T }) {
  const { resultId, columns, rows: rowCount } = summary;
  const [pick, setPick] = useState<GridPick>(NO_PICK);
  const [hidden, setHidden] = useState<number[]>([]);
  const [stats, setStats] = useState<ReturnType<typeof colStats> | null>(null);
  const [toast, say] = useToast();
  useEffect(() => {
    setPick(NO_PICK);
    setHidden([]);
  }, [resultId]);
  const engine = engineOf(tab.ranOn?.connId ?? tab.connId);
  const target = engine === "postgres" || engine === "mysql" ? insertTarget(sql) : null;
  /** 这些行的完整值（行号升序） */
  const valuesOf = async (rows: number[]): Promise<Cell[][]> => {
    if (!rows.length) return [];
    const first = rows[0];
    const got = await api.fetchRows(resultId, first, rows[rows.length - 1] - first + 1, 100_000);
    return rows.map((r) => got[r - first] ?? []);
  };
  const allRows = () => api.fetchRows(resultId, 0, rowCount, 100_000);
  const colsKey = pick.cols.join(",");
  useEffect(() => {
    setStats(null);
    if (pick.cols.length !== 1 || rowCount > STATS_MAX) return;
    const c = pick.cols[0];
    let live = true;
    void allRows().then((vals) => {
      if (live) setStats(colStats(vals.map((v) => v[c])));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colsKey, resultId]);

  const clear = () => setPick(NO_PICK);
  const copyRows = async (kind: "insert" | "json" | "csv") => {
    const vals = await valuesOf(pick.rows);
    const text =
      kind === "insert" && target
        ? vals.map((v) => insertSql(target, engine, columns, v)).join("\n")
        : kind === "json"
          ? rowsJson(columns, vals)
          : rowsCsv(columns, vals);
    await api.clipboardWrite(text);
    say(t(`pick.copied.${kind}`, { n: vals.length }));
  };
  const copyColumn = async (asIn: boolean) => {
    const cs = pick.cols;
    if (!cs.length) return;
    const all = await allRows();
    if (cs.length > 1) {
      await api.clipboardWrite(colsTsv(columns, cs, all));
      say(t("pick.copied.cols", { n: cs.length, rows: all.length }));
      return;
    }
    const col = columns[cs[0]];
    await api.clipboardWrite(colText(engine, col, all.map((v) => v[cs[0]]), asIn));
    say(asIn ? t("pick.copied.in", { col: col.name }) : t("pick.copied.col", { n: all.length }));
  };

  const ends = pick.rows.length ? [pick.rows[0] + 1, pick.rows[pick.rows.length - 1] + 1] : [];
  const bar: PickBarProps =
    pick.rows.length > 0
      ? {
          title: t("pick.rows", { n: pick.rows.length }),
          sub: `${t("pick.rowNo")} ${ends[0] === ends[1] ? ends[0] : `${ends[0]}–${ends[1]}`}`,
          actions: [
            ...(target ? [{ label: t("pick.copyInsert"), act: () => void copyRows("insert") }] : []),
            { label: t("pick.copyJson"), act: () => void copyRows("json") },
            { label: t("pick.copyCsv"), act: () => void copyRows("csv") },
          ],
          hint: { label: t("pick.copyKey"), tip: t("pick.copyKeyTip") },
          onClose: clear,
          closeLabel: t("pick.clear"),
        }
      : {
          title: pick.cols.length === 1 ? t("pick.col", { col: columns[pick.cols[0]]?.name ?? "" }) : t("pick.cols", { n: pick.cols.length }),
          sub:
            pick.cols.length === 1
              ? stats
                ? t("pick.colStats", stats)
                : ""
              : t("pick.colsSub", { names: pick.cols.map((c) => columns[c]?.name).join(", "), n: rowCount }),
          actions: [
            { label: pick.cols.length === 1 ? t("pick.copyCol") : t("pick.copyCols"), act: () => void copyColumn(false) },
            ...(pick.cols.length === 1 ? [{ label: t("pick.copyIn"), act: () => void copyColumn(true) }] : []),
            {
              label: pick.cols.length === 1 ? t("pick.hide") : t("pick.hideMany"),
              act: () => {
                setHidden((h) => [...h, ...pick.cols]);
                clear();
              },
            },
          ],
          hint: { label: t("pick.copyKey"), tip: t("pick.copyKeyTip") },
          onClose: clear,
          closeLabel: t("pick.clear"),
        };
  const picked = pick.rows.length > 0 || pick.cols.length > 0;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <CanvasGrid
        resultId={resultId}
        columns={columns}
        rowCount={rowCount}
        onSelectRows={(r) => setSelectedRows(tab.id, resultId, r)}
        pick={pick}
        onPick={setPick}
        onPickCopied={(rows, cols) => say(t("pick.copied.cols", { n: cols, rows }))}
        hidden={hidden}
      />
      {picked ? (
        <PickBar {...bar} />
      ) : (
        hidden.length > 0 && <HiddenPill label={t("pick.hidden", { n: hidden.length })} title={t("pick.showHiddenTip")} onClick={() => setHidden([])} />
      )}
      <Toast msg={toast} />
    </div>
  );
}

function commandOf(sql: string): string | undefined {
  return sql
    .replace(/^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*/, "")
    .trim()
    .match(/^\w+/)?.[0]
    ?.toUpperCase();
}

/** 成功打勾、失败打叉 */
function StatusMark({ ok }: { ok: boolean }) {
  return (
    <span
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ${ok ? "bg-ac" : "bg-prod"}`}
      aria-hidden
    >
      {ok ? "✓" : "✕"}
    </span>
  );
}

function ItemStatus({ run, t }: { run: ItemRun; t: T }) {
  switch (run.kind) {
    case "done":
      return <StatusMark ok />;
    case "error":
      return <StatusMark ok={false} />;
    case "running":
      return (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center" title={t("result.running")}>
          <span className="h-2 w-2 animate-pulse rounded-full bg-ac" />
        </span>
      );
    default:
      return (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          <span className="h-2 w-2 rounded-full border border-mu" />
        </span>
      );
  }
}

function itemMeta(run: ItemRun, t: T): string {
  switch (run.kind) {
    case "done":
      return run.summary.returnsRows
        ? t("result.rows", { n: run.summary.rows, ms: run.summary.elapsedMs })
        : (run.summary.affected !== null ? t("batch.affected", { n: run.summary.affected }) + " · " : "") + t("result.ms", { ms: run.summary.elapsedMs });
    case "error":
      return run.error.kind === "db" ? `${run.error.code} ${run.error.message}` : t("result.failed", { ms: run.elapsedMs });
    case "running":
      return t("result.running");
    case "cancelled":
      return t("result.cancelled");
    case "skipped":
      return t("batch.skipped");
    default:
      return t("batch.pending");
  }
}

/** 多条语句：顶部一排切换（概览 + 每条），概览里列出每条成功还是失败 */
function BatchView({ tab, conn, batch, t }: { tab: Tab; conn: ConnState | undefined; batch: BatchState; t: T }) {
  const { items, view } = batch;
  const rerun = () => void actions.run(tab.id, tab.sql);
  const shown = view !== null ? items[view] : null;
  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-bd px-2.5">
        <button
          type="button"
          onClick={() => actions.viewBatch(tab.id, null)}
          className={`h-6 shrink-0 rounded-md px-2.5 text-xs ${view === null ? "bg-sel font-semibold text-tx" : "text-mu hover:text-tx"}`}
        >
          {t("batch.overview")}
        </button>
        {items.map((it, i) => (
          <button
            key={i}
            type="button"
            onClick={() => actions.viewBatch(tab.id, i)}
            className={`flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs ${view === i ? "bg-sel font-semibold text-tx" : "text-mu hover:text-tx"}`}
          >
            <ItemStatus run={it.run} t={t} />
            {i + 1}
          </button>
        ))}
      </div>
      {shown ? (
        <RunBody run={shown.run} sql={shown.sql} tab={tab} conn={conn} t={t} onRerun={rerun} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto py-1.5">
          {items.map((it, i) => (
            <button
              key={i}
              type="button"
              onClick={() => actions.viewBatch(tab.id, i)}
              className="flex min-h-8 items-center gap-2.5 px-3.5 py-1 text-left hover:bg-sel"
            >
              <span className="w-6 shrink-0 text-right font-mono text-xs text-mu">{i + 1}</span>
              <ItemStatus run={it.run} t={t} />
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{it.sql.replace(/\s+/g, " ")}</span>
              <span className={`max-w-[45%] shrink-0 truncate text-xs ${it.run.kind === "error" ? "text-prod" : "text-mu"}`}>{itemMeta(it.run, t)}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export function ResultPanel({ tab, conn }: { tab: Tab; conn: ConnState | undefined }) {
  const t = useT();
  const batch = tab.batch;
  const shown = batch && batch.view !== null ? batch.items[batch.view] : null;
  // 表头和导出跟着当前看的那条走
  const run: RunState = shown ? (shown.run.kind === "skipped" ? { kind: "idle" } : shown.run) : batch ? { kind: "idle" } : tab.run;
  const sql = shown ? shown.sql : tab.sql;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      <ResultHeader
        tab={tab}
        run={run}
        batch={batch && !shown ? batch : undefined}
        conn={conn}
        t={t}
        onExport={
          run.kind === "done" && run.summary.returnsRows
            ? () =>
                actions.openExport({
                  connId: tab.connId,
                  label: t("tabs.queryTitle", { n: tab.seq }),
                  result: { resultId: run.summary.resultId, rows: run.summary.rows, range: selectedRows(tab.id, run.summary.resultId) },
                  baseName: guessTable(sql) ?? "query",
                })
            : undefined
        }
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {batch ? (
          <BatchView tab={tab} conn={conn} batch={batch} t={t} />
        ) : (
          <RunBody run={tab.run} sql={tab.sql} tab={tab} conn={conn} t={t} onRerun={() => void actions.run(tab.id, tab.sql)} />
        )}
      </div>
    </div>
  );
}
