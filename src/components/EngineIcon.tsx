import { ENGINE_BADGE, ENGINE_NAME } from "@/lib/engine";
import type { Engine } from "@/lib/types";
import { cn } from "@/lib/utils";

/** 数据库类型图标：彩色小方块 + 缩写，侧边栏、标签、新建连接共用 */
export function EngineIcon({ engine, size = "sm", className }: { engine: Engine; size?: "sm" | "md"; className?: string }) {
  const b = ENGINE_BADGE[engine];
  return (
    <span
      role="img"
      aria-label={ENGINE_NAME[engine]}
      title={ENGINE_NAME[engine]}
      className={cn(
        "flex shrink-0 items-center justify-center font-mono font-semibold text-surf",
        size === "sm" ? "h-4 w-[22px] rounded-[4px] text-[9px]" : "h-[22px] w-[26px] rounded-md text-[10px]",
        className,
      )}
      style={{ background: b.color }}
    >
      {b.text}
    </span>
  );
}
