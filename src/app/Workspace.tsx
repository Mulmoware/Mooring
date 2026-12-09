import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/i18n";
import { ENV_COLOR } from "@/lib/env";
import { cn } from "@/lib/utils";
import { SqlEditor, forgetEditorState, type EditorHandle, type RunMark, type RunMarkStatus } from "@/features/editor/SqlEditor";
import { ContextPicker } from "@/features/editor/ContextPicker";
import { useCompletion } from "@/features/editor/completion";
import { ResultPanel, errorLocation } from "@/features/results/ResultPanel";
import { TablePane } from "@/features/table/TablePane";
import { RedisPane } from "@/features/redis/RedisPane";
import { HistoryPane } from "@/features/history/HistoryPane";
import { DesignerPane } from "@/features/designer/DesignerPane";
import { MongoPane } from "@/features/mongo/MongoPane";
import { forgetMongoTab } from "@/features/mongo/state";
import { forgetDesigner, useDesignerDirty } from "@/features/designer/state";
import { clearPending, useDirtyTabs } from "@/features/table/edits";
import { ICON } from "@/lib/icons";
import { actions, useStore, type BatchItem, type Tab } from "@/store";
import { useActiveConn, useActiveTab } from "./hooks";

function TabBar() {
  const t = useT();
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeTabId);
  const conns = useStore((s) => s.conns);
  const historyOpen = useStore((s) => s.history.open);
  const dirtyTabs = [...useDirtyTabs().split(","), ...useDesignerDirty().split(",")];
  const strip = useRef<HTMLDivElement>(null);
  // 标签放不下时横向滚动，右侧的说明文字让出位置
  const [crowded, setCrowded] = useState(false);
  const hint = useRef<HTMLSpanElement>(null);
  const hintW = useRef(0);
  // 左右还有被滚出去的标签时，那一侧渐隐
  const [edge, setEdge] = useState({ l: false, r: false });
  const updateEdges = () => {
    const el = strip.current;
    if (!el) return;
    const l = el.scrollLeft > 1;
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdge((e) => (e.l === l && e.r === r ? e : { l, r }));
  };
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    // 说明文字显示时记下它的宽度；隐藏后，要等标签在让出这段宽度后仍然放得下才重新显示，免得来回闪
    const check = () => {
      if (hint.current) hintW.current = hint.current.offsetWidth;
      const room = el.clientWidth - (hint.current ? 0 : hintW.current);
      setCrowded(el.scrollWidth > room + 1);
      updateEdges();
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs.length, historyOpen, crowded]);
  // 切换标签后把它滚进可见范围
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>("[data-active]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, tabs.length]);
  const mask =
    edge.l || edge.r
      ? `linear-gradient(to right, ${edge.l ? "transparent" : "#000"}, #000 28px, #000 calc(100% - 28px), ${edge.r ? "transparent" : "#000"})`
      : undefined;
  return (
    <div className="flex h-[38px] shrink-0 items-end border-b border-bd px-3">
      <div
        ref={strip}
        onScroll={updateEdges}
        style={{ maskImage: mask, WebkitMaskImage: mask }}
        onWheel={(e) => {
          // 鼠标滚轮竖着滚时也能左右翻标签
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
        className="-mb-px flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
      {tabs.map((tab) => {
        const on = tab.id === activeId && !historyOpen;
        const conn = conns.find((c) => c.id === tab.connId);
        const tt = tab.table;
        const dz = tab.designer;
        const redis = conn?.engine === "redis";
        const mg = conn?.engine === "mongo" ? tab.mongo : undefined;
        // 不是临时 SQL 标签（表、设计器、Redis、MongoDB）
        const fixed = !!(tt || dz || redis || mg);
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
            : mg
              ? mg.collection ?? (mg.database || t("tabs.mongoHome"))
              : t("tabs.queryTitle", { n: tab.seq });
        return (
          <div
            key={tab.id}
            data-active={on || undefined}
            className={cn(
              "group flex h-[33px] shrink-0 items-center gap-[7px] rounded-t-lg border border-b-0 pr-1.5 pl-3.5 whitespace-nowrap",
              !fixed && "italic",
              on ? "border-bd bg-surf text-tx" : "border-transparent text-mu",
            )}
          >
            <button type="button" onClick={() => actions.selectTab(tab.id)} className="flex min-w-0 items-center gap-[7px] whitespace-nowrap">
              <span className="size-[7px] shrink-0 rounded-full" style={{ background: conn ? ENV_COLOR[conn.env] : "var(--mu)" }} />
              {(tt || dz || mg) && (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
                  <path d={mg ? (mg.collection ? ICON.collection : ICON.db) : ICON.table} />
                </svg>
              )}
              <span className={cn("max-w-[160px] truncate", (tt || dz?.table || mg?.collection) && "font-mono text-[12.5px]")} title={title}>
                {title}
              </span>
              {!fixed && <span className="shrink-0 text-[11px] text-mu not-italic">{t("tabs.temp")}</span>}
              {dirtyTabs.includes(tab.id) && <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-label={t("edit.pending")} />}
              <span className="max-w-[120px] truncate text-[11px] text-mu not-italic" title={conn?.name}>
                {conn?.name}
              </span>
            </button>
            <button
              type="button"
              aria-label={t("tabs.close", { title })}
              onClick={() => closeTabFully(tab.id)}
              className="flex size-5 items-center justify-center rounded-md not-italic opacity-0 group-hover:opacity-100 hover:bg-sel"
            >
              ×
            </button>
          </div>
        );
      })}
      {historyOpen && (
        <div data-active className="flex h-[33px] shrink-0 items-center gap-[7px] rounded-t-lg border border-b-0 border-bd bg-surf pr-1.5 pl-3.5 whitespace-nowrap text-tx">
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
      </div>
      {!crowded && tabs.length > 0 && (
        <span ref={hint} className="shrink-0 self-center pl-3 text-xs whitespace-nowrap text-mu">
          {t("tabs.hint")}
        </span>
      )}
    </div>
  );
}

function QueryPane({ tab }: { tab: Tab }) {
  const t = useT();
  const conn = useActiveConn();
  const running = tab.run.kind === "running";
  const editorRef = useRef<EditorHandle | null>(null);
  const [editorH, setEditorH] = useState(220);
  const completion = useCompletion(tab, conn);

  const runFromToolbar = () => {
    const view = editorRef.current?.view;
    if (!view) return;
    const sel = view.state.selection.main;
    const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
    void actions.run(tab.id, text, sel.empty ? 0 : sel.from);
  };

  const errorRange = useMemo(() => {
    // 多条语句时一直标出失败的那条
    const b = tab.batch;
    const i = b ? b.items.findIndex((x) => x.run.kind === "error") : 0;
    const r = b ? b.items[i]?.run : tab.run;
    if (r?.kind !== "error" || r.error.kind !== "db" || !r.error.position) return null;
    const loc = errorLocation(r.sql, r.error.position);
    // key：这条语句的执行标记；运行期间改了文本时，编辑器按标记移动的距离平移报错位置
    return { from: loc.from + r.offset, to: loc.to + r.offset, key: `${tab.runSeq ?? 0}:${i}`, stmt: { from: r.offset, text: r.sql } };
  }, [tab.run, tab.batch, tab.runSeq]);

  // 编辑器左侧的执行结果标记：每条执行过的语句在开头那一行标 ✓ / ✕
  const runMarks = useMemo((): RunMark[] => {
    // 还没执行的语句也给一个标记（不显示），这样从运行开始它的位置就跟着编辑移动
    const status = (k: BatchItem["run"]["kind"]): RunMarkStatus =>
      k === "done" ? "ok" : k === "error" ? "err" : k === "running" ? "running" : k === "cancelled" ? "cancelled" : k === "skipped" ? "skipped" : "pending";
    const word: Record<RunMarkStatus, string> = {
      pending: "",
      ok: t("history.status.ok"),
      err: t("history.status.err"),
      running: t("editor.markRunning"),
      cancelled: t("history.status.cancel"),
      skipped: t("batch.skipped"),
    };
    const preview = (sql: string) => {
      const line = sql.trim().split("\n")[0];
      return line.length > 60 ? `${line.slice(0, 60)}…` : line;
    };
    const seq = tab.runSeq ?? 0;
    if (tab.batch) {
      return tab.batch.items.map((it, i) => {
        const s = status(it.run.kind);
        return { key: `${seq}:${i}`, from: it.offset, status: s, title: `${i + 1}. ${preview(it.sql)} — ${word[s]}` };
      });
    }
    if (tab.runAt == null || tab.run.kind === "idle") return [];
    const s = status(tab.run.kind);
    return [{ key: `${seq}:0`, from: tab.runAt, status: s, title: word[s] }];
  }, [tab.batch, tab.run.kind, tab.runAt, tab.runSeq, t]);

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
      <div className="relative z-[6] flex h-[46px] shrink-0 items-center gap-2 bg-surf px-3.5">
        <ContextPicker tab={tab} />
        <span className="mx-0.5 h-5 w-px bg-bd" />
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
          runMarks={runMarks}
          completion={completion}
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

/** 关闭标签页并清掉它在各功能模块里的状态（标签上的 × 和 ⌘W 共用） */
export function closeTabFully(id: string) {
  forgetEditorState(id);
  clearPending(id);
  forgetDesigner(id);
  forgetMongoTab(id);
  actions.closeTab(id);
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
        ) : conn?.engine === "mongo" ? (
          <MongoPane key={tab.id} tab={tab} conn={conn} />
        ) : (
          <QueryPane key={tab.id} tab={tab} />
        )}
      </div>
    </div>
  );
}
