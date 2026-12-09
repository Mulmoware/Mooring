import type { Cell } from "@/lib/types";
import { DEFAULT_VALUE } from "@/grid/CanvasGrid";

/** 表格里查找的选项 */
export interface FindOpts {
  q: string;
  /** 区分大小写 */
  cs: boolean;
  /** 整个单元格完全一样才算 */
  whole: boolean;
  /** 正则表达式 */
  rx: boolean;
  /** 只查这一列；null 为所有列 */
  col: number | null;
}

/** 一个匹配：第几行、第几列、这格里的第几个 */
export interface Hit {
  row: number;
  col: number;
  k: number;
}

/** 一格里最多标出的匹配数（再多的只算到这里） */
const PER_CELL = 50;

/** 按选项生成正则；没有查找词时为 null，正则写错时 error 为 true */
export function compile(o: FindOpts): { re: RegExp | null; error: boolean } {
  if (!o.q) return { re: null, error: false };
  const src = o.rx ? o.q : o.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return { re: new RegExp(o.whole ? `^(?:${src})$` : src, o.cs ? "g" : "gi"), error: false };
  } catch {
    return { re: null, error: true };
  }
}

/** 单元格在表格里显示的文字（和表格画出来的一致，匹配位置才对得上） */
export function cellText(v: Cell | undefined): string {
  if (v === undefined) return "";
  if (v === null) return "NULL";
  if (v === DEFAULT_VALUE) return "DEFAULT";
  return v.replace(/\r?\n/g, "↵").replace(/\t/g, " ");
}

/** 文字里每个匹配的 [起, 止)；空匹配跳过 */
export function hitsIn(re: RegExp, text: string): [number, number][] {
  const out: [number, number][] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while (out.length < PER_CELL && (m = re.exec(text))) {
    if (!m[0].length) {
      re.lastIndex++;
      continue;
    }
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/** 在所有行里找；value(row, col) 给出这格当前的值（含未提交的修改） */
export function findAll(
  re: RegExp,
  rows: number,
  cols: number,
  only: number | null,
  value: (row: number, col: number) => Cell | undefined,
): Hit[] {
  const out: Hit[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (only !== null && col !== only) continue;
      const n = hitsIn(re, cellText(value(row, col))).length;
      for (let k = 0; k < n; k++) out.push({ row, col, k });
    }
  }
  return out;
}
