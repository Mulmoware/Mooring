import { useEffect, useState } from "react";
import { CanvasGrid } from "@/grid/CanvasGrid";
import { useT, type T } from "@/i18n";
import { errorText } from "@/lib/errors";
import type { AppError } from "@/lib/types";
import { actions, type ConnState, type RunState, type Tab } from "@/store";
import { guessTable, selectedRows, setSelectedRows } from "@/features/export/model";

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

function ResultHeader({ run, conn, t, onExport }: { run: RunState; conn: ConnState | undefined; t: T; onExport?: () => void }) {
  let metaText = "";
  if (run.kind === "running") metaText = run.rows ? t("result.streaming", { n: run.rows }) : t("result.running");
  if (run.kind === "done")
    metaText = run.summary.returnsRows
      ? t("result.rows", { n: run.summary.rows, ms: run.summary.elapsedMs })
      : t("result.ms", { ms: run.summary.elapsedMs });
  if (run.kind === "error") metaText = t("result.failed", { ms: run.elapsedMs });
  return (
    <div className="flex h-9 shrink-0 items-center gap-3.5 border-b border-bd px-3.5">
      <span className="font-semibold">{t("result.title")}</span>
      {metaText && <span className="text-mu">{metaText}</span>}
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

export function ResultPanel({ tab, conn }: { tab: Tab; conn: ConnState | undefined }) {
  const t = useT();
  const run = tab.run;
  const elapsed = useElapsed(run.kind === "running" ? run.startedAt : null);

  let body: React.ReactNode = null;
  switch (run.kind) {
    case "idle":
      body = (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 text-mu">
          <span>{t("result.idle1", { key: "⌘↵" })}</span>
          <span className="text-xs">{t("result.idle2")}</span>
        </div>
      );
      break;
    case "running":
      body =
        run.resultId && run.columns && run.rows > 0 ? (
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
      break;
    case "done":
      body = run.summary.returnsRows ? (
        <CanvasGrid
          resultId={run.summary.resultId}
          columns={run.summary.columns}
          rowCount={run.summary.rows}
          onSelectRows={(r) => setSelectedRows(tab.id, run.summary.resultId, r)}
        />
      ) : (
        <div className="flex flex-col gap-2 p-7">
          <b className="text-[15px] font-semibold">
            {t("result.statementOk", { cmd: tab.sql.trim().match(/^\w+/)?.[0]?.toUpperCase() ?? t("result.statement") })}
            {run.summary.affected !== null ? t("result.affected", { n: run.summary.affected }) : ""}
          </b>
          <span className="text-mu">
            {t("result.elapsed", { ms: run.summary.elapsedMs })}
            {conn?.readOnly ? "" : t("result.autocommit")}
          </span>
        </div>
      );
      break;
    case "error":
      body = (
        <div className="flex flex-1 flex-col gap-3 overflow-auto px-[18px] py-4">
          <ErrorCard error={run.error} sql={run.sql} offset={run.offset} elapsedMs={run.elapsedMs} t={t} />
          {run.error.kind === "db" && (run.error.code === "25006" || run.error.code === "1792") && (
            <div className="text-xs text-mu">{t("result.readOnlyRejected")}</div>
          )}
        </div>
      );
      break;
    case "cancelled":
      body = (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-mu">
          <div className="text-[15px] font-semibold text-tx">{t("result.cancelled")}</div>
          <div>{t("result.cancelledMeta", { s: (run.elapsedMs / 1000).toFixed(1) })}</div>
          <button
            type="button"
            onClick={() => void actions.run(tab.id, tab.sql)}
            className="h-[30px] rounded-lg border border-bd bg-transparent px-3.5 text-tx"
          >
            {t("result.rerun")}
          </button>
        </div>
      );
      break;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      <ResultHeader
        run={run}
        conn={conn}
        t={t}
        onExport={
          run.kind === "done" && run.summary.returnsRows
            ? () =>
                actions.openExport({
                  connId: tab.connId,
                  label: t("tabs.queryTitle", { n: tab.seq }),
                  result: { resultId: run.summary.resultId, rows: run.summary.rows, range: selectedRows(tab.id, run.summary.resultId) },
                  baseName: guessTable(tab.sql) ?? "query",
                })
            : undefined
        }
      />
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>
    </div>
  );
}
