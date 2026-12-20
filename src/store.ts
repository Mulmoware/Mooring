import { useSyncExternalStore } from "react";
import { api, toAppError, type ConnectionInput } from "@/lib/api";
import { isConnectionFailure } from "@/lib/errors";
import { getGeneral } from "@/settings/general";
import { t as tr } from "@/i18n";
import { sqlWrites } from "@/lib/writes";
import { splitSql } from "@/lib/splitSql";
import { confirmWrite, needsWriteConfirm } from "@/features/confirm/confirm";
import type { SettingsSection } from "@/features/settings/SettingsDialog";
import type { ExportRequest } from "@/features/export/model";
import type {
  AppError,
  Column,
  ConnectionInfo,
  DatabaseList,
  Engine,
  Filter,
  HistoryInput,
  LinkedVault,
  MongoCollInfo,
  MongoDbInfo,
  MongoTopology,
  QueryEvent,
  QuerySummary,
  SchemaInfo,
  TableInfo,
  TableStructure,
  UnlinkMode,
  VaultSync,
} from "@/lib/types";

export type ConnStatus = "off" | "connecting" | "on" | "error";

export interface ConnState extends ConnectionInfo {
  status: ConnStatus;
  error?: AppError;
  /** MongoDB：连上后读到的部署形态 */
  topology?: MongoTopology;
}

export type RunState =
  | { kind: "idle" }
  | { kind: "running"; startedAt: number; rows: number; resultId?: string; columns?: Column[] }
  | { kind: "done"; summary: QuerySummary }
  | { kind: "error"; error: AppError; sql: string; offset: number; elapsedMs: number }
  | { kind: "cancelled"; elapsedMs: number };

/** 一次运行多条语句时每条的情况；skipped：前面的语句失败或被取消，这条没有执行 */
export interface BatchItem {
  sql: string;
  /** 语句在编辑器文档里的起点，用于定位报错 */
  offset: number;
  run: RunState | { kind: "skipped" };
}

/** 多条语句的运行记录。view 为 null 时看概览，否则看第几条的结果 */
export interface BatchState {
  items: BatchItem[];
  view: number | null;
}

/** 表标签的子页：数据，或结构的各部分 */
export type TableSub = "data" | "columns" | "indexes" | "fks" | "ddl" | "stats";

export interface TableTab {
  /** null：连接配置里的默认库 */
  database: string | null;
  schema: string;
  name: string;
  sub: TableSub;
  filters: Filter[];
  sortColumn: string | null;
  sortDesc: boolean;
  pageSize: number;
  page: number;
  /** 最近一次执行的浏览 SQL */
  sql: string;
  estimate: number | null;
  exact: number | null;
  /** 行详情里显示的行（当前页内下标） */
  detailRow: number | null;
}

/** MongoDB 标签的子页 */
export type MongoSub = "docs" | "agg" | "idx" | "schema";

/** MongoDB 标签：collection 为 null 时显示库里的集合列表，让用户选 */
export interface MongoTab {
  database: string;
  collection: string | null;
  sub: MongoSub;
}

/** 表设计器标签：table 为 null 时是新建表 */
export interface DesignerTab {
  database: string | null;
  schema: string;
  table: string | null;
}

export type Loadable<T> = { status: "loading" } | { status: "ok"; data: T } | { status: "error"; error: AppError };

export interface Tab {
  id: string;
  /** 表标签：浏览一张表的数据和结构；没有时是查询标签 */
  table?: TableTab;
  /** 表设计器标签 */
  designer?: DesignerTab;
  /** MongoDB 连接的标签 */
  mongo?: MongoTab;
  connId: string;
  /** 查询标签在哪个库里执行；没有或 null 时用连接配置里的默认库 */
  database?: string | null;
  /** PostgreSQL 查询标签的 schema（search_path）；null 为连接默认值 */
  schema?: string | null;
  /** 当前结果是在哪里执行出来的：换了连接或库之后结果区据此注明来源 */
  ranOn?: { connId: string; database: string | null; schema: string | null };
  /** 标签序号，标题由界面按当前语言生成（“查询 3” / “Query 3”） */
  seq: number;
  sql: string;
  run: RunState;
  /** 一次运行了多条语句时有值；运行中 run 是 running，结束后是 idle，各条的结果在这里 */
  batch?: BatchState;
  /** 单条运行时，语句（去掉开头空白）在编辑器文档里的起点：编辑器左侧据此标出执行结果 */
  runAt?: number;
  /** 每次运行（单条或一批）的编号：编辑器据此认出同一次运行的标记，保留它们跟着编辑移动后的位置 */
  runSeq?: number;
  cursor: { line: number; col: number };
}

export type StoreState = State;

