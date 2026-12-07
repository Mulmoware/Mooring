import { useSyncExternalStore } from "react";
import { getGeneral } from "@/settings/general";
import type { ConnectionInfo } from "@/lib/types";

/** 写操作二次确认：生产、预发布默认要确认；连接里可以单独关，设置里有总开关 */
export function needsWriteConfirm(conn: Pick<ConnectionInfo, "env" | "confirmWrites"> | undefined): boolean {
  if (!conn || !getGeneral().confirmWrites) return false;
  return conn.confirmWrites ?? (conn.env === "prod" || conn.env === "pre");
}

export interface WriteRequest {
  conn: Pick<ConnectionInfo, "name" | "env" | "host" | "engine">;
  /** 要做什么，一句话（“执行 SQL”“保存表格改动：修改 2 行”） */
  action: string;
  /** 要执行的语句或命令，原样显示 */
  detail: string;
}

interface Pending extends WriteRequest {
  resolve: (ok: boolean) => void;
}

let pending: Pending | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** 弹出确认框；用户确认返回 true，取消返回 false */
export function confirmWrite(req: WriteRequest): Promise<boolean> {
  pending?.resolve(false);
  return new Promise((resolve) => {
    pending = { ...req, resolve };
    emit();
  });
}

/** 不需要确认时直接放行 */
export async function guardWrite(conn: ConnectionInfo | undefined, action: string, detail: string): Promise<boolean> {
  if (!conn || !needsWriteConfirm(conn)) return true;
  return confirmWrite({ conn, action, detail });
}

export function settle(ok: boolean) {
  const p = pending;
  pending = null;
  emit();
  p?.resolve(ok);
}

export function usePendingWrite(): WriteRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pending,
  );
}
