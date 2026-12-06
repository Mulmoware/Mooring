import { useStore, type ConnState, type Tab } from "@/store";

export function useActiveTab(): Tab | undefined {
  return useStore((s) => s.tabs.find((t) => t.id === s.activeTabId));
}

export function useActiveConn(): ConnState | undefined {
  return useStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? s.conns.find((c) => c.id === tab.connId) : undefined;
  });
}
