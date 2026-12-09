import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getAppearance, subscribeAppearance } from "@/settings/appearance";

export type ThemeName = "light" | "dark";
/** 用户选择：跟随系统，或固定亮 / 暗 */
export type ThemePref = "system" | ThemeName;
const KEY = "mooring.theme";

function systemTheme(): ThemeName {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

let current: ThemeName = (localStorage.getItem(KEY) as ThemeName | null) ?? systemTheme();
const listeners = new Set<() => void>();

/**
 * 毛玻璃只在 macOS 上开启（系统 vibrancy 负责模糊桌面）；
 * 用户在系统里打开“降低透明度”时退回实心版。Windows 暂时用实心版，
 * 因为 Windows 10 没有 mica，无法区分时宁可不透明。
 */
const reduceTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
export function glassSupported() {
  return /Mac OS X|Macintosh/.test(navigator.userAgent) && !reduceTransparency.matches;
}
reduceTransparency.addEventListener?.("change", () => apply());

function apply() {
  document.documentElement.classList.toggle("glass", glassSupported() && getAppearance().glass);
  document.documentElement.classList.toggle("dark", current === "dark");
  // 让窗口外观跟随应用主题，系统 vibrancy 材质的明暗才会和半透明着色一致
  const chosen = localStorage.getItem(KEY) as ThemeName | null;
  void getCurrentWindow().setTheme(chosen).catch(() => {});
  listeners.forEach((l) => l());
}
apply();
subscribeAppearance(() => {
  if (document.documentElement.classList.contains("glass") !== (glassSupported() && getAppearance().glass)) apply();
  else listeners.forEach((l) => l());
});

// 用户没手动选过时跟随系统
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (!localStorage.getItem(KEY)) {
    current = systemTheme();
    apply();
  }
});

export function getThemePref(): ThemePref {
  return (localStorage.getItem(KEY) as ThemeName | null) ?? "system";
}

export function setThemePref(p: ThemePref) {
  if (p === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, p);
  current = p === "system" ? systemTheme() : p;
  apply();
}

export function useThemePref(): ThemePref {
  useTheme();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getThemePref,
  );
}

export function useTheme(): ThemeName {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}


/** canvas 无法直接用 CSS 变量，主题切换后读取一次实际颜色。 */
export type Palette = Record<
  | "bg" | "side" | "surf" | "bd" | "tx" | "mu" | "sel" | "line" | "ac" | "nu" | "kw" | "st" | "nul" | "zebra" | "gutter"
  | "warn" | "prod" | "mod" | "del" | "add" | "hit" | "hitCur" | "hitFg" | "onAc",
  string
>;

export function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(`--${n}`).trim();
  return {
    bg: v("bg"), side: v("side"), surf: v("surf"), bd: v("bd"), tx: v("tx"), mu: v("mu"), sel: v("sel"),
    line: v("line"), ac: v("ac"), nu: v("nu"), kw: v("kw"), st: v("st"), nul: v("nul"), zebra: v("zebra"),
    gutter: v("gutter"), warn: v("warn"), prod: v("prod"), mod: v("mod"), del: v("del"), add: v("add"),
    hit: v("hit"), hitCur: v("hit-cur"), hitFg: v("hit-fg"), onAc: v("on-ac"),
  };
}

const paletteCache = new Map<string, Palette>();

/** 主题或强调色变了才重新读取 */
export function usePalette(): Palette {
  const theme = useTheme();
  const key = `${theme}|${getAppearance().accent}`;
  let p = paletteCache.get(key);
  if (!p) {
    p = readPalette();
    paletteCache.set(key, p);
  }
  return p;
}
