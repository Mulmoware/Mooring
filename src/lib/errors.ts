import type { T } from "@/i18n";
import type { AppError } from "./types";

/** 把后端错误翻译成当前语言的界面文字；驱动 / 服务端原文保持不变 */
export function errorText(e: AppError, t: T): string {
  switch (e.kind) {
    case "db":
      return e.message;
    case "invalid":
      return t(`error.invalid.${e.reason}`);
    case "keychain":
      return t("error.keychain", { message: e.message });
    case "onePassword":
      return t("error.onePassword", { message: e.message });
    case "tlsInit":
      return t("error.tlsInit", { message: e.message });
    case "unknownConnection":
      return t("error.unknownConnection");
    case "unknownResult":
      return t("error.unknownResult");
    default:
      return e.message;
  }
}

/** 连接本身出了问题（而不是 SQL 或输入问题），侧边栏要标成失败 */
export function isConnectionFailure(e: AppError) {
  return e.kind === "connection" || e.kind === "tlsInit" || e.kind === "keychain" || e.kind === "onePassword";
}
