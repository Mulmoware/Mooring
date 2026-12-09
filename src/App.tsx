import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "@/lib/api";
import { TitleBar } from "@/app/TitleBar";
import { Sidebar } from "@/app/Sidebar";
import { Workspace, closeTabFully } from "@/app/Workspace";
import { StatusBar } from "@/app/StatusBar";
import { NewConnectionDialog } from "@/features/connections/NewConnectionDialog";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { ExportDialog } from "@/features/export/ExportDialog";
import { ConfirmWriteDialog } from "@/features/confirm/ConfirmWriteDialog";
import { AiGroupToast, AiImportDialog } from "@/features/connections/AiRequests";
import { checkForUpdate, startAutoCheck } from "@/features/update/update";
import { actions, getState } from "@/store";
import { getGeneral } from "@/settings/general";

const MAC = navigator.userAgent.includes("Mac");

/** ⌘W / Ctrl+W：关闭当前标签页；没有标签时什么也不做，不关窗口 */
function closeActiveTab() {
  const id = getState().activeTabId;
  if (id) closeTabFully(id);
}

export default function App() {
  // macOS 菜单：「Mooring → Check for Updates… / Settings…」和「View → Query History」
  useEffect(() => {
    const uns = [
      listen("open-settings", () => actions.openSettings()),
      listen("toggle-history", () => actions.toggleHistory()),
      listen("close-tab", closeActiveTab),
      // AI 经 MCP 执行的查询记进了历史
      listen("history-changed", () => actions.historyChanged()),
      listen("check-update", () => {
        actions.openSettings("about");
        void checkForUpdate(true);
      }),
    ];
    return () => uns.forEach((un) => void un.then((f) => f()));
  }, []);

  useEffect(() => startAutoCheck(), []);

  useEffect(() => {
    // 界面（重新）加载：之前标签对会话的占用作废，还在事务里的连接由后端丢掉
    void api.resetLeases().catch(() => {});
    void actions.loadConnections();
    void actions.loadAi();
    // 关联了 1Password 保险库且打开了启动时同步：读一次保险库
    void actions.loadOpVaults().then(() => {
      if (getGeneral().opSyncOnLaunch) void actions.syncOpVaults();
    });
    // ⌘, 设置、⌘Y 历史、⌘W 关标签。macOS 上菜单项先拦截快捷键，这里给 Windows / Linux 的 Ctrl 组合键用
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key === ",") {
        e.preventDefault();
        actions.openSettings();
      } else if (e.key.toLowerCase() === "y" && !MAC) {
        e.preventDefault();
        actions.toggleHistory();
      } else if (e.key.toLowerCase() === "w" && !MAC) {
        e.preventDefault();
        closeActiveTab();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="flex h-full flex-col overflow-hidden text-tx">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <Workspace />
      </div>
      <StatusBar />
      <NewConnectionDialog />
      <SettingsDialog />
      <ExportDialog />
      <AiImportDialog />
      <AiGroupToast />
      <ConfirmWriteDialog />
    </div>
  );
}
