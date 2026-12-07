import { useEffect, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { api } from "@/lib/api";
import { formatBytes, formatCount, formatInt } from "@/lib/format";
import { ICON } from "@/lib/icons";
import type { MongoStats } from "@/lib/types";
import { cn } from "@/lib/utils";
import { actions, metaKey, useStore, type ConnState, type MongoSub, type Tab } from "@/store";
import { AggView } from "./AggView";
import { DocsView } from "./DocsView";
import { IndexView } from "./IndexView";
import { SchemaView } from "./SchemaView";

const SUBS: MongoSub[] = ["docs", "agg", "idx", "schema"];

/** MongoDB 标签：选了集合时是 文档 / 聚合 / 索引 / 结构分析 四个子页；没选时列出库里的集合 */
export function MongoPane({ tab, conn }: { tab: Tab; conn: ConnState }) {
  const m = tab.mongo;
  if (!m || conn.status !== "on") return <Offline conn={conn} />;
  if (!m.database || !m.collection) return <CollectionPicker tab={tab} conn={conn} />;
  return <CollectionPane tab={tab} conn={conn} db={m.database} coll={m.collection} sub={m.sub} />;
}

function Offline({ conn }: { conn: ConnState }) {
  const t = useT();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-mu">
      {conn.status === "connecting" ? (
        <span>{t("mongo.connecting")}</span>
      ) : (
        <>
          <span>{conn.status === "error" ? t("mongo.connectFailed") : t("mongo.offline")}</span>
          <button type="button" onClick={() => void actions.connect(conn.id)} className="h-8 rounded-lg bg-ac px-4 font-semibold text-on-ac">
            {t("mongo.connect")}
          </button>
        </>
      )}
    </div>
  );
}

function CollectionPane({ tab, conn, db, coll, sub }: { tab: Tab; conn: ConnState; db: string; coll: string; sub: MongoSub }) {
  const t = useT();
  const locale = useLocale();
  const info = useStore((s) => {
    const l = s.mongoColls[metaKey(conn.id, db)];
    return l?.status === "ok" ? l.data.find((c) => c.name === coll) : undefined;
  });
  const [stats, setStats] = useState<MongoStats | null>(null);
  useEffect(() => {
    let live = true;
    setStats(null);
    void actions.loadMongoColls(conn.id, db);
    api
      .mongoStats(conn.id, db, coll)
      .then((s) => live && setStats(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [conn.id, db, coll]);

  const isView = info?.kind === "view";
  const editable = !conn.readOnly && !isView;
  const notEditable = conn.readOnly ? t("mongo.edit.readOnly") : t("mongo.edit.view");
  const count = stats?.count ?? info?.count ?? null;

  const parts: string[] = [];
  if (isView) parts.push(t("mongo.kind.view"));
  else if (info?.kind === "timeseries") parts.push(t("mongo.kind.timeseries"));
  if (count !== null) parts.push(t("mongo.stat.count", { n: formatInt(count, locale) }));
  if (stats?.avgObjSize) parts.push(t("mongo.stat.avg", { size: formatBytes(stats.avgObjSize) }));
  if (stats?.storageSize) parts.push(t("mongo.stat.storage", { size: formatBytes(stats.storageSize) }));
  if (stats?.nindexes !== null && stats?.nindexes !== undefined) parts.push(t("mongo.stat.indexes", { n: stats.nindexes }));

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-bd bg-surf px-[18px] pt-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <b className="min-w-0 truncate font-mono text-[15px] font-semibold select-text" title={`${db}.${coll}`}>
            {db}.{coll}
          </b>
          <span className="min-w-0 truncate text-mu">{parts.join(" · ")}</span>
        </div>
        <div role="tablist" aria-label={t("mongo.subs")} className="flex gap-1">
          {SUBS.map((id) => {
            const on = id === sub;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => actions.setMongoTab(tab.id, { sub: id })}
                className={cn("-mb-px h-[34px] border-b-2 px-3.5", on ? "border-ac font-semibold text-tx" : "border-transparent text-mu hover:text-tx")}
              >
                {t(`mongo.sub.${id}`)}
              </button>
            );
          })}
        </div>
      </div>
      <div role="tabpanel" className="relative flex min-h-0 flex-1 flex-col">
        {sub === "docs" ? (
          <DocsView key={`${db}.${coll}`} tabId={tab.id} conn={conn} db={db} coll={coll} editable={editable} notEditable={notEditable} />
        ) : sub === "agg" ? (
          <AggView key={`${db}.${coll}`} tabId={tab.id} conn={conn} db={db} coll={coll} total={count} />
        ) : sub === "idx" ? (
          <IndexView key={`${db}.${coll}`} tabId={tab.id} conn={conn} db={db} coll={coll} isView={isView} />
        ) : (
          <SchemaView key={`${db}.${coll}`} tabId={tab.id} conn={conn} db={db} coll={coll} />
        )}
      </div>
    </div>
  );
}

/** 没选集合：选库、再选集合 */
function CollectionPicker({ tab, conn }: { tab: Tab; conn: ConnState }) {
  const t = useT();
  const dbs = useStore((s) => s.mongoDbs[metaKey(conn.id)]);
  const dbList = dbs?.status === "ok" ? dbs.data : [];
  const db = tab.mongo?.database || dbList.find((d) => !["admin", "config", "local"].includes(d.name))?.name || dbList[0]?.name || "";
  const colls = useStore((s) => (db ? s.mongoColls[metaKey(conn.id, db)] : undefined));
  useEffect(() => {
    void actions.loadMongoDbs(conn.id);
  }, [conn.id]);
  useEffect(() => {
    if (db) void actions.loadMongoColls(conn.id, db);
  }, [conn.id, db]);

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-auto px-8 py-7">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
        <div className="flex items-center gap-3">
          <h2 className="m-0 text-[15px] font-semibold">{t("mongo.pick.title")}</h2>
          <div className="flex-1" />
          <label className="flex items-center gap-2 text-xs text-mu">
            {t("mongo.pick.db")}
            <select
              value={db}
              onChange={(e) => actions.setMongoTab(tab.id, { database: e.target.value })}
              className="h-8 max-w-[240px] rounded-lg border border-bd bg-surf px-2 font-mono text-[12.5px] text-tx"
            >
              {dbList.map((d) => (
                <option key={d.name} value={d.name}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {dbs?.status === "error" ? (
          <div className="text-prod">{t("mongo.pick.dbError")}</div>
        ) : colls?.status === "error" ? (
          <div className="text-prod">{t("mongo.pick.collError")}</div>
        ) : colls?.status === "ok" ? (
          colls.data.length === 0 ? (
            <div className="py-10 text-center text-mu">{t("tree.noColls")}</div>
          ) : (
            <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}>
              {colls.data.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  onClick={() => actions.openCollection(conn.id, db, c.name)}
                  className="flex items-center gap-2 rounded-[10px] border border-bd bg-surf px-3 py-2.5 text-left hover:border-ac"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--mu)" strokeWidth="1.8" aria-hidden className="shrink-0">
                    <path d={c.kind === "view" ? ICON.view : ICON.collection} />
                  </svg>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{c.name}</span>
                  <span className="text-[11px] text-mu">
                    {c.kind === "view" ? t("mongo.kind.view") : c.count === null ? "" : formatCount(c.count)}
                  </span>
                </button>
              ))}
            </div>
          )
        ) : (
          <div className="py-10 text-center text-mu">{t("mongo.querying")}</div>
        )}
      </div>
    </div>
  );
}
