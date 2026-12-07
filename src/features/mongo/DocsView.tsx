import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatInt } from "@/lib/format";
import type { EJsonDoc, MongoFindRequest, MongoFindResult } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import { guardWrite } from "@/features/confirm/confirm";
import { Toast, useToast } from "@/features/table/EditParts";
import { recordHistory, type ConnState } from "@/store";
import {
  ShellError,
  buildUpdate,
  compact,
  diffLines,
  findCommand,
  lineCol,
  parseOptional,
  parseShell,
  pretty,
  updateCommand,
  updateDoc,
  type DocUpdate,
  type EJ,
} from "./shell";
import { DocTree, cellText, compactSegs, docLines, extJson, flatColumns, getPath, jsonLines, menuArrows, plainJson, Segs } from "./render";
import { DEFAULT_LIMIT, PREFILL_EVENT, docsScope, emptyQuery, useTabState, type DocQuery } from "./state";

type View = "json" | "table";
type Fmt = "pretty" | "line" | "json" | "ejson";

interface Result extends MongoFindResult {
  req: MongoFindRequest;
  /** 最后一批拿到几个：不满一页说明没有更多了 */
  lastN: number;
}

/** 解析错误写成“筛选：第 12 个字符，这里缺少 }” */
export function parseMessage(e: unknown, label: string, text: string, t: T): string {
  if (!(e instanceof ShellError)) return `${label}${String(e)}`;
  const { line, col } = lineCol(text, e.pos);
  const where = e.code === "empty" ? "" : text.includes("\n") ? t("mongo.parse.at2", { line, col }) : t("mongo.parse.at", { col });
  let what: string;
  switch (e.code) {
    case "expected":
      what = e.detail === "value" ? t("mongo.parse.expectedValue") : t("mongo.parse.expected", { detail: e.detail });
      break;
    case "unexpected":
      what = /^[A-Za-z_]\w*$/.test(e.detail) ? t("mongo.parse.bareWord", { detail: e.detail }) : t("mongo.parse.unexpected", { detail: e.detail });
      break;
    default:
      what = t(`mongo.parse.${e.code}`, { detail: e.detail });
  }
  return `${label}${where}${what}`;
}

