import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import type { AppError, RedisBytes, RedisKey, RedisKeyDetail, RedisOverview } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import { CopyButton } from "@/features/table/StructureViews";
import { onTabClosed, recordHistory, type ConnState, type Tab } from "@/store";
import { guardWrite } from "@/features/confirm/confirm";
import { redisWrites } from "@/lib/writes";

/** 确认框里显示的命令参数：有空格、引号或为空时加引号；太长的值截断 */
function redisArg(s: string) {
  const v = s.length > 300 ? s.slice(0, 300) + "…" : s;
  return v === "" || /[\s"']/.test(v) ? JSON.stringify(v) : v;
}

// ---------------- 工具 ----------------

const TYPES = ["hash", "string", "zset", "list", "set", "stream"] as const;
const TYPE_COLOR: Record<string, string> = {
  hash: "var(--kw)",
  string: "var(--st)",
  zset: "var(--fn)",
  list: "var(--nu)",
  set: "var(--warn-text)",
  stream: "var(--ac)",
};
const typeStyle = (type: string) => {
  const c = TYPE_COLOR[type] ?? "var(--mu)";
  return { color: c, background: `color-mix(in srgb, ${c} 15%, transparent)` };
};

function TypeBadge({ type, wide }: { type: string; wide?: boolean }) {
  return (
    <span
      className={cn("shrink-0 rounded font-sans text-[10px] font-semibold uppercase", wide ? "px-2 py-0.5 text-[11px]" : "w-[46px] py-px text-center")}
      style={typeStyle(type)}
    >
      {type}
    </span>
  );
}

/** 列表里的简写：30s / 29m / 2h / 3d */
function shortTtl(ms: number, t: T) {
  if (ms < 0) return t("redis.forever");
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** 详情里的完整写法：1 天 2 小时 / 29 分 02 秒 */
function longTtl(ms: number, t: T) {
  if (ms < 0) return t("redis.forever");
  let s = Math.round(ms / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const parts: string[] = [];
  if (d) parts.push(t("redis.dur.d", { n: String(d) }));
  if (h) parts.push(t("redis.dur.h", { n: String(h) }));
  if (m && !d) parts.push(t("redis.dur.m", { n: String(m) }));
  if (!d && !h) parts.push(t("redis.dur.s", { n: String(s).padStart(m ? 2 : 1, "0") }));
  return parts.join(" ");
}

const SEP_CHOICES = [":", "|", ".", "/"];
const sepKey = (connId: string) => `mooring.redis.seps.${connId}`;

interface TreeNode {
  dirs: Map<string, TreeNode>;
  leaves: { label: string; key: RedisKey }[];
  count: number;
}

function buildTree(keys: RedisKey[], seps: string[]): TreeNode {
  const root: TreeNode = { dirs: new Map(), leaves: [], count: 0 };
  for (const k of keys) {
    let parts = [k.key];
    for (const s of seps) parts = parts.flatMap((p) => p.split(s));
    parts = parts.filter((p) => p !== "");
    if (parts.length === 0) parts = [k.key];
    let node = root;
    node.count++;
    for (const p of parts.slice(0, -1)) {
      let next = node.dirs.get(p);
      if (!next) {
        next = { dirs: new Map(), leaves: [], count: 0 };
        node.dirs.set(p, next);
      }
      next.count++;
      node = next;
    }
    node.leaves.push({ label: parts[parts.length - 1], key: k });
  }
  return root;
}

type Row =
  | { kind: "dir"; path: string; label: string; depth: number; count: number; open: boolean }
  | { kind: "leaf"; label: string; depth: number; key: RedisKey };

function flatten(node: TreeNode, open: (path: string) => boolean, depth = 0, prefix = "", out: Row[] = []): Row[] {
  for (const name of [...node.dirs.keys()].sort()) {
    const d = node.dirs.get(name)!;
    const path = prefix + "\u001f" + name;
    const o = open(path);
    out.push({ kind: "dir", path, label: name, depth, count: d.count, open: o });
    if (o) flatten(d, open, depth + 1, path, out);
  }
  for (const l of [...node.leaves].sort((a, b) => a.label.localeCompare(b.label))) out.push({ kind: "leaf", label: l.label, depth, key: l.key });
  return out;
}

// ---------------- 状态：切换标签后保留 ----------------

interface PaneState {
  db: string;
  pattern: string;
  type: string | null;
  keys: RedisKey[];
  cursor: string;
  total: number;
  selected: string | null;
  openDirs: Record<string, boolean>;
  console: { cmd: string; out: string; err?: boolean }[];
  history: string[];
}
const cache = new Map<string, PaneState>();
/** 控制台里一条输出最多留这么多字符：最多 200 条，每条都可能是 KEYS * 的整份回复 */
const MAX_OUT = 64 * 1024;
onTabClosed((tabId) => cache.delete(tabId));
/** 状态栏要显示当前库的键数，库号变化时通知它 */
const dbListeners = new Set<() => void>();
export function useRedisTabDb(tabId: string | undefined): string | undefined {
  return useSyncExternalStore(
    (l) => {
      dbListeners.add(l);
      return () => dbListeners.delete(l);
    },
    () => (tabId ? cache.get(tabId)?.db : undefined),
  );
}

const BTN = "h-[30px] shrink-0 rounded-lg border border-bd bg-transparent px-3 whitespace-nowrap text-tx hover:bg-sel/60 disabled:opacity-50";
/** 每次“加载更多”至少拿到这么多键，SCAN 单次的 COUNT 只是提示 */
const PAGE_KEYS = 1000;
/** 键列表最多累计到这么多：标签开着时一直留在内存里，再多请用匹配模式缩小范围 */
const MAX_KEYS = 50_000;

export function RedisPane({ tab, conn }: { tab: Tab; conn: ConnState }) {
  const t = useT();
  const [st, setSt] = useState<PaneState>(
    () =>
      cache.get(tab.id) ?? {
        db: conn.database || "0",
        pattern: "*",
        type: null,
        keys: [],
        cursor: "0",
        total: 0,
        selected: null,
        openDirs: {},
        console: [],
        history: [],
      },
  );
  useEffect(() => {
    const changed = cache.get(tab.id)?.db !== st.db;
    cache.set(tab.id, st);
    if (changed) dbListeners.forEach((l) => l());
  }, [tab.id, st]);
  const up = useCallback((p: Partial<PaneState> | ((s: PaneState) => Partial<PaneState>)) => {
    setSt((s) => ({ ...s, ...(typeof p === "function" ? p(s) : p) }));
  }, []);

  const [seps, setSeps] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(sepKey(conn.id)) ?? "null") ?? [":"];
    } catch {
      return [":"];
    }
  });
  const [customSep, setCustomSep] = useState("");
  useEffect(() => localStorage.setItem(sepKey(conn.id), JSON.stringify(seps)), [conn.id, seps]);
  const allSeps = customSep ? [...seps, customSep] : seps;

  const [overview, setOverview] = useState<RedisOverview | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<AppError | null>(null);
  const scanGen = useRef(0);

  // 库号以字符串传给后端；和连接默认库相同时传 null，复用已有会话
  const dbArg = st.db === (conn.database || "0") ? null : st.db;

  useEffect(() => {
    if (conn.status !== "on") return;
    api.redisOverview(conn.id).then(setOverview).catch(() => {});
  }, [conn.id, conn.status]);

  /** 从 cursor 开始扫，直到拿够 PAGE_KEYS 个或扫完；reset 时清空列表 */
  const scan = useCallback(
    async (reset: boolean) => {
      const gen = ++scanGen.current;
      setScanning(true);
      setScanError(null);
      let cursor = reset ? "0" : st.cursor;
      let got: RedisKey[] = [];
      let total = st.total;
      try {
        do {
          const page = await api.redisScan(conn.id, dbArg, cursor, st.pattern.trim() || "*", 500, st.type);
          if (gen !== scanGen.current) return;
          got = got.concat(page.keys);
          cursor = page.cursor;
          total = page.total;
        } while (cursor !== "0" && got.length < PAGE_KEYS);
        up((s) => {
          const base = reset ? [] : s.keys;
          const seen = new Set(base.map((k) => k.key));
          return { keys: base.concat(got.filter((k) => !seen.has(k.key))), cursor, total };
        });
      } catch (e) {
        if (gen === scanGen.current) setScanError(toAppError(e));
      } finally {
        if (gen === scanGen.current) setScanning(false);
      }
    },
    [conn.id, dbArg, st.cursor, st.pattern, st.total, st.type, up],
  );

  // 换库、换类型后重扫；匹配模式在回车时重扫
  const scanRef = useRef(scan);
  scanRef.current = scan;
  useEffect(() => {
    // 首次打开、换库、换类型时列表为空，需要扫描；切回已有标签时沿用缓存
    if (conn.status === "on" && st.keys.length === 0) void scanRef.current(true);
  }, [conn.status, st.db, st.type]);

  const tree = useMemo(() => buildTree(st.keys, allSeps), [st.keys, allSeps.join("\u0000")]);
  const few = st.keys.length <= 200;
  const rows = useMemo(() => flatten(tree, (p) => st.openDirs[p] ?? few), [tree, st.openDirs, few]);

  const dbOptions = useMemo(() => {
    const n = overview?.databases ?? 16;
    const counts = new Map(overview?.keyspace.map((k) => [String(k.index), k.keys]));
    return Array.from({ length: n }, (_, i) => ({ id: String(i), keys: counts.get(String(i)) ?? 0 }));
  }, [overview]);

  if (conn.status !== "on") {
    return (
      <main className="flex flex-1 items-center justify-center text-mu">
        {conn.status === "error" && conn.error ? <span className="max-w-[560px] text-prod">{errorText(conn.error, t)}</span> : t("redis.connecting")}
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1">
      <section aria-label={t("redis.keys")} className="flex w-[380px] shrink-0 flex-col border-r border-bd bg-side">
        <div className="flex flex-col gap-2.5 border-b border-bd p-3.5">
          <div className="flex gap-2">
            <label htmlFor="redis-pattern" className="sr-only">
              {t("redis.pattern")}
            </label>
            <input
              id="redis-pattern"
              value={st.pattern}
              spellCheck={false}
              placeholder="*"
              onChange={(e) => up({ pattern: e.target.value })}
              onKeyDown={(e) => !isImeKey(e) && e.key === "Enter" && void scan(true)}
              className="h-[34px] min-w-0 flex-1 rounded-lg border border-bd bg-surf px-3 font-mono text-[12.5px] text-tx outline-none focus:border-ac"
            />
            <select
              aria-label={t("redis.db")}
              value={st.db}
              onChange={(e) => up({ db: e.target.value, keys: [], cursor: "0", selected: null, openDirs: {} })}
              className="h-[34px] rounded-lg border border-bd bg-surf px-2 text-tx"
            >
              {dbOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  db{o.id}
                  {o.keys ? ` · ${o.keys}` : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-xs text-mu">{t("redis.sep")}</span>
            {SEP_CHOICES.map((s) => {
              const on = seps.includes(s);
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setSeps(on ? seps.filter((x) => x !== s) : [...seps, s])}
                  className={cn(
                    "h-7 min-w-8 rounded-[7px] border px-2 font-mono font-semibold",
                    on ? "border-ac bg-ac-soft text-tx" : "border-bd bg-transparent text-mu",
                  )}
                >
                  {s}
                </button>
              );
            })}
            <input
              aria-label={t("redis.sepCustom")}
              placeholder={t("redis.sepCustom")}
              value={customSep}
              onChange={(e) => setCustomSep(e.target.value)}
              className="h-7 w-16 rounded-[7px] border border-dashed border-bd bg-surf px-2 font-mono text-xs text-tx outline-none"
            />
          </div>
          <div className="text-[11.5px] text-mu">
            {t("redis.sepNote", { seps: allSeps.length ? allSeps.map((s) => `“${s}”`).join(" ") : t("redis.sepNone") })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[null, ...TYPES].map((ty) => {
              const on = st.type === ty;
              return (
                <button
                  key={ty ?? "all"}
                  type="button"
                  aria-pressed={on}
                  onClick={() => up({ type: ty, keys: [], cursor: "0" })}
                  className={cn(
                    "h-[26px] rounded-[13px] border px-2.5 text-xs uppercase",
                    on ? "border-ac bg-ac-soft text-tx" : "border-bd bg-transparent text-mu",
                    ty === null && "normal-case",
                  )}
                >
                  {ty ?? t("redis.all")}
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-2 font-mono text-[12.5px]">
          {scanError && <div className="px-2 py-3 font-sans text-prod">{errorText(scanError, t)}</div>}
          {!scanError && rows.length === 0 && !scanning && <div className="px-2 py-6 text-center font-sans text-mu">{t("redis.noKeys")}</div>}
          {rows.map((r) =>
            r.kind === "dir" ? (
              <button
                key={"d" + r.path}
                type="button"
                onClick={() => up((s) => ({ openDirs: { ...s.openDirs, [r.path]: !r.open } }))}
                style={{ paddingLeft: 8 + r.depth * 18 }}
                className="flex w-full items-center gap-2 rounded-[7px] py-1.5 pr-2 text-left hover:bg-sel/60"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="2" aria-hidden className="shrink-0">
                  <path d={r.open ? "M6 9l6 6 6-6" : "M9 6l6 6-6 6"} />
                </svg>
                <span className="truncate font-medium">{r.label}</span>
                <span className="ml-auto font-sans text-[11px] text-mu">{r.count}</span>
              </button>
            ) : (
              <button
                key={"k" + r.key.key}
                type="button"
                title={r.key.key}
                onClick={() => up({ selected: r.key.key })}
                style={{ paddingLeft: 8 + r.depth * 18 }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-[7px] py-1.5 pr-2 text-left hover:bg-sel/60",
                  st.selected === r.key.key && "bg-sel hover:bg-sel",
                )}
              >
                <TypeBadge type={r.key.type} />
                <span className="truncate">{r.label}</span>
                <span className="ml-auto shrink-0 font-sans text-[11px] text-mu">{shortTtl(r.key.ttlMs, t)}</span>
              </button>
            ),
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-bd px-3.5 py-2.5 text-xs text-mu">
          <span className="truncate">
            {scanning ? t("redis.scanning") : t("redis.scanned", { n: String(st.keys.length), total: String(st.total) })}
          </span>
          <div className="flex-1" />
          {st.cursor !== "0" && !scanning && st.keys.length < MAX_KEYS && (
            <button type="button" onClick={() => void scan(false)} className="shrink-0 text-ac hover:underline">
              {t("redis.more")}
            </button>
          )}
          {st.cursor !== "0" && !scanning && st.keys.length >= MAX_KEYS && (
            <span className="shrink-0" title={t("redis.capped")}>
              {t("redis.cappedShort")}
            </span>
          )}
          <button type="button" onClick={() => void scan(true)} disabled={scanning} className="shrink-0 hover:text-tx">
            {t("table.refresh")}
          </button>
        </div>
      </section>

      <div className="flex min-w-0 flex-[999_1_560px] flex-col">
        {st.selected ? (
          <KeyView
            key={st.db + "\u001f" + st.selected}
            conn={conn}
            db={dbArg}
            keyName={st.selected}
            onDeleted={() => up((s) => ({ selected: null, keys: s.keys.filter((k) => k.key !== s.selected) }))}
            onTtl={(ttlMs) => up((s) => ({ keys: s.keys.map((k) => (k.key === s.selected ? { ...k, ttlMs } : k)) }))}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-mu">{t("redis.pick")}</div>
        )}
        <Console conn={conn} db={dbArg} st={st} up={up} />
      </div>
    </main>
  );
}

// ---------------- 键详情 ----------------

function KeyView({
  conn,
  db,
  keyName,
  onDeleted,
  onTtl,
}: {
  conn: ConnState;
  db: string | null;
  keyName: string;
  onDeleted: () => void;
  onTtl: (ttlMs: number) => void;
}) {
  const t = useT();
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const [ttlEdit, setTtlEdit] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<AppError | null>(null);
  const ro = conn.readOnly;

  const load = useCallback(async () => {
    setError(null);
    try {
      setDetail(await api.redisRead(conn.id, db, keyName));
    } catch (e) {
      setError(toAppError(e));
    }
  }, [conn.id, db, keyName]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (e) {
      setActionError(toAppError(e));
    } finally {
      setBusy(false);
    }
  };

  const saveTtl = () =>
    act(async () => {
      const v = ttlEdit?.trim() ?? "";
      const seconds = v === "" || v === "-1" ? null : Math.max(1, Math.floor(Number(v)));
      if (seconds !== null && !Number.isFinite(seconds)) return;
      const cmd = seconds === null ? `PERSIST ${redisArg(keyName)}` : `EXPIRE ${redisArg(keyName)} ${seconds}`;
      if (!(await guardWrite(conn, t("confirm.redisEdit", { key: keyName }), cmd))) return;
      await api.redisEdit(conn.id, db, { op: "setTtl", key: keyName, seconds });
      setTtlEdit(null);
      await load();
      onTtl(seconds === null ? -1 : seconds * 1000);
    });

  const del = () =>
    act(async () => {
      if (!(await guardWrite(conn, t("confirm.redisEdit", { key: keyName }), `DEL ${redisArg(keyName)}`))) return;
      await api.redisEdit(conn.id, db, { op: "delete", key: keyName });
      onDeleted();
    });

  if (error) return <div className="flex flex-1 items-center justify-center px-6 text-prod">{errorText(error, t)}</div>;
  if (!detail) return <div className="flex flex-1 items-center justify-center text-mu">{t("table.loading")}</div>;

  const v = detail.value;
  const type = v.type === "other" ? v.kind : v.type;
  const metas: [string, string][] = [
    ["TTL", longTtl(detail.ttlMs, t)],
    v.type === "string" ? [t("redis.size"), formatBytes(v.size)] : [t("redis.length"), String(detail.length)],
    ...(detail.memory !== null ? [[t("redis.memory"), formatBytes(detail.memory)] as [string, string]] : []),
    ...(detail.encoding ? [[t("redis.encoding"), detail.encoding] as [string, string]] : []),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-3 border-b border-bd bg-surf px-[22px] py-[18px]">
        <div className="flex items-center gap-2.5">
          <TypeBadge type={type} wide />
          <span className="min-w-0 truncate font-mono text-base font-medium select-text" title={keyName}>
            {keyName}
          </span>
          <div className="flex-1" />
          <button type="button" className={BTN} onClick={() => void load()}>
            {t("table.refresh")}
          </button>
          {!ro &&
            (ttlEdit === null ? (
              <button type="button" className={BTN} onClick={() => setTtlEdit(detail.ttlMs < 0 ? "" : String(Math.round(detail.ttlMs / 1000)))}>
                {t("redis.setTtl")}
              </button>
            ) : (
              <span className="flex items-center gap-1.5">
                <input
                  autoFocus
                  value={ttlEdit}
                  placeholder={t("redis.ttlPh")}
                  onChange={(e) => setTtlEdit(e.target.value.replace(/[^\d-]/g, ""))}
                  onKeyDown={(e) => {
                    if (isImeKey(e)) return;
                    if (e.key === "Enter") void saveTtl();
                    if (e.key === "Escape") setTtlEdit(null);
                  }}
                  className="h-[30px] w-[150px] rounded-lg border border-ac bg-bg px-2 font-mono text-[12.5px] text-tx outline-none"
                />
                <button type="button" className={BTN} disabled={busy} onClick={() => void saveTtl()}>
                  {t("redis.apply")}
                </button>
              </span>
            ))}
          {!ro && (
            <button
              type="button"
              disabled={busy}
              onClick={() => (confirmDelete ? void del() : setConfirmDelete(true))}
              onBlur={() => setConfirmDelete(false)}
              className={cn(BTN, "border-prod text-prod", confirmDelete && "bg-prod text-white hover:bg-prod")}
            >
              {confirmDelete ? t("redis.confirmDelete") : t("redis.delete")}
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-x-7 gap-y-1 text-mu">
          {metas.map(([k, val]) => (
            <span key={k}>
              {k} <b className="font-medium text-tx">{val}</b>
            </span>
          ))}
          {detail.partial && <span className="text-warn-text">{t("redis.partial", { n: String(detail.length) })}</span>}
        </div>
        {actionError && <div className="text-prod">{errorText(actionError, t)}</div>}
      </div>

      {v.type === "string" ? (
        <StringView conn={conn} db={db} keyName={keyName} value={v.value} truncated={v.truncated} ro={ro} onSaved={load} />
      ) : v.type === "hash" ? (
        <HashView conn={conn} db={db} keyName={keyName} fields={v.fields} ro={ro} onChanged={load} />
      ) : v.type === "list" ? (
        <Table head={["#", "value"]} rows={v.items.map((x, i) => [String(i), x])} />
      ) : v.type === "set" ? (
        <Table head={["member"]} rows={v.members.map((x) => [x])} />
      ) : v.type === "zset" ? (
        <Table head={["member", "score"]} rows={v.members.map(([m, s]) => [m, String(s)])} />
      ) : v.type === "stream" ? (
        <Table
          head={["id", "fields"]}
          rows={v.entries.map(([id, f]) => [id, f.map(([k, x]) => `${k.text}=${x.text}`).join("  ")])}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center text-mu">{t("redis.unsupportedType", { type })}</div>
      )}
    </div>
  );
}

const show = (x: RedisBytes | string) => (typeof x === "string" ? x : x.text);

function Table({ head, rows }: { head: string[]; rows: (RedisBytes | string)[][] }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div
        className="grid min-w-[520px] font-mono text-[12.5px]"
        style={{ gridTemplateColumns: head.length === 1 ? "1fr" : head[0] === "#" ? "70px 1fr" : "minmax(200px,1fr) 2fr" }}
      >
        {head.map((h) => (
          <div key={h} className="sticky top-0 border-b border-bd bg-side px-[22px] py-2 text-mu">
            {h}
          </div>
        ))}
        {rows.map((r, i) => (
          <div key={i} className="contents">
            {r.map((c, j) => (
              <div
                key={j}
                className={cn("px-[22px] py-2 break-all select-text", i % 2 && "bg-zebra", j === 0 && head.length > 1 ? "text-kw" : "text-st")}
              >
                {show(c)}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------- 字符串 ----------------

const JSON_RE = /"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[^"\-\dtfn]+|./g;

function jsonLines(text: string) {
  return text.split("\n").map((line) => {
    const segs: { x: string; c: string }[] = [];
    const rx = new RegExp(JSON_RE.source, "g");
    let m: RegExpExecArray | null;
    while ((m = rx.exec(line))) {
      const x = m[0];
      let c = "";
      if (x[0] === '"') c = /^\s*:/.test(line.slice(rx.lastIndex)) ? "text-kw" : "text-st";
      else if (/^-?\d/.test(x)) c = "text-nu";
      else if (/^(true|false|null)$/.test(x)) c = "text-fn";
      segs.push({ x, c });
    }
    return segs;
  });
}

function hexLines(v: RedisBytes) {
  const bytes = v.hex
    ? Uint8Array.from(v.hex.match(/../g) ?? [], (h) => parseInt(h, 16))
    : new TextEncoder().encode(v.text);
  const out: { no: string; hex: string; asc: string }[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = Array.from(bytes.slice(i, i + 16));
    out.push({
      no: i.toString(16).padStart(4, "0"),
      hex: chunk.map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47, " "),
      asc: chunk.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join(""),
    });
  }
  return { lines: out, size: bytes.length };
}

function StringView({
  conn,
  db,
  keyName,
  value,
  truncated,
  ro,
  onSaved,
}: {
  conn: ConnState;
  db: string | null;
  keyName: string;
  value: RedisBytes;
  truncated: boolean;
  ro: boolean;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const parsed = useMemo(() => {
    if (!value.utf8 || !/^\s*[[{]/.test(value.text)) return null;
    try {
      return JSON.parse(value.text) as unknown;
    } catch {
      return null;
    }
  }, [value]);
  const isJson = parsed !== null;
  const modes: ["json" | "text" | "hex", string][] = isJson
    ? [["json", "JSON"], ["text", t("redis.raw")], ["hex", "Hex"]]
    : [["text", t("redis.text")], ["hex", "Hex"]];
  const [mode, setMode] = useState<"json" | "text" | "hex">(isJson ? "json" : "text");
  const [draft, setDraft] = useState(value.text);
  const [keepTtl, setKeepTtl] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<AppError | null>(null);
  const editable = !ro && value.utf8 && !truncated;
  const dirty = draft !== value.text;
  const hex = useMemo(() => (mode === "hex" ? hexLines(value) : null), [mode, value]);
  const size = hex?.size ?? new TextEncoder().encode(value.text).length;

  const save = async () => {
    if (!editable || !dirty) return;
    if (!(await guardWrite(conn, t("confirm.redisEdit", { key: keyName }), `SET ${redisArg(keyName)} ${redisArg(draft)}${keepTtl ? " KEEPTTL" : ""}`))) return;
    setSaving(true);
    setErr(null);
    try {
      await api.redisEdit(conn.id, db, { op: "setString", key: keyName, value: draft, keepTtl });
      await onSaved();
    } catch (e) {
      setErr(toAppError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2.5 px-[22px] py-3.5"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "s") {
          e.preventDefault();
          void save();
        }
      }}
    >
      <div className="flex items-center gap-2.5">
        <div role="group" aria-label={t("redis.viewAs")} className="flex rounded-[9px] border border-bd bg-side p-[3px]">
          {modes.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === mode}
              onClick={() => setMode(id)}
              className={cn("h-[26px] rounded-md px-3", id === mode ? "bg-surf font-semibold text-tx" : "bg-transparent text-mu")}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-mu">
          {(isJson ? t("redis.detectedJson") : value.utf8 ? t("redis.detectedText") : t("redis.detectedBinary")) +
            " · " +
            t("redis.bytes", { n: String(size) })}
          {truncated && " · " + t("redis.truncated")}
        </span>
        <div className="flex-1" />
        <CopyButton className={BTN} text={value.text} label={t("redis.copy")} />
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-[10px] border border-bd bg-surf font-mono text-[13px] leading-[22px]">
        {mode === "json" && parsed !== null ? (
          <div className="py-3 select-text">
            {jsonLines(JSON.stringify(parsed, null, 2)).map((segs, i) => (
              <div key={i} className="flex whitespace-pre">
                <span className="w-11 shrink-0 pr-3.5 text-right text-gutter select-none">{i + 1}</span>
                <span>
                  {segs.map((s, j) => (
                    <span key={j} className={s.c}>
                      {s.x}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        ) : mode === "hex" && hex ? (
          <div className="py-3 select-text">
            {hex.lines.map((l) => (
              <div key={l.no} className="flex whitespace-pre">
                <span className="w-11 shrink-0 pr-3.5 text-right text-gutter select-none">{l.no}</span>
                <span>{l.hex}  </span>
                <span className="text-mu">{l.asc}</span>
              </div>
            ))}
          </div>
        ) : (
          <textarea
            value={draft}
            readOnly={!editable}
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            className="block h-full min-h-full w-full resize-none bg-transparent px-4 py-3 break-all whitespace-pre-wrap text-st outline-none"
          />
        )}
      </div>

      {editable && (
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-mu">
            <input type="checkbox" checked={keepTtl} onChange={(e) => setKeepTtl(e.target.checked)} className="accent-ac" />
            {t("redis.keepTtl")}
          </label>
          {err && <span className="truncate text-prod">{errorText(err, t)}</span>}
          <div className="flex-1" />
          <span className="text-xs text-mu">{mode === "text" ? t("redis.saveHint") : t("redis.editInRaw")}</span>
          <button
            type="button"
            disabled={!dirty || saving}
            onClick={() => void save()}
            className="h-[30px] rounded-lg bg-ac px-3.5 font-semibold text-on-ac disabled:opacity-50"
          >
            {saving ? t("dlg.saving") : t("redis.save")}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------- 哈希 ----------------

function HashView({
  conn,
  db,
  keyName,
  fields,
  ro,
  onChanged,
}: {
  conn: ConnState;
  db: string | null;
  keyName: string;
  fields: [RedisBytes, RedisBytes][];
  ro: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const [edit, setEdit] = useState<{ field: string; value: string; isNew: boolean } | null>(null);
  const [err, setErr] = useState<AppError | null>(null);

  const run = async (fn: () => Promise<void>, cmd: string) => {
    setErr(null);
    if (!(await guardWrite(conn, t("confirm.redisEdit", { key: keyName }), cmd))) return;
    try {
      await fn();
      setEdit(null);
      await onChanged();
    } catch (e) {
      setErr(toAppError(e));
    }
  };
  const save = () =>
    edit &&
    edit.field &&
    run(
      () => api.redisEdit(conn.id, db, { op: "hashSet", key: keyName, field: edit.field, value: edit.value }),
      `HSET ${redisArg(keyName)} ${redisArg(edit.field)} ${redisArg(edit.value)}`,
    );

  const editor = (
    <div className="contents">
      {edit?.isNew ? (
        <input
          autoFocus
          value={edit.field}
          placeholder="field"
          onChange={(e) => setEdit({ ...edit, field: e.target.value })}
          className="mx-3 my-1 h-7 rounded-md border border-ac bg-bg px-2 text-kw outline-none"
        />
      ) : (
        <div className="px-[22px] py-2 text-kw">{edit?.field}</div>
      )}
      <input
        autoFocus={!edit?.isNew}
        value={edit?.value ?? ""}
        onChange={(e) => edit && setEdit({ ...edit, value: e.target.value })}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Enter") void save();
          if (e.key === "Escape") setEdit(null);
        }}
        className="mx-3 my-1 h-7 rounded-md border border-ac bg-bg px-2 text-st outline-none"
      />
      <div className="flex items-center gap-2 px-3 font-sans text-xs">
        <button type="button" className="text-ac" onClick={() => void save()}>
          {t("redis.save")}
        </button>
        <button type="button" className="text-mu" onClick={() => setEdit(null)}>
          {t("dlg.cancel")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="grid min-w-[520px] grid-cols-[minmax(160px,1fr)_2fr_110px] font-mono text-[12.5px]">
        <div className="sticky top-0 border-b border-bd bg-side px-[22px] py-2 text-mu">field</div>
        <div className="sticky top-0 border-b border-bd bg-side px-3 py-2 text-mu">value</div>
        <div className="sticky top-0 border-b border-bd bg-side" />
        {fields.map(([f, v], i) =>
          edit && !edit.isNew && edit.field === f.text ? (
            <div key={f.text} className="contents">
              {editor}
            </div>
          ) : (
            <div key={f.text} className="group contents">
              <div className={cn("px-[22px] py-2 break-all text-kw select-text", i % 2 && "bg-zebra")}>{f.text}</div>
              <div className={cn("px-3 py-2 break-all select-text", /^-?\d+(\.\d+)?$/.test(v.text) ? "text-nu" : "text-st", i % 2 && "bg-zebra")}>
                {v.text}
              </div>
              <div className={cn("flex items-center gap-2.5 px-3 font-sans text-xs text-mu", i % 2 && "bg-zebra")}>
                {!ro && v.utf8 && f.utf8 && (
                  <>
                    <button type="button" className="hover:text-tx" onClick={() => setEdit({ field: f.text, value: v.text, isNew: false })}>
                      {t("redis.edit")}
                    </button>
                    <button
                      type="button"
                      className="opacity-0 group-hover:opacity-100 hover:text-prod"
                      onClick={() =>
                        void run(() => api.redisEdit(conn.id, db, { op: "hashDel", key: keyName, field: f.text }), `HDEL ${redisArg(keyName)} ${redisArg(f.text)}`)
                      }
                    >
                      {t("redis.remove")}
                    </button>
                  </>
                )}
              </div>
            </div>
          ),
        )}
        {edit?.isNew && editor}
      </div>
      {err && <div className="px-[22px] py-2 text-prod">{errorText(err, t)}</div>}
      {!ro && !edit && (
        <button
          type="button"
          onClick={() => setEdit({ field: "", value: "", isNew: true })}
          className="mx-[22px] my-3 h-[30px] rounded-lg border border-dashed border-bd bg-transparent px-3 text-mu hover:text-tx"
        >
          {t("redis.addField")}
        </button>
      )}
    </div>
  );
}

// ---------------- 命令行 ----------------

/** 从查询历史“在新标签打开”时，填进命令行等用户确认，键是连接 id */
const prefill = new Map<string, string>();
export function prefillRedisConsole(connId: string, cmd: string) {
  prefill.set(connId, cmd);
}
function takePrefill(connId: string) {
  const v = prefill.get(connId);
  prefill.delete(connId);
  return v;
}

/** 需要再按一次回车确认的命令 */
const DANGEROUS = /^\s*(FLUSHDB|FLUSHALL|KEYS|DEL|UNLINK|SHUTDOWN|CONFIG\s+SET|DEBUG|SCRIPT\s+FLUSH|FUNCTION\s+FLUSH)\b/i;

function Console({
  conn,
  db,
  st,
  up,
}: {
  conn: ConnState;
  db: string | null;
  st: PaneState;
  up: (p: Partial<PaneState> | ((s: PaneState) => Partial<PaneState>)) => void;
}) {
  const t = useT();
  const [line, setLine] = useState(() => takePrefill(conn.id) ?? "");
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hIdx, setHIdx] = useState<number | null>(null);
  const outRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    outRef.current?.scrollTo({ top: outRef.current.scrollHeight });
  }, [st.console.length]);

  const exec = async (cmd: string) => {
    if (redisWrites(cmd) && !(await guardWrite(conn, t("confirm.redisCmd"), cmd))) return;
    setBusy(true);
    let entry: PaneState["console"][number];
    const started = performance.now();
    try {
      const out = await api.redisCommand(conn.id, db, cmd);
      entry = { cmd, out: out.length > MAX_OUT ? `${out.slice(0, MAX_OUT)}\n${t("redis.outputClipped")}` : out };
      if (out.startsWith("(error)")) entry.err = true;
    } catch (e) {
      entry = { cmd, out: errorText(toAppError(e), t), err: true };
    }
    recordHistory({
      connId: conn.id,
      database: db,
      sql: cmd,
      status: entry.err ? "err" : "ok",
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
      error: entry.err ? entry.out.replace(/^\(error\)\s*/, "") : undefined,
    });
    up((s) => ({
      console: [...s.console, entry].slice(-200),
      history: [cmd, ...s.history.filter((h) => h !== cmd)].slice(0, 100),
    }));
    setBusy(false);
  };

  const submit = () => {
    const cmd = line.trim();
    if (!cmd || busy) return;
    if (DANGEROUS.test(cmd) && pending !== cmd) {
      setPending(cmd);
      return;
    }
    setPending(null);
    setLine("");
    setHIdx(null);
    void exec(cmd);
  };

  return (
    <div className="flex h-[200px] shrink-0 flex-col border-t border-bd bg-surf">
      <div className="flex items-center border-b border-bd px-4 py-2 text-xs font-semibold text-mu">
        {t("redis.console")}
        <div className="flex-1" />
        {st.console.length > 0 && (
          <button type="button" className="font-normal hover:text-tx" onClick={() => up({ console: [] })}>
            {t("redis.clear")}
          </button>
        )}
      </div>
      <div ref={outRef} className="min-h-0 flex-1 overflow-auto px-4 py-2.5 font-mono text-[12.5px] leading-[21px] whitespace-pre select-text">
        {st.console.map((e, i) => (
          <div key={i}>
            <div>
              <span className="text-mu">&gt;</span> <span className="text-kw">{e.cmd.split(/\s+/)[0]}</span>
              {e.cmd.slice(e.cmd.split(/\s+/)[0].length)}
            </div>
            <div className={e.err ? "text-prod" : /^\(integer\)|^\(double\)/.test(e.out) ? "text-nu" : "text-st"}>{e.out}</div>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-bd px-4 py-2">
        <label htmlFor="redis-cmd" className="font-mono text-ac">
          &gt;
        </label>
        <input
          id="redis-cmd"
          value={line}
          spellCheck={false}
          autoComplete="off"
          placeholder={t("redis.cmdPh")}
          onChange={(e) => {
            setLine(e.target.value);
            setPending(null);
          }}
          onKeyDown={(e) => {
            if (isImeKey(e)) return;
            if (e.key === "Enter") submit();
            else if (e.key === "ArrowUp" && st.history.length) {
              e.preventDefault();
              const i = Math.min((hIdx ?? -1) + 1, st.history.length - 1);
              setHIdx(i);
              setLine(st.history[i]);
            } else if (e.key === "ArrowDown" && hIdx !== null) {
              e.preventDefault();
              const i = hIdx - 1;
              setHIdx(i < 0 ? null : i);
              setLine(i < 0 ? "" : st.history[i]);
            }
          }}
          className="h-[30px] flex-1 border-none bg-transparent font-mono text-[12.5px] text-tx outline-none"
        />
        <span className={cn("text-[11px]", pending ? "font-semibold text-prod" : "text-mu")}>
          {pending ? t("redis.confirmCmd") : t("redis.dangerNote")}
        </span>
      </div>
    </div>
  );
}
