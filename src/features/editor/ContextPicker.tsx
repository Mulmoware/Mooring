import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { actions, metaKey, useStore, type ConnState, type Tab } from "@/store";
import { EnvChip, StatusDot } from "@/app/Sidebar";

/** 只有 PostgreSQL 和 MySQL 在这里选；Redis、MongoDB 在各自面板的工具栏里选 */
const sqlConn = (c: ConnState) => c.engine === "postgres" || c.engine === "mysql";

function DbIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.9" aria-hidden>
      <ellipse cx="12" cy="6" rx="7" ry="2.6" />
      <path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6M5 12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6" />
    </svg>
  );
}

function Caret() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="2.4" aria-hidden className="shrink-0">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/** 某个连接的库：PostgreSQL 是数据库列表，MySQL 的库在对象树里是 schema 层 */
function useDatabases(conn: ConnState | undefined) {
  const dbs = useStore((s) => (conn ? s.databases[metaKey(conn.id)] : undefined));
  const myDbs = useStore((s) => (conn ? s.schemas[metaKey(conn.id, null)] : undefined));
  const on = conn?.status === "on";
  useEffect(() => {
    if (!conn || !on) return;
    if (conn.engine === "postgres") void actions.loadDatabases(conn.id);
    else void actions.loadSchemas(conn.id, null);
  }, [conn, on]);
  if (!conn || !on) return { list: [] as string[], current: null as string | null };
  if (conn.engine === "postgres") {
    return dbs?.status === "ok" ? { list: dbs.data.databases, current: dbs.data.current } : { list: [], current: null };
  }
  return { list: myDbs?.status === "ok" ? myDbs.data.map((s) => s.name) : [], current: conn.database || null };
}

function useSchemas(conn: ConnState | undefined, db: string | null) {
  const pg = conn?.engine === "postgres" && conn.status === "on";
  const sc = useStore((s) => (pg && conn ? s.schemas[metaKey(conn.id, db)] : undefined));
  useEffect(() => {
    if (pg && conn) void actions.loadSchemas(conn.id, db);
  }, [pg, conn, db]);
  return sc?.status === "ok" ? sc.data.map((s) => s.name) : [];
}

/**
 * 编辑器工具栏最左边：这个查询在哪个连接、哪个库（和 schema）里执行。
 * 每个标签各自记；切换只换执行位置，不会自动执行。⌘⇧K 打开。
 */
