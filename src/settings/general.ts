import { useSyncExternalStore } from "react";

/** 通用设置：查询历史等。保存在 localStorage。 */
export interface General {
  /** 记录查询历史 */
  history: boolean;
  /** 生产环境（prod）的连接不记历史 */
  historySkipProd: boolean;
  /** 内存超过多少 MB 时在状态栏提醒；0 为不提醒 */
  memoryAlertMb: number;
  /** 写操作二次确认的总开关；关掉后所有连接都不再确认 */
  confirmWrites: boolean;
  /** 启动时同步关联的 1Password 保险库；关闭时只在手动同步时读取，免得每次打开都弹 Touch ID */
  opSyncOnLaunch: boolean;
}

const DEFAULTS: General = { history: true, historySkipProd: false, memoryAlertMb: 500, confirmWrites: true, opSyncOnLaunch: false };
const KEY = "mooring.general";

function load(): General {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<General>) };
  } catch {
    return DEFAULTS;
  }
}

let current = load();
const listeners = new Set<() => void>();

export function setGeneral(patch: Partial<General>) {
  current = { ...current, ...patch };
  localStorage.setItem(KEY, JSON.stringify(current));
  listeners.forEach((l) => l());
}

export function getGeneral() {
  return current;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useGeneral(): General {
  return useSyncExternalStore(subscribe, () => current);
}
