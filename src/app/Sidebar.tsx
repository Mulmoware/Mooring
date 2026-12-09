import { useEffect, useMemo, useRef, useState } from "react";
import { allTranslations, useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { envShort } from "@/lib/env";
import type { Env } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import { qualifiedName } from "@/lib/format";
import { EngineIcon } from "@/components/EngineIcon";
import { actions, engineOf, getState, metaKey, useStore, vaultKey, type ConnState } from "@/store";
import { KeyIcon, SyncIcon, VaultIcon } from "@/features/connections/opParts";
import { OpSyncToast } from "@/features/connections/OpSyncToast";
import { ConnTree, Label, prefetchForFilter, treeHit, type TableMenuTarget } from "./ObjectTree";
import { hasUpdate, useUpdate } from "@/features/update/update";

const OPEN = "M6 9l6 6 6-6";
const SHUT = "M9 6l6 6-6 6";
const GROUP_ICON = "M3 7h6l2 2h10v10H3z";
const SORTS = ["nav.sort.manual", "nav.sort.name", "nav.sort.recent"] as const;
const DRAG_TYPE = "application/x-mooring-connection";
/** 第一个连接没选分组时自动建的“默认”分组，名字随当时的界面语言 */
const DEFAULT_GROUPS = new Set(allTranslations("group.default"));

/** 最近使用顺序（本次运行期间） */
const recent = new Map<string, number>();

// 侧边栏宽度可以拖动调整，记在本机
const WIDTH_KEY = "mooring.sidebar.width";
const WIDTH_DEFAULT = 264;
const WIDTH_MIN = 220;
const WIDTH_MAX = 520;
const clampWidth = (w: number) => Math.round(Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, w)));
function savedWidth() {
  const w = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(w) && w > 0 ? clampWidth(w) : WIDTH_DEFAULT;
}

/** 右边缘的拖动条：拖动改宽度，双击恢复默认，键盘左右键也能调 */
function ResizeHandle({ width, onWidth }: { width: number; onWidth: (w: number, save: boolean) => void }) {
  const t = useT();
  const drag = useRef<{ x: number; w: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("nav.resize")}
      aria-valuenow={width}
      aria-valuemin={WIDTH_MIN}
      aria-valuemax={WIDTH_MAX}
      tabIndex={0}
      title={t("nav.resizeHint")}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: width };
        document.body.style.cursor = "col-resize";
      }}
      onPointerMove={(e) => {
        if (drag.current) onWidth(clampWidth(drag.current.w + e.clientX - drag.current.x), false);
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        onWidth(clampWidth(drag.current.w + e.clientX - drag.current.x), true);
        drag.current = null;
        document.body.style.cursor = "";
      }}
      onLostPointerCapture={() => {
        drag.current = null;
        document.body.style.cursor = "";
      }}
      onDoubleClick={() => onWidth(WIDTH_DEFAULT, true)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft") onWidth(clampWidth(width - step), true);
        else if (e.key === "ArrowRight") onWidth(clampWidth(width + step), true);
        else return;
        e.preventDefault();
      }}
      className="group absolute top-0 -right-[3px] bottom-0 z-10 w-[6px] cursor-col-resize outline-none"
    >
      <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-ac group-focus-visible:bg-ac group-active:bg-ac" />
    </div>
  );
}
let recentSeq = 0;

function Chevron({ open, opacity = 1 }: { open: boolean; opacity?: number }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="2" aria-hidden className="shrink-0" style={{ opacity }}>
      <path d={open ? OPEN : SHUT} />
    </svg>
  );
}

function FolderIcon({ color = "var(--mu)" }: { color?: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" aria-hidden className="shrink-0">
      <path d={GROUP_ICON} />
    </svg>
  );
}

/** 状态点：已连接绿、连接中黄色闪烁、未连接空心、失败红 */
/** 在对象树的库 / schema / 表上新建查询：直接定位到那个库（MySQL 的库在 schema 层） */
function newQueryIn(m: TableMenuTarget) {
  if (engineOf(m.connId) === "mysql") actions.openQueryTab(m.connId, true, m.schema, null);
  else actions.openQueryTab(m.connId, true, m.db, m.schema);
}

