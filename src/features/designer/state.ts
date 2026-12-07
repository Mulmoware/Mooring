/**
 * 表设计器每个标签的状态。放在组件外面：切到别的标签再回来，草稿还在。
 */
import { useSyncExternalStore } from "react";
import { api, toAppError } from "@/lib/api";
import type { AppError, Engine, TableDesign } from "@/lib/types";
import { actions, getState, type Loadable } from "@/store";
import { t as tr } from "@/i18n";
import { guardWrite } from "@/features/confirm/confirm";
import { alterDraft, createDraft, statements, type Ctx, type Draft } from "./ddl";

export type DdlTab = "diff" | "full" | "orig";

export type Failure =
  /** PG：整体回滚；MySQL 第一条就失败：什么都没变。草稿保留 */
  | { kind: "rolledBack" | "first"; n: number; error: AppError; sql: string }
  /** MySQL：前面几条已经生效，已重新读取结构，草稿重置 */
  | { kind: "partial"; n: number; done: number; error: AppError; sql: string }
  | { kind: "other"; error: AppError };

export interface DesignerState {
  connId: string;
  engine: Engine;
  database: string | null;
  schema: string;
  /** 修改表时的原表名；只用来新建表的标签为 null */
  origName: string | null;
  design: Loadable<TableDesign>;
  mode: "alter" | "create";
  alter: Draft | null;
  create: Draft | null;
  ddlTab: DdlTab;
  applying: boolean;
  failure: Failure | null;
  /** 执行成功的时刻（提示条显示一会儿） */
  doneAt: number;
}

const store = new Map<string, DesignerState>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

function patch(tabId: string, p: Partial<DesignerState> | ((s: DesignerState) => Partial<DesignerState>)) {
  const cur = store.get(tabId);
  if (!cur) return;
  store.set(tabId, { ...cur, ...(typeof p === "function" ? p(cur) : p) });
  emit();
}

export function useDesigner(tabId: string): DesignerState | undefined {
  return useSyncExternalStore(subscribe, () => store.get(tabId));
}

export function ctxOf(s: DesignerState, design: TableDesign): Ctx {
  return { engine: s.engine, schema: s.schema, design, origName: s.origName };
}

export function currentDraft(s: DesignerState): Draft | null {
  return s.mode === "alter" ? s.alter : s.create;
}

/** 修改表的草稿有没改完的变更（标签上显示圆点） */
function isDirty(s: DesignerState) {
  return s.design.status === "ok" && !!s.alter && statements(ctxOf(s, s.design.data), s.alter).length > 0;
}

export function useDesignerDirty(): string {
  return useSyncExternalStore(subscribe, () =>
    [...store.entries()]
      .filter(([, s]) => isDirty(s))
      .map(([id]) => id)
      .join(","),
  );
}

export function forgetDesigner(tabId: string) {
  if (store.delete(tabId)) emit();
}

async function fetchDesign(tabId: string, keepCreate: boolean) {
  const s = store.get(tabId);
  if (!s) return;
  // 重新读取时保留旧的结构，界面不闪成“读取中”
  if (s.design.status !== "ok") patch(tabId, { design: { status: "loading" } });
  try {
    const design = await api.tableDesign(s.connId, s.database, s.schema, s.origName);
    patch(tabId, (cur) => ({
      design: { status: "ok", data: design },
      alter: cur.origName ? alterDraft(cur.origName, design) : null,
      create: keepCreate && cur.create ? cur.create : createDraft(cur.engine, design),
    }));
  } catch (e) {
    patch(tabId, { design: { status: "error", error: toAppError(e) } });
  }
}

/** 第一次打开标签时调用；已经有状态就什么也不做 */
export function initDesigner(tabId: string, init: { connId: string; engine: Engine; database: string | null; schema: string; table: string | null }) {
  if (store.has(tabId)) return;
  store.set(tabId, {
    ...init,
    origName: init.table,
    design: { status: "loading" },
    mode: init.table ? "alter" : "create",
    alter: null,
    create: null,
    ddlTab: "diff",
    applying: false,
    failure: null,
    doneAt: 0,
  });
  emit();
  void fetchDesign(tabId, false);
}

export const designer = {
  retry(tabId: string) {
    void fetchDesign(tabId, true);
  },
  setMode(tabId: string, mode: "alter" | "create") {
    patch(tabId, { mode, failure: null });
  },
  setDdlTab(tabId: string, ddlTab: DdlTab) {
    patch(tabId, { ddlTab });
  },
  update(tabId: string, fn: (d: Draft) => Draft) {
    patch(tabId, (s) => {
      const d = currentDraft(s);
      if (!d) return {};
      return s.mode === "alter" ? { alter: fn(d) } : { create: fn(d) };
    });
  },
  reset(tabId: string) {
    patch(tabId, (s) => {
      if (s.design.status !== "ok") return {};
      const design = s.design.data;
      return s.mode === "alter" && s.origName
        ? { alter: alterDraft(s.origName, design), failure: null }
        : { create: createDraft(s.engine, design), failure: null };
    });
  },
  dismissFailure(tabId: string) {
    patch(tabId, { failure: null });
  },

  async apply(tabId: string) {
    const s = store.get(tabId);
    const d = s && currentDraft(s);
    if (!s || !d || s.applying || s.design.status !== "ok") return;
    const stmts = statements(ctxOf(s, s.design.data), d);
    if (!stmts.length) return;
    const conn = getState().conns.find((c) => c.id === s.connId);
    if (!(await guardWrite(conn, tr("confirm.applyDdl"), stmts.join("\n")))) return;
    patch(tabId, { applying: true, failure: null });
    const newName = d.name.trim();
    const touched = [s.origName, newName].filter((x): x is string => !!x);
    try {
      const r = await api.ddlApply(s.connId, s.database, stmts);
      if (r.status === "ok") {
        // 新建、改名之后，标签指向新名字
        if (d.mode === "create" || newName !== s.origName) {
          actions.setDesignerTable(tabId, newName);
          patch(tabId, { origName: newName, mode: "alter" });
        }
        actions.tableChanged(s.connId, s.database, s.schema, touched);
        await fetchDesign(tabId, d.mode !== "create");
        patch(tabId, { applying: false, doneAt: Date.now() });
        return;
      }
      const n = r.index + 1;
      const sql = stmts[r.index] ?? "";
      if (s.engine === "mysql" && r.index > 0) {
        // 前面的已经生效：重新读取结构，草稿按新结构重来
        actions.tableChanged(s.connId, s.database, s.schema, touched);
        await fetchDesign(tabId, true);
        patch(tabId, { applying: false, failure: { kind: "partial", n, done: r.index, error: r.error, sql } });
      } else {
        patch(tabId, { applying: false, failure: { kind: s.engine === "mysql" ? "first" : "rolledBack", n, error: r.error, sql } });
      }
    } catch (e) {
      patch(tabId, { applying: false, failure: { kind: "other", error: toAppError(e) } });
    }
  },
};
