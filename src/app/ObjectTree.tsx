import { useEffect } from "react";
import { useT } from "@/i18n";
import { errorText } from "@/lib/errors";
import { formatCount } from "@/lib/format";
import type { TableInfo } from "@/lib/types";
import { ICON } from "@/lib/icons";
import { cn } from "@/lib/utils";
import { actions, metaKey, useStore, type ConnState } from "@/store";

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

function Row({
  depth,
  open,
  icon,
  label,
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
      <span className={cn("truncate", mono && "font-mono text-[12.5px]")}>{label}</span>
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

/** 连接下的对象树：PostgreSQL 为 数据库 → schema → 表；MySQL 没有 schema，直接 库 → 表 */
export function ConnTree({ conn, onTableMenu }: { conn: ConnState; onTableMenu: (m: TableMenuTarget) => void }) {
  if (conn.engine === "mysql") return <MysqlTree conn={conn} onTableMenu={onTableMenu} />;
  if (conn.engine === "redis") return null;
  return <PgTree conn={conn} onTableMenu={onTableMenu} />;
}

const MYSQL_SYSTEM = ["information_schema", "mysql", "performance_schema", "sys"];

function MysqlTree({ conn, onTableMenu }: { conn: ConnState; onTableMenu: (m: TableMenuTarget) => void }) {
  const schemas = useStore((s) => s.schemas[metaKey(conn.id, null)]);
  const missing = !schemas;
  useEffect(() => {
    if (conn.status === "on" && missing) void actions.loadSchemas(conn.id, null);
  }, [conn.id, conn.status, missing]);
  if (conn.status !== "on") return null;
  if (schemas?.status !== "ok") return <Status depth={2} state={schemas} retry={() => void actions.loadSchemas(conn.id, null, true)} />;
  const user = schemas.data.filter((x) => !MYSQL_SYSTEM.includes(x.name));
  return (
    <>
      {schemas.data.map((sc) => (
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
        />
      ))}
    </>
  );
}

function PgTree({ conn, onTableMenu }: { conn: ConnState; onTableMenu: (m: TableMenuTarget) => void }) {
  const dbs = useStore((s) => s.databases[metaKey(conn.id)]);
  useEffect(() => {
    if (conn.status === "on") void actions.loadDatabases(conn.id);
  }, [conn.id, conn.status]);
  if (conn.status !== "on") return null;
  if (dbs?.status !== "ok") return <Status depth={2} state={dbs} retry={() => void actions.loadDatabases(conn.id, true)} />;
  const { current, databases } = dbs.data;
  return (
    <>
      {databases.map((name) => (
        <DbNode key={name} conn={conn} name={name} db={name === current ? null : name} onTableMenu={onTableMenu} />
      ))}
    </>
  );
}

function DbNode({ conn, name, db, onTableMenu }: { conn: ConnState; name: string; db: string | null; onTableMenu: (m: TableMenuTarget) => void }) {
  const key = metaKey(conn.id, db);
  const open = useStore((s) => s.expanded[key] ?? db === null);
  const schemas = useStore((s) => s.schemas[key]);
  useEffect(() => {
    if (open) void actions.loadSchemas(conn.id, db);
  }, [open, conn.id, db]);
  return (
    <>
      <Row depth={2} open={open} icon={ICON.db} label={name} onClick={() => actions.toggle(key, db === null)} />
      {open &&
        (schemas?.status === "ok" ? (
          schemas.data.map((sc) => (
            <SchemaNode
              key={sc.name}
              conn={conn}
              db={db}
              schema={sc.name}
              count={sc.tables}
              only={schemas.data.length === 1}
              onTableMenu={onTableMenu}
            />
          ))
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
}: {
  conn: ConnState;
  db: string | null;
  schema: string;
  count: number;
  only: boolean;
  depth?: number;
  icon?: string;
  onTableMenu: (m: TableMenuTarget) => void;
}) {
  const t = useT();
  const key = metaKey(conn.id, db, schema);
  const fallback = schema === "public" || only;
  const open = useStore((s) => s.expanded[key] ?? fallback);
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
        meta={t("tree.tables", { n: count })}
        onClick={() => actions.toggle(key, fallback)}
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
            tables.data.map((tb: TableInfo) => (
              <Row
                key={tb.name}
                depth={depth + 1}
                icon={tb.kind === "view" || tb.kind === "matview" ? ICON.view : ICON.table}
                label={tb.name}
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