/** 分段切换按钮（视图、显示方式） */
export function Seg<K extends string>({
  items,
  value,
  onChange,
  label,
}: {
  items: { id: K; label: string; tip?: string }[];
  value: K;
  onChange: (v: K) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 rounded-[9px] border border-bd bg-side p-[3px]">
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          aria-pressed={it.id === value}
          title={it.tip}
          onClick={() => onChange(it.id)}
          className={cn("h-6 rounded-md px-2.5 whitespace-nowrap", it.id === value ? "bg-surf font-semibold text-tx" : "text-mu hover:text-tx")}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/** 编辑框只有卡片一半宽：嵌套的短对象在这个宽度内写成一行 */
const EDIT_WIDTH = 60;

const idKey = (d: EJsonDoc) => (d._id === undefined ? "" : compact(d._id));

export function DocsView({
  tabId,
  conn,
  db,
  coll,
  editable,
  notEditable,
}: {
  tabId: string;
  conn: ConnState;
  db: string;
  coll: string;
  /** 视图、只读连接不能编辑 */
  editable: boolean;
  notEditable: string;
}) {
  const t = useT();
  const locale = useLocale();
  const scope = docsScope(db, coll);
  const [q, setQ] = useTabState<DocQuery>(tabId, `${scope}\u001fquery`, emptyQuery);
  const [view, setView] = useTabState<View>(tabId, "view", () => "json");
  const [fmt, setFmt] = useTabState<Fmt>(tabId, "fmt", () => "pretty");
  const [result, setResult] = useTabState<Result | null>(tabId, `${scope}\u001fresult`, () => null);
  const [autorun, setAutorun] = useTabState<boolean>(tabId, `${scope}\u001fautorun`, () => true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useTabState<{ key: string; text: string } | null>(tabId, `${scope}\u001fedit`, () => null);
  const [menu, setMenu] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [flipped, setFlipped] = useState<Record<string, Set<string>>>({});
  const [toast, say] = useToast();
  const seq = useRef(0);

  const run = async (more = false) => {
    let req: MongoFindRequest;
    if (more && result) {
      req = { ...result.req, skip: (result.req.skip ?? 0) + result.docs.length };
    } else {
      const parsed: (EJ | null)[] = [];
      for (const [field, label] of [
        ["filter", t("mongo.q.filter")],
        ["projection", t("mongo.q.projection")],
        ["sort", t("mongo.q.sort")],
      ] as const) {
        try {
          parsed.push(parseOptional(q[field]));
        } catch (e) {
          setError(parseMessage(e, `${label}：`, q[field], t));
          return;
        }
      }
      const n = Number(q.limit.trim() || DEFAULT_LIMIT);
      const limit = Number.isInteger(n) && n > 0 ? Math.min(n, conn.maxRows || 1000) : DEFAULT_LIMIT;
      req = { filter: parsed[0], projection: parsed[1], sort: parsed[2], limit, skip: 0 };
    }
    const my = ++seq.current;
    setBusy(true);
    setError(null);
    const cmd = findCommand({ collection: coll, filter: q.filter, projection: q.projection, sort: q.sort, limit: req.limit, skip: req.skip || null });
    try {
      const r = await api.mongoFind(conn.id, db, coll, req);
      if (my !== seq.current) return;
      setResult(
        more && result
          ? { ...r, docs: [...result.docs, ...r.docs], req: result.req, total: result.total, estimated: result.estimated, lastN: r.docs.length }
          : { ...r, req, lastN: r.docs.length },
      );
      if (!more) recordHistory({ connId: conn.id, database: db, sql: cmd, status: "ok", elapsedMs: r.elapsedMs, rows: r.docs.length });
    } catch (e) {
      if (my !== seq.current) return;
      const err = toAppError(e);
      setError(errorText(err, t));
      if (!more) recordHistory({ connId: conn.id, database: db, sql: cmd, status: "err", elapsedMs: 0, error: errorText(err, t) });
    } finally {
      if (my === seq.current) setBusy(false);
    }
  };

  // 面板开着时从历史打开同一个集合：换上历史里的条件
  useEffect(() => {
    const on = (ev: Event) => {
      const d = (ev as CustomEvent<{ tabId: string; scope: string; q: DocQuery }>).detail;
      if (d.tabId !== tabId || d.scope !== scope) return;
      setQ(d.q);
      setAutorun(true);
    };
    window.addEventListener(PREFILL_EVENT, on);
    return () => window.removeEventListener(PREFILL_EVENT, on);
  }, [tabId, scope, setQ, setAutorun]);

  // 打开时（或从历史打开时）自动查一次
  useEffect(() => {
    if (autorun && conn.status === "on") {
      setAutorun(false);
      void run();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autorun, conn.status]);

  const copy = async (text: string, what: string) => {
    setMenu(null);
    try {
      await api.clipboardWrite(text);
      say(t("mongo.copied", { what }));
    } catch (e) {
      say(errorText(toAppError(e), t));
    }
  };

  const docs = result?.docs ?? [];
  // 用了投影时只拿到部分字段，按这些字段算改动会把没显示的字段删掉，所以不能编辑
  const projected = !!result?.req.projection && JSON.stringify(result.req.projection) !== "{}";
  const canEdit = editable && !projected;
  const editBlocked = !editable ? notEditable : projected ? t("mongo.edit.projected") : "";

  // ⌘C / ⌘⇧C：没有选中文字时复制选中的文档
  const onKey = (e: React.KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "c" || !selected) return;
    if (window.getSelection()?.toString() || (e.target as HTMLElement).closest("textarea,input")) return;
    const d = docs.find((x) => idKey(x) === selected);
    if (!d) return;
    e.preventDefault();
    void (e.shiftKey ? copy(extJson(d), "EJSON") : copy(plainJson(d), "JSON"));
  };

  const total = result?.total;
  const status = result && (
    <span className="min-w-0 shrink-[2] truncate text-xs text-mu">
      {total === null || total === undefined
        ? t("mongo.count", { n: formatInt(docs.length, locale) })
        : t(result.estimated ? "mongo.countEstimated" : "mongo.count", { n: formatInt(total, locale) })}
      {total !== null && total !== undefined && docs.length < total && ` · ${t("mongo.shown", { n: formatInt(docs.length, locale) })}`}
      {` · ${result.elapsedMs} ms`}
      {result.plan &&
        (result.plan.collscan ? (
          <span className="text-warn-text"> · {t("mongo.collscan")}</span>
        ) : result.plan.indexes.length ? (
          <>
            {` · ${t("mongo.usedIndex")} `}
            <span className="font-mono">{result.plan.indexes.join(", ")}</span>
          </>
        ) : null)}
    </span>
  );

  const field = (id: keyof DocQuery, label: string, ph: string) => (
    <label className="flex min-w-0 flex-col gap-1 text-[11.5px] text-mu">
      {label}
      <input
        value={q[id]}
        placeholder={ph}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setQ((p) => ({ ...p, [id]: e.target.value }))}
        className="h-8 min-w-0 rounded-lg border border-bd bg-surf px-2.5 font-mono text-[12.5px] text-tx outline-none placeholder:text-mu/70 focus:border-ac"
      />
    </label>
  );

  const more = result && result.lastN >= result.req.limit && (total === null || total === undefined || docs.length < total);

  return (
    <>
      <div
        className="flex shrink-0 flex-col gap-2 border-b border-bd px-[18px] py-2.5"
        onKeyDown={(e) => {
          if (!isImeKey(e) && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void run();
          }
        }}
      >
        <div className="grid items-end gap-2" style={{ gridTemplateColumns: "2.4fr 1.2fr 1.1fr 70px auto" }}>
          {field("filter", t("mongo.q.filterLabel"), '{ status: "online" }')}
          {field("projection", t("mongo.q.projectionLabel"), "{ logs: 0 }")}
          {field("sort", t("mongo.q.sortLabel"), "{ last_seen: -1 }")}
          {field("limit", t("mongo.q.limit"), String(DEFAULT_LIMIT))}
          <button
            type="button"
            disabled={busy || conn.status !== "on"}
            onClick={() => void run()}
            className="h-8 rounded-lg bg-ac px-3.5 font-semibold whitespace-nowrap text-on-ac disabled:opacity-60"
          >
            {busy ? t("mongo.querying") : t("mongo.query")}
          </button>
        </div>
        <div className="flex items-center gap-2.5">
          <label htmlFor={`ai-${tabId}`} className="text-xs whitespace-nowrap text-ac-text">
            AI
          </label>
          <input
            id={`ai-${tabId}`}
            disabled
            title={t("mongo.aiSoon")}
            placeholder={t("mongo.aiPh")}
            className="h-[30px] min-w-[180px] flex-1 rounded-lg border border-dashed border-bd bg-transparent px-2.5 text-tx placeholder:text-mu disabled:cursor-not-allowed"
          />
          <Seg
            label={t("mongo.view")}
            value={view}
            onChange={setView}
            items={[
              { id: "json", label: "JSON" },
              { id: "table", label: t("mongo.view.table") },
            ]}
          />
          {view === "json" && (
            <Seg
              label={t("mongo.fmt")}
              value={fmt}
              onChange={setFmt}
              items={[
                { id: "pretty", label: t("mongo.fmt.pretty"), tip: t("mongo.fmt.prettyTip") },
                { id: "line", label: t("mongo.fmt.line"), tip: t("mongo.fmt.lineTip") },
                { id: "json", label: "JSON", tip: t("mongo.fmt.jsonTip") },
                { id: "ejson", label: "EJSON", tip: t("mongo.fmt.ejsonTip") },
              ]}
            />
          )}
          {status}
        </div>
        {error && <div className="font-mono text-xs break-all whitespace-pre-wrap text-prod">{error}</div>}
      </div>

      <div tabIndex={-1} onKeyDown={onKey} className="relative flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto px-[18px] py-3 outline-none">
        {result && docs.length === 0 && <div className="py-10 text-center text-mu">{t("mongo.noDocs")}</div>}
        {view === "json"
          ? docs.map((d) => {
              const k = idKey(d);
              return (
                <DocCard
                  key={k || JSON.stringify(d).slice(0, 200)}
                  doc={d}
                  fmt={fmt}
                  t={t}
                  conn={conn}
                  db={db}
                  coll={coll}
                  selected={selected === k}
                  onSelect={() => setSelected(k)}
                  flipped={flipped[k] ?? EMPTY}
                  onToggle={(path) =>
                    setFlipped((f) => {
                      const s = new Set(f[k] ?? []);
                      if (s.has(path)) s.delete(path);
                      else s.add(path);
                      return { ...f, [k]: s };
                    })
                  }
                  menuOpen={menu === k}
                  onMenu={() => setMenu((m) => (m === k ? null : k))}
                  onCopy={copy}
                  canEdit={canEdit && k !== ""}
                  editBlocked={k === "" ? t("mongo.edit.noId") : editBlocked}
                  editText={editing?.key === k ? editing.text : null}
                  onEdit={(text) => setEditing(text === null ? null : { key: k, text })}
                  onSaved={(msg) => {
                    setEditing(null);
                    say(msg);
                    void run();
                  }}
                />
              );
            })
          : docs.length > 0 && <DocTable docs={docs} t={t} />}
        {more && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(true)}
            className="h-8 shrink-0 self-center rounded-lg border border-bd px-4 text-tx hover:bg-sel/60 disabled:opacity-60"
          >
            {busy ? t("mongo.querying") : t("mongo.more", { n: result!.req.limit })}
          </button>
        )}
      </div>
      <Toast msg={toast} bottom={20} />
    </>
  );
}

