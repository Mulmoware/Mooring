import { useMemo, useRef, useState } from "react";
import { useT } from "@/i18n";
import { ENV_COLOR } from "@/lib/env";
import { cn } from "@/lib/utils";
import { SqlEditor, forgetEditorState, type EditorHandle } from "@/features/editor/SqlEditor";
import { ResultPanel, errorLocation } from "@/features/results/ResultPanel";
import { TablePane } from "@/features/table/TablePane";
import { RedisPane } from "@/features/redis/RedisPane";
import { HistoryPane } from "@/features/history/HistoryPane";
import { DesignerPane } from "@/features/designer/DesignerPane";
import { forgetDesigner, useDesignerDirty } from "@/features/designer/state";
import { clearPending, useDirtyTabs } from "@/features/table/edits";
import { ICON } from "@/lib/icons";
import { actions, useStore, type Tab } from "@/store";
import { useActiveConn, useActiveTab } from "./hooks";

function TabBar() {
  const t = useT();
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeTabId);
  const conns = useStore((s) => s.conns);
  const historyOpen = useStore((s) => s.history.open);
  const dirtyTabs = [...useDirtyTabs().split(","), ...useDesignerDirty().split(",")];
  return (
    <div className="flex h-[38px] shrink-0 items-end gap-0.5 border-b border-bd px-3">
      {tabs.map((tab) => {
        const on = tab.id === activeId && !historyOpen;
        const conn = conns.find((c) => c.id === tab.connId);
        const tt = tab.table;
        const dz = tab.designer;
        const redis = conn?.engine === "redis";
        const plain = tt && (tt.schema === "public" || (conn?.engine === "mysql" && tt.schema === conn.database));
        const title = dz
          ? dz.table
            ? t("designer.tabAlter", { name: dz.table })
            : t("designer.tabCreate")
          : tt
          ? plain
            ? tt.name
            : `${tt.schema}.${tt.name}`
          : redis
            ? t("tabs.redisTitle", { db: conn.database || "0" })
            : t("tabs.queryTitle", { n: tab.seq });
        return (
          <div
            key={tab.id}
            className={cn(
              "group -mb-px flex h-[33px] min-w-0 items-center gap-[7px] rounded-t-lg border border-b-0 pr-1.5 pl-3.5",
              !tt && !dz && !redis && "italic",
              on ? "border-bd bg-surf text-tx" : "border-transparent text-mu",
            )}
          >
            <button type="button" onClick={() => actions.selectTab(tab.id)} className="flex items-center gap-[7px]">
              <span className="size-[7px] shrink-0 rounded-full" style={{ background: conn ? ENV_COLOR[conn.env] : "var(--mu)" }} />
              {(tt || dz) && (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
                  <path d={ICON.table} />
                </svg>
              )}
              <span className={cn("truncate", (tt || dz?.table) && "font-mono text-[12.5px]")}>{title}</span>
              {dirtyTabs.includes(tab.id) && <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-label={t("edit.pending")} />}
              <span className="text-[11px] text-mu not-italic">{conn?.name}</span>
            </button>
            <button
              type="button"
              aria-label={t("tabs.close", { title })}
              onClick={() => {
                forgetEditorState(tab.id);
                clearPending(tab.id);
                forgetDesigner(tab.id);
                actions.closeTab(tab.id);
              }}
              className="flex size-5 items-center justify-center rounded-md not-italic opacity-0 group-hover:opacity-100 hover:bg-sel"
            >
              ×
            </button>
          </div>
        );
      })}
      {historyOpen && (
        <div className="-mb-px flex h-[33px] min-w-0 items-center gap-[7px] rounded-t-lg border border-b-0 border-bd bg-surf pr-1.5 pl-3.5 text-tx">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          <span className="truncate">{t("history.title")}</span>
          <button
            type="button"
            aria-label={t("history.close")}
            onClick={actions.closeHistory}
            className="flex size-5 items-center justify-center rounded-md hover:bg-sel"
          >
            ×
          </button>
        </div>
      )}
      <div className="flex-1" />
      <span className="self-center text-xs text-mu">{t("tabs.hint")}</span>
    </div>
  );
}

