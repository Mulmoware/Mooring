// README 截图用的演示数据：全部是编的（example.com 主机、虚构的人名和订单），不碰真实的连接、1Password 和数据库。

import type { AiOverview, AiPolicy, Column, ConnectionInfo, OpAccount, OpItemSummary, TableInfo } from "@/lib/types";

const base = {
  sslMode: "prefer" as const,
  connectTimeout: 10,
  queryTimeout: 0,
  maxRows: 100000,
  readOnly: false,
  params: [] as [string, string][],
  connected: false,
  serverVersion: null,
};

export const CONNECTIONS: ConnectionInfo[] = [
  { ...base, id: "c-shop", engine: "postgres", name: "shop-prod", group: "Shop", env: "prod", host: "shop-db.prod.example.com", port: 5432, user: "readonly", database: "shop", readOnly: true,
    op: { account: "acc-1", vault: "v-prod", item: "i-shop", title: "shop-prod", vaultName: "Production", linkedVault: true } },
  { ...base, id: "c-shop-stg", engine: "postgres", name: "shop-staging", group: "Shop", env: "pre", host: "shop-db.staging.example.com", port: 5432, user: "app", database: "shop" },
  { ...base, id: "c-billing", engine: "mysql", name: "billing", group: "Shop", env: "prod", host: "billing.prod.example.com", port: 3306, user: "readonly", database: "billing" },
  { ...base, id: "c-cache", engine: "redis", name: "sessions", group: "Shop", env: "dev", host: "cache.dev.example.com", port: 6379, user: "", database: "0" },
  { ...base, id: "c-events", engine: "mongo", name: "events", group: "Analytics", env: "test", host: "events.test.example.com", port: 27017, user: "analyst", database: "events" },
  { ...base, id: "c-warehouse", engine: "postgres", name: "warehouse", group: "Analytics", env: "dev", host: "localhost", port: 5432, user: "dev", database: "warehouse" },
];

export const GROUPS = ["Shop", "Analytics"];

export const TABLES: TableInfo[] = [
  { name: "customers", kind: "table", rows: 48210, comment: null },
  { name: "orders", kind: "table", rows: 312904, comment: null },
  { name: "order_items", kind: "table", rows: 902117, comment: null },
  { name: "payments", kind: "table", rows: 298311, comment: null },
  { name: "products", kind: "table", rows: 1840, comment: null },
  { name: "refunds", kind: "table", rows: 4120, comment: null },
  { name: "monthly_revenue", kind: "matview", rows: 36, comment: null },
];

export const QUERY = `-- 过去 30 天消费最多的客户
SELECT c.id, c.name, c.city,
       count(o.id)        AS orders,
       sum(o.total)       AS revenue,
       max(o.created_at)  AS last_order
FROM customers c
JOIN orders o ON o.customer_id = c.id
WHERE o.created_at >= now() - interval '30 days'
  AND o.status = 'paid'
GROUP BY c.id
ORDER BY revenue DESC
LIMIT 100;`;

export const QUERY_EN = QUERY.replace("-- 过去 30 天消费最多的客户", "-- Top customers by revenue in the last 30 days");

export const RESULT_COLUMNS: Column[] = [
  { name: "id", typeName: "int8", kind: "number" },
  { name: "name", typeName: "text", kind: "text" },
  { name: "city", typeName: "text", kind: "text" },
  { name: "orders", typeName: "int8", kind: "number" },
  { name: "revenue", typeName: "numeric", kind: "number" },
  { name: "last_order", typeName: "timestamptz", kind: "time" },
];

const FIRST = ["Ava", "Liam", "Mia", "Noah", "Zoe", "Ethan", "Iris", "Leo", "Nora", "Owen", "Ruby", "Theo", "Lena", "Max", "Ella", "Kai", "Luna", "Finn", "Ada", "Hugo"];
const LAST = ["Chen", "Novak", "Rossi", "Tanaka", "Silva", "Meyer", "Okafor", "Larsen", "Kim", "Dubois", "Haddad", "Ivanova", "Moreau", "Park", "Costa"];
const CITY = ["Singapore", "Berlin", "Lisbon", "Osaka", "Toronto", "Melbourne", "Austin", "Seoul", "Dublin", "Taipei", "Oslo", "Lyon"];

