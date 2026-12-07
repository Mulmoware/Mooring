import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Cell, Column } from "@/lib/types";
import { useLocale, type Locale } from "@/i18n";
import { usePalette, type Palette } from "@/theme/theme";
import { RowCache } from "./rowCache";
import { ROW_PAD, monoFamily, useAppearance } from "@/settings/appearance";
import { isImeKey } from "@/lib/utils";

// 尺寸与设计稿结果表一致：默认等宽 12.5px（代码字号 - 1），单元格上下 7px、左右 12px 内边距；
// 字号、字体和行高（紧凑 / 标准 / 宽松）来自外观设置
const PAD = 12;
// canvas 不认 CSS 变量，CJK 回退字体按界面语言拼进字体串
const cjk = (l: Locale) =>
  l === "zh-Hant" ? '"PingFang TC", "Microsoft JhengHei UI"' : '"PingFang SC", "Microsoft YaHei UI"';
const monoFont = (px: number, l: Locale, family: string) => `${px}px ${family}, ${cjk(l)}, ui-monospace, monospace`;
const MIN_W = 64;
const MAX_W = 420;
const RESIZE_HIT = 4;
/** 可编辑时最左边的删除 / 撤销删除列 */
const GUTTER = 44;

/** 单元格设为“默认值”时的取值（数据库文本里不会出现 NUL 字符） */
export const DEFAULT_VALUE = "\u0000DEFAULT";

/** 表数据编辑：由表数据页提供，表格只负责画和交互 */
export interface GridEdit {
  /** 待提交的修改变了就加一，触发重画 */
  rev: number;
  /** 新增的行，画在已有行后面 */
  added: Cell[][];
  /** 已有行某格修改后的值；没改过时为 undefined */
  value(row: number, col: number): Cell | undefined;
  deleted(row: number): boolean;
  canEdit(row: number, col: number): boolean;
  /** 已有行某格的完整原值（表格里显示的长文本是截断过的） */
  full(row: number, col: number): Promise<Cell>;
  /** 编辑框确认；original 是这格原来的值（新增行为 undefined） */
  commit(row: number, col: number, text: string, original: Cell | undefined): void;
  /** 左侧列：删除 / 撤销删除；新增行则直接移除 */
  toggleDelete(row: number): void;
  /** 定位行的列，新增行里取默认值时显示“新” */
  keyCols: number[];
  labels: { empty: string; unfilled: string; newRow: string; deleteRow: string; undoDelete: string };
  /** 快捷键（⌘0、⌘Z、⌘D、⌘⌫ 等），处理了返回 true */
  onKey?(e: React.KeyboardEvent, row: number, col: number): boolean;
  /** 选中并滚动到这一行（新增行后），seq 变化时生效 */
  reveal?: { row: number; seq: number };
  /** 进入某格的编辑（右键菜单「编辑单元格」），seq 变化时生效 */
  editAt?: { row: number; col: number; seq: number };
}

interface Props {
  resultId: string;
  columns: Column[];
  rowCount: number;
  /** 当前排序列（表数据浏览）；给了 onSort 时点表头切换排序 */
  sort?: { column: string; desc: boolean } | null;
  onSort?: (column: string) => void;
  /** 选中的行变化（行详情用）；新增行不算 */
  onSelectRow?: (row: number | null) => void;
  /** 选中的连续行 [start, end)（Shift 扩选）；只算已有行，没有时为 null */
  onSelectRows?: (range: [number, number] | null) => void;
  /** 右键单元格；value 是当前显示的值 */
  onCellMenu?: (row: number, col: number, x: number, y: number, value: Cell | undefined) => void;
  edit?: GridEdit;
}

type Sel = { row: number; col: number } | null;
/** ready：已拿到完整原值（之前输入框只读）；original：完整原值 */
type Editing = { row: number; col: number; text: string; touched: boolean; ready: boolean; original?: Cell } | null;
const editText = (v: Cell | undefined) => (v === null || v === undefined || v === DEFAULT_VALUE ? "" : v);

const ASCII = /^[\x20-\x7e]*$/;

