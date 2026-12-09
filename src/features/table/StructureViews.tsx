import { useEffect, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { formatBytes, formatInt, qualifiedName } from "@/lib/format";
import { quoteIdent } from "@/lib/engine";
import type { AiKind, AiLevel, AiTableRules, DdlLine, Engine, ForeignKey, TableStructure } from "@/lib/types";
import { KindSelect } from "@/features/settings/AiPane";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { actions, engineOf, useStore } from "@/store";
import { highlight } from "@/lib/sqlHighlight";

const HEAD = "sticky top-0 border-b border-bd bg-side px-3 py-[9px] text-xs text-mu";
const CELL = "border-b border-line px-3 py-[9px]";
const BTN = "h-7 shrink-0 rounded-[7px] border border-bd bg-transparent px-2.5 whitespace-nowrap text-tx hover:bg-sel/60";

function Badge({ children, className }: { children: React.ReactNode; className: string }) {
  return <span className={cn("rounded px-1.5 py-px text-[10px] whitespace-nowrap", className)}>{children}</span>;
}

/** 允许 AI 访问的连接：这张表对 AI 的级别和敏感字段（只在设置里打开了 AI 访问时显示） */
function useAiRules(connId: string, db: string | null, st: TableStructure) {
  const on = useStore((s) => s.ai.enabled && s.ai.access.includes(connId));
  const [rules, setRules] = useState<AiTableRules | null>(null);
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (!on) return setRules(null);
    let live = true;
    void api.aiTableRules(connId, db, st.schema, st.name).then(
      (r) => live && setRules(r),
      () => live && setRules(null),
    );
    return () => {
      live = false;
    };
  }, [on, connId, db, st.schema, st.name, rev]);
  if (!rules) return null;
  const ref = { database: rules.database, schema: st.schema, table: st.name };
  const field = (column: string) => rules.fields.find((f) => f.column === column);
  return {
    level: rules.level,
    sensitive: (column: string) => !!field(column)?.sensitive,
    source: (column: string) => field(column)?.source,
    kind: (column: string): AiKind => field(column)?.kind ?? "other",
    suggested: (column: string) => rules.suggestions.find((x) => x.column === column)?.kind,
    setKind: (column: string, kind: AiKind) => void api.aiSetField(connId, ref, column, true, kind).then(() => setRev((n) => n + 1)),
    dismiss: (column: string) => void api.aiSetField(connId, ref, column, false).then(() => setRev((n) => n + 1)),
    setLevel: (level: AiLevel) => void api.aiSetLevel(connId, ref, level).then(() => setRev((n) => n + 1)),
    toggle: (column: string) =>
      void api
        .aiSetField(connId, ref, column, !field(column)?.sensitive, rules.suggestions.find((x) => x.column === column)?.kind ?? null)
        .then(() => setRev((n) => n + 1)),
  };
}

function AiBar({ ai }: { ai: NonNullable<ReturnType<typeof useAiRules>> }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2.5 border-b border-bd bg-side/60 px-3 py-2 text-[12.5px]">
      <span className="rounded-[4px] border border-ac/50 px-[4px] text-[9.5px] leading-[14px] font-semibold text-ac-text">AI</span>
      <span className="text-mu">{t("ai.tableAccess")}</span>
      <select
        value={ai.level}
        onChange={(e) => ai.setLevel(e.target.value as AiLevel)}
        aria-label={t("ai.tableAccess")}
        className="h-7 rounded-[7px] border border-bd bg-bg px-2 text-tx outline-none focus:border-ac"
      >
        {(["query", "schema", "hidden"] as const).map((l) => (
          <option key={l} value={l}>
            {t(`ai.level.${l}`)}
          </option>
        ))}
      </select>
      <span className="text-xs text-mu">{t("ai.tableHint")}</span>
    </div>
  );
}

