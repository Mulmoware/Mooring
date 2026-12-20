/** 数据库类型；旧配置没有这个字段时按 postgres */
export type Engine = "postgres" | "mysql" | "redis" | "mongo";
export type Env = "local" | "dev" | "test" | "pre" | "prod";
export type SslMode = "disable" | "prefer" | "require" | "verify-full";

export interface ConnectionConfig {
  id: string;
  engine: Engine;
  name: string;
  group: string;
  env: Env;
  host: string;
  port: number;
  user: string;
  database: string;
  sslMode: SslMode;
  connectTimeout: number;
  queryTimeout: number;
  maxRows: number;
  readOnly: boolean;
  params: [string, string][];
  /** MongoDB：主机是 SRV 地址（mongodb+srv://） */
  srv?: boolean;
  /** 写操作执行前二次确认；没设置过（null）时生产、预发布确认 */
  confirmWrites?: boolean | null;
  /** 来自 1Password 的连接：主机、端口、用户名、数据库、密码以条目为准，这里的只是显示用的副本 */
  op?: OpRef | null;
}

/** 1Password 条目引用 */
export interface OpRef {
  account: string;
  vault: string;
  item: string;
  title: string;
  vaultName: string;
  /** 在本机钥匙串保存一份密码，启动后连接不用再找 1Password 授权 */
  persist?: boolean;
  /** 通过「关联整个保险库」自动加入，随保险库同步 */
  linkedVault?: boolean;
}

/** 关联的整个保险库 */
export interface LinkedVault {
  account: string;
  vault: string;
  vaultName: string;
  /** 自动加入的连接放进这个分组；留空用保险库名 */
  group: string;
  persist: boolean;
  /** 分组是关联时新建的（后端填）；取消关联后空了会删掉 */
  createdGroup?: boolean;
  pendingUnlink?: UnlinkMode;
}

export type SkipReason =
  | { reason: "unknownEngine" }
  | { reason: "invalid"; detail: Reason }
  | { reason: "failed"; error: AppError };

/** 一个保险库的同步结果 */
export interface VaultSync {
  account: string;
  vault: string;
  vaultName: string;
  added: { id: string; name: string }[];
  removed: string[];
  skipped: ({ title: string } & SkipReason)[];
  /** 保险库已不存在或没有访问权限：它的连接都已移除 */
  lostAccess: boolean;
  /** 读取失败，没有改动任何连接 */
  error: AppError | null;
}

/** 1Password CLI 的安装位置和版本；没找到时都为 null */
export interface OpStatus {
  path: string | null;
  version: string | null;
}

export interface OpAccount {
  id: string;
  url: string;
  email: string;
}

/** 取消关联保险库时自动加入的连接怎么处理 */
export type UnlinkMode = "detach" | "linkItems" | "delete";

export interface OpItemSummary {
  id: string;
  title: string;
  vault: string;
  vaultName: string;
  /** 服务器地址（1Password 列表里的附加信息） */
  host: string;
}

/** 选中 1Password 条目后填进表单的内容（不含密码） */
export interface OpPreview {
  source: OpRef;
  /** 认不出数据库类型时为 null */
  engine: Engine | null;
  host: string;
  port: number | null;
  user: string;
  database: string;
  sslMode: SslMode | null;
  params: [string, string][];
  srv: boolean;
  hasPassword: boolean;
  /** 按条目名、保险库名和主机猜的环境 */
  env: Env;
  /** 建议默认只读：生产环境或认不出环境的远程库 */
  readOnly: boolean;
}

export interface ConnectionInfo extends ConnectionConfig {
  connected: boolean;
  serverVersion: string | null;
}

export type ColumnKind = "number" | "bool" | "json" | "time" | "binary" | "text";

export interface Column {
  name: string;
  typeName: string;
  kind: ColumnKind;
}

export type QueryEvent =
  | { type: "started"; resultId: string; columns: Column[] }
  | { type: "progress"; rows: number };