interface State {
  conns: ConnState[];
  /** 分组顺序，包含空分组 */
  groups: string[];
  tabs: Tab[];
  activeTabId: string | null;
  /** group：从分组右键“新建连接”打开时预选的分组 */
  /** editId：编辑已有连接 */
  dialog: { open: boolean; group?: string; editId?: string };
  settings: { open: boolean; section: SettingsSection };
  /** 查询历史页（⌘Y）盖在标签内容上；rev 每记一条加一，打开的历史页据此刷新 */
  history: { open: boolean; rev: number };
  /** AI（MCP）访问：总开关，以及允许 AI 访问的连接（侧边栏标记用） */
  ai: { enabled: boolean; access: string[] };
  /** 导出对话框；null 为关闭 */
  exportReq: ExportRequest | null;
  /** 对象树的数据，键见 metaKey */
  databases: Record<string, Loadable<DatabaseList>>;
  schemas: Record<string, Loadable<SchemaInfo[]>>;
  tables: Record<string, Loadable<TableInfo[]>>;
  structures: Record<string, Loadable<TableStructure>>;
  /** MongoDB 的库（键 metaKey(连接)）和集合（键 metaKey(连接, 库)） */
  mongoDbs: Record<string, Loadable<MongoDbInfo[]>>;
  mongoColls: Record<string, Loadable<MongoCollInfo[]>>;
  /** 对象树节点展开状态；没有记录时用各层的默认值 */
  expanded: Record<string, boolean>;
  /** 关联的 1Password 保险库 */
  opVaults: LinkedVault[];
  /**
   * 保险库同步：running 正在同步的保险库（键见 vaultKey）；results 上一次的结果（侧边栏提示，可关闭）；
   * error 整体失败；added 上一次新加入的连接 id，侧边栏标「新」，提示关掉后清除
   */
  opSync: { running: string[]; results: VaultSync[] | null; error: AppError | null; added: string[] };
}

let state: State = {
  conns: [],
  ai: { enabled: false, access: [] },
  groups: [],
  tabs: [],
  activeTabId: null,
  dialog: { open: false },
  settings: { open: false, section: "appearance" },
  history: { open: false, rev: 0 },
  exportReq: null,
  databases: {},
  schemas: {},
  tables: {},
  structures: {},
  mongoDbs: {},
  mongoColls: {},
  expanded: {},
  opVaults: [],
  opSync: { running: [], results: null, error: null, added: [] },
};

/** 对象树和结构缓存的键；db 为 null 表示默认库 */
export const metaKey = (...parts: (string | null)[]) => parts.map((p) => p ?? "").join("\u001f");
const listeners = new Set<() => void>();

/**
 * 关标签页时要清掉的各功能模块状态（编辑器、Redis、Mongo、设计器……）。
 * 模块自己登记，store 不反过来 import 它们；不管从哪条路径关标签都会清。
 */
const tabCleanups = new Set<(tabId: string) => void>();
export function onTabClosed(fn: (tabId: string) => void) {
  tabCleanups.add(fn);
}

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  listeners.forEach((l) => l());
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => sel(state),
  );
}

export const getState = () => state;

/** 连接的数据库类型（找不到时按 PostgreSQL） */
export const engineOf = (connId: string): Engine => state.conns.find((c) => c.id === connId)?.engine ?? "postgres";

function patchConn(id: string, patch: Partial<ConnState>) {
  set((s) => ({ conns: s.conns.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
}

function patchTab(id: string, patch: Partial<Tab> | ((t: Tab) => Partial<Tab>)) {
  set((s) => ({
    tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)),
  }));
}

type MetaMap = "databases" | "schemas" | "tables" | "structures" | "mongoDbs" | "mongoColls";

async function loadInto<T>(map: MetaMap, key: string, force: boolean, fn: () => Promise<T>) {
  const cur = state[map][key];
  if (!force && cur && cur.status !== "error") return;
  set((s) => ({ [map]: { ...s[map], [key]: { status: "loading" } } }) as Partial<State>);
  try {
    const data = await fn();
    set((s) => ({ [map]: { ...s[map], [key]: { status: "ok", data } } }) as Partial<State>);
  } catch (e) {
    set((s) => ({ [map]: { ...s[map], [key]: { status: "error", error: toAppError(e) } } }) as Partial<State>);
  }
}

/** 去掉某个连接的对象树缓存（断开、重连、刷新时）；连接删掉了（removed）连展开状态一起去掉 */
function dropMeta(connId: string, removed = false) {
  const prefix = metaKey(connId) + "\u001f";
  const keep = <T,>(m: Record<string, T>) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => k !== metaKey(connId) && !k.startsWith(prefix)));
  set((s) => ({
    databases: keep(s.databases),
    schemas: keep(s.schemas),
    tables: keep(s.tables),
    structures: keep(s.structures),
    mongoDbs: keep(s.mongoDbs),
    mongoColls: keep(s.mongoColls),
    ...(removed ? { expanded: keep(s.expanded) } : {}),
  }));
}

const DEFAULT_PAGE = 100;
let tabSeq = 0;
const cancelRequested = new Set<string>();

/** 关联保险库的键：账户 + 保险库 id */
export const vaultKey = (v: { account: string; vault: string }) => `${v.account}/${v.vault}`;

/** 同步、取消关联后：连接可能被移除，关掉它们的标签页 */
function closeOrphanTabs() {
  const ids = new Set(state.conns.map((c) => c.id));
  for (const tab of state.tabs.filter((x) => !ids.has(x.connId))) actions.closeTab(tab.id);
}

