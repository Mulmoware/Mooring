import { useEffect, useState } from "react";
import { onTabClosed } from "@/store";

/**
 * MongoDB 标签里各子页的状态（查询条件、结果、聚合管道）。
 * 切换标签时面板会卸载，状态放在这里，切回来还在；关标签时清掉。
 */
const mem = new Map<string, unknown>();

const key = (tabId: string, scope: string) => `${tabId}\u001f${scope}`;

export function useTabState<T>(tabId: string, scope: string, init: () => T): [T, (v: T | ((p: T) => T)) => void] {
  const k = key(tabId, scope);
  const [v, setV] = useState<T>(() => (mem.has(k) ? (mem.get(k) as T) : init()));
  useEffect(() => {
    mem.set(k, v);
  }, [k, v]);
  return [v, setV];
}

export function setTabState<T>(tabId: string, scope: string, v: T) {
  mem.set(key(tabId, scope), v);
}

onTabClosed((tabId) => {
  for (const k of [...mem.keys()]) if (k.startsWith(`${tabId}\u001f`)) mem.delete(k);
});

// ---------------- 文档查询 ----------------

export interface DocQuery {
  filter: string;
  projection: string;
  sort: string;
  limit: string;
}

export const DEFAULT_LIMIT = 20;
export const emptyQuery = (): DocQuery => ({ filter: "", projection: "", sort: "", limit: String(DEFAULT_LIMIT) });

/** 查询条件的作用域：同一个标签换了集合，条件不沿用 */
export const docsScope = (db: string, coll: string) => `docs\u001f${db}\u001f${coll}`;

export const PREFILL_EVENT = "mooring:mongo-prefill";

/** 从查询历史打开：先把条件放好，面板挂载时直接用；已经开着的面板收到事件后换上条件再查 */
export function prefillMongoQuery(tabId: string, db: string, coll: string, q: DocQuery) {
  setTabState(tabId, `${docsScope(db, coll)}\u001fquery`, q);
  setTabState(tabId, `${docsScope(db, coll)}\u001fautorun`, true);
  window.dispatchEvent(new CustomEvent(PREFILL_EVENT, { detail: { tabId, scope: docsScope(db, coll), q } }));
}

// ---------------- 聚合管道 ----------------

export interface Stage {
  /** 每一步的稳定 id，用作 React key */
  id: number;
  op: string;
  /** 这一步的参数，mongosh 写法 */
  body: string;
  enabled: boolean;
}

let stageSeq = 0;
export const newStage = (op: string, body: string): Stage => ({ id: ++stageSeq, op, body, enabled: true });

/** 管道按集合记在本机，下次打开同一个集合还在 */
const pipelineKey = (connId: string, db: string, coll: string) => `mooring.mongo.pipeline.${connId}.${db}.${coll}`;

export function loadPipeline(connId: string, db: string, coll: string): Stage[] | null {
  try {
    const raw = localStorage.getItem(pipelineKey(connId, db, coll));
    if (!raw) return null;
    const list = JSON.parse(raw) as { op: string; body: string; enabled: boolean }[];
    return Array.isArray(list) ? list.map((s) => ({ ...newStage(String(s.op), String(s.body)), enabled: s.enabled !== false })) : null;
  } catch {
    return null;
  }
}

export function savePipeline(connId: string, db: string, coll: string, stages: Stage[]) {
  const data = JSON.stringify(stages.map(({ op, body, enabled }) => ({ op, body, enabled })));
  try {
    // 太大的管道不存，免得占满 localStorage
    if (data.length < 64_000) localStorage.setItem(pipelineKey(connId, db, coll), data);
  } catch {
    // 存不下就算了
  }
}
