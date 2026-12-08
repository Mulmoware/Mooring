import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";
import type { LinkedVault, UnlinkMode } from "@/lib/types";
import { errorText } from "@/lib/errors";
import { toAppError } from "@/lib/api";
import { actions, useStore } from "@/store";

/** 取消关联保险库：自动加入的连接（不管现在在哪个分组）保留信息但删密码、改为单独关联、或一起删除 */
export function UnlinkVaultDialog({ vault, onClose }: { vault: LinkedVault; onClose: () => void }) {
  const t = useT();
  const conns = useStore((s) => s.conns).filter((c) => c.op?.linkedVault && c.op.account === vault.account && c.op.vault === vault.vault);
  // 默认最保守的：断开 1Password 并删掉本机密码，连接信息留着
  const [pick, setPick] = useState<UnlinkMode>(vault.pendingUnlink ?? "detach");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const del = pick === "delete";

  const confirm = async () => {
    setBusy(true);
    try {
      await actions.unlinkOpVault(vault.account, vault.vault, pick);
      onClose();
    } catch (e) {
      setError(errorText(toAppError(e), t));
      setBusy(false);
    }
  };

  const opts = [
    { id: "detach" as const, title: t("op.unlinkDetach"), desc: t("op.unlinkDetachDesc"), tone: "ac" },
    { id: "linkItems" as const, title: t("op.unlinkKeep"), desc: t("op.unlinkKeepDesc"), tone: "ac" },
    { id: "delete" as const, title: t("op.unlinkDel"), desc: t("op.unlinkDelDesc"), tone: "prod" },
  ];

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        showCloseButton={false}
        style={{ backdropFilter: "var(--dlg-blur)", WebkitBackdropFilter: "var(--dlg-blur)" }}
        className="flex w-[500px] max-w-[calc(100vw-40px)] flex-col gap-3.5 rounded-[14px] border-bd bg-dlg px-[22px] pt-5 pb-[18px] text-[13px] text-tx shadow-[0_24px_60px_rgba(0,0,0,.28)] sm:max-w-[500px]"
      >
        <DialogTitle className="m-0 text-[15px] font-semibold">{t("op.unlinkTitle", { name: vault.vaultName })}</DialogTitle>
        <DialogDescription className="m-0 leading-relaxed text-mu">
          {conns.length ? t("op.unlinkDesc", { n: conns.length }) : t("op.unlinkDescNone")}
        </DialogDescription>
        {conns.length > 0 && (
          <>
            <div className="flex flex-wrap gap-[5px]">
              {conns.map((c) => (
                <span key={c.id} className="rounded-[5px] bg-side px-[7px] py-0.5 font-mono text-[11.5px] text-mu">
                  {c.name}
                </span>
              ))}
            </div>
            <div role="radiogroup" aria-label={t("op.unlinkHow")} className="flex flex-col gap-2">
              {opts.map((o) => {
                const on = o.id === pick;
                const prod = o.tone === "prod";
                return (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setPick(o.id)}
                    className={cn(
                      "flex items-start gap-2.5 rounded-[10px] border-[1.5px] px-3 py-[11px] text-left text-tx",
                      on ? (prod ? "border-prod bg-prod-soft" : "border-ac bg-ac-soft") : "border-bd bg-transparent",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-px flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px]",
                        on ? (prod ? "border-prod" : "border-ac") : "border-mu",
                      )}
                    >
                      <span className={cn("size-2 rounded-full", prod ? "bg-prod" : "bg-ac", !on && "opacity-0")} />
                    </span>
                    <span className="flex flex-col gap-[3px]">
                      <span className={cn("font-semibold", on && prod && "text-prod")}>{o.title}</span>
                      <span className="text-[12.5px] leading-normal text-mu">{o.desc}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
        {error && <span className="text-xs text-prod">{error}</span>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="h-8 rounded-lg border border-bd bg-transparent px-4 text-tx hover:bg-sel/60">
            {t("dlg.cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={confirm}
            className={cn("h-8 rounded-lg px-[18px] font-semibold disabled:opacity-60", del && conns.length ? "bg-prod text-white" : "bg-ac text-on-ac")}
          >
            {t("op.confirm")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
