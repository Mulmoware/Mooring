import { ENGINE_NAME } from "@/lib/engine";
import type { Engine } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ENGINE_LOGO } from "./engineLogos";

/** 数据库类型图标：各家官方 logo，品牌色，新建连接、1Password 选择面板共用 */
export function EngineIcon({ engine, size = "sm", className }: { engine: Engine; size?: "xs" | "sm" | "md"; className?: string }) {
  const logo = ENGINE_LOGO[engine];
  return (
    <span
      role="img"
      aria-label={ENGINE_NAME[engine]}
      title={ENGINE_NAME[engine]}
      className={cn("flex shrink-0 items-center justify-center", size === "xs" ? "size-3.5" : size === "sm" ? "size-4" : "size-[26px]", className)}
    >
      <svg viewBox="0 0 24 24" aria-hidden className={size === "xs" ? "size-3.5" : size === "sm" ? "size-4" : "size-[22px]"} fill={logo.color}>
        <path d={logo.path} />
      </svg>
    </span>
  );
}
