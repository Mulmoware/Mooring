/**
 * mongosh 写法 ↔ Extended JSON。
 *
 * 后端收发的是 Extended JSON（Canonical 为主，也接受 Relaxed）。界面上让用户按 mongosh 的习惯写：
 * 键可以不加引号、字符串可以用单引号、ObjectId("…")、ISODate("…")、NumberDecimal("…")、/正则/i，
 * 这里把它们转成 Extended JSON；显示时再反过来打印成 mongosh 写法。
 */

export type EJ = unknown;
type Obj = Record<string, EJ>;

// ---------------- 类型识别 ----------------

export type Typed =
  | { t: "null" }
  | { t: "undefined" }
  | { t: "bool"; v: boolean }
  | { t: "string"; v: string }
  | { t: "int"; v: number }
  | { t: "long"; v: string }
  | { t: "double"; v: number }
  | { t: "decimal"; v: string }
  | { t: "oid"; v: string }
  | { t: "date"; ms: number }
  | { t: "binary"; b64: string; sub: string }
  | { t: "uuid"; v: string }
  | { t: "regex"; p: string; o: string }
  | { t: "ts"; s: number; i: number }
  | { t: "minKey" }
  | { t: "maxKey" }
  | { t: "code"; v: string }
  | { t: "symbol"; v: string }
  | { t: "array"; v: EJ[] }
  | { t: "object"; v: Obj };

const INT32_MAX = 2 ** 31 - 1;
const isObj = (v: EJ): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function b64ToHex(b64: string): string | null {
  try {
    const bin = atob(b64);
    let out = "";
    for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, "0");
    return out;
  } catch {
    return null;
  }
}

function hexToB64(hex: string): string {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}

const uuidText = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

/** Extended JSON（Canonical 或 Relaxed）里的一个值是什么类型 */
export function classify(v: EJ): Typed {
  if (v === null) return { t: "null" };
  if (v === undefined) return { t: "undefined" };
  if (typeof v === "boolean") return { t: "bool", v };
  if (typeof v === "string") return { t: "string", v };
  if (typeof v === "number") {
    if (Number.isInteger(v) && Math.abs(v) <= INT32_MAX) return { t: "int", v };
    if (Number.isInteger(v) && Number.isSafeInteger(v)) return { t: "long", v: String(v) };
    return { t: "double", v };
  }
  if (Array.isArray(v)) return { t: "array", v };
  if (!isObj(v)) return { t: "object", v: {} };
  const keys = Object.keys(v);
  const one = keys.length === 1 ? keys[0] : null;
  const x = one ? v[one] : undefined;
  switch (one) {
    case "$oid":
      if (typeof x === "string") return { t: "oid", v: x };
      break;
    case "$date": {
      const ms =
        typeof x === "string" ? Date.parse(x) : typeof x === "number" ? x : isObj(x) && typeof x.$numberLong === "string" ? Number(x.$numberLong) : NaN;
      if (!Number.isNaN(ms)) return { t: "date", ms };
      break;
    }
    case "$numberInt":
      if (typeof x === "string") return { t: "int", v: Number(x) };
      break;
    case "$numberLong":
      if (typeof x === "string") return { t: "long", v: x };
      break;
    case "$numberDouble":
      if (typeof x === "string") return { t: "double", v: Number(x) };
      break;
    case "$numberDecimal":
      if (typeof x === "string") return { t: "decimal", v: x };
      break;
    case "$binary":
      if (isObj(x) && typeof x.base64 === "string" && typeof x.subType === "string") {
        const hex = x.subType === "04" || x.subType === "4" ? b64ToHex(x.base64) : null;
        if (hex && hex.length === 32) return { t: "uuid", v: uuidText(hex) };
        return { t: "binary", b64: x.base64, sub: x.subType.padStart(2, "0") };
      }
      break;
    case "$uuid":
      if (typeof x === "string") return { t: "uuid", v: x.toLowerCase() };
      break;
    case "$regularExpression":
      if (isObj(x) && typeof x.pattern === "string") return { t: "regex", p: x.pattern, o: typeof x.options === "string" ? x.options : "" };
      break;
    case "$timestamp":
      if (isObj(x)) return { t: "ts", s: Number(x.t), i: Number(x.i) };
      break;
    case "$minKey":
      return { t: "minKey" };
    case "$maxKey":
      return { t: "maxKey" };
    case "$undefined":
      return { t: "undefined" };
    case "$code":
      if (typeof x === "string") return { t: "code", v: x };
      break;
    case "$symbol":
      if (typeof x === "string") return { t: "symbol", v: x };
      break;
  }
  // 旧格式的二进制：{ $binary: "…", $type: "00" }
  if (keys.length === 2 && typeof v.$binary === "string" && typeof v.$type === "string") {
    return { t: "binary", b64: v.$binary, sub: v.$type.padStart(2, "0") };
  }
  return { t: "object", v };
}

