import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useT, type T } from "@/i18n";
import { api } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import type { AppInfo, UpdateInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import { getExportJobs } from "@/features/export/jobs";
import { actions, useStore } from "@/store";
import {
  cancelDownload,
  checkForUpdate,
  downloadUpdate,
  installUpdate,
  setUpdatePrefs,
  skipVersion,
  useUpdate,
  type Channel,
  type UpdatePhase,
} from "./update";

const REPO = "https://github.com/Mulmoware/Mooring";

const CHECK = "M5 12l5 5 9-10";
const DOWN = "M12 4v12M6 11l6 6 6-6M5 20h14";
const BANG = "M12 7v6M12 17h.01";
const RE = "M4 12a8 8 0 0 1 14-5l2-2v6h-6l2-2a5 5 0 1 0 1 6";

type Kind = "new" | "improved" | "fixed" | "security";
const KIND_CLS: Record<Kind, string> = {
  new: "bg-ac-soft text-ac-text",
  improved: "bg-kw-soft text-kw",
  fixed: "bg-warn-soft text-warn-text",
  security: "bg-prod-soft text-prod",
};

/**
 * 更新说明：发版脚本写成 {"zh-Hans": [["new", "…"], …], "en": […]}，按界面语言取；
 * 不是这个格式时按行显示
 */
function parseNotes(notes: string | null, locale: string): { kind: Kind | null; text: string }[] {
  if (!notes) return [];
  try {
    const all = JSON.parse(notes) as Record<string, [Kind, string][]>;
    const list = all[locale] ?? (locale.startsWith("zh") ? (all["zh-Hans"] ?? all["zh-Hant"]) : undefined) ?? all.en ?? Object.values(all)[0];
    if (Array.isArray(list)) return list.map(([kind, text]) => ({ kind: kind in KIND_CLS ? kind : null, text }));
  } catch {
    // 普通文本
  }
  return notes
    .split("\n")
    .map((l) => l.replace(/^[\s•*-]+/, "").trim())
    .filter(Boolean)
    .map((text) => ({ kind: null, text }));
}

function whenText(ms: number, locale: string, t: T) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? t("about.today", { time }) : d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onChange}
      className={cn("flex h-5 w-9 shrink-0 rounded-[10px] p-0.5", on ? "justify-end bg-ac" : "justify-start bg-bd")}
    >
      <span className="size-4 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,.2)]" />
    </button>
  );
}

const BTN = {
  primary: "border-ac bg-ac font-semibold text-on-ac hover:bg-ac/90",
  secondary: "border-bd bg-transparent text-tx hover:bg-sel/60",
  quiet: "border-transparent bg-transparent text-mu hover:text-tx",
};

interface Card {
  title: string;
  sub: string;
  icon: string | null;
  iconCls: string;
  accent: boolean;
  btns: { label: string; kind: keyof typeof BTN; onClick?: () => void; disabled?: boolean }[];
}

function card(phase: UpdatePhase, lastCheck: number | null, t: T, locale: string): Card {
  const check = () => void checkForUpdate(true);
  const last = lastCheck ? t("about.lastCheck", { when: whenText(lastCheck, locale, t) }) : t("about.neverChecked");
  switch (phase.kind) {
    case "idle":
    case "latest":
      return { title: t("about.latest"), sub: last, icon: CHECK, iconCls: "bg-ac-soft text-ac", accent: false, btns: [{ label: t("about.check"), kind: "secondary", onClick: check }] };
    case "checking":
      return { title: t("about.checking"), sub: t("about.checkingSub"), icon: null, iconCls: "bg-side", accent: false, btns: [{ label: t("about.check"), kind: "secondary", disabled: true }] };
    case "available":
      return {
        title: t("about.available", { v: phase.info.version }),
        sub: t("about.availableSub", { v: phase.info.current }),
        icon: DOWN,
        iconCls: "bg-ac text-on-ac",
        accent: true,
        btns: [
          { label: t("about.skip"), kind: "quiet", onClick: skipVersion },
          { label: t("about.later"), kind: "secondary", onClick: actions.closeSettings },
          { label: t("about.download"), kind: "primary", onClick: () => void downloadUpdate() },
        ],
      };
    case "downloading":
      return {
        title: t("about.downloading", { v: phase.info.version }),
        sub: t("about.downloadingSub"),
        icon: DOWN,
        iconCls: "bg-ac-soft text-ac",
        accent: true,
        btns: [{ label: t("about.cancel"), kind: "secondary", onClick: cancelDownload }],
      };
    case "ready":
      return {
        title: t("about.ready", { v: phase.info.version }),
        sub: t("about.readySub"),
        icon: RE,
        iconCls: "bg-ac text-on-ac",
        accent: true,
        btns: [
          { label: t("about.nextLaunch"), kind: "secondary", onClick: () => void installUpdate(false) },
          { label: t("about.restart"), kind: "primary", onClick: () => void installUpdate(true) },
        ],
      };
    case "installed":
      return {
        title: t("about.installed", { v: phase.info.version }),
        sub: t("about.installedSub"),
        icon: CHECK,
        iconCls: "bg-ac-soft text-ac",
        accent: false,
        btns: [{ label: t("about.restart"), kind: "primary", onClick: () => void api.appRestart() }],
      };
    case "error":
      return phase.info
        ? {
            title: t("about.dlFailed"),
            sub: phase.message,
            icon: BANG,
            iconCls: "bg-prod-soft text-prod",
            accent: false,
            btns: [{ label: t("about.retry"), kind: "secondary", onClick: () => void downloadUpdate() }],
          }
        : {
            title: t("about.checkFailed"),
            sub: t("about.checkFailedSub"),
            icon: BANG,
            iconCls: "bg-prod-soft text-prod",
            accent: false,
            btns: [{ label: t("about.retry"), kind: "secondary", onClick: check }],
          };
  }
}

