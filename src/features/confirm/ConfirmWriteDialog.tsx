import { useEffect, useRef } from "react";
import { useT } from "@/i18n";
import { envShort, ENV_COLOR } from "@/lib/env";
import { cn, isImeKey } from "@/lib/utils";
import { settle, usePendingWrite } from "./confirm";

/** 生产 / 预发布环境的写操作二次确认。Esc 取消，⌘↵ 确认；默认焦点在“取消”上，误按回车不会执行 */
export function ConfirmWriteDialog() {
  const t = useT();
  const req = usePendingWrite();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!req) return;
    // 关闭后把焦点还给原来的地方（例如 SQL 编辑器），可以接着改
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        settle(false);
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        settle(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (back?.isConnected) back.focus();
    };
  }, [req]);

  if (!req) return null;
  const prod = req.conn.env === "prod";
  const lines = req.detail.split("\n");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim" onMouseDown={(e) => e.target === e.currentTarget && settle(false)}>
      <div
        role="alertdialog"
        aria-modal
        aria-label={t("confirm.title", { env: envShort(req.conn.env, t) })}
        className="flex w-[560px] max-w-[calc(100vw-40px)] flex-col gap-3 rounded-[14px] border border-bd bg-surf p-[22px] text-[13px] text-tx shadow-[0_30px_80px_rgba(0,0,0,.35)]"
      >
        <div className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-full" style={{ background: ENV_COLOR[req.conn.env] }} />
          <b className={cn("text-base font-semibold", prod ? "text-prod" : "text-warn-text")}>{t("confirm.title", { env: envShort(req.conn.env, t) })}</b>
        </div>
        <div className="text-mu">
          <span className="font-semibold text-tx">{req.conn.name}</span>
          <span className="font-mono text-[12px]"> · {req.conn.host}</span>
        </div>
        <div>{req.action}</div>
        <pre className="m-0 max-h-[260px] overflow-auto rounded-lg border border-bd bg-bg px-3 py-2.5 font-mono text-[12px] leading-[19px] whitespace-pre-wrap">
          {lines.length > 200 ? lines.slice(0, 200).join("\n") + "\n" + t("confirm.more", { n: lines.length - 200 }) : req.detail}
        </pre>
        <span className="text-xs text-mu">{t("confirm.note")}</span>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => settle(false)}
            className="h-8 rounded-lg border border-bd bg-transparent px-3.5 text-tx hover:bg-sel/60"
          >
            {t("confirm.cancel")}
          </button>
          <button
            type="button"
            onClick={() => settle(true)}
            className={cn("flex h-8 items-center gap-2 rounded-lg px-3.5 font-semibold text-white", prod ? "bg-prod" : "bg-warn")}
          >
            {t("confirm.go")}
            <span className="font-mono text-[11px] opacity-80">⌘↵</span>
          </button>
        </div>
      </div>
    </div>
  );
}