/** 数组或普通子文档（不是 ObjectId 这类带类型的值） */
export const isContainer = (v: EJ) => {
  const c = classify(v);
  return c.t === "array" || c.t === "object";
};

/** 结构分析、界面提示里用的类型名，和后端的 type_name 一致 */
export function typeName(v: EJ): string {
  const NAMES: Record<Typed["t"], string> = {
    null: "Null",
    undefined: "Undefined",
    bool: "Boolean",
    string: "String",
    int: "Int32",
    long: "Int64",
    double: "Double",
    decimal: "Decimal128",
    oid: "ObjectId",
    date: "Date",
    binary: "Binary",
    uuid: "UUID",
    regex: "Regex",
    ts: "Timestamp",
    minKey: "MinKey",
    maxKey: "MaxKey",
    code: "JavaScript",
    symbol: "Symbol",
    array: "Array",
    object: "Object",
  };
  return NAMES[classify(v).t];
}

// ---------------- 比较 ----------------

/** 两个值是否相同（类型也要相同：5 和 5.0、Int32 和 Int64 算不同）；子文档不看字段顺序 */
export function same(a: EJ, b: EJ): boolean {
  const x = classify(a);
  const y = classify(b);
  if (x.t !== y.t) return false;
  switch (x.t) {
    case "null":
    case "undefined":
    case "minKey":
    case "maxKey":
      return true;
    case "double": {
      const w = (y as { v: number }).v;
      return x.v === w || (Number.isNaN(x.v) && Number.isNaN(w));
    }
    case "date":
      return x.ms === (y as { ms: number }).ms;
    case "binary":
      return x.b64 === (y as typeof x).b64 && x.sub === (y as typeof x).sub;
    case "regex":
      return x.p === (y as typeof x).p && [...x.o].sort().join("") === [...(y as typeof x).o].sort().join("");
    case "ts":
      return x.s === (y as typeof x).s && x.i === (y as typeof x).i;
    case "oid":
    case "uuid":
      return x.v.toLowerCase() === (y as { v: string }).v.toLowerCase();
    case "long":
      return BigInt(x.v) === BigInt((y as typeof x).v);
    case "array": {
      const w = (y as typeof x).v;
      return x.v.length === w.length && x.v.every((e, i) => same(e, w[i]));
    }
    case "object": {
      const w = (y as typeof x).v;
      const ka = Object.keys(x.v);
      return ka.length === Object.keys(w).length && ka.every((k) => k in w && same(x.v[k], w[k]));
    }
    default:
      return (x as { v: unknown }).v === (y as { v: unknown }).v;
  }
}

// ---------------- 打印 ----------------

export type Style = "shell" | "node";

const IDENT = /^[A-Za-z_$][\w$]*$/;
export const keyText = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));

/** 1 → "1.0"，保证打印出来再解析回去还是 Double */
export function doubleText(n: number): string {
  if (Number.isNaN(n)) return "NaN";
  if (!Number.isFinite(n)) return n > 0 ? "Infinity" : "-Infinity";
  if (Object.is(n, -0)) return "-0.0";
  const s = String(n);
  return Number.isInteger(n) && !/e/i.test(s) ? `${s}.0` : s;
}

/** 日期显示成 ISO 格式；毫秒为 0 时省掉 .000 */
export function isoText(ms: number): string | null {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace(".000Z", "Z");
}

function regexText(p: string, o: string) {
  // 正则字面量里的 / 要转义（已经转义过的不动）
  return `/${p.replace(/(^|[^\\])((?:\\\\)*)\//g, "$1$2\\/") || "(?:)"}/${o}`;
}

