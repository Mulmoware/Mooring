import { useSyncExternalStore } from "react";

/** 外观设置：强调色、透明效果、字体字号、表格行高。保存在 localStorage，启动时立刻应用。 */
export type Accent = "sage" | "mist" | "ochre" | "plum";
export type MonoFont = "jb" | "maple" | "sys" | "custom";
export type Density = "compact" | "normal" | "loose";

export interface Appearance {
  accent: Accent;
  glass: boolean;
  /** 毛玻璃时标题栏 / 侧栏 / 状态栏的着色不透明度，50–95 */
  opacity: number;
  uiSize: number;
  mono: MonoFont;
  customMono: string;
  codeSize: number;
  density: Density;
}

export const ACCENTS: Record<Accent, { light: string; dark: string }> = {
  sage: { light: "#4E7757", dark: "#A7C080" },
  mist: { light: "#3D6A88", dark: "#7FBBB3" },
  ochre: { light: "#9C4F2B", dark: "#E69875" },
  plum: { light: "#7A4C88", dark: "#D699B6" },
};

export const ROW_PAD: Record<Density, number> = { compact: 4, normal: 7, loose: 10 };

const DEFAULTS: Appearance = {
  accent: "sage",
  glass: true,
  opacity: 66,
  uiSize: 13,
  mono: "jb",
  customMono: "",
  codeSize: 13.5,
  density: "normal",
};

const KEY = "mooring.appearance";

function load(): Appearance {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Appearance>) };
  } catch {
    return DEFAULTS;
  }
}

let current = load();
const listeners = new Set<() => void>();

/** 等宽字体族（不含 CJK 回退，CSS 和 canvas 各自拼上） */
export function monoFamily(a: Appearance = current): string {
  switch (a.mono) {
    case "maple":
      return '"Maple Mono"';
    case "sys":
      return 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas';
    case "custom":
      return a.customMono.trim() ? `"${a.customMono.trim().replace(/"/g, "")}", "JetBrains Mono Variable"` : '"JetBrains Mono Variable"';
    default:
      return '"JetBrains Mono Variable"';
  }
}

function apply() {
  const el = document.documentElement;
  el.dataset.accent = current.accent;
  el.style.setProperty("--chrome-alpha", String(current.opacity / 100));
  el.style.setProperty("--ui-size", `${current.uiSize}px`);
  el.style.setProperty("--code-size", `${current.codeSize}px`);
  el.style.setProperty("--mono-family", monoFamily());
  listeners.forEach((l) => l());
}
apply();

export function setAppearance(patch: Partial<Appearance>) {
  current = { ...current, ...patch };
  localStorage.setItem(KEY, JSON.stringify(current));
  apply();
}

export function getAppearance() {
  return current;
}

export function subscribeAppearance(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribeAppearance, () => current);
}