export function ColumnsView({ st, connId, db }: { st: TableStructure; connId: string; db: string | null }) {
  const t = useT();
  const ai = useAiRules(connId, db, st);
  return (
    <>
    {ai && <AiBar ai={ai} />}
    <div className="grid min-w-[900px] grid-cols-[44px_1.3fr_1.1fr_80px_1.3fr_1.6fr]">
      {(["col.no", "col.name", "col.type", "col.nullable", "col.default", "col.comment"] as const).map((k) => (
        <div key={k} className={HEAD}>
          {t(k)}
        </div>
      ))}
      {st.columns.map((c, i) => {
        const bg = i % 2 ? "bg-zebra" : "";
        return (
          <div key={c.name} className="contents">
            <div className={cn(CELL, bg, "font-mono text-gutter")}>{i + 1}</div>
            <div className={cn(CELL, bg, "flex items-center gap-2")}>
              <span className="font-mono font-medium">{c.name}</span>
              {c.pk && <Badge className="bg-warn-soft font-semibold text-warn-text">{t("badge.pk")}</Badge>}
              {c.fk && <Badge className="bg-kw-soft font-semibold text-kw">{t("badge.fk")}</Badge>}
              {c.indexed && !c.pk && <Badge className="border border-bd text-mu">{t("badge.idx")}</Badge>}
              {ai && ai.sensitive(c.name) && (
                <KindSelect value={ai.kind(c.name)} onChange={(k) => ai.setKind(c.name, k)} className="ml-auto" />
              )}
              {ai && !ai.sensitive(c.name) && ai.suggested(c.name) && (
                <span className="ml-auto flex items-center gap-1">
                  <span
                    className="rounded bg-warn-soft px-1.5 py-px text-[10px] whitespace-nowrap text-warn-text"
                    title={t("ai.suggestionsHint")}
                  >
                    {t("ai.looksLike", { kind: t(`ai.kind.${ai.suggested(c.name)!}`) })}
                  </span>
                  <button type="button" onClick={() => ai.dismiss(c.name)} className="rounded border border-bd px-1.5 py-px text-[10px] text-mu hover:bg-sel/60">
                    {t("ai.notSensitive")}
                  </button>
                </span>
              )}
              {ai && (
                <button
                  type="button"
                  onClick={() => ai.toggle(c.name)}
                  aria-pressed={ai.sensitive(c.name)}
                  title={ai.sensitive(c.name) ? t("ai.sensitiveOn", { source: t(`ai.source.${ai.source(c.name) ?? "user"}`) }) : t("ai.sensitiveOff")}
                  className={cn(
                    "rounded px-1.5 py-px text-[10px] whitespace-nowrap",
                    !ai.sensitive(c.name) && !ai.suggested(c.name) && "ml-auto",
                    ai.sensitive(c.name) ? "bg-prod-soft font-semibold text-prod" : "border border-dashed border-bd text-mu opacity-60 hover:opacity-100",
                  )}
                >
                  {ai.sensitive(c.name) ? t("ai.masked") : t("ai.mask")}
                </button>
              )}
            </div>
            <div className={cn(CELL, bg, "font-mono text-kw")}>{c.typeName}</div>
            <div className={cn(CELL, bg, "whitespace-nowrap", c.notNull ? "text-tx" : "text-mu")}>{c.notNull ? "NOT NULL" : t("col.null")}</div>
            <div
              title={c.default ?? undefined}
              className={cn(CELL, bg, "truncate font-mono", c.default === null ? "text-nul italic" : "text-st")}
            >
              {c.default ?? t("col.noDefault")}
            </div>
            <div className={cn(CELL, bg, "text-mu")}>{c.comment}</div>
          </div>
        );
      })}
    </div>
    </>
  );
}