export const actions = {
  // ---------------- 1Password 保险库 ----------------

  async loadOpVaults() {
    set({ opVaults: await api.opLinkedVaults() });
  },

  /** 同步关联的保险库：不给参数时同步全部；没有关联时什么也不做 */
  async syncOpVaults(only?: LinkedVault) {
    const targets = (only ? [only] : state.opVaults).filter((v) => !v.pendingUnlink);
    const keys = targets.map(vaultKey);
    if (!keys.length || keys.some((k) => state.opSync.running.includes(k))) return;
    set({ opSync: { running: keys, results: null, error: null, added: [] } });
    try {
      const results = only ? [await api.opSyncVault(only.account, only.vault)] : await api.opSyncVaults();
      set({ opSync: { running: [], results, error: null, added: results.flatMap((r) => r.added.map((a) => a.id)) } });
    } catch (e) {
      set({ opSync: { running: [], results: null, error: toAppError(e), added: [] } });
    }
    await actions.loadConnections();
    closeOrphanTabs();
  },

  /** 关联整个保险库并立即同步一次，结果显示在侧边栏 */
  async linkOpVault(vault: LinkedVault) {
    const key = vaultKey(vault);
    set({ opSync: { running: [key], results: null, error: null, added: [] } });
    try {
      const result = await api.opLinkVault(vault);
      set({ opSync: { running: [], results: [result], error: null, added: result.added.map((a) => a.id) } });
    } catch (e) {
      set({ opSync: { running: [], results: null, error: toAppError(e), added: [] } });
    }
    await Promise.all([actions.loadOpVaults(), actions.loadConnections()]);
  },

  /** 一次关联几个保险库（AI 发起、用户在导入框里确认），同步结果合在一起显示 */
  async linkOpVaults(list: LinkedVault[]) {
    set({ opSync: { running: list.map(vaultKey), results: null, error: null, added: [] } });
    const results: VaultSync[] = [];
    let error: AppError | null = null;
    for (const v of list) {
      try {
        results.push(await api.opLinkVault(v));
      } catch (e) {
        error = toAppError(e);
        break;
      }
    }
    set({ opSync: { running: [], results: results.length ? results : null, error, added: results.flatMap((r) => r.added.map((a) => a.id)) } });
    await Promise.all([actions.loadOpVaults(), actions.loadConnections()]);
  },

  async unlinkOpVault(account: string, vault: string, mode: UnlinkMode) {
    try {
      await api.opUnlinkVault(account, vault, mode);
    } catch (e) {
      await Promise.allSettled([actions.loadOpVaults(), actions.loadConnections()]);
      closeOrphanTabs();
      throw e;
    }
    // 这个保险库的同步结果提示不再有意义
    set((s) => {
      const results = s.opSync.results?.filter((r) => !(r.account === account && r.vault === vault)) ?? null;
      return { opSync: { ...s.opSync, results: results?.length ? results : null } };
    });
    await Promise.all([actions.loadOpVaults(), actions.loadConnections()]);
    closeOrphanTabs();
  },

  dismissOpSync() {
    set((s) => ({ opSync: { running: s.opSync.running, results: null, error: null, added: [] } }));
  },

  async loadAi() {
    const o = await api.aiOverview();
    set({ ai: { enabled: o.enabled, access: o.connections.filter((c) => c.access).map((c) => c.id) } });
    return o;
  },

  async loadConnections() {
    const [list, groups] = await Promise.all([api.listConnections(), api.listGroups()]);
    // 保留界面上的连接状态（连接中 / 失败），只刷新配置
    const prev = new Map(state.conns.map((c) => [c.id, c]));
    set({
      groups,
      conns: list.map((c) => {
        const p = prev.get(c.id);
        const status: ConnStatus = c.connected ? "on" : p?.status === "connecting" || p?.status === "error" ? p.status : "off";
        return { ...c, status, error: p?.error };
      }),
    });
    // 删掉的连接（手动删除、1Password 同步移除）：对象树缓存和展开状态不再有用
    const ids = new Set(list.map((c) => c.id));
    for (const id of prev.keys()) if (!ids.has(id)) dropMeta(id, true);
  },

  async addGroup(name: string) {
    set({ groups: await api.addGroup(name) });
  },

  async removeGroup(name: string) {
    set({ groups: await api.removeGroup(name) });
  },

  async moveConnection(id: string, group: string) {
    const conn = state.conns.find((c) => c.id === id);
    if (!conn || conn.group === group) return;
    const groups = await api.moveConnection(id, group);
    set((s) => ({ groups, conns: s.conns.map((c) => (c.id === id ? { ...c, group } : c)) }));
  },

  openDialog(group?: string) {
    set({ dialog: { open: true, group } });
  },
  openEditDialog(id: string) {
    set({ dialog: { open: true, editId: id } });
  },
  closeDialog() {
    set({ dialog: { open: false } });
  },

  openSettings(section?: SettingsSection) {
    set((s) => ({ settings: { open: true, section: section ?? s.settings.section } }));
  },
  closeSettings() {
    set((s) => ({ settings: { ...s.settings, open: false } }));
  },

  openExport(req: ExportRequest) {
    set({ exportReq: req });
  },
  closeExport() {
    set({ exportReq: null });
  },

  async saveAndConnect(input: ConnectionInput) {
    const cfg = await api.saveConnection(input);
    const groups = await api.listGroups();
    set((s) => {
      const exists = s.conns.some((c) => c.id === cfg.id);
      const next: ConnState = { ...cfg, connected: false, serverVersion: null, status: "off" };
      return { groups, conns: exists ? s.conns.map((c) => (c.id === cfg.id ? next : c)) : [...s.conns, next] };
    });
    set({ dialog: { open: false } });
    // 编辑已有连接时只重连，不另开标签
    if (!input.config.id) actions.openQueryTab(cfg.id);
    await actions.connect(cfg.id);
  },

  async connect(id: string) {
    dropMeta(id);
    patchConn(id, { status: "connecting", error: undefined });
    try {
      const r = await api.connect(id);
      patchConn(id, { status: "on", connected: true, serverVersion: r.serverVersion });
      if (engineOf(id) === "mongo") {
        api
          .mongoOverview(id)
          .then((topology) => patchConn(id, { topology }))
          .catch(() => {});
      }
    } catch (e) {
      patchConn(id, { status: "error", connected: false, error: toAppError(e) });
    }
  },

  /** 点击侧边栏连接：已有该连接的标签就切过去，否则新开一个查询标签 */
  openQueryTab(connId: string, forceNew = false, database: string | null = null, schema: string | null = null) {
    const existing = !forceNew && state.tabs.find((t) => t.connId === connId && !t.table && !t.designer);
    const conn = state.conns.find((c) => c.id === connId);
    if (existing) {
      set((s) => ({ activeTabId: existing.id, history: { ...s.history, open: false } }));
    } else {
      const id = `tab-${++tabSeq}`;
      const tab: Tab = { id, connId, database, schema, seq: tabSeq, sql: "", run: { kind: "idle" }, cursor: { line: 1, col: 1 } };
      // MongoDB 没有 SQL 编辑器：先显示默认库的集合列表
      if (conn?.engine === "mongo") tab.mongo = { database: conn.database.trim(), collection: null, sub: "docs" };
      set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, history: { ...s.history, open: false } }));
    }
    if (conn && (conn.status === "off" || conn.status === "error")) void actions.connect(connId);
  },

  async disconnect(id: string) {
    await api.disconnect(id);
    dropMeta(id);
    await actions.loadConnections();
  },

  // ---------------- 对象树 ----------------

  toggle(key: string, fallback: boolean) {
    set((s) => ({ expanded: { ...s.expanded, [key]: !(s.expanded[key] ?? fallback) } }));
  },
  expand(key: string) {
    set((s) => ({ expanded: { ...s.expanded, [key]: true } }));
  },

  loadDatabases(connId: string, force = false) {
    return loadInto("databases", metaKey(connId), force, () => api.listDatabases(connId));
  },
  loadSchemas(connId: string, db: string | null, force = false) {
    return loadInto("schemas", metaKey(connId, db), force, () => api.listSchemas(connId, db));
  },
  loadTables(connId: string, db: string | null, schema: string, force = false) {
    return loadInto("tables", metaKey(connId, db, schema), force, () => api.listTables(connId, db, schema));
  },
  loadStructure(connId: string, db: string | null, schema: string, name: string, force = false) {
    return loadInto("structures", metaKey(connId, db, schema, name), force, () =>
      api.tableStructure(connId, db, schema, name),
    );
  },
  refreshTree(connId: string) {
    dropMeta(connId);
    // MySQL 的对象树从库（schema 层）开始
    const engine = engineOf(connId);
    if (engine === "mysql") void actions.loadSchemas(connId, null, true);
    else if (engine === "mongo") void actions.loadMongoDbs(connId, true);
    else void actions.loadDatabases(connId);
  },
  loadMongoDbs(connId: string, force = false) {
    return loadInto("mongoDbs", metaKey(connId), force, () => api.mongoDatabases(connId));
  },
  loadMongoColls(connId: string, db: string, force = false) {
    return loadInto("mongoColls", metaKey(connId, db), force, () => api.mongoCollections(connId, db));
  },

  // ---------------- MongoDB 标签 ----------------

  /** 打开一个集合：已经开着就切过去；当前标签是这个连接还没选集合的标签就直接用它 */
  openCollection(connId: string, database: string, collection: string, sub?: MongoSub) {
    const existing = state.tabs.find((t) => t.connId === connId && t.mongo?.database === database && t.mongo.collection === collection);
    const active = state.tabs.find((t) => t.id === state.activeTabId);
    const target = existing ?? (active?.connId === connId && active.mongo && active.mongo.collection === null ? active : undefined);
    if (target) {
      patchTab(target.id, { mongo: { database, collection, sub: sub ?? target.mongo?.sub ?? "docs" } });
      set((s) => ({ activeTabId: target.id, history: { ...s.history, open: false } }));
      return target.id;
    }
    const id = `tab-${++tabSeq}`;
    const tab: Tab = { id, connId, seq: tabSeq, sql: "", run: { kind: "idle" }, cursor: { line: 1, col: 1 }, mongo: { database, collection, sub: sub ?? "docs" } };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, history: { ...s.history, open: false } }));
    const conn = state.conns.find((c) => c.id === connId);
    if (conn && (conn.status === "off" || conn.status === "error")) void actions.connect(connId);
    return id;
  },
  setMongoTab(tabId: string, patch: Partial<MongoTab>) {
    patchTab(tabId, (t) => (t.mongo ? { mongo: { ...t.mongo, ...patch } } : {}));
  },

  // ---------------- 表标签 ----------------

  openTableTab(
    connId: string,
    database: string | null,
    schema: string,
    name: string,
    sub: TableSub = "data",
    filters?: Filter[],
  ) {
    const existing = state.tabs.find(
      (t) => t.connId === connId && t.table && t.table.database === database && t.table.schema === schema && t.table.name === name,
    );
    if (existing) {
      set((s) => ({ activeTabId: existing.id, history: { ...s.history, open: false } }));
      if (existing.table!.sub !== sub) actions.setTableSub(existing.id, sub);
      if (filters) void actions.browse(existing.id, { filters });
      return;
    }
    const id = `tab-${++tabSeq}`;
    const table: TableTab = {
      database, schema, name, sub, filters: filters ?? [], sortColumn: null, sortDesc: false,
      pageSize: DEFAULT_PAGE, page: 0, sql: "", estimate: null, exact: null, detailRow: null,
    };
    const tab: Tab = { id, connId, seq: tabSeq, sql: "", run: { kind: "idle" }, cursor: { line: 1, col: 1 }, table };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, history: { ...s.history, open: false } }));
    if (sub === "data") void actions.browse(id);
    else void actions.loadStructure(connId, database, schema, name);
  },

  /** 打开表设计器；同一张表已经开着就切过去。table 为 null 时新建表 */
  openDesigner(connId: string, database: string | null, schema: string, table: string | null) {
    const existing =
      table !== null &&
      state.tabs.find(
        (t) => t.connId === connId && t.designer && t.designer.database === database && t.designer.schema === schema && t.designer.table === table,
      );
    if (existing) {
      set((s) => ({ activeTabId: existing.id, history: { ...s.history, open: false } }));
      return;
    }
    const id = `tab-${++tabSeq}`;
    const tab: Tab = { id, connId, seq: tabSeq, sql: "", run: { kind: "idle" }, cursor: { line: 1, col: 1 }, designer: { database, schema, table } };
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id, history: { ...s.history, open: false } }));
  },

  /** 设计器建表、改名后：标签改成指向这张表 */
  setDesignerTable(tabId: string, table: string) {
    patchTab(tabId, (t) => (t.designer ? { designer: { ...t.designer, table } } : {}));
  },

  /** 表结构改过之后：刷新对象树里的表列表，丢掉这些表的结构缓存，开着的表标签重新读取结构 */
  tableChanged(connId: string, database: string | null, schema: string, names: string[]) {
    void actions.loadTables(connId, database, schema, true);
    const keys = names.map((n) => metaKey(connId, database, schema, n));
    set((s) => ({ structures: Object.fromEntries(Object.entries(s.structures).filter(([k]) => !keys.includes(k))) }));
    for (const t of state.tabs) {
      const tt = t.table;
      if (t.connId === connId && tt && tt.database === database && tt.schema === schema && names.includes(tt.name))
        void actions.loadStructure(connId, database, schema, tt.name, true);
    }
  },

  setTableSub(tabId: string, sub: TableSub) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab?.table) return;
    patchTab(tabId, { table: { ...tab.table, sub } });
    const { database, schema, name } = tab.table;
    // 结构在数据页也要用（字段类型、主键），任何子页都预先加载
    void actions.loadStructure(tab.connId, database, schema, name);
    if (sub === "data" && tab.run.kind === "idle") void actions.browse(tabId);
  },

  /** 修改筛选 / 排序 / 分页后重新查询；筛选变了就重新估算行数 */
  async browse(tabId: string, patch: Partial<TableTab> = {}) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab?.table || tab.run.kind === "running") return;
    const filtersChanged = "filters" in patch;
    const tt: TableTab = {
      ...tab.table,
      ...patch,
      detailRow: null,
      ...(filtersChanged ? { page: 0, exact: null, estimate: null } : {}),
    };
    patchTab(tabId, { table: tt });
    const { database, schema, name, filters } = tt;
    void actions.loadStructure(tab.connId, database, schema, name);
    if (filtersChanged || (tt.estimate === null && tt.exact === null)) {
      api
        .estimateRows(tab.connId, database, schema, name, filters)
        .then((n) => patchTable(tabId, { estimate: n }))
        .catch(() => {});
    }
    await execute(tabId, tt.sql, 0, () =>
      api.browseTable(
        tab.connId,
        database,
        { schema, table: name, filters, sortColumn: tt.sortColumn, sortDesc: tt.sortDesc, limit: tt.pageSize, offset: tt.page * tt.pageSize },
        (ev) => onEvent(tabId, ev),
        tabId,
      ).then((r) => {
        patchTable(tabId, { sql: r.sql });
        return r.summary;
      }),
    );
  },

  async countExact(tabId: string) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab?.table) return;
    const { database, schema, name, filters } = tab.table;
    try {
      const n = await api.countRows(tab.connId, database, schema, name, filters);
      patchTable(tabId, { exact: n });
    } catch (e) {
      patchTab(tabId, (t) => (t.run.kind === "done" ? {} : { run: { kind: "error", error: toAppError(e), sql: "", offset: 0, elapsedMs: 0 } }));
    }
  },

  setDetailRow(tabId: string, row: number | null) {
    patchTable(tabId, { detailRow: row });
  },

  /** 用给定 SQL 开一个新查询标签 */
  /** 新开查询标签并填入 SQL；database 是要在哪个库里执行（null 为连接的默认库） */
  openSqlTab(connId: string, sql: string, database: string | null = null, schema: string | null = null) {
    actions.openQueryTab(connId, true, database, schema);
    const id = state.activeTabId;
    if (id) patchTab(id, { sql });
  },

  /** 查询标签换个执行位置（连接、库、schema）。只换位置，不执行 */
  setTabTarget(tabId: string, connId: string, database: string | null, schema: string | null) {
    patchTab(tabId, { connId, database, schema });
    const conn = state.conns.find((c) => c.id === connId);
    if (conn && (conn.status === "off" || conn.status === "error")) void actions.connect(connId);
  },

  selectTab(id: string) {
    set((s) => ({ activeTabId: id, history: { ...s.history, open: false } }));
  },

  // ---------------- 查询历史 ----------------

  openHistory() {
    set((s) => ({ history: { ...s.history, open: true } }));
  },
  closeHistory() {
    set((s) => ({ history: { ...s.history, open: false } }));
  },
  toggleHistory() {
    set((s) => ({ history: { ...s.history, open: !s.history.open } }));
  },
  /** 历史在别处被改过（比如设置里清空），让打开的历史页重新加载 */
  historyChanged() {
    set((s) => ({ history: { ...s.history, rev: s.history.rev + 1 } }));
  },

  closeTab(id: string) {
    const tab = state.tabs.find((t) => t.id === id);
    if (tab) releaseTab(tab);
    void api.releaseOwner(id).catch(() => {});
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id);
      const tabs = s.tabs.filter((t) => t.id !== id);
      const activeTabId = s.activeTabId === id ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : s.activeTabId;
      return { tabs, activeTabId };
    });
    for (const fn of tabCleanups) fn(id);
  },

  /** 后台查询标签页里已完成的结果（释放内存用；标签页回到未运行，SQL 还在） */
  backgroundResults(): string[] {
    return state.tabs
      .filter(
        (t) =>
          t.id !== state.activeTabId &&
          !t.table &&
          !t.designer &&
          ((t.run.kind === "done" && t.run.summary.resultId) || (t.run.kind === "idle" && t.batch?.items.some((i) => resultOf(i.run)))),
      )
      .map((t) => t.id);
  },
  releaseBackgroundResults() {
    const ids = new Set(actions.backgroundResults());
    for (const t of state.tabs) if (ids.has(t.id)) releaseTab(t);
    set((s) => ({ tabs: s.tabs.map((t) => (ids.has(t.id) ? { ...t, run: { kind: "idle" }, batch: undefined } : t)) }));
  },

  /** 多条语句的结果里切换：null 看概览 */
  viewBatch(tabId: string, view: number | null) {
    patchTab(tabId, (t) => (t.batch ? { batch: { ...t.batch, view } } : {}));
  },

  setSql(tabId: string, sql: string) {
    patchTab(tabId, { sql });
  },

  setCursor(tabId: string, line: number, col: number) {
    patchTab(tabId, { cursor: { line, col } });
  },

  /** offset：sql 在编辑器文档里的起点（只运行选中部分时不为 0），用于定位报错 */
  async run(tabId: string, sql: string, offset = 0) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab || tab.run.kind === "running" || !sql.trim()) return;
    // 生产 / 预发布环境：改数据或结构的语句先确认
    const conn = state.conns.find((c) => c.id === tab.connId);
    if (needsWriteConfirm(conn) && sqlWrites(sql) && !(await confirmWrite({ conn: conn!, action: tr("confirm.runSql"), detail: sql.trim() }))) return;
    const parts = conn?.engine === "postgres" || conn?.engine === "mysql" ? splitSql(sql, conn.engine) : [];
    if (parts.length > 1) {
      await executeBatch(tabId, parts.map((p) => ({ sql: p.text, offset: offset + p.from })));
      return;
    }
    if (tab.batch) {
      releaseTab(tab);
      patchTab(tabId, { batch: undefined });
    }
    patchTab(tabId, { runAt: offset + (sql.length - sql.trimStart().length), runSeq: ++runSeq });
    await execute(tabId, sql, offset, () => api.runQuery(tab.connId, tab.database ?? null, tab.schema ?? null, sql, (ev) => onEvent(tabId, ev), tabId));
  },

  async cancel(tabId: string) {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab || tab.run.kind !== "running") return;
    cancelRequested.add(tabId);
    // 取消发给开始执行时的连接和库（运行中切换了目标也不影响），后端再核对是不是这个标签的查询
    const on = runTarget.get(tabId) ?? { connId: tab.connId, database: tab.table?.database ?? tab.database ?? null };
    await api.cancelQuery(on.connId, on.database, tabId);
  },
};

