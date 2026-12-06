import { quoteIdent } from "./engine";
import type { Engine } from "./types";
/** 紧凑的数量：1.2M、86K、3.4K */
export function formatCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "")}K`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "")}M`;
  return `${(n / 1e9).toFixed(1).replace(/\.0$/, "")}B`;
}

export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** 千分位，数字按界面语言格式化 */
export function formatInt(n: number, locale: string): string {
  return n.toLocaleString(locale === "en" ? "en-US" : locale === "zh-Hant" ? "zh-TW" : "zh-CN");
}

/** schema.表名，必要时加引号：PostgreSQL 用双引号，MySQL 用反引号 */
export function qualifiedName(schema: string, name: string, engine: Engine = "postgres") {
  const q = (s: string) => (/^[a-z_][a-z0-9_$]*$/.test(s) ? s : quoteIdent(engine, s));
  return `${q(schema)}.${q(name)}`;
}