export function StatusDot({ c, t }: { c: ConnState; t: T }) {
  const style =
    c.status === "on"
      ? { background: "var(--ok)", border: "2px solid var(--ok)" }
      : c.status === "connecting"
        ? { background: "var(--busy)", border: "2px solid var(--busy)" }
        : c.status === "error"
          ? { background: "var(--prod)", border: "2px solid var(--prod)" }
          : { background: "transparent", border: "2px solid var(--mu)" };
  return (
    <span
      role="img"
      aria-label={t(`nav.state.${c.status}`)}
      title={t(`nav.state.${c.status}`)}
      className={cn(
        "box-border size-[9px] shrink-0 rounded-full",
        c.status === "connecting" && "motion-safe:animate-[status-pulse_1.2s_ease-in-out_infinite]",
      )}
      style={style}
    />
  );
}

/** 行尾：平时显示数据库类型的 logo，失败时显示「重试」 */
function meta(c: ConnState, t: T) {
  if (c.status === "error") return { text: t("nav.retry"), cls: "text-prod", fg: "text-mu" };
  return { text: null, cls: "", fg: c.status === "off" ? "text-mu" : "text-tx" };
}

/** 生产 / 预发布 / 测试 环境在名字后面加个小标签；本地和开发不加 */
export function EnvChip({ env, t }: { env: Env; t: T }) {
  if (env !== "prod" && env !== "pre" && env !== "test") return null;
  const style =
    env === "prod"
      ? { background: "var(--prod-soft)", color: "var(--prod)" }
      : { background: "var(--warn-soft)", color: "var(--warn-text)" };
  return (
    <span className="shrink-0 rounded px-1.5 py-px text-[10.5px] font-semibold" style={style}>
      {envShort(env, t)}
    </span>
  );
}

/**
 * 连接名太长时截掉中间，保留开头和结尾：多个实例的名字常常只有结尾不同（…-replica-ap-southeast-1）。
 * 放得下时完整显示；放不下时只有前半段出现省略号。
 */
function MidName({ name, className, q }: { name: string; className?: string; q?: string }) {
  // 筛选时匹配的部分高亮，这时不做中间省略
  if (q && name.toLowerCase().includes(q)) return <Label text={name} q={q} className={cn("truncate", className)} />;
  const tail = name.length > 14 ? Math.min(10, Math.floor(name.length * 0.4)) : 0;
  if (!tail) return <span className={cn("truncate", className)}>{name}</span>;
  return (
    <span className={cn("flex min-w-0", className)}>
      <span className="truncate">{name.slice(0, -tail)}</span>
      <span className="shrink-0 whitespace-pre">{name.slice(-tail)}</span>
    </span>
  );
}

type Menu =
  | { kind: "conn"; id: string; x: number; y: number; confirm: boolean }
  | ({ kind: "table" } & TableMenuTarget & { table: string })
  | ({ kind: "schema" } & TableMenuTarget)
  | { kind: "group"; name: string; x: number; y: number; empty: boolean };