const EMPTY: ReadonlySet<string> = new Set();

function DocCard({
  doc,
  fmt,
  t,
  conn,
  db,
  coll,
  selected,
  onSelect,
  flipped,
  onToggle,
  menuOpen,
  onMenu,
  onCopy,
  canEdit,
  editBlocked,
  editText,
  onEdit,
  onSaved,
}: {
  doc: EJsonDoc;
  fmt: Fmt;
  t: T;
  conn: ConnState;
  db: string;
  coll: string;
  selected: boolean;
  onSelect: () => void;
  flipped: ReadonlySet<string>;
  onToggle: (path: string) => void;
  menuOpen: boolean;
  onMenu: () => void;
  onCopy: (text: string, what: string) => void;
  canEdit: boolean;
  editBlocked: string;
  /** 正在编辑时的文本；null 为查看 */
  editText: string | null;
  onEdit: (text: string | null) => void;
  onSaved: (msg: string) => void;
}) {
  const lines = useMemo(() => (fmt === "pretty" ? docLines(doc, flipped, t) : []), [doc, flipped, fmt, t]);
  const editing = editText !== null;
  return (
    <div
      onMouseDown={onSelect}
      className={cn("relative shrink-0 rounded-[10px] border bg-surf", editing ? "border-ac" : selected ? "border-mu/60" : "border-bd")}
    >
      <div className="flex items-center gap-2 rounded-t-[10px] border-b border-line bg-side px-3 py-1.5">
        <span className="min-w-0 truncate font-mono text-xs text-mu select-text">{doc._id === undefined ? "—" : compact(doc._id)}</span>
        <div className="flex-1" />
        {!editing && (
          <>
            <button
              type="button"
              disabled={!canEdit}
              title={canEdit ? undefined : editBlocked}
              onClick={() => onEdit(pretty(doc, "shell", EDIT_WIDTH))}
              className="h-6 rounded-md border border-bd px-2.5 text-xs text-tx hover:bg-sel/60 disabled:opacity-45"
            >
              {t("mongo.edit")}
            </button>
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={onMenu}
              className="h-6 rounded-md border border-bd px-2.5 text-xs text-tx hover:bg-sel/60"
            >
              {t("mongo.copy")} ▾
            </button>
          </>
        )}
      </div>
      {menuOpen && <CopyMenu doc={doc} t={t} onCopy={onCopy} onClose={onMenu} />}
      {editing ? (
        <DocEditor doc={doc} text={editText} onText={(s) => onEdit(s)} onCancel={() => onEdit(null)} t={t} conn={conn} db={db} coll={coll} onSaved={onSaved} />
      ) : fmt === "pretty" ? (
        <DocTree lines={lines} onToggle={onToggle} />
      ) : fmt === "line" ? (
        <div className="overflow-x-auto px-3 py-2 font-mono text-[12.5px] leading-[21px] whitespace-pre select-text">
          <span className="inline-block w-3.5" />
          <Segs segs={compactSegs(doc, t)} />
        </div>
      ) : (
        <div className="overflow-x-auto py-2 font-mono text-[12.5px] leading-[21px]">{jsonLines(fmt === "json" ? plainJson(doc) : extJson(doc))}</div>
      )}
    </div>
  );
}

