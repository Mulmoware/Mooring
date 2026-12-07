import type { KeyboardEvent, ReactNode } from "react";
import type { T } from "@/i18n";
import { classify, doubleText, isoText, keyText, scalarText, toEjson, toPlain, type EJ, type Typed } from "./shell";

/**
 * 文档的显示：mongosh 写法加颜色。
 * 展开视图可以折叠子文档和数组；Double 和日期后面带灰色的提示（类型、本地时间）。
 */

type Seg = { x: string; c: string };
const S = (x: string, c = "text-mu"): Seg => ({ x, c });

/** 日期在本地时区的时间；本地就是 UTC 时不显示 */
function localHint(ms: number, t: T): string | null {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime()) || d.getTimezoneOffset() === 0) return null;
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const sameDay = d.getDate() === d.getUTCDate();
  return t("mongo.localTime", { time: sameDay ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}` });
}

/** 一个带类型的值拆成带颜色的片段；hints：是否带类型、本地时间提示 */
export function scalarSegs(c: Typed, t: T, hints = true): Seg[] {
  const call = (fn: string, arg: string): Seg[] => [S(`${fn}(`, "text-kw"), S(arg, "text-st"), S(")", "text-kw")];
  switch (c.t) {
    case "null":
    case "undefined":
      return [S(c.t, "text-fn italic")];
    case "bool":
      return [S(String(c.v), "text-fn")];
    case "string":
    case "symbol":
      return [S(JSON.stringify(c.v), "text-st")];
    case "int":
      return [S(String(c.v), "text-nu")];
    case "double":
      return hints ? [S(doubleText(c.v), "text-nu"), S("  Double", "text-mu italic")] : [S(doubleText(c.v), "text-nu")];
    case "long":
      return call("NumberLong", JSON.stringify(c.v));
    case "decimal":
      return call("NumberDecimal", JSON.stringify(c.v));
    case "oid":
      return call("ObjectId", JSON.stringify(c.v));
    case "uuid":
      return call("UUID", JSON.stringify(c.v));
    case "date": {
      const iso = isoText(c.ms);
      const segs = iso ? call("ISODate", JSON.stringify(iso)) : [S(`ISODate(${c.ms})`, "text-kw")];
      const hint = hints ? localHint(c.ms, t) : null;
      return hint ? [...segs, S(`  ${hint}`, "text-mu italic")] : segs;
    }
    case "regex":
      return [S(scalarText(c), "text-st")];
    default:
      return [S(scalarText(c), "text-kw")];
  }
}

export function Segs({ segs }: { segs: Seg[] }) {
  return (
    <>
      {segs.map((s, i) => (
        <span key={i} className={s.c}>
          {s.x}
        </span>
      ))}
    </>
  );
}

/** 整个值写成一行带颜色的片段（单行视图、聚合预览用，不带提示） */
export function compactSegs(v: EJ, t: T, out: Seg[] = []): Seg[] {
  const c = classify(v);
  if (c.t === "array") {
    if (!c.v.length) out.push(S("[]"));
    else {
      out.push(S("[ "));
      c.v.forEach((x, i) => {
        if (i) out.push(S(", "));
        compactSegs(x, t, out);
      });
      out.push(S(" ]"));
    }
  } else if (c.t === "object") {
    const ks = Object.keys(c.v);
    if (!ks.length) out.push(S("{}"));
    else {
      out.push(S("{ "));
      ks.forEach((k, i) => {
        if (i) out.push(S(", "));
        out.push(S(keyText(k), "text-key"), S(": "));
        compactSegs(c.v[k], t, out);
      });
      out.push(S(" }"));
    }
  } else out.push(...scalarSegs(c, t, false));
  return out;
}

/** 菜单里用方向键在菜单项之间移动；cols 为每行几项（网格菜单左右键也能用） */
export function menuArrows(e: KeyboardEvent<HTMLElement>, cols = 1) {
  const step = { ArrowDown: cols, ArrowUp: -cols, ArrowRight: cols > 1 ? 1 : 0, ArrowLeft: cols > 1 ? -1 : 0 }[e.key];
  if (!step) return;
  e.preventDefault();
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
  const i = items.indexOf(document.activeElement as HTMLElement);
  items[(Math.max(i, 0) + step + items.length) % items.length]?.focus();
}

// ---------------- 展开视图 ----------------

export interface Line {
  depth: number;
  /** 可折叠的行：路径；其他行为 null */
  path: string | null;
  open: boolean;
  segs: Seg[];
}

/** 默认展开：前两层、元素不多的子文档和数组；flipped 里是用户手动切换过的路径 */
const defaultOpen = (depth: number, n: number) => depth < 2 && n <= 8;

export function docLines(doc: EJ, flipped: ReadonlySet<string>, t: T): Line[] {
  const lines: Line[] = [];
  const walk = (entries: [string, EJ, boolean][], depth: number, prefix: string) => {
    for (const [label, v, isIndex] of entries) {
      const c = classify(v);
      const head = isIndex ? [S(`${label}: `)] : [S(keyText(label), "text-key"), S(": ")];
      if (c.t !== "array" && c.t !== "object") {
        lines.push({ depth, path: null, open: false, segs: [...head, ...scalarSegs(c, t)] });
        continue;
      }
      const isArr = c.t === "array";
      const kids: [string, EJ, boolean][] = isArr ? c.v.map((x, i) => [String(i), x, true]) : Object.entries(c.v).map(([k, x]) => [k, x, false]);
      const path = `${prefix}${label}`;
      const n = kids.length;
      const open = n > 0 && defaultOpen(depth, n) !== flipped.has(path);
      if (!open) {
        const summary = n ? (isArr ? t("mongo.items", { n }) : t("mongo.fields", { n })) : "";
        lines.push({
          depth,
          path: n ? path : null,
          open: false,
          segs: [...head, S(isArr ? "[ " : "{ "), S(summary, "text-mu italic"), S(isArr ? " ]" : " }")],
        });
        continue;
      }
      lines.push({ depth, path, open: true, segs: [...head, S(isArr ? "[" : "{"), ...(isArr ? [S(`  Array(${n})`, "text-mu italic")] : [])] });
      walk(kids, depth + 1, `${path}.`);
      lines.push({ depth, path: null, open: false, segs: [S(isArr ? "]" : "}")] });
    }
  };
  const c = classify(doc);
  if (c.t === "object") walk(Object.entries(c.v).map(([k, x]) => [k, x, false]), 0, "");
  else lines.push({ depth: 0, path: null, open: false, segs: compactSegs(doc, t) });
  return lines;
}

/** 展开视图：每行可点击折叠 */
export function DocTree({ lines, onToggle }: { lines: Line[]; onToggle: (path: string) => void }) {
  return (
    <div className="py-2 font-mono text-[12.5px] leading-[21px]">
      {lines.map((ln, i) => (
        <div
          key={i}
          role={ln.path ? "button" : undefined}
          tabIndex={ln.path ? 0 : undefined}
          aria-expanded={ln.path ? ln.open : undefined}
          onClick={ln.path ? () => onToggle(ln.path!) : undefined}
          onKeyDown={ln.path ? (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onToggle(ln.path!)) : undefined}
          style={{ paddingLeft: 12 + ln.depth * 18 }}
          className={ln.path ? "flex cursor-pointer pr-3 whitespace-pre hover:bg-sel/40" : "flex pr-3 whitespace-pre"}
        >
          <span className="w-3.5 shrink-0 text-mu">{ln.path ? (ln.open ? "▾" : "▸") : ""}</span>
          <span className="min-w-0 select-text">
            <Segs segs={ln.segs} />
          </span>
        </div>
      ))}
    </div>
  );
}

// ---------------- JSON / EJSON 视图 ----------------

/** 普通 JSON、Extended JSON 文本加颜色：键、$ 开头的类型标记、字符串、数字、true / false / null */
export function jsonLines(text: string): ReactNode {
  return text.split("\n").map((line, i) => {
    const segs: Seg[] = [];
    const rx = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[^"\-\dtfn]+|./g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(line))) {
      const x = m[0];
      let c = "text-mu";
      if (x[0] === '"') {
        const isKey = /^\s*:/.test(line.slice(rx.lastIndex));
        c = isKey ? (x[1] === "$" ? "text-kw" : "text-key") : "text-st";
      } else if (/^-?\d/.test(x)) c = "text-nu";
      else if (/^(true|false|null)$/.test(x)) c = "text-fn";
      segs.push(S(x, c));
    }
    return (
      <div key={i} className="pr-3 pl-[26px] whitespace-pre select-text">
        <Segs segs={segs} />
      </div>
    );
  });
}

export const plainJson = (doc: EJ, indent = 2) => JSON.stringify(toPlain(doc), null, indent);
export const extJson = (doc: EJ, indent = 2) => JSON.stringify(toEjson(doc), null, indent);

// ---------------- 表格视图 ----------------

/** 表格的列：顶层字段和子文档的字段（location.city），按第一次出现的顺序 */
export function flatColumns(docs: EJ[], maxDepth = 2): string[] {
  const cols: string[] = [];
  const seen = new Set<string>();
  const walk = (v: EJ, prefix: string, depth: number) => {
    const c = classify(v);
    if (c.t !== "object") return;
    for (const [k, x] of Object.entries(c.v)) {
      const path = prefix + k;
      const sub = classify(x);
      if (sub.t === "object" && Object.keys(sub.v).length && depth + 1 < maxDepth) walk(x, `${path}.`, depth + 1);
      else if (!seen.has(path)) {
        seen.add(path);
        cols.push(path);
      }
    }
  };
  docs.forEach((d) => walk(d, "", 0));
  return cols;
}

/** 按点号路径取值；字段不存在返回 undefined（和 null 区分） */
export function getPath(doc: EJ, path: string): EJ | undefined {
  let cur: EJ | undefined = doc;
  for (const k of path.split(".")) {
    const c = classify(cur);
    if (c.t !== "object" || !(k in c.v)) return undefined;
    cur = c.v[k];
  }
  return cur;
}

/** 表格单元格的文字和颜色 */
export function cellText(v: EJ | undefined, t: T): { text: string; cls: string } {
  if (v === undefined) return { text: "—", cls: "text-mu italic" };
  const c = classify(v);
  switch (c.t) {
    case "null":
      return { text: "null", cls: "text-mu italic" };
    case "string":
      return { text: c.v, cls: "text-tx" };
    case "int":
    case "double":
      return { text: c.t === "double" ? doubleText(c.v) : String(c.v), cls: "text-nu" };
    case "long":
    case "decimal":
      return { text: c.v, cls: "text-nu" };
    case "bool":
      return { text: String(c.v), cls: "text-fn" };
    case "oid":
      return { text: `…${c.v.slice(-8)}`, cls: "text-mu" };
    case "date": {
      const iso = isoText(c.ms);
      return { text: iso ? iso.replace("T", " ").slice(0, 19) : String(c.ms), cls: "text-tx" };
    }
    case "array":
      return { text: t("mongo.items", { n: c.v.length }), cls: "text-mu" };
    case "object":
      return { text: t("mongo.fields", { n: Object.keys(c.v).length }), cls: "text-mu" };
    default:
      return { text: scalarText(c), cls: "text-kw" };
  }
}
