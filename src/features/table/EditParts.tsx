import { useCallback, useEffect, useRef, useState } from "react";
import { useT, type T } from "@/i18n";
import { errorText } from "@/lib/errors";
import { highlight } from "@/lib/sqlHighlight";
import type { AppError, Cell, EditStatement } from "@/lib/types";
import { cn } from "@/lib/utils";
import { DEFAULT_VALUE } from "@/grid/CanvasGrid";
import { counts, type Pending } from "./edits";

/** 菜单标题、提示里显示的值：NULL / DEFAULT / 数字原样 / 其他加单引号 */
export function shownValue(v: Cell | undefined, numeric: boolean) {
  if (v === undefined) return "";
  if (v === null) return "NULL";
  if (v === DEFAULT_VALUE) return "DEFAULT";
  const s = v.length > 40 ? v.slice(0, 40) + "…" : v;
  return numeric && /^-?\d+(\.\d+)?$/.test(v) ? s : `'${s.replace(/'/g, "''")}'`;
}

export function summaryText(p: Pending, t: T) {
  const c = counts(p);
  return [
    c.cells && t("edit.sum.cells", { n: c.cells }),
    c.added && t("edit.sum.added", { n: c.added }),
    c.deleted && t("edit.sum.deleted", { n: c.deleted }),
  ]
    .filter(Boolean)
    .join(" · ");
}

// ---------------- 右键菜单 ----------------

export type MenuItem =
  | { sep: true }
  | { sep?: false; label: string; keys?: string; danger?: boolean; disabled?: boolean; act: () => void | Promise<void> };

export function CellMenu({ x, y, title, items, onClose }: { x: number; y: number; title: string; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 贴着窗口边缘时往里收
    const left = Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8));
    setPos({ left, top });
    el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);

  useEffect(() => {
    const close = () => onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const btns = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    btns[(i + (e.key === "ArrowDown" ? 1 : btns.length - 1)) % btns.length]?.focus();
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={title}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKey}
      className="fixed z-50 box-border w-[260px] rounded-[10px] border border-bd bg-menu p-1.5 shadow-[0_12px_32px_var(--shadow),0_2px_6px_var(--shadow)] backdrop-blur-[24px] backdrop-saturate-[1.3]"
      style={pos}
    >
      <div className="mb-1 truncate border-b border-line px-2.5 pt-1.5 pb-2 font-mono text-[11.5px] text-mu">{title}</div>
      {items.map((m, i) =>
        m.sep ? (
          <div key={i} role="separator" className="mx-1.5 my-1 h-px bg-line" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            disabled={m.disabled}
            onClick={() => {
              onClose();
              m.act();
            }}
            className={cn(
              "flex h-[30px] w-full items-center gap-2.5 rounded-md border-none bg-transparent px-2.5 text-left outline-none hover:bg-sel/70 focus-visible:bg-sel/70 disabled:opacity-40 disabled:hover:bg-transparent",
              m.danger ? "text-prod" : "text-tx",
            )}
          >
            <span className="flex-1">{m.label}</span>
            {m.keys && <span className="font-mono text-[11px] text-mu">{m.keys}</span>}
          </button>
        ),
      )}
    </div>
  );
}

// ---------------- 待提交的 SQL ----------------

export interface Failure {
  /** 第几条语句（从 0 开始）；等于语句数时是 COMMIT；-1：执行前就出错 */
  index: number;
  error: AppError;
}

export function SqlPreview({ stmts, failure, error }: { stmts: EditStatement[] | null; failure: Failure | null; error: AppError | null }) {
  const t = useT();
  const lines = stmts ? ["BEGIN;", ...stmts.map((s) => s.sql), "COMMIT;"] : [];
  // 失败的那一行：BEGIN 占第 0 行
  const badLine = failure && failure.index >= 0 ? failure.index + 1 : -1;
  const failText = failure
    ? failure.index >= 0 && stmts && failure.index >= stmts.length
      ? t("edit.commitFailed", { error: errorText(failure.error, t) })
      : failure.index >= 0
        ? t("edit.failed", { n: failure.index + 1, error: errorText(failure.error, t) })
        : errorText(failure.error, t)
    : error
      ? errorText(error, t)
      : null;
  return (
    <div className="flex h-[190px] shrink-0 flex-col border-t border-bd bg-surf">
      <div className="flex border-b border-bd px-4 py-2 text-xs text-mu">
        <b className="font-semibold text-tx">{t("edit.sqlTitle")}</b>
        <span className="ml-auto">{t("edit.sqlNote")}</span>
      </div>
      {failText && <div className="border-b border-bd bg-prod-soft px-4 py-1.5 text-xs text-prod">{failText}</div>}
      <div className="min-h-0 flex-1 overflow-auto py-2 font-mono text-[12.5px] leading-[21px] select-text">
        {lines.map((line, i) => (
          <div key={i} className={cn("flex whitespace-pre", i === badLine && "bg-prod-soft")}>
            <span className="w-10 shrink-0 pr-3 text-right text-gutter select-none">{i + 1}</span>
            <span>{highlight(line)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------- 底栏 ----------------

export function EditBar({
  pending,
  showSql,
  submitting,
  onToggleSql,
  onDiscard,
  onSubmit,
}: {
  pending: Pending;
  showSql: boolean;
  submitting: boolean;
  onToggleSql: () => void;
  onDiscard: () => void;
  onSubmit: () => void;
}) {
  const t = useT();
  return (
    <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-t border-bd bg-bar px-4">
      <span className="size-2 shrink-0 rounded-full bg-warn" />
      <span className="font-semibold">{t("edit.pending")}</span>
      <span className="truncate text-mu">{summaryText(pending, t)}</span>
      <div className="flex-1" />
      <button type="button" onClick={onToggleSql} className="h-8 shrink-0 rounded-lg border border-bd bg-surf px-3 text-tx hover:bg-sel/60">
        {showSql ? t("edit.hidePreview") : t("edit.preview")}
      </button>
      <button type="button" onClick={onDiscard} disabled={submitting} className="h-8 shrink-0 rounded-lg border border-bd bg-transparent px-3 text-tx hover:bg-sel/60">
        {t("edit.discard")}
      </button>
      <button
        type="button"
        onClick={onSubmit}
        disabled={submitting}
        className="h-8 shrink-0 rounded-lg border-none bg-ac px-4 font-semibold text-on-ac disabled:opacity-60"
      >
        {submitting ? t("edit.submitting") : `${t("edit.submit")} ⌘S`}
      </button>
    </div>
  );
}

// ---------------- 提示 ----------------

export function useToast(): [string, (msg: string) => void] {
  const [msg, setMsg] = useState("");
  const timer = useRef(0);
  const say = useCallback((m: string) => {
    setMsg(m);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(""), 1800);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [msg, say];
}

export function Toast({ msg, bottom = 66 }: { msg: string; bottom?: number }) {
  if (!msg) return null;
  return (
    <div role="status" style={{ bottom }} className="absolute right-[18px] z-40 max-w-[420px] truncate rounded-[9px] bg-tx px-3.5 py-[9px] text-[12.5px] text-bg">
      {msg}
    </div>
  );
}
