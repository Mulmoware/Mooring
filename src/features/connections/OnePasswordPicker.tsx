import { DatabaseIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, toAppError } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";
import { EngineIcon } from "@/components/EngineIcon";
import type { AppError, Engine, LinkedVault, OpAccount, OpItemSummary, OpPreview } from "@/lib/types";
import { actions, useStore, vaultKey } from "@/store";
import { CheckBox, KeyIcon, Spinner, VaultIcon } from "./opParts";
import { UnlinkVaultDialog } from "./UnlinkVaultDialog";

/** 1Password CLI 的安装说明（后端只允许打开这个外部地址） */
const CLI_DOCS = "https://developer.1password.com/docs/cli/get-started/";

/** 记住上次选的账户和保险库，下次打开直接定位 */
const LAST_KEY = "mooring.op.last";
const ALL = "__all__";

function readLast(): { account?: string; vault?: string } {
  try {
    return JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}") as { account?: string; vault?: string };
  } catch {
    return {};
  }
}

type Load<T> = { kind: "busy" } | { kind: "ok"; value: T } | { kind: "err"; error: AppError };

const notInstalled = (e: AppError) => e.kind === "invalid" && e.reason === "opNotInstalled";

const SELECT =
  "h-8 rounded-lg border border-bd bg-surf px-2.5 text-tx outline-none focus-visible:border-ac focus-visible:ring-2 focus-visible:ring-ac/30";

/**
 * 从 1Password 选一个「数据库」条目，或关联整个保险库。每一步都调用 op，
 * 可能要等用户在 1Password 里按 Touch ID。选中条目后读取条目（不含密码）交给表单。
 */
