import { useEffect, useState } from "react";
import { AI_KINDS, type AiKind, type AiLevel, type AiOverview, type AiPolicy, type AiSource } from "@/lib/types";
import { EngineIcon } from "@/components/EngineIcon";
import { useT, type MessageKey } from "@/i18n";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { actions, useStore } from "@/store";

const H2 = "m-0 text-[15px] font-semibold";
const BTN = "h-[26px] shrink-0 rounded-[7px] border border-bd bg-transparent px-2.5 text-tx hover:bg-sel/60 disabled:opacity-45";

type Client = "claudeCode" | "claudeDesktop" | "cursor";

function quote(s: string) {
  return /^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 各 AI 客户端的配置写法 */
function clientConfig(client: Client, o: AiOverview) {
  if (client === "claudeCode") return `claude mcp add --scope user mooring -- ${quote(o.command)} ${o.args.join(" ")}`;
  return JSON.stringify({ mcpServers: { mooring: { command: o.command, args: o.args } } }, null, 2);
}

const CLIENT_NOTE: Record<Client, MessageKey> = {
  claudeCode: "ai.client.claudeCodeNote",
  claudeDesktop: "ai.client.claudeDesktopNote",
  cursor: "ai.client.cursorNote",
};

function ClientSetup({ o }: { o: AiOverview }) {
  const t = useT();
  const [client, setClient] = useState<Client>("claudeCode");
  const [copied, setCopied] = useState(false);
  const text = clientConfig(client, o);
  if (o.platform === "unsupported")
    return (
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("ai.setup")}</h2>
        <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-text">{t("ai.platformUnsupported")}</div>
      </section>
    );
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className={H2}>{t("ai.setup")}</h2>
      {o.platform === "needsApp" && <span className="text-xs text-warn-text">{t("ai.platformNeedsApp")}</span>}
      {o.commandWarning && (
        <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-text">
          {t(o.commandWarning === "volume" ? "ai.pathVolume" : "ai.pathTranslocated")}
        </div>
      )}
      <div role="tablist" className="flex w-fit rounded-[9px] border border-bd bg-side p-[3px]">
        {(["claudeCode", "claudeDesktop", "cursor"] as Client[]).map((c) => (
          <button
            key={c}
            type="button"
            role="tab"
            aria-selected={c === client}
            onClick={() => (setClient(c), setCopied(false))}
            className={cn("h-[26px] rounded-md px-3", c === client ? "bg-surf font-semibold text-tx" : "bg-transparent text-mu")}
          >
            {t(`ai.client.${c}`)}
          </button>
        ))}
      </div>
      <span className="text-xs text-mu">
        {t(CLIENT_NOTE[client])}
        {t("ai.pathMoved")}
      </span>
      <div className="flex items-start gap-2">
        <pre className="m-0 min-w-0 flex-1 overflow-x-auto rounded-lg border border-bd bg-bg px-3 py-2 font-mono text-[12px] leading-[1.6] whitespace-pre select-text">
          {text}
        </pre>
        <button type="button" className={BTN} onClick={() => void api.clipboardWrite(text).then(() => setCopied(true))}>
          {copied ? t("ai.copied") : t("history.copy")}
        </button>
      </div>
    </section>
  );
}

const SOURCE: Record<AiSource, MessageKey> = { rule: "ai.source.rule", ai: "ai.source.ai", user: "ai.source.user" };
const LEVEL: Record<AiLevel, MessageKey> = { query: "ai.level.query", schema: "ai.level.schema", hidden: "ai.level.hidden" };

/** 敏感类别下拉框：改了就按新类别遮蔽 */
export function KindSelect({ value, onChange, className }: { value: AiKind; onChange: (k: AiKind) => void; className?: string }) {
  const t = useT();
  return (
    <select
      value={value}
      aria-label={t("ai.kindLabel")}
      title={t(`ai.kindHint.${value === "secret" ? "secret" : "token"}`)}
      onChange={(e) => onChange(e.target.value as AiKind)}
      className={cn("h-[24px] shrink-0 rounded-[6px] border border-bd bg-bg px-1 text-[11.5px] text-tx outline-none focus:border-ac", className)}
    >
      {AI_KINDS.map((k) => (
        <option key={k} value={k}>
          {t(`ai.kind.${k}`)}
        </option>
      ))}
    </select>
  );
}