function patchTable(tabId: string, patch: Partial<TableTab>) {
  patchTab(tabId, (t) => (t.table ? { table: { ...t.table, ...patch } } : {}));
}

function onEvent(tabId: string, ev: QueryEvent) {
  patchTab(tabId, (t) => {
    if (t.run.kind !== "running") return {};
    if (ev.type === "started") return { run: { ...t.run, resultId: ev.resultId, columns: ev.columns } };
    return { run: { ...t.run, rows: ev.rows } };
  });
}

/** 标签正在执行的查询在哪个连接和库上：取消要发到那里，而不是标签现在选的目标 */
const runTarget = new Map<string, { connId: string; database: string | null }>();
const targetOf = (t: Tab) => ({ connId: t.connId, database: t.table?.database ?? t.database ?? null });

/** 查询标签和表标签共用的执行流程：状态切换、取消识别、连接状态同步 */
async function execute(tabId: string, sql: string, offset: number, fn: () => Promise<QuerySummary>) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  releaseResult(tab.run);
  patchTab(tabId, { run: { kind: "running", startedAt: performance.now(), rows: 0 }, ranOn: ranOn(tab) });
  cancelRequested.delete(tabId);
  runTarget.set(tabId, targetOf(tab));
  try {
    const run = await attempt(tab, sql, offset, fn);
    // 运行期间标签被关掉：结果没人看了，直接释放（关标签时还不知道结果 id，没能释放）
    if (!state.tabs.some((t) => t.id === tabId)) return releaseResult(run);
    patchTab(tabId, (t) => ({ run: run.kind === "error" && t.table ? { ...run, sql: t.table.sql } : run }));
  } finally {
    cancelRequested.delete(tabId);
    runTarget.delete(tabId);
  }
}