export interface QuerySummary {
  resultId: string;
  columns: Column[];
  rows: number;
  truncated: boolean;
  elapsedMs: number;
  affected: number | null;
  returnsRows: boolean;
  /** 执行完后还在事务里（BEGIN 之后、MySQL autocommit = 0），修改要提交后才生效 */
  inTx: boolean;
}

export interface DbError {
  kind: "db";
  code: string;
  message: string;
  detail: string | null;
  hint: string | null;
  position: number | null;
}

export type Reason =
  | "nameRequired"
  | "hostRequired"
  | "userRequired"
  | "maxRowsZero"
  | "multipleStatements"
  | "emptySql"
  | "queryRunning"
  | "groupNameRequired"
  | "groupNotEmpty"
  | "groupNotFound"
  | "groupExists"
  | "readOnly"
  | "wrongEngine"
  | "noRowKey"
  | "rowNotMatched"
  | "badDocument"
  | "aggWrite"
  | "opNotInstalled"
  | "connectionChanged"
  | "vaultUnlinkPending"
  | "transactionLost"
  | "sessionBusy";

export type AppError =
  | DbError
  | { kind: "connection" | "tlsInit" | "keychain" | "onePassword" | "io" | "client"; message: string }
  | { kind: "invalid"; reason: Reason }
  | { kind: "unknownConnection" }
  | { kind: "unknownResult" };

export type Cell = string | null;

// ---------------- 元数据 ----------------

export interface DatabaseList {
  current: string;
  databases: string[];
}

export interface SchemaInfo {
  name: string;
  tables: number;
}

export type TableKind = "table" | "partitioned" | "view" | "matview" | "foreign";

export interface TableInfo {
  name: string;
  kind: TableKind;
  rows: number | null;
  comment: string | null;
}

export interface ColumnDef {
  name: string;
  typeName: string;
  notNull: boolean;
  default: string | null;
  comment: string | null;
  pk: boolean;
  fk: boolean;
  indexed: boolean;
}

export interface IndexDef {
  name: string;
  kind: "primary" | "unique" | "partial" | "normal";
  columns: string;
  predicate: string | null;
  sizeBytes: number | null;
  scans: number | null;
  definition: string;
  constraint: boolean;
}

export interface ForeignKey {
  name: string;
  fromSchema: string;
  fromTable: string;
  fromColumns: string[];
  toSchema: string;
  toTable: string;
  toColumns: string[];
  onDelete: "a" | "r" | "c" | "n" | "d";
  definition: string;
}

export interface TableStats {
  rows: number | null;
  tableBytes: number;
  indexBytes: number;
  liveTuples: number | null;
  deadTuples: number | null;
  lastVacuum: string | null;
  lastAnalyze: string | null;
  seqScans: number | null;
  idxScans: number | null;
}

export interface TableStructure {
  schema: string;
  name: string;
  kind: TableKind;
  comment: string | null;
  columns: ColumnDef[];
  indexes: IndexDef[];
  references: ForeignKey[];
  referencedBy: ForeignKey[];
  stats: TableStats;
  /** 完整（数据库原样）的 DDL */
  ddl: string;
  /** 同一份 DDL 拆成带规则标签的行，用来生成「初始化用」版本 */
  ddlLines: DdlLine[];
}

/** DDL 片段：tag 是所属规则；add 表示勾选规则时才加上（IF NOT EXISTS） */
export interface DdlPart {
  text: string;
  tag?: string;
  add?: boolean;
}

export interface DdlLine {
  /** 整行属于这条规则 */
  drop?: string;
  parts: DdlPart[];
}

export type FilterOp = "eq" | "ne" | "gt" | "ge" | "lt" | "le" | "contains" | "isnull" | "notnull" | "anycontains";

export interface Filter {
  column: string;
  op: FilterOp;
  value: string;
  /** anycontains：这些列里任意一列包含 value（表格里查找「在整张表里搜」） */
  columns?: string[];
}

