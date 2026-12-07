import { useEffect } from "react";
import { useT } from "@/i18n";
import { errorText } from "@/lib/errors";
import { formatCount } from "@/lib/format";
import type { TableInfo } from "@/lib/types";
import { ICON } from "@/lib/icons";
import { cn } from "@/lib/utils";
import { actions, getState, metaKey, useStore, type ConnState, type StoreState } from "@/store";

const OPEN = "M6 9l6 6 6-6";
const SHUT = "M9 6l6 6-6 6";

export interface TableMenuTarget {
  connId: string;
  db: string | null;
  schema: string;
  /** null：在库 / schema 上右键（只能新建表） */
  table: string | null;
  /** 视图不能改结构 */
  view: boolean;
  x: number;
  y: number;
}

const indent = (depth: number) => 6 + depth * 14;

// ---------------- 筛选：连接、库、schema、表都能搜 ----------------

/** q 已经是小写、去掉首尾空格的筛选词 */
const hit = (name: string, q: string) => name.toLowerCase().includes(q);
type Meta = Pick<StoreState, "databases" | "schemas" | "tables" | "mongoDbs" | "mongoColls">;

function tablesHit(s: Pick<Meta, "tables">, connId: string, db: string | null, schema: string, q: string) {
  const t = s.tables[metaKey(connId, db, schema)];
  return t?.status === "ok" && t.data.some((x) => hit(x.name, q));
}
const schemaHit = (s: Pick<Meta, "tables">, connId: string, db: string | null, schema: string, q: string) =>
  hit(schema, q) || tablesHit(s, connId, db, schema, q);
function dbHit(s: Pick<Meta, "schemas" | "tables">, connId: string, db: string | null, q: string) {
  const sc = s.schemas[metaKey(connId, db)];
  return sc?.status === "ok" && sc.data.some((x) => schemaHit(s, connId, db, x.name, q));
}

function collsHit(s: Pick<Meta, "mongoColls">, connId: string, db: string, q: string) {
  const c = s.mongoColls[metaKey(connId, db)];
  return c?.status === "ok" && c.data.some((x) => hit(x.name, q));
}

/** 连接下已经加载过的库、schema、表（MongoDB 的集合）里有没有匹配筛选词的 */
export function treeHit(s: Meta, conn: ConnState, q: string): boolean {
  if (conn.engine === "mysql") return dbHit(s, conn.id, null, q);
  if (conn.engine === "mongo") {
    const dbs = s.mongoDbs[metaKey(conn.id)];
    return dbs?.status === "ok" && dbs.data.some((d) => hit(d.name, q) || collsHit(s, conn.id, d.name, q));
  }
  if (conn.engine !== "postgres") return false;
  const dbs = s.databases[metaKey(conn.id)];
  if (dbs?.status !== "ok") return dbHit(s, conn.id, null, q);
  const { current, databases } = dbs.data;
  return databases.some((name) => hit(name, q) || dbHit(s, conn.id, name === current ? null : name, q));
}

const PREFETCH_SCHEMAS = 40;

/** 筛选时把已连接的连接里当前库的表都取一遍，没展开过的表也能搜到 */
export async function prefetchForFilter() {
  for (const c of getState().conns) {
    if (c.status !== "on") continue;
    if (c.engine === "mongo") {
      void (async () => {
        await actions.loadMongoDbs(c.id);
        const dbs = getState().mongoDbs[metaKey(c.id)];
        if (dbs?.status !== "ok") return;
        for (const d of dbs.data.filter((d) => !MONGO_SYSTEM.includes(d.name)).slice(0, PREFETCH_SCHEMAS)) void actions.loadMongoColls(c.id, d.name);
      })();
      continue;
    }
    if (c.engine !== "mysql" && c.engine !== "postgres") continue;
    void (async () => {
      await actions.loadSchemas(c.id, null);
      const sc = getState().schemas[metaKey(c.id, null)];
      if (sc?.status !== "ok") return;
      for (const x of sc.data.filter((x) => c.engine !== "mysql" || !MYSQL_SYSTEM.includes(x.name)).slice(0, PREFETCH_SCHEMAS))
        void actions.loadTables(c.id, null, x.name);
    })();
  }
}

/** 名字里匹配的部分高亮 */
export function Label({ text, q, className }: { text: string; q?: string; className?: string }) {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) return <span className={className}>{text}</span>;
  return (
    <span className={className}>
      {text.slice(0, i)}
      <mark className="rounded-[3px] bg-ac-soft text-tx">{text.slice(i, i + q!.length)}</mark>
      {text.slice(i + q!.length)}
    </span>
  );
}

