import type { RefObject } from "react";
import { useT } from "@/i18n";
import { cn, isImeKey } from "@/lib/utils";
import type { FindOpts } from "./find";

export const MAC = navigator.userAgent.includes("Mac");
/** 快捷键的显示：macOS 用 ⌘，其他系统用 Ctrl+ */
export const modKey = (k: string, shift = false) => (MAC ? `${shift ? "⇧" : ""}⌘${k}` : `Ctrl+${shift ? "Shift+" : ""}${k}`);

const TOGGLE = "h-[22px] shrink-0 rounded-[5px] border px-[7px] text-[11.5px] whitespace-nowrap";
const ICON_BTN = "flex size-6 shrink-0 items-center justify-center rounded-md text-tx hover:bg-sel/60 disabled:text-mu disabled:opacity-50";

/**
 * 表格上方的查找栏（占一整行，不挡数据）。只在已加载的行里找；
 * 「在整张表里搜」把查找词变成筛选条件交给数据库。
 */
export function FindBar({
  inputRef,
  opts,
  onOpts,
  onlyHit,
  onOnlyHit,
  columns,
  count,
  state,
  hint,
  onPrev,
  onNext,
  onClose,
  onServer,
  serverBlocked,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  opts: FindOpts;
  onOpts: (patch: Partial<FindOpts>) => void;
  onlyHit: boolean;
  onOnlyHit: (on: boolean) => void;
  columns: string[];
  /** 输入框右侧的「3 / 12」 */
  count: string;
  /** none：没找到；error：正则写错 */
  state: "ok" | "none" | "error";
  hint: string;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onServer: () => void;
  /** 不能在整张表里搜的原因；能搜时为 null */
  serverBlocked: string | null;
}) {
  const t = useT();
  const bad = state !== "ok";
  const toggle = (on: boolean) => (on ? "border-ac bg-ac-soft text-ac-text" : "border-bd bg-transparent text-mu hover:text-tx");
  const opt = (key: "cs" | "whole" | "rx", label: string, tip: string) => (
    <button
      type="button"
      aria-pressed={opts[key]}
      title={tip}
      onClick={() => onOpts({ [key]: !opts[key] })}
      className={cn(TOGGLE, toggle(opts[key]))}
    >
      {label}
    </button>
  );
  return (
    <div
      role="search"
      aria-label={t("find.bar")}
      className="flex shrink-0 items-center gap-1.5 border-b border-bd bg-surf px-2.5 py-1.5 text-xs"
    >
      <div className="relative w-[230px] shrink-0">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--mu)"
          strokeWidth="2.2"
          aria-hidden
          className="pointer-events-none absolute top-2 left-[9px]"
        >
          <circle cx="11" cy="11" r="6" />
          <path d="M20 20l-4.5-4.5" />
        </svg>
        <input
          ref={inputRef}
          aria-label={t("find.label")}
          placeholder={t("find.label")}
          value={opts.q}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => onOpts({ q: e.target.value })}
          onKeyDown={(e) => {
            if (isImeKey(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
          className={cn(
            "box-border h-7 w-full rounded-[7px] border pr-[54px] pl-7 font-mono text-[12.5px] text-tx outline-none",
            bad
              ? "border-prod bg-prod-soft shadow-[0_0_0_3px_rgba(181,83,60,.18)]"
              : "border-ac bg-surf shadow-[0_0_0_3px_rgba(110,154,116,.25)]",
          )}
        />
        <span className={cn("pointer-events-none absolute top-1.5 right-[9px] font-mono text-[11.5px]", state === "none" ? "text-prod" : "text-mu")}>
          {count}
        </span>
      </div>
      <button type="button" aria-label={`${t("find.prev")} ${modKey("G", true)}`} title={`${t("find.prev")} ${modKey("G", true)}`} onClick={onPrev} className={ICON_BTN}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
          <path d="M6 15l6-6 6 6" />
        </svg>
      </button>
      <button type="button" aria-label={`${t("find.next")} ${modKey("G")}`} title={`${t("find.next")} ${modKey("G")} / Enter`} onClick={onNext} className={ICON_BTN}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {opt("cs", "Aa", t("find.cs"))}
      {opt("whole", t("find.whole"), t("find.wholeTip"))}
      {opt("rx", ".*", t("find.rx"))}
      <button
        type="button"
        aria-pressed={onlyHit}
        title={t("find.onlyHitTip")}
        onClick={() => onOnlyHit(!onlyHit)}
        className={cn(TOGGLE, toggle(onlyHit))}
      >
        {t("find.onlyHit")}
      </button>
      <select
        aria-label={t("find.scope")}
        value={opts.col === null ? "" : String(opts.col)}
        onChange={(e) => onOpts({ col: e.target.value === "" ? null : Number(e.target.value) })}
        className="h-[22px] max-w-[160px] shrink-0 rounded-[5px] border border-bd bg-surf pr-1 pl-1.5 text-[11.5px] text-tx outline-none focus:border-ac"
      >
        <option value="">{t("find.allCols")}</option>
        {columns.map((c, i) => (
          <option key={i} value={i}>
            {c}
          </option>
        ))}
      </select>
      <span className={cn("min-w-0 flex-1 truncate text-right", bad ? "text-prod" : "text-mu")} title={hint}>
        {hint}
      </span>
      <button
        type="button"
        disabled={!!serverBlocked}
        title={serverBlocked ?? t("find.serverTip")}
        onClick={onServer}
        className="h-[22px] shrink-0 rounded-[5px] px-1.5 text-xs whitespace-nowrap text-kw hover:bg-sel/60 disabled:text-mu disabled:opacity-60"
      >
        {t("find.server")}
      </button>
      <button type="button" aria-label={`${t("find.close")} Esc`} title={`${t("find.close")} Esc`} onClick={onClose} className={cn(ICON_BTN, "text-mu")}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
