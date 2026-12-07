/** 表设计器（TableDesigner 设计稿）：改字段、看 DDL 和执行前检查，确认后执行 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useT, type T } from "@/i18n";
import { api } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { highlight } from "@/lib/sqlHighlight";
import type { TableDesign } from "@/lib/types";
import { cn, isImeKey } from "@/lib/utils";
import type { ConnState, Tab } from "@/store";
import {
  TYPE_HINTS,
  checks as runChecks,
  flagged,
  newColumn,
  newDdl,
  origDdl,
  rowState,
  statements,
  type Check,
  type Ctx,
  type DCol,
  type Draft,
  type Level,
} from "./ddl";
import { ctxOf, currentDraft, designer, initDesigner, useDesigner, type DesignerState } from "./state";

const SEG = "flex rounded-[9px] border border-bd bg-side p-[3px]";
const segBtn = (on: boolean) => cn("h-[26px] rounded-md px-3 disabled:cursor-not-allowed disabled:opacity-45", on ? "bg-surf font-semibold text-tx" : "text-mu");
const CELL = "border-b border-line";
const INPUT = "h-7 rounded-md border bg-surf px-2 text-[12.5px] disabled:opacity-60";
const BTN = "h-8 rounded-lg border border-bd bg-transparent px-3 text-tx hover:bg-sel/60";

const LEVEL_STYLE: Record<Level, string> = {
  block: "bg-prod-soft text-prod",
  danger: "bg-prod-soft text-prod",
  warn: "bg-warn-soft text-warn-text",
  tip: "bg-kw-soft text-kw",
  ok: "bg-ac-soft text-ac-text",
};

export function DesignerPane({ tab, conn }: { tab: Tab; conn: ConnState }) {
  const t = useT();
  const dt = tab.designer!;
  useEffect(() => {
    initDesigner(tab.id, { connId: tab.connId, engine: conn.engine, database: dt.database, schema: dt.schema, table: dt.table });
    // 只在第一次打开标签时初始化；之后的表名变化由设计器自己维护
  }, [tab.id]);
  const s = useDesigner(tab.id);

  if (!s || s.design.status === "loading") return <div className="flex flex-1 items-center justify-center text-mu">{t("designer.loading")}</div>;
  if (s.design.status === "error")
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3">
        <span className="max-w-[560px] text-center text-prod">{errorText(s.design.error, t)}</span>
        <button type="button" className={BTN} onClick={() => designer.retry(tab.id)}>
          {t("designer.retry")}
        </button>
      </div>
    );
  const draft = currentDraft(s);
  if (!draft) return null;
  return <Designer tabId={tab.id} s={s} design={s.design.data} draft={draft} conn={conn} />;
}

function Designer({ tabId, s, design, draft, conn }: { tabId: string; s: DesignerState; design: TableDesign; draft: Draft; conn: ConnState }) {
  const t = useT();
  const my = s.engine === "mysql";
  const alter = draft.mode === "alter";
  const ctx = ctxOf(s, design);
  const stmts = useMemo(() => statements(ctx, draft), [ctx.origName, design, draft]);
  const checks = useMemo(() => runChecks(ctx, draft), [ctx.origName, design, draft]);
  const drops = alter ? draft.cols.filter((c) => c.status === "drop").map((c) => c.orig!.name) : [];
  const blocked = checks.some((c) => c.level === "block") || !stmts.length || conn.readOnly || s.applying;
  const [confirm, setConfirm] = useState(false);
  const [toast, setToast] = useState(false);

  useEffect(() => {
    // 切回这个标签时组件会重新挂载：只在刚执行完的那一会儿显示
    const left = s.doneAt + 1800 - Date.now();
    if (left <= 0) return;
    setToast(true);
    const id = setTimeout(() => setToast(false), left);
    return () => clearTimeout(id);
  }, [s.doneAt]);

  const update = (fn: (d: Draft) => Draft) => designer.update(tabId, fn);
  const go = () => {
    if (blocked) return;
    if (drops.length) setConfirm(true);
    else void designer.apply(tabId);
  };

  const connLabel = my ? `${conn.name} · ${s.schema} ·` : `${conn.name} · ${s.database ?? conn.database} · ${s.schema}.`;
  const rowsNote = !alter ? t("designer.rowsCreate") : design.rows === null ? t("designer.rowsUnknown") : t("designer.rowsAlter", { n: design.rows });

  return (
    <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-bg">
      {/* 顶栏：模式、表名 */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-bd bg-surf px-5 py-3">
        <div role="group" aria-label={t("designer.mode")} className={SEG}>
          {(["alter", "create"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={s.mode === m}
              disabled={m === "alter" && !s.origName}
              onClick={() => designer.setMode(tabId, m)}
              className={segBtn(s.mode === m)}
            >
              {t(m === "alter" ? "designer.mode.alter" : "designer.mode.create")}
            </button>
          ))}
        </div>
        <span className="text-mu">{connLabel}</span>
        <input
          aria-label={t("designer.tableName")}
          value={draft.name}
          spellCheck={false}
          onChange={(e) => update((d) => ({ ...d, name: e.target.value }))}
          className="h-8 w-[170px] rounded-lg border border-bd bg-bg px-2.5 font-mono text-[13px] font-semibold text-tx"
        />
        <div className="flex-1" />
        <span className="text-xs text-mu">{rowsNote}</span>
      </div>

      <OptionsBar tabId={tabId} my={my} design={design} draft={draft} />

      <ColumnGrid tabId={tabId} s={s} draft={draft} update={update} />

      {/* 下半部分：DDL 和执行前检查 */}
      <div className="flex h-[300px] shrink-0 border-t border-bd bg-surf">
        <DdlPanel tabId={tabId} s={s} ctx={ctx} draft={draft} stmts={stmts} />
        <div className="flex min-w-0 flex-1 flex-col">
          <CheckList s={s} tabId={tabId} checks={checks} readOnly={conn.readOnly} />
          <div className="flex justify-end gap-2 border-t border-bd px-3.5 py-2.5">
            <button type="button" className={BTN} onClick={() => designer.reset(tabId)} disabled={s.applying}>
              {t("designer.reset")}
            </button>
            <button
              type="button"
              onClick={go}
              disabled={blocked}
              className={cn("h-8 rounded-lg px-3.5 font-semibold text-on-ac disabled:opacity-45", drops.length ? "bg-prod" : "bg-ac")}
            >
              {s.applying ? t("designer.applying") : !alter ? t("designer.create") : drops.length ? t("designer.applyDrop") : t("designer.apply")}
            </button>
          </div>
        </div>
      </div>

      {confirm && (
        <ConfirmDrop
          table={s.origName ?? ""}
          names={drops}
          onCancel={() => setConfirm(false)}
          onGo={() => {
            setConfirm(false);
            void designer.apply(tabId);
          }}
        />
      )}

      {toast && (
        <div role="status" className="absolute top-28 right-[18px] rounded-[9px] bg-tx px-3.5 py-2.5 text-bg">
          {t("designer.done")}
        </div>
      )}
    </div>
  );
}