function Row({
  depth,
  open,
  icon,
  label,
  q,
  meta,
  mono,
  muted,
  active,
  title,
  onClick,
  onContextMenu,
}: {
  depth: number;
  open?: boolean;
  icon?: string;
  label: string;
  /** 筛选词，匹配的部分高亮 */
  q?: string;
  meta?: string;
  mono?: boolean;
  muted?: boolean;
  active?: boolean;
  title?: string;
  onClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      onContextMenu={onContextMenu}
      style={{ paddingLeft: indent(depth) }}
      className={cn(
        "flex min-h-7 w-full shrink-0 items-center gap-2 rounded-[7px] py-[5px] pr-2 text-left hover:bg-sel/60",
        active && "bg-sel hover:bg-sel",
        muted ? "text-mu" : "text-tx",
      )}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="2" aria-hidden className="shrink-0" style={{ opacity: open === undefined ? 0 : 1 }}>
        <path d={open ? OPEN : SHUT} />
      </svg>
      {icon && (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
          <path d={icon} />
        </svg>
      )}
      <Label text={label} q={q} className={cn("truncate", mono && "font-mono text-[12.5px]")} />
      {meta && <span className="ml-auto shrink-0 text-[11px] whitespace-nowrap text-mu">{meta}</span>}
    </button>
  );
}

function Status({ depth, state, retry }: { depth: number; state: { status: string; error?: unknown } | undefined; retry: () => void }) {
  const t = useT();
  if (!state || state.status === "loading") return <Row depth={depth} label={t("tree.loading")} muted />;
  if (state.status === "error")
    return (
      <Row
        depth={depth}
        label={t("tree.failed")}
        muted
        title={errorText((state as { error: Parameters<typeof errorText>[0] }).error, t)}
        onClick={retry}
      />
    );
  return null;
}

type TreeProps = { conn: ConnState; onTableMenu: (m: TableMenuTarget) => void; q?: string };

/**
 * 连接下的对象树：PostgreSQL 为 数据库 → schema → 表；MySQL 没有 schema，直接 库 → 表。
 * q：筛选词。只显示名字匹配的库 / schema / 表和它们的上级，并全部展开；名字匹配的库 / schema 下面照常显示全部
 */
export function ConnTree({ conn, onTableMenu, q = "" }: TreeProps) {
  if (conn.engine === "mysql") return <MysqlTree conn={conn} onTableMenu={onTableMenu} q={q} />;
  if (conn.engine === "mongo") return <MongoTree conn={conn} q={q} />;
  if (conn.engine !== "postgres") return null;
  return <PgTree conn={conn} onTableMenu={onTableMenu} q={q} />;
}

/**
 * 筛选时一个 schema 怎么显示：null 不显示；"" 照常显示全部；否则展开并只显示匹配的表。
 * 下面有匹配的表时优先展开它们，只是名字匹配时照常显示
 */
function schemaQuery(s: Pick<Meta, "tables">, connId: string, db: string | null, schema: string, q: string): string | null {
  if (!q) return "";
  if (tablesHit(s, connId, db, schema, q)) return q;
  return hit(schema, q) ? "" : null;
}

const MYSQL_SYSTEM = ["information_schema", "mysql", "performance_schema", "sys"];
const MONGO_SYSTEM = ["admin", "config", "local"];

/** MongoDB：库 → 集合。用户库在前，admin / config / local 在后 */
function MongoTree({ conn, q = "" }: { conn: ConnState; q?: string }) {
  const dbs = useStore((s) => s.mongoDbs[metaKey(conn.id)]);
  const colls = useStore((s) => s.mongoColls);
  useEffect(() => {
    if (conn.status === "on") void actions.loadMongoDbs(conn.id);
  }, [conn.id, conn.status]);
  if (conn.status !== "on") return null;
  if (dbs?.status !== "ok") return <Status depth={2} state={dbs} retry={() => void actions.loadMongoDbs(conn.id, true)} />;
  const user = dbs.data.filter((d) => !MONGO_SYSTEM.includes(d.name));
  const list = [...user, ...dbs.data.filter((d) => MONGO_SYSTEM.includes(d.name))];
  return (
    <>
      {list.map((d) => {
        const dq = !q ? "" : collsHit({ mongoColls: colls }, conn.id, d.name, q) ? q : hit(d.name, q) ? "" : null;
        if (dq === null) return null;
        // 默认展开：连接配置里的默认库；没配置时只有一个用户库就展开它
        const only = d.name === conn.database.trim() || (!conn.database.trim() && user.length === 1 && user[0].name === d.name);
        return <MongoDbNode key={d.name} conn={conn} name={d.name} only={only} q={dq} mark={q} />;
      })}
    </>
  );
}