/** 带类型的单个值（不是数组或子文档）打印成 mongosh 或 Node.js 写法 */
export function scalarText(c: Typed, style: Style = "shell"): string {
  const node = style === "node";
  switch (c.t) {
    case "null":
      return "null";
    case "undefined":
      return "undefined";
    case "bool":
      return String(c.v);
    case "string":
    case "symbol":
      return JSON.stringify(c.v);
    case "int":
      return String(c.v);
    case "double":
      return node && Number.isInteger(c.v) ? `new Double(${c.v})` : doubleText(c.v);
    case "long":
      return node ? `Long.fromString(${JSON.stringify(c.v)})` : `NumberLong(${JSON.stringify(c.v)})`;
    case "decimal":
      return node ? `Decimal128.fromString(${JSON.stringify(c.v)})` : `NumberDecimal(${JSON.stringify(c.v)})`;
    case "oid":
      return node ? `new ObjectId(${JSON.stringify(c.v)})` : `ObjectId(${JSON.stringify(c.v)})`;
    case "date": {
      const iso = isoText(c.ms);
      if (!iso) return node ? `new Date(${c.ms})` : `ISODate(${c.ms})`;
      return node ? `new Date(${JSON.stringify(iso)})` : `ISODate(${JSON.stringify(iso)})`;
    }
    case "binary":
      return node
        ? `new Binary(Buffer.from(${JSON.stringify(c.b64)}, "base64"), ${parseInt(c.sub, 16)})`
        : `BinData(${parseInt(c.sub, 16)}, ${JSON.stringify(c.b64)})`;
    case "uuid":
      return node ? `new UUID(${JSON.stringify(c.v)})` : `UUID(${JSON.stringify(c.v)})`;
    case "regex":
      return regexText(c.p, c.o);
    case "ts":
      return `${node ? "new " : ""}Timestamp({ t: ${c.s}, i: ${c.i} })`;
    case "minKey":
      return node ? "new MinKey()" : "MinKey()";
    case "maxKey":
      return node ? "new MaxKey()" : "MaxKey()";
    case "code":
      return `${node ? "new " : ""}Code(${JSON.stringify(c.v)})`;
    default:
      return "";
  }
}

/** 整个值写成一行：{ a: 1, b: [ 1, 2 ] } */
export function compact(v: EJ, style: Style = "shell"): string {
  const c = classify(v);
  if (c.t === "array") return c.v.length ? `[ ${c.v.map((x) => compact(x, style)).join(", ")} ]` : "[]";
  if (c.t === "object") {
    const ks = Object.keys(c.v);
    return ks.length ? `{ ${ks.map((k) => `${keyText(k)}: ${compact(c.v[k], style)}`).join(", ")} }` : "{}";
  }
  return scalarText(c, style);
}

/**
 * 多行打印：放得下一行（width 以内）的子文档和数组写在一行，放不下才展开。
 * 编辑文档时用它，顶层字段一行一个，嵌套的短对象不会被拆得很碎
 */
export function pretty(v: EJ, style: Style = "shell", width = 80, indent = 0): string {
  const c = classify(v);
  if (c.t !== "array" && c.t !== "object") return scalarText(c, style);
  const one = compact(v, style);
  // 顶层文档总是展开
  if (indent > 0 && indent + one.length <= width) return one;
  const pad = "  ".repeat(indent / 2 + 1);
  const end = "  ".repeat(indent / 2);
  if (c.t === "array") {
    if (!c.v.length) return "[]";
    return `[\n${c.v.map((x) => pad + pretty(x, style, width, indent + 2)).join(",\n")}\n${end}]`;
  }
  const ks = Object.keys(c.v);
  if (!ks.length) return "{}";
  return `{\n${ks.map((k) => `${pad}${keyText(k)}: ${pretty(c.v[k], style, width, indent + 2)}`).join(",\n")}\n${end}}`;
}

// ---------------- 其他格式 ----------------

/** 普通 JSON：ObjectId、日期变成字符串，数字变成 JSON 数字 */
export function toPlain(v: EJ): unknown {
  const c = classify(v);
  switch (c.t) {
    case "array":
      return c.v.map(toPlain);
    case "object":
      return Object.fromEntries(Object.entries(c.v).map(([k, x]) => [k, toPlain(x)]));
    case "null":
    case "undefined":
    case "minKey":
    case "maxKey":
      return c.t === "null" || c.t === "undefined" ? null : c.t;
    case "bool":
    case "string":
    case "int":
      return c.v;
    case "double":
      return Number.isFinite(c.v) ? c.v : String(c.v);
    case "long": {
      const n = Number(c.v);
      return Number.isSafeInteger(n) ? n : c.v;
    }
    case "decimal": {
      const n = Number(c.v);
      return Number.isFinite(n) ? n : c.v;
    }
    case "oid":
    case "uuid":
    case "symbol":
    case "code":
      return c.v;
    case "date":
      return isoText(c.ms) ?? c.ms;
    case "binary":
      return c.b64;
    case "regex":
      return regexText(c.p, c.o);
    case "ts":
      return { t: c.s, i: c.i };
  }
}

