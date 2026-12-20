import { useEffect, useState } from "react";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { api } from "@/lib/api";
import type { ConnState, Tab } from "@/store";
import type { SqlCompletion } from "./SqlEditor";

type Table = { schema: string; name: string; columns: string[] };

/** 每个连接 + 库的表和列，取一次用一阵（切换标签不重取）；一分钟后再用到时重新取，表结构改了也能跟上 */
const cache = new Map<string, { at: number; data: Promise<Table[]> }>();
const TTL = 60_000;

function load(connId: string, database: string | null): Promise<Table[]> {
  const key = `${connId}\u0000${database ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const now = Date.now();
  // 过期的顺手删掉：删掉的连接、不再用的库不会一直留着
  for (const [k, v] of cache) if (now - v.at >= TTL) cache.delete(k);
  const data = api.completionSchema(connId, database).catch(() => [] as Table[]);
  cache.set(key, { at: now, data });
  return data;
}

/**
 * 同一份表结构（同一次读取）按方言和默认 schema 只建一个补全对象，开着的标签共用。
 * 编辑器按对象缓存语言扩展，大库的补全树就只有一份，而不是每个标签一份
 */
const built = new WeakMap<Table[], Map<string, SqlCompletion>>();
function completionFor(tables: Table[], dialect: SqlCompletion["dialect"], defaultSchema: string | undefined): SqlCompletion {
  let byKey = built.get(tables);
  if (!byKey) built.set(tables, (byKey = new Map()));
  const k = `${dialect}\u0000${defaultSchema ?? ""}`;
  let c = byKey.get(k);
  if (!c) {
    const schema: Record<string, Record<string, string[]>> = {};
    for (const tb of tables) (schema[tb.schema] ??= {})[tb.name] = tb.columns;
    c = { dialect, schema: schema as SQLNamespace, defaultSchema };
    byKey.set(k, c);
  }
  return c;
}
const BARE: Record<SqlCompletion["dialect"], SqlCompletion> = { postgres: { dialect: "postgres" }, mysql: { dialect: "mysql" } };

/** 查询标签的补全数据：方言跟着连接，表和列跟着选的库，不写 schema 时默认补当前 schema 的表 */
export function useCompletion(tab: Tab, conn: ConnState | undefined): SqlCompletion | undefined {
  const engine = conn?.engine;
  const on = conn?.status === "on";
  const database = tab.database ?? null;
  const [value, setValue] = useState<SqlCompletion | undefined>(undefined);
  useEffect(() => {
    if (engine !== "postgres" && engine !== "mysql") return setValue(undefined);
    const dialect = engine;
    setValue(BARE[dialect]);
    if (!on || !conn) return;
    let live = true;
    void load(conn.id, database).then((tables) => {
      if (!live) return;
      const defaultSchema = dialect === "postgres" ? (tab.schema ?? "public") : (database ?? conn.database) || undefined;
      setValue(completionFor(tables, dialect, defaultSchema));
    });
    return () => {
      live = false;
    };
    // conn 对象每次状态变化都会换，只看 id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, on, conn?.id, database, tab.schema]);
  return value;
}
