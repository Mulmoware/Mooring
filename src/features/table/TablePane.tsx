import { useEffect } from "react";
import { useT } from "@/i18n";
import { errorText } from "@/lib/errors";
import { formatBytes, formatCount, qualifiedName } from "@/lib/format";
import { cn } from "@/lib/utils";
import { LockIcon } from "@/features/results/ResultPanel";
import { ICON } from "@/lib/icons";
import { actions, metaKey, useStore, type Tab, type TableSub } from "@/store";
import { DataView } from "./DataView";
import { editInfo, isDirty, usePending } from "./edits";
import { ColumnsView, DdlView, FksView, IndexesView, StatsView } from "./StructureViews";
import { selectedRows } from "@/features/export/model";

const SUBS: TableSub[] = ["data", "columns", "indexes", "fks", "ddl", "stats"];
const BTN = "h-7 shrink-0 rounded-[7px] border border-bd bg-transparent px-2.5 whitespace-nowrap text-tx hover:bg-sel/60";

export function TablePane({ tab }: { tab: Tab }) {
  const t = useT();
  const tt = tab.table!;
  const conn = useStore((s) => s.conns.find((c) => c.id === tab.connId));
  const key = metaKey(tab.connId, tt.database, tt.schema, tt.name);
  const loadable = useStore((s) => s.structures[key]);
  const st = loadable?.status === "ok" ? loadable.data : null;
  const dirty = isDirty(usePending(tab.id, tab.run.kind === "done" ? tab.run.summary.resultId : ""));
  const info = editInfo(!!conn?.readOnly, st);

  useEffect(() => {
    void actions.loadStructure(tab.connId, tt.database, tt.schema, tt.name);
  }, [tab.connId, tt.database, tt.schema, tt.name]);

  const counts: Partial<Record<TableSub, number>> = st
    ? { columns: st.columns.length, indexes: st.indexes.length, fks: st.references.length + st.referencedBy.length }
    : {};
  const meta = st
    ? [
        st.kind !== "table" && t(`table.kind.${st.kind}`),
        st.stats.rows !== null && t("table.meta.rows", { n: formatCount(st.stats.rows) }),
        t("table.meta.data", { size: formatBytes(st.stats.tableBytes) }),
        st.stats.indexBytes > 0 && t("table.meta.index", { size: formatBytes(st.stats.indexBytes) }),
        st.comment,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const refresh = () => {
    void actions.loadStructure(tab.connId, tt.database, tt.schema, tt.name, true);
    if (tt.sub === "data") void actions.browse(tab.id, { estimate: null, exact: null });
  };

  let body: React.ReactNode = null;
  if (tt.sub === "data") body = <DataView tab={tab} tt={tt} st={st} />;
  else if (!st)
    body =
      loadable?.status === "error" ? (
        <div className="px-5 py-4">
          <div className="rounded-[10px] border border-prod bg-prod-soft px-4 py-3.5 font-semibold">{errorText(loadable.error, t)}</div>
        </div>
      ) : (
        <div className="px-5 py-10 text-center text-mu">{t("table.loading")}</div>
      );
  else {
    const view = {
      columns: <ColumnsView st={st} connId={tab.connId} db={tt.database} />,
      indexes: <IndexesView st={st} engine={conn?.engine ?? "postgres"} />,
      fks: <FksView st={st} connId={tab.connId} db={tt.database} />,
      ddl: <DdlView st={st} connId={tab.connId} database={tt.database} />,
      stats: <StatsView st={st} />,
    }[tt.sub];
    body = <div className="min-h-0 flex-1 overflow-auto">{view}</div>;
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2 border-b border-bd bg-surf px-4 pt-2.5">
        <div className="flex items-center gap-2.5">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
            <path d={st && st.kind !== "table" && st.kind !== "partitioned" ? ICON.view : ICON.table} />
          </svg>
          <h1 className="m-0 shrink-0 font-mono text-sm font-semibold">
            {tt.schema}.{tt.name}
          </h1>
          {conn?.readOnly && (
            <span className="flex shrink-0 items-center gap-[5px] rounded-[5px] bg-prod-soft px-2 py-0.5 text-[11px] text-prod">
              <LockIcon />
              {t("table.readOnly")}
            </span>
          )}
          {info.editable ? (
            <span className="shrink-0 rounded-[5px] bg-ac-soft px-2 py-0.5 text-[11px] font-semibold text-ac-text">
              {t(info.unique ? "edit.chipUnique" : "edit.chipPk", { key: info.key.join(", ") })}
            </span>
          ) : (
            (info.reason === "noKey" || info.reason === "view") && (
              <span className="shrink-0 rounded-[5px] bg-side px-2 py-0.5 text-[11px] font-semibold text-mu">
                {t(info.reason === "view" ? "edit.view" : "edit.noKey")}
              </span>
            )
          )}
          <span className="truncate text-mu" title={meta}>
            {meta}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            className={BTN}
            onClick={() => actions.openSqlTab(tab.connId, `SELECT *\nFROM ${qualifiedName(tt.schema, tt.name, conn?.engine)}\nLIMIT 100;`, tt.database)}
          >
            {t("table.genSelect")}
          </button>
          <button
            type="button"
            className={BTN}
            onClick={refresh}
            disabled={tab.run.kind === "running" || dirty}
            title={dirty ? t("edit.locked") : undefined}
          >
            {t("table.refresh")}
          </button>
          {(st?.kind === "table" || st?.kind === "partitioned") && (
            <button type="button" className={BTN} onClick={() => actions.openDesigner(tab.connId, tt.database, tt.schema, tt.name)}>
              {t("table.design")}
            </button>
          )}
          <button
            type="button"
            className={BTN}
            onClick={() => {
              const run = tab.run.kind === "done" && tab.run.summary.returnsRows ? tab.run.summary : null;
              actions.openExport({
                connId: tab.connId,
                label: `${tt.schema}.${tt.name}`,
                result: run ? { resultId: run.resultId, rows: run.rows, range: selectedRows(tab.id, run.resultId) } : undefined,
                table: {
                  database: tt.database,
                  schema: tt.schema,
                  name: tt.name,
                  filters: tt.filters,
                  sortColumn: tt.sortColumn,
                  sortDesc: tt.sortDesc,
                  estimate: tt.exact ?? tt.estimate ?? (tt.filters.length ? null : (st?.stats.rows ?? null)),
                },
                baseName: tt.name,
              });
            }}
          >
            {t("export.open")}
          </button>
        </div>
        <div role="tablist" className="flex gap-1">
          {SUBS.map((sub) => {
            const on = sub === tt.sub;
            return (
              <button
                key={sub}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => actions.setTableSub(tab.id, sub)}
                className={cn(
                  "-mb-px flex h-8 items-center gap-1 border-b-2 bg-transparent px-3",
                  on ? "border-ac font-semibold text-tx" : "border-transparent text-mu hover:text-tx",
                )}
              >
                {t(`table.sub.${sub}`)}
                {counts[sub] !== undefined && <span className="text-[11.5px] font-normal text-mu">{counts[sub]}</span>}
              </button>
            );
          })}
        </div>
      </div>
      {body}
    </main>
  );
}
