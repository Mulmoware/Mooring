import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

/**
 * 长列表只画可见区域附近的内容，离远了换成同样大小的空壳。
 * 一页 200 个文档全画出来，WebView 要多占一百多 MB。
 */

/** 可见区域上下各多画这么多像素，滚动时不露白 */
const MARGIN = 800;

type Seen = (near: boolean) => void;
const observers = new WeakMap<Element, { io: IntersectionObserver; cbs: Map<Element, Seen> }>();

/** 同一个滚动容器共用一个 IntersectionObserver */
function observe(root: Element, el: Element, cb: Seen) {
  let o = observers.get(root);
  if (!o) {
    const cbs = new Map<Element, Seen>();
    o = { cbs, io: new IntersectionObserver((list) => list.forEach((e) => cbs.get(e.target)?.(e.isIntersecting)), { root, rootMargin: `${MARGIN}px 0px` }) };
    observers.set(root, o);
  }
  const { io, cbs } = o;
  cbs.set(el, cb);
  io.observe(el);
  return () => {
    cbs.delete(el);
    io.unobserve(el);
    if (!cbs.size) {
      io.disconnect();
      observers.delete(root);
    }
  };
}

/** 选中的文字在里面：换成空壳会丢掉选区，复制就不完整了 */
function hasSelection(el: Element) {
  const s = window.getSelection();
  return !!s && !s.isCollapsed && s.containsNode(el, true);
}

/**
 * 列表里的一项。高度各不相同，所以离开可见区域时记下实际大小；
 * 还没画过的用 estimate 估，估得准，拖滚动条跳过去再往回滚才不会跳动。
 */
export function Lazy({
  root,
  initial,
  keep,
  sig,
  estimate,
  children,
}: {
  root: RefObject<HTMLElement | null>;
  /** 第一次就画（列表开头几项，免得闪一下） */
  initial: boolean;
  /** 不管在哪都画着（正在编辑、菜单开着） */
  keep: boolean;
  /** 显示方式；变了以后之前记下的大小作废 */
  sig: string;
  estimate: () => number;
  children: () => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(initial);
  const [size, setSize] = useState<{ h: number; w: number; sig: string } | null>(null);
  const drawn = near || keep;
  const now = useRef({ drawn, sig });
  useLayoutEffect(() => {
    now.current = { drawn, sig };
  });

  useEffect(() => {
    const el = box.current;
    if (!el || !root.current) return;
    return observe(root.current, el, (v) => {
      if (!v) {
        if (el.contains(document.activeElement) || hasSelection(el)) return;
        // 横向也要记：最宽的一项没了，横向滚动的位置会被拉回来
        if (now.current.drawn) setSize({ h: el.offsetHeight, w: el.scrollWidth > el.clientWidth ? el.scrollWidth : 0, sig: now.current.sig });
      }
      setNear(v);
    });
  }, [root]);

  const known = size?.sig === sig ? size : null;
  return (
    <div ref={box} className="shrink-0" style={drawn ? undefined : { height: known?.h ?? estimate() }}>
      {drawn ? children() : known?.w ? <div style={{ width: known.w, height: 1 }} /> : null}
    </div>
  );
}

/** 行数不多时全画 */
const MIN_ROWS = 80;

/** 等高的表格行：返回要画的范围 [from, to) 和行高（上下用空行撑开） */
export function useRowWindow(root: RefObject<HTMLElement | null>, body: RefObject<HTMLElement | null>, count: number) {
  const on = count > MIN_ROWS;
  const [win, setWin] = useState({ from: 0, to: MIN_ROWS, rowH: 0 });
  useLayoutEffect(() => {
    const view = root.current;
    const rows = body.current;
    if (!on || !view || !rows) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      // 行高不是整数（34.75px），用 offsetHeight 取整后上百行会差出一整行
      const rowH = rows.querySelector("tr[data-row]")?.getBoundingClientRect().height;
      if (!rowH) return;
      const top = view.getBoundingClientRect().top - rows.getBoundingClientRect().top;
      // 按 10 行取整，滚一点点不重画
      const from = Math.min(Math.max(0, Math.floor((top - MARGIN) / rowH / 10) * 10), Math.max(0, count - 10));
      const to = Math.min(count, Math.max(from + 10, Math.ceil((top + view.clientHeight + MARGIN) / rowH / 10) * 10));
      const pinned = hasSelection(rows);
      setWin((p) => {
        const n = pinned ? { from: Math.min(p.from, from), to: Math.max(Math.min(p.to, count), to), rowH } : { from, to, rowH };
        return n.from === p.from && n.to === p.to && n.rowH === p.rowH ? p : n;
      });
    };
    const later = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    view.addEventListener("scroll", later, { passive: true });
    const size = new ResizeObserver(later);
    size.observe(view);
    return () => {
      cancelAnimationFrame(frame);
      view.removeEventListener("scroll", later);
      size.disconnect();
    };
  }, [on, count, root, body]);
  return on ? { ...win, from: Math.min(win.from, count - 10), to: Math.min(win.to, count), on } : { from: 0, to: count, rowH: 0, on };
}