/**
 * Extended JSON（给 mongoimport、Document.parse 用）：大部分按 Relaxed 写，
 * 但 Int64 和整数值的 Double 保留 $numberLong / $numberDouble，导回去类型不变
 */
export function toEjson(v: EJ): unknown {
  const c = classify(v);
  switch (c.t) {
    case "array":
      return c.v.map(toEjson);
    case "object":
      return Object.fromEntries(Object.entries(c.v).map(([k, x]) => [k, toEjson(x)]));
    case "null":
      return null;
    case "undefined":
      return { $undefined: true };
    case "bool":
    case "string":
    case "int":
      return c.v;
    case "double":
      return Number.isFinite(c.v) && !Number.isInteger(c.v) ? c.v : { $numberDouble: doubleText(c.v) };
    case "long":
      return { $numberLong: c.v };
    case "decimal":
      return { $numberDecimal: c.v };
    case "oid":
      return { $oid: c.v };
    case "date": {
      const iso = isoText(c.ms);
      const year = new Date(c.ms).getUTCFullYear();
      return iso && year >= 1970 && year <= 9999 ? { $date: iso } : { $date: { $numberLong: String(c.ms) } };
    }
    case "binary":
      return { $binary: { base64: c.b64, subType: c.sub } };
    case "uuid":
      return { $binary: { base64: hexToB64(c.v.replace(/-/g, "")), subType: "04" } };
    case "regex":
      return { $regularExpression: { pattern: c.p, options: c.o } };
    case "ts":
      return { $timestamp: { t: c.s, i: c.i } };
    case "minKey":
      return { $minKey: 1 };
    case "maxKey":
      return { $maxKey: 1 };
    case "code":
      return { $code: c.v };
    case "symbol":
      return { $symbol: c.v };
  }
}

// ---------------- 解析 ----------------

export type ParseCode = "empty" | "expected" | "unexpected" | "unterminated" | "unknownFn" | "badArg" | "trailing";

export class ShellError extends Error {
  code: ParseCode;
  /** 出错位置（字符下标） */
  pos: number;
  /** expected：缺什么；unknownFn / badArg：函数名；unexpected：附近的内容 */
  detail: string;
  constructor(code: ParseCode, pos: number, detail = "") {
    super(`${code} at ${pos}${detail ? `: ${detail}` : ""}`);
    this.code = code;
    this.pos = pos;
    this.detail = detail;
  }
}

/** 出错位置换算成行、列（从 1 开始） */
export function lineCol(text: string, pos: number) {
  const before = text.slice(0, pos);
  const line = before.split("\n").length;
  return { line, col: pos - before.lastIndexOf("\n") };
}

let oidCounter = Math.floor(Math.random() * 0xffffff);

/** 和驱动一样生成 ObjectId：4 字节秒数 + 5 字节随机 + 3 字节计数 */
function newObjectId() {
  const secs = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
  let rand = "";
  for (let i = 0; i < 10; i++) rand += Math.floor(Math.random() * 16).toString(16);
  oidCounter = (oidCounter + 1) % 0xffffff;
  return secs + rand + oidCounter.toString(16).padStart(6, "0");
}

/** 没写时区的日期时间按 UTC 处理，和 mongosh 的 ISODate 一致 */
function parseDate(s: string): number {
  const t = s.trim();
  const local = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t);
  return Date.parse(local ? `${t.replace(" ", "T")}Z` : t);
}

/** 数字字面量：整数在 Int32 内用普通数字，更大的用 $numberLong；带小数点或指数的是 Double */
function numberValue(text: string): EJ {
  const t = text.replace(/^\+/, "");
  if (/^-?(Infinity|NaN)$/.test(t)) return { $numberDouble: t };
  if (/^-?(0[xX][0-9a-fA-F]+|\d+)$/.test(t)) {
    const big = t.startsWith("-") ? -BigInt(t.slice(1)) : BigInt(t);
    if (big >= -BigInt(INT32_MAX) - 1n && big <= BigInt(INT32_MAX)) return Number(big);
    if (big >= -(2n ** 63n) && big < 2n ** 63n) return { $numberLong: big.toString() };
    return { $numberDouble: doubleText(Number(t)) };
  }
  const n = Number(t);
  return Number.isInteger(n) || !Number.isFinite(n) ? { $numberDouble: doubleText(n) } : n;
}