export interface BrowseRequest {
  schema: string;
  table: string;
  filters: Filter[];
  sortColumn: string | null;
  sortDesc: boolean;
  limit: number;
  offset: number;
}

// ---------------- Redis ----------------

export interface RedisOverview {
  serverVersion: string;
  databases: number;
  keyspace: { index: number; keys: number }[];
  /** 字节；没权限读 INFO memory 时为 null */
  usedMemory: number | null;
  latencyMs: number;
}

export type RedisType = "string" | "hash" | "list" | "set" | "zset" | "stream" | (string & {});

export interface RedisKey {
  key: string;
  type: RedisType;
  /** 毫秒；-1 永久 */
  ttlMs: number;
}

export interface ScanPage {
  /** "0" 表示扫描结束 */
  cursor: string;
  keys: RedisKey[];
  total: number;
}

export interface RedisBytes {
  text: string;
  utf8: boolean;
  /** 非 UTF-8 时的十六进制 */
  hex: string | null;
}

export type RedisValue =
  | { type: "string"; value: RedisBytes; size: number; truncated: boolean }
  | { type: "hash"; fields: [RedisBytes, RedisBytes][] }
  | { type: "list"; items: RedisBytes[] }
  | { type: "set"; members: RedisBytes[] }
  | { type: "zset"; members: [RedisBytes, number][] }
  | { type: "stream"; entries: [string, [RedisBytes, RedisBytes][]][] }
  | { type: "other"; kind: string };

export interface RedisKeyDetail {
  key: string;
  ttlMs: number;
  encoding: string | null;
  memory: number | null;
  length: number;
  value: RedisValue;
  partial: boolean;
}

export type RedisEdit =
  | { op: "setString"; key: string; value: string; keepTtl: boolean }
  | { op: "hashSet"; key: string; field: string; value: string }
  | { op: "hashDel"; key: string; field: string }
  | { op: "delete"; key: string }
  | { op: "setTtl"; key: string; seconds: number | null };

export type RunStatus = "ok" | "err" | "cancel";

/** 一条查询历史，见 src-tauri/src/history.rs */
export interface HistoryEntry {
  id: string;
  /** Unix 毫秒 */
  at: number;
  connId: string;
  connName: string;
  engine: Engine;
  env: Env;
  database: string;
  sql: string;
  status: RunStatus;
  elapsedMs: number;
  rows?: number;
  affected?: number;
  error?: string;
  saved: boolean;
  /** 经 MCP 的 AI 执行的："AI · Claude Code" 之类 */
  source?: string;
  /** SQL 太长，只存了开头：不能再打开或插入 */
  truncated?: boolean;
}

export interface HistoryInput {
  connId: string;
  database?: string | null;
  sql: string;
  status: RunStatus;
  elapsedMs: number;
  rows?: number;
  affected?: number;
  error?: string;
}

export type HistoryFilter = "all" | "ok" | "fail" | "saved";

export interface HistoryPage {
  total: number;
  matched: number;
  items: HistoryEntry[];
}

// ---------------- 表数据编辑（见 src-tauri/src/edit.rs） ----------------

export type EditValue = { kind: "null" } | { kind: "default" } | { kind: "text"; value: string };

export interface TableEdit {
  schema: string;
  table: string;
  key: string[];
  numeric: string[];
  updates: { key: Cell[]; set: { column: string; value: EditValue }[] }[];
  inserts: { column: string; value: EditValue }[][];
  deletes: Cell[][];
}

export interface EditStatement {
  sql: string;
  oneRow: boolean;
}

export type ApplyResult =
  | { status: "ok"; counts: number[] }
  /** index：第几条语句失败（等于语句数时是 COMMIT 失败），已整体回滚 */
  | { status: "failed"; index: number; error: AppError };

// ---------------- 导出 ----------------

export type ExportFormat = "csv" | "json" | "xlsx" | "sql" | "md";
export type TextEncoding = "utf8-bom" | "utf8" | "gbk";

