import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT, type Locale, type T } from "@/i18n";
import { api } from "@/lib/api";
import { ENV_COLOR } from "@/lib/env";
import { formatInt } from "@/lib/format";
import { highlight } from "@/lib/sqlHighlight";
import type { HistoryEntry, HistoryFilter, HistoryPage } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import { insertIntoEditor } from "@/features/editor/SqlEditor";
import { prefillRedisConsole } from "@/features/redis/RedisPane";
import { parseFindCommand } from "@/features/mongo/shell";
import { prefillMongoQuery } from "@/features/mongo/state";
import { CopyButton } from "@/features/table/StructureViews";
import { useGeneral } from "@/settings/general";
import { actions, getState, useStore } from "@/store";

const FILTERS: HistoryFilter[] = ["all", "ok", "fail", "saved"];
const BCP47: Record<Locale, string> = { "zh-Hans": "zh-CN", "zh-Hant": "zh-TW", en: "en-US" };
const BTN = "h-8 rounded-lg border border-bd bg-transparent px-3 text-tx hover:bg-sel/60 disabled:opacity-45 disabled:hover:bg-transparent";

/** 不到 10 ms 的保留一位小数（Redis 命令常常不到 1 ms） */
function fmtMs(ms: number) {
  return ms < 10 ? String(Math.round(ms * 10) / 10) : String(Math.round(ms));
}

function metaText(e: HistoryEntry, t: T, locale: Locale) {
  const ms = fmtMs(e.elapsedMs);
  if (e.status === "cancel") return t("history.cancelled", { s: (e.elapsedMs / 1000).toFixed(1) });
  const mongo = e.engine === "mongo";
  if (e.status === "ok" && e.rows != null) return t(mongo ? "history.docs" : "result.rows", { n: formatInt(e.rows, locale), ms });
  if (e.status === "ok" && e.affected != null) return t(mongo ? "history.docsModified" : "history.affected", { n: formatInt(e.affected, locale), ms });
  return t("result.ms", { ms });
}

const startOfDay = (ms: number) => new Date(new Date(ms).toDateString()).getTime();