/** 逐条运行多条语句：在同一会话里按顺序执行（BEGIN … COMMIT 也能用），一条失败或被取消就停下，后面的不执行 */
/** 运行编号，见 QueryTab.runSeq */
let runSeq = 0;

async function executeBatch(tabId: string, items: { sql: string; offset: number }[]) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  releaseTab(tab);
  const list: BatchItem[] = items.map((i) => ({ ...i, run: { kind: "idle" } }));
  const setItem = (i: number, run: BatchItem["run"]) =>
    patchTab(tabId, (t) => (t.batch ? { batch: { ...t.batch, items: t.batch.items.map((x, j) => (j === i ? { ...x, run } : x)) } } : {}));
  patchTab(tabId, {
    run: { kind: "running", startedAt: performance.now(), rows: 0 },
    batch: { items: list, view: null },
    runSeq: ++runSeq,
    ranOn: ranOn(tab),
  });
  cancelRequested.delete(tabId);
  runTarget.set(tabId, targetOf(tab));
  // 整批占住会话（标签 id 作占用者）：两条语句之间别的标签的查询插不进来，不然会混进这批的 BEGIN … COMMIT
  const moved: string[] = [];
  try {
    for (let i = 0; i < list.length; i++) {
      // 标签关了就不再往下执行
      const cur = state.tabs.find((t) => t.id === tabId);
      if (!cur?.batch) return;
      // 点了取消：上一条可能在取消前已经执行完（结果是成功），后面的就不再派发
      if (cancelRequested.has(tabId)) {
        for (let j = i; j < list.length; j++) setItem(j, { kind: "skipped" });
        return;
      }
      setItem(i, { kind: "running", startedAt: performance.now(), rows: 0 });
      const run = await attempt(cur, list[i].sql, list[i].offset, () =>
        // 整批在开始时的位置执行；中途的 USE / SET search_path 在同一会话里生效，批次结束后标签再跟着变
        api.runQuery(
          tab.connId,
          tab.database ?? null,
          tab.schema ?? null,
          list[i].sql,
          (ev) =>
            patchTab(tabId, (t) => {
              const item = t.batch?.items[i];
              if (!t.batch || item?.run.kind !== "running") return {};
              const next: RunState = ev.type === "started" ? { ...item.run, resultId: ev.resultId, columns: ev.columns } : { ...item.run, rows: ev.rows };
              return { batch: { ...t.batch, items: t.batch.items.map((x, j) => (j === i ? { ...x, run: next } : x)) } };
            }),
          tabId,
          { first: i === 0, more: i < list.length - 1 },
        ),
        false,
      );
      if (run.kind === "done") moved.push(list[i].sql);
      // 运行期间标签被关掉：结果没人看了，直接释放
      if (!state.tabs.some((t) => t.id === tabId)) {
        releaseResult(run);
        return;
      }
      setItem(i, run);
      if (run.kind !== "done") {
        for (let j = i + 1; j < list.length; j++) setItem(j, { kind: "skipped" });
        return;
      }
    }
  } finally {
    void api.endBatch(tabId).catch(() => {});
    for (const sql of moved) followContext(tabId, sql);
    cancelRequested.delete(tabId);
    runTarget.delete(tabId);
    patchTab(tabId, (t) => (t.run.kind === "running" ? { run: { kind: "idle" } } : {}));
  }
}

