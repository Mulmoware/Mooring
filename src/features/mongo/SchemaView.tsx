import { useEffect, useState } from "react";
import { useLocale, useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatInt } from "@/lib/format";
import type { MongoSchema, MongoSchemaField } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { ConnState } from "@/store";
import { useTabState } from "./state";

const SAMPLES = [100, 1000, 5000];
const MISSING = "\u0000missing";

/** 类型条的颜色，和文档里的值用同一套 */
const COLOR: Record<string, string> = {
  String: "bg-st",
  Double: "bg-nu",
  Int32: "bg-nu",
  Int64: "bg-nu",
  Decimal128: "bg-fn",
  ObjectId: "bg-kw",
  Date: "bg-kw",
  Timestamp: "bg-kw",
  Array: "bg-warn",
  Object: "bg-key",
  Null: "bg-mu",
  Boolean: "bg-fn",
  [MISSING]: "bg-line",
};

const pct = (n: number, of: number) => (of ? (n / of) * 100 : 0);
/** 1% 以下写成 <1%，避免四舍五入成 0% */
const pctText = (p: number) => (p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`);

const NUMERIC = new Set(["Int32", "Int64", "Double", "Decimal128"]);

/** 每个字段一句说明；warn 为 true 时整行标黄 */
export function fieldNote(f: MongoSchemaField, parentPresent: number, t: T): { text: string; warn: boolean } {
  const missing = Math.max(parentPresent - f.present, 0);
  const missPct = pct(missing, parentPresent);
  const types = f.types.filter(([n]) => n !== "Null");
  const nullN = f.types.find(([n]) => n === "Null")?.[1] ?? 0;
  const [main] = types;

  // 类型不一致
  if (types.length > 1) {
    const total = types.reduce((s, [, n]) => s + n, 0);
    const [other, on] = types[1];
    const p = pctText(pct(on, total));
    if (main[0] === "Date" && other === "String") return { text: t("mongo.sc.dateAsString", { p }), warn: true };
    if (NUMERIC.has(main[0]) && other === "String") return { text: t("mongo.sc.numAsString", { p }), warn: true };
    if (NUMERIC.has(main[0]) && NUMERIC.has(other)) {
      // Int32 和 Int64 混用对查询、排序没影响
      const harmless = [main[0], other].every((x) => x === "Int32" || x === "Int64");
      return { text: t("mongo.sc.mixedNum", { p, type: other }), warn: !harmless };
    }
    return { text: t("mongo.sc.mixed", { p, type: other }), warn: true };
  }
  if (nullN > 0 && missing > 0) return { text: t("mongo.sc.nullVsMissing"), warn: false };
  if (missing > 0 && !main) return { text: t("mongo.sc.missing", { p: pctText(missPct) }), warn: true };
  if (missing > 0) {
    const p = pctText(missPct);
    return missPct >= 2 ? { text: t("mongo.sc.missingExists", { p }), warn: true } : { text: t("mongo.sc.missing", { p }), warn: true };
  }
  if (nullN > 0 && main) return { text: t("mongo.sc.someNull", { p: pctText(pct(nullN, f.present)) }), warn: false };
  if (!main) return { text: t("mongo.sc.allNull"), warn: false };
  if (f.values.length) {
    const shown = f.values.slice(0, 4).map(([v, n]) => `${v} ${pctText(pct(n, f.present))}`);
    if (f.values.length > 4) shown.push("…");
    return { text: shown.join(" · "), warn: false };
  }
  if (main[0] === "Array" && f.arrayAvg !== null) return { text: t("mongo.sc.arrayAvg", { n: f.arrayAvg.toFixed(1) }), warn: false };
  return { text: main[0] === "String" ? t("mongo.sc.allString") : t("mongo.sc.all", { type: main[0] }), warn: false };
}

export function SchemaView({ tabId, conn, db, coll }: { tabId: string; conn: ConnState; db: string; coll: string }) {
  const t = useT();
  const locale = useLocale();
  const scope = `schema\u001f${db}\u001f${coll}`;
  const [sample, setSample] = useTabState<number>(tabId, "schemaSample", () => 1000);
  const [data, setData] = useTabState<MongoSchema | null>(tabId, scope, () => null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (n = sample) => {
    setBusy(true);
    setError(null);
    try {
      setData(await api.mongoSchema(conn.id, db, coll, n));
    } catch (e) {
      setError(errorText(toAppError(e), t));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (data === null && conn.status === "on") void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.status, db, coll]);

  // 子字段的“缺失”按父字段出现的次数算，不按全部文档
  const presentOf = new Map(data?.fields.map((f) => [f.path, f.present]) ?? []);
  const parentPresent = (path: string) => {
    const i = path.lastIndexOf(".");
    return i < 0 ? (data?.sampled ?? 0) : (presentOf.get(path.slice(0, i)) ?? data?.sampled ?? 0);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto px-[18px] py-4">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="min-w-0 flex-1 text-xs text-mu">
          {data ? t("mongo.sc.note", { n: formatInt(data.sampled, locale) }) : busy ? t("mongo.sc.sampling") : ""}
        </span>
        <label className="flex items-center gap-1.5 text-xs text-mu">
          {t("mongo.sc.sample")}
          <select
            value={sample}
            onChange={(e) => {
              const n = Number(e.target.value);
              setSample(n);
              void load(n);
            }}
            className="h-7 rounded-lg border border-bd bg-surf px-1.5 text-tx"
          >
            {SAMPLES.map((n) => (
              <option key={n} value={n}>
                {formatInt(n, locale)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => void load()} className="h-7 rounded-lg border border-bd px-2.5 hover:bg-sel/60 disabled:opacity-60">
          {busy ? t("mongo.sc.sampling") : t("mongo.sc.resample")}
        </button>
      </div>
      {error && <div className="text-prod">{error}</div>}
      {data && data.sampled === 0 && <div className="py-10 text-center text-mu">{t("mongo.noDocs")}</div>}
      {data?.fields.map((f) => {
        const of = parentPresent(f.path);
        const note = fieldNote(f, of, t);
        const missing = Math.max(of - f.present, 0);
        const bars: [string, number][] = [...f.types, ...(missing ? [[MISSING, missing] as [string, number]] : [])];
        const sum = bars.reduce((s, [, n]) => s + n, 0);
        const depth = f.path.split(".").length - 1;
        const tip = bars.map(([k, n]) => `${k === MISSING ? t("mongo.sc.missingLabel") : k} ${pctText(pct(n, sum))}`).join(" · ");
        return (
          <div
            key={f.path}
            className={cn("grid items-center gap-3 rounded-lg px-2.5 py-2", note.warn && "bg-warn-soft")}
            style={{ gridTemplateColumns: "200px 1fr 260px" }}
          >
            <span className="truncate font-mono text-[12.5px] select-text" style={{ paddingLeft: depth * 12 }} title={f.path}>
              {depth ? <span className="text-mu">{f.path.slice(0, f.path.lastIndexOf(".") + 1)}</span> : null}
              {f.path.slice(f.path.lastIndexOf(".") + 1)}
            </span>
            <div role="img" aria-label={tip} title={tip} className="flex h-2.5 overflow-hidden rounded-[5px] bg-line">
              {bars.map(([k, n]) => (
                <span key={k} className={COLOR[k] ?? "bg-cm"} style={{ width: `${pct(n, sum)}%` }} />
              ))}
            </div>
            <span className={cn("text-xs", note.warn ? "text-warn-text" : "text-mu")}>{note.text}</span>
          </div>
        );
      })}
    </div>
  );
}
