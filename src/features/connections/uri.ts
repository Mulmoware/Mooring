// 连接 URI 的解析与生成，规则与设计稿“新建连接 · URI”一致。错误以语言包键返回。
// 协议决定数据库类型：postgresql:// → PostgreSQL，mysql:// → MySQL，redis:// rediss:// → Redis / Valkey。
import type { MessageKey, Params } from "@/i18n";
import type { Engine, SslMode } from "@/lib/types";

export const SCHEMES: Record<Engine, string[]> = {
  postgres: ["postgresql", "postgres"],
  mysql: ["mysql", "mariadb"],
  redis: ["redis", "rediss", "valkey", "valkeys"],
};
export const DEFAULT_PORT: Record<Engine, number> = { postgres: 5432, mysql: 3306, redis: 6379 };
const UNSUPPORTED: Record<string, string> = { mongodb: "MongoDB", "mongodb+srv": "MongoDB" };
export const URI_EXAMPLE: Record<Engine, string> = {
  postgres: "postgresql://readonly_ops:p%40ss@10.0.3.12:5432/payment_db?sslmode=verify-full",
  mysql: "mysql://readonly_ops:secret@10.0.3.20:3306/app?ssl-mode=REQUIRED",
  redis: "rediss://default:secret@cache.example.com:6380/0",
};

export const PARAM_NOTE: Record<string, MessageKey> = {
  sslmode: "uri.param.sslmode",
  "ssl-mode": "uri.param.sslmode",
  application_name: "uri.param.application_name",
  connect_timeout: "uri.param.connect_timeout",
};

export interface ParsedUri {
  engine: Engine;
  scheme: string;
  host: string;
  port: number | null;
  user: string;
  password: string | null;
  database: string;
  params: [string, string][];
  /// 协议或参数里给出的加密方式（rediss:// 、sslmode= 、ssl-mode=）
  sslMode: SslMode | null;
}

export type UriResult =
  | { ok: true; value: ParsedUri }
  | { ok: false; error: MessageKey; params?: Params; otherKind?: string };

const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const RE = /^([a-z][a-z0-9+]*):\/\/(?:([^:@/]*)(?::([^/]*))?@)?([^/?#@]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/i;

const engineOf = (scheme: string) =>
  (Object.keys(SCHEMES) as Engine[]).find((e) => SCHEMES[e].includes(scheme)) ?? null;

export function parseUri(input: string, current: Engine): UriResult {
  const uri = input.trim();
  const example = URI_EXAMPLE[current];
  if (!uri) return { ok: false, error: "uri.empty", params: { example } };
  const scheme = (/^([a-z][a-z0-9+]*):\/\//i.exec(uri)?.[1] ?? "").toLowerCase();
  const authority = (uri.split("://")[1] ?? "").split(/[/?]/)[0];
  if (authority.split("@").length - 1 > 1) return { ok: false, error: "uri.at" };
  const m = RE.exec(uri);
  if (!m) return { ok: false, error: "uri.unparsable", params: { example } };
  const engine = engineOf(scheme);
  if (!engine) {
    if (UNSUPPORTED[scheme]) return { ok: false, error: "uri.otherKind", params: { kind: UNSUPPORTED[scheme] }, otherKind: UNSUPPORTED[scheme] };
    return { ok: false, error: "uri.unknownScheme", params: { scheme } };
  }
  const hosts = m[4].split(",");
  if (hosts.length > 1) return { ok: false, error: "uri.multiHost" };
  const hp = /^(.*?)(?::(\d+))?$/.exec(hosts[0])!;
  const params = (m[6] ?? "")
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const [k, v = ""] = kv.split("=");
      return [dec(k), dec(v)] as [string, string];
    });
  let sslMode = sslFromParams(params);
  if (engine === "redis") sslMode = /s$/.test(scheme) ? "require" : "disable";
  return {
    ok: true,
    value: {
      engine,
      scheme,
      host: dec(hp[1]),
      port: hp[2] ? Number(hp[2]) : null,
      user: m[2] ? dec(m[2]) : "",
      password: m[3] !== undefined ? dec(m[3]) : null,
      database: m[5] ? dec(m[5]) : "",
      params: params.filter(([k]) => k !== "sslmode" && k !== "ssl-mode"),
      sslMode,
    },
  };
}

const enc = (s: string) => encodeURIComponent(s);

export function buildUri(f: {
  engine: Engine;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  sslMode: SslMode;
  params: [string, string][];
}): string {
  if (!f.host) return "";
  const auth =
    f.user || f.password ? enc(f.user) + (f.password ? ":" + enc(f.password) : "") + "@" : "";
  const port = f.port && f.port !== DEFAULT_PORT[f.engine] ? `:${f.port}` : "";
  const db = f.database ? "/" + enc(f.database) : "";
  const q: [string, string][] = [];
  if (f.engine === "postgres" && f.sslMode !== "prefer") q.push(["sslmode", f.sslMode]);
  if (f.engine === "mysql" && f.sslMode !== "prefer") q.push(["ssl-mode", MYSQL_SSL[f.sslMode]]);
  for (const [k, v] of f.params) if (k !== "sslmode" && k !== "ssl-mode") q.push([k, v]);
  const qs = q.length ? "?" + q.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&") : "";
  const scheme = f.engine === "postgres" ? "postgresql" : f.engine === "mysql" ? "mysql" : f.sslMode === "disable" ? "redis" : "rediss";
  return `${scheme}://${auth}${f.host}${port}${db}${qs}`;
}

const MYSQL_SSL: Record<SslMode, string> = {
  disable: "DISABLED",
  prefer: "PREFERRED",
  require: "REQUIRED",
  "verify-full": "VERIFY_IDENTITY",
};

export const SSL_MODES: SslMode[] = ["disable", "prefer", "require", "verify-full"];
export function sslFromParams(params: [string, string][]): SslMode | null {
  // MySQL 的 ssl-mode：DISABLED / PREFERRED / REQUIRED / VERIFY_CA / VERIFY_IDENTITY
  const my = params.find(([k]) => k === "ssl-mode")?.[1]?.toUpperCase();
  if (my) {
    if (my === "DISABLED") return "disable";
    if (my === "PREFERRED") return "prefer";
    if (my === "REQUIRED") return "require";
    if (my.startsWith("VERIFY")) return "verify-full";
  }
  const v = params.find(([k]) => k === "sslmode")?.[1];
  if (!v) return null;
  if (v === "verify-ca") return "verify-full";
  if (v === "allow") return "prefer";
  return (SSL_MODES as string[]).includes(v) ? (v as SslMode) : null;
}
