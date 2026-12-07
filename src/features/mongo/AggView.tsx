import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatInt } from "@/lib/format";
import type { MongoAggPreview } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Toast, useToast } from "@/features/table/EditParts";
import type { ConnState } from "@/store";
import { collRef, compact, parseShell, pretty, toEjson, type EJ } from "./shell";
import { DocTree, docLines, menuArrows } from "./render";
import { parseMessage } from "./DocsView";
import { loadPipeline, newStage, savePipeline, useTabState, type Stage } from "./state";

/** 预览时先取多少个文档、结果显示几个 */
const SAMPLE = 1000;
const SHOW = 5;

/** 添加阶段时可选的操作和参数模板 */
const TEMPLATES: [string, string][] = [
  ["$match", "{ status: \"online\" }"],
  ["$project", "{ _id: 0, device_id: 1 }"],
  ["$group", "{ _id: \"$location.city\", n: { $sum: 1 } }"],
  ["$sort", "{ n: -1 }"],
  ["$limit", "20"],
  ["$skip", "0"],
  ["$unwind", "\"$tags\""],
  ["$addFields", "{ }"],
  ["$set", "{ }"],
  ["$unset", "\"field\""],
  ["$lookup", "{\n  from: \"other\",\n  localField: \"_id\",\n  foreignField: \"ref\",\n  as: \"joined\"\n}"],
  ["$count", "\"n\""],
  ["$sortByCount", "\"$status\""],
  ["$bucket", "{ groupBy: \"$x\", boundaries: [0, 10, 100], default: \"other\" }"],
  ["$facet", "{ }"],
  ["$sample", "{ size: 10 }"],
  ["$replaceRoot", "{ newRoot: \"$doc\" }"],
];

/** 结果是分组的操作：计数写“n 个分组” */
const GROUPING = new Set(["$group", "$bucket", "$bucketAuto", "$sortByCount", "$count", "$facet"]);

const NONE: ReadonlySet<string> = new Set();

type Parsed = { ok: true; stage: Record<string, EJ> } | { ok: false; msg: string };

