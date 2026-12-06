/**
 * 表设计器：按草稿生成 DDL 和执行前检查（纯函数）。
 * 生成的语句就是执行的语句，预览和执行一致。
 */
import type { DesignColumn, Engine, TableDesign } from "@/lib/types";
import type { MessageKey } from "@/i18n";

export type ColStatus = "keep" | "new" | "drop";

export interface DCol {
  /** React key，新增时递增 */
  key: number;
  name: string;
  type: string;
  nullable: boolean;
  pk: boolean;
  /** 默认值的 SQL 写法；空字符串表示没有 */
  def: string;
  comment: string;
  status: ColStatus;
  /** 已有字段的原定义 */
  orig?: DesignColumn;
}

export interface TableOpts {
  engine: string;
  charset: string;
  collation: string;
}

export interface Draft {
  mode: "alter" | "create";
  name: string;
  cols: DCol[];
  opts: TableOpts;
}

export interface Ctx {
  engine: Engine;
  schema: string;
  design: TableDesign;
  /** 修改表时的原表名 */
  origName: string | null;
}

let keySeq = 0;
export const nextKey = () => ++keySeq;

const IDENTITY = /^GENERATED\s+(ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY$/i;

const PG_RESERVED = new Set(
  `all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or order outer overlaps placing primary references returning right select session_user similar some symmetric system_user table tablesample then to trailing true union unique user using variadic verbose when where window with`.split(
    " ",
  ),
);
/** MySQL 8 的常见保留字（检查用；建表语句里总是加反引号，不受影响） */
const MY_RESERVED = new Set(
  `add all alter analyze and as asc before between bigint binary blob both by call cascade case change char character check collate column condition constraint continue convert create cross cube current_date current_time current_timestamp current_user database databases default delayed delete desc describe distinct div double drop dual each else elseif empty except exists exit explain false fetch float for force foreign from fulltext function generated get grant group grouping groups having if ignore in index infile inner insert int integer interval into is iterate join key keys kill lag lateral lead leading leave left like limit linear lines load lock long loop match mod modifies natural not null numeric of on optimize option or order out outer over partition precision primary procedure purge range rank read reads real recursive references regexp release rename repeat replace require resignal restrict return revoke right rlike row rows schema schemas select separator set show signal spatial sql ssl starting stored straight_join system table terminated then to trailing trigger true undo union unique unlock unsigned update usage use using values varchar varying virtual when where while window with write xor zerofill`.split(
    " ",
  ),
);

export function ident(engine: Engine, n: string) {
  if (engine === "mysql") return "`" + n.replace(/`/g, "``") + "`";
  return /^[a-z_][a-z0-9_$]*$/.test(n) && !PG_RESERVED.has(n) ? n : '"' + n.replace(/"/g, '""') + '"';
}

export function literal(ctx: Ctx, s: string) {
  let v = s.replace(/'/g, "''");
  if (ctx.engine === "mysql" && ctx.design.backslash) v = v.replace(/\\/g, "\\\\");
  return `'${v}'`;
}

const tableRef = (ctx: Ctx, name: string) => `${ident(ctx.engine, ctx.schema)}.${ident(ctx.engine, name)}`;

/** 把原字段变成草稿行 */
export function fromDesign(c: DesignColumn): DCol {
  return { key: nextKey(), name: c.name, type: c.typeSql, nullable: c.nullable, pk: c.pk, def: c.defaultSql ?? "", comment: c.comment, status: "keep", orig: c };
}

export function newColumn(engine: Engine, init: Partial<DCol> = {}): DCol {
  return {
    key: nextKey(),
    name: "new_column",
    type: engine === "mysql" ? "varchar(255)" : "text",
    nullable: true,
    pk: false,
    def: "",
    comment: "",
    status: "new",
    ...init,
  };
}

/** 新建表的初始字段：自增主键 + 创建时间 */
export function createDraft(engine: Engine, design: TableDesign): Draft {
  const my = engine === "mysql";
  return {
    mode: "create",
    name: "new_table",
    cols: [
      newColumn(engine, { name: "id", type: my ? "bigint unsigned" : "bigserial", nullable: false, pk: true, def: my ? "AUTO_INCREMENT" : "" }),
      newColumn(engine, { name: "created_at", type: my ? "datetime" : "timestamptz", nullable: false, def: my ? "CURRENT_TIMESTAMP" : "now()" }),
    ],
    opts: defaultOpts(design),
  };
}

export function alterDraft(name: string, design: TableDesign): Draft {
  return {
    mode: "alter",
    name,
    cols: design.columns.map(fromDesign),
    opts: { engine: design.engine ?? "InnoDB", charset: design.charset ?? design.dbCharset, collation: design.collation ?? design.dbCollation },
  };
}

function defaultOpts(design: TableDesign): TableOpts {
  const engine = design.engines.includes("InnoDB") ? "InnoDB" : (design.engines[0] ?? "InnoDB");
  return { engine, charset: design.dbCharset, collation: design.dbCollation };
}

// ---------------- 字段定义 ----------------

type ColView = { name: string; type: string; nullable: boolean; def: string; comment: string; extra: string | null; generated: boolean };
const cur = (c: DCol): ColView => ({ name: c.name, type: c.type, nullable: c.nullable, def: c.def, comment: c.comment, extra: c.orig?.extra ?? null, generated: !!c.orig?.generated });
const orig = (c: DCol): ColView => {
  const o = c.orig!;
  return { name: o.name, type: o.typeSql, nullable: o.nullable, def: o.defaultSql ?? "", comment: o.comment, extra: o.extra, generated: o.generated };
};

/** 一个字段的定义（CREATE TABLE、MySQL 的 ADD / MODIFY / CHANGE） */
function colDef(ctx: Ctx, c: ColView) {
  const my = ctx.engine === "mysql";
  let s = `${ident(ctx.engine, c.name)} ${c.type.trim()}`;
  if (c.generated && c.extra) {
    // 生成列：表达式紧跟类型
    s += ` ${c.extra}`;
    s += c.nullable ? "" : " NOT NULL";
  } else {
    s += c.nullable ? (my ? " NULL" : "") : " NOT NULL";
    const d = c.def.trim();
    if (my && /^AUTO_INCREMENT$/i.test(d)) s += " AUTO_INCREMENT";
    else if (!my && IDENTITY.test(d)) s += ` ${d}`;
    else if (d) s += ` DEFAULT ${d}`;
    if (my && c.extra) s += ` ${c.extra}`;
  }
  if (my && c.comment) s += ` COMMENT ${literal(ctx, c.comment)}`;
  return s;
}

/** 完整的建表语句（新建、「修改后的完整 DDL」、「原来的 DDL」） */
export function fullDdl(ctx: Ctx, name: string, cols: ColView[], pks: string[], opts: TableOpts | null): string[] {
  const my = ctx.engine === "mysql";
  const t = tableRef(ctx, name);
  const lines = [`CREATE TABLE ${t} (`];
  cols.forEach((c, i) => lines.push(`  ${colDef(ctx, c)}${i < cols.length - 1 || pks.length ? "," : ""}`));
  const pkCols = pks.map((p) => ident(ctx.engine, p)).join(", ");
  if (pks.length) lines.push(my ? `  PRIMARY KEY (${pkCols})` : `  CONSTRAINT ${ident(ctx.engine, `${name}_pkey`)} PRIMARY KEY (${pkCols})`);
  lines.push(my && opts ? `) ENGINE=${opts.engine} DEFAULT CHARSET=${opts.charset} COLLATE=${opts.collation};` : ");");
  if (!my)
    for (const c of cols) if (c.comment) lines.push(`COMMENT ON COLUMN ${t}.${ident(ctx.engine, c.name)} IS ${literal(ctx, c.comment)};`);
  return lines;
}

// ---------------- 变更语句 ----------------

const live = (d: Draft) => d.cols.filter((c) => c.status !== "drop");

function pkChanged(d: Draft) {
  const before = d.cols.filter((c) => c.status !== "new" && c.orig?.pk).map((c) => c.key);
  const after = live(d).filter((c) => c.pk).map((c) => c.key);
  return before.length !== after.length || before.some((k) => !after.includes(k));
}

/** 要执行的语句（不带分号）。新建表：建表语句（PG 再加字段注释）；修改表：按设计稿的顺序生成 */
export function statements(ctx: Ctx, d: Draft): string[] {
  const my = ctx.engine === "mysql";
  const cols = live(d);
  const strip = (s: string) => s.replace(/;$/, "");
  if (d.mode === "create") {
    const ddl = fullDdl(ctx, d.name.trim(), cols.map(cur), cols.filter((c) => c.pk).map((c) => c.name), d.opts);
    // 建表语句是前面那些行，后面每行一条 COMMENT
    const end = ddl.findIndex((l) => l.startsWith(")"));
    return [ddl.slice(0, end + 1).join("\n").replace(/;$/, ""), ...ddl.slice(end + 1).map(strip)];
  }

  const t = tableRef(ctx, ctx.origName!);
  const alter = `ALTER TABLE ${t}`;
  const out: string[] = [];
  const q = (n: string) => ident(ctx.engine, n);
  const pkChange = pkChanged(d);
  const hadPk = d.cols.some((c) => c.status !== "new" && c.orig?.pk);

  // PG：先删主键约束，改完字段再加。MySQL：放到最后一条里同时 DROP 和 ADD，
  // 因为自增列必须一直在某个索引里，单独 DROP PRIMARY KEY 会失败
  if (pkChange && hadPk && !my) out.push(`${alter} DROP CONSTRAINT ${q(ctx.design.pkName ?? `${ctx.origName}_pkey`)}`);

  for (const c of d.cols) {
    if (c.status === "drop") {
      out.push(`${alter} DROP COLUMN ${q(c.orig!.name)}`);
      continue;
    }
    if (c.status === "new") {
      // 不写 ALGORITHM=INSTANT：MySQL 能秒加时本来就会用 INSTANT；写明了反而在不能秒加的表上直接报错
      out.push(`${alter} ADD COLUMN ${colDef(ctx, cur(c))}`);
      if (!my && c.comment) out.push(`COMMENT ON COLUMN ${t}.${q(c.name)} IS ${literal(ctx, c.comment)}`);
      continue;
    }
    const o = orig(c);
    const nameCh = c.name !== o.name;
    const typeCh = c.type.trim() !== o.type;
    const nullCh = c.nullable !== o.nullable;
    const defCh = c.def.trim() !== o.def;
    const cmCh = c.comment !== o.comment;
    if (my) {
      if (nameCh) out.push(`${alter} CHANGE COLUMN ${q(o.name)} ${colDef(ctx, cur(c))}`);
      else if (typeCh || nullCh || defCh || cmCh) out.push(`${alter} MODIFY COLUMN ${colDef(ctx, cur(c))}`);
      continue;
    }
    const n = q(c.name);
    if (nameCh) out.push(`${alter} RENAME COLUMN ${q(o.name)} TO ${n}`);
    if (typeCh) {
      const castType = c.type.trim().replace(/\s+COLLATE\s+.*$/i, "");
      out.push(`${alter} ALTER COLUMN ${n} TYPE ${c.type.trim()} USING ${n}::${castType}`);
    }
    if (nullCh) out.push(`${alter} ALTER COLUMN ${n} ${c.nullable ? "DROP" : "SET"} NOT NULL`);
    if (defCh) {
      const was = IDENTITY.exec(o.def);
      const now = IDENTITY.exec(c.def.trim());
      if (was && now) out.push(`${alter} ALTER COLUMN ${n} SET GENERATED ${now[1].toUpperCase().replace(/\s+/, " ")}`);
      else if (was) {
        out.push(`${alter} ALTER COLUMN ${n} DROP IDENTITY`);
        if (c.def.trim()) out.push(`${alter} ALTER COLUMN ${n} SET DEFAULT ${c.def.trim()}`);
      } else if (now) {
        if (o.def) out.push(`${alter} ALTER COLUMN ${n} DROP DEFAULT`);
        out.push(`${alter} ALTER COLUMN ${n} ADD ${c.def.trim()}`);
      } else out.push(`${alter} ALTER COLUMN ${n} ${c.def.trim() ? `SET DEFAULT ${c.def.trim()}` : "DROP DEFAULT"}`);
    }
    if (cmCh) out.push(`COMMENT ON COLUMN ${t}.${n} IS ${c.comment ? literal(ctx, c.comment) : "NULL"}`);
  }

  if (pkChange) {
    const pks = cols.filter((c) => c.pk).map((c) => q(c.name));
    const add = pks.length ? `ADD PRIMARY KEY (${pks.join(", ")})` : null;
    if (my) {
      // 原主键的字段全被删掉时，主键已经跟着没了
      const oldPk = d.cols.filter((c) => c.status !== "new" && c.orig?.pk);
      const stillThere = hadPk && oldPk.some((c) => c.status !== "drop");
      const parts = [stillThere ? "DROP PRIMARY KEY" : null, add].filter(Boolean);
      if (parts.length) out.push(`${alter} ${parts.join(", ")}`);
    } else if (add) out.push(`${alter} ${add}`);
  }
  if (my) {
    const d0 = ctx.design;
    if (d.opts.charset !== (d0.charset ?? "") || d.opts.collation !== (d0.collation ?? ""))
      out.push(`${alter} CONVERT TO CHARACTER SET ${d.opts.charset} COLLATE ${d.opts.collation}`);
    if (d.opts.engine !== (d0.engine ?? "")) out.push(`${alter} ENGINE=${d.opts.engine}`);
  }
  const newName = d.name.trim();
  // MySQL 的新表名要带库名，否则会改到默认库（没有默认库时直接报错）；PG 的 RENAME TO 不能带 schema
  if (newName && newName !== ctx.origName) out.push(`${alter} RENAME TO ${my ? tableRef(ctx, newName) : q(newName)}`);
  return out;
}

/** 「原来的 DDL」 */
export function origDdl(ctx: Ctx, d: Draft) {
  const old = d.cols.filter((c) => c.status !== "new");
  const d0 = ctx.design;
  return fullDdl(
    ctx,
    ctx.origName!,
    old.map(orig),
    old.filter((c) => c.orig!.pk).map((c) => c.orig!.name),
    { engine: d0.engine ?? "", charset: d0.charset ?? "", collation: d0.collation ?? "" },
  );
}

/** 「修改后的完整 DDL」 */
export function newDdl(ctx: Ctx, d: Draft) {
  const cols = live(d);
  return fullDdl(ctx, d.name.trim() || ctx.origName || "", cols.map(cur), cols.filter((c) => c.pk).map((c) => c.name), d.opts);
}

// ---------------- 执行前检查 ----------------

export type Level = "block" | "danger" | "warn" | "tip" | "ok";
export interface Check {
  level: Level;
  key: MessageKey;
  params?: Record<string, string | number>;
}

const LEVEL_ORDER: Record<Level, number> = { block: 0, danger: 1, warn: 2, tip: 3, ok: 4 };
const NAME_OK = /^[a-z_][a-z0-9_]*$/;

export function checks(ctx: Ctx, d: Draft): Check[] {
  const my = ctx.engine === "mysql";
  const out: Check[] = [];
  const add = (level: Level, key: MessageKey, params?: Check["params"]) => out.push({ level, key, params });
  const cols = live(d);
  const alter = d.mode === "alter";
  const rows = ctx.design.rows;

  const tname = d.name.trim();
  if (!tname) add("block", "designer.chk.noTable");
  if (!cols.length) add("block", "designer.chk.noColumns");
  const seen = new Set<string>();
  for (const c of cols) {
    const n = c.name.trim();
    if (!n) add("block", "designer.chk.emptyName");
    else if (seen.has(n.toLowerCase())) add("block", "designer.chk.dupName", { name: n });
    seen.add(n.toLowerCase());
    if (!c.type.trim()) add("block", "designer.chk.emptyType", { name: n || "?" });
  }

  if (alter) {
    for (const c of d.cols) {
      if (c.status === "drop") {
        add("danger", "designer.chk.drop", { name: c.orig!.name });
        continue;
      }
      if (c.status === "new") {
        if (!c.nullable && !c.def.trim() && rows !== 0) {
          if (my) add("warn", "designer.chk.notNullMy", { name: c.name });
          else add("block", "designer.chk.notNullPg", { name: c.name });
        }
        continue;
      }
      const o = c.orig!;
      if (c.type.trim() !== o.typeSql) {
        const key = rows === null ? "designer.chk.retype" : rows < 100_000 ? "designer.chk.retypeSmall" : "designer.chk.retypeBig";
        add("warn", key, { name: c.name, from: o.typeSql, to: c.type.trim(), rows: rows ?? 0 });
      }
      if (c.name !== o.name) add("warn", "designer.chk.rename", { from: o.name, to: c.name });
    }
    if (pkChanged(d)) add("warn", "designer.chk.pkChange");
    if (tname && ctx.origName && tname !== ctx.origName) add("warn", "designer.chk.renameTable", { from: ctx.origName, to: tname });
    if (my && (d.opts.charset !== ctx.design.charset || d.opts.collation !== ctx.design.collation)) add("warn", "designer.chk.convert");
  }

  if (my) {
    const db = ctx.design;
    if (d.opts.charset === "utf8" || d.opts.charset === "utf8mb3") {
      if (db.dbCharset === "utf8mb4") add("warn", "designer.chk.utf8", { db: db.dbCharset });
      else add("warn", "designer.chk.utf8Plain");
    }
    else if (d.opts.charset === "latin1") add("danger", "designer.chk.latin1");
    if (d.opts.collation && db.dbCollation && d.opts.collation !== db.dbCollation)
      add("warn", "designer.chk.collation", { co: d.opts.collation, db: db.dbCollation });
    if (d.opts.engine === "MyISAM") add("danger", "designer.chk.myisam");
    for (const c of cols) {
      const m = /CHARACTER SET\s+(\w+)/i.exec(c.type);
      if (m && m[1].toLowerCase() !== d.opts.charset.toLowerCase()) add("warn", "designer.chk.colCharset", { name: c.name, cs: m[1], table: d.opts.charset });
      if (/^varchar\s*$/i.test(c.type.trim())) add("block", "designer.chk.varchar", { name: c.name });
    }
  }
  if (!cols.some((c) => c.pk)) add("warn", my ? "designer.chk.noPkMy" : "designer.chk.noPkPg");
  for (const c of cols) {
    const n = c.name.trim();
    if (/^(float|double|real)/i.test(c.type.trim()) && /(amount|price|balance|fee|money|cost)/i.test(n))
      add("warn", "designer.chk.money", { name: n, type: c.type.trim(), better: my ? "decimal(18,2)" : "numeric(18,2)" });
    if (n && (my ? MY_RESERVED : PG_RESERVED).has(n.toLowerCase())) add("warn", "designer.chk.reserved", { name: n });
    if (n && !NAME_OK.test(n)) add("tip", "designer.chk.naming", { name: n });
    if (!my && /^timestamp(\s*\(\d\))?(\s+without\s+time\s+zone)?$/i.test(c.type.trim())) add("tip", "designer.chk.timestamptz", { name: n });
    if (/_id$/.test(n) && !c.pk && (c.status === "new" || !alter)) add("tip", "designer.chk.index", { name: n });
  }
  if (tname && !NAME_OK.test(tname)) add("tip", "designer.chk.tableNaming");

  if (!out.length) add("ok", "designer.chk.ok");
  return out.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
}

/** 和数据库默认不一样、值得注意的行（完整 DDL 里加底色） */
export function flagged(ctx: Ctx, line: string) {
  const db = ctx.design;
  if (ctx.engine === "mysql") {
    const cs = /CHARSET=(\w+)/.exec(line);
    const co = /COLLATE=(\w+)/.exec(line);
    if ((cs && cs[1] !== db.dbCharset) || (co && co[1] !== db.dbCollation)) return true;
  }
  if (/\bfloat\b|\bdouble\b/i.test(line)) return true;
  return ctx.engine !== "mysql" && /\btimestamp\b(?!tz| with time zone)/i.test(line);
}

/** 字段这一行是否改过（底色） */
export function rowState(d: Draft, c: DCol): "drop" | "new" | "mod" | null {
  if (c.status === "drop") return "drop";
  if (d.mode === "alter" && c.status === "new") return "new";
  if (d.mode !== "alter" || !c.orig) return null;
  const o = c.orig;
  return c.name !== o.name || c.type.trim() !== o.typeSql || c.nullable !== o.nullable || c.def.trim() !== (o.defaultSql ?? "") || c.comment !== o.comment || c.pk !== o.pk
    ? "mod"
    : null;
}

/** 常见类型，类型输入框的候选 */
export const TYPE_HINTS: Record<"mysql" | "postgres", string[]> = {
  mysql: ["bigint unsigned", "bigint", "int", "tinyint", "tinyint(1)", "decimal(18,2)", "varchar(255)", "varchar(64)", "char(36)", "text", "json", "datetime", "datetime(3)", "timestamp", "date", "blob", "enum('a','b')"],
  postgres: ["bigint", "bigserial", "integer", "smallint", "boolean", "numeric(18,2)", "text", "varchar(255)", "uuid", "jsonb", "timestamptz", "date", "bytea", "text[]"],
};
