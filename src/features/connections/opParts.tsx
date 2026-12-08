import { cn } from "@/lib/utils";

/** 1Password 相关界面共用的小部件 */

export function KeyIcon({ size = 13, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden className={cn("shrink-0", className)}>
      <circle cx="8" cy="15" r="4.5" />
      <path d="M11.2 11.8L20 3M16 7l3 3M18.5 4.5l2 2" />
    </svg>
  );
}

export function VaultIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden className={cn("shrink-0", className)}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 8.8V7M12 17v-1.8" />
    </svg>
  );
}

export function SyncIcon({ size = 13, spinning, className }: { size?: number; spinning?: boolean; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden className={cn("shrink-0", spinning && "animate-spin", className)}>
      <path d="M20 11a8 8 0 0 0-14-4.5L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4.5L20 15M20 20v-5h-5" />
    </svg>
  );
}

export function Spinner({ size }: { size: number }) {
  return (
    <span
      aria-hidden
      className="inline-block shrink-0 animate-spin rounded-full border-bd border-t-ac"
      style={{ width: size, height: size, borderWidth: size > 16 ? 3 : 2 }}
    />
  );
}

/** 小号勾选框（文字在右边） */
export function CheckBox({ on, onChange, label, className }: { on: boolean; onChange: (v: boolean) => void; label: string; className?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={cn("flex items-center gap-[7px] border-0 bg-transparent p-0 text-left text-tx", className)}
    >
      <span className={cn("flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border-[1.5px]", on ? "border-ac bg-ac" : "border-mu bg-transparent")}>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" aria-hidden className={cn("text-on-ac", !on && "opacity-0")}>
          <path d="M5 12l5 5 9-10" />
        </svg>
      </span>
      {label}
    </button>
  );
}
