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
  const data = api.completionSchema(connId, database).catch(() => [] as Table[]);
  cache.set(key, { at: Date.now(), data });
  return data;
}

/** 查询标签的补全数据：方言跟着连接，表和列跟着选的库，不写 schema 时默认补当前 schema 的表 */
export function useCompletion(tab: Tab, conn: ConnState | undefined): SqlCompletion | undefined {
  const engine = conn?.engine;
  const on = conn?.status === "on";
  const database = tab.database ?? null;
  const [value, setValue] = useState<SqlCompletion | undefined>(undefined);
  useEffect(() => {
    if (engine !== "postgres" && engine !== "mysql") return setValue(undefined);
    const dialect = engine;
    setValue({ dialect });
    if (!on || !conn) return;
    let live = true;
    void load(conn.id, database).then((tables) => {
      if (!live) return;
      const schema: Record<string, Record<string, string[]>> = {};
      for (const tb of tables) (schema[tb.schema] ??= {})[tb.name] = tb.columns;
      const defaultSchema = dialect === "postgres" ? (tab.schema ?? "public") : (database ?? conn.database) || undefined;
      setValue({ dialect, schema: schema as SQLNamespace, defaultSchema });
    });
    return () => {
      live = false;
    };
    // conn 对象每次状态变化都会换，只看 id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, on, conn?.id, database, tab.schema]);
  return value;
}