function where(x: { database: string; schema: string; table: string }) {
  return [x.database, x.schema, x.table].filter(Boolean).join(".");
}

/** 一个连接的敏感字段和受限的表，可以逐条移除 */
function ConnRules({ connId, onChanged }: { connId: string; onChanged: () => void }) {
  const t = useT();
  const [p, setP] = useState<AiPolicy | null>(null);
  const [rev, setRev] = useState(0);
  useEffect(() => {
    let live = true;
    void api.aiRules(connId).then((x) => live && setP(x));
    return () => {
      live = false;
    };
  }, [connId, rev]);
  const reload = () => (setRev((n) => n + 1), onChanged());
  if (!p) return null;
  const fields = p.fields.filter((f) => f.sensitive);
  const suggestions = p.suggestions;
  const tables = p.tables.filter((x) => x.level !== "query");
  return (
    <div className="flex flex-col gap-3 border-t border-bd bg-bg/40 px-3 py-2.5">
      {suggestions.length > 0 && (
        <div className="flex flex-col gap-1 rounded-lg border border-warn/40 bg-warn-soft/40 px-2.5 py-2">
          <span className="text-[12px] font-semibold text-warn-text">{t("ai.suggestions", { n: suggestions.length })}</span>
          <span className="text-xs text-mu">{t("ai.suggestionsHint")}</span>
          {suggestions.map((x) => (
            <div key={`${where(x)}.${x.column}`} className="flex items-center gap-2 text-[12.5px]">
              <span className="min-w-0 flex-1 truncate font-mono" title={`${where(x)}.${x.column}`}>
                <span className="text-mu">{where(x)}.</span>
                {x.column}
              </span>
              <span className="shrink-0 text-[11px] text-mu">{t("ai.looksLike", { kind: t(`ai.kind.${x.kind}`) })}</span>
              <button type="button" className={BTN} onClick={() => void api.aiSetField(connId, x, x.column, true, x.kind).then(reload)}>
                {t("ai.mask")}
              </button>
              <button type="button" className={BTN} onClick={() => void api.aiSetField(connId, x, x.column, false).then(reload)}>
                {t("ai.notSensitive")}
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-semibold text-mu">{t("ai.sensitiveFields", { n: fields.length })}</span>
        {fields.length === 0 && <span className="text-xs text-mu">{t("ai.noSensitive")}</span>}
        {fields.map((f) => (
          <div key={`${where(f)}.${f.column}`} className="flex items-center gap-2 text-[12.5px]">
            <span className="min-w-0 flex-1 truncate font-mono" title={`${where(f)}.${f.column}`}>
              <span className="text-mu">{where(f)}.</span>
              {f.column}
            </span>
            <KindSelect value={f.kind ?? "other"} onChange={(k) => void api.aiSetField(connId, f, f.column, true, k).then(reload)} />
            <span className="shrink-0 rounded border border-bd px-1.5 text-[11px] text-mu">{t(SOURCE[f.source])}</span>
            <button type="button" className={BTN} onClick={() => void api.aiSetField(connId, f, f.column, false).then(reload)}>
              {t("ai.unmask")}
            </button>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-semibold text-mu">{t("ai.restrictedTables", { n: tables.length })}</span>
        {tables.length === 0 && <span className="text-xs text-mu">{t("ai.noRestricted")}</span>}
        {tables.map((x) => (
          <div key={where(x)} className="flex items-center gap-2 text-[12.5px]">
            <span className="min-w-0 flex-1 truncate font-mono">{where(x)}</span>
            <span className="shrink-0 rounded border border-bd px-1.5 text-[11px] text-mu">{t(LEVEL[x.level])}</span>
            <button type="button" className={BTN} onClick={() => void api.aiSetLevel(connId, x, "query").then(reload)}>
              {t("ai.allowQuery")}
            </button>
          </div>
        ))}
      </div>
      <span className="text-xs text-mu">{t("ai.rulesHint")}</span>
    </div>
  );
}

export function AiPane() {
  const t = useT();
  const conns = useStore((s) => s.conns);
  const [o, setO] = useState<AiOverview | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const reload = () => void actions.loadAi().then(setO);
  useEffect(reload, []);
  if (!o) return null;
  const info = new Map(o.connections.map((c) => [c.id, c]));
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("ai.title")}</h2>
        <span className="text-[12.5px] leading-[1.6] text-mu">{t("ai.intro")}</span>
        <label className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={o.enabled}
            onChange={() => void api.aiSetEnabled(!o.enabled).then(reload)}
            className="mt-0.5 size-4 accent-[var(--ac)]"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("ai.enable")}</span>
            <span className="text-xs text-mu">{t("ai.enableHint")}</span>
          </span>
        </label>
        <label className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={o.recordHistory}
            onChange={() => void api.aiSetRecordHistory(!o.recordHistory).then(reload)}
            className="mt-0.5 size-4 accent-[var(--ac)]"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("ai.recordHistory")}</span>
            <span className="text-xs text-mu">{t("ai.recordHistoryHint")}</span>
          </span>
        </label>
        <label className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={o.onepassword}
            onChange={() => void api.aiSetOnePassword(!o.onepassword).then(reload)}
            className="mt-0.5 size-4 accent-[var(--ac)]"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("ai.onepassword")}</span>
            <span className="text-xs text-mu">{t("ai.onepasswordHint")}</span>
          </span>
        </label>
        <label className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={o.organize}
            onChange={() => void api.aiSetOrganize(!o.organize).then(reload)}
            className="mt-0.5 size-4 accent-[var(--ac)]"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("ai.organize")}</span>
            <span className="text-xs text-mu">{t("ai.organizeHint")}</span>
          </span>
        </label>
      </section>

      <ClientSetup o={o} />

      <section className={cn("flex flex-col gap-2.5", !o.enabled && "opacity-60")}>
        <h2 className={H2}>{t("ai.connections")}</h2>
        <span className="text-xs text-mu">{t("ai.connectionsHint")}</span>
        <div className="flex flex-col overflow-hidden rounded-[10px] border border-bd">
          {conns.length === 0 && <span className="px-3 py-2.5 text-mu">{t("ai.noConnections")}</span>}
          {conns.map((c, i) => {
            const x = info.get(c.id);
            const on = !!x?.access;
            const expanded = open === c.id;
            return (
              <div key={c.id} className={cn(i > 0 && "border-t border-bd")}>
                <div className="flex items-center gap-2.5 px-3 py-2">
                  <input
                    type="checkbox"
                    checked={on}
                    aria-label={t("ai.allowConn", { name: c.name })}
                    onChange={() => void api.aiSetAccess(c.id, !on).then(reload)}
                    className="size-4 accent-[var(--ac)]"
                  />
                  <EngineIcon engine={c.engine} size="xs" />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {c.env === "prod" && (
                    <span className="rounded px-1.5 text-[11px] font-semibold" style={{ background: "var(--prod-soft)", color: "var(--prod)" }}>
                      {t("env.prod")}
                    </span>
                  )}
                  {c.engine !== "redis" && x && x.suggestions > 0 && (
                    <span className="rounded bg-warn-soft px-1.5 text-[11px] text-warn-text">{t("ai.suggestionsBadge", { n: x.suggestions })}</span>
                  )}
                  {c.engine !== "redis" && x && (x.sensitive > 0 || x.restrictedTables > 0) && (
                    <span className="text-xs text-mu">{t("ai.counts", { f: x.sensitive, t: x.restrictedTables })}</span>
                  )}
                  {c.engine !== "redis" && (
                    <button type="button" className={BTN} onClick={() => setOpen(expanded ? null : c.id)} aria-expanded={expanded}>
                      {expanded ? t("ai.hideRules") : t("ai.showRules")}
                    </button>
                  )}
                </div>
                {expanded && <ConnRules connId={c.id} onChanged={reload} />}
              </div>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-1.5">
        <h2 className={H2}>{t("ai.limitsTitle")}</h2>
        <span className="text-[12.5px] leading-[1.6] whitespace-pre-line text-mu">{t("ai.limits")}</span>
      </section>
    </div>
  );
}