export function AggView({ tabId, conn, db, coll, total }: { tabId: string; conn: ConnState; db: string; coll: string; total: number | null }) {
  const t = useT();
  const locale = useLocale();
  const scope = `agg\u001f${db}\u001f${coll}`;
  const [stages, setStages] = useTabState<Stage[]>(tabId, `${scope}\u001fstages`, () => loadPipeline(conn.id, db, coll) ?? [newStage("$match", "{ }")]);
  const [selected, setSelected] = useTabState<number>(tabId, `${scope}\u001fsel`, () => 0);
  const [preview, setPreview] = useTabState<MongoAggPreview | null>(tabId, `${scope}\u001fpreview`, () => null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [flipped, setFlipped] = useState<Record<number, Set<string>>>({});
  const [toast, say] = useToast();
  const seq = useRef(0);

  useEffect(() => savePipeline(conn.id, db, coll, stages), [conn.id, db, coll, stages]);

  const parsed: Parsed[] = useMemo(
    () =>
      stages.map((s) => {
        try {
          const op = s.op.trim();
          if (!/^\$[A-Za-z]+$/.test(op)) return { ok: false, msg: t("mongo.agg.badOp") };
          return { ok: true, stage: { [op]: parseShell(s.body) } };
        } catch (e) {
          return { ok: false, msg: parseMessage(e, "", s.body, t) };
        }
      }),
    [stages, t],
  );
  // 第一个写错的阶段之后都跑不了
  const firstBad = parsed.findIndex((p, i) => !p.ok && stages[i].enabled);
  const runnable = firstBad < 0 ? stages.length : firstBad;
  const sel = Math.min(selected, Math.max(stages.length - 1, 0));

  // 改动后稍等一下再预览，避免每敲一个字都发一次
  const sig = JSON.stringify([parsed.slice(0, runnable).map((p, i) => (p.ok ? [p.stage, stages[i].enabled] : null)), Math.min(sel, runnable - 1)]);
  useEffect(() => {
    if (conn.status !== "on" || runnable === 0) {
      if (runnable === 0) setPreview(null);
      return;
    }
    const my = ++seq.current;
    const timer = window.setTimeout(async () => {
      setBusy(true);
      try {
        const list = parsed.slice(0, runnable).map((p, i) => ({ stage: p.ok ? p.stage : {}, enabled: stages[i].enabled }));
        const r = await api.mongoAggregate(conn.id, db, coll, list, Math.min(sel, runnable - 1), SAMPLE, SHOW);
        if (my !== seq.current) return;
        setPreview(r);
        setFlipped({});
        setError(null);
      } catch (e) {
        if (my !== seq.current) return;
        setError(errorText(toAppError(e), t));
      } finally {
        if (my === seq.current) setBusy(false);
      }
    }, 450);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, conn.status, conn.id, db, coll]);

  const patch = (i: number, p: Partial<Stage>) => setStages((list) => list.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= stages.length) return;
    setStages((list) => {
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    if (sel === i) setSelected(j);
    else if (sel === j) setSelected(i);
  };
  const remove = (i: number) => {
    setStages((list) => list.filter((_, j) => j !== i));
    if (sel >= i && sel > 0) setSelected(sel - 1);
  };
  const add = (op: string, body: string) => {
    setStages((list) => [...list, newStage(op, body)]);
    setSelected(stages.length);
    setAdding(false);
  };

  const okStages = parsed.flatMap((p, i) => (p.ok && stages[i].enabled ? [p.stage] : []));
  const copy = async (lang: "java" | "node") => {
    if (firstBad >= 0) {
      say(t("mongo.agg.fixFirst"));
      return;
    }
    const text = lang === "java" ? javaCode(coll, okStages) : nodeCode(coll, okStages);
    try {
      await api.clipboardWrite(text);
      say(t("mongo.copied", { what: lang === "java" ? "Java" : "Node.js" }));
    } catch (e) {
      say(errorText(toAppError(e), t));
    }
  };

  const countText = (i: number) => {
    const n = preview?.counts[i];
    if (n === null || n === undefined) return null;
    return t(GROUPING.has(stages[i].op.trim()) ? "mongo.agg.groups" : "mongo.agg.docs", { n: formatInt(n, locale) });
  };
  const shown = Math.min(sel, runnable - 1);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[430px] max-w-[50%] min-w-[300px] shrink-0 flex-col border-r border-bd">
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-2.5">
          <input
            disabled
            title={t("mongo.aiSoon")}
            placeholder={t("mongo.agg.aiPh")}
            aria-label={t("mongo.agg.aiPh")}
            className="h-[30px] min-w-0 flex-1 rounded-lg border border-dashed border-bd bg-transparent px-2.5 placeholder:text-mu disabled:cursor-not-allowed"
          />
          <button
            type="button"
            disabled
            title={t("mongo.aiSoon")}
            className="h-[30px] rounded-lg border border-ac bg-ac-soft px-2.5 font-semibold whitespace-nowrap text-ac-text disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t("mongo.agg.aiGen")}
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3.5 py-3">
          <div className="text-xs text-mu">
            <span className="font-mono">
              {db}.{coll}
            </span>
            {total !== null && ` · ${t("mongo.agg.docs", { n: formatInt(total, locale) })}`}
          </div>
          {stages.map((s, i) => {
            const p = parsed[i];
            const err = !p.ok ? p.msg : preview && i < runnable ? preview.errors[i] : null;
            const isSel = i === sel;
            const blocked = i > firstBad && firstBad >= 0;
            const n = !blocked && s.enabled ? countText(i) : null;
            return (
              <div key={s.id} className="flex flex-col gap-1.5">
                <div
                  onMouseDown={() => setSelected(i)}
                  className={cn("rounded-[10px] border bg-surf", isSel ? "border-ac" : "border-bd", !s.enabled && "opacity-60")}
                >
                  <div className="flex items-center gap-2 px-2.5 pt-2 pb-1">
                    <input
                      value={s.op}
                      spellCheck={false}
                      aria-label={t("mongo.agg.op")}
                      onChange={(e) => patch(i, { op: e.target.value })}
                      onFocus={() => setSelected(i)}
                      list="mongo-agg-ops"
                      className="h-6 w-[118px] rounded-md bg-kw-soft px-2 font-mono text-xs font-semibold text-kw outline-none focus:ring-1 focus:ring-kw"
                    />
                    <span className="text-[11.5px] text-mu">{t("mongo.agg.step", { n: i + 1 })}</span>
                    <div className="flex-1" />
                    <IconBtn label={t("mongo.agg.up")} disabled={i === 0} onClick={() => move(i, -1)}>
                      ↑
                    </IconBtn>
                    <IconBtn label={t("mongo.agg.down")} disabled={i === stages.length - 1} onClick={() => move(i, 1)}>
                      ↓
                    </IconBtn>
                    <IconBtn label={t("mongo.agg.remove")} onClick={() => remove(i)}>
                      ×
                    </IconBtn>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={s.enabled}
                      onClick={() => patch(i, { enabled: !s.enabled })}
                      className={cn("h-[22px] rounded-md px-2 text-[11.5px] whitespace-nowrap", s.enabled ? "bg-ac-soft text-ac-text" : "bg-sel text-mu")}
                    >
                      {s.enabled ? t("mongo.agg.on") : t("mongo.agg.off")}
                    </button>
                  </div>
                  {isSel ? (
                    <textarea
                      value={s.body}
                      spellCheck={false}
                      aria-label={t("mongo.agg.body", { n: i + 1 })}
                      rows={Math.min(14, Math.max(2, s.body.split("\n").length))}
                      onChange={(e) => patch(i, { body: e.target.value })}
                      className="block w-full resize-y rounded-b-[10px] border-0 bg-transparent px-3 pt-0.5 pb-2.5 font-mono text-[12.5px] leading-5 text-tx outline-none"
                    />
                  ) : (
                    <pre className="m-0 max-h-[120px] overflow-hidden px-3 pt-0.5 pb-2.5 font-mono text-[12.5px] leading-5 whitespace-pre-wrap text-tx">
                      {s.body}
                    </pre>
                  )}
                  {err && <div className="border-t border-line px-3 py-1.5 font-mono text-xs break-all whitespace-pre-wrap text-prod">{err}</div>}
                </div>
                {n && <div className="pl-3.5 text-xs text-mu">↓ {n}</div>}
              </div>
            );
          })}
          <div className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={adding}
              onClick={() => setAdding((v) => !v)}
              className="h-8 w-full rounded-[10px] border border-dashed border-bd text-mu hover:bg-sel/50 hover:text-tx"
            >
              + {t("mongo.agg.add")}
            </button>
            {adding && <AddMenu onPick={add} onClose={() => setAdding(false)} label={t("mongo.agg.add")} />}
          </div>
          <datalist id="mongo-agg-ops">
            {TEMPLATES.map(([op]) => (
              <option key={op} value={op} />
            ))}
          </datalist>
        </div>
      </div>

      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line px-[18px] py-2.5">
          <span className="font-semibold whitespace-nowrap">
            {runnable > 0 ? t("mongo.agg.after", { n: shown + 1, show: SHOW }) : t("mongo.agg.none")}
          </span>
          {busy && <span className="text-xs whitespace-nowrap text-mu">{t("mongo.querying")}</span>}
          {preview && !busy && <span className="text-xs whitespace-nowrap text-mu">{preview.elapsedMs} ms</span>}
          <div className="flex-1" />
          <button type="button" onClick={() => void copy("java")} className="h-7 rounded-lg border border-bd px-2.5 whitespace-nowrap hover:bg-sel/60">
            {t("mongo.agg.copyJava")}
          </button>
          <button type="button" onClick={() => void copy("node")} className="h-7 rounded-lg border border-bd px-2.5 whitespace-nowrap hover:bg-sel/60">
            {t("mongo.agg.copyNode")}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto py-1.5">
          {stages[shown] && !stages[shown].enabled && !error && (
            <div className="px-[18px] py-1.5 text-xs text-mu">{t("mongo.agg.offNote")}</div>
          )}
          {error ? (
            <div className="px-[18px] py-1.5 break-all whitespace-pre-wrap text-prod">{error}</div>
          ) : preview && runnable > 0 ? (
            preview.docs.length ? (
              preview.docs.map((d, i) => (
                <div key={i} className={cn("px-1.5", i > 0 && "border-t border-line")}>
                  <DocTree
                    lines={docLines(d, flipped[i] ?? NONE, t)}
                    onToggle={(path) =>
                      setFlipped((f) => {
                        const s = new Set(f[i] ?? []);
                        if (s.has(path)) s.delete(path);
                        else s.add(path);
                        return { ...f, [i]: s };
                      })
                    }
                  />
                </div>
              ))
            ) : (
              <div className="px-[18px] py-1.5 text-mu">{t("mongo.agg.empty")}</div>
            )
          ) : null}
        </div>
        <div className="shrink-0 border-t border-line px-[18px] py-2 text-xs text-mu">
          {t("mongo.agg.note", { n: formatInt(SAMPLE, locale) })}
        </div>
        <Toast msg={toast} bottom={48} />
      </div>
    </div>
  );
}

function IconBtn({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-[22px] place-items-center rounded-md text-mu hover:bg-sel hover:text-tx disabled:opacity-35 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

function AddMenu({ onPick, onClose, label }: { onPick: (op: string, body: string) => void; onClose: () => void; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: "nearest" });
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    const close = (e: MouseEvent) => !box.current?.parentElement?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  return (
    <div
      ref={box}
      role="menu"
      aria-label={label}
      onKeyDown={(e) => menuArrows(e, 3)}
      className="mt-1.5 grid w-full grid-cols-3 gap-0.5 rounded-[10px] border border-bd bg-menu p-1.5 shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px]"
    >
      {TEMPLATES.map(([op, body]) => (
        <button
          key={op}
          type="button"
          role="menuitem"
          onClick={() => onPick(op, body)}
          className="rounded-md px-2 py-1.5 text-left font-mono text-xs text-tx outline-none hover:bg-sel/70 focus-visible:bg-sel/70"
        >
          {op}
        </button>
      ))}
    </div>
  );
}

// ---------------- 复制成代码 ----------------

const indent = (s: string, pad: string) => s.split("\n").join(`\n${pad}`);

/** Node.js 驱动：db.collection("x").aggregate([...]).toArray() */
export function nodeCode(coll: string, stages: Record<string, EJ>[]): string {
  const body = stages.map((s) => `  ${indent(pretty(s, "node", 76, 2), "  ")}`).join(",\n");
  return `const docs = await db\n  .collection(${JSON.stringify(coll)})\n  .aggregate([\n${body.replace(/^/gm, "  ")}\n  ])\n  .toArray();\n`;
}

/** Spring Data MongoDB：每一步用 Extended JSON 交给 Document.parse，类型不丢 */
export function javaCode(coll: string, stages: Record<string, EJ>[]): string {
  const java = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const steps = stages.map((s) => `    ctx -> Document.parse(${java(JSON.stringify(toEjson(s)))})`).join(",\n");
  return [
    "import java.util.List;",
    "import org.bson.Document;",
    "import org.springframework.data.mongodb.core.aggregation.Aggregation;",
    "",
    "Aggregation aggregation = Aggregation.newAggregation(",
    steps,
    ");",
    `List<Document> result = mongoTemplate.aggregate(aggregation, ${JSON.stringify(coll)}, Document.class).getMappedResults();`,
    "",
  ].join("\n");
}

/** mongosh 写法（记进历史用） */
export function shellCode(coll: string, stages: Record<string, EJ>[]): string {
  return `${collRef(coll)}.aggregate([ ${stages.map((s) => compact(s)).join(", ")} ])`;
}
