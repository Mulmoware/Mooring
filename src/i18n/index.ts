import { useSyncExternalStore } from "react";
import { en } from "./en";
import { zhHans, type Dict, type MessageKey } from "./zh-Hans";
import { zhHant } from "./zh-Hant";

export type Locale = "zh-Hans" | "zh-Hant" | "en";
export type { MessageKey };

export const LOCALES: Locale[] = ["zh-Hans", "zh-Hant", "en"];
const DICTS: Record<Locale, Dict> = { "zh-Hans": zhHans, "zh-Hant": zhHant, en };
/** <html lang>：决定 CJK 字体与字形（简体用 Noto Sans SC，繁体用 Noto Sans TC） */
const HTML_LANG: Record<Locale, string> = { "zh-Hans": "zh-CN", "zh-Hant": "zh-TW", en: "en" };
const KEY = "mooring.locale";

/** 某个词条在所有界面语言里的文字（比如“默认”分组在不同语言下建出来的名字） */
export const allTranslations = (key: MessageKey): string[] => LOCALES.map((l) => DICTS[l][key]);

/** 跟随系统：zh-TW / zh-HK / zh-MO / zh-Hant → 繁体；其他 zh → 简体；其余 → 英文 */
export function detectLocale(langs: readonly string[] = navigator.languages): Locale {
  for (const raw of langs) {
    const l = raw.toLowerCase();
    if (l.startsWith("zh")) return /hant|tw|hk|mo/.test(l) ? "zh-Hant" : "zh-Hans";
    if (l.startsWith("en")) return "en";
  }
  return "en";
}

let current: Locale = (localStorage.getItem(KEY) as Locale | null) ?? detectLocale();
if (!LOCALES.includes(current)) current = detectLocale();
const listeners = new Set<() => void>();

function apply() {
  document.documentElement.lang = HTML_LANG[current];
  listeners.forEach((l) => l());
}
apply();

export function setLocale(l: Locale) {
  current = l;
  localStorage.setItem(KEY, l);
  apply();
}

export function getLocale() {
  return current;
}

export type Params = Record<string, string | number>;

export function translate(locale: Locale, key: MessageKey, params?: Params): string {
  let s = DICTS[locale][key] ?? zhHans[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      s = s.replaceAll(`{${k}}`, typeof v === "number" ? v.toLocaleString(HTML_LANG[locale]) : v);
    }
  }
  return s;
}

/** 不在 React 组件里时使用（例如 store 生成标签名） */
export function t(key: MessageKey, params?: Params) {
  return translate(current, key, params);
}

export type T = (key: MessageKey, params?: Params) => string;

export function useLocale(): Locale {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

export function useT(): T {
  const locale = useLocale();
  return (key, params) => translate(locale, key, params);
}

export function localeName(l: Locale) {
  return DICTS[l]["lang.name"];
}
