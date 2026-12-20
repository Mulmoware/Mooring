import { useEffect, useRef } from "react";
import { Compartment, EditorState, RangeSet, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  drawSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting, bracketMatching } from "@codemirror/language";
import { MySQL, PostgreSQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { autocompletion, closeCompletion, completionKeymap } from "@codemirror/autocomplete";
import { tags as t } from "@lezer/highlight";
import { getState, onTabClosed } from "@/store";

// 颜色全部引用 CSS 变量，切换纸白 / 暖夜时无需重建编辑器。
const theme = EditorView.theme({
  "&": { backgroundColor: "var(--surf)", color: "var(--tx)", height: "100%", fontSize: "var(--code-size, 13.5px)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "23px", padding: "10px 0" },
  ".cm-content": { caretColor: "var(--ac)", padding: 0 },
  ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid var(--ac)" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": { backgroundColor: "var(--surf)", color: "var(--gutter)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "34px", paddingRight: "14px", textAlign: "right" },
  ".cm-activeLine": { backgroundColor: "var(--cur)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--mu)" },
  // 选区画在文字下面一层，当前行的底色会把它盖住；有选区时不画当前行底色。
  // 选区用强调色调出来，深浅主题下都看得清
  "&.cm-has-selection .cm-activeLine": { backgroundColor: "transparent" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--ac) 32%, var(--surf)) !important",
  },
  ".cm-matchingBracket": { backgroundColor: "var(--ac-soft)", outline: "none" },
  // 补全弹出框
  ".cm-tooltip": { backgroundColor: "var(--surf)", border: "1px solid var(--bd)", borderRadius: "8px", boxShadow: "0 8px 24px var(--shadow)", overflow: "hidden" },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", maxHeight: "16em", padding: "4px 0" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "2px 10px", color: "var(--tx)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--ac-soft)", color: "var(--ac-text)" },
  ".cm-completionDetail": { color: "var(--mu)", fontStyle: "normal", marginLeft: "8px" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "600" },
  ".cm-error-mark": { textDecoration: "underline wavy var(--prod)", textUnderlineOffset: "3px" },
  ".cm-error-line": { backgroundColor: "var(--prod-soft)" },
  ".cm-error-gutter": { width: "20px" },
  ".cm-run-mark": { fontSize: "12px", fontWeight: "700", display: "flex", justifyContent: "center", cursor: "default" },
  ".cm-run-ok": { color: "var(--ok)" },
  ".cm-run-err": { color: "var(--prod)" },
  ".cm-run-running": { color: "var(--busy)" },
  ".cm-run-muted": { color: "var(--mu)" },
});

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.bool, t.null, t.typeName], color: "var(--kw)" },
  { tag: [t.string, t.special(t.string)], color: "var(--st)" },
  { tag: t.number, color: "var(--nu)" },
  { tag: [t.standard(t.name), t.function(t.variableName)], color: "var(--fn)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--cm)", fontStyle: "italic" },
]);

// ---- 报错位置：红色波浪线 + 行背景 ----
export const setErrorRange = StateEffect.define<{ from: number; to: number } | null>();

// ---- 执行结果：每条执行过的语句在它开头那一行的左侧标 ✓ / ✕ ----
/** pending：还没执行，不显示，只为从运行开始就跟踪位置 */
export type RunMarkStatus = "ok" | "err" | "running" | "cancelled" | "skipped" | "pending";
export interface RunMark {
  /** 同一次运行里这条语句的固定标识 */
  key: string;
  /** 运行开始时语句在文档里的起点 */
  from: number;
  status: RunMarkStatus;
  /** 鼠标悬停时的说明 */
  title: string;
}

export const setRunMarks = StateEffect.define<RunMark[]>();

/** 同一行有多条语句时，按这个顺序取最要紧的状态显示 */
const STATUS_ORDER: RunMarkStatus[] = ["err", "running", "cancelled", "skipped", "ok"];
const STATUS_ICON: Record<RunMarkStatus, string> = { ok: "✓", err: "✕", running: "◌", cancelled: "⊘", skipped: "–", pending: "" };
const STATUS_CLASS: Record<RunMarkStatus, string> = {
  ok: "cm-run-ok",
  err: "cm-run-err",
  running: "cm-run-running",
  cancelled: "cm-run-muted",
  skipped: "cm-run-muted",
  pending: "cm-run-muted",
};

