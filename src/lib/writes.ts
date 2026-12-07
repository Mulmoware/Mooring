/**
 * 判断一段 SQL / Redis 命令会不会改数据，用来决定生产环境要不要二次确认。
 * 宁可多问：认不出来的语句都按写操作处理。
 */

/** 去掉注释和字符串里的内容，只留关键字结构 */
function skeleton(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(--|#)[^\n]*/g, " ")
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""')
    .replace(/`[^`]*`/g, "``")
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''");
}

const READ = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "WITH", "VALUES", "TABLE", "USE", "HELP", "SET", "BEGIN", "START", "COMMIT", "ROLLBACK", "END", "PRAGMA"]);
const WRITE_WORD = /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|UPSERT|DROP|TRUNCATE|ALTER|CREATE|RENAME|GRANT|REVOKE)\b/;

function statementWrites(stmt: string): boolean {
  const s = stmt.trim().replace(/^\(+/, "").toUpperCase();
  if (!s) return false;
  const word = /^[A-Z_]+/.exec(s)?.[0] ?? "";
  if (!READ.has(word)) return true;
  switch (word) {
    // WITH … UPDATE / DELETE、EXPLAIN ANALYZE UPDATE 都会真的执行写操作
    case "WITH":
    case "EXPLAIN":
      return WRITE_WORD.test(s);
    // SELECT … INTO 新表（PG）、INTO OUTFILE（MySQL）、FOR UPDATE 加锁
    case "SELECT":
      return /\bINTO\b/.test(s) || /\bFOR\s+(UPDATE|NO\s+KEY\s+UPDATE)\b/.test(s);
    default:
      return false;
  }
}

/** 这段 SQL（可能多条）里有没有写操作 */
export function sqlWrites(sql: string): boolean {
  return skeleton(sql)
    .split(";")
    .some(statementWrites);
}

const REDIS_WRITE =
  /^(SET|SETEX|PSETEX|SETNX|SETRANGE|SETBIT|MSET|MSETNX|APPEND|GETSET|GETDEL|GETEX|INCR|INCRBY|INCRBYFLOAT|DECR|DECRBY|DEL|UNLINK|EXPIRE|PEXPIRE|EXPIREAT|PEXPIREAT|PERSIST|RENAME|RENAMENX|COPY|MOVE|RESTORE|MIGRATE|SWAPDB|FLUSHDB|FLUSHALL|HSET|HSETNX|HMSET|HDEL|HINCRBY|HINCRBYFLOAT|HEXPIRE|HPEXPIRE|HPERSIST|LPUSH|LPUSHX|RPUSH|RPUSHX|LPOP|RPOP|LSET|LREM|LTRIM|LINSERT|LMOVE|BLMOVE|RPOPLPUSH|BRPOPLPUSH|BLPOP|BRPOP|LMPOP|BLMPOP|SADD|SREM|SPOP|SMOVE|SINTERSTORE|SUNIONSTORE|SDIFFSTORE|ZADD|ZREM|ZINCRBY|ZPOPMIN|ZPOPMAX|BZPOPMIN|BZPOPMAX|ZMPOP|BZMPOP|ZREMRANGEBYSCORE|ZREMRANGEBYRANK|ZREMRANGEBYLEX|ZRANGESTORE|ZINTERSTORE|ZUNIONSTORE|ZDIFFSTORE|XADD|XDEL|XTRIM|XGROUP|XACK|XCLAIM|XAUTOCLAIM|PFADD|PFMERGE|GEOADD|GEORADIUS|GEORADIUSBYMEMBER|GEOSEARCHSTORE|BITOP|BITFIELD|SORT|EVAL|EVALSHA|EVAL_RO|FCALL|FUNCTION|SCRIPT|CONFIG|DEBUG|SHUTDOWN|JSON\.SET|JSON\.DEL)$/i;

/** Redis 控制台的命令会不会改数据 */
export function redisWrites(line: string): boolean {
  const name = line.trim().split(/\s+/)[0] ?? "";
  if (/^(CONFIG|SCRIPT|FUNCTION)$/i.test(name)) {
    const sub = line.trim().split(/\s+/)[1]?.toUpperCase() ?? "";
    return !["GET", "EXISTS", "LIST", "DUMP", "STATS", "HELP"].includes(sub);
  }
  if (/^EVAL_RO$/i.test(name)) return false;
  return REDIS_WRITE.test(name);
}