/** 演示结果：按收入从高到低 */
export const RESULT_ROWS: (string | null)[][] = Array.from({ length: 100 }, (_, i) => {
  const orders = Math.max(3, 41 - Math.floor(i * 0.37) - (i % 3));
  const revenue = (9840.5 - i * 71.35 - (i % 7) * 12.4).toFixed(2);
  const day = 9 - (i % 9);
  const hh = String((i * 7) % 24).padStart(2, "0");
  const mm = String((i * 13) % 60).padStart(2, "0");
  return [
    String(10234 + ((i * 7919) % 9000)),
    `${FIRST[i % FIRST.length]} ${LAST[(i * 3) % LAST.length]}`,
    CITY[(i * 5) % CITY.length],
    String(orders),
    revenue,
    `2026-12-0${day} ${hh}:${mm}:12+08`,
  ];
});

// ---- 1Password ----
export const OP_ACCOUNTS: OpAccount[] = [{ id: "acc-1", url: "example.1password.com", email: "team@example.com" }];

export const OP_ITEMS: OpItemSummary[] = [
  { id: "i-shop", title: "shop-prod", vault: "v-prod", vaultName: "Production", host: "shop-db.prod.example.com" },
  { id: "i-billing", title: "billing", vault: "v-prod", vaultName: "Production", host: "billing.prod.example.com" },
  { id: "i-search", title: "search-index", vault: "v-prod", vaultName: "Production", host: "search.prod.example.com" },
  { id: "i-sessions", title: "sessions", vault: "v-prod", vaultName: "Production", host: "cache.prod.example.com" },
  { id: "i-stg", title: "shop-staging", vault: "v-stg", vaultName: "Staging", host: "shop-db.staging.example.com" },
  { id: "i-events", title: "events", vault: "v-stg", vaultName: "Staging", host: "events.staging.example.com" },
  { id: "i-ledger", title: "ledger", vault: "v-stg", vaultName: "Staging", host: "ledger.staging.example.com" },
  { id: "i-legacy", title: "legacy-reports", vault: "v-stg", vaultName: "Staging", host: "10.0.12.40" },
];

export const OP_ENGINES: Record<string, ConnectionInfo["engine"]> = {
  "i-shop": "postgres",
  "i-billing": "mysql",
  "i-sessions": "redis",
  "i-stg": "postgres",
  "i-events": "mongo",
  "i-ledger": "mysql",
};

// ---- AI（MCP） ----
export const AI_OVERVIEW: AiOverview = {
  enabled: true,
  platform: "supported",
  recordHistory: true,
  command: "/Applications/Mooring.app/Contents/MacOS/mooring",
  args: ["--mcp"],
  connections: [
    { id: "c-shop", access: true, sensitive: 6, restrictedTables: 2, suggestions: 1 },
    { id: "c-shop-stg", access: false, sensitive: 0, restrictedTables: 0, suggestions: 0 },
    { id: "c-billing", access: false, sensitive: 0, restrictedTables: 0, suggestions: 0 },
    { id: "c-cache", access: false, sensitive: 0, restrictedTables: 0, suggestions: 0 },
    { id: "c-events", access: true, sensitive: 2, restrictedTables: 0, suggestions: 0 },
    { id: "c-warehouse", access: true, sensitive: 0, restrictedTables: 0, suggestions: 0 },
  ],
};

const t = (table: string) => ({ database: "shop", schema: "public", table });

export const AI_RULES: AiPolicy = {
  access: true,
  tables: [
    { ...t("payments"), level: "hidden" },
    { ...t("refunds"), level: "schema" },
  ],
  fields: [
    { ...t("customers"), column: "email", sensitive: true, source: "rule", kind: "email" },
    { ...t("customers"), column: "phone", sensitive: true, source: "rule", kind: "phone" },
    { ...t("customers"), column: "name", sensitive: true, source: "user", kind: "name" },
    { ...t("customers"), column: "password_hash", sensitive: true, source: "rule", kind: "secret" },
    { ...t("customers"), column: "birthday", sensitive: true, source: "rule", kind: "birthday" },
    { ...t("orders"), column: "shipping_address", sensitive: true, source: "ai", kind: "address" },
  ],
  suggestions: [{ ...t("orders"), column: "delivery_note", kind: "phone" }],
};
