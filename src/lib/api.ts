import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AiKind,
  AiLevel,
  AiOverview,
  AiPolicy,
  AiTableRef,
  AiTableRules,
  Engine,
  UnlinkMode,
  AppError,
  BrowseRequest,
  Cell,
  ConnectionConfig,
  ConnectionInfo,
  ApplyResult,
  DatabaseList,
  EditStatement,
  Filter,
  HistoryEntry,
  HistoryFilter,
  HistoryInput,
  HistoryPage,
  LinkedVault,
  OpAccount,
  VaultSync,
  OpItemSummary,
  OpPreview,
  OpStatus,
  QueryEvent,
  QuerySummary,
  RedisEdit,
  RedisKeyDetail,
  RedisOverview,
  ScanPage,
  SchemaInfo,
  TableInfo,
  TableEdit,
  TableStructure,
  AppMemory,
  ExportEvent,
  ExportPreview,
  ExportResult,
  ExportSource,
  ExportSpec,
  TableDesign,
  EJson,
  MongoAggPreview,
  MongoCollInfo,
  MongoDbInfo,
  MongoFindRequest,
  MongoFindResult,
  MongoIndex,
  MongoSchema,
  MongoStats,
  MongoTopology,
  AppInfo,
  DownloadEvent,
  UpdateInfo,
} from "./types";

/** null：连接配置里的默认库 */
type Db = string | null;

function channel(onEvent: (e: QueryEvent) => void) {
  const ch = new Channel<QueryEvent>();
  ch.onmessage = onEvent;
  return ch;
}

export interface ConnectionInput {
  config: ConnectionConfig;
  /** undefined：沿用钥匙串里的密码；""：清除密码 */
  password?: string;
}

export function toAppError(e: unknown): AppError {
  if (e && typeof e === "object" && "kind" in e) return e as AppError;
  return { kind: "client", message: String(e) };
}