export function OnePasswordPicker({ onPick, onCancel }: { onPick: (p: OpPreview) => void; onCancel: () => void }) {
  const t = useT();
  const conns = useStore((s) => s.conns);
  const linked = useStore((s) => s.opVaults);
  const [accounts, setAccounts] = useState<Load<OpAccount[]>>({ kind: "busy" });
  const [account, setAccount] = useState(() => readLast().account ?? "");
  const [vault, setVault] = useState(() => readLast().vault ?? ALL);
  const [items, setItems] = useState<Load<OpItemSummary[]>>({ kind: "busy" });
  /** 条目 ID → 数据库类型，列表出来后再取（较慢），只用来显示图标 */
  const [engines, setEngines] = useState<Record<string, Engine>>({});
  const [q, setQ] = useState("");
  const [reading, setReading] = useState<string | null>(null);
  const [pickError, setPickError] = useState<AppError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [persist, setPersist] = useState(false);
  const [unlinking, setUnlinking] = useState<LinkedVault | null>(null);

  useEffect(() => {
    let live = true;
    setAccounts({ kind: "busy" });
    api.opAccounts().then(
      (list) => {
        if (!live) return;
        setAccounts({ kind: "ok", value: list });
        // 记住的账户已经不在了（退出了登录）就用第一个
        setAccount((a) => (list.some((x) => x.id === a) ? a : list[0]?.id || ""));
      },
      (e) => live && setAccounts({ kind: "err", error: toAppError(e) }),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (!account) return;
    let live = true;
    setItems({ kind: "busy" });
    setEngines({});
    api.opItems(account).then(
      (list) => {
        if (!live) return;
        setItems({ kind: "ok", value: list });
        // 取不到类型不影响使用，图标留通用的
        if (list.length) api.opItemEngines(account).then((m) => live && setEngines(m), () => {});
      },
      (e) => live && setItems({ kind: "err", error: toAppError(e) }),
    );
    return () => {
      live = false;
    };
  }, [account, attempt]);

  useEffect(() => {
    if (account) localStorage.setItem(LAST_KEY, JSON.stringify({ account, vault }));
  }, [account, vault]);

  /** 这个账户里有数据库条目的保险库 */
  const vaults = useMemo(() => {
    if (items.kind !== "ok") return [];
    const seen = new Map<string, string>();
    for (const i of items.value) if (!seen.has(i.vault)) seen.set(i.vault, i.vaultName);
    return [...seen].map(([id, name]) => ({ id, name }));
  }, [items]);
  // 记住的保险库在这个账户里没有（或已没有数据库条目）时看全部
  const vaultFilter = vaults.some((v) => v.id === vault) ? vault : ALL;

  /** 已经有连接对应的条目：列表里标「已添加」，类型图标用连接的 */
  const existing = useMemo(() => {
    const m = new Map<string, (typeof conns)[number]>();
    for (const c of conns) if (c.op && c.op.account === account) m.set(c.op.item, c);
    return m;
  }, [conns, account]);

  const groups = useMemo(() => {
    if (items.kind !== "ok") return [];
    const s = q.trim().toLowerCase();
    const out: { id: string; name: string; items: OpItemSummary[] }[] = [];
    for (const i of items.value) {
      if (vaultFilter !== ALL && i.vault !== vaultFilter) continue;
      if (s && !i.title.toLowerCase().includes(s) && !i.host.toLowerCase().includes(s)) continue;
      const g = out.find((x) => x.id === i.vault) ?? out[out.push({ id: i.vault, name: i.vaultName, items: [] }) - 1];
      g.items.push(i);
    }
    return out;
  }, [items, q, vaultFilter]);

  const pick = async (it: OpItemSummary) => {
    setReading(it.id);
    setPickError(null);
    try {
      onPick(await api.opPreview(account, it.vault, it.id));
    } catch (e) {
      setPickError(toAppError(e));
    } finally {
      setReading(null);
    }
  };

  const accountList = accounts.kind === "ok" ? accounts.value : [];
  const emailOf = (id: string) => accountList.find((a) => a.id === id)?.email ?? "";
  const linkedHere = linked.find((v) => v.account === account && v.vault === vaultFilter);
  const chosenVault = vaults.find((v) => v.id === vaultFilter);

  const linkVault = () => {
    if (!chosenVault) return;
    // 同步结果显示在侧边栏，对话框直接关掉
    void actions.linkOpVault({ account, vault: chosenVault.id, vaultName: chosenVault.name, group: "", persist });
    actions.closeDialog();
  };

  // ---------- 状态 ----------
  const loadError = accounts.kind === "err" ? accounts.error : items.kind === "err" ? items.error : null;
  type View = "loading" | "nocli" | "noacct" | "noitems" | "nomatch" | "error" | "list";
  const view: View = (() => {
    if (accounts.kind === "busy") return "loading";
    if (loadError) return notInstalled(loadError) ? "nocli" : "error";
    if (!accountList.length) return "noacct";
    if (items.kind === "busy") return "loading";
    if (items.kind === "ok" && !items.value.length) return "noitems";
    if (!groups.length) return "nomatch";
    return "list";
  })();
  const setupLike = view === "loading" || view === "nocli" || view === "noacct";
  const retry = () => setAttempt((n) => n + 1);

  const btn = (label: string, onClick: () => void, primary = false) => (
    <button
      key={label}
      type="button"
      onClick={onClick}
      className={cn(
        "h-[30px] rounded-lg border px-3.5",
        primary ? "border-ac bg-ac font-semibold text-on-ac" : "border-bd bg-transparent text-tx hover:bg-sel/60",
      )}
    >
      {label}
    </button>
  );

  const blank = (o: { icon?: React.ReactNode; spin?: boolean; title: string; desc: string; steps?: boolean; buttons: React.ReactNode[] }) => (
    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-10 py-6 text-center">
      {o.spin && <Spinner size={26} />}
      {o.icon}
      <span className="text-sm font-semibold">{o.title}</span>
      <span className="max-w-[420px] leading-relaxed text-mu">{o.desc}</span>
      {o.steps && (
        <ol className="mt-1 flex w-[400px] flex-col gap-2 text-left">
          {[
            <>
              {t("op.step1")}
              <code className="ml-auto rounded-md bg-side px-2 py-0.5 font-mono text-xs">brew install 1password-cli</code>
            </>,
            <span key="2">{t("op.step2")}</span>,
            <span key="3">{t("op.step3")}</span>,
          ].map((s, i) => (
            <li key={i} className="flex items-center gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-side text-[11px] font-semibold">{i + 1}</span>
              {s}
            </li>
          ))}
        </ol>
      )}
      <div className="mt-1 flex gap-2">{o.buttons}</div>
    </div>
  );

  const roundIcon = (tone: "warn" | "mu", d: string) => (
    <span className={cn("flex size-10 items-center justify-center rounded-full", tone === "warn" ? "bg-warn-soft text-warn-text" : "bg-side text-mu")}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
        <path d={d} />
      </svg>
    </span>
  );

  let body: React.ReactNode;
  switch (view) {
    case "loading":
      body = blank({ spin: true, title: t("op.loadingTitle"), desc: t("op.authHint"), buttons: [btn(t("dlg.cancel"), onCancel)] });
      break;
    case "nocli":
      body = blank({
        icon: roundIcon("warn", "M4 17l6-6-6-6M12 19h8"),
        title: t("op.noCliTitle"),
        desc: t("op.noCliDesc"),
        steps: true,
        buttons: [btn(t("op.recheck"), retry, true), btn(t("op.installDocs"), () => void api.openRepoUrl(CLI_DOCS))],
      });
      break;
    case "noacct":
      body = blank({ icon: roundIcon("warn", "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0"), title: t("op.noAcctTitle"), desc: t("op.noAcctDesc"), buttons: [btn(t("op.recheck"), retry, true)] });
      break;
    case "noitems":
      body = blank({
        icon: roundIcon("mu", "M4 6c0-2 16-2 16 0v12c0 2-16 2-16 0zM4 6c0 2 16 2 16 0M4 12c0 2 16 2 16 0"),
        title: t("op.noItemsTitle"),
        desc: t("op.noItemsDesc"),
        buttons: [btn(t("op.refresh"), retry)],
      });
      break;
    case "nomatch":
      body = blank({
        icon: roundIcon("mu", "M11 17a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM20 20l-4.5-4.5"),
        title: t("op.noMatchTitle", { q: q.trim() }),
        desc: vaultFilter === ALL ? t("op.noMatchAll") : t("op.noMatchVault"),
        buttons: [btn(t("op.clearSearch"), () => setQ(""))],
      });
      break;
    case "error":
      body = <ErrorCard error={loadError!} onRetry={retry} />;
      break;
    default:
      body = groups.map((g) => (
        <div key={g.id}>
          <div className="sticky top-0 flex items-center gap-2 border-b border-bd bg-side px-3 py-[7px] text-[11.5px] font-semibold text-mu">
            {g.name}
            <span className="font-normal">{t("op.itemCount", { n: g.items.length })}</span>
          </div>
          {g.items.map((it) => {
            const c = existing.get(it.id);
            const on = reading === it.id;
            return (
              <button
                key={it.id}
                type="button"
                disabled={reading !== null}
                onClick={() => pick(it)}
                className={cn(
                  "flex min-h-[38px] w-full items-center gap-2.5 border-b border-line px-3 text-left text-tx last:border-b-0",
                  on ? "bg-sel" : "hover:bg-sel/60",
                  reading !== null && !on && "opacity-60",
                )}
              >
                {(c?.engine ?? engines[it.id]) ? (
                  <EngineIcon engine={(c?.engine ?? engines[it.id])!} />
                ) : (
                  // 认不出类型（如 Oracle、或「其他」又没写明）：通用数据库图标
                  <DatabaseIcon aria-label={t("op.unknownType")} className="size-4 shrink-0 text-mu" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {it.title}
                  {it.host && <span className="ml-2 font-mono text-[11.5px] text-mu">{it.host}</span>}
                </span>
                {c && !on && <span className="text-[11.5px] text-mu">{t("op.added")}</span>}
                {on && (
                  <span className="flex items-center gap-1.5 text-xs text-mu">
                    <Spinner size={12} />
                    {t("op.reading")}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2.5">
        <h2 className="m-0 text-[15px] font-semibold">{t("op.title")}</h2>
        <div className="flex-1" />
        <button type="button" onClick={onCancel} className="h-7 rounded-[7px] border border-bd bg-surf px-2.5 text-tx hover:bg-sel">
          {t("op.back")}
        </button>
      </div>
      <p className="-mt-1 mb-0 text-[12.5px] leading-relaxed text-mu">{t("op.intro")}</p>

      {linked.length > 0 && (
        <div className="rounded-[10px] border border-bd bg-surf">
          <div className="px-3 pt-2 pb-1 text-[11.5px] font-semibold text-mu">{t("op.linkedVaults")}</div>
          {linked.map((v) => (
            <div key={vaultKey(v)} className="flex items-center gap-2.5 border-t border-line px-3 py-[7px] first-of-type:border-t-0">
              <VaultIcon className="text-kw" />
              <span className="font-medium">{v.vaultName}</span>
              <span className="truncate text-xs text-mu">{emailOf(v.account)}</span>
              <span className="ml-auto text-xs whitespace-nowrap text-mu">
                {t("op.connCount", { n: conns.filter((c) => c.op?.linkedVault && c.op.account === v.account && c.op.vault === v.vault).length })}
              </span>
              <button
                type="button"
                onClick={() => setUnlinking(v)}
                className="h-6 rounded-md border border-bd bg-transparent px-2 text-xs whitespace-nowrap text-tx hover:bg-sel/60"
              >
                {t(v.pendingUnlink ? "op.retryUnlink" : "op.unlink")}
              </button>
            </div>
          ))}
        </div>
      )}

      {accountList.length > 1 && view !== "nocli" && (
        <div className="flex items-center gap-2.5">
          <label htmlFor="opAcct" className="w-9 text-xs text-mu">
            {t("op.account")}
          </label>
          <select id="opAcct" value={account} onChange={(e) => setAccount(e.target.value)} className={cn(SELECT, "flex-1 font-mono text-[12.5px]")}>
            {accountList.map((a) => (
              <option key={a.id} value={a.id}>
                {a.email ? `${a.email} · ${a.url}` : a.url}
              </option>
            ))}
          </select>
        </div>
      )}

      {!setupLike && (
        <div className="flex gap-2">
          <label htmlFor="opVault" className="sr-only">
            {t("op.vault")}
          </label>
          <select id="opVault" value={vaultFilter} onChange={(e) => setVault(e.target.value)} className={cn(SELECT, "w-[190px]")}>
            <option value={ALL}>{t("op.allVaults")}</option>
            {vaults.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
          <div className="relative flex-1">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className="absolute top-[9px] left-2.5 text-mu">
              <circle cx="11" cy="11" r="6" />
              <path d="M20 20l-4.5-4.5" />
            </svg>
            <label htmlFor="opQ" className="sr-only">
              {t("op.search")}
            </label>
            <input
              id="opQ"
              value={q}
              autoFocus
              // 不要 WebKit 的输入记录建议和验证码自动填充
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("op.searchPh")}
              className={cn(SELECT, "w-full pl-[30px]")}
            />
          </div>
        </div>
      )}

      {/* 选了某个保险库且还没关联：可以关联整个保险库 */}
      {!setupLike && view !== "error" && view !== "noitems" && chosenVault && !linkedHere && (
        <div className="flex flex-col gap-2 rounded-[10px] border border-ac bg-ac-soft px-3.5 py-3">
          <div className="flex items-center gap-3">
            <button type="button" onClick={linkVault} className="h-[30px] rounded-lg bg-ac px-3 font-semibold whitespace-nowrap text-on-ac">
              {t("op.linkVault")}
            </button>
            <CheckBox on={persist} onChange={setPersist} label={t("op.persistVault")} />
          </div>
          <span className="text-xs leading-normal text-ac-text">{t("op.linkVaultNote")}</span>
          {persist && <span className="text-xs text-warn-text">{t("op.persistWarn")}</span>}
        </div>
      )}

      {pickError && <ErrorCard error={pickError} onRetry={() => setPickError(null)} retryLabel={t("dlg.close")} />}

      <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-[10px] border border-bd bg-surf">{body}</div>

      {reading && (
        <div className="flex items-center gap-2 rounded-lg bg-kw-soft px-3 py-2 text-[12.5px] text-kw">
          <KeyIcon size={14} />
          {t("op.authHint")}
        </div>
      )}

      {unlinking && <UnlinkVaultDialog vault={unlinking} onClose={() => setUnlinking(null)} />}
    </div>
  );
}

function ErrorCard({ error, onRetry, retryLabel }: { error: AppError; onRetry: () => void; retryLabel?: string }) {
  const t = useT();
  return (
    <div className="m-3.5 flex items-start gap-2.5 rounded-[10px] border border-prod bg-prod-soft px-3.5 py-3">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden className="mt-px shrink-0 text-prod">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 8v5M12 16h.01" />
      </svg>
      <div className="flex flex-1 flex-col gap-1">
        <span className="font-semibold text-prod">{t("op.readFailed")}</span>
        <span className="font-mono text-xs break-all text-tx">{errorText(error, t)}</span>
        <span className="text-xs text-mu">{t("op.readFailedHint")}</span>
      </div>
      <button type="button" onClick={onRetry} className="h-7 rounded-[7px] bg-prod px-3 font-semibold text-white">
        {retryLabel ?? t("op.retry")}
      </button>
    </div>
  );
}