export function IndexesView({ st, engine }: { st: TableStructure; engine: Engine }) {
  const t = useT();
  const locale = useLocale();
  if (st.indexes.length === 0) return <Empty text={t("idx.none")} />;
  const kindCls = {
    primary: "bg-warn-soft text-warn-text",
    unique: "bg-ac-soft text-ac-text",
    partial: "bg-kw-soft text-kw",
    normal: "bg-side text-mu",
  };
  // 非主键、非约束索引，统计里扫描次数为 0：提示可能可以删掉
  const unused = st.indexes.filter((x) => !x.constraint && x.scans === 0);
  return (
    <>
      <div className="grid min-w-[900px] grid-cols-[1.4fr_90px_1.5fr_1.1fr_90px_1.2fr]">
        {(["idx.name", "idx.kind", "idx.columns", "idx.cond", "idx.size", "idx.usage"] as const).map((k) => (
          <div key={k} className={HEAD}>
            {t(k)}
          </div>
        ))}
        {st.indexes.map((x) => (
          <div key={x.name} className="contents">
            <div className={cn(CELL, "py-2.5 font-mono font-medium")} title={x.definition}>
              {x.name}
            </div>
            <div className={cn(CELL, "py-2.5")}>
              <span className={cn("rounded px-[7px] py-0.5 text-[11px]", kindCls[x.kind])}>{t(`idx.kind.${x.kind}`)}</span>
            </div>
            <div className={cn(CELL, "py-2.5 font-mono")}>{x.columns}</div>
            <div className={cn(CELL, "py-2.5 font-mono text-mu")}>{x.predicate ?? "—"}</div>
            <div className={cn(CELL, "py-2.5 text-right font-mono text-nu")}>{x.sizeBytes === null ? "—" : formatBytes(x.sizeBytes)}</div>
            <div className={cn(CELL, "py-2.5", x.scans === 0 ? "text-warn-text" : "text-tx")}>
              {x.scans === null ? "—" : x.scans === 0 ? t("idx.unused") : t("idx.scans", { n: formatInt(x.scans, locale) })}
            </div>
          </div>
        ))}
      </div>
      {unused.map((x) => (
        <div
          key={x.name}
          className="mx-5 my-3.5 flex items-center gap-2.5 rounded-[10px] border border-warn bg-warn-soft px-3.5 py-3 text-warn-text"
        >
          <span>{t("idx.unusedWarn", { name: x.name, size: x.sizeBytes === null ? "—" : formatBytes(x.sizeBytes) })}</span>
          <div className="flex-1" />
          <CopyButton
            className="h-7 rounded-[7px] border border-warn bg-transparent px-2.5 whitespace-nowrap text-warn-text"
            text={
              engine === "mysql"
                ? `DROP INDEX ${quoteIdent(engine, x.name)} ON ${qualifiedName(st.schema, st.name, engine)};`
                : `DROP INDEX ${qualifiedName(st.schema, x.name)};`
            }
            label={t("idx.copyDrop")}
          />
        </div>
      ))}
    </>
  );
}

export function FksView({ st, connId, db }: { st: TableStructure; connId: string; db: string | null }) {
  const t = useT();
  if (st.references.length === 0 && st.referencedBy.length === 0) return <Empty text={t("fk.none")} />;
  const card = (f: ForeignKey, target: { schema: string; table: string }) => (
    <div key={f.name + f.fromTable} className="flex items-center gap-3 rounded-[10px] border border-bd bg-surf px-3.5 py-3">
      <span className="rounded-md bg-side px-2 py-1 font-mono">
        {f.fromTable}.{f.fromColumns.join(", ")}
      </span>
      <svg width="28" height="12" viewBox="0 0 28 12" fill="none" stroke="var(--mu)" strokeWidth="1.6" aria-hidden className="shrink-0">
        <path d="M0 6h26M21 1l5 5-5 5" />
      </svg>
      <span className="rounded-md bg-side px-2 py-1 font-mono">
        {f.toTable}.{f.toColumns.join(", ")}
      </span>
      <span className="truncate font-mono text-xs text-mu">{f.name}</span>
      <div className="flex-1" />
      <span className="shrink-0 text-xs text-mu">{t(`fk.onDelete.${f.onDelete}`)}</span>
      <button type="button" className={BTN} onClick={() => actions.openTableTab(connId, db, target.schema, target.table)}>
        {t("fk.open", { table: target.table })}
      </button>
    </div>
  );
  return (
    <div className="flex flex-col gap-[18px] px-5 py-[18px]">
      {st.references.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold text-mu">{t("fk.references")}</div>
          {st.references.map((f) => card(f, { schema: f.toSchema, table: f.toTable }))}
        </div>
      )}
      {st.referencedBy.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold text-mu">{t("fk.referencedBy")}</div>
          {st.referencedBy.map((f) => card(f, { schema: f.fromSchema, table: f.fromTable }))}
        </div>
      )}
    </div>
  );
}

/** 「初始化用」的规则和默认勾选，顺序与设计稿一致；标签含义见 src-tauri/src/ddl.rs */
type RuleId = "ai" | "cs" | "eng" | "fk" | "cm" | "ine" | "set" | "own" | "seq" | "sch";
const RULES: Partial<Record<Engine, [RuleId, boolean][]>> = {
  mysql: [
    ["ai", true],
    ["cs", true],
    ["eng", true],
    ["fk", false],
    ["cm", false],
    ["ine", false],
  ],
  postgres: [
    ["set", true],
    ["own", true],
    ["seq", true],
    ["sch", true],
    ["fk", false],
    ["cm", false],
    ["ine", false],
  ],
};
type DdlMode = "clean" | "full";
const MODE_KEY = "mooring.ddl.mode";
const rulesKey = (e: Engine) => `mooring.ddl.rules.${e}`;