/** 解析结果里的数字转成 Int32 / Int64，Timestamp、BinData 的参数用 */
function intOf(v: EJ): number | null {
  const c = classify(v);
  if (c.t === "int") return c.v;
  if (c.t === "long" || c.t === "double") {
    const n = Number(c.v);
    return Number.isInteger(n) ? n : null;
  }
  return null;
}

class Parser {
  i = 0;
  readonly s: string;
  constructor(s: string) {
    this.s = s;
  }

  ws() {
    for (;;) {
      const c = this.s[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === " ") this.i++;
      else if (c === "/" && this.s[this.i + 1] === "/") {
        while (this.i < this.s.length && this.s[this.i] !== "\n") this.i++;
      } else if (c === "/" && this.s[this.i + 1] === "*") {
        const end = this.s.indexOf("*/", this.i + 2);
        this.i = end < 0 ? this.s.length : end + 2;
      } else return;
    }
  }

  eat(ch: string) {
    this.ws();
    if (this.s[this.i] !== ch) throw new ShellError("expected", this.i, ch);
    this.i++;
  }

  near() {
    return this.s.slice(this.i, this.i + 12).split("\n")[0];
  }

  value(): EJ {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) throw new ShellError("expected", this.i, "value");
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"' || c === "'" || c === "`") return this.string();
    if (c === "/") return this.regex();
    if (c === "-" || c === "+" || c === "." || (c >= "0" && c <= "9")) return this.number();
    if (/[A-Za-z_$]/.test(c)) {
      const at = this.i;
      const id = this.ident();
      switch (id) {
        case "true":
          return true;
        case "false":
          return false;
        case "null":
          return null;
        case "undefined":
          return { $undefined: true };
        case "Infinity":
        case "NaN":
          return { $numberDouble: id };
        case "new":
          this.ws();
          return this.call(this.ident(), at);
        default: {
          // 没有括号的裸单词（比如把字符串忘了加引号）
          const save = this.i;
          this.ws();
          if (this.s[this.i] !== "(") throw new ShellError("unexpected", at, id);
          this.i = save;
          return this.call(id, at);
        }
      }
    }
    throw new ShellError("unexpected", this.i, this.near());
  }

  ident() {
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i));
    if (!m) throw new ShellError("unexpected", this.i, this.near());
    this.i += m[0].length;
    // Decimal128.fromString("…")、Long.fromString("…") 这类写法：带上成员名一起识别
    if (this.s[this.i] === "." && /^\.[A-Za-z_$]/.test(this.s.slice(this.i))) {
      const m2 = /^\.[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i))!;
      this.i += m2[0].length;
      return m[0] + m2[0];
    }
    return m[0];
  }

  number(): EJ {
    const m = /^[+-]?(?:Infinity|NaN|0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(this.s.slice(this.i));
    if (!m) throw new ShellError("unexpected", this.i, this.near());
    this.i += m[0].length;
    return numberValue(m[0]);
  }

  string(): string {
    const q = this.s[this.i];
    const start = this.i;
    this.i++;
    let out = "";
    for (;;) {
      if (this.i >= this.s.length) throw new ShellError("unterminated", start);
      const c = this.s[this.i++];
      if (c === q) return out;
      if (c === "\n" && q !== "`") throw new ShellError("unterminated", start);
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      switch (e) {
        case "n":
          out += "\n";
          break;
        case "t":
          out += "\t";
          break;
        case "r":
          out += "\r";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "v":
          out += "\v";
          break;
        case "0":
          out += "\0";
          break;
        case "x": {
          out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 2), 16));
          this.i += 2;
          break;
        }
        case "u": {
          if (this.s[this.i] === "{") {
            const end = this.s.indexOf("}", this.i);
            out += String.fromCodePoint(parseInt(this.s.slice(this.i + 1, end), 16));
            this.i = end + 1;
          } else {
            out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 4), 16));
            this.i += 4;
          }
          break;
        }
        case "\n":
          break;
        case undefined:
          throw new ShellError("unterminated", start);
        default:
          out += e;
      }
    }
  }

  regex(): EJ {
    const start = this.i;
    this.i++;
    let inClass = false;
    let p = "";
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined || c === "\n") throw new ShellError("unterminated", start);
      this.i++;
      if (c === "\\") {
        const n = this.s[this.i++];
        // \/ 只是为了在字面量里写 /，存的时候不需要转义
        p += n === "/" ? "/" : c + (n ?? "");
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      p += c;
    }
    const flags = /^[a-z]*/.exec(this.s.slice(this.i))![0];
    this.i += flags.length;
    return { $regularExpression: { pattern: p, options: [...flags].sort().join("") } };
  }

  key(): string {
    this.ws();
    const c = this.s[this.i];
    if (c === '"' || c === "'" || c === "`") return this.string();
    if (c !== undefined && /[\d.+-]/.test(c)) {
      const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.s.slice(this.i));
      if (m) {
        this.i += m[0].length;
        return m[0];
      }
    }
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i));
    if (!m) throw new ShellError(c === undefined ? "expected" : "unexpected", this.i, c === undefined ? "}" : this.near());
    this.i += m[0].length;
    return m[0];
  }

  object(): Obj {
    this.i++;
    const out: Obj = {};
    this.ws();
    if (this.s[this.i] === "}") {
      this.i++;
      return out;
    }
    for (;;) {
      const k = this.key();
      this.eat(":");
      out[k] = this.value();
      this.ws();
      const c = this.s[this.i];
      if (c === ",") {
        this.i++;
        this.ws();
        if (this.s[this.i] === "}") {
          this.i++;
          return out;
        }
        continue;
      }
      if (c === "}") {
        this.i++;
        return out;
      }
      throw new ShellError("expected", this.i, c === undefined ? "}" : ", }");
    }
  }

  array(): EJ[] {
    this.i++;
    const out: EJ[] = [];
    this.ws();
    if (this.s[this.i] === "]") {
      this.i++;
      return out;
    }
    for (;;) {
      out.push(this.value());
      this.ws();
      const c = this.s[this.i];
      if (c === ",") {
        this.i++;
        this.ws();
        if (this.s[this.i] === "]") {
          this.i++;
          return out;
        }
        continue;
      }
      if (c === "]") {
        this.i++;
        return out;
      }
      throw new ShellError("expected", this.i, c === undefined ? "]" : ", ]");
    }
  }

  args(): EJ[] {
    this.ws();
    if (this.s[this.i] !== "(") throw new ShellError("expected", this.i, "(");
    this.i++;
    const out: EJ[] = [];
    this.ws();
    if (this.s[this.i] === ")") {
      this.i++;
      return out;
    }
    for (;;) {
      out.push(this.value());
      this.ws();
      const c = this.s[this.i];
      if (c === ",") {
        this.i++;
        continue;
      }
      if (c === ")") {
        this.i++;
        return out;
      }
      throw new ShellError("expected", this.i, ")");
    }
  }

  call(name: string, at: number): EJ {
    const args = this.args();
    const bad = () => new ShellError("badArg", at, name);
    const str = (i: number) => (typeof args[i] === "string" ? (args[i] as string) : null);
    const a0 = args[0];
    switch (name) {
      case "ObjectId":
      case "ObjectID": {
        if (!args.length) return { $oid: newObjectId() };
        const s = str(0);
        if (!s || !/^[0-9a-fA-F]{24}$/.test(s)) throw bad();
        return { $oid: s.toLowerCase() };
      }
      case "ISODate":
      case "Date": {
        if (!args.length) return { $date: { $numberLong: String(Date.now()) } };
        const s = str(0);
        const ms = s !== null ? parseDate(s) : intOf(a0);
        if (ms === null || Number.isNaN(ms)) throw bad();
        return { $date: { $numberLong: String(ms) } };
      }
      case "NumberLong":
      case "Long":
      case "Long.fromString":
      case "Long.fromNumber":
      case "Int64": {
        const c = classify(a0);
        const s =
          str(0) ??
          (!args.length ? "0" : c.t === "int" ? String(c.v) : c.t === "long" ? c.v : c.t === "double" && Number.isInteger(c.v) ? String(c.v) : "");
        if (!/^[+-]?\d+$/.test(s)) throw bad();
        return { $numberLong: BigInt(s).toString() };
      }
      case "NumberInt":
      case "Int32": {
        const n = str(0) !== null ? Number(str(0)) : args.length ? intOf(a0) : 0;
        if (n === null || !Number.isInteger(n) || Math.abs(n) > INT32_MAX + 1) throw bad();
        return { $numberInt: String(n) };
      }
      case "NumberDecimal":
      case "Decimal128":
      case "Decimal128.fromString": {
        const c = classify(a0);
        const s = str(0) ?? (c.t === "int" || c.t === "double" ? String(c.v) : c.t === "long" ? c.v : null);
        if (s === null || !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$|^[+-]?(Infinity|NaN|Inf)$/.test(s.trim())) throw bad();
        return { $numberDecimal: s.trim() };
      }
      case "Double": {
        const c = classify(a0);
        const n = str(0) !== null ? Number(str(0)) : c.t === "int" || c.t === "double" ? c.v : c.t === "long" ? Number(c.v) : NaN;
        if (Number.isNaN(n) && str(0) !== "NaN") throw bad();
        return { $numberDouble: doubleText(n) };
      }
      case "UUID": {
        if (!args.length) return { $binary: { base64: hexToB64(crypto.randomUUID().replace(/-/g, "")), subType: "04" } };
        const hex = (str(0) ?? "").replace(/-/g, "");
        if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw bad();
        return { $binary: { base64: hexToB64(hex.toLowerCase()), subType: "04" } };
      }
      case "BinData": {
        const sub = intOf(a0);
        const b64 = str(1);
        if (sub === null || sub < 0 || sub > 255 || b64 === null) throw bad();
        return { $binary: { base64: b64, subType: sub.toString(16).padStart(2, "0") } };
      }
      case "Timestamp": {
        let t: number | null, i: number | null;
        if (isObj(a0)) {
          t = intOf(a0.t);
          i = intOf(a0.i);
        } else {
          t = intOf(a0);
          i = intOf(args[1] ?? 0);
        }
        if (t === null || i === null) throw bad();
        return { $timestamp: { t, i } };
      }
      case "MinKey":
        return { $minKey: 1 };
      case "MaxKey":
        return { $maxKey: 1 };
      case "RegExp": {
        const p = str(0);
        if (p === null) throw bad();
        return { $regularExpression: { pattern: p, options: [...(str(1) ?? "")].sort().join("") } };
      }
      case "Code": {
        const s = str(0);
        if (s === null) throw bad();
        return { $code: s };
      }
      default:
        throw new ShellError("unknownFn", at, name);
    }
  }
}

