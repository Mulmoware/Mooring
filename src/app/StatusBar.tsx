import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { api } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes, formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RedisOverview } from "@/lib/types";
import { useRedisTabDb } from "@/features/redis/RedisPane";
import { cancelJob, dismissJob, useExportJob } from "@/features/export/jobs";
import { actions, metaKey, useStore } from "@/store";
import { useGeneral } from "@/settings/general";
import { refreshMemory, useMemory, type MemSample } from "./memory";
import { useActiveConn, useActiveTab } from "./hooks";

/** 每隔 ms 毫秒调用一次 fn，key 变化时立即重来；key 为 null 时不调用 */
function usePoll<T>(key: string | null, ms: number, fn: () => Promise<T>): T | null {
  const [v, setV] = useState<T | null>(null);
  useEffect(() => {
    setV(null);
    if (key === null) return;
    let live = true;
    const tick = () => void fn().then((r) => live && setV(r), () => {});
    tick();
    const timer = setInterval(tick, ms);
    return () => {
      live = false;
      clearInterval(timer);
    };
    // fn 随 key 变化，不单独作为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ms]);
  return v;
}

export function StatusBar() {
  const t = useT();
  const locale = useLocale();
  const conn = useActiveConn();
  const tab = useActiveTab();
  const historyOpen = useStore((s) => s.history.open);
  const tt = tab?.table;
  const st = useStore((s) => (tab && tt ? s.structures[metaKey(tab.connId, tt.database, tt.schema, tt.name)] : undefined));
  const redisOn = conn?.engine === "redis" && conn.status === "on" && !historyOpen;
  const redisDb = useRedisTabDb(redisOn ? tab?.id : undefined) ?? (conn?.database || "0");
  const overview = usePoll<RedisOverview>(redisOn && conn ? conn.id : null, 10_000, () => api.redisOverview(conn!.id));

  const status = t(!conn ? "status.none" : `status.${conn.status}`);
  const dot = conn?.status === "on" ? "var(--ac)" : conn?.status === "error" ? "var(--prod)" : "var(--mu)";

  let middle: string | null = null;
  let right: string | null = null;
  if (conn && !historyOpen) {
    if (tt) {
      middle = `${tt.database ?? conn.database} · ${tt.schema}`;
      if (st?.status === "ok") {
        const pk = st.data.columns.filter((c) => c.pk).map((c) => c.name);
        right = pk.length ? t("status.pk", { cols: pk.join(", ") }) : t("status.noPk");
      }
    } else if (conn.engine === "mongo") {
      const m = tab?.connId === conn.id ? tab.mongo : undefined;
      middle = m?.collection ? `${m.database} · ${m.collection}` : m?.database || conn.database || null;
      if (conn.topology) right = t("status.readPref", { pref: conn.topology.readPreference });
    } else if (tab?.designer) {
      middle = `${tab.designer.database ?? conn.database} · ${tab.designer.schema}`;
    } else if (conn.engine === "redis") {
      const keys = overview?.keyspace.find((k) => String(k.index) === redisDb)?.keys ?? 0;
      middle = overview
        ? overview.usedMemory !== null
          ? t("status.redisKeys", { n: formatInt(keys, locale), mem: formatBytes(overview.usedMemory) })
          : t("status.redisKeysOnly", { n: formatInt(keys, locale) })
        : `db${redisDb}`;
      if (overview) right = t("status.latency", { ms: overview.latencyMs < 10 ? overview.latencyMs.toFixed(1) : String(Math.round(overview.latencyMs)) });
    } else {
      middle = conn.database || conn.user;
      if (tab) right = t("status.cursor", { line: tab.cursor.line, col: tab.cursor.col });
    }
  }

  return (
    <div className="relative flex h-7 shrink-0 items-center gap-4 border-t border-chrome-line bg-chrome px-3.5 text-xs text-mu">
      <span className="flex items-center gap-1.5">
        <span className="size-1.5 rounded-full" style={{ background: dot }} />
        {status}
      </span>
      {middle && <span className="truncate">{middle}</span>}
      {conn?.status === "error" && conn.error && <span className="truncate text-prod">{errorText(conn.error, t)}</span>}
      <div className="flex-1" />
      <ExportStatus />
      {right && <span className="shrink-0">{right}</span>}
      <MemoryButton />
    </div>
  );
}

const MB = 1024 * 1024;
const mbText = (n: number) => (n < 10 * MB ? (n / MB).toFixed(1).replace(/\.0$/, "") : String(Math.round(n / MB)));

/** 折线的点：按最近的最低、最高值缩放，至少留 1 MB 的范围 */
function points(hist: MemSample[], w: number, h: number) {
  const vals = hist.length > 1 ? hist.map((s) => s.total / MB) : [hist[0]?.total / MB || 0, hist[0]?.total / MB || 0];
  const lo = Math.min(...vals) * 0.9;
  const hi = Math.max(Math.max(...vals) * 1.05, lo + 1);
  return vals.map((v, i) => `${((i / (vals.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - lo) / (hi - lo)) * (h - 4)).toFixed(1)}`).join(" ");
}

/** 状态栏右下角：小折线 + 总内存，点开看最近 10 分钟的曲线和各部分占用 */
function MemoryButton() {
  const t = useT();
  const { latest, history } = useMemory();
  const alertMb = useGeneral().memoryAlertMb;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [open]);

  if (!latest) return null;
  const totalMb = latest.total / MB;
  const over = alertMb > 0 && totalMb > alertMb;
  const results = Math.min(latest.results, latest.main);
  // tabs / activeTabId 变化时重新算能释放的标签页
  void tabs;
  void activeTabId;
  const freeable = actions.backgroundResults().length > 0;
  const rows = [
    { label: t("mem.ui"), sub: t("mem.uiSub", { n: latest.webviewProcesses }), bytes: latest.webview, color: "var(--ac)" },
    { label: t("mem.core"), sub: t("mem.coreSub", { n: latest.connections }), bytes: latest.main - results, color: "var(--kw)" },
    { label: t("mem.results"), sub: t("mem.resultsSub", { n: latest.resultSets }), bytes: results, color: "var(--warn)", free: freeable },
  ];

  const peak = history.reduce<MemSample | null>((p, s) => (!p || s.total > p.total ? s : p), null);
  const peakSize = peak ? `${mbText(peak.total)} MB` : "";
  const peakText = !peak
    ? ""
    : peak.activity?.kind === "export"
      ? peak.activity.name
        ? t("mem.peakExport", { size: peakSize, name: peak.activity.name })
        : t("mem.peakExporting", { size: peakSize })
      : peak.activity?.kind === "query"
        ? t("mem.peakQuery", { size: peakSize })
        : t("mem.peak", { size: peakSize });
  const minutes = history.length ? Math.round((Date.now() - history[0].at) / 60_000) : 0;
  const line = points(history, 292, 44);

  return (
    <div ref={box} className="flex shrink-0">
      <button
        type="button"
        aria-expanded={open}
        title={t("mem.button", { size: `${mbText(latest.total)} MB` })}
        onClick={() => setOpen((o) => !o)}
        className={cn("-mr-1.5 flex h-[22px] items-center gap-[7px] rounded-md px-2", open ? "bg-sel" : "hover:bg-sel/60", over ? "text-warn-text" : "text-mu")}
      >
        <svg width="34" height="12" viewBox="0 0 34 12" aria-hidden>
          <polyline points={points(history, 34, 12)} fill="none" stroke={over ? "var(--warn)" : "var(--ac)"} strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
        </svg>
        <span className="font-mono">{mbText(latest.total)} MB</span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("mem.aria")}
          className="absolute right-2 bottom-[34px] z-20 flex w-[320px] flex-col gap-3 rounded-xl border border-bd bg-menu p-3.5 text-[12.5px] text-tx shadow-[0_12px_32px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]"
        >
          <div className="flex items-baseline gap-2">
            <span className="font-semibold">{t("mem.title")}</span>
            <div className="flex-1" />
            <span className={cn("font-mono text-xl font-semibold", over && "text-warn-text")}>{mbText(latest.total)}</span>
            <span className="text-mu">MB</span>
          </div>
          {over && <div className="-mt-2 text-[11.5px] text-warn-text">{t("mem.over", { n: alertMb })}</div>}
          <svg width="292" height="44" viewBox="0 0 292 44" aria-hidden className="block">
            <polygon points={`0,44 ${line} 292,44`} fill="var(--ac-soft)" />
            <polyline points={line} fill="none" stroke="var(--ac)" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
          <div className="-mt-2 flex justify-between gap-2 text-[11px] text-mu">
            <span className="shrink-0">{minutes < 1 ? t("mem.justNow") : t("mem.ago", { n: minutes })}</span>
            <span className="truncate">{peakText}</span>
            <span className="shrink-0">{t("mem.now")}</span>
          </div>
          <div className="flex flex-col gap-[9px]">
            {rows.map((r) => (
              <div key={r.label} className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span>{r.label}</span>
                  <span className="truncate text-[11.5px] text-mu">{r.sub}</span>
                  <div className="flex-1" />
                  {r.free && (
                    <button
                      type="button"
                      title={t("mem.freeTitle")}
                      onClick={() => {
                        actions.releaseBackgroundResults();
                        refreshMemory();
                      }}
                      className="h-5 rounded-[5px] border border-bd bg-transparent px-[7px] text-[11.5px] text-tx hover:bg-sel/60"
                    >
                      {t("mem.free")}
                    </button>
                  )}
                  <span className="w-14 text-right font-mono">{mbText(Math.max(0, r.bytes))} MB</span>
                </div>
                <div className="h-1 rounded-sm bg-sel">
                  <div className="h-full rounded-sm" style={{ width: `${Math.min(100, (Math.max(0, r.bytes) / latest.total) * 100)}%`, background: r.color }} />
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-2 border-t border-bd pt-2.5 text-[11.5px] text-mu">
            <span>{t("mem.freeNote")}</span>
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                actions.openSettings("general");
              }}
              className="shrink-0 border-none bg-transparent p-0 text-mu underline hover:text-tx"
            >
              {alertMb ? t("mem.alert", { n: alertMb }) : t("mem.alertOff")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const MAC = navigator.userAgent.includes("Mac");

/** 导出任务：进行中显示进度和取消，完成后可在访达中显示 */
function ExportStatus() {
  const t = useT();
  const locale = useLocale();
  const job = useExportJob();
  if (!job) return null;
  const rows = formatInt(job.rows, locale);
  const link = "shrink-0 border-none bg-transparent p-0 text-ac-text hover:underline";
  const close = (
    <button type="button" aria-label={t("export.job.dismiss")} onClick={() => dismissJob(job.id)} className="shrink-0 border-none bg-transparent p-0 text-mu hover:text-tx">
      ×
    </button>
  );
  let text: string;
  let extra: React.ReactNode = null;
  switch (job.status) {
    case "running":
      text = job.file ? t("export.job.running", { file: job.file, rows }) + (job.bytes ? ` · ${formatBytes(job.bytes)}` : "") : t("export.job.copying", { rows });
      extra = (
        <button type="button" onClick={() => cancelJob(job)} className={link}>
          {t("export.job.cancel")}
        </button>
      );
      break;
    case "done":
      text = job.file ? t("export.job.done", { rows, file: job.file, size: formatBytes(job.bytes) }) : t("export.job.copied", { rows });
      extra = (
        <>
          {job.path && (
            <button type="button" onClick={() => void api.revealPath(job.path!)} className={link}>
              {t(MAC ? "export.job.reveal" : "export.job.revealOther")}
            </button>
          )}
          {close}
        </>
      );
      break;
    case "failed":
      text = t("export.job.failed", { error: job.error ? errorText(job.error, t) : "" });
      extra = close;
      break;
    default:
      text = t("export.job.cancelled");
  }
  return (
    <span className={cn("flex min-w-0 items-center gap-2", job.status === "failed" && "text-prod")}>
      {job.status === "running" && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-ac" />}
      <span className="truncate" title={text}>
        {text}
      </span>
      {extra}
    </span>
  );
}
