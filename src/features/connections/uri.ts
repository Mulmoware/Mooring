// 连接 URI 的解析与生成，规则与设计稿“新建连接 · URI”一致。错误以语言包键返回。
// 协议决定数据库类型：postgresql:// → PostgreSQL，mysql:// → MySQL，redis:// rediss:// → Redis / Valkey，
// mongodb:// mongodb+srv:// → MongoDB。
import type { MessageKey, Params } from "@/i18n";
import type { Engine, SslMode } from "@/lib/types";

export const SCHEMES: Record<Engine, string[]> = {
  postgres: ["postgresql", "postgres"],
  mysql: ["mysql", "mariadb"],
  redis: ["redis", "rediss", "valkey", "valkeys"],
  mongo: ["mongodb", "mongodb+srv"],
};
export const DEFAULT_PORT: Record<Engine, number> = { postgres: 5432, mysql: 3306, redis: 6379, mongo: 27017 };
const UNSUPPORTED: Record<string, string> = {};
export const URI_EXAMPLE: Record<Engine, string> = {
  postgres: "postgresql://readonly_ops:p%40ss@10.0.3.12:5432/payment_db?sslmode=verify-full",
  mysql: "mysql://readonly_ops:secret@10.0.3.20:3306/app?ssl-mode=REQUIRED",
  redis: "rediss://default:secret@cache.example.com:6380/0",
  mongo: "mongodb+srv://kp_reader:secret@kp-cluster.example.mongodb.net/kp?authSource=admin&readPreference=secondaryPreferred&retryWrites=true",
};

export const PARAM_NOTE: Record<string, MessageKey> = {
  sslmode: "uri.param.sslmode",
  "ssl-mode": "uri.param.sslmode",
  application_name: "uri.param.application_name",
  connect_timeout: "uri.param.connect_timeout",
  authSource: "uri.param.authSource",
  readPreference: "uri.param.readPreference",
  retryWrites: "uri.param.retryWrites",
  replicaSet: "uri.param.replicaSet",
  connectTimeoutMS: "uri.param.connect_timeout",
  directConnection: "uri.param.directConnection",
};

/** MongoDB 里表示加密方式的参数：由“加密模式”统一管理，不放进其他参数 */
const MONGO_TLS = ["tls", "ssl", "tlsAllowInvalidCertificates", "tlsInsecure", "tlsAllowInvalidHostnames"];

/** MongoDB 的加密方式：SRV 默认加密并校验证书；标准地址默认不加密 */
function mongoSsl(srv: boolean, params: [string, string][]): SslMode {
  const get = (k: string) => params.find(([x]) => x.toLowerCase() === k.toLowerCase())?.[1]?.toLowerCase();
  const on = get("tls") ?? get("ssl");
  if (on === "false") return "disable";
  if (!srv && on !== "true") return "disable";
  return get("tlsAllowInvalidCertificates") === "true" || get("tlsInsecure") === "true" ? "require" : "verify-full";
}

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
  /// MongoDB 的 SRV 地址（mongodb+srv://）
  srv: boolean;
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
  // MongoDB 副本集可以写多个节点：h1:27017,h2:27017，整串放进主机
  if (hosts.length > 1 && engine !== "mongo") return { ok: false, error: "uri.multiHost" };
  const hp = /^(.*?)(?::(\d+))?$/.exec(hosts[0])!;
  const params = (m[6] ?? "")
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const [k, v = ""] = kv.split("=");
      return [dec(k), dec(v)] as [string, string];
    });
  if (engine === "mongo") {
    const srv = scheme === "mongodb+srv";
    const multi = hosts.length > 1;
    return {
      ok: true,
      value: {
        engine,
        scheme,
        host: multi ? hosts.map(dec).join(",") : dec(hp[1]),
        port: multi || srv || !hp[2] ? null : Number(hp[2]),
        user: m[2] ? dec(m[2]) : "",
        password: m[3] !== undefined ? dec(m[3]) : null,
        database: m[5] ? dec(m[5]) : "",
        params: params.filter(([k]) => !MONGO_TLS.includes(k)),
        sslMode: mongoSsl(srv, params),
        srv,
      },
    };
  }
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
      srv: false,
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
  srv?: boolean;
}): string {
  if (!f.host) return "";
  if (f.engine === "mongo") return buildMongoUri(f);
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

function buildMongoUri(f: Parameters<typeof buildUri>[0]): string {
  const auth = f.user || f.password ? enc(f.user) + (f.password ? ":" + enc(f.password) : "") + "@" : "";
  const srv = !!f.srv;
  // 多个节点时每个节点自己带端口；单个节点端口不是默认值才写
  const hosts = srv || f.host.includes(",") ? f.host : f.host + (f.port && f.port !== DEFAULT_PORT.mongo ? `:${f.port}` : "");
  const q: [string, string][] = [];
  if (f.sslMode === "disable" && srv) q.push(["tls", "false"]);
  if (f.sslMode === "require") q.push(["tls", "true"], ["tlsAllowInvalidCertificates", "true"]);
  if (f.sslMode === "verify-full" && !srv) q.push(["tls", "true"]);
  for (const [k, v] of f.params) if (!MONGO_TLS.includes(k)) q.push([k, v]);
  const qs = q.length ? "?" + q.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&") : "";
  const db = f.database ? enc(f.database) : "";
  return `${srv ? "mongodb+srv" : "mongodb"}://${auth}${hosts}${db || qs ? "/" + db : ""}${qs}`;
}

/** 读 / 写某个 URI 参数（MongoDB 的认证库、读偏好存在参数里） */
export const getParam = (params: [string, string][], key: string) => params.find(([k]) => k === key)?.[1] ?? "";
export function setParam(params: [string, string][], key: string, value: string): [string, string][] {
  const rest = params.filter(([k]) => k !== key);
  return value.trim() ? [...rest, [key, value.trim()]] : rest;
}
