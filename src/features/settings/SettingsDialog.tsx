import { useEffect, useState } from "react";
import type { OpStatus } from "@/lib/types";
import { AboutPane } from "@/features/update/AboutPane";
import { AiPane } from "@/features/settings/AiPane";
import { hasUpdate, useUpdate } from "@/features/update/update";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { LOCALES, localeName, setLocale, useLocale, useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  ACCENTS,
  ROW_PAD,
  monoFamily,
  setAppearance,
  useAppearance,
  type Accent,
  type Density,
  type MonoFont,
} from "@/settings/appearance";
import { glassSupported, setThemePref, useTheme, useThemePref, type ThemePref } from "@/theme/theme";
import { actions, useStore } from "@/store";
import { api } from "@/lib/api";
import { setGeneral, useGeneral } from "@/settings/general";

export type SettingsSection = "general" | "editor" | "appearance" | "ai" | "shortcuts" | "about";
const SECTIONS: SettingsSection[] = ["general", "editor", "appearance", "ai", "shortcuts", "about"];

// 主题卡片里的缩略图颜色（两套主题固定色，不随当前主题变）
const L = { side: "#ECE6DA", surf: "#FAF7F0", bd: "#DCD4C4", kw: "#3D6A88" };
const D = { side: "#24231F", surf: "#2F2E2A", bd: "#3C3A35", kw: "#7FBBB3" };

const H2 = "m-0 text-[15px] font-semibold";
const LABEL = "text-[12.5px] text-mu";
const RANGE = "w-[220px] accent-[var(--ac)]";
const SELECT = "h-8 w-[280px] rounded-[7px] border border-bd bg-bg px-2 text-tx outline-none focus:border-ac";

function Radio({
  on,
  onClick,
  className,
  style,
  children,
  label,
}: {
  on: boolean;
  onClick: () => void;
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <button type="button" role="radio" aria-checked={on} aria-label={label} title={label} onClick={onClick} className={className} style={style}>
      {children}
    </button>
  );
}