/** 解析一个完整的值；空文本抛 empty */
export function parseShell(text: string): EJ {
  const p = new Parser(text);
  p.ws();
  if (p.i >= text.length) throw new ShellError("empty", 0);
  const v = p.value();
  p.ws();
  // 允许末尾多一个分号
  if (text[p.i] === ";") {
    p.i++;
    p.ws();
  }
  if (p.i < text.length) throw new ShellError("trailing", p.i, p.near());
  return v;
}

/** 可以不填的输入（筛选、投影、排序）：空白返回 null */
export function parseOptional(text: string): EJ | null {
  return text.trim() ? parseShell(text) : null;
}

// ---------------- mongosh 命令 ----------------

/** db.devices 或 db.getCollection("device-events") */
export function collRef(name: string) {
  return /^[A-Za-z_][\w]*$/.test(name) && !DB_METHODS.has(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`;
}
const DB_METHODS = new Set(["getCollection", "getName", "stats", "version", "runCommand", "aggregate", "watch", "auth", "help"]);

export interface FindParts {
  collection: string;
  filter: string;
  projection: string;
  sort: string;
  limit: number | null;
  skip: number | null;
}

/** 查询写成 mongosh 命令（记进历史、复制用）：各部分原样保留用户写的文本 */
export function findCommand(p: FindParts): string {
  const f = p.filter.trim() || "{}";
  const proj = p.projection.trim();
  let s = `${collRef(p.collection)}.find(${f}${proj ? `, ${proj}` : ""})`;
  if (p.sort.trim()) s += `.sort(${p.sort.trim()})`;
  if (p.skip) s += `.skip(${p.skip})`;
  if (p.limit !== null) s += `.limit(${p.limit})`;
  return s;
}

/** findCommand 的反过程：从历史里打开时把各部分拆回输入框；不是这个格式时返回 null */
export function parseFindCommand(text: string): FindParts | null {
  const m = /^\s*db\.(?:getCollection\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)|([A-Za-z_$][\w$]*))\.find\(/.exec(text);
  if (!m) return null;
  const collection = m[1] ? (new Parser(m[1]).string() as string) : m[2];
  const p = new Parser(text);
  p.i = m[0].length;
  const slice = () => {
    const start = (p.ws(), p.i);
    p.value();
    return text.slice(start, p.i).trim();
  };
  try {
    const out: FindParts = { collection, filter: "", projection: "", sort: "", limit: null, skip: null };
    p.ws();
    if (text[p.i] !== ")") {
      out.filter = slice();
      p.ws();
      if (text[p.i] === ",") {
        p.i++;
        out.projection = slice();
        p.ws();
      }
    }
    p.eat(")");
    for (;;) {
      p.ws();
      if (p.i >= text.length || text[p.i] === ";") break;
      p.eat(".");
      const name = p.ident();
      p.eat("(");
      const arg = slice();
      p.eat(")");
      if (name === "sort") out.sort = arg;
      else if (name === "limit") out.limit = Number(arg);
      else if (name === "skip") out.skip = Number(arg);
      else return null;
    }
    if (out.filter === "{}") out.filter = "";
    return out;
  } catch {
    return null;
  }
}

// ---------------- 编辑：算出 $set / $unset ----------------

export interface DocUpdate {
  set: Obj;
  unset: string[];
  /** _id 被改了或删了：不能保存 */
  idChanged: boolean;
}

/** 可以用点号路径往下钻的键（不含点、不以 $ 开头） */
const dottable = (k: string) => k !== "" && !k.includes(".") && !k.startsWith("$");

/** 比较原文档和改过的文档，只生成改动过的字段；子文档里的改动用 a.b 路径，不整份覆盖 */
export function buildUpdate(orig: Obj, next: Obj): DocUpdate {
  const out: DocUpdate = { set: {}, unset: [], idChanged: !("_id" in next) || !same(orig._id, next._id) };
  const walk = (a: Obj, b: Obj, prefix: string) => {
    for (const [k, v] of Object.entries(b)) {
      if (!prefix && k === "_id") continue;
      const path = prefix + k;
      if (!(k in a)) out.set[path] = v;
      else if (classify(a[k]).t === "object" && classify(v).t === "object" && Object.keys(v as Obj).every(dottable) && Object.keys(a[k] as Obj).every(dottable)) {
        walk(a[k] as Obj, v as Obj, `${path}.`);
      } else if (!same(a[k], v)) out.set[path] = v;
    }
    for (const k of Object.keys(a)) if (!(k in b) && !(!prefix && k === "_id")) out.unset.push(prefix + k);
  };
  walk(orig, next, "");
  return out;
}

/** 发给后端的 update 文档 */
export function updateDoc(u: DocUpdate): Obj {
  const d: Obj = {};
  if (Object.keys(u.set).length) d.$set = u.set;
  if (u.unset.length) d.$unset = Object.fromEntries(u.unset.map((k) => [k, ""]));
  return d;
}

/** 预览里显示的 updateOne 命令 */
export function updateCommand(collection: string, id: EJ, u: DocUpdate): string {
  const parts: string[] = [];
  if (Object.keys(u.set).length) parts.push(`$set: ${compact(u.set)}`);
  if (u.unset.length) parts.push(`$unset: { ${u.unset.map((k) => `${keyText(k)}: ""`).join(", ")} }`);
  return `${collRef(collection)}.updateOne(\n  { _id: ${compact(id)} },\n  { ${parts.join(", ")} }\n)`;
}

// ---------------- 文本对比 ----------------

export interface DiffLine {
  sign: "+" | "-";
  text: string;
}

/** 按行对比（最长公共子序列），只返回增删的行 */
export function diffLines(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  // 两边都很长时退化成集合对比，避免 O(n·m) 太慢
  if (x.length * y.length > 4_000_000) {
    const sx = new Set(x);
    const sy = new Set(y);
    return [...x.filter((l) => !sy.has(l)).map((text) => ({ sign: "-" as const, text })), ...y.filter((l) => !sx.has(l)).map((text) => ({ sign: "+" as const, text }))];
  }
  const n = x.length;
  const m = y.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ sign: "-", text: x[i++] });
    else out.push({ sign: "+", text: y[j++] });
  }
  while (i < n) out.push({ sign: "-", text: x[i++] });
  while (j < m) out.push({ sign: "+", text: y[j++] });
  return out;
}
