import { useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { Cell, Column, ColumnDef, EditValue, TableEdit, TableStructure } from "@/lib/types";
import { DEFAULT_VALUE } from "@/grid/CanvasGrid";
import { getState, onTabClosed } from "@/store";

/**
 * 表数据页还没提交的修改，按标签保存（切换标签不丢）。
 * 行号是当前这一页结果里的下标，所以有修改时不允许翻页、排序、筛选和刷新。
 */
export interface Pending {
  resultId: string;
  /** 已有行：行 → 列 → 新值 */
  cells: Record<number, Record<number, Cell>>;
  deleted: Record<number, true>;
  added: Cell[][];
  /** 每次改动加一，表格据此重画 */
  rev: number;
}

const store = new Map<string, Pending>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const empty = (resultId: string): Pending => ({ resultId, cells: {}, deleted: {}, added: [], rev: 0 });

/** 结果换了（提交后刷新、翻页）以前的修改就作废 */
export function getPending(tabId: string, resultId: string): Pending {
  const p = store.get(tabId);
  return p && p.resultId === resultId ? p : empty(resultId);
}

export function usePending(tabId: string, resultId: string): Pending {
  const p = useSyncExternalStore(subscribe, () => store.get(tabId));
  return p && p.resultId === resultId ? p : emptyFor(resultId);
}
/** 没有修改时返回同一个空对象，避免每次渲染都是新引用 */
let emptyOne = empty("");
function emptyFor(resultId: string) {
  if (emptyOne.resultId !== resultId) emptyOne = empty(resultId);
  return emptyOne;
}

export function updatePending(tabId: string, resultId: string, fn: (p: Pending) => Omit<Pending, "rev" | "resultId">) {
  // 粘贴要先等取数据，期间标签可能已经关了：别把清掉的修改又加回去
  if (!getState().tabs.some((t) => t.id === tabId)) return;
  const cur = getPending(tabId, resultId);
  store.set(tabId, { ...fn(cur), resultId, rev: cur.rev + 1 });
  emit();
}

export function clearPending(tabId: string) {
  if (store.delete(tabId)) emit();
}
onTabClosed(clearPending);

export function counts(p: Pending) {
  let cells = 0;
  for (const [row, cols] of Object.entries(p.cells)) if (!p.deleted[Number(row)]) cells += Object.keys(cols).length;
  return { cells, added: p.added.length, deleted: Object.keys(p.deleted).length };
}

export function isDirty(p: Pending) {
  const c = counts(p);
  return c.cells + c.added + c.deleted > 0;
}

/** 标签栏给有未提交修改的表标签加个点 */
export function useDirtyTabs(): string {
  return useSyncExternalStore(subscribe, () =>
    [...store.entries()]
      .filter(([, p]) => isDirty(p))
      .map(([id]) => id)
      .join(","),
  );
}

/** 定位行的列：主键；没有主键时用第一个所有列都非空的唯一索引 */
export function rowKey(st: TableStructure): string[] {
  const pk = st.columns.filter((c) => c.pk).map((c) => c.name);
  if (pk.length) return pk;
  const notNull = new Set(st.columns.filter((c) => c.notNull).map((c) => c.name));
  for (const ix of st.indexes) {
    if (ix.kind !== "unique") continue;
    const cols = ix.columns.split(",").map((s) => s.trim());
    if (cols.length && cols.every((c) => notNull.has(c))) return cols;
  }
  return [];
}

/** 新增行各列的初始值：有默认值（含自增）用 DEFAULT，可空用 NULL，否则留空待填 */
export function newRowValues(columns: Column[], defs: ColumnDef[]): Cell[] {
  return columns.map((c) => {
    const d = defs.find((x) => x.name === c.name);
    if (!d) return DEFAULT_VALUE;
    if (d.default !== null || /auto_increment|identity|serial/i.test(`${d.default ?? ""} ${d.typeName}`)) return DEFAULT_VALUE;
    return d.notNull ? "" : null;
  });
}

const toValue = (v: Cell): EditValue => (v === null ? { kind: "null" } : v === DEFAULT_VALUE ? { kind: "default" } : { kind: "text", value: v });

/** 把待提交的修改整理成后端要的结构；更新和删除需要原行的键值，从结果里取 */
export async function buildEdit(p: Pending, columns: Column[], st: TableStructure, key: string[]): Promise<TableEdit> {
  const keyIdx = key.map((k) => columns.findIndex((c) => c.name === k));
  const keyOf = async (row: number) => {
    const orig = await api.fetchRow(p.resultId, row);
    return keyIdx.map((i) => orig[i] ?? null);
  };
  const updates = [];
  for (const [row, cols] of Object.entries(p.cells)) {
    const r = Number(row);
    if (p.deleted[r]) continue;
    updates.push({
      key: await keyOf(r),
      set: Object.entries(cols).map(([c, v]) => ({ column: columns[Number(c)].name, value: toValue(v) })),
    });
  }
  const deletes = [];
  for (const row of Object.keys(p.deleted)) deletes.push(await keyOf(Number(row)));
  return {
    schema: st.schema,
    table: st.name,
    key,
    numeric: columns.filter((c) => c.kind === "number").map((c) => c.name),
    updates,
    inserts: p.added.map((r) => r.map((v, i) => ({ column: columns[i].name, value: toValue(v) }))),
    deletes,
  };
}

export type EditInfo =
  | { editable: true; key: string[]; unique: boolean }
  | { editable: false; reason: "readOnly" | "view" | "noKey" | "loading" };

/** 能否编辑：可写连接上、有主键（或非空唯一键）的普通表 */
export function editInfo(readOnly: boolean, st: TableStructure | null): EditInfo {
  if (readOnly) return { editable: false, reason: "readOnly" };
  if (!st) return { editable: false, reason: "loading" };
  if (st.kind !== "table" && st.kind !== "partitioned") return { editable: false, reason: "view" };
  const key = rowKey(st);
  if (!key.length) return { editable: false, reason: "noKey" };
  return { editable: true, key, unique: !st.columns.some((c) => c.pk) };
}
