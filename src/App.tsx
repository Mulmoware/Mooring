import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { TitleBar } from "@/app/TitleBar";
import { Sidebar } from "@/app/Sidebar";
import { Workspace } from "@/app/Workspace";
import { StatusBar } from "@/app/StatusBar";
import { NewConnectionDialog } from "@/features/connections/NewConnectionDialog";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { ExportDialog } from "@/features/export/ExportDialog";
import { ConfirmWriteDialog } from "@/features/confirm/ConfirmWriteDialog";
import { checkForUpdate, startAutoCheck } from "@/features/update/update";
import { actions } from "@/store";

const MAC = navigator.userAgent.includes("Mac");

export default function App() {
  // macOS 菜单：「Mooring → Check for Updates… / Settings…」和「View → Query History」
  useEffect(() => {
    const uns = [
      listen("open-settings", () => actions.openSettings()),
      listen("toggle-history", () => actions.toggleHistory()),
      listen("check-update", () => {
        actions.openSettings("about");
        void checkForUpdate(true);
      }),
    ];
    return () => uns.forEach((un) => void un.then((f) => f()));
  }, []);

  useEffect(() => startAutoCheck(), []);

  useEffect(() => {
    void actions.loadConnections();
    // ⌘, 设置、⌘Y 历史。macOS 上菜单项先拦截快捷键，这里给 Windows / Linux 的 Ctrl 组合键用
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key === ",") {
        e.preventDefault();
        actions.openSettings();
      } else if (e.key.toLowerCase() === "y" && !MAC) {
        e.preventDefault();
        actions.toggleHistory();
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
      <ConfirmWriteDialog />
    </div>
  );
}