function displayText(v: string) {
  return v.replace(/\r?\n/g, "↵").replace(/\t/g, " ");
}

function fit(ctx: CanvasRenderingContext2D, s: string, maxW: number, charW: number): string {
  if (maxW <= charW) return "";
  if (ASCII.test(s)) {
    const n = Math.floor(maxW / charW);
    return s.length <= n ? s : s.slice(0, Math.max(0, n - 1)) + "…";
  }
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + "…";
}

function cellStyle(col: Column, v: Cell, p: Palette) {
  if (v === null || v === DEFAULT_VALUE) return { color: p.nul, italic: true, right: false };
  switch (col.kind) {
    case "number":
      return { color: p.nu, italic: false, right: true };
    case "bool":
      return { color: p.kw, italic: false, right: false };
    default:
      return { color: p.tx, italic: false, right: false };
  }
}

export function CanvasGrid({ resultId, columns, rowCount, sort, onSort, onSelectRow, onSelectRows, onCellMenu, edit }: Props) {
  const palette = usePalette();
  const locale = useLocale();
  const appearance = useAppearance();
  const family = monoFamily(appearance);
  const fontPx = Math.max(11, appearance.codeSize - 1);
  const FONT = monoFont(fontPx, locale, family);
  const FONT_TYPE = monoFont(Math.max(10, fontPx - 1.5), locale, family);
  const ROW_H = Math.round(fontPx * 1.28) + ROW_PAD[appearance.density] * 2;
  const HEAD_H = ROW_H + 2;
  const off = edit ? GUTTER : 0;
  const total = rowCount + (edit?.added.length ?? 0);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [widths, setWidths] = useState<number[]>([]);
  const userResized = useRef(false);
  const [sel, setSel] = useState<Sel>(null);
  /** Shift 扩选的起点行；null 表示只选了一行 */
  const [anchor, setAnchor] = useState<number | null>(null);
  const lo = sel ? Math.min(sel.row, anchor ?? sel.row) : -1;
  const hi = sel ? Math.max(sel.row, anchor ?? sel.row) : -1;
  const [editing, setEditing] = useState<Editing>(null);
  // 结束编辑时会把焦点移回表格，输入框随之 blur；用 ref 保证同一次编辑只提交一次
  const editRef = useRef<Editing>(null);
  editRef.current = editing;
  const [fontsReady, setFontsReady] = useState(false);
  const frame = useRef(0);
  const drawRef = useRef<() => void>(() => {});

  const requestDraw = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      drawRef.current();
    });
  }, []);

  const cache = useMemo(() => new RowCache(resultId, () => requestDraw()), [resultId, requestDraw]);
  useEffect(() => {
    cache.activate();
    requestDraw();
    return () => cache.dispose();
  }, [cache, requestDraw]);

  useEffect(() => {
    let alive = true;
    setFontsReady(false);
    // 同时加载 CJK 字体中的一个字形，避免中文单元格先用系统字体量宽
    Promise.all([document.fonts.load(FONT, "0中"), document.fonts.load(FONT_TYPE)]).then(() => alive && setFontsReady(true));
    return () => {
      alive = false;
    };
  }, [FONT, FONT_TYPE]);

  // 新结果：重置选择和列宽
  useEffect(() => {
    userResized.current = false;
    setSel(null);
    setAnchor(null);
    setEditing(null);
    scroller.current?.scrollTo(0, 0);
  }, [resultId]);

  const measureCtx = useMemo(() => document.createElement("canvas").getContext("2d")!, []);

  // 列宽：表头文字与前 200 行内容的最大宽度
  const computeWidths = useCallback(() => {
    if (userResized.current) return;
    const ctx = measureCtx;
    ctx.font = FONT;
    const charW = ctx.measureText("0").width;
    const sample = cache.sample();
    const ws = columns.map((c, i) => {
      ctx.font = FONT;
      let w = ctx.measureText(c.name).width;
      ctx.font = FONT_TYPE;
      w += ctx.measureText(" · " + c.typeName).width;
      if (onSort) w += ctx.measureText(" ▲").width;
      ctx.font = FONT;
      for (const r of sample) {
        const v = r[i];
        const s = v === null ? "NULL" : displayText(v);
        const cw = ASCII.test(s) ? s.length * charW : ctx.measureText(s).width;
        if (cw > w) w = cw;
        if (w >= MAX_W) break;
      }
      // 向上取整：四舍五入可能少半个像素，最长的那格会被截掉最后一个字符
      return Math.ceil(Math.min(MAX_W, Math.max(MIN_W, w + PAD * 2)));
    });
    setWidths((old) => (old.length === ws.length && old.every((x, i) => x === ws[i]) ? old : ws));
  }, [cache, columns, measureCtx, FONT, FONT_TYPE, onSort]);

  useEffect(() => {
    if (fontsReady) computeWidths();
  }, [computeWidths, fontsReady]);

  // xs[c]：第 c 列左边界（含左侧删除列的宽度）
  const xs = useMemo(() => {
    const out = [off];
    for (const w of widths) out.push(out[out.length - 1] + w);
    return out;
  }, [widths, off]);
  const totalW = xs[xs.length - 1] ?? off;

  /** 某格当前显示的值：新增行取新增值，已有行优先取待提交的修改 */
  const valueAt = (row: number, col: number): Cell | undefined => {
    if (row >= rowCount) return edit?.added[row - rowCount]?.[col];
    const pending = edit?.value(row, col);
    if (pending !== undefined) return pending;
    return cache.get(row, rowCount)?.[col];
  };

  /** 编辑框跟着滚动走，位置在画布重画时同步 */
  const placeInput = () => {
    const sc = scroller.current;
    const el = input.current;
    if (!sc || !el || !editing || widths.length !== columns.length) return;
    el.style.left = `${xs[editing.col] - sc.scrollLeft}px`;
    el.style.top = `${HEAD_H + editing.row * ROW_H - sc.scrollTop}px`;
    el.style.width = `${widths[editing.col]}px`;
    el.style.height = `${ROW_H}px`;
    el.style.visibility = HEAD_H + editing.row * ROW_H - sc.scrollTop < HEAD_H ? "hidden" : "visible";
  };

  drawRef.current = () => {
    const sc = scroller.current;
    const cv = canvas.current;
    if (!sc || !cv || widths.length !== columns.length) return;
    placeInput();
    // 首块数据到达后按内容重新估算一次列宽
    if (!userResized.current && cache.sample().length > 0 && !sampledFor.current.has(resultId)) {
      sampledFor.current.add(resultId);
      computeWidths();
    }
    const w = sc.clientWidth;
    const h = sc.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    // 画布要落在整数物理像素上：上方的工具栏行高常带小数（12.5px 字号 × 行高），
    // 画布左上角落在半个物理像素时，WebKit 合成时会插值，整张表看起来发虚
    // Retina（2 倍）和普通屏（1 倍）都按当时的像素比算；往左上挪不到一个物理像素，表格内容看不出位移
    const box = sc.getBoundingClientRect();
    const fx = (box.left * dpr) % 1;
    const fy = (box.top * dpr) % 1;
    const shift = fx || fy ? `translate(${-fx / dpr}px, ${-fy / dpr}px)` : "";
    if (cv.style.transform !== shift) cv.style.transform = shift;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${cv.width / dpr}px`;
      cv.style.height = `${cv.height / dpr}px`;
    }
    const ctx = cv.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);
    ctx.font = FONT;
    const zero = ctx.measureText("0");
    const charW = zero.width;
    // 文字基线对齐到物理像素：用 middle 基线时，行高为奇数或滚动到半像素，字形会落在半个像素上，普通屏上尤其发虚。
    // 让数字（≈ 大写字母高度）在行内垂直居中
    ctx.textBaseline = "alphabetic";
    const asc = zero.actualBoundingBoxAscent || fontPx * 0.73;
    const mid = (top: number, height: number) => Math.round((top + (height + asc) / 2) * dpr) / dpr;

    const sx = sc.scrollLeft;
    const sy = sc.scrollTop;
    const first = Math.max(0, Math.floor(sy / ROW_H));
    const last = Math.min(total, Math.ceil((sy + h - HEAD_H) / ROW_H) + 1);
    let c0 = 0;
    while (c0 < columns.length && xs[c0 + 1] <= sx) c0++;
    let c1 = c0;
    while (c1 < columns.length && xs[c1] < sx + w) c1++;
    const rowW = Math.min(w, totalW - sx);

    for (let r = first; r < last; r++) {
      const y = HEAD_H + r * ROW_H - sy;
      const isNew = r >= rowCount;
      const isDel = !isNew && !!edit?.deleted(r);
      const selected = r >= lo && r <= hi;
      const bg = isDel ? palette.del : isNew ? palette.add : selected ? palette.sel : r % 2 ? palette.zebra : null;
      if (bg) {
        ctx.fillStyle = bg;
        ctx.fillRect(0, y, rowW, ROW_H);
      }
      if (edit) {
        // 左侧：× 删除 / ↺ 撤销删除
        ctx.font = `${fontPx + 1.5}px -apple-system, "Segoe UI", sans-serif`;
        ctx.textAlign = "center";
        ctx.fillStyle = isDel ? palette.ac : palette.mu;
        ctx.fillText(isDel ? "↺" : "×", GUTTER / 2 - sx, mid(y, ROW_H));
        ctx.textAlign = "left";
        ctx.fillStyle = palette.line;
        ctx.fillRect(0 - sx, y + ROW_H - 1, GUTTER, 1);
      }
      const row = isNew ? edit!.added[r - rowCount] : cache.get(r, rowCount);
      for (let c = c0; c < c1; c++) {
        const x = xs[c] - sx;
        const cw = widths[c];
        if (!row) {
          ctx.fillStyle = palette.line;
          ctx.fillRect(x + PAD, y + ROW_H / 2 - 3, Math.min(cw - PAD * 2, 48), 6);
          continue;
        }
        const pending = isNew ? undefined : edit?.value(r, c);
        const v = pending !== undefined ? pending : row[c];
        if (pending !== undefined && !isDel) {
          ctx.fillStyle = palette.mod;
          ctx.fillRect(x, y, cw, ROW_H);
          ctx.fillStyle = palette.warn;
          ctx.beginPath();
          ctx.arc(x + cw - 7, y + 7, 3, 0, Math.PI * 2);
          ctx.fill();
        }
        if (editing && editing.row === r && editing.col === c) continue;
        const st = cellStyle(columns[c], v, palette);
        let text = v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : displayText(v);
        let color = st.color;
        let italic = st.italic;
        if (v === "") {
          text = isNew ? edit!.labels.unfilled : edit ? edit.labels.empty : "";
          color = isNew ? palette.mu : palette.nul;
          italic = true;
        } else if (isNew && v === DEFAULT_VALUE && edit!.keyCols.includes(c)) {
          text = edit!.labels.newRow;
          color = palette.ac;
          italic = false;
        }
        if (isDel) color = palette.mu;
        ctx.font = italic ? `italic ${FONT}` : FONT;
        ctx.fillStyle = color;
        text = fit(ctx, text, cw - PAD * 2, charW);
        const tw = isDel ? ctx.measureText(text).width : 0;
        const tx0 = st.right && !italic ? x + cw - PAD - ctx.measureText(text).width : x + PAD;
        ctx.fillText(text, tx0, mid(y, ROW_H));
        if (isDel && text) {
          ctx.fillRect(tx0, Math.round((mid(y, ROW_H) - asc / 2) * dpr) / dpr, tw, 1);
        }
      }
      if (edit) {
        ctx.fillStyle = palette.line;
        ctx.fillRect(off - sx, y + ROW_H - 1, rowW - off + sx, 1);
      }
    }

    if (sel && !editing && sel.row >= first && sel.row < last && sel.col >= c0 && sel.col < c1) {
      ctx.strokeStyle = palette.ac;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(xs[sel.col] - sx + 0.75, HEAD_H + sel.row * ROW_H - sy + 0.75, widths[sel.col] - 1.5, ROW_H - 1.5);
    }

    // 表头固定在顶部
    ctx.fillStyle = palette.side;
    ctx.fillRect(0, 0, w, HEAD_H);
    ctx.fillStyle = palette.bd;
    ctx.fillRect(0, HEAD_H - 1, w, 1);
    for (let c = c0; c < c1; c++) {
      const x = xs[c] - sx;
      const cw = widths[c];
      const col = columns[c];
      const sorted = sort?.column === col.name;
      const arrow = sorted ? (sort!.desc ? " ▼" : " ▲") : "";
      ctx.font = FONT_TYPE;
      const arrowW = arrow ? ctx.measureText(arrow).width : 0;
      ctx.font = FONT;
      const name = fit(ctx, col.name, cw - PAD * 2 - arrowW, charW);
      const right = col.kind === "number";
      const nameW = ctx.measureText(name).width;
      ctx.font = FONT_TYPE;
      const typeText =
        name === col.name ? fit(ctx, " · " + col.typeName, cw - PAD * 2 - nameW - arrowW, charW * 0.88) : "";
      const typeW = typeText ? ctx.measureText(typeText).width : 0;
      const tx0 = right ? x + cw - PAD - nameW - typeW - arrowW : x + PAD;
      ctx.font = FONT;
      ctx.fillStyle = sorted ? palette.tx : palette.mu;
      ctx.fillText(name, tx0, mid(0, HEAD_H));
      ctx.font = FONT_TYPE;
      if (typeText) {
        ctx.fillStyle = palette.gutter;
        ctx.fillText(typeText, tx0 + nameW, mid(0, HEAD_H));
      }
      if (arrow) {
        ctx.fillStyle = palette.tx;
        ctx.fillText(arrow, tx0 + nameW + typeW, mid(0, HEAD_H));
      }
      ctx.fillStyle = palette.bd;
      ctx.fillRect(x + cw - 1, 8, 1, HEAD_H - 16);
    }
  };
  const sampledFor = useRef(new Set<string>());

  useLayoutEffect(() => {
    requestDraw();
  });

  useEffect(() => {
    const sc = scroller.current!;
    const ro = new ResizeObserver(() => requestDraw());
    ro.observe(sc);
    return () => ro.disconnect();
  }, [requestDraw]);

  // 窗口拖到另一块屏幕（Retina ↔ 普通屏）时像素比会变，要按新的像素比重画
  useEffect(() => {
    let mq: MediaQueryList | null = null;
    const watch = () => {
      mq?.removeEventListener("change", onChange);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", onChange);
    };
    const onChange = () => {
      watch();
      requestDraw();
    };
    watch();
    return () => mq?.removeEventListener("change", onChange);
  }, [requestDraw]);

  // ---- 交互：选择单元格、拖动调整列宽、键盘移动、⌘C 复制、编辑 ----
  /** extend：从锚点扩选到 next 所在行（Shift） */
  const select = (next: Sel, extend = false) => {
    setAnchor(extend && next && sel ? (anchor ?? sel.row) : null);
    setSel(next);
    if (next?.row !== sel?.row) onSelectRow?.(next && next.row < rowCount ? next.row : null);
  };
  // 选中行范围变化时通知（导出“选中的行”用）
  const selEnd = Math.min(hi + 1, rowCount);
  useEffect(() => {
    onSelectRows?.(lo >= 0 && lo < selEnd ? [lo, selEnd] : null);
    // 只在范围变化时通知
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lo, selEnd]);
  const hit = (e: React.MouseEvent) => {
    const sc = scroller.current!;
    const rect = sc.getBoundingClientRect();
    const x = e.clientX - rect.left + sc.scrollLeft;
    const yView = e.clientY - rect.top;
    let col = -1;
    for (let c = 0; c < widths.length; c++) if (x >= xs[c] && x < xs[c + 1]) col = c;
    let edge = -1;
    if (yView < HEAD_H) for (let c = 0; c < widths.length; c++) if (Math.abs(x - xs[c + 1]) <= RESIZE_HIT) edge = c;
    const row = yView < HEAD_H ? -1 : Math.floor((yView - HEAD_H + sc.scrollTop) / ROW_H);
    return { col, row, edge, x, gutter: !!edit && x < off };
  };

  const scrollIntoView = (s: NonNullable<Sel>) => {
    const sc = scroller.current!;
    const top = s.row * ROW_H;
    const viewH = sc.clientHeight - HEAD_H;
    if (top < sc.scrollTop) sc.scrollTop = top;
    else if (top + ROW_H > sc.scrollTop + viewH) sc.scrollTop = top + ROW_H - viewH;
    if (xs[s.col] - off < sc.scrollLeft) sc.scrollLeft = Math.max(0, xs[s.col] - off);
    else if (xs[s.col + 1] > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = xs[s.col + 1] - sc.clientWidth;
  };

  const startEdit = (row: number, col: number, init?: string) => {
    if (!edit?.canEdit(row, col)) return false;
    // 已有行且没改过：表格里的值可能被截断，先取完整原值再编辑
    const needFull = row < rowCount && edit.value(row, col) === undefined;
    setEditing({ row, col, text: init ?? editText(valueAt(row, col)), touched: init !== undefined, ready: !needFull || init !== undefined });
    if (needFull) {
      void edit.full(row, col).then((full) =>
        setEditing((e) =>
          e && e.row === row && e.col === col ? { ...e, original: full, text: e.touched ? e.text : editText(full), ready: true } : e,
        ),
      );
    }
    return true;
  };

  /** 结束编辑；move 给出确认后选中格的移动方向 */
  const finishEdit = (save: boolean, move?: [number, number]) => {
    const ed = editRef.current;
    if (!ed) return;
    editRef.current = null;
    setEditing(null);
    if (save && ed.touched) {
      const original = ed.row < rowCount ? (ed.original !== undefined ? ed.original : cache.get(ed.row, rowCount)?.[ed.col]) : undefined;
      edit?.commit(ed.row, ed.col, ed.text, original);
    }
    const next = move
      ? {
          row: Math.min(total - 1, Math.max(0, ed.row + move[0])),
          col: Math.min(columns.length - 1, Math.max(0, ed.col + move[1])),
        }
      : { row: ed.row, col: ed.col };
    select(next);
    scrollIntoView(next);
    scroller.current?.focus();
  };

  useEffect(() => {
    if (editing) {
      placeInput();
      input.current?.focus();
    }
    // 只在开始编辑时定位并聚焦
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.row, editing?.col]);

  // 新增行后：选中并滚动过去
  const revealSeq = edit?.reveal?.seq;
  useEffect(() => {
    const r = edit?.reveal;
    if (!r || r.row >= total) return;
    const next = { row: r.row, col: Math.max(0, sel?.col ?? 0) };
    setSel(next);
    scrollIntoView(next);
    scroller.current?.focus();
    // 只响应 seq 变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealSeq]);

  const editSeq = edit?.editAt?.seq;
  useEffect(() => {
    const at = edit?.editAt;
    if (!at || at.row >= total) return;
    select({ row: at.row, col: at.col });
    scrollIntoView({ row: at.row, col: at.col });
    startEdit(at.row, at.col);
    // 只响应 seq 变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editSeq]);

  const onMouseDown = (e: React.MouseEvent) => {
    const sc = scroller.current!;
    // 点在滚动条上时不处理
    if (e.clientX - sc.getBoundingClientRect().left > sc.clientWidth) return;
    if (editing) finishEdit(true);
    const h = hit(e);
    if (h.edge >= 0) {
      e.preventDefault();
      const startX = e.clientX;
      const startW = widths[h.edge];
      const idx = h.edge;
      const move = (ev: MouseEvent) => {
        userResized.current = true;
        const nw = Math.max(MIN_W, Math.round(startW + ev.clientX - startX));
        setWidths((ws) => ws.map((v, i) => (i === idx ? nw : v)));
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
      return;
    }
    if (h.row < 0 && h.col >= 0 && onSort) {
      onSort(columns[h.col].name);
      return;
    }
    if (h.row < 0 || h.row >= total || e.button !== 0) return;
    if (h.gutter) {
      edit!.toggleDelete(h.row);
      return;
    }
    if (h.col >= 0) {
      select({ row: h.row, col: h.col }, e.shiftKey);
      // 单击可编辑的格直接进入编辑
      if (edit && !e.metaKey && !e.shiftKey && startEdit(h.row, h.col)) e.preventDefault();
    }
  };

  const onContextMenu = (e: React.MouseEvent) => {
    if (!onCellMenu) return;
    const h = hit(e);
    if (h.row < 0 || h.row >= total || h.col < 0 || h.gutter) return;
    e.preventDefault();
    if (editing) finishEdit(true);
    // 点在已选中的多行里：保留选区
    if (!(hi > lo && h.row >= lo && h.row <= hi)) select({ row: h.row, col: h.col });
    onCellMenu(h.row, h.col, e.clientX, e.clientY, valueAt(h.row, h.col));
  };

  const onMouseMove = (e: React.MouseEvent) => {
    const h = hit(e);
    scroller.current!.style.cursor =
      h.edge >= 0 ? "col-resize" : (h.row < 0 && h.col >= 0 && onSort) || (h.gutter && h.row >= 0 && h.row < total) ? "pointer" : "default";
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!sel) return;
    if (edit?.onKey?.(e, sel.row, sel.col)) {
      e.preventDefault();
      return;
    }
    const page = Math.max(1, Math.floor((scroller.current!.clientHeight - HEAD_H) / ROW_H) - 1);
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-page, 0], PageDown: [page, 0],
    };
    const mod = e.metaKey || e.ctrlKey;
    if (moves[e.key] && !mod) {
      e.preventDefault();
      const [dr, dc] = moves[e.key];
      const next = {
        row: Math.min(total - 1, Math.max(0, sel.row + dr)),
        col: Math.min(columns.length - 1, Math.max(0, sel.col + dc)),
      };
      select(next, e.shiftKey);
      scrollIntoView(next);
    } else if (mod && e.key === "c") {
      e.preventDefault();
      const v = valueAt(sel.row, sel.col);
      if (v !== undefined) void navigator.clipboard.writeText(v === null ? "NULL" : v === DEFAULT_VALUE ? "DEFAULT" : v);
    } else if (edit && !mod && !e.altKey) {
      if (e.key === "Enter" || e.key === "F2") {
        if (startEdit(sel.row, sel.col)) e.preventDefault();
      } else if (e.key === "Backspace" || e.key === "Delete") {
        if (startEdit(sel.row, sel.col, "")) e.preventDefault();
      } else if (e.key.length === 1) {
        // 直接打字：用输入的字符替换原值
        if (startEdit(sel.row, sel.col, e.key)) e.preventDefault();
      }
    }
  };

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finishEdit(false);
    } else if (e.key === "Enter") {
      e.preventDefault();
      finishEdit(true, [e.shiftKey ? -1 : 1, 0]);
    } else if (e.key === "Tab") {
      e.preventDefault();
      finishEdit(true, [0, e.shiftKey ? -1 : 1]);
    }
  };

  return (
    <div className="relative h-full min-h-0 w-full overflow-hidden">
      <div
        ref={scroller}
        tabIndex={0}
        role="grid"
        aria-rowcount={total}
        aria-colcount={columns.length}
        className="absolute inset-0 overflow-auto outline-none"
        onScroll={requestDraw}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
      >
        <div style={{ width: totalW, height: HEAD_H + total * ROW_H }} />
      </div>
      <canvas ref={canvas} className="pointer-events-none absolute top-0 left-0" />
      {editing && (
        <input
          ref={input}
          aria-label={columns[editing.col]?.name}
          value={editing.text}
          readOnly={!editing.ready}
          onChange={(e) => setEditing({ ...editing, text: e.target.value, touched: true })}
          onKeyDown={onInputKey}
          onBlur={() => finishEdit(true)}
          spellCheck={false}
          className="absolute box-border rounded border-2 border-ac bg-surf px-[10px] text-tx outline-none"
          style={{ font: FONT }}
        />
      )}
    </div>
  );
}