/** 重启前的提醒：未执行完的查询、导出，和重启后会丢的查询标签 */
function useRestartWarning(t: T): string | null {
  const tabs = useStore((s) => s.tabs);
  const running = tabs.some((tab) => tab.run.kind === "running") || getExportJobs().some((j) => j.status === "running");
  const unsaved = tabs.filter((tab) => !tab.table && !tab.designer && !tab.mongo && tab.sql.trim());
  if (running) return t("about.warnRunning");
  if (unsaved.length)
    return t("about.warnTabs", { n: unsaved.length, names: unsaved.map((tab) => t("tabs.queryTitle", { n: tab.seq })).join("、") });
  return null;
}

function Progress({ got, total, speed }: { got: number; total: number | null; speed: number | null }) {
  const t = useT();
  const pct = total ? Math.min(100, (got / total) * 100) : null;
  const left = total && speed ? Math.max(1, Math.round((total - got) / speed)) : null;
  return (
    <div className="flex flex-col gap-1.5 pr-[18px] pb-4 pl-[62px]">
      <div className="h-1.5 overflow-hidden rounded-[3px] bg-sel">
        <div className={cn("h-full rounded-[3px] bg-ac", pct === null && "w-1/3 animate-pulse")} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      <div className="flex font-mono text-xs text-mu tabular-nums">
        <span>{total ? `${formatBytes(got)} / ${formatBytes(total)}` : formatBytes(got)}</span>
        <div className="flex-1" />
        {speed !== null && <span>{left ? t("about.speedLeft", { speed: formatBytes(speed), s: left }) : `${formatBytes(speed)}/s`}</span>}
      </div>
    </div>
  );
}

function Notes({ info }: { info: UpdateInfo }) {
  const t = useT();
  const locale = useLocale();
  const notes = parseNotes(info.notes, locale);
  const meta = [info.date ? t("about.released", { date: new Date(info.date).toLocaleDateString(locale, { month: "long", day: "numeric" }) }) : null, info.size ? formatBytes(info.size) : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex flex-col gap-2.5 border-t border-bd pt-3.5 pr-[18px] pb-4 pl-[62px]">
      <div className="flex items-baseline gap-2">
        <span className="font-semibold">{t("about.notesTitle", { v: info.version })}</span>
        {meta && <span className="text-xs text-mu">{meta}</span>}
        <div className="flex-1" />
        <button type="button" onClick={() => void api.openRepoUrl(`${REPO}/releases/tag/v${info.version}`)} className="text-xs text-mu underline hover:text-tx">
          {t("about.fullLog")}
        </button>
      </div>
      {notes.length === 0 ? (
        <span className="text-mu">{t("about.noNotes")}</span>
      ) : (
        notes.map((n, i) => (
          <div key={i} className="flex items-start gap-2 leading-normal">
            {n.kind && <span className={cn("w-[34px] shrink-0 rounded py-px text-center text-[11px]", KIND_CLS[n.kind])}>{t(`about.kind.${n.kind}`)}</span>}
            <span className="select-text">{n.text}</span>
          </div>
        ))
      )}
    </div>
  );
}

function Row({ label, note, children, last }: { label: string; note: string; children: ReactNode; last?: boolean }) {
  return (
    <div className={cn("flex items-center gap-3 py-3", !last && "border-b border-bd")}>
      <div className="flex flex-1 flex-col gap-0.5">
        <span>{label}</span>
        <span className="text-xs text-mu">{note}</span>
      </div>
      {children}
    </div>
  );
}