/** 各格式的选项放在一起；后端只看当前格式用得到的 */
export interface ExportSpec {
  format: ExportFormat;
  sep: string;
  encoding: TextEncoding;
  nullAs: string;
  header: boolean;
  safeFormulas: boolean;
  ndjson: boolean;
  indent: boolean;
  bigAsString: boolean;
  keepNulls: boolean;
  sheet: string;
  keepTimeText: boolean;
  freeze: boolean;
  numbers: boolean;
  table: string;
  batch: number;
  ddl: string | null;
  onConflict: boolean;
  mysql: boolean;
  align: boolean;
}

export type ExportSource =
  /** range：[start, end) 行，只导出选中的行 */
  | { kind: "result"; resultId: string; range?: [number, number] }
  | {
      kind: "table";
      connId: string;
      database: string | null;
      schema: string;
      table: string;
      filters: Filter[];
      sortColumn: string | null;
      sortDesc: boolean;
    };

export interface ExportPreview {
  columns: Column[];
  /** 前 3 行写出来的样子；Excel 为 null */
  text: string | null;
  bytesPerRow: number;
  rows: number | null;
}

export type ExportEvent = { type: "started"; jobId: string } | { type: "progress"; rows: number; bytes: number };

export interface ExportResult {
  rows: number;
  bytes: number;
  cancelled: boolean;
}

/** 整个应用的内存（字节）：和活动监视器 / 任务管理器的口径一致 */
export interface AppMemory {
  total: number;
  /** Rust 主进程（查询结果缓存在这里） */
  main: number;
  /** 界面所在的 WebView 进程（界面、GPU、网络） */
  webview: number;
  webviewProcesses: number;
  /** 缓存的查询结果（估算，算在主进程里） */
  results: number;
  resultSets: number;
  /** 有活动会话的连接个数 */
  connections: number;
}

// ---------------- 表设计器 ----------------

export interface DesignColumn {
  name: string;
  /** 完整类型：MySQL 带字段单独设置的字符集 / 排序规则，PG 带 COLLATE */
  typeSql: string;
  nullable: boolean;
  /** 默认值的 SQL 写法；MySQL 自增为 AUTO_INCREMENT，PG 标识列为 GENERATED … AS IDENTITY */
  defaultSql: string | null;
  comment: string;
  pk: boolean;
  /** MySQL 改字段时要原样带上的部分（ON UPDATE、生成列、INVISIBLE）；PG 生成列的表达式 */
  extra: string | null;
  /** 生成列：只能改名字和注释 */
  generated: boolean;
}

export interface TableDesign {
  columns: DesignColumn[];
  pkName: string | null;
  rows: number | null;
  engine: string | null;
  charset: string | null;
  collation: string | null;
  dbCharset: string;
  dbCollation: string;
  engines: string[];
  /** [排序规则, 字符集, 是否该字符集的默认] */
  collations: [string, string, boolean][];
  backslash: boolean;
}

// ---------------- MongoDB ----------------

/** Canonical Extended JSON：{"$oid": …}、{"$date": {"$numberLong": …}}、{"$numberInt": …} 等，类型不丢 */
export type EJson = unknown;
export type EJsonDoc = Record<string, EJson>;

export interface MongoTopology {
  kind: "standalone" | "replicaSet" | "sharded";
  setName: string | null;
  members: number;
  atlas: boolean;
  readPreference: string;
}

export interface MongoDbInfo {
  name: string;
  size: number | null;
  empty: boolean;
}

export interface MongoCollInfo {
  name: string;
  kind: "collection" | "view" | "timeseries";
  /** 估计的文档数；视图没有 */
  count: number | null;
}

export interface MongoStats {
  count: number | null;
  size: number | null;
  avgObjSize: number | null;
  storageSize: number | null;
  nindexes: number | null;
}

export interface MongoFindRequest {
  filter: EJson | null;
  projection: EJson | null;
  sort: EJson | null;
  limit: number;
  skip?: number;
}