function loadRules(engine: Engine): Record<string, boolean> {
  const defaults = Object.fromEntries(RULES[engine] ?? []);
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(rulesKey(engine)) ?? "{}") };
  } catch {
    return defaults;
  }
}

/** 按模式和勾选的规则生成要显示的行；mark = 完整模式下会被去掉的部分 */
function renderDdl(src: DdlLine[], clean: boolean, sel: Record<string, boolean>) {
  const lines = src
    .filter((l) => !(clean && l.drop && sel[l.drop]))
    .map((l) => ({
      mark: !clean && !!l.drop && !!sel[l.drop],
      parts: l.parts
        .filter((p) => !p.tag || (p.add ? clean && sel[p.tag] : !(clean && sel[p.tag])))
        .map((p) => ({ text: p.text, mark: !clean && !!p.tag && !p.add && !!sel[p.tag] })),
    }));
  // 去掉了右括号前的最后一项（比如外键）时，把上一行多出来的逗号去掉
  lines.forEach((l, i) => {
    const next = lines[i + 1];
    const lp = l.parts[l.parts.length - 1];
    if (next && /^\)/.test(next.parts.map((p) => p.text).join("")) && lp && lp.text.endsWith(",")) {
      lp.text = lp.text.slice(0, -1);
    }
  });
  return lines;
}

/** 「初始化用」模式的建表语句（按 DDL 页上次勾选的规则），导出 SQL INSERT 时用 */
export function cleanDdlText(st: TableStructure, engine: Engine): string {
  return renderDdl(st.ddlLines, true, loadRules(engine))
    .map((l) => l.parts.map((p) => p.text).join(""))
    .join("\n");
}