export function AboutPane() {
  const t = useT();
  const locale = useLocale();
  const { phase, prefs } = useUpdate();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const warning = useRestartWarning(t);

  useEffect(() => {
    api.appInfo().then(setInfo, () => {});
  }, []);

  const line = info ? `${info.version} (${info.built}) · ${info.os} · ${info.arch}` : "";
  const c = card(phase, prefs.lastCheck, t, locale);
  const upd = "info" in phase ? phase.info : null;

  return (
    <div className="flex min-h-full flex-col gap-5">
      <section className="flex items-center gap-4">
        <div aria-hidden className="flex size-16 items-center justify-center rounded-2xl bg-[linear-gradient(150deg,#6E9A74,#3E6247)] shadow-[0_6px_16px_rgba(62,98,71,.3)]">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#F3EFE6" strokeWidth="1.8" strokeLinecap="round">
            <path d="M6 20h12M8 20V10h8v10M7 10h10M9 7h6M12 4v3" />
            <path d="M3 15c3 0 3-2 6-2" />
          </svg>
        </div>
        <div className="flex flex-1 flex-col gap-1">
          <div className="flex items-baseline gap-2.5">
            <span className="text-[22px] font-semibold">Mooring</span>
            <span className="rounded-[5px] bg-ac-soft px-[7px] py-px text-xs text-ac-text">{t("about.edition")}</span>
          </div>
          <span className="font-mono text-mu select-text">{line}</span>
        </div>
        <button
          type="button"
          disabled={!info}
          onClick={() =>
            void api.clipboardWrite(`Mooring ${line}`).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
          className="h-[30px] rounded-lg border border-bd bg-transparent px-3 text-tx hover:bg-sel/60"
        >
          {copied ? t("about.copied") : t("about.copyInfo")}
        </button>
      </section>

      <section aria-live="polite" className={cn("overflow-hidden rounded-xl border bg-surf", c.accent ? "border-ac" : "border-bd")}>
        <div className="flex items-center gap-3 px-[18px] py-4">
          <span aria-hidden className={cn("flex size-8 shrink-0 items-center justify-center rounded-full", c.iconCls)}>
            {c.icon ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d={c.icon} />
              </svg>
            ) : (
              <span className="size-3.5 animate-spin rounded-full border-2 border-bd border-t-ac" />
            )}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <span className="text-sm font-semibold">{c.title}</span>
            <span className="break-words text-mu">{c.sub}</span>
          </div>
          {c.btns.map((b) => (
            <button
              key={b.label}
              type="button"
              disabled={b.disabled}
              onClick={b.onClick}
              className={cn("h-8 rounded-lg border px-3.5 whitespace-nowrap disabled:opacity-60", BTN[b.kind])}
            >
              {b.label}
            </button>
          ))}
        </div>
        {phase.kind === "downloading" && <Progress got={phase.got} total={phase.total} speed={phase.speed} />}
        {phase.kind === "ready" && warning && (
          <div className="mx-[18px] mb-4 ml-[62px] rounded-lg bg-warn-soft px-3 py-[9px] text-[12.5px] text-warn-text">{warning}</div>
        )}
        {upd && (phase.kind === "available" || phase.kind === "downloading") && <Notes info={upd} />}
      </section>

      <section className="flex flex-col rounded-xl border border-bd bg-surf px-[18px] py-1">
        <Row label={t("about.autoCheck")} note={t("about.autoCheckNote")}>
          <Switch on={prefs.autoCheck} label={t("about.autoCheck")} onChange={() => setUpdatePrefs({ autoCheck: !prefs.autoCheck })} />
        </Row>
        <Row label={t("about.autoDownload")} note={t("about.autoDownloadNote")}>
          <Switch on={prefs.autoDownload} label={t("about.autoDownload")} onChange={() => setUpdatePrefs({ autoDownload: !prefs.autoDownload })} />
        </Row>
        <Row label={t("about.channel")} note={prefs.channel === "stable" ? t("about.stableNote") : t("about.betaNote")} last>
          <div role="radiogroup" aria-label={t("about.channel")} className="flex rounded-lg border border-bd bg-side p-0.5">
            {(["stable", "beta"] as Channel[]).map((ch) => (
              <button
                key={ch}
                type="button"
                role="radio"
                aria-checked={prefs.channel === ch}
                onClick={() => setUpdatePrefs({ channel: ch, skipped: null })}
                className={cn("h-[26px] rounded-md px-3", prefs.channel === ch ? "bg-surf font-semibold text-tx" : "text-mu")}
              >
                {t(`about.${ch}`)}
              </button>
            ))}
          </div>
        </Row>
      </section>

      <div className="flex items-start gap-2 text-xs leading-relaxed text-mu">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className="mt-0.5 shrink-0">
          <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
        </svg>
        <span>{t("about.privacy")}</span>
      </div>

      <div className="flex-1" />
      <div className="flex items-center gap-4 border-t border-bd pt-3.5 text-xs text-mu">
        <span>{t("about.license")}</span>
        <div className="flex-1" />
        {(
          [
            ["about.github", REPO],
            ["about.feedback", `${REPO}/issues`],
            ["about.licenses", `${REPO}/blob/main/LICENSE`],
          ] as const
        ).map(([k, url]) => (
          <button key={k} type="button" onClick={() => void api.openRepoUrl(url)} className="underline hover:text-tx">
            {t(k)}
          </button>
        ))}
        <span>© 2026 MULMOWARE</span>
      </div>
    </div>
  );
}