// ---------------- 表选项 ----------------

function OptionsBar({ tabId, my, design, draft }: { tabId: string; my: boolean; design: TableDesign; draft: Draft }) {
  const t = useT();
  const o = draft.opts;
  const setOpts = (p: Partial<Draft["opts"]>) => designer.update(tabId, (d) => ({ ...d, opts: { ...d.opts, ...p } }));
  const withCurrent = (list: string[], v: string) => (v && !list.includes(v) ? [v, ...list] : list);
  const charsets = withCurrent([...new Set(design.collations.map((c) => c[1]))].sort(), o.charset);
  const collations = withCurrent(
    design.collations.filter((c) => c[1] === o.charset).map((c) => c[0]),
    o.collation,
  );
  const engines = withCurrent(design.engines, o.engine);
  /** 换字符集时排序规则跟着换：库默认的排序规则属于这个字符集就用它，否则用字符集自己的默认 */
  const pickCharset = (cs: string) => {
    const dbCo = design.collations.find((c) => c[0] === design.dbCollation && c[1] === cs);
    const def = design.collations.find((c) => c[1] === cs && c[2]);
    setOpts({ charset: cs, collation: dbCo?.[0] ?? def?.[0] ?? "" });
  };
  const SEL = "h-[30px] rounded-[7px] border bg-surf px-1.5 font-mono text-xs text-tx";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3.5 border-b border-bd bg-bg px-5 py-2.5">
      <b className="text-xs font-semibold">{t("designer.options")}</b>
      {my ? (
        <>
          <label className="flex items-center gap-1.5 text-xs text-mu">
            {t("designer.engine")}
            <select value={o.engine} onChange={(e) => setOpts({ engine: e.target.value })} className={cn(SEL, o.engine !== "InnoDB" ? "border-prod" : "border-bd")}>
              {engines.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-xs text-mu">
            {t("designer.charset")}
            <select value={o.charset} onChange={(e) => pickCharset(e.target.value)} className={cn(SEL, o.charset !== design.dbCharset ? "border-warn" : "border-bd")}>
              {charsets.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-xs text-mu">
            {t("designer.collation")}
            <select value={o.collation} onChange={(e) => setOpts({ collation: e.target.value })} className={cn(SEL, o.collation !== design.dbCollation ? "border-warn" : "border-bd")}>
              {collations.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <span className="text-xs text-mu">
            {t("designer.dbDefault")}
            <span className="font-mono">
              {design.dbCharset} / {design.dbCollation}
            </span>
          </span>
        </>
      ) : (
        <span className="text-xs text-mu">
          {t("designer.pgEncoding")} <span className="font-mono">{design.dbCharset}</span> · {t("designer.collation")}{" "}
          <span className="font-mono">{design.dbCollation}</span> · {t("designer.pgNote")}
        </span>
      )}
    </div>
  );
}

// ---------------- 字段表格 ----------------

function ColumnGrid({ tabId, s, draft, update }: { tabId: string; s: DesignerState; draft: Draft; update: (fn: (d: Draft) => Draft) => void }) {
  const t = useT();
  const create = draft.mode === "create";
  const listId = `designer-types-${tabId}`;
  const handles = useRef<(HTMLDivElement | null)[]>([]);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const patchCol = (key: number, p: Partial<DCol>) => update((d) => ({ ...d, cols: d.cols.map((c) => (c.key === key ? { ...c, ...p } : c)) }));

  // 拖动把手调整字段顺序（只在新建表时；修改表不改字段顺序）
  useEffect(() => {
    if (!drag) return;
    // over：插到第几行前面；等于行数时插到最后
    const move = (e: PointerEvent) => {
      const n = draft.cols.length;
      let over = n;
      for (let i = 0; i < n; i++) {
        const r = handles.current[i]?.getBoundingClientRect();
        if (r && e.clientY < r.top + r.height / 2) {
          over = i;
          break;
        }
      }
      const cur = dragRef.current;
      if (cur && cur.over !== over) setDrag({ ...cur, over });
    };
    const up = () => {
      const cur = dragRef.current;
      setDrag(null);
      if (!cur || cur.over === cur.from || cur.over === cur.from + 1) return;
      update((d) => {
        const cols = [...d.cols];
        const [c] = cols.splice(cur.from, 1);
        cols.splice(cur.over > cur.from ? cur.over - 1 : cur.over, 0, c);
        return { ...d, cols };
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    // drag 从无到有时挂一次监听
  }, [drag === null]);

  const heads = ["", t("designer.col.name"), t("designer.col.type"), t("designer.col.nullable"), t("designer.col.pk"), t("designer.col.default"), t("designer.col.comment"), ""];
  return (
    <div className={cn("min-h-0 flex-1 overflow-auto", drag && "cursor-grabbing select-none")}>
      <datalist id={listId}>
        {TYPE_HINTS[s.engine === "mysql" ? "mysql" : "postgres"].map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      <div className="grid min-w-[900px] grid-cols-[30px_1.2fr_1.4fr_60px_60px_1.2fr_1.3fr_40px]">
        {heads.map((h, i) => (
          <div key={i} className="sticky top-0 z-[1] border-b border-bd bg-side px-2.5 py-2 text-xs text-mu">
            {h}
          </div>
        ))}
        {draft.cols.map((c, i) => {
          const st = rowState(draft, c);
          const drop = c.status === "drop";
          const gen = !!c.orig?.generated;
          const keep = draft.mode === "alter" && c.status === "keep";
          const renamed = keep && c.name !== c.orig!.name;
          const retyped = keep && c.type.trim() !== c.orig!.typeSql;
          const bg = st === "drop" ? "bg-del" : st === "new" ? "bg-add" : st === "mod" ? "bg-mod" : "";
          const moving = drag && drag.over !== drag.from && drag.over !== drag.from + 1;
          const line = moving && drag.over === i ? "shadow-[inset_0_2px_0_var(--ac)]" : moving && drag.over === draft.cols.length && i === draft.cols.length - 1 ? "shadow-[inset_0_-2px_0_var(--ac)]" : "";
          const cell = cn(CELL, bg, line, drag?.from === i && "opacity-50");
          return (
            <div key={c.key} className="contents">
              <div
                ref={(el) => {
                  handles.current[i] = el;
                }}
                aria-hidden
                title={create ? t("designer.drag") : undefined}
                onPointerDown={(e) => {
                  if (!create || e.button !== 0) return;
                  e.preventDefault();
                  setDrag({ from: i, over: i });
                }}
                className={cn(cell, "flex items-center justify-center text-gutter", create ? "cursor-grab" : "opacity-0")}
              >
                ⋮⋮
              </div>
              <div className={cn(cell, "flex flex-col gap-0.5 px-2 py-[5px]")}>
                <input
                  aria-label={t("designer.col.name")}
                  value={c.name}
                  spellCheck={false}
                  disabled={drop}
                  onChange={(e) => patchCol(c.key, { name: e.target.value })}
                  className={cn(INPUT, "font-mono text-tx", renamed ? "border-warn" : "border-bd", drop && "line-through")}
                />
                {renamed && <span className="font-mono text-[11px] text-warn-text">{t("designer.origName", { name: c.orig!.name })}</span>}
              </div>
              <div className={cn(cell, "flex flex-col gap-0.5 px-2 py-[5px]")}>
                <input
                  aria-label={t("designer.col.type")}
                  value={c.type}
                  list={listId}
                  spellCheck={false}
                  disabled={drop || gen}
                  title={gen ? t("designer.generated") : undefined}
                  onChange={(e) => patchCol(c.key, { type: e.target.value })}
                  className={cn(INPUT, "font-mono text-kw", retyped ? "border-warn" : "border-bd")}
                />
                {retyped && <span className="font-mono text-[11px] text-warn-text">{t("designer.origType", { type: c.orig!.typeSql })}</span>}
              </div>
              <div className={cn(cell, "flex items-center justify-center")}>
                <input
                  type="checkbox"
                  aria-label={t("designer.col.nullable")}
                  checked={c.nullable}
                  disabled={drop || gen || c.pk}
                  onChange={() => patchCol(c.key, { nullable: !c.nullable })}
                  className="size-4 accent-ac"
                />
              </div>
              <div className={cn(cell, "flex items-center justify-center")}>
                <input
                  type="checkbox"
                  aria-label={t("designer.col.pk")}
                  checked={c.pk}
                  disabled={drop || gen}
                  // 主键字段不能为空
                  onChange={() => patchCol(c.key, c.pk ? { pk: false } : { pk: true, nullable: false })}
                  className="size-4 accent-ac"
                />
              </div>
              <div className={cn(cell, "flex items-center px-2 py-[5px]")}>
                <input
                  aria-label={t("designer.col.default")}
                  value={gen ? (c.orig!.extra ?? "") : c.def}
                  placeholder={t("designer.none")}
                  spellCheck={false}
                  disabled={drop || gen}
                  title={gen ? t("designer.generated") : undefined}
                  onChange={(e) => patchCol(c.key, { def: e.target.value })}
                  className={cn(INPUT, "w-full border-bd font-mono text-st")}
                />
              </div>
              <div className={cn(cell, "flex items-center px-2 py-[5px]")}>
                <input
                  aria-label={t("designer.col.comment")}
                  value={c.comment}
                  disabled={drop}
                  onChange={(e) => patchCol(c.key, { comment: e.target.value })}
                  className={cn(INPUT, "w-full border-bd text-mu")}
                />
              </div>
              <div className={cn(cell, "flex items-center justify-center")}>
                <button
                  type="button"
                  aria-label={drop ? t("designer.undoDrop") : t("designer.dropCol")}
                  title={drop ? t("designer.undoDrop") : t("designer.dropCol")}
                  onClick={() =>
                    c.status === "new"
                      ? update((d) => ({ ...d, cols: d.cols.filter((x) => x.key !== c.key) }))
                      : patchCol(c.key, { status: drop ? "keep" : "drop" })
                  }
                  className={cn("size-7 rounded-md text-[15px] hover:bg-sel/60", drop ? "text-ac" : "text-mu")}
                >
                  {drop ? "↺" : "×"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => update((d) => ({ ...d, cols: [...d.cols, newColumn(s.engine)] }))}
        className="mx-3.5 my-2 h-7 rounded-lg border border-dashed border-bd px-3 text-mu hover:bg-sel/40"
      >
        {t("designer.addCol")}
      </button>
    </div>
  );
}

// ---------------- DDL ----------------

function DdlPanel({ tabId, s, ctx, draft, stmts }: { tabId: string; s: DesignerState; ctx: Ctx; draft: Draft; stmts: string[] }) {
  const t = useT();
  const my = s.engine === "mysql";
  const alter = draft.mode === "alter";
  const tab = alter ? s.ddlTab : "full";
  const [copied, setCopied] = useState(false);

  const lines = useMemo(() => {
    if (tab === "orig") return origDdl(ctx, draft);
    if (tab === "full") return newDdl(ctx, draft);
    if (!stmts.length) return [t("designer.noChanges")];
    const body = stmts.flatMap((x) => `${x};`.split("\n"));
    return my ? body : ["BEGIN;", ...body, "COMMIT;"];
  }, [tab, ctx, draft, stmts, my, t]);

  const tabs: [typeof tab, Parameters<T>[0]][] = alter
    ? [
        ["diff", "designer.ddl.diff"],
        ["full", "designer.ddl.full"],
        ["orig", "designer.ddl.orig"],
      ]
    : [["full", "designer.ddl.create"]];
  const note =
    tab === "orig" ? t("designer.note.orig") : tab === "full" ? t("designer.note.full") : my ? t("designer.note.my") : t("designer.note.pg");

  return (
    <div className="flex min-w-0 flex-[1.35] flex-col border-r border-bd">
      <div className="flex h-9 shrink-0 items-end gap-0.5 border-b border-bd px-2.5">
        {tabs.map(([id, key]) => (
          <button
            key={id}
            type="button"
            onClick={() => designer.setDdlTab(tabId, id)}
            className={cn("h-[30px] border-b-2 px-3", id === tab ? "border-ac font-semibold text-tx" : "border-transparent text-mu")}
          >
            {t(key)}
          </button>
        ))}
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => {
            void api.clipboardWrite(lines.join("\n")).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
          className="h-[26px] self-center rounded-[7px] border border-bd px-2.5 text-xs text-tx hover:bg-sel/60"
        >
          {copied ? t("designer.copied") : t("designer.copy")}
        </button>
      </div>
      <div className="px-4 pt-1.5 text-[11.5px] text-mu">{note}</div>
      <div className="flex-1 overflow-auto py-1.5 pb-2 font-mono text-[12.5px] leading-[21px]">
        {lines.map((ln, i) => (
          <div key={i} className={cn("flex whitespace-pre", flagged(ctx, ln) && "bg-bar")}>
            <span className="w-9 shrink-0 pr-3 text-right text-gutter select-none">{i + 1}</span>
            <span>{highlight(ln)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------- 执行前检查 ----------------

function CheckList({ s, tabId, checks, readOnly }: { s: DesignerState; tabId: string; checks: Check[]; readOnly: boolean }) {
  const t = useT();
  const nWarn = checks.filter((c) => c.level !== "tip" && c.level !== "ok").length;
  const nTip = checks.filter((c) => c.level === "tip").length;
  const tag: Record<Level, string> = {
    block: t("designer.lv.block"),
    danger: t("designer.lv.danger"),
    warn: t("designer.lv.warn"),
    tip: t("designer.lv.tip"),
    ok: t("designer.lv.ok"),
  };
  const f = s.failure;
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-bd px-4 text-xs">
        <b className="font-semibold">{t("designer.checks")}</b>
        <span className="ml-auto text-mu">{t("designer.checkSummary", { warn: nWarn, tip: nTip })}</span>
      </div>
      <div className="flex flex-1 flex-col gap-[7px] overflow-auto px-3.5 py-2.5">
        {f && (
          <div role="alert" className="flex gap-2 rounded-lg bg-prod-soft px-2.5 py-2 text-[12.5px] leading-normal text-prod">
            <div className="min-w-0 flex-1">
              {f.kind === "other"
                ? errorText(f.error, t)
                : f.kind === "partial"
                  ? t("designer.failedMy", { n: f.n, done: f.done, error: errorText(f.error, t) })
                  : f.kind === "first"
                    ? t("designer.failedFirst", { error: errorText(f.error, t) })
                    : t("designer.failedPg", { n: f.n, error: errorText(f.error, t) })}
              {f.kind !== "other" && f.sql && <div className="mt-1 font-mono text-[11.5px] break-all whitespace-pre-wrap opacity-85">{f.sql}</div>}
            </div>
            <button type="button" aria-label="×" onClick={() => designer.dismissFailure(tabId)} className="size-5 shrink-0 rounded hover:bg-sel/60">
              ×
            </button>
          </div>
        )}
        {readOnly && <div className="rounded-lg bg-warn-soft px-2.5 py-2 text-[12.5px] text-warn-text">{t("designer.readOnly")}</div>}
        {checks.map((c, i) => (
          <div key={i} className={cn("flex gap-2 rounded-lg px-2.5 py-2 text-[12.5px] leading-normal", LEVEL_STYLE[c.level])}>
            <b className="shrink-0 font-semibold">{tag[c.level]}</b>
            <span>{t(c.key, c.params)}</span>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------------- 删除确认 ----------------

function ConfirmDrop({ table, names, onCancel, onGo }: { table: string; names: string[]; onCancel: () => void; onGo: () => void }) {
  const t = useT();
  const [typed, setTyped] = useState("");
  const ok = typed === table;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => !isImeKey(e) && e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-scrim" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div role="dialog" aria-modal aria-label={t("designer.confirm.title")} className="flex w-[460px] flex-col gap-3 rounded-[14px] border border-bd bg-surf p-[22px]">
        <b className="text-base font-semibold text-prod">{t("designer.confirm.title")}</b>
        <span className="leading-relaxed">
          {t("designer.confirm.before")}
          <b className="font-mono">{names.join(t("designer.listSep"))}</b>
          {t("designer.confirm.after")}
        </span>
        <label htmlFor="designer-confirm" className="text-xs text-mu">
          {t("designer.confirm.typeBefore")}
          <b className="font-mono text-tx">{table}</b>
          {t("designer.confirm.typeAfter")}
        </label>
        <input
          id="designer-confirm"
          autoFocus
          value={typed}
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => !isImeKey(e) && e.key === "Enter" && ok && onGo()}
          className="h-[34px] rounded-lg border border-bd bg-bg px-2.5 font-mono text-tx"
        />
        <div className="flex justify-end gap-2">
          <button type="button" className={BTN} onClick={onCancel}>
            {t("designer.confirm.cancel")}
          </button>
          <button type="button" disabled={!ok} onClick={onGo} className="h-8 rounded-lg bg-prod px-3.5 font-semibold text-white disabled:opacity-45">
            {t("designer.confirm.go")}
          </button>
        </div>
      </div>
    </div>
  );
}