function MongoDbNode({ conn, name, only, q, mark }: { conn: ConnState; name: string; only: boolean; q: string; mark: string }) {
  const t = useT();
  const key = metaKey(conn.id, name);
  const userOpen = useStore((s) => s.expanded[key] ?? only);
  const open = !!q || userOpen;
  const colls = useStore((s) => s.mongoColls[key]);
  const active = useStore((s) => {
    const tab = s.tabs.find((x) => x.id === s.activeTabId);
    return tab?.connId === conn.id && tab.mongo?.database === name ? tab.mongo.collection : null;
  });
  useEffect(() => {
    if (open) void actions.loadMongoColls(conn.id, name);
  }, [open, conn.id, name]);
  return (
    <>
      <Row
        depth={2}
        open={open}
        icon={ICON.db}
        label={name}
        q={mark}
        meta={colls?.status === "ok" ? t("tree.colls", { n: colls.data.length }) : undefined}
        onClick={() => !q && actions.toggle(key, only)}
      />
      {open &&
        (colls?.status === "ok" ? (
          colls.data.length === 0 ? (
            <Row depth={3} label={t("tree.noColls")} muted />
          ) : (
            colls.data
              .filter((c) => !q || hit(c.name, q))
              .map((c) => (
                <Row
                  key={c.name}
                  depth={3}
                  icon={c.kind === "view" ? ICON.view : ICON.collection}
                  label={c.name}
                  mono
                  q={mark}
                  meta={c.count === null ? undefined : formatCount(c.count)}
                  title={c.kind === "view" ? t("mongo.kind.view") : c.kind === "timeseries" ? t("mongo.kind.timeseries") : undefined}
                  active={active === c.name}
                  onClick={() => actions.openCollection(conn.id, name, c.name)}
                />
              ))
          )
        ) : (
          <Status depth={3} state={colls} retry={() => void actions.loadMongoColls(conn.id, name, true)} />
        ))}
    </>
  );
}

function MysqlTree({ conn, onTableMenu, q = "" }: TreeProps) {
  const schemas = useStore((s) => s.schemas[metaKey(conn.id, null)]);
  const tables = useStore((s) => s.tables);
  const missing = !schemas;
  useEffect(() => {
    if (conn.status === "on" && missing) void actions.loadSchemas(conn.id, null);
  }, [conn.id, conn.status, missing]);
  if (conn.status !== "on") return null;
  if (schemas?.status !== "ok") return <Status depth={2} state={schemas} retry={() => void actions.loadSchemas(conn.id, null, true)} />;
  const user = schemas.data.filter((x) => !MYSQL_SYSTEM.includes(x.name));
  return (
    <>
      {schemas.data.map((sc) => {
        const sq = schemaQuery({ tables }, conn.id, null, sc.name, q);
        if (sq === null) return null;
        return (
          <SchemaNode
            key={sc.name}
            conn={conn}
            db={null}
            schema={sc.name}
            count={sc.tables}
            depth={2}
            // 默认展开：连接配置里的库；没配置时只有一个用户库就展开它
            only={sc.name === conn.database || (!conn.database && user.length === 1 && user[0].name === sc.name)}
            icon={ICON.db}
            onTableMenu={onTableMenu}
            q={sq}
            mark={q}
          />
        );
      })}
    </>
  );
}

function PgTree({ conn, onTableMenu, q = "" }: TreeProps) {
  const dbs = useStore((s) => s.databases[metaKey(conn.id)]);
  const schemas = useStore((s) => s.schemas);
  const tables = useStore((s) => s.tables);
  useEffect(() => {
    if (conn.status === "on") void actions.loadDatabases(conn.id);
  }, [conn.id, conn.status]);
  if (conn.status !== "on") return null;
  if (dbs?.status !== "ok") return <Status depth={2} state={dbs} retry={() => void actions.loadDatabases(conn.id, true)} />;
  const { current, databases } = dbs.data;
  return (
    <>
      {databases.map((name) => {
        const db = name === current ? null : name;
        // 库下面有匹配的 schema / 表：展开并只显示匹配的；只是库名匹配：照常显示
        const dq = !q ? "" : dbHit({ schemas, tables }, conn.id, db, q) ? q : hit(name, q) ? "" : null;
        if (dq === null) return null;
        return <DbNode key={name} conn={conn} name={name} db={db} onTableMenu={onTableMenu} q={dq} mark={q} />;
      })}
    </>
  );
}

