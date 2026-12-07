import { useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { AppMemory } from "@/lib/types";
import { getExportJobs } from "@/features/export/jobs";
import { getState } from "@/store";

/** 状态栏的内存曲线：每 5 秒取一次，保留最近 10 分钟 */
const EVERY = 5_000;
const KEEP = (10 * 60_000) / EVERY;

export interface MemSample {
  at: number;
  total: number;
  /** 取样时正在做的事，峰值旁边显示：导出的文件名，或执行查询 */
  activity: { kind: "export"; name: string | null } | { kind: "query" } | null;
}

interface MemState {
  latest: AppMemory | null;
  history: MemSample[];
}

let state: MemState = { latest: null, history: [] };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function activity(): MemSample["activity"] {
  const job = getExportJobs().find((j) => j.status === "running");
  if (job) return { kind: "export", name: job.file };
  if (getState().tabs.some((t) => t.run.kind === "running")) return { kind: "query" };
  return null;
}

async function tick() {
  try {
    const m = await api.appMemory();
    const history = [...state.history, { at: Date.now(), total: m.total, activity: activity() }].slice(-KEEP);
    state = { latest: m, history };
    listeners.forEach((l) => l());
  } catch {
    // 取不到就留着上一次的
  }
}

/** 立刻取一次（释放缓存后） */
export const refreshMemory = () => void tick();

function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    void tick();
    timer = setInterval(tick, EVERY);
  }
  return () => listeners.delete(l);
}

export function useMemory(): MemState {
  return useSyncExternalStore(subscribe, () => state);
}