export function Sidebar() {
  const t = useT();
  const conns = useStore((s) => s.conns);
  const allGroups = useStore((s) => s.groups);
  const historyOpen = useStore((s) => s.history.open);
  const opVaults = useStore((s) => s.opVaults);
  const opSync = useStore((s) => s.opSync);
  const ai = useStore((s) => s.ai);
  const upd = useUpdate().phase;
  const updateDot = hasUpdate(upd) && "info" in upd && upd.info ? t("about.available", { v: upd.info.version }) : "";
  const activeConnId = useStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab && !tab.table && !tab.designer ? tab.connId : undefined;
  });
  const expanded = useStore((s) => s.expanded);
  const databases = useStore((s) => s.databases);
  const schemas = useStore((s) => s.schemas);
  const tables = useStore((s) => s.tables);
  const mongoDbs = useStore((s) => s.mongoDbs);
  const mongoColls = useStore((s) => s.mongoColls);
  const [width, setWidth] = useState(savedWidth);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(0);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<Menu | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(""), 3000);
    return () => clearTimeout(id);
  }, [notice]);

  const q = filter.trim().toLowerCase();
  // 筛选时取一下已连接的库里的表，没展开过的表也能搜到
  useEffect(() => {
    if (!q) return;
    const id = setTimeout(() => void prefetchForFilter(), 200);
    return () => clearTimeout(id);
  }, [q]);
  /** 连接名或地址匹配：照常显示；否则看库 / 表有没有匹配 */
  const nameHit = (c: ConnState) => c.name.toLowerCase().includes(q) || c.host.toLowerCase().includes(q);
  const groups = useMemo(() => {
    const meta = { databases, schemas, tables, mongoDbs, mongoColls };
    const list = conns.filter((c) => !q || nameHit(c) || treeHit(meta, c, q));
    if (sort === 1) list.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 2) list.sort((a, b) => (recent.get(b.id) ?? 0) - (recent.get(a.id) ?? 0));
    const names = [...allGroups];
    for (const c of conns) if (!names.includes(c.group)) names.push(c.group);
    // 筛选时隐藏没有匹配项的分组；不筛选时空分组也显示。
    // 只有一种例外：一个连接都没有时不列“默认”分组（删完最后一个连接后会剩下它），用户自己建的分组照常显示
    return names
      .map((name) => [name, list.filter((c) => c.group === name)] as const)
      .filter(([name, items]) => (q ? items.length > 0 : conns.length > 0 || !DEFAULT_GROUPS.has(name)));
  }, [conns, allGroups, q, sort, databases, schemas, tables, mongoDbs, mongoColls]);

  const open = (c: ConnState) => {
    recent.set(c.id, ++recentSeq);
    actions.openQueryTab(c.id);
    actions.expand(metaKey(c.id));
  };

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      setNotice(errorText(toAppError(e), t));
    }
  };

  const removeConn = (id: string) =>
    run(async () => {
      for (const tab of getState().tabs.filter((x) => x.connId === id)) actions.closeTab(tab.id);
      await api.deleteConnection(id);
      await actions.loadConnections();
    });

  // 新建分组：回车或失焦确认，Esc 取消；名字为空时直接放弃
  const commitGroup = () => {
    const name = (draft ?? "").trim();
    setDraft(null);
    if (name) void run(() => actions.addGroup(name));
  };

  const dropProps = (group: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dropTarget !== group) setDropTarget(group);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget((g) => (g === group ? null : g));
    },
    onDrop: (e: React.DragEvent) => {
      const id = e.dataTransfer.getData(DRAG_TYPE);
      setDropTarget(null);
      if (id) {
        e.preventDefault();
        void run(() => actions.moveConnection(id, group));
      }
    },
  });

  const rowBase = "flex min-h-7 w-full shrink-0 items-center gap-2 rounded-[7px] py-[5px] pr-2 text-left";

  return (
    <nav style={{ width }} className="relative flex shrink-0 flex-col border-r border-chrome-line bg-chrome">
      <ResizeHandle
        width={width}
        onWidth={(w, save) => {
          setWidth(w);
          if (save) localStorage.setItem(WIDTH_KEY, String(w));
        }}
      />
      <div className="flex flex-col gap-2 border-b border-chrome-line px-2.5 pt-3 pb-2">
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => actions.openDialog()}
            className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-ac font-semibold text-on-ac"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
              <path d="M12 5v14M5 12h14" />
            </svg>
            {t("nav.newConnection")}
          </button>
          <button
            type="button"
            onClick={() => setDraft("")}
            title={t("nav.newGroup")}
            aria-label={t("nav.newGroup")}
            className="flex h-8 w-9 items-center justify-center rounded-lg border border-bd bg-surf text-tx"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
              <path d={GROUP_ICON} />
              <path d="M12 12v5M9.5 14.5h5" />
            </svg>
          </button>
        </div>
        <div className="flex gap-1.5">
          <label htmlFor="navFilter" className="sr-only">
            {t("nav.filterLabel")}
          </label>
          <input
            id="navFilter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.preventDefault();
                setFilter("");
              }
            }}
            placeholder={t("nav.filter")}
            className="h-[30px] min-w-0 flex-1 rounded-lg border border-bd bg-surf px-2.5 text-tx outline-none placeholder:text-mu focus:border-ac"
          />
          <button
            type="button"
            onClick={() => setSort((s) => (s + 1) % SORTS.length)}
            aria-label={t("nav.sortToggle")}
            className="h-[30px] rounded-lg border border-bd bg-surf px-2.5 whitespace-nowrap text-tx"
          >
            {t("nav.sort", { mode: t(SORTS[sort]) })}
          </button>
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-0.5 overflow-auto px-2.5 py-2">
        {draft !== null && (
          <div className="flex shrink-0 items-center gap-1.5 px-1.5 py-1">
            <FolderIcon color="var(--ac)" />
            <label htmlFor="newGroup" className="sr-only">
              {t("nav.groupNameLabel")}
            </label>
            <input
              id="newGroup"
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Enter") commitGroup();
                if (e.key === "Escape") setDraft(null);
              }}
              onBlur={commitGroup}
              placeholder={t("nav.groupNamePh")}
              className="h-7 min-w-0 flex-1 rounded-md border border-ac bg-surf px-2 font-semibold text-tx outline-none placeholder:font-normal placeholder:text-mu"
            />
          </div>
        )}

        {q && conns.length > 0 && groups.length === 0 && (
          <div className="flex flex-col gap-1 px-2 py-6 text-center leading-relaxed">
            <span className="text-tx">{t("nav.noMatch", { q: filter.trim() })}</span>
            <span className="text-xs text-mu">{t("nav.noMatchHint")}</span>
          </div>
        )}

        {conns.length === 0 && draft === null && groups.length === 0 && (
          <div className="px-2 py-6 text-center leading-relaxed text-mu">
            {t("nav.empty1")}
            <br />
            {t("nav.empty2")}
          </div>
        )}

        {groups.map(([group, list]) => {
          const gOpen = !collapsed[group] || !!q;
          const vault = opVaults.find((v) => v.group === group);
          const syncing = !!vault && opSync.running.includes(vaultKey(vault));
          const on = list.filter((c) => c.status === "on").length;
          const empty = conns.every((c) => c.group !== group);
          return (
            <div
              key={group}
              {...dropProps(group)}
              className={cn("flex flex-col gap-0.5 rounded-[8px]", dropTarget === group && "bg-ac-soft/60 outline-1 outline-ac outline-dashed")}
            >
              <div className="group/g relative flex items-center">
              <button
                type="button"
                onClick={() => setCollapsed((s) => ({ ...s, [group]: !s[group] }))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ kind: "group", name: group, x: e.clientX, y: e.clientY, empty });
                }}
                className={cn(rowBase, "pl-1.5 font-semibold text-tx hover:bg-sel/60", vault && "pr-8")}
              >
                <Chevron open={gOpen} />
                {vault ? <VaultIcon className="text-kw" /> : <FolderIcon />}
                <span className="truncate">{group}</span>
                <span className={cn("ml-auto text-[11px] font-normal whitespace-nowrap", syncing ? "text-kw" : "text-mu")}>
                  {syncing ? t("op.syncing") : empty ? t("nav.groupEmptyMeta") : t("nav.groupConnected", { on, total: list.length })}
                </span>
              </button>
              {/* 关联了 1Password 保险库的分组：同步按钮 */}
              {vault && (
                <button
                  type="button"
                  disabled={syncing || !!vault.pendingUnlink}
                  onClick={() => void actions.syncOpVaults(vault)}
                  title={t("op.syncFrom")}
                  aria-label={t("op.syncVault", { name: vault.vaultName })}
                  className={cn(
                    "absolute right-1 flex size-[22px] items-center justify-center rounded-md",
                    syncing ? "bg-kw-soft text-kw" : "text-mu hover:bg-sel hover:text-tx",
                  )}
                >
                  <SyncIcon spinning={syncing} />
                </button>
              )}
              </div>
              {gOpen && empty && (
                <div className="py-[5px] pr-2 pl-5 text-xs leading-snug text-mu">{t("nav.groupEmptyHint")}</div>
              )}
              {gOpen &&
                list.map((c) => {
                  const m = meta(c, t);
                  // Redis 没有对象树，点开后在右侧的键浏览面板里看
                  const hasTree = c.engine !== "redis";
                  // 只是库 / 表匹配筛选词时，强制展开，只显示匹配的部分
                  const treeQ = q && !nameHit(c) ? q : "";
                  const treeOpen = hasTree && (!!treeQ || (expanded[metaKey(c.id)] ?? false));
                  return (
                    <div key={c.id} className="contents">
                    <button
                      type="button"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(DRAG_TYPE, c.id);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onDragEnd={() => setDropTarget(null)}
                      title={c.status === "error" && c.error ? `${c.name}\n${errorText(c.error, t)}` : `${c.name}\n${c.user ? c.user + "@" : ""}${c.host}${c.srv || c.host.includes(",") ? "" : `:${c.port}`}${c.database ? "/" + c.database : ""}${c.op ? "\n" + t("op.sidebar", { vault: c.op.vaultName, title: c.op.title }) : ""}`}
                      onClick={() => open(c)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setMenu({ kind: "conn", id: c.id, x: e.clientX, y: e.clientY, confirm: false });
                      }}
                      className={cn(rowBase, "pl-5 font-medium hover:bg-sel/60", c.id === activeConnId && "bg-sel hover:bg-sel")}
                    >
                      <span
                        role="button"
                        aria-label={c.name}
                        aria-expanded={treeOpen}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (c.status === "on" && hasTree) actions.toggle(metaKey(c.id), false);
                          else open(c);
                        }}
                        className="-m-1 flex p-1"
                      >
                        <Chevron open={treeOpen && c.status === "on"} opacity={!hasTree ? 0 : c.status === "on" ? 1 : 0.35} />
                      </span>
                      <StatusDot c={c} t={t} />
                      <MidName name={c.name} className={m.fg} q={q} />
                      {c.op && (
                        <span role="img" aria-label={t("op.badge")} className="flex shrink-0">
                          <KeyIcon size={11} className="text-kw" />
                        </span>
                      )}
                      {opSync.added.includes(c.id) && (
                        <span className="shrink-0 rounded-[4px] bg-ac-soft px-[5px] text-[10px] font-semibold text-ac-text">{t("op.new")}</span>
                      )}
                      <EnvChip env={c.env} t={t} />
                      {ai.enabled && ai.access.includes(c.id) && (
                        <span
                          title={t("ai.badgeHint")}
                          className="shrink-0 rounded-[4px] border border-ac/50 px-[4px] text-[9.5px] leading-[14px] font-semibold text-ac-text"
                        >
                          AI
                        </span>
                      )}
                      {m.text === null ? (
                        <EngineIcon engine={c.engine ?? "postgres"} size="xs" className="ml-auto" />
                      ) : (
                        <span className={cn("ml-auto text-[11px] font-normal whitespace-nowrap", m.cls)}>{m.text}</span>
                      )}
                    </button>
                    {treeOpen && (
                      <ConnTree conn={c} q={treeQ} onTableMenu={(target) =>
                        setMenu(target.table === null ? { kind: "schema", ...target } : { kind: "table", ...target, table: target.table })
                      } />
                    )}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>

      <OpSyncToast />

      {notice && <div className="border-t border-chrome-line px-3.5 py-2 text-xs text-prod">{notice}</div>}

      <div className="flex gap-1.5 border-t border-chrome-line py-2 pr-2.5 pl-3.5">
        <button
          type="button"
          onClick={() => actions.openSettings()}
          className="flex h-7 flex-1 items-center gap-[7px] rounded-[7px] px-2 text-tx hover:bg-sel/60"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
            <circle cx="12" cy="12" r="3" />
            <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" />
          </svg>
          {t("nav.settings")}
          {updateDot && <span title={updateDot} aria-label={updateDot} className="size-1.5 rounded-full bg-ac" />}
          <span className="ml-auto font-mono text-[11px] text-mu">⌘,</span>
        </button>
        <button
          type="button"
          aria-pressed={historyOpen}
          onClick={actions.toggleHistory}
          className={cn("flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-tx", historyOpen ? "bg-sel" : "hover:bg-sel/60")}
        >
          {t("nav.history")}
          <span className="font-mono text-[11px] text-mu">⌘Y</span>
        </button>
      </div>

      {menu && (
        <div
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 w-[220px] rounded-[10px] border border-bd bg-menu p-1.5 shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]"
          style={{ left: menu.x, top: menu.y }}
        >
          {menu.kind === "table" ? (
            <>
              <MenuItem
                label={t("tree.menu.openData")}
                onClick={() => (actions.openTableTab(menu.connId, menu.db, menu.schema, menu.table), setMenu(null))}
              />
              <MenuItem
                label={t("tree.menu.structure")}
                onClick={() => (actions.openTableTab(menu.connId, menu.db, menu.schema, menu.table, "columns"), setMenu(null))}
              />
              {!menu.view && (
                <MenuItem
                  label={t("tree.menu.design")}
                  onClick={() => (actions.openDesigner(menu.connId, menu.db, menu.schema, menu.table), setMenu(null))}
                />
              )}
              <MenuItem
                label={t("tree.menu.select")}
                onClick={() => (
                  actions.openSqlTab(menu.connId, `SELECT *\nFROM ${qualifiedName(menu.schema, menu.table, engineOf(menu.connId))}\nLIMIT 100;`, menu.db),
                  setMenu(null)
                )}
              />
              <MenuItem
                label={t("tree.menu.export")}
                onClick={() => {
                  const st = getState().structures[metaKey(menu.connId, menu.db, menu.schema, menu.table)];
                  actions.openExport({
                    connId: menu.connId,
                    label: `${menu.schema}.${menu.table}`,
                    table: {
                      database: menu.db,
                      schema: menu.schema,
                      name: menu.table,
                      filters: [],
                      sortColumn: null,
                      sortDesc: false,
                      estimate: st?.status === "ok" ? st.data.stats.rows : null,
                    },
                    baseName: menu.table,
                    scope: "table",
                  });
                  setMenu(null);
                }}
              />
              <MenuItem
                label={t("tree.menu.newTable")}
                onClick={() => (actions.openDesigner(menu.connId, menu.db, menu.schema, null), setMenu(null))}
              />
              <MenuItem label={t("nav.menu.newQuery")} onClick={() => (newQueryIn(menu), setMenu(null))} />
              <div className="my-1 h-px bg-line" />
              <MenuItem
                label={t("tree.menu.copyName")}
                onClick={() => (void navigator.clipboard.writeText(qualifiedName(menu.schema, menu.table, engineOf(menu.connId))), setMenu(null))}
              />
            </>
          ) : menu.kind === "schema" ? (
            <>
              <MenuItem label={t("nav.menu.newQuery")} onClick={() => (newQueryIn(menu), setMenu(null))} />
              <MenuItem
                label={t("tree.menu.newTable")}
                onClick={() => (actions.openDesigner(menu.connId, menu.db, menu.schema, null), setMenu(null))}
              />
            </>
          ) : menu.kind === "group" ? (
            <>
              <MenuItem
                label={t("nav.menu.newConnHere")}
                onClick={() => {
                  actions.openDialog(menu.name);
                  setMenu(null);
                }}
              />
              <div className="my-1 h-px bg-line" />
              <MenuItem
                danger
                disabled={!menu.empty}
                label={menu.empty ? t("nav.menu.deleteGroup") : t("nav.menu.groupNotEmpty")}
                onClick={() => {
                  void run(() => actions.removeGroup(menu.name));
                  setMenu(null);
                }}
              />
            </>
          ) : (
            <>
              <MenuItem label={t("nav.menu.newQuery")} onClick={() => (actions.openQueryTab(menu.id, true), setMenu(null))} />
              <MenuItem label={t("nav.menu.edit")} onClick={() => (actions.openEditDialog(menu.id), setMenu(null))} />
              <MenuItem label={t("nav.menu.refresh")} onClick={() => (actions.refreshTree(menu.id), setMenu(null))} />
              <MenuItem label={t("nav.menu.reconnect")} onClick={() => (void actions.connect(menu.id), setMenu(null))} />
              <MenuItem
                label={t("nav.menu.disconnect")}
                onClick={() => {
                  void run(() => actions.disconnect(menu.id));
                  setMenu(null);
                }}
              />
              <div className="my-1 h-px bg-line" />
              <MenuItem
                danger
                label={menu.confirm ? t("nav.menu.confirmDelete") : t("nav.menu.delete")}
                onClick={() => (menu.confirm ? (void removeConn(menu.id), setMenu(null)) : setMenu({ ...menu, confirm: true }))}
              />
            </>
          )}
        </div>
      )}
    </nav>
  );
}

function MenuItem({ label, onClick, danger, disabled }: { label: string; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-7 w-full items-center rounded-md px-2 text-left",
        danger ? "text-prod hover:bg-prod-soft" : "text-tx hover:bg-sel",
        disabled && "cursor-default text-mu opacity-70 hover:bg-transparent",
      )}
    >
      {label}
    </button>
  );
}
