import { api } from "@/lib/api";
import type { Cell } from "@/lib/types";

export const BLOCK = 200;
const MAX_BLOCKS = 64; // 前端最多缓存约 1.3 万行，再多就丢掉离视口最远的块

/**
 * 按块从 Rust 拉取结果行。查询还在流式读取时 rowCount 会增长，
 * 未满的尾块会在行数变多后重新拉取。
 */
export class RowCache {
  private blocks = new Map<number, Cell[][]>();
  private inflight = new Set<number>();
  private disposed = false;

  constructor(
    private resultId: string,
    private onLoad: () => void,
  ) {}

  get(row: number, rowCount: number): Cell[] | undefined {
    const b = Math.floor(row / BLOCK);
    const blk = this.blocks.get(b);
    const want = Math.min(BLOCK, rowCount - b * BLOCK);
    if (!blk || blk.length < want) this.request(b);
    return blk?.[row - b * BLOCK];
  }

  /** 已缓存的前若干行，用来估算列宽 */
  sample(): Cell[][] {
    return this.blocks.get(0) ?? [];
  }

  private request(b: number) {
    if (this.inflight.has(b) || this.disposed) return;
    this.inflight.add(b);
    api
      .fetchRows(this.resultId, b * BLOCK, BLOCK)
      .then((rows) => {
        if (this.disposed) return;
        const old = this.blocks.get(b);
        if (!old || rows.length > old.length) {
          this.blocks.set(b, rows);
          this.evict(b);
          this.onLoad();
        }
      })
      .catch(() => {})
      .finally(() => this.inflight.delete(b));
  }

  private evict(center: number) {
    if (this.blocks.size <= MAX_BLOCKS) return;
    const far = [...this.blocks.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
    for (const k of far.slice(0, this.blocks.size - MAX_BLOCKS)) this.blocks.delete(k);
  }

  /** 挂载时调用。StrictMode 下 effect 会先清理再重跑，同一个实例需要能重新启用 */
  activate() {
    this.disposed = false;
  }

  dispose() {
    this.disposed = true;
    this.blocks.clear();
    this.inflight.clear();
  }
}