/** 执行一条语句，返回结束后的状态；同时记历史、同步侧边栏的连接状态 */
const ranOn = (t: Tab) => ({ connId: t.connId, database: t.database ?? null, schema: t.schema ?? null });

/** 执行成功的 USE xxx / SET search_path：标签的执行位置跟着变，界面显示的库和实际执行的库保持一致 */
function followContext(tabId: string, sql: string) {
  const next = contextChange(sql, engineOf(state.tabs.find((t) => t.id === tabId)?.connId ?? ""));
  if (next) patchTab(tabId, (t) => ({ ...next, ranOn: t.ranOn ? { ...t.ranOn, ...next } : t.ranOn }));
}

/** 从语句里认出换库 / 换 schema：MySQL 的 USE；PostgreSQL 的 SET search_path / RESET search_path */
export function contextChange(sql: string, engine: string): { database: string } | { schema: string | null } | null {
  const s = sql
    .replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, "")
    .replace(/;\s*$/, "")
    .trim();
  const unq = (x: string) => x.replace(/^[`"]|[`"]$/g, "").replace(/""/g, '"');
  if (engine === "mysql") {
    const m = /^use\s+(`[^`]+`|\S+)$/i.exec(s);
    return m ? { database: unq(m[1]) } : null;
  }
  if (engine === "postgres") {
    if (/^(reset\s+search_path|set\s+(session\s+)?search_path\s*(to|=)\s*default)$/i.test(s)) return { schema: null };
    const m = /^set\s+(?:session\s+)?search_path\s*(?:to|=)\s*("(?:[^"]|"")+"|'[^']+'|[^\s,]+)/i.exec(s);
    if (m) {
      const first = m[1].startsWith("'") ? m[1].slice(1, -1).split(",")[0].trim() : m[1];
      return { schema: unq(first) === "$user" ? null : unq(first) };
    }
  }
  return null;
}

async function attempt(tab: Tab, sql: string, offset: number, fn: () => Promise<QuerySummary>, follow = true): Promise<RunState> {
  const startedAt = performance.now();
  const conn = state.conns.find((c) => c.id === tab.connId);
  if (conn && conn.status !== "on") patchConn(conn.id, { status: "connecting" });
  // 表标签的浏览 SQL 是自动生成的，不记历史
  const record = (r: Omit<HistoryInput, "connId" | "sql">) => {
    if (!tab.table) recordHistory({ connId: tab.connId, sql, ...r });
  };
  try {
    const summary = await fn();
    patchConn(tab.connId, { status: "on", connected: true });
    if (follow && !tab.table) followContext(tab.id, sql);
    record({
      status: "ok",
      elapsedMs: summary.elapsedMs,
      rows: summary.returnsRows ? summary.rows : undefined,
      affected: summary.affected ?? undefined,
    });
    return { kind: "done", summary };
  } catch (e) {
    const error = toAppError(e);
    const elapsedMs = Math.round(performance.now() - startedAt);
    // 连接级错误（不是 SQL 或输入错误）时把侧边栏状态标成失败
    if (isConnectionFailure(error)) {
      patchConn(tab.connId, { status: "error", connected: false, error });
    } else {
      patchConn(tab.connId, { status: "on", connected: true });
    }
    // 被取消：PostgreSQL 57014，MySQL 1317（Query execution was interrupted）
    if (error.kind === "db" && (error.code === "57014" || error.code === "1317") && cancelRequested.has(tab.id)) {
      record({ status: "cancel", elapsedMs });
      return { kind: "cancelled", elapsedMs };
    }
    record({ status: "err", elapsedMs, error: historyErrorText(error) });
    return { kind: "error", error, sql, offset, elapsedMs };
  }
}

function resultOf(run: BatchItem["run"]): string | undefined {
  return run.kind === "done" ? run.summary.resultId : run.kind === "running" ? run.resultId : undefined;
}

/** 释放标签占用的所有结果集（单条的和多条里每一条的） */
function releaseTab(tab: Tab) {
  releaseResult(tab.run);
  for (const item of tab.batch?.items ?? []) {
    const id = resultOf(item.run);
    if (id) void api.closeResult(id);
  }
}

function releaseResult(run: RunState) {
  const id = run.kind === "done" ? run.summary.resultId : run.kind === "running" ? run.resultId : undefined;
  if (id) void api.closeResult(id);
}

/** 历史里保存的错误原文（不随界面语言变化） */
function historyErrorText(e: AppError): string {
  if (e.kind === "db") return `ERROR ${e.code}: ${e.message}`;
  return "message" in e && e.message ? e.message : e.kind;
}

/** 记一条查询历史：设置里关掉了、或排除了生产库时不记 */
export function recordHistory(input: HistoryInput) {
  const g = getGeneral();
  const conn = state.conns.find((c) => c.id === input.connId);
  if (!g.history || !conn || (g.historySkipProd && conn.env === "prod") || !input.sql.trim()) return;
  void api
    .historyAdd(input)
    .then(() => set((s) => ({ history: { ...s.history, rev: s.history.rev + 1 } })))
    .catch(() => {});
}
