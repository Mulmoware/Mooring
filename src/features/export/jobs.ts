import { useSyncExternalStore } from "react";
import { api, toAppError } from "@/lib/api";
import type { AppError, ExportSource, ExportSpec } from "@/lib/types";

/** 导出任务，状态栏显示进度和结果 */
export interface ExportJob {
  id: number;
  /** 后端任务号，取消用；开始前为 null */
  jobId: string | null;
  /** 文件名；复制到剪贴板时为 null */
  file: string | null;
  path: string | null;
  rows: number;
  bytes: number;
  status: "running" | "done" | "failed" | "cancelled";
  error?: AppError;
}

let jobs: ExportJob[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function patch(id: number, p: Partial<ExportJob>) {
  jobs = jobs.map((j) => (j.id === id ? { ...j, ...p } : j));
  emit();
}

/** 状态栏只显示最近的一个：优先正在进行的 */
export function useExportJob(): ExportJob | null {
  return useSyncExternalStore(subscribe, () => jobs.find((j) => j.status === "running") ?? jobs[jobs.length - 1] ?? null);
}

/** 当前的导出任务（内存曲线记录峰值时在做什么） */
export const getExportJobs = (): readonly ExportJob[] => jobs;

export function dismissJob(id: number) {
  jobs = jobs.filter((j) => j.id !== id);
  emit();
}

export function cancelJob(job: ExportJob) {
  if (job.jobId) void api.exportCancel(job.jobId);
}

/** 结束后自动收起：成功 8 秒（复制 4 秒），取消 3 秒；失败留着等用户关 */
function autoDismiss(job: ExportJob) {
  const ms = job.status === "done" ? (job.path ? 8000 : 4000) : job.status === "cancelled" ? 3000 : 0;
  if (ms) setTimeout(() => dismissJob(job.id), ms);
}

/** 开始导出（后台进行）；path 为 null 时复制到剪贴板 */
export function startExport(source: ExportSource, spec: ExportSpec, path: string | null) {
  const id = ++seq;
  const file = path ? (path.split(/[\\/]/).pop() ?? path) : null;
  // 只保留正在进行的，旧的结果不再显示
  jobs = [...jobs.filter((j) => j.status === "running"), { id, jobId: null, file, path, rows: 0, bytes: 0, status: "running" }];
  emit();
  api
    .exportRun(source, spec, path, (e) => {
      if (e.type === "started") patch(id, { jobId: e.jobId });
      else patch(id, { rows: e.rows, bytes: e.bytes });
    })
    .then(
      (r) => patch(id, { rows: r.rows, bytes: r.bytes, status: r.cancelled ? "cancelled" : "done" }),
      (e) => patch(id, { status: "failed", error: toAppError(e) }),
    )
    .finally(() => {
      const j = jobs.find((x) => x.id === id);
      if (j) autoDismiss(j);
    });
}