function DbNode({
  conn,
  name,
  db,
  onTableMenu,
  q,
  mark,
}: {
  conn: ConnState;
  name: string;
  db: string | null;
  onTableMenu: (m: TableMenuTarget) => void;
  q: string;
  mark: string;
}) {
  const key = metaKey(conn.id, db);
  const userOpen = useStore((s) => s.expanded[key] ?? db === null);
  const open = !!q || userOpen;
  const schemas = useStore((s) => s.schemas[key]);
  const tables = useStore((s) => s.tables);
  useEffect(() => {
    if (open) void actions.loadSchemas(conn.id, db);
  }, [open, conn.id, db]);
  return (
    <>
      <Row depth={2} open={open} icon={ICON.db} label={name} q={mark} onClick={() => !q && actions.toggle(key, db === null)} />
      {open &&
        (schemas?.status === "ok" ? (
          schemas.data.map((sc) => {
            const sq = schemaQuery({ tables }, conn.id, db, sc.name, q);
            if (sq === null) return null;
            return (
              <SchemaNode
                key={sc.name}
                conn={conn}
                db={db}
                schema={sc.name}
                count={sc.tables}
                only={schemas.data.length === 1}
                onTableMenu={onTableMenu}
                q={sq}
                mark={mark}
              />
            );
          })
        ) : (
          <Status depth={3} state={schemas} retry={() => void actions.loadSchemas(conn.id, db, true)} />
        ))}
    </>
  );
}

function SchemaNode({
  conn,
  db,
  schema,
  count,
  only,
  depth = 3,
  icon = ICON.schema,
  onTableMenu,
  q = "",
  mark = "",
}: {
  conn: ConnState;
  db: string | null;
  schema: string;
  count: number;
  only: boolean;
  depth?: number;
  icon?: string;
  onTableMenu: (m: TableMenuTarget) => void;
  /** 非空：只显示名字匹配的表，并强制展开 */
  q?: string;
  /** 要高亮的筛选词 */
  mark?: string;
}) {
  const t = useT();
  const key = metaKey(conn.id, db, schema);
  const fallback = schema === "public" || only;
  const userOpen = useStore((s) => s.expanded[key] ?? fallback);
  const open = !!q || userOpen;
  const tables = useStore((s) => s.tables[key]);
  const active = useStore((s) => {
    const tab = s.tabs.find((x) => x.id === s.activeTabId);
    return tab?.connId === conn.id && tab.table && tab.table.database === db && tab.table.schema === schema ? tab.table.name : null;
  });
  useEffect(() => {
    if (open) void actions.loadTables(conn.id, db, schema);
  }, [open, conn.id, db, schema]);
  return (
    <>
      <Row
        depth={depth}
        open={open}
        icon={icon}
        label={schema}
        q={mark}
        meta={t("tree.tables", { n: count })}
        onClick={() => !q && actions.toggle(key, fallback)}
        onContextMenu={(e) => {
          e.preventDefault();
          onTableMenu({ connId: conn.id, db, schema, table: null, view: false, x: e.clientX, y: e.clientY });
        }}
      />
      {open &&
        (tables?.status === "ok" ? (
          tables.data.length === 0 ? (
            <Row depth={depth + 1} label={t("tree.empty")} muted />
          ) : (
            tables.data.filter((tb) => !q || hit(tb.name, q)).map((tb: TableInfo) => (
              <Row
                key={tb.name}
                depth={depth + 1}
                icon={tb.kind === "view" || tb.kind === "matview" ? ICON.view : ICON.table}
                label={tb.name}
                q={mark}
                mono
                meta={tb.rows === null ? undefined : formatCount(tb.rows)}
                title={tb.comment ?? undefined}
                active={active === tb.name}
                onClick={() => actions.openTableTab(conn.id, db, schema, tb.name)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onTableMenu({ connId: conn.id, db, schema, table: tb.name, view: tb.kind === "view" || tb.kind === "matview", x: e.clientX, y: e.clientY });
                }}
              />
            ))
          )
        ) : (
          <Status depth={depth + 1} state={tables} retry={() => void actions.loadTables(conn.id, db, schema, true)} />
        ))}
    </>
  );
}