export interface MongoFindResult {
  docs: EJsonDoc[];
  total: number | null;
  /** 没有筛选条件时总数是估计值 */
  estimated: boolean;
  elapsedMs: number;
  plan: { indexes: string[]; collscan: boolean } | null;
}

export interface MongoAggPreview {
  counts: (number | null)[];
  errors: (string | null)[];
  docs: EJsonDoc[];
  elapsedMs: number;
}

export interface MongoIndex {
  name: string;
  keys: EJson;
  unique: boolean;
  sparse: boolean;
  hidden: boolean;
  ttlSeconds: number | null;
  partial: EJson | null;
  size: number | null;
  ops: number | null;
  since: number | null;
}

export interface MongoSchemaField {
  path: string;
  present: number;
  types: [string, number][];
  values: [string, number][];
  arrayAvg: number | null;
}

export interface MongoSchema {
  sampled: number;
  fields: MongoSchemaField[];
}

/** 有新版本时 update_check 返回的信息 */
export interface UpdateInfo {
  version: string;
  current: string;
  notes: string | null;
  /** 发布时间（毫秒） */
  date: number | null;
  /** 更新包大小（字节） */
  size: number | null;
}

export type DownloadEvent = { kind: "progress"; got: number; total: number | null };

/** 关于页的版本信息 */
export interface AppInfo {
  version: string;
  /** 打包日期 YYYY.MM.DD */
  built: string;
  os: string;
  arch: string;
}

// ---------------- AI（MCP）访问 ----------------

/** 表对 AI 的级别：可查 / 只给结构 / 隐藏 */
export type AiLevel = "query" | "schema" | "hidden";
/** 敏感字段是谁标的：按名字规则、AI、用户 */
export type AiSource = "rule" | "ai" | "user";
/** 敏感数据类别：secret 整个隐藏，其他换成带前缀的固定代号 */
export type AiKind = "secret" | "phone" | "email" | "name" | "idNumber" | "bankCard" | "address" | "birthday" | "other";
export const AI_KINDS: AiKind[] = ["secret", "phone", "email", "name", "idNumber", "bankCard", "address", "birthday", "other"];

/** PostgreSQL：database 是实际库名；MySQL：database 为空、schema 是库名；MongoDB：schema 为空 */
export interface AiTableRef {
  database: string;
  schema: string;
  table: string;
}

export interface AiFieldRule extends AiTableRef {
  column: string;
  /** false：用户取消过，规则和 AI 不会再标回来 */
  sensitive: boolean;
  source: AiSource;
  /** 早期记录没有，后端按名字推断 */
  kind?: AiKind | null;
}

/** 按内容检测到、疑似敏感但还没决定的字段 */
export interface AiSuggestion extends AiTableRef {
  column: string;
  kind: AiKind;
}

export interface AiTableRule extends AiTableRef {
  level: AiLevel;
}

export interface AiPolicy {
  access: boolean;
  tables: AiTableRule[];
  fields: AiFieldRule[];
  suggestions: AiSuggestion[];
}

export interface AiOverview {
  enabled: boolean;
  /** 本平台的 MCP 支持：macOS 完整；其他类 Unix 要先开着 Mooring；Windows 还不支持 */
  platform: "supported" | "needsApp" | "unsupported";
  /** AI 的查询记进查询历史（和通用设置里的历史开关分开） */
  recordHistory: boolean;
  /** 允许 AI 列出 1Password 保险库、发起导入 */
  onepassword: boolean;
  /** 允许 AI 整理分组 */
  organize: boolean;
  /** AI 客户端要启动的程序和参数 */
  command: string;
  /** 路径靠不住：translocated（macOS 临时位置）、volume（dmg 或外接磁盘） */
  commandWarning: "translocated" | "volume" | null;
  args: string[];
  connections: { id: string; access: boolean; sensitive: number; restrictedTables: number; suggestions: number }[];
}

export interface AiTableRules {
  database: string;
  level: AiLevel;
  fields: AiFieldRule[];
  suggestions: AiSuggestion[];
}
