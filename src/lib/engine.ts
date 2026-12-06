import type { Engine } from "./types";

/** 连接类型徽标（新建连接、侧边栏共用），颜色与设计稿一致 */
export const ENGINE_BADGE: Record<Engine, { text: string; color: string }> = {
  postgres: { text: "PG", color: "var(--kw)" },
  mysql: { text: "My", color: "var(--warn)" },
  redis: { text: "R", color: "var(--prod)" },
};

/** 侧边栏连接行右侧的类型简称，与设计稿一致 */
export const ENGINE_SHORT: Record<Engine, string> = { postgres: "PG", mysql: "MySQL", redis: "Redis" };

export const ENGINE_NAME: Record<Engine, string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  redis: "Redis / Valkey",
};

/** “PostgreSQL 16.4”“MySQL 8.4.13”“Valkey 9.2.1”：Redis 的版本串里已经带了产品名 */
export function serverLabel(engine: Engine, version: string): string {
  if (!version) return ENGINE_NAME[engine];
  if (engine === "redis") return version;
  if (engine === "mysql") return /mariadb/i.test(version) ? `MariaDB ${version.replace(/-?MariaDB.*$/i, "")}` : `MySQL ${version}`;
  return `PostgreSQL ${version}`;
}

/** SQL 标识符引用：PostgreSQL 用双引号，MySQL 用反引号 */
export function quoteIdent(engine: Engine, s: string): string {
  return engine === "mysql" ? "`" + s.replace(/`/g, "``") + "`" : '"' + s.replace(/"/g, '""') + '"';
}