class RunMarker extends GutterMarker {
  constructor(
    readonly status: RunMarkStatus,
    readonly title: string,
  ) {
    super();
  }
  eq(o: GutterMarker) {
    return o instanceof RunMarker && o.status === this.status && o.title === this.title;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-run-mark ${STATUS_CLASS[this.status]}`;
    el.textContent = STATUS_ICON[this.status];
    el.title = this.title;
    return el;
  }
}

/** 编辑器里的标记：at 是跟着编辑移动后的位置，from 是运行开始时的位置 */
interface PlacedMark extends RunMark {
  at: number;
}

/**
 * 标记跟着编辑移动（运行中或运行后改文字都不会错位）。状态更新时按 key 认出同一条语句，
 * 只换状态、保留移动后的位置；新的一次运行 key 不同，整体换掉
 */
const runMarksField = StateField.define<PlacedMark[]>({
  create: () => [],
  update(marks, tr) {
    if (tr.docChanged && marks.length > 0) marks = marks.map((m) => ({ ...m, at: tr.changes.mapPos(m.at, 1) }));
    for (const e of tr.effects) {
      if (!e.is(setRunMarks)) continue;
      const placed = new Map(marks.map((m) => [m.key, m.at]));
      marks = e.value.map((m) => ({ ...m, at: placed.get(m.key) ?? m.from }));
    }
    return marks;
  },
});

const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setErrorRange)) {
        if (!e.value) return Decoration.none;
        const { from, to } = e.value;
        const line = tr.state.doc.lineAt(from);
        return Decoration.set([
          Decoration.line({ class: "cm-error-line" }).range(line.from),
          Decoration.mark({ class: "cm-error-mark" }).range(from, Math.max(to, from + 1)),
        ]);
      }
    }
    // 用户一改文本就清掉错误标记
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const runGutter = gutter({
  class: "cm-error-gutter",
  markers: (view) => {
    const doc = view.state.doc;
    // 按行合并：一行里多条语句，显示最要紧的状态，悬停列出每一条
    const byLine = new Map<number, RunMark[]>();
    for (const m of view.state.field(runMarksField)) {
      if (m.status === "pending" || m.at > doc.length) continue;
      const line = doc.lineAt(m.at).from;
      byLine.set(line, [...(byLine.get(line) ?? []), m]);
    }
    const lines = [...byLine.keys()].sort((a, b) => a - b);
    return RangeSet.of(
      lines.map((from) => {
        const ms = byLine.get(from)!;
        const status = STATUS_ORDER.find((s) => ms.some((m) => m.status === s)) ?? "ok";
        return new RunMarker(status, ms.map((m) => m.title).join("\n")).range(from);
      }),
    );
  },
  lineMarkerChange: (u) => u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(setRunMarks))),
  initialSpacer: () => new RunMarker("ok", ""),
});

export interface EditorHandle {
  view: EditorView;
}

/** 补全用的库结构：方言、库里的表和列、不写 schema 时默认的那个 */
export interface SqlCompletion {
  dialect: "postgres" | "mysql";
  /** { schema: { 表: [列…] } } */
  schema?: SQLNamespace;
  defaultSchema?: string;
}

/** 语言设置（方言、补全用的表和列）放在单独的格子里，换库时只换这一块，不重建编辑器 */
const langConf = new Compartment();
const buildLang = (c: SqlCompletion | undefined) =>
  sql({
    dialect: c?.dialect === "mysql" ? MySQL : PostgreSQL,
    upperCaseKeywords: true,
    schema: c?.schema,
    defaultSchema: c?.defaultSchema,
  });
/** 同一个补全对象只建一次语言扩展：开着的标签共用一棵补全树（大库一棵就有几 MB） */
const langs = new WeakMap<SqlCompletion, Extension>();
let plainLang: Extension | undefined;
const langOf = (c: SqlCompletion | undefined): Extension => {
  if (!c) return (plainLang ??= buildLang(undefined));
  let ext = langs.get(c);
  if (!ext) langs.set(c, (ext = buildLang(c)));
  return ext;
};

interface Props {
  tabId: string;
  completion?: SqlCompletion;
  initialDoc: string;
  onChange: (doc: string) => void;
  onCursor: (line: number, col: number) => void;
  onRun: (sql: string, offset: number) => void;
  onCancel: () => void;
  /** key：报错语句的执行标记；文本在运行期间改过时按标记移动的距离平移 */
  /** stmt：报错的那条语句和它执行时的位置，用来核对文本还在不在 */
  errorRange: { from: number; to: number; key?: string; stmt?: { from: number; text: string } } | null;
  runMarks: RunMark[];
  handleRef?: React.RefObject<EditorHandle | null>;
}

/** 每个标签保留各自的 EditorState（撤销历史、光标），切换标签时换回去。 */
const states = new Map<string, EditorState>();

export function SqlEditor({ tabId, initialDoc, onChange, onCursor, onRun, onCancel, errorRange, runMarks, handleRef, completion }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const cb = useRef({ onChange, onCursor, onRun, onCancel });
  cb.current = { onChange, onCursor, onRun, onCancel };

  useEffect(() => {
    const runKey = (view: EditorView) => {
      const sel = view.state.selection.main;
      // 有选中文本时只运行选中部分
      const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
      cb.current.onRun(text, sel.empty ? 0 : sel.from);
      return true;
    };
    const extensions: Extension[] = [
      errorField,
      runMarksField,
      runGutter,
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      EditorView.editorAttributes.compute(["selection"], (st) =>
        st.selection.ranges.some((r) => !r.empty) ? { class: "cm-has-selection" } : ({} as Record<string, string>),
      ),
      bracketMatching(),
      langConf.of(langOf(completion)),
      // 打字时弹出关键字、表名、列名；Tab 或回车选中，Esc 关掉
      autocompletion({ activateOnTyping: true, icons: false }),
      syntaxHighlighting(highlight),
      theme,
      keymap.of([
        { key: "Mod-Enter", run: runKey, preventDefault: true },
        { key: "Mod-.", run: () => (cb.current.onCancel(), true), preventDefault: true },
        ...completionKeymap,
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) cb.current.onChange(u.state.doc.toString());
        if (u.docChanged || u.selectionSet) {
          const head = u.state.selection.main.head;
          const line = u.state.doc.lineAt(head);
          cb.current.onCursor(line.number, head - line.from + 1);
        }
      }),
    ];
    const state = states.get(tabId) ?? EditorState.create({ doc: initialDoc, extensions });
    const view = new EditorView({ state, parent: host.current! });
    viewRef.current = view;
    if (handleRef) handleRef.current = { view };
    view.focus();
    return () => {
      // 切换标签时卸载：留下状态，切回来接着用。关标签时卸载：标签已经不在了，不能再存回去
      if (getState().tabs.some((t) => t.id === tabId)) states.set(tabId, view.state);
      view.destroy();
      viewRef.current = null;
    };
    // initialDoc 只在首次创建时使用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // 换了库或表结构加载好：换上新的补全数据
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: langConf.reconfigure(langOf(completion)) });
    closeCompletion(view);
  }, [completion, tabId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // 同一次运行的标记按 key 保留已移动的位置，重复交给编辑器也不会跳回旧位置
    view.dispatch({ effects: setRunMarks.of(runMarks) });
  }, [runMarks, tabId]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let range: { from: number; to: number } | null = null;
    if (errorRange) {
      const m = errorRange.key ? view.state.field(runMarksField).find((x) => x.key === errorRange.key) : undefined;
      const shift = m ? m.at - m.from : 0;
      const len = view.state.doc.length;
      const from = errorRange.from + shift;
      // 运行期间改了这条语句里面的文字：报错位置已经对不上，不标
      const st = errorRange.stmt;
      const same = !st || view.state.sliceDoc(st.from + shift, st.from + shift + st.text.length) === st.text;
      if (same && from >= 0 && from <= len) range = { from, to: Math.min(errorRange.to + shift, len) };
    }
    view.dispatch({ effects: setErrorRange.of(range) });
  }, [errorRange, tabId]);

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />;
}

onTabClosed((tabId) => states.delete(tabId));

/**
 * 把文本插到标签编辑器的光标处（替换选中部分），返回新的全文。
 * 编辑器这时没有挂载（历史页盖住了它），改的是保存下来的状态，下次挂载时生效。
 * 标签还没有过编辑器状态时返回 null，由调用方直接改标签的 sql。
 */
export function insertIntoEditor(tabId: string, text: string): string | null {
  const st = states.get(tabId);
  if (!st) return null;
  const { from, to } = st.selection.main;
  const tr = st.update({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true });
  states.set(tabId, tr.state);
  return tr.state.doc.toString();
}