export const api = {
  listConnections: () => invoke<ConnectionInfo[]>("list_connections"),
  listGroups: () => invoke<string[]>("list_groups"),
  addGroup: (name: string) => invoke<string[]>("add_group", { name }),
  removeGroup: (name: string) => invoke<string[]>("remove_group", { name }),
  moveConnection: (id: string, group: string) => invoke<string[]>("move_connection", { id, group }),
  renameGroup: (from: string, to: string) => invoke<string[]>("rename_group", { from, to }),
  testConnection: (input: ConnectionInput) =>
    invoke<{ elapsedMs: number; serverVersion: string; topology?: MongoTopology }>("test_connection", { input }),
  saveConnection: (input: ConnectionInput) => invoke<ConnectionConfig>("save_connection", { input }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  opAccounts: () => invoke<OpAccount[]>("op_accounts"),
  opItems: (account: string) => invoke<OpItemSummary[]>("op_items", { account }),
  /** 条目 ID → 数据库类型（认不出的不在里面）；要几秒，列表先显示，图标随后补上 */
  opItemEngines: (account: string) => invoke<Record<string, Engine>>("op_item_engines", { account }),
  opPreview: (account: string, vault: string, item: string) => invoke<OpPreview>("op_preview", { account, vault, item }),
  opLinkedVaults: () => invoke<LinkedVault[]>("op_linked_vaults"),
  opLinkVault: (vault: LinkedVault) => invoke<VaultSync>("op_link_vault", { vault }),
  /** 自动加入的连接：detach 保留连接信息、删除密码；linkItems 改为单独关联；delete 一起删除 */
  opUnlinkVault: (account: string, vault: string, mode: UnlinkMode) => invoke<void>("op_unlink_vault", { account, vault, mode }),
  opSyncVaults: () => invoke<VaultSync[]>("op_sync_vaults"),
  opSyncVault: (account: string, vault: string) => invoke<VaultSync>("op_sync_vault", { account, vault }),
  opStatus: () => invoke<OpStatus>("op_status"),
  connect: (id: string) => invoke<{ serverVersion: string }>("connect", { id }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
  /**
   * owner：查询标签 id。标签开了事务或一批语句还没执行完时，会话归它，别的标签插不进来。
   * step：一批语句里的第几条（first）、后面还有没有（more）；整批结束调 endBatch
   */
  runQuery: (
    connId: string,
    database: Db,
    /** PostgreSQL 的 search_path；null 为连接默认值 */
    schema: string | null,
    sql: string,
    onEvent: (e: QueryEvent) => void,
    owner: string | null = null,
    step: { first: boolean; more: boolean } | null = null,
  ) => invoke<QuerySummary>("run_query", { connId, database, schema, sql, onEvent: channel(onEvent), owner, step }),
  endBatch: (owner: string) => invoke<void>("end_batch", { owner }),
  /** 标签关闭：放开占用，还在事务里的连接由后端丢掉（服务端回滚） */
  releaseOwner: (owner: string) => invoke<void>("release_owner", { owner }),
  /** 界面加载时：之前的占用作废 */
  resetLeases: () => invoke<void>("reset_leases"),
  cancelQuery: (connId: string, database: Db, tag: string) => invoke<void>("cancel_query", { connId, database, tag }),
  /** 编辑器补全：库里每张表的列名 */
  completionSchema: (connId: string, database: Db) =>
    invoke<{ schema: string; name: string; columns: string[] }[]>("completion_schema", { connId, database }),
  listDatabases: (connId: string) => invoke<DatabaseList>("list_databases", { connId }),
  listSchemas: (connId: string, database: Db) => invoke<SchemaInfo[]>("list_schemas", { connId, database }),
  listTables: (connId: string, database: Db, schema: string) =>
    invoke<TableInfo[]>("list_tables", { connId, database, schema }),
  tableStructure: (connId: string, database: Db, schema: string, table: string) =>
    invoke<TableStructure>("table_structure", { connId, database, schema, table }),
  browseTable: (connId: string, database: Db, request: BrowseRequest, onEvent: (e: QueryEvent) => void, tag: string) =>
    invoke<{ summary: QuerySummary; sql: string }>("browse_table", { connId, database, request, onEvent: channel(onEvent), tag }),
  countRows: (connId: string, database: Db, schema: string, table: string, filters: Filter[]) =>
    invoke<number>("count_rows", { connId, database, schema, table, filters }),
  estimateRows: (connId: string, database: Db, schema: string, table: string, filters: Filter[]) =>
    invoke<number | null>("estimate_rows", { connId, database, schema, table, filters }),
  fetchRow: (resultId: string, index: number) => invoke<Cell[]>("fetch_row", { resultId, index }),
  /** 弹出保存对话框写文本文件；取消时返回 null */
  saveTextFile: (fileName: string, content: string) => invoke<string | null>("save_text_file", { fileName, content }),
  /** maxChars：单元格最多取多少字符，不给时按表格显示截断（查找要用完整的值） */
  fetchRows: (resultId: string, offset: number, limit: number, maxChars?: number) =>
    invoke<Cell[][]>("fetch_rows", { resultId, offset, limit, maxChars: maxChars ?? null }),
  closeResult: (resultId: string) => invoke<void>("close_result", { resultId }),
  // Redis：db 为库号字符串，null 用连接里的默认库
  redisOverview: (connId: string) => invoke<RedisOverview>("redis_overview", { connId }),
  redisScan: (connId: string, db: Db, cursor: string, pattern: string, count: number, kind: string | null) =>
    invoke<ScanPage>("redis_scan", { connId, db, cursor, pattern, count, kind }),
  redisRead: (connId: string, db: Db, key: string) => invoke<RedisKeyDetail>("redis_read", { connId, db, key }),
  redisCommand: (connId: string, db: Db, line: string) => invoke<string>("redis_command", { connId, db, line }),
  redisEdit: (connId: string, db: Db, edit: RedisEdit) => invoke<void>("redis_edit", { connId, db, edit }),
  historyAdd: (input: HistoryInput) => invoke<HistoryEntry | null>("history_add", { input }),
  historyList: (query: { q: string; status: HistoryFilter; connId: string | null }) =>
    invoke<HistoryPage>("history_list", { query }),
  historySetSaved: (id: string, saved: boolean) => invoke<void>("history_set_saved", { id, saved }),
  historyDelete: (id: string) => invoke<void>("history_delete", { id }),
  historyClear: () => invoke<void>("history_clear"),
  // AI（MCP）访问
  aiOverview: () => invoke<AiOverview>("ai_overview"),
  aiSetEnabled: (enabled: boolean) => invoke<void>("ai_set_enabled", { enabled }),
  aiSetRecordHistory: (on: boolean) => invoke<void>("ai_set_record_history", { on }),
  aiSetOnePassword: (on: boolean) => invoke<void>("ai_set_onepassword", { on }),
  aiSetOrganize: (on: boolean) => invoke<void>("ai_set_organize", { on }),
  aiSetAccess: (connId: string, access: boolean) => invoke<void>("ai_set_access", { connId, access }),
  aiRules: (connId: string) => invoke<AiPolicy>("ai_rules", { connId }),
  aiTableRules: (connId: string, database: Db, schema: string, table: string) =>
    invoke<AiTableRules>("ai_table_rules", { connId, database, schema, table }),
  aiSetLevel: (connId: string, table: AiTableRef, level: AiLevel) => invoke<void>("ai_set_level", { connId, table, level }),
  aiSetField: (connId: string, table: AiTableRef, column: string, sensitive: boolean, kind: AiKind | null = null) =>
    invoke<void>("ai_set_field", { connId, table, column, sensitive, kind }),
  /** 整个应用的内存：主进程加 WebView 进程 */
  appMemory: () => invoke<AppMemory>("app_memory"),
  editPreview: (connId: string, database: Db, edit: TableEdit) =>
    invoke<EditStatement[]>("edit_preview", { connId, database, edit }),
  editApply: (connId: string, database: Db, edit: TableEdit) => invoke<ApplyResult>("edit_apply", { connId, database, edit }),
  exportPreview: (source: ExportSource, spec: ExportSpec) => invoke<ExportPreview>("export_preview", { source, spec }),
  /** path 为 null 时复制到剪贴板 */
  exportRun: (source: ExportSource, spec: ExportSpec, path: string | null, onEvent: (e: ExportEvent) => void) => {
    const ch = new Channel<ExportEvent>();
    ch.onmessage = onEvent;
    return invoke<ExportResult>("export_run", { source, spec, path, onEvent: ch });
  },
  exportCancel: (jobId: string) => invoke<void>("export_cancel", { jobId }),
  /** 保存对话框，默认在「下载」文件夹；取消时返回 null */
  exportPickPath: (fileName: string, ext: string) => invoke<string | null>("export_pick_path", { fileName, ext }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  /** 表设计器：table 为 null 时是新建表 */
  tableDesign: (connId: string, database: Db, schema: string, table: string | null) =>
    invoke<TableDesign>("table_design", { connId, database, schema, table }),
  /** 执行 DDL：PG 一个事务，MySQL 逐条（失败时停在那一条） */
  ddlApply: (connId: string, database: Db, statements: string[]) => invoke<ApplyResult>("ddl_apply", { connId, database, statements }),
  /** 由后端写剪贴板：异步拿到数据后 WebView 自己写会被拒绝 */
  clipboardWrite: (text: string) => invoke<void>("clipboard_write", { text }),
  clipboardRead: () => invoke<string>("clipboard_read"),
  // MongoDB：文档用 Canonical Extended JSON 传递
  mongoOverview: (connId: string) => invoke<MongoTopology>("mongo_overview", { connId }),
  mongoDatabases: (connId: string) => invoke<MongoDbInfo[]>("mongo_databases", { connId }),
  mongoCollections: (connId: string, database: string) => invoke<MongoCollInfo[]>("mongo_collections", { connId, database }),
  mongoStats: (connId: string, database: string, collection: string) =>
    invoke<MongoStats>("mongo_stats", { connId, database, collection }),
  mongoFind: (connId: string, database: string, collection: string, request: MongoFindRequest) =>
    invoke<MongoFindResult>("mongo_find", { connId, database, collection, request }),
  mongoUpdate: (connId: string, database: string, collection: string, id: EJson, update: EJson) =>
    invoke<{ matched: number; modified: number }>("mongo_update", { connId, database, collection, id, update }),
  mongoAggregate: (
    connId: string,
    database: string,
    collection: string,
    stages: { stage: EJson; enabled: boolean }[],
    selected: number,
    sample: number,
    limit: number,
  ) => invoke<MongoAggPreview>("mongo_aggregate", { connId, database, collection, stages, selected, sample, limit }),
  mongoIndexes: (connId: string, database: string, collection: string) =>
    invoke<MongoIndex[]>("mongo_indexes", { connId, database, collection }),
  mongoSchema: (connId: string, database: string, collection: string, sample: number) =>
    invoke<MongoSchema>("mongo_schema", { connId, database, collection, sample }),
  /** 有新版本时返回版本信息，已是最新时返回 null */
  updateCheck: (channel: "stable" | "beta") => invoke<UpdateInfo | null>("update_check", { channel }),
  /** 后台下载上次检查到的更新（会校验签名）；取消时以 "cancelled" 失败 */
  updateDownload: (onEvent: (e: DownloadEvent) => void) => {
    const ch = new Channel<DownloadEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("update_download", { onEvent: ch });
  },
  updateCancel: () => invoke<void>("update_cancel"),
  /** restart 为 false 时只替换应用，下次启动生效 */
  updateInstall: (restart: boolean) => invoke<void>("update_install", { restart }),
  appRestart: () => invoke<void>("app_restart"),
  appInfo: () => invoke<AppInfo>("app_info"),
  /** 用系统浏览器打开本仓库的页面（只允许 github.com/Mulmoware/Mooring 下的链接） */
  openRepoUrl: (url: string) => invoke<void>("open_repo_url", { url }),
};
