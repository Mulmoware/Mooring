/** 只读展示用的 SQL 着色（DDL、查询历史）。编辑器里的着色由 CodeMirror 负责。 */
const KW =
  /^(BEGIN|COMMIT|ROLLBACK|INSERT|INTO|VALUES|CREATE|TABLE|VIEW|MATERIALIZED|NOT|NULL|DEFAULT|CONSTRAINT|PRIMARY|KEY|FOREIGN|REFERENCES|INDEX|UNIQUE|ON|WHERE|DESC|ASC|USING|COMMENT|IS|COLUMN|CHECK|SELECT|FROM|AS|AND|OR|JOIN|LEFT|INNER|GROUP|BY|ORDER|DELETE|UPDATE|CASCADE|RESTRICT|SET|NO|ACTION|INCLUDE|EXCLUDE|WITH|IN|IF|EXISTS|AUTO_INCREMENT|ENGINE|CHARSET|CHARACTER|COLLATE|ROW_FORMAT|ALTER|OWNER|TO|GRANT|SEQUENCE|OWNED|GENERATED|ALWAYS|IDENTITY|STORED|VIRTUAL|ONLY|ALGORITHM|DEFINER|SECURITY|INCREMENT|START|CACHE|CYCLE|DROP|ADD|RENAME|CHANGE|MODIFY|TYPE|CONVERT|INSTANT|INVISIBLE|IGNORE|CONFLICT|NOTHING|false|true)$/i;
const TY =
  /^(bigint|integer|int|smallint|tinyint|mediumint|unsigned|numeric|decimal|real|double|float|precision|varchar|character|varying|char|text|longtext|mediumtext|tinytext|jsonb|json|uuid|boolean|bool|bytea|blob|longblob|binary|varbinary|bit|enum|date|time|timestamp|timestamptz|datetime|year|with|zone|without|serial|bigserial|inet|interval|regclass|btree|gin|gist|hash|brin)$/i;
const FN = /^(nextval|now|CURRENT_TIMESTAMP|setval|set_config)$/i;

/** 简单的 SQL 着色：反引号和双引号里的标识符不着色 */
export function highlight(text: string) {
  if (/^\s*--/.test(text)) return <span className="text-cm">{text}</span>;
  const parts = text.match(/`[^`]*`?|'(?:[^']|'')*'?|"[^"]*"?|\b\d+(?:\.\d+)?\b|[A-Za-z_][A-Za-z_0-9$]*|[^A-Za-z_'"`\d]+/g) ?? [];
  let pos = 0;
  return parts.map((x, i) => {
    pos += x.length;
    const cls =
      x[0] === "'"
        ? "text-st"
        : /^\d/.test(x)
          ? "text-nu"
          : KW.test(x)
            ? "text-kw"
            : TY.test(x)
              ? "text-fn"
              : FN.test(x) || (/^[A-Za-z_]/.test(x) && text.slice(pos).startsWith("("))
                ? "text-fn"
                : "";
    return (
      <span key={i} className={cls}>
        {x}
      </span>
    );
  });
}
