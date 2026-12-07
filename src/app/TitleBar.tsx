import { useT } from "@/i18n";
import { ENV_COLOR, envTag } from "@/lib/env";
import { mongoTopoLabel, serverLabel } from "@/lib/engine";
import { DEFAULT_PORT } from "@/features/connections/uri";
import { useActiveConn } from "./hooks";

/** 3px 环境色条 + 44px 标题栏。左侧留出系统红绿灯的位置，空白处可拖动窗口。 */
export function TitleBar() {
  const t = useT();
  const conn = useActiveConn();
  const tag = conn ? envTag(conn.env, conn.readOnly, t) : null;
  return (
    <>
      <div className="h-[3px] shrink-0" style={{ background: conn ? ENV_COLOR[conn.env] : "transparent" }} />
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center gap-4 border-b border-chrome-line bg-chrome pr-4 pl-[84px]"
      >
        {conn && tag && (
          <div className="flex min-w-0 items-center gap-2 rounded-lg border border-bd bg-surf px-3 py-[5px]">
            <span className="size-2 shrink-0 rounded-full" style={{ background: ENV_COLOR[conn.env] }} />
            <span className="truncate font-semibold">{conn.name}</span>
            <span className="truncate text-mu">
              {serverLabel(conn.engine ?? "postgres", conn.serverVersion ?? "")}
              {conn.engine === "mongo" && conn.topology ? (
                ` · ${mongoTopoLabel(conn.topology, t)}`
              ) : (
                <>
                  {" · "}
                  {conn.host}
                  {conn.port !== DEFAULT_PORT[conn.engine ?? "postgres"] && !conn.srv ? `:${conn.port}` : ""}
                </>
              )}
              {conn.engine === "redis" ? ` · db${conn.database || "0"}` : ""}
            </span>
            <span className="shrink-0 rounded-[5px] px-[7px] py-px text-[11px] font-semibold" style={tag.style}>
              {tag.label}
            </span>
          </div>
        )}
        <div data-tauri-drag-region className="h-full flex-1" />
      </div>
    </>
  );
}