function AppearancePane() {
  const t = useT();
  const locale = useLocale();
  const pref = useThemePref();
  const theme = useTheme();
  const a = useAppearance();
  const dark = theme === "dark";
  const canGlass = glassSupported();
  const glassOn = a.glass && canGlass;
  const pick = (on: boolean) => (on ? "border-ac bg-tx/[.04] font-semibold" : "border-bd bg-transparent");

  const themes: { id: ThemePref; label: MessageKey; note: MessageKey }[] = [
    { id: "system", label: "theme.system", note: "theme.systemNote" },
    { id: "light", label: "theme.light", note: "theme.lightNote" },
    { id: "dark", label: "theme.dark", note: "theme.darkNote" },
  ];
  const monos: MonoFont[] = ["jb", "maple", "sys", "custom"];
  const densities: Density[] = ["compact", "normal", "loose"];
  const gridPx = Math.max(11, a.codeSize - 1);
  const rows = [
    ["id", "email", "amount"],
    ["10482", "lin.wei@example.com", "1,280.00"],
    ["10481", "chen.yu@example.com", "56.50"],
    ["10479", "a.tan@example.com", "9,900.00"],
  ];

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.lang")}</h2>
        <div role="radiogroup" aria-label={t("settings.lang")} className="flex flex-wrap gap-2">
          {LOCALES.map((l) => (
            <Radio
              key={l}
              on={l === locale}
              onClick={() => setLocale(l)}
              className={cn("h-[34px] rounded-lg border px-3.5 text-tx", pick(l === locale))}
            >
              {localeName(l)}
            </Radio>
          ))}
        </div>
        <span className="text-xs text-mu">{t("settings.langNote")}</span>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.theme")}</h2>
        <div role="radiogroup" aria-label={t("settings.theme")} className="grid grid-cols-3 gap-3">
          {themes.map((m) => {
            const p = m.id === "dark" ? D : L;
            const acc = m.id === "dark" ? ACCENTS[a.accent].dark : ACCENTS[a.accent].light;
            const on = m.id === pref;
            return (
              <Radio
                key={m.id}
                on={on}
                onClick={() => setThemePref(m.id)}
                className={cn(
                  "flex flex-col gap-2 rounded-xl border-2 bg-transparent p-2.5 text-left text-tx",
                  on ? "border-ac" : "border-bd",
                )}
              >
                <span aria-hidden className="flex h-[84px] overflow-hidden rounded-lg border border-bd">
                  <span className="flex w-[34%] flex-col gap-[5px] px-1.5 py-2" style={{ background: p.side }}>
                    <span className="h-[5px] w-4/5 rounded-[3px]" style={{ background: p.bd }} />
                    <span className="h-[5px] w-3/5 rounded-[3px]" style={{ background: p.bd }} />
                    <span className="h-[5px] w-[70%] rounded-[3px]" style={{ background: acc }} />
                  </span>
                  <span className="flex flex-1 flex-col gap-[5px] p-2" style={{ background: p.surf }}>
                    <span className="h-[5px] w-1/2 rounded-[3px]" style={{ background: p.kw }} />
                    <span className="h-[5px] w-[85%] rounded-[3px]" style={{ background: p.bd }} />
                    <span className="h-[5px] w-[65%] rounded-[3px]" style={{ background: p.bd }} />
                  </span>
                  {m.id === "system" && (
                    <span className="flex w-[34%] flex-col gap-[5px] px-1.5 py-2" style={{ background: D.side }}>
                      <span className="h-[5px] w-4/5 rounded-[3px]" style={{ background: D.bd }} />
                      <span className="h-[5px] w-3/5 rounded-[3px]" style={{ background: D.bd }} />
                    </span>
                  )}
                </span>
                <span className="font-semibold">{t(m.label)}</span>
                <span className="text-xs text-mu">{t(m.note)}</span>
              </Radio>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.accent")}</h2>
        <div role="radiogroup" aria-label={t("settings.accent")} className="flex gap-2.5">
          {(Object.keys(ACCENTS) as Accent[]).map((id) => (
            <Radio
              key={id}
              on={id === a.accent}
              label={t(`accent.${id}`)}
              onClick={() => setAppearance({ accent: id })}
              style={{ borderColor: id === a.accent ? "var(--tx)" : "transparent" }}
              className="size-[34px] shrink-0 rounded-full border-[3px] border-solid"
            >
              <span
                className="block size-full rounded-full shadow-[inset_0_0_0_2px_var(--surf)]"
                style={{ background: dark ? ACCENTS[id].dark : ACCENTS[id].light }}
              />
            </Radio>
          ))}
          <span className="ml-1.5 self-center text-xs text-mu">
            {t("settings.accentNote", { name: t(`accent.${a.accent}`) })}
          </span>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.glass")}</h2>
        <label className="flex items-start gap-2.5">
          <input
            type="checkbox"
            checked={glassOn}
            disabled={!canGlass}
            onChange={() => setAppearance({ glass: !a.glass })}
            className="mt-0.5 size-4 accent-[var(--ac)]"
          />
          <span className="flex flex-col gap-0.5">
            <span>{t("settings.glassToggle")}</span>
            <span className="text-xs text-mu">{canGlass ? t("settings.glassNote") : t("settings.glassUnavailable")}</span>
          </span>
        </label>
        <label className={cn("flex items-center gap-3 text-[12.5px]", !glassOn && "opacity-45")}>
          {t("settings.opacity")}
          <input
            type="range"
            min={50}
            max={95}
            value={a.opacity}
            disabled={!glassOn}
            onChange={(e) => setAppearance({ opacity: Number(e.target.value) })}
            aria-label={t("settings.opacity")}
            className={RANGE}
          />
          <span className="w-10 font-mono">{a.opacity}%</span>
        </label>
      </section>

      <section className="flex flex-col gap-3">
        <h2 className={H2}>{t("settings.text")}</h2>
        <div className="grid grid-cols-[110px_1fr] items-center gap-x-4 gap-y-3">
          <span className={LABEL}>{t("settings.uiFont")}</span>
          <select aria-label={t("settings.uiFont")} className={SELECT}>
            <option>{t("settings.uiFontSystem")}</option>
          </select>

          <span className={LABEL}>{t("settings.uiSize")}</span>
          <span className="flex items-center gap-3">
            <input
              type="range"
              min={12}
              max={15}
              step={0.5}
              value={a.uiSize}
              onChange={(e) => setAppearance({ uiSize: Number(e.target.value) })}
              aria-label={t("settings.uiSize")}
              className={RANGE}
            />
            <span className="font-mono">{a.uiSize}px</span>
          </span>

          <span className={LABEL}>{t("settings.monoFont")}</span>
          <span className="flex items-center gap-2">
            <select
              aria-label={t("settings.monoFont")}
              value={a.mono}
              onChange={(e) => setAppearance({ mono: e.target.value as MonoFont })}
              className={SELECT}
            >
              {monos.map((m) => (
                <option key={m} value={m}>
                  {t(`mono.${m}`)}
                </option>
              ))}
            </select>
            {a.mono === "custom" && (
              <input
                value={a.customMono}
                onChange={(e) => setAppearance({ customMono: e.target.value })}
                placeholder={t("settings.customMonoPh")}
                aria-label={t("settings.customMonoPh")}
                className="h-8 w-[220px] rounded-[7px] border border-bd bg-bg px-2 text-tx outline-none placeholder:text-mu focus:border-ac"
              />
            )}
          </span>

          <span className={LABEL}>{t("settings.codeSize")}</span>
          <span className="flex items-center gap-3">
            <input
              type="range"
              min={11}
              max={18}
              step={0.5}
              value={a.codeSize}
              onChange={(e) => setAppearance({ codeSize: Number(e.target.value) })}
              aria-label={t("settings.codeSize")}
              className={RANGE}
            />
            <span className="font-mono">{a.codeSize}px</span>
          </span>

          <span className={LABEL}>{t("settings.density")}</span>
          <span role="radiogroup" aria-label={t("settings.density")} className="flex w-fit rounded-[9px] border border-bd bg-side p-[3px]">
            {densities.map((d) => (
              <Radio
                key={d}
                on={d === a.density}
                onClick={() => setAppearance({ density: d })}
                className={cn(
                  "h-[26px] rounded-md px-3",
                  d === a.density ? "bg-surf font-semibold text-tx" : "bg-transparent text-mu",
                )}
              >
                {t(`density.${d}`)}
              </Radio>
            ))}
          </span>
        </div>

        <div className="overflow-hidden rounded-[10px] border border-bd">
          <div className="border-b border-bd bg-side px-3 py-1.5 text-[11.5px] text-mu">{t("settings.preview")}</div>
          <div
            className="bg-bg px-3.5 py-2.5 font-mono leading-[1.7] whitespace-pre"
            style={{ fontSize: a.codeSize, fontFamily: `${monoFamily(a)}, var(--font-cjk), monospace` }}
          >
            <span className="text-kw">SELECT</span> id, amount <span className="text-kw">FROM</span> orders{" "}
            <span className="text-kw">WHERE</span> status = <span className="text-st">'paid'</span>{" "}
            <span className="text-cm">{t("settings.previewComment")}</span>
          </div>
          <div
            className="grid grid-cols-[90px_1fr_120px] border-t border-bd tabular-nums"
            style={{ fontSize: gridPx, fontFamily: `${monoFamily(a)}, var(--font-cjk), monospace` }}
          >
            {rows.flatMap((r, i) =>
              r.map((x, j) => (
                <span
                  key={`${i}-${j}`}
                  className={cn(
                    "px-3",
                    i === 0 ? "bg-side text-mu" : i % 2 ? "" : "bg-zebra",
                    i > 0 && (j === 2 ? "text-right text-nu" : j === 0 ? "text-mu" : "text-tx"),
                    i === 0 && j === 2 && "text-right",
                  )}
                  style={{ paddingTop: ROW_PAD[a.density], paddingBottom: ROW_PAD[a.density] }}
                >
                  {x}
                </span>
              )),
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function Check({ on, onChange, label, hint, disabled }: { on: boolean; onChange: () => void; label: string; hint: string; disabled?: boolean }) {
  return (
    <label className={cn("flex items-start gap-2.5", disabled && "opacity-45")}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={onChange} className="mt-0.5 size-4 accent-[var(--ac)]" />
      <span className="flex flex-col gap-0.5">
        <span>{label}</span>
        <span className="text-xs text-mu">{hint}</span>
      </span>
    </label>
  );
}

/** 1Password：CLI 是否装好（版本），以及启动时是否同步关联的保险库 */
function OnePasswordSection() {
  const t = useT();
  const g = useGeneral();
  const [status, setStatus] = useState<OpStatus | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setStatus(null);
    void api.opStatus().then((s) => live && setStatus(s));
    return () => {
      live = false;
    };
  }, [attempt]);
  const ok = !!status?.version;
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className={H2}>1Password</h2>
      <div className="flex items-center gap-3">
        <span className="flex flex-1 flex-col gap-0.5">
          <span>{t("settings.opCli")}</span>
          <span className="text-xs text-mu">{t("settings.opCliHint")}</span>
        </span>
        <span className={cn("flex items-center gap-1.5 text-[12.5px]", ok ? "text-ac-text" : status ? "text-warn-text" : "text-mu")}>
          {status && <span className={cn("size-2 rounded-full", ok ? "bg-ac" : "bg-warn")} />}
          <span className="font-mono" title={status?.path ?? undefined}>
            {!status ? t("settings.opChecking") : ok ? `op ${status.version}` : status.path ? t("settings.opBroken") : t("settings.opMissing")}
          </span>
        </span>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="h-[26px] rounded-[7px] border border-bd bg-transparent px-2.5 text-tx hover:bg-sel/60"
        >
          {t("op.recheck")}
        </button>
      </div>
      <Check
        on={g.opSyncOnLaunch}
        onChange={() => setGeneral({ opSyncOnLaunch: !g.opSyncOnLaunch })}
        label={t("settings.opSyncOnLaunch")}
        hint={t("settings.opSyncOnLaunchHint")}
      />
    </section>
  );
}

function GeneralPane() {
  const t = useT();
  const g = useGeneral();
  const [cleared, setCleared] = useState(false);
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.history")}</h2>
        <Check on={g.history} onChange={() => setGeneral({ history: !g.history })} label={t("settings.historyOn")} hint={t("settings.historyOnHint")} />
        <Check
          on={g.historySkipProd}
          disabled={!g.history}
          onChange={() => setGeneral({ historySkipProd: !g.historySkipProd })}
          label={t("settings.historySkipProd")}
          hint={t("settings.historySkipProdHint")}
        />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void api.historyClear().then(() => (setCleared(true), actions.historyChanged()))}
            className="h-8 rounded-lg border border-bd bg-transparent px-3 text-tx hover:bg-sel/60"
          >
            {t("settings.historyClear")}
          </button>
          {cleared && <span className="text-xs text-mu">{t("settings.historyCleared")}</span>}
        </div>
      </section>
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.writes")}</h2>
        <Check
          on={g.confirmWrites}
          onChange={() => setGeneral({ confirmWrites: !g.confirmWrites })}
          label={t("settings.confirmWrites")}
          hint={t("settings.confirmWritesHint")}
        />
      </section>
      <OnePasswordSection />
      <section className="flex flex-col gap-2.5">
        <h2 className={H2}>{t("settings.memory")}</h2>
        <label className="flex items-center gap-3">
          <span className={LABEL}>{t("settings.memoryAlert")}</span>
          <select
            value={g.memoryAlertMb}
            onChange={(e) => setGeneral({ memoryAlertMb: Number(e.target.value) })}
            className={cn(SELECT, "w-[140px]")}
          >
            {[0, 300, 500, 1000, 2000].map((n) => (
              <option key={n} value={n}>
                {n ? `${n} MB` : t("settings.memoryAlertOff")}
              </option>
            ))}
          </select>
        </label>
        <span className="text-xs text-mu">{t("settings.memoryAlertHint")}</span>
      </section>
    </div>
  );
}

export function SettingsDialog() {
  const t = useT();
  const open = useStore((s) => s.settings.open);
  const section = useStore((s) => s.settings.section);
  const updateDot = hasUpdate(useUpdate().phase);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && actions.closeSettings()}>
      <DialogContent
        showCloseButton={false}
        style={{ backdropFilter: "var(--dlg-blur)", WebkitBackdropFilter: "var(--dlg-blur)" }}
        className="flex h-[760px] max-h-[calc(100vh-40px)] w-[1000px] max-w-[calc(100vw-40px)] flex-row gap-0 overflow-hidden rounded-[14px] border-bd bg-dlg p-0 text-[length:var(--ui-size)] text-tx shadow-[0_30px_80px_rgba(0,0,0,.35)] sm:max-w-[1000px]"
      >
        <DialogDescription className="sr-only">{t("settings.title")}</DialogDescription>
        <nav aria-label={t("settings.sections")} className="flex w-[180px] shrink-0 flex-col gap-0.5 border-r border-bd bg-dlg-side px-2.5 py-4">
          <DialogTitle className="mx-2 mb-3 text-[15px] font-semibold">{t("settings.title")}</DialogTitle>
          {SECTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => actions.openSettings(s)}
              aria-current={s === section ? "page" : undefined}
              className={cn(
                "flex items-center gap-1.5 rounded-[7px] px-2.5 py-[7px] text-left",
                s === section ? "bg-sel font-semibold text-tx" : "text-mu hover:bg-sel/50",
              )}
            >
              {t(`settings.${s}`)}
              {s === "about" && updateDot && <span aria-label={t("about.hasUpdate")} className="size-[7px] rounded-full bg-ac" />}
            </button>
          ))}
          <div className="flex-1" />
          <button type="button" onClick={actions.closeSettings} className="rounded-[7px] px-2.5 py-[7px] text-left text-mu hover:bg-sel/50">
            {t("settings.back")}
          </button>
        </nav>
        <div className="min-w-0 flex-1 overflow-auto bg-surf/60 px-[26px] py-[22px]">
          {section === "appearance" ? (
            <AppearancePane />
          ) : section === "general" ? (
            <GeneralPane />
          ) : section === "about" ? (
            <AboutPane />
          ) : section === "ai" ? (
            <AiPane />
          ) : (
            <div className="flex flex-col gap-2">
              <h2 className={H2}>{t(`settings.${section}`)}</h2>
              <span className="text-mu">{t("settings.soon")}</span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
