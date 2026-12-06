import { useEffect, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { api } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes, formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AppMemory, RedisOverview } from "@/lib/types";
import { useRedisTabDb } from "@/features/redis/RedisPane";
import { cancelJob, dismissJob, useExportJob } from "@/features/export/jobs";
import { metaKey, useStore } from "@/store";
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
  const memory = usePoll<AppMemory>("app", 5_000, api.appMemory);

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
    <div className="flex h-7 shrink-0 items-center gap-4 border-t border-chrome-line bg-chrome px-3.5 text-xs text-mu">
      <span className="flex items-center gap-1.5">
        <span className="size-1.5 rounded-full" style={{ background: dot }} />
        {status}
      </span>
      {middle && <span className="truncate">{middle}</span>}
      {conn?.status === "error" && conn.error && <span className="truncate text-prod">{errorText(conn.error, t)}</span>}
      <div className="flex-1" />
      <ExportStatus />
      {right && <span className="shrink-0">{right}</span>}
      {memory !== null && (
        <span
          className="shrink-0"
          title={t("status.memoryDetail", { main: formatBytes(memory.main), webview: formatBytes(memory.webview), n: memory.webviewProcesses })}
        >
          {t("status.memory", { size: formatBytes(memory.total) })}
        </span>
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