function QueryPane({ tab }: { tab: Tab }) {
  const t = useT();
  const conn = useActiveConn();
  const running = tab.run.kind === "running";
  const editorRef = useRef<EditorHandle | null>(null);
  const [editorH, setEditorH] = useState(220);

  const runFromToolbar = () => {
    const view = editorRef.current?.view;
    if (!view) return;
    const sel = view.state.selection.main;
    const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
    void actions.run(tab.id, text, sel.empty ? 0 : sel.from);
  };

  const errorRange = useMemo(() => {
    const r = tab.run;
    if (r.kind !== "error" || r.error.kind !== "db" || !r.error.position) return null;
    const loc = errorLocation(r.sql, r.error.position);
    return { from: loc.from + r.offset, to: loc.to + r.offset };
  }, [tab.run]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = editorH;
    const move = (ev: MouseEvent) => setEditorH(Math.min(window.innerHeight - 260, Math.max(92, h0 + ev.clientY - y0)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-[46px] shrink-0 items-center gap-2 bg-surf px-3.5">
        {running ? (
          <button
            type="button"
            onClick={() => void actions.cancel(tab.id)}
            className="flex h-[30px] items-center gap-1.5 rounded-lg bg-prod px-3.5 font-semibold text-white"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <rect x="5" y="5" width="14" height="14" rx="2" />
            </svg>
            {t("toolbar.cancel")}<span className="font-mono text-[11px] opacity-85">⌘.</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={runFromToolbar}
            className="flex h-[30px] items-center gap-1.5 rounded-lg bg-ac px-3.5 font-semibold text-on-ac"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M7 4l13 8-13 8z" />
            </svg>
            {t("toolbar.run")}<span className="font-mono text-[11px] opacity-80">⌘↵</span>
          </button>
        )}
        <span className="text-xs text-mu">
          {running ? t("toolbar.hintRunning") : t("toolbar.hintIdle")}
        </span>
        <div className="flex-1" />
        {conn?.readOnly && <span className="text-mu">{t("toolbar.readOnly")}</span>}
      </div>

      <div className="shrink-0 border-t border-bd" style={{ height: editorH }}>
        <SqlEditor
          tabId={tab.id}
          initialDoc={tab.sql}
          handleRef={editorRef}
          onChange={(doc) => actions.setSql(tab.id, doc)}
          onCursor={(l, c) => actions.setCursor(tab.id, l, c)}
          onRun={(sql, offset) => void actions.run(tab.id, sql, offset)}
          onCancel={() => void actions.cancel(tab.id)}
          errorRange={errorRange}
        />
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("editor.resize")}
        onMouseDown={startResize}
        className="h-[5px] shrink-0 cursor-row-resize border-t border-bd bg-surf hover:bg-sel"
      />

      <ResultPanel tab={tab} conn={conn} />
    </main>
  );
}

function Welcome() {
  const t = useT();
  const hasConns = useStore((s) => s.conns.length > 0);
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-mu">
      <div className="text-[15px] font-semibold text-tx">{hasConns ? t("welcome.pick") : t("welcome.none")}</div>
      {!hasConns && (
        <button type="button" onClick={() => actions.openDialog()} className="h-8 rounded-lg bg-ac px-4 font-semibold text-on-ac">
          {t("nav.newConnection")}
        </button>
      )}
    </div>
  );
}

export function Workspace() {
  const tab = useActiveTab();
  const conn = useActiveConn();
  const historyOpen = useStore((s) => s.history.open);
  return (
    <div className="flex min-w-0 flex-[999_1_560px] flex-col bg-bg">
      <TabBar />
      <div className="flex min-h-0 flex-1">
        {historyOpen ? (
          <HistoryPane />
        ) : !tab ? (
          <Welcome />
        ) : tab.designer && conn ? (
          <DesignerPane key={tab.id} tab={tab} conn={conn} />
        ) : tab.table ? (
          <TablePane key={tab.id} tab={tab} />
        ) : conn?.engine === "redis" ? (
          <RedisPane key={tab.id} tab={tab} conn={conn} />
        ) : (
          <QueryPane key={tab.id} tab={tab} />
        )}
      </div>
    </div>
  );
}
