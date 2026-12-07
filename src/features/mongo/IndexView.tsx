import { useEffect, useState } from "react";
import { useLocale, useT, type T } from "@/i18n";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import type { MongoIndex } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { ConnState } from "@/store";
import { classify, compact } from "./shell";
import { useTabState } from "./state";

const DAY = 86_400_000;

/** 键定义写成 device_id ↑, last_seen ↓ 这样 */
function keysText(keys: unknown): string {
  const c = classify(keys);
  if (c.t !== "object") return compact(keys);
  return Object.entries(c.v)
    .map(([k, v]) => {
      const d = classify(v);
      const n = d.t === "int" || d.t === "double" ? d.v : d.t === "long" ? Number(d.v) : null;
      return n === 1 ? `${k} ↑` : n === -1 ? `${k} ↓` : `${k}: ${compact(v)}`;
    })
    .join(", ");
}

function ttlText(secs: number, t: T) {
  if (secs === 0) return t("mongo.idx.ttlAt");
  if (secs % 86400 === 0) return t("mongo.idx.ttlDays", { n: secs / 86400 });
  if (secs % 3600 === 0) return t("mongo.idx.ttlHours", { n: secs / 3600 });
  return t("mongo.idx.ttlSecs", { n: secs });
}

/** 使用情况：每天平均多少次；一次没用过时提示 */
function usage(ix: MongoIndex, t: T, locale: string): { text: string; warn: boolean; tip?: string } {
  if (ix.ops === null) return { text: "—", warn: false, tip: t("mongo.idx.noStats") };
  const days = ix.since === null ? null : Math.max((Date.now() - ix.since) / DAY, 0);
  const since = ix.since === null ? "" : new Date(ix.since).toLocaleString(locale);
  if (ix.ops === 0) {
    if (days === null || days < 1) return { text: t("mongo.idx.unusedRecent"), warn: false, tip: t("mongo.idx.since", { since }) };
    return { text: t("mongo.idx.unused", { n: Math.floor(days) }), warn: days >= 7, tip: t("mongo.idx.since", { since }) };
  }
  const compactFmt = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  if (days === null || days < 1) return { text: t("mongo.idx.opsTotal", { n: compactFmt.format(ix.ops) }), warn: false, tip: t("mongo.idx.since", { since }) };
  return { text: t("mongo.idx.perDay", { n: compactFmt.format(ix.ops / days) }), warn: false, tip: t("mongo.idx.since", { since }) };
}

export function IndexView({ tabId, conn, db, coll, isView }: { tabId: string; conn: ConnState; db: string; coll: string; isView: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [list, setList] = useTabState<MongoIndex[] | null>(tabId, `idx\u001f${db}\u001f${coll}`, () => null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      setList(await api.mongoIndexes(conn.id, db, coll));
    } catch (e) {
      setError(errorText(toAppError(e), t));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (list === null && conn.status === "on" && !isView) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.status, db, coll]);

  if (isView) return <div className="px-[18px] py-10 text-center text-mu">{t("mongo.idx.viewNote")}</div>;
  const cols = "minmax(0,1.6fr) minmax(0,1.6fr) minmax(0,1.2fr) 80px minmax(0,1.2fr)";
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto px-[18px] py-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-xs text-mu">{list ? t("mongo.idx.count", { n: list.length }) : ""}</span>
        <div className="flex-1" />
        <button type="button" disabled={busy} onClick={() => void load()} className="h-7 rounded-lg border border-bd px-2.5 hover:bg-sel/60 disabled:opacity-60">
          {busy ? t("mongo.querying") : t("mongo.refresh")}
        </button>
      </div>
      {error && <div className="mb-2 text-prod">{error}</div>}
      {list && (
        <div role="table" className="overflow-hidden rounded-[10px] border border-bd">
          <div role="row" className="grid border-b border-bd bg-side text-xs text-mu" style={{ gridTemplateColumns: cols }}>
            {[t("mongo.idx.name"), t("mongo.idx.keys"), t("mongo.idx.props"), t("mongo.idx.size"), t("mongo.idx.usage")].map((h) => (
              <div role="columnheader" key={h} className="px-3 py-2">
                {h}
              </div>
            ))}
          </div>
          {list.map((ix, i) => {
            const u = usage(ix, t, locale);
            const keyCount = classify(ix.keys).t === "object" ? Object.keys(ix.keys as object).length : 1;
            const props: { text: string; cls?: string }[] = [];
            if (ix.name === "_id_") props.push({ text: t("mongo.idx.default") });
            if (ix.unique) props.push({ text: t("mongo.idx.unique") });
            if (keyCount > 1) props.push({ text: t("mongo.idx.compound") });
            if (ix.sparse) props.push({ text: t("mongo.idx.sparse") });
            if (ix.partial !== null) props.push({ text: t("mongo.idx.partial") });
            if (ix.hidden) props.push({ text: t("mongo.idx.hidden"), cls: "text-mu" });
            if (ix.ttlSeconds !== null) props.push({ text: `TTL · ${ttlText(ix.ttlSeconds, t)}`, cls: "text-warn-text" });
            return (
              <div
                role="row"
                key={ix.name}
                className={cn("grid items-center text-[12.5px]", i % 2 ? "bg-zebra" : "bg-surf", i > 0 && "border-t border-line")}
                style={{ gridTemplateColumns: cols }}
              >
                <div role="cell" className="truncate px-3 py-2 font-mono select-text" title={ix.name}>
                  {ix.name}
                </div>
                <div role="cell" className="truncate px-3 py-2 font-mono text-mu select-text" title={compact(ix.keys)}>
                  {keysText(ix.keys)}
                </div>
                <div role="cell" className="px-3 py-2" title={ix.partial !== null ? compact(ix.partial) : undefined}>
                  {props.length
                    ? props.map((p, j) => (
                        <span key={j} className={p.cls}>
                          {j > 0 && <span className="text-mu"> · </span>}
                          {p.text}
                        </span>
                      ))
                    : "—"}
                </div>
                <div role="cell" className="px-3 py-2 text-mu tabular-nums">
                  {ix.size === null ? "—" : formatBytes(ix.size)}
                </div>
                <div role="cell" title={u.tip} className={cn("px-3 py-2", u.warn ? "text-warn-text" : "text-mu")}>
                  {u.text}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {list && <p className="mt-2.5 text-xs text-mu">{t("mongo.idx.note")}</p>}
    </div>
  );
}