function dayText(at: number, t: T, locale: Locale) {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(at)) / 86_400_000);
  if (days === 0) return t("history.today");
  if (days === 1) return t("history.yesterday");
  const sameYear = new Date(at).getFullYear() === new Date().getFullYear();
  return new Date(at).toLocaleDateString(BCP47[locale], { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
}

function timeText(at: number, locale: Locale) {
  return new Date(at).toLocaleTimeString(BCP47[locale], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** 列表里显示的一行：跳过开头的注释行 */
function firstLine(sql: string) {
  return sql.split("\n").find((l) => l.trim() && !l.trim().startsWith("--"))?.trim() ?? sql.trim();
}

const dbText = (e: HistoryEntry) => (e.engine === "redis" ? `db${e.database || "0"}` : e.database);

const STATUS_DOT = { ok: "var(--ac)", err: "var(--prod)", cancel: "var(--mu)" } as const;
const STATUS_CHIP = {
  ok: "bg-ac-soft text-ac-text",
  err: "bg-prod-soft text-prod",
  cancel: "bg-side text-mu",
} as const;

export function HistoryPane() {
  const t = useT();
  const locale = useLocale();
  const general = useGeneral();
  const rev = useStore((s) => s.history.rev);
  const conns = useStore((s) => s.conns);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [connId, setConnId] = useState<string | null>(null);
  const [connMenu, setConnMenu] = useState(false);
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 输入停顿 150 ms 再查；筛选和新记录立即刷新
  useEffect(() => {
    let live = true;
    const timer = setTimeout(
      () => {
        api
          .historyList({ q, status: filter, connId })
          .then((p) => live && setPage(p))
          .catch(() => {});
      },
      q ? 150 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, filter, connId, rev, reload]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const items = useMemo(() => page?.items ?? [], [page]);
  const sel = items.find((e) => e.id === selId) ?? items[0] ?? null;

  // 选中行滚进可见区域（键盘上下移动时）
  useEffect(() => {
    if (sel) listRef.current?.querySelector(`[data-id="${sel.id}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      if (e.key === "Escape" && !connMenu) {
        if (document.activeElement === searchRef.current && q) setQ("");
        else actions.closeHistory();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [q, connMenu]);

  const move = (delta: number) => {
    if (!items.length) return;
    const i = sel ? items.indexOf(sel) : -1;
    const next = items[Math.min(items.length - 1, Math.max(0, i + delta))];
    setSelId(next.id);
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" && sel) {
      e.preventDefault();
      openEntry(sel);
    }
  };

  // 按天分组
  const rows: ({ head: string } | { entry: HistoryEntry })[] = [];
  let lastDay = "";
  for (const e of items) {
    const day = dayText(e.at, t, locale);
    if (day !== lastDay) rows.push({ head: day });
    lastDay = day;
    rows.push({ entry: e });
  }

  const connName = connId ? (conns.find((c) => c.id === connId)?.name ?? items[0]?.connName ?? "") : t("history.allConns");

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section aria-label={t("history.title")} className="flex w-[470px] shrink-0 flex-col border-r border-bd bg-side">
        <div className="flex flex-col gap-2.5 border-b border-bd p-3.5">
          <div className="flex items-center gap-2">
            <h1 className="m-0 text-[15px] font-semibold">{t("history.title")}</h1>
            <span className="rounded bg-bg px-1.5 py-px font-mono text-[11px] text-mu">⌘Y</span>
            <span className="ml-auto text-xs text-mu">{page ? t("history.total", { n: formatInt(page.total, locale) }) : ""}</span>
          </div>
          <label htmlFor="history-search" className="sr-only">
            {t("history.searchLabel")}
          </label>
          <input
            id="history-search"
            ref={searchRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") onListKey(e);
            }}
            placeholder={t("history.search")}
            className="h-8 rounded-lg border border-bd bg-surf px-2.5 text-tx outline-none placeholder:text-mu focus:border-ac"
          />
          <div className="relative flex flex-wrap gap-1.5">
            {FILTERS.map((f) => {
              const on = f === filter;
              return (
                <button
                  key={f}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setFilter(f)}
                  className={cn(
                    "h-[26px] rounded-[13px] border px-2.5 text-xs",
                    on ? "border-ac bg-ac-soft text-tx" : "border-bd bg-transparent text-mu hover:text-tx",
                  )}
                >
                  {t(`history.filter.${f}`)}
                </button>
              );
            })}
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={connMenu}
              onClick={() => setConnMenu((v) => !v)}
              className={cn(
                "h-[26px] max-w-[180px] truncate rounded-[13px] border px-2.5 text-xs",
                connId ? "border-ac bg-ac-soft text-tx" : "border-bd bg-transparent text-mu hover:text-tx",
              )}
            >
              {connName} ▾
            </button>
            {connMenu && (
              <ConnMenu
                current={connId}
                onPick={(id) => {
                  setConnId(id);
                  setConnMenu(false);
                }}
                onClose={() => setConnMenu(false)}
              />
            )}
          </div>
        </div>

        <div ref={listRef} tabIndex={-1} onKeyDown={onListKey} className="min-h-0 flex-1 overflow-auto px-2 py-1.5 outline-none">
          {!general.history && <div className="mx-2 my-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-text">{t("history.off")}</div>}
          {page && page.matched === 0 && page.total > 0 && <div className="px-2 py-6 text-center text-mu">{t("history.noMatch")}</div>}
          {rows.map((r) =>
            "head" in r ? (
              <div key={"h" + r.head} className="px-2 pt-3 pb-1.5 text-[11px] font-semibold text-mu">
                {r.head}
              </div>
            ) : (
              <HistoryRow key={r.entry.id} e={r.entry} on={r.entry.id === sel?.id} onPick={() => setSelId(r.entry.id)} />
            ),
          )}
          {page && page.matched > items.length && (
            <div className="px-2 py-3 text-center text-xs text-mu">{t("history.more", { n: formatInt(items.length, locale) })}</div>
          )}
        </div>
        <div className="border-t border-bd px-3.5 py-2.5 text-[11.5px] text-mu">{t("history.footer")}</div>
      </section>

      {sel ? (
        <Detail
          key={sel.id}
          e={sel}
          onChanged={() => setReload((n) => n + 1)}
          onDeleted={() => {
            const i = items.indexOf(sel);
            setSelId((items[i + 1] ?? items[i - 1])?.id ?? null);
            setReload((n) => n + 1);
          }}
        />
      ) : (
        <main className="flex flex-1 flex-col items-center justify-center gap-1.5 text-mu">
          {page && page.total === 0 && (
            <>
              <div className="text-[15px] font-semibold text-tx">{t("history.empty")}</div>
              <div>{t("history.emptyHint")}</div>
            </>
          )}
        </main>
      )}
    </div>
  );
}

function HistoryRow({ e, on, onPick }: { e: HistoryEntry; on: boolean; onPick: () => void }) {
  const t = useT();
  const locale = useLocale();
  const conn = useStore((s) => s.conns.find((c) => c.id === e.connId));
  return (
    <button
      type="button"
      data-id={e.id}
      onClick={onPick}
      onDoubleClick={() => openEntry(e)}
      className={cn("mb-0.5 flex w-full gap-2.5 rounded-lg border-none px-2.5 py-[9px] text-left text-tx", on ? "bg-sel" : "hover:bg-sel/50")}
    >
      <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: STATUS_DOT[e.status] }} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate font-mono text-[12.5px] whitespace-nowrap">{firstLine(e.sql)}</span>
        <span className="flex items-center gap-1.5 text-[11.5px] text-mu">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: ENV_COLOR[conn?.env ?? e.env] }} />
          {e.source && (
            <span title={e.source} className="shrink-0 rounded-[4px] border border-ac/50 px-[4px] text-[9.5px] leading-[14px] font-semibold text-ac-text">
              AI
            </span>
          )}
          <span className="truncate">
            {conn?.name ?? e.connName} · {timeText(e.at, locale)} · {metaText(e, t, locale)}
          </span>
        </span>
      </span>
      {e.saved && (
        <span className="flex h-[18px] shrink-0 items-center self-start rounded bg-ac-soft px-1.5 text-[10.5px] text-ac-text">
          {t("history.saved")}
        </span>
      )}
    </button>
  );
}

/** MongoDB 历史里的集合名：db.devices.… 或 db.getCollection("x").… */
function mongoColl(cmd: string): string | null {
  const m = /^\s*db\.(?:getCollection\(\s*"((?:[^"\\]|\\.)*)"\s*\)|([A-Za-z_$][\w$]*))\./.exec(cmd);
  if (!m) return null;
  if (m[2]) return m[2];
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return null;
  }
}

/** 在新标签打开：SQL 开查询标签；Redis 命令填进该连接 Redis 标签的命令行；MongoDB 查询打开集合并填好条件 */
function openEntry(e: HistoryEntry) {
  const conn = getState().conns.find((c) => c.id === e.connId);
  if (!conn) return;
  if (conn.engine === "mongo") {
    const find = parseFindCommand(e.sql);
    const coll = find?.collection ?? mongoColl(e.sql);
    if (!e.database || !coll) {
      actions.openQueryTab(conn.id);
      return;
    }
    const tabId = actions.openCollection(conn.id, e.database, coll, "docs");
    if (find) {
      prefillMongoQuery(tabId, e.database, coll, {
        filter: find.filter,
        projection: find.projection,
        sort: find.sort,
        limit: find.limit === null ? "" : String(find.limit),
      });
    }
  } else if (conn.engine === "redis") {
    prefillRedisConsole(conn.id, e.sql);
    actions.openQueryTab(conn.id);
  } else {
    // 在当时执行的库里打开（MySQL 的库名在 SQL 里写明，用连接的默认库）
    actions.openSqlTab(conn.id, e.sql, conn.engine === "postgres" && e.database ? e.database : null);
  }
}

function Detail({ e, onChanged, onDeleted }: { e: HistoryEntry; onChanged: () => void; onDeleted: () => void }) {
  const t = useT();
  const locale = useLocale();
  const conn = useStore((s) => s.conns.find((c) => c.id === e.connId));
  // “当前编辑器”：历史页下面那个查询标签（Redis 标签和表标签没有 SQL 编辑器）
  const target = useStore((s) => {
    const tab = s.tabs.find((x) => x.id === s.activeTabId);
    const engine = tab && s.conns.find((c) => c.id === tab.connId)?.engine;
    return tab && !tab.table && !tab.designer && engine !== "redis" && engine !== "mongo" ? tab : null;
  });
  const redis = e.engine === "redis";
  const mongo = e.engine === "mongo";

  const insert = () => {
    if (!target) return;
    const doc = insertIntoEditor(target.id, e.sql);
    actions.setSql(target.id, doc ?? (target.sql ? `${target.sql.replace(/\s*$/, "")}\n${e.sql}` : e.sql));
    actions.selectTab(target.id);
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <div className="flex flex-col gap-2.5 border-b border-bd bg-surf px-[22px] py-[18px]">
        <div className="flex items-center gap-2.5">
          <span className={cn("rounded-[5px] px-2 py-0.5 text-[11px] font-semibold", STATUS_CHIP[e.status])}>
            {t(`history.status.${e.status}`)}
          </span>
          <b className="font-semibold">
            {dayText(e.at, t, locale)} {timeText(e.at, locale)}
          </b>
          {e.source && <span className="rounded-[5px] bg-ac-soft px-2 py-0.5 text-[11px] font-semibold text-ac-text">{e.source}</span>}
        </div>
        <div className="flex flex-wrap gap-x-[22px] gap-y-1 text-mu">
          <span className="flex items-center gap-1.5">
            <span className="size-[7px] rounded-full" style={{ background: ENV_COLOR[conn?.env ?? e.env] }} />
            {conn?.name ?? e.connName}
          </span>
          {e.database && <span>{dbText(e)}</span>}
          <span>{metaText(e, t, locale)}</span>
        </div>
      </div>

      <div className="mx-[22px] mt-4 min-h-0 flex-1 overflow-auto rounded-[10px] border border-bd bg-surf py-3 font-mono text-[13px] leading-[22px] select-text">
        {e.sql.split("\n").map((line, i) => (
          <div key={i} className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-3.5 text-right text-gutter select-none">{i + 1}</span>
            <span>{redis ? <RedisLine line={line} /> : mongo ? line : highlight(line)}</span>
          </div>
        ))}
      </div>

      {e.truncated && <div className="mx-[22px] mt-3 text-[12.5px] text-mu">{t("history.truncated")}</div>}

      {e.error && (
        <div className="mx-[22px] mt-3 rounded-lg bg-prod-soft px-3.5 py-2.5 font-mono text-[12.5px] break-words text-prod select-text">{e.error}</div>
      )}

      <div className="flex flex-wrap items-center gap-2 px-[22px] py-4">
        <button
          type="button"
          disabled={!conn || e.truncated}
          title={!conn ? t("history.connGone") : e.truncated ? t("history.truncated") : undefined}
          onClick={() => openEntry(e)}
          className="h-8 rounded-lg bg-ac px-3.5 font-semibold text-on-ac disabled:opacity-45"
        >
          {t("history.open")}
        </button>
        {!redis && !mongo && (
          <button
            type="button"
            disabled={!target || e.truncated}
            title={e.truncated ? t("history.truncated") : target ? undefined : t("history.insertNone")}
            onClick={insert}
            className={BTN}
          >
            {t("history.insert")}
          </button>
        )}
        <CopyButton text={e.sql} label={t("history.copy")} className={BTN} />
        <button
          type="button"
          onClick={() => void api.historySetSaved(e.id, !e.saved).then(onChanged)}
          className={BTN}
        >
          {e.saved ? t("history.unsave") : t("history.save")}
        </button>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => void api.historyDelete(e.id).then(onDeleted)}
          className="h-8 rounded-lg px-3 text-mu hover:bg-sel/60 hover:text-tx"
        >
          {t("history.delete")}
        </button>
      </div>
    </main>
  );
}

function RedisLine({ line }: { line: string }) {
  const m = line.match(/^(\s*)(\S+)(.*)$/);
  if (!m) return <>{line}</>;
  return (
    <>
      {m[1]}
      <span className="text-kw">{m[2]}</span>
      {m[3]}
    </>
  );
}

function ConnMenu({ current, onPick, onClose }: { current: string | null; onPick: (id: string | null) => void; onClose: () => void }) {
  const t = useT();
  const conns = useStore((s) => s.conns);
  useEffect(() => {
    const close = () => onClose();
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [onClose]);
  const item = (id: string | null, label: string, env?: keyof typeof ENV_COLOR) => (
    <button
      key={id ?? ""}
      type="button"
      role="menuitemradio"
      aria-checked={current === id}
      onClick={() => onPick(id)}
      className={cn("flex h-7 w-full items-center gap-2 rounded-md px-2 text-left", current === id ? "bg-sel" : "hover:bg-sel/60")}
    >
      {env ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: ENV_COLOR[env] }} /> : <span className="w-1.5" />}
      <span className="truncate">{label}</span>
    </button>
  );
  return (
    <div
      role="menu"
      onMouseDown={(e) => e.stopPropagation()}
      className="absolute top-[30px] right-0 z-50 max-h-[320px] w-[220px] overflow-auto rounded-[10px] border border-bd bg-menu p-1.5 shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px]"
    >
      {item(null, t("history.allConns"))}
      {conns.map((c) => item(c.id, c.name, c.env))}
    </div>
  );
}
