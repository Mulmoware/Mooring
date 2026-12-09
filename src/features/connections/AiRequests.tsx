import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";
import type { AppError, OpAccount, OpItemSummary } from "@/lib/types";
import { actions, useStore, vaultKey } from "@/store";
import { CheckBox, Spinner, VaultIcon } from "./opParts";

type Ref = { account: string; vault: string };
type ImportRequest = { vaults: Ref[]; group: string };
type VaultRow = { account: string; email: string; vault: string; name: string; items: string[] };

/**
 * AI（经 MCP）发起的 1Password 导入：列出有数据库条目的保险库，用户勾选后关联。
 * AI 提到的保险库标「AI 提到」，但都不预先勾选，由用户自己勾。点「导入」之前什么都不会发生。
 */
export function AiImportDialog() {
  const t = useT();
  const [req, setReq] = useState<ImportRequest | null>(null);
  useEffect(() => {
    const un = listen<ImportRequest>("ai-op-import", (e) => setReq(e.payload));
    return () => void un.then((f) => f());
  }, []);
  if (!req) return null;
  return <ImportBody key={JSON.stringify(req)} req={req} onClose={() => setReq(null)} t={t} />;
}

function ImportBody({ req, onClose, t }: { req: ImportRequest; onClose: () => void; t: ReturnType<typeof useT> }) {
  const linked = useStore((s) => s.opVaults);
  const [rows, setRows] = useState<VaultRow[] | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  // 一个都不预先勾选：AI 说的「用户选过」核实不了，导入哪些由用户在这里亲手勾
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [group, setGroup] = useState(req.group);
  const [persist, setPersist] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const accounts: OpAccount[] = await api.opAccounts();
      const out: VaultRow[] = [];
      for (const a of accounts) {
        const items: OpItemSummary[] = await api.opItems(a.id);
        for (const i of items) {
          const row = out.find((r) => r.account === a.id && r.vault === i.vault);
          if (row) row.items.push(i.title);
          else out.push({ account: a.id, email: a.email, vault: i.vault, name: i.vaultName, items: [i.title] });
        }
      }
      return out;
    })().then(
      (r) => live && setRows(r),
      (e) => live && setError(toAppError(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  const isLinked = (r: VaultRow) => linked.some((v) => v.account === r.account && v.vault === r.vault);
  const requested = useMemo(() => new Set(req.vaults.map(vaultKey)), [req.vaults]);
  const chosen = (rows ?? []).filter((r) => checked.has(vaultKey(r)) && !isLinked(r));
  const multiAccount = new Set((rows ?? []).map((r) => r.account)).size > 1;
  const toggle = (k: string, on: boolean) =>
    setChecked((s) => {
      const n = new Set(s);
      if (on) n.add(k);
      else n.delete(k);
      return n;
    });

  const doImport = () => {
    void actions.linkOpVaults(chosen.map((r) => ({ account: r.account, vault: r.vault, vaultName: r.name, group: group.trim(), persist })));
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        showCloseButton={false}
        style={{ backdropFilter: "var(--dlg-blur)", WebkitBackdropFilter: "var(--dlg-blur)" }}
        className="flex max-h-[80vh] w-[520px] max-w-[calc(100vw-40px)] flex-col gap-3 rounded-[14px] border-bd bg-dlg px-[22px] pt-5 pb-[18px] text-[13px] text-tx shadow-[0_24px_60px_rgba(0,0,0,.28)] sm:max-w-[520px]"
      >
        <DialogTitle className="m-0 flex items-center gap-2 text-[15px] font-semibold">
          <span className="rounded-[4px] border border-ac/50 px-[4px] text-[10px] leading-[15px] font-semibold text-ac-text">AI</span>
          {t("aiImport.title")}
        </DialogTitle>
        <DialogDescription className="m-0 leading-relaxed text-mu">
          {req.vaults.length ? t("aiImport.descMarked") : t("aiImport.descPick")}
        </DialogDescription>

        <div className="flex min-h-[120px] flex-col overflow-auto rounded-[10px] border border-bd bg-surf">
          {error ? (
            <div className="p-3.5 font-mono text-xs break-all text-prod">{errorText(error, t)}</div>
          ) : !rows ? (
            <div className="flex flex-1 items-center justify-center gap-2 p-6 text-mu">
              <Spinner size={16} />
              {t("op.authHint")}
            </div>
          ) : !rows.length ? (
            <div className="p-6 text-center text-mu">{t("op.noItemsDesc")}</div>
          ) : (
            rows.map((r) => {
              const k = vaultKey(r);
              const done = isLinked(r);
              return (
                <div key={k} className={cn("flex items-start gap-2.5 border-b border-line px-3 py-2.5 last:border-b-0", done && "opacity-60")}>
                  <CheckBox on={done || checked.has(k)} onChange={(v) => !done && toggle(k, v)} label="" className="mt-0.5" />
                  <VaultIcon className="mt-0.5 text-kw" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-2 font-medium">
                      {r.name}
                      {multiAccount && <span className="truncate text-xs font-normal text-mu">{r.email}</span>}
                      {requested.has(k) && !done && (
                        <span className="rounded-[4px] bg-ac-soft px-1.5 text-[10.5px] font-semibold text-ac-text">{t("aiImport.asked")}</span>
                      )}
                    </span>
                    <span className="truncate text-xs text-mu">
                      {done ? t("aiImport.linked") : `${t("op.itemCount", { n: r.items.length })} · ${r.items.slice(0, 4).join("、")}${r.items.length > 4 ? "…" : ""}`}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center gap-2.5">
          <label htmlFor="aiImportGroup" className="shrink-0 text-xs text-mu">
            {t("aiImport.group")}
          </label>
          <input
            id="aiImportGroup"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            placeholder={t("aiImport.groupPh")}
            className="h-8 flex-1 rounded-lg border border-bd bg-surf px-2.5 text-tx outline-none focus:border-ac"
          />
        </div>
        <CheckBox on={persist} onChange={setPersist} label={t("op.persistVault")} />
        {persist && <span className="-mt-1.5 text-xs text-warn-text">{t("op.persistWarn")}</span>}
        <span className="text-xs leading-normal text-mu">{t("op.linkVaultNote")}</span>

        <div className="mt-1 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-[30px] rounded-lg border border-bd bg-transparent px-3.5 text-tx hover:bg-sel/60">
            {t("dlg.cancel")}
          </button>
          <button
            type="button"
            disabled={!chosen.length}
            onClick={doImport}
            className="h-[30px] rounded-lg bg-ac px-3.5 font-semibold text-on-ac disabled:opacity-50"
          >
            {chosen.length ? t("aiImport.importN", { n: chosen.length }) : t("aiImport.import")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

type GroupChange =
  | { kind: "move"; moves: { id: string; name: string; from: string; to: string }[] }
  | { kind: "rename"; from: string; to: string };

/** AI 改了侧边栏分组：右下角提示改了什么，可以撤销 */
export function AiGroupToast() {
  const t = useT();
  const [change, setChange] = useState<GroupChange | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const un = listen<GroupChange>("ai-groups-changed", (e) => {
      void actions.loadConnections();
      setError("");
      setChange(e.payload);
    });
    return () => void un.then((f) => f());
  }, []);
  useEffect(() => {
    if (!change) return;
    const id = setTimeout(() => setChange(null), 15_000);
    return () => clearTimeout(id);
  }, [change]);
  if (!change) return null;

  const text =
    change.kind === "rename"
      ? t("aiGroups.renamed", { from: change.from, to: change.to })
      : change.moves.length === 1
        ? t("aiGroups.movedOne", { name: change.moves[0].name, to: change.moves[0].to })
        : t("aiGroups.moved", { n: change.moves.length, to: change.moves[0]?.to ?? "" });
  const undo = async () => {
    try {
      if (change.kind === "rename") await api.renameGroup(change.to, change.from);
      else for (const m of change.moves) await api.moveConnection(m.id, m.from);
      await actions.loadConnections();
      setChange(null);
    } catch (e) {
      setError(errorText(toAppError(e), t));
    }
  };
  return (
    <div
      role="status"
      className="fixed right-4 bottom-10 z-50 flex max-w-[420px] items-center gap-3 rounded-[10px] bg-tx py-2.5 pr-2 pl-3.5 text-[12.5px] text-bg shadow-[0_12px_32px_var(--shadow)]"
    >
      <span className="rounded-[4px] border border-bg/40 px-[4px] text-[10px] leading-[14px] font-semibold">AI</span>
      <span className="min-w-0 flex-1">{error || text}</span>
      <button type="button" onClick={() => void undo()} className="h-6 rounded-md px-2 font-semibold hover:bg-bg/15">
        {t("aiGroups.undo")}
      </button>
      <button type="button" aria-label={t("dlg.close")} onClick={() => setChange(null)} className="h-6 rounded-md px-1.5 opacity-70 hover:bg-bg/15">
        ×
      </button>
    </div>
  );
}
