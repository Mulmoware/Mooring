import { useSyncExternalStore } from "react";
import { api, toAppError } from "@/lib/api";
import type { UpdateInfo } from "@/lib/types";

/** 启动后等一会儿再查，不和连接、加载抢网络 */
const FIRST_DELAY = 15_000;
/** 每天检查一次：启动时距上次超过这么久就查；一直开着的话每小时看一眼 */
const DAY = 20 * 3600_000;
const TICK = 3600_000;

export type Channel = "stable" | "beta";

/** 更新相关的设置，保存在 localStorage */
export interface UpdatePrefs {
  autoCheck: boolean;
  autoDownload: boolean;
  channel: Channel;
  /** 「跳过这个版本」：自动检查时不再提示这个版本 */
  skipped: string | null;
  /** 上次检查成功的时间（毫秒） */
  lastCheck: number | null;
}

export type UpdatePhase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; info: UpdateInfo }
  | { kind: "downloading"; info: UpdateInfo; got: number; total: number | null; speed: number | null }
  /** 下载好、签名校验通过，等用户决定何时重启 */
  | { kind: "ready"; info: UpdateInfo }
  /** 已装好，下次启动时生效 */
  | { kind: "installed"; info: UpdateInfo }
  /** info 为空：检查失败；有 info：下载或安装失败 */
  | { kind: "error"; message: string; info: UpdateInfo | null };

const KEY = "mooring.update";
const DEFAULTS: UpdatePrefs = { autoCheck: true, autoDownload: false, channel: "stable", skipped: null, lastCheck: null };

function loadPrefs(): UpdatePrefs {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<UpdatePrefs>) };
  } catch {
    return DEFAULTS;
  }
}

interface UpdateState {
  phase: UpdatePhase;
  prefs: UpdatePrefs;
}

let state: UpdateState = { phase: { kind: "idle" }, prefs: loadPrefs() };
const listeners = new Set<() => void>();

function set(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function setUpdatePrefs(patch: Partial<UpdatePrefs>) {
  const prefs = { ...state.prefs, ...patch };
  localStorage.setItem(KEY, JSON.stringify(prefs));
  set({ prefs });
}

export function useUpdate(): UpdateState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** 侧边栏「设置」和设置里「关于」旁边的小圆点 */
export function hasUpdate(phase: UpdatePhase) {
  return phase.kind === "available" || phase.kind === "downloading" || phase.kind === "ready";
}

const message = (e: unknown) => {
  const err = toAppError(e);
  return "message" in err && typeof err.message === "string" ? err.message : String(e);
};

const busy = () => ["checking", "downloading", "ready", "installed"].includes(state.phase.kind);

/** manual：用户点了「检查更新」。自动检查失败时不打扰，跳过的版本也不提示 */
export async function checkForUpdate(manual: boolean) {
  if (busy()) return;
  const before = state.phase;
  set({ phase: { kind: "checking" } });
  try {
    const info = await api.updateCheck(state.prefs.channel);
    setUpdatePrefs({ lastCheck: Date.now() });
    if (!info || (!manual && info.version === state.prefs.skipped)) {
      set({ phase: manual || before.kind === "latest" ? { kind: "latest" } : { kind: "idle" } });
      return;
    }
    set({ phase: { kind: "available", info } });
    if (state.prefs.autoDownload && !manual) void downloadUpdate();
  } catch (e) {
    set({ phase: manual ? { kind: "error", message: message(e), info: null } : before });
  }
}

export function skipVersion() {
  const p = state.phase;
  if (p.kind !== "available") return;
  setUpdatePrefs({ skipped: p.info.version });
  set({ phase: { kind: "latest" } });
}

export async function downloadUpdate() {
  const p = state.phase;
  const info = p.kind === "available" || p.kind === "error" ? p.info : null;
  if (!info) return;
  // 速度按最近几秒算
  const marks: [number, number][] = [];
  set({ phase: { kind: "downloading", info, got: 0, total: info.size, speed: null } });
  try {
    await api.updateDownload((e) => {
      const now = performance.now();
      marks.push([now, e.got]);
      while (marks.length > 2 && now - marks[0][0] > 3000) marks.shift();
      const [t0, g0] = marks[0];
      const speed = now - t0 > 500 ? ((e.got - g0) / (now - t0)) * 1000 : null;
      if (state.phase.kind === "downloading") set({ phase: { kind: "downloading", info, got: e.got, total: e.total ?? info.size, speed } });
    });
    set({ phase: { kind: "ready", info } });
  } catch (e) {
    const msg = message(e);
    set({ phase: msg === "cancelled" ? { kind: "available", info } : { kind: "error", message: msg, info } });
  }
}

export function cancelDownload() {
  void api.updateCancel();
}

/** restart：立即重启；否则装好，下次启动时生效 */
export async function installUpdate(restart: boolean) {
  const p = state.phase;
  if (p.kind !== "ready") return;
  try {
    await api.updateInstall(restart);
    set({ phase: { kind: "installed", info: p.info } });
  } catch (e) {
    set({ phase: { kind: "error", message: message(e), info: p.info } });
  }
}

let started = false;

/** 打开应用后自动检查（每天一次）；开发模式下不查 */
export function startAutoCheck() {
  if (import.meta.env.DEV || started) return () => {};
  started = true;
  const tick = () => {
    const { autoCheck, lastCheck } = state.prefs;
    if (autoCheck && (!lastCheck || Date.now() - lastCheck > DAY)) void checkForUpdate(false);
  };
  const first = setTimeout(tick, FIRST_DELAY);
  const timer = setInterval(tick, TICK);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    started = false;
  };
}