function CopyMenu({ doc, t, onCopy, onClose }: { doc: EJsonDoc; t: T; onCopy: (text: string, what: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  const shell = pretty(doc);
  const items = [
    { label: t("mongo.copy.json"), key: "⌘C", sample: JSON.stringify(JSON.parse(plainJson(doc))), text: plainJson(doc), what: "JSON" },
    { label: t("mongo.copy.ejson"), key: "⌘⇧C", sample: JSON.stringify(JSON.parse(extJson(doc))), text: extJson(doc), what: "EJSON" },
    { label: t("mongo.copy.shell"), key: "", sample: compact(doc), text: shell, what: t("mongo.copy.shellWhat") },
  ];
  return (
    <div
      ref={box}
      role="menu"
      aria-label={t("mongo.copy.menu")}
      onKeyDown={(e) => menuArrows(e)}
      onMouseDown={(e) => e.stopPropagation()}
      className="absolute top-[34px] right-2.5 z-20 w-[330px] rounded-[10px] border border-bd bg-menu p-1.5 shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]"
    >
      {items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          onClick={() => onCopy(it.text, it.what)}
          className="flex w-full flex-col items-start gap-[3px] rounded-[7px] px-2.5 py-2 text-left text-tx outline-none hover:bg-sel/70 focus-visible:bg-sel/70"
        >
          <span className="flex w-full">
            <b className="font-semibold">{it.label}</b>
            <span className="ml-auto font-mono text-[11px] text-mu">{it.key}</span>
          </span>
          <span className="max-w-full truncate font-mono text-[11.5px] text-mu">{it.sample}</span>
        </button>
      ))}
    </div>
  );
}

