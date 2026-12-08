import { useState } from "react";
import { useT } from "@/i18n";
import { errorText } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { VaultSync } from "@/lib/types";
import { actions, useStore } from "@/store";

/** 侧边栏底部：1Password 保险库同步的结果，可展开详情、可关闭；失败时可重试 */
export function OpSyncToast() {
  const t = useT();
  const sync = useStore((s) => s.opSync);
  const vaults = useStore((s) => s.opVaults);
  const [open, setOpen] = useState(false);

  const results = sync.results ?? [];
  const failed = results.find((r) => r.error);
  if (!sync.error && !results.length) return null;

  const retry = () => {
    setOpen(false);
    const v = failed && vaults.find((x) => x.account === failed.account && x.vault === failed.vault);
    void actions.syncOpVaults(v || undefined);
  };
  const close = () => {
    setOpen(false);
    actions.dismissOpSync();
  };

  const isErr = !!sync.error || !!failed;
  let title: string;
  let text: string;
  if (sync.error) {
    title = t("op.syncFailedAll");
    text = errorText(sync.error, t);
  } else if (failed) {
    title = t("op.syncFailed", { name: failed.vaultName });
    text = `${errorText(failed.error!, t)} ${t("op.syncFailedKeep")}`;
  } else {
    title = results.length === 1 ? t("op.syncDone", { name: results[0].vaultName }) : t("op.syncDoneAll");
    text = summary(results, t);
  }

  const details = isErr
    ? []
    : results.flatMap((r) => [
        ...r.added.map((a) => ({ k: t("op.kAdded"), name: a.name, note: "", tone: "text-ac-text" })),
        ...r.removed.map((name) => ({ k: t("op.kRemoved"), name, note: r.lostAccess ? t("op.noteNoAccess") : t("op.noteDeleted"), tone: "text-prod" })),
        ...r.skipped.map((x) => ({
          k: t("op.kSkipped"),
          name: x.title,
          note: x.reason === "unknownEngine" ? t("op.noteUnknownEngine") : x.reason === "invalid" ? t(`error.invalid.${x.detail}`) : errorText(x.error, t),
          tone: "text-warn-text",
        })),
      ]);

  return (
    <div
      role="status"
      className={cn(
        "mx-2 mb-2 flex flex-col gap-1.5 rounded-[10px] border py-2.5 pr-2.5 pl-3",
        isErr ? "border-prod bg-prod-soft/90" : "border-ac bg-ac-soft/90",
      )}
    >
      <div className="flex items-start gap-2">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden className={cn("mt-0.5 shrink-0", isErr ? "text-prod" : "text-ac")}>
          <path d={isErr ? "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8v5M12 16h.01" : "M5 12l5 5 9-10"} />
        </svg>
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className={cn("font-semibold", isErr ? "text-prod" : "text-ac-text")}>{title}</span>
          <span className="text-xs leading-normal text-tx">{text}</span>
        </div>
        <button type="button" aria-label={t("op.closeToast")} onClick={close} className="flex size-5 shrink-0 items-center justify-center rounded-[5px] text-mu hover:bg-sel">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      {details.length > 0 && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="ml-[22px] self-start text-xs text-kw">
          {open ? t("op.hideDetail") : t("op.showDetail")}
        </button>
      )}
      {open && (
        <div className="ml-[22px] flex flex-col gap-1 text-xs">
          {details.map((x, i) => (
            <div key={i} className="flex items-baseline gap-1.5">
              <span className={cn("w-7 shrink-0 text-[11px]", x.tone)}>{x.k}</span>
              <span className="min-w-0 truncate font-mono text-tx">{x.name}</span>
              {x.note && <span className="truncate text-mu">{x.note}</span>}
            </div>
          ))}
        </div>
      )}
      {isErr && (
        <button type="button" onClick={retry} className="ml-[22px] h-6 self-start rounded-md bg-prod px-2.5 text-xs font-semibold text-white">
          {t("op.retry")}
        </button>
      )}
    </div>
  );
}

/** 「新增 2 个，移除 1 个；1 个条目没认出数据库类型，已跳过」 */
function summary(results: VaultSync[], t: ReturnType<typeof useT>): string {
  const added = results.reduce((n, r) => n + r.added.length, 0);
  const removed = results.reduce((n, r) => n + r.removed.length, 0);
  const unknown = results.reduce((n, r) => n + r.skipped.filter((x) => x.reason === "unknownEngine").length, 0);
  const otherSkipped = results.reduce((n, r) => n + r.skipped.length, 0) - unknown;
  const head = [added && t("op.sumAdded", { n: added }), removed && t("op.sumRemoved", { n: removed })].filter(Boolean).join(t("op.sumSep"));
  const tail = [unknown && t("op.sumUnknown", { n: unknown }), otherSkipped && t("op.sumSkipped", { n: otherSkipped })].filter(Boolean).join(t("op.sumSep"));
  const lost = results.filter((r) => r.lostAccess).map((r) => t("op.sumLost", { name: r.vaultName }));
  const text = [head, tail].filter(Boolean).join(t("op.sumSep2"));
  return [text || t("op.sumNone"), ...lost].join(" ");
}