export function ContextPicker({ tab }: { tab: Tab }) {
  const t = useT();
  const conns = useStore((s) => s.conns);
  const conn = conns.find((c) => c.id === tab.connId);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  // 浮层里左边点中的连接（还没选库之前）
  const [hover, setHover] = useState<string>(tab.connId);
  const [hoverDb, setHoverDb] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const { current } = useDatabases(conn);
  const db = tab.database ?? current ?? conn?.database ?? "";
  const isPg = conn?.engine === "postgres";
  const curSchemas = useSchemas(conn, tab.database ?? null);
  const schema = tab.schema ?? (isPg ? (curSchemas.includes("public") ? "public" : curSchemas[0]) : undefined);

  // ⌘⇧K：打开 / 关上
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  useEffect(() => {
    if (!open) return;
    setQ("");
    setHover(tab.connId);
    setHoverDb(tab.database ?? null);
    const down = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", down);
    return () => window.removeEventListener("mousedown", down);
    // 只在打开时取当前值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const hc = conns.find((c) => c.id === hover);
  const { list: hDbs, current: hCurrent } = useDatabases(open ? hc : undefined);
  const hIsPg = hc?.engine === "postgres";
  const hDb = hoverDb ?? (hc?.id === tab.connId ? (tab.database ?? null) : null);
  const hSchemas = useSchemas(open && hIsPg ? hc : undefined, hDb);

  const needle = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const list = conns.filter(sqlConn).filter((c) => !needle || c.name.toLowerCase().includes(needle) || c.id === hover);
    const groups = new Map<string, ConnState[]>();
    for (const c of list) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
    return [...groups.entries()];
  }, [conns, needle, hover]);
  const match = (name: string) => !needle || name.toLowerCase().includes(needle) || hc?.name.toLowerCase().includes(needle);
  const dbList = hDbs.filter(match);
  const effDb = hDb ?? hCurrent ?? hc?.database ?? null;

  const pick = (connId: string, database: string | null, sch: string | null) => {
    actions.setTabTarget(tab.id, connId, database, sch);
    setOpen(false);
  };
  // 左边点连接：还没连上的先连
  const pickConn = (c: ConnState) => {
    setHover(c.id);
    setHoverDb(null);
    if (c.status === "off" || c.status === "error") void actions.connect(c.id);
  };

  const prod = conn?.env === "prod";
  const btn = "flex h-[30px] items-center gap-1.5 rounded-lg border px-2.5 text-tx";
  return (
    <div ref={box} className="relative flex items-center gap-1.5">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t("ctx.tip")}
        onClick={() => setOpen((o) => !o)}
        className={cn(btn, "max-w-[250px]", prod ? "border-prod bg-prod-soft/40" : "border-bd bg-surf", open && "bg-sel")}
      >
        {conn ? <StatusDot c={conn} t={t} /> : <span className="size-2 rounded-full border-2 border-mu" />}
        <span className="truncate font-mono text-[12.5px] font-medium">{conn?.name ?? "—"}</span>
        {conn && <EnvChip env={conn.env} t={t} />}
        <Caret />
      </button>
      {isPg !== undefined && (
        <button type="button" aria-haspopup="dialog" onClick={() => setOpen((o) => !o)} className={cn(btn, "border-bd bg-transparent")}>
          <DbIcon />
          <span className="max-w-[220px] truncate font-mono text-[12.5px]">
            {db || "—"}
            {isPg && schema && <span className="text-mu">.{schema}</span>}
          </span>
          <Caret />
        </button>
      )}
      {open && (
        <div
          role="dialog"
          aria-label={t("ctx.title")}
          className="absolute top-9 left-0 z-30 w-[460px] overflow-hidden rounded-xl border border-bd bg-surf/85 shadow-[0_16px_40px_rgba(40,32,20,.24)] backdrop-blur-xl backdrop-saturate-150"
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
        >
          <div className="border-b border-bd p-2">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label={t("ctx.search")}
              placeholder={t("ctx.search")}
              className="h-7 w-full rounded-[7px] border border-bd bg-surf px-2.5 text-[12.5px] text-tx outline-none focus:border-ac"
            />
          </div>
          <div className="flex h-[268px]">
            <div role="listbox" aria-label={t("ctx.conns")} className="w-[236px] shrink-0 overflow-auto border-r border-bd p-1.5">
              {rows.map(([g, list]) => (
                <div key={g}>
                  {g && <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-semibold text-mu">{g}</div>}
                  {list.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      aria-selected={c.id === hover}
                      onClick={() => pickConn(c)}
                      onDoubleClick={() => pick(c.id, null, null)}
                      className={cn(
                        "flex h-[30px] w-full items-center gap-[7px] rounded-[7px] px-2 text-left",
                        c.id === hover ? "bg-sel" : "hover:bg-sel/60",
                      )}
                    >
                      <StatusDot c={c} t={t} />
                      <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{c.name}</span>
                      <EnvChip env={c.env} t={t} />
                      <span className="shrink-0 text-[11px] text-mu">{c.engine === "mysql" ? "MySQL" : "PG"}</span>
                    </button>
                  ))}
                </div>
              ))}
              {!rows.length && <div className="px-2 py-2 text-xs text-mu">{t("ctx.none")}</div>}
            </div>
            <div className="min-w-0 flex-1 overflow-auto p-1.5">
              <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-semibold text-mu">{t("ctx.db")}</div>
              {hc && hc.status !== "on" ? (
                <div className="px-2 py-2.5 text-xs leading-normal text-mu">
                  {hc.status === "error" ? t("ctx.failed") : t("ctx.offNote")}
                </div>
              ) : (
                dbList.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => (hIsPg ? setHoverDb(d) : pick(hover, d, null))}
                    onDoubleClick={() => pick(hover, d, null)}
                    className={cn("flex h-7 w-full items-center gap-[7px] rounded-[7px] px-2 text-left text-tx", d === effDb ? "bg-sel" : "hover:bg-sel/60")}
                  >
                    <span className="flex-1 truncate font-mono text-[12.5px]">{d}</span>
                    {hover === tab.connId && d === db && <span className="font-bold text-ac">✓</span>}
                  </button>
                ))
              )}
              {hIsPg && hc?.status === "on" && (
                <>
                  <div className="px-2 pt-2.5 pb-0.5 text-[11px] font-semibold text-mu">Schema</div>
                  {hSchemas.map((s) => {
                    const on = hover === tab.connId && effDb === db && s === schema;
                    return (
                      <button
                        key={s}
                        type="button"
                        onClick={() => pick(hover, effDb, s)}
                        className={cn("flex h-7 w-full items-center gap-[7px] rounded-[7px] px-2 text-left text-tx", on ? "bg-sel" : "hover:bg-sel/60")}
                      >
                        <span className="flex-1 truncate font-mono text-[12.5px]">{s}</span>
                        {on && <span className="font-bold text-ac">✓</span>}
                      </button>
                    );
                  })}
                </>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 border-t border-bd px-3 py-[7px] text-[11.5px] text-mu">
            <span className="font-mono">⌘⇧K</span>
            <span>{t("ctx.foot")}</span>
          </div>
        </div>
      )}
    </div>
  );
}