export function DdlView({ st, connId, database }: { st: TableStructure; connId: string; database: string | null }) {
  const t = useT();
  const engine = engineOf(connId);
  const rules = RULES[engine] ?? [];
  const [mode, setMode] = useState<DdlMode>(() => (localStorage.getItem(MODE_KEY) === "full" ? "full" : "clean"));
  const [sel, setSel] = useState(() => loadRules(engine));
  const [exported, setExported] = useState(false);
  const clean = mode === "clean";

  const pickMode = (m: DdlMode) => {
    setMode(m);
    localStorage.setItem(MODE_KEY, m);
  };
  const toggle = (id: string) => {
    const next = { ...sel, [id]: !sel[id] };
    setSel(next);
    localStorage.setItem(rulesKey(engine), JSON.stringify(next));
  };

  const count: Record<string, number> = {};
  for (const l of st.ddlLines) {
    if (l.drop) count[l.drop] = (count[l.drop] ?? 0) + 1;
    for (const p of l.parts) if (p.tag) count[p.tag] = (count[p.tag] ?? 0) + 1;
  }
  const lines = renderDdl(st.ddlLines, clean, sel);
  const text = lines.map((l) => l.parts.map((p) => p.text).join("")).join("\n");
  const removed = rules.filter(([id]) => id !== "ine" && sel[id]).reduce((n, [id]) => n + (count[id] ?? 0), 0);

  const exportSql = async () => {
    const path = await api.saveTextFile(`${st.name}.sql`, text + "\n").catch(() => null);
    if (path) {
      setExported(true);
      setTimeout(() => setExported(false), 1500);
    }
  };

  const seg = (on: boolean) =>
    cn("h-[26px] rounded-md border-none px-3", on ? "bg-surf font-semibold text-tx shadow-[0_1px_2px_rgba(60,50,30,.12)]" : "bg-transparent text-mu");

  return (
    <div className="flex flex-col gap-2.5 px-5 py-3.5">
      <div className="flex items-center gap-2.5">
        <div role="tablist" className="flex rounded-lg border border-bd bg-side p-0.5">
          {(["clean", "full"] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => pickMode(m)} className={seg(mode === m)}>
              {t(m === "clean" ? "ddl.mode.clean" : "ddl.mode.full")}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <CopyButton className={BTN} text={text} label={t("ddl.copy")} />
        <button type="button" className={BTN} onClick={() => actions.openSqlTab(connId, text, database)}>
          {t("ddl.openInQuery")}
        </button>
        <button type="button" className={BTN} onClick={() => void exportSql()}>
          {exported ? t("ddl.exported") : t("ddl.export")}
        </button>
      </div>

      <div className="flex items-center gap-2 text-[12.5px] text-mu">
        {clean ? t("ddl.hint.clean") : t(engine === "mysql" ? "ddl.hint.fullMysql" : "ddl.hint.fullPg")}
        {!clean && (
          <>
            <span className="rounded bg-warn-soft px-1.5 py-px text-warn-text">{t("ddl.legend.sample")}</span>
            <span>{t("ddl.legend.rest")}</span>
          </>
        )}
      </div>

      {clean && (
        <div className="flex flex-wrap gap-1.5">
          {rules.map(([id]) => {
            const on = !!sel[id];
            return (
              <button
                key={id}
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() => toggle(id)}
                className={cn(
                  "flex h-7 items-center gap-[7px] rounded-[7px] border px-2.5 text-[12.5px] text-tx",
                  on ? "border-ac bg-ac-soft" : "border-bd bg-transparent",
                )}
              >
                <span
                  className={cn(
                    "box-border flex size-3.5 items-center justify-center rounded-[4px] border-[1.5px]",
                    on ? "border-ac bg-ac" : "border-gutter bg-transparent",
                  )}
                >
                  {on && (
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--on-ac)" strokeWidth="3.5" aria-hidden>
                      <path d="M5 12l5 5 9-10" />
                    </svg>
                  )}
                </span>
                {t(`ddl.rule.${id}`)}
                {id !== "ine" && <span className="font-mono text-[11px] text-mu">{t("ddl.places", { n: count[id] ?? 0 })}</span>}
              </button>
            );
          })}
        </div>
      )}

      <div
        className="overflow-auto rounded-[10px] border border-bd bg-surf py-3 font-mono text-[12.5px] leading-[21px] select-text"
        style={{ maxHeight: clean ? 470 : 560 }}
      >
        {lines.map((ln, i) => (
          <div key={i} className="flex min-h-[21px] whitespace-pre">
            <span className="w-10 shrink-0 pr-3.5 text-right text-gutter select-none">{i + 1}</span>
            <span className="pr-4">
              {ln.parts.map((p, j) => (
                <span key={j} className={cn("rounded-[3px]", (p.mark || ln.mark) && "bg-warn-soft")}>
                  {highlight(p.text)}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
      <div className="text-xs text-mu">
        {clean ? t("ddl.foot.clean", { n: removed, lines: lines.length }) : t("ddl.foot.full", { lines: lines.length })}
      </div>
    </div>
  );
}

export function StatsView({ st }: { st: TableStructure }) {
  const t = useT();
  const locale = useLocale();
  const s = st.stats;
  const n = (v: number | null) => (v === null ? t("stats.unknown") : formatInt(v, locale));
  const total = (s.liveTuples ?? 0) + (s.deadTuples ?? 0);
  const items: [string, string][] = [
    [t("stats.rows"), n(s.rows)],
    [t("stats.tableSize"), formatBytes(s.tableBytes)],
    [t("stats.indexSize"), formatBytes(s.indexBytes)],
    [t("stats.dead"), s.deadTuples === null ? t("stats.unknown") : total ? `${((s.deadTuples / total) * 100).toFixed(1)}%` : "0%"],
    [t("stats.vacuum"), s.lastVacuum ?? t("stats.never")],
    [t("stats.analyze"), s.lastAnalyze ?? t("stats.never")],
    [t("stats.seq"), n(s.seqScans)],
    [t("stats.idx"), n(s.idxScans)],
  ];
  return (
    <div className="grid grid-cols-4 gap-3 p-5">
      {items.map(([k, v]) => (
        <div key={k} className="flex flex-col gap-1.5 rounded-[10px] border border-bd bg-surf px-4 py-3.5">
          <span className="text-xs text-mu">{k}</span>
          <span className="font-mono text-lg font-medium">{v}</span>
        </div>
      ))}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="px-5 py-10 text-center text-mu">{text}</div>;
}

export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? t("detail.copied") : label}
    </button>
  );
}