type Check = { kind: "error"; msg: string } | { kind: "id" } | { kind: "none" } | { kind: "ok"; update: DocUpdate; cmd: string };

function DocEditor({
  doc,
  text,
  onText,
  onCancel,
  t,
  conn,
  db,
  coll,
  onSaved,
}: {
  doc: EJsonDoc;
  text: string;
  onText: (s: string) => void;
  onCancel: () => void;
  t: T;
  conn: ConnState;
  db: string;
  coll: string;
  onSaved: (msg: string) => void;
}) {
  const orig = useMemo(() => pretty(doc, "shell", EDIT_WIDTH), [doc]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => area.current?.focus(), []);

  const check: Check = useMemo(() => {
    let next: EJ;
    try {
      next = parseShell(text);
    } catch (e) {
      return { kind: "error", msg: parseMessage(e, "", text, t) };
    }
    if (typeof next !== "object" || next === null || Array.isArray(next)) return { kind: "error", msg: t("mongo.edit.notDoc") };
    const u = buildUpdate(doc, next as EJsonDoc);
    if (u.idChanged) return { kind: "id" };
    if (!Object.keys(u.set).length && !u.unset.length) return { kind: "none" };
    return { kind: "ok", update: u, cmd: updateCommand(coll, doc._id, u) };
  }, [text, doc, coll, t]);
  const diff = useMemo(() => diffLines(orig, text), [orig, text]);

  const save = async () => {
    if (check.kind !== "ok" || saving) return;
    setSaveError(null);
    if (!(await guardWrite(conn, t("confirm.mongoUpdate", { coll }), check.cmd))) return;
    setSaving(true);
    const started = performance.now();
    try {
      const r = await api.mongoUpdate(conn.id, db, coll, doc._id, updateDoc(check.update));
      recordHistory({ connId: conn.id, database: db, sql: check.cmd, status: "ok", elapsedMs: performance.now() - started, affected: r.modified });
      onSaved(r.modified ? t("mongo.edit.saved") : t("mongo.edit.savedSame"));
    } catch (e) {
      const msg = errorText(toAppError(e), t);
      recordHistory({ connId: conn.id, database: db, sql: check.cmd, status: "err", elapsedMs: performance.now() - started, error: msg });
      setSaveError(msg);
    } finally {
      setSaving(false);
    }
  };

  const rows = Math.min(24, Math.max(11, text.split("\n").length + 1));
  const cmdText =
    check.kind === "ok" ? check.cmd : check.kind === "id" ? t("mongo.edit.idChanged") : check.kind === "none" ? t("mongo.edit.noChange") : check.msg;
  return (
    <div
      onKeyDown={(e) => {
        if (!isImeKey(e) && e.key.toLowerCase() === "s" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void save();
        }
      }}
    >
      <div className="flex border-b border-line">
        <textarea
          ref={area}
          aria-label={t("mongo.edit.aria")}
          value={text}
          spellCheck={false}
          wrap="off"
          rows={rows}
          onChange={(e) => onText(e.target.value)}
          className="min-w-0 flex-1 resize-y border-0 border-r border-line bg-surf px-3 py-2.5 font-mono text-[12.5px] leading-5 text-tx outline-none"
        />
        <div className="min-w-0 flex-1 overflow-auto py-2.5 font-mono text-[12.5px] leading-5" style={{ maxHeight: rows * 20 + 20 }}>
          <div className="px-3 pb-1.5 font-sans text-[11.5px] text-mu">{t("mongo.edit.diff")}</div>
          {diff.length === 0 ? (
            <div className="px-3 text-mu">{t("mongo.edit.noDiff")}</div>
          ) : (
            diff.map((x, i) => (
              <div key={i} className={cn("px-3 whitespace-pre", x.sign === "+" ? "bg-add" : "bg-del")}>
                {x.sign === "+" ? "+" : "−"} {x.text.trim()}
              </div>
            ))
          )}
        </div>
      </div>
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <div className="text-[11.5px] text-mu">{t("mongo.edit.willRun")}</div>
        <div
          className={cn(
            "rounded-lg bg-bg px-2.5 py-2 font-mono text-xs leading-[19px] break-all whitespace-pre-wrap",
            check.kind === "error" || check.kind === "id" ? "text-prod" : check.kind === "none" ? "text-mu" : "text-tx",
          )}
        >
          {cmdText}
        </div>
        {saveError && <div className="text-xs text-prod">{saveError}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="h-[30px] rounded-lg border border-bd px-3 text-tx hover:bg-sel/60">
            {t("mongo.edit.cancel")}
          </button>
          <button
            type="button"
            disabled={check.kind !== "ok" || saving}
            onClick={() => void save()}
            className="h-[30px] rounded-lg bg-ac px-3.5 font-semibold text-on-ac disabled:opacity-45"
          >
            {saving ? t("mongo.edit.saving") : t("mongo.edit.save")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DocTable({ docs, t }: { docs: EJsonDoc[]; t: T }) {
  const cols = useMemo(() => {
    const c = flatColumns(docs);
    return c.includes("_id") ? ["_id", ...c.filter((x) => x !== "_id")] : c;
  }, [docs]);
  return (
    <>
      <div className="shrink-0 overflow-auto rounded-[10px] border border-bd">
        <table className="w-full border-collapse font-mono text-[12.5px]">
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c} className="sticky top-0 border-b border-bd bg-side px-2.5 py-2 text-left font-normal whitespace-nowrap text-mu">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {docs.map((d, i) => (
              <tr key={i} className={i % 2 ? "bg-zebra" : "bg-surf"}>
                {cols.map((c) => {
                  const v = cellText(getPath(d, c), t);
                  return (
                    <td key={c} title={v.text} className={cn("max-w-[280px] truncate px-2.5 py-2 whitespace-nowrap select-text", v.cls)}>
                      {v.text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <span className="shrink-0 text-xs text-mu">{t("mongo.tableNote")}</span>
    </>
  );
}
